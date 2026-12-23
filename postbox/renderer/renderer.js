// renderer.js
// 界面逻辑（Muse 风格三栏，效果图同款布局，接真实 IMAP/SMTP 后端，不用假数据）。
// 视图：
//   1) “全部收件箱”：所有已在线账号的 INBOX 合并，先按左侧账号顺序、再按时间倒序；
//   2) “星标邮件”：全部收件箱里打了服务器星标（IMAP \Flagged）的邮件；
//   3) “单个账号 + 文件夹”：只看该账号的某个文件夹。
// 切换账号/文件夹不会停掉其他账号的轮询——轮询在主进程里按账号独立跑。
// 持久保存（存在本地 userData/prefs.json 与 accounts.json，重启还在）：
//   深浅模式选择、账号顺序、星标（服务器 \Flagged 标记，换设备也认）。
'use strict';

const $ = (id) => document.getElementById(id);
const api = window.mailAPI;
const t = (k, p) => (window.I18N && window.I18N.t ? window.I18N.t(k, p) : k);

let accounts = [];
let presets = [];
let prefs = {};
let pendingOAuth = null; // 已有账号重新授权后，等待保存的凭据和令牌。
// 如需内置 Gmail OAuth 凭据，可在本地打包前填入或直接在「高级设置」里填写自己的 Google 桌面应用凭据（仓库不保存密钥）。
const BUILTIN_GOOGLE_OAUTH = { clientId: '', clientSecret: '' };
let currentView = { type: 'unified' }; // unified | starred | account
let currentFolderKey = 'INBOX';
let baseList = [];   // 当前视图加载到的邮件（未加未读/星标筛选）
let currentMail = null; // 当前打开的完整邮件
let selectedKey = null;
let selectedKeys = new Set();
let lastAnchorKey = null;
let listFilter = 'all'; // all | unread | starred，叠加在当前视图上
let query = '';
let folderCache = new Map(); // accountId -> [{key,name}]
// 账号文件夹默认清单与辅助函数（用于右键菜单及当前文件夹显示）
const INBOX_ICON_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.2 9.5h3.2l1 1.8h3.2l1-1.8h3.2"/><path d="M3.2 3.2h9.6l1.4 6.3v3a1 1 0 0 1-1 1H2.8a1 1 0 0 1-1-1v-3l1.4-6.3z"/></svg>';
const SENT_ICON_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2L7.2 8.8"/><path d="M14 2L9.6 14l-2.4-5.2L2 6.4 14 2z"/></svg>';
const DRAFT_ICON_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.3 2.5a1.5 1.5 0 0 1 2.2 2.2L6 12.2l-3.2.8.8-3.2 7.7-7.3z"/></svg>';
const TRASH_ICON_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4.2h11M6 4.2V2.7a.7.7 0 0 1 .7-.7h2.6a.7.7 0 0 1 .7.7v1.5M4.2 4.2l.6 8.4a1.2 1.2 0 0 0 1.2 1.1h4a1.2 1.2 0 0 0 1.2-1.1l.6-8.4M6.6 6.8v4.2M9.4 6.8v4.2"/></svg>';

function defaultFolders() {
  return [
    { key: 'INBOX', name: t('folderInbox'), icon: INBOX_ICON_SVG },
    { key: 'Sent', name: t('folderSent'), icon: SENT_ICON_SVG },
    { key: 'Drafts', name: t('folderDrafts'), icon: DRAFT_ICON_SVG },
    { key: 'Trash', name: t('folderTrash'), icon: TRASH_ICON_SVG },
  ];
}
function getAccountFolders(accountId) {
  const list = folderCache.get(accountId);
  if (!list || !list.length) return defaultFolders();
  return list.map((f) => ({
    key: f.key,
    name: f.name,
    icon: f.key === 'INBOX' ? '↓' : f.key === 'Sent' ? '↑' : f.key === 'Drafts' ? '✎' : '⌫',
  }));
}
function folderNameOf(accountId, folderKey) {
  const hit = getAccountFolders(accountId).find((f) => f.key === folderKey);
  return hit ? hit.name : folderKey;
}
let searchTimer = null;

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDate = (iso) => { try { return new Date(iso).toLocaleString(window.I18N && window.I18N.getLang() === 'en' ? 'en-US' : 'zh-CN'); } catch (_) { return iso || ''; } };
function statusLabelOf(st) {
  const map = { online: 'statusOnline', offline: 'statusOffline', connecting: 'statusConnecting', error: 'statusError' };
  return map[st] ? t(map[st]) : (st || t('statusOffline'));
}
const keyOf = (m) => m.accountId + ':' + m.uid;
// 邮件摘要里的 from 常是 "名字 <地址>"，拆开显示。
function splitFrom(from) {
  const m = String(from || '').match(/^(.*?)<([^>]+)>\s*$/);
  if (m) return { name: (m[1].trim().replace(/^"|"$/g, '') || m[2]), addr: m[2] };
  return { name: String(from || t('noSender')), addr: '' };
}
// 服务商徽标（颜色/字母/简称），与效果图一致。
function providerMeta(p) {
  const meta = {
    gmail: { badge: 'G', color: '#d93025', tag: 'Gmail', cls: 'gmail' },
    qq: { badge: 'Q', color: '#0b84d6', tag: 'QQ', cls: 'qq' },
    '163': { badge: '163', color: '#c81623', tag: t('neteaseTag'), cls: 'netease' },
    '126': { badge: '126', color: '#c81623', tag: t('neteaseTag'), cls: 'netease' },
    custom: { badge: '@', color: '#6d5cff', tag: 'IMAP', cls: 'custom' },
  };
  return meta[p] || meta.custom;
}
function accountOf(id) { return accounts.find((a) => a.id === id) || {}; }
function intervalLabel(a) {
  const sec = Number(a.pollSeconds) || 0;
  if (!sec) return t('intervalManual');
  if (sec < 60) return t('intervalSec', { sec });
  return t('intervalMin', { min: Math.round(sec / 60) });
}
function intervalMinutes(sec) {
  if (!sec) return 0;
  return [1, 2, 5, 15, 30, 60].includes(Math.round(sec / 60)) ? Math.round(sec / 60) : 5;
}
function intervalOptionsHtml(currentMin) {
  const opts = [
    { value: 1, label: t('optMin1') }, { value: 2, label: t('optMin2') },
    { value: 5, label: t('optMin5') }, { value: 15, label: t('optMin15') },
    { value: 30, label: t('optMin30') }, { value: 60, label: t('optHour1') },
    { value: 0, label: t('optManual') },
  ];
  return opts.map((o) => '<option value="' + o.value + '"' + (o.value === currentMin ? ' selected' : '') + '>' + o.label + '</option>').join('');
}

let toastTimer = null;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}

let loadingDepth = 0;
function showLoading(text) {
  loadingDepth++;
  const el = $('loadingOverlay');
  const txt = $('loadingText');
  if (txt) txt.textContent = text || t('processing');
  if (el) el.classList.add('show');
}
function hideLoading() {
  loadingDepth = Math.max(0, loadingDepth - 1);
  if (loadingDepth === 0) {
    const el = $('loadingOverlay');
    if (el) el.classList.remove('show');
  }
}
async function withLoading(text, fn) {
  const start = Date.now();
  showLoading(text);
  try { return await fn(); }
  finally {
    const elapsed = Date.now() - start;
    if (elapsed < 180) await new Promise((r) => setTimeout(r, 180 - elapsed));
    hideLoading();
  }
}

/* ---------- 深浅模式（标题栏单按钮切换，样式与文件管理器一致，选择持久保存） ---------- */
const THEME_ICON_SUN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
const THEME_ICON_MOON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/></svg>';
function isDarkActive(choice) {
  if (choice === 'dark') return true;
  if (choice === 'light') return false;
  return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
}
function applyTheme(choice) {
  if (choice === 'auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', choice);
  const darkNow = isDarkActive(choice);
  document.documentElement.classList.toggle('is-dark', darkNow);
  const btn = $('btnTheme');
  if (btn) {
    btn.innerHTML = darkNow ? THEME_ICON_SUN : THEME_ICON_MOON;
    btn.title = darkNow ? t('toLightMode') : t('toDarkMode');
  }
}
async function setTheme(choice) {
  applyTheme(choice);
  prefs.theme = choice;
  try { await api.setPrefs({ theme: choice }); } catch (_) { /* 保存失败不影响当前显示 */ }
}
if ($('btnTheme')) {
  $('btnTheme').addEventListener('click', () => {
    setTheme(isDarkActive(prefs.theme || 'auto') ? 'light' : 'dark');
  });
}

function syncLanguageUI() {
  if (!window.I18N) return;
  const lang = window.I18N.getLang();
  const btn = $('btnLanguage');
  if (btn) {
    btn.textContent = lang === 'en' ? 'EN' : 'ZH';
    btn.setAttribute('data-lang', lang);
  }
  const menu = $('langMenu');
  if (menu) {
    menu.querySelectorAll('button[data-lang]').forEach((item) => {
      const active = item.getAttribute('data-lang') === lang;
      item.classList.toggle('active', active);
      item.setAttribute('aria-checked', active ? 'true' : 'false');
    });
  }
}
function closeLanguageMenu() {
  const menu = $('langMenu');
  const btn = $('btnLanguage');
  if (menu) menu.classList.remove('open');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}
function applyLanguage() {
  if (window.I18N) window.I18N.applyStatic(document);
  applyTheme(prefs.theme || 'auto');
  applyNotifyToggle();
  syncLanguageUI();
  renderSide();
  renderList();
  renderRead(currentMail);
}
if ($('btnLanguage') && $('langMenu')) {
  $('btnLanguage').addEventListener('click', (e) => {
    e.stopPropagation();
    const open = $('langMenu').classList.toggle('open');
    $('btnLanguage').setAttribute('aria-expanded', open ? 'true' : 'false');
  });
  $('langMenu').addEventListener('click', (e) => {
    const item = e.target.closest('button[data-lang]');
    if (!item || !window.I18N) return;
    const next = item.getAttribute('data-lang');
    closeLanguageMenu();
    if (next !== window.I18N.getLang() || window.I18N.getPreference() !== next) {
      window.I18N.setPreference(next);
      prefs.language = next;
      if (api.setPrefs) api.setPrefs({ language: next }).catch(() => {});
      applyLanguage();
    }
  });
  document.addEventListener('click', (e) => {
    if ($('langWrap') && !$('langWrap').contains(e.target)) closeLanguageMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && $('langMenu').classList.contains('open')) closeLanguageMenu();
  });
}
if (window.I18N) window.I18N.applyStatic(document);
syncLanguageUI();

/* ---------- 新邮件通知开关（顶栏铃铛），默认开，存 prefs.json ---------- */
function notificationsOn() { return prefs.notificationsEnabled !== false; }
function applyNotifyToggle() {
  const btn = $('notifyToggle');
  if (!btn) return;
  btn.setAttribute('aria-pressed', notificationsOn() ? 'true' : 'false');
  btn.title = notificationsOn() ? t('notifyOnTitle') : t('notifyOffTitle');
}
let audioCtx = null;
function ensureAudioCtx() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  if (!audioCtx) audioCtx = new AC();
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return audioCtx;
}
document.addEventListener('pointerdown', () => { ensureAudioCtx(); }, { once: true });

