# lite-apps

**三个轻量、离线优先的桌面小工具：秘记 LockNote、轻邮 PostBox 与简贴 ClipBox。秘记与简贴支持 Windows / macOS，轻邮支持 Windows。免安装、双击即用。**

[![Platform](https://img.shields.io/badge/平台-Windows%20%7C%20macOS-blue)](https://github.com/yaojl1991/lite-apps/releases)
[![Tauri](https://img.shields.io/badge/构建-Tauri-orange)](https://github.com/yaojl1991/lite-apps/releases)
[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](https://github.com/the-shop/mitnc/blob/main/LICENSE)

👉 **[前往 Releases 下载最新版](https://github.com/yaojl1991/lite-apps/releases)**（Windows 首次打开若被拦截，点「更多信息 → 仍要运行」；macOS 首次打开请右键点应用图标 →「打开」）

---

## 秘记 LockNote

**离线加密的本地文本管理工具，把 txt 配置、域名、服务器信息和账号密码收进一个随身小匣子。**

- 两栏布局：左目录树 + 待办事项，右整文件内容，默认只读、点编辑才改
- 全文搜索高亮、隐私目录密码、回收站、拖拽排序
- 数据本地 AES-256-GCM 加密，支持口令加密备份与便携模式
- 中英文切换、深浅模式、应用内检查并下载更新

![秘记 LockNote 主界面](locknote/docs/screenshots/main-light.png)

📖 [使用说明](locknote/README.md) · ⬇️ [下载最新版 locknote-v0.0.12（Windows：LockNote.exe / macOS：LockNote-macOS.zip）](https://github.com/yaojl1991/lite-apps/releases/tag/locknote-v0.0.12)

## 轻邮 PostBox

**把常用邮箱集中到一个轻量、安静、不折腾的桌面窗口里：多账号同时在线收发，本地加密保存凭据。**

- Gmail、QQ 邮箱、网易 163 / 126 及自定义 IMAP/SMTP 多账号同时在线
- 全部收件箱 / 星标 / 单账号文件夹三种视图，搜索、附件、本地草稿
- 凭据经 Windows DPAPI 本地加密，自动代理适配
- 托盘常驻、新邮件通知、中英文切换、应用内检查并下载更新

![轻邮 PostBox 主界面](postbox/docs/screenshots/main-light.png)

📖 [使用说明](postbox/README.md) · ⬇️ [下载最新版 postbox-v0.0.6（Windows：PostBox.exe）](https://github.com/yaojl1991/lite-apps/releases/tag/postbox-v0.0.6)

## 简贴 ClipBox

**轻量、离线优先的剪贴板管理器（Windows / macOS）：自动记录文本与图片历史，快捷键一键呼出，数据只存本机。**

- 原生事件监听（零轮询），自动记录文本与图片，右键大图预览
- 默认 `Alt+C` 全局呼出，支持 `Alt+V`、`Ctrl+Shift+V`、`Win+V` 与自定义快捷键
- 左键点击即复制，右键支持「复制并粘贴」「查看图片」「删除」
- 手动添加常用文字/图片并固定保留（不参与上限淘汰、清空时可保留）、深浅模式、托盘常驻，历史上限 100~1000 条
- 应用内检查并下载更新

![简贴 ClipBox 主界面](clipbox/docs/screenshots/main-light.png)

📖 [使用说明](clipbox/README.md) · ⬇️ [下载最新版 clipbox-v0.0.4（Windows：ClipBox.exe / macOS：ClipBox-macOS.zip）](https://github.com/yaojl1991/lite-apps/releases/tag/clipbox-v0.0.4)

---

## 说明

- 三个应用均为免安装单文件程序。秘记与简贴支持 Windows / macOS，轻邮支持 Windows。数据不上传到作者的服务器；轻邮仅与你配置的邮箱服务商通信。
- 数据位置：秘记默认在 `%APPDATA%\LockNote\`（macOS 在 `~/Library/Application Support/com.file.manager/`，也可开启便携模式随程序保存）；轻邮在 `%APPDATA%\PostBox\`；简贴在 `%APPDATA%\ClipboardManager\`。程序是单文件，数据目录与程序分开，换电脑时按各应用说明迁移数据目录即可。
- Release 按应用分开打 tag：秘记为 `locknote-v*`，轻邮为 `postbox-v*`，简贴为 `clipbox-v*`，下载时认准对应应用的最新版。秘记 Windows 版为 `LockNote.exe`。
- 三个应用都支持应用内检查并下载更新，装好后不用再回来手动下载。

## 协议

本仓库采用 [MIT + NO CLAUDE License（MITNC-1.0）](LICENSE)：MIT 式许可，任何人可免费使用、修改和商用，唯独排除 Anthropic 及其 Claude 系列产品与爬虫。详见 [LICENSE](LICENSE) 文件。
