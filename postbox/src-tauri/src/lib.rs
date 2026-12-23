mod badge;
mod errors;
mod imap_client;
mod mailer;
mod oauth;
mod presets;
mod proxy;
mod store;
mod updater;

use errors::{friendly_account_error, is_timeout_error};
use imap_client::{
    append_sent_message, connect_imap, get_full_mail, list_folder, remove_mail, resolve_folders,
    search_folder, set_flag, ImapSession, MailFull, MailSummary,
};
use mailer::{send_mail, OutgoingMail};
use oauth::start_google_oauth;
use presets::{all_presets, get_preset, ImapConfig, SmtpConfig};
use proxy::{detect_proxy, ProxyState};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use store::{Account, AccountStore, OAuthInfo};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use tokio::sync::Mutex;
use tokio::task::JoinHandle;
use uuid::Uuid;

struct InnerState {
    store: AccountStore,
    data_dir: PathBuf,
    accounts: Vec<Account>,
    statuses: HashMap<String, (String, String)>,
    cache: HashMap<(String, String), Vec<MailSummary>>,
    body_cache: HashMap<(String, String, u32), MailFull>,
    sessions: HashMap<String, Arc<Mutex<Option<ImapSession>>>>,
    poll_tasks: HashMap<String, JoinHandle<()>>,
    proxy_state: ProxyState,
    proxy_detecting: bool,
}

#[derive(Clone)]
struct AppState {
    inner: Arc<Mutex<InnerState>>,
}

fn resolve_user_data_dir(app: &AppHandle) -> PathBuf {
    if let Some(appdata) = std::env::var_os("APPDATA") {
        let base = PathBuf::from(appdata);
        let target = base.join("PostBox");
        let legacy = base.join("MailClient");
        if !target.exists() && legacy.exists() {
            let _ = fs::rename(&legacy, &target);
        }
        if fs::create_dir_all(&target).is_ok() {
            return target;
        }
    }
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
}

fn open_dir_in_explorer(dir: &PathBuf) -> Result<(), String> {
    let _ = fs::create_dir_all(dir);
    #[cfg(windows)]
    {
        std::process::Command::new("explorer")
            .arg(dir)
            .spawn()
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
    #[cfg(not(windows))]
    {
        let _ = dir;
        Err("unsupported".into())
    }
}

fn open_url_in_browser(url: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        // 使用 ShellExecuteW 直接拉起默认浏览器，避免 cmd /C start 破坏 URL 中的 & 查询参数
        use std::iter::once;
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        let op: Vec<u16> = "open".encode_utf16().chain(once(0)).collect();
        let target: Vec<u16> = url.encode_utf16().chain(once(0)).collect();
        let res = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                op.as_ptr(),
                target.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                1, // SW_SHOWNORMAL
            )
        };
        if (res as isize) <= 32 {
            return Err(format!("打开浏览器失败 (ShellExecuteW={})", res as isize));
        }
        return Ok(());
    }
    #[cfg(not(windows))]
    {
        let _ = url;
        Err("unsupported".into())
    }
}

fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

async fn ensure_proxy_ready(state: &AppState, app: &AppHandle) -> ProxyState {
    {
        let mut g = state.inner.lock().await;
        if g.proxy_state.status == "ready" {
            return g.proxy_state.clone();
        }
        if g.proxy_detecting {
            drop(g);
            tokio::time::sleep(Duration::from_millis(600)).await;
            return state.inner.lock().await.proxy_state.clone();
        }
        g.proxy_detecting = true;
    }
    let detected = detect_proxy().await;
    {
        let mut g = state.inner.lock().await;
        g.proxy_state = detected.clone();
        g.proxy_detecting = false;
    }
    let _ = app.emit("proxy-status", &detected);
    detected
}

async fn redetect_proxy(state: &AppState, app: &AppHandle) -> ProxyState {
    let detected = detect_proxy().await;
    {
        let mut g = state.inner.lock().await;
        g.proxy_state = detected.clone();
    }
    let _ = app.emit("proxy-status", &detected);
    detected
}

async fn emit_account_status(state: &AppState, app: &AppHandle, account_id: &str, status: &str, error: &str) {
    {
        let mut g = state.inner.lock().await;
        g.statuses
            .insert(account_id.to_string(), (status.to_string(), error.to_string()));
    }
    let _ = app.emit(
        "account-status",
        json!({ "accountId": account_id, "status": status, "error": error }),
    );
}

async fn get_session_lock(state: &AppState, account_id: &str) -> Arc<Mutex<Option<ImapSession>>> {
    let mut g = state.inner.lock().await;
    g.sessions
        .entry(account_id.to_string())
        .or_insert_with(|| Arc::new(Mutex::new(None)))
        .clone()
}

async fn with_account_session<F, T>(
    state: &AppState,
    app: &AppHandle,
    account_id: &str,
    mut op: F,
) -> Result<T, String>
where
    F: for<'a> FnMut(
        &'a mut ImapSession,
        Account,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<T, String>> + Send + 'a>>,
{
    let sess_lock = get_session_lock(state, account_id).await;
    let mut sess_guard = sess_lock.lock().await;

    let (mut account, proxy) = {
        let g = state.inner.lock().await;
        let acct = g
            .accounts
            .iter()
            .find(|a| a.id == account_id)
            .cloned()
            .ok_or_else(|| format!("账号不存在: {account_id}"))?;
        (acct, g.proxy_state.proxy.clone())
    };

    if sess_guard.is_none() {
        emit_account_status(state, app, account_id, "connecting", "").await;
        match connect_imap(&mut account, proxy.as_ref()).await {
            Ok((session, refreshed)) => {
                if refreshed {
                    let mut g = state.inner.lock().await;
                    if let Some(a) = g.accounts.iter_mut().find(|x| x.id == account_id) {
                        a.oauth = account.oauth.clone();
                        let snapshot = g.accounts.clone();
                        g.store.save_accounts(&snapshot);
                    }
                }
                *sess_guard = Some(session);
                emit_account_status(state, app, account_id, "online", "").await;
            }
            Err(e) => {
                let p_label = proxy.as_ref().map(|p| p.label()).unwrap_or_else(|| "直连".into());
                let friendly = friendly_account_error(&e, &p_label);
                emit_account_status(state, app, account_id, "error", &friendly).await;
                return Err(friendly);
            }
        }
    }

    let session = sess_guard.as_mut().unwrap();
    match op(session, account.clone()).await {
        Ok(val) => Ok(val),
        Err(first_err) => {
            // 连接可能已断开：清理会话并重连一次
            *sess_guard = None;
            let current_proxy = if is_timeout_error(&first_err) {
                redetect_proxy(state, app).await.proxy
            } else {
                proxy
            };
            match connect_imap(&mut account, current_proxy.as_ref()).await {
                Ok((new_sess, _)) => {
                    *sess_guard = Some(new_sess);
                    emit_account_status(state, app, account_id, "online", "").await;
                    let session2 = sess_guard.as_mut().unwrap();
                    match op(session2, account).await {
                        Ok(val2) => Ok(val2),
                        Err(e2) => {
                            *sess_guard = None;
                            let p_label = current_proxy.as_ref().map(|p| p.label()).unwrap_or_else(|| "直连".into());
                            let friendly = friendly_account_error(&e2, &p_label);
                            emit_account_status(state, app, account_id, "error", &friendly).await;
                            Err(friendly)
                        }
                    }
                }
                Err(e_reconn) => {
                    let p_label = current_proxy.as_ref().map(|p| p.label()).unwrap_or_else(|| "直连".into());
                    let friendly = friendly_account_error(&e_reconn, &p_label);
                    emit_account_status(state, app, account_id, "error", &friendly).await;
                    Err(friendly)
                }
            }
        }
    }
}

