/**
 * 芙洛雅 進銷存系統｜Google Apps Script 後端（交易核心）
 *
 * 部署：網頁應用程式，執行身分「我」，存取權「任何人」。
 * 指令碼屬性（專案設定 → 指令碼屬性）：
 *   AUTH_MODE              LINE 或 DEV。DEV 只用於還沒有 LINE 的開發測試，正式環境一定要 LINE。
 *   LINE_LOGIN_CHANNEL_ID  LINE Login channel 的 Channel ID（AUTH_MODE=LINE 時必填）
 *   DEV_ALLOWED_USERS      DEV 模式可用的測試帳號，逗號分隔，例如 dev-owner,dev-staff
 *
 * 所有請求都是 POST，body 為 JSON 字串（Content-Type: text/plain），格式：
 *   { action, requestId?, idToken? | devUserId?/devUserName?, ...參數 }
 * 回應：{ ok: true, data } 或 { ok: false, code, message, data? }
 */

// ───────────────────────────── 設定 ─────────────────────────────

const TZ = 'Asia/Taipei';
const LOCK_WAIT_MS = 10000;
const STOCKTAKE_SESSION_MINUTES = 10;
const QTY_MAX = 9999;
const COUNT_MAX = 99999;
const TOKEN_VERIFY_URL = 'https://api.line.me/oauth2/v2.1/verify';
const MAX_BODY_CHARS = 20000;        // 請求內容上限
const AUTH_FAIL_PER_MIN = 300;       // 全系統每分鐘驗證失敗上限；超過後只替已登記的員工呼叫 LINE（保護 UrlFetch 配額，又不讓攻擊者擋住員工登入）
const LINE_ISSUER = 'https://access.line.me';
const LINE_SUB_RE = /^U[0-9a-f]{32}$/;
const USER_REQ_PER_MIN = 120;        // 每位使用者每分鐘請求上限
const MAX_PENDING_USERS = 20;        // 待審核人數上限，避免被大量註冊灌爆
// 這些錯誤不寫進系統日誌（避免被惡意請求灌爆），改用計數
const BLOCKED_KEYS = ['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'toJSON'];
const NO_LOG_CODES = ['AUTH_REQUIRED', 'AUTH_EXPIRED', 'RATE_LIMITED', 'REGISTRATION_CLOSED'];

const SH = {
  PRODUCTS: '商品資料',
  CATEGORIES: '分類',
  LEDGER: '庫存異動',
  BATCHES: '盤點批次',
  SESSIONS: '盤點作業',
  COUNTS: '盤點紀錄',
  USERS: '人員權限',
  ROLES: '角色權限',
  LOGS: '系統日誌',
  REQUESTS: '請求紀錄',
  CUSTOMERS: '客戶資料',
  WAREHOUSES: '庫別',
  BUNDLES: '商品組合',
  BUNDLE_ITEMS: '商品組合明細',
};

const PRODUCT_ID_RE = /^[A-Z]{1,4}-\d{2,}$/;      // 新商品的ID格式，例：AE-01、AC-001、A-12
// 掃描／查詢用：舊資料的商品ID或QR編碼可能不是標準格式（AC-20B、JS-04P、BCU、4K、AI-60+61），只要是英數與 + - _ . 都接受
const PRODUCT_CODE_RE = /^[A-Z0-9][A-Z0-9+\-_.]{0,39}$/;
const CUSTOMER_ID_RE = /^[A-Z0-9_-]{1,30}$/;       // 例：C0001
const CUSTOMER_QR_PREFIX = 'SPA-CUS-';             // 客戶 QR 內容 = SPA-CUS- + 客戶ID
const QR_FOLDERS = { product: '商品QRCode', customer: '客戶QRCode', bundle: '組合QRCode' };
const BUNDLE_QR_PREFIX = 'SPA-SET-';               // 組合 QR 內容 = SPA-SET- + 組合ID
const BUNDLE_ID_RE = /^B\d{3,6}$/;                 // 例：B001
const BUNDLE_NAME_MAX = 60;
const BUNDLE_ITEMS_MAX = 20;                       // 一個組合最多幾種商品
const BUNDLE_ITEM_QTY_MAX = 99;                    // 組合內每種商品的數量上限
// QR 種類 → 所在工作表與 ID 欄
const QR_KINDS = {
  product: { sheet: '商品資料', key: '商品ID' },
  customer: { sheet: '客戶資料', key: '客戶ID' },
  bundle: { sheet: '商品組合', key: '組合ID' },
};
const QR_BATCH_LIMIT = 40;                         // 每次最多產生幾張 QR 圖（避免超過執行時間）
const CUSTOMER_NAME_MAX = 50;
const PHONE_RE = /^\+?\d{6,15}$/;                   // 正規化後：可有開頭 +，6～15 位數字
const CUSTOMER_LIST_MAX = 50;                      // 客戶列表一次最多回傳筆數

// 每張表程式會用到的欄位（setup() 會檢查）
const REQUIRED_HEADERS = {
  [SH.PRODUCTS]: ['商品ID', 'QR編碼', '商品名稱', '分類', '規格/容量', '庫存單位', '期初庫存', '安全庫存', '啟用狀態', '備註', '建立人', '建立時間', 'QR圖片', '庫別'],
  [SH.WAREHOUSES]: ['庫別名稱', '啟用狀態', '說明'],
  [SH.CUSTOMERS]: ['客戶ID', '客戶名稱', '電話', 'QR編碼', 'QR圖片', '啟用狀態', '建立時間', '備註', '檢查結果', '建立人', '修改人', '修改時間'],
  [SH.CATEGORIES]: ['分類名稱', '分類代碼', '最後流水號', '啟用狀態'],
  [SH.LEDGER]: ['異動ID', 'RequestID', '異動時間', '異動類型', '商品ID', '商品名稱', '掃描碼', '數量', '庫存變化', '操作人', '操作人UserID', '關聯ID/單號', '狀態', '原因/備註', '客戶編號', '組合'],
  [SH.BUNDLES]: ['組合ID', '組合名稱', 'QR編碼', '商品內容', 'QR圖片', 'QR圖檔名稱', '啟用狀態', '備註', '建立人', '建立時間', '修改人', '修改時間'],
  [SH.BUNDLE_ITEMS]: ['組合ID', '商品ID', '數量', '排序'],
  [SH.BATCHES]: ['批次ID', '批次名稱', '狀態', '建立人', '建立人UserID', '開始時間', '結案時間', '結案人', '備註'],
  [SH.SESSIONS]: ['SessionID', '批次ID', '商品ID', '商品名稱', '盤點人', '盤點人UserID', '開始時間', '到期時間', '開始時系統庫存', '狀態', '結束時間', '解除人', '解除原因'],
  [SH.COUNTS]: ['盤點紀錄ID', 'RequestID', '批次ID', 'SessionID', '商品ID', '商品名稱', '盤點次數', '系統庫存(提交時)', '實際數量', '差異(實際-系統)', '盤點人', '盤點人UserID', '提交時間', '狀態', '審核人', '審核時間', '調整異動ID', '備註'],
  [SH.USERS]: ['LINE userId', 'LINE名稱', '員工姓名', '角色', '啟用狀態', '審核狀態', '建立時間', '最後使用時間', '審核人', '備註'],
  [SH.ROLES]: ['角色名稱'],
  [SH.LOGS]: ['時間', '等級', '動作', 'RequestID', '操作人UserID', '錯誤代碼', '訊息', '執行毫秒'],
  [SH.REQUESTS]: ['RequestID', '動作', '操作人UserID', '結果', '建立時間'],
};

// 角色權限表的欄名 → 程式內的權限代碼
const PERM = {
  SALE: '銷貨',
  PURCHASE: '進貨',
  STOCKTAKE: '盤點',
  PRODUCT_CREATE: '新增商品',
  BATCH_MANAGE: '開盤點批次',
  COUNT_APPROVE: '核准盤點差異',
  STOCKTAKE_UNLOCK: '解除盤點鎖',
  REVERSE: '沖銷交易',
  USER_APPROVE: '審核員工',
  ROLE_ASSIGN: '指派角色',
  CUSTOMER_VIEW: '查詢客戶紀錄',
  CUSTOMER_MANAGE: '客戶管理',
  BUNDLE_MANAGE: '商品組合管理',
};

const TX = { PURCHASE: '進貨', SALE: '銷貨', ADJUST: '盤點調整', REVERSAL: '沖銷' };

// 動作設定：perm = 需要的權限；write = 會寫入資料（需要 RequestID 與鎖）
const ACTIONS = {
  ping:              { auth: false },
  me:                { auth: 'any' },
  bootstrap:         { auth: 'any' },
  listRecentTx:      { perm: PERM.REVERSE },
  customerHistory:   { perm: null }, // 需要「查詢客戶紀錄」或「客戶管理」，在函式內檢查
  customerLookup:    { perm: null }, // 需要「銷貨」或「查詢客戶紀錄」其中之一，在函式內檢查
  customerList:      { perm: null }, // 需要「客戶管理」或「查詢客戶紀錄」，在函式內檢查
  customerGet:       { perm: null }, // 同上
  customerCreate:    { perm: PERM.CUSTOMER_MANAGE, write: true },
  customerUpdate:    { perm: PERM.CUSTOMER_MANAGE, write: true },
  regenerateQr:      { perm: null, write: true }, // 商品需「新增商品」、客戶需「客戶管理」，在函式內檢查
  productList:       { perm: null },               // 所有已啟用的人都能查商品
  productDetail:     { perm: null },
  productUpdate:     { perm: PERM.PRODUCT_CREATE, write: true }, // 只能改商品名稱與庫別
  bundleList:        { perm: null },               // 所有已啟用的人都能查組合
  bundleDetail:      { perm: null },
  bundleCreate:      { perm: PERM.BUNDLE_MANAGE, write: true },
  bundleUpdate:      { perm: PERM.BUNDLE_MANAGE, write: true },
  bundleLookup:      { perm: PERM.SALE },          // 銷貨時掃組合 QR
  syncMissingQr:     { perm: null },               // 同上；自己處理鎖（產生圖檔時不佔用鎖）
  lookup:            { perm: null },
  stockQuery:        { perm: null },
  getTransactionStatus: { perm: null },
  sale:              { perm: PERM.SALE, write: true },
  purchase:          { perm: PERM.PURCHASE, write: true },
  reverse:           { perm: PERM.REVERSE, write: true },
  createProduct:     { perm: PERM.PRODUCT_CREATE, write: true },
  listCategories:    { perm: PERM.PRODUCT_CREATE },
  openBatch:         { perm: PERM.BATCH_MANAGE, write: true },
  closeBatch:        { perm: PERM.BATCH_MANAGE, write: true },
  stocktakeStart:    { perm: PERM.STOCKTAKE, write: true },
  stocktakeSubmit:   { perm: PERM.STOCKTAKE, write: true },
  stocktakeCancel:   { perm: PERM.STOCKTAKE, write: true },
  stocktakeUnlock:   { perm: PERM.STOCKTAKE_UNLOCK, write: true },
  approveCount:      { perm: PERM.COUNT_APPROVE, write: true },
  rejectCount:       { perm: PERM.COUNT_APPROVE, write: true },
  listPendingCounts: { perm: PERM.COUNT_APPROVE },
  approveUser:       { perm: PERM.USER_APPROVE, write: true },
  setUserRoles:      { perm: PERM.ROLE_ASSIGN, write: true },
  listPendingUsers:  { perm: PERM.USER_APPROVE },
};

// ───────────────────────────── 進入點 ─────────────────────────────

function doGet() {
  return json_({ ok: true, data: { pong: true, time: fmt_(new Date()), readMode: readMode_() } });
}

/** batch = 已啟用 Sheets 進階服務；single = 逐張讀取（較慢） */
function readMode_() {
  return typeof Sheets === 'undefined' ? 'single' : 'batch';
}

function doPost(e) {
  const started = Date.now();
  let req = {};
  let user = null;
  AFTER_LOCK_ = [];
  try {
    const body = (e && e.postData && e.postData.contents) || '{}';
    if (body.length > MAX_BODY_CHARS) throw new AppError('BAD_REQUEST', '請求內容過大');
    try {
      req = JSON.parse(body, (k, v) => (BLOCKED_KEYS.indexOf(k) >= 0 ? undefined : v));
      if (!req || typeof req !== 'object' || Array.isArray(req)) throw new Error('not object');
    } catch (err) {
      throw new AppError('BAD_REQUEST', '請求格式錯誤');
    }
    const action = String(req.action || '');
    const okName = /^[A-Za-z]{1,40}$/.test(action);
    const def = okName && Object.prototype.hasOwnProperty.call(ACTIONS, action) ? ACTIONS[action] : null;
    if (!def || !Object.prototype.hasOwnProperty.call(HANDLERS, action)) throw new AppError('BAD_REQUEST', '不支援的動作' + (okName ? '：' + action : ''));
    if (action === 'ping') return json_({ ok: true, data: { pong: true, time: fmt_(new Date()) } });

    // 身分驗證在鎖外面做（可能呼叫 LINE API）
    const identity = authenticate_(req);
    rateLimit_('u:' + identity.userId, USER_REQ_PER_MIN, '操作太頻繁，請稍後再試');
    const checkUser = (inLock) => {
      user = loadUser_(identity, inLock); // 未登記的人會被自動登記為待審核
      if (def.auth !== 'any') requireActive_(user);
      if (def.perm) requirePerm_(user, def.perm);
    };

    let result;
    if (def.write) {
      const requestId = String(req.requestId || '');
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(requestId)) throw new AppError('BAD_REQUEST', '缺少或無效的 requestId');
      // 寫入：先取得鎖，再一次批次讀取，權限檢查與交易都用這份最新資料（只讀一次）
      result = withLock_(() => {
        preload_();
        checkUser(true);
        const prev = findRequest_(requestId);
        if (prev) {
          if (prev.userId !== user.userId || prev.action !== action) {
            throw new AppError('REQUEST_ID_CONFLICT', '此 requestId 已用於其他請求');
          }
          return Object.assign({}, prev.result, { replayed: true });
        }
        const r = HANDLERS[action](req, user);
        saveRequest_(requestId, action, user.userId, r);
        return r;
      });
      runAfterLock_(result); // 例如：新增客戶後把 QR 圖存到雲端硬碟（較慢，不佔用鎖）
    } else {
      preload_(); // 唯讀：不需要鎖，一次批次讀取
      checkUser(false);
      result = HANDLERS[action](req, user);
    }
    return json_({ ok: true, data: result });
  } catch (err) {
    const code = err instanceof AppError ? err.code : 'INTERNAL_ERROR';
    const message = err instanceof AppError ? err.message : '系統錯誤';
    const level = err instanceof AppError ? 'WARN' : 'ERROR';
    try {
      if (NO_LOG_CODES.indexOf(code) < 0) log_(level, String(req.action || ''), req.requestId, user && user.userId, code,
        err instanceof AppError ? err.message : String(err && err.stack || err), Date.now() - started);
    } catch (ignore) {}
    return json_({ ok: false, code: code, message: message, data: err.data || null });
  }
}

// 寫入完成、釋放鎖之後才執行的工作（失敗不影響已完成的交易）
let AFTER_LOCK_ = [];
function runAfterLock_(result) {
  const tasks = AFTER_LOCK_; AFTER_LOCK_ = [];
  tasks.forEach(fn => {
    try { fn(result); } catch (err) {
      try { log_('WARN', 'afterLock', '', '', 'AFTER_LOCK_FAILED', String(err && err.message || err), 0); } catch (e) {}
    }
  });
}