// 合成柔和清脆的双音提示音，无需外部音频文件
function playNewMailSound() {
  try {
    const ctx = ensureAudioCtx();
    if (!ctx) return;
    const now = ctx.currentTime;
    const notes = [
      { freq: 1046.5, start: 0, dur: 0.22, gain: 0.16 },     // C6
      { freq: 1318.5, start: 0.11, dur: 0.32, gain: 0.18 },  // E6
    ];
    for (const n of notes) {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(n.freq, now + n.start);
      g.gain.setValueAtTime(0.0001, now + n.start);
      g.gain.exponentialRampToValueAtTime(n.gain, now + n.start + 0.018);
      g.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.dur);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(now + n.start);
      osc.stop(now + n.start + n.dur + 0.02);
    }
  } catch (_) {}
}

async function setNotifications(enabled, silentToast = false) {
  prefs.notificationsEnabled = enabled;
  applyNotifyToggle();
  if (enabled) {
    if (!silentToast) playNewMailSound();
    if (window.Notification && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }
  }
  try { await api.setPrefs({ notificationsEnabled: enabled }); } catch (_) { /* 保存失败不影响当前显示 */ }
  if (!silentToast) toast(enabled ? t('notifyTurnedOn') : t('notifyTurnedOff'));
}
const notifyToggleBtn = $('notifyToggle');
if (notifyToggleBtn) notifyToggleBtn.addEventListener('click', () => setNotifications(!notificationsOn()));

/* ---------- 左栏 ---------- */
let proxyInfo = null; // 主进程自动探测到的代理状态（只读显示，无手动配置入口）
function renderSide() {
  const syncEl = $('syncNoteText');
  if (syncEl) {
    const base = accounts.length === 0
      ? t('noAccountsHint')
      : t('accountsSyncSummary', { count: accounts.length });
    syncEl.textContent = base + t('networkLine', { text: proxyInfo ? proxyInfo.text : t('detectingProxy') });
  }
  const nav = $('sideNav');
  const unread = baseList.filter((m) => !m.seen).length;
  const starredCount = baseList.filter((m) => m.flagged).length;
  // 星标数用全部收件箱缓存算更准；这里 baseList 在星标视图下本身就是星标集，取大值兜底。
  nav.innerHTML =
    '<button type="button" class="nav-item' + (currentView.type === 'unified' && !query ? ' active' : '') + '" data-nav="unified">✉ ' + t('unifiedInbox') +
      (unread ? '<span class="cnt">' + unread + '</span>' : '') + '</button>' +
    '<button type="button" class="nav-item' + (currentView.type === 'starred' && !query ? ' active' : '') + '" data-nav="starred">' + t('starredMails') +
      (starredCount ? '<span class="cnt dim">' + starredCount + '</span>' : '') + '</button>' +
    '<button type="button" class="nav-item' + (currentView.type === 'sent' && !query ? ' active' : '') + '" data-nav="sent">' + SENT_ICON_SVG + '<span>' + t('folderSent') + '</span></button>';

  const box = $('accounts');
  box.innerHTML = accounts.map((a) => {
    const meta = providerMeta(a.provider);
    const acctActive = currentView.type === 'account' && currentView.accountId === a.id && !query;
    const subParts = [];
    if (acctActive && currentFolderKey !== 'INBOX') subParts.push(esc(folderNameOf(a.id, currentFolderKey)));
    if (a.lastError) subParts.push(esc(a.lastError.slice(0, 30)));
    const statusLabel = statusLabelOf(a.status);
    return '<div class="account" data-acct="' + a.id + '" draggable="true">' +
      '<button type="button" class="acct-head' + (acctActive ? ' active' : '') + '" data-acct-head="' + a.id + '" aria-label="' + esc(t('acctHeadAria', { name: a.name, email: a.email })) + '" title="' + esc(t('acctHeadTitle', { interval: intervalLabel(a), status: statusLabel })) + '">' +
        '<span class="drag-handle" data-drag-handle="1" aria-hidden="true" title="' + esc(t('dragReorderTitle')) + '">⋮⋮</span>' +
        '<span class="acct-badge ' + meta.cls + '">' + meta.badge + '</span>' +
        '<span class="acct-meta"><span class="acct-name">' + esc(a.name) + '</span><span class="acct-addr">' + esc(a.email) + '</span>' +
        (subParts.length ? '<span class="acct-interval">' + subParts.join(' · ') + '</span>' : '') + '</span>' +
        '<span class="dot ' + (a.status || 'offline') + '" title="' + esc(statusLabel) + '"></span>' +
      '</button></div>';
  }).join('');
  // 发件账号下拉：跟随账号顺序
  const sel = $('cFrom');
  const cur = sel.value;
  sel.innerHTML = accounts.map((a) => '<option value="' + a.id + '">' + esc(a.name) + '（' + esc(a.email) + '）</option>').join('');
  if (cur && accounts.some((a) => a.id === cur)) sel.value = cur;
}

async function loadFoldersFor(accountId) {
  try {
    const folders = await api.listFolders(accountId);
    folderCache.set(accountId, folders);
    renderSide();
  } catch (_) { /* 离线账号先只显示收件箱 */ }
}

async function refreshAccounts() {
  accounts = await api.listAccounts();
  renderSide();
  for (const a of accounts) {
    if (!folderCache.has(a.id)) loadFoldersFor(a.id);
  }
}

