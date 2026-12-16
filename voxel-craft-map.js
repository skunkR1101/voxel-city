/* voxel-craft-map.js  地図：表示・移動・拡大縮小（段階1）、土地の登録・編集・通知・現在の土地（段階2・3）
 * 読み込み：voxel-craft-ext.js が読み込む（window.VoxelMap）。本体の CS・chunks・player・AIR などを使う。
 * 探索の記録は、この端末だけに保存する（通信量は増えない）。設定で「地図」をオンのときだけ記録する。
 * 土地は部屋の保存（キーごとに1件。land:<id>）に入れる。同じ土地を別々に書き換えても、新しい方だけが残る。
 * 重なりは上から見た平面で判定する。ほかの人の土地と重なる登録はできない（自分の土地とは重なってよい）。
 */
(function () {
'use strict';
if (window.VoxelMap) return;

const ON_KEY = 'voxelcraft_map_on_v1';
const EXP_KEY = 'voxelcraft_map_explored_v1';
const ME_KEY = 'voxelcraft_land_me_v1';     // この端末の持ち主の印（土地の持ち主を見分ける）
const NAME_KEY = 'vcrt_name_v1';            // ゲームのユーザー名（部屋で使っているもの）
const LAND_PREFIX = 'land:';
const REACH = 4;                 // 記録する距離（チャンク数）
const RESCAN_MS = 10000;         // 同じチャンクを読み直す間隔（ブロックの変更を反映する）
const MIN_S = 0.25, MAX_S = 12;  // 1ブロックの大きさ（画面のpx）の範囲
const SKY = '113';               // 空（ブロックのない場所）の色（3桁の16進）
const LAND_ALPHA = 0.35;         // 土地の半透明の濃さ

// ---- 小さな道具 ----
function randHex(n) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return Array.from(a, b => b.toString(16).padStart(2, '0')).join('');
}
function myId() {
  try {
    let v = localStorage.getItem(ME_KEY);
    if (!v) { v = randHex(8); localStorage.setItem(ME_KEY, v); }
    return v;
  } catch (e) { return 'anon'; }
}
function myName() {
  try { return (localStorage.getItem(NAME_KEY) || '').trim() || 'プレイヤー'; } catch (e) { return 'プレイヤー'; }
}
function hslToHex(h, sPct, lPct) {
  const s = sPct / 100, l = lPct / 100, a = s * Math.min(l, 1 - l);
  const f = n => {
    const k = (n + h / 30) % 12;
    const c = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(255 * c).toString(16).padStart(2, '0');
  };
  return '#' + f(0) + f(8) + f(4);
}
function randomColor() { return hslToHex(Math.random() * 360, 75, 55); }
function validHex(c) { return typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c); }
function hexA(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')';
}
function hueColor(id) {
  let h = 0;
  for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return 'hsl(' + (h % 360) + ',85%,60%)';
}

// ---- 地形の色 ----
function palColor(t) {
  const known = {};
  if (typeof GRASS !== 'undefined') known[GRASS] = [88, 160, 70];
  if (typeof DIRT !== 'undefined') known[DIRT] = [120, 84, 52];
  if (typeof STONE !== 'undefined') known[STONE] = [128, 128, 132];
  if (typeof SAND !== 'undefined') known[SAND] = [214, 196, 140];
  if (typeof SNOW !== 'undefined') known[SNOW] = [236, 240, 246];
  if (typeof PLANKS !== 'undefined') known[PLANKS] = [170, 120, 70];
  if (typeof COBBLE !== 'undefined') known[COBBLE] = [100, 100, 104];
  if (typeof BEDROCK !== 'undefined') known[BEDROCK] = [40, 40, 44];
  if (known[t]) return known[t];
  const h = (Math.imul(t, 2654435761) >>> 0);
  return [60 + (h & 127), 60 + ((h >>> 8) & 127), 60 + ((h >>> 16) & 127)];
}
function rgbCode(rgb) { return rgb.map(v => (v >> 4).toString(16)).join(''); }

// チャンク（16×16×16）の中で、柱の一番上にあるブロックを列ごとに探す（純粋な関数）
// 返り値：列の番号（lz*16+lx）ごとに {y, t}、なければ null
function scanColumns(data, cy) {
  const out = new Array(256);
  for (let lz = 0; lz < 16; lz++) for (let lx = 0; lx < 16; lx++) {
    let found = null;
    for (let ly = 15; ly >= 0; ly--) {
      const t = data[lx + ly * 16 + lz * 256];
      if (t !== 0) { found = { y: cy * 16 + ly, t }; break; }
    }
    out[lz * 16 + lx] = found;
  }
  return out;
}

