use crate::proxy::ProxyConfig;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::time::{Duration, Instant};
use tauri::Emitter;

pub const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");
const GITHUB_RELEASES_API: &str = "https://api.github.com/repos/yaojl1991/lite-apps/releases?per_page=100";
/// 过渡期同时识别新旧标签前缀，优先新前缀。
const TAG_PREFIXES: [&str; 2] = ["postbox-v", "mc-v"];

fn tag_version(tag: &str) -> Option<&str> {
    TAG_PREFIXES.iter().find_map(|prefix| tag.strip_prefix(prefix))
}
const ASSET_PREFIX: &str = "mail-client-";

#[derive(Debug, Clone, Deserialize)]
struct GhAsset {
    name: String,
    browser_download_url: String,
}

#[derive(Debug, Deserialize)]
struct GhRelease {
    tag_name: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    assets: Vec<GhAsset>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgress {
    pub downloaded: u64,
    pub total: u64,
    pub percent: u8,
    pub stage: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub has_update: bool,
    pub current_version: String,
    pub latest_version: String,
    pub notes: String,
    pub published_at: String,
    pub html_url: String,
    pub download_url: String,
    pub asset_name: String,
}

fn parse_semver(v: &str) -> (u64, u64, u64) {
    let clean = v.trim().trim_start_matches('v');
    let mut parts = clean.split('.').map(|s| s.parse::<u64>().unwrap_or(0));
    (
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
    )
}

fn build_client(proxy: Option<&ProxyConfig>, timeout_secs: u64) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .user_agent("PostBox-Updater/1.0")
        .timeout(Duration::from_secs(timeout_secs));
    if let Some(p) = proxy {
        let req_proxy = reqwest::Proxy::all(p.as_url()).map_err(|e| e.to_string())?;
        builder = builder.proxy(req_proxy);
    }
    builder.build().map_err(|e| e.to_string())
}

pub async fn check_for_update(proxy: Option<&ProxyConfig>) -> Result<UpdateInfo, String> {
    let client = build_client(proxy, 20)?;
    let resp = client
        .get(GITHUB_RELEASES_API)
        .header("Accept", "application/vnd.github+json")
        .header("Cache-Control", "no-cache")
        .send()
        .await
        .map_err(|e| format!("检查更新失败（请确认网络可访问 GitHub）: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("GitHub 返回状态码 {}", resp.status()));
    }

    let releases: Vec<GhRelease> = resp
        .json()
        .await
        .map_err(|e| format!("解析更新信息失败: {e}"))?;

    let matched = releases
        .into_iter()
        .filter(|r| !r.draft && !r.prerelease && tag_version(&r.tag_name).is_some())
        .max_by_key(|r| {
            (
                parse_semver(tag_version(&r.tag_name).unwrap_or("")),
                r.tag_name.starts_with(TAG_PREFIXES[0]),
            )
        });

    let Some(rel) = matched else {
        return Ok(UpdateInfo {
            has_update: false,
            current_version: CURRENT_VERSION.into(),
            latest_version: CURRENT_VERSION.into(),
            notes: String::new(),
            published_at: String::new(),
            html_url: String::new(),
            download_url: String::new(),
            asset_name: String::new(),
        });
    };

    let latest = tag_version(&rel.tag_name).unwrap_or("").to_string();
    let has_update = parse_semver(&latest) > parse_semver(CURRENT_VERSION);
    let published_at = rel
        .published_at
        .as_deref()
        .and_then(|s| s.get(..10))
        .unwrap_or("")
        .to_string();
    let html_url = rel.html_url.unwrap_or_default();
    let asset = rel
        .assets
        .iter()
        .find(|a| {
            a.name.eq_ignore_ascii_case("PostBox.exe")
                || (a.name.starts_with("PostBox-") && a.name.ends_with(".exe"))
        })
        .or_else(|| {
            rel.assets.iter().find(|a| {
                a.name == "mail-client.exe"
                    || (a.name.starts_with(ASSET_PREFIX) && a.name.ends_with(".exe"))
            })
        })
        .cloned();

    let (download_url, asset_name) = match asset {
        Some(a) => (a.browser_download_url, a.name),
        None => (String::new(), String::new()),
    };

    Ok(UpdateInfo {
        has_update: has_update && !download_url.is_empty(),
        current_version: CURRENT_VERSION.into(),
        latest_version: latest,
        notes: rel.body.unwrap_or_default(),
        published_at,
        html_url,
        download_url,
        asset_name,
    })
}

pub async fn download_and_apply_update(app: &tauri::AppHandle, download_url: &str, proxy: Option<&ProxyConfig>) -> Result<(), String> {
    if download_url.is_empty() {
        return Err("缺少更新包下载地址".into());
    }
    let current_exe = std::env::current_exe().map_err(|e| format!("定位当前程序失败: {e}"))?;
    let exe_dir = current_exe
        .parent()
        .ok_or_else(|| "无法定位程序目录".to_string())?;
    let new_exe_path: PathBuf = exe_dir.join("PostBox.update.exe");
    let bat_path: PathBuf = std::env::temp_dir().join("mc_self_update.bat");

    let client = build_client(proxy, 120)?;
    let mut resp = client
        .get(download_url)
        .send()
        .await
        .map_err(|e| format!("下载更新包失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("下载失败，状态码 {}", resp.status()));
    }
    let total = resp.content_length().unwrap_or(0);
    let mut bytes: Vec<u8> = if total > 0 {
        Vec::with_capacity(total as usize)
    } else {
        Vec::new()
    };
    let _ = app.emit(
        "update:progress",
        UpdateProgress {
            downloaded: 0,
            total,
            percent: 0,
            stage: "downloading".into(),
        },
    );
    let mut last_emit = Instant::now();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("读取更新包失败: {e}"))?
    {
        bytes.extend_from_slice(&chunk);
        let downloaded = bytes.len() as u64;
        if last_emit.elapsed() >= Duration::from_millis(80) || (total > 0 && downloaded >= total) {
            last_emit = Instant::now();
            let percent = if total > 0 {
                ((downloaded * 100) / total).min(100) as u8
            } else {
                0
            };
            let _ = app.emit(
                "update:progress",
                UpdateProgress {
                    downloaded,
                    total,
                    percent,
                    stage: "downloading".into(),
                },
            );
        }
    }
    let downloaded = bytes.len() as u64;
    let _ = app.emit(
        "update:progress",
        UpdateProgress {
            downloaded,
            total: if total > 0 { total } else { downloaded },
            percent: 100,
            stage: "installing".into(),
        },
    );
    if bytes.len() < 100_000 {
        return Err("下载的更新包异常过小，已取消替换".into());
    }
    fs::write(&new_exe_path, &bytes).map_err(|e| format!("写入更新包失败: {e}"))?;

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let cur_str = current_exe.to_string_lossy();
        let new_str = new_exe_path.to_string_lossy();
        let script = format!(
            "@echo off\r\n\
             chcp 65001 >nul\r\n\
             :retry\r\n\
             timeout /t 1 /nobreak >nul\r\n\
             move /y \"{new_str}\" \"{cur_str}\" >nul 2>&1\r\n\
             if errorlevel 1 goto retry\r\n\
             start \"\" \"{cur_str}\"\r\n\
             del \"%~f0\"\r\n"
        );
        fs::write(&bat_path, script.as_bytes()).map_err(|e| format!("创建更新脚本失败: {e}"))?;
        std::process::Command::new("cmd")
            .args(["/C", &bat_path.to_string_lossy()])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("启动更新脚本失败: {e}"))?;
    }

    Ok(())
}