const APP_AUMID: &str = "com.mail.client";

fn tray_is_english(user_dir: &std::path::Path) -> bool {
    let prefs = AccountStore::new(user_dir).load_prefs();
    match prefs.get("language").and_then(|v| v.as_str()) {
        Some("en") => return true,
        Some("zh") => return false,
        _ => {}
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Globalization::GetUserDefaultLocaleName;
        let mut buf = [0u16; 85];
        let len = unsafe { GetUserDefaultLocaleName(buf.as_mut_ptr(), buf.len() as i32) };
        if len > 1 {
            let locale = String::from_utf16_lossy(&buf[..(len as usize - 1)]);
            return !locale.to_lowercase().starts_with("zh");
        }
    }
    false
}

/// Register HKCU\Software\Classes\AppUserModelId\com.mail.client so Windows toast
/// notifications show MailClient's own name and icon instead of Windows PowerShell.
#[cfg(windows)]
fn ensure_toast_aumid(data_dir: &std::path::Path, en: bool) {
    use std::ptr;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE,
        REG_OPTION_NON_VOLATILE, REG_SZ,
    };
    let icon_bytes = include_bytes!("../icons/icon.png");
    let icon_path = data_dir.join("toast-icon.png");
    let need_write = fs::metadata(&icon_path)
        .map(|m| m.len() != icon_bytes.len() as u64)
        .unwrap_or(true);
    if need_write {
        let _ = fs::create_dir_all(data_dir);
        let _ = fs::write(&icon_path, icon_bytes);
    }
    let subkey = to_wide_z(r"Software\Classes\AppUserModelId\com.mail.client");
    let mut hkey: HKEY = ptr::null_mut();
    let st = unsafe {
        RegCreateKeyExW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            0,
            ptr::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_SET_VALUE,
            ptr::null(),
            &mut hkey,
            ptr::null_mut(),
        )
    };
    if st != 0 || hkey.is_null() {
        return;
    }
    let set_sz = |name: &str, val: &str| {
        let wname = to_wide_z(name);
        let wval = to_wide_z(val);
        unsafe {
            RegSetValueExW(
                hkey,
                wname.as_ptr(),
                0,
                REG_SZ,
                wval.as_ptr() as *const u8,
                (wval.len() * 2) as u32,
            );
        }
    };
    set_sz("DisplayName", if en { "PostBox" } else { "轻邮" });
    set_sz("IconUri", &icon_path.to_string_lossy());
    unsafe { RegCloseKey(hkey) };

    // 注册 postbox:// 协议，使点击 Windows 右下角通知横幅时能唤醒主窗口并定位到对应邮件
    if let Ok(exe_path) = std::env::current_exe() {
        let reg_set_default = |sub: &str, name: Option<&str>, val: &str| {
            let wsub = to_wide_z(sub);
            let mut hk: HKEY = ptr::null_mut();
            let r = unsafe {
                RegCreateKeyExW(
                    HKEY_CURRENT_USER,
                    wsub.as_ptr(),
                    0,
                    ptr::null(),
                    REG_OPTION_NON_VOLATILE,
                    KEY_SET_VALUE,
                    ptr::null(),
                    &mut hk,
                    ptr::null_mut(),
                )
            };
            if r == 0 && !hk.is_null() {
                let wval = to_wide_z(val);
                let wname = name.map(to_wide_z);
                let nptr = wname.as_ref().map(|w| w.as_ptr()).unwrap_or(ptr::null());
                unsafe {
                    RegSetValueExW(hk, nptr, 0, REG_SZ, wval.as_ptr() as *const u8, (wval.len() * 2) as u32);
                    RegCloseKey(hk);
                }
            }
        };
        reg_set_default(r"Software\Classes\postbox", None, "URL:PostBox Protocol");
        reg_set_default(r"Software\Classes\postbox", Some("URL Protocol"), "");
        let cmd = format!("\"{}\" \"%1\"", exe_path.to_string_lossy());
        reg_set_default(r"Software\Classes\postbox\shell\open\command", None, &cmd);
    }
}

#[cfg(not(windows))]
fn ensure_toast_aumid(_data_dir: &std::path::Path, _en: bool) {}

#[cfg(windows)]
fn show_windows_toast(title: &str, body: &str, account_id: &str, uid: u32) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let t = title.replace('\'', "''").replace(['\r', '\n'], " ");
    let b = body.replace('\'', "''").replace(['\r', '\n'], " ");
    let acct_enc: String = url::form_urlencoded::byte_serialize(account_id.as_bytes()).collect();
    let launch_url = format!("postbox://open?account={acct_enc}&uid={uid}");
    // 使用 WinRT ToastNotificationManager 在 Windows 右下角弹出原生通知横幅，并通过 postbox:// 协议支持点击唤醒窗口
    let ps = format!(
        "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null; \
         [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null; \
         $xml = New-Object Windows.Data.Xml.Dom.XmlDocument; \
         $escT = [System.Security.SecurityElement]::Escape('{t}'); \
         $escB = [System.Security.SecurityElement]::Escape('{b}'); \
         $escL = [System.Security.SecurityElement]::Escape('{launch_url}'); \
         $xml.LoadXml(\"<toast activationType='protocol' launch='$escL'><visual><binding template='ToastGeneric'><text>$escT</text><text>$escB</text></binding></visual></toast>\"); \
         $toast = [Windows.UI.Notifications.ToastNotification]::new($xml); \
         [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{APP_AUMID}').Show($toast)"
    );
    std::thread::spawn(move || {
        let _ = std::process::Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", &ps])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
    });
}

#[cfg(not(windows))]
fn show_windows_toast(_title: &str, _body: &str, _account_id: &str, _uid: u32) {}

fn parse_toast_launch_args(args: &[String]) -> Option<(String, u32)> {
    for arg in args {
        if !arg.starts_with("postbox://") {
            continue;
        }
        if let Ok(u) = url::Url::parse(arg) {
            let mut acct = None;
            let mut uid = None;
            for (k, v) in u.query_pairs() {
                if k == "account" {
                    acct = Some(v.into_owned());
                } else if k == "uid" {
                    uid = v.parse::<u32>().ok();
                }
            }
            if let (Some(a), Some(id)) = (acct, uid) {
                return Some((a, id));
            }
        }
    }
    None
}