// ---- 探索の記録（段階1）----
const explored = new Map();      // "cx,cz" -> { y: number[256], c: string[256] }
const imgCache = new Map();      // "cx,cz" -> canvas(16×16)
let dirty = false;

function mergeInto(key, cols) {
  let rec = explored.get(key);
  if (!rec) {
    rec = { y: new Array(256).fill(-99999), c: new Array(256).fill(SKY) };
    explored.set(key, rec);
  }
  let changed = false;
  for (let i = 0; i < 256; i++) {
    const f = cols[i];
    if (!f || f.y < rec.y[i]) continue;
    rec.y[i] = f.y;
    rec.c[i] = rgbCode(palColor(f.t));
    changed = true;
  }
  if (changed) { imgCache.delete(key); dirty = true; }
}

// 探索の記録は IndexedDB に保存する（localStorage は全体で約5MBしかなく、地図の記録で埋まると、
// カスタムブロックや向きの保存まで失敗するため）。昔の localStorage の記録は、読んだあと IndexedDB へ移す
const MAP_DB = 'voxelcraft_map_db', MAP_STORE = 'kv', EXP_ID = 'explored';
let exploredReady = false;   // 読み終わるまでは保存しない（空の状態で上書きしないため）
function idbOpen() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(MAP_DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(MAP_STORE);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
function idbReq(mode, fn) {
  return idbOpen().then(db => new Promise((res, rej) => {
    const t = db.transaction(MAP_STORE, mode);
    const q = fn(t.objectStore(MAP_STORE));
    t.oncomplete = () => { db.close(); res(q ? q.result : undefined); };
    t.onerror = () => { db.close(); rej(t.error); };
    t.onabort = () => { db.close(); rej(t.error); };
  }));
}
function fillExplored(obj) {
  if (!obj || typeof obj !== 'object') return;
  for (const k of Object.keys(obj)) {
      const r = obj[k];
      if (!r || !Array.isArray(r.y) || typeof r.c !== 'string' || r.c.length !== 768) continue;
      const c = [];
      for (let i = 0; i < 256; i++) c.push(r.c.substr(i * 3, 3));
      explored.set(k, { y: r.y, c });
    }
}
async function loadExplored() {
  let obj = null;
  try { obj = await idbReq('readonly', st => st.get(EXP_ID)); } catch (e) { obj = null; }
  let old = false;
  if (!obj) {
    try { const raw = localStorage.getItem(EXP_KEY); if (raw) { obj = JSON.parse(raw); old = true; } } catch (e) { obj = null; }
  }
  try { fillExplored(obj); } catch (e) { /* 壊れていたら、記録は空から始める */ }
  exploredReady = true;
  if (old) dirty = true;                       // 移し替えのため、次に保存する
}
let saveTimer = 0;
async function saveExplored() {
  if (!dirty || !exploredReady) return;
  dirty = false;
  try {
    const obj = {};
    for (const [k, r] of explored) obj[k] = { y: r.y, c: r.c.join('') };
    await idbReq('readwrite', st => st.put(obj, EXP_ID));
    try { localStorage.removeItem(EXP_KEY); } catch (e) {}   // 移し終わったら、古い場所は空ける
  } catch (e) { dirty = true; }                // 保存できなかったら、次の機会にもう一度
}

function recordAround() {
  if (typeof chunks === 'undefined' || typeof player === 'undefined') return;
  const pcx = Math.floor(player.pos.x / CS), pcz = Math.floor(player.pos.z / CS);
  const now = Date.now();
  for (const e of chunks.values()) {
    if (!e.gen || !e.data) continue;
    if (Math.abs(e.cx - pcx) > REACH || Math.abs(e.cz - pcz) > REACH) continue;
    if (e.mapAt && now - e.mapAt < RESCAN_MS) continue;
    e.mapAt = now;
    mergeInto(e.cx + ',' + e.cz, scanColumns(e.data, e.cy));
  }
  if (dirty) { clearTimeout(saveTimer); saveTimer = setTimeout(saveExplored, 300); }
}

function chunkImage(key, rec) {
  let cv = imgCache.get(key);
  if (cv) return cv;
  cv = document.createElement('canvas');
  cv.width = 16; cv.height = 16;
  const g2 = cv.getContext('2d');
  const im = g2.createImageData(16, 16);
  for (let i = 0; i < 256; i++) {
    const s2 = rec.c[i], o = i * 4;
    im.data[o] = parseInt(s2[0], 16) * 17;
    im.data[o + 1] = parseInt(s2[1], 16) * 17;
    im.data[o + 2] = parseInt(s2[2], 16) * 17;
    im.data[o + 3] = 255;
  }
  g2.putImageData(im, 0, 0);
  imgCache.set(key, cv);
  return cv;
}

// ---- 土地（段階2・3）----
let room = null;                  // 部屋（VoxelRTUI.onRoom で受け取る）
function hookRoom() {
  if (room || !window.VoxelRTUI || !VoxelRTUI.onRoom) return;
  VoxelRTUI.onRoom(rm => { room = rm; });
}
function inRoom() { return !!(room && room.active); }

// 部屋にある土地（消されたものは除く）
function allLands() {
  const out = [];
  if (!inRoom() || !room.kv) return out;
  for (const [k, e] of room.kv) {
    if (!k.startsWith(LAND_PREFIX) || !e || e.del || !e.v) continue;
    const v = e.v;
    if (typeof v.x1 !== 'number' || typeof v.z1 !== 'number' || typeof v.x2 !== 'number' || typeof v.z2 !== 'number') continue;
    out.push(Object.assign({}, v, { id: k.slice(LAND_PREFIX.length), color: validHex(v.color) ? v.color : '#ffffff' }));
  }
  return out;
}
function inRect(L, cx, cz) { return cx >= L.x1 && cx <= L.x2 && cz >= L.z1 && cz <= L.z2; }
function overlaps(a, b) { return a.x1 <= b.x2 && b.x1 <= a.x2 && a.z1 <= b.z2 && b.z1 <= a.z2; }
// 別の人の土地と重なるか（自分の土地とは重なってよい）
function clashesWithOthers(rect, ignoreId) {
  const me = myId();
  return allLands().some(L => L.id !== ignoreId && L.oid !== me && overlaps(L, rect));
}
// 今いる場所の土地（自分の土地を先に並べる）
function landsAtPlayer() {
  if (typeof player === 'undefined') return [];
  const cx = Math.floor(player.pos.x), cz = Math.floor(player.pos.z);
  const me = myId();
  return allLands().filter(L => inRect(L, cx, cz)).sort((a, b) => (b.oid === me) - (a.oid === me));
}
function saveLand(id, data) {
  if (!inRoom()) return false;
  return room.set(LAND_PREFIX + id, data) !== false;
}

// ---- 画面 ----
let panel = null, cvs = null, g = null, dpr = 1;
let vx = 0, vz = 0, s = 2;        // 中心（ブロック座標）と、1ブロックのpx
let follow = true;
const pointers = new Map();
let pinchDist = 0;
let downAt = null, moved = false;
let mode = null;                  // null | 'pick1'（始点を待つ）| 'pick2'（終点を待つ）| 'form'
let pickA = null;                 // 始点（ブロック座標）
let formCtx = null;               // { rect, editing(土地 or null) }
let delArmed = false;

function ensureUI() {
  if (panel) return;
  const st = document.createElement('style');
  st.textContent =
    '#mapBtn{position:fixed;top:calc(env(safe-area-inset-top,0px) + 8px);left:50%;transform:translateX(-50%);z-index:26;display:none;' +
    'background:rgba(0,0,0,.55);color:#fff;border:1px solid rgba(255,255,255,.45);border-radius:8px;padding:6px 12px;font:14px system-ui,sans-serif;touch-action:manipulation}' +
    'body.map-on #mapBtn{display:block}' +
    'body:has(#settings.show) #mapBtn{display:none!important}' +
    '#mapPanel{position:fixed;inset:0;z-index:60;display:none;background:#000;overflow:hidden}' +
    '#mapPanel.show{display:block}' +
    '#mapCv{position:absolute;inset:0;width:100%;height:100%;touch-action:none;cursor:crosshair}' +
    '#mapPanel .mapBar{position:absolute;left:0;right:0;bottom:0;display:flex;flex-direction:column;gap:6px;' +
    'padding:8px max(10px,env(safe-area-inset-left,0px)) calc(8px + env(safe-area-inset-bottom,0px));background:rgba(0,0,0,.7);color:#fff;font:13px system-ui,sans-serif}' +
    '#mapPanel .row{display:flex;flex-wrap:wrap;align-items:center;gap:6px}' +
    '#mapPanel button{background:#1c2a3a;color:#fff;border:1px solid rgba(255,255,255,.35);border-radius:6px;padding:7px 10px;font:13px system-ui,sans-serif;min-width:44px}' +
    '#mapPanel button.pri{background:#2b6cb0;border-color:#63b3ed}' +
    '#mapInfo{flex:1 1 auto;text-align:right;opacity:.85;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
    '#mapLand{opacity:.95}' +
    '#mapHint{color:#ffe08a;min-height:1em}' +
    '#mapForm{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:min(340px,92vw);box-sizing:border-box;' +
    'background:#0f1822;color:#fff;border:1px solid rgba(255,255,255,.3);border-radius:10px;padding:14px;z-index:3;font:14px system-ui,sans-serif}' +
    '#mapForm label{display:block;margin:8px 0}' +
    '#mapForm input[type=text]{width:100%;box-sizing:border-box;padding:6px;font:14px system-ui,sans-serif;margin-top:4px}' +
    '#mapForm .err{color:#ff8a8a;min-height:1.2em;margin-top:4px}' +
    '#mapToast{position:fixed;top:calc(env(safe-area-inset-top,0px) + 56px);left:50%;transform:translateX(-50%);z-index:70;background:rgba(0,0,0,.75);color:#fff;' +
    'padding:8px 12px;border-radius:8px;font:14px system-ui,sans-serif;max-width:92vw;text-align:center;pointer-events:none;display:none}';
  document.head.appendChild(st);

  const btn = document.createElement('button');
  btn.id = 'mapBtn';
  btn.type = 'button';
  btn.textContent = '地図を表示';
  btn.addEventListener('click', e => { e.stopPropagation(); open(); });
  document.body.appendChild(btn);

  const toast = document.createElement('div');
  toast.id = 'mapToast';
  document.body.appendChild(toast);

  panel = document.createElement('div');
  panel.id = 'mapPanel';
  panel.innerHTML =
    '<canvas id="mapCv"></canvas>' +
    '<div id="mapForm" style="display:none">' +
    '<div id="mfTitle" style="font-weight:bold;margin-bottom:4px"></div>' +
    '<label>名前（30文字まで）<input type="text" id="mfName" maxlength="30"></label>' +
    '<label>色 <input type="color" id="mfColor"></label>' +
    '<label><input type="checkbox" id="mfEnter"> 土地に誰かが入った時に通知</label>' +
    '<label><input type="checkbox" id="mfLeave"> 土地から誰かが出た時に通知</label>' +
    '<div id="mfRange" style="opacity:.8"></div>' +
    '<div class="err" id="mfErr"></div>' +
    '<div class="row"><button type="button" class="pri" id="mfOk">登録</button>' +
    '<button type="button" id="mfCancel">キャンセル</button>' +
    '<button type="button" id="mfDel" style="display:none">削除</button></div>' +
    '</div>' +
    '<div class="mapBar">' +
    '<div class="row"><span id="mapHint"></span></div>' +
    '<div class="row"><span id="mapLand"></span></div>' +
    '<div class="row">' +
    '<button type="button" id="mapAdd" class="pri">自分の領土・土地を追加</button>' +
    '<button type="button" id="mapCenter">自分の位置へ</button>' +
    '<button type="button" id="mapZin">＋</button>' +
    '<button type="button" id="mapZout">－</button>' +
    '<span id="mapInfo"></span>' +
    '<button type="button" id="mapClose">閉じる</button>' +
    '</div>' +
    '</div>';
  document.body.appendChild(panel);

  cvs = document.getElementById('mapCv');
  g = cvs.getContext('2d');
  // 地図を開いている間は、画面の下にあるゲームの操作を受けないようにする（フォームの中の操作は除く）
  for (const ev of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'touchstart', 'touchmove', 'touchend', 'wheel', 'click', 'contextmenu']) {
    panel.addEventListener(ev, e => e.stopPropagation(), { passive: false });
  }
  cvs.addEventListener('pointerdown', onDown);
  cvs.addEventListener('pointermove', onMove);
  cvs.addEventListener('pointerup', onUp);
  cvs.addEventListener('pointercancel', onUp);
  cvs.addEventListener('wheel', e => { e.preventDefault(); zoomAt(e.offsetX, e.offsetY, e.deltaY < 0 ? 1.25 : 0.8); }, { passive: false });
  window.addEventListener('resize', () => { if (isOpen()) sizeCanvas(); });

  document.getElementById('mapClose').addEventListener('click', close);
  document.getElementById('mapCenter').addEventListener('click', () => { follow = true; draw(); });
  document.getElementById('mapZin').addEventListener('click', () => zoomAt(cvs.clientWidth / 2, cvs.clientHeight / 2, 1.25));
  document.getElementById('mapZout').addEventListener('click', () => zoomAt(cvs.clientWidth / 2, cvs.clientHeight / 2, 0.8));
  document.getElementById('mapAdd').addEventListener('click', onAddButton);
  document.getElementById('mfOk').addEventListener('click', onFormOk);
  document.getElementById('mfCancel').addEventListener('click', closeForm);
  document.getElementById('mfDel').addEventListener('click', onFormDelete);
}