const HANDLERS = {
  me: (req, user) => ({
    userId: user.userId,
    name: user.name,
    status: user.status,
    active: user.active,
    roles: user.roles,
    permissions: user.perms,
    activeBatch: activeBatch_(),
  }),
  bootstrap: (req, user) => bootstrap_(req, user),
  customerHistory: (req, user) => {
    requireAnyPerm_(user, [PERM.CUSTOMER_VIEW, PERM.CUSTOMER_MANAGE], '沒有查詢客戶紀錄的權限');
    return customerHistory_(req);
  },
  customerList: (req, user) => customerList_(req, user),
  customerGet: (req, user) => {
    requireAnyPerm_(user, [PERM.CUSTOMER_MANAGE, PERM.CUSTOMER_VIEW], '沒有查詢客戶的權限');
    const id = customerId_(req.customerId);
    const r = rows_(table_(SH.CUSTOMERS)).find(c => String(c['客戶ID']).trim().toUpperCase() === id);
    if (!r) throw new AppError('CUSTOMER_NOT_FOUND', '查無此客戶（' + id + '）');
    return customerView_(r, user);
  },
  customerCreate: (req, user) => customerCreate_(req, user),
  customerUpdate: (req, user) => customerUpdate_(req, user),
  regenerateQr: (req, user) => regenerateQr_(req, user),
  syncMissingQr: (req, user) => syncMissingQr_(req, user),
  productList: (req) => productList_(req),
  productDetail: (req) => productDetail_(req),
  productUpdate: (req, user) => productUpdate_(req, user),
  bundleList: (req) => bundleList_(req),
  bundleDetail: (req) => bundleDetail_(req),
  bundleCreate: (req, user) => bundleCreate_(req, user),
  bundleUpdate: (req, user) => bundleUpdate_(req, user),
  bundleLookup: (req) => bundleLookup_(req),
  customerLookup: (req, user) => {
    if (user.perms.indexOf(PERM.SALE) < 0 && user.perms.indexOf(PERM.CUSTOMER_VIEW) < 0) throw new AppError('PERMISSION_DENIED', '沒有查詢客戶的權限');
    const c = findCustomer_(customerId_(req.customerId));
    return { customerId: c.id, name: c.name };
  },
  listRecentTx: (req) => {
    const n = Math.min(100, Math.max(1, Number(req.limit) || 30));
    return rows_(table_(SH.LEDGER)).slice(-n).reverse().map(r => ({
      txId: r['異動ID'], time: fmt_(r['異動時間']), type: r['異動類型'], productId: r['商品ID'],
      name: r['商品名稱'], quantity: r['數量'], change: r['庫存變化'], by: r['操作人'],
      status: r['狀態'], note: String(r['原因/備註'] || '').replace(/^'/, ''), ref: r['關聯ID/單號'],
      bundle: String(r['組合'] || ''),
    }));
  },
  lookup: (req) => lookup_(req),
  stockQuery: (req) => stockQuery_(req),
  getTransactionStatus: (req, user) => {
    const r = findRequest_(String(req.targetRequestId || ''));
    if (!r) return { found: false };
    if (r.userId !== user.userId) throw new AppError('PERMISSION_DENIED', '無法查詢他人的請求');
    return { found: true, action: r.action, result: r.result };
  },
  sale: (req, user) => moveStock_(req, user, TX.SALE),
  purchase: (req, user) => moveStock_(req, user, TX.PURCHASE),
  reverse: (req, user) => reverse_(req, user),
  createProduct: (req, user) => createProduct_(req, user),
  listCategories: () => rows_(table_(SH.CATEGORIES)).filter(c => c['啟用狀態'] === '是')
    .map(c => ({ name: c['分類名稱'], code: c['分類代碼'] })),
  openBatch: (req, user) => openBatch_(req, user),
  closeBatch: (req, user) => closeBatch_(req, user),
  stocktakeStart: (req, user) => stocktakeStart_(req, user),
  stocktakeSubmit: (req, user) => stocktakeSubmit_(req, user),
  stocktakeCancel: (req, user) => stocktakeCancel_(req, user),
  stocktakeUnlock: (req, user) => stocktakeUnlock_(req, user),
  approveCount: (req, user) => approveCount_(req, user),
  rejectCount: (req, user) => rejectCount_(req, user),
  listPendingCounts: () => rows_(table_(SH.COUNTS)).filter(r => r['狀態'] === '待核准').map(countView_),
  approveUser: (req, user) => approveUser_(req, user),
  setUserRoles: (req, user) => setUserRoles_(req, user),
  listPendingUsers: () => rows_(table_(SH.USERS)).filter(u => u['審核狀態'] === '待審核')
    .map(u => ({ userId: u['LINE userId'], name: u['LINE名稱'], createdAt: fmt_(u['建立時間']) })),
};

// ───────────────────────────── 身分與權限 ─────────────────────────────

function authenticate_(req) {
  const props = PropertiesService.getScriptProperties();
  const mode = (props.getProperty('AUTH_MODE') || 'LINE').toUpperCase();

  // MIXED：開發期間同時接受 LINE 與 DEV（有 idToken 走 LINE，否則走 DEV）。正式環境請用 LINE。
  if (mode === 'DEV' || (mode === 'MIXED' && !req.idToken)) {
    const allowed = (props.getProperty('DEV_ALLOWED_USERS') || '').split(',').map(s => s.trim()).filter(String);
    const id = String(req.devUserId || '');
    if (!id || allowed.indexOf(id) < 0) throw new AppError('AUTH_REQUIRED', '請重新從 LINE 開啟');
    return { userId: id, name: String(req.devUserName || id).slice(0, 50) };
  }

  const token = String(req.idToken || '');
  // 格式不像 JWT 的直接拒絕，不浪費 LINE 驗證呼叫
  if (!token || token.length > 4096 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) throw new AppError('AUTH_REQUIRED', '請重新從 LINE 開啟');
  const channelId = props.getProperty('LINE_LOGIN_CHANNEL_ID');
  if (!channelId) throw new AppError('INTERNAL_ERROR', '尚未設定 LINE_LOGIN_CHANNEL_ID');

  const cache = CacheService.getScriptCache();
  const key = 'tok:' + Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, token));
  const hit = cache.get(key);
  if (hit) return JSON.parse(hit);
  if (cache.get('bad:' + key)) throw new AppError('AUTH_EXPIRED', '登入已過期，請重新從 LINE 開啟');
  // 先在本地檢查 token 內容（簽章仍交給 LINE 驗證）：發行者、對象、到期、使用者ID 格式不對的直接拒絕，不浪費 LINE 呼叫
  const claims = jwtClaims_(token);
  if (!claimsOk_(claims, channelId)) throw new AppError('AUTH_EXPIRED', '登入已過期，請重新從 LINE 開啟');
  // 驗證失敗太多次（可能是攻擊）：只替已登記的員工繼續驗證，其他人稍後再試
  const failKey = 'af:' + Math.floor(Date.now() / 60000);
  if (Number(cache.get(failKey) || 0) >= AUTH_FAIL_PER_MIN && !knownUser_(claims.sub)) throw new AppError('RATE_LIMITED', '系統忙碌中，請稍後再試');

  let res;
  try {
    res = UrlFetchApp.fetch(TOKEN_VERIFY_URL, {
      method: 'post',
      payload: { id_token: token, client_id: channelId },
      muteHttpExceptions: true,
    });
  } catch (err) {
    throw new AppError('AUTH_SERVICE_UNAVAILABLE', 'LINE 驗證服務暫時無法連線，請稍後再試');
  }
  const status = res.getResponseCode();
  if (status >= 500) throw new AppError('AUTH_SERVICE_UNAVAILABLE', 'LINE 驗證服務暫時異常，請稍後再試');
  if (status !== 200) {
    cache.put('bad:' + key, '1', 600);
    const n = Number(cache.get(failKey) || 0) + 1;
    cache.put(failKey, String(n), 120);
    if (n === AUTH_FAIL_PER_MIN) log_('WARN', 'auth', '', '', 'AUTH_FAIL_BURST', '一分鐘內驗證失敗達 ' + n + ' 次，已暫停呼叫 LINE 驗證', 0);
    throw new AppError('AUTH_EXPIRED', '登入已過期，請重新從 LINE 開啟');
  }
  let p;
  try { p = JSON.parse(res.getContentText()); } catch (e) { throw new AppError('AUTH_SERVICE_UNAVAILABLE', 'LINE 驗證服務回應異常，請稍後再試'); }
  // 縱深防禦：LINE 驗證通過後再確認一次發行者、對象、到期與使用者ID
  if (!claimsOk_(p, channelId) || p.sub !== claims.sub) {
    cache.put('bad:' + key, '1', 600);
    log_('WARN', 'auth', '', '', 'AUTH_CLAIMS_MISMATCH', 'LINE 驗證回應的內容不符（iss/aud/sub/exp）', 0);
    throw new AppError('AUTH_EXPIRED', '登入已過期，請重新從 LINE 開啟');
  }
  const identity = { userId: p.sub, name: String(p.name || '').slice(0, 50) };
  const ttl = Math.min(3600, Math.max(0, Math.floor(p.exp - Date.now() / 1000) - 30));
  if (ttl > 60) cache.put(key, JSON.stringify(identity), ttl);
  return identity;
}

/** 取出 JWT 的內容（不驗簽，只用來預先過濾；真正的簽章驗證由 LINE 處理） */
function jwtClaims_(token) {
  try {
    const part = token.split('.')[1];
    const json = Utilities.newBlob(Utilities.base64DecodeWebSafe(part + '==='.slice((part.length + 3) % 4))).getDataAsString();
    const c = JSON.parse(json);
    return c && typeof c === 'object' ? c : null;
  } catch (e) { return null; }
}
function claimsOk_(c, channelId) {
  if (!c) return false;
  const aud = Array.isArray(c.aud) ? c.aud.map(String) : [String(c.aud)];
  const exp = Number(c.exp);
  return c.iss === LINE_ISSUER && aud.indexOf(String(channelId)) >= 0 && LINE_SUB_RE.test(String(c.sub || '')) &&
    isFinite(exp) && exp > Date.now() / 1000;
}
/** 是否為已登記在「人員權限」的 LINE 使用者 */
function knownUser_(sub) {
  try { return rows_(table_(SH.USERS)).some(u => u['LINE userId'] === sub); } catch (e) { return false; }
}

/** 簡單的每分鐘計數限制（CacheService，近似值即可） */
function rateLimit_(name, limit, message) {
  const cache = CacheService.getScriptCache();
  const key = 'rl:' + name + ':' + Math.floor(Date.now() / 60000);
  const n = Number(cache.get(key) || 0) + 1;
  cache.put(key, String(n), 120);
  if (n > limit) throw new AppError('RATE_LIMITED', message);
}

function loadUser_(identity, inLock) {
  const t = table_(SH.USERS);
  let row = rows_(t).find(u => u['LINE userId'] === identity.userId);
  const now = new Date();
  if (!row) {
    const register = () => {
      const tu = table_(SH.USERS);
      const all = rows_(tu);
      if (all.some(u => u['LINE userId'] === identity.userId)) return;
      if (all.filter(u => u['審核狀態'] === '待審核').length >= MAX_PENDING_USERS) {
        throw new AppError('REGISTRATION_CLOSED', '目前待審核的申請太多，請直接聯絡店長');
      }
      append_(tu, {
        'LINE userId': identity.userId, 'LINE名稱': safe_(identity.name), '員工姓名': '',
        '角色': '', '啟用狀態': '否', '審核狀態': '待審核', '建立時間': now, '最後使用時間': now,
      });
    };
    if (inLock) register();
    else withLock_(() => { refresh_(); register(); });
    row = rows_(table_(SH.USERS)).find(u => u['LINE userId'] === identity.userId);
  } else {
    // 減少寫入：名稱變了或超過 1 小時才更新最後使用時間
    const last = row['最後使用時間'];
    const stale = !(last instanceof Date) || now - last > 3600000;
    const nameChanged = safe_(identity.name) !== row['LINE名稱'];
    if (stale || nameChanged) update_(t, row._row, { '最後使用時間': now, 'LINE名稱': safe_(identity.name) });
  }
  const roles = splitRoles_(row['角色']);
  return {
    userId: identity.userId,
    name: row['員工姓名'] || identity.name,
    roles: roles,
    perms: permsFor_(roles),
    status: row['審核狀態'],
    active: row['啟用狀態'] === '是' && row['審核狀態'] === '已核准',
  };
}

function splitRoles_(v) {
  return String(v || '').split(/[,，、]/).map(s => s.trim()).filter(String);
}

function permsFor_(roles) {
  const t = table_(SH.ROLES);
  const out = {};
  rows_(t).forEach(r => {
    if (roles.indexOf(String(r['角色名稱']).trim()) < 0) return;
    Object.keys(PERM).forEach(k => { if (r[PERM[k]] === true) out[PERM[k]] = true; });
  });
  return Object.keys(out);
}

function requireActive_(user) {
  if (user.status === '待審核') throw new AppError('EMPLOYEE_PENDING', '帳號待審核，請聯絡店長或管理者');
  if (!user.active) throw new AppError('PERMISSION_DENIED', '帳號未啟用');
}

function requirePerm_(user, perm) {
  if (user.perms.indexOf(perm) < 0) throw new AppError('PERMISSION_DENIED', '沒有「' + perm + '」權限');
}

// ───────────────────────────── 商品與庫存 ─────────────────────────────

function lookup_(req) {
  const p = productByQr_(req.qrCode);
  const lock = activeSessionFor_(p['商品ID']);
  return productView_(p, {
    stock: stockOf_(p),
    stocktakeLock: lock ? { by: lock['盤點人'], until: fmt_(lock['到期時間']) } : null,
  });
}

/**
 * LIFF 開啟時呼叫一次：身分、權限、盤點批次、所有啟用商品與目前庫存（一次算完）。
 * 待審核或未啟用的人只拿到身分資訊。
 */
function bootstrap_(req, user) {
  const me = HANDLERS.me(req, user);
  if (!user.active) return { me: me, products: [], categories: [] };
  const sums = {};
  rows_(table_(SH.LEDGER)).forEach(r => {
    const id = r['商品ID'];
    sums[id] = (sums[id] || 0) + (Number(r['庫存變化']) || 0);
  });
  const now = new Date();
  const locked = {};
  rows_(table_(SH.SESSIONS)).forEach(s => {
    if (s['狀態'] === '盤點中' && s['到期時間'] instanceof Date && s['到期時間'] >= now) locked[s['商品ID']] = s['盤點人'];
  });
  const products = rows_(table_(SH.PRODUCTS)).filter(p => p['啟用狀態'] === '是').map(p => {
    const stock = (Number(p['期初庫存']) || 0) + (sums[p['商品ID']] || 0);
    const safety = Number(p['安全庫存']) || 0;
    return productView_(p, {
      stock: stock, safetyStock: safety,
      level: stock <= 0 ? '缺貨' : stock <= safety ? '需補貨' : '正常',
      lockedBy: locked[p['商品ID']] || null,
    });
  });
  const categories = user.perms.indexOf(PERM.PRODUCT_CREATE) >= 0
    ? rows_(table_(SH.CATEGORIES)).filter(c => c['啟用狀態'] === '是' && /^[A-Z]{1,4}$/i.test(String(c['分類代碼']).trim()))
      .map(c => ({ name: c['分類名稱'], code: String(c['分類代碼']).trim().toUpperCase() }))
    : [];
  return { me: me, products: products, categories: categories, warehouses: warehouses_(), serverTime: fmt_(now) };
}

/**
 * 即時查庫存：用 qrCode（掃描）或 productId（手動輸入）查詢，停用商品也查得到。
 * 回傳目前庫存、安全庫存、補貨狀態、盤點鎖定、待核准盤點，以及最近 5 筆異動。
 */
