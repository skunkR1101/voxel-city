/* voxel-craft-road.js  (v5)
 * 道路・線路の敷設モジュール（本体HTML・ext.js は変更しない）
 *  ・道路モード（K）／線路モード（J）
 *  ・始点 →（任意で中間点）→ 終点。中間点はMキーか画面右側の「中間点」ボタン
 *  ・勾配（坂）も曲線と同じく、なめらかに角度が変わる
 *  ・敷設は32マスごとの区画で管理し、描画距離の外の区画は描画しない（軽量化）
 *  ・モデルは縮めず、区間の長さに合わせて切り分けて貼る
 *  ・敷設ごとに個別削除
 */
(function () {
'use strict';

// ---------- 部屋の通信への窓口（voxel-craft-live.js）。読み込み順に関係なく、待ってから登録する ----------
const LIVE = (() => {
  const pend = [];
  const t = setInterval(() => {
    if (!window.VoxelLive) return;
    clearInterval(t);
    for (const [p, f] of pend) VoxelLive.onOp(p, f);
    pend.length = 0;
  }, 50);
  return {
    onOp(p, f) { if (window.VoxelLive) VoxelLive.onOp(p, f); else pend.push([p, f]); },
    send(...a) { if (window.VoxelLive) VoxelLive.send(...a); },
    connected() { return !!(window.VoxelLive && VoxelLive.connected()); },
    kv() { return window.VoxelLive ? VoxelLive.kv() : null; },
    nowTs() { return window.VoxelLive ? VoxelLive.nowTs() : Date.now(); }
  };
})();


// ============================================================
// 定数・状態
// ============================================================
const KEY = 'voxelcraft_road_v1';
const W_ROAD = 2, W_RAIL = 1;
const Y_LIFT = 0.03;
const THICK = 0.12;
const RC = 32;                       // 区画の一辺（マス）
const V3 = THREE.Vector3;

const BUILTIN = [
  { id: 'std_road', kind: 'road', name: '標準道路', builtin: true, texData: null, model: null },
  { id: 'std_rail', kind: 'rail', name: '標準線路', builtin: true, texData: null, model: null }
];

const st = {
  variants: [],
  pieces: [],         // { v, kind, w, x, y, z, q, l, ph, g }
  nodes: [],          // { p, d, sl, kind, g }
  sel: { road: 'std_road', rail: 'std_rail' },
  undo: [],
  gid: 0
};
const rs = { mode: null, grid: 1, offset: 0, pending: null, mid: null, nextMid: false };
const vrt = new Map();
let prevPool = new Map();
const chunks = new Map();            // 区画キー -> { cx, cz, pieces, meshes }
let prevVid = null;
let rdOpen = false;
let markerCur = null, markerPend = null, markerDel = null, markerMid = null;
let hudTick = 0;
let lastPreviewKey = '';
const _M = new THREE.Matrix4(), _p = new V3(), _q = new THREE.Quaternion(), _s = new V3();

// ============================================================
// 補助
// ============================================================
function hz(v) {
  const r = new V3(v.x, 0, v.z);
  if (r.lengthSq() < 1e-8) return new V3(0, 0, 1);
  return r.normalize();
}
function hlen(t) { return Math.hypot(t.x, t.z) || 1e-6; }
function r4(v) { return Math.round(v * 1e4) / 1e4; }
function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
function mod(a, m) { return ((a % m) + m) % m; }
let toastEl = null, toastT = 0;
function toast(msg) {
  if (!toastEl) return;
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastT);
  toastT = setTimeout(() => toastEl.classList.remove('show'), 2600);
}
function allVariants() { return BUILTIN.concat(st.variants); }
function variantById(id) { return allVariants().find(v => v.id === id); }
function uid() { return 'v' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }

// ============================================================
// 保存・読み込み
// ============================================================
// ============================================================
// 大きいデータ（テクスチャ・モデル）は、軽い保存内容から外して、IndexedDB に置く。
//  ・保存内容（同期される）には、キーだけを書く。毎回の設置で大きな文字列を作り直さない。
//  ・同じ内容は、部屋へ一度だけ送る（新しく入った人は、部屋の記録から受け取る）。
// ============================================================
const BLOB_PART = 16000;            // 通信の1かけらの大きさ（文字数）
const blobPending = new Map();      // 部屋へまだ送っていないもの： key -> 文字列
const blobIn = new Map();           // 受け取り中： key -> { n, parts[] }
const blobN = new Map();            // key -> かけらの数（削除の時に使う）
const useBlob = () => !!(window.VoxelExt && VoxelExt.blobPut && VoxelExt.blobGet);
function blobGetSafe(key) {
  try { return Promise.resolve(VoxelExt.blobGet(key)).then(v => (typeof v === 'string' ? v : null), () => null); }
  catch (e) { return Promise.resolve(null); }
}
function queueBlob(key, text) {
  blobPending.set(key, text);
  try { Promise.resolve(VoxelExt.blobPut(key, text)).catch(() => toast('大きいデータを保存できませんでした（保存領域がいっぱいの可能性）')); }
  catch (e) { /* 保存領域が使えないときは、通信の分だけ送る */ }
}
function sendBlob(key, text) {
  const n = Math.max(1, Math.ceil(text.length / BLOB_PART));
  for (let i = 0; i < n; i++) LIVE.send('rbk:' + key + '#' + i, { d: text.slice(i * BLOB_PART, (i + 1) * BLOB_PART) });
  LIVE.send('rbk:' + key + '#n', { n });
  blobN.set(key, n);
}
// 部屋につながっているときだけ、まだ送っていないものを送る
function sendPendingBlobs() {
  if (!blobPending.size || !LIVE.connected()) return;
  for (const [key, text] of [...blobPending]) { blobPending.delete(key); sendBlob(key, text); }
}
setInterval(() => { tryBlobRx(); sendPendingBlobs(); }, 3000);

function saveAll() {
  try {
    const blobs = useBlob();
    const vars = st.variants.map(v => {
      if (v.builtin) return v;
      const o = { id: v.id, kind: v.kind, name: v.name, builtin: false };
      if (v.scale) o.scale = v.scale;
      if (v.place) o.place = v.place;
      if (!blobs) { o.texData = v.texData || null; o.model = v.model || null; return o; }
      if (v.texData && !v.texKey) { v.texKey = 'road:tex:' + v.id; queueBlob(v.texKey, v.texData); }
      if (v.model && v.model.data && !v.model.key) { v.model.key = 'road:mdl:' + v.id; queueBlob(v.model.key, v.model.data); }
      o.texKey = v.texKey || null;
      o.model = v.model ? { format: v.model.format, key: v.model.key || null } : null;
      o.aid = v.aid || null;
      // 素材（テクスチャ・モデル）の参照を、部屋の同期が認識する形でも書く。
      // これで統一・参加のときに、素材もいっしょに相手へ届く（以前は届かず、線路・道路が相手に出なかった）
      o.blobRefs = [v.texKey, v.model && v.model.key].filter(Boolean).map(k => ({ __blob: k }));
      return o;
    });
    localStorage.setItem(KEY, JSON.stringify({
      variants: vars,
      pieces: st.pieces.map(p => ({ v: p.v, kind: p.kind, w: p.w, x: r4(p.x), y: r4(p.y), z: r4(p.z), q: p.q.map(r4), l: r4(p.l), ph: r4(p.ph || 0), g: p.g })),
      nodes: st.nodes.map(n => ({ x: r4(n.p.x), y: r4(n.p.y), z: r4(n.p.z), dx: r4(n.d.x), dz: r4(n.d.z), sl: r4(n.sl || 0), kind: n.kind, g: n.g })),
      sel: st.sel, undo: st.undo, gid: st.gid, grid: rs.grid, offset: rs.offset
    }));
    sendPendingBlobs();
  } catch (e) {
    toast('保存できませんでした（容量を超えています）');
  }
}
function loadAll() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) || '{}');
    if (Array.isArray(s.variants)) st.variants = s.variants.map(v => (v && !v.aid ? { ...v, aid: newAid() } : v));
    if (Array.isArray(s.pieces)) {
      st.pieces = s.pieces.map((p, i) => ({
        v: p.v, kind: p.kind, w: p.w, x: p.x, y: p.y, z: p.z, q: p.q, l: p.l,
        ph: typeof p.ph === 'number' ? p.ph : 0,
        g: typeof p.g === 'number' ? p.g : -(i + 1)
      }));
    }
    if (Array.isArray(s.nodes)) {
      st.nodes = s.nodes.map(n => ({
        p: new V3(n.x, n.y, n.z), d: new V3(n.dx, 0, n.dz), sl: typeof n.sl === 'number' ? n.sl : 0,
        kind: n.kind, g: typeof n.g === 'number' ? n.g : -1
      }));
    }
    if (Array.isArray(s.undo)) st.undo = s.undo;
    if (typeof s.gid === 'number') st.gid = s.gid;
    if (s.sel) {
      if (typeof s.sel.road === 'string') st.sel.road = s.sel.road;
      if (typeof s.sel.rail === 'string') st.sel.rail = s.sel.rail;
    }
    if ([1, 0.5, 0].includes(s.grid)) rs.grid = s.grid;
    if (typeof s.offset === 'number') rs.offset = s.offset;
  } catch (e) {}
}

