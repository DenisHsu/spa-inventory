'use strict';
// ─────────────── 設定 ───────────────
const CONFIG = {
  GAS_URL: 'https://script.google.com/macros/s/AKfycbyLzU7wgTLEh2tJeKut0O6xTUGkXyCF8z6NsThV5MRFxYYUnKFGOKE8vBdqYVS6mJfH/exec',
  LIFF_ID: '2013165223-gAkrrCqN',
  COOLDOWN_MS: 3000,
  FETCH_TIMEOUT_MS: 25000,
  // 測試模式（網址加 ?dev=帳號 可略過 LINE 登入）。客戶測試結束、後端 AUTH_MODE 改成 LINE 時，這裡一起改成 false
  ALLOW_DEV: true,
};
const QUEUE_PREFIX = 'spa-inv-queue-v2:'; // 每位員工各自一個佇列（共用手機時不會看到別人的送出紀錄）
const queueKey = () => QUEUE_PREFIX + (S.me ? S.me.userId : 'anon');

// ─────────────── 狀態與工具 ───────────────
const S = { customer: '', customerName: '', dev: null, me: null, products: [], byId: {}, categories: [], queue: [], mode: 'home', params: null, cart: [], working: false };
const $ = id => document.getElementById(id);
const h = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : (Date.now() + '-' + Math.random())).replace(/[^A-Za-z0-9]/g, '').slice(0, 32);
const can = perm => !!(S.me && S.me.permissions.indexOf(perm) >= 0);
const parseTW = s => (s ? new Date(String(s).replace(' ', 'T') + '+08:00') : null);

function toast(msg, type = 'info', ms = 2600) {
  const t = $('toast');
  t.className = type; t.textContent = msg; t.style.display = 'block';
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.style.display = 'none'), ms);
}
let audioCtx = null;
function feedback(ok) {
  try { navigator.vibrate && navigator.vibrate(ok ? 60 : [120, 80, 120]); } catch (e) {}
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = ok ? 880 : 220; g.gain.value = 0.08;
    o.connect(g); g.connect(audioCtx.destination); o.start(); o.stop(audioCtx.currentTime + (ok ? 0.08 : 0.25));
  } catch (e) {}
}

/** 畫面中央的大提示：type = ok（已刷）/ err（無法辨識）/ warn */
function flash(type, text, sub, ms) {
  const f = $('flash');
  f.className = type; $('flashText').textContent = text; $('flashSub').textContent = sub || '';
  f.style.display = 'block';
  clearTimeout(flash._t);
  if (ms !== 0) flash._t = setTimeout(() => (f.style.display = 'none'), ms || 1300);
}
const hideFlash = () => { clearTimeout(flash._t); $('flash').style.display = 'none'; $('flashStop').style.display = 'none'; };

// 錯誤代碼對應的補充說明（伺服器訊息本身已是中文）
const HINT = {
  NETWORK: '網路連線失敗，請確認網路後重試',
  SYSTEM_BUSY: '系統忙碌，請稍後重試',
  AUTH_SERVICE_UNAVAILABLE: 'LINE 驗證服務暫時異常，請稍後重試',
  STOCKTAKE_LOCKED: '請等對方盤點完成，或聯絡店長解除',
  STOCKTAKE_PENDING: '請等管理者核准或退回後再盤點',
  NO_ACTIVE_BATCH: '請管理者先開立盤點批次',
  PRODUCT_NOT_FOUND: '如果是剛新增的商品，請回首頁重新整理',
  EMPLOYEE_PENDING: '請聯絡店長或管理者核准帳號',
};
const errText = r => (r && r.message ? r.message : '發生錯誤') + (r && HINT[r.code] && r.message !== HINT[r.code] ? '。' + HINT[r.code] : '');

// ─────────────── API ───────────────
async function authFields() {
  if (S.dev) return { devUserId: S.dev.id, devUserName: S.dev.name };
  const dec = liff.getDecodedIDToken && liff.getDecodedIDToken();
  if (!dec || dec.exp * 1000 < Date.now() + 60000) { // ID Token 一小時過期：重新登入（佇列已存在手機裡）
    saveQueue();
    liff.login({ redirectUri: location.href });
    throw { code: 'AUTH_REDIRECT', message: '重新登入中…' };
  }
  return { idToken: liff.getIDToken() };
}

/** 呼叫後端。網路錯誤會用同一個 requestId 自動重試（後端有防重複，不會重複入帳） */
async function api(action, body = {}, opt = {}) {
  const retries = opt.retries == null ? 2 : opt.retries;
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      const payload = Object.assign({ action }, body, await authFields());
      if (opt.requestId) payload.requestId = opt.requestId;
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), CONFIG.FETCH_TIMEOUT_MS);
      const res = await fetch(CONFIG.GAS_URL, {
        method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload), signal: ctl.signal,
      });
      clearTimeout(timer);
      const j = await res.json();
      if (!j.ok && j.code === 'AUTH_EXPIRED' && !S.dev) { saveQueue(); liff.login({ redirectUri: location.href }); }
      if (!j.ok && j.code === 'SYSTEM_BUSY' && i < retries) { await sleep(1500 * (i + 1)); continue; }
      return j;
    } catch (e) {
      if (e && e.code === 'AUTH_REDIRECT') throw e;
      lastErr = e;
      if (i < retries) await sleep(1000 * (i + 1));
    }
  }
  return { ok: false, code: 'NETWORK', message: HINT.NETWORK, network: true, error: String(lastErr) };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ─────────────── 商品快取 ───────────────
function setProducts(list) {
  S.products = list; S.byId = {};
  // 同時用商品ID與 QR編碼查得到（舊資料的商品ID可能是中文，例如 QR編碼 SPA-A-68）
  list.forEach(p => {
    S.byId[String(p.productId).toUpperCase()] = p;
    const k = String(p.qrCode || '').toUpperCase().replace(/^SPA-/, '');
    if (k && !S.byId[k]) S.byId[k] = p;
  });
}
const PRODUCT_CODE_RE = /^[A-Z0-9][A-Z0-9+\-_.]{0,39}$/;   // AE-01、AC-20B、BCU、4K、AI-60+61
const CUSTOMER_ID_RE = /^[A-Z0-9_-]{1,30}$/;
const CUSTOMER_QR_PREFIX = 'SPA-CUS-';
const isCustomerQr = raw => String(raw || '').trim().toUpperCase().indexOf(CUSTOMER_QR_PREFIX) === 0;
const BUNDLE_QR_PREFIX = 'SPA-SET-';
const BUNDLE_ID_RE = /^B\d{3,6}$/;
/** 商品組合 QR：SPA-SET-B001 */
const isBundleQr = raw => { const s = String(raw || '').trim().toUpperCase().replace(/\s+/g, ''); return s.indexOf(BUNDLE_QR_PREFIX) === 0 && BUNDLE_ID_RE.test(s.slice(BUNDLE_QR_PREFIX.length)); };
/** 接受商品 QR 內容或手動輸入：SPA-AE-01 / AE-01 / ae-01；客戶 QR 不算 */
function normalize(raw) {
  let s = String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
  if (s.indexOf(CUSTOMER_QR_PREFIX) === 0 || isBundleQr(s)) return null;
  if (s.indexOf('SPA-') === 0) s = s.slice(4);
  if (!PRODUCT_CODE_RE.test(s)) return null;
  const p = S.byId[s];
  return p ? String(p.productId).toUpperCase() : s; // 統一換成商品ID
}
const localProduct = id => S.byId[String(id || '').toUpperCase()] || null;
/** 送到後端用的 QR 內容：以商品的 QR編碼為準 */
const qrFor = id => { const p = localProduct(id); return (p && p.qrCode) || 'SPA-' + id; };
/** 客戶編號：英數字與 - _，最多 30 字，統一大寫；不合格回傳 null */
/**
 * 客戶：接受手動輸入的客戶ID（C0001）或客戶 QR 內容（SPA-CUS-C0001）。
 * 回傳 { id } 或 { error }；掃到商品 QR 會提示掃錯。
 */
function parseCustomer(raw) {
  let c = String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!c) return { error: '請輸入或掃描客戶編號' };
  if (c.indexOf(CUSTOMER_QR_PREFIX) === 0) c = c.slice(CUSTOMER_QR_PREFIX.length);
  else if (isBundleQr(c)) return { error: '這是商品組合的 QR Code，請先掃描客戶的 QR Code' };
  else if (c.indexOf('SPA-') === 0) return { error: '這是商品的 QR Code，請掃描客戶的 QR Code' };
  else if (/^HTTPS?:/.test(c)) return { error: '不是本系統的客戶 QR Code' };
  return CUSTOMER_ID_RE.test(c) ? { id: c } : { error: '客戶編號只能包含英文、數字、- 或 _，最多 30 字' };
}
/** 掃描或輸入內容轉成商品ID；無法辨識時顯示紅色提示並回傳 null */
function resolveScan(raw) {
  const id = normalize(raw);
  if (!id) {
    feedback(false);
    if (isCustomerQr(raw)) flash('err', '掃到客戶 QR Code', '這裡要掃商品的 QR Code', 2200);
    else if (isBundleQr(raw)) flash('err', '掃到商品組合 QR Code', '組合 QR Code 只能在「銷貨」使用', 2400);
    else flash('err', '無法辨識', '不是本系統的商品 QR Code，或商品ID格式不正確（例如 AE-01）', 2200);
  }
  return id;
}
function patchLocal(id, patch) { const p = localProduct(id); if (p) Object.assign(p, patch); }

// ─────────────── 掃描 ───────────────
const lastScan = {};
function cooled(code) {
  const now = Date.now();
  if (lastScan[code] && now - lastScan[code] < CONFIG.COOLDOWN_MS) return false;
  lastScan[code] = now; return true;
}
const hasLiffScan = () => !S.dev && window.liff && liff.isApiAvailable && liff.isApiAvailable('scanCodeV2');
const hasCamera = () => !!(window.Html5Qrcode && navigator.mediaDevices && navigator.mediaDevices.getUserMedia);

let qr = null, qrRunning = false, onDecode = null, scannerFinish = null;
/** 關閉掃描畫面時只暫停相機，同一次開啟 LIFF 期間不會再詢問相機權限 */
function pauseCamera() { if (qr && qrRunning) { try { qr.pause(true); } catch (e) {} } }
async function stopCamera() { if (qr) { try { await qr.stop(); } catch (e) {} try { qr.clear(); } catch (e) {} } qr = null; qrRunning = false; }
document.addEventListener('visibilitychange', () => { if (document.hidden) stopCamera(); }); // 離開 LINE 時釋放相機
async function startCamera() {
  if (qr && qrRunning) { try { qr.resume(); } catch (e) {} return true; }
  qr = new Html5Qrcode('reader', { verbose: false });
  try {
    await qr.start({ facingMode: 'environment' }, { fps: 10, qrbox: { width: 240, height: 240 } }, t => onDecode && onDecode(t), () => {});
    qrRunning = true; return true;
  } catch (e) { qr = null; return false; }
}

/**
 * 開啟掃描畫面。continuous=true 時持續掃描直到按「完成」，每掃到一個呼叫 onCode。
 * 順序：網頁相機 → 不行就提示手動輸入（LIFF 內建掃描器另外在 scanOnce 使用）
 */
function openScanner({ title, continuous, onCode, placeholder }) {
  return new Promise(resolve => {
    $('scanTitle').textContent = title || '掃描 QR Code';
    $('scanManual').placeholder = placeholder || '或輸入商品ID，例如 AE-01';
    $('scanMsg').textContent = ''; $('scanLast').textContent = ''; $('scanManual').value = '';
    $('scanner').style.display = 'flex';
    let done = false, idle = null;
    const armIdle = () => { // 一段時間都沒辨識到 QR，提示使用者
      clearTimeout(idle);
      idle = setTimeout(() => { if (!done) $('scanMsg').textContent = '無法辨識：請把 QR Code 放進框內、靠近一點或補光，也可以手動輸入'; }, 6000);
    };
    const finish = v => {
      if (done) return; done = true; clearTimeout(idle); onDecode = null; pauseCamera(); $('scanner').style.display = 'none';
      scannerFinish = null;
      if (history.state && history.state.ov === 'scan') { NAV.skipPop++; history.back(); } // 用按鈕關閉：把掃描那一筆返回紀錄拿掉
      resolve(v);
    };
    scannerFinish = finish;
    history.pushState(Object.assign({}, history.state || {}, { ov: 'scan' }), '', location.href); // 返回手勢會先關閉掃描
    const show = r => {
      if (!r) return;
      $('scanLast').textContent = (r.ok ? (r.caution ? '⚠ ' : '') : '✗ ') + r.msg;
      flash(r.ok ? (r.caution ? 'warn' : 'ok') : 'err', r.ok ? (r.caution ? '⚠ 已加入，請注意' : '✓ 已刷') : '無法加入', r.msg, r.caution ? 3200 : undefined);
    };
    const handle = v => Promise.resolve(onCode(v)).then(show, () => show({ ok: false, msg: '處理失敗，請再試一次' }));
    onDecode = text => {
      const key = String(text).trim().toUpperCase();
      if (!cooled(key)) return; // 同一個 QR 一直在鏡頭前，3 秒內不重複計算
      $('scanMsg').textContent = ''; armIdle();
      if (continuous) handle(text); else finish(text);
    };
    $('scanClose').onclick = () => finish(null);
    $('scanManualBtn').onclick = () => { const v = $('scanManual').value.trim(); if (!v) return; $('scanManual').value = '';
      if (continuous) handle(v); else finish(v); };
    $('scanManual').onkeydown = e => { if (e.key === 'Enter') $('scanManualBtn').onclick(); };
    if (!hasCamera()) { $('scanMsg').textContent = '這台裝置無法開啟網頁相機，請手動輸入商品ID'; return; }
    startCamera().then(ok => { if (!ok) $('scanMsg').textContent = '無法開啟相機（請允許相機權限），或改用手動輸入'; else armIdle(); });
  });
}

/**
 * 掃一次：優先用網頁相機（同一次開啟只詢問一次權限，之後暫停/繼續不再詢問）；
 * 裝置不支援網頁相機時才改用 LINE 掃描器。
 */
async function scanOnce(title, placeholder) {
  if (!hasCamera() && hasLiffScan()) {
    try { const r = await liff.scanCodeV2(); return r && r.value ? r.value : null; }
    catch (e) { /* 改用網頁相機 */ }
  }
  return openScanner({ title, continuous: false, placeholder });
}