function stockQuery_(req) {
  const p = findProduct_(req);
  const id = p['商品ID'];
  const initial = Number(p['期初庫存']) || 0;
  let sum = 0;
  const mine = [];
  rows_(table_(SH.LEDGER)).forEach(r => {
    if (r['商品ID'] !== id) return;
    sum += Number(r['庫存變化']) || 0;
    mine.push(r);
  });
  const stock = initial + sum;
  const safety = Number(p['安全庫存']) || 0;
  const lock = activeSessionFor_(id);
  const pending = rows_(table_(SH.COUNTS)).find(c => c['商品ID'] === id && c['狀態'] === '待核准');
  const recent = mine.slice(-5).reverse().map(r => ({
    time: fmt_(r['異動時間']), type: r['異動類型'], quantity: r['數量'], change: r['庫存變化'],
    by: r['操作人'], status: r['狀態'], txId: r['異動ID'], note: String(r['原因/備註'] || '').replace(/^'/, ''),
  }));
  return productView_(p, {
    active: p['啟用狀態'] === '是',
    stock: stock,
    safetyStock: safety,
    level: stock <= 0 ? '缺貨' : stock <= safety ? '需補貨' : '正常',
    suggestedReorder: Math.max(0, safety - stock),
    stocktakeLock: lock ? { by: lock['盤點人'], until: fmt_(lock['到期時間']) } : null,
    pendingCount: pending ? countView_(pending) : null,
    recent: recent,
    queriedAt: fmt_(new Date()),
  });
}

/** 客戶編號：必填，英數字與 - _，最多 30 字，統一轉大寫 */
function customerId_(v) {
  let id = String(v == null ? '' : v).trim().toUpperCase().replace(/\s+/g, '');
  if (!id) throw new AppError('CUSTOMER_REQUIRED', '請先輸入客戶編號');
  if (id.indexOf(CUSTOMER_QR_PREFIX) === 0) id = id.slice(CUSTOMER_QR_PREFIX.length); // 掃描客戶 QR
  else if (id.indexOf('SPA-') === 0) throw new AppError('WRONG_QR_TYPE', '這是商品的 QR Code，請掃描客戶的 QR Code');
  if (!CUSTOMER_ID_RE.test(id)) throw new AppError('INVALID_CUSTOMER_ID', '客戶編號只能包含英文、數字、- 或 _，最多 30 字');
  return id;
}

/** 在「客戶資料」找客戶；銷貨時必須是已建立且未停用的客戶 */
function findCustomer_(id) {
  const c = rows_(table_(SH.CUSTOMERS)).find(r => String(r['客戶ID']).trim().toUpperCase() === id);
  if (!c) throw new AppError('CUSTOMER_NOT_FOUND', '查無此客戶（' + id + '），請先在「客戶資料」建立');
  if (c['啟用狀態'] === '否') throw new AppError('CUSTOMER_DISABLED', '此客戶已停用（' + id + '）');
  return { id: id, name: String(c['客戶名稱'] || '') };
}

// ───────────────────────────── 商品管理 ─────────────────────────────

/** 啟用中的庫別（「庫別」分頁），沒有這個分頁時回傳空陣列 */
function warehouses_() {
  let t;
  try { t = table_(SH.WAREHOUSES); } catch (e) { return []; }
  return rows_(t).filter(w => w['啟用狀態'] !== '否' && String(w['庫別名稱'] || '').trim()).map(w => String(w['庫別名稱']).trim());
}
/** 檢查庫別：空白表示未設定；其他值必須是「庫別」分頁中啟用的名稱 */
function warehouse_(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  if (warehouses_().indexOf(s) < 0) throw new AppError('INVALID_INPUT', '庫別「' + s.slice(0, 20) + '」不存在或已停用，請先在「庫別」分頁設定');
  return s;
}

/** 姓名／品名 LIKE：預設「包含」；% 任意多字、_ 一個字。只把 % _ 當萬用字元，其他字元跳脫（長度已限制 50） */
function likeTester_(q) {
  const pat = String(q).replace(/\s+/g, ' ').trim().toLowerCase().replace(/%+/g, '%');
  if (!/[%_]/.test(pat)) return s => String(s || '').toLowerCase().indexOf(pat) >= 0;
  return s => likeMatch_(String(s || '').toLowerCase(), pat);
}

/** % = 任意多字、_ = 一個字；貪婪雙指標比對，最差 O(字串長 × 樣式長)，不會有回溯爆炸（ReDoS） */
function likeMatch_(str, pat) {
  let i = 0, j = 0, star = -1, mark = 0;
  while (i < str.length) {
    if (j < pat.length && (pat[j] === '_' || pat[j] === str[i])) { i++; j++; }
    else if (j < pat.length && pat[j] === '%') { star = j++; mark = i; }
    else if (star >= 0) { j = star + 1; i = ++mark; }
    else return false;
  }
  while (j < pat.length && pat[j] === '%') j++;
  return j === pat.length;
}

const PRODUCT_NAME_MAX = 60;
function productName_(v) {
  const s = String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim();
  if (!s) throw new AppError('INVALID_INPUT', '請輸入商品名稱');
  if (s.length > PRODUCT_NAME_MAX) throw new AppError('INVALID_INPUT', '商品名稱最多 ' + PRODUCT_NAME_MAX + ' 字');
  return s;
}

function stockSums_() {
  const sums = {};
  rows_(table_(SH.LEDGER)).forEach(r => { sums[r['商品ID']] = (sums[r['商品ID']] || 0) + (Number(r['庫存變化']) || 0); });
  return sums;
}

/**
 * 商品列表／搜尋：q 比對商品ID、QR編碼（包含）與商品名稱（LIKE）；可依庫別、分類、狀態篩選。
 * 依試算表順序，最多 300 筆。
 */
function productList_(req) {
  const q = String(req.q == null ? '' : req.q).trim().slice(0, 50);
  const status = ['all', 'disabled'].indexOf(req.status) >= 0 ? req.status : 'active';
  const wh = String(req.warehouse || '').trim().slice(0, 40);
  const cat = String(req.category || '').trim().slice(0, 40);
  let test = () => true;
  if (q) {
    const code = q.toUpperCase().replace(/\s+/g, '').replace(/^SPA-/, '');
    const like = likeTester_(q);
    test = p => like(p['商品名稱']) || (code && (String(p['商品ID']).toUpperCase().indexOf(code) >= 0 || String(p['QR編碼']).toUpperCase().replace(/^SPA-/, '').indexOf(code) >= 0));
  }
  const sums = stockSums_();
  const all = rows_(table_(SH.PRODUCTS)).filter(p => {
    if (!String(p['商品ID']).trim()) return false;
    const active = p['啟用狀態'] === '是';
    if (status === 'active' && !active) return false;
    if (status === 'disabled' && active) return false;
    if (wh === '(未設定)' ? String(p['庫別'] || '') : wh && String(p['庫別'] || '') !== wh) return false;
    if (cat && p['分類'] !== cat) return false;
    return test(p);
  });
  const items = all.slice(0, 300).map(p => {
    const stock = (Number(p['期初庫存']) || 0) + (sums[p['商品ID']] || 0);
    const safety = Number(p['安全庫存']) || 0;
    return productView_(p, { stock: stock, safetyStock: safety, active: p['啟用狀態'] === '是', level: stock <= 0 ? '缺貨' : stock <= safety ? '需補貨' : '正常' });
  });
  const cats = {};
  rows_(table_(SH.PRODUCTS)).forEach(p => { if (p['分類']) cats[p['分類']] = 1; });
  return { total: all.length, truncated: all.length > 300, items: items, warehouses: warehouses_(), categories: Object.keys(cats) };
}

/** 商品明細：庫存、安全庫存、最近異動（同查庫存）＋庫別、QR 存檔狀態、建立與修改紀錄 */
function productDetail_(req) {
  const d = stockQuery_(req);
  const p = findProduct_(req);
  return Object.assign(d, {
    warehouse: String(p['庫別'] || ''),
    qrFileName: String(p['QR圖檔名稱'] || ''),
    createdBy: String(p['建立人'] || ''), createdAt: fmt_(p['建立時間']),
    updatedBy: String(p['修改人'] || ''), updatedAt: fmt_(p['修改時間']),
    warehouses: warehouses_(),
  });
}

/** 修改商品：只開放「商品名稱」與「庫別」。商品ID、QR編碼、分類、庫存等不能從這裡改 */
function productUpdate_(req, user) {
  const t = table_(SH.PRODUCTS);
  const r = findProduct_(req);
  const id = String(r['商品ID']).trim().toUpperCase();
  const blocked = ['productId', 'category', 'spec', 'unit', 'safetyStock', 'stock', 'qrCodeNew', 'active'].filter(k => req[k] !== undefined && k !== 'productId');
  if (blocked.length) throw new AppError('BAD_REQUEST', '商品明細只能修改商品名稱與庫別');
  const patch = {}, changes = [];
  let newName = String(r['商品名稱'] || '');
  if (req.name !== undefined) {
    const n = productName_(req.name);
    if (n !== newName) { patch['商品名稱'] = safe_(n); changes.push('商品名稱'); newName = n; }
  }
  if (req.warehouse !== undefined) {
    const w = warehouse_(req.warehouse);
    if (w !== String(r['庫別'] || '')) { patch['庫別'] = w; changes.push('庫別'); }
  }
  if (!changes.length) return Object.assign(productView_(r), { changed: [] });
  patch['修改人'] = safe_(user.name);
  patch['修改時間'] = new Date();
  update_(t, r._row, onlyExisting_(t, patch));
  const url = String(r['QR圖片'] || '');
  if (patch['商品名稱'] && url) AFTER_LOCK_.push(() => renameQrAndRecord_('product', id, r._row, url, id + ' ' + newName));
  return Object.assign(productView_(Object.assign({}, r, patch, { '商品名稱': newName })), { changed: changes });
}

// ───────────────────────────── 客戶管理 ─────────────────────────────

function requireAnyPerm_(user, perms, message) {
  if (!perms.some(p => user.perms.indexOf(p) >= 0)) throw new AppError('PERMISSION_DENIED', message);
}

/** 姓名：去掉控制字元與多餘空白，1～50 字 */
function customerName_(v) {
  const s = String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim();
  if (!s) throw new AppError('INVALID_INPUT', '請輸入客戶姓名');
  if (s.length > CUSTOMER_NAME_MAX) throw new AppError('INVALID_INPUT', '姓名最多 ' + CUSTOMER_NAME_MAX + ' 字');
  return s;
}

/** 電話：去掉空白、-、( )、. 後檢查；可留空。例：0912-345-678 → 0912345678 */
function phone_(v, required) {
  const s = String(v == null ? '' : v).replace(/[\s\-().]/g, '');
  if (!s) { if (required) throw new AppError('INVALID_INPUT', '請輸入電話'); return ''; }
  if (!PHONE_RE.test(s)) throw new AppError('INVALID_INPUT', '電話格式不正確（6～15 位數字，可用 - 或空白分隔）');
  return s;
}
const phoneOf_ = r => String(r['電話'] == null ? '' : r['電話']).replace(/^'/, '').replace(/[\s\-().]/g, '');

/** 沒有「客戶管理」權限的人只看到遮罩後的電話（0912***678） */
function maskPhone_(p) {
  if (!p) return '';
  return p.length <= 6 ? p.slice(0, 2) + '***' : p.slice(0, 4) + '***' + p.slice(-3);
}

function customerView_(r, user) {
  const full = user.perms.indexOf(PERM.CUSTOMER_MANAGE) >= 0;
  const phone = phoneOf_(r);
  return {
    customerId: String(r['客戶ID']).trim().toUpperCase(),
    name: String(r['客戶名稱'] || ''),
    phone: full ? phone : maskPhone_(phone),
    phoneMasked: !full,
    active: r['啟用狀態'] !== '否',
    qrCode: r['QR編碼'] || CUSTOMER_QR_PREFIX + String(r['客戶ID']).trim().toUpperCase(),
    qrSaved: !!r['QR圖片'],
    problem: String(r['檢查結果'] || ''),
    createdAt: fmt_(r['建立時間']),
    updatedAt: fmt_(r['修改時間']),
    updatedBy: String(r['修改人'] || ''),
  };
}

/**
 * 客戶列表／搜尋。q：
 *   - 只有數字（可含 - 空白 +），3 碼以上 → 電話包含此數字
 *   - 其他 → 姓名 LIKE 搜尋：預設「包含」；也可用 % 代表任意多字、_ 代表一個字（例：王%美）
 *   - 客戶ID 完全相同也會列出；掃到客戶 QR（SPA-CUS-）視為客戶ID
 * status：all / active / disabled；最多回傳 50 筆，新建立的在前面
 */
function customerList_(req, user) {
  requireAnyPerm_(user, [PERM.CUSTOMER_MANAGE, PERM.CUSTOMER_VIEW], '沒有查詢客戶的權限');
  let q = String(req.q == null ? '' : req.q).trim().slice(0, 50);
  const status = ['active', 'disabled'].indexOf(req.status) >= 0 ? req.status : 'all';
  let test = () => true;
  let by = 'all';
  if (q) {
    const up = q.toUpperCase().replace(/\s+/g, '');
    const idq = up.indexOf(CUSTOMER_QR_PREFIX) === 0 ? up.slice(CUSTOMER_QR_PREFIX.length) : up;
    const digits = q.replace(/[\s\-().]/g, '');
    if (/^\+?\d{3,15}$/.test(digits)) {
      if (user.perms.indexOf(PERM.CUSTOMER_MANAGE) < 0) throw new AppError('PERMISSION_DENIED', '需要「客戶管理」權限才能用電話搜尋');
      by = 'phone';
      const d = digits.replace(/^\+/, '');
      test = r => phoneOf_(r).indexOf(d) >= 0 || String(r['客戶ID']).trim().toUpperCase() === idq;
    } else {
      by = 'name';
      const like = likeTester_(q); // 線性時間比對，不用正規表示式（防 ReDoS）
      test = r => like(r['客戶名稱']) || String(r['客戶ID']).trim().toUpperCase() === idq;
    }
  }
  const all = rows_(table_(SH.CUSTOMERS)).filter(r => {
    if (!String(r['客戶ID']).trim()) return false;
    const active = r['啟用狀態'] !== '否';
    if (status === 'active' && !active) return false;
    if (status === 'disabled' && active) return false;
    return test(r);
  });
  all.sort((a, b) => (b['建立時間'] instanceof Date ? b['建立時間'].getTime() : 0) - (a['建立時間'] instanceof Date ? a['建立時間'].getTime() : 0) || b._row - a._row);
  return { by: by, total: all.length, truncated: all.length > CUSTOMER_LIST_MAX, items: all.slice(0, CUSTOMER_LIST_MAX).map(r => customerView_(r, user)) };
}

/** 同電話的其他客戶（電話可以重複，例如家人共用，但要使用者確認） */
function samePhone_(phone, exceptId) {
  if (!phone) return null;
  return rows_(table_(SH.CUSTOMERS)).find(r => phoneOf_(r) === phone && String(r['客戶ID']).trim().toUpperCase() !== exceptId) || null;
}
function checkDupPhone_(req, phone, exceptId) {
  const dup = samePhone_(phone, exceptId);
  if (dup && req.allowDuplicatePhone !== true) {
    throw new AppError('DUPLICATE_PHONE', '這支電話已經是客戶 ' + String(dup['客戶ID']).trim().toUpperCase() + ' ' + dup['客戶名稱'] + ' 的電話',
      { customerId: String(dup['客戶ID']).trim().toUpperCase(), name: String(dup['客戶名稱'] || '') });
  }
}

/** 寫入電話前先把該格設成純文字，避免 09 開頭的 0 被吃掉 */
function textCell_(t, row, header) {
  const col = t.headers.indexOf(header);
  if (col >= 0) t.sh.getRange(row, col + 1).setNumberFormat('@');
}

function customerCreate_(req, user) {
  const name = customerName_(req.name);
  const phone = phone_(req.phone, true);
  const active = req.active !== false;
  const note = safe_(str_(req.note, 200));
  const t = table_(SH.CUSTOMERS);
  // 10 分鐘內同一人建立同姓名同電話：視為重複送出，直接回傳原本那筆
  const recent = rows_(t).find(r => String(r['客戶名稱']) === name && phoneOf_(r) === phone && r['建立人'] === user.name &&
    r['建立時間'] instanceof Date && Date.now() - r['建立時間'].getTime() < 10 * 60000);
  if (recent) return Object.assign(customerView_(recent, user), { duplicate: true });
  checkDupPhone_(req, phone, '');
  let max = 0;
  rows_(t).forEach(r => { const m = String(r['客戶ID']).trim().toUpperCase().match(/^C(\d+)$/); if (m) max = Math.max(max, Number(m[1])); });
  const id = 'C' + String(max + 1).padStart(4, '0');
  const now = new Date();
  const row = lastRowOf_(t) + 1;
  if (row > t.sh.getMaxRows()) t.sh.insertRowsAfter(t.sh.getMaxRows(), 200);
  textCell_(t, row, '電話');
  append_(t, onlyExisting_(t, {
    '客戶ID': id, '客戶名稱': safe_(name), '電話': safe_(phone), 'QR編碼': CUSTOMER_QR_PREFIX + id, 'QR圖片': '',
    '啟用狀態': active ? '是' : '否', '建立時間': now, '備註': note, '檢查結果': '', '建立人': safe_(user.name),
  }));
  AFTER_LOCK_.push(result => {
    const url = saveCustomerQr_(id, name, row);
    if (url && result) result.qrSaved = true;
  });
  return { customerId: id, name: name, phone: phone, phoneMasked: false, active: active, qrCode: CUSTOMER_QR_PREFIX + id, qrSaved: false, createdAt: fmt_(now) };
}

function customerUpdate_(req, user) {
  const id = customerId_(req.customerId);
  const t = table_(SH.CUSTOMERS);
  const r = rows_(t).find(c => String(c['客戶ID']).trim().toUpperCase() === id);
  if (!r) throw new AppError('CUSTOMER_NOT_FOUND', '查無此客戶（' + id + '）');
  const patch = {};
  const changes = [];
  let newName = String(r['客戶名稱'] || '');
  if (req.name !== undefined) {
    const n = customerName_(req.name);
    if (n !== newName) { patch['客戶名稱'] = safe_(n); changes.push('姓名'); newName = n; }
  }
  if (req.phone !== undefined) {
    const p = phone_(req.phone, true);
    if (p !== phoneOf_(r)) { checkDupPhone_(req, p, id); patch['電話'] = safe_(p); changes.push('電話'); }
  }
  if (req.active !== undefined) {
    const a = req.active === true ? '是' : req.active === false ? '否' : null;
    if (!a) throw new AppError('BAD_REQUEST', '啟用狀態格式錯誤');
    if (a !== (r['啟用狀態'] === '否' ? '否' : '是')) { patch['啟用狀態'] = a; changes.push(a === '是' ? '啟用' : '停用'); }
  }
  if (!changes.length) return Object.assign(customerView_(r, user), { changed: [] });
  patch['修改人'] = safe_(user.name);
  patch['修改時間'] = new Date();
  if (patch['電話'] !== undefined) textCell_(t, r._row, '電話');
  update_(t, r._row, onlyExisting_(t, patch));
  const url = String(r['QR圖片'] || '');
  if (patch['客戶名稱'] && url) AFTER_LOCK_.push(() => renameQrAndRecord_('customer', id, r._row, url, id + ' ' + newName));
  if (!url) AFTER_LOCK_.push(result => { if (saveCustomerQr_(id, newName, r._row) && result) result.qrSaved = true; });
  const after = Object.assign({}, r, patch, { '客戶名稱': newName });
  return Object.assign(customerView_(after, user), { changed: changes });
}

/**
 * 把 QR 存成 PNG 到「商品QRCode」或「客戶QRCode」資料夾，並把連結寫回該列。
 * overwrite=false：該列已有連結就不覆蓋（新增時用）；true：換成新檔，舊檔移到垃圾桶（重新產生時用）
 * 失敗就丟出錯誤，由呼叫端記錄；排程 syncQrCodes 之後會補。
 */
function saveQr_(kind, id, label, row, overwrite, qrText) {
  const folder = qrFolder_(kind);
  const text = qrText || (kind === 'product' ? 'SPA-' + id : kind === 'bundle' ? BUNDLE_QR_PREFIX + id : CUSTOMER_QR_PREFIX + id);
  const file = folder.createFile(qrPng_(text, safeFileName_(id + ' ' + (label || ''))));
  const url = file.getUrl();
  let old = '';
  withLock_(() => {
    const t = table_(QR_KINDS[kind].sheet);
    const iId = t.headers.indexOf(QR_KINDS[kind].key), iQr = t.headers.indexOf('QR圖片');
    // 用 ID 確認列沒有移動，才寫回
    if (String(t.sh.getRange(row, iId + 1).getValue()).trim().toUpperCase() !== id) throw new Error('資料列已移動：' + id);
    old = String(t.sh.getRange(row, iQr + 1).getValue() || '');
    if (old && !overwrite) { old = ''; return; }
    t.sh.getRange(row, iQr + 1).setValue(url);
    const iName = t.headers.indexOf('QR圖檔名稱');
    if (iName >= 0) t.sh.getRange(row, iName + 1).setValue(file.getName());
  });
  if (old && old !== url) trashOldQr_(old, folder);
  return url;
}

/** 舊的 QR 檔移到垃圾桶（只處理在 QR 資料夾裡的檔案；找不到就略過） */
function trashOldQr_(url, folder) {
  const m = String(url).match(/\/d\/([\w-]{10,})/);
  if (!m) return;
  try {
    const f = DriveApp.getFileById(m[1]);
    const ps = f.getParents();
    let inFolder = false;
    while (ps.hasNext()) if (ps.next().getId() === folder.getId()) inFolder = true;
    if (inFolder && !f.isTrashed()) f.setTrashed(true);
  } catch (e) { /* 檔案已不存在 */ }
}

function saveCustomerQr_(id, name, row) { return saveQr_('customer', id, name, row, false); }

/**
 * 重新產生 QR Code 圖檔（例如雲端硬碟的圖檔被刪掉、或標籤遺失要重印）。
 * QR 內容不變（商品 SPA-商品ID、客戶 SPA-CUS-客戶ID），已經貼出去的舊標籤照樣能掃。
 */
function regenerateQr_(req, user) {
  const kind = ['product', 'customer', 'bundle'].indexOf(req.kind) >= 0 ? req.kind : null;
  if (!kind) throw new AppError('BAD_REQUEST', 'kind 必須是 product、customer 或 bundle');
  let id, label, row, t, r, qrText;
  if (kind === 'bundle') {
    requirePerm_(user, PERM.BUNDLE_MANAGE);
    r = bundleRow_(req.id);
    id = String(r['組合ID']).trim().toUpperCase(); label = r['組合名稱'];
    t = table_(SH.BUNDLES);
    qrText = BUNDLE_QR_PREFIX + id;
    if (r['QR編碼'] !== qrText) update_(t, r._row, { 'QR編碼': qrText });
  } else if (kind === 'product') {
    requirePerm_(user, PERM.PRODUCT_CREATE);
    const raw = String(req.id == null ? '' : req.id).trim().toUpperCase().replace(/\s+/g, '');
    r = productByQr_(raw.indexOf('SPA-') === 0 ? raw : 'SPA-' + raw);
    id = String(r['商品ID']).trim().toUpperCase(); label = r['商品名稱'];
    t = table_(SH.PRODUCTS);
    // 舊資料的 QR編碼 可能和商品ID 不同（例如 SPA-A-68），以實際掃描的 QR編碼 為準；空白才補
    if (!r['QR編碼']) update_(t, r._row, { 'QR編碼': 'SPA-' + id });
    qrText = String(r['QR編碼'] || 'SPA-' + id);
  } else {
    requirePerm_(user, PERM.CUSTOMER_MANAGE);
    id = customerId_(req.id);
    t = table_(SH.CUSTOMERS);
    r = rows_(t).find(c => String(c['客戶ID']).trim().toUpperCase() === id);
    if (!r) throw new AppError('CUSTOMER_NOT_FOUND', '查無此客戶（' + id + '）');
    if (r['檢查結果']) throw new AppError('INVALID_CUSTOMER_ID', '這位客戶的資料有問題：' + r['檢查結果'] + '，請先在「客戶資料」修正');
    label = r['客戶名稱'];
    if (r['QR編碼'] !== CUSTOMER_QR_PREFIX + id) update_(t, r._row, { 'QR編碼': CUSTOMER_QR_PREFIX + id });
  }
  // 同一個項目 30 秒內只能重新產生一次，避免連按產生一堆檔案
  const cache = CacheService.getScriptCache();
  const key = 'regen:' + kind + ':' + id;
  if (cache.get(key)) throw new AppError('TOO_SOON', '剛剛已重新產生過，請稍等 30 秒再試');
  cache.put(key, '1', 30);
  row = r._row;
  AFTER_LOCK_.push(result => {
    saveQr_(kind, id, label, row, true, qrText);
    if (result) { result.qrSaved = true; result.savedAt = fmt_(new Date()); }
  });
  return { kind: kind, id: id, name: String(label || ''), qrCode: qrText || CUSTOMER_QR_PREFIX + id, qrSaved: false };
}

/**
 * 從 LINE 一鍵把「QR圖片」空白的商品（或客戶）QR 存到雲端硬碟。
 * 每次約 15 秒、最多 40 張，回傳剩餘張數，前端會自動接著呼叫直到 0。
 * 同一時間只允許一個人在跑，避免兩邊各產生一份檔案。
 */
function syncMissingQr_(req, user) {
  const kind = req.kind === 'customer' ? 'customer' : req.kind === 'bundle' ? 'bundle' : 'product';
  requirePerm_(user, kind === 'product' ? PERM.PRODUCT_CREATE : kind === 'bundle' ? PERM.BUNDLE_MANAGE : PERM.CUSTOMER_MANAGE);
  const cache = CacheService.getScriptCache();
  const key = 'qrsync:running';
  if (cache.get(key)) throw new AppError('BUSY', '有人正在產生 QR Code，請稍後再試');
  cache.put(key, user.userId, 60);
  try {
    const r = syncQrCodes({ kind: kind, budgetMs: 15000, quiet: true });
    if (r.created === 0 && r.remaining > 0) throw new AppError('QR_SAVE_FAILED', '無法存到雲端硬碟，請到「系統日誌」查看原因');
    return { kind: kind, created: r.created, remaining: r.remaining, total: r.total };
  } finally {
    cache.remove(key);
  }
}

/**
 * 試算表選單「檢查遺失的 QR 圖檔並補回」：連結指向的檔案已刪除或在垃圾桶的，清掉連結再重新產生。
 */
function checkQrFiles() {
  const started = Date.now();
  refresh_();
  const lost = [];
  [['product', SH.PRODUCTS, '商品ID'], ['customer', SH.CUSTOMERS, '客戶ID'], ['bundle', SH.BUNDLES, '組合ID']].forEach(([kind, name, key]) => {
    if (!hasSheet_(name)) return;
    rows_(table_(name)).forEach(r => {
      const url = String(r['QR圖片'] || '');
      if (!url || Date.now() - started > 3 * 60 * 1000) return;
      const m = url.match(/\/d\/([\w-]{10,})/);
      let ok = false;
      if (m) { try { ok = !DriveApp.getFileById(m[1]).isTrashed(); } catch (e) { ok = false; } }
      if (!ok) lost.push({ kind: kind, name: name, key: key, id: String(r[key]).trim().toUpperCase(), url: url });
    });
  });
  if (lost.length) {
    withLock_(() => {
      refresh_();
      lost.forEach(l => {
        const t = table_(l.name);
        const r = rows_(t).find(x => String(x[l.key]).trim().toUpperCase() === l.id);
        if (r && r['QR圖片'] === l.url) update_(t, r._row, { 'QR圖片': '' });
      });
    });
  }
  const res = syncQrCodes();
  notify_('QR 圖檔檢查：遺失 ' + lost.length + ' 張，已重新產生 ' + res.created + ' 張' + (res.remaining > 0 ? '，還有 ' + res.remaining + ' 張下次產生' : ''));
  return { lost: lost.length, created: res.created, remaining: res.remaining };
}

function renameQrFile_(url, name) {
  const m = String(url).match(/\/d\/([\w-]{10,})/);
  if (!m) return '';
  const fileName = safeFileName_(name) + '.png';
  DriveApp.getFileById(m[1]).setName(fileName);
  return fileName;
}

/** 改名後：雲端硬碟的 QR 檔一起改名，並更新「QR圖檔名稱」（用 ID 確認列沒有移動） */
function renameQrAndRecord_(kind, id, row, url, label) {
  const fileName = renameQrFile_(url, label);
  if (!fileName) return;
  withLock_(() => {
    const t = table_(QR_KINDS[kind].sheet);
    const iName = t.headers.indexOf('QR圖檔名稱'), iId = t.headers.indexOf(QR_KINDS[kind].key);
    if (iName >= 0 && String(t.sh.getRange(row, iId + 1).getValue()).trim().toUpperCase() === id) t.sh.getRange(row, iName + 1).setValue(fileName);
  });
}

/**
 * 依「QR圖片」的連結，到雲端硬碟讀出實際檔名，填到「QR圖檔名稱」欄（商品與客戶）。
 * 找不到的檔案標示「（檔案不存在）」，可再用「檢查遺失的 QR 圖檔並補回」重新產生。
 */
function fillQrFileNames() {
  const out = [];
  withLock_(() => {
    refresh_();
    [SH.PRODUCTS, SH.CUSTOMERS, SH.BUNDLES].forEach(name => {
      if (!hasSheet_(name)) return;
      const t = table_(name);
      if (t.headers.indexOf('QR圖檔名稱') < 0) return;
      let n = 0;
      rows_(t).forEach(r => {
        const m = String(r['QR圖片'] || '').match(/\/d\/([\w-]{10,})/);
        if (!m) return;
        let fileName;
        try { const f = DriveApp.getFileById(m[1]); fileName = f.isTrashed() ? '（檔案在垃圾桶）' : f.getName(); } catch (e) { fileName = '（檔案不存在）'; }
        if (r['QR圖檔名稱'] !== fileName) { update_(t, r._row, { 'QR圖檔名稱': fileName }); n++; }
      });
      out.push(name + ' ' + n + ' 筆');
    });
  });
  notify_('QR 圖檔名稱已更新：' + out.join('、'));
  return out;
}

/**
 * 客戶消費紀錄：列出此客戶買過的商品（只算「有效」的銷貨，已沖銷的不算）。
 * 每項商品：累計數量、購買次數、最後購買時間；另附最近 20 筆明細。
 */
function customerHistory_(req) {
  const cid = customerId_(req.customerId);
  const items = {};
  const lines = [];
  rows_(table_(SH.LEDGER)).forEach(r => {
    if (String(r['客戶編號']).toUpperCase() !== cid || r['異動類型'] !== TX.SALE || r['狀態'] !== '有效') return;
    const id = r['商品ID'];
    const t = r['異動時間'];
    const it = items[id] || (items[id] = { productId: id, name: r['商品名稱'], quantity: 0, times: 0, last: null });
    it.quantity += Number(r['數量']) || 0;
    it.times += 1;
    if (t instanceof Date && (!it.last || t > it.last)) it.last = t;
    lines.push({ time: t, productId: id, name: r['商品名稱'], quantity: r['數量'], by: r['操作人'], note: String(r['原因/備註'] || '').replace(/^'/, ''), bundle: String(r['組合'] || '').replace(/^'/, '') });
  });
  const products = Object.keys(items).map(k => items[k])
    .sort((a, b) => (b.last ? b.last.getTime() : 0) - (a.last ? a.last.getTime() : 0))
    .map(it => ({ productId: it.productId, name: it.name, quantity: it.quantity, times: it.times, lastPurchased: fmt_(it.last) }));
  lines.sort((a, b) => (b.time instanceof Date ? b.time.getTime() : 0) - (a.time instanceof Date ? a.time.getTime() : 0));
  const reg = rows_(table_(SH.CUSTOMERS)).find(r => String(r['客戶ID']).trim().toUpperCase() === cid);
  return {
    customerId: cid,
    name: reg ? String(reg['客戶名稱'] || '') : null,
    products: products,
    totalQuantity: products.reduce((s, p) => s + p.quantity, 0),
    visits: lines.length,
    recent: lines.slice(0, 20).map(l => Object.assign({}, l, { time: fmt_(l.time) })),
  };
}

/** 依 qrCode 或 productId 找商品；接受「SPA-AE-001」「AE-001」「ae-001」等寫法 */
function findProduct_(req) {
  let raw = String(req.qrCode || req.productId || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!raw) throw new AppError('BAD_REQUEST', '請掃描 QR Code 或輸入商品ID');
  if (raw.indexOf('SPA-') === 0) raw = raw.slice(4);
  if (raw.indexOf('CUS-') === 0) throw new AppError('WRONG_QR_TYPE', '這是客戶的 QR Code，不是商品');
  if (isBundleCode_('SPA-' + raw)) throw new AppError('WRONG_QR_TYPE', '這是商品組合的 QR Code，只能在銷貨使用');
  if (!PRODUCT_CODE_RE.test(raw)) throw new AppError('INVALID_PRODUCT_ID', '商品ID格式不正確，例如 AE-01');
  // 先比對商品ID，再比對 QR編碼（舊資料的商品ID可能是中文，例如 QR編碼 SPA-A-68）
  const list = rows_(table_(SH.PRODUCTS));
  const p = list.find(r => String(r['商品ID']).trim().toUpperCase() === raw) ||
    list.find(r => String(r['QR編碼']).trim().toUpperCase() === 'SPA-' + raw);
  if (!p) throw new AppError('PRODUCT_NOT_FOUND', '找不到商品：' + raw);
  return p;
}

function productByQr_(qr) {
  const code = String(qr || '').trim().toUpperCase();
  if (code.indexOf(CUSTOMER_QR_PREFIX) === 0) throw new AppError('WRONG_QR_TYPE', '這是客戶的 QR Code，不是商品');
  if (isBundleCode_(code)) throw new AppError('WRONG_QR_TYPE', '這是商品組合的 QR Code，只能在銷貨使用');
  if (code.indexOf('SPA-') !== 0 || !PRODUCT_CODE_RE.test(code.slice(4))) throw new AppError('INVALID_QR', '不是本系統的商品 QR Code');
  // QR編碼欄可能還沒補（人工新增的商品），所以也用「SPA-商品ID」比對
  const list = rows_(table_(SH.PRODUCTS));
  const p = list.find(r => String(r['QR編碼']).trim().toUpperCase() === code) || list.find(r => 'SPA-' + String(r['商品ID']).trim().toUpperCase() === code);
  if (!p) throw new AppError('PRODUCT_NOT_FOUND', '找不到商品：' + code);
  if (p['啟用狀態'] !== '是') throw new AppError('PRODUCT_DISABLED', '商品已停用：' + p['商品名稱']);
  return p;
}

function productById_(id) {
  const p = rows_(table_(SH.PRODUCTS)).find(r => r['商品ID'] === id);
  if (!p) throw new AppError('PRODUCT_NOT_FOUND', '找不到商品：' + id);
  return p;
}

function productView_(p, extra) {
  return Object.assign({
    productId: p['商品ID'], qrCode: p['QR編碼'], name: p['商品名稱'], category: p['分類'],
    spec: p['規格/容量'], unit: p['庫存單位'], location: p['儲位'], qrSaved: !!p['QR圖片'],
    warehouse: String(p['庫別'] || ''),
  }, extra || {});
}

/** 目前庫存 = 期初庫存 + 帳本中該商品所有庫存變化（含已沖銷與沖銷列，兩者相抵） */
function stockOf_(p) {
  const t = table_(SH.LEDGER);
  const id = p['商品ID'];
  const sum = rows_(t).reduce((s, r) => s + (r['商品ID'] === id ? Number(r['庫存變化']) || 0 : 0), 0);
  return (Number(p['期初庫存']) || 0) + sum;
}

function moveStock_(req, user, type) {
  const qty = intIn_(req.quantity, 1, QTY_MAX, '數量');
  const customerId = type === TX.SALE ? findCustomer_(customerId_(req.customerId)).id : '';
  const bundle = type === TX.SALE && req.bundleId ? bundleTag_(req.bundleId) : '';
  const p = productByQr_(req.qrCode);
  assertNotLocked_(p);
  const before = stockOf_(p);
  const change = type === TX.SALE ? -qty : qty;
  if (before + change < 0) {
    throw new AppError('INSUFFICIENT_STOCK', '庫存不足：目前 ' + before + ' ' + p['庫存單位'], { stock: before });
  }
  const txId = newId_('TX');
  append_(table_(SH.LEDGER), {
    '異動ID': txId, 'RequestID': req.requestId, '異動時間': new Date(), '異動類型': type,
    '商品ID': p['商品ID'], '商品名稱': p['商品名稱'], '掃描碼': p['QR編碼'], '數量': qty,
    '庫存變化': change, '操作人': safe_(user.name), '操作人UserID': user.userId,
    '關聯ID/單號': '', '狀態': '有效', '原因/備註': safe_(str_(req.note, 200)), '客戶編號': customerId, '組合': bundle,
  });
  return productView_(p, { txId: txId, type: type, quantity: qty, customerId: customerId, bundle: bundle, stockBefore: before, stockAfter: before + change });
}

function reverse_(req, user) {
  const t = table_(SH.LEDGER);
  const txId = String(req.txId || '');
  const orig = rows_(t).find(r => r['異動ID'] === txId);
  if (!orig) throw new AppError('TX_NOT_FOUND', '找不到交易：' + txId);
  if (orig['異動類型'] === TX.REVERSAL) throw new AppError('INVALID_STATE', '沖銷紀錄不能再沖銷');
  if (orig['狀態'] !== '有效') throw new AppError('ALREADY_REVERSED', '此交易已沖銷');
  const reason = str_(req.reason, 200);
  if (!reason) throw new AppError('BAD_REQUEST', '請填寫沖銷原因');
  // 防重複：上次已寫入沖銷列、但還沒標記原交易就中斷時，只補標記，不再寫一次
  const done = rows_(t).find(r => r['異動類型'] === TX.REVERSAL && r['關聯ID/單號'] === txId);
  if (done) {
    update_(t, orig._row, { '狀態': '已沖銷' });
    return { txId: done['異動ID'], reversedTxId: txId, recovered: true };
  }
  const p = productById_(orig['商品ID']);
  assertNotLocked_(p);
  const before = stockOf_(p);
  const change = -Number(orig['庫存變化']);
  if (before + change < 0) throw new AppError('INSUFFICIENT_STOCK', '沖銷後庫存會變成負數', { stock: before });
  const newTx = newId_('TX');
  append_(t, {
    '異動ID': newTx, 'RequestID': req.requestId, '異動時間': new Date(), '異動類型': TX.REVERSAL,
    '商品ID': orig['商品ID'], '商品名稱': orig['商品名稱'], '掃描碼': orig['掃描碼'],
    '數量': orig['數量'], '庫存變化': change, '操作人': safe_(user.name), '操作人UserID': user.userId,
    '關聯ID/單號': txId, '狀態': '有效', '原因/備註': safe_(reason), '客戶編號': orig['客戶編號'] || '',
  });
  update_(t, orig._row, { '狀態': '已沖銷' });
  return { txId: newTx, reversedTxId: txId, stockBefore: before, stockAfter: before + change };
}

function createProduct_(req, user) {
  const name = str_(req.name, 60);
  if (!name) throw new AppError('BAD_REQUEST', '請填寫商品名稱');
  const unit = str_(req.unit, 10);
  if (!unit) throw new AppError('BAD_REQUEST', '請填寫庫存單位');
  const safety = intIn_(req.safetyStock == null ? 0 : req.safetyStock, 0, COUNT_MAX, '安全庫存');
  const warehouse = warehouse_(req.warehouse);

  const ct = table_(SH.CATEGORIES);
  const cat = rows_(ct).find(c => c['分類名稱'] === req.category && c['啟用狀態'] === '是');
  if (!cat) throw new AppError('BAD_REQUEST', '分類不存在或已停用');
  const code = String(cat['分類代碼']).trim().toUpperCase();

  const pt = table_(SH.PRODUCTS);
  const products = rows_(pt);
  // 防重複：同一人 10 分鐘內建立過同分類、同名稱的商品（上次中斷或重複按），直接回傳那一筆
  const recent = products.find(p => p['商品名稱'] === safe_(name) && p['分類'] === cat['分類名稱'] && p['建立人'] === safe_(user.name)
    && p['建立時間'] instanceof Date && Date.now() - p['建立時間'].getTime() < 600000);
  if (recent) return { productId: recent['商品ID'], qrCode: recent['QR編碼'], name: recent['商品名稱'], recovered: true, note: '這個商品剛剛已建立過' };
  if (!code || !/^[A-Z]{1,4}$/.test(code)) throw new AppError('BAD_REQUEST', '「' + cat['分類名稱'] + '」沒有設定分類代碼，請先在「分類」頁籤填寫');
  // 依現有商品決定下一號：沿用該代碼目前最大的流水號與位數（至少 2 位），只增不減
  let max = Number(cat['最後流水號']) || 0, width = 2;
  products.forEach(p => {
    const m = String(p['商品ID']).toUpperCase().match(/^([A-Z]{1,4})-(\d+)$/);
    if (m && m[1] === code) { max = Math.max(max, Number(m[2])); width = Math.max(width, m[2].length); }
  });
  let seq = max, id;
  do { seq += 1; id = code + '-' + String(seq).padStart(width, '0'); } while (products.some(p => p['商品ID'] === id));
  const qr = 'SPA-' + id;

  const row = append_(pt, onlyExisting_(pt, {
    '商品ID': id, 'QR編碼': qr, '商品名稱': safe_(name), '分類': cat['分類名稱'],
    '規格/容量': safe_(str_(req.spec, 30)), '庫存單位': safe_(unit),
    '期初庫存': 0, '安全庫存': safety, '供應商': safe_(str_(req.supplier, 40)),
    '儲位': safe_(str_(req.location, 30)), '啟用狀態': '是', '備註': safe_(str_(req.note, 200)),
    '建立人': safe_(user.name), '建立時間': new Date(), '庫別': warehouse,
  }));
  update_(ct, cat._row, { '最後流水號': seq }); // 商品寫入成功後才推進流水號
  // 釋放鎖之後立刻把 QR 存到雲端硬碟「商品QRCode」資料夾；失敗就留給排程補
  AFTER_LOCK_.push(result => {
    if (saveQr_('product', id, name, row, false) && result) result.qrSaved = true;
  });
  return { productId: id, qrCode: qr, name: name, qrSaved: false, note: '新商品期初庫存為 0，請用「進貨」登記數量' };
}

// ───────────────────────────── 盤點 ─────────────────────────────

function activeBatch_() {
  const b = rows_(table_(SH.BATCHES)).find(r => r['狀態'] === '進行中');
  return b ? { batchId: b['批次ID'], name: b['批次名稱'], startedAt: fmt_(b['開始時間']) } : null;
}

function openBatch_(req, user) {
  if (activeBatch_()) throw new AppError('BATCH_ALREADY_OPEN', '已有進行中的盤點批次');
  const t = table_(SH.BATCHES);
  const day = Utilities.formatDate(new Date(), TZ, 'yyyyMMdd');
  const n = rows_(t).filter(r => String(r['批次ID']).indexOf('ST-' + day) === 0).length + 1;
  const id = 'ST-' + day + '-' + String(n).padStart(2, '0');
  append_(t, {
    '批次ID': id, '批次名稱': safe_(str_(req.name, 40) || ('盤點 ' + day)), '狀態': '進行中',
    '建立人': safe_(user.name), '建立人UserID': user.userId, '開始時間': new Date(),
  });
  return { batchId: id };
}

function closeBatch_(req, user) {
  const t = table_(SH.BATCHES);
  const b = rows_(t).find(r => r['批次ID'] === req.batchId && r['狀態'] === '進行中');
  if (!b) throw new AppError('BATCH_NOT_FOUND', '找不到進行中的批次');
  expireSessions_();
  if (rows_(table_(SH.SESSIONS)).some(s => s['批次ID'] === b['批次ID'] && s['狀態'] === '盤點中')) {
    throw new AppError('INVALID_STATE', '還有商品盤點中，無法結案');
  }
  if (rows_(table_(SH.COUNTS)).some(c => c['批次ID'] === b['批次ID'] && c['狀態'] === '待核准')) {
    throw new AppError('INVALID_STATE', '還有待核准的盤點差異，無法結案');
  }
  update_(t, b._row, { '狀態': '已結案', '結案時間': new Date(), '結案人': safe_(user.name) });
  return { batchId: b['批次ID'] };
}

/** 把逾時的盤點中 Session 標成已逾時（會改資料，只在鎖內呼叫） */
function expireSessions_() {
  const t = table_(SH.SESSIONS);
  const now = new Date();
  rows_(t).forEach(s => {
    if (s['狀態'] === '盤點中' && s['到期時間'] instanceof Date && s['到期時間'] < now) {
      update_(t, s._row, { '狀態': '已逾時', '結束時間': now });
    }
  });
}

/** 唯讀判斷：未逾時的盤點中 Session */
function activeSessionFor_(productId) {
  const now = new Date();
  return rows_(table_(SH.SESSIONS)).find(s => s['商品ID'] === productId && s['狀態'] === '盤點中'
    && s['到期時間'] instanceof Date && s['到期時間'] >= now) || null;
}

function assertNotLocked_(p) {
  const s = activeSessionFor_(p['商品ID']);
  if (s) {
    throw new AppError('STOCKTAKE_LOCKED', p['商品名稱'] + ' 正在由 ' + s['盤點人'] + ' 盤點中',
      { by: s['盤點人'], until: fmt_(s['到期時間']) });
  }
}

function stocktakeStart_(req, user) {
  const batch = activeBatch_();
  if (!batch) throw new AppError('NO_ACTIVE_BATCH', '目前沒有進行中的盤點批次');
  const p = productByQr_(req.qrCode);
  expireSessions_();

  const s = activeSessionFor_(p['商品ID']);
  if (s) {
    if (s['盤點人UserID'] === user.userId) return sessionView_(s, p); // 同一人重開畫面，沿用原 Session
    throw new AppError('STOCKTAKE_LOCKED', '此商品正在由 ' + s['盤點人'] + ' 盤點中',
      { by: s['盤點人'], startedAt: fmt_(s['開始時間']), until: fmt_(s['到期時間']) });
  }
  const counts = rows_(table_(SH.COUNTS)).filter(c => c['商品ID'] === p['商品ID']);
  const pending = counts.find(c => c['狀態'] === '待核准');
  if (pending) {
    throw new AppError('STOCKTAKE_PENDING', '此商品有待核准的盤點結果（' + pending['盤點人'] + '），核准或退回後才能再盤點',
      countView_(pending));
  }
  const done = counts.find(c => c['批次ID'] === batch.batchId && c['狀態'] === '已核准');
  if (done) {
    throw new AppError('STOCKTAKE_COMPLETED', '此商品在本批次已盤點完成（' + done['盤點人'] + '）', countView_(done));
  }

  const now = new Date();
  const row = {
    'SessionID': newId_('SS'), '批次ID': batch.batchId, '商品ID': p['商品ID'], '商品名稱': p['商品名稱'],
    '盤點人': safe_(user.name), '盤點人UserID': user.userId, '開始時間': now,
    '到期時間': new Date(now.getTime() + STOCKTAKE_SESSION_MINUTES * 60000),
    '開始時系統庫存': stockOf_(p), '狀態': '盤點中',
  };
  append_(table_(SH.SESSIONS), row);
  return sessionView_(row, p);
}

function sessionView_(s, p) {
  return productView_(p, {
    sessionId: s['SessionID'], batchId: s['批次ID'], expiresAt: fmt_(s['到期時間']),
  });
}

function stocktakeSubmit_(req, user) {
  const actual = intIn_(req.actualQuantity, 0, COUNT_MAX, '實際數量');
  const st = table_(SH.SESSIONS);
  const s = rows_(st).find(r => r['SessionID'] === req.sessionId);
  if (!s) throw new AppError('SESSION_NOT_FOUND', '找不到盤點作業');
  if (s['盤點人UserID'] !== user.userId) throw new AppError('PERMISSION_DENIED', '這不是你的盤點作業');
  // 防重複：這個 Session 已經有盤點紀錄（上次中斷或重送），補上解鎖並回傳原結果
  const existing = rows_(table_(SH.COUNTS)).find(c => c['SessionID'] === s['SessionID']);
  if (existing) {
    if (s['狀態'] === '盤點中') update_(st, s._row, { '狀態': '已提交', '結束時間': new Date() });
    return productView_(productById_(s['商品ID']), {
      countId: existing['盤點紀錄ID'], systemStock: existing['系統庫存(提交時)'], actualQuantity: existing['實際數量'],
      difference: existing['差異(實際-系統)'], attempt: existing['盤點次數'], recovered: true,
    });
  }
  if (s['狀態'] !== '盤點中') {
    throw new AppError('SESSION_INVALID', '盤點作業已' + String(s['狀態']).replace('已', '') + '，請重新掃描', { status: s['狀態'] });
  }
  if (!(s['到期時間'] instanceof Date) || s['到期時間'] < new Date()) {
    update_(st, s._row, { '狀態': '已逾時', '結束時間': new Date() });
    throw new AppError('SESSION_INVALID', '盤點作業已逾時，請重新掃描', { status: '已逾時' });
  }
  const p = productById_(s['商品ID']);
  const system = stockOf_(p);
  const ct = table_(SH.COUNTS);
  const attempt = rows_(ct).filter(c => c['批次ID'] === s['批次ID'] && c['商品ID'] === s['商品ID']).length + 1;
  const id = newId_('SC');
  const now = new Date();
  append_(ct, {
    '盤點紀錄ID': id, 'RequestID': req.requestId, '批次ID': s['批次ID'], 'SessionID': s['SessionID'],
    '商品ID': p['商品ID'], '商品名稱': p['商品名稱'], '盤點次數': attempt,
    '系統庫存(提交時)': system, '實際數量': actual, '差異(實際-系統)': actual - system,
    '盤點人': safe_(user.name), '盤點人UserID': user.userId, '提交時間': now, '狀態': '待核准',
    '備註': safe_(str_(req.note, 200)),
  });
  update_(st, s._row, { '狀態': '已提交', '結束時間': now }); // 提交後立即解鎖
  return productView_(p, { countId: id, systemStock: system, actualQuantity: actual, difference: actual - system, attempt: attempt });
}

function stocktakeCancel_(req, user) {
  const st = table_(SH.SESSIONS);
  const s = rows_(st).find(r => r['SessionID'] === req.sessionId);
  if (!s || s['盤點人UserID'] !== user.userId) throw new AppError('SESSION_NOT_FOUND', '找不到你的盤點作業');
  if (s['狀態'] !== '盤點中') return { sessionId: s['SessionID'], status: s['狀態'] };
  update_(st, s._row, { '狀態': '已取消', '結束時間': new Date(), '解除人': safe_(user.name), '解除原因': '盤點人自行取消' });
  return { sessionId: s['SessionID'], status: '已取消' };
}

function stocktakeUnlock_(req, user) {
  const reason = str_(req.reason, 200);
  if (!reason) throw new AppError('BAD_REQUEST', '請填寫解除原因');
  const st = table_(SH.SESSIONS);
  const s = rows_(st).find(r => r['狀態'] === '盤點中' &&
    (r['SessionID'] === req.sessionId || (req.productId && r['商品ID'] === req.productId)));
  if (!s) throw new AppError('SESSION_NOT_FOUND', '沒有盤點中的作業');
  update_(st, s._row, { '狀態': '已取消', '結束時間': new Date(), '解除人': safe_(user.name), '解除原因': safe_(reason) });
  return { sessionId: s['SessionID'], productId: s['商品ID'], status: '已取消' };
}

function approveCount_(req, user) {
  const ct = table_(SH.COUNTS);
  const c = rows_(ct).find(r => r['盤點紀錄ID'] === req.countId);
  if (!c) throw new AppError('COUNT_NOT_FOUND', '找不到盤點紀錄');
  if (c['狀態'] !== '待核准') throw new AppError('INVALID_STATE', '此盤點紀錄狀態為「' + c['狀態'] + '」');
  if (c['盤點人UserID'] === user.userId) throw new AppError('SELF_APPROVAL', '不能核准自己的盤點結果');

  const diff = Number(c['差異(實際-系統)']) || 0;
  let txId = '';
  // 防重複：已有這筆盤點的調整異動（上次中斷），直接沿用
  const prevAdj = rows_(table_(SH.LEDGER)).find(r => r['異動類型'] === TX.ADJUST && r['關聯ID/單號'] === c['盤點紀錄ID']);
  if (prevAdj) txId = prevAdj['異動ID'];
  else if (diff !== 0) {
    const p = productById_(c['商品ID']);
    const before = stockOf_(p);
    if (before + diff < 0) {
      throw new AppError('INSUFFICIENT_STOCK', '依差異調整後庫存會變成負數，請退回重盤', { stock: before, difference: diff });
    }
    txId = newId_('TX');
    append_(table_(SH.LEDGER), {
      '異動ID': txId, 'RequestID': req.requestId, '異動時間': new Date(), '異動類型': TX.ADJUST,
      '商品ID': p['商品ID'], '商品名稱': p['商品名稱'], '掃描碼': p['QR編碼'], '數量': Math.abs(diff),
      '庫存變化': diff, '操作人': safe_(user.name), '操作人UserID': user.userId,
      '關聯ID/單號': c['盤點紀錄ID'], '狀態': '有效', '原因/備註': '盤點差異核准（盤點人：' + c['盤點人'] + '）',
    });
  }
  update_(ct, c._row, { '狀態': '已核准', '審核人': safe_(user.name), '審核時間': new Date(), '調整異動ID': txId });
  return { countId: c['盤點紀錄ID'], difference: diff, adjustTxId: txId || null };
}

function rejectCount_(req, user) {
  const ct = table_(SH.COUNTS);
  const c = rows_(ct).find(r => r['盤點紀錄ID'] === req.countId);
  if (!c) throw new AppError('COUNT_NOT_FOUND', '找不到盤點紀錄');
  if (c['狀態'] !== '待核准') throw new AppError('INVALID_STATE', '此盤點紀錄狀態為「' + c['狀態'] + '」');
  const reason = str_(req.reason, 200);
  if (!reason) throw new AppError('BAD_REQUEST', '請填寫退回原因');
  update_(ct, c._row, { '狀態': '已退回', '審核人': safe_(user.name), '審核時間': new Date(), '備註': safe_(reason) });
  return { countId: c['盤點紀錄ID'], status: '已退回' };
}

function countView_(c) {
  return {
    countId: c['盤點紀錄ID'], batchId: c['批次ID'], productId: c['商品ID'], name: c['商品名稱'],
    attempt: c['盤點次數'], systemStock: c['系統庫存(提交時)'], actualQuantity: c['實際數量'],
    difference: c['差異(實際-系統)'], countedBy: c['盤點人'], submittedAt: fmt_(c['提交時間']), status: c['狀態'],
  };
}

// ───────────────────────────── 人員 ─────────────────────────────

function approveUser_(req, user) {
  const t = table_(SH.USERS);
  const u = rows_(t).find(r => r['LINE userId'] === req.targetUserId);
  if (!u) throw new AppError('USER_NOT_FOUND', '找不到員工');
  if (u['LINE userId'] === user.userId) throw new AppError('SELF_APPROVAL', '不能審核自己');
  if (u['審核狀態'] !== '待審核' && user.perms.indexOf(PERM.ROLE_ASSIGN) < 0) {
    throw new AppError('INVALID_STATE', '這位員工已審核過（' + u['審核狀態'] + '），要變更請由有「指派角色」權限的人處理');
  }
  const approve = req.approve !== false;
  const patch = { '審核狀態': approve ? '已核准' : '已拒絕', '啟用狀態': approve ? '是' : '否', '審核人': safe_(user.name) };
  if (req.employeeName) patch['員工姓名'] = safe_(str_(req.employeeName, 30));
  if (approve && !splitRoles_(u['角色']).length) patch['角色'] = '員工'; // 預設角色
  update_(t, u._row, patch);
  return { userId: u['LINE userId'], status: patch['審核狀態'] };
}

function setUserRoles_(req, user) {
  const t = table_(SH.USERS);
  const u = rows_(t).find(r => r['LINE userId'] === req.targetUserId);
  if (!u) throw new AppError('USER_NOT_FOUND', '找不到員工');
  const valid = rows_(table_(SH.ROLES)).map(r => String(r['角色名稱']).trim());
  const roles = (Array.isArray(req.roles) ? req.roles : []).map(String).map(s => s.trim());
  const bad = roles.filter(r => valid.indexOf(r) < 0);
  if (bad.length) throw new AppError('BAD_REQUEST', '不存在的角色：' + bad.join('、'));
  update_(t, u._row, { '角色': roles.join(', ') });
  return { userId: u['LINE userId'], roles: roles };
}

// ───────────────────────────── 冪等請求紀錄 ─────────────────────────────

function findRequest_(requestId) {
  if (!requestId) return null;
  const t = table_(SH.REQUESTS);
  const hit = t.sh.getRange('A:A').createTextFinder(requestId).matchEntireCell(true).findNext();
  if (!hit || hit.getRow() === 1) return null;
  const v = t.sh.getRange(hit.getRow(), 1, 1, 5).getValues()[0];
  return { requestId: v[0], action: v[1], userId: v[2], result: JSON.parse(v[3] || '{}') };
}

function saveRequest_(requestId, action, userId, result) {
  append_(table_(SH.REQUESTS), {
    'RequestID': requestId, '動作': action, '操作人UserID': userId,
    '結果': JSON.stringify(result), '建立時間': new Date(),
  });
}

// ───────────────────────────── 試算表工具 ─────────────────────────────

const tableCache_ = {};

// 每次請求一開始批次讀取的工作表（請求紀錄、系統日誌不在內）
const PRELOAD = [SH.PRODUCTS, SH.CATEGORIES, SH.LEDGER, SH.BATCHES, SH.SESSIONS, SH.COUNTS, SH.USERS, SH.ROLES, SH.CUSTOMERS, SH.WAREHOUSES, SH.BUNDLES, SH.BUNDLE_ITEMS];

/**
 * 用 Sheets 進階服務一次讀取多張表（一個 API 呼叫），比逐張讀快很多。
 * 若沒有啟用進階服務，就略過，之後 rows_() 會自動改用 SpreadsheetApp 逐張讀取。
 */
function preload_() {
  if (typeof Sheets === 'undefined') return;
  const ss = SpreadsheetApp.getActive();
  const have = {};
  ss.getSheets().forEach(sh => { have[sh.getName()] = 1; });
  const names = PRELOAD.filter(n => have[n]);
  const res = Sheets.Spreadsheets.Values.batchGet(ss.getId(), {
    ranges: names.map(n => "'" + n + "'"),
    valueRenderOption: 'UNFORMATTED_VALUE',
    dateTimeRenderOption: 'SERIAL_NUMBER',
  });
  (res.valueRanges || []).forEach((vr, i) => {
    const name = names[i];
    const vals = vr.values || [];
    const headers = (vals[0] || []).map(h => String(h).trim());
    const isDate = headers.map(h => /時間$/.test(h));
    const rows = [];
    let last = 1;
    for (let r = 1; r < vals.length; r++) {
      const v = vals[r] || [];
      if (v[0] === '' || v[0] == null) continue;
      last = r + 1;
      const o = { _row: r + 1 };
      headers.forEach((h, j) => {
        if (!h) return;
        let x = v[j] == null ? '' : v[j];
        if (isDate[j] && typeof x === 'number') x = serialToDate_(x);
        o[h] = x;
      });
      rows.push(o);
    }
    const sh = ss.getSheetByName(name);
    if (!sh) throw new AppError('INTERNAL_ERROR', '找不到工作表：' + name);
    tableCache_[name] = { sh: sh, name: name, headers: headers, _rows: rows, _last: last };
  });
}

/** 清掉暫存並重新批次讀取（寫入動作取得鎖之後呼叫） */
function refresh_() {
  Object.keys(tableCache_).forEach(k => delete tableCache_[k]);
  preload_();
}

/** 試算表日期序號 → Date（試算表時區固定為 Asia/Taipei，UTC+8，無日光節約） */
function serialToDate_(serial) {
  return new Date(Math.round((serial - 25569) * 86400000) - 8 * 3600000);
}

function table_(name) {
  if (tableCache_[name]) return tableCache_[name];
  const sh = SpreadsheetApp.getActive().getSheetByName(name);
  if (!sh) throw new AppError('INTERNAL_ERROR', '找不到工作表：' + name);
  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(h => String(h).trim());
  return (tableCache_[name] = { sh: sh, name: name, headers: headers });
}

/** 以 A 欄判斷最後一筆資料（避開 ARRAYFORMULA 造成 getLastRow 偏大） */
function lastRow_(sh) {
  const n = sh.getLastRow();
  if (n < 2) return 1;
  const vals = sh.getRange(2, 1, n - 1, 1).getValues();
  for (let i = vals.length - 1; i >= 0; i--) if (vals[i][0] !== '') return i + 2;
  return 1;
}

function rows_(t) {
  if (t._rows) return t._rows; // 同一次請求內重複讀取直接用暫存，寫入時會清掉
  const last = lastRowOf_(t);
  if (last < 2) return (t._rows = []);
  const vals = t.sh.getRange(2, 1, last - 1, t.headers.length).getValues();
  const out = [];
  vals.forEach((v, i) => {
    if (v[0] === '') return;
    const o = { _row: i + 2 };
    t.headers.forEach((h, j) => { if (h) o[h] = v[j]; });
    out.push(o);
  });
  return (t._rows = out);
}

function lastRowOf_(t) {
  if (t._last == null) t._last = lastRow_(t.sh);
  return t._last;
}

function append_(t, obj) {
  const row = lastRowOf_(t) + 1;
  if (row > t.sh.getMaxRows()) t.sh.insertRowsAfter(t.sh.getMaxRows(), 200);
  writeCells_(t, row, obj);
  t._last = row;
  t._rows = null;
  return row;
}

function update_(t, row, obj) {
  writeCells_(t, row, obj);
  t._rows = null;
}

/** 只寫入 obj 有的欄位，分段寫，不碰其他欄（例如商品資料的目前庫存公式） */
function writeCells_(t, row, obj) {
  Object.keys(obj).forEach(k => {
    if (t.headers.indexOf(k) < 0) throw new AppError('INTERNAL_ERROR', t.name + ' 缺少欄位：' + k);
  });
  let start = -1;
  let buf = [];
  const flush = () => {
    if (start >= 0) t.sh.getRange(row, start + 1, 1, buf.length).setValues([buf]);
    start = -1; buf = [];
  };
  t.headers.forEach((h, j) => {
    if (h && Object.prototype.hasOwnProperty.call(obj, h)) {
      if (start < 0) start = j;
      buf.push(obj[h] == null ? '' : safe_(obj[h])); // 所有寫入都經過防公式注入
    } else {
      flush();
    }
  });
  flush();
}

/** 只保留工作表實際存在的欄位（例如已刪除的「供應商」「儲位」就略過） */
function onlyExisting_(t, obj) {
  const out = {};
  Object.keys(obj).forEach(k => { if (t.headers.indexOf(k) >= 0) out[k] = obj[k]; });
  return out;
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) throw new AppError('SYSTEM_BUSY', '系統忙碌中，請稍後再試');
  try {
    const r = fn();
    SpreadsheetApp.flush();
    return r;
  } finally {
    lock.releaseLock();
  }
}

// ───────────────────────────── 小工具 ─────────────────────────────

function AppError(code, message, data) {
  this.code = code;
  this.message = message;
  this.data = data || null;
}
AppError.prototype = Object.create(Error.prototype);

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function fmt_(d) {
  return d instanceof Date ? Utilities.formatDate(d, TZ, 'yyyy-MM-dd HH:mm:ss') : (d || '');
}

function newId_(prefix) {
  return prefix + '-' + Utilities.formatDate(new Date(), TZ, 'yyyyMMdd-HHmmss') + '-' +
    Utilities.getUuid().replace(/-/g, '').slice(0, 4).toUpperCase();
}

function intIn_(v, min, max, label) {
  const ok = (typeof v === 'number') || (typeof v === 'string' && /^\s*-?\d+\s*$/.test(v));
  const n = ok ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new AppError('INVALID_QUANTITY', label + '必須是 ' + min + '～' + max + ' 的整數');
  }
  return n;
}

