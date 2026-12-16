/* voxel-craft-traffic.js  自動車の自動運転交通（新しいファイル。本体HTMLの、ui.js の後に読み込む）
 *  ・「自動車交通制御」アイテム（道具）で、道路と同じ操作（始点・中間点・終点）でルートを引く（道路とは別のネットワーク）
 *  ・ルートの繋ぎ目をタップ → そこから別方向へ伸ばせる（分岐・合流）。長押し → 速度・分岐の確率の設定
 *  ・車：標準の車3種類 ＋ 自分のモデル（OBJ / FBX＋テクスチャ）。判定幅で滑らかに停車・自動再発進
 *  ・車もマーカーもまとめて描く（インスタンス描画）。読み込んだチャンクの外では描画だけ止める
 */
(function () {
'use strict';

const VX = window.VoxelExt;
const VR = window.VoxelRoad;
if (!VX || !VR) { console.error('voxel-craft-traffic.js: ext / road が必要です'); return; }
const T_TRAFFIC = VX.T_TRAFFIC;

const KEY = 'voxelcraft_traffic_v1';
const MAX_CARS = 400;
const LANE = 0.22;                       // 車線（進行方向の右寄り）
const NODE_SNAP = 0.8;                   // 繋ぎ目とみなす距離
const DEF_KMH = 30;
const kmhToBps = kmh => kmh / 12;        // 速さ（ブロック/秒）。30km/h ≈ 2.5
const PALETTE = ['#ff5a5a', '#ffb347', '#ffe066', '#7ddc6a', '#5ad2ff', '#8f7bff', '#ff7ad9', '#ffffff'];

// ============================================================
// 1. データ（ルートの繋ぎ目・区間・車の設定）
// ============================================================
const S = {
  nodes: new Map(),        // id -> { id, p: Vector3, kmh, out:[edgeId], in:[edgeId], w:{edgeId: weight} }
  edges: new Map(),        // id -> { id, a, b, pts:[[x,y,z]], cum:[], len, curve, color }
  seq: 1, colorN: 0,
  interval: 4,             // 車の出現間隔（秒）
  weights: {},             // 車の種類ID -> 出現の重み（既定は 1）
  customs: [],             // 自分の車（保存用：{id,name,len,front,back,alpha,fmt,model,tex}）
  catOf: {},               // 車の id -> 分類名（未設定は「標準」「自分の車」）
  cats: [],                // 分類の名前（リストで追加したもの）
  cars: [],
  spawnAcc: 0,
  paused: false,
  parks: [],               // 駐車場（道の横に置く場所）
  parkSeq: 1,
  pcfg: { type: 'both', stopMin: 5, stopMax: 15, rnd: true, prob: 50, radius: 6 }   // 駐車の設定（次に置くものへ引き継ぐ）
};
const TP = { pend: null, mid: null, nextMid: false, color: null, undo: [], bus: false, parkOn: false };
let markersDirty = true, lastMarkerKey = '';

function nodeNear(p) {
  let best = null, bd = NODE_SNAP;
  for (const n of S.nodes.values()) {
    const d = Math.hypot(n.p.x - p.x, n.p.z - p.z);
    if (d < bd && Math.abs(n.p.y - p.y) < 1.2) { bd = d; best = n; }
  }
  return best;
}
function addNode(p) {
  const n = { id: S.seq++, p: p.clone(), kmh: DEF_KMH, out: [], in: [], w: {} };
  S.nodes.set(n.id, n);
  return n;
}
// 曲がりの急さで、少しだけ減速する（直線は 1）
function curveOf(pts, cum, len) {
  let maxAng = 0, prev = null;
  const step = 1;
  for (let s = 0; s < len; s += step) {
    const a = pointAt({ pts, cum, len }, s), b = pointAt({ pts, cum, len }, Math.min(len, s + step));
    const dx = b.x - a.x, dz = b.z - a.z;
    const L = Math.hypot(dx, dz);
    if (L < 1e-6) continue;
    const dir = [dx / L, dz / L];
    if (prev) {
      const dot = clampN(prev[0] * dir[0] + prev[1] * dir[1], -1, 1);
      maxAng = Math.max(maxAng, Math.acos(dot));
    }
    prev = dir;
  }
  const deg = maxAng * 180 / Math.PI;
  if (deg <= 40) return 1;
  return clampN(1 - (deg - 40) / 120 * 0.3, 0.7, 1);
}
function clampN(v, a, b) { return Math.max(a, Math.min(b, v)); }

function addEdge(a, b, pts, color, bus) {
  const arr = pts.map(q => [q.x, q.y, q.z]);
  arr[0] = [a.p.x, a.p.y, a.p.z];
  arr[arr.length - 1] = [b.p.x, b.p.y, b.p.z];
  const cum = [0];
  for (let i = 1; i < arr.length; i++) {
    cum[i] = cum[i - 1] + Math.hypot(arr[i][0] - arr[i - 1][0], arr[i][1] - arr[i - 1][1], arr[i][2] - arr[i - 1][2]);
  }
  const len = cum[cum.length - 1];
  if (len < 0.5) return null;
  const e = { id: S.seq++, a: a.id, b: b.id, pts: arr, cum, len, color, bus: !!bus };
  e.curve = curveOf(arr, cum, len);
  S.edges.set(e.id, e);
  a.out.push(e.id);
  b.in.push(e.id);
  a.w[e.id] = 1;
  markersDirty = true;
  return e;
}
function removeEdge(id) {
  const e = S.edges.get(id);
  if (!e) return;
  const a = S.nodes.get(e.a), b = S.nodes.get(e.b);
  if (a) { a.out = a.out.filter(x => x !== id); delete a.w[id]; }
  if (b) b.in = b.in.filter(x => x !== id);
  S.edges.delete(id);
  for (const c of S.cars) if (c.e === id) c.dead = true;
  S.parks = S.parks.filter(sp => { if (sp.e !== id) return true; if (sp.occ) sp.occ.dead = true; return false; });
  for (const n of [a, b]) if (n && !n.out.length && !n.in.length) S.nodes.delete(n.id);
  markersDirty = true;
}
function removeNode(id) {
  const n = S.nodes.get(id);
  if (!n) return;
  for (const eid of [...n.out, ...n.in]) removeEdge(eid);
  S.nodes.delete(id);
  markersDirty = true;
}

// 区間の上の位置（s はその区間の始点からの距離）
function pointAt(e, s) {
  const cum = e.cum, pts = e.pts;
  const ss = clampN(s, 0, e.len);
  let lo = 0, hi = cum.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] <= ss) lo = m; else hi = m; }
  const seg = (cum[hi] - cum[lo]) || 1e-6;
  const t = clampN((ss - cum[lo]) / seg, 0, 1);
  const a = pts[lo], b = pts[hi];
  const dx = b[0] - a[0], dz = b[2] - a[2];
  const L = Math.hypot(dx, dz) || 1;
  return { x: a[0] + (b[0] - a[0]) * t, y: a[1] + (b[1] - a[1]) * t, z: a[2] + (b[2] - a[2]) * t, hx: dx / L, hz: dz / L };
}
function nextColor() {
  const c = PALETTE[S.colorN % PALETTE.length];
  S.colorN++;
  return c;
}