// ============================================================
// バリエーション（モデル・テクスチャ）
// ============================================================
let boxGeoCache = null;
function boxGeo() {
  if (!boxGeoCache) boxGeoCache = new THREE.BoxGeometry(1, THICK, 1).translate(0, THICK / 2, 0);
  return boxGeoCache;
}
const defTexCache = {};
function defaultTex(kind) {
  if (defTexCache[kind]) return defTexCache[kind];
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  if (kind === 'road') {
    g.fillStyle = '#4b4e54'; g.fillRect(0, 0, 64, 64);
    for (let i = 0; i < 300; i++) {
      const v = 60 + Math.floor(Math.random() * 40);
      g.fillStyle = `rgba(${v},${v},${v + 4},0.35)`;
      g.fillRect(Math.random() * 64, Math.random() * 64, 1, 1);
    }
    g.fillStyle = '#d9d9d2'; g.fillRect(3, 0, 2, 64); g.fillRect(59, 0, 2, 64);
    g.fillStyle = '#e6d35a';
    for (let y = 0; y < 64; y += 16) g.fillRect(31, y, 2, 9);
  } else {
    g.fillStyle = '#5a4330'; g.fillRect(0, 0, 64, 64);
    g.fillStyle = '#3b2a1c';
    for (let y = 0; y < 64; y += 12) g.fillRect(0, y, 64, 6);
    g.fillStyle = '#c9ccd1'; g.fillRect(14, 0, 3, 64); g.fillRect(47, 0, 3, 64);
  }
  const t = new THREE.CanvasTexture(c);
  t.magFilter = THREE.LinearFilter;
  t.minFilter = THREE.LinearFilter;
  t.generateMipmaps = false;
  defTexCache[kind] = t;
  return t;
}
const TEX_MAX = 512;   // 線路・道路のテクスチャの最大の大きさ（これより大きい画像は縮める）
function loadTex(url) {
  return new Promise(res => {
    const img = new Image();
    img.onload = () => {
      const w = img.naturalWidth || 1, h = img.naturalHeight || 1;
      const sc = Math.min(1, TEX_MAX / Math.max(w, h));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(w * sc));
      c.height = Math.max(1, Math.round(h * sc));
      const g = c.getContext('2d');
      g.imageSmoothingEnabled = sc < 1;          // 縮めた時だけ滑らかにする（ドット絵はそのまま）
      g.drawImage(img, 0, 0, c.width, c.height);
      const t = new THREE.CanvasTexture(c);
      t.magFilter = THREE.NearestFilter;
      t.minFilter = THREE.LinearFilter;
      t.generateMipmaps = false;
      img.src = '';
      res(t);
    };
    img.onerror = () => res(null);
    img.src = url;
  });
}
function jsonToGroup(json) {
  const g = new THREE.Group();
  const tw = (json.texture_size && json.texture_size[0]) || 16;
  const th = (json.texture_size && json.texture_size[1]) || 16;
  const FO = ['east', 'west', 'up', 'down', 'south', 'north'];
  for (const el of json.elements || []) {
    if (!el.from || !el.to) continue;
    const [x1, y1, z1] = el.from, [x2, y2, z2] = el.to;
    const geo = new THREE.BoxGeometry((x2 - x1) / 16, (y2 - y1) / 16, (z2 - z1) / 16);
    const uv = geo.attributes.uv;
    FO.forEach((name, f) => {
      const fd = el.faces && el.faces[name];
      const r = (fd && fd.uv) || [0, 0, 16, 16];
      const u0 = r[0] / tw, u1 = r[2] / tw, v0 = 1 - r[3] / th, v1 = 1 - r[1] / th;
      const c = [[u0, v1], [u1, v1], [u0, v0], [u1, v0]];
      for (let i = 0; i < 4; i++) uv.setXY(f * 4 + i, c[i][0], c[i][1]);
    });
    uv.needsUpdate = true;
    const m = new THREE.Mesh(geo, new THREE.MeshLambertMaterial());
    m.position.set((x1 + x2) / 32, (y1 + y2) / 32, (z1 + z2) / 32);
    g.add(m);
  }
  return g;
}
function sanitize(obj) {
  obj.traverse(o => {
    if (!o.isMesh) return;
    const ms = Array.isArray(o.material) ? o.material : [o.material];
    ms.forEach(m => {
      if (!m) return;
      m.transparent = false; m.opacity = 1; m.depthWrite = true; m.depthTest = true;
      m.side = THREE.DoubleSide;
      m.alphaTest = m.map ? 0.5 : 0;
      m.needsUpdate = true;
    });
  });
}
function measureSize(obj) {
  const w = new THREE.Group();
  w.add(obj);
  w.updateMatrixWorld(true);
  const b = new THREE.Box3().setFromObject(w);
  w.remove(obj);
  return b.getSize(new V3());
}