async fn refresh_unread_badge(state: &AppState, app: &AppHandle) {
    let (unread, data_dir) = {
        let g = state.inner.lock().await;
        let mut total = 0usize;
        for acct in &g.accounts {
            if let Some(list) = g.cache.get(&(acct.id.clone(), "INBOX".into())) {
                total += list.iter().filter(|m| !m.seen).count();
            }
        }
        (total, g.data_dir.clone())
    };
    let en = tray_is_english(&data_dir);
    badge::apply_unread_badge(app, unread, en);
}

async fn fetch_and_cache_folder(
    state: &AppState,
    app: &AppHandle,
    account_id: &str,
    folder: &str,
) -> Result<Vec<MailSummary>, String> {
    let list = with_account_session(state, app, account_id, |session, acct| {
        let f = folder.to_string();
        Box::pin(async move {
            let (summaries, _) = list_folder(session, &acct, &f, 50).await?;
            Ok(summaries)
        })
    })
    .await?;

    let mut notify_payload: Option<Value> = None;
    {
        let mut g = state.inner.lock().await;
        // 仅在 INBOX 已有历史缓存时检测新增未读邮件，避免软件首次启动建缓存时刷屏通知
        if folder == "INBOX" {
            if let Some(prev) = g.cache.get(&(account_id.to_string(), folder.to_string())) {
                let notify_enabled = g
                    .store
                    .load_prefs()
                    .get("notificationsEnabled")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);
                if notify_enabled {
                    let old_uids: std::collections::HashSet<u32> =
                        prev.iter().map(|m| m.uid).collect();
                    let new_unread: Vec<&MailSummary> = list
                        .iter()
                        .filter(|m| !m.seen && !old_uids.contains(&m.uid))
                        .collect();
                    if let Some(latest) = new_unread.first() {
                        let account_name = g
                            .accounts
                            .iter()
                            .find(|a| a.id == account_id)
                            .map(|a| {
                                if a.name.is_empty() {
                                    a.email.clone()
                                } else {
                                    a.name.clone()
                                }
                            })
                            .unwrap_or_else(|| account_id.to_string());
                        notify_payload = Some(json!({
                            "accountId": account_id,
                            "accountName": account_name,
                            "count": new_unread.len(),
                            "uid": latest.uid,
                            "from": latest.from,
                            "subject": latest.subject,
                        }));
                    }
                }
            }
        }
        g.store.save_list_cache(account_id, folder, &list);
        g.cache
            .insert((account_id.to_string(), folder.to_string()), list.clone());
    }
    let _ = app.emit(
        "mail-updated",
        json!({ "accountId": account_id, "folder": folder, "list": list }),
    );
    if let Some(payload) = notify_payload {
        let count = payload.get("count").and_then(|v| v.as_u64()).unwrap_or(1);
        let from_raw = payload.get("from").and_then(|v| v.as_str()).unwrap_or("");
        let acct_name = payload.get("accountName").and_then(|v| v.as_str()).unwrap_or("新邮件");
        let subj = payload.get("subject").and_then(|v| v.as_str()).unwrap_or("(无主题)");
        let sender_short = from_raw.split('<').next().unwrap_or(from_raw).trim().trim_matches('"');
        let title = if count > 1 {
            format!("收到 {count} 封新邮件")
        } else if !sender_short.is_empty() {
            format!("新邮件 · {sender_short}")
        } else {
            format!("新邮件 · {acct_name}")
        };
        let acct_id = payload.get("accountId").and_then(|v| v.as_str()).unwrap_or("");
        let mail_uid = payload.get("uid").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
        show_windows_toast(&title, subj, acct_id, mail_uid);
        let _ = app.emit("new-mail-notify", payload);
    }
    if folder == "INBOX" {
        refresh_unread_badge(state, app).await;
    }
    Ok(list)
}

async fn stop_account_internal(state: &AppState, app: &AppHandle, account_id: &str) {
    let task_opt = {
        let mut g = state.inner.lock().await;
        g.poll_tasks.remove(account_id)
    };
    if let Some(h) = task_opt {
        h.abort();
    }
    let sess_lock = get_session_lock(state, account_id).await;
    {
        let mut sg = sess_lock.lock().await;
        *sg = None;
    }
    emit_account_status(state, app, account_id, "offline", "").await;
}