function isOpen() { return panel && panel.classList.contains('show'); }
function setHint(t) { const el = document.getElementById('mapHint'); if (el) el.textContent = t || ''; }
function setAddLabel() {
  const b = document.getElementById('mapAdd');
  if (!b) return;
  b.textContent = mode === 'pick1' || mode === 'pick2' ? 'キャンセル' : '自分の領土・土地を追加';
}

function note(msg) {
  const t = document.getElementById('mapToast');
  if (!t) return;
  t.textContent = msg;
  t.style.display = 'block';
  clearTimeout(note._t);
  note._t = setTimeout(() => { t.style.display = 'none'; }, 3500);
}

function sizeCanvas() {
  dpr = window.devicePixelRatio || 1;
  const w = panel.clientWidth, h = panel.clientHeight;
  cvs.width = Math.round(w * dpr);
  cvs.height = Math.round(h * dpr);
  draw();
}

function open() {
  ensureUI();
  if (document.pointerLockElement && document.exitPointerLock) { try { document.exitPointerLock(); } catch (e) {} }
  panel.classList.add('show');
  if (typeof player !== 'undefined') { vx = player.pos.x; vz = player.pos.z; }
  follow = true;
  sizeCanvas();
}
function close() {
  if (!panel) return;
  panel.classList.remove('show');
  mode = null; pickA = null; setAddLabel(); setHint('');
  closeForm();
}

