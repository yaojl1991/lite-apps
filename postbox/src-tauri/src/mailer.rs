use crate::imap_client::ensure_fresh_token;
use crate::proxy::{start_local_forwarder, ProxyConfig};
use crate::store::Account;
use lettre::message::{Attachment, Mailbox, MultiPart, SinglePart};
use lettre::transport::smtp::authentication::{Credentials, Mechanism};
use lettre::transport::smtp::client::{Tls, TlsParameters};
use lettre::{AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor};
use serde::Deserialize;
use serde_json::{json, Value};
use std::fs;
use std::time::Duration;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutgoingAttachment {
    pub filename: String,
    pub path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutgoingMail {
    pub to: String,
    #[serde(default)]
    pub cc: Option<String>,
    #[serde(default)]
    pub subject: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub html: Option<String>,
    #[serde(default)]
    pub attachments: Vec<OutgoingAttachment>,
}

fn add_recipients(
    mut builder: lettre::message::MessageBuilder,
    raw: &str,
    is_cc: bool,
) -> Result<lettre::message::MessageBuilder, String> {
    for part in raw
        .split([',', ';', '，', '；', '\n', '\r'])
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        let mb: Mailbox = part
            .parse()
            .map_err(|_| format!("收件人地址格式不正确: {part}"))?;
        builder = if is_cc { builder.cc(mb) } else { builder.to(mb) };
    }
    Ok(builder)
}

pub async fn send_mail(
    account: &mut Account,
    mail: OutgoingMail,
    proxy: Option<&ProxyConfig>,
) -> Result<(Value, Vec<u8>, bool), String> {
    let (fresh_tok, token_refreshed) = ensure_fresh_token(account, proxy).await?;

    let from_str = if account.name.trim().is_empty() {
        account.email.clone()
    } else {
        format!("\"{}\" <{}>", account.name.replace('"', ""), account.email)
    };
    let from_mb: Mailbox = from_str
        .parse()
        .or_else(|_| account.email.parse::<Mailbox>())
        .map_err(|_| "发件人邮箱格式不正确".to_string())?;

    let mut builder = Message::builder()
        .from(from_mb)
        .subject(mail.subject.as_deref().filter(|s| !s.is_empty()).unwrap_or("(无主题)"));

    builder = add_recipients(builder, &mail.to, false)?;
    if let Some(ref cc) = mail.cc {
        if !cc.trim().is_empty() {
            builder = add_recipients(builder, cc, true)?;
        }
    }

    let text_part = SinglePart::plain(mail.text.unwrap_or_default());
    let body_part = if let Some(html) = mail.html.filter(|h| !h.is_empty()) {
        MultiPart::alternative()
            .singlepart(text_part)
            .singlepart(SinglePart::html(html))
    } else {
        MultiPart::mixed().singlepart(text_part)
    };

    let email_msg = if mail.attachments.is_empty() {
        builder.multipart(body_part).map_err(|e| format!("构造邮件失败: {e}"))?
    } else {
        let mut mixed = MultiPart::mixed().multipart(body_part);
        for att in &mail.attachments {
            let bytes = fs::read(&att.path)
                .map_err(|e| format!("读取附件 {} 失败: {e}", att.filename))?;
            let ct = "application/octet-stream".parse().unwrap();
            mixed = mixed.singlepart(Attachment::new(att.filename.clone()).body(bytes, ct));
        }
        builder.multipart(mixed).map_err(|e| format!("构造带附件邮件失败: {e}"))?
    };

    let raw_bytes = email_msg.formatted();

    let smtp_host = account.smtp.host.clone();
    let smtp_port = account.smtp.port;
    let secure = account.smtp.secure;

    let _forwarder = if let Some(p) = proxy {
        Some(start_local_forwarder(smtp_host.clone(), smtp_port, p.clone()).await?)
    } else {
        None
    };

    let (connect_host, connect_port) = if let Some(ref f) = _forwarder {
        ("127.0.0.1".to_string(), f.port)
    } else {
        (smtp_host.clone(), smtp_port)
    };

    let mut tls_builder = TlsParameters::builder(smtp_host.clone());
    if account.tls_insecure {
        tls_builder = tls_builder.dangerous_accept_invalid_certs(true);
    }
    let tls_params = tls_builder.build_rustls().map_err(|e| format!("TLS 参数错误: {e}"))?;

    let mut transport_builder = if secure {
        AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(&connect_host)
            .port(connect_port)
            .tls(Tls::Wrapper(tls_params))
    } else {
        AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(&connect_host)
            .port(connect_port)
            .tls(Tls::Opportunistic(tls_params))
    };

    transport_builder = transport_builder.timeout(Some(Duration::from_secs(30)));

    if account.auth_type == "oauth2" {
        let tok = fresh_tok.unwrap_or_else(|| account.oauth.access_token.clone());
        transport_builder = transport_builder
            .credentials(Credentials::new(account.email.clone(), tok))
            .authentication(vec![Mechanism::Xoauth2]);
    } else {
        transport_builder = transport_builder.credentials(Credentials::new(
            account.email.clone(),
            account.password.clone(),
        ));
    }

    let mailer = transport_builder.build();
    let resp = mailer
        .send(email_msg)
        .await
        .map_err(|e| format!("发送邮件失败: {e}"))?;

    let msg_id = resp.message().collect::<Vec<_>>().join(" ");
    Ok((json!({ "messageId": msg_id, "response": "OK" }), raw_bytes, token_refreshed))
}