async fn start_account_internal(state: &AppState, app: &AppHandle, account_id: &str) -> Result<Value, String> {
    stop_account_internal(state, app, account_id).await;
    let poll_seconds = {
        let g = state.inner.lock().await;
        let acct = g
            .accounts
            .iter()
            .find(|a| a.id == account_id)
            .ok_or_else(|| format!("账号不存在: {account_id}"))?;
        acct.poll_seconds
    };

    let st = state.clone();
    let app_c = app.clone();
    let aid = account_id.to_string();

    let handle = tokio::spawn(async move {
        let _ = ensure_proxy_ready(&st, &app_c).await;
        let mut retry_delay = 5u64;
        loop {
            match fetch_and_cache_folder(&st, &app_c, &aid, "INBOX").await {
                Ok(_) => {
                    retry_delay = 5;
                    if poll_seconds == 0 {
                        break;
                    }
                    let wait = poll_seconds.max(15) as u64;
                    tokio::time::sleep(Duration::from_secs(wait)).await;
                }
                Err(_) => {
                    tokio::time::sleep(Duration::from_secs(retry_delay)).await;
                    retry_delay = (retry_delay * 2).min(30);
                }
            }
        }
    });

    let pub_json = {
        let mut g = state.inner.lock().await;
        g.poll_tasks.insert(account_id.to_string(), handle);
        g.accounts
            .iter()
            .find(|a| a.id == account_id)
            .map(|a| a.to_public_json())
            .unwrap_or(Value::Null)
    };
    Ok(pub_json)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AddAccountPayload {
    name: Option<String>,
    email: String,
    provider: String,
    auth_type: Option<String>,
    password: Option<String>,
    oauth: Option<OAuthInfo>,
    poll_seconds: Option<i64>,
    tls_insecure: Option<bool>,
    imap: Option<ImapConfig>,
    smtp: Option<SmtpConfig>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateAccountPayload {
    name: Option<String>,
    email: Option<String>,
    password: Option<String>,
    poll_seconds: Option<i64>,
    tls_insecure: Option<bool>,
    oauth: Option<Map<String, Value>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OAuthStartPayload {
    account_id: Option<String>,
    client_id: Option<String>,
    client_secret: Option<String>,
    login_hint: Option<String>,
}

#[tauri::command]
async fn accounts_list(state: State<'_, AppState>) -> Result<Vec<Value>, String> {
    let g = state.inner.lock().await;
    Ok(g.accounts
        .iter()
        .map(|a| {
            let mut v = a.to_public_json();
            if let Some(obj) = v.as_object_mut() {
                let (status, err) = g
                    .statuses
                    .get(&a.id)
                    .map(|(s, e)| (s.as_str(), e.as_str()))
                    .unwrap_or(("offline", ""));
                obj.insert("status".into(), Value::String(status.into()));
                obj.insert("lastError".into(), Value::String(err.into()));
            }
            v
        })
        .collect())
}

#[tauri::command]
fn accounts_presets() -> Vec<Value> {
    all_presets()
        .into_iter()
        .map(|p| {
            json!({
                "id": p.id,
                "name": p.name,
                "authHint": p.auth_hint,
                "authTypes": p.auth_types,
            })
        })
        .collect()
}

#[tauri::command]
async fn accounts_add(
    state: State<'_, AppState>,
    app: AppHandle,
    data: AddAccountPayload,
) -> Result<Value, String> {
    let preset = get_preset(&data.provider);
    let id = Uuid::new_v4().to_string();
    let order = state.inner.lock().await.accounts.len();
    let account = Account {
        id: id.clone(),
        name: data.name.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| data.email.clone()),
        email: data.email,
        provider: data.provider,
        auth_type: data.auth_type.unwrap_or_else(|| "password".into()),
        password: data.password.unwrap_or_default(),
        password_store: None,
        oauth: data.oauth.unwrap_or_default(),
        oauth_store: None,
        oauth_access_store: None,
        poll_seconds: data.poll_seconds.unwrap_or(60),
        tls_insecure: data.tls_insecure.unwrap_or(false),
        imap: data.imap.unwrap_or(preset.imap),
        smtp: data.smtp.unwrap_or(preset.smtp),
        order,
        password_method: if cfg!(windows) { "dpapi".into() } else { "base64-obfuscated".into() },
    };
    let pub_val = account.to_public_json();
    {
        let mut g = state.inner.lock().await;
        g.accounts.push(account);
        let snap = g.accounts.clone();
        g.store.save_accounts(&snap);
    }
    let _ = start_account_internal(&state, &app, &id).await;
    Ok(pub_val)
}

#[tauri::command]
async fn accounts_remove(state: State<'_, AppState>, app: AppHandle, id: String) -> Result<bool, String> {
    stop_account_internal(&state, &app, &id).await;
    let mut g = state.inner.lock().await;
    g.accounts.retain(|a| a.id != id);
    g.cache.retain(|(aid, _), _| aid != &id);
    g.body_cache.retain(|(aid, _, _), _| aid != &id);
    g.statuses.remove(&id);
    g.store.remove_account_cache(&id);
    let snap = g.accounts.clone();
    g.store.save_accounts(&snap);
    Ok(true)
}

#[tauri::command]
async fn accounts_update(
    state: State<'_, AppState>,
    app: AppHandle,
    id: String,
    patch: UpdateAccountPayload,
) -> Result<Value, String> {
    let mut need_reconnect = false;
    let mut poll_changed = false;
    let pub_val;
    {
        let mut g = state.inner.lock().await;
        let a = g
            .accounts
            .iter_mut()
            .find(|x| x.id == id)
            .ok_or_else(|| format!("账号不存在：{id}"))?;

        if let Some(ref oauth_patch) = patch.oauth {
            if let Some(cid) = oauth_patch.get("clientId").and_then(|v| v.as_str()) {
                if !cid.is_empty() && cid != a.oauth.client_id {
                    let has_rt = oauth_patch
                        .get("refreshToken")
                        .and_then(|v| v.as_str())
                        .map(|s| !s.is_empty())
                        .unwrap_or(false);
                    if !has_rt {
                        return Err("Google 未返回新客户端的续期令牌，请重新授权。".into());
                    }
                    a.oauth.client_id = cid.to_string();
                    a.oauth.refresh_token.clear();
                    a.oauth.access_token.clear();
                }
            }
            if let Some(cs) = oauth_patch.get("clientSecret").and_then(|v| v.as_str()) {
                if !cs.is_empty() {
                    a.oauth.client_secret = cs.to_string();
                }
            }
            if let Some(rt) = oauth_patch.get("refreshToken").and_then(|v| v.as_str()) {
                if !rt.is_empty() {
                    a.oauth.refresh_token = rt.to_string();
                }
            }
            if let Some(at) = oauth_patch.get("accessToken").and_then(|v| v.as_str()) {
                if !at.is_empty() {
                    a.oauth.access_token = at.to_string();
                }
            }
            if let Some(exp) = oauth_patch.get("expiresAt").and_then(|v| v.as_i64()) {
                if exp > 0 {
                    a.oauth.expires_at = exp;
                }
            }
            need_reconnect = true;
        }
        if let Some(name) = patch.name {
            a.name = name;
        }
        if let Some(email) = patch.email {
            if email != a.email {
                a.email = email;
                need_reconnect = true;
            }
        }
        if let Some(pwd) = patch.password {
            if !pwd.is_empty() {
                a.password = pwd;
                need_reconnect = true;
            }
        }
        if let Some(ins) = patch.tls_insecure {
            if ins != a.tls_insecure {
                a.tls_insecure = ins;
                need_reconnect = true;
            }
        }
        if let Some(ps) = patch.poll_seconds {
            if ps != a.poll_seconds {
                a.poll_seconds = ps;
                poll_changed = true;
            }
        }
        pub_val = a.to_public_json();
        let snap = g.accounts.clone();
        g.store.save_accounts(&snap);
    }

    if need_reconnect || poll_changed {
        let st = state.inner.clone();
        let ap = app.clone();
        let aid = id.clone();
        tauri::async_runtime::spawn(async move {
            let s = AppState { inner: st };
            let _ = start_account_internal(&s, &ap, &aid).await;
        });
    }
    Ok(pub_val)
}

#[tauri::command]
async fn accounts_reorder(state: State<'_, AppState>, ids: Vec<String>) -> Result<bool, String> {
    let mut g = state.inner.lock().await;
    let mut ordered = Vec::with_capacity(g.accounts.len());
    for id in &ids {
        if let Some(pos) = g.accounts.iter().position(|a| &a.id == id) {
            ordered.push(g.accounts.remove(pos));
        }
    }
    ordered.append(&mut g.accounts);
    for (i, a) in ordered.iter_mut().enumerate() {
        a.order = i;
    }
    g.accounts = ordered;
    let snap = g.accounts.clone();
    g.store.save_accounts(&snap);
    Ok(true)
}

#[tauri::command]
async fn prefs_get(state: State<'_, AppState>) -> Result<Map<String, Value>, String> {
    Ok(state.inner.lock().await.store.load_prefs())
}

#[tauri::command]
async fn prefs_set(
    app: AppHandle,
    state: State<'_, AppState>,
    patch: Map<String, Value>,
) -> Result<Map<String, Value>, String> {
    let lang_changed = patch.contains_key("language");
    let (saved, data_dir) = {
        let g = state.inner.lock().await;
        let saved = g.store.save_prefs(patch);
        (saved, g.data_dir.clone())
    };
    if lang_changed {
        let en = tray_is_english(&data_dir);
        apply_window_and_tray_locale(&app, &data_dir, en);
    }
    Ok(saved)
}

#[tauri::command]
async fn accounts_start(state: State<'_, AppState>, app: AppHandle, id: String) -> Result<Value, String> {
    start_account_internal(&state, &app, &id).await
}

#[tauri::command]
async fn accounts_stop(state: State<'_, AppState>, app: AppHandle, id: String) -> Result<Value, String> {
    stop_account_internal(&state, &app, &id).await;
    let g = state.inner.lock().await;
    Ok(g.accounts
        .iter()
        .find(|a| a.id == id)
        .map(|a| a.to_public_json())
        .unwrap_or(Value::Null))
}

#[tauri::command]
async fn accounts_start_all(state: State<'_, AppState>, app: AppHandle) -> Result<bool, String> {
    let ids: Vec<String> = state
        .inner
        .lock()
        .await
        .accounts
        .iter()
        .map(|a| a.id.clone())
        .collect();
    for id in ids {
        let _ = start_account_internal(&state, &app, &id).await;
    }
    Ok(true)
}

#[tauri::command]
async fn accounts_stop_all(state: State<'_, AppState>, app: AppHandle) -> Result<bool, String> {
    let ids: Vec<String> = state
        .inner
        .lock()
        .await
        .accounts
        .iter()
        .map(|a| a.id.clone())
        .collect();
    for id in ids {
        stop_account_internal(&state, &app, &id).await;
    }
    Ok(true)
}

#[tauri::command]
async fn proxy_status(state: State<'_, AppState>) -> Result<ProxyState, String> {
    Ok(state.inner.lock().await.proxy_state.clone())
}

#[tauri::command]
async fn oauth_google_start(
    state: State<'_, AppState>,
    app: AppHandle,
    data: OAuthStartPayload,
) -> Result<Value, String> {
    let client_id = data.client_id.unwrap_or_default().trim().to_string();
    let mut client_secret = data.client_secret.unwrap_or_default().trim().to_string();
    if client_secret.is_empty() {
        if let Some(ref aid) = data.account_id {
            let g = state.inner.lock().await;
            if let Some(acct) = g.accounts.iter().find(|a| &a.id == aid) {
                if acct.oauth.client_id == client_id {
                    client_secret = acct.oauth.client_secret.clone();
                }
            }
        }
    }
    let proxy = ensure_proxy_ready(&state, &app).await.proxy;
    let app_for_win = app.clone();
    let tokens = start_google_oauth(
        client_id,
        client_secret,
        data.login_hint,
        proxy,
        |url| open_url_in_browser(url),
        move || show_main_window(&app_for_win),
    )
    .await?;
    Ok(serde_json::to_value(tokens).unwrap_or(Value::Null))
}

#[tauri::command]
async fn mail_list(
    state: State<'_, AppState>,
    app: AppHandle,
    account_id: String,
    folder: Option<String>,
) -> Result<Vec<MailSummary>, String> {
    let folder_key = folder.unwrap_or_else(|| "INBOX".into());
    {
        let g = state.inner.lock().await;
        if let Some(cached) = g.cache.get(&(account_id.clone(), folder_key.clone())) {
            return Ok(cached.clone());
        }
    }
    fetch_and_cache_folder(&state, &app, &account_id, &folder_key).await
}

#[tauri::command]
async fn mail_unified_inbox(state: State<'_, AppState>) -> Result<Vec<Value>, String> {
    let g = state.inner.lock().await;
    let mut all = Vec::new();
    for acct in &g.accounts {
        let status = g
            .statuses
            .get(&acct.id)
            .map(|(s, _)| s.as_str())
            .unwrap_or("offline");
        if let Some(list) = g.cache.get(&(acct.id.clone(), "INBOX".into())) {
            for m in list {
                let mut val = serde_json::to_value(m).unwrap_or(Value::Null);
                if let Some(obj) = val.as_object_mut() {
                    obj.insert("accountStatus".into(), json!(status));
                }
                all.push(val);
            }
        }
    }
    // 合并多账号收件箱后按时间倒序排列，再截断前 200 封，确保任意账号新拉取的邮件都在最前面
    all.sort_by(|a, b| {
        let da = a.get("date").and_then(|v| v.as_str()).unwrap_or("");
        let db = b.get("date").and_then(|v| v.as_str()).unwrap_or("");
        let ta = chrono::DateTime::parse_from_rfc3339(da).map(|dt| dt.timestamp());
        let tb = chrono::DateTime::parse_from_rfc3339(db).map(|dt| dt.timestamp());
        match (tb, ta) {
            (Ok(tb_ts), Ok(ta_ts)) => tb_ts.cmp(&ta_ts).then_with(|| db.cmp(da)),
            _ => db.cmp(da),
        }
    });
    all.truncate(200);
    Ok(all)
}

#[tauri::command]
async fn mail_unified_sent(
    state: State<'_, AppState>,
    app: AppHandle,
    refresh: Option<bool>,
) -> Result<Vec<Value>, String> {
    let force_refresh = refresh.unwrap_or(false);
    let account_ids: Vec<String> = {
        let g = state.inner.lock().await;
        g.accounts.iter().map(|a| a.id.clone()).collect()
    };
    let mut to_fetch = Vec::new();
    {
        let g = state.inner.lock().await;
        for id in &account_ids {
            if force_refresh || !g.cache.contains_key(&(id.clone(), "Sent".into())) {
                to_fetch.push(id.clone());
            }
        }
    }
    let futs = to_fetch.into_iter().map(|id| {
        let s = AppState {
            inner: state.inner.clone(),
        };
        let ap = app.clone();
        async move {
            let _ = tokio::time::timeout(
                std::time::Duration::from_secs(12),
                fetch_and_cache_folder(&s, &ap, &id, "Sent"),
            )
            .await;
        }
    });
    futures::future::join_all(futs).await;

    let g = state.inner.lock().await;
    let mut all = Vec::new();
    for acct in &g.accounts {
        let status = g
            .statuses
            .get(&acct.id)
            .map(|(s, _)| s.as_str())
            .unwrap_or("offline");
        if let Some(list) = g.cache.get(&(acct.id.clone(), "Sent".into())) {
            for m in list {
                let mut val = serde_json::to_value(m).unwrap_or(Value::Null);
                if let Some(obj) = val.as_object_mut() {
                    obj.insert("accountStatus".into(), json!(status));
                }
                all.push(val);
            }
        }
    }
    all.sort_by(|a, b| {
        let da = a.get("date").and_then(|v| v.as_str()).unwrap_or("");
        let db = b.get("date").and_then(|v| v.as_str()).unwrap_or("");
        let ta = chrono::DateTime::parse_from_rfc3339(da).map(|dt| dt.timestamp());
        let tb = chrono::DateTime::parse_from_rfc3339(db).map(|dt| dt.timestamp());
        match (tb, ta) {
            (Ok(tb_ts), Ok(ta_ts)) => tb_ts.cmp(&ta_ts).then_with(|| db.cmp(da)),
            _ => db.cmp(da),
        }
    });
    all.truncate(200);
    Ok(all)
}

#[tauri::command]
async fn mail_get(
    state: State<'_, AppState>,
    app: AppHandle,
    account_id: String,
    uid: u32,
    folder: Option<String>,
) -> Result<Value, String> {
    let folder_key = folder.unwrap_or_else(|| "INBOX".into());
    {
        let mut g = state.inner.lock().await;
        if let Some(cached) = g.body_cache.get(&(account_id.clone(), folder_key.clone(), uid)) {
            if !cached.html.contains("cid:") && !cached.html.contains("CID:") {
                return Ok(serde_json::to_value(cached).unwrap_or(Value::Null));
            }
        }
        if let Some(disk_cached) = g.store.load_mail_body(&account_id, &folder_key, uid) {
            if !disk_cached.html.contains("cid:") && !disk_cached.html.contains("CID:") {
                g.body_cache
                    .insert((account_id, folder_key, uid), disk_cached.clone());
                return Ok(serde_json::to_value(disk_cached).unwrap_or(Value::Null));
            }
        }
    }
    let full = with_account_session(&state, &app, &account_id, |session, acct| {
        let f = folder_key.clone();
        Box::pin(async move { get_full_mail(session, &acct, &f, uid).await })
    })
    .await?;
    {
        let mut g = state.inner.lock().await;
        g.store.save_mail_body(&account_id, &folder_key, uid, &full);
        g.body_cache
            .insert((account_id, folder_key, uid), full.clone());
    }
    Ok(serde_json::to_value(full).unwrap_or(Value::Null))
}

#[tauri::command]
async fn mail_mark(
    state: State<'_, AppState>,
    app: AppHandle,
    account_id: String,
    uid: u32,
    seen: bool,
    folder: Option<String>,
) -> Result<bool, String> {
    let folder_key = folder.unwrap_or_else(|| "INBOX".into());
    with_account_session(&state, &app, &account_id, |session, acct| {
        let f = folder_key.clone();
        Box::pin(async move { set_flag(session, &acct.provider, &f, uid, "\\Seen", seen).await })
    })
    .await?;
    {
        let mut g = state.inner.lock().await;
        if let Some(list) = g.cache.get_mut(&(account_id.clone(), folder_key.clone())) {
            if let Some(m) = list.iter_mut().find(|x| x.uid == uid) {
                m.seen = seen;
            }
            let updated = list.clone();
            g.store.save_list_cache(&account_id, &folder_key, &updated);
        }
    }
    if folder_key == "INBOX" {
        refresh_unread_badge(&state, &app).await;
    }
    Ok(true)
}

#[tauri::command]
async fn mail_flag(
    state: State<'_, AppState>,
    app: AppHandle,
    account_id: String,
    uid: u32,
    flagged: bool,
    folder: Option<String>,
) -> Result<bool, String> {
    let folder_key = folder.unwrap_or_else(|| "INBOX".into());
    with_account_session(&state, &app, &account_id, |session, acct| {
        let f = folder_key.clone();
        Box::pin(async move { set_flag(session, &acct.provider, &f, uid, "\\Flagged", flagged).await })
    })
    .await?;
    let mut g = state.inner.lock().await;
    if let Some(list) = g.cache.get_mut(&(account_id.clone(), folder_key.clone())) {
        if let Some(m) = list.iter_mut().find(|x| x.uid == uid) {
            m.flagged = flagged;
        }
        let updated = list.clone();
        g.store.save_list_cache(&account_id, &folder_key, &updated);
    }
    Ok(true)
}

#[tauri::command]
async fn mail_delete(
    state: State<'_, AppState>,
    app: AppHandle,
    account_id: String,
    uid: u32,
    folder: Option<String>,
) -> Result<bool, String> {
    let folder_key = folder.unwrap_or_else(|| "INBOX".into());
    with_account_session(&state, &app, &account_id, |session, acct| {
        let f = folder_key.clone();
        Box::pin(async move { remove_mail(session, &acct.provider, &f, uid).await })
    })
    .await?;
    {
        let mut g = state.inner.lock().await;
        if let Some(list) = g.cache.get_mut(&(account_id.clone(), folder_key.clone())) {
            list.retain(|x| x.uid != uid);
            let updated = list.clone();
            g.store.save_list_cache(&account_id, &folder_key, &updated);
        }
        g.body_cache.remove(&(account_id.clone(), folder_key.clone(), uid));
        g.store.remove_mail_body(&account_id, &folder_key, uid);
    }
    if folder_key == "INBOX" {
        refresh_unread_badge(&state, &app).await;
    }
    Ok(true)
}

#[tauri::command]
async fn mail_search(
    state: State<'_, AppState>,
    app: AppHandle,
    account_id: String,
    keyword: String,
    folder: Option<String>,
) -> Result<Vec<MailSummary>, String> {
    let folder_key = folder.unwrap_or_else(|| "INBOX".into());
    let kw = keyword.trim().to_string();
    if kw.is_empty() {
        return fetch_and_cache_folder(&state, &app, &account_id, &folder_key).await;
    }
    match with_account_session(&state, &app, &account_id, |session, acct| {
        let f = folder_key.clone();
        let k = kw.clone();
        Box::pin(async move { search_folder(session, &acct, &f, &k).await })
    })
    .await
    {
        Ok(list) => Ok(list),
        Err(_) => {
            let g = state.inner.lock().await;
            let lower = kw.to_lowercase();
            let list = g
                .cache
                .get(&(account_id, folder_key))
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .filter(|m| {
                    m.subject.to_lowercase().contains(&lower)
                        || m.from.to_lowercase().contains(&lower)
                })
                .collect();
            Ok(list)
        }
    }
}

#[tauri::command]
async fn mail_folders(
    state: State<'_, AppState>,
    app: AppHandle,
    account_id: String,
) -> Result<Vec<Value>, String> {
    let map = with_account_session(&state, &app, &account_id, |session, acct| {
        Box::pin(async move { Ok(resolve_folders(session, &acct.provider).await) })
    })
    .await?;
    Ok(vec![
        json!({ "key": "INBOX", "name": "收件箱", "box": map.inbox }),
        json!({ "key": "Sent", "name": "已发送", "box": map.sent }),
        json!({ "key": "Drafts", "name": "草稿箱", "box": map.drafts }),
        json!({ "key": "Trash", "name": "已删除", "box": map.trash }),
    ])
}

#[tauri::command]
async fn mail_send(
    state: State<'_, AppState>,
    app: AppHandle,
    account_id: String,
    mail: OutgoingMail,
) -> Result<Value, String> {
    let (mut account, proxy) = {
        let g = state.inner.lock().await;
        let acct = g
            .accounts
            .iter()
            .find(|a| a.id == account_id)
            .cloned()
            .ok_or_else(|| "账号不存在".to_string())?;
        (acct, g.proxy_state.proxy.clone())
    };
    let (result, raw_bytes, refreshed) = send_mail(&mut account, mail, proxy.as_ref()).await?;
    if refreshed {
        let mut g = state.inner.lock().await;
        if let Some(a) = g.accounts.iter_mut().find(|x| x.id == account_id) {
            a.oauth = account.oauth.clone();
            let snap = g.accounts.clone();
            g.store.save_accounts(&snap);
        }
    }
    // Gmail / QQ / 163 / 126 等主流邮箱 SMTP 发信后服务器会自动保存到「已发送」，仅自定义邮箱（custom）手动 APPEND，避免重复两份
    if account.provider == "custom" {
        let _ = with_account_session(&state, &app, &account_id, |session, acct| {
            let raw = raw_bytes.clone();
            Box::pin(async move { append_sent_message(session, &acct.provider, &raw).await })
        })
        .await;
    }
    // 清除该账号「已发送」缓存，确保切换到「已发送」时能立即拉取刚发出的邮件
    {
        let mut g = state.inner.lock().await;
        g.cache.remove(&(account_id.clone(), "Sent".into()));
    }
    Ok(result)
}

#[tauri::command]
fn mail_save_attachment(filename: String, base64: String) -> Value {
    use base64::engine::general_purpose::STANDARD as B64;
    use base64::Engine;
    let picked = rfd::FileDialog::new()
        .set_file_name(&filename)
        .save_file();
    let Some(path) = picked else {
        return json!({ "saved": false });
    };
    let Ok(bytes) = B64.decode(&base64) else {
        return json!({ "saved": false, "error": "invalid-base64" });
    };
    match fs::write(&path, bytes) {
        Ok(()) => json!({ "saved": true, "path": path.to_string_lossy() }),
        Err(_) => json!({ "saved": false, "error": "save-failed" }),
    }
}

#[tauri::command]
async fn mail_pick_attachments() -> Vec<Value> {
    tokio::task::spawn_blocking(|| {
        let Some(files) = rfd::FileDialog::new().pick_files() else {
            return Vec::new();
        };
        files
            .into_iter()
            .filter_map(|p| {
                let filename = p.file_name()?.to_string_lossy().to_string();
                let size = fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
                Some(json!({
                    "filename": filename,
                    "path": p.to_string_lossy().to_string(),
                    "size": size,
                }))
            })
            .collect()
    })
    .await
    .unwrap_or_default()
}

#[tauri::command]
fn mail_open_external(url: String) -> bool {
    open_url_in_browser(&url).is_ok()
}

#[tauri::command]
async fn drafts_list(state: State<'_, AppState>) -> Result<Vec<Value>, String> {
    Ok(state.inner.lock().await.store.load_drafts())
}

#[tauri::command]
async fn drafts_save(state: State<'_, AppState>, mut draft: Map<String, Value>) -> Result<Value, String> {
    let g = state.inner.lock().await;
    let mut list = g.store.load_drafts();
    let id = draft
        .get("id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    draft.insert("id".into(), json!(id));
    draft.insert("updatedAt".into(), json!(chrono::Utc::now().to_rfc3339()));
    let val = Value::Object(draft);
    if let Some(pos) = list.iter().position(|x| x.get("id").and_then(|v| v.as_str()) == Some(&id)) {
        list[pos] = val.clone();
    } else {
        list.push(val.clone());
    }
    g.store.save_drafts(&list);
    Ok(val)
}

#[tauri::command]
async fn drafts_delete(state: State<'_, AppState>, id: String) -> Result<bool, String> {
    let g = state.inner.lock().await;
    let list: Vec<Value> = g
        .store
        .load_drafts()
        .into_iter()
        .filter(|x| x.get("id").and_then(|v| v.as_str()) != Some(&id))
        .collect();
    g.store.save_drafts(&list);
    Ok(true)
}

#[tauri::command]
fn app_version() -> &'static str {
    updater::CURRENT_VERSION
}

#[tauri::command]
async fn update_check(state: State<'_, AppState>, app: AppHandle) -> Result<updater::UpdateInfo, String> {
    let proxy = ensure_proxy_ready(&state, &app).await.proxy;
    updater::check_for_update(proxy.as_ref()).await
}

#[tauri::command]
async fn update_install(state: State<'_, AppState>, app: AppHandle, download_url: String) -> Result<(), String> {
    let proxy = state.inner.lock().await.proxy_state.proxy.clone();
    updater::download_and_apply_update(&app, &download_url, proxy.as_ref()).await?;
    app.exit(0);
    Ok(())
}

#[tauri::command]
fn win_show(app: AppHandle) {
    show_main_window(&app);
}

#[tauri::command]
fn win_minimize(win: tauri::WebviewWindow) {
    let _ = win.minimize();
}

#[tauri::command]
fn win_toggle_maximize(win: tauri::WebviewWindow) {
    if win.is_maximized().unwrap_or(false) {
        let _ = win.unmaximize();
    } else {
        let _ = win.maximize();
    }
}

#[tauri::command]
fn win_close(win: tauri::WebviewWindow) {
    let _ = win.close();
}

#[tauri::command]
fn win_start_dragging(win: tauri::WebviewWindow) {
    let _ = win.start_dragging();
}

#[tauri::command]
fn window_hide_to_tray(app: tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
    }
}

#[tauri::command]
fn app_quit(app: tauri::AppHandle) {
    app.exit(0);
}

#[cfg(windows)]
fn to_wide_z(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Check whether MailClient is registered in HKCU\...\Run for Windows startup.
#[cfg(windows)]
fn autostart_is_enabled() -> bool {
    use std::ptr;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ,
    };
    let subkey = to_wide_z(r"Software\Microsoft\Windows\CurrentVersion\Run");
    let val_name = to_wide_z("PostBox");
    let mut hkey: HKEY = ptr::null_mut();
    let st = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_READ, &mut hkey) };
    if st != 0 || hkey.is_null() {
        return false;
    }
    let mut size: u32 = 0;
    let st = unsafe {
        RegQueryValueExW(
            hkey,
            val_name.as_ptr(),
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null_mut(),
            &mut size,
        )
    };
    unsafe { RegCloseKey(hkey) };
    st == 0 && size > 2
}