function zoomAt(sx, sy, factor) {
  const W = cvs.clientWidth, H = cvs.clientHeight;
  const wx = vx + (sx - W / 2) / s, wz = vz + (sy - H / 2) / s;
  s = Math.max(MIN_S, Math.min(MAX_S, s * factor));
  vx = wx - (sx - W / 2) / s;
  vz = wz - (sy - H / 2) / s;
  follow = false;
  draw();
}

function cellAt(sx, sy) {
  const W = cvs.clientWidth, H = cvs.clientHeight;
  return {
    x: Math.floor(vx + (sx - W / 2) / s),
    z: Math.floor(vz + (sy - H / 2) / s)
  };
}

function onDown(e) {
  cvs.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
  if (pointers.size === 1) { downAt = { x: e.offsetX, y: e.offsetY }; moved = false; }
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
    moved = true;     // 2本指は操作（タップではない）
  }
}
function onMove(e) {
  const p = pointers.get(e.pointerId);
  if (!p) return;
  const nx = e.offsetX, ny = e.offsetY;
  if (downAt && Math.hypot(nx - downAt.x, ny - downAt.y) > 8) moved = true;
  if (pointers.size === 1) {
    vx -= (nx - p.x) / s;
    vz -= (ny - p.y) / s;
    follow = false;
    draw();
  } else if (pointers.size === 2) {
    pointers.set(e.pointerId, { x: nx, y: ny });
    const [a, b] = [...pointers.values()];
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    if (pinchDist > 0 && d > 0) zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, d / pinchDist);
    pinchDist = d;
  }
  pointers.set(e.pointerId, { x: nx, y: ny });
}
function onUp(e) {
  const wasSingle = pointers.size === 1;
  pointers.delete(e.pointerId);
  if (pointers.size < 2) pinchDist = 0;
  if (wasSingle && downAt && !moved && e.type === 'pointerup') {
    handleTap(e.offsetX, e.offsetY);
  }
  if (pointers.size === 0) { downAt = null; moved = false; }
}