/* ---------- 中栏：邮件列表 ---------- */
function viewList() {
  const q = query.toLowerCase();
  return baseList.filter((m) => {
    if (listFilter === 'unread' && m.seen) return false;
    if (listFilter === 'starred' && !m.flagged) return false;
    if (q) {
      const hay = ((m.subject || '') + ' ' + (m.from || '') + ' ' + (m.to || '')).toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}
function renderList() {
  const list = viewList();
  const baseUnread = baseList.filter((m) => !m.seen).length;
  const baseStarred = baseList.filter((m) => m.flagged).length;
  $('filterCountAll').textContent = baseList.length;
  $('filterCountUnread').textContent = baseUnread;
  $('filterCountStarred').textContent = baseStarred;
  const isSentTab = currentView.type === 'sent' || (currentView.type === 'account' && currentFolderKey === 'Sent');
  document.querySelectorAll('[data-filter]').forEach((b) => {
    const f = b.getAttribute('data-filter');
    const active = isSentTab ? f === 'sent' : f === listFilter;
    b.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  const unread = list.filter((m) => !m.seen).length;
  let sub;
  if (listFilter === 'unread') sub = t('subUnread', { count: list.length });
  else if (listFilter === 'starred') sub = t('subStarred', { count: list.length }) + (unread ? t('subUnreadSuffix', { unread }) : '');
  else sub = t('subAll', { count: list.length }) + (unread ? t('subUnreadSuffix', { unread }) : '');
  $('listSub').textContent = selectedKeys.size > 1
    ? t('selectedCountSub', { count: selectedKeys.size })
    : sub + (query ? t('subQuerySuffix', { query }) : '');
  const batchDelBtn = $('batchDelBtn');
  if (batchDelBtn) {
    batchDelBtn.hidden = selectedKeys.size <= 1;
    if (selectedKeys.size > 1) {
      batchDelBtn.textContent = t(inTrashView() ? 'batchPurgeBtn' : 'batchDeleteBtn', { count: selectedKeys.size });
    }
  }
  $('markAllBtn').hidden = !(baseUnread && selectedKeys.size <= 1);

  const el = $('list');
  if (!list.length) {
    const emptyText = query ? t('emptySearch', { query: esc(query) })
      : listFilter === 'unread' ? t('emptyUnread')
      : listFilter === 'starred' ? t('emptyStarred')
      : t('emptyFolder');
    el.innerHTML = '<div class="empty"><div class="big" aria-hidden="true">✉</div>' + emptyText +
      (listFilter !== 'all' ? '<br><button type="button" class="link-btn clear-filter" data-clear-filter="1">' + t('clearFilterAll') + '</button>' : '') + '</div>';
    return;
  }
  el.innerHTML = list.map((m) => {
    const meta = providerMeta((accountOf(m.accountId) || {}).provider);
    const f = splitFrom(m.from);
    const showTag = currentView.type !== 'account' || !!query;
    return '<div class="mail' + (m.seen ? '' : ' unread') + (keyOf(m) === selectedKey || selectedKeys.has(keyOf(m)) ? ' sel' : '') + '">' +
      '<button type="button" class="mail-open" data-mail="' + esc(m.accountId) + ':' + m.uid + '">' +
      '<span class="row1">' +
        (!m.seen ? '<span class="udot" aria-label="' + esc(t('unreadAria')) + '"></span>' : '') +
        '<span class="from">' + esc(f.name) + '</span>' +
        '<span class="time">' + esc(fmtDate(m.date)) + '</span>' +
      '</span>' +
      '<span class="subj">' + (showTag ? '<span class="tag ' + meta.cls + '">' + meta.tag + '</span>' : '') + '<span>' + esc(m.subject) + '</span></span>' +
      '</button>' +
      '<button type="button" class="star-btn' + (m.flagged ? ' on' : '') + '" data-star-mail="' + esc(m.accountId) + ':' + m.uid + '" aria-pressed="' + (m.flagged ? 'true' : 'false') + '" title="' + esc(m.flagged ? t('unstarAria') : t('starAria')) + '">' + (m.flagged ? '★' : '☆') + '</button>' +
    '</div>';
  }).join('');
}

let loadListSeq = 0;
async function loadList(opts) {
  const seq = ++loadListSeq;
  const listLoadingTimer = setTimeout(() => {
    if (seq !== loadListSeq) return;
    $('list').innerHTML = '<div class="inline-loading"><span class="loading-spinner" aria-hidden="true"></span><span>' + t('loadingList') + '</span></div>';
  }, 120);
  try {
    if (currentView.type === 'unified') {
      baseList = await api.unifiedInbox();
      if (query) baseList = baseList.filter((m) => (m.subject + m.from).toLowerCase().includes(query.toLowerCase()));
    } else if (currentView.type === 'starred') {
      const all = await api.unifiedInbox();
      baseList = all.filter((m) => m.flagged);
      if (query) baseList = baseList.filter((m) => (m.subject + m.from).toLowerCase().includes(query.toLowerCase()));
    } else if (currentView.type === 'sent') {
      baseList = await api.unifiedSent(Boolean(opts && opts.refresh));
      if (query) baseList = baseList.filter((m) => (m.subject + m.from).toLowerCase().includes(query.toLowerCase()));
    } else {
      if (query) baseList = await api.searchMail(currentView.accountId, query, currentFolderKey);
      else baseList = await api.listMail(currentView.accountId, currentFolderKey);
    }
  } catch (e) {
    clearTimeout(listLoadingTimer);
    if (seq !== loadListSeq) return;
    $('list').innerHTML = '<div class="empty">' + esc(t('fetchFailed', { error: e.message || e })) + '</div>';
    return;
  }
  clearTimeout(listLoadingTimer);
  if (seq !== loadListSeq) return;
  // 全部收件箱是读缓存的，拉取失败不会抛错：如果列表是空的、又有账号处于
  // error，就把那个账号的真实错误显示出来，不要静默显示“还没有邮件”。
  if (!baseList.length && (currentView.type === 'unified' || currentView.type === 'starred')) {
    const bad = accounts.find((a) => a.status === 'error' && a.lastError);
    if (bad) {
      $('list').innerHTML = '<div class="empty">' + t('acctFetchFailed', { name: esc(bad.name || bad.email), error: esc(bad.lastError) }) + '</div>';
      renderSide();
      renderRead();
      return;
    }
  }
  // 当前选中的邮件若不在新列表里，清空右侧并同步清理多选集合
  if (selectedKey && !baseList.some((m) => keyOf(m) === selectedKey)) { currentMail = null; selectedKey = null; }
  for (const k of [...selectedKeys]) {
    if (!baseList.some((m) => keyOf(m) === k)) selectedKeys.delete(k);
  }
  renderSide();
  renderList();
  // 当前尚未选中邮件时（首次进入或切换全部/星标/账号），默认打开并展示第一封信
  if (!selectedKey) {
    const first = viewList()[0];
    if (first) {
      openMail(first);
      return;
    }
  }
  renderRead();
}

function folderForMail(m) {
  if (currentView.type === 'sent') return 'Sent';
  return currentView.type === 'account' ? currentFolderKey : 'INBOX';
}

let openMailSeq = 0;
async function openMail(m) {
  const seq = ++openMailSeq;
  selectedKey = keyOf(m);
  selectedKeys = new Set([selectedKey]);
  lastAnchorKey = selectedKey;
  renderList();
  const loadingTimer = setTimeout(() => {
    if (seq !== openMailSeq) return;
    $('readPane').innerHTML = '<div class="read-empty"><div class="inline-loading"><span class="loading-spinner" aria-hidden="true"></span><span>' + t('loadingMail') + '</span></div></div>';
  }, 120);
  try {
    const folder = folderForMail(m);
    const full = await api.getMail(m.accountId, m.uid, folder);
    clearTimeout(loadingTimer);
    if (seq !== openMailSeq) return;
    currentMail = full;
    renderRead();
    if (!m.seen) {
      m.seen = true;
      renderSide(); renderList();
      api.markMail(m.accountId, m.uid, true, folder).catch(() => {});
    }
  } catch (e) {
    clearTimeout(loadingTimer);
    if (seq !== openMailSeq) return;
    toast(t('openMailFailed', { error: e.message || e }));
  }
}

/* ---------- 右栏：读信 ---------- */
function renderRead() {
  const pane = $('readPane');
  const m = currentMail;
  if (!m) {
    pane.innerHTML = '<div class="read-empty"><div><div style="font-size:44px" aria-hidden="true">✉</div><p>' + t('readEmptyHint') + '</p></div></div>';
    return;
  }
  const meta = providerMeta((accountOf(m.accountId) || {}).provider);
  const fromParts = splitFrom(m.from);
  const initial = ((fromParts.name || m.from || '?').trim()[0] || '?').toUpperCase();
  const inTrash = currentView.type === 'account' && currentFolderKey === 'Trash';
  const summary = baseList.find((x) => keyOf(x) === selectedKey);
  const flagged = summary ? summary.flagged : false;
  const seen = summary ? summary.seen : true;
  pane.innerHTML = '<div class="read-inner">' +
    '<div class="read-head-top">' +
      '<div class="sender">' +
        '<span class="avatar" style="background:' + meta.color + '">' + esc(initial) + '</span>' +
        '<div class="who">' +
          '<div class="name">' + esc(fromParts.name) + ' <span class="tag ' + meta.cls + '">' + meta.tag + '</span></div>' +
          (fromParts.addr ? '<div class="addr">' + esc(fromParts.addr) + '</div>' : '') +
        '</div>' +
      '</div>' +
      '<div class="read-actions">' +
        '<button type="button" class="chip-btn" data-act="reply">' + t('replyBtn') + '</button>' +
        '<button type="button" class="chip-btn" data-act="forward">' + t('forwardBtn') + '</button>' +
        '<button type="button" class="chip-btn" data-act="star">' + (flagged ? t('unstarBtn') : t('starBtn')) + '</button>' +
        '<button type="button" class="chip-btn" data-act="unread">' + (seen ? t('markUnreadBtn') : t('markReadBtn')) + '</button>' +
        (inTrash
          ? '<button type="button" class="chip-btn danger" data-act="delete">' + TRASH_ICON_SVG + '<span>' + t('purgeBtn') + '</span></button>'
          : '<button type="button" class="chip-btn danger" data-act="delete">' + TRASH_ICON_SVG + '<span>' + t('deleteBtn') + '</span></button>') +
      '</div>' +
    '</div>' +
    '<div class="read-meta-row">' +
      '<div class="read-to"><span class="to-label">' + t('toFieldLabel') + '</span><span class="to-val">' + esc(m.to || '') + '</span></div>' +
      '<div class="when">' + esc(fmtDate(m.date)) + '</div>' +
    '</div>' +
    (m.cc ? '<div class="read-meta-row read-cc-row" data-toggle-cc="1"><div class="read-to"><span class="to-label">' + t('ccFieldLabel') + '</span><span class="to-val" title="' + esc(m.cc) + '">' + esc(m.cc) + '</span><button type="button" class="cc-toggle" hidden>' + t('expandLabel') + '</button></div></div>' : '') +
    '<h1 class="read-subject">' + esc(m.subject) + '</h1>' +
    '<div class="body" id="mailBodyHost"></div>' +
    ((m.attachments || []).length
      ? '<div class="attach"><h4>' + t('attachmentsTitle', { count: m.attachments.length }) + '</h4>' +
        m.attachments.map((a) => '<button type="button" class="file" data-file="' + esc(a.filename) + '" data-file-b64="' + esc(a.base64 || '') + '">' +
          '<span class="fic" aria-hidden="true">▭</span>' +
          '<span><span class="fname">' + esc(a.filename) + '</span><br><span class="fsize">' + Math.round((a.size || 0) / 1024) + ' KB</span></span>' +
          '<span class="dl">' + t('downloadBtn') + '</span></button>').join('') + '</div>'
      : '') +
  '</div>';
  const ccRowEl = pane.querySelector('.read-cc-row');
  if (ccRowEl) {
    const valEl = ccRowEl.querySelector('.to-val');
    const togEl = ccRowEl.querySelector('.cc-toggle');
    if (valEl && togEl && valEl.scrollWidth > valEl.clientWidth + 1) {
      togEl.hidden = false;
    }
  }
  // 用 Shadow DOM 隔离 HTML 邮件自带的 <style>，防止其全局规则污染客户端标题栏和外层布局
  const bodyHost = $('mailBodyHost');
  if (bodyHost) {
    if (m.html) {
      const shadow = bodyHost.attachShadow({ mode: 'open' });
      shadow.innerHTML =
        '<style>' +
          ':host{display:block;word-break:break-word;overflow-x:auto;}' +
          '.mail-html-wrap{color:#1f1e1c;}' +
          ':host-context(html.is-dark) .mail-html-wrap{background:#ffffff;color:#1f1e1c;border-radius:14px;padding:16px 18px;filter:invert(0.92) hue-rotate(180deg) brightness(1.14) contrast(1.08);}' +
          ':host-context(html.is-dark) .mail-html-wrap img,:host-context(html.is-dark) .mail-html-wrap video,:host-context(html.is-dark) .mail-html-wrap picture,:host-context(html.is-dark) .mail-html-wrap svg{filter:contrast(0.925) brightness(0.88) hue-rotate(180deg) invert(1);}' +
          'p{margin:0 0 14px;}img{max-width:100%;height:auto;}' +
        '</style>' +
        '<div class="mail-html-wrap">' + m.html + '</div>';
      // 拦截邮件正文里的超链接，改用系统默认浏览器打开，避免客户端窗口跳走
      shadow.addEventListener('click', (e) => {
        const link = e.target && e.target.closest ? e.target.closest('a[href]') : null;
        if (!link) return;
        const href = (link.getAttribute('href') || '').trim();
        if (!href) return;
        e.preventDefault();
        if (/^(https?:|mailto:)/i.test(href) && api.openExternal) {
          api.openExternal(href);
        }
      });
    } else {
      bodyHost.innerHTML = '<pre style="white-space:pre-wrap">' + esc(m.text) + '</pre>';
    }
  }
}

/* ---------- 写信 ---------- */
const overlay = $('overlay');
let composeAttachments = [];
function formatBytes(n) {
  if (!n || n < 1024) return (n || 0) + ' B';
  if (n < 1024 * 1024) return Math.round(n / 1024) + ' KB';
  return (n / (1024 * 1024)).toFixed(1) + ' MB';
}
function renderComposeAttachments() {
  const box = $('composeAttachList');
  if (!box) return;
  if (!composeAttachments.length) {
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  box.hidden = false;
  box.innerHTML = composeAttachments.map((a, idx) =>
    '<span class="compose-attach-item">' +
      '<span class="compose-attach-name" title="' + esc(a.path) + '">' + esc(a.filename) + '</span>' +
      '<span class="compose-attach-size">' + formatBytes(a.size) + '</span>' +
      '<button type="button" class="compose-attach-rm" data-rm-attach="' + idx + '" aria-label="' + esc(t('removeAttachAria')) + '">✕</button>' +
    '</span>'
  ).join('');
}
function openCompose(prefill) {
  $('composeMsg').textContent = '';
  composeAttachments = [];
  renderComposeAttachments();
  if (prefill) {
    $('composeTitle').textContent = prefill.title || t('composeTitle');
    if (prefill.accountId) $('cFrom').value = prefill.accountId;
    $('cTo').value = prefill.to || '';
    $('cCc').value = prefill.cc || '';
    $('cSubject').value = prefill.subject || '';
    $('cBody').value = prefill.body || '';
  } else {
    $('composeTitle').textContent = t('composeTitle');
    $('cTo').value = ''; $('cCc').value = ''; $('cSubject').value = ''; $('cBody').value = '';
  }
  syncCustomSelect($('cFrom'));
  overlay.classList.add('open');
  setTimeout(() => $(prefill && prefill.to ? 'cBody' : 'cTo').focus(), 60);
}
function closeCompose() { closeCustomSelectMenus(); overlay.classList.remove('open'); }

/* ---------- 账号管理：列表 / 编辑 / 添加都在同一个弹窗里 ---------- */
const manageOverlay = $('manageOverlay');
let selectedProvider = 'gmail';

function openManageAccounts() { renderManageList(); manageOverlay.classList.add('open'); }
function closeManageAccounts() { manageOverlay.classList.remove('open'); }

function renderManageList() {
  const body = $('manageBody');
  body.innerHTML = accounts.map((a) => {
    const meta = providerMeta(a.provider);
    return '<div class="manage-item">' +
      '<div class="manage-top">' +
        '<span class="acct-badge ' + meta.cls + '">' + meta.badge + '</span>' +
        '<span class="manage-meta"><span class="manage-name">' + esc(a.email || a.name) + '</span></span>' +
        '<button type="button" class="mini-btn" data-manage-edit="' + a.id + '">' + t('editBtn') + '</button>' +
        '<button type="button" class="mini-btn danger" data-manage-delete="' + a.id + '">' + t('deleteShortBtn') + '</button>' +
      '</div>' +
      '<div data-manage-confirm-slot="' + a.id + '"></div>' +
    '</div>';
  }).join('') +
  '<button type="button" class="manage-add-btn" data-manage-add="1">' + t('addAccountBtn') + '</button>';
}

// 隐去 Electron 的 IPC 包装，表单只显示可以处理的授权错误。
function oauthErrorMessage(error) {
  return String(error.message || error).replace(/^Error invoking remote method 'oauth:google-start': (?:Error: )?/, '');
}

function renderManageEdit(id) {
  const a = accountOf(id);
  const body = $('manageBody');
  body.innerHTML =
    '<button type="button" class="link-btn manage-back" data-manage-back="1">' + t('backToAccounts') + '</button>' +
    '<form id="editAccountForm" data-account="' + a.id + '">' +
      '<div class="manage-top" style="margin-top:14px">' +
        '<span class="acct-badge ' + providerMeta(a.provider).cls + '">' + providerMeta(a.provider).badge + '</span>' +
        '<span class="manage-meta"><span class="manage-name">' + esc(a.name) + '</span><br>' +
        '<span class="manage-addr">' + esc(a.email) + '</span></span>' +
      '</div>' +
      '<label class="form-field"><span>' + t('accountNameLabel') + '</span>' +
        '<input id="editName" type="text" aria-label="' + esc(t('accountNameLabel')) + '" value="' + esc(a.name) + '" autocomplete="off"></label>' +
      '<label class="form-field"><span>' + t('emailLabel') + '</span>' +
        '<input id="editEmail" type="email" aria-label="' + esc(t('emailLabel')) + '" value="' + esc(a.email) + '" autocomplete="off"></label>' +
      '<label class="form-field"><span>' + t('authCodeLabel') + '</span>' +
        '<input id="editCode" type="password" aria-label="' + esc(t('authCodeLabel')) + '" placeholder="' + esc(t('authCodeKeepPlaceholder')) + '" autocomplete="off"></label>' +
      (a.authType === 'oauth2'
        ? '<div id="editOauthRow">' +
          '<label class="form-field"><span>OAuth Client ID</span><input id="editOauthId" type="text" value="' + esc((a.oauth && a.oauth.clientId) || a.oauthClientId || (a.provider === 'gmail' ? BUILTIN_GOOGLE_OAUTH.clientId : '')) + '" autocomplete="off"></label>' +
          '<label class="form-field"><span>OAuth Client Secret</span><input id="editOauthSecret" type="password" placeholder="' + esc(t('oauthSecretKeepPlaceholder')) + '" autocomplete="off"></label>' +
          '<button class="btn" type="button" id="editReauthBtn" style="margin:4px 0 10px">' + t('reauthBrowserBtn') + '</button> ' +
          '<span class="form-hint" id="editReauthStatus" style="display:inline"></span>' +
          '</div>' : '') +
      '<label class="form-field form-check"><input id="editTlsInsecure" type="checkbox"' + (a.tlsInsecure ? ' checked' : '') + '> <span>' + t('tlsInsecureEditLabel') + '</span></label>' +
      '<p class="form-error" id="editError" role="alert"></p>' +
      '<div class="modal-actions">' +
        '<button class="btn" type="button" data-manage-back="1">' + t('cancel') + '</button>' +
        '<button class="btn primary" type="submit">' + t('saveChangesBtn') + '</button>' +
      '</div>' +
    '</form>';
  pendingOAuth = null;
  const reauthBtn = $('editReauthBtn');
  if (reauthBtn) reauthBtn.addEventListener('click', async () => {
    const status = $('editReauthStatus');
    const err = $('editError');
    const clientId = $('editOauthId').value.trim();
    let clientSecret = $('editOauthSecret').value.trim();
    // 旧账号缺少 Client ID 时，只为内置 Client ID 补同一套内置凭据。
    const savedOauthId = (a.oauth && a.oauth.clientId) || a.oauthClientId || '';
    if (a.provider === 'gmail' && !savedOauthId && clientId === BUILTIN_GOOGLE_OAUTH.clientId && !clientSecret) {
      clientSecret = BUILTIN_GOOGLE_OAUTH.clientSecret;
    }
    if (!clientId || isMixedOAuthPair(clientId, clientSecret)) { err.textContent = t('oauthPairMismatch'); return; }
    const form = reauthBtn.form;
    pendingOAuth = null;
    reauthBtn.disabled = true;
    if (status) status.textContent = t('reauthBrowserOpened');
    err.textContent = '';
    try {
      const result = await api.startGoogleOAuth({ accountId: a.id, clientId, clientSecret, loginHint: $('editEmail').value.trim() });
      if (!form.isConnected) return;
      pendingOAuth = result;
      if (status) status.textContent = t('reauthDone');
    } catch (ex) {
      if (status) status.textContent = '';
      err.textContent = t('oauthFailed', { error: oauthErrorMessage(ex) });
    } finally { reauthBtn.disabled = false; }
  });
  setTimeout(() => $('editName').focus(), 60);
}

function providerGridHtml() {
  const items = [
    { id: 'gmail', name: 'Gmail', desc: t('providerGmailDesc'), badge: 'G', color: '#d93025', ph: 'name@gmail.com' },
    { id: 'qq', name: t('providerQqName'), desc: 'qq.com', badge: 'Q', color: '#0b84d6', ph: 'name@qq.com' },
    { id: '163', name: t('provider163Name'), desc: '163.com', badge: '163', color: '#c81623', ph: 'name@163.com' },
    { id: '126', name: t('provider126Name'), desc: '126.com', badge: '126', color: '#c81623', ph: 'name@126.com' },
    { id: 'custom', name: t('providerCustomName'), desc: t('providerCustomDesc'), badge: '@', color: '#6d5cff', ph: 'name@example.com' },
  ];
  return items.map((p) => '<button class="provider' + (p.id === selectedProvider ? ' selected' : '') + '" type="button" data-provider="' + p.id + '" aria-pressed="' + (p.id === selectedProvider ? 'true' : 'false') + '">' +
    '<span class="p-badge" style="background:' + p.color + '">' + p.badge + '</span>' +
    '<span><span class="p-name">' + p.name + '</span><br><span class="p-desc">' + p.desc + '</span></span></button>').join('');
}
function providerPlaceholder() {
  return { gmail: 'name@gmail.com', qq: 'name@qq.com', '163': 'name@163.com', '126': 'name@126.com', custom: 'name@example.com' }[selectedProvider] || 'name@example.com';
}
function setProvider(p) {
  selectedProvider = p;
  document.querySelectorAll('#providerGrid .provider').forEach((b) => {
    const on = b.getAttribute('data-provider') === p;
    b.classList.toggle('selected', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  const imapFields = $('imapFields');
  if (imapFields) imapFields.hidden = (p !== 'custom');
  const email = $('addEmail');
  if (email) email.placeholder = providerPlaceholder();
  const hint = $('addHint');
  if (hint) {
    const pr = presets.find((x) => x.id === p);
    hint.textContent = pr ? pr.authHint : '';
  }
  const authSel = $('addAuthtype');
  const authRow = $('addAuthtypeRow');
  if (authRow) authRow.hidden = (p === 'gmail'); // Gmail 不出现“登录方式”选择，默认就是浏览器授权登录
  if (authSel) {
    if (p === 'gmail') { authSel.value = 'oauth2'; }
    else {
      const pr = presets.find((x) => x.id === p);
      const allowOAuth = pr && pr.authTypes && pr.authTypes.includes('oauth2');
      authSel.querySelector('option[value="oauth2"]').disabled = !allowOAuth;
      if (!allowOAuth && authSel.value === 'oauth2') { authSel.value = 'password'; }
    }
    toggleAddAuthRows();
  }
  const err = $('addError');
  if (err) err.textContent = '';
}
function toggleAddAuthRows() {
  const isOAuth = $('addAuthtype') && $('addAuthtype').value === 'oauth2';
  if ($('addPasswordRow')) $('addPasswordRow').hidden = !!isOAuth;
  if ($('addOauthRow')) $('addOauthRow').hidden = !isOAuth;
  $('googleAuthBtn').textContent = isOAuth && !$('addOauthRefresh').value.trim() ? t('authAndAddBtn') : t('addAndSyncBtn');
}

// 自定义 Client ID 不能搭配应用预填的内置密钥。
function isMixedOAuthPair(clientId, clientSecret) {
  if (!BUILTIN_GOOGLE_OAUTH.clientId && !BUILTIN_GOOGLE_OAUTH.clientSecret) return false;
  return clientId !== BUILTIN_GOOGLE_OAUTH.clientId && clientSecret === BUILTIN_GOOGLE_OAUTH.clientSecret;
}
function renderManageAdd() {
  const body = $('manageBody');
  body.innerHTML =
    '<button type="button" class="link-btn manage-back" data-manage-back="1">' + t('backToAccounts') + '</button>' +
    '<form id="addForm" aria-label="' + esc(t('addAccountFormAria')) + '">' +
      '<div class="provider-grid" id="providerGrid" role="group" aria-label="' + esc(t('providerGridAria')) + '">' + providerGridHtml() + '</div>' +
      '<p class="form-hint" id="addHint"></p>' +
      '<label class="form-field"><span>' + t('displayNameLabel') + '</span>' +
        '<input id="addName" type="text" placeholder="' + esc(t('displayNamePlaceholder')) + '" autocomplete="off"></label>' +
      '<label class="form-field"><span>' + t('emailLabel') + '</span>' +
        '<input id="addEmail" type="email" placeholder="' + providerPlaceholder() + '" autocomplete="off"></label>' +
      '<div id="addAuthtypeRow"><label class="form-field"><span>' + t('loginMethodLabel') + '</span>' +
        '<select id="addAuthtype"><option value="password">' + t('loginMethodPassword') + '</option><option value="oauth2">' + t('loginMethodOAuth') + '</option></select></label></div>' +
      '<div id="addPasswordRow"><label class="form-field"><span>' + t('passwordAuthLabel') + '</span>' +
        '<input id="addCode" type="password" placeholder="' + esc(t('passwordAuthPlaceholder')) + '" autocomplete="off"></label></div>' +
      '<div class="imap-grid" id="imapFields" hidden>' +
        '<label class="form-field"><span>' + t('imapServerLabel') + '</span>' +
          '<input id="addServer" type="text" placeholder="imap.example.com" autocomplete="off"></label>' +
        '<label class="form-field"><span>' + t('portLabel') + '</span>' +
          '<input id="addPort" type="number" value="993" min="1" max="65535"></label>' +
      '</div>' +
      '<details class="account-advanced" id="addAdvanced"><summary>' + t('advancedSettings') + '</summary>' +
        '<div id="addOauthRow" hidden>' +
          '<p class="form-hint">' + t('customOAuthHint') + '</p>' +
          '<label class="form-field"><span>OAuth Client ID</span><input id="addOauthId" type="text" placeholder="' + esc(t('oauthIdPlaceholder')) + '" autocomplete="off"></label>' +
          '<label class="form-field"><span>OAuth Client Secret</span><input id="addOauthSecret" type="password" placeholder="' + esc(t('oauthSecretPlaceholder')) + '" autocomplete="off"></label>' +
          '<label class="form-field"><span>' + t('refreshTokenLabel') + '</span><input id="addOauthRefresh" type="password" placeholder="' + esc(t('refreshTokenPlaceholder')) + '" autocomplete="off"></label>' +
        '</div>' +
        '<label class="form-field form-check"><input id="addTlsInsecure" type="checkbox"> <span>' + t('tlsInsecureAddLabel') + '</span></label>' +
      '</details>' +
      '<p class="form-hint" id="googleAuthStatus" role="status"></p>' +
      '<p class="form-error" id="addError" role="alert"></p>' +
      '<div class="modal-actions">' +
        '<button class="btn" type="button" data-manage-back="1">' + t('cancel') + '</button>' +
        '<button class="btn primary" type="submit" id="googleAuthBtn">' + t('authAndAddBtn') + '</button>' +
      '</div>' +
    '</form>';
  setProvider('gmail');
  $('addAuthtype').addEventListener('change', toggleAddAuthRows);
  $('addOauthRefresh').addEventListener('input', toggleAddAuthRows);
  setTimeout(() => $('addEmail').focus(), 60);
}
async function handleAddAccount(e) {
  e.preventDefault();
  const email = $('addEmail').value.trim();
  const code = $('addCode').value.trim();
  const server = $('addServer').value.trim();
  const port = $('addPort').value.trim();
  const err = $('addError');
  const form = e.target;
  const submit = $('googleAuthBtn');
  if (submit.disabled) return;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { err.textContent = t('invalidEmail'); return; }
  if (accounts.some((a) => a.email.toLowerCase() === email.toLowerCase())) { err.textContent = t('duplicateEmail'); return; }
  const authType = $('addAuthtype').value;
  if (authType === 'password' && !code) { err.textContent = t('missingPassword'); return; }
  if (selectedProvider === 'custom' && !server) { err.textContent = t('missingImapServer'); return; }
  if (selectedProvider === 'custom' && !/^\d+$/.test(port)) { err.textContent = t('invalidPort'); return; }
  const minutes = typeof prefs.defaultPollMinutes === 'number'
    ? prefs.defaultPollMinutes
    : intervalMinutes((accounts[0] && accounts[0].pollSeconds) ?? 300);
  const data = {
    provider: selectedProvider,
    name: $('addName').value.trim() || email,
    email, authType,
    password: code,
    pollSeconds: minutes * 60, // 0 = 手动收取
    tlsInsecure: $('addTlsInsecure') ? $('addTlsInsecure').checked : false,
  };
  if (selectedProvider === 'custom') data.imap = { host: server, port: Number(port), tls: true };
  const status = $('googleAuthStatus');
  submit.disabled = true;
  err.textContent = '';
  try {
    if (authType === 'oauth2') {
      const typedId = $('addOauthId').value.trim();
      const typedSecret = $('addOauthSecret').value.trim();
      const pair = selectedProvider === 'gmail' && !typedId && !typedSecret
        ? BUILTIN_GOOGLE_OAUTH : { clientId: typedId, clientSecret: typedSecret };
      if (!pair.clientId || !pair.clientSecret || isMixedOAuthPair(pair.clientId, pair.clientSecret)) {
        $('addAdvanced').open = true;
        err.textContent = t('oauthPairMismatch');
        return;
      }
      const refreshToken = $('addOauthRefresh').value.trim();
      if (refreshToken) {
        data.oauth = { ...pair, refreshToken };
      } else {
        status.textContent = t('oauthLoginStatus');
        const tokens = await api.startGoogleOAuth({ ...pair, loginHint: email });
        if (!form.isConnected) return;
        if (!tokens.refreshToken) throw new Error(t('noRefreshTokenErr'));
        data.oauth = tokens;
      }
    }
    status.textContent = t('addingAccountStatus');
    await api.addAccount(data);
    if (!form.isConnected) return;
    toast(t('accountAddedToast', { name: data.name }));
    await refreshAccounts();
    renderManageList();
    if (currentView.type === 'unified' || currentView.type === 'starred') await loadList();
  } catch (ex) {
    if (!form.isConnected) return;
    status.textContent = '';
    const message = oauthErrorMessage(ex);
    if (message.includes('invalid_client')) $('addAdvanced').open = true;
    err.textContent = t('addFailed', { error: message });
  } finally { submit.disabled = false; }
}

/* ---------- 拖拽排序账号（顺序持久保存到 accounts.json） ---------- */
let dragAccountId = null;
function saveAccountOrder(ids) {
  return api.reorderAccounts(ids).then(async () => {
    await refreshAccounts();
    if (currentView.type === 'unified' || currentView.type === 'starred') await loadList();
    toast(t('orderSavedToast'));
  }).catch((e) => toast(t('orderSaveFailed', { error: e.message || e })));
}
function moveAccountTo(dragId, targetId, after) {
  if (!dragId || dragId === targetId) return;
  const ids = accounts.map((a) => a.id);
  const from = ids.indexOf(dragId);
  ids.splice(from, 1);
  const insert = ids.indexOf(targetId) + (after ? 1 : 0);
  ids.splice(insert, 0, dragId);
  saveAccountOrder(ids);
}

/* ---------- 事件 ---------- */
$('sideNav').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-nav]');
  if (!btn) return;
  currentView = { type: btn.getAttribute('data-nav') };
  listFilter = 'all';
  query = ''; $('search').value = '';
  baseList = [];
  currentMail = null; selectedKey = null; selectedKeys.clear(); lastAnchorKey = null;
  renderSide(); renderList(); renderRead();
  await loadList();
});
async function switchAccountFolder(acctId, folderKey, nextFilter = 'all') {
  currentView = { type: 'account', accountId: acctId };
  currentFolderKey = folderKey || 'INBOX';
  listFilter = nextFilter;
  query = ''; $('search').value = '';
  baseList = [];
  currentMail = null; selectedKey = null; selectedKeys.clear(); lastAnchorKey = null;
  renderSide(); renderList(); renderRead();
  await loadList();
}
async function syncAccountNow(acctId) {
  const a = accounts.find((x) => x.id === acctId);
  try {
    await withLoading(t('syncingAccount', { name: a ? a.name : t('accountFallback') }), async () => {
      await api.startAccount(acctId);
      await loadList();
    });
    toast(t('syncedAccountToast', { name: a ? a.name : t('accountFallback') }));
  } catch (ex) {
    toast(t('syncAccountFailed', { error: ex.message || ex }));
  }
}
$('accounts').addEventListener('click', async (e) => {
  const head = e.target.closest('[data-acct-head]');
  if (!head) return;
  const acctId = head.getAttribute('data-acct-head');
  await switchAccountFolder(acctId, 'INBOX');
});
$('accounts').addEventListener('dblclick', async (e) => {
  const head = e.target.closest('[data-acct-head]');
  if (!head) return;
  const acctId = head.getAttribute('data-acct-head');
  await syncAccountNow(acctId);
});
$('list').addEventListener('click', async (e) => {
  const clearBtn = e.target.closest('[data-clear-filter]');
  if (clearBtn) { listFilter = 'all'; renderList(); return; }
  const starBtn = e.target.closest('[data-star-mail]');
  if (starBtn) {
    const [accountId, uid] = starBtn.getAttribute('data-star-mail').split(':');
    const m = baseList.find((x) => x.accountId === accountId && String(x.uid) === uid);
    if (!m) return;
    try {
      await withLoading(m.flagged ? t('unstarLoading') : t('starLoading'), () => api.flagMail(accountId, Number(uid), !m.flagged, folderForMail(m)));
      m.flagged = !m.flagged;
      renderSide(); renderList(); renderRead();
      toast(m.flagged ? t('starredToast') : t('unstarredToast'));
    } catch (ex) { toast(t('starFailed', { error: ex.message || ex })); }
    return;
  }
  const btn = e.target.closest('[data-mail]');
  if (btn) {
    const key = btn.getAttribute('data-mail');
    const [accountId, uid] = key.split(':');
    const m = baseList.find((x) => x.accountId === accountId && String(x.uid) === uid);
    if (!m) return;
    if (e.shiftKey) {
      e.preventDefault();
      const list = viewList();
      const anchor = lastAnchorKey || selectedKey || key;
      const i1 = list.findIndex((x) => keyOf(x) === anchor);
      const i2 = list.findIndex((x) => keyOf(x) === key);
      if (i1 >= 0 && i2 >= 0) {
        selectedKeys = new Set(list.slice(Math.min(i1, i2), Math.max(i1, i2) + 1).map(keyOf));
      } else {
        selectedKeys = new Set([key]);
        lastAnchorKey = key;
      }
      renderList();
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      if (!selectedKeys.size && selectedKey) selectedKeys.add(selectedKey);
      if (selectedKeys.has(key)) selectedKeys.delete(key);
      else selectedKeys.add(key);
      lastAnchorKey = key;
      renderList();
      return;
    }
    selectedKeys = new Set([key]);
    lastAnchorKey = key;
    openMail(m);
  }
});
$('batchDelBtn')?.addEventListener('click', () => deleteSelectedMails());
document.querySelector('.filter-switch').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-filter]');
  if (!btn) return;
  const f = btn.getAttribute('data-filter');
  if (f === 'sent') {
    if (currentView.type === 'account') {
      await switchAccountFolder(currentView.accountId, 'Sent');
    } else {
      currentView = { type: 'sent' };
      listFilter = 'all';
      query = ''; $('search').value = '';
      baseList = []; currentMail = null; selectedKey = null; selectedKeys.clear(); lastAnchorKey = null;
      renderSide(); renderList(); renderRead();
      await loadList();
    }
    return;
  }
  if (currentView.type === 'sent') {
    currentView = { type: 'unified' };
    listFilter = f;
    baseList = []; currentMail = null; selectedKey = null; selectedKeys.clear(); lastAnchorKey = null;
    renderSide(); renderList(); renderRead();
    await loadList();
    return;
  }
  if (currentView.type === 'account' && currentFolderKey === 'Sent') {
    await switchAccountFolder(currentView.accountId, 'INBOX', f);
    return;
  }
  listFilter = f;
  renderList();
});
$('readPane').addEventListener('click', async (e) => {
  const ccRow = e.target.closest('[data-toggle-cc]');
  if (ccRow) {
    const exp = ccRow.classList.toggle('expanded');
    const tog = ccRow.querySelector('.cc-toggle');
    if (tog) tog.textContent = exp ? t('collapseLabel') : t('expandLabel');
    return;
  }
  const fileBtn = e.target.closest('[data-file]');
  if (fileBtn) {
    const r = await withLoading(t('savingAttachment'), () => api.saveAttachment(fileBtn.getAttribute('data-file'), fileBtn.getAttribute('data-file-b64')));
    if (r.saved) toast(t('savedToPath', { path: r.path }));
    return;
  }
  const btn = e.target.closest('[data-act]');
  if (!btn || !currentMail) return;
  const act = btn.getAttribute('data-act');
  const m = baseList.find((x) => keyOf(x) === selectedKey) || { accountId: currentMail.accountId, uid: currentMail.uid, flagged: false, seen: true };
  await executeMailAction(act, m);
});
function inTrashView() { return currentView.type === 'account' && currentFolderKey === 'Trash'; }
/**
 * 执行邮件操作（回复、转发、星标、标为已读/未读、删除），供阅读区按钮和邮件列表右键菜单共用。
 */
async function executeMailAction(act, m) {
  if (!m) return;
  const folder = folderForMail(m);
  if (act === 'reply' || act === 'forward') {
    let detail = (currentMail && currentMail.accountId === m.accountId && currentMail.uid === m.uid) ? currentMail : null;
    if (!detail) {
      try {
        detail = await withLoading(t('loadingMail'), () => api.getMail(m.accountId, m.uid, folder));
      } catch (ex) {
        toast(t('openMailFailed', { error: ex.message || ex }));
        return;
      }
    }
    if (act === 'reply') {
      const fromMatch = (detail.from || '').match(/[\w.+-]+@[\w-]+\.[\w.]+/);
      const replyTo = fromMatch ? fromMatch[0] : '';
      const selfEmail = ((accountOf(detail.accountId) || {}).email || '').toLowerCase();
      const ccList = (detail.cc || '')
        .split(',')
        .map((s) => s.trim())
        .filter((s) => {
          if (!s) return false;
          const mAddr = s.match(/[\w.+-]+@[\w-]+\.[\w.]+/);
          const addr = mAddr ? mAddr[0].toLowerCase() : s.toLowerCase();
          return addr !== selfEmail && addr !== replyTo.toLowerCase();
        })
        .join(', ');
      const subj = /^Re:\s*/i.test(detail.subject || '') ? detail.subject : 'Re: ' + (detail.subject || '');
      openCompose({ title: t('replyTitle'), accountId: detail.accountId, to: replyTo, cc: ccList, subject: subj, body: '\n\n---- ' + t('replyTitle') + ' ----\n' + (detail.text || '') });
    } else {
      openCompose({ title: t('forwardTitle'), accountId: detail.accountId, to: '', subject: 'Fw: ' + detail.subject, body: t('forwardHeader', { from: detail.from, subject: detail.subject, body: detail.text || '' }) });
    }
  } else if (act === 'star') {
    try {
      await withLoading(m.flagged ? t('unstarLoading') : t('starLoading'), () => api.flagMail(m.accountId, m.uid, !m.flagged, folder));
      m.flagged = !m.flagged;
      renderSide(); renderList(); renderRead();
      toast(m.flagged ? t('starredToast') : t('unstarredToast'));
    } catch (ex) { toast(t('starFailed', { error: ex.message || ex })); }
  } else if (act === 'unread') {
    try {
      await withLoading(m.seen ? t('markUnreadLoading') : t('markReadLoading'), () => api.markMail(m.accountId, m.uid, !m.seen, folder));
      m.seen = !m.seen;
      renderSide(); renderList(); renderRead();
    } catch (ex) { toast(t('markFailed', { error: ex.message || ex })); }
  } else if (act === 'delete') {
    const isTrash = folder === 'Trash' || inTrashView();
    if (!confirm(isTrash ? t('confirmPurgeMail') : t('confirmDeleteMail'))) return;
    try {
      await withLoading(t('deletingMail'), async () => {
        await api.deleteMail(m.accountId, m.uid, folder);
        selectedKeys.delete(keyOf(m));
        if (keyOf(m) === selectedKey) { currentMail = null; selectedKey = null; }
        await loadList();
      });
      toast(isTrash ? t('purgedToast') : t('movedToTrashToast'));
    } catch (ex) { toast(t('deleteFailed', { error: ex.message || ex })); }
  }
}

/**
 * 批量删除当前多选的邮件。
 */
async function deleteSelectedMails() {
  const targets = baseList.filter((m) => selectedKeys.has(keyOf(m)));
  if (!targets.length) return;
  if (targets.length === 1) {
    await executeMailAction('delete', targets[0]);
    return;
  }
  const isTrash = inTrashView();
  if (!confirm(t(isTrash ? 'confirmPurgeMulti' : 'confirmDeleteMulti', { count: targets.length }))) return;
  try {
    await withLoading(t('deletingMail'), async () => {
      for (const m of targets) {
        await api.deleteMail(m.accountId, m.uid, folderForMail(m));
        if (keyOf(m) === selectedKey) { currentMail = null; selectedKey = null; }
      }
      selectedKeys.clear();
      lastAnchorKey = null;
      await loadList();
    });
    toast(t(isTrash ? 'purgedMultiToast' : 'movedToTrashMultiToast', { count: targets.length }));
  } catch (ex) { toast(t('deleteFailed', { error: ex.message || ex })); }
}
$('search').addEventListener('input', (e) => {
  query = e.target.value.trim();
  clearTimeout(searchTimer);
  // 仅本地即时过滤中栏列表，不重绘左栏、不清空右侧正在阅读的邮件，避免画面跳动
  searchTimer = setTimeout(() => { renderList(); }, 100);
});
$('markAllBtn').addEventListener('click', async () => {
  const unread = baseList.filter((m) => !m.seen);
  if (!unread.length) return;
  await withLoading(t('markingAllRead'), () => Promise.allSettled(unread.map((m) => api.markMail(m.accountId, m.uid, true, folderForMail(m)))));
  unread.forEach((m) => { m.seen = true; });
  if (listFilter === 'unread') listFilter = 'all';
  renderSide(); renderList();
  toast(t('markedAllReadToast'));
});
$('refreshBtn').addEventListener('click', async () => {
  const btn = $('refreshBtn');
  if (btn.classList.contains('busy')) return;
  btn.classList.add('busy');
  try {
    await withLoading(t('syncingAll'), async () => {
      if (currentView.type === 'sent') {
        await loadList({ refresh: true });
      } else {
        await api.startAll(); // 各账号重新拉取 INBOX（一个失败不影响其他）
        await loadList();
      }
    });
    toast(t('syncedAllToast'));
  } catch (e) { toast(t('syncAllFailed', { error: e.message || e })); }
  btn.classList.remove('busy');
});

// 左侧账号卡片右键菜单：切换文件夹（收件箱/已发送/草稿箱/已删除）、立即收取或编辑设置
const acctMenu = $('acctMenu');
const mailMenu = $('mailMenu');
let mailMenuTargetKey = null;
function hideAcctMenu() {
  if (acctMenu) acctMenu.hidden = true;
}
function hideMailMenu() {
  if (mailMenu) mailMenu.hidden = true;
  mailMenuTargetKey = null;
}
$('accounts').addEventListener('contextmenu', (e) => {
  const card = e.target.closest('[data-acct]');
  if (!card || !acctMenu) return;
  e.preventDefault();
  hideMailMenu();
  const id = card.getAttribute('data-acct');
  const a = accounts.find((x) => x.id === id);
  if (!a) return;
  const folderItems = getAccountFolders(id).map((f) => {
    const active = currentView.type === 'account' && currentView.accountId === id && currentFolderKey === f.key && !query;
    return '<button type="button" class="' + (active ? 'active' : '') + '" data-acct-folder="' + esc(f.key) + '" data-acct-id="' + esc(id) + '">' +
      '<span aria-hidden="true">' + f.icon + '</span><span>' + esc(f.name) + '</span>' +
      (active ? '<span class="ctx-check" aria-hidden="true">✓</span>' : '') +
    '</button>';
  }).join('');
  acctMenu.innerHTML =
    folderItems +
    '<div class="ctx-sep" role="separator"></div>' +
    '<button type="button" data-acct-sync="' + esc(id) + '">' + t('ctxSyncAccount') + '</button>' +
    '<button type="button" data-acct-edit="' + esc(id) + '">' + t('ctxEditAccount') + '</button>';
  acctMenu.hidden = false;
  const mw = acctMenu.offsetWidth || 180;
  const mh = acctMenu.offsetHeight || 240;
  const x = Math.min(e.clientX, window.innerWidth - mw - 8);
  const y = Math.min(e.clientY, window.innerHeight - mh - 8);
  acctMenu.style.left = Math.max(8, x) + 'px';
  acctMenu.style.top = Math.max(8, y) + 'px';
});
acctMenu.addEventListener('click', async (e) => {
  const folderBtn = e.target.closest('[data-acct-folder]');
  if (folderBtn) {
    const id = folderBtn.getAttribute('data-acct-id');
    const folderKey = folderBtn.getAttribute('data-acct-folder');
    hideAcctMenu();
    await switchAccountFolder(id, folderKey);
    return;
  }
  const syncBtn = e.target.closest('[data-acct-sync]');
  if (syncBtn) {
    const id = syncBtn.getAttribute('data-acct-sync');
    hideAcctMenu();
    await syncAccountNow(id);
    return;
  }
  const editBtn = e.target.closest('[data-acct-edit]');
  if (editBtn) {
    const id = editBtn.getAttribute('data-acct-edit');
    hideAcctMenu();
    manageOverlay.classList.add('open');
    renderManageEdit(id);
  }
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('#acctMenu')) hideAcctMenu();
  if (!e.target.closest('#mailMenu')) hideMailMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { hideAcctMenu(); hideMailMenu(); }
  if (e.key === 'Delete' && selectedKeys.size > 0 && !document.querySelector('.overlay.open') && !/INPUT|TEXTAREA|SELECT/.test((document.activeElement || {}).tagName || '')) {
    e.preventDefault();
    deleteSelectedMails();
  }
});
window.addEventListener('blur', () => { hideAcctMenu(); hideMailMenu(); });
$('list').addEventListener('scroll', hideMailMenu);

// 中栏邮件列表右键菜单：显示回复、转发、星标、标为已读/未读与删除
$('list').addEventListener('contextmenu', (e) => {
  const row = e.target.closest('.mail');
  if (!row || !mailMenu) return;
  const openBtn = row.querySelector('[data-mail]');
  const key = openBtn ? openBtn.getAttribute('data-mail') : '';
  const m = baseList.find((x) => keyOf(x) === key);
  if (!m) return;
  e.preventDefault();
  hideAcctMenu();
  mailMenuTargetKey = key;
  if (selectedKeys.size > 1 && selectedKeys.has(key)) {
    const isTrash = inTrashView();
    mailMenu.innerHTML =
      '<button type="button" class="danger" data-mail-act="batch-delete">' + TRASH_ICON_SVG + '<span>' + t(isTrash ? 'batchPurgeBtn' : 'batchDeleteBtn', { count: selectedKeys.size }) + '</span></button>' +
      '<div class="ctx-sep" role="separator"></div>' +
      '<button type="button" data-mail-act="clear-sel">' + t('clearSelection') + '</button>';
  } else {
    if (!selectedKeys.has(key)) {
      selectedKeys = new Set([key]);
      lastAnchorKey = key;
      renderList();
    }
    const isTrash = folderForMail(m) === 'Trash' || inTrashView();
    mailMenu.innerHTML =
      '<button type="button" data-mail-act="reply">' + t('replyBtn') + '</button>' +
      '<button type="button" data-mail-act="forward">' + t('forwardBtn') + '</button>' +
      '<button type="button" data-mail-act="star">' + (m.flagged ? t('unstarBtn') : t('starBtn')) + '</button>' +
      '<button type="button" data-mail-act="unread">' + (m.seen ? t('markUnreadBtn') : t('markReadBtn')) + '</button>' +
      '<div class="ctx-sep" role="separator"></div>' +
      '<button type="button" class="danger" data-mail-act="delete">' + TRASH_ICON_SVG + '<span>' + (isTrash ? t('purgeBtn') : t('deleteBtn')) + '</span></button>';
  }
  mailMenu.hidden = false;
  const mw = mailMenu.offsetWidth || 176;
  const mh = mailMenu.offsetHeight || 220;
  const x = Math.min(e.clientX, window.innerWidth - mw - 8);
  const y = Math.min(e.clientY, window.innerHeight - mh - 8);
  mailMenu.style.left = Math.max(8, x) + 'px';
  mailMenu.style.top = Math.max(8, y) + 'px';
});
mailMenu.addEventListener('click', async (e) => {
  const actBtn = e.target.closest('[data-mail-act]');
  if (!actBtn) return;
  const act = actBtn.getAttribute('data-mail-act');
  const m = baseList.find((x) => keyOf(x) === mailMenuTargetKey);
  hideMailMenu();
  if (act === 'batch-delete') { await deleteSelectedMails(); return; }
  if (act === 'clear-sel') { selectedKeys = selectedKey ? new Set([selectedKey]) : new Set(); renderList(); return; }
  if (m) await executeMailAction(act, m);
});
$('composeBtn').addEventListener('click', () => openCompose());
$('composeClose').addEventListener('click', closeCompose);
$('composeForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const accountId = $('cFrom').value;
  if (!accountId) { $('composeMsg').textContent = t('addAccountFirst'); return; }
  $('composeMsg').textContent = t('sending');
  try {
    await withLoading(t('sendingLoading'), async () => {
      await api.sendMail(accountId, {
        to: $('cTo').value,
        cc: $('cCc').value,
        subject: $('cSubject').value,
        text: $('cBody').value,
        attachments: composeAttachments.map(({ filename, path }) => ({ filename, path })),
      });
      $('composeMsg').textContent = t('sentMsg');
      setTimeout(closeCompose, 600);
      await loadList({ refresh: currentView.type === 'sent' || (currentView.type === 'account' && currentFolderKey === 'Sent') });
    });
  } catch (ex) { $('composeMsg').textContent = t('sendFailed', { error: ex.message || ex }); }
});
$('attachBtn')?.addEventListener('click', async () => {
  if (!api.pickAttachments) return;
  const picked = await api.pickAttachments();
  if (!Array.isArray(picked) || !picked.length) return;
  for (const item of picked) {
    if (item && item.path && !composeAttachments.some((x) => x.path === item.path)) {
      composeAttachments.push(item);
    }
  }
  renderComposeAttachments();
});
$('composeAttachList')?.addEventListener('click', (e) => {
  const rm = e.target.closest('[data-rm-attach]');
  if (!rm) return;
  const idx = Number(rm.getAttribute('data-rm-attach'));
  if (!Number.isNaN(idx)) {
    composeAttachments.splice(idx, 1);
    renderComposeAttachments();
  }
});
$('draftBtn').addEventListener('click', async () => {
  await withLoading(t('savingDraft'), () => api.saveDraft({ accountId: $('cFrom').value, to: $('cTo').value, cc: $('cCc').value, subject: $('cSubject').value, body: $('cBody').value }));
  $('composeMsg').textContent = t('draftSaved');
});

/* 账号管理弹窗事件 */
$('manageAccountsBtn').addEventListener('click', openManageAccounts);
$('manageClose').addEventListener('click', closeManageAccounts);
$('manageBody').addEventListener('change', async (e) => {
  const sel = e.target.closest('[data-manage-interval]');
  if (!sel) return;
  const id = sel.getAttribute('data-manage-interval');
  const minutes = Number(sel.value);
  try {
    await api.updateAccount(id, { pollSeconds: minutes * 60 });
    await refreshAccounts();
    toast(t('intervalUpdatedToast', { name: accountOf(id).name, val: minutes === 0 ? t('intervalManual') : t('intervalMinShort', { min: minutes }) }));
  } catch (ex) { toast(t('updateFailed', { error: ex.message || ex })); }
});
$('manageBody').addEventListener('click', async (e) => {
  if (e.target.closest('[data-manage-add]')) { renderManageAdd(); return; }
  const providerBtn = e.target.closest('[data-provider]');
  if (providerBtn) { setProvider(providerBtn.getAttribute('data-provider')); return; }
  const editBtn = e.target.closest('[data-manage-edit]');
  if (editBtn) { renderManageEdit(editBtn.getAttribute('data-manage-edit')); return; }
  if (e.target.closest('[data-manage-back]')) { renderManageList(); return; }
  const delBtn = e.target.closest('[data-manage-delete]');
  if (delBtn) {
    const id = delBtn.getAttribute('data-manage-delete');
    const a = accountOf(id);
    const slot = document.querySelector('[data-manage-confirm-slot="' + id + '"]');
    document.querySelectorAll('[data-manage-confirm-slot]').forEach((s) => { s.innerHTML = ''; });
    if (slot) {
      slot.innerHTML = '<div class="manage-confirm">' + esc(t('confirmDeleteAccount', { name: a.name, email: a.email })) +
        '<div class="row"><button type="button" class="mini-btn danger" data-manage-confirm-delete="' + id + '">' + t('confirmDeleteBtn') + '</button>' +
        '<button type="button" class="mini-btn" data-manage-cancel-delete="1">' + t('cancel') + '</button></div></div>';
    }
    return;
  }
  if (e.target.closest('[data-manage-cancel-delete]')) { renderManageList(); return; }
  const confirmBtn = e.target.closest('[data-manage-confirm-delete]');
  if (confirmBtn) {
    const delId = confirmBtn.getAttribute('data-manage-confirm-delete');
    const removed = accountOf(delId);
    try {
      await withLoading(t('deletingAccount'), async () => {
        await api.removeAccount(delId);
        if (currentView.accountId === delId) currentView = { type: 'unified' };
        currentMail = null; selectedKey = null;
        await refreshAccounts();
        await loadList();
        renderManageList();
      });
      toast(t('accountDeletedToast', { name: removed.name }));
    } catch (ex) { toast(t('deleteFailed', { error: ex.message || ex })); }
  }
});
$('manageBody').addEventListener('submit', async (e) => {
  if (e.target.id === 'addForm') { handleAddAccount(e); return; }
  if (e.target.id !== 'editAccountForm') return;
  e.preventDefault();
  const id = e.target.getAttribute('data-account');
  const a = accountOf(id);
  const name = $('editName').value.trim();
  const email = $('editEmail').value.trim();
  const err = $('editError');
  if (!name) { err.textContent = t('emptyAccountName'); return; }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { err.textContent = t('invalidEmail'); return; }
  if (accounts.some((x) => x.id !== id && x.email.toLowerCase() === email.toLowerCase())) { err.textContent = t('emailUsedByOther'); return; }
  try {
    const patch = {
      name, email,
      password: $('editCode').value, // 留空 = 不修改
      tlsInsecure: $('editTlsInsecure') ? $('editTlsInsecure').checked : undefined,
    };
    if (a.authType === 'oauth2') {
      const clientId = $('editOauthId').value.trim();
      const clientSecret = $('editOauthSecret').value.trim();
      const originalId = (a.oauth && a.oauth.clientId) || a.oauthClientId || (a.provider === 'gmail' ? BUILTIN_GOOGLE_OAUTH.clientId : '');
      if (pendingOAuth) {
        if (clientId !== pendingOAuth.clientId || (clientSecret && clientSecret !== pendingOAuth.clientSecret)) {
          err.textContent = t('oauthChangedReauth');
          return;
        }
        patch.oauth = pendingOAuth;
      } else if (clientId !== originalId || clientSecret) {
        err.textContent = t('reauthBeforeSave');
        return;
      }
    }
    const submitBtn = e.target.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    try {
      await withLoading(t('processing'), async () => {
        await api.updateAccount(id, patch);
        pendingOAuth = null;
        await refreshAccounts();
        await loadList();
        renderManageList();
      });
      toast(t('accountSavedToast', { name }));
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  } catch (ex) { err.textContent = t('saveFailed', { error: ex.message || ex }); }
});
function closeCloseModal() { const el = $('closeOverlay'); if (el) el.classList.remove('open'); }
function closeSyncSettingsModal() { closeCustomSelectMenus(); const el = $('syncSettingsOverlay'); if (el) el.classList.remove('open'); }

const customSelectRegistry = [];
function closeCustomSelectMenus(exceptWrap) {
  customSelectRegistry.forEach((item) => {
    if (item.wrap !== exceptWrap) {
      item.wrap.classList.remove('open');
      item.menu.classList.remove('open');
      item.trigger.setAttribute('aria-expanded', 'false');
    }
  });
}
function syncCustomSelect(selectEl) {
  const item = customSelectRegistry.find((x) => x.select === selectEl);
  if (!item) return;
  const { trigger, valSpan, menu } = item;
  const opts = Array.from(selectEl.options || []);
  const cur = opts.find((o) => o.value === selectEl.value) || opts[0];
  valSpan.textContent = cur ? cur.textContent : '';
  trigger.disabled = Boolean(selectEl.disabled);
  menu.innerHTML = '';
  opts.forEach((o) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ui-select-option' + (o.value === selectEl.value ? ' active' : '');
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', o.value === selectEl.value ? 'true' : 'false');
    const label = document.createElement('span');
    label.textContent = o.textContent;
    const dot = document.createElement('span');
    dot.className = 'ui-select-dot';
    dot.setAttribute('aria-hidden', 'true');
    btn.appendChild(label);
    btn.appendChild(dot);
    btn.addEventListener('click', () => {
      if (selectEl.value !== o.value) {
        selectEl.value = o.value;
        selectEl.dispatchEvent(new Event('change', { bubbles: true }));
      }
      syncCustomSelect(selectEl);
      closeCustomSelectMenus();
    });
    menu.appendChild(btn);
  });
}
function enhanceSelect(selectEl) {
  if (!selectEl || selectEl.dataset.enhanced === '1') return;
  selectEl.dataset.enhanced = '1';
  selectEl.style.display = 'none';
  const wrap = document.createElement('div');
  wrap.className = 'ui-select';
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'ui-select-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  const valSpan = document.createElement('span');
  valSpan.className = 'ui-select-value';
  trigger.appendChild(valSpan);
  trigger.insertAdjacentHTML('beforeend', '<svg class="ui-select-caret" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>');
  const menu = document.createElement('div');
  menu.className = 'ui-select-menu';
  menu.setAttribute('role', 'listbox');
  wrap.appendChild(trigger);
  document.body.appendChild(menu);
  selectEl.parentNode.insertBefore(wrap, selectEl.nextSibling);
  const item = { select: selectEl, wrap, trigger, valSpan, menu };
  customSelectRegistry.push(item);
  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    if (selectEl.disabled) return;
    const willOpen = !wrap.classList.contains('open');
    closeCustomSelectMenus(willOpen ? wrap : null);
    if (!willOpen) return;
    syncCustomSelect(selectEl);
    const rect = trigger.getBoundingClientRect();
    menu.style.width = rect.width + 'px';
    menu.style.left = rect.left + 'px';
    menu.classList.add('open');
    const menuH = Math.min(248, menu.scrollHeight || 200);
    const spaceBelow = window.innerHeight - rect.bottom - 12;
    const top = spaceBelow >= menuH || spaceBelow >= rect.top ? (rect.bottom + 6) : Math.max(12, rect.top - menuH - 6);
    menu.style.top = top + 'px';
    wrap.classList.add('open');
    trigger.setAttribute('aria-expanded', 'true');
  });
  selectEl.addEventListener('change', () => syncCustomSelect(selectEl));
  const mo = new MutationObserver(() => syncCustomSelect(selectEl));
  mo.observe(selectEl, { childList: true, subtree: true, characterData: true, attributes: true });
  syncCustomSelect(selectEl);
}
document.addEventListener('click', (e) => {
  if (!e.target.closest('.ui-select') && !e.target.closest('.ui-select-menu')) closeCustomSelectMenus();
});
window.addEventListener('resize', () => closeCustomSelectMenus());
enhanceSelect($('cFrom'));
enhanceSelect($('syncGlobalInterval'));
enhanceSelect($('syncCloseAction'));
async function openSyncSettingsModal() {
  const sel = $('syncGlobalInterval');
  if (sel) {
    const defMin = typeof prefs.defaultPollMinutes === 'number'
      ? prefs.defaultPollMinutes
      : intervalMinutes((accounts[0] && accounts[0].pollSeconds) ?? 300);
    sel.innerHTML = intervalOptionsHtml(defMin);
    syncCustomSelect(sel);
  }
  const closeSel = $('syncCloseAction');
  if (closeSel) {
    closeSel.value = closeActionPref || 'ask';
    syncCustomSelect(closeSel);
  }
  const notifyEl = $('syncNotifyEnabled');
  if (notifyEl) notifyEl.checked = notificationsOn();
  const autoEl = $('syncAutoStart');
  if (autoEl) {
    autoEl.checked = false;
    if (api.getAutoStart) {
      try { autoEl.checked = Boolean(await api.getAutoStart()); } catch (_) {}
    }
  }
  const el = $('syncSettingsOverlay');
  if (el) el.classList.add('open');
}
if ($('btnSyncSettings')) $('btnSyncSettings').addEventListener('click', openSyncSettingsModal);
if ($('syncSettingsClose')) $('syncSettingsClose').addEventListener('click', closeSyncSettingsModal);
if ($('syncSettingsCancel')) $('syncSettingsCancel').addEventListener('click', closeSyncSettingsModal);
if ($('syncSettingsSave')) {
  $('syncSettingsSave').addEventListener('click', async () => {
    const sel = $('syncGlobalInterval');
    const minutes = Number(sel ? sel.value : 5);
    const pollSeconds = minutes * 60;
    const closeSel = $('syncCloseAction');
    const closeActionVal = closeSel ? closeSel.value : null;
    const notifyEl = $('syncNotifyEnabled');
    const notifyEnabled = notifyEl ? Boolean(notifyEl.checked) : notificationsOn();
    const autoEl = $('syncAutoStart');
    const autoEnabled = autoEl ? Boolean(autoEl.checked) : null;
    try {
      await withLoading(t('applyingSyncSettings'), async () => {
        prefs.defaultPollMinutes = minutes;
        const prefsPatch = { defaultPollMinutes: minutes };
        if (closeActionVal) {
          closeActionPref = (closeActionVal === 'tray' || closeActionVal === 'quit') ? closeActionVal : null;
          prefsPatch.closeAction = closeActionPref || 'ask';
        }
        await api.setPrefs(prefsPatch).catch(() => {});
        if (notifyEnabled !== notificationsOn()) {
          await setNotifications(notifyEnabled, true);
        }
        await Promise.all(accounts.map((a) => api.updateAccount(a.id, { pollSeconds })));
        if (autoEnabled !== null && api.setAutoStart) {
          await api.setAutoStart(autoEnabled);
        }
        await refreshAccounts();
      });
      closeSyncSettingsModal();
      toast(minutes === 0 ? t('appliedManualToast') : t('appliedIntervalToast', { min: minutes }));
    } catch (ex) {
      toast(t('settingsFailed', { error: ex.message || ex }));
    }
  });
}
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (customSelectRegistry.some((x) => x.wrap.classList.contains('open'))) { closeCustomSelectMenus(); return; }
    closeCompose(); closeManageAccounts(); closeCloseModal(); closeSyncSettingsModal();
  }
});