async function buildParts(d) {
  if (!d.model) {
    const tex = d.texData ? await loadTex(d.texData) : defaultTex(d.kind);
    return { parts: [{ geo: boxGeo(), mat: new THREE.MeshLambertMaterial({ map: tex }) }], lenZ: 1, zMin: 0, isModel: false };
  }
  let raw;
  const fmt = d.model.format;
  try {
    if (fmt === 'obj') {
      raw = new THREE.OBJLoader().parse(d.model.data);
    } else if (fmt === 'fbx') {
      const buf = await (await fetch(d.model.data)).arrayBuffer();
      raw = new THREE.FBXLoader().parse(buf, '');
    } else {
      raw = jsonToGroup(JSON.parse(d.model.data));
    }
  } catch (e) {
    throw new Error(`${fmt} を解析できませんでした（${e && e.message ? e.message : e}）`);
  }
  // テクスチャが読めなくても、モデルだけは使えるようにする
  const tex = d.texData ? await loadTex(d.texData).catch(() => null) : null;
  if (tex) raw.traverse(o => { if (o.isMesh) o.material = new THREE.MeshLambertMaterial({ map: tex }); });

  const size0 = measureSize(raw);
  const maxD = Math.max(size0.x, size0.y, size0.z);
  const scale = (typeof d.scale === 'number' && d.scale > 0) ? d.scale : (maxD > 8 ? 1 / 16 : 1);
  raw.scale.setScalar(scale);
  const wrap = new THREE.Group();
  wrap.add(raw);
  wrap.updateMatrixWorld(true);
  const b = new THREE.Box3().setFromObject(wrap);
  const c = b.getCenter(new V3());
  // 位置：中心に合わせる（今まで通り）／Blockbenchの位置のまま（原点はそのまま使う）
  if (d.place === 'raw') raw.position.set(0, 0, 0);
  else raw.position.set(-c.x, -b.min.y, -c.z);
  wrap.updateMatrixWorld(true);
  const bb = new THREE.Box3().setFromObject(wrap);
  const size = bb.getSize(new V3());

  sanitize(wrap);
  const parts = [];
  wrap.traverse(o => {
    if (!o.isMesh) return;
    let g = o.geometry.clone().applyMatrix4(o.matrixWorld);
    if (g.index) g = g.toNonIndexed();
    if (!g.attributes.normal) g.computeVertexNormals();
    parts.push({ geo: g, mat: o.material });
  });
  if (!parts.length) throw new Error('no mesh');
  return { parts, lenZ: Math.max(size.z, 1e-4), zMin: bb.min.z, isModel: true };
}
// 描画の準備が済んだものの後始末（作り直すときや削除するとき、GPU の領域を返す）
function disposeVrt(r) {
  if (!r) return;
  const texs = new Set();
  if (r.parts) for (const p of r.parts) {
    if (p.geo) p.geo.dispose();
    if (p.mat) { if (p.mat.map) texs.add(p.mat.map); p.mat.dispose(); }
  }
  for (const g of r.cut.values()) g.dispose();
  for (const t of texs) t.dispose();
}
async function ensureVariant(d) {
  try {
    if (d.texKey && !d.texData) d.texData = await blobGetSafe(d.texKey);
    if (d.model && d.model.key && !d.model.data) {
      const t = await blobGetSafe(d.model.key);
      if (t) d.model = { format: d.model.format, key: d.model.key, data: t };
    }
    if ((d.texKey && !d.texData) || (d.model && d.model.key && !d.model.data)) {
      // まだ受け取っていない（部屋から届くのを待つ）
      disposeVrt(vrt.get(d.id));
      vrt.set(d.id, { parts: null, ghost: null, tri: new Map(), cut: new Map(), wait: true });
      return;
    }
    const r = await buildParts(d);
    disposeVrt(vrt.get(d.id));
    vrt.set(d.id, { parts: r.parts, lenZ: r.lenZ, zMin: r.zMin, isModel: r.isModel, ghost: null, tri: new Map(), cut: new Map() });
  } catch (err) {
    console.error(err);
    const msg = err && err.message ? err.message : String(err);
    disposeVrt(vrt.get(d.id));
    vrt.set(d.id, { parts: null, ghost: null, tri: new Map(), cut: new Map(), err: msg });
    toast(`「${d.name}」のモデルを読み込めませんでした：${msg}`);
  }
}
// 部屋から届いたかけらを、つなげて保存する。全部そろったら、待っていたバリエーションを作る
function onBlobRec(rec) {
  const m = /^rbk:(road:(?:tex|mdl):[^#]+)#(n|\d+)$/.exec(rec.key || '');
  if (!m || !rec.v) return;
  const key = m[1];
  let e = blobIn.get(key);
  if (!e) { e = { n: -1, parts: [] }; blobIn.set(key, e); }
  if (m[2] === 'n') e.n = Number(rec.v.n) || 0;
  else if (typeof rec.v.d === 'string') e.parts[Number(m[2])] = rec.v.d;
  if (e.n < 0) return;
  for (let i = 0; i < e.n; i++) if (typeof e.parts[i] !== 'string') return;   // まだ全部届いていない
  blobIn.delete(key);
  const text = e.parts.slice(0, e.n).join('');
  Promise.resolve(useBlob() ? VoxelExt.blobPut(key, text) : null).catch(() => {}).then(() => {
    const id = key.split(':').slice(2).join(':');
    const d = st.variants.find(x => x.id === id);
    if (!d) return;
    if (key.startsWith('road:tex:')) d.texData = text; else d.model = { format: d.model ? d.model.format : 'obj', key, data: text };
    if (!vrt.has(d.id) || (vrt.get(d.id) && vrt.get(d.id).wait)) {
      ensureVariant(d).then(() => { rebuildMain(); renderLists(); });
    }
  });
}
// 受け取りの窓口は、通信の読み込みが済んでから登録する（読み込み順に左右されないよう、待って登録する）
let blobRxOn = false;
function tryBlobRx() {
  if (blobRxOn) return;
  LIVE.onOp('rbk', onBlobRec);
  blobRxOn = true;
}
tryBlobRx();
async function ensureAll() {
  for (const d of allVariants()) if (!vrt.has(d.id)) await ensureVariant(d);
  rebuildMain();   // 素材がそろったあとで、区画を作り直す（途中で作った区画に、素材のない敷設が残らないように）
  renderLists();
}
// 素材の受け取りを待っている線路・道路を、数秒ごとに読み直す（届いたら、そのまま表示されるように）
let retrying = false;
async function retryWaiting() {
  if (retrying) return;
  retrying = true;
  try {
    let changed = false;
    for (const d of st.variants.slice()) {
      const r = vrt.get(d.id);
      if (!r || !r.wait) continue;
      await ensureVariant(d);
      const now = vrt.get(d.id);
      if (now && !now.wait) changed = true;
    }
    if (changed) { rebuildMain(); renderLists(); }
  } finally {
    retrying = false;
  }
}
setInterval(() => { retryWaiting().catch(() => {}); }, 3000);

// ============================================================
// アセット（線路・道路のバリエーション）の保存・読み込み。カスタムブロックと同じ考え方（同じ印＝同じもの）
// ============================================================
function newAid() { return 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 9); }
function uniqueName(base, names) {
  for (let n = 1; ; n++) {
    const c = `${base}(${n})`;
    if (!names.includes(c)) return c;
  }
}
async function resolvedVariant(v) {
  const texData = v.texData || (v.texKey ? await blobGetSafe(v.texKey) : null);
  let model = null;
  if (v.model) {
    const data = v.model.data || (v.model.key ? await blobGetSafe(v.model.key) : null);
    if (data) model = { format: v.model.format, data };
  }
  return { aid: v.aid, kind: v.kind, name: v.name, scale: v.scale || null, place: v.place || null, texData: texData || null, model };
}
function sameAsset(a, b) {
  return a.kind === b.kind && a.name === b.name && (a.scale || null) === (b.scale || null) && (a.place || null) === (b.place || null) &&
    (a.texData || null) === (b.texData || null) &&
    ((a.model && a.model.data) || null) === ((b.model && b.model.data) || null);
}
async function setVariantContent(v, c) {
  v.kind = c.kind;
  v.name = c.name;
  v.scale = c.scale || undefined;
  v.place = c.place || undefined;
  v.texData = c.texData || null;
  v.texKey = v.texData ? 'road:tex:' + v.id : null;
  if (v.texKey) queueBlob(v.texKey, v.texData);
  v.model = c.model && c.model.data ? { format: c.model.format || 'obj', key: 'road:mdl:' + v.id, data: c.model.data } : null;
  if (v.model) queueBlob(v.model.key, v.model.data);
}
async function exportAssets() {
  let changed = false;
  for (const v of st.variants) if (!v.aid) { v.aid = newAid(); changed = true; }
  if (changed) saveAll();
  const out = [];
  for (const v of st.variants) out.push(await resolvedVariant(v));
  return out;
}
// 同じIDで中身が違うものの数（読み込む前に、上書きか名前変更かを聞くため）
async function assetConflicts(list) {
  let n = 0;
  for (const c of list) {
    if (!c || !c.aid) continue;
    const have = st.variants.find(v => v.aid === c.aid);
    if (have && !sameAsset(await resolvedVariant(have), c)) n++;
  }
  return n;
}
async function importAssets(list, mode) {
  const r = { added: 0, over: 0, ren: 0, same: 0 };
  for (const c of list) {
    if (!c || typeof c.name !== 'string' || !['road', 'rail'].includes(c.kind)) continue;
    const have = c.aid ? st.variants.find(v => v.aid === c.aid) : null;
    if (have && sameAsset(await resolvedVariant(have), c)) { r.same++; continue; }
    if (have && mode === 'overwrite') {
      disposeVrt(vrt.get(have.id));
      vrt.delete(have.id);
      await setVariantContent(have, c);
      await ensureVariant(have);
      r.over++;
      continue;
    }
    const v = {
      id: uid(), aid: have || !c.aid ? newAid() : c.aid, kind: c.kind, name: c.name, builtin: false
    };
    if (have) v.name = uniqueName(c.name, st.variants.map(x => x.name));   // 同じIDで中身が違う → (1)などを付けて追加
    await setVariantContent(v, c);
    st.variants.push(v);
    await ensureVariant(v);
    if (have) r.ren++; else r.added++;
  }
  saveAll();
  rebuildMain();
  renderLists();
  return r;
}

// ============================================================
// モデルの区間切り出し（同じ切り方は一度だけ計算して使い回す）
// ============================================================
function triOf(r, k) {
  if (r.tri.has(k)) return r.tri.get(k);
  const g = r.parts[k].geo;
  const T = {
    pos: g.attributes.position.array,
    nor: g.attributes.normal ? g.attributes.normal.array : null,
    uv: g.attributes.uv ? g.attributes.uv.array : null,
    count: g.attributes.position.array.length / 3
  };
  const zm = r.zMin, zr = new Float32Array((T.count / 3) * 2);
  for (let i = 0, t = 0; i < T.count; i += 3, t++) {
    const z0 = T.pos[3 * i + 2] - zm, z1 = T.pos[3 * i + 5] - zm, z2 = T.pos[3 * i + 8] - zm;
    zr[2 * t] = Math.min(z0, z1, z2); zr[2 * t + 1] = Math.max(z0, z1, z2);
  }
  T.zr = zr;
  r.tri.set(k, T);
  return T;
}
function vertAt(T, i, zMin) {
  return {
    p: [T.pos[3 * i], T.pos[3 * i + 1], T.pos[3 * i + 2] - zMin],
    n: T.nor ? [T.nor[3 * i], T.nor[3 * i + 1], T.nor[3 * i + 2]] : [0, 1, 0],
    uv: T.uv ? [T.uv[2 * i], T.uv[2 * i + 1]] : [0, 0]
  };
}
function lerpV(a, b, t) {
  return {
    p: a.p.map((x, i) => x + (b.p[i] - x) * t),
    n: a.n.map((x, i) => x + (b.n[i] - x) * t),
    uv: a.uv.map((x, i) => x + (b.uv[i] - x) * t)
  };
}
function clipPoly(poly, c, sign) {
  const out = [];
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const cur = poly[i], nxt = poly[(i + 1) % n];
    const cin = sign * (cur.p[2] - c) >= 0;
    const nin = sign * (nxt.p[2] - c) >= 0;
    if (cin) out.push(cur);
    if (cin !== nin) {
      const t = (c - cur.p[2]) / (nxt.p[2] - cur.p[2]);
      out.push(lerpV(cur, nxt, t));
    }
  }
  return out;
}
const CLIP_A = new Float64Array(64), CLIP_B = new Float64Array(64);   // 1頂点8個（位置3・法線3・UV2）
function clipFlat(src, n, c, sign, dst) {
  let m = 0;
  for (let i = 0; i < n; i++) {
    const j = i + 1 < n ? i + 1 : 0;
    const ci = i * 8, nj = j * 8;
    const cin = sign * (src[ci + 2] - c) >= 0;
    const nin = sign * (src[nj + 2] - c) >= 0;
    if (cin) { for (let q = 0; q < 8; q++) dst[m * 8 + q] = src[ci + q]; m++; }
    if (cin !== nin) {
      const t = (c - src[ci + 2]) / (src[nj + 2] - src[ci + 2]);
      for (let q = 0; q < 8; q++) dst[m * 8 + q] = src[ci + q] + (src[nj + q] - src[ci + q]) * t;
      m++;
    }
  }
  return m;
}
function cutTris(T, zMin, zA, zB, off, l, P, N, U) {
  const pos = T.pos, nor = T.nor, uv = T.uv, zr = T.zr, A = CLIP_A, B = CLIP_B;
  for (let t = 0, i = 0; i < T.count; i += 3, t++) {
    if (zr[2 * t + 1] < zA || zr[2 * t] > zB) continue;     // 帯の外の三角形は捨てる
    for (let j = 0; j < 3; j++) {
      const vi = i + j, o = j * 8;
      A[o] = pos[3 * vi]; A[o + 1] = pos[3 * vi + 1]; A[o + 2] = pos[3 * vi + 2] - zMin;
      if (nor) { A[o + 3] = nor[3 * vi]; A[o + 4] = nor[3 * vi + 1]; A[o + 5] = nor[3 * vi + 2]; }
      else { A[o + 3] = 0; A[o + 4] = 1; A[o + 5] = 0; }
      if (uv) { A[o + 6] = uv[2 * vi]; A[o + 7] = uv[2 * vi + 1]; } else { A[o + 6] = 0; A[o + 7] = 0; }
    }
    let n = clipFlat(A, 3, zA, 1, B);
    if (n < 3) continue;
    n = clipFlat(B, n, zB, -1, A);
    if (n < 3) continue;
    for (let j = 1; j < n - 1; j++) {
      for (let q = 0; q < 3; q++) {
        const o = (q === 0 ? 0 : q === 1 ? j : j + 1) * 8;
        P.push(A[o], A[o + 1], A[o + 2] + off - l / 2);
        N.push(A[o + 3], A[o + 4], A[o + 5]);
        U.push(A[o + 6], A[o + 7]);
      }
    }
  }
}
let cutFrame = null;   // 描画の1フレームの中で使う時間（重い切り出しを、画面が止まらないように分ける）
// 切り出しは時間で途中打ち切りしない（途中で止まると、区画が作れず敷設が見えなくなるため）。
// 区画は1フレームに1つずつ作るので、重さは区画ごとに一度だけ。
const CUT_MAX = 1000;  // 1つのバリエーションで保存する切り出しの上限（区画が使う分より十分に多く取る）
function cutGeo(r, k, a, l) {
  const key = k + '|' + a.toFixed(4) + '|' + l.toFixed(4);
  let g = r.cut.get(key);
  if (g) { r.cut.delete(key); r.cut.set(key, g); return g; }   // 使ったものを一番新しい位置へ
  if (cutFrame) cutFrame.n++;
  const T = triOf(r, k);
  const P = [], N = [], U = [];
  const seg1 = Math.min(l, r.lenZ - a);
  cutTris(T, r.zMin, a, a + seg1, -a, l, P, N, U);
  if (l - seg1 > 1e-6) cutTris(T, r.zMin, 0, l - seg1, r.lenZ - a, l, P, N, U);
  g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(U, 2));
  r.cut.set(key, g);
  // 古い切り方を捨てるとき dispose しない：まだ区画が使っている形状を消すと、線路が透明になる原因になるため
  while (r.cut.size > CUT_MAX) {
    const oldKey = r.cut.keys().next().value;
    r.cut.delete(oldKey);
  }
  return g;
}

// ============================================================
// 照準・スナップ
// ============================================================
function surfacePoint() {
  const h = raycastBlock(60);
  if (h) {
    const cam = camera.position;
    const d = camera.getWorldDirection(new V3());
    const n = [h.nx, h.ny, h.nz], c = [h.x, h.y, h.z], o = [cam.x, cam.y, cam.z], dv = [d.x, d.y, d.z];
    const ax = n[0] !== 0 ? 0 : (n[1] !== 0 ? 1 : 2);
    const pv = c[ax] + (n[ax] > 0 ? 1 : 0);
    const t = dv[ax] !== 0 ? (pv - o[ax]) / dv[ax] : NaN;
    if (isFinite(t) && t > 0) return new V3(o[0] + dv[0] * t, o[1] + dv[1] * t, o[2] + dv[2] * t);
    return new V3(h.x + 0.5, h.y + 1, h.z + 0.5);
  }
  const d = camera.getWorldDirection(new V3());
  if (d.y > -0.05) return null;
  const t = (player.pos.y - camera.position.y) / d.y;
  if (t < 0 || t > 60) return null;
  return camera.position.clone().addScaledVector(d, t);
}