/**
 * 連續掃描（銷貨）：優先用 LINE 內建掃描器（不用每次詢問相機權限），
 * 每掃到一個就在畫面中央提示約 1 秒，再自動重新打開掃描器；按「停止掃描」或在掃描器按返回就結束。
 * 不支援 LINE 掃描器時，改用網頁相機持續掃描。
 */
async function scanContinuous(title, onCode) {
  if (hasCamera() || !hasLiffScan()) return openScanner({ title, continuous: true, onCode });
  let stop = false;
  $('flashStop').onclick = () => { stop = true; hideFlash(); };
  for (;;) {
    let r;
    try { r = await liff.scanCodeV2(); } catch (e) { break; }
    if (!r || !r.value) break; // 使用者關閉掃描器
    const key = String(r.value).trim().toUpperCase();
    let res;
    if (!cooled(key)) res = { ok: false, warn: true, msg: '剛刷過這個商品，3 秒內不重複計算' };
    else res = await Promise.resolve(onCode(r.value)).catch(() => ({ ok: false, msg: '處理失敗，請再試一次' }));
    $('flashStop').style.display = 'inline-block';
    flash(res.ok ? (res.caution ? 'warn' : 'ok') : res.warn ? 'warn' : 'err', res.ok ? (res.caution ? '⚠ 已加入，請注意' : '✓ 已刷') : res.warn ? '已略過' : '無法加入', res.msg, 0);
    await sleep(res.ok ? (res.caution ? 2600 : 1000) : 1800);
    if (stop) break;
    hideFlash();
  }
  hideFlash();
}

// ─────────────── 背景送出佇列（銷貨） ───────────────
function loadQueue() { try { S.queue = JSON.parse(localStorage.getItem(queueKey()) || '[]'); } catch (e) { S.queue = []; } }
function saveQueue() {
  const keep = S.queue.filter(q => q.status !== 'ok').concat(S.queue.filter(q => q.status === 'ok').slice(-20));
  S.queue = keep;
  if (!S.me) return;
  // 個資最小化：已完成的只留顯示用的少量欄位；客戶姓名不寫進瀏覽器儲存
  const slim = keep.map(q => { const o = Object.assign({}, q); delete o.customerName; if (o.status === 'ok') { delete o.note; delete o.result; } return o; });
  try { localStorage.setItem(queueKey(), JSON.stringify(slim)); } catch (e) {}
}
function enqueue(item) {
  S.queue.push(Object.assign({ requestId: uid(), status: 'pending', tries: 0, createdAt: Date.now() }, item));
  saveQueue(); renderQbar(); pump();
}
async function pump() {
  if (S.working) return;
  S.working = true;
  try {
    for (;;) {
      const q = S.queue.find(x => x.status === 'pending' && (!x.nextAt || x.nextAt <= Date.now()));
      if (!q) break;
      q.status = 'sending'; q.tries++; renderQueueAreas();
      const r = await api(q.kind, { qrCode: q.qrCode || qrFor(q.productId), quantity: q.quantity, note: q.note || '', customerId: q.customerId || '', bundleId: q.bundleId || '' }, { requestId: q.requestId, retries: 1 });
      if (r.ok) {
        q.status = 'ok'; q.result = r.data;
        if (r.data && r.data.stockAfter != null) patchLocal(q.productId, { stock: r.data.stockAfter });
      } else if (r.network) {
        q.status = 'pending'; q.nextAt = Date.now() + Math.min(60000, 3000 * q.tries); // 網路問題：稍後用同一個 requestId 重送
        q.error = r.message;
        saveQueue(); renderQueueAreas();
        break;
      } else {
        q.status = 'failed'; q.error = errText(r); q.code = r.code;
        feedback(false); toast(q.name + '：' + q.error, 'err', 4000);
      }
      saveQueue(); renderQueueAreas();
    }
  } finally { S.working = false; }
}
setInterval(pump, 5000);
window.addEventListener('online', pump);

function queueStats() {
  const c = { pending: 0, failed: 0 };
  S.queue.forEach(q => { if (q.status === 'pending' || q.status === 'sending') c.pending++; if (q.status === 'failed') c.failed++; });
  return c;
}
function renderQbar() {
  const c = queueStats();
  const bar = $('qbar');
  if (!c.pending && !c.failed) { bar.style.display = 'none'; return; }
  bar.style.display = 'block';
  $('qbarText').innerHTML = (c.pending ? '⏳ 送出中 ' + c.pending + ' 筆　' : '') + (c.failed ? '<b style="color:var(--err)">⚠️ 失敗 ' + c.failed + ' 筆</b>' : '');
  $('qbarBtn').onclick = () => go('sale');
}
function renderQueueAreas() { renderQbar(); const el = $('queueList'); if (el) el.innerHTML = queueHtml(); }
function queueHtml() {
  const items = S.queue.slice().reverse().slice(0, 15);
  if (!items.length) return '<div class="muted">尚無送出紀錄</div>';
  const badge = q => q.status === 'ok' ? '<span class="badge b-ok">成功</span>'
    : q.status === 'failed' ? '<span class="badge b-err">失敗</span>'
    : q.status === 'sending' ? '<span class="badge b-info">送出中</span>'
    : '<span class="badge b-warn">' + (q.tries ? '等待重送' : '排隊中') + '</span>';
  return items.map(q => '<div class="line"><div class="row"><div class="grow"><b>' + h(q.name) + '</b> × ' + h(q.quantity) +
    '<div class="muted">' + (q.customerId ? '客戶 ' + h(q.customerId) + (q.customerName ? ' ' + h(q.customerName) : '') + ' · ' : '') + h(q.productId) + ' · ' + new Date(q.createdAt).toLocaleTimeString('zh-TW', { hour12: false }) +
    (q.status === 'ok' && q.result ? ' · 剩 ' + h(q.result.stockAfter) : '') + '</div>' +
    (q.status === 'failed' || (q.status === 'pending' && q.error) ? '<div style="color:var(--err);font-size:14px">' + h(q.error) + '</div>' : '') +
    '</div>' + badge(q) + '</div>' +
    (q.status === 'failed' ? '<div style="margin-top:8px"><button class="btn small" data-act="retry" data-arg="' + h(q.requestId) + '">重試</button>' +
      '<button class="btn small secondary" data-act="drop" data-arg="' + h(q.requestId) + '">放棄</button></div>' : '') + '</div>').join('');
}
window.retryQ = id => { const q = S.queue.find(x => x.requestId === id); if (q) { q.status = 'pending'; q.nextAt = 0; q.error = ''; saveQueue(); renderQueueAreas(); pump(); } };
window.dropQ = id => { S.queue = S.queue.filter(x => x.requestId !== id); saveQueue(); renderQueueAreas(); };

// 測試期間：如果 CSP 擋到任何資源，在畫面上提示，方便回報（正式版 ALLOW_DEV=false 時只記在 console）
document.addEventListener('securitypolicyviolation', e => {
  const msg = 'CSP 阻擋：' + e.violatedDirective + ' → ' + (e.blockedURI || 'inline');
  console.warn(msg);
  if (CONFIG.ALLOW_DEV) toast(msg, 'err', 6000);
});

// ─────────────── 事件委派（不用 inline onclick，才能套用嚴格 CSP） ───────────────
document.addEventListener('click', e => {
  const el = e.target.closest('[data-act]'); if (!el) return;
  const a = el.dataset.act, arg = el.dataset.arg;
  if (a === 'go') go(arg);
  else if (a === 'reload') reload();
  else if (a === 'retry') retryQ(arg);
  else if (a === 'drop') dropQ(arg);
  else if (a === 'print') window.print();
  else if (a === 'ctab') { CUST.tab = arg; viewCust(); nav(); }
  else if (a === 'cdetail') { custDetail(arg); nav({ d: 'c', a: arg }); }
  else if (a === 'cedit') { if (CUST.current) { custForm(CUST.current); nav({ d: 'ce', a: CUST.current.customerId }); } }
  else if (a === 'chist') { CUST.tab = 'history'; viewCust(); custHistory(arg); nav({ d: 'h', a: arg }); }
  else if (a === 'cdl') { if (CUST.current) downloadCustomerQr(CUST.current); }
  else if (a === 'pqr') productQrBox();
  else if (a === 'pdl') { const d = S.curProduct; if (d) downloadLabel(d.qrCode || 'SPA-' + d.productId, d.productId, d.name, d.spec); }
  else if (a === 'regen') regenQr(arg);
  else if (a === 'bulkqr') bulkQr(arg);
  else if (a === 'ptab') { PROD.tab = arg; viewProd(); nav(); }
  else if (a === 'pdetail') { if (PROD.tab !== 'list' || !$('ppane')) { PROD.tab = 'list'; viewProd(); } prodDetail(arg); nav({ d: 'p', a: arg }); }
  else if (a === 'pedit') { if (PROD.current) { prodEdit(); nav({ d: 'pe', a: PROD.current.qrCode }); } }
  else if (a === 'bdetail') { if (PROD.tab !== 'bundle' || !$('ppane')) { PROD.tab = 'bundle'; viewProd(); } bundleDetail(arg); nav({ d: 'b', a: arg }); }
  else if (a === 'bedit') { if (BUN.current) { bundleForm(BUN.current); nav({ d: 'be', a: BUN.current.bundleId }); } }
  else if (a === 'bnew') { bundleForm(null); nav({ d: 'bn' }); }
  else if (a === 'bdl') { const b = BUN.current; if (b) downloadLabel(b.qrCode, b.bundleId, '🎁 ' + b.name, b.itemCount + ' 種商品'); }
  else if (a === 'bpick') { draftAdd(arg, true); }
  else if (a === 'bqty') { const [i, d] = arg.split(':').map(Number); draftQty(i, d); }
  else if (a === 'bdel') { BUN.draft.splice(Number(arg), 1); renderDraft(); }
  else if (a === 'qty') { const [i, d] = arg.split(':').map(Number); cartQty(i, d); }
});
document.addEventListener('change', e => {
  const el = e.target.closest('[data-cart]'); if (el) return cartSet(Number(el.dataset.cart), el.value);
  const d = e.target.closest('[data-bdraft]'); if (d) draftSet(Number(d.dataset.bdraft), d.value);
});

// ─────────────── 路由 ───────────────
const TITLES = { home: '芙洛雅 進銷存', sale: '銷貨', purchase: '進貨', stocktake: '盤點', stock: '查庫存', prod: '商品管理', cust: '客戶管理' };
function go(mode, opt) {
  opt = opt || {};
  if (!opt.keepTab && mode === 'cust' && S.mode !== 'cust') CUST.tab = 'list';
  if (!opt.keepTab && mode === 'prod' && S.mode !== 'prod') PROD.tab = 'list';
  if (mode === 'new') { mode = 'prod'; PROD.tab = 'new'; } // 新增商品併入商品管理
  if (mode === 'customer') { mode = 'cust'; CUST.tab = 'history'; } // 舊連結（客戶紀錄）導到客戶管理
  S.mode = Object.prototype.hasOwnProperty.call(TITLES, mode) ? mode : 'home';
  $('title').textContent = TITLES[S.mode];
  $('homeBtn').style.display = S.mode === 'home' ? 'none' : 'inline-block';
  window.scrollTo(0, 0);
  ({ home: viewHome, sale: viewSale, purchase: viewPurchase, stocktake: viewStocktake, stock: viewStock, prod: () => viewProd(), cust: () => viewCust() })[S.mode]();
  renderQbar(); renderSide();
  nav(null, opt.replace);
}
$('homeBtn').onclick = () => go('home');

// ─────────────── 返回上一頁：畫面上的按鈕、瀏覽器返回鍵、手機／平板返回手勢 ───────────────
// 每次切換畫面都記一筆瀏覽器歷史（網址不變），iPhone／iPad 左緣滑動、Android 返回手勢都會回到上一個畫面。
const NAV = { restoring: false, skipPop: 0, lastPop: 0 };
function navUrl() {
  const p = new URLSearchParams(location.search);
  p.delete('mode'); p.delete('liff.state'); // 網址不記住頁面，重新開啟一律回首頁
  const q = p.toString();
  return location.pathname + (q ? '?' + q : '');
}
/** 記錄目前畫面；extra 例如 { d: 'p', a: 商品QR }（明細） */
function nav(extra, replace) {
  if (NAV.restoring) return;
  const st = { m: S.mode };
  if (S.mode === 'prod') st.t = PROD.tab;
  if (S.mode === 'cust') st.t = CUST.tab;
  Object.assign(st, extra || {});
  const cur = history.state || {};
  if (!replace && cur.m === st.m && cur.t === st.t && cur.d === st.d && cur.a === st.a && !cur.ov) return; // 同一個畫面不重複記錄
  if (replace) history.replaceState(st, '', navUrl()); else history.pushState(st, '', navUrl());
}
/** 修改儲存後回到明細：目前在修改畫面就退回上一筆（明細會重新載入），返回時不會回到表單 */
function afterEdit(editCode, render, st) {
  const cur = history.state || {};
  if (cur.d === editCode && !NAV.restoring) { history.back(); return; }
  render(); nav(st, true);
}
const ST_STR = v => (typeof v === 'string' && v.length <= 60 ? v : '');
function restoreState(st) {
  const m = Object.prototype.hasOwnProperty.call(TITLES, st.m) ? st.m : 'home';
  if (m === 'prod') PROD.tab = ['list', 'new', 'bundle'].indexOf(st.t) >= 0 ? st.t : 'list';
  if (m === 'cust') CUST.tab = ['list', 'new', 'history'].indexOf(st.t) >= 0 ? st.t : 'list';
  go(m, { keepTab: true });
  const a = ST_STR(st.a);
  if (m === 'prod' && a && (st.d === 'p' || st.d === 'pe')) prodDetail(a);          // 從修改畫面返回 → 明細
  else if (m === 'prod' && a && (st.d === 'b' || st.d === 'be')) bundleDetail(a);
  else if (m === 'prod' && st.d === 'bn') bundleForm(null);
  else if (m === 'cust' && a && (st.d === 'c' || st.d === 'ce')) custDetail(a);
  else if (m === 'cust' && a && st.d === 'h') custHistory(a);
}
window.addEventListener('popstate', e => {
  if (NAV.skipPop) { NAV.skipPop--; return; }
  NAV.lastPop = Date.now();
  if (scannerFinish) { scannerFinish(null); return; }                 // 掃描畫面開著：返回＝關閉掃描
  if (!S.me || !S.me.active) return;
  const st = e.state && typeof e.state === 'object' && e.state.m ? e.state : { m: 'home' };
  NAV.restoring = true;
  try { restoreState(st); } finally { NAV.restoring = false; }
  hideFlash();
});
/**
 * 左緣往右滑＝返回（手機、平板）。系統本身有返回手勢時（iOS 左緣滑動、Android 返回）由系統處理，
 * 這裡只在系統沒有反應時補上，避免一次滑動返回兩頁。
 */