function str_(v, maxLen) {
  return v == null ? '' : String(v).trim().slice(0, maxLen);
}

/** 防公式注入：使用者輸入的文字若以 = + - @ 開頭，前面加 ' 存成純文字 */
function safe_(v) {
  return typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? "'" + v : v;
}

function log_(level, action, requestId, userId, code, message, ms) {
  if (level === 'INFO') return; // 只記警告與錯誤；寫入動作已有「請求紀錄」可查
  const t = table_(SH.LOGS);
  const rec = {
    '時間': new Date(), '等級': level, '動作': action || '', 'RequestID': requestId || '',
    '操作人UserID': userId || '', '錯誤代碼': code || '', '訊息': safe_(String(message || '').slice(0, 500)), '執行毫秒': ms,
  };
  t.sh.appendRow(t.headers.map(h => (h in rec ? rec[h] : ''))); // appendRow 本身是原子操作，不需要鎖
}

// ───────────────────────────── QR Code 圖檔（存到雲端硬碟） ─────────────────────────────
//
// 圖檔用專案內的 qrcode.gs（qrcode-generator，MIT 授權）在伺服器端產生，不送到任何外部 QR 服務。
// 存放位置：試算表所在的資料夾底下「商品QRCode」「客戶QRCode」兩個資料夾。
// 執行方式：試算表選單「進銷存 → 產生缺少的 QR Code」，或安裝每 10 分鐘自動執行的排程。