/* 拖拽排序：HTML5 拖放 + Alt+↑/↓ 键盘 */
const accountsEl = $('accounts');
accountsEl.addEventListener('dragstart', (e) => {
  const item = e.target.closest('.account');
  if (!item) return;
  dragAccountId = item.getAttribute('data-acct');
  item.classList.add('dragging');
  if (e.dataTransfer) { e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', dragAccountId); } catch (_) {} }
});
accountsEl.addEventListener('dragover', (e) => {
  if (!dragAccountId) return;
  const item = e.target.closest('.account');
  if (!item) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
  accountsEl.querySelectorAll('.account').forEach((x) => x.classList.remove('drag-over'));
  if (item.getAttribute('data-acct') !== dragAccountId) item.classList.add('drag-over');
});
accountsEl.addEventListener('dragleave', (e) => {
  const item = e.target.closest('.account');
  if (item) item.classList.remove('drag-over');
});
accountsEl.addEventListener('drop', (e) => {
  if (!dragAccountId) return;
  const item = e.target.closest('.account');
  if (!item) return;
  e.preventDefault();
  const rect = item.getBoundingClientRect();
  const after = e.clientY > rect.top + rect.height / 2;
  const targetId = item.getAttribute('data-acct');
  const dragId = dragAccountId;
  dragAccountId = null;
  accountsEl.querySelectorAll('.account').forEach((x) => x.classList.remove('drag-over', 'dragging'));
  moveAccountTo(dragId, targetId, after);
});
accountsEl.addEventListener('dragend', () => {
  dragAccountId = null;
  accountsEl.querySelectorAll('.account').forEach((x) => x.classList.remove('drag-over', 'dragging'));
});
accountsEl.addEventListener('keydown', (e) => {
  if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
  const head = e.target.closest('[data-acct-head]');
  if (!head) return;
  e.preventDefault();
  const id = head.getAttribute('data-acct-head');
  const ids = accounts.map((a) => a.id);
  const i = ids.indexOf(id);
  const j = i + (e.key === 'ArrowDown' ? 1 : -1);
  if (j < 0 || j >= ids.length) return;
  const tmp = ids[i]; ids[i] = ids[j]; ids[j] = tmp;
  saveAccountOrder(ids);
});

// 主进程推送：某个账号状态变了 / 有新邮件
api.onAccountStatus(() => refreshAccounts());
// 代理状态推送：探测完成 / 重新探测后更新左栏底部的网络显示
if (api.onProxyStatus) api.onProxyStatus((p) => { proxyInfo = p; renderSide(); });
api.onMailUpdated((p) => {
  if (currentView.type === 'unified' || currentView.type === 'starred' || currentView.accountId === p.accountId) loadList();
  refreshAccounts();
});
if (api.onNewMailNotify) {
  api.onNewMailNotify((p) => {
    if (!notificationsOn() || !p) return;
    playNewMailSound();
    const fromName = splitFrom(p.from || '').name || p.accountName || t('newMailFallback');
    const title = p.count > 1 ? t('newMailMulti', { count: p.count }) : t('newMailSingle', { from: fromName });
    const body = p.subject || t('noSubject');
    toast(title + '：' + body);
    if (window.Notification) {
      const showDesk = () => {
        try {
          const n = new Notification(title, { body });
          n.onclick = () => {
            if (api.showWindow) api.showWindow().catch(() => {});
            window.focus();
            currentView = { type: 'unified' };
            currentFolderKey = 'INBOX';
            query = '';
            const s = $('search'); if (s) s.value = '';
            loadList().then(() => {
              const m = baseList.find((x) => x.accountId === p.accountId && String(x.uid) === String(p.uid))
                || { accountId: p.accountId, uid: p.uid };
              openMail(m);
            });
          };
        } catch (_) {}
      };
      if (Notification.permission === 'granted') showDesk();
      else if (Notification.permission === 'default') {
        Notification.requestPermission().then((perm) => { if (perm === 'granted') showDesk(); }).catch(() => {});
      }
    }
  });
}
// 点系统通知：回到全部收件箱，打开对应的那封邮件（主进程已把窗口显示出来）
api.onNotificationClick((p) => {
  currentView = { type: 'unified' };
  currentFolderKey = 'INBOX';
  query = '';
  const s = $('search'); if (s) s.value = '';
  loadList().then(() => {
    const m = baseList.find((x) => x.accountId === p.accountId && String(x.uid) === String(p.uid))
      || { accountId: p.accountId, uid: p.uid };
    openMail(m);
  });
});

/* ---------- 关闭窗口选择（缩小到托盘 / 直接退出） ---------- */
let closeActionPref = null;
function handleCloseChoice(action) {
  closeCloseModal();
  if ($('closeRemember') && $('closeRemember').checked && api.setPrefs) {
    closeActionPref = action;
    api.setPrefs({ closeAction: action }).catch(() => {});
  }
  if (action === 'tray' && api.hideToTray) api.hideToTray();
  else if (action === 'quit' && api.quitApp) api.quitApp();
}
if ($('closeCancel')) $('closeCancel').addEventListener('click', closeCloseModal);
if ($('closeModalX')) $('closeModalX').addEventListener('click', closeCloseModal);
if ($('closeToTray')) $('closeToTray').addEventListener('click', () => handleCloseChoice('tray'));
if ($('closeQuit')) $('closeQuit').addEventListener('click', () => handleCloseChoice('quit'));
if (api.onCloseRequested) {
  api.onCloseRequested(() => {
    if (closeActionPref === 'tray' && api.hideToTray) { api.hideToTray(); return; }
    if (closeActionPref === 'quit' && api.quitApp) { api.quitApp(); return; }
    if ($('closeRemember')) $('closeRemember').checked = false;
    if ($('closeOverlay')) $('closeOverlay').classList.add('open');
  });
}

/* ---------- 三栏分隔条拖拽调节宽度 ---------- */
const DEFAULT_SIDE_W = 276;
const DEFAULT_LIST_W = 394;
let sideWidth = DEFAULT_SIDE_W;
let listWidth = DEFAULT_LIST_W;

function clampColWidths(nextSide, nextList) {
  const mainEl = document.querySelector('.main');
  const totalW = mainEl ? mainEl.clientWidth : window.innerWidth;
  const minRead = 260;
  let s = Math.max(200, Math.min(440, Math.round(nextSide)));
  let l = Math.max(260, Math.min(620, Math.round(nextList)));
  if (totalW > 0 && s + l + 16 + minRead > totalW) {
    const avail = Math.max(460, totalW - 16 - minRead);
    if (s + l > avail) {
      const ratio = avail / (s + l);
      s = Math.max(180, Math.round(s * ratio));
      l = Math.max(240, avail - s);
    }
  }
  return { s, l };
}

function applyColWidths(nextSide, nextList) {
  const { s, l } = clampColWidths(nextSide, nextList);
  sideWidth = s;
  listWidth = l;
  document.documentElement.style.setProperty('--side-w', s + 'px');
  document.documentElement.style.setProperty('--list-w', l + 'px');
}

function bindSplitter(el, which) {
  if (!el) return;
  let dragging = false;
  let startX = 0;
  let startSide = sideWidth;
  let startList = listWidth;

  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    dragging = true;
    startX = e.clientX;
    startSide = sideWidth;
    startList = listWidth;
    el.classList.add('dragging');
    el.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  el.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - startX;
    if (which === 'side') applyColWidths(startSide + dx, startList);
    else applyColWidths(startSide, startList + dx);
  });
  const endDrag = (e) => {
    if (!dragging) return;
    dragging = false;
    el.classList.remove('dragging');
    try { el.releasePointerCapture(e.pointerId); } catch (_) {}
    if (api.setPrefs) api.setPrefs({ sideWidth, listWidth }).catch(() => {});
  };
  el.addEventListener('pointerup', endDrag);
  el.addEventListener('pointercancel', endDrag);
  el.addEventListener('dblclick', () => {
    if (which === 'side') applyColWidths(DEFAULT_SIDE_W, listWidth);
    else applyColWidths(sideWidth, DEFAULT_LIST_W);
    if (api.setPrefs) api.setPrefs({ sideWidth, listWidth }).catch(() => {});
  });
  el.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 24 : 10;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (which === 'side') applyColWidths(sideWidth - step, listWidth);
      else applyColWidths(sideWidth, listWidth - step);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (which === 'side') applyColWidths(sideWidth + step, listWidth);
      else applyColWidths(sideWidth, listWidth + step);
    } else return;
    if (api.setPrefs) api.setPrefs({ sideWidth, listWidth }).catch(() => {});
  });
}