function cursorTarget() {
  const pt = surfacePoint();
  if (!pt) return null;
  const p = pt.clone();
  p.y += rs.offset;
  const g = rs.grid;
  if (g > 0) {
    p.x = Math.round(p.x / g) * g;
    p.z = Math.round(p.z / g) * g;
    p.y = Math.round(p.y / g) * g;
  }
  for (const n of st.nodes) {
    if (n.kind !== rs.mode) continue;
    if (Math.hypot(n.p.x - p.x, n.p.z - p.z) < 0.8 && Math.abs(n.p.y - p.y) < 1.2) {
      return { p: n.p.clone(), node: n, d: n.d.clone(), sl: n.sl };
    }
  }
  return { p, node: null, d: null, sl: null };
}

// ============================================================
// 経路の生成
// ============================================================
function bez(A, P1, P2, B, t) {
  const u = 1 - t;
  const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
  return new V3(a * A.x + b * P1.x + c * P2.x + d * B.x, 0, a * A.z + b * P1.z + c * P2.z + d * B.z);
}
function arcPoints(A, M, B, N) {
  const ax = A.x, az = A.z, bx = M.x, bz = M.z, cx = B.x, cz = B.z;
  const d = 2 * (ax * (bz - cz) + bx * (cz - az) + cx * (az - bz));
  const a2 = ax * ax + az * az, b2 = bx * bx + bz * bz, c2 = cx * cx + cz * cz;
  const ox = (a2 * (bz - cz) + b2 * (cz - az) + c2 * (az - bz)) / d;
  const oz = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d;
  const R = Math.hypot(ax - ox, az - oz);
  const TAU = 2 * Math.PI;
  const nrm = x => ((x % TAU) + TAU) % TAU;
  const aA = Math.atan2(az - oz, ax - ox);
  const aM = Math.atan2(bz - oz, bx - ox);
  const aB = Math.atan2(cz - oz, cx - ox);
  const cAM = nrm(aM - aA), cAB = nrm(aB - aA);
  const sweep = cAM < cAB ? cAB : cAB - TAU;
  const pts = [];
  for (let i = 0; i <= N; i++) {
    const t = i / N;
    const ang = aA + sweep * t;
    pts.push(new V3(ox + R * Math.cos(ang), 0, oz + R * Math.sin(ang)));
  }
  return pts;
}
function densify(pts, N) {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum[i] = cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
  const total = cum[cum.length - 1];
  const out = [];
  let j = 1;
  for (let i = 0; i <= N; i++) {
    const s = total * i / N;
    while (j < pts.length - 1 && cum[j] < s) j++;
    const seg = (cum[j] - cum[j - 1]) || 1e-6;
    const f = clamp((s - cum[j - 1]) / seg, 0, 1);
    out.push(new V3(
      pts[j - 1].x + (pts[j].x - pts[j - 1].x) * f, 0,
      pts[j - 1].z + (pts[j].z - pts[j - 1].z) * f
    ));
  }
  return out;
}

function computePath(from, to, mid) {
  const A = from.p, B = to.p;
  const dx = B.x - A.x, dz = B.z - A.z;
  const L = Math.hypot(dx, dz);
  if (L < 0.5) return [];
  const cd = new V3(dx / L, 0, dz / L);
  const chord = (B.y - A.y) / L;
  const mA = (from.sl != null) ? clamp(from.sl, -2, 2) : chord;
  const mE = to.node ? clamp(-(to.node.sl || 0), -2, 2) : chord;

  let pts = [], smooth = false;
  if (mid) {
    const cross = (mid.x - A.x) * (B.z - A.z) - (mid.z - A.z) * (B.x - A.x);
    if (Math.abs(cross) < 0.03 * L) {
      pts = densify([new V3(A.x, 0, A.z), new V3(mid.x, 0, mid.z), new V3(B.x, 0, B.z)], 160);
    } else {
      pts = arcPoints(A, mid, B, 200);
    }
    smooth = true;
  } else {
    const dA = from.d ? hz(from.d) : cd.clone();
    const dE = to.node ? hz(to.node.d).negate() : cd.clone();
    const straight = dA.dot(cd) > 0.9995 && dE.dot(cd) > 0.9995;
    if (straight) {
      pts = densify([new V3(A.x, 0, A.z), new V3(B.x, 0, B.z)], 160);
    } else {
      const turnA = 1 - dA.dot(cd), turnE = 1 - dE.dot(cd);
      const k1 = L * clamp(0.35 + 0.25 * turnA, 0.35, 0.85);
      const k2 = L * clamp(0.35 + 0.25 * turnE, 0.35, 0.85);
      const P1 = new V3(A.x + dA.x * k1, 0, A.z + dA.z * k1);
      const P2 = new V3(B.x - dE.x * k2, 0, B.z - dE.z * k2);
      for (let i = 0; i <= 160; i++) pts.push(bez(A, P1, P2, B, i / 160));
      smooth = true;
    }
  }

  const hcum = [0];
  for (let i = 1; i < pts.length; i++) hcum[i] = hcum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);
  const HT = hcum[hcum.length - 1];
  if (HT < 0.01) return [];
  for (let i = 0; i < pts.length; i++) {
    const u = hcum[i] / HT;
    const u2 = u * u, u3 = u2 * u;
    const h00 = 2 * u3 - 3 * u2 + 1, h10 = u3 - 2 * u2 + u, h01 = -2 * u3 + 3 * u2, h11 = u3 - u2;
    pts[i].y = h00 * A.y + h10 * mA * HT + h01 * B.y + h11 * mE * HT;
  }
  pts[0].set(A.x, A.y, A.z);
  pts[pts.length - 1].set(B.x, B.y, B.z);

  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum[i] = cum[i - 1] + pts[i].distanceTo(pts[i - 1]);
  const total = cum[cum.length - 1];
  if (total < 0.01) return [];

  const at = s => {
    s = Math.max(0, Math.min(total, s));
    let i = 1;
    while (i < cum.length - 1 && cum[i] < s) i++;
    const seg = cum[i] - cum[i - 1] || 1e-6;
    const f = (s - cum[i - 1]) / seg;
    return pts[i - 1].clone().lerp(pts[i], f);
  };
  const curvy = smooth || Math.abs(mA - mE) > 0.001 || Math.abs(mA - chord) > 0.001;
  const step = curvy ? 0.5 : 1;
  const n = Math.max(1, Math.round(total / step));
  const sl = total / n;
  const out = [];
  for (let i = 0; i < n; i++) {
    const s0 = i * sl, s1 = (i + 1) * sl, sm = (s0 + s1) / 2;
    const m = at(sm);
    const tan = at(sm + 0.02).sub(at(sm - 0.02));
    if (tan.lengthSq() < 1e-10) tan.set(cd.x, 0, cd.z);
    out.push({ mid: m, tan: tan.normalize(), len: sl, ph: s0 });
  }
  if (out.length > 2) {
    const sm2 = out.map((s, i) => {
      const a = out[Math.max(0, i - 1)].tan, c = out[Math.min(out.length - 1, i + 1)].tan;
      const v = new V3(
        a.x * 0.25 + s.tan.x * 0.5 + c.x * 0.25,
        a.y * 0.25 + s.tan.y * 0.5 + c.y * 0.25,
        a.z * 0.25 + s.tan.z * 0.5 + c.z * 0.25
      );
      // 逆向きの接線が打ち消し合ってゼロになると向きが壊れて線路が消えるので、元の接線に戻す
      return v.lengthSq() < 1e-10 ? s.tan : v.normalize();
    });
    for (let i = 0; i < out.length; i++) out[i].tan = sm2[i];
  }
  return out;
}

function makePiece(vid, kind, w, s, g) {
  const d = new THREE.Object3D();
  d.position.copy(s.mid);
  d.lookAt(s.mid.x + s.tan.x, s.mid.y + s.tan.y, s.mid.z + s.tan.z);
  return {
    v: vid, kind, w,
    x: s.mid.x, y: s.mid.y + Y_LIFT, z: s.mid.z,
    q: [d.quaternion.x, d.quaternion.y, d.quaternion.z, d.quaternion.w],
    l: s.len, ph: s.ph, g
  };
}
function pieceMatrix(pc, out, r) {
  _p.set(pc.x, pc.y, pc.z);
  _q.set(pc.q[0], pc.q[1], pc.q[2], pc.q[3]);
  if (r && r.isModel) _s.set(1, 1, 1);
  else _s.set(pc.w, 1, pc.l);
  return out.compose(_p, _q, _s);
}

// 数値が壊れた敷設片は描かない
function isFinitePiece(pc) {
  return Number.isFinite(pc.x) && Number.isFinite(pc.y) && Number.isFinite(pc.z) &&
    Number.isFinite(pc.l) && Number.isFinite(pc.w) && pc.q.every(Number.isFinite);
}
// 見た目が同じもの（モデル・切り方）をまとめる。切り方は1/16マス単位にそろえて数を減らす
function bucketize(pieces) {
  const map = new Map();
  map.incomplete = false;
  for (const pc of pieces) {
    if (!isFinitePiece(pc)) continue;                  // 数値が壊れた敷設は描かない（見えなくなるのを防ぐ）
    const r = vrt.get(pc.v);
    if (!r || !r.parts) { map.incomplete = true; continue; }   // 素材がまだ届いていない：区画は作らず、あとで作り直す
    r.parts.forEach((part, k) => {
      let key, geo;
      if (r.isModel) {
        let aq = Math.round(mod(pc.ph || 0, r.lenZ) * 16) / 16;
        if (aq >= r.lenZ) aq = 0;
        const lq = Math.max(1 / 64, Math.round(pc.l * 64) / 64);
        key = `${pc.v}|${k}|${aq.toFixed(4)}|${lq.toFixed(4)}`;
        geo = cutGeo(r, k, aq, lq);
        if (!geo) { map.incomplete = true; return; }
      } else {
        key = `${pc.v}|${k}`;
        geo = part.geo;
      }
      let b = map.get(key);
      if (!b) { b = { key, geo, vid: pc.v, k, list: [] }; map.set(key, b); }
      b.list.push(pc);
    });
  }
  return map;
}

