/* voxel-craft-map.js  地図（段階1：表示・移動・拡大縮小・プレイヤーの位置・未到達は黒）
 * 読み込み：voxel-craft-ext.js が読み込む（window.VoxelMap）。本体の CS・chunks・player・AIR などを使う。
 * 探索の記録は、この端末だけに保存する（通信量は増えない）。設定で「地図」をオンのときだけ記録する。
 * 未到達（一度も記録されていない）の範囲は黒く表示する。
 */
(function () {
'use strict';
if (window.VoxelMap) return;

const ON_KEY = 'voxelcraft_map_on_v1';
const EXP_KEY = 'voxelcraft_map_explored_v1';
const REACH = 4;                 // 記録する距離（チャンク数）
const RESCAN_MS = 10000;         // 同じチャンクを読み直す間隔（ブロックの変更を反映する）
const MIN_S = 0.25, MAX_S = 12;  // 1ブロックの大きさ（画面のpx）の範囲
const SKY = '113';               // 空（ブロックのない場所）の色（3桁の16進）

// 種類ごとの色（既知のもの。ほかは番号から決める）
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
function hueColor(id) {
  let h = 0;
  for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return 'hsl(' + (h % 360) + ',85%,60%)';
}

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

// 記録：チャンクの列ごとに、一番上（高い方）の色を残す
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

function loadExplored() {
  try {
    const raw = localStorage.getItem(EXP_KEY);
    if (!raw) return;
    const obj = JSON.parse(raw);
    for (const k of Object.keys(obj)) {
      const r = obj[k];
      if (!r || !Array.isArray(r.y) || typeof r.c !== 'string' || r.c.length !== 768) continue;
      const c = [];
      for (let i = 0; i < 256; i++) c.push(r.c.substr(i * 3, 3));
      explored.set(k, { y: r.y, c });
    }
  } catch (e) { /* 壊れていたら、記録は空から始める */ }
}
let saveTimer = 0;
function saveExplored() {
  if (!dirty) return;
  dirty = false;
  try {
    const obj = {};
    for (const [k, r] of explored) obj[k] = { y: r.y, c: r.c.join('') };
    localStorage.setItem(EXP_KEY, JSON.stringify(obj));
  } catch (e) { /* 保存できない（容量いっぱいなど）ときは、この回は諦める */ }
}

// 今いる場所の近くで、読み込まれているチャンクを記録する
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
  const g = cv.getContext('2d');
  const im = g.createImageData(16, 16);
  for (let i = 0; i < 256; i++) {
    const s = rec.c[i], o = i * 4;
    im.data[o] = parseInt(s[0], 16) * 17;
    im.data[o + 1] = parseInt(s[1], 16) * 17;
    im.data[o + 2] = parseInt(s[2], 16) * 17;
    im.data[o + 3] = 255;
  }
  g.putImageData(im, 0, 0);
  imgCache.set(key, cv);
  return cv;
}

// ---- 画面 ----
let panel = null, cvs = null, g = null, dpr = 1;
let vx = 0, vz = 0, s = 2;        // 中心（ブロック座標）と、1ブロックのpx
let follow = true;
const pointers = new Map();
let pinchDist = 0;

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
    '#mapCv{position:absolute;inset:0;width:100%;height:100%;touch-action:none;cursor:grab}' +
    '#mapPanel .mapBar{position:absolute;left:0;right:0;bottom:0;display:flex;flex-wrap:wrap;align-items:center;gap:6px;' +
    'padding:8px max(10px,env(safe-area-inset-left,0px)) calc(8px + env(safe-area-inset-bottom,0px));background:rgba(0,0,0,.65);color:#fff;font:13px system-ui,sans-serif}' +
    '#mapPanel button{background:#1c2a3a;color:#fff;border:1px solid rgba(255,255,255,.35);border-radius:6px;padding:7px 10px;font:13px system-ui,sans-serif;min-width:44px}' +
    '#mapInfo{flex:1 1 auto;text-align:right;opacity:.85;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}';
  document.head.appendChild(st);

  const btn = document.createElement('button');
  btn.id = 'mapBtn';
  btn.type = 'button';
  btn.textContent = '地図を表示';
  btn.addEventListener('click', e => { e.stopPropagation(); open(); });
  document.body.appendChild(btn);

  panel = document.createElement('div');
  panel.id = 'mapPanel';
  panel.innerHTML =
    '<canvas id="mapCv"></canvas>' +
    '<div class="mapBar">' +
    '<button type="button" id="mapCenter">自分の位置へ</button>' +
    '<button type="button" id="mapZin">＋</button>' +
    '<button type="button" id="mapZout">－</button>' +
    '<span id="mapInfo"></span>' +
    '<button type="button" id="mapClose">閉じる</button>' +
    '</div>';
  document.body.appendChild(panel);

  cvs = document.getElementById('mapCv');
  g = cvs.getContext('2d');
  // 地図を開いている間は、画面の下にあるゲームの操作を受けないようにする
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
}

function isOpen() { return panel && panel.classList.contains('show'); }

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
  if (panel) panel.classList.remove('show');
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

function onDown(e) {
  cvs.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
  }
}
function onMove(e) {
  const p = pointers.get(e.pointerId);
  if (!p) return;
  const nx = e.offsetX, ny = e.offsetY;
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
  pointers.delete(e.pointerId);
  if (pointers.size < 2) pinchDist = 0;
}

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
  // 設定の画面は後から作られることがあるので、見つかるまで少しずつ試す
  let tries = 0;
  const t = setInterval(() => {
    addSettingsToggle();
    if (document.getElementById('mapOnChk') || ++tries > 120) clearInterval(t);
  }, 500);
  setOn(isOn());
  // 記録と、開いている地図の更新（1秒ごと）。記録は設定でオンのときだけ行う
  setInterval(() => {
    if (!isOn()) return;
    recordAround();
    if (isOpen()) draw();
  }, 1000);
  window.addEventListener('pagehide', saveExplored);
});

window.VoxelMap = { open, close, setOn, isOn, scanColumns, _explored: explored };
})();