(function edgeSwipe() {
  if (!('ontouchstart' in window)) return;
  const EDGE = 28, MIN = 80;
  let sx = 0, sy = 0, dx = 0, tracking = false, startAt = 0;
  const hint = document.createElement('div'); hint.id = 'swipeHint'; hint.textContent = '‹'; hint.setAttribute('aria-hidden', 'true');
  document.body.appendChild(hint);
  const canBack = () => !!scannerFinish || !!(history.state && history.state.m && history.state.m !== 'home') || (S.mode && S.mode !== 'home');
  const hide = () => { hint.style.opacity = '0'; hint.style.transform = 'translate(-60px,-50%)'; };
  window.addEventListener('touchstart', e => {
    const t = e.touches[0];
    tracking = e.touches.length === 1 && t.clientX <= EDGE && canBack() && !!(S.me && S.me.active);
    sx = t.clientX; sy = t.clientY; dx = 0; startAt = Date.now();
  }, { passive: true });
  window.addEventListener('touchmove', e => {
    if (!tracking) return;
    const t = e.touches[0]; dx = t.clientX - sx; const dy = Math.abs(t.clientY - sy);
    if (dy > 60 && dy > dx) { tracking = false; hide(); return; }   // 主要是上下捲動，不算返回
    const k = Math.max(0, Math.min(dx, 120));
    hint.style.opacity = String(Math.min(1, k / MIN)); hint.style.transform = 'translate(' + (k - 60) + 'px,-50%)';
    hint.classList.toggle('ready', dx >= MIN);
  }, { passive: true });
  const end = () => {
    if (!tracking) return; tracking = false; hide();
    if (dx < MIN) return;
    setTimeout(() => { if (NAV.lastPop < startAt) history.back(); }, 320);  // 系統手勢已經返回就不再返回一次
  };
  window.addEventListener('touchend', end, { passive: true });
  window.addEventListener('touchcancel', () => { tracking = false; hide(); }, { passive: true });
})();
const V = html => ($('view').innerHTML = html);

// ─────────────── 首頁 ───────────────
/** 主選單（首頁圖示與電腦版左側選單共用；依權限顯示） */
const navItems = () => [
  ['sale', '🛒', '銷貨', can('銷貨')], ['purchase', '📦', '進貨', can('進貨')], ['stocktake', '📋', '盤點', can('盤點')],
  ['stock', '🔍', '查庫存', true], ['cust', '👥', '客戶管理', canCustList()], ['prod', '🏷️', '商品管理', true],
].filter(x => x[3]);
/** 電腦版左側選單：只有已核准的員工才顯示；目前頁面標示為選取 */
function renderSide() {
  const on = !!(S.me && S.me.active);
  document.body.classList.toggle('has-side', on);
  const nav = $('sideNav'); if (!nav) return;
  if (!on) { nav.innerHTML = ''; return; }
  nav.innerHTML = [['home', '🏠', '首頁']].concat(navItems()).map(x =>
    '<button data-act="go" data-arg="' + x[0] + '"' + (S.mode === x[0] ? ' class="on" aria-current="page"' : '') + '><span>' + x[1] + '</span>' + x[2] + '</button>').join('');
  $('sideFoot').textContent = (S.me.name || '') + (S.me.roles && S.me.roles.length ? '・' + S.me.roles.join('、') : '');
}
function viewHome() {
  const items = navItems();
  const batch = S.me.activeBatch;
  V('<div class="menu">' + items.map(x => '<button data-act="go" data-arg="' + x[0] + '"><span>' + x[1] + '</span>' + x[2] + '</button>').join('') + '</div>' +
    '<div class="card" style="margin-top:12px"><div class="muted">盤點批次：' + (batch ? h(batch.name) + '（進行中）' : '目前沒有') + '</div>' +
    '<div class="muted">商品數：' + S.products.length + '</div>' +
    '<button class="btn secondary" data-act="reload">重新整理資料</button></div>');
}
window.reload = async () => { V('<div class="card center"><div class="spinner"></div><div class="muted">重新整理中…</div></div>'); await boot(true); };

// ─────────────── 銷貨（購物車 + 背景送出） ───────────────
function viewSale() {
  V('<div class="card" id="custCard"></div>' +
    '<div class="card"><button class="btn" id="scanBtn">📷 開始掃描</button>' +
    '<div class="row" style="margin-top:10px"><input id="manual" class="grow" placeholder="輸入商品ID，例如 AE-01" autocapitalize="characters"><button class="btn small" id="addBtn">加入</button></div></div>' +
    '<div class="card"><div class="row"><h3 class="grow" style="margin:0">本次銷貨</h3><button class="btn small secondary" id="clearBtn">清空</button></div><div id="cart" style="margin-top:8px"></div>' +
    '<label class="f" for="saleNote">備註（選填）</label><input id="saleNote" maxlength="100" autocomplete="off" placeholder="例如：生日禮、贈品、代家人購買">' +
    '<button class="btn" id="submitBtn">確認銷貨</button></div>' +
    '<div class="card"><h3>送出紀錄</h3><div id="queueList">' + queueHtml() + '</div></div>');
  renderCustomer(); renderCart();
  $('scanBtn').onclick = () => { if (!needCustomer()) scanContinuous('銷貨：' + S.customer + (S.customerName ? ' ' + S.customerName : ''), addToCart).then(renderCart); };
  $('addBtn').onclick = async () => {
    if (needCustomer()) return; const v = $('manual').value; if (!v.trim()) return; $('manual').value = '';
    const r = await addToCart(v);
    toast((r.ok ? (r.caution ? '⚠ ' : '✓ 已加入 ') : '') + r.msg, r.ok ? (r.caution ? 'warn' : 'ok') : 'err', r.caution ? 5000 : 2600); renderCart();
  };
  $('manual').onkeydown = e => { if (e.key === 'Enter') $('addBtn').onclick(); };
  $('clearBtn').onclick = () => { S.cart = []; renderCart(); };
  $('submitBtn').onclick = submitCart;
}
/** 還沒輸入客戶編號時提示並回傳 true */
function needCustomer() {
  if (S.customer) return false;
  feedback(false); flash('err', '請先選定客戶', '掃描客戶 QR Code，或輸入客戶ID 並按「確定」後，才能刷商品', 2200);
  const el = $('custInput'); if (el) el.focus();
  return true;
}
function renderCustomer() {
  const el = $('custCard'); if (!el) return;
  if (S.customer) {
    el.innerHTML = '<div class="row"><div class="grow"><div class="muted">客戶</div><div style="font-size:22px;font-weight:800">' + h(S.customer) +
      ' <span style="font-weight:600;font-size:18px">' + h(S.customerName) + '</span></div></div>' +
      '<button class="btn small secondary" id="custChange">更換客戶</button></div>';
    $('custChange').onclick = () => {
      if (S.cart.length) return toast('本次銷貨還有商品，請先送出或清空，再更換客戶', 'err', 3500);
      S.customer = ''; S.customerName = ''; renderCustomer(); renderCart();
    };
  } else {
    el.innerHTML = '<label class="f" style="margin-top:0">客戶 <b style="color:var(--err)">*必填</b></label>' +
      '<button class="btn" id="custScan" style="margin-top:0">📷 掃描客戶 QR Code</button>' +
      '<div class="row" style="margin-top:10px"><input id="custInput" class="grow" placeholder="或輸入客戶ID，例如 C0001" autocapitalize="characters" maxlength="40"><button class="btn small" id="custOk">確定</button></div>' +
      '<div id="custMsg" class="muted" style="margin-top:6px">先選定客戶，才能刷商品</div>';
    $('custOk').onclick = () => setCustomer($('custInput').value);
    $('custInput').onkeydown = e => { if (e.key === 'Enter') setCustomer($('custInput').value); };
    $('custScan').onclick = async () => { const v = await scanOnce('掃描客戶 QR Code', '或輸入客戶ID，例如 C0001'); if (v) setCustomer(v); };
  }
  ['scanBtn', 'addBtn', 'manual'].forEach(id => { const b = $(id); if (b) b.classList.toggle('locked', !S.customer); });
}
/** 確認客戶存在（向伺服器查詢），成功才能開始刷商品 */
async function setCustomer(raw) {
  const p = parseCustomer(raw);
  if (p.error) { feedback(false); return flash('err', '客戶無法辨識', p.error, 2400); }
  const msg = $('custMsg'); if (msg) msg.textContent = '確認客戶中…';
  const r = await api('customerLookup', { customerId: p.id });
  if (!r.ok) { feedback(false); if (msg) msg.textContent = '先選定客戶，才能刷商品'; return flash('err', '無法使用此客戶', errText(r), 2800); }
  S.customer = r.data.customerId; S.customerName = r.data.name || '';
  feedback(true); flash('ok', '✓ 客戶 ' + S.customer, S.customerName, 1200);
  renderCustomer(); renderCart();
}
/** 購物車內同一商品的總數（一般刷入與組合帶入分開列，但庫存要合計） */
const cartTotal = id => S.cart.filter(l => l.productId === id).reduce((n, l) => n + l.quantity, 0);
function cartAdd(id, info, qty, bundle) {
  const bid = bundle ? bundle.id : '';
  const line = S.cart.find(l => l.productId === id && (l.bundleId || '') === bid);
  if (line) line.quantity = Math.min(line.quantity + qty, 9999);
  else S.cart.push({ productId: id, name: info.name, unit: info.unit, qrCode: info.qrCode || '', quantity: qty, bundleId: bid, bundleName: bundle ? bundle.name : '' });
}
/**
 * 刷商品或組合：庫存 ≤ 0 不能加入；加入後超過庫存會提醒（送出時後端仍會擋超賣）。
 * 回傳 { ok, caution, msg }；組合要向伺服器查詢，所以回傳 Promise。
 */
function addToCart(raw) {
  if (!S.customer) { feedback(false); return { ok: false, msg: '請先選定客戶' }; }
  if (isBundleQr(raw)) return addBundle(raw);
  const id = normalize(raw);
  if (!id) { feedback(false); return { ok: false, msg: isCustomerQr(raw) ? '這是客戶的 QR Code，請掃商品' : '不是本系統的商品 QR Code' + (String(raw).length < 40 ? '（' + raw + '）' : '') }; }
  const p = localProduct(id);
  if (!p) { feedback(false); return { ok: false, msg: '找不到商品 ' + id + '（新商品請回首頁重新整理）' }; }
  const stock = p.stock == null ? null : Number(p.stock);
  if (stock != null && stock <= 0) { feedback(false); return { ok: false, msg: p.name + ' 目前庫存 ' + stock + '，不能銷售' }; }
  cartAdd(id, p, 1, null);
  feedback(true); renderCart();
  const total = cartTotal(id);
  const over = stock != null && total > stock;
  return { ok: true, caution: over, msg: p.name + ' × ' + total + (over ? '（庫存只剩 ' + stock + ' ' + (p.unit || '') + '，送出會失敗）' : '') + (p.lockedBy ? '（注意：' + p.lockedBy + ' 盤點中）' : '') };
}
/** 掃到組合 QR：向伺服器取得組合內容與即時庫存，依數量帶入本次銷貨 */
async function addBundle(raw) {
  const r = await api('bundleLookup', { qrCode: String(raw).trim().toUpperCase().replace(/\s+/g, '') });
  if (!r.ok) { feedback(false); return { ok: false, msg: errText(r) }; }
  const b = r.data, added = [], skipped = [], short = [];
  (b.items || []).forEach(it => {
    const id = String(it.productId).toUpperCase();
    if (!it.missing) patchLocal(id, { stock: it.stock });
    if (it.missing || !it.active) { skipped.push(it.name + '（已停用）'); return; }
    if (Number(it.stock) <= 0) { skipped.push(it.name + '（庫存 ' + it.stock + '）'); return; }
    cartAdd(id, it, it.quantity, { id: b.bundleId, name: b.name });
    added.push(it);
    if (cartTotal(id) > Number(it.stock)) short.push(it.name + '（只剩 ' + it.stock + ' ' + (it.unit || '') + '）');
  });
  renderCart();
  if (!added.length) { feedback(false); return { ok: false, msg: '組合「' + b.name + '」的商品都不能銷售：' + skipped.join('、') }; }
  feedback(true);
  return { ok: true, caution: !!(skipped.length || short.length),
    msg: '已帶入組合「' + b.name + '」：' + added.length + ' 項' + (skipped.length ? '；不能銷售未帶入：' + skipped.join('、') : '') + (short.length ? '；庫存不足：' + short.join('、') : '') };
}
function renderCart() {
  const el = $('cart'); if (!el) return;
  if (!S.cart.length) { el.innerHTML = '<div class="muted">掃描或輸入商品後會出現在這裡</div>'; $('submitBtn').disabled = true; $('submitBtn').textContent = '確認銷貨'; return; }
  el.innerHTML = S.cart.map((l, i) => {
    const p = localProduct(l.productId) || {};
    const st = p.stock == null ? null : Number(p.stock);
    const none = st != null && st <= 0;
    const short = !none && st != null && cartTotal(l.productId) > st;
    return '<div class="line"><div class="row"><div class="grow"><b>' + h(l.name) + '</b>' + (l.bundleId ? ' <span class="badge b-ok">🎁 ' + h(l.bundleName) + '</span>' : '') +
      '<div class="muted">' + h(l.productId) + ' · 庫存 ' + h(p.stock) + ' ' + h(l.unit) + '</div>' +
      (none ? '<div style="color:var(--err);font-size:14px">庫存 ' + h(st) + '，不能銷售，請刪除</div>' : short ? '<div style="color:var(--err);font-size:14px">超過目前庫存（合計 ' + cartTotal(l.productId) + '）</div>' : '') +
      '</div><div class="qty"><button data-act="qty" data-arg="' + i + ':-1">−</button><input inputmode="numeric" value="' + l.quantity +
      '" data-cart="' + i + '"><button data-act="qty" data-arg="' + i + ':1">＋</button></div></div></div>';
  }).join('');
  $('submitBtn').disabled = false;
  $('submitBtn').textContent = '確認銷貨（' + S.cart.length + ' 項）';
}
window.cartQty = (i, d) => { const l = S.cart[i]; l.quantity += d; if (l.quantity <= 0) S.cart.splice(i, 1); renderCart(); };
window.cartSet = (i, v) => { const n = parseInt(v, 10); if (!S.cart[i]) return; if (!n || n < 1) S.cart.splice(i, 1); else S.cart[i].quantity = Math.min(n, 9999); setTimeout(renderCart, 0); };
function submitCart() {
  const inputs = document.querySelectorAll('#cart input'); // 先套用正在編輯中的數量
  inputs.forEach((el, i) => { const n = parseInt(el.value, 10); if (S.cart[i] && n >= 1) S.cart[i].quantity = Math.min(n, 9999); });
  if (!S.cart.length) return;
  if (needCustomer()) return;
  const zero = S.cart.filter(l => { const p = localProduct(l.productId); return p && p.stock != null && Number(p.stock) <= 0; });
  if (zero.length) { feedback(false); return toast('庫存 0 的商品不能銷售：' + zero.map(l => l.name).join('、') + '，請先刪除', 'err', 4500); }
  const noteEl = $('saleNote');
  const note = noteEl ? noteEl.value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) : '';
  S.cart.forEach(l => enqueue({ kind: 'sale', customerId: S.customer, customerName: S.customerName, productId: l.productId, qrCode: l.qrCode || qrFor(l.productId), name: l.name, quantity: l.quantity, note, bundleId: l.bundleId || '', bundleName: l.bundleName || '' }));
  if (noteEl) noteEl.value = '';
  toast('客戶 ' + S.customer + ' ' + S.customerName + '：已送出 ' + S.cart.length + ' 項，背景處理中', 'ok');
  S.cart = []; S.customer = ''; S.customerName = ''; // 一位客戶結帳完就清空，避免下一位記錯人
  renderCustomer(); renderCart(); renderQueueAreas();
}