// タップ：追加の途中なら点を決める。ふだんは土地を選ぶ（自分の土地なら編集）
function handleTap(sx, sy) {
  if (mode === 'form') return;
  const c = cellAt(sx, sy);
  if (mode === 'pick1' || mode === 'pick2') {
    if (mode === 'pick1') {
      pickA = c;
      mode = 'pick2';
      setHint('終点をタップしてください（キャンセルはボタン）');
      draw();
      return;
    }
    const rect = {
      x1: Math.min(pickA.x, c.x), x2: Math.max(pickA.x, c.x),
      z1: Math.min(pickA.z, c.z), z2: Math.max(pickA.z, c.z)
    };
    if (clashesWithOthers(rect, null)) {
      setHint('ほかの人の土地と重なるので、ここには登録できません。別の範囲をタップしてください');
      return;
    }
    mode = 'form';
    setAddLabel();
    setHint('');
    openForm(rect, null);
    return;
  }
  // ふだん：土地をタップしたら、その情報（自分の土地なら編集）
  const hit = allLands().filter(L => inRect(L, c.x, c.z)).sort((a, b) => (b.oid === myId()) - (a.oid === myId()))[0];
  if (!hit) { setHint(''); return; }
  if (hit.oid === myId()) {
    openForm({ x1: hit.x1, x2: hit.x2, z1: hit.z1, z2: hit.z2 }, hit);
  } else {
    setHint('「' + hit.name + '」（所有者：' + hit.owner + '）');
  }
}