function onOpen() {
  SpreadsheetApp.getUi().createMenu('進銷存')
    .addItem('產生缺少的 QR Code', 'syncQrCodes')
    .addItem('檢查遺失的 QR 圖檔並補回', 'checkQrFiles')
    .addItem('更新 QR 圖檔名稱', 'fillQrFileNames')
    .addItem('安裝自動產生 QR（每 10 分鐘）', 'installQrTrigger')
    .addItem('移除自動產生 QR', 'removeQrTrigger')
    .addToUi();
}

function installQrTrigger() {
  removeQrTrigger();
  ScriptApp.newTrigger('syncQrCodes').timeBased().everyMinutes(10).create();
  notify_('已安裝：每 10 分鐘自動檢查並產生缺少的 QR Code');
}

function removeQrTrigger() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'syncQrCodes').forEach(t => ScriptApp.deleteTrigger(t));
}

function notify_(msg) {
  try { SpreadsheetApp.getActive().toast(msg, '進銷存', 8); } catch (e) {}
  Logger.log(msg);
}

/**
 * 1) 補齊資料：商品沒有 QR編碼的補上 SPA-商品ID；客戶沒有客戶ID的自動編號（C0001…）、補上 QR編碼並檢查重複
 * 2) 為「QR圖片」還是空白的商品與客戶產生 PNG，存到雲端硬碟，並把檔案連結寫回試算表
 */