// ─────────────── 進貨 ───────────────
function viewPurchase(prefill) {
  V('<div class="card"><button class="btn" id="scanBtn">📷 掃描商品</button>' +
    '<div class="row" style="margin-top:10px"><input id="manual" class="grow" placeholder="輸入商品ID" autocapitalize="characters"><button class="btn small" id="goBtn">查詢</button></div></div><div id="pane"></div>');
  const pick = raw => { const id = resolveScan(raw); if (!id) return;
    const p = localProduct(id); if (!p) { feedback(false); return flash('err', '找不到商品', id + '（新商品請回首頁重新整理）', 2200); }
    flash('ok', '✓ 已刷', p.name); purchaseForm(p); };
  $('scanBtn').onclick = async () => { const v = await scanOnce('進貨：掃描商品'); if (v) pick(v); };
  $('goBtn').onclick = () => pick($('manual').value);
  $('manual').onkeydown = e => { if (e.key === 'Enter') $('goBtn').onclick(); };
  if (prefill) pick(prefill);
}
function purchaseForm(p) {
  const requestId = uid();
  $('pane').innerHTML = '<div class="card"><h2>' + h(p.name) + '</h2><div class="muted">' + h(p.productId) + ' · ' + h(p.spec) + ' · 目前庫存 ' + h(p.stock) + ' ' + h(p.unit) + '</div>' +
    '<label class="f">進貨數量（' + h(p.unit) + '）</label><input id="qty" type="number" inputmode="numeric" min="1" max="9999" value="1">' +
    '<label class="f">備註（選填，例如進貨單號）</label><input id="note" maxlength="100">' +
    '<button class="btn" id="okBtn">確定進貨</button><div id="res"></div></div>';
  $('qty').focus(); $('qty').select();
  $('okBtn').onclick = async () => {
    const qty = parseInt($('qty').value, 10);
    if (!qty || qty < 1 || qty > 9999) return toast('數量必須是 1～9999', 'err');
    $('okBtn').disabled = true; $('res').innerHTML = '<div class="spinner"></div>';
    const r = await api('purchase', { qrCode: p.qrCode || qrFor(p.productId), quantity: qty, note: $('note').value }, { requestId });
    if (r.ok) {
      patchLocal(p.productId, { stock: r.data.stockAfter }); feedback(true);
      $('pane').innerHTML = '<div class="alert ok">✓ 進貨成功：' + h(p.name) + ' +' + qty + ' ' + h(p.unit) + '<br>庫存 ' + h(r.data.stockBefore) + ' → ' + h(r.data.stockAfter) +
        (r.data.replayed ? '<br><span style="font-weight:400">（重送確認，沒有重複入帳）</span>' : '') + '</div>';
    } else {
      feedback(false); $('okBtn').disabled = false; $('okBtn').textContent = r.network ? '重試（不會重複入帳）' : '確定進貨';
      $('res').innerHTML = '<div class="alert err" style="margin-top:10px">' + h(errText(r)) + '</div>';
    }
  };
}

