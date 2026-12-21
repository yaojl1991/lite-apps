use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::time::{Duration, Instant};
use tauri::Emitter;

pub const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");
const GITHUB_RELEASES_API: &str = "https://api.github.com/repos/yaojl1991/lite-apps/releases?per_page=100";
/// 过渡期同时识别新旧标签前缀，优先新前缀。
const TAG_PREFIXES: [&str; 2] = ["locknote-v", "fm-v"];

fn tag_version(tag: &str) -> Option<&str> {
    TAG_PREFIXES.iter().find_map(|prefix| tag.strip_prefix(prefix))
}
#[cfg(windows)]
const ASSET_PREFIX: &str = "file-manager-";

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

fn build_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent("FileManager-Updater/1.0")
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())
}

pub async fn check_for_update() -> Result<UpdateInfo, String> {
    let client = build_client()?;
    let resp = client
        .get(GITHUB_RELEASES_API)
        .header("Accept", "application/vnd.github+json")
        .header("Cache-Control", "no-cache")
        .send()
        .await
        .map_err(|e| format!("检查更新失败 / Failed to check for updates (make sure GitHub is reachable): {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("GitHub 返回状态码 / GitHub returned status {}", resp.status()));
    }

    let releases: Vec<GhRelease> = resp
        .json()
        .await
        .map_err(|e| format!("解析更新信息失败 / Failed to parse update info: {e}"))?;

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
    let asset = pick_asset(&rel.assets).cloned();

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
        download_url,
        asset_name,
    })
}

/// Pick the release asset for the current platform:
/// Windows -> LockNote.exe, macOS -> LockNote-macOS.zip.
#[cfg(windows)]
fn pick_asset(assets: &[GhAsset]) -> Option<&GhAsset> {
    assets
        .iter()
        .find(|a| {
            a.name.eq_ignore_ascii_case("LockNote.exe")
                || (a.name.starts_with("LockNote-") && a.name.ends_with(".exe"))
        })
        .or_else(|| {
            assets.iter().find(|a| {
                a.name == "file-manager.exe"
                    || (a.name.starts_with(ASSET_PREFIX) && a.name.ends_with(".exe"))
            })
        })
}

#[cfg(target_os = "macos")]
fn pick_asset(assets: &[GhAsset]) -> Option<&GhAsset> {
    assets.iter().find(|a| {
        a.name.eq_ignore_ascii_case("LockNote-macOS.zip")
            || (a.name.starts_with("LockNote-") && a.name.ends_with("-macOS.zip"))
    })
}

#[cfg(not(any(windows, target_os = "macos")))]
fn pick_asset(_assets: &[GhAsset]) -> Option<&GhAsset> {
    None
}

pub async fn download_and_apply_update(app: &tauri::AppHandle, download_url: &str) -> Result<(), String> {
    if download_url.is_empty() {
        return Err("缺少更新包下载地址 / Missing update download URL".into());
    }
    let current_exe = std::env::current_exe().map_err(|e| format!("定位当前程序失败 / Failed to locate the current program: {e}"))?;

    let client = build_client()?;

    let mut resp = client
        .get(download_url)
        .send()
        .await
        .map_err(|e| format!("下载更新包失败 / Failed to download the update: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("下载失败 / Download failed, status {}", resp.status()));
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
        .map_err(|e| format!("读取更新包失败 / Failed to read the update package: {e}"))?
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
        return Err("下载的更新包异常过小，已取消替换 / Downloaded update is suspiciously small; replacement cancelled".into());
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let exe_dir = current_exe
            .parent()
            .ok_or_else(|| "无法定位程序目录 / Cannot locate the program folder".to_string())?;
        let new_exe_path: PathBuf = exe_dir.join("file-manager.update.exe");
        let bat_path: PathBuf = std::env::temp_dir().join("fm_self_update.bat");
        fs::write(&new_exe_path, &bytes).map_err(|e| format!("写入更新包失败 / Failed to write the update package: {e}"))?;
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
        fs::write(&bat_path, script.as_bytes()).map_err(|e| format!("创建更新脚本失败 / Failed to create the update script: {e}"))?;
        std::process::Command::new("cmd")
            .args(["/C", &bat_path.to_string_lossy()])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("启动更新脚本失败 / Failed to start the update script: {e}"))?;
    }

    #[cfg(target_os = "macos")]
    {
        // current_exe = LockNote.app/Contents/MacOS/LockNote
        let app_bundle = current_exe
            .ancestors()
            .nth(3)
            .filter(|p| p.extension().map(|e| e == "app").unwrap_or(false))
            .ok_or_else(|| "无法定位应用包 / Cannot locate the app bundle".to_string())?
            .to_path_buf();
        let tmp = std::env::temp_dir().join("locknote_update");
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).map_err(|e| format!("创建临时目录失败 / Failed to create temp folder: {e}"))?;
        let zip_path = tmp.join("LockNote-macOS.zip");
        fs::write(&zip_path, &bytes).map_err(|e| format!("写入更新包失败 / Failed to write the update package: {e}"))?;
        let status = std::process::Command::new("/usr/bin/ditto")
            .args(["-x", "-k"])
            .arg(&zip_path)
            .arg(&tmp)
            .status()
            .map_err(|e| format!("解压更新包失败 / Failed to unzip the update: {e}"))?;
        if !status.success() {
            return Err("解压更新包失败 / Failed to unzip the update".into());
        }
        let new_app = tmp.join("LockNote.app");
        if !new_app.exists() {
            return Err("更新包里没有 LockNote.app / LockNote.app not found in update package".into());
        }
        // Replace the bundle after this process exits, clear quarantine, relaunch.
        let script = format!(
            "sleep 1; rm -rf '{app}'; mv '{new}' '{app}'; xattr -dr com.apple.quarantine '{app}' 2>/dev/null; open '{app}'",
            app = app_bundle.to_string_lossy(),
            new = new_app.to_string_lossy(),
        );
        std::process::Command::new("/bin/sh")
            .args(["-c", &script])
            .spawn()
            .map_err(|e| format!("启动更新脚本失败 / Failed to start the update script: {e}"))?;
    }

    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (&current_exe, &bytes);
        return Err("当前平台不支持自动更新 / Auto-update is not supported on this platform".into());
    }

    Ok(())
}