function onAddButton() {
  if (mode === 'pick1' || mode === 'pick2') {
    mode = null; pickA = null; setHint(''); setAddLabel();
    return;
  }
  if (!inRoom()) { setHint('部屋に入ると、土地を登録できます'); return; }
  mode = 'pick1';
  pickA = null;
  setAddLabel();
  setHint('始点をタップしてください（キャンセルはボタン）');
}

// ---- 登録・編集のフォーム ----
function openForm(rect, editing) {
  formCtx = { rect, editing };
  delArmed = false;
  mode = 'form';
  const isNew = !editing;
  document.getElementById('mfTitle').textContent = isNew ? '土地を登録' : '土地の設定';
  document.getElementById('mfName').value = isNew ? (myName() + 'の領土') : editing.name;
  document.getElementById('mfColor').value = isNew ? randomColor() : editing.color;
  document.getElementById('mfEnter').checked = isNew ? false : !!editing.nEnter;
  document.getElementById('mfLeave').checked = isNew ? false : !!editing.nLeave;
  const w = rect.x2 - rect.x1 + 1, d = rect.z2 - rect.z1 + 1;
  document.getElementById('mfRange').textContent =
    'x ' + rect.x1 + ' 〜 ' + rect.x2 + ' ／ z ' + rect.z1 + ' 〜 ' + rect.z2 + '（' + w + '×' + d + ' ブロック）';
  document.getElementById('mfErr').textContent = '';
  document.getElementById('mfOk').textContent = isNew ? '登録' : '保存';
  const del = document.getElementById('mfDel');
  del.style.display = isNew ? 'none' : '';
  del.textContent = '削除';
  document.getElementById('mfDel').disabled = false;
  document.getElementById('mapForm').style.display = '';
  document.getElementById('mfName').focus({ preventScroll: true });
}
function closeForm() {
  const f = document.getElementById('mapForm');
  if (f) f.style.display = 'none';
  if (mode === 'form') mode = null;
  formCtx = null;
  delArmed = false;
  setAddLabel();
  draw();
}
function onFormOk() {
  if (!formCtx) return;
  const name = document.getElementById('mfName').value.trim();
  const err = document.getElementById('mfErr');
  if (!name) { err.textContent = '名前を入力してください'; return; }
  const color = document.getElementById('mfColor').value;
  const nEnter = document.getElementById('mfEnter').checked;
  const nLeave = document.getElementById('mfLeave').checked;
  const { rect, editing } = formCtx;
  if (!inRoom()) { err.textContent = '部屋に入っていないため、保存できません'; return; }
  if (editing) {
    if (!saveLand(editing.id, Object.assign({}, editing, { name, color, nEnter, nLeave, ts: Date.now() }))) {
      err.textContent = '保存できませんでした'; return;
    }
    note('土地を保存しました');
  } else {
    if (clashesWithOthers(rect, null)) { err.textContent = 'ほかの人の土地と重なるので、登録できません'; return; }
    const id = randHex(8);
    const ok = saveLand(id, {
      name, owner: myName(), oid: myId(), x1: rect.x1, z1: rect.z1, x2: rect.x2, z2: rect.z2,
      color, nEnter, nLeave, made: Date.now()
    });
    if (!ok) { err.textContent = '登録できませんでした'; return; }
    note('土地を登録しました');
  }
  closeForm();
}
function onFormDelete() {
  if (!formCtx || !formCtx.editing || !inRoom()) return;
  const btn = document.getElementById('mfDel');
  if (!delArmed) {
    delArmed = true;
    btn.textContent = 'もう一度押すと削除';
    return;
  }
  room.del(LAND_PREFIX + formCtx.editing.id);
  note('土地を削除しました');
  closeForm();
}