function syncQrCodes(opts) {
  opts = opts && typeof opts === 'object' && !opts.triggerUid && !opts.authMode ? opts : {}; // 排程呼叫時會傳入事件物件
  const onlyKind = ['product', 'customer', 'bundle'].indexOf(opts.kind) >= 0 ? opts.kind : null;
  const budgetMs = opts.budgetMs || 4 * 60 * 1000;
  const started = Date.now();
  // 第 1 步：在鎖內補齊編號（很快）
  withLock_(() => { refresh_(); fillProductCodes_(); fillCustomerCodes_(); fillBundleCodes_(); });

  // 第 2 步：產生圖檔（較慢，不佔用鎖，避免卡住 LINE 上的操作）
  refresh_();
  const jobs = [];
  // 商品：以「QR編碼」為準（就是實際被掃描的內容）。商品ID 不是標準格式（例如 AC-20B、4k、中文）的舊資料也一樣產生
  const seenQr = {};
  if (!onlyKind || onlyKind === 'product') rows_(table_(SH.PRODUCTS)).forEach(p => {
    const id = String(p['商品ID']).trim().toUpperCase();
    const code = String(p['QR編碼'] || '').trim();
    if (!id || p['QR圖片'] || !/^SPA-[\x21-\x7e]{1,40}$/.test(code) || code.indexOf(CUSTOMER_QR_PREFIX) === 0 || seenQr[code]) return;
    seenQr[code] = 1;
    jobs.push({ kind: 'product', id: id, text: code, label: p['商品名稱'] });
  });
  if (!onlyKind || onlyKind === 'bundle') bundleRows_(true).forEach(b => {
    const id = String(b['組合ID']).trim().toUpperCase();
    if (!b['QR圖片'] && BUNDLE_ID_RE.test(id) && b['QR編碼'] === BUNDLE_QR_PREFIX + id) jobs.push({ kind: 'bundle', id: id, text: b['QR編碼'], label: b['組合名稱'] });
  });
  if (!onlyKind || onlyKind === 'customer') rows_(table_(SH.CUSTOMERS)).forEach(c => {
    const id = String(c['客戶ID']).trim().toUpperCase();
    if (!c['QR圖片'] && CUSTOMER_ID_RE.test(id) && c['QR編碼'] === CUSTOMER_QR_PREFIX + id && !c['檢查結果']) {
      jobs.push({ kind: 'customer', id: id, text: c['QR編碼'], label: c['客戶名稱'] });
    }
  });
  const done = [];
  const folders = {};
  for (const j of jobs.slice(0, QR_BATCH_LIMIT)) {
    if (Date.now() - started > budgetMs) break; // 預留時間：排程 4 分鐘（上限 6 分鐘）；從 LINE 呼叫約 15 秒
    try {
      const folder = folders[j.kind] || (folders[j.kind] = qrFolder_(j.kind));
      const file = folder.createFile(qrPng_(j.text, safeFileName_(j.id + ' ' + (j.label || ''))));
      done.push({ kind: j.kind, id: j.id, url: file.getUrl(), name: file.getName() });
    } catch (err) {
      log_('ERROR', 'syncQrCodes', '', '', 'QR_FILE_FAILED', j.kind + ' ' + j.id + '：' + (err && err.message), 0);
    }
  }

  // 第 3 步：在鎖內把連結寫回（用 ID 重新找列，避免期間有人新增資料造成錯位）
  if (done.length) {
    withLock_(() => {
      refresh_();
      done.forEach(d => {
        const t = table_(QR_KINDS[d.kind].sheet);
        const key = QR_KINDS[d.kind].key;
        const r = rows_(t).find(x => String(x[key]).trim().toUpperCase() === d.id);
        if (r && !r['QR圖片']) update_(t, r._row, onlyExisting_(t, { 'QR圖片': d.url, 'QR圖檔名稱': d.name }));
      });
    });
  }
  const left = jobs.length - done.length;
  if (opts.quiet) return { created: done.length, remaining: left, total: jobs.length };
  notify_('QR Code：本次產生 ' + done.length + ' 張' + (left > 0 ? '，還有 ' + left + ' 張會在下次產生' : '，全部完成'));
  return { created: done.length, remaining: left };
}