// ─────────────── 盤點 ───────────────
let stTimer = null;
function viewStocktake() {
  clearInterval(stTimer);
  const b = S.me.activeBatch;
  if (!b) {
    V('<div class="card center"><h2>目前沒有進行中的盤點批次</h2><div class="muted">盤點前需要先開立批次</div>' +
      (can('開盤點批次') ? '<label class="f">批次名稱</label><input id="bname" placeholder="例如：12月例行盤點"><button class="btn" id="openBtn">開立盤點批次</button>' : '<div class="muted" style="margin-top:8px">請聯絡店長或管理者開立</div>') + '</div>');
    if ($('openBtn')) $('openBtn').onclick = async () => {
      $('openBtn').disabled = true;
      const r = await api('openBatch', { name: $('bname').value }, { requestId: uid() });
      if (r.ok) { toast('已開立批次 ' + r.data.batchId, 'ok'); await boot(true, 'stocktake'); }
      else { $('openBtn').disabled = false; toast(errText(r), 'err', 4000); }
    };
    return;
  }
  V('<div class="card"><div class="muted">批次：' + h(b.name) + '（' + h(b.batchId) + '）</div><button class="btn" id="scanBtn">📷 掃描要盤點的商品</button>' +
    '<div class="row" style="margin-top:10px"><input id="manual" class="grow" placeholder="輸入商品ID" autocapitalize="characters"><button class="btn small" id="goBtn">開始</button></div></div><div id="pane"></div>');
  const start = async raw => {
    const id = resolveScan(raw); if (!id) return;
    const p = localProduct(id) || { productId: id, name: id, unit: '' };
    $('pane').innerHTML = '<div class="card center"><div class="spinner"></div><div class="muted">確認 ' + h(p.name) + ' 是否有人盤點中…</div></div>';
    const r = await api('stocktakeStart', { qrCode: qrFor(id) }, { requestId: uid() });
    if (!r.ok) { feedback(false); return stocktakeBlocked(r, p); }
    feedback(true); flash('ok', '✓ 已刷', r.data.name); stocktakeForm(r.data);
  };
  $('scanBtn').onclick = async () => { const v = await scanOnce('盤點：掃描商品'); if (v) start(v); };
  $('goBtn').onclick = () => start($('manual').value);
  $('manual').onkeydown = e => { if (e.key === 'Enter') $('goBtn').onclick(); };
}
function stocktakeBlocked(r, p) {
  const d = r.data || {};
  let extra = '';
  if (r.code === 'STOCKTAKE_LOCKED') extra = '盤點人員：' + h(d.by) + (d.startedAt ? '<br>開始時間：' + h(d.startedAt.slice(11)) : '') + (d.until ? '<br>鎖定到：' + h(d.until.slice(11)) : '');
  if (r.code === 'STOCKTAKE_COMPLETED' || r.code === 'STOCKTAKE_PENDING') extra = '盤點人員：' + h(d.countedBy) + '<br>實際數量：' + h(d.actualQuantity) + '<br>送出時間：' + h(d.submittedAt);
  $('pane').innerHTML = '<div class="alert ' + (r.code === 'STOCKTAKE_COMPLETED' ? 'ok' : 'warn') + '">' + h(errText(r)) +
    (extra ? '<div style="font-weight:400;margin-top:8px">' + extra + '</div>' : '') + '</div>';
}
function stocktakeForm(s) {
  const requestId = uid();
  $('pane').innerHTML = '<div class="card"><h2>' + h(s.name) + '</h2><div class="muted">' + h(s.productId) + ' · ' + h(s.location || '') + '</div>' +
    '<div class="muted" id="countdown" style="margin-top:6px"></div>' +
    '<label class="f">實際數量（' + h(s.unit) + '）</label><input id="qty" type="number" inputmode="numeric" min="0" max="99999">' +
    '<button class="btn" id="okBtn">送出盤點</button><button class="btn secondary" id="cancelBtn">取消盤點</button><div id="res"></div></div>';
  $('qty').focus();
  const exp = parseTW(s.expiresAt);
  const tick = () => {
    const left = Math.max(0, Math.floor((exp - Date.now()) / 1000));
    $('countdown') && ($('countdown').textContent = left > 0 ? '鎖定剩餘 ' + Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0') + '，請在時間內送出' : '鎖定已到期，請重新掃描');
    if (!left) clearInterval(stTimer);
  };
  clearInterval(stTimer); tick(); stTimer = setInterval(tick, 1000);
  $('okBtn').onclick = async () => {
    const v = $('qty').value;
    if (v === '' || !/^\d+$/.test(v)) return toast('請輸入實際數量（0 以上的整數）', 'err');
    $('okBtn').disabled = true; $('res').innerHTML = '<div class="spinner"></div>';
    const r = await api('stocktakeSubmit', { sessionId: s.sessionId, actualQuantity: parseInt(v, 10) }, { requestId });
    if (r.ok) {
      clearInterval(stTimer); feedback(true);
      const d = r.data.difference;
      $('pane').innerHTML = '<div class="alert ok">✓ 已送出：' + h(s.name) + '<br>系統 ' + h(r.data.systemStock) + '，實際 ' + h(r.data.actualQuantity) +
        '，差異 ' + (d > 0 ? '+' : '') + h(d) + '<br><span style="font-weight:400">' + (d === 0 ? '數量相符，' : '') + '等待管理者核准</span></div>';
    } else {
      feedback(false); $('okBtn').disabled = false; if (r.network) $('okBtn').textContent = '重試（不會重複送出）';
      $('res').innerHTML = '<div class="alert err" style="margin-top:10px">' + h(errText(r)) + '</div>';
    }
  };
  $('cancelBtn').onclick = async () => {
    $('cancelBtn').disabled = true;
    await api('stocktakeCancel', { sessionId: s.sessionId }, { requestId: uid() });
    clearInterval(stTimer); $('pane').innerHTML = '<div class="alert warn">已取消盤點，商品已解鎖</div>';
  };
}

// ─────────────── 查庫存 ───────────────
function viewStock() {
  V('<div class="card"><button class="btn" id="scanBtn">📷 掃描商品</button>' +
    '<div class="row" style="margin-top:10px"><input id="manual" class="grow" placeholder="輸入商品ID，例如 AE-01" autocapitalize="characters"><button class="btn small" id="goBtn">查詢</button></div></div><div id="pane"></div>');
  const q = async raw => {
    const id = resolveScan(raw); if (!id) return;
    const p = localProduct(id);
    $('pane').innerHTML = p ? stockCard(p, true) : '<div class="card center"><div class="spinner"></div></div>';
    const r = await api('stockQuery', { qrCode: qrFor(id) });
    if (!r.ok) { feedback(false); $('pane').innerHTML = '<div class="alert err">' + h(errText(r)) + '</div>'; return; }
    feedback(true);
    if (p) patchLocal(id, { stock: r.data.stock, level: r.data.level });
    S.curProduct = r.data;
    $('pane').innerHTML = stockCard(r.data, false);
  };
  $('scanBtn').onclick = async () => { const v = await scanOnce('查庫存：掃描商品'); if (v) q(v); };
  $('goBtn').onclick = () => q($('manual').value);
  $('manual').onkeydown = e => { if (e.key === 'Enter') $('goBtn').onclick(); };
}
function stockCard(d, cached) {
  const cls = d.level === '正常' ? 'b-ok' : d.level === '需補貨' ? 'b-warn' : 'b-err';
  let html = '<div class="card"><div class="row"><div class="grow"><h2>' + h(d.name) + '</h2><div class="muted">' + h(d.productId) + ' · ' + h(d.spec || '') + ' · ' + h(d.location || '') + '</div></div>' +
    (d.level ? '<span class="badge ' + cls + '">' + h(d.level) + '</span>' : '') + '</div>' +
    '<div style="margin:12px 0"><span class="big-num">' + h(d.stock) + '</span> ' + h(d.unit) +
    (cached ? ' <span class="badge b-info">更新中…</span>' : '') + '</div>' +
    '<div class="muted">安全庫存 ' + h(d.safetyStock) + (d.suggestedReorder ? ' · 建議補貨 ' + h(d.suggestedReorder) : '') +
    (d.active === false ? ' · <b style="color:var(--err)">已停用</b>' : '') + (d.queriedAt ? ' · 查詢時間 ' + h(d.queriedAt.slice(11)) : '') + '</div>';
  if (d.stocktakeLock) html += '<div class="alert warn" style="margin-top:10px">' + h(d.stocktakeLock.by) + ' 盤點中（到 ' + h(d.stocktakeLock.until.slice(11)) + '）</div>';
  if (d.pendingCount) html += '<div class="alert warn" style="margin-top:10px">有待核准的盤點：實際 ' + h(d.pendingCount.actualQuantity) + '，差異 ' + h(d.pendingCount.difference) + '（' + h(d.pendingCount.countedBy) + '）</div>';
  html += '</div>';
  if (d.recent) {
    html += '<div class="card"><h3>最近異動</h3>' + (d.recent.length ? d.recent.map(t => '<div class="line"><div class="row"><div class="grow"><b>' + h(t.type) + '</b> ' +
      (t.change > 0 ? '+' : '') + h(t.change) + '<div class="muted">' + h(t.time) + ' · ' + h(t.by) + '</div>' + (t.bundle ? '<div class="muted">🎁 ' + h(t.bundle) + '</div>' : '') + (t.note ? '<div class="muted">📝 ' + h(t.note) + '</div>' : '') + '</div>' +
      (t.status === '已沖銷' ? '<span class="badge b-err">已沖銷</span>' : '') + '</div></div>').join('') : '<div class="muted">沒有異動</div>') + '</div>';
  }
  if (!cached && d.productId) html += '<div class="card" id="pqrBox"><button class="btn secondary" data-act="pqr" style="margin-top:0">🏷️ QR Code 標籤（遺失可重新下載／產生）</button></div>';
  return html;
}
/** 查庫存頁：顯示商品 QR 標籤，可下載、列印、重新存到雲端硬碟 */
function productQrBox() {
  const d = S.curProduct; if (!d) return;
  const code = d.qrCode || 'SPA-' + d.productId;
  $('pqrBox').innerHTML = '<h3>QR Code 標籤</h3><div class="center"><div id="print-area"><div class="label-box"><img src="' + qrDataUrl(code) + '" alt="商品 QR Code">' +
    '<div class="n">' + h(d.name) + '</div><div class="c">' + h(d.productId) + (d.spec ? ' · ' + h(d.spec) : '') + '</div></div></div>' +
    '<div class="muted" style="margin-top:8px">QR 內容固定為 ' + h(code) + '，重印的標籤和舊標籤都能掃</div></div>' +
    qrSavedLine(d.qrSaved, can('新增商品')) +
    '<button class="btn" data-act="pdl">⬇️ 下載標籤圖片</button><button class="btn secondary" data-act="print">列印</button>' +
    (can('新增商品') ? regenBtn('product', d.qrSaved) : '');
}
const regenLabel = saved => saved ? '🔄 重新產生並存到雲端硬碟' : '💾 存到雲端硬碟';
const regenBtn = (kind, saved) => '<button class="btn secondary" data-act="regen" data-arg="' + kind + '" data-saved="' + (saved ? 1 : 0) + '">' + regenLabel(saved) + '</button>';
/** 一鍵把「QR圖片」空白的商品／客戶 QR 存到雲端硬碟（後端每次約 15 秒，自動接著做直到完成） */
const QR_KIND_LABEL = { product: ['商品', '商品QRCode'], customer: ['客戶', '客戶QRCode'], bundle: ['商品組合', '組合QRCode'] };
const bulkQrCard = kind => '<div class="card"><h3>' + QR_KIND_LABEL[kind][0] + ' QR Code 雲端存檔</h3>' +
  '<div class="muted">把還沒存檔的 QR Code 全部存到雲端硬碟「' + QR_KIND_LABEL[kind][1] + '」資料夾</div>' +
  '<button class="btn secondary" data-act="bulkqr" data-arg="' + kind + '">💾 存檔缺少的 QR Code</button><div id="bulkRes"></div></div>';
async function bulkQr(kind) {
  const btn = document.querySelector('[data-act=bulkqr]'), out = $('bulkRes');
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  let done = 0, left = null;
  try {
    for (let i = 0; i < 30; i++) {
      btn.textContent = '存檔中…' + (left != null ? '（已存 ' + done + ' 張，剩 ' + left + ' 張）' : '');
      const r = await api('syncMissingQr', { kind });
      if (!r.ok) { feedback(false); out.innerHTML = '<div class="alert err" style="margin-top:10px">' + h(errText(r)) + (done ? '<br>這次已存 ' + done + ' 張' : '') + '</div>'; return; }
      done += r.data.created; left = r.data.remaining;
      if (left === 0) break;
    }
    feedback(true);
    out.innerHTML = '<div class="alert ok" style="margin-top:10px">' + (done ? '✓ 已存 ' + done + ' 張 QR Code 到雲端硬碟' : '✓ 全部都已存檔，沒有缺少的') +
      (left ? '<br><span style="font-weight:400">還有 ' + left + ' 張，請再按一次</span>' : '') + '</div>';
  } finally { btn.disabled = false; btn.textContent = '💾 存檔缺少的 QR Code'; }
}
const qrSavedLine = (saved, canSave) => '<div class="kv" style="margin-top:8px;text-align:left"><div class="k">雲端硬碟</div><div class="v" id="qrStatus">' +
  (saved ? '✓ 已存檔' : '<span style="color:var(--warn)">尚未存檔（系統會自動補上' + (canSave ? '，也可以按下方「存到雲端硬碟」' : '') + '）</span>') + '</div></div>';
/** 重新產生 QR 圖檔：存一份新的 PNG 到雲端硬碟，舊檔移到垃圾桶；QR 內容不變 */
async function regenQr(kind) {
  const d = kind === 'product' ? S.curProduct : kind === 'bundle' ? BUN.current : CUST.current; if (!d) return;
  const id = kind === 'product' ? (d.qrCode || d.productId) : kind === 'bundle' ? d.bundleId : d.customerId; // 商品用 QR編碼（舊資料的商品ID 可能不是標準格式）
  const btn = document.querySelector('[data-act=regen]'); if (btn) { btn.disabled = true; btn.textContent = '產生中…'; }
  const r = await api('regenerateQr', { kind, id }, { requestId: uid() });
  if (btn) { btn.disabled = false; btn.textContent = regenLabel(true); }
  if (!r.ok) { feedback(false); return toast(errText(r), 'err', 4000); }
  feedback(true);
  d.qrSaved = !!r.data.qrSaved;
  const st = $('qrStatus');
  const had = btn && btn.dataset.saved === '1';
  if (st) st.innerHTML = r.data.qrSaved ? '✓ 已存檔（' + h((r.data.savedAt || '').slice(11)) + '）' + (had ? '，舊檔已移到垃圾桶' : '') : '<span style="color:var(--warn)">已排入產生，稍後會自動存檔</span>';
  if (btn && r.data.qrSaved) btn.dataset.saved = '1';
  toast(r.data.qrSaved ? '✓ QR Code 已存到雲端硬碟' : '已送出，稍後會自動存檔', 'ok');
}

// ─────────────── 客戶消費紀錄 ───────────────
// ─────────────── 客戶管理（列表搜尋、新增、修改、QR Code、消費紀錄） ───────────────
const canCustList = () => can('客戶管理') || can('查詢客戶紀錄');
const fmtPhone = p => { const s = String(p || ''); return /^09\d{8}$/.test(s) ? s.slice(0, 4) + '-' + s.slice(4, 7) + '-' + s.slice(7) : s; };
const cleanPhone = v => String(v || '').replace(/[\s\-().]/g, '');
const PHONE_RE = /^\+?\d{6,15}$/;
const CUST = { tab: 'list', q: '', status: 'all', current: null };

function viewCust(tab) {
  if (!canCustList()) return V('<div class="alert err">沒有「客戶管理」或「查詢客戶紀錄」權限</div>');
  if (tab) CUST.tab = tab;
  if (CUST.tab === 'new' && !can('客戶管理')) CUST.tab = 'list';
  const tabs = [['list', '客戶列表'], can('客戶管理') ? ['new', '新增客戶'] : null, ['history', '消費紀錄']].filter(Boolean);
  V('<div class="tabs">' + tabs.map(t => '<button data-act="ctab" data-arg="' + t[0] + '"' + (CUST.tab === t[0] ? ' class="on"' : '') + '>' + t[1] + '</button>').join('') + '</div><div id="cpane"></div>');
  const views = { list: custList, new: () => custForm(null), history: () => custHistory(null) };
  (Object.prototype.hasOwnProperty.call(views, CUST.tab) ? views[CUST.tab] : custList)();
}
const cpane = html => ($('cpane').innerHTML = html);

/** 列表：電話（部分號碼）或姓名（包含；可用 % _ 萬用字元）；也可掃客戶 QR 直接開啟 */
function custList() {
  cpane('<div class="card"><div class="row"><input id="cq" class="grow" maxlength="50" placeholder="電話或姓名，例如 0912、王%美" value="' + h(CUST.q) + '" enterkeyhint="search">' +
    '<button class="btn small" id="cgo">搜尋</button></div>' +
    '<div class="row" style="margin-top:10px"><select id="cst" class="grow">' +
    [['all', '全部客戶'], ['active', '只看啟用'], ['disabled', '只看停用']].map(o => '<option value="' + o[0] + '"' + (CUST.status === o[0] ? ' selected' : '') + '>' + o[1] + '</option>').join('') +
    '</select><button class="btn small secondary" id="cscan">📷 掃 QR</button></div>' +
    '<div class="muted" style="margin-top:8px">輸入數字查電話；輸入文字查姓名（% 代表任意字、_ 代表一個字）</div></div><div id="cres"></div>' +
    (can('客戶管理') ? bulkQrCard('customer') : ''));
  const run = async () => {
    CUST.q = $('cq').value.trim(); CUST.status = $('cst').value;
    $('cres').innerHTML = '<div class="card center"><div class="spinner"></div></div>';
    const r = await api('customerList', { q: CUST.q, status: CUST.status });
    if (!$('cres')) return; // 載入期間已離開此頁
    if (!r.ok) { $('cres').innerHTML = '<div class="alert err">' + h(errText(r)) + '</div>'; return; }
    const d = r.data;
    if (!d.items.length) { $('cres').innerHTML = '<div class="card center muted">' + (CUST.q ? '找不到符合「' + h(CUST.q) + '」的客戶' : '還沒有客戶資料') + '</div>'; return; }
    $('cres').innerHTML = '<div class="card"><div class="muted" style="margin-bottom:4px">' + (d.by === 'phone' ? '電話含「' + h(CUST.q) + '」' : d.by === 'name' ? '姓名符合「' + h(CUST.q) + '」' : '最新建立') +
      '：' + d.total + ' 位' + (d.truncated ? '（只顯示前 50 位，請輸入更精確的條件）' : '') + '</div>' +
      d.items.map(c => '<button class="cust-item' + (c.active ? '' : ' off') + '" data-act="cdetail" data-arg="' + h(c.customerId) + '">' +
        '<div class="av">' + h(c.name.slice(0, 1) || '?') + '</div><div class="grow" style="flex:1;min-width:0"><b>' + h(c.name) + '</b> ' +
        (c.active ? '' : '<span class="badge b-err">停用</span>') + '<div class="muted">' + h(c.customerId) + ' · ' + h(fmtPhone(c.phone) || '無電話') + '</div></div>' +
        '<span class="chev">›</span></button>').join('') + '</div>';
    CUST.items = d.items;
  };
  $('cgo').onclick = run;
  $('cq').onkeydown = e => { if (e.key === 'Enter') run(); };
  $('cst').onchange = run;
  $('cscan').onclick = async () => {
    const v = await scanOnce('掃描客戶 QR Code', '或輸入客戶ID，例如 C0001'); if (!v) return;
    const p = parseCustomer(v);
    if (p.error) { feedback(false); return flash('err', '客戶無法辨識', p.error, 2400); }
    feedback(true); custDetail(p.id); nav({ d: 'c', a: p.id });
  };
  run();
}

async function custDetail(id) {
  cpane('<div class="card center"><div class="spinner"></div></div>');
  const r = await api('customerGet', { customerId: id });
  if (!$('cpane')) return; // 載入期間已離開此頁
  if (!r.ok) { cpane('<div class="alert err">' + h(errText(r)) + '</div><button class="btn secondary" data-act="ctab" data-arg="list">回客戶列表</button>'); return; }
  const c = CUST.current = r.data;
  cpane('<div class="card"><div class="row"><div class="grow"><div style="font-size:22px;font-weight:800">' + h(c.name) + '</div>' +
    '<div class="muted">' + h(c.customerId) + '</div></div>' + (c.active ? '<span class="badge b-ok">啟用中</span>' : '<span class="badge b-err">已停用</span>') + '</div>' +
    '<div style="margin-top:10px"><div class="kv"><div class="k">電話</div><div class="v">' + h(fmtPhone(c.phone) || '—') + (c.phoneMasked ? ' <span class="muted">(部分隱藏)</span>' : '') + '</div></div>' +
    '<div class="kv"><div class="k">建立時間</div><div class="v">' + h(c.createdAt || '—') + '</div></div>' +
    (c.updatedAt ? '<div class="kv"><div class="k">最後修改</div><div class="v">' + h(c.updatedAt) + ' ' + h(c.updatedBy) + '</div></div>' : '') +

    (c.problem ? '<div class="kv"><div class="k">檢查結果</div><div class="v" style="color:var(--err)">' + h(c.problem) + '</div></div>' : '') + '</div></div>' +
    custQrCard(c) +
    '<div class="card">' + (can('客戶管理') ? '<button class="btn" data-act="cedit" style="margin-top:0">✏️ 修改客戶資料</button>' : '') +
    '<button class="btn secondary" data-act="chist" data-arg="' + h(c.customerId) + '"' + (can('客戶管理') ? '' : ' style="margin-top:0"') + '>🧾 消費紀錄</button>' +
    '<button class="btn secondary" data-act="ctab" data-arg="list">回客戶列表</button></div>');
}

function custQrCard(c) {
  return '<div class="card center"><div id="print-area"><div class="label-box"><img src="' + qrDataUrl(c.qrCode || CUSTOMER_QR_PREFIX + c.customerId) + '" alt="客戶 QR Code">' +
    '<div class="n">' + h(c.name) + '</div><div class="c">' + h(c.customerId) + '</div></div></div>' +
    '<div class="muted" style="margin-top:8px">也可以長按圖片儲存</div>' +
    qrSavedLine(c.qrSaved, can('客戶管理')) +
    '<button class="btn" data-act="cdl">⬇️ 下載 QR Code</button><button class="btn secondary" data-act="print">列印</button>' +
    (can('客戶管理') ? regenBtn('customer', c.qrSaved) : '') + '</div>';
}

/** 新增（c=null）或修改客戶 */
function custForm(c) {
  const edit = !!c;
  if (!can('客戶管理')) return cpane('<div class="alert err">沒有「客戶管理」權限</div>');
  const requestId = uid();
  cpane('<div class="card">' + (edit ? '<div class="muted">客戶ID</div><div style="font-size:20px;font-weight:800">' + h(c.customerId) + '</div><div class="muted">客戶ID 與 QR Code 不會改變</div>' : '') +
    '<label class="f">姓名 <b style="color:var(--err)">*</b></label><input id="cn" maxlength="50" autocomplete="off" value="' + h(edit ? c.name : '') + '">' +
    '<label class="f">電話 <b style="color:var(--err)">*</b></label><input id="cp" type="tel" inputmode="tel" maxlength="20" autocomplete="off" placeholder="例如 0912-345-678" value="' + h(edit ? fmtPhone(c.phone) : '') + '">' +
    '<label class="switch"><span>啟用<div class="muted" id="caText">' + ((edit ? c.active : true) ? '可以用於銷貨' : '停用中：不能用於銷貨') + '</div></span><input id="ca" type="checkbox"' + ((edit ? c.active : true) ? ' checked' : '') + '></label>' +
    '<div id="cerr"></div>' +
    '<button class="btn" id="csave">' + (edit ? '儲存修改' : '建立客戶並產生 QR Code') + '</button>' +
    (edit ? '<button class="btn secondary" data-act="cdetail" data-arg="' + h(c.customerId) + '">取消</button>' : '') + '</div>');
  $('ca').onchange = () => { $('caText').textContent = $('ca').checked ? '可以用於銷貨' : '停用中：不能用於銷貨'; };
  const save = async allowDup => {
    const name = $('cn').value.replace(/\s+/g, ' ').trim(), phone = cleanPhone($('cp').value), active = $('ca').checked;
    $('cerr').innerHTML = '';
    if (!name) return showErr('請輸入姓名');
    if (!PHONE_RE.test(phone)) return showErr('電話格式不正確（6～15 位數字，可用 - 或空白分隔）');
    const body = edit ? { customerId: c.customerId } : {};
    if (!edit || name !== c.name) body.name = name;
    if (!edit || phone !== c.phone) body.phone = phone;
    if (!edit || active !== c.active) body.active = active;
    if (edit && Object.keys(body).length === 1) return toast('沒有變更', 'info');
    if (allowDup) body.allowDuplicatePhone = true;
    $('csave').disabled = true; $('csave').textContent = '儲存中…';
    const r = await api(edit ? 'customerUpdate' : 'customerCreate', body, { requestId: allowDup ? uid() : requestId });
    $('csave').disabled = false; $('csave').textContent = edit ? '儲存修改' : '建立客戶並產生 QR Code';
    if (!r.ok) {
      if (r.code === 'DUPLICATE_PHONE') {
        $('cerr').innerHTML = '<div class="alert warn" style="margin-top:12px">' + h(r.message) + '<br><span style="font-weight:400">如果是家人共用同一支電話，可以繼續' + (edit ? '儲存' : '建立') + '。</span>' +
          '<div style="margin-top:10px"><button class="btn small" id="cdup">仍要' + (edit ? '儲存' : '建立') + '</button></div></div>';
        $('cdup').onclick = () => save(true);
        return;
      }
      return showErr(errText(r));
    }
    feedback(true);
    if (edit) {
      toast(r.data.changed && r.data.changed.length ? '✓ 已更新：' + r.data.changed.join('、') : '沒有變更', 'ok');
      afterEdit('ce', () => custDetail(c.customerId), { d: 'c', a: c.customerId });
    } else { custCreated(r.data); nav({ d: 'c', a: r.data.customerId }, true); }
  };
  const showErr = m => { feedback(false); $('cerr').innerHTML = '<div class="alert err" style="margin-top:12px">' + h(m) + '</div>'; };
  $('csave').onclick = () => save(false);
  if (!edit) $('cn').focus();
}

function custCreated(c) {
  CUST.current = c;
  cpane('<div class="alert ok">✓ 已建立客戶 ' + h(c.customerId) + ' ' + h(c.name) + (c.duplicate ? '<br><span style="font-weight:400">（剛才已建立過，沒有重複新增）</span>' : '') +
    '<br><span style="font-weight:400">' + (c.qrSaved ? 'QR Code 已存到雲端硬碟「客戶QRCode」資料夾' : 'QR Code 稍後會自動存到雲端硬碟') + '</span></div>' +
    custQrCard(c) +
    '<div class="card"><button class="btn secondary" data-act="cdetail" data-arg="' + h(c.customerId) + '" style="margin-top:0">查看客戶資料</button>' +
    '<button class="btn secondary" data-act="ctab" data-arg="new">再新增一位</button></div>');
}

/** 下載客戶 QR：QR + 姓名 + 客戶ID 的 PNG */
function downloadCustomerQr(c) {
  const img = new Image();
  img.onload = () => {
    const cv = document.createElement('canvas'); cv.width = 600; cv.height = 720;
    const g = cv.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, cv.width, cv.height);
    g.imageSmoothingEnabled = false; g.drawImage(img, 60, 40, 480, 480);
    g.fillStyle = '#000'; g.textAlign = 'center';
    g.font = 'bold 40px sans-serif'; g.fillText(String(c.name).slice(0, 14), 300, 590);
    g.font = '34px monospace'; g.fillText(c.customerId, 300, 645);
    g.font = '22px sans-serif'; g.fillStyle = '#555'; g.fillText('芙洛雅 會員', 300, 690);
    const a = document.createElement('a'); a.href = cv.toDataURL('image/png');
    a.download = (c.customerId + ' ' + c.name).replace(/[\\/:*?"<>|#%&{}$!'@+`=]/g, ' ').trim() + '.png'; a.click();
    toast('已下載 QR Code（若沒有反應，請長按圖片儲存）', 'ok');
  };
  img.src = qrDataUrl(c.qrCode || CUSTOMER_QR_PREFIX + c.customerId, 10);
}

/** 消費紀錄：掃客戶 QR 或輸入客戶ID；從客戶資料頁進來時直接帶入 */
function custHistory(prefill) {
  cpane('<div class="card"><button class="btn" id="hscan" style="margin-top:0">📷 掃描客戶 QR Code</button>' +
    '<div class="row" style="margin-top:10px"><input id="cid" class="grow" placeholder="或輸入客戶ID，例如 C0001" autocapitalize="characters" maxlength="40"><button class="btn small" id="hgo">查詢</button></div></div><div id="pane"></div>');
  const q = async raw => {
    const p = parseCustomer(raw == null ? $('cid').value : raw);
    if (p.error) { feedback(false); return flash('err', '客戶無法辨識', p.error, 2400); }
    const c = p.id; $('cid').value = c;
    $('pane').innerHTML = '<div class="card center"><div class="spinner"></div></div>';
    const r = await api('customerHistory', { customerId: c });
    if (!r.ok) { $('pane').innerHTML = '<div class="alert err">' + h(errText(r)) + '</div>'; return; }
    const d = r.data;
    feedback(true);
    const title = h(d.customerId) + (d.name ? ' <span style="font-weight:600;font-size:18px">' + h(d.name) + '</span>' : '');
    if (!d.products.length) { $('pane').innerHTML = '<div class="card center"><h3>' + title + '</h3><div class="muted">' + (d.name === null ? '「客戶資料」中沒有這位客戶，也沒有購買紀錄' : '查無購買紀錄') + '</div></div>'; return; }
    $('pane').innerHTML = '<div class="card"><div class="row"><div class="grow"><div class="muted">客戶</div><div style="font-size:22px;font-weight:800">' + title + '</div></div>' +
      '<div style="text-align:right"><div class="muted">共 ' + d.products.length + ' 種商品</div><div class="muted">累計 ' + h(d.totalQuantity) + ' 件 · ' + h(d.visits) + ' 筆</div></div></div></div>' +
      '<div class="card"><h3>購買過的商品</h3>' + d.products.map(p => '<div class="line"><div class="row"><div class="grow"><b>' + h(p.name) + '</b>' +
        '<div class="muted">' + h(p.productId) + ' · 最後購買 ' + h(p.lastPurchased) + '</div></div>' +
        '<div style="text-align:right"><b style="font-size:20px">' + h(p.quantity) + '</b><div class="muted">' + h(p.times) + ' 次</div></div></div></div>').join('') + '</div>' +
      '<div class="card"><h3>最近購買明細</h3>' + d.recent.map(l => '<div class="line"><div class="row"><div class="grow">' + h(l.name) + ' × ' + h(l.quantity) +
        '<div class="muted">' + h(l.time) + ' · ' + h(l.by) + '</div>' + (l.bundle ? '<div class="muted">🎁 ' + h(l.bundle) + '</div>' : '') + (l.note ? '<div class="muted">📝 ' + h(l.note) + '</div>' : '') + '</div></div></div>').join('') + '</div>';
  };
  $('hgo').onclick = () => q();
  $('cid').onkeydown = e => { if (e.key === 'Enter') q(); };
  $('hscan').onclick = async () => { const v = await scanOnce('查詢：掃描客戶 QR Code', '或輸入客戶ID，例如 C0001'); if (v) q(v); };
  if (prefill) q(prefill);
}

// ─────────────── 商品管理（列表搜尋、明細、修改名稱與庫別、新增商品） ───────────────
const PROD = { tab: 'list', q: '', warehouse: '', category: '', status: 'active', current: null, categories: [] };
const ppane = html => { const el = $('ppane'); if (el) el.innerHTML = html; else V(html); };
const levelBadge = l => '<span class="badge ' + (l === '缺貨' ? 'b-err' : l === '需補貨' ? 'b-warn' : 'b-ok') + '">' + h(l || '') + '</span>';

function viewProd(tab) {
  if (tab) PROD.tab = tab;
  if (PROD.tab === 'new' && !can('新增商品')) PROD.tab = 'list';
  const tabs = [['list', '商品列表'], can('新增商品') ? ['new', '新增商品'] : null, ['bundle', '商品組合']].filter(Boolean);
  V((tabs.length > 1 ? '<div class="tabs">' + tabs.map(t => '<button data-act="ptab" data-arg="' + t[0] + '"' + (PROD.tab === t[0] ? ' class="on"' : '') + '>' + t[1] + '</button>').join('') + '</div>' : '') +
    '<div id="ppane"></div>');
  if (PROD.tab === 'new') viewNew(); else if (PROD.tab === 'bundle') bundleList(); else prodList();
}

function prodList() {
  const opt = (v, label, cur) => '<option value="' + h(v) + '"' + (cur === v ? ' selected' : '') + '>' + h(label) + '</option>';
  ppane('<div class="card"><div class="row"><input id="pq" class="grow" maxlength="50" placeholder="商品ID或名稱，例如 AE-01、精油、%玫瑰%" value="' + h(PROD.q) + '" enterkeyhint="search">' +
    '<button class="btn small" id="pgo">搜尋</button></div>' +
    '<div class="row" style="margin-top:10px"><select id="pwh" class="grow">' + opt('', '全部庫別', PROD.warehouse) +
    (S.warehouses || []).map(w => opt(w, w, PROD.warehouse)).join('') + opt('(未設定)', '未設定庫別', PROD.warehouse) + '</select>' +
    '<select id="pcat" class="grow">' + opt('', '全部分類', PROD.category) + PROD.categories.map(c => opt(c, c, PROD.category)).join('') + '</select></div>' +
    '<div class="row" style="margin-top:10px"><select id="pst" class="grow">' + opt('active', '只看啟用', PROD.status) + opt('all', '全部商品', PROD.status) + opt('disabled', '只看停用', PROD.status) + '</select>' +
    '<button class="btn small secondary" id="pscan">📷 掃 QR</button></div></div><div id="pres"></div>');
  const run = async () => {
    PROD.q = $('pq').value.trim(); PROD.warehouse = $('pwh').value; PROD.category = $('pcat').value; PROD.status = $('pst').value;
    $('pres').innerHTML = '<div class="card center"><div class="spinner"></div></div>';
    const r = await api('productList', { q: PROD.q, warehouse: PROD.warehouse, category: PROD.category, status: PROD.status });
    if (!$('pres')) return; // 載入期間已離開此頁
    if (!r.ok) { $('pres').innerHTML = '<div class="alert err">' + h(errText(r)) + '</div>'; return; }
    const d = r.data;
    S.warehouses = d.warehouses || S.warehouses;
    if (!PROD.categories.length && d.categories) {
      PROD.categories = d.categories;
      $('pcat').innerHTML = opt('', '全部分類', PROD.category) + PROD.categories.map(c => opt(c, c, PROD.category)).join('');
    }
    if (!d.items.length) { $('pres').innerHTML = '<div class="card center muted">找不到符合的商品</div>'; return; }
    $('pres').innerHTML = '<div class="card"><div class="muted" style="margin-bottom:4px">共 ' + d.total + ' 項' + (d.truncated ? '（只顯示前 300 項）' : '') + '</div>' +
      d.items.map(p => '<button class="cust-item' + (p.active ? '' : ' off') + '" data-act="pdetail" data-arg="' + h(p.qrCode || 'SPA-' + p.productId) + '">' +
        '<div class="grow" style="flex:1;min-width:0"><b>' + h(p.name) + '</b>' + (p.active ? '' : ' <span class="badge b-err">停用</span>') +
        '<div class="muted">' + h(p.productId) + (p.spec ? ' · ' + h(p.spec) : '') + ' · ' + (p.warehouse ? '📍' + h(p.warehouse) : '未設定庫別') + '</div></div>' +
        '<div style="text-align:right;flex:none"><b style="font-size:20px">' + h(p.stock) + '</b> <span class="muted">' + h(p.unit || '') + '</span><div>' + levelBadge(p.level) + '</div></div>' +
        '<span class="chev">›</span></button>').join('') + '</div>';
  };
  $('pgo').onclick = run;
  $('pq').onkeydown = e => { if (e.key === 'Enter') run(); };
  $('pwh').onchange = run; $('pcat').onchange = run; $('pst').onchange = run;
  $('pscan').onclick = async () => {
    const v = await scanOnce('掃描商品 QR Code', '或輸入商品ID，例如 AE-01'); if (!v) return;
    const id = resolveScan(v); if (!id) return;
    feedback(true); prodDetail(qrFor(id)); nav({ d: 'p', a: qrFor(id) });
  };
  run();
}

async function prodDetail(code) {
  ppane('<div class="card center"><div class="spinner"></div></div>');
  const r = await api('productDetail', { qrCode: code });
  if (!$('ppane')) return; // 載入期間已離開此頁
  if (!r.ok) { ppane('<div class="alert err">' + h(errText(r)) + '</div><button class="btn secondary" data-act="ptab" data-arg="list">回商品列表</button>'); return; }
  const d = PROD.current = S.curProduct = r.data;
  if (d.warehouses) S.warehouses = d.warehouses;
  const kv = (k, v) => '<div class="kv"><div class="k">' + k + '</div><div class="v">' + v + '</div></div>';
  ppane('<div class="card"><div class="row"><div class="grow"><div style="font-size:22px;font-weight:800">' + h(d.name) + '</div>' +
    '<div class="muted">' + h(d.productId) + '</div></div>' + (d.active === false ? '<span class="badge b-err">已停用</span>' : levelBadge(d.level)) + '</div>' +
    '<div style="margin-top:10px">' +
    kv('數量', '<b style="font-size:26px">' + h(d.stock) + '</b> ' + h(d.unit || '') + ' <span class="muted">（安全庫存 ' + h(d.safetyStock) + '）</span>') +
    kv('庫別', d.warehouse ? '📍 ' + h(d.warehouse) : '<span style="color:var(--warn)">未設定</span>') +
    kv('分類', h(d.category || '—')) + kv('規格', h(d.spec || '—')) + kv('QR編碼', '<span style="font-family:monospace">' + h(d.qrCode) + '</span>') +
    (d.stocktakeLock ? kv('盤點', '🔒 ' + h(d.stocktakeLock.by) + ' 盤點中') : '') +
    (d.updatedAt ? kv('最後修改', h(d.updatedAt) + ' ' + h(d.updatedBy)) : '') + '</div></div>' +
    '<div class="card center"><h3 style="text-align:left">QR Code</h3><div id="print-area"><div class="label-box"><img src="' + qrDataUrl(d.qrCode || 'SPA-' + d.productId) + '" alt="商品 QR Code">' +
    '<div class="n">' + h(d.name) + '</div><div class="c">' + h(d.productId) + (d.spec ? ' · ' + h(d.spec) : '') + '</div></div></div>' +
    qrSavedLine(d.qrSaved, can('新增商品')) + (d.qrFileName ? '<div class="kv" style="text-align:left"><div class="k">圖檔名稱</div><div class="v">' + h(d.qrFileName) + '</div></div>' : '') +
    '<button class="btn" data-act="pdl">⬇️ 下載標籤圖片</button><button class="btn secondary" data-act="print">列印</button>' +
    (can('新增商品') ? regenBtn('product', d.qrSaved) : '') + '</div>' +
    '<div class="card">' + (can('新增商品') ? '<button class="btn" data-act="pedit" style="margin-top:0">✏️ 修改商品名稱／庫別</button>' : '') +
    '<button class="btn secondary" data-act="ptab" data-arg="list"' + (can('新增商品') ? '' : ' style="margin-top:0"') + '>回商品列表</button></div>');
}

/** 修改：只開放商品名稱與庫別，其他欄位唯讀 */
function prodEdit() {
  const d = PROD.current; if (!d || !can('新增商品')) return;
  const requestId = uid();
  const whs = (S.warehouses || []).slice();
  if (d.warehouse && whs.indexOf(d.warehouse) < 0) whs.unshift(d.warehouse);
  ppane('<div class="card"><div class="muted">商品ID</div><div style="font-size:20px;font-weight:800">' + h(d.productId) + '</div>' +
    '<div class="muted">只能修改商品名稱與庫別；分類、規格、數量等請用進貨／盤點或在 Google Sheet 調整</div>' +
    '<label class="f" for="pn">商品名稱 <b style="color:var(--err)">*</b></label><input id="pn" maxlength="60" autocomplete="off" value="' + h(d.name) + '">' +
    '<label class="f" for="pw">庫別</label><select id="pw"><option value="">（未設定）</option>' +
    whs.map(w => '<option value="' + h(w) + '"' + (w === d.warehouse ? ' selected' : '') + '>' + h(w) + '</option>').join('') + '</select>' +
    (whs.length ? '' : '<div class="muted" style="margin-top:6px">還沒有庫別，請先在 Google Sheet「庫別」分頁新增</div>') +
    '<div style="margin-top:12px">' + [['分類', d.category], ['規格', d.spec], ['數量', d.stock + ' ' + (d.unit || '')], ['QR編碼', d.qrCode]]
      .map(x => '<div class="kv"><div class="k">' + x[0] + '</div><div class="v muted">' + h(x[1] || '—') + '</div></div>').join('') + '</div>' +
    '<div id="perr"></div><button class="btn" id="psave">儲存修改</button>' +
    '<button class="btn secondary" data-act="pdetail" data-arg="' + h(d.qrCode) + '">取消</button></div>');
  $('psave').onclick = async () => {
    const name = $('pn').value.replace(/\s+/g, ' ').trim(), warehouse = $('pw').value;
    $('perr').innerHTML = '';
    if (!name) { feedback(false); $('perr').innerHTML = '<div class="alert err" style="margin-top:12px">請輸入商品名稱</div>'; return; }
    const body = { qrCode: d.qrCode };
    if (name !== d.name) body.name = name;
    if (warehouse !== (d.warehouse || '')) body.warehouse = warehouse;
    if (Object.keys(body).length === 1) return toast('沒有變更', 'info');
    $('psave').disabled = true; $('psave').textContent = '儲存中…';
    const r = await api('productUpdate', body, { requestId });
    $('psave').disabled = false; $('psave').textContent = '儲存修改';
    if (!r.ok) { feedback(false); $('perr').innerHTML = '<div class="alert err" style="margin-top:12px">' + h(errText(r)) + '</div>'; return; }
    feedback(true);
    patchLocal(String(d.productId).toUpperCase(), { name: r.data.name, warehouse: r.data.warehouse });
    toast(r.data.changed.length ? '✓ 已更新：' + r.data.changed.join('、') : '沒有變更', 'ok');
    afterEdit('pe', () => prodDetail(d.qrCode), { d: 'p', a: d.qrCode });
  };
}


// ─────────────── 商品組合（列表、明細、新增／修改、QR Code） ───────────────
const BUN = { q: '', status: 'active', current: null, draft: [] };
const canBundle = () => can('商品組合管理');

function bundleList() {
  const opt = (v, label) => '<option value="' + v + '"' + (BUN.status === v ? ' selected' : '') + '>' + label + '</option>';
  ppane('<div class="card"><div class="row"><input id="bq" class="grow" maxlength="50" placeholder="組合名稱、組合ID或商品，例如 舒眠、B001、AE-01" value="' + h(BUN.q) + '" enterkeyhint="search">' +
    '<button class="btn small" id="bgo">搜尋</button></div>' +
    '<div class="row" style="margin-top:10px"><select id="bst" class="grow">' + opt('active', '只看啟用') + opt('all', '全部組合') + opt('disabled', '只看停用') + '</select>' +
    '<button class="btn small secondary" id="bscan">📷 掃 QR</button></div>' +
    (canBundle() ? '<button class="btn" data-act="bnew">＋ 新增商品組合</button>' : '') + '</div><div id="bres"></div>' +
    (canBundle() ? bulkQrCard('bundle') : ''));
  const run = async () => {
    BUN.q = $('bq').value.trim(); BUN.status = $('bst').value;
    $('bres').innerHTML = '<div class="card center"><div class="spinner"></div></div>';
    const r = await api('bundleList', { q: BUN.q, status: BUN.status });
    if (!$('bres')) return; // 載入期間已離開此頁
    if (!r.ok) { $('bres').innerHTML = '<div class="alert err">' + h(errText(r)) + '</div>'; return; }
    const d = r.data;
    if (!d.items.length) { $('bres').innerHTML = '<div class="card center muted">' + (BUN.q ? '找不到符合的組合' : '還沒有商品組合') + '</div>'; return; }
    $('bres').innerHTML = '<div class="card"><div class="muted" style="margin-bottom:4px">共 ' + d.total + ' 組' + (d.truncated ? '（只顯示前 200 組）' : '') + '</div>' +
      d.items.map(b => '<button class="cust-item' + (b.active ? '' : ' off') + '" data-act="bdetail" data-arg="' + h(b.bundleId) + '">' +
        '<div class="grow" style="flex:1;min-width:0"><b>🎁 ' + h(b.name) + '</b>' + (b.active ? '' : ' <span class="badge b-err">停用</span>') +
        '<div class="muted">' + h(b.bundleId) + ' · ' + b.itemCount + ' 種商品</div>' +
        '<div class="muted" style="font-size:14px;overflow-wrap:anywhere">' + h(b.summary) + '</div>' +
        (b.problems ? '<span class="badge b-err">有 ' + b.problems + ' 項商品已停用</span> ' : '') + (b.short ? '<span class="badge b-warn">' + b.short + ' 項庫存不足</span>' : '') +
        '</div><span class="chev">›</span></button>').join('') + '</div>';
  };
  $('bgo').onclick = run;
  $('bq').onkeydown = e => { if (e.key === 'Enter') run(); };
  $('bst').onchange = run;
  $('bscan').onclick = async () => {
    const v = await scanOnce('掃描商品組合 QR Code', '或輸入組合ID，例如 B001'); if (!v) return;
    const s = String(v).trim().toUpperCase().replace(/\s+/g, '');
    const id = isBundleQr(s) ? s.slice(BUNDLE_QR_PREFIX.length) : BUNDLE_ID_RE.test(s) ? s : null;
    if (!id) { feedback(false); return flash('err', '不是商品組合的 QR Code', isCustomerQr(s) ? '這是客戶的 QR Code' : '請掃描 SPA-SET- 開頭的組合 QR Code', 2400); }
    feedback(true); bundleDetail(id); nav({ d: 'b', a: id });
  };
  run();
}

function bundleItemState(it) {
  if (it.missing || it.active === false) return ['err', '商品已停用，銷貨時不會帶入'];
  if (Number(it.stock) <= 0) return ['err', '缺貨，銷貨時不會帶入'];
  if (Number(it.stock) < it.quantity) return ['warn', '庫存不足（需要 ' + it.quantity + '）'];
  return null;
}

async function bundleDetail(id) {
  ppane('<div class="card center"><div class="spinner"></div></div>');
  const r = await api('bundleDetail', { bundleId: id });
  if (!$('ppane')) return; // 載入期間已離開此頁
  if (!r.ok) { ppane('<div class="alert err">' + h(errText(r)) + '</div><button class="btn secondary" data-act="ptab" data-arg="bundle">回組合列表</button>'); return; }
  const b = BUN.current = r.data;
  const kv = (k, v) => '<div class="kv"><div class="k">' + k + '</div><div class="v">' + v + '</div></div>';
  ppane('<div class="card"><div class="row"><div class="grow"><div style="font-size:22px;font-weight:800">🎁 ' + h(b.name) + '</div>' +
    '<div class="muted">' + h(b.bundleId) + '</div></div>' + (b.active ? '<span class="badge b-ok">啟用中</span>' : '<span class="badge b-err">已停用</span>') + '</div>' +
    '<div style="margin-top:10px">' + kv('商品', b.itemCount + ' 種，共 ' + b.items.reduce((n, i) => n + i.quantity, 0) + ' 件') +
    (b.note ? kv('備註', h(b.note)) : '') + kv('建立', h(b.createdAt || '—') + ' ' + h(b.createdBy)) +
    (b.updatedAt ? kv('最後修改', h(b.updatedAt) + ' ' + h(b.updatedBy)) : '') + '</div></div>' +
    '<div class="card"><h3>組合內容</h3>' + b.items.map(it => {
      const st = bundleItemState(it);
      return '<div class="line"><div class="row"><div class="grow"><b>' + h(it.name) + '</b><div class="muted">' + h(it.productId) + (it.spec ? ' · ' + h(it.spec) : '') + '</div>' +
        (st ? '<div style="color:var(--' + st[0] + ');font-size:14px">' + h(st[1]) + '</div>' : '') + '</div>' +
        '<div style="text-align:right;flex:none"><b style="font-size:20px">× ' + h(it.quantity) + '</b><div class="muted">庫存 ' + h(it.stock) + ' ' + h(it.unit || '') + '</div></div></div></div>';
    }).join('') + '</div>' +
    '<div class="card center"><h3 style="text-align:left">QR Code</h3><div id="print-area"><div class="label-box"><img src="' + qrDataUrl(b.qrCode) + '" alt="商品組合 QR Code">' +
    '<div class="n">🎁 ' + h(b.name) + '</div><div class="c">' + h(b.bundleId) + ' · ' + b.itemCount + ' 種商品</div></div></div>' +
    '<div class="muted" style="margin-top:8px">在「銷貨」刷這個 QR Code，會帶入組合裡的商品</div>' +
    qrSavedLine(b.qrSaved, canBundle()) + (b.qrFileName ? '<div class="kv" style="text-align:left"><div class="k">圖檔名稱</div><div class="v">' + h(b.qrFileName) + '</div></div>' : '') +
    '<button class="btn" data-act="bdl">⬇️ 下載 QR Code</button><button class="btn secondary" data-act="print">列印</button>' +
    (canBundle() ? regenBtn('bundle', b.qrSaved) : '') + '</div>' +
    '<div class="card">' + (canBundle() ? '<button class="btn" data-act="bedit" style="margin-top:0">✏️ 修改組合</button>' : '') +
    '<button class="btn secondary" data-act="ptab" data-arg="bundle"' + (canBundle() ? '' : ' style="margin-top:0"') + '>回組合列表</button></div>');
}

/** 新增（b=null）或修改組合：名稱、商品與數量、備註、啟用／停用 */
function bundleForm(b) {
  if (!canBundle()) return ppane('<div class="alert err">沒有「商品組合管理」權限</div>');
  const edit = !!b;
  const requestId = uid();
  BUN.draft = edit ? b.items.map(i => ({ productId: String(i.productId).toUpperCase(), name: i.name, unit: i.unit, quantity: i.quantity, stock: i.stock, active: !i.missing && i.active !== false })) : [];
  const active0 = edit ? b.active : true;
  ppane('<div class="card">' + (edit ? '<div class="muted">組合ID</div><div style="font-size:20px;font-weight:800">' + h(b.bundleId) + '</div><div class="muted">組合ID 與 QR Code 不會改變，已印出的標籤照樣能用</div>' : '') +
    '<label class="f" for="bn">組合名稱 <b style="color:var(--err)">*</b></label><input id="bn" maxlength="60" autocomplete="off" placeholder="例如 舒眠放鬆組" value="' + h(edit ? b.name : '') + '">' +
    '<label class="f">組合內容 <b style="color:var(--err)">*</b> <span class="muted" style="font-weight:400">最多 20 種商品，每種 1～99</span></label><div id="bitems"></div>' +
    '<div class="row" style="margin-top:10px"><input id="bpi" class="grow" maxlength="60" placeholder="輸入商品ID或名稱" autocomplete="off"><button class="btn small" id="bpadd">加入</button></div>' +
    '<div id="bpick"></div><button class="btn secondary" id="bpscan">📷 掃商品 QR Code 加入</button>' +
    '<label class="f" for="bnote">備註（選填）</label><input id="bnote" maxlength="200" autocomplete="off" value="' + h(edit ? b.note || '' : '') + '">' +
    '<label class="switch"><span>啟用<div class="muted" id="baText">' + (active0 ? '銷貨時可以刷這個組合' : '停用中：銷貨時不能使用') + '</div></span><input id="ba" type="checkbox"' + (active0 ? ' checked' : '') + '></label>' +
    '<div id="berr"></div><button class="btn" id="bsave">' + (edit ? '儲存修改' : '建立組合並產生 QR Code') + '</button>' +
    '<button class="btn secondary" ' + (edit ? 'data-act="bdetail" data-arg="' + h(b.bundleId) + '"' : 'data-act="ptab" data-arg="bundle"') + '>取消</button></div>');
  renderDraft();
  $('ba').onchange = () => { $('baText').textContent = $('ba').checked ? '銷貨時可以刷這個組合' : '停用中：銷貨時不能使用'; };
  const addTyped = () => { const v = $('bpi').value.trim(); if (!v) return; const r = draftAdd(v, false); if (r.ok) $('bpi').value = ''; };
  $('bpadd').onclick = addTyped;
  $('bpi').onkeydown = e => { if (e.key === 'Enter') addTyped(); };
  $('bpscan').onclick = () => scanContinuous('組合：掃描要加入的商品', raw => draftAdd(raw, false, true)).then(renderDraft);
  const showErr = m => { feedback(false); $('berr').innerHTML = '<div class="alert err" style="margin-top:12px">' + h(m) + '</div>'; };
  const save = async allowDup => {
    document.querySelectorAll('#bitems input[data-bdraft]').forEach(el => draftSet(Number(el.dataset.bdraft), el.value, true));
    const name = $('bn').value.replace(/\s+/g, ' ').trim();
    $('berr').innerHTML = '';
    if (!name) return showErr('請輸入組合名稱');
    if (!BUN.draft.length) return showErr('請至少加入一個商品');
    if (BUN.draft.length > 20) return showErr('一個組合最多 20 種商品');
    const off = BUN.draft.filter(i => !i.active);
    if (off.length) return showErr('已停用的商品不能放在組合裡，請先刪除：' + off.map(i => i.name).join('、'));
    const body = { name, items: BUN.draft.map(i => ({ productId: i.productId, quantity: i.quantity })), active: $('ba').checked, note: $('bnote').value.trim() };
    if (edit) body.bundleId = b.bundleId;
    if (allowDup) body.allowDuplicateName = true;
    $('bsave').disabled = true; $('bsave').textContent = '儲存中…';
    const r = await api(edit ? 'bundleUpdate' : 'bundleCreate', body, { requestId: allowDup ? uid() : requestId });
    $('bsave').disabled = false; $('bsave').textContent = edit ? '儲存修改' : '建立組合並產生 QR Code';
    if (!r.ok) {
      if (r.code === 'DUPLICATE_NAME') {
        $('berr').innerHTML = '<div class="alert warn" style="margin-top:12px">' + h(r.message) + '<br><span style="font-weight:400">名稱相同容易刷錯，確定要' + (edit ? '儲存' : '建立') + '嗎？</span>' +
          '<div style="margin-top:10px"><button class="btn small" id="bdup">仍要' + (edit ? '儲存' : '建立') + '</button></div></div>';
        $('bdup').onclick = () => save(true);
        return;
      }
      return showErr(errText(r));
    }
    feedback(true);
    if (edit) toast(r.data.changed && r.data.changed.length ? '✓ 已更新：' + r.data.changed.join('、') : '沒有變更', 'ok');
    else toast('✓ 已建立組合 ' + r.data.bundleId + (r.data.qrSaved ? '，QR Code 已存到雲端硬碟' : ''), 'ok', 3500);
    if (edit) afterEdit('be', () => bundleDetail(r.data.bundleId), { d: 'b', a: r.data.bundleId });
    else { bundleDetail(r.data.bundleId); nav({ d: 'b', a: r.data.bundleId }, true); }
  };
  $('bsave').onclick = () => save(false);
  if (!edit) $('bn').focus();
}

function renderDraft() {
  const el = $('bitems'); if (!el) return;
  if (!BUN.draft.length) { el.innerHTML = '<div class="muted" style="padding:8px 0">還沒有商品：輸入商品ID／名稱，或掃商品 QR Code 加入</div>'; return; }
  el.innerHTML = BUN.draft.map((it, i) => {
    const warn = !it.active ? '<div style="color:var(--err);font-size:14px">已停用，請刪除</div>'
      : Number(it.stock) <= 0 ? '<div style="color:var(--err);font-size:14px">目前缺貨</div>'
      : Number(it.stock) < it.quantity ? '<div style="color:var(--warn);font-size:14px">庫存只剩 ' + h(it.stock) + '</div>' : '';
    return '<div class="line"><div class="row"><div class="grow"><b>' + h(it.name) + '</b><div class="muted">' + h(it.productId) + ' · 庫存 ' + h(it.stock) + ' ' + h(it.unit || '') + '</div>' + warn + '</div>' +
      '<div class="qty"><button data-act="bqty" data-arg="' + i + ':-1">−</button><input inputmode="numeric" value="' + it.quantity + '" data-bdraft="' + i + '"><button data-act="bqty" data-arg="' + i + ':1">＋</button></div>' +
      '<button class="btn small secondary" data-act="bdel" data-arg="' + i + '" style="margin:0 0 0 6px;flex:none" aria-label="刪除">✕</button></div></div>';
  }).join('');
}
function draftQty(i, d) { const it = BUN.draft[i]; if (!it) return; it.quantity = Math.max(1, Math.min(99, it.quantity + d)); renderDraft(); }
function draftSet(i, v, quiet) { const it = BUN.draft[i]; if (!it) return; const n = parseInt(v, 10); it.quantity = Math.max(1, Math.min(99, n || 1)); if (!quiet) setTimeout(renderDraft, 0); }
/** 加入商品：商品ID或 QR 直接加入（已在清單就 +1）；輸入名稱時列出符合的商品讓使用者點選 */
function draftAdd(raw, picked, fromScan) {
  const pick = $('bpick'); if (pick) pick.innerHTML = '';
  if (isBundleQr(raw)) { feedback(false); return { ok: false, msg: '組合裡不能再放組合' }; }
  if (isCustomerQr(raw)) { feedback(false); return { ok: false, msg: '這是客戶的 QR Code，請掃商品' }; }
  const id = normalize(raw);
  const p = id ? localProduct(id) : null;
  if (!p) {
    if (fromScan || picked) { feedback(false); return { ok: false, msg: '找不到商品（或商品已停用）：' + String(raw).slice(0, 40) }; }
    const q = String(raw).trim().toLowerCase();
    const hits = S.products.filter(x => String(x.name || '').toLowerCase().indexOf(q) >= 0 || String(x.productId).toLowerCase().indexOf(q) >= 0).slice(0, 8);
    if (!hits.length) { feedback(false); toast('找不到符合的商品：' + String(raw).slice(0, 40), 'err'); return { ok: false }; }
    if (pick) pick.innerHTML = '<div class="muted" style="margin-top:8px">點選要加入的商品：</div>' + hits.map(x =>
      '<button class="cust-item" data-act="bpick" data-arg="' + h(String(x.productId).toUpperCase()) + '"><div class="grow" style="flex:1;min-width:0"><b>' + h(x.name) + '</b><div class="muted">' + h(x.productId) +
      (x.spec ? ' · ' + h(x.spec) : '') + ' · 庫存 ' + h(x.stock) + '</div></div><span class="chev">＋</span></button>').join('');
    return { ok: false };
  }
  const pid = String(p.productId).toUpperCase();
  const it = BUN.draft.find(x => x.productId === pid);
  if (it) it.quantity = Math.min(99, it.quantity + 1);
  else {
    if (BUN.draft.length >= 20) { feedback(false); toast('一個組合最多 20 種商品', 'err'); return { ok: false, msg: '一個組合最多 20 種商品' }; }
    BUN.draft.push({ productId: pid, name: p.name, unit: p.unit, quantity: 1, stock: p.stock, active: true });
  }
  feedback(true); renderDraft();
  const q = (it || BUN.draft[BUN.draft.length - 1]).quantity;
  if (!fromScan) toast('✓ 已加入 ' + p.name + ' × ' + q, 'ok');
  return { ok: true, msg: p.name + ' × ' + q };
}

// ─────────────── 新增商品 ───────────────
function viewNew() {
  if (!can('新增商品')) return ppane('<div class="alert err">沒有「新增商品」權限</div>');
  const requestId = uid();
  ppane('<div class="card"><label class="f">分類 *</label><select id="cat">' + S.categories.map(c => '<option>' + h(c.name) + '</option>').join('') + '</select>' +
    '<label class="f">商品名稱 *</label><input id="name" maxlength="60">' +
    '<div class="row"><div class="grow"><label class="f">規格/容量</label><input id="spec" maxlength="30" placeholder="例如 10ml"></div>' +
    '<div class="grow"><label class="f">庫存單位 *</label><input id="unit" maxlength="10" placeholder="瓶、包、個"></div></div>' +
    '<label class="f">庫別</label><select id="wh"><option value="">（未設定）</option>' + (S.warehouses || []).map(w => '<option>' + h(w) + '</option>').join('') + '</select>' +
    '<label class="f">安全庫存</label><input id="safety" type="number" inputmode="numeric" min="0" value="0">' +
    '<label class="f">備註</label><input id="note" maxlength="200">' +
    '<button class="btn" id="okBtn">建立商品並產生 QR Code</button><div id="res"></div></div>' +
    bulkQrCard('product'));
  $('okBtn').onclick = async () => {
    const body = { category: $('cat').value, name: $('name').value.trim(), spec: $('spec').value, unit: $('unit').value.trim(),
      safetyStock: parseInt($('safety').value || '0', 10), note: $('note').value, warehouse: $('wh').value };
    if (!body.name || !body.unit) return toast('請填寫商品名稱與庫存單位', 'err');
    $('okBtn').disabled = true; $('res').innerHTML = '<div class="spinner"></div>';
    const r = await api('createProduct', body, { requestId });
    if (!r.ok) { $('okBtn').disabled = false; $('res').innerHTML = '<div class="alert err" style="margin-top:10px">' + h(errText(r)) + '</div>'; return; }
    feedback(true);
    S.products.push({ productId: r.data.productId, qrCode: r.data.qrCode, name: body.name, unit: body.unit, spec: body.spec, stock: 0, safetyStock: body.safetyStock, level: '缺貨', warehouse: body.warehouse });
    setProducts(S.products);
    showLabel(r.data.productId, r.data.qrCode, body.name, body.spec, r.data.qrSaved);
  };
}
function qrDataUrl(text, cell) {
  const q = qrcode(0, 'M'); q.addData(text); q.make();
  return q.createDataURL(cell || 8, 4);
}
function showLabel(id, code, name, spec, saved) {
  const url = qrDataUrl(code);
  ppane('<div class="alert ok">✓ 已建立商品 ' + h(id) + '<br><span style="font-weight:400">新商品庫存為 0，請用「進貨」登記數量<br>' +
    (saved ? 'QR Code 已存到雲端硬碟「商品QRCode」資料夾' : 'QR Code 稍後會自動存到雲端硬碟') + '</span></div>' +
    '<div class="card center"><div id="print-area"><div class="label-box"><img id="qrImg" src="' + url + '" alt="QR"><div class="n">' + h(name) + '</div>' +
    '<div class="c">' + h(id) + (spec ? ' · ' + h(spec) : '') + '</div></div></div>' +
    '<div class="muted" style="margin-top:8px">也可以長按圖片儲存</div>' +
    '<button class="btn" id="dlBtn">下載標籤圖片</button><button class="btn secondary" data-act="print">列印</button>' +
    '<button class="btn secondary" id="inBtn">接著進貨</button><button class="btn secondary" data-act="pdetail" data-arg="' + h(code) + '">查看商品明細</button><button class="btn secondary" data-act="ptab" data-arg="new">再新增一項</button></div>');
  $('dlBtn').onclick = () => downloadLabel(code, id, name, spec);
  $('inBtn').onclick = () => { go('purchase'); viewPurchase(id); };
}
/** 產生含 QR、品名與 ID 的標籤 PNG（約 50×30mm 比例） */
function downloadLabel(code, id, name, spec) {
  const img = new Image();
  img.onload = () => {
    const c = document.createElement('canvas'); c.width = 600; c.height = 360;
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.imageSmoothingEnabled = false; g.drawImage(img, 20, 30, 300, 300);
    g.fillStyle = '#000'; g.font = 'bold 34px sans-serif';
    wrapText(g, name, 335, 110, 250, 40);
    g.font = '30px monospace'; g.fillText(id, 335, 230);
    if (spec) { g.font = '26px sans-serif'; g.fillText(spec, 335, 275); }
    const a = document.createElement('a'); a.href = c.toDataURL('image/png'); a.download = id + '.png'; a.click();
  };
  img.src = qrDataUrl(code, 10);
}
function wrapText(g, text, x, y, maxW, lh) {
  let line = '';
  for (const ch of String(text)) {
    if (g.measureText(line + ch).width > maxW) { g.fillText(line, x, y); y += lh; line = ch; } else line += ch;
  }
  g.fillText(line, x, y);
}

// ─────────────── 啟動 ───────────────
async function boot(refresh, nextMode) {
  const r = await api('bootstrap');
  if (!r.ok) { V('<div class="alert err">' + h(errText(r)) + '</div><button class="btn" data-act="reload">重試</button>'); return; }
  S.me = r.data.me; S.categories = r.data.categories || []; S.warehouses = r.data.warehouses || [];
  loadQueue(); renderQbar();
  setProducts(r.data.products || []);
  $('who').innerHTML = h(S.me.name) + (S.me.roles.length ? '<br>' + h(S.me.roles.join('、')) : '');
  if (!S.me.active) {
    V('<div class="card center"><h2>' + (S.me.status === '待審核' ? '帳號待審核' : '帳號未啟用') + '</h2>' +
      '<div class="muted">已收到你的申請（' + h(S.me.name) + '）。請聯絡店長或管理者核准後，再按重新整理。</div>' +
      '<button class="btn" data-act="reload">重新整理</button></div>');
    return;
  }
  go(nextMode || (refresh ? S.mode : 'home'), { replace: true, keepTab: !!refresh }); // 開啟系統一律從首頁開始
  pump();
}

async function init() {
  if (window.top !== window.self) { // 防點擊劫持：不允許被其他網站用 iframe 嵌入
    document.body.textContent = '';
    const m = document.createElement('p'); m.textContent = '為了安全，請直接從 LINE 開啟本系統'; m.style.cssText = 'padding:24px;font-size:18px';
    document.body.appendChild(m);
    try { window.top.location = window.self.location.href; } catch (e) {}
    return;
  }
  fetch(CONFIG.GAS_URL).catch(() => {}); // 先喚醒 Apps Script
  try { localStorage.removeItem('spa-inv-queue-v1'); } catch (e) {} // 舊版共用佇列
  let p = new URLSearchParams(location.search);
  if (CONFIG.ALLOW_DEV && p.get('dev')) {
    S.dev = { id: p.get('dev'), name: p.get('name') || p.get('dev') };
  } else {
    if (!window.liff) { V('<div class="alert err">LIFF 載入失敗，請確認網路後重新開啟</div>'); return; }
    try { await liff.init({ liffId: CONFIG.LIFF_ID }); }
    catch (e) { V('<div class="alert err">LIFF 初始化失敗：' + h(e.message || e) + '</div>'); return; }
    if (!liff.isLoggedIn()) { liff.login({ redirectUri: location.href }); return; }
    p = new URLSearchParams(location.search); // liff.init 後網址參數（mode）才會還原
  }
  S.params = p;
  await boot(false);
}
// LINE 從背景喚回時若沿用舊頁面（bfcache），也回到首頁
window.addEventListener('pageshow', e => { if (e.persisted && S.me && S.me.active) { stopCamera(); go('home'); } });
init();
