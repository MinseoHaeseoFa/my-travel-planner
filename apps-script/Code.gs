/**
 * my-travel-planner · Google Sheets SSOT sync (Google Apps Script · v5 읽기 잠금 + PIN 시도 제한)
 *
 * ─────────────────────────────────────────────────────────────────────
 * [v5에서 바뀐 것 — 보안 2가지]
 *  1. 🔒 읽기 잠금 : doGet(?action=load) 도 주인장 PIN을 요구합니다.
 *     - 앱은 이제 읽기도 POST {action:'load', pin} 으로 보냅니다.
 *     - 예전 방식 GET ?action=load&pin=내PIN 도 계속 동작합니다(수동 확인용).
 *  2. ⏱ PIN 시도 제한 : 5회 연속 실패 → 15분 잠금(그동안 정답도 거절),
 *     1시간 안에 12회 실패 → 60분 잠금. 성공하면 카운터가 즉시 초기화됩니다.
 *     잠금 응답에는 remainingMinutes / retryAfterSeconds 가 함께 옵니다.
 *
 * [저장 방식은 그대로] Trips 시트를 비우고 현재 여행 전체로 다시 쓰기(SSOT),
 *  JSON 45,000자 청크, activeId 는 ScriptProperties. v4와 100% 동일합니다.
 *
 * [설치 — 대표님]
 *  1. **기존 코드에서 `OWNER_PIN` 줄의 값을 먼저 복사**해 둡니다.
 *  2. 편집기 내용을 전체 지우고 이 코드를 붙여넣은 뒤, 아래 OWNER_PIN 의
 *     '여기에_기존_PIN_입력' 자리에 복사해 둔 값을 그대로 붙여넣습니다.
 *  3. 저장(Ctrl+S) → [배포] > [배포 관리] > 활성 배포 수정 > 버전 [새 버전] > [배포].
 *     웹앱 URL은 그대로라서 앱에 넣은 주소는 그대로 쓰시면 됩니다.
 * ─────────────────────────────────────────────────────────────────────
 */

// ==========================================
// 🔒 주인장 PIN — 이 한 줄만 바꾸세요 (지금 쓰는 값을 그대로)
// ==========================================
var OWNER_PIN = "여기에_기존_PIN_입력";
var OWNER_PIN_PLACEHOLDER_MARK = '여기에_기존_PIN_입력';

// 🔒 시도 제한 설정
var LOCK_AFTER_FAILS = 5;
var LOCK_MINUTES = 15;
var FAIL_WINDOW_SECONDS = 3600;
var HARD_LOCK_AFTER_FAILS = 12;
var HARD_LOCK_MINUTES = 60;

var PROP_FAILS = 'v5_pin_fails';
var PROP_WINDOW_FAILS = 'v5_pin_window_fails';
var PROP_WINDOW = 'v5_pin_window_start';
var PROP_LOCK = 'v5_pin_lock_until';
var CACHE_KEY_STATE = 'v5_pin_state';

var SHEET_NAME = 'Trips';
var CHUNK = 45000;

function doGet(e) {
  var action = (e && e.parameter && e.parameter.action) || 'load';

  // 연결 확인용 ping 은 데이터를 담지 않으므로 PIN 없이 허용합니다.
  if (action === 'ping') return out_({ ok: true, action: 'ping', readLocked: true, time: new Date().toISOString() });

  if (action === 'load') {
    // 🔒 읽기도 주인장 PIN 검증을 통과해야 합니다.
    var auth = requireOwner_(e, null);
    if (!auth.ok) return out_(auth.response);
    var loaded = loadAll_();
    loaded.readAuth = true;
    loaded.version = 'v5';
    return out_(loaded);
  }
  return out_({ ok: false, error: 'unknown action: ' + action });
}

function doPost(e) {
  var raw = (e && e.postData && e.postData.contents) || '';
  var body = {};
  var parsed = false;
  if (raw) {
    try {
      body = JSON.parse(raw) || {};
      parsed = (typeof body === 'object');
    } catch (err) {
      body = {};
      parsed = false;   // form-urlencoded 본문은 e.parameter 로 읽습니다
    }
  }

  // 🔒 1) 주인장 PIN 검증 — 통과하지 못하면 아무것도 읽거나 쓰지 않습니다.
  var auth = requireOwner_(e, body);
  if (!auth.ok) return out_(auth.response);

  if (!parsed) return out_({ ok: false, error: 'invalid json' });

  // 🔒 v5: 읽기도 POST 로 받습니다(PIN 이 URL 에 남지 않도록)
  if (body.action === 'load') {
    var loaded = loadAll_();
    loaded.readAuth = true;
    loaded.version = 'v5';
    return out_(loaded);
  }
  if (body.action === 'save') return out_(saveAll_(body.state || {}));
  if (body.action === 'ping') return out_({ ok: true, action: 'ping', time: new Date().toISOString() });
  return out_({ ok: false, error: 'unknown action' });
}