// ---- 描画 ----
function drawDot(sx, sy, color, label, self) {
  g.beginPath();
  g.arc(sx, sy, self ? 7 : 6, 0, Math.PI * 2);
  g.fillStyle = color;
  g.fill();
  g.lineWidth = 2;
  g.strokeStyle = '#000';
  g.stroke();
  if (label) {
    g.font = '13px system-ui,sans-serif';
    g.lineWidth = 3;
    g.strokeStyle = 'rgba(0,0,0,.9)';
    g.strokeText(label, sx + 9, sy - 8);
    g.fillStyle = '#fff';
    g.fillText(label, sx + 9, sy - 8);
  }
}

function updateLandLine() {
  const el = document.getElementById('mapLand');
  if (!el) return;
  if (!inRoom()) { el.textContent = '（部屋に入ると、土地が見えます）'; return; }
  const list = landsAtPlayer();
  el.textContent = list.length
    ? '現在の土地：「' + list[0].name + '」（所有者：' + list[0].owner + '）'
    : '領地に入ってません。';
}

function draw() {
  if (!isOpen() || !g) return;
  if (follow && typeof player !== 'undefined') { vx = player.pos.x; vz = player.pos.z; }
  const W = cvs.clientWidth, H = cvs.clientHeight;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.fillStyle = '#000';                       // 未到達は黒
  g.fillRect(0, 0, W, H);
  g.imageSmoothingEnabled = false;

  const hw = W / 2, hh = H / 2;
  const cx0 = Math.floor((vx - hw / s) / CS), cx1 = Math.floor((vx + hw / s) / CS);
  const cz0 = Math.floor((vz - hh / s) / CS), cz1 = Math.floor((vz + hh / s) / CS);
  for (let cz = cz0; cz <= cz1; cz++) for (let cx = cx0; cx <= cx1; cx++) {
    const key = cx + ',' + cz;
    const rec = explored.get(key);
    if (!rec) continue;
    g.drawImage(chunkImage(key, rec), (cx * CS - vx) * s + hw, (cz * CS - vz) * s + hh, CS * s, CS * s);
  }
  if (s >= 3) {                               // 区画の線（ズームすると見える）
    g.strokeStyle = 'rgba(255,255,255,.12)';
    g.lineWidth = 1;
    g.beginPath();
    for (let cx = cx0; cx <= cx1 + 1; cx++) { const x = (cx * CS - vx) * s + hw + 0.5; g.moveTo(x, 0); g.lineTo(x, H); }
    for (let cz = cz0; cz <= cz1 + 1; cz++) { const y = (cz * CS - vz) * s + hh + 0.5; g.moveTo(0, y); g.lineTo(W, y); }
    g.stroke();
  }

  // 土地（半透明。自分の土地は実線、ほかの人の土地は破線）
  const me = myId();
  for (const L of allLands()) {
    const x = (L.x1 - vx) * s + hw, y = (L.z1 - vz) * s + hh;
    const w = (L.x2 - L.x1 + 1) * s, h = (L.z2 - L.z1 + 1) * s;
    if (x > W || y > H || x + w < 0 || y + h < 0) continue;
    g.fillStyle = hexA(L.color, LAND_ALPHA);
    g.fillRect(x, y, w, h);
    g.lineWidth = L.oid === me ? 2.5 : 1.5;
    g.strokeStyle = hexA(L.color, 0.95);
    g.setLineDash(L.oid === me ? [] : [6, 4]);
    g.strokeRect(x, y, w, h);
    g.setLineDash([]);
    if (w > 60) {
      g.font = '12px system-ui,sans-serif';
      const label = L.name + '（' + L.owner + '）';
      g.lineWidth = 3;
      g.strokeStyle = 'rgba(0,0,0,.85)';
      g.strokeText(label, x + 4, y + 14);
      g.fillStyle = '#fff';
      g.fillText(label, x + 4, y + 14);
    }
  }

  // 他の人の位置（ゲームの位置の情報を、そのまま使う）
  const others = (window.VoxelRTUI && VoxelRTUI.remotes) ? VoxelRTUI.remotes() : new Map();
  for (const [id, r] of others) {
    drawDot((r.x - vx) * s + hw, (r.z - vz) * s + hh, hueColor(id), r.name || '', false);
  }
  if (typeof player !== 'undefined') {
    drawDot((player.pos.x - vx) * s + hw, (player.pos.z - vz) * s + hh, '#fff', 'あなた', true);
    const info = document.getElementById('mapInfo');
    if (info) info.textContent = '位置 ' + Math.round(player.pos.x) + ', ' + Math.round(player.pos.z) + '　拡大 ' + s.toFixed(1) + '倍';
  }
  updateLandLine();
}