// ============================================================
// 区画（描画距離の外は描かない）
// ============================================================
function indexPieces() {
  for (const c of chunks.values()) {
    if (c.meshes) for (const m of c.meshes) freeChunkMesh(m);
  }
  chunks.clear();
  for (const p of st.pieces) {
    const cx = Math.floor(p.x / RC), cz = Math.floor(p.z / RC);
    const k = cx + ',' + cz;
    let c = chunks.get(k);
    if (!c) { c = { cx, cz, pieces: [], meshes: null }; chunks.set(k, c); }
    c.pieces.push(p);
  }
}
// 区画の部品を、材料ごとに1つの形にまとめる（見た目は同じで、描画の呼び出し回数だけを減らす）
// items: [{ geo, m }]  m は部品の位置・向き・長さ（描画の時と同じ行列）
function mergeChunkGeos(items) {
  if (!items.length) return null;
  const g0 = items[0].geo;
  let nV = 0, nI = 0;
  for (const it of items) {
    const n = it.geo.attributes.position.count;
    nV += n;
    nI += it.geo.index ? it.geo.index.count : n;
  }
  const pos = new Float32Array(nV * 3);
  const nrm = g0.attributes.normal ? new Float32Array(nV * 3) : null;
  const others = Object.keys(g0.attributes).filter(k => k !== 'position' && k !== 'normal');
  const oth = {};
  for (const k of others) oth[k] = new Float32Array(nV * g0.attributes[k].itemSize);
  const idx = nV > 65535 ? new Uint32Array(nI) : new Uint16Array(nI);
  let vo = 0, io = 0;
  for (const { geo, m } of items) {
    const e = m.elements;
    const P = geo.attributes.position, n = P.count;
    const N = geo.attributes.normal;
    for (let i = 0; i < n; i++) {
      const x = P.getX(i), y = P.getY(i), z = P.getZ(i);
      const o = (vo + i) * 3;
      pos[o]     = e[0] * x + e[4] * y + e[8] * z + e[12];
      pos[o + 1] = e[1] * x + e[5] * y + e[9] * z + e[13];
      pos[o + 2] = e[2] * x + e[6] * y + e[10] * z + e[14];
      if (nrm && N) {
        const nx = N.getX(i), ny = N.getY(i), nz = N.getZ(i);
        nrm[o]     = e[0] * nx + e[4] * ny + e[8] * nz;
        nrm[o + 1] = e[1] * nx + e[5] * ny + e[9] * nz;
        nrm[o + 2] = e[2] * nx + e[6] * ny + e[10] * nz;
      }
    }
    for (const k of others) {
      const A = geo.attributes[k];
      if (!A) continue;
      const s = A.itemSize, dst = oth[k], src = A.array;
      for (let j = 0; j < n * s; j++) dst[vo * s + j] = src[j];
    }
    if (geo.index) {
      const ia = geo.index.array;
      for (let j = 0; j < ia.length; j++) idx[io++] = ia[j] + vo;
    } else {
      for (let i = 0; i < n; i++) idx[io++] = vo + i;
    }
    vo += n;
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  if (nrm) out.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  for (const k of others) out.setAttribute(k, new THREE.BufferAttribute(oth[k], g0.attributes[k].itemSize));
  out.setIndex(new THREE.BufferAttribute(idx, 1));
  return out;
}
function buildChunk(c) {
  const buckets = bucketize(c.pieces);
  if (buckets.incomplete) return false;   // まだ切り出しの途中（次のフレームで続き）
  c.meshes = [];
  c.sphere = chunkSphere(c);
  // 同じ材料の部品をまとめる（部品ごと・切り方ごとに別々に描いていたのを、材料ごとの1回にする）
  const groups = new Map();                // 材料 → [{ geo, m }]
  for (const b of buckets.values()) {
    const r = vrt.get(b.vid);
    const mat = r.parts[b.k].mat;
    let g = groups.get(mat);
    if (!g) { g = []; groups.set(mat, g); }
    for (const pc of b.list) g.push({ geo: b.geo, m: pieceMatrix(pc, new THREE.Matrix4(), r) });
  }
  for (const [mat, items] of groups) {
    const geo = mergeChunkGeos(items);
    if (!geo) continue;
    const mesh = new THREE.Mesh(geo, mat);
    mesh.frustumCulled = false;          // 範囲の管理は cullChunks が区画ごとに行う
    // 影：シェーダーの切り替えで影の描画が止まっていれば、ここで影を落としても負担はない
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.userData.mergedChunk = true;    // 破棄するときに、まとめた形も一緒に破棄する
    scene.add(mesh);
    c.meshes.push(mesh);
  }
  return true;
}
// 区画の描画物を外して片付ける（1つで失敗しても、残りの片付けと区画の状態は必ず整える）
function freeChunkMesh(m) {
  try { scene.remove(m); } catch (e) {}
  try {
    // まとめた形（mergedChunk）は、この区画だけのものなので形ごと破棄する。InstancedMesh 以外には dispose() が無いことがある
    if (m.userData && m.userData.mergedChunk && m.geometry && m.geometry.dispose) m.geometry.dispose();
    if (typeof m.dispose === 'function') m.dispose();
  } catch (e) {}
}
function dropChunkMeshes(c) {
  const list = c.meshes;
  c.meshes = null;                       // 先に状態を戻す（途中で失敗しても、区画が壊れた状態で残らないように）
  if (!list) return;
  for (const m of list) freeChunkMesh(m);
}
// ---- 画面の外の区画を描かない（見た目は変わらない）----
// 区画を囲む球を作り、カメラにも影（太陽から見た範囲）にも入らない区画だけ描画を止める。
// 影は、影を落とす側の範囲に入る区画は残すので、影の形も変わらない。
const _cullFr = new THREE.Frustum();
const _cullPM = new THREE.Matrix4();
const _cullSph = new THREE.Sphere();
const _cullSh = new THREE.Vector3();
const CULL_PAD = 8;   // 1フレーム分の動きや更新の遅れを見込んで、少し大きめに囲む
function variantRad(r) {
  if (r.rad) return r.rad;
  let m = 1;
  for (const p of r.parts) {
    if (!p.geo) continue;
    if (!p.geo.boundingSphere) p.geo.computeBoundingSphere();
    const s = p.geo.boundingSphere;
    m = Math.max(m, s.center.length() + s.radius);
  }
  r.rad = m * 1.05 + 1;
  return r.rad;
}
function chunkSphere(c) {
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (const pc of c.pieces) {
    if (!isFinitePiece(pc)) continue;
    const r = vrt.get(pc.v);
    const pr = (r && r.isModel) ? variantRad(r) : Math.hypot(pc.w, 1, pc.l) + 2;
    x0 = Math.min(x0, pc.x - pr); x1 = Math.max(x1, pc.x + pr);
    y0 = Math.min(y0, pc.y - pr); y1 = Math.max(y1, pc.y + pr);
    z0 = Math.min(z0, pc.z - pr); z1 = Math.max(z1, pc.z + pr);
  }
  if (x0 === Infinity) return null;
  return {
    x: (x0 + x1) / 2, y: (y0 + y1) / 2, z: (z0 + z1) / 2,
    r: Math.hypot(x1 - x0, y1 - y0, z1 - z0) / 2 + CULL_PAD
  };
}
function cullChunks() {
  camera.updateMatrixWorld();
  _cullPM.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  _cullFr.setFromProjectionMatrix(_cullPM);
  const shOn = renderer.shadowMap.enabled && sun.castShadow;
  const sc = sun.shadow.camera;
  if (shOn) sc.updateMatrixWorld();
  for (const c of chunks.values()) {
    if (!c.meshes) continue;
    const s = c.sphere;
    let vis = true;
    if (s) {
      _cullSph.center.set(s.x, s.y, s.z);
      _cullSph.radius = s.r;
      vis = _cullFr.intersectsSphere(_cullSph);
      if (!vis && shOn) {
        // 影の範囲（太陽から見た正射影の箱と奥行き）に入るなら、カメラに映らなくても影のために残す
        _cullSh.set(s.x, s.y, s.z).applyMatrix4(sc.matrixWorldInverse);
        const rr = s.r;
        vis = _cullSh.x + rr >= sc.left && _cullSh.x - rr <= sc.right &&
              _cullSh.y + rr >= sc.bottom && _cullSh.y - rr <= sc.top &&
              -_cullSh.z + rr >= sc.near && -_cullSh.z - rr <= sc.far;
      }
    }
    for (const m of c.meshes) m.visible = vis;
  }
}
// 区画を描く範囲（区画の数）。描画距離の設定を使うか、マス数で指定するかを切り替える
function roadRegionsR() {
  if (settings.roadDistOn) return Math.max(1, Math.ceil(settings.roadDist / RC));
  return Math.ceil(((RD || 6) + 1) * CS / RC) + 1;
}
// 毎フレーム：描画距離の内側の区画だけ描く（1フレームに1区画ずつ作って滑らかに）
function updateVisible() {
  cutFrame = { t0: performance.now(), n: 0 };
  try { updateVisibleInner(); } finally { cutFrame = null; }
}
function updateVisibleInner() {
  const pcx = Math.floor(player.pos.x / RC), pcz = Math.floor(player.pos.z / RC);
  const R = roadRegionsR();
  let budget = 1;
  for (const c of chunks.values()) {
    const inR = Math.abs(c.cx - pcx) <= R && Math.abs(c.cz - pcz) <= R;
    if (inR) {
      if (!c.meshes && budget > 0) { if (buildChunk(c)) budget--; }
    } else if (c.meshes) {
      dropChunkMeshes(c);
    }
  }
}

// ============================================================
// 敷設の確定・取り消し・個別削除
// ============================================================
function roadTap() {
  const t = cursorTarget();
  if (!t) { toast('地面に向けてタップしてください'); return; }
  if (!rs.pending) {
    rs.pending = { p: t.p.clone(), d: t.d ? t.d.clone() : null, sl: t.sl, node: t.node };
    rs.mid = null; rs.nextMid = false;
    toast('始点を指定しました。（中間点は「中間点」ボタン／Mキー）終点をタップ');
    return;
  }
  if (rs.nextMid) {
    if (t.p.distanceTo(rs.pending.p) < 0.5) { toast('中間点は始点から離して置いてください'); return; }
    rs.mid = t.p.clone();
    rs.nextMid = false;
    toast('中間点を置きました。終点をタップ');
    return;
  }
  const path = computePath(rs.pending, t, rs.mid);
  if (!path.length) { toast('距離が短すぎます'); return; }
  commit(path, rs.pending, t);
  rs.mid = null;
}
function commit(path, from, to) {
  const kind = rs.mode, vid = st.sel[kind];
  const w = kind === 'rail' ? W_RAIL : W_ROAD;
  const g = ++st.gid;
  for (const s of path) st.pieces.push(makePiece(vid, kind, w, s, g));
  const first = path[0], last = path[path.length - 1];
  if (!from.node) st.nodes.push({ p: from.p.clone(), d: hz(first.tan).negate(), sl: -first.tan.y / hlen(first.tan), kind, g });
  let endNode = to.node;
  if (!endNode) {
    endNode = { p: to.p.clone(), d: hz(last.tan), sl: last.tan.y / hlen(last.tan), kind, g };
    st.nodes.push(endNode);
  }
  st.undo.push({ g });
  if (st.undo.length > 200) st.undo.shift();
  rs.pending = { p: endNode.p.clone(), d: endNode.d.clone(), sl: endNode.sl, node: endNode };
  rebuildMain();
  saveAll();
}

function removeGroup(g) {
  st.pieces = st.pieces.filter(p => p.g !== g);
  st.nodes = st.nodes.filter(n => n.g !== g);
  st.undo = st.undo.filter(u => u.g !== g);
  rs.pending = null;
  rs.mid = null;
  rebuildMain();
  saveAll();
}
function nearestGroup(p, maxDist) {
  let best = null, bd = maxDist;
  const cx = Math.floor(p.x / RC), cz = Math.floor(p.z / RC);
  for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
    const c = chunks.get((cx + dx) + ',' + (cz + dz));
    if (!c) continue;
    for (const pc of c.pieces) {
      const d = Math.hypot(pc.x - p.x, pc.z - p.z);
      if (d < bd && Math.abs(pc.y - p.y) < 3) { bd = d; best = pc; }
    }
  }
  return best;
}
function roadBreak() {
  if (rs.mid) { rs.mid = null; toast('中間点を取り消しました'); return; }
  if (rs.nextMid) { rs.nextMid = false; toast('中間点の指定を取り消しました'); return; }
  if (rs.pending) { rs.pending = null; toast('始点をキャンセルしました'); return; }
  const t = cursorTarget();
  if (!t) return;
  const pc = nearestGroup(t.p, 1.8);
  if (!pc) { toast('削除できる敷設がありません（対象に近づけてください）'); return; }
  const n = st.pieces.filter(p => p.g === pc.g).length;
  removeGroup(pc.g);
  toast(`この敷設（${n}区間）を削除しました`);
}
function undoRoad() {
  const rec = st.undo.pop();
  if (!rec) { toast('元に戻す敷設がありません'); return; }
  removeGroup(rec.g);
  toast('直前の敷設を元に戻しました');
}
function clearAll() {
  if (!confirm('敷設した道路・線路をすべて削除しますか？')) return;
  st.pieces = []; st.nodes = []; st.undo = []; rs.pending = null; rs.mid = null;
  rebuildMain();
  saveAll();
  toast('すべて削除しました');
}
function toggleMid() {
  if (!rs.mode) return;
  if (!rs.pending) { toast('先に始点を指定してください'); return; }
  rs.nextMid = !rs.nextMid;
  toast(rs.nextMid ? '次のタップを中間点にします' : '中間点の指定を解除しました');
  updateMidBtn();
}