#[cfg(not(windows))]
fn autostart_is_enabled() -> bool {
    false
}

/// Enable or disable Windows startup via HKCU\Software\Microsoft\Windows\CurrentVersion\Run.
#[cfg(windows)]
fn autostart_set_enabled(enable: bool) -> Result<(), String> {
    use std::ptr;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegSetValueExW, HKEY, HKEY_CURRENT_USER,
        KEY_SET_VALUE, REG_OPTION_NON_VOLATILE, REG_SZ,
    };
    let subkey = to_wide_z(r"Software\Microsoft\Windows\CurrentVersion\Run");
    let val_name = to_wide_z("PostBox");
    let mut hkey: HKEY = ptr::null_mut();
    let st = unsafe {
        RegCreateKeyExW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            0,
            ptr::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_SET_VALUE,
            ptr::null(),
            &mut hkey,
            ptr::null_mut(),
        )
    };
    if st != 0 || hkey.is_null() {
        return Err(format!("无法打开启动项注册表（错误码 {st}）"));
    }
    let res = if enable {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let cmd = format!("\"{}\" --autostart", exe.display());
        let wide = to_wide_z(&cmd);
        let bytes_len = (wide.len() * 2) as u32;
        let st = unsafe {
            RegSetValueExW(
                hkey,
                val_name.as_ptr(),
                0,
                REG_SZ,
                wide.as_ptr() as *const u8,
                bytes_len,
            )
        };
        if st == 0 { Ok(()) } else { Err(format!("写入启动项失败（错误码 {st}）")) }
    } else {
        let st = unsafe { RegDeleteValueW(hkey, val_name.as_ptr()) };
        // ERROR_FILE_NOT_FOUND (2) means already removed
        if st == 0 || st == 2 { Ok(()) } else { Err(format!("移除启动项失败（错误码 {st}）")) }
    };
    unsafe { RegCloseKey(hkey) };
    res
}