/** 商品：有商品ID但 QR編碼空白或不一致時，補成 SPA-商品ID */
function fillProductCodes_() {
  const t = table_(SH.PRODUCTS);
  rows_(t).forEach(p => {
    const id = String(p['商品ID']).trim().toUpperCase();
    if (PRODUCT_ID_RE.test(id) && !p['QR編碼']) update_(t, p._row, { 'QR編碼': 'SPA-' + id });
  });
}

/** 客戶：自動編號、補 QR編碼、檢查格式與重複（問題寫在「檢查結果」，有問題的不產生 QR） */
function fillCustomerCodes_() {
  const t = table_(SH.CUSTOMERS);
  const rows = rows_t_(t);
  let max = 0;
  rows.forEach(r => { const m = String(r['客戶ID']).trim().toUpperCase().match(/^C(\d+)$/); if (m) max = Math.max(max, Number(m[1])); });
  const seen = {};
  rows.forEach(r => { const id = String(r['客戶ID']).trim().toUpperCase(); if (id) seen[id] = (seen[id] || 0) + 1; });
  rows.forEach(r => {
    let id = String(r['客戶ID']).trim().toUpperCase();
    const patch = {};
    if (!id) {
      if (!String(r['客戶名稱']).trim()) return;            // 空白列
      max += 1; id = 'C' + String(max).padStart(4, '0');
      patch['客戶ID'] = id; seen[id] = 1;
    } else if (id !== r['客戶ID']) {
      patch['客戶ID'] = id;                                   // 統一大寫、去空白
    }
    let problem = '';
    if (!CUSTOMER_ID_RE.test(id)) problem = '客戶ID格式錯誤（只能英數字、- 或 _）';
    else if (seen[id] > 1) problem = '客戶ID重複';
    if (problem !== String(r['檢查結果'] || '')) patch['檢查結果'] = problem;
    if (!problem && r['QR編碼'] !== CUSTOMER_QR_PREFIX + id) { patch['QR編碼'] = CUSTOMER_QR_PREFIX + id; patch['QR圖片'] = ''; }
    if (!r['建立時間']) patch['建立時間'] = new Date();
    if (Object.keys(patch).length) update_(t, r._row, patch);
  });
}

/** 客戶資料是人工輸入的，客戶ID可能空白：以「客戶ID 或 客戶名稱」任一有值判斷資料列 */
function rows_t_(t) {
  const n = t.sh.getLastRow();
  if (n < 2) return [];
  const vals = t.sh.getRange(2, 1, n - 1, t.headers.length).getValues();
  const iId = t.headers.indexOf('客戶ID'), iName = t.headers.indexOf('客戶名稱');
  const out = [];
  vals.forEach((v, i) => {
    if (String(v[iId]).trim() === '' && String(v[iName]).trim() === '') return;
    const o = { _row: i + 2 };
    t.headers.forEach((h, j) => { if (h) o[h] = v[j]; });
    out.push(o);
  });
  return out;
}

/** 取得（或建立）QR 資料夾：試算表所在資料夾底下的「商品QRCode」「客戶QRCode」 */
function qrFolder_(kind) {
  const props = PropertiesService.getScriptProperties();
  const key = 'QR_FOLDER_' + kind.toUpperCase();
  const saved = props.getProperty(key);
  if (saved) { try { const f = DriveApp.getFolderById(saved); if (!f.isTrashed()) return f; } catch (e) {} }
  const parents = DriveApp.getFileById(SpreadsheetApp.getActive().getId()).getParents();
  const parent = parents.hasNext() ? parents.next() : DriveApp.getRootFolder();
  const name = QR_FOLDERS[kind];
  const found = parent.getFoldersByName(name);
  const folder = found.hasNext() ? found.next() : parent.createFolder(name);
  props.setProperty(key, folder.getId());
  return folder;
}

/** 用專案內的 qrcode-generator 產生 QR，輸出 PNG（失敗時退回 GIF） */
function qrPng_(text, fileName) {
  const q = qrcode(0, 'M');
  q.addData(text);
  q.make();
  const dataUrl = q.createDataURL(12, 4); // 每格 12px、留白 4 格，列印也清楚
  const gif = Utilities.newBlob(Utilities.base64Decode(dataUrl.split(',')[1]), 'image/gif', fileName + '.gif');
  try { return gif.getAs('image/png').setName(fileName + '.png'); } catch (e) { return gif; }
}