// ============================================================
// 描画の更新（変更時は区画を作り直す。実際の描画は updateVisible が担当）
// ============================================================
function rebuildMain() {
  indexPieces();
}
function ghostMat(r, k) {
  if (!r.ghost) {
    r.ghost = r.parts.map(p => {
      const m = p.mat.clone();
      m.transparent = true; m.opacity = 0.5; m.depthWrite = false; m.alphaTest = 0;
      m.color.set(0xbfe9ff);
      return m;
    });
  }
  return r.ghost[k];
}
// 「線路・道路に実際のプレビューを表示する」（設定。オフなら、予定の敷設は立方体のつながりで表示して軽くする）
const PREVIEW_KEY = 'vcrt_rd_preview_v1';   // 端末ごとの設定（保存データには入れない）
function realPreviewOn() {
  try { return localStorage.getItem(PREVIEW_KEY) !== '0'; } catch (e) { return true; }
}
let boxGhostMat = null;
function boxGhost() {
  if (!boxGhostMat) boxGhostMat = new THREE.MeshLambertMaterial({ color: 0xbfe9ff, transparent: true, opacity: 0.5, depthWrite: false });
  return boxGhostMat;
}
function showBoxPreview(pieces) {
  if (prevVid !== '__box') { clearPreview(); prevVid = '__box'; }
  for (const rec of prevPool.values()) rec.im.visible = false;
  const ok = pieces.filter(isFinitePiece);
  if (!ok.length) return;
  let rec = prevPool.get('box');
  if (!rec || rec.cap < ok.length) {
    if (rec) scene.remove(rec.im);
    const cap = Math.max(64, ok.length * 2);
    const im = new THREE.InstancedMesh(boxGeo(), boxGhost(), cap);
    im.frustumCulled = false;
    im.renderOrder = 6;
    scene.add(im);
    rec = { im, cap };
    prevPool.set('box', rec);
  }
  rec.im.visible = true;
  rec.im.count = ok.length;
  ok.forEach((pc, i) => rec.im.setMatrixAt(i, pieceMatrix(pc, _M, { isModel: false })));
  rec.im.instanceMatrix.needsUpdate = true;
}
function showPreview(pieces, vid) {
  if (!realPreviewOn()) { showBoxPreview(pieces); return; }
  if (vid !== prevVid) { clearPreview(); prevVid = vid; }
  for (const rec of prevPool.values()) rec.im.visible = false;
  const r = vrt.get(vid);
  if (!r || !r.parts || !pieces.length) return;
  // 予定の経路が動くたびに新しい描画物を増やさない。順番（部品の順）で同じ描画物を使い回す
  const buckets = [...bucketize(pieces).values()];
  buckets.forEach((b, idx) => {
    const slot = 'p' + idx;
    const n = b.list.length;
    let rec = prevPool.get(slot);
    if (!rec || rec.cap < n) {
      if (rec) scene.remove(rec.im);
      const cap = Math.max(32, n * 2);
      const im = new THREE.InstancedMesh(b.geo, ghostMat(r, b.k), cap);
      im.frustumCulled = false;
      im.renderOrder = 6;
      scene.add(im);
      rec = { im, cap };
      prevPool.set(slot, rec);
    }
    if (rec.im.geometry !== b.geo) rec.im.geometry = b.geo;
    rec.im.material = ghostMat(r, b.k);
    rec.im.visible = true;
    rec.im.count = n;
    b.list.forEach((pc, i) => rec.im.setMatrixAt(i, pieceMatrix(pc, _M, r)));
    rec.im.instanceMatrix.needsUpdate = true;
  });
}
function hidePreview() {
  for (const rec of prevPool.values()) rec.im.visible = false;
}
function clearPreview() {
  for (const rec of prevPool.values()) scene.remove(rec.im);
  prevPool = new Map();
  prevVid = null;
}
function makeMarker(color) {
  const m = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.BoxGeometry(0.6, 0.6, 0.6)),
    new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true, opacity: 0.95 })
  );
  m.renderOrder = 7;
  m.visible = false;
  scene.add(m);
  return m;
}

// ============================================================
// モード切替・HUD・中間点ボタン
// ============================================================
function setMode(kind) {
  rs.mode = rs.mode === kind ? null : kind;
  rs.pending = null; rs.mid = null; rs.nextMid = false;
  lastPreviewKey = '';
  syncModeButtons();
  if (rs.mode) toast(rs.mode === 'road' ? '道路モード：始点をタップ' : '線路モード：始点をタップ');
  else toast('敷設モードを終了しました');
}
function syncModeButtons() {
  const a = document.getElementById('rdModeRoad'), b = document.getElementById('rdModeRail');
  if (!a || !b) return;
  a.classList.toggle('on', rs.mode === 'road');
  b.classList.toggle('on', rs.mode === 'rail');
}
function updateMidBtn() {
  const mb = document.getElementById('rdMidBtn');
  if (!mb) return;
  const show = !!rs.mode && started && !menuOpen && !rdOpen && !paused;
  mb.style.display = show ? 'block' : 'none';
  const xb = document.getElementById('rdExitBtn');
  if (xb) xb.style.display = show ? 'block' : 'none';
  mb.classList.toggle('on', rs.nextMid);
  mb.classList.toggle('set', !!rs.mid && !rs.nextMid);
  mb.textContent = rs.nextMid ? '中間点を置く' : (rs.mid ? '中間点 ✓' : '中間点');
}
function updateHud() {
  const hud = document.getElementById('rdHud');
  if (!hud) return;
  if (!rs.mode) { hud.style.display = 'none'; return; }
  hud.style.display = 'block';
  const name = rs.mode === 'road' ? '道路' : '線路';
  const v = variantById(st.sel[rs.mode]);
  let step;
  if (!rs.pending) step = '始点をタップ（敷設の上で左クリック・長押しで削除）';
  else if (rs.nextMid) step = '中間点をタップ';
  else if (rs.mid) step = '終点をタップ（中間点あり）';
  else step = '終点をタップ（中間点は右の「中間点」ボタン）';
  hud.textContent = `${name}モード（${v ? v.name : ''}）：${step} ｜ グリッド ${rs.grid === 0 ? 'フリー' : rs.grid + 'マス'} ｜ 高さ ${rs.offset >= 0 ? '+' : ''}${rs.offset}`;
}