// ==========================================
// 🔒 주인장 PIN 검증 + 시도 제한
//   · Apps Script 웹앱에서는 접속 IP 를 안정적으로 얻을 수 없어 카운터는 스크립트 전역으로 셉니다.
//   · LockService 로 카운터 갱신을 직렬화해 동시 요청 우회를 막습니다.
// ==========================================
function requireOwner_(e, body) {
  var lock = LockService.getScriptLock();
  var locked = false;
  try {
    locked = lock.tryLock(10000);
  } catch (lockErr) {
    locked = false;
  }

  try {
    var now = new Date().getTime();
    var state = readPinState_();

    if (state.lockUntil && state.lockUntil > now) {
      return { ok: false, response: lockResponse_(state.lockUntil, now) };
    }

    if (!isOwnerPinConfigured_()) {
      return {
        ok: false,
        response: {
          ok: false, status: 'error', code: 'PIN_NOT_CONFIGURED', error: 'PIN_NOT_CONFIGURED',
          message: '서버의 OWNER_PIN이 아직 설정되지 않았습니다. Apps Script 의 OWNER_PIN 값을 채운 뒤 새 버전으로 배포해 주세요.'
        }
      };
    }

    var pin = extractPin_(e, body);
    if (!pin) {
      return {
        ok: false,
        response: {
          ok: false, status: 'error', code: 'UNAUTHORIZED', error: 'UNAUTHORIZED',
          message: '주인장 PIN이 필요합니다.'
        }
      };
    }

    if (!safeEqual_(pin, String(OWNER_PIN).trim())) {
      var after = registerFail_(state, now);
      if (after.lockUntil && after.lockUntil > now) {
        return { ok: false, response: lockResponse_(after.lockUntil, now) };
      }
      return {
        ok: false,
        response: {
          ok: false, status: 'error', code: 'UNAUTHORIZED', error: 'UNAUTHORIZED',
          message: '주인장 PIN이 일치하지 않습니다.',
          remainingTries: Math.max(0, LOCK_AFTER_FAILS - after.fails)
        }
      };
    }

    resetPinState_(state);
    return { ok: true };
  } finally {
    if (locked) {
      try { lock.releaseLock(); } catch (releaseErr) { /* 무시 */ }
    }
  }
}

function isOwnerPinConfigured_() {
  var p = String(OWNER_PIN || '').trim();
  if (!p) return false;
  if (p === OWNER_PIN_PLACEHOLDER_MARK) return false;
  if (p.indexOf('여기에') > -1) return false;
  return true;
}

function extractPin_(e, body) {
  var candidates = [];
  if (e && e.parameter && e.parameter.pin !== undefined) candidates.push(e.parameter.pin);
  if (body && body.pin !== undefined) candidates.push(body.pin);
  if (body && body.state && body.state.pin !== undefined) candidates.push(body.state.pin);
  if (body && body.data && typeof body.data === 'object' && body.data.pin !== undefined) candidates.push(body.data.pin);
  for (var i = 0; i < candidates.length; i++) {
    var v = candidates[i];
    if (v !== undefined && v !== null && String(v) !== '') return String(v).trim();
  }
  return '';
}

function safeEqual_(a, b) {
  var ha = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(a), Utilities.Charset.UTF_8);
  var hb = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(b), Utilities.Charset.UTF_8);
  var diff = 0;
  for (var i = 0; i < ha.length; i++) diff |= (ha[i] ^ hb[i]);
  return diff === 0;
}

function lockResponse_(lockUntil, now) {
  var remainingMs = Math.max(0, lockUntil - now);
  var minutes = Math.max(1, Math.ceil(remainingMs / 60000));
  return {
    ok: false, status: 'error', code: 'LOCKED', error: 'LOCKED',
    locked: true, remainingMinutes: minutes, retryAfterSeconds: Math.ceil(remainingMs / 1000),
    message: 'PIN을 여러 번 틀려 잠겼습니다. 약 ' + minutes + '분 후에 다시 시도해 주세요.'
  };
}

function readPinState_() {
  try {
    var cache = CacheService.getScriptCache();
    var cached = cache.get(CACHE_KEY_STATE);
    if (cached) {
      var s = JSON.parse(cached);
      return {
        fails: Number(s.fails) || 0,
        windowFails: Number(s.windowFails) || 0,
        windowStart: Number(s.windowStart) || 0,
        lockUntil: Number(s.lockUntil) || 0
      };
    }
  } catch (cacheErr) { /* 무시하고 Properties 로 */ }

  var p = PropertiesService.getScriptProperties();
  var st = {
    fails: Number(p.getProperty(PROP_FAILS)) || 0,
    windowFails: Number(p.getProperty(PROP_WINDOW_FAILS)) || 0,
    windowStart: Number(p.getProperty(PROP_WINDOW)) || 0,
    lockUntil: Number(p.getProperty(PROP_LOCK)) || 0
  };
  writeCacheOnly_(st);
  return st;
}