bindSplitter($('splitterSide'), 'side');
bindSplitter($('splitterList'), 'list');

/* ---------- 启动 ---------- */
(async () => {
  try {
    presets = await api.listPresets();
    prefs = await api.getPrefs();
  } catch (_) { prefs = {}; }
  if (prefs && (typeof prefs.sideWidth === 'number' || typeof prefs.listWidth === 'number')) {
    applyColWidths(
      typeof prefs.sideWidth === 'number' ? prefs.sideWidth : DEFAULT_SIDE_W,
      typeof prefs.listWidth === 'number' ? prefs.listWidth : DEFAULT_LIST_W
    );
  }
  closeActionPref = (prefs && (prefs.closeAction === 'tray' || prefs.closeAction === 'quit')) ? prefs.closeAction : null;
  if (window.I18N && prefs && (prefs.language === 'zh' || prefs.language === 'en' || prefs.language === 'auto')) {
    if (prefs.language !== window.I18N.getPreference()) {
      window.I18N.setPreference(prefs.language);
      applyLanguage();
    }
  }
  applyTheme(prefs.theme || 'auto');
  applyNotifyToggle();
  try { proxyInfo = await api.getProxyStatus(); } catch (_) { proxyInfo = null; }
  await refreshAccounts();
  renderList();
  renderRead();
  await loadList();
})();