// ============================================================
// フレームごとの処理
// ============================================================
// 画面の文字・ボタンの表示は、毎フレームではなく4フレームに1回（同じ内容を何度も書き直さない）
let roadUiTick = 0;
function roadFrame() {
  requestAnimationFrame(roadFrame);
  updateVisible();
  cullChunks();
  const active = !!rs.mode && started && !menuOpen && !paused && !rdOpen;
  const uiNow = (++roadUiTick % 4) === 0;
  if (uiNow) updateMidBtn();
  if (!active) {
    markerCur.visible = markerPend.visible = markerDel.visible = markerMid.visible = false;
    hidePreview();
    if (uiNow) updateHud();
    lastPreviewKey = '';
    return;
  }
  const t = cursorTarget();
  if (!t) {
    markerCur.visible = markerPend.visible = markerDel.visible = false;
    hidePreview();
    return;
  }
  const vid = st.sel[rs.mode];
  markerCur.visible = true;
  markerCur.position.set(t.p.x, t.p.y + 0.5, t.p.z);
  markerCur.material.color.set(rs.nextMid ? 0x6dff8a : 0x66e0ff);
  if (rs.mid) {
    markerMid.visible = true;
    markerMid.position.set(rs.mid.x, rs.mid.y + 0.5, rs.mid.z);
  } else markerMid.visible = false;

  if (rs.pending) {
    markerDel.visible = false;
    markerPend.visible = true;
    markerPend.position.set(rs.pending.p.x, rs.pending.p.y + 0.5, rs.pending.p.z);
    // 照準が変わったときだけ予定の経路を作り直す（軽量化）
    const key = [rs.mode, rs.nextMid, t.p.x.toFixed(2), t.p.y.toFixed(2), t.p.z.toFixed(2),
      rs.pending.p.x.toFixed(2), rs.pending.p.y.toFixed(2), rs.pending.p.z.toFixed(2),
      rs.mid ? rs.mid.x.toFixed(2) + rs.mid.z.toFixed(2) : '-'].join('|');
    if (key !== lastPreviewKey) {
      lastPreviewKey = key;
      if (!rs.nextMid) {
        const path = computePath(rs.pending, t, rs.mid);
        const w = rs.mode === 'rail' ? W_RAIL : W_ROAD;
        showPreview(path.map(s => makePiece(vid, rs.mode, w, s, 0)), vid);
      } else {
        hidePreview();
      }
    }
  } else {
    markerPend.visible = false;
    hidePreview();
    lastPreviewKey = '';
    const pc = nearestGroup(t.p, 1.8);
    if (pc) {
      markerDel.visible = true;
      markerDel.position.set(pc.x, pc.y + 0.5, pc.z);
      markerCur.material.color.set(0xff6b6b);
    } else {
      markerDel.visible = false;
    }
  }
  hudTick++;
  if (hudTick % 10 === 0) updateHud();
}

// ============================================================
// 入力の割り込み
// ============================================================
const pPlace = window.doPlace, pBreak = window.doBreak;
const pStart = window.startAct, pStop = window.stopAct;

window.doPlace = function () {
  if (rs.mode) return roadTap();
  return pPlace();
};
window.doBreak = function () {
  if (rs.mode) return roadBreak();
  return pBreak();
};
window.startAct = function (kind) {
  if (rs.mode && (kind === 'break' || kind === 'place')) {
    if (acts[kind]) return;
    if (typeof actsBlocked === 'function' && actsBlocked()) return;
    acts[kind] = 'road';
    if (kind === 'break') roadBreak(); else roadTap();
    return;
  }
  return pStart(kind);
};
window.stopAct = function (kind) {
  if (acts[kind] === 'road') { acts[kind] = null; return; }
  return pStop(kind);
};