// ---- 通知（段階3）：自分の土地に、ほかの人が入った・出たとき ----
const insideNow = new Map();      // 土地のid -> Map(相手のid -> 名前)
function checkNotify() {
  if (!inRoom() || typeof VoxelRTUI === 'undefined' || !VoxelRTUI.remotes) return;
  const me = myId();
  const remotes = VoxelRTUI.remotes();
  for (const L of allLands()) {
    if (L.oid !== me || (!L.nEnter && !L.nLeave)) continue;
    const now = new Map();
    for (const [id, r] of remotes) {
      if (inRect(L, Math.floor(r.x), Math.floor(r.z))) now.set(id, r.name || 'だれか');
    }
    const prev = insideNow.get(L.id);
    if (prev) {
      if (L.nEnter) for (const [id, name] of now) if (!prev.has(id)) note(name + ' が「' + L.name + '」に入りました');
      if (L.nLeave) for (const [id, name] of prev) if (!now.has(id)) note(name + ' が「' + L.name + '」から出ました');
    }
    insideNow.set(L.id, now);
  }
}

// ---- 設定（オン・オフ）----
function setOn(on) {
  try { localStorage.setItem(ON_KEY, on ? '1' : '0'); } catch (e) {}
  document.body.classList.toggle('map-on', !!on);
  if (on) ensureUI();
  if (!on) close();
}
function isOn() {
  try { return localStorage.getItem(ON_KEY) === '1'; } catch (e) { return false; }
}

function addSettingsToggle() {
  const sbox = document.querySelector('#settings .sbox');
  if (!sbox || document.getElementById('mapOnChk')) return;
  const lab = document.createElement('label');
  lab.className = 'chk';
  lab.style.marginTop = '8px';
  lab.innerHTML = '<input type="checkbox" id="mapOnChk"> 地図を使う（画面の上部中央に「地図を表示」ボタンを出します）';
  sbox.appendChild(lab);
  const chk = document.getElementById('mapOnChk');
  chk.checked = isOn();
  chk.addEventListener('change', () => setOn(chk.checked));
}

function ready(f) {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', f);
  else f();
}
ready(() => {
  loadExplored();
  // 設定の画面や部屋の仕組みは後から用意されることがあるので、見つかるまで少しずつ試す
  let tries = 0;
  const t = setInterval(() => {
    addSettingsToggle();
    hookRoom();
    if (document.getElementById('mapOnChk') && room) { clearInterval(t); return; }
    if (++tries > 600) clearInterval(t);
  }, 500);
  setOn(isOn());
  // 記録・通知・開いている地図の更新（1秒ごと）。記録と通知は設定でオンのときだけ行う
  setInterval(() => {
    if (!isOn()) return;
    hookRoom();
    recordAround();
    checkNotify();
    if (isOpen()) draw();
  }, 1000);
  window.addEventListener('pagehide', saveExplored);
});

window.VoxelMap = { open, close, setOn, isOn, scanColumns, allLands, _explored: explored };
})();