// ============================================================
// 2. 保存・読み込み
// ============================================================
let saveTimer = 0;
function saveSoon() { clearTimeout(saveTimer); saveTimer = setTimeout(saveNow, 300); }
function saveNow() {
  const data = {
    seq: S.seq, colorN: S.colorN, interval: S.interval, weights: S.weights, catOf: S.catOf, cats: S.cats,
    nodes: [...S.nodes.values()].map(n => ({ id: n.id, p: [n.p.x, n.p.y, n.p.z], kmh: n.kmh, w: n.w,
      sp: n.sp ? { interval: n.sp.interval, busOn: n.sp.busOn, sw: n.sp.sw } : undefined })),
    edges: [...S.edges.values()].map(e => ({ id: e.id, a: e.a, b: e.b, pts: e.pts, color: e.color, bus: !!e.bus })),
    customs: S.customs,
    parks: S.parks.map(sp => ({ id: sp.id, e: sp.e, s: sp.s, side: sp.side, x: sp.x, y: sp.y, z: sp.z, ang: sp.ang, type: sp.type, rnd: sp.rnd, slope: sp.slope })),
    parkSeq: S.parkSeq, pcfg: S.pcfg
  };
  try { localStorage.setItem(KEY, JSON.stringify(data)); }
  catch (e) { toast2('保存できませんでした（容量の上限。自分の車のモデルが大きすぎるかもしれません）'); }
}
function loadNow() {
  let d = null;
  try { d = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { d = null; }
  if (!d) return;
  S.seq = d.seq || 1; S.colorN = d.colorN || 0; S.interval = d.interval || 4;
  S.weights = d.weights || {};
  S.catOf = d.catOf && typeof d.catOf === 'object' ? d.catOf : {};
  S.cats = Array.isArray(d.cats) ? d.cats.filter(x => typeof x === 'string' && x) : [];
  S.customs = Array.isArray(d.customs) ? d.customs : [];
  S.parkSeq = d.parkSeq || 1;
  S.pcfg = Object.assign({ type: 'both', stopMin: 5, stopMax: 15, rnd: true, prob: 50, radius: 6 }, d.pcfg || {});
  S.parks = (Array.isArray(d.parks) ? d.parks : []).map(p => Object.assign({}, p, { occ: null }));
  for (const n of d.nodes || []) {
    S.nodes.set(n.id, { id: n.id, p: new THREE.Vector3(n.p[0], n.p[1], n.p[2]), kmh: n.kmh || DEF_KMH, out: [], in: [], w: n.w || {}, sp: n.sp || null });
  }
  for (const e of d.edges || []) {
    const a = S.nodes.get(e.a), b = S.nodes.get(e.b);
    if (!a || !b) continue;
    const cum = [0];
    for (let i = 1; i < e.pts.length; i++) {
      cum[i] = cum[i - 1] + Math.hypot(e.pts[i][0] - e.pts[i - 1][0], e.pts[i][1] - e.pts[i - 1][1], e.pts[i][2] - e.pts[i - 1][2]);
    }
    const len = cum[cum.length - 1];
    const ed = { id: e.id, a: e.a, b: e.b, pts: e.pts, cum, len, color: e.color || '#ffffff', bus: !!e.bus };
    ed.curve = curveOf(ed.pts, cum, len);
    S.edges.set(ed.id, ed);
    a.out.push(ed.id);
    b.in.push(ed.id);
    if (a.w[ed.id] == null) a.w[ed.id] = 1;
  }
  S.parks = S.parks.filter(sp => S.edges.has(sp.e));          // 道がなくなった駐車場は捨てる
  markersDirty = true;
}

// ============================================================
// 3. 車の種類（標準の車 ＋ 自分の車）
// ============================================================
const variants = new Map();   // id -> { id, name, len, front, back, parts:[{geo,mat}], ims:[] , std }
function mergeBoxes(list) {
  const pos = [], nor = [], col = [], idx = [];
  for (const b of list) {
    const g = new THREE.BoxGeometry(b.w, b.h, b.d);
    const p = g.attributes.position.array, n = g.attributes.normal.array, ix = g.index.array;
    const base = pos.length / 3;
    for (let i = 0; i < p.length; i += 3) {
      pos.push(p[i] + b.x, p[i + 1] + b.y, p[i + 2] + b.z);
      nor.push(n[i], n[i + 1], n[i + 2]);
      col.push(b.c[0], b.c[1], b.c[2]);
    }
    for (let i = 0; i < ix.length; i++) idx.push(ix[i] + base);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  geo.setIndex(idx);
  return geo;
}
const RGB = hex => { const v = parseInt(hex.slice(1), 16); return [(v >> 16 & 255) / 255, (v >> 8 & 255) / 255, (v & 255) / 255]; };
// 標準の車（前は +Z 向き。車輪は地面につく）
function defaultSpecs() {
  const wheel = (x, z) => ({ w: 0.12, h: 0.26, d: 0.26, x, y: 0.13, z, c: RGB('#111111') });
  return [
    { id: 'd_sedan', name: 'セダン', len: 1.6, front: 0.8, back: 0.4, boxes: [
      { w: 0.8, h: 0.4, d: 1.6, x: 0, y: 0.32, z: 0, c: RGB('#3b7bd9') },
      { w: 0.7, h: 0.34, d: 0.8, x: 0, y: 0.69, z: -0.1, c: RGB('#1d2a3a') },
      wheel(0.42, 0.5), wheel(-0.42, 0.5), wheel(0.42, -0.5), wheel(-0.42, -0.5)] },
    { id: 'd_truck', name: 'トラック', len: 2.2, front: 1.2, back: 0.6, boxes: [
      { w: 0.9, h: 0.9, d: 1.4, x: 0, y: 0.6, z: -0.4, c: RGB('#f2f2f2') },
      { w: 0.9, h: 0.7, d: 0.6, x: 0, y: 0.45, z: 0.7, c: RGB('#d64545') },
      wheel(0.45, 0.7), wheel(-0.45, 0.7), wheel(0.45, -0.2), wheel(-0.45, -0.2), wheel(0.45, -0.7), wheel(-0.45, -0.7)] },
    { id: 'd_bus', name: 'バス', len: 2.6, front: 1.5, back: 0.6, bus: true, boxes: [
      { w: 0.9, h: 1.2, d: 2.4, x: 0, y: 0.7, z: 0, c: RGB('#f2c230') },
      { w: 0.92, h: 0.4, d: 2.0, x: 0, y: 1.05, z: 0, c: RGB('#2c3e50') },
      wheel(0.45, 0.8), wheel(-0.45, 0.8), wheel(0.45, -0.8), wheel(-0.45, -0.8)] }
  ];
}

function removeVariant(id) {
  const v = variants.get(id);
  if (v) for (const im of v.ims) scene.remove(im);
  variants.delete(id);
}
function makeVariant(id, name, len, front, back, parts, std) {
  const v = { id, name, len, front, back, parts, ims: [], std: !!std, bus: false };
  variants.set(id, v);
  return v;
}
function buildDefaults() {
  for (const sp of defaultSpecs()) {
    const dv = makeVariant(sp.id, sp.name, sp.len, sp.front, sp.back,
      [{ geo: mergeBoxes(sp.boxes), mat: new THREE.MeshLambertMaterial({ vertexColors: true }) }], true);
    dv.bus = !!sp.bus;
  }
}
// 自分の車（OBJ / FBX ＋ テクスチャ）。長い方向を前後（Z）にそろえ、指定の長さに合わせる
// ---- 3相の共通部品（自分の車・人の両方で使う）：モデル読み込み・MTL・テクスチャ ----
function parseMtl(text) {
  const map = new Map();
  let cur = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line[0] === '#') continue;
    const parts = line.split(/\s+/);
    const key = parts[0];
    if (key === 'newmtl') { cur = { name: line.slice(6).trim(), kd: null, map: null }; map.set(cur.name, cur); }
    else if (cur && key === 'Kd' && parts.length >= 4) cur.kd = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
    else if (cur && key === 'map_Kd') cur.map = line.split(/\s+/).pop().split(/[\\/]/).pop();
  }
  return map;
}
// モデル（OBJ / FBX の文字列）を読み、ルートを返す
function parseModelRoot(fmt, data) {
  let root = null;
  if (fmt === 'fbx') {
    if (!THREE.FBXLoader) throw new Error('FBXLoader なし');
    const bin = atob(data), u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    root = new THREE.FBXLoader().parse(u.buffer, '');
  } else {
    if (!THREE.OBJLoader) throw new Error('OBJLoader なし');
    root = new THREE.OBJLoader().parse(data);
  }
  root.updateMatrixWorld(true);
  return root;
}
// アップロードされた画像（名前→テクスチャ）
async function loadTextures(texs) {
  const out = new Map();
  for (const t of texs || []) {
    try {
      const tex = await loadTexture(t.data);
      out.set(t.name.toLowerCase(), tex);
    } catch (e) { /* 読めない画像は無視 */ }
  }
  return out;
}
function texFor(texMap, fileName) {
  if (!fileName) return null;
  return texMap.get(String(fileName).toLowerCase()) || null;
}
function firstTex(texMap) { return texMap.size ? [...texMap.values()][0] : null; }
window.VoxelModels = { parseMtl, parseModelRoot, loadTextures, texFor, firstTex };

function loadTexture(dataUrl) {
  return new Promise((res, rej) => {
    new THREE.TextureLoader().load(dataUrl, t => {
      t.magFilter = THREE.NearestFilter; t.minFilter = THREE.LinearFilter; t.generateMipmaps = false;
      res(t);
    }, undefined, rej);
  });
}
// 自分の車：長い方向を前後（Z）にそろえ、長さ × スケール倍率に合わせる。MTLの色・テクスチャを反映
async function buildCustom(rec) {
  const root = parseModelRoot(rec.fmt, rec.model);
  const texMap = await loadTextures(rec.texs || []);
  const mtl = rec.mtl ? window.VoxelModels.parseMtl(rec.mtl) : null;
  const parts = [];
  root.traverse(m => {
    if (!m.isMesh || !m.geometry) return;
    const g = m.geometry.clone();
    g.applyMatrix4(m.matrixWorld);
    const matName = m.material && !Array.isArray(m.material) ? m.material.name : '';
    const info = mtl && matName ? mtl.get(matName) : null;
    let tex = info && info.map ? texFor(texMap, info.map) : null;
    if (!tex && (!info || !info.map) && !/^(solid|glow|glass)_/.test(matName)) tex = firstTex(texMap);
    const kd = info && info.kd ? new THREE.Color(info.kd[0], info.kd[1], info.kd[2]) : null;
    const mat = new THREE.MeshLambertMaterial({ side: THREE.DoubleSide, color: kd || (tex ? 0xffffff : 0xbbbbbb) });
    if (tex) {
      mat.map = tex;
      if (rec.alpha === 'glow') { mat.emissive = new THREE.Color(0xffffff); mat.emissiveMap = tex; mat.emissiveIntensity = 1; }
      else mat.alphaTest = 0.3;                                 // 半透明部分をそのまま透かす
    }
    // ブロックから作った車のマテリアル（名前の接頭辞で、発光・半透明にする）
    if (matName.indexOf('glow_') === 0) { mat.emissive = mat.color.clone(); mat.emissiveIntensity = 1; }
    if (matName.indexOf('glass_') === 0) { mat.transparent = true; mat.opacity = 0.45; mat.depthWrite = false; }
    parts.push({ geo: g, mat });
  });
  if (!parts.length) throw new Error('メッシュが見つかりません');
  const box = new THREE.Box3();
  for (const p of parts) { p.geo.computeBoundingBox(); box.union(p.geo.boundingBox); }
  let size = box.getSize(new THREE.Vector3());
  if (size.x > size.z) {
    const R = new THREE.Matrix4().makeRotationY(Math.PI / 2);
    for (const p of parts) p.geo.applyMatrix4(R);
    box.makeEmpty();
    for (const p of parts) { p.geo.computeBoundingBox(); box.union(p.geo.boundingBox); }
    size = box.getSize(new THREE.Vector3());
  }
  const k = (rec.len * (rec.scale || 1)) / Math.max(0.01, size.z);
  const c = box.getCenter(new THREE.Vector3());
  const M = new THREE.Matrix4().makeTranslation(-c.x, -box.min.y, -c.z).premultiply(new THREE.Matrix4().makeScale(k, k, k));
  for (const p of parts) p.geo.applyMatrix4(M);
  // 同じ名前の車を作り直すときは、古い描画物を外す
  removeVariant('c_' + rec.id);
  const cv = makeVariant('c_' + rec.id, rec.name, rec.len * (rec.scale || 1), rec.front, rec.back, parts, false);
  cv.bus = !!rec.bus;
  return cv;
}
async function buildAllCustoms() {
  for (const rec of S.customs) {
    if (!rec.texs) rec.texs = rec.tex ? [{ name: 'texture.png', data: rec.tex }] : [];
    if (rec.scale == null) rec.scale = 1;
    if (variants.has('c_' + rec.id)) continue;
    try { await buildCustom(rec); }
    catch (e) { console.error(e); toast2('「' + rec.name + '」の車を読み込めませんでした'); }
  }
}