window.addEventListener('keydown', e => {
  if (e.repeat) return;
  if (e.target && /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
  if (!started || rdOpen || menuOpen) return;
  if (e.code === 'KeyK') setMode('road');
  else if (e.code === 'KeyJ') setMode('rail');
  else if (e.code === 'KeyM' && rs.mode) toggleMid();
  else if (e.code === 'Backspace' && rs.mode) { e.preventDefault(); roadBreak(); }
});

// ============================================================
// パネル
// ============================================================
function openRdPanel() {
  if (settingsEl.classList.contains('show')) return;
  rdOpen = true;
  document.getElementById('rdPanel').classList.add('show');
  menuOpen = true;
  releaseActions();
  for (const k in keys) keys[k] = false;
  if (document.pointerLockElement) document.exitPointerLock();
  renderLists();
  document.getElementById('rdGrid').value = String(rs.grid);
  document.getElementById('rdOffset').value = String(rs.offset);
  syncModeButtons();
}
function closeRdPanel() {
  rdOpen = false;
  document.getElementById('rdPanel').classList.remove('show');
  menuOpen = false;
  if (!isTouch && started) {
    const p = canvas.requestPointerLock && canvas.requestPointerLock();
    if (p && p.catch) p.catch(() => {});
  }
}
function renderLists() {
  const mk = kind => allVariants().filter(v => v.kind === kind).map(v => {
    const thumb = v.texData ? `background:url(${v.texData}) center/cover` : 'background:#3a4450';
    const sel = st.sel[kind] === v.id;
    return `<div class="rd-item ${sel ? 'sel' : ''}">
      <span class="rd-chip" style="${thumb}">${v.builtin ? (kind === 'road' ? '🛣' : '🚆') : ''}</span>
      <span class="rd-name">${v.name}</span>
      <button class="rd-btn small" data-sel="${v.id}" data-kind="${kind}">${sel ? '使用中' : '使う'}</button>
      ${v.builtin ? '' : `<button class="rd-btn small danger" data-del="${v.id}">削除</button>`}
    </div>`;
  }).join('');
  const r = document.getElementById('rdListRoad'), l = document.getElementById('rdListRail');
  if (r) r.innerHTML = mk('road');
  if (l) l.innerHTML = mk('rail');
}
function useVariant(id, kind) {
  st.sel[kind] = id;
  rs.pending = null; rs.mid = null;
  saveAll();
  renderLists();
  rebuildMain();
  toast(`「${variantById(id).name}」を使います`);
}
async function addVariant() {
  const name = (document.getElementById('rdName').value.trim()) || ('カスタム' + (st.variants.length + 1));
  const kind = document.getElementById('rdKind').value;
  const texFile = document.getElementById('rdTex').files[0];
  const modelFile = document.getElementById('rdModel').files[0];
  const scaleStr = document.getElementById('rdScale').value.trim();
  const placeStr = document.getElementById('rdPlace').value;
  const status = document.getElementById('rdStatus');
  if (!modelFile && !texFile) { status.textContent = 'テクスチャかモデルのどちらか（または両方）を選んでください。'; return; }
  let model = null, texData = null;
  try {
    if (texFile) texData = await new Promise((res, rej) => {
      const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(texFile);
    });
    if (modelFile) {
      const x = modelFile.name.split('.').pop().toLowerCase();
      const format = x === 'obj' ? 'obj' : x === 'fbx' ? 'fbx' : (x === 'json' || x === 'bbmodel') ? 'json' : null;
      if (!format) { status.textContent = '対応形式は .obj .fbx .json .bbmodel です。'; return; }
      const data = await new Promise((res, rej) => {
        const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej;
        if (format === 'fbx') r.readAsDataURL(modelFile); else r.readAsText(modelFile);
      });
      model = { format, data };
    }
  } catch (err) {
    status.textContent = 'ファイルの読み込みに失敗しました。';
    return;
  }
  const scale = Number(scaleStr);
  const def = { id: uid(), aid: newAid(), kind, name, texData, model, builtin: false, scale: (scaleStr && scale > 0) ? scale : undefined, place: placeStr === 'raw' ? 'raw' : undefined };
  if (def.model) def.model.key = null;
  status.textContent = 'モデルを読み込み中…';
  await ensureVariant(def);
  if (!vrt.get(def.id).parts) { status.textContent = `モデルを読み込めませんでした：${vrt.get(def.id).err || '形式を確認してください'}`; return; }
  st.variants.push(def);
  st.sel[kind] = def.id;
  saveAll();
  rebuildMain();
  renderLists();
  status.textContent = `「${name}」を追加しました。`;
  document.getElementById('rdName').value = '';
  document.getElementById('rdTex').value = '';
  document.getElementById('rdModel').value = '';
  document.getElementById('rdScale').value = '';
}
function deleteVariant(id) {
  const v = st.variants.find(x => x.id === id);
  if (!v) return;
  if (!confirm(`「${v.name}」を削除しますか？\nこのバリエーションで敷設した道路・線路も消えます。`)) return;
  const gs = new Set(st.pieces.filter(p => p.v === id).map(p => p.g));
  st.variants = st.variants.filter(x => x.id !== id);
  st.pieces = st.pieces.filter(p => p.v !== id);
  st.nodes = st.nodes.filter(n => !gs.has(n.g));
  st.undo = st.undo.filter(u => !gs.has(u.g));
  disposeVrt(vrt.get(id));
  vrt.delete(id);
  for (const key of [v.texKey, v.model && v.model.key]) {
    if (!key) continue;
    const n = blobN.get(key);
    if (n) {
      for (let i = 0; i < n; i++) LIVE.send('rbk:' + key + '#' + i, null, true);
      LIVE.send('rbk:' + key + '#n', null, true);
      blobN.delete(key);
    }
    blobPending.delete(key);
    if (window.VoxelExt && VoxelExt.blobDel) VoxelExt.blobDel(key).catch(() => {});
  }
  if (st.sel[v.kind] === id) st.sel[v.kind] = v.kind === 'road' ? 'std_road' : 'std_rail';
  rs.pending = null; rs.mid = null;
  rebuildMain();
  saveAll();
  renderLists();
  toast('削除しました');
}

function buildUI() {
  const style = document.createElement('style');
  style.textContent = `
  #rdBtn{position:fixed;right:10px;top:86px;z-index:6;background:rgba(0,0,0,.45);color:#fff;
    border:1px solid rgba(255,255,255,.4);border-radius:6px;padding:7px 11px;font-size:13px;cursor:pointer}
  #rdMidBtn{position:fixed;right:12px;top:200px;z-index:8;display:none;background:rgba(0,0,0,.6);color:#fff;
    border:2px solid #fff;border-radius:12px;padding:14px 18px;font-size:16px;font-weight:bold;
    touch-action:manipulation;cursor:pointer;min-width:120px;text-align:center}
  #rdExitBtn{position:fixed;right:12px;top:272px;z-index:8;display:none;background:rgba(120,30,30,.85);color:#fff;
    border:2px solid #ffb3b3;border-radius:12px;padding:12px 16px;font-size:15px;font-weight:bold;
    touch-action:manipulation;cursor:pointer;min-width:120px;text-align:center}
  #rdMidBtn.on{background:#2f7a3c;border-color:#bff5c9}
  #rdMidBtn.set{background:#6a5a1e;border-color:#ffe38a}
  #rdHud{position:fixed;left:50%;bottom:118px;transform:translateX(-50%);z-index:7;background:rgba(0,0,0,.6);
    color:#fff;padding:6px 10px;border-radius:6px;font-size:12px;display:none;pointer-events:none;white-space:nowrap}
  #rdToast{position:fixed;left:50%;top:22%;transform:translateX(-50%);background:rgba(0,0,0,.75);color:#fff;
    padding:8px 14px;border-radius:8px;z-index:60;opacity:0;transition:opacity .3s;pointer-events:none;font-size:13px}
  #rdToast.show{opacity:1}
  .rd-panel{position:fixed;inset:0;background:rgba(0,0,0,.55);display:none;align-items:center;justify-content:center;z-index:41}
  .rd-panel.show{display:flex}
  .rd-box{background:#1b2530;color:#fff;border-radius:10px;padding:16px;width:min(94vw,640px);max-height:92vh;
    overflow:auto;box-sizing:border-box;font-size:14px;box-shadow:0 6px 24px rgba(0,0,0,.5)}
  .rd-box h2{margin:0 0 10px;font-size:18px}
  .rd-box h3{margin:14px 0 6px;font-size:14px;color:#cfe3f5}
  .rd-box .note{font-size:12px;color:#9fb3c8;line-height:1.6;margin:6px 0}
  .rd-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:6px}
  .rd-btn{background:#2e4a66;color:#fff;border:none;border-radius:6px;padding:7px 12px;cursor:pointer;font-size:13px}
  .rd-btn.small{padding:4px 8px;font-size:12px}
  .rd-btn.danger{background:#7a3030}
  .rd-btn.on{background:#4a7a3a}
  .rd-btn.sub{background:#3a3f48}
  .rd-box input,.rd-box select{background:#2a3846;color:#fff;border:1px solid rgba(255,255,255,.3);border-radius:4px;padding:4px 6px;font-size:13px}
  .rd-item{display:flex;align-items:center;gap:6px;background:rgba(255,255,255,.06);border-radius:6px;padding:4px 6px;width:100%;box-sizing:border-box}
  .rd-item.sel{outline:1px solid #8fd08f}
  .rd-chip{width:34px;height:34px;border-radius:5px;display:inline-flex;align-items:center;justify-content:center;font-size:18px}
  .rd-name{flex:1}
  `;
  document.head.appendChild(style);

  const btn = document.createElement('button');
  btn.id = 'rdBtn';
  btn.textContent = '🛣 敷設';
  document.body.appendChild(btn);
  btn.addEventListener('click', e => { e.stopPropagation(); openRdPanel(); });

  const mb = document.createElement('button');
  mb.id = 'rdMidBtn';
  mb.textContent = '中間点';
  document.body.appendChild(mb);
  const midTap = e => { e.preventDefault(); e.stopPropagation(); toggleMid(); };
  mb.addEventListener('touchstart', midTap, { passive: false });
  mb.addEventListener('touchend', e => { e.preventDefault(); e.stopPropagation(); }, { passive: false });
  mb.addEventListener('click', e => { e.stopPropagation(); toggleMid(); });

  // 敷設モード終了（押すと通常のブロック配置に戻る）
  const xb = document.createElement('button');
  xb.id = 'rdExitBtn';
  xb.textContent = '敷設モード終了';
  document.body.appendChild(xb);
  const exitTap = e => { e.preventDefault(); e.stopPropagation(); if (rs.mode) setMode(rs.mode); updateMidBtn(); };
  xb.addEventListener('touchstart', exitTap, { passive: false });
  xb.addEventListener('touchend', e => { e.preventDefault(); e.stopPropagation(); }, { passive: false });
  xb.addEventListener('click', e => { e.stopPropagation(); if (rs.mode) setMode(rs.mode); updateMidBtn(); });

  const hud = document.createElement('div');
  hud.id = 'rdHud';
  document.body.appendChild(hud);

  toastEl = document.createElement('div');
  toastEl.id = 'rdToast';
  document.body.appendChild(toastEl);

  const wrap = document.createElement('div');
  wrap.innerHTML = `
  <div class="rd-panel" id="rdPanel"><div class="rd-box">
    <h2>道路・線路の敷設</h2>
    <div class="rd-row">
      <button class="rd-btn" id="rdModeRoad">🛣 道路モード（K）</button>
      <button class="rd-btn" id="rdModeRail">🚆 線路モード（J）</button>
      <button class="rd-btn sub" id="rdMid">中間点（M）</button>
      <button class="rd-btn sub" id="rdUndo">直前を元に戻す</button>
      <button class="rd-btn danger" id="rdClear">すべて削除</button>
    </div>
    <h3>配置</h3>
    <div class="rd-row">
      <label>グリッド
        <select id="rdGrid">
          <option value="1">1マス</option><option value="0.5">0.5マス</option><option value="0">フリー（グリッド無し）</option>
        </select>
      </label>
      <label>高さ（地表から）
        <input type="number" id="rdOffset" step="0.25" value="0" style="width:90px"> マス
      </label>
    </div>
    <p class="note">
      <b>敷設の手順</b>：①始点をタップ → ②（任意）「中間点」ボタン（画面右側）を押してから、カーブの途中をタップ → ③終点をタップ。
      坂（勾配）も曲線と同じく、角度がなめらかに変わります。既存の道路の端に近づけると吸着し、そこから続けて敷設できます。
    </p>
    <p class="note">操作：右クリック／タップで点を指定。左クリック／長押しで、敷設の上なら「その敷設を削除」、途中ならキャンセル。Backspaceでも取り消せます。</p>
    <p class="note">軽量化：描画距離の外の敷設は描画されません。近づくと順に表示されます。</p>
    <h3>道路のバリエーション</h3>
    <div id="rdListRoad" style="display:flex;flex-direction:column;gap:4px"></div>
    <h3>線路のバリエーション</h3>
    <div id="rdListRail" style="display:flex;flex-direction:column;gap:4px"></div>
    <h3>バリエーションを追加（インポート）</h3>
    <div class="rd-row">
      <input id="rdName" placeholder="名前" style="flex:1;min-width:140px">
      <select id="rdKind"><option value="road">道路</option><option value="rail">線路</option></select>
    </div>
    <div class="rd-row"><label>テクスチャ <input type="file" id="rdTex" accept="image/png,image/jpeg"></label></div>
    <div class="rd-row"><label>モデル <input type="file" id="rdModel" accept=".obj,.fbx,.json,.bbmodel"></label></div>
    <div class="rd-row"><label>スケール（空欄＝自動）<input id="rdScale" type="number" step="0.01" min="0.001" style="width:100px"></label></div>
    <div class="rd-row"><label>モデルの位置 <select id="rdPlace"><option value="center">自動で中心に合わせる（今まで通り）</option><option value="raw">Blockbenchで作った位置のまま</option></select></label></div>
    <p class="note">モデルは縮めずに使います。進行方向をZ軸、道幅をX軸にしてください。</p>
    <div class="rd-row">
      <button class="rd-btn" id="rdSave">追加して登録</button>
      <button class="rd-btn sub" id="rdClose">閉じる</button>
    </div>
    <p class="note" id="rdStatus"></p>
  </div></div>`;
  while (wrap.firstChild) document.body.appendChild(wrap.firstChild);

  document.getElementById('rdModeRoad').addEventListener('click', () => setMode('road'));
  document.getElementById('rdModeRail').addEventListener('click', () => setMode('rail'));
  document.getElementById('rdMid').addEventListener('click', toggleMid);
  document.getElementById('rdUndo').addEventListener('click', undoRoad);
  document.getElementById('rdClear').addEventListener('click', clearAll);
  document.getElementById('rdGrid').addEventListener('change', e => {
    rs.grid = Number(e.target.value); saveAll();
  });
  document.getElementById('rdOffset').addEventListener('change', e => {
    rs.offset = clamp(Number(e.target.value) || 0, -40, 60);
    e.target.value = String(rs.offset);
    saveAll();
  });
  document.getElementById('rdSave').addEventListener('click', addVariant);
  document.getElementById('rdClose').addEventListener('click', closeRdPanel);
  const onList = e => {
    const s = e.target.dataset.sel, d = e.target.dataset.del;
    if (s) useVariant(s, e.target.dataset.kind);
    if (d) deleteVariant(d);
  };
  document.getElementById('rdListRoad').addEventListener('click', onList);
  document.getElementById('rdListRail').addEventListener('click', onList);
  window.addEventListener('keydown', e => {
    if (e.code === 'Escape' && rdOpen) closeRdPanel();
  });
}

// ============================================================
// 初期化
// ============================================================
function init() {
  loadAll();
  // 以前の保存形式（素材の参照なし）のものも、一度書き直して、統一・参加で素材が届くようにする
  if (st.variants.some(v => !v.builtin && (v.texKey || (v.model && v.model.key)))) saveAll();
  buildUI();
  markerCur = makeMarker(0x66e0ff);
  markerPend = makeMarker(0xffd84a);
  markerDel = makeMarker(0xff4d4d);
  markerMid = makeMarker(0x6dff8a);
  rebuildMain();
  ensureAll();
  requestAnimationFrame(roadFrame);
}
window.VoxelSync = window.VoxelSync || {};
VoxelSync.road = { reload: () => { loadAll(); rebuildMain(); if (typeof ensureAll === 'function') ensureAll(); } };

init();

// 自動車交通（voxel-craft-traffic.js）から、道路と同じ「地面の点」「経路の計算」「操作間隔」を使うための窓口
window.VoxelRoad = {
  surfacePoint, computePath, Y_LIFT,
  getGrid: () => rs.grid,
  getOffset: () => rs.offset,
  exportAssets, assetConflicts, importAssets        // アセットの保存・読み込み（voxel-craft-ext.js の設定から使う）
};

// 設定パネル：「線路・道路に実際のプレビューを表示する」（この端末だけの設定）
function addPreviewSection() {
  const sbox = document.querySelector('#settings .sbox');
  const closeBtn = document.getElementById('settingsClose');
  if (!sbox || !closeBtn || document.getElementById('rdPreviewToggle')) return;
  const sec = document.createElement('div');
  sec.innerHTML =
    '<h3>線路・道路の敷設プレビュー</h3>' +
    '<label class="chk"><input type="checkbox" id="rdPreviewToggle"> 線路・道路に実際のプレビューを表示する</label>' +
    '<p class="note">オフにすると、敷設の前の半透明プレビューは立方体のつながりだけで表示し、軽くなります。敷設を確定すると、実際のモデルで敷かれます（この端末だけの設定です）。</p>';
  sbox.insertBefore(sec, closeBtn);
  const cb = document.getElementById('rdPreviewToggle');
  cb.checked = realPreviewOn();
  cb.addEventListener('change', () => {
    try { localStorage.setItem(PREVIEW_KEY, cb.checked ? '1' : '0'); } catch (e) {}
    clearPreview();          // 表示を作り直す
    lastPreviewKey = '';
  });
}
// 設定パネルが後から組まれることもあるので、入るまで少しずつ試す
{
  let tries = 0;
  const timer = setInterval(() => {
    addPreviewSection();
    if (document.getElementById('rdPreviewToggle') || ++tries > 60) clearInterval(timer);
  }, 500);
}

})();