/** 檔名只留安全字元（中英文、數字、空白、- _ .） */
function safeFileName_(s) {
  return String(s).replace(/[\\/:*?"<>|#%&{}$!'@+`=\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'qrcode';
}


// ───────────────────────────── 商品組合 ─────────────────────────────
// 「商品組合」一列一個組合；「商品組合明細」一列一個商品（組合ID、商品ID、數量、排序）。
// 組合沒有價格：銷貨時掃組合 QR，把裡面的商品依數量帶入本次銷貨，送出時仍是每個商品各一筆銷貨，並在「組合」欄記錄來源。

function hasSheet_(name) {
  if (tableCache_[name]) return true;
  return !!SpreadsheetApp.getActive().getSheetByName(name);
}
function isBundleCode_(code) {
  const c = String(code || '').trim().toUpperCase();
  return c.indexOf(BUNDLE_QR_PREFIX) === 0 && BUNDLE_ID_RE.test(c.slice(BUNDLE_QR_PREFIX.length));
}
/** 接受 B001 或 SPA-SET-B001 */
function bundleId_(v) {
  let s = String(v == null ? '' : v).trim().toUpperCase().replace(/\s+/g, '');
  if (s.indexOf(BUNDLE_QR_PREFIX) === 0) s = s.slice(BUNDLE_QR_PREFIX.length);
  if (!BUNDLE_ID_RE.test(s)) throw new AppError('INVALID_BUNDLE', '不是本系統的商品組合 QR Code');
  return s;
}
function bundleRows_(quiet) {
  if (!hasSheet_(SH.BUNDLES)) {
    if (quiet) return [];
    throw new AppError('SETUP_REQUIRED', '尚未建立「商品組合」工作表，請在 Apps Script 執行一次 setup');
  }
  return rows_(table_(SH.BUNDLES)).filter(r => String(r['組合ID']).trim());
}
function bundleRow_(v) {
  const id = bundleId_(v);
  const r = bundleRows_().find(b => String(b['組合ID']).trim().toUpperCase() === id);
  if (!r) throw new AppError('BUNDLE_NOT_FOUND', '找不到商品組合：' + id);
  return r;
}
/** 組合ID → [{ productId, quantity, order, _row }]（依排序） */
function bundleItemsMap_() {
  const m = {};
  if (!hasSheet_(SH.BUNDLE_ITEMS)) return m;
  rows_(table_(SH.BUNDLE_ITEMS)).forEach(r => {
    const id = String(r['組合ID']).trim().toUpperCase();
    const pid = String(r['商品ID']).trim();
    if (!id || !pid) return;
    (m[id] || (m[id] = [])).push({ productId: pid, quantity: Number(r['數量']) || 0, order: Number(r['排序']) || 0, _row: r._row });
  });
  Object.keys(m).forEach(k => m[k].sort((a, b) => a.order - b.order));
  return m;
}
/** 共用資料：商品對照、庫存、盤點鎖 */
function bundleCtx_() {
  const prod = {};
  rows_(table_(SH.PRODUCTS)).forEach(p => { const id = String(p['商品ID']).trim(); if (id) prod[id.toUpperCase()] = p; });
  const now = new Date();
  const locked = {};
  rows_(table_(SH.SESSIONS)).forEach(s => {
    if (s['狀態'] === '盤點中' && s['到期時間'] instanceof Date && s['到期時間'] >= now) locked[s['商品ID']] = s['盤點人'];
  });
  return { prod: prod, sums: stockSums_(), locked: locked, items: bundleItemsMap_() };
}
function bundleItemView_(it, ctx) {
  const p = ctx.prod[String(it.productId).toUpperCase()];
  if (!p) return { productId: it.productId, name: '（找不到商品）', unit: '', quantity: it.quantity, stock: 0, active: false, missing: true, qrCode: '' };
  const stock = (Number(p['期初庫存']) || 0) + (ctx.sums[p['商品ID']] || 0);
  return {
    productId: p['商品ID'], qrCode: String(p['QR編碼'] || ''), name: p['商品名稱'], unit: p['庫存單位'], spec: p['規格/容量'],
    quantity: it.quantity, stock: stock, active: p['啟用狀態'] === '是', lockedBy: ctx.locked[p['商品ID']] || null,
  };
}
function bundleView_(r, ctx, full) {
  const id = String(r['組合ID']).trim().toUpperCase();
  const items = (ctx.items[id] || []).map(it => bundleItemView_(it, ctx));
  const problems = items.filter(i => i.missing || !i.active).length;
  const short = items.filter(i => !i.missing && i.active && i.stock < i.quantity).length;
  const v = {
    bundleId: id, name: String(r['組合名稱'] || ''), qrCode: BUNDLE_QR_PREFIX + id, active: r['啟用狀態'] !== '否',
    itemCount: items.length, summary: items.map(i => i.name + '×' + i.quantity).join('、'),
    problems: problems, short: short, qrSaved: !!r['QR圖片'],
  };
  if (full) Object.assign(v, {
    items: items, note: String(r['備註'] || '').replace(/^'/, ''), qrFileName: String(r['QR圖檔名稱'] || ''),
    createdBy: String(r['建立人'] || ''), createdAt: fmt_(r['建立時間']),
    updatedBy: String(r['修改人'] || ''), updatedAt: fmt_(r['修改時間']),
  });
  return v;
}

function bundleList_(req) {
  const q = String(req.q == null ? '' : req.q).trim().slice(0, 50);
  const status = ['all', 'disabled'].indexOf(req.status) >= 0 ? req.status : 'active';
  const ctx = bundleCtx_();
  let test = () => true;
  if (q) {
    const code = q.toUpperCase().replace(/\s+/g, '').replace(/^SPA-SET-/, '');
    const like = likeTester_(q);
    test = r => {
      const id = String(r['組合ID']).trim().toUpperCase();
      if (like(r['組合名稱']) || id.indexOf(code) >= 0) return true;
      return (ctx.items[id] || []).some(it => {
        const p = ctx.prod[String(it.productId).toUpperCase()];
        return String(it.productId).toUpperCase().indexOf(code) >= 0 || (p && like(p['商品名稱']));
      });
    };
  }
  const all = bundleRows_(true).filter(r => {
    const active = r['啟用狀態'] !== '否';
    if (status === 'active' && !active) return false;
    if (status === 'disabled' && active) return false;
    return test(r);
  });
  all.sort((a, b) => String(a['組合ID']).localeCompare(String(b['組合ID'])));
  return { total: all.length, truncated: all.length > 200, items: all.slice(0, 200).map(r => bundleView_(r, ctx, false)) };
}

function bundleDetail_(req) {
  const r = bundleRow_(req.bundleId || req.qrCode);
  return bundleView_(r, bundleCtx_(), true);
}

/** 銷貨掃組合 QR：回傳組合內商品與即時庫存；停用的組合不能用 */
function bundleLookup_(req) {
  const r = bundleRow_(req.qrCode || req.bundleId);
  if (r['啟用狀態'] === '否') throw new AppError('BUNDLE_DISABLED', '商品組合已停用：' + r['組合名稱']);
  const v = bundleView_(r, bundleCtx_(), true);
  if (!v.items.length) throw new AppError('BUNDLE_EMPTY', '這個組合沒有商品：' + v.name);
  return v;
}

/** 銷貨紀錄的「組合」欄：B001 組合名稱（停用的組合也記錄，因為可能是停用前掃的） */
function bundleTag_(v) {
  const r = bundleRow_(v);
  return String(r['組合ID']).trim().toUpperCase() + ' ' + String(r['組合名稱'] || '').replace(/^'/, '');
}

function bundleName_(v) {
  const s = String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim();
  if (!s) throw new AppError('INVALID_INPUT', '請輸入組合名稱');
  if (s.length > BUNDLE_NAME_MAX) throw new AppError('INVALID_INPUT', '組合名稱最多 ' + BUNDLE_NAME_MAX + ' 字');
  return s;
}

/** 檢查組合內容：1～20 種商品、不可重複、商品須存在且啟用、數量 1～99 */
function bundleItems_(raw) {
  if (!Array.isArray(raw) || !raw.length) throw new AppError('INVALID_INPUT', '請至少加入一個商品');
  if (raw.length > BUNDLE_ITEMS_MAX) throw new AppError('INVALID_INPUT', '一個組合最多 ' + BUNDLE_ITEMS_MAX + ' 種商品');
  const seen = {};
  return raw.map(it => {
    if (!it || typeof it !== 'object') throw new AppError('INVALID_INPUT', '商品資料格式錯誤');
    const p = findProduct_({ productId: it.productId });
    const id = String(p['商品ID']).trim();
    if (p['啟用狀態'] !== '是') throw new AppError('PRODUCT_DISABLED', '商品已停用，不能加入組合：' + p['商品名稱']);
    if (seen[id.toUpperCase()]) throw new AppError('INVALID_INPUT', '商品重複：' + p['商品名稱'] + '（請改數量）');
    seen[id.toUpperCase()] = 1;
    const qty = intIn_(it.quantity, 1, BUNDLE_ITEM_QTY_MAX, p['商品名稱'] + ' 的數量');
    return { productId: id, name: String(p['商品名稱']), quantity: qty };
  });
}
function bundleSummary_(items) { return items.map(i => i.productId + ' ' + i.name + '×' + i.quantity).join('、').slice(0, 1000); }

function checkDupBundleName_(req, name, exceptId) {
  const dup = bundleRows_().find(r => String(r['組合名稱'] || '').replace(/^'/, '').toLowerCase() === name.toLowerCase() &&
    String(r['組合ID']).trim().toUpperCase() !== exceptId);
  if (dup && req.allowDuplicateName !== true) {
    throw new AppError('DUPLICATE_NAME', '已經有同名的組合：' + String(dup['組合ID']).trim().toUpperCase() + ' ' + dup['組合名稱'],
      { bundleId: String(dup['組合ID']).trim().toUpperCase() });
  }
}

/** 寫入組合明細：沿用原本的列，不夠就新增，多的清空 */
function writeBundleItems_(id, items, oldRows) {
  const t = table_(SH.BUNDLE_ITEMS);
  const rows = (oldRows || []).map(o => o._row).sort((a, b) => a - b);
  if (items.length > rows.length) { // 先用之前清空的列，避免明細表一直變長
    const last = lastRowOf_(t);
    if (last >= 2) {
      const ids = t.sh.getRange(2, 1, last - 1, 2).getValues();
      for (let i = 0; i < ids.length && rows.length < items.length; i++) {
        if (String(ids[i][0]).trim() === '' && String(ids[i][1]).trim() === '' && rows.indexOf(i + 2) < 0) rows.push(i + 2);
      }
    }
  }
  items.forEach((it, i) => {
    const obj = { '組合ID': id, '商品ID': it.productId, '數量': it.quantity, '排序': i + 1 };
    if (i < rows.length) update_(t, rows[i], obj); else append_(t, obj);
  });
  for (let i = items.length; i < rows.length; i++) update_(t, rows[i], { '組合ID': '', '商品ID': '', '數量': '', '排序': '' });
}

function bundleCreate_(req, user) {
  const name = bundleName_(req.name);
  const items = bundleItems_(req.items);
  const active = req.active !== false;
  const note = str_(req.note, 200);
  checkDupBundleName_(req, name, '');
  const t = table_(SH.BUNDLES);
  table_(SH.BUNDLE_ITEMS); // 確認工作表存在
  let max = 0;
  bundleRows_().forEach(r => { const m = String(r['組合ID']).trim().toUpperCase().match(/^B(\d+)$/); if (m) max = Math.max(max, Number(m[1])); });
  const id = 'B' + String(max + 1).padStart(3, '0');
  const now = new Date();
  const row = append_(t, {
    '組合ID': id, '組合名稱': name, 'QR編碼': BUNDLE_QR_PREFIX + id, '商品內容': bundleSummary_(items),
    'QR圖片': '', 'QR圖檔名稱': '', '啟用狀態': active ? '是' : '否', '備註': note,
    '建立人': user.name, '建立時間': now,
  });
  writeBundleItems_(id, items, []);
  AFTER_LOCK_.push(result => {
    const url = saveQr_('bundle', id, name, row, false);
    if (url && result) result.qrSaved = true;
  });
  return { bundleId: id, name: name, qrCode: BUNDLE_QR_PREFIX + id, active: active, itemCount: items.length, qrSaved: false, createdAt: fmt_(now) };
}

function bundleUpdate_(req, user) {
  const r = bundleRow_(req.bundleId);
  const id = String(r['組合ID']).trim().toUpperCase();
  const t = table_(SH.BUNDLES);
  const patch = {};
  const changes = [];
  let newName = String(r['組合名稱'] || '').replace(/^'/, '');
  if (req.name !== undefined) {
    const n = bundleName_(req.name);
    if (n !== newName) { checkDupBundleName_(req, n, id); patch['組合名稱'] = n; changes.push('名稱'); newName = n; }
  }
  let items = null;
  if (req.items !== undefined) {
    items = bundleItems_(req.items);
    const old = bundleItemsMap_()[id] || [];
    const same = old.length === items.length && old.every((o, i) => String(o.productId).toUpperCase() === items[i].productId.toUpperCase() && o.quantity === items[i].quantity);
    if (!same) { writeBundleItems_(id, items, old); patch['商品內容'] = bundleSummary_(items); changes.push('商品'); }
  }
  if (req.active !== undefined) {
    const a = req.active === true ? '是' : req.active === false ? '否' : null;
    if (!a) throw new AppError('BAD_REQUEST', '啟用狀態格式錯誤');
    if (a !== (r['啟用狀態'] === '否' ? '否' : '是')) { patch['啟用狀態'] = a; changes.push(a === '是' ? '啟用' : '停用'); }
  }
  if (req.note !== undefined) {
    const n = str_(req.note, 200);
    if (n !== String(r['備註'] || '').replace(/^'/, '')) { patch['備註'] = n; changes.push('備註'); }
  }
  if (r['QR編碼'] !== BUNDLE_QR_PREFIX + id) patch['QR編碼'] = BUNDLE_QR_PREFIX + id;
  if (!changes.length && !patch['QR編碼']) return { bundleId: id, name: newName, changed: [] };
  patch['修改人'] = user.name;
  patch['修改時間'] = new Date();
  update_(t, r._row, patch);
  const url = String(r['QR圖片'] || '');
  if (patch['組合名稱'] && url) AFTER_LOCK_.push(() => renameQrAndRecord_('bundle', id, r._row, url, id + ' ' + newName));
  if (!url) AFTER_LOCK_.push(result => { if (saveQr_('bundle', id, newName, r._row, false) && result) result.qrSaved = true; });
  return { bundleId: id, name: newName, changed: changes, qrSaved: !!url };
}

/** 組合：補上 QR編碼 */
function fillBundleCodes_() {
  if (!hasSheet_(SH.BUNDLES)) return;
  const t = table_(SH.BUNDLES);
  rows_(t).forEach(b => {
    const id = String(b['組合ID']).trim().toUpperCase();
    if (BUNDLE_ID_RE.test(id) && b['QR編碼'] !== BUNDLE_QR_PREFIX + id) update_(t, b._row, { 'QR編碼': BUNDLE_QR_PREFIX + id, 'QR圖片': '' });
  });
}

// ───────────────────────────── 安裝與檢查 ─────────────────────────────

/** 第一次部署前在編輯器手動執行一次：建立「請求紀錄」頁籤並檢查所有欄位 */
function setup() {
  const ss = SpreadsheetApp.getActive();
  ss.setSpreadsheetTimeZone(TZ);
  if (!ss.getSheetByName(SH.REQUESTS)) {
    const sh = ss.insertSheet(SH.REQUESTS);
    sh.getRange(1, 1, 1, 5).setValues([REQUIRED_HEADERS[SH.REQUESTS]]).setFontWeight('bold');
    sh.setFrozenRows(1);
    sh.getRange('E:E').setNumberFormat('yyyy-mm-dd hh:mm:ss');
    sh.hideSheet();
  }
  [SH.BUNDLES, SH.BUNDLE_ITEMS].forEach(name => {
    if (ss.getSheetByName(name)) return;
    const sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, REQUIRED_HEADERS[name].length).setValues([REQUIRED_HEADERS[name]]).setFontWeight('bold');
    sh.setFrozenRows(1);
  });
  const problems = [];
  Object.keys(REQUIRED_HEADERS).forEach(name => {
    const sh = ss.getSheetByName(name);
    if (!sh) { problems.push('缺少工作表：' + name); return; }
    const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(h => String(h).trim());
    REQUIRED_HEADERS[name].forEach(h => { if (headers.indexOf(h) < 0) problems.push(name + ' 缺少欄位：' + h); });
  });
  const cs = ss.getSheetByName(SH.CUSTOMERS);
  if (cs) {
    const ch = cs.getRange(1, 1, 1, cs.getLastColumn()).getValues()[0].map(h => String(h).trim());
    const pc = ch.indexOf('電話');
    if (pc >= 0) cs.getRange(2, pc + 1, cs.getMaxRows() - 1, 1).setNumberFormat('@');
  }
  const roleHeaders = table_(SH.ROLES).headers;
  Object.keys(PERM).forEach(k => { if (roleHeaders.indexOf(PERM[k]) < 0) problems.push('角色權限 缺少權限欄：' + PERM[k]); });
  if (problems.length) throw new Error('設定檢查未通過：\n' + problems.join('\n'));
  Logger.log('設定檢查通過');
}

/** 開發用：在編輯器執行，模擬一次請求並印出結果（AUTH_MODE 需為 DEV） */
function devTest() {
  const call = body => JSON.parse(doPost({ postData: { contents: JSON.stringify(body) } }).getContent());
  Logger.log(call({ action: 'me', devUserId: 'dev-owner', devUserName: '開發測試' }));
  Logger.log(call({ action: 'lookup', devUserId: 'dev-owner', qrCode: 'SPA-AE-001' }));
}