#[cfg(not(windows))]
fn autostart_set_enabled(_enable: bool) -> Result<(), String> {
    Err("仅支持 Windows 开机启动".to_string())
}

static PREVIEW_UPDATE_PENDING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[tauri::command]
fn consume_preview_update() -> bool {
    PREVIEW_UPDATE_PENDING.swap(false, std::sync::atomic::Ordering::SeqCst)
}

#[tauri::command]
fn autostart_get() -> bool {
    autostart_is_enabled()
}

#[tauri::command]
fn autostart_set(enable: bool) -> Result<bool, String> {
    autostart_set_enabled(enable)?;
    Ok(autostart_is_enabled())
}

#[tauri::command]
async fn open_data_dir(state: State<'_, AppState>) -> Result<Value, String> {
    let dir = state.inner.lock().await.data_dir.clone();
    match open_dir_in_explorer(&dir) {
        Ok(()) => Ok(json!({ "ok": true, "path": dir.to_string_lossy() })),
        Err(_) => Ok(json!({ "ok": false, "error": "open-failed" })),
    }
}

fn build_tray_menu(app: &AppHandle, en: bool) -> tauri::Result<Menu<tauri::Wry>> {
    let show_item = MenuItem::with_id(app, "show", if en { "Open / Show" } else { "打开 / 显示" }, true, None::<&str>)?;
    let open_dir_item = MenuItem::with_id(app, "open_dir", if en { "Open Data Folder" } else { "打开数据目录" }, true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, "quit", if en { "Quit" } else { "退出" }, true, None::<&str>)?;
    Menu::with_items(app, &[&show_item, &open_dir_item, &sep, &quit_item])
}