// ============================================================
// 4. 操作（道具の使い方）
// ============================================================
let toastTimer = 0;
function toast2(msg) {
  const el = document.getElementById('extToast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 1800);
}
function holding() { return HOTBAR[selIdx] === T_TRAFFIC; }
function snapP(g) {
  const gr = VR.getGrid() || 1;
  const off = VR.getOffset() || 0;
  const y = g.y + off;
  return new THREE.Vector3(
    gr > 0 ? Math.round(g.x / gr) * gr : g.x,
    gr > 0 ? Math.round(y / gr) * gr : y,
    gr > 0 ? Math.round(g.z / gr) * gr : g.z);
}
function groundP() {
  const g = VR.surfacePoint();
  return g ? snapP(g) : null;
}

// 地面をタップ：道路と同じ（始点 → 中間点（任意）→ 終点）。繋ぎ目の上なら、そこに繋がる
function tapGround() {
  const p = groundP();
  if (!p) { toast2('地面に向けてタップしてください'); return; }
  if (TP.parkOn) { placePark(p); return; }
  const hit = nodeNear(p);
  if (!TP.pend) {
    if (hit && hit.out.length >= 2) { openNodePanel(hit.id); return; }   // 分岐の中心点 → 確率の設定
    if (hit) {
      TP.pend = { node: hit.id, p: hit.p.clone() };
      toast2('繋ぎ目から伸ばします。次の点をタップ');
    } else {
      TP.pend = { node: null, p: p.clone() };
      toast2('始点を指定しました。（中間点は「中間点」ボタン）終点をタップ');
    }
    if (!TP.color) TP.color = hit && hit.out.length ? S.edges.get(hit.out[0]).color : nextColor();
    return;
  }
  if (TP.nextMid) {
    if (TP.pend.p.distanceTo(p) < 0.5) { toast2('中間点は始点から離して置いてください'); return; }
    TP.mid = p.clone();
    TP.nextMid = false;
    toast2('中間点を置きました。終点をタップ');
    return;
  }
  const to = hit ? { node: hit.id, p: hit.p.clone() } : { node: null, p: p.clone() };
  if (TP.pend.p.distanceTo(to.p) < 0.5) { toast2('もう少し離して置いてください'); return; }
  const samples = VR.computePath({ p: TP.pend.p }, { p: to.p }, TP.mid);
  if (!samples.length) { toast2('ルートが短すぎます'); return; }
  const created = [];
  const a = TP.pend.node != null ? S.nodes.get(TP.pend.node) : (() => { const n = addNode(TP.pend.p); created.push(n.id); return n; })();
  const b = to.node != null ? S.nodes.get(to.node) : (() => { const n = addNode(to.p); created.push(n.id); return n; })();
  const e = addEdge(a, b, samples.map(s => s.mid), TP.color, TP.bus);
  if (!e) { for (const id of created) S.nodes.delete(id); toast2('ルートが短すぎます'); return; }
  TP.undo.push({ edge: e.id, nodes: created });
  TP.pend = { node: b.id, p: b.p.clone() };       // 続けて伸ばせる
  TP.mid = null;
  saveSoon();
}
function undoLast() {
  const u = TP.undo.pop();
  if (!u) { toast2('戻せるものがありません'); return; }
  removeEdge(u.edge);
  for (const id of u.nodes) { const n = S.nodes.get(id); if (n && !n.out.length && !n.in.length) S.nodes.delete(id); }
  TP.pend = null; TP.mid = null; TP.nextMid = false; TP.color = null;
  markersDirty = true;
  saveSoon();
  toast2('1つ戻しました');
}

// 長押し：繋ぎ目なら設定パネル、道からなければ近い区間を消す
function holdAt() {
  const p = groundP();
  if (!p) return;
  if (TP.parkOn) { if (!removePark(p)) toast2('その近くに駐車場はありません'); return; }
  const hit = nodeNear(p);
  if (hit) { openNodePanel(hit.id); return; }
  let best = null, bd = 1.0;
  for (const e of S.edges.values()) {
    for (let s = 0; s <= e.len; s += 0.5) {
      const q = pointAt(e, s);
      const d = Math.hypot(q.x - p.x, q.z - p.z);
      if (d < bd && Math.abs(q.y - p.y) < 1.5) { bd = d; best = e; }
    }
  }
  if (best) {
    removeEdge(best.id);
    saveSoon();
    toast2('ルートの区間を消しました');
  }
}

// ============================================================
// 5. 車の動き
// ============================================================
function edgeSpeed(e) {
  const a = S.nodes.get(e.a);
  return kmhToBps(a ? a.kmh : DEF_KMH) * e.curve;
}
// 出現地点（車が出てくる入り口）ごとの設定。未設定の地点は、今までの全体の設定を使う
function nodeSp(n) {
  if (!n.sp) n.sp = { interval: S.interval, busOn: true, sw: {}, acc: 0 };
  return n.sp;
}
function spawnOne(n) {
  const sp = nodeSp(n);
  const ready = [...variants.values()].filter(v => sp.busOn || !v.bus);
  if (!ready.length) return;
  if (S.cars.length >= MAX_CARS) return;
  // 出現の重み（この地点の設定。なければ全体の設定）
  const wOf = v => sp.sw[v.id] != null ? sp.sw[v.id] : (S.weights[v.id] == null ? 1 : S.weights[v.id]);
  let tot = 0;
  const ws = ready.map(v => { const w = wOf(v); tot += w; return w; });
  let r = Math.random() * tot, vi = 0;
  for (; vi < ws.length - 1; vi++) { if (r < ws[vi]) break; r -= ws[vi]; }
  const v = ready[vi];
  const eid = pickOut(n, !!v.bus);
  if (!eid) return;                                  // 一般車が出られる道がない（専用ラインだけ）
  const e = S.edges.get(eid);
  if (!e) return;
  // 出た直後に、同じ区間に車がいれば出さない
  for (const c of S.cars) if (!c.park && c.e === eid && c.s < v.len + 0.8) return;
  S.cars.push({ vid: v.id, e: eid, s: 0, sp: 0, blocked: false, dead: false, seen: {} });
}
// 次に進む区間を、重みで選ぶ。バスは、専用ラインがあればそれを優先。一般車は、専用ラインを通らない
function pickOut(node, bus) {
  const ok = node.out.filter(id => { const e = S.edges.get(id); return !!e && (bus || !e.bus); });
  let pool = ok;
  if (bus) { const lane = ok.filter(id => S.edges.get(id).bus); if (lane.length) pool = lane; }
  if (!pool.length) return null;
  let tot = 0;
  const ws = pool.map(id => { const w = node.w[id] == null ? 1 : node.w[id]; tot += w; return w; });
  if (tot <= 0) return pool[0];
  let r = Math.random() * tot;
  for (let i = 0; i < pool.length; i++) { if (r < ws[i]) return pool[i]; r -= ws[i]; }
  return pool[pool.length - 1];
}
function simulate(dt) {
  stepParks(dt);
  // 区間ごとの車（先頭が小さい s の順＝後ろから）
  const byEdge = new Map();
  for (const c of S.cars) {
    if (c.dead || c.park) continue;
    let l = byEdge.get(c.e);
    if (!l) { l = []; byEdge.set(c.e, l); }
    l.push(c);
  }
  for (const l of byEdge.values()) l.sort((a, b) => b.s - a.s);     // 先頭（s が大きい）から
  const V = id => variants.get(id);
  for (const c of S.cars) {
    if (c.dead || c.park) continue;
    const e = S.edges.get(c.e);
    if (!e) { c.dead = true; continue; }
    const v = V(c.vid);
    const myLen = v ? v.len : 1.6, myFront = v ? v.front : 0.8;
    const list = byEdge.get(c.e) || [];
    const idx = list.indexOf(c);
    // 前の車（同じ区間、または次の区間の先頭）
    let gap = Infinity, lead = null;
    if (idx > 0) { lead = list[idx - 1]; gap = lead.s - c.s; }
    else {
      const nd = S.nodes.get(e.b);
      if (nd) for (const oid of nd.out) {
        const l2 = byEdge.get(oid);
        if (!l2 || !l2.length) continue;
        const first = l2[l2.length - 1];
        const d = (e.len - c.s) + first.s;
        if (d < gap) { gap = d; lead = first; }
      }
    }
    let blocked = false;
    if (lead) {
      const lv = V(lead.vid);
      const lLen = lv ? lv.len : 1.6, lBack = lv ? lv.back : 0.4;
      const free = gap - (myLen / 2 + lLen / 2);
      const need = myFront + lBack;
      blocked = c.blocked ? free < need + 0.3 : free < need;     // 少しだけ余裕を持って再発進
    }
    // 合流：他の入口から、先に着く車がいれば待つ
    if (!blocked && e.len - c.s < 5) {
      const nd = S.nodes.get(e.b);
      const dc = e.len - c.s;
      if (nd) for (const iid of nd.in) {
        if (iid === c.e) continue;
        const ie = S.edges.get(iid);
        if (!ie) continue;
        for (const o of S.cars) {
          if (o.dead || o.park || o.e !== iid) continue;
          const dn = ie.len - o.s;
          const ov = V(o.vid);
          const oBack = ov ? ov.back : 0.4;
          const oBus = !!(ov && ov.bus), myBus = !!(v && v.bus);
          // 一般車は、もう交差点に入っている車は譲らない（譲り合いで止まるのを防ぐ）。近づいてくるバスには譲る
          const extra = (!myBus && oBus && dc > 1.5) ? 4 : 0;
          if (dn < dc + extra && dn < myFront + oBack + 1.2) { blocked = true; break; }
        }
        if (blocked) break;
      }
    }
    c.blocked = blocked;
    if (!blocked && tryPark(c, v)) continue;                    // 駐車場に入る（この回は進まない）
    const target = blocked ? 0 : edgeSpeed(e);
    const dv = target - c.sp;
    c.sp += clampN(dv, -3.2 * dt, 2.0 * dt);                     // 滑らかに加速・減速
    if (c.sp < 0) c.sp = 0;
    c.s += c.sp * dt;
    let cur = e;
    while (c.s >= cur.len && !c.dead) {
      const nd = S.nodes.get(cur.b);
      if (!nd || !nd.out.length) { c.dead = true; break; }        // ルートの終点に着いたら消す
      const next = S.edges.get(pickOut(nd, !!(v && v.bus)));
      if (!next) { c.dead = true; break; }
      c.s -= cur.len;                                             // 次の区間へ、はみ出した分を持ち越す
      c.e = next.id;
      cur = next;
    }
  }
  S.cars = S.cars.filter(c => !c.dead);
}

// ============================================================
// 5b. 駐車場（道の横に置く。両併用／自動車専用／バス専用）
//  ・道具の「駐車場：置く」をONにして、道の横をタップ → 駐車場を置く（長押しで消す）
//  ・走っている車が、手前の「見つける距離」に入ったら、確率で道から駐車場へ入る
//  ・停まる時間は設定の範囲からランダム。向きは既定でランダム（OFFで道と平行）
//  ・駐車中の車は道の上にいないので、後ろの車をふさがない。占有中の場所は使わない
//  ・坂の上に置いた駐車場にはオレンジの目印が付く
//  ・駐車の状態はこの端末だけで計算し、ほかの人へは送らない（通信量を増やさない）
// ============================================================
const PK_TYPE_NAME = { both: '両併用', car: '自動車専用', bus: 'バス専用' };
const PK_COL = { both: '#7ddc6a', car: '#5ad2ff', bus: '#ffb347' };
const PK_OFF = 1.7;        // 道の中心から駐車場の中心まで（車線の外側）
const PK_REACH = 8;        // 道からこの距離以内でなければ置けない
const PK_IN_T = 1.6;       // 入る動きの秒数
const PK_OUT_T = 1.6;      // 出る動きの秒数
const PK_SAFE = 2.5;       // 道へ戻るとき、この距離の中に車がいれば待つ
const hPark = { im: null, cap: 0 };

// 道の上の位置（車線の側。renderCars と同じ計算）
function roadPos(e, s) {
  const q = pointAt(e, s);
  return { x: q.x - q.hz * LANE, y: q.y, z: q.z + q.hx * LANE, ang: Math.atan2(q.hx, q.hz) };
}
// 一番近い道の上の点（maxD 以内）
function nearestRoad(p, maxD) {
  let best = null, bd = maxD;
  for (const e of S.edges.values()) {
    for (let s = 0; s <= e.len + 0.01; s += 0.5) {
      const ss = Math.min(s, e.len);
      const q = pointAt(e, ss);
      const d = Math.hypot(q.x - p.x, q.z - p.z);
      if (d < bd && Math.abs(q.y - p.y) < 3) { bd = d; best = { e, s: ss, q }; }
    }
  }
  return best;
}
function parkTypeOK(sp, v) {
  const bus = !!(v && v.bus);
  if (sp.type === 'both') return true;
  if (sp.type === 'bus') return bus;
  return !bus;
}

// 駐車場を置く（今の設定の種類・向きで。設定は次の駐車場にも引き継ぐ）
function placePark(p) {
  const hit = nearestRoad(p, PK_REACH);
  if (!hit) { toast2('道の近く（' + PK_REACH + 'マス以内）をタップしてください'); return; }
  const { e, s, q } = hit;
  // タップした側（道の右側か左側か）に置く
  const side = ((p.x - q.x) * -q.hz + (p.z - q.z) * q.hx) >= 0 ? 1 : -1;
  const x = q.x + side * (-q.hz) * PK_OFF, z = q.z + side * q.hx * PK_OFF;
  for (const k of S.parks) if (Math.hypot(k.x - x, k.z - z) < 1.5) { toast2('そこには、もう駐車場があります'); return; }
  const a = pointAt(e, Math.max(0, s - 1.5)), b = pointAt(e, Math.min(e.len, s + 1.5));
  const slope = Math.abs(a.y - b.y) > 0.5;
  const sp = {
    id: S.parkSeq++, e: e.id, s, side, x, y: q.y, z,
    ang: Math.atan2(q.hx, q.hz),
    type: S.pcfg.type, rnd: !!S.pcfg.rnd, slope, occ: null
  };
  S.parks.push(sp);
  saveSoon();
  toast2(PK_TYPE_NAME[sp.type] + 'の駐車場を置きました' + (slope ? '（坂：オレンジの目印）' : ''));
}
// 長押しで、近くの駐車場を消す（中に車がいれば、その車も消える）
function removePark(p) {
  let best = null, bd = 1.5;
  for (const sp of S.parks) {
    const d = Math.hypot(sp.x - p.x, sp.z - p.z);
    if (d < bd) { bd = d; best = sp; }
  }
  if (!best) return false;
  if (best.occ) best.occ.dead = true;
  S.parks = S.parks.filter(sp => sp !== best);
  saveSoon();
  toast2('駐車場を消しました');
  return true;
}

// 走っている車が、手前の駐車場を見つけたら、確率で入る（一台が一か所につき一回だけ判定）
function tryPark(c, v) {
  if (!S.parks.length) return false;
  const here = roadPos(S.edges.get(c.e), c.s);
  if (!inLoaded(here.x, here.y, here.z)) return false;     // 読み込んでいる範囲の中だけ判定する
  const R = S.pcfg.radius;
  c.seen = c.seen || {};
  for (const sp of S.parks) {
    if (sp.occ || sp.e !== c.e || c.seen[sp.id]) continue;
    const d = sp.s - c.s;
    if (d < 0 || d > R) continue;
    if (!parkTypeOK(sp, v)) continue;
    c.seen[sp.id] = 1;
    if (Math.random() * 100 >= S.pcfg.prob) continue;
    startPark(c, sp);
    return true;
  }
  return false;
}
function startPark(c, sp) {
  const cur = roadPos(S.edges.get(c.e), c.s);
  const cfg = S.pcfg;
  const lo = Math.max(0, cfg.stopMin), hi = Math.max(lo, cfg.stopMax);
  c.park = {
    sp, ph: 'in', t: 0,
    wait: lo + Math.random() * (hi - lo),
    from: { x: cur.x, y: cur.y, z: cur.z },
    to: { x: sp.x, y: sp.y, z: sp.z },
    cur: { x: cur.x, y: cur.y, z: cur.z },
    ang: sp.rnd ? (Math.random() * 2 - 1) * Math.PI : sp.ang,   // 向き：ランダム or 道と平行
    exitAng: cur.ang, exitE: null, exitS: 0
  };
  c.sp = 0;
  sp.occ = c;
}
// 道へ戻れるか（戻る先の近くに、ほかの車がいないか）
function roadBusy(eid, s, self) {
  for (const o of S.cars) {
    if (o === self || o.dead || o.park || o.e !== eid) continue;
    if (Math.abs(o.s - s) < PK_SAFE) return true;
  }
  return false;
}
// 駐車中の車の動き：入る → 停まる → 出る（道へ戻る）
function stepParks(dt) {
  for (const c of S.cars) {
    const P = c.park;
    if (!P || c.dead) continue;
    if (!S.edges.get(P.sp.e) || !S.parks.includes(P.sp)) { c.dead = true; continue; }
    if (P.ph === 'in') {
      P.t += dt;
      const k = Math.min(1, P.t / PK_IN_T);
      P.cur = { x: P.from.x + (P.to.x - P.from.x) * k, y: P.from.y + (P.to.y - P.from.y) * k, z: P.from.z + (P.to.z - P.from.z) * k };
      if (k >= 1) { P.ph = 'wait'; P.t = 0; P.cur = Object.assign({}, P.to); }
    } else if (P.ph === 'wait') {
      P.t += dt;
      if (P.t >= P.wait) {
        const e = S.edges.get(P.sp.e);
        const s2 = Math.min(e.len, P.sp.s + 3);
        const r = roadPos(e, s2);
        P.exitE = e.id; P.exitS = s2;
        P.exitAng = r.ang;
        P.from = Object.assign({}, P.cur);
        P.to = { x: r.x, y: r.y, z: r.z };
        P.ph = 'out'; P.t = 0;
      }
    } else if (P.ph === 'out') {
      P.t += dt;
      const k = Math.min(1, P.t / PK_OUT_T);
      P.cur = { x: P.from.x + (P.to.x - P.from.x) * k, y: P.from.y + (P.to.y - P.from.y) * k, z: P.from.z + (P.to.z - P.from.z) * k };
      if (k >= 1 && !roadBusy(P.exitE, P.exitS, c)) {
        c.e = P.exitE; c.s = P.exitS; c.sp = 0; c.blocked = false;
        c.park = null;
        P.sp.occ = null;
      }
    }
  }
}

// 駐車場の目印（空きは種類の色、占有は赤、坂はオレンジの柱）
function updateParkMarkers(show) {
  if (!show || !S.parks.length) { fillIM(hPark, boxGeo, markMat, []); return; }
  const list = [];
  const red = new THREE.Color('#ff5a5a'), orange = new THREE.Color('#ff9800');
  for (const sp of S.parks) {
    if (!inLoaded(sp.x, sp.y, sp.z)) continue;
    mq.setFromAxisAngle(mp.set(0, 1, 0), sp.ang);
    mk.compose(mp.set(sp.x, sp.y + 0.1, sp.z), mq, ms.set(1.6, 0.12, 2.6));
    list.push({ m: mk.clone(), c: sp.occ ? red : new THREE.Color(PK_COL[sp.type] || '#ffffff') });
    if (sp.slope) {
      mk.compose(mp.set(sp.x, sp.y + 0.6, sp.z), mq, ms.set(0.5, 0.9, 0.5));
      list.push({ m: mk.clone(), c: orange });
    }
  }
  fillIM(hPark, boxGeo, markMat, list);
}

// 駐車場の設定（種類・停まる時間・確率・見つける距離・向き）。変えたら保存し、次に置くものへ引き継ぐ
function openParkSet() {
  const c = S.pcfg;
  openP('pset', `
    <h2>駐車場の設定</h2>
    <div class="rowv">停まる時間 <input id="pkMin" type="number" min="0" step="1" value="${c.stopMin}" style="width:64px"> 〜
      <input id="pkMax" type="number" min="0" step="1" value="${c.stopMax}" style="width:64px"> 秒（ランダム）</div>
    <div class="rowv">停まる確率 <input id="pkProb" type="number" min="0" max="100" step="5" value="${c.prob}" style="width:64px"> %（見つけたとき）</div>
    <div class="rowv">見つける距離 <input id="pkRad" type="number" min="1" max="30" step="1" value="${c.radius}" style="width:64px"> マス（手前から）</div>
    <div class="rowv"><label><input type="checkbox" id="pkRnd" ${c.rnd ? 'checked' : ''}> 停める向きはランダム（OFFで道と平行）</label></div>
    <div class="rowv">次に置く駐車場の種類 <select id="pkType">
      ${['both', 'car', 'bus'].map(t => `<option value="${t}" ${c.type === t ? 'selected' : ''}>${PK_TYPE_NAME[t]}</option>`).join('')}
    </select></div>
    <p class="note">駐車場：${S.parks.length}か所（両併用・自動車専用・バス専用）。駐車中の車は道をふさがず、占有中の場所は使われません。坂の上の駐車場にはオレンジの目印が付きます。設定は保存され、次に置く駐車場へ引き継がれます。</p>
    <div class="rowv"><button class="btn" data-a="close">閉じる</button></div>`);
  const bind = (id, fn) => document.getElementById(id).addEventListener('change', e => { fn(e.target); saveSoon(); });
  bind('pkMin', el => { c.stopMin = clampN(Number(el.value) || 0, 0, 600); c.stopMax = Math.max(c.stopMax, c.stopMin); });
  bind('pkMax', el => { c.stopMax = clampN(Number(el.value) || 0, c.stopMin, 600); });
  bind('pkProb', el => { c.prob = clampN(Number(el.value) || 0, 0, 100); });
  bind('pkRad', el => { c.radius = clampN(Number(el.value) || 1, 1, 30); });
  bind('pkRnd', el => { c.rnd = !!el.checked; });
  bind('pkType', el => { c.type = el.value; });
  panel.querySelector('[data-a="close"]').addEventListener('click', closeP);
}

// ============================================================
// 6. 描画（インスタンス描画。読み込み範囲の外は描かない）
// ============================================================
const inLoaded = (x, y, z) => inRange(Math.floor(x / CS), Math.floor(z / CS), curPcx, curPcz, RD) &&
  Math.abs(Math.floor(y / CS) - curPcy) <= RD;

const carMatBase = new THREE.Matrix4(), carTmp = new THREE.Matrix4(), carQ = new THREE.Quaternion(), carP = new THREE.Vector3(), carS = new THREE.Vector3(1, 1, 1);
function ensureInstances(v) {
  if (v.ims.length) return;
  v.ims = v.parts.map(pt => {
    const im = new THREE.InstancedMesh(pt.geo, pt.mat, MAX_CARS);
    im.frustumCulled = false;
    im.castShadow = false;
    im.receiveShadow = false;
    im.count = 0;
    im.userData.sharedGeo = true;
    scene.add(im);
    return im;
  });
}
function renderCars() {
  const groups = new Map();
  for (const c of S.cars) {
    if (c.dead) continue;
    let g = groups.get(c.vid);
    if (!g) { g = []; groups.set(c.vid, g); }
    g.push(c);
  }
  for (const v of variants.values()) {
    if (!v.parts.length) continue;
    ensureInstances(v);
    const list = groups.get(v.id) || [];
    let n = 0;
    for (const c of list) {
      let x, y, z, ang;
      if (c.park) {
        const P = c.park;
        x = P.cur.x; y = P.cur.y; z = P.cur.z;
        ang = P.ph === 'out' ? P.exitAng : P.ang;
      } else {
        const e = S.edges.get(c.e);
        if (!e) continue;
        const q = pointAt(e, c.s);
        // 車線（進行方向の右寄り）
        x = q.x + (-q.hz) * LANE; z = q.z + q.hx * LANE; y = q.y;
        ang = Math.atan2(q.hx, q.hz);
      }
      if (!inLoaded(x, y, z)) continue;                           // 範囲の外は描かない（計算は続ける）
      if (n >= MAX_CARS) break;
      carQ.setFromAxisAngle(carP.set(0, 1, 0), ang);
      carP.set(x, y + 0.04, z);
      carTmp.compose(carP, carQ, carS);
      for (const im of v.ims) im.setMatrixAt(n, carTmp);
      n++;
    }
    for (const im of v.ims) { im.count = n; im.instanceMatrix.needsUpdate = true; }
  }
}

// ルートマーカー（太い色の線）と繋ぎ目の球
const boxGeo = new THREE.BoxGeometry(1, 1, 1);
const sphGeo = new THREE.SphereGeometry(0.3, 10, 8);
const markMat = new THREE.MeshLambertMaterial({ color: 0xffffff });
const jointMat = new THREE.MeshLambertMaterial({ color: 0xffffff });
const pendMat = new THREE.MeshLambertMaterial({ color: 0xffffff, transparent: true, opacity: 0.55, depthWrite: false });
const mk = new THREE.Matrix4(), mq = new THREE.Quaternion(), mp = new THREE.Vector3(), ms = new THREE.Vector3(), mcol = new THREE.Color();
// 描画物を作り直さず、数が増えたときだけ大きいものに替える
function fillIM(h, geo, mat, list) {
  if (!list.length) { if (h.im) h.im.count = 0; return; }
  if (!h.im || h.cap < list.length) {
    if (h.im) scene.remove(h.im);
    h.cap = Math.max(64, list.length * 2);
    h.im = new THREE.InstancedMesh(geo, mat, h.cap);
    h.im.frustumCulled = false;
    h.im.userData.sharedGeo = true;
    scene.add(h.im);
  }
  const im = h.im;
  list.forEach((it, i) => { im.setMatrixAt(i, it.m); im.setColorAt(i, it.c); });
  im.count = list.length;
  im.instanceMatrix.needsUpdate = true;
  if (im.instanceColor) im.instanceColor.needsUpdate = true;
}
const hMark = { im: null, cap: 0 }, hJoint = { im: null, cap: 0 }, hPend = { im: null, cap: 0 };
function rebuildMarkers() {
  const boxes = [], joints = [];
  for (const e of S.edges.values()) {
    const c = new THREE.Color(e.color);
    for (let s = 0; s < e.len; s += 0.5) {
      const s2 = Math.min(e.len, s + 0.5);
      const a = pointAt(e, s), b = pointAt(e, s2);
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2 + 0.12, mz = (a.z + b.z) / 2;
      if (!inLoaded(mx, my, mz)) continue;
      const seg = s2 - s + 0.03;
      mq.setFromAxisAngle(mp.set(0, 1, 0), Math.atan2(b.x - a.x, b.z - a.z));
      mk.compose(mp.set(mx, my, mz), mq, ms.set(0.42, 0.22, seg));
      boxes.push({ m: mk.clone(), c });
    }
  }
  for (const n of S.nodes.values()) {
    if (!inLoaded(n.p.x, n.p.y, n.p.z)) continue;
    const branch = n.out.length >= 2;
    const r = branch ? 0.5 : 0.3;
    const col = branch ? new THREE.Color('#ffd54a') : (n.out.length ? new THREE.Color(S.edges.get(n.out[0]).color) : new THREE.Color(S.edges.get(n.in[0]) ? S.edges.get(n.in[0]).color : '#ffffff'));
    mk.compose(mp.set(n.p.x, n.p.y + 0.12, n.p.z), mq.set(0, 0, 0, 1), ms.set(r, r, r));
    joints.push({ m: mk.clone(), c: col });
  }
  fillIM(hMark, boxGeo, markMat, boxes);
  fillIM(hJoint, sphGeo, jointMat, joints);
}
function drawPending(g) {
  if (!TP.pend || !g) { hPend.im && (hPend.im.count = 0); return; }
  const samples = VR.computePath({ p: TP.pend.p }, { p: g }, TP.mid);
  const list = [];
  const col = new THREE.Color(TP.color || '#ffffff');
  for (let i = 0; i < samples.length; i += 2) {
    const q = samples[i].mid;
    const t = samples[i].tan;
    mq.setFromAxisAngle(mp.set(0, 1, 0), Math.atan2(t.x, t.z));
    mk.compose(mp.set(q.x, q.y + 0.12, q.z), mq, ms.set(0.42, 0.22, 1.0));
    list.push({ m: mk.clone(), c: col });
  }
  fillIM(hPend, boxGeo, pendMat, list);
}

let markVisible = false, markChunkKey = '';
function updateMarkers() {
  const show = holding() && started && !menuOpen && !paused;
  updateParkMarkers(show);
  if (!show) {
    if (markVisible) {
      for (const h of [hMark, hJoint, hPend]) if (h.im) h.im.visible = false;
      markVisible = false;
    }
    return;
  }
  const key = curPcx + ',' + curPcy + ',' + curPcz;
  if (!markVisible || markersDirty || key !== markChunkKey) {
    rebuildMarkers();
    markersDirty = false;
    markChunkKey = key;
  }
  markVisible = true;
  for (const h of [hMark, hJoint, hPend]) if (h.im) h.im.visible = true;
  const g = groundP();
  drawPending(TP.pend && g ? g : null);
}

// ============================================================
// 7. 画面の表示（HUD・パネル）
// ============================================================
const css = document.createElement('style');
css.textContent = `
  #trHud{position:fixed;left:50%;top:92px;transform:translateX(-50%);z-index:6;display:none;flex-direction:column;align-items:center;gap:4px;pointer-events:none}
  #trHud.show{display:flex}
  #trHud .row{display:flex;gap:4px;pointer-events:auto;flex-wrap:wrap;justify-content:center}
  #trHud .tbtn{background:rgba(0,0,0,.55);color:#fff;border:1px solid rgba(255,255,255,.35);border-radius:8px;padding:6px 9px;font-size:12px;cursor:pointer}
  #trHud .info{color:#fff;font-size:11px;text-shadow:0 1px 2px #000;background:rgba(0,0,0,.35);border-radius:6px;padding:2px 6px}
  #trPanel{position:fixed;inset:0;background:rgba(0,0,0,.55);display:none;align-items:center;justify-content:center;z-index:40}
  #trPanel.show{display:flex}
  #trPanel .box{background:#1b2530;color:#fff;border-radius:10px;padding:14px;width:min(94vw,520px);max-height:92vh;overflow:auto;box-sizing:border-box;font-size:13px}
  #trPanel h2{margin:0 0 8px;font-size:16px}
  #trPanel h3{margin:12px 0 4px;font-size:14px;color:#ffd54a}
  #trPanel .btn{background:#2e4a66;color:#fff;border:none;border-radius:6px;padding:6px 10px;cursor:pointer;font-size:12px;margin:2px}
  #trPanel .btn.danger{background:#7a2e2e}
  #trPanel input,#trPanel select{background:#14202e;color:#fff;border:1px solid rgba(255,255,255,.3);border-radius:5px;padding:3px 4px;font-size:12px}
  #trPanel .note{color:#9fb3c8;font-size:11px;line-height:1.5}
  #trPanel .rowv{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin:4px 0}
`;
document.head.appendChild(css);

const hud = document.createElement('div');
hud.id = 'trHud';
hud.innerHTML = `
  <div class="row">
    <button class="tbtn" data-a="mid">中間点</button>
    <button class="tbtn" data-a="stop">ここで止める</button>
    <button class="tbtn" data-a="undo">1つ戻す</button>
    <button class="tbtn" data-a="busline">バスライン：OFF</button>
    <button class="tbtn" data-a="set">車・出現の設定</button>
    <button class="tbtn" data-a="park">駐車場：OFF</button>
    <button class="tbtn" data-a="pset">駐車場の設定</button>
  </div>
  <div class="info" id="trInfo"></div>`;
document.body.appendChild(hud);
hud.addEventListener('click', e => {
  const b = e.target.closest('[data-a]');
  if (!b) return;
  const a = b.dataset.a;
  if (a === 'mid') { if (TP.pend) { TP.nextMid = true; toast2('中間点をタップしてください'); } else toast2('先に始点をタップしてください'); }
  else if (a === 'stop') { TP.pend = null; TP.mid = null; TP.nextMid = false; TP.color = null; toast2('ルートの途中を止めました'); }
  else if (a === 'undo') undoLast();
  else if (a === 'set') openSetPanel();
  else if (a === 'park') {
    TP.parkOn = !TP.parkOn;
    b.textContent = '駐車場：' + (TP.parkOn ? '置く' : 'OFF');
    toast2(TP.parkOn ? '道の横をタップすると駐車場を置きます（長押しで消す）' : '駐車場の配置を止めました');
  }
  else if (a === 'pset') openParkSet();
  else if (a === 'busline') {
    TP.bus = !TP.bus;
    b.textContent = 'バスライン：' + (TP.bus ? 'ON' : 'OFF');
    toast2(TP.bus ? 'これから引く区間は、バス専用ラインになります（一般車は通れません）' : 'これから引く区間は、通常の道路になります');
  }
});
function updateHud() {
  const show = holding() && started && !menuOpen && !paused;
  hud.classList.toggle('show', show);
  if (!show) return;
  const info = document.getElementById('trInfo');
  const txt = TP.parkOn ? '駐車場：道の横をタップして置く（長押しで消す）' : TP.pend ? (TP.nextMid ? '中間点を待っています' : '終点を待っています（続けて伸ばせます）') : '始点をタップしてルートを引く（繋ぎ目をタップで分岐）';
  const t = `${txt}　｜　繋ぎ目 ${S.nodes.size}・区間 ${S.edges.size}・車 ${S.cars.length}`;
  if (info.textContent !== t) info.textContent = t;
}

const panel = document.createElement('div');
panel.id = 'trPanel';
document.body.appendChild(panel);
let openPanelKind = null;
function openP(kind, html) {
  openPanelKind = kind;
  panel.innerHTML = `<div class="box">${html}</div>`;
  panel.classList.add('show');
  menuOpen = true;
  if (typeof releaseActions === 'function') releaseActions();
  for (const k in keys) keys[k] = false;
  if (document.pointerLockElement) document.exitPointerLock();
}
function closeP() {
  if (!openPanelKind) return;
  panel.classList.remove('show');
  openPanelKind = null;
  menuOpen = false;
  if (!isTouch && started) { const p = canvas.requestPointerLock && canvas.requestPointerLock(); if (p && p.catch) p.catch(() => {}); }
}
panel.addEventListener('click', e => { if (e.target === panel) closeP(); });
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// 繋ぎ目の設定（速度・分岐の確率・そこから伸ばす・消す）
// 出現地点の設定（間隔・バスを出すか・車の種類ごとの重み）
function startHtml(n) {
  const sp = nodeSp(n);
  const rows = [...variants.values()].map(v => {
    const val = sp.sw[v.id] != null ? sp.sw[v.id] : (S.weights[v.id] == null ? 1 : S.weights[v.id]);
    return `<div class="rowv">${esc(v.name)}${v.bus ? '（バス）' : ''} の重み <input type="number" min="0" step="1" value="${val}" data-spw="${v.id}" style="width:64px"></div>`;
  }).join('');
  return `<h3>この出現地点の設定</h3>
    <div class="rowv">出現の間隔（秒）<input type="number" min="0.5" step="0.5" value="${sp.interval}" data-spi="1" style="width:70px"></div>
    <div class="rowv"><label><input type="checkbox" data-spb="1" ${sp.busOn ? 'checked' : ''}> バスを出す</label></div>
    ${rows}`;
}
function openNodePanel(id) {
  const n = S.nodes.get(id);
  if (!n) return;
  const sum = n.out.reduce((t, eid) => t + (n.w[eid] == null ? 1 : n.w[eid]), 0) || 1;
  const outs = n.out.map((eid, i) => {
    const e = S.edges.get(eid);
    const pct = Math.round((n.w[eid] == null ? 1 : n.w[eid]) / sum * 100);
    return `<div class="rowv">→ 区間${i + 1}（${Math.round(e.len)}マス）
      <span style="color:${e.color}">■</span>
      ${e.bus ? '<b style="color:#c2185b">【バス専用】</b>' : ''} 重み <input type="number" min="0" step="1" value="${n.w[eid] == null ? 1 : n.w[eid]}" data-w="${eid}" style="width:64px">
      <span>約 ${pct}%</span></div>`;
  }).join('');
  const startSec = (n.in.length === 0 && n.out.length) ? startHtml(n) : '';
  openP('node', `
    <h2>繋ぎ目の設定</h2>
    <div class="rowv">ここから先の速さ（km/h）<input type="number" min="5" max="120" step="1" value="${n.kmh}" id="trKmh" style="width:80px"></div>
    <p class="note">カーブが急なところでは、自動で少しだけ減速します。</p>
    ${startSec}
    ${n.out.length >= 2 ? `<h3>分岐の確率（重みの比で決まります）</h3>${outs}` : (n.out.length ? `<h3>この先</h3>${outs}` : '<p class="note">この繋ぎ目から先には、まだルートがありません。</p>')}
    <div class="rowv" style="margin-top:10px">
      <button class="btn" data-a="extend">ここから別方向へ伸ばす</button>
      <button class="btn danger" data-a="del">この繋ぎ目を消す</button>
      <button class="btn" data-a="close">閉じる</button>
    </div>`);
  panel.onclick = e => {
    const b = e.target.closest('[data-a]');
    if (!b) return;
    if (b.dataset.a === 'close') closeP();
    if (b.dataset.a === 'extend') { TP.pend = { node: n.id, p: n.p.clone() }; TP.mid = null; TP.nextMid = false; closeP(); toast2('繋ぎ目から伸ばします。次の点をタップ'); }
    if (b.dataset.a === 'del') { removeNode(n.id); saveSoon(); closeP(); toast2('繋ぎ目を消しました'); }
  };
  panel.onchange = e => {
    if (e.target.id === 'trKmh') { n.kmh = clampN(Number(e.target.value) || DEF_KMH, 5, 120); saveSoon(); }
    if (e.target.dataset.w) { n.w[e.target.dataset.w] = Math.max(0, Number(e.target.value) || 0); saveSoon(); openNodePanel(n.id); }
    if (e.target.dataset.spi || e.target.dataset.spb || e.target.dataset.spw) {
      const sp = nodeSp(n);
      if (e.target.dataset.spi) sp.interval = clampN(Number(e.target.value) || S.interval, 0.5, 600);
      if (e.target.dataset.spb) sp.busOn = e.target.checked;
      if (e.target.dataset.spw) sp.sw[e.target.dataset.spw] = Math.max(0, Number(e.target.value) || 0);
      saveSoon(); openNodePanel(n.id);
    }
  };
}

// ---------- 車のリスト（リストを開く）：分類ごと・プレビュー画像つき ----------
let listCatT = '全部';
const thumbsT = new Map();       // 車の id -> 画像（この画面の中だけ。保存しない）
let thumbRendT = null;
function catOfV(v) { return S.catOf[v.id] || (v.id.startsWith('c_') ? '自分の車' : '標準'); }
function allCatsT(all) {
  const s = new Set(['標準', '自分の車', ...S.cats]);
  for (const v of all) s.add(catOfV(v));
  return [...s];
}
// 車の見た目を1枚の画像にする（斜め前から撮る）
function thumbT(v) {
  if (!thumbRendT) {
    const cv = document.createElement('canvas');
    thumbRendT = new THREE.WebGLRenderer({ canvas: cv, antialias: true, preserveDrawingBuffer: true });
    thumbRendT.setSize(240, 150, false);
    thumbRendT.setClearColor(0x243140, 1);
  }
  const sc = new THREE.Scene();
  sc.add(new THREE.AmbientLight(0xffffff, 0.9));
  const dl = new THREE.DirectionalLight(0xffffff, 0.8);
  dl.position.set(2, 4, 3);
  sc.add(dl);
  const g = new THREE.Group();
  for (const p of v.parts || []) g.add(new THREE.Mesh(p.geo, p.mat));
  sc.add(g);
  const box = new THREE.Box3().setFromObject(g);
  if (box.isEmpty()) return '';
  const c = box.getCenter(new THREE.Vector3()), s = box.getSize(new THREE.Vector3());
  const L = Math.max(s.x, s.y, s.z, 1);
  const cam = new THREE.PerspectiveCamera(35, 240 / 150, 0.1, 2000);
  cam.position.copy(c).addScaledVector(new THREE.Vector3(0.7, 0.45, 0.9).normalize(), L * 1.6);
  cam.lookAt(c);
  thumbRendT.render(sc, cam);
  return thumbRendT.domElement.toDataURL('image/png');
}
function ensureThumbsT(list) {
  for (const v of list) {
    if (thumbsT.has(v.id)) continue;
    let url = '';
    try { url = thumbT(v); } catch (e) { console.error(e); }
    thumbsT.set(v.id, url);
    const img = document.querySelector('img[data-tid="' + v.id + '"]');
    if (img && url) img.src = url;
  }
}
function openPickerT(all) {
  const cats = allCatsT(all);
  if (listCatT !== '全部' && !cats.includes(listCatT)) listCatT = '全部';
  const shown = listCatT === '全部' ? all : all.filter(v => catOfV(v) === listCatT);
  const tabs = ['全部', ...cats].map(c =>
    `<button class="btn small ${c === listCatT ? '' : 'sub'}" data-tab="${esc(c)}">${esc(c)}</button>`).join(' ');
  const cards = shown.map(v => {
    const custom = v.id.startsWith('c_');
    const rec = custom ? S.customs.find(c => 'c_' + c.id === v.id) : null;
    const th = thumbsT.get(v.id) || '';
    return `<div style="display:flex;gap:8px;align-items:center;border:1px solid #3a4a5a;border-radius:8px;padding:6px;margin:4px 0">
      <img data-tid="${v.id}" alt="" src="${th}" style="width:120px;height:75px;object-fit:contain;background:#243140;border-radius:6px;flex:0 0 auto">
      <div style="flex:1;min-width:0">
        <div><b>${esc(v.name)}</b>${custom ? '（自分の車）' : '（標準）'}</div>
        <div class="rowv">分類 <select data-catof="${v.id}">${cats.map(c => `<option value="${esc(c)}" ${c === catOfV(v) ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select>
          出現の重み <input type="number" min="0" step="1" value="${S.weights[v.id] == null ? 1 : S.weights[v.id]}" data-wt="${v.id}" style="width:60px"></div>
        ${custom ? `<div class="rowv"><label><input type="checkbox" data-bus="${rec.id}" ${v.bus ? 'checked' : ''}> バス</label>
          判定 前<input type="number" min="0" step="0.1" value="${v.front}" data-df="${rec.id}" style="width:56px"> 後<input type="number" min="0" step="0.1" value="${v.back}" data-db="${rec.id}" style="width:56px">
          スケール<input type="number" min="0.1" max="10" step="0.1" value="${rec.scale || 1}" data-sc="${rec.id}" style="width:60px">倍
          <button class="btn danger" data-del="${rec.id}">削除</button></div>` : `<div class="note">判定 前${v.front} 後${v.back}</div>`}
      </div></div>`;
  }).join('');
  openP('set', `
    <h2>車のリスト（${all.length}種類）</h2>
    <div class="rowv" style="flex-wrap:wrap;gap:6px">${tabs}
      <button class="btn small" data-a="addcat">＋ 分類を追加</button></div>
    ${cards || '<p class="note">この分類の車はありません。</p>'}
    <div class="rowv"><button class="btn" data-a="set">← 設定に戻る</button></div>`);
  ensureThumbsT(shown);
}

// 車・出現の設定
function openSetPanel(view) {
  const all = [...variants.values()];
  if (view === 'list') { openPickerT(all); return; }
  const rows = all.map(v => {
    const custom = v.id.startsWith('c_');
    const rec = custom ? S.customs.find(c => 'c_' + c.id === v.id) : null;
    return `<div class="rowv">
      <b>${esc(v.name)}</b>${custom ? '（自分の車）' : '（標準）'}
      出現の重み <input type="number" min="0" step="1" value="${S.weights[v.id] == null ? 1 : S.weights[v.id]}" data-wt="${v.id}" style="width:60px">
      ${custom ? `<label><input type="checkbox" data-bus="${rec.id}" ${v.bus ? 'checked' : ''}> バス</label> 判定 前<input type="number" min="0" step="0.1" value="${v.front}" data-df="${rec.id}" style="width:56px"> 後<input type="number" min="0" step="0.1" value="${v.back}" data-db="${rec.id}" style="width:56px">
      スケール<input type="number" min="0.1" max="10" step="0.1" value="${rec.scale || 1}" data-sc="${rec.id}" style="width:60px">倍
      <button class="btn danger" data-del="${rec.id}">削除</button>` : `判定 前${v.front} 後${v.back}`}
    </div>`;
  }).join('');
  const wsum = all.reduce((t, v) => t + (S.weights[v.id] == null ? 1 : S.weights[v.id]), 0) || 1;
  const pcts = all.map(v => `${esc(v.name)} ${Math.round((S.weights[v.id] == null ? 1 : S.weights[v.id]) / wsum * 100)}%`).join('　');
  openP('set', `
    <h2>車・出現の設定</h2>
    <div class="rowv">出現の間隔（秒）<input type="number" min="0.5" step="0.5" value="${S.interval}" id="trInt" style="width:70px"></div>
    <p class="note">出現する割合：${pcts || '（車の種類がまだありません）'}</p>
    <h3>車の種類</h3>
    <div class="rowv"><button class="btn" data-a="list">車のリストを開く（${all.length}種類・画像と分類つき）</button></div>
    <h3>自分の車を追加</h3>
    <div class="rowv">名前 <input id="trNm" value="マイカー" style="width:120px"></div>
    <div class="rowv"><label><input type="checkbox" id="trBus"> バス（ONにすると、バスとして判定・出現します）</label></div>
    <div class="rowv">長さ（マス）<input id="trLn" type="number" step="0.1" value="2" style="width:70px">
      スケール倍率 <input id="trSc" type="number" min="0.1" max="10" step="0.1" value="1" style="width:60px"></div>
    <div class="rowv">判定 前 <input id="trFr" type="number" step="0.1" value="1" style="width:60px"> 後 <input id="trBk" type="number" step="0.1" value="0.5" style="width:60px"></div>
    <div class="rowv">テクスチャの半透明部分 <select id="trAl"><option value="cut">そのまま透過する</option><option value="glow">発光させる</option></select></div>
    <div class="rowv">モデル（.obj / .fbx）<input id="trMd" type="file" accept=".obj,.fbx"></div>
    <div class="rowv">マテリアル（.mtl・任意）<input id="trMtl" type="file" accept=".mtl"></div>
    <div class="rowv">テクスチャ（png / jpg・複数可）<input id="trTx" type="file" multiple accept="image/png,image/jpeg,image/gif,image/webp,image/bmp"></div>
    <p class="note">MTLを入れると、そのファイルの色とテクスチャ名（map_Kd）どおりに貼ります。テクスチャが1枚だけなら、全体に貼ります。</p>
    <div class="rowv"><button class="btn" data-a="fromblocks">ブロックで作った車・バスを追加</button></div>
    <div class="rowv"><button class="btn" data-a="add">追加する</button><span id="trMsg" class="note"></span></div>
    <h3>その他</h3>
    <div class="rowv"><button class="btn danger" data-a="clearcars">走っている車を全部消す</button>
      <button class="btn danger" data-a="clearroute">ルートを全部消す</button>
      <button class="btn" data-a="close">閉じる</button></div>`);
  panel.onchange = e => {
    const t = e.target;
    if (t.id === 'trInt') { S.interval = clampN(Number(t.value) || 4, 0.5, 600); saveSoon(); }
    if (t.dataset.wt) { S.weights[t.dataset.wt] = Math.max(0, Number(t.value) || 0); saveSoon(); }
    if (t.dataset.catof) { S.catOf[t.dataset.catof] = t.value; saveSoon(); openSetPanel('list'); return; }
    if (t.dataset.sc) {
      const rec = S.customs.find(c => c.id === Number(t.dataset.sc));
      if (rec) {
        thumbsT.delete('c_' + rec.id);
        rec.scale = clampN(Number(t.value) || 1, 0.1, 10);
        saveSoon();
        toast2('スケールを反映しています…');
        buildCustom(rec).then(() => toast2('スケールを変更しました')).catch(() => toast2('読み込めませんでした'));
      }
    }
    if (t.dataset.bus) {
      const rec = S.customs.find(c => c.id === Number(t.dataset.bus));
      if (rec) { rec.bus = t.checked; const v = variants.get('c_' + rec.id); if (v) v.bus = t.checked; saveSoon(); }
    }
    if (t.dataset.df || t.dataset.db) {
      const id = Number(t.dataset.df || t.dataset.db);
      const rec = S.customs.find(c => c.id === id);
      if (rec) {
        if (t.dataset.df) rec.front = Math.max(0, Number(t.value) || 0); else rec.back = Math.max(0, Number(t.value) || 0);
        const v = variants.get('c_' + id); if (v) { v.front = rec.front; v.back = rec.back; }
        saveSoon();
      }
    }
  };
  panel.onclick = async e => {
    const b = e.target.closest('[data-a],[data-del],[data-tab]');
    if (!b) return;
    if (b.dataset.tab) { listCatT = b.dataset.tab; openSetPanel('list'); return; }
    if (b.dataset.a === 'list') { openSetPanel('list'); return; }
    if (b.dataset.a === 'set') { openSetPanel(); return; }
    if (b.dataset.a === 'addcat') {
      const n = (prompt('新しい分類の名前（例：路線バス・乗用車・トラック）') || '').trim();
      if (n) { if (!S.cats.includes(n)) S.cats.push(n); listCatT = n; saveSoon(); openSetPanel('list'); }
      return;
    }
    if (b.dataset.del) {
      const id = Number(b.dataset.del);
      S.customs = S.customs.filter(c => c.id !== id);
      removeVariant('c_' + id);
      saveSoon(); openSetPanel(); return;
    }
    const a = b.dataset.a;
    if (a === 'close') closeP();
    if (a === 'fromblocks') { closeP(); if (window.VoxelConvert) VoxelConvert.open('car'); }
    if (a === 'clearcars') { S.cars = []; toast2('車を消しました'); }
    if (a === 'clearroute') { S.edges.clear(); S.nodes.clear(); S.cars = []; TP.pend = null; TP.undo = []; markersDirty = true; saveSoon(); toast2('ルートを消しました'); closeP(); }
    if (a === 'add') {
      const msg = document.getElementById('trMsg');
      const md = document.getElementById('trMd').files[0];
      if (!md) { msg.textContent = 'モデルのファイルを選んでください'; return; }
      const fmt = md.name.split('.').pop().toLowerCase();
      if (fmt !== 'obj' && fmt !== 'fbx') { msg.textContent = '.obj か .fbx を選んでください'; return; }
      msg.textContent = '読み込み中…';
      const model = await readFile(md, fmt === 'fbx' ? 'dataurl' : 'text');
      const mf = document.getElementById('trMtl').files[0];
      const mtl = mf ? await readFile(mf, 'text') : null;
      const texs = [];
      for (const f of [...document.getElementById('trTx').files]) texs.push({ name: f.name, data: await readFile(f, 'dataurl') });
      const id = Date.now() % 1000000000;
      const rec = {
        id, name: document.getElementById('trNm').value || 'マイカー',
        bus: document.getElementById('trBus').checked,
        len: clampN(Number(document.getElementById('trLn').value) || 2, 0.8, 6),
        scale: clampN(Number(document.getElementById('trSc').value) || 1, 0.1, 10),
        front: Math.max(0, Number(document.getElementById('trFr').value) || 0),
        back: Math.max(0, Number(document.getElementById('trBk').value) || 0),
        alpha: document.getElementById('trAl').value, fmt,
        model: fmt === 'fbx' ? model.split(',')[1] : model, mtl, texs
      };
      try {
        await buildCustom(rec);
        S.customs.push(rec);
        saveSoon();
        openSetPanel();
        toast2('「' + rec.name + '」を追加しました');
      } catch (err) { console.error(err); msg.textContent = '読み込めませんでした（ファイルの形式を確認してください）'; }
    }
  };
}
function readFile(f, mode) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = rej;
    if (mode === 'text') r.readAsText(f);
    else r.readAsDataURL(f);
  });
}

// ============================================================
// 8. 組み込み（道具を持ったときだけ、タップ・長押しを交通の操作にする）
// ============================================================
const origPlace = window.doPlace, origBreak = window.doBreak, origStart = window.startAct;
window.doPlace = function () {
  if (holding()) {
    if (!started || menuOpen || paused) return;
    tapGround();
    return;
  }
  return origPlace.apply(this, arguments);
};
window.doBreak = function () {
  if (holding()) {
    if (!started || menuOpen || paused) return;
    holdAt();
    return;
  }
  return origBreak.apply(this, arguments);
};
window.startAct = function (kind) {
  if (holding()) {
    // 交通の道具では、押し続けても1回だけ動かす（長押しは doBreak で処理）
    if (kind === 'place') { if (started && !menuOpen && !paused) tapGround(); return; }
    if (kind === 'break') { if (started && !menuOpen && !paused) holdAt(); return; }
  }
  return origStart.apply(this, arguments);
};

// ============================================================
// 9. 毎フレーム
// ============================================================
// ---- フレーム同期：持ち主が計算した車の位置を、ほかの人が受け取って表示する ----
function packCar(c) {
  if (!c.fid) c.fid = Math.random().toString(36).slice(2, 10);
  return [c.fid, c.vid, c.e, Math.round(c.s * 100) / 100, Math.round(c.sp * 100) / 100];
}
function applyRemoteCars() {
  const list = (window.VoxelFrame && VoxelFrame.remote('traffic')) || [];
  const old = new Map(S.cars.map(c => [c.fid, c]));
  S.cars = list.map(([fid, vid, e, s, sp]) => {
    const o = old.get(fid);
    const sm = o && o.e === e ? o.s + (s - o.s) * 0.4 : s;   // 同じ区間の中は、なめらかにつなぐ
    return { fid, vid, e, s: sm, sp, blocked: false, dead: false };
  });
}
let lastT = performance.now();
function frame(now) {
  requestAnimationFrame(frame);
  const dt = Math.min(0.05, Math.max(0, (now - lastT) / 1000));
  lastT = now;
  const fm = window.VoxelFrame ? VoxelFrame.mode('traffic') : 'local';
  if (fm === 'remote') applyRemoteCars();                 // ほかの人が計算している車は、位置だけ受け取って表示する
  else if (started && !paused) {
    simulate(dt);
    for (const n of S.nodes.values()) {                       // 出現地点ごとに、それぞれの間隔で出す
      if (n.in.length || !n.out.length) continue;
      const sp = nodeSp(n);
      sp.acc = (sp.acc || 0) + dt;
      if (sp.acc >= sp.interval) { sp.acc = 0; spawnOne(n); }
    }
    if (fm === 'owner') VoxelFrame.publish('traffic', () => S.cars.filter(c => !c.park).map(packCar));
  }
  renderCars();                                              // 車の位置は毎フレーム更新（動きを滑らかに保つ）
  if (everyN(4, 'traffic-mk')) updateMarkers();
  if (everyN(6, 'traffic-hud')) updateHud();
}

// n フレームに1回だけ true を返す（描画の間引き。VoxelPerf には頼らない）
const everyCount = {};
function everyN(n, key) {
  everyCount[key] = (everyCount[key] || 0) + 1;
  if (everyCount[key] >= n) { everyCount[key] = 0; return true; }
  return false;
}
function init() {
  buildDefaults();
  loadNow();
  buildAllCustoms();
  requestAnimationFrame(frame);
  setInterval(saveSoonIfDirty, 4000);
}
let lastSaveCount = -1;
function saveSoonIfDirty() {
  const k = S.seq + ':' + S.nodes.size + ':' + S.edges.size;
  if (k !== lastSaveCount) { lastSaveCount = k; saveNow(); }
}
window.VoxelTraffic = {
  save: saveNow,
  // ブロックから作った車を登録する（窓口：voxel-craft-convert.js から使う）
  addCustom: async rec => { await buildCustom(rec); S.customs.push(rec); saveSoon(); return rec.id; },
  stats: () => ({ nodes: S.nodes.size, edges: S.edges.size, cars: S.cars.length }),
  // 利益地点の判定用：自動車の現在位置（owner＝この端末が計算している側だけ判定する）
  carPoints: () => ({
    owner: !(window.VoxelFrame && VoxelFrame.mode('traffic') === 'remote'),
    list: S.cars.filter(c => !c.dead).map(c => {
      const e = S.edges.get(c.e);
      if (!e) return null;
      if (!c.fid) c.fid = Math.random().toString(36).slice(2, 10);
      const q = pointAt(e, c.s);
      return { id: c.fid, x: q.x, y: q.y, z: q.z };
    }).filter(Boolean)
  })
};
init();

})();