function writeCacheOnly_(s) {
  try {
    CacheService.getScriptCache().put(CACHE_KEY_STATE, JSON.stringify(s), 300);
  } catch (cacheErr) { /* 캐시는 보조 수단 */ }
}

function writePinState_(s) {
  var p = PropertiesService.getScriptProperties();
  p.setProperties({
    [PROP_FAILS]: String(s.fails || 0),
    [PROP_WINDOW_FAILS]: String(s.windowFails || 0),
    [PROP_WINDOW]: String(s.windowStart || 0),
    [PROP_LOCK]: String(s.lockUntil || 0)
  });
  writeCacheOnly_(s);
}

function registerFail_(state, now) {
  var windowMs = FAIL_WINDOW_SECONDS * 1000;
  var fails = state.fails || 0;              // 이번 잠금 구간의 연속 실패
  var windowFails = state.windowFails || 0;   // 1시간 창 안의 누적 실패
  var windowStart = state.windowStart || 0;

  if (!windowStart || now - windowStart > windowMs) {
    windowStart = now;
    windowFails = 0;
    fails = 0;
  }
  fails += 1;
  windowFails += 1;

  var next = { fails: fails, windowFails: windowFails, windowStart: windowStart, lockUntil: 0 };

  if (windowFails >= HARD_LOCK_AFTER_FAILS) {
    next.lockUntil = now + HARD_LOCK_MINUTES * 60000;
    next.fails = 0;
  } else if (fails >= LOCK_AFTER_FAILS) {
    next.lockUntil = now + LOCK_MINUTES * 60000;
    next.fails = 0;
  }

  writePinState_(next);
  return next;
}

function resetPinState_(state) {
  if (!state || (!state.fails && !state.windowFails && !state.windowStart && !state.lockUntil)) return;
  writePinState_({ fails: 0, windowFails: 0, windowStart: 0, lockUntil: 0 });
}

// ==========================================
// 시트 읽기 / 쓰기 (v4 그대로)
// ==========================================
function sheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) sh = ss.insertSheet(SHEET_NAME);
  return sh;
}

function loadAll_() {
  var sh = sheet_();
  var values = sh.getDataRange().getValues();
  if (values.length < 2) return { ok: true, state: null, updatedAt: null, count: 0 };
  var trips = [];
  var updatedAt = null;
  for (var r = 1; r < values.length; r++) {
    var row = values[r];
    if (!row[0]) continue;
    var parts = [];
    for (var c = 7; c < row.length; c++) { if (row[c]) parts.push(String(row[c])); }
    var payload = parts.join('');
    if (!payload) continue;
    try { trips.push(JSON.parse(payload)); } catch (err) { continue; }
    var stamp = row[6] ? String(row[6]) : '';
    if (stamp && (updatedAt === null || stamp > updatedAt)) updatedAt = stamp;
  }
  var activeId = PropertiesService.getScriptProperties().getProperty('activeId') || (trips.length ? trips[0].id : null);
  return { ok: true, state: { trips: trips, activeId: activeId, updatedAt: updatedAt }, updatedAt: updatedAt, count: trips.length };
}

function saveAll_(state) {
  var sh = sheet_();
  var trips = Array.isArray(state.trips) ? state.trips : [];
  var now = new Date().toISOString();
  var rows = [];
  var maxChunks = 1;
  var payloads = [];
  for (var i = 0; i < trips.length; i++) {
    var json = JSON.stringify(trips[i]);
    var chunks = [];
    for (var j = 0; j < json.length; j += CHUNK) chunks.push(json.slice(j, j + CHUNK));
    if (!chunks.length) chunks.push('');
    if (chunks.length > maxChunks) maxChunks = chunks.length;
    payloads.push(chunks);
  }
  var header = ['id', 'title', 'country', 'cities', 'start', 'end', 'updatedAt'];
  for (var k = 0; k < maxChunks; k++) header.push('payload' + (k + 1));
  rows.push(header);
  for (var t = 0; t < trips.length; t++) {
    var trip = trips[t];
    var line = [trip.id || '', trip.title || '', trip.country || '', (trip.cities || []).join(', '), trip.start || '', trip.end || '', trip.updatedAt || now];
    for (var p = 0; p < maxChunks; p++) line.push(payloads[t][p] || '');
    rows.push(line);
  }
  sh.clear();
  if (rows.length) {
    sh.getRange(1, 1, rows.length, header.length).setValues(rows);
    sh.getRange(1, 1, 1, header.length).setFontWeight('bold').setBackground('#EFE7D6');
    sh.setFrozenRows(1);
  }
  PropertiesService.getScriptProperties().setProperty('activeId', state.activeId || '');
  return { ok: true, count: trips.length, updatedAt: now, savedAt: now };
}

function out_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