/// Sync native window title, tray tooltip, tray menu, and toast display name to the active language.
fn apply_window_and_tray_locale(app: &AppHandle, data_dir: &std::path::Path, en: bool) {
    let title = if en { "PostBox" } else { "轻邮" };
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.set_title(title);
    }
    if let Some(tray) = app.tray_by_id("main-tray") {
        let _ = tray.set_tooltip(Some(title));
        if let Ok(menu) = build_tray_menu(app, en) {
            let _ = tray.set_menu(Some(menu));
        }
    }
    ensure_toast_aumid(data_dir, en);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            show_main_window(app);
            if args.iter().any(|a| a == "--preview-update") {
                let _ = app.emit("preview-update", ());
            }
            if let Some((account_id, uid)) = parse_toast_launch_args(&args) {
                let _ = app.emit("notification-click", json!({ "accountId": account_id, "uid": uid }));
            }
        }))
        .setup(|app| {
            let user_dir = resolve_user_data_dir(app.handle());
            let en = tray_is_english(&user_dir);
            ensure_toast_aumid(&user_dir, en);
            let store = AccountStore::new(&user_dir);
            let accounts = store.load_accounts();
            let cache = store.load_all_list_caches();
            let app_state = AppState {
                inner: Arc::new(Mutex::new(InnerState {
                    store,
                    data_dir: user_dir.clone(),
                    accounts,
                    statuses: HashMap::new(),
                    cache,
                    body_cache: HashMap::new(),
                    sessions: HashMap::new(),
                    poll_tasks: HashMap::new(),
                    proxy_state: ProxyState::detecting(),
                    proxy_detecting: false,
                })),
            };
            app.manage(app_state.clone());

            let tray_menu = build_tray_menu(app.handle(), en)?;

            let mut tray_builder = TrayIconBuilder::with_id("main-tray")
                .menu(&tray_menu)
                .tooltip(if en { "PostBox" } else { "轻邮" })
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_main_window(app),
                    "open_dir" => {
                        let st = app.state::<AppState>().inner().clone();
                        tauri::async_runtime::spawn(async move {
                            let dir = st.inner.lock().await.data_dir.clone();
                            let _ = open_dir_in_explorer(&dir);
                        });
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                });

            let app_icon = tauri::image::Image::from_bytes(include_bytes!("../icons/icon.png"))
                .ok()
                .or_else(|| app.default_window_icon().cloned());
            if let Some(icon) = app_icon {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.set_icon(icon.clone());
                }
                tray_builder = tray_builder.icon(icon);
            }
            let _ = tray_builder.build(app);
            apply_window_and_tray_locale(app.handle(), &user_dir, en);

            // 开机自启（带 --autostart 参数）时静默缩到托盘，后台照常收信
            if std::env::args().any(|a| a == "--autostart") {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.hide();
                }
            } else if std::env::args().any(|a| a == "--preview-update") {
                PREVIEW_UPDATE_PENDING.store(true, std::sync::atomic::Ordering::SeqCst);
            }

            // 启动后异步探测代理并启动所有账号
            let app_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let _ = ensure_proxy_ready(&app_state, &app_handle).await;
                let ids: Vec<String> = app_state
                    .inner
                    .lock()
                    .await
                    .accounts
                    .iter()
                    .map(|a| a.id.clone())
                    .collect();
                for id in ids {
                    let _ = start_account_internal(&app_state, &app_handle, &id).await;
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.app_handle().emit("close-requested", ());
            }
        })
        .invoke_handler(tauri::generate_handler![
            accounts_list,
            accounts_presets,
            accounts_add,
            accounts_remove,
            accounts_update,
            accounts_reorder,
            prefs_get,
            prefs_set,
            accounts_start,
            accounts_stop,
            accounts_start_all,
            accounts_stop_all,
            proxy_status,
            oauth_google_start,
            mail_list,
            mail_unified_inbox,
            mail_unified_sent,
            mail_get,
            mail_mark,
            mail_flag,
            mail_delete,
            mail_search,
            mail_folders,
            mail_send,
            mail_save_attachment,
            mail_pick_attachments,
            mail_open_external,
            drafts_list,
            drafts_save,
            drafts_delete,
            open_data_dir,
            autostart_get,
            autostart_set,
            consume_preview_update,
            app_version,
            update_check,
            update_install,
            win_show,
            win_minimize,
            win_toggle_maximize,
            win_close,
            win_start_dragging,
            window_hide_to_tray,
            app_quit,
        ])
        .run(tauri::generate_context!())
        .expect("error while running PostBox");
}
