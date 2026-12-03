
// voxel-craft-live.js が読み込まれていなければ、同じ場所から読み込む
(function () {
  if (window.VoxelLive || document.querySelector('script[src*="voxel-craft-live.js"]')) return;
  const here = document.currentScript && document.currentScript.src ? document.currentScript.src : location.href;
  const s = document.createElement('script');
  s.src = new URL('voxel-craft-live.js', here).href;
  document.head.appendChild(s);
})();
/* voxel-craft-diag.js (v1)  斜めグリッド配置
 *  ・「設定」→「斜めグリッド配置」で角度を決めると、その角度に傾いた格子（横方向）にブロックを置ける
 *  ・都市の斜めの区画づくり用。角度は 0（通常）〜89.5 度
 *  ・置いたブロックは保存され（この端末）、マルチプレイでは相手にも届く
 *  ・当たり判定はない（歩けてしまう）。見た目と配置のためのもの
 * 読み込み順： … fx → diag → players → ui
 */
(function () {
'use strict';

// ---------- 部屋の通信への窓口（voxel-craft-live.js） ----------
// 読み込みの順番に関係なく動くように、窓口が無いときは待ってから登録する
// 窓口が無いときは、送信・参照は何もしない（エラーで止まらない）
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
    roomId() { return window.VoxelLive ? VoxelLive.roomId() : null; },
    kv() { return window.VoxelLive ? VoxelLive.kv() : null; },
    nowTs() { return window.VoxelLive ? VoxelLive.nowTs() : Date.now(); }
  };
})();

// ext.js の内部の名前を、window.VoxelExt から受け取る（ext.js は外から見えないため）
const { CUSTOM_BASE, ext, defRT, tiltList, addTilt, removeTilt, pickTarget, pushHistory, isTool, snapOn, wholeCell } = window.VoxelExt;

const KEY = 'voxelcraft_diag_v1';
const DEG_KEY = 'voxelcraft_diag_deg';
const recs = new Map();     // キー -> 記録 { key, id, h, a, i, j, k, st, ts, ent }
const waiting = [];         // 定義がまだ届いていない記録
let deg = 0;
try { deg = Math.min(89.5, Math.max(0, Number(localStorage.getItem(DEG_KEY)) || 0)); } catch (e) {}

// ============================================================
// 1. 格子の計算（原点は世界の中心。角度ごとに傾いた格子）
// ============================================================
const UP = new THREE.Vector3(0, 1, 0);
function frame(a) {
  const t = a * Math.PI / 180;
  return {
    u: new THREE.Vector3(Math.cos(t), 0, Math.sin(t)),     // 格子の横方向
    v: new THREE.Vector3(-Math.sin(t), 0, Math.cos(t)),    // 格子の奥行き方向
    q: new THREE.Quaternion().setFromAxisAngle(UP, -t)     // ブロックの向き（格子に合わせる）
  };
}
// 格子の大きさ（ext の格子設定：1.0 / 0.5 / 0.25 / 0＝フリー）。斜めの置き方も、この設定に従う
function gridNow() { return typeof ext.grid === 'number' ? ext.grid : 1; }
// 置く位置（中心から0.5を引いた値）を、格子に合わせる。g=1 は従来どおり（マスの中に入る位置）
function cellOf(p, a, g) {
  const F = frame(a);
  const du = p.dot(F.u), dv = p.dot(F.v), dy = p.y;
  if (g === undefined || g === 1) return { i: Math.floor(du), j: Math.floor(dv), k: Math.floor(dy), g: 1 };
  if (g === 0) return { i: du - 0.5, j: dv - 0.5, k: dy - 0.5, g: 0 };          // フリー：格子に合わせない
  const sn = x => Math.round((x - 0.5) / g) * g;                                 // 0.5 / 0.25：中心が格子の線に乗る
  return { i: sn(du), j: sn(dv), k: sn(dy), g };
}
// 吸着ONのとき：当てたブロックの列に揃える（面の端を狙っても半マスずれない）。
// 当てたのが斜めのブロックなら、そのブロックの格子に揃える（角度も同じ）。
// 吸着OFFのとき、フリーのときは従来どおり cellOf で格子に合わせる。
function diagCellFor(p, a, q) {
  const g = gridNow();
  if (!snapOn() || g === 0) return cellOf(q, a, g);
  let ref = null;
  if (p.kind === 'tilt' && p.ent) {
    const rec = p.ent.diag ? recs.get(p.ent.diag) : null;
    ref = rec ? centerOf(rec, rec.a) : new THREE.Vector3(p.ent.c[0], p.ent.c[1], p.ent.c[2]);
  } else if (p.kind === 'vox' && p.h) {
    ref = new THREE.Vector3(p.h.x + 0.5, p.h.y + 0.5, p.h.z + 0.5);
  }
  if (!ref) return cellOf(q, a, g);
  const F = frame(a);
  const d = q.clone().sub(ref);
  const cc = ref.clone()
    .addScaledVector(F.u, wholeCell(d.dot(F.u)))
    .addScaledVector(F.v, wholeCell(d.dot(F.v)))
    .add(new THREE.Vector3(0, wholeCell(d.y), 0));
  return { i: cc.dot(F.u) - 0.5, j: cc.dot(F.v) - 0.5, k: cc.y - 0.5, g };
}
function centerOf(c, a) {
  const F = frame(a);
  return new THREE.Vector3()
    .addScaledVector(F.u, c.i + 0.5)
    .addScaledVector(F.v, c.j + 0.5)
    .add(new THREE.Vector3(0, c.k + 0.5, 0));
}
function keyFor(a, c) {
  const g = c.g === undefined ? 1 : c.g;
  const f = x => (g === 1 ? String(x) : Number(x).toFixed(3));
  return Number(a).toFixed(2) + '|' + f(c.i) + ',' + f(c.j) + ',' + f(c.k) + (g === 1 ? '' : '@' + g);
}

// ============================================================
// 2. 画面に出す・消す
// ============================================================
// モデルの向き（配置方式）：角度の格子の向き × モデル自身の向き。立方体はそのまま
function modelLocalQuat(st) {
  const qY = new THREE.Quaternion().setFromAxisAngle(UP, ((st && st.rot) || 0) * Math.PI / 2);
  if (st && st.qb) return new THREE.Quaternion(st.qb[0], st.qb[1], st.qb[2], st.qb[3]).multiply(qY);
  return qY;
}
function randRotAt(x, y, z) {
  let h = Math.imul(x | 0, 73856093) ^ Math.imul(y | 0, 19349663) ^ Math.imul(z | 0, 83492791);
  h = Math.imul(h ^ (h >>> 13), 0x5bd1e995);
  h ^= h >>> 15;
  return (h >>> 0) % 4;
}
function orientFor(def, p) {
  if (!(def && def.kind === 'model')) return { rot: ext.rot, qb: null, model: false };
  const o = def.orient || 'fixed';
  if (o === 'four') {
    const k = ((Math.round((player.yaw + Math.PI) / (Math.PI / 2)) % 4) + 4) % 4;   // 設置した人の方を向く
    return { rot: k, qb: null, model: true };
  }
  if (o === 'free' && p && p.normal) {
    const q = new THREE.Quaternion().setFromUnitVectors(UP, p.normal.clone().normalize());
    return { rot: ext.rot, qb: [q.x, q.y, q.z, q.w], model: true };
  }
  if (o === 'random' && p && p.point && p.normal) {
    const q = p.point.clone().addScaledVector(p.normal, 0.5);
    return { rot: randRotAt(Math.floor(q.x), Math.floor(q.y), Math.floor(q.z)), qb: null, model: true };
  }
  return { rot: ext.rot, qb: null, model: true };
}
// モデルの中心を置く位置へ合わせる量（ext の modelShift と同じ考え方）
function modelShiftD(id, q) {
  const rt = id >= CUSTOM_BASE ? defRT.get(id) : null;
  const bb = rt && rt.def && rt.def.kind === 'model' && rt.bb;
  return bb ? bb.bc.clone().applyQuaternion(q).negate() : new THREE.Vector3(0, -0.5, 0).applyQuaternion(q);
}
function addVisual(r) {
  const F = frame(r.a);
  const st = r.st || {};
  const q = st.model ? F.q.clone().multiply(modelLocalQuat(st)) : F.q;
  const cc = centerOf(r, r.a);
  if (st.model) cc.add(modelShiftD(r.id, q));
  if (!addTilt(r.id, [cc.x, cc.y, cc.z], q, r.st)) return false;
  const ent = tiltList[tiltList.length - 1];
  ent.diag = r.key;
  r.ent = ent;
  return true;
}
function removeVisual(r) {
  if (r.ent) removeTilt(r.ent);
  r.ent = null;
}
// 置けるかどうか（定義がまだなら false）
function resolveId(r) {
  const id = r.h ? VoxelCustom.localIdFor(r.h) : r.id;
  if (id == null) return false;
  if (id >= CUSTOM_BASE) {
    const rt = defRT.get(id);
    if (!rt || !rt.ready) return false;
  }
  r.id = id;
  return true;
}
function tryVisual(r) {
  if (!resolveId(r)) return false;
  return addVisual(r);
}

// ============================================================
// 3. 保存と通信
// ============================================================
function writeStore(key, json) {
  try { localStorage.setItem(key, json); } catch (e) {}
  VoxelExt.blobPut('idb:' + key, json).catch(e => console.error('保存できませんでした', e));
}
async function readStore(key) {
  // 2か所（IndexedDB と localStorage）に同じ記録がある。古い空の方（"[]"など）で、新しい作業が隠れないように、
  // 件数の多い方を使う（同じなら localStorage を使う）
  let a = null, b = null;
  try { a = await VoxelExt.blobGet('idb:' + key); } catch (e) {}
  try { b = localStorage.getItem(key); } catch (e) {}
  // 注意：IndexedDB は非同期で書くため、ページを閉じる直前に保存すると古いままのことがある。
  // 同期で書く localStorage が読めるならそれを正とする（件数で選ぶと、消したものが戻ってしまう）
  const ok = t => { try { return Array.isArray(JSON.parse(t)); } catch (e) { return false; } };
  if (b && ok(b)) return b;
  return a || b;
}
let diagLoaded = false;
// この端末だけの斜めブロック（保存する）。部屋にいる間は部屋の記録だけを画面に出し、この端末のものは隠す（傾きブロックと同じ考え方）
const locRecs = new Map();
const dgTombs = new Map();    // 部屋で壊したもの key -> { ts, room }（部屋に届くまで送り続ける）
let dgScope = null;
function save() {
  if (!diagLoaded) return;
  const list = [...locRecs.values()].map(r => ({ key: r.key, id: r.id, h: r.h, a: r.a, i: r.i, j: r.j, k: r.k, g: r.g, st: r.st, ts: r.ts }));
  writeStore(KEY, JSON.stringify(list));
}
function dgSig(o) { return JSON.stringify([o.h || null, o.h ? null : (o.id ?? null), o.a, o.i, o.j, o.k, o.g ?? 1, o.st || null]); }
function sendRec(r) {
  const v = { a: r.a, i: r.i, j: r.j, k: r.k, g: r.g ?? 1, st: r.st, ts: r.ts };
  if (r.h) v.h = r.h; else v.id = r.id;
  LIVE.send('dg:' + r.key, v);
}
function sendTomb(key) { LIVE.send('dg:' + key, undefined, true); }
function dgScopeNow() { return LIVE.roomId() || 'local'; }
function showRec(r) { recs.set(r.key, r); if (!tryVisual(r)) waiting.push(r); }
function dgSwitchScope(s) {
  for (const r of [...recs.values()]) if (r.src !== s) { removeVisual(r); recs.delete(r.key); }
  dgScope = s;
  if (s === 'local') for (const r of locRecs.values()) if (!recs.has(r.key)) showRec(r);
}
// 部屋の記録を一つ反映する（新しい方が勝つ。部屋で壊したものは、相手が後から置き直すまで戻さない）
function dgLog(t) { try { if (window.VoxelDebug) VoxelDebug.log('斜め・0.5マス', t); } catch (e) {} }
function dgApply(key, val, s) {
  const t = dgTombs.get(key);
  if (t) { if (!val.del && (val.ts || 0) > t.ts) dgTombs.delete(key); else return; }
  const cur = recs.get(key);
  if (val.del) {
    if (cur && cur.src === s && cur.ts <= (val.ts || 0)) { removeVisual(cur); recs.delete(key); dgLog('消す ' + key.slice(0, 24)); }
    return;
  }
  const v = val.v || {};
  if (cur && cur.src === s) {
    if (cur.ts >= (val.ts || 0)) return;
    if (cur.sig === dgSig(v)) { cur.ts = val.ts || 0; return; }      // 中身が同じなら描き直さない
  }
  if (cur) { removeVisual(cur); recs.delete(key); }
  dgLog('受け取り ' + key.slice(0, 24) + '（' + (v.h ? '自作ブロック' : '標準ブロック ' + v.id) + '）');
  showRec({ key, id: v.id, h: v.h || null, a: Number(v.a), i: v.i, j: v.j, k: v.k, g: v.g ?? 1, st: v.st || null, ts: val.ts || 0, src: s, sig: dgSig(v) });
}
// 部屋の記録と食い違うものを直す：部屋の記録（kv）を正とする
function dgSync() {
  if (!diagLoaded) return;
  const s = dgScopeNow();
  if (s !== dgScope) dgSwitchScope(s);
  if (s === 'local' || !LIVE.connected()) return;
  const kv = LIVE.kv();
  if (!kv) return;
  for (const [k, val] of kv) if (k.startsWith('dg:')) dgApply(k.slice(3), val, s);
  // 部屋に無いもの：この端末で置いたものは送り直す。それ以外（部屋で壊された）は消す
  for (const r of [...recs.values()]) {
    if (r.src !== s || kv.has('dg:' + r.key)) continue;
    if (r.own) sendRec(r); else { removeVisual(r); recs.delete(r.key); }
  }
  // 壊したものが部屋に届いていなければ、届くまで送り続ける
  for (const [key, t] of [...dgTombs]) {
    if (t.room !== s) { dgTombs.delete(key); continue; }
    const e = kv.get('dg:' + key);
    if (e && (e.del || (e.ts || 0) > t.ts)) { dgTombs.delete(key); continue; }
    sendTomb(key);
  }
}

// ============================================================
// 4. 置く・壊す
// ============================================================
// 置く角度：斜めのブロックに当てたら、そのブロックの角度に吸着する。それ以外は設定の角度
function angleFor(p) {
  if (p && p.kind === 'tilt' && p.ent && p.ent.diag) {
    const r = recs.get(p.ent.diag);
    if (r) return r.a;
  }
  return deg;
}
function placeDiag(id, a) {
  const p = pickTarget();
  if (!p) return;
  const q = p.point.clone().addScaledVector(p.normal, 0.5);
  const c = diagCellFor(p, a, q);
  const key = keyFor(a, c);
  if (recs.has(key)) { toast('ここにはもうブロックがあります'); return; }
  const cc = centerOf(c, a);
  if (getBlock(Math.floor(cc.x), Math.floor(cc.y), Math.floor(cc.z)) !== AIR &&
      getBlock(Math.floor(cc.x), Math.floor(cc.y), Math.floor(cc.z)) !== WATER) {
    toast('通常のブロックがあるため置けません'); return;
  }
  const pp = player.pos;
  if (Math.abs(cc.x - pp.x) < 0.9 && Math.abs(cc.z - pp.z) < 0.9 && cc.y + 0.5 > pp.y && cc.y - 0.5 < pp.y + 1.8) {
    toast('自分の位置には置けません'); return;
  }
  const rt = id >= CUSTOM_BASE ? defRT.get(id) : null;
  if (id >= CUSTOM_BASE && (!rt || !rt.ready)) return;
  const r = {
    key, id, a, i: c.i, j: c.j, k: c.k, g: c.g, ts: (LIVE.nowTs()),
    st: rt ? (() => { const o = orientFor(rt.def, p); return { color: rt.def.colorable ? ext.curColor : null, rot: o.rot, qb: o.qb, model: o.model }; })() : null,
    h: rt ? VoxelCustom.publishDef(rt.def) : null
  };
  if (!addVisual(r)) { toast('このブロックは斜めには置けません'); return; }
  r.src = dgScopeNow();
  r.own = r.src !== 'local';
  r.sig = dgSig(r);
  recs.set(key, r);
  if (r.src === 'local') { locRecs.set(key, r); save(); }
  else sendRec(r);          // 通信が切れていたら、つながった時に dgSync が送り直す
  if (rt && rt.def.colorable && typeof pushHistory === 'function') pushHistory(ext.curColor);
  playPlace(id);
}
function removeDiag(r) {
  removeVisual(r);
  recs.delete(r.key);
  if (r.src === 'local') { locRecs.delete(r.key); save(); }
  else { dgTombs.set(r.key, { ts: LIVE.nowTs(), room: r.src }); sendTomb(r.key); }
  playBreak(r.id);
}

// ============================================================
// 4b. 範囲でまとめて消す・元に戻す（ワールドエディットのフィル・空気で埋める用）
// ============================================================
function dropDiagKey(key) {
  const r = recs.get(key);
  if (!r) return;
  removeVisual(r);
  recs.delete(key);
  const wi = waiting.indexOf(r);
  if (wi >= 0) waiting.splice(wi, 1);
  if (r.src === 'local') { locRecs.delete(key); save(); }
  else { dgTombs.set(key, { ts: LIVE.nowTs(), room: r.src }); sendTomb(key); }
}
function snapshotDiag(key) {
  const r = recs.get(key);
  if (!r) return null;
  return { key: r.key, id: r.id, h: r.h || null, a: r.a, i: r.i, j: r.j, k: r.k, g: r.g ?? 1, st: r.st || null };
}
// 元に戻す：消した斜めブロックを、同じ記録（同じキー）で置き直す
function restoreDiag(v) {
  if (!v || typeof v.key !== 'string') return false;
  if (recs.has(v.key)) dropDiagKey(v.key);
  const r = { key: v.key, id: v.id, h: v.h || null, a: v.a, i: v.i, j: v.j, k: v.k, g: v.g ?? 1, st: v.st || null, ts: LIVE.nowTs() };
  r.src = dgScopeNow();
  r.own = r.src !== 'local';
  r.sig = dgSig(r);
  recs.set(r.key, r);
  if (r.src === 'local') { locRecs.set(r.key, r); save(); }
  else sendRec(r);
  if (!tryVisual(r)) waiting.push(r);      // 定義がまだなら、届いた時に出す
  return true;
}
// ブロックの占める場所（世界の箱）。画面に出ているものは実際の形、まだのものは向きと大きさから計算
function recBox(cc, q, s, ent) {
  if (ent && ent.obj) return new THREE.Box3().setFromObject(ent.obj);
  const box = new THREE.Box3();
  const k = s || 1;
  for (let n = 0; n < 8; n++) {
    const p = new THREE.Vector3((n & 1) ? 0.5 : -0.5, (n & 2) ? 0.5 : -0.5, (n & 4) ? 0.5 : -0.5)
      .multiplyScalar(k).applyQuaternion(q).add(cc);
    box.expandByPoint(p);
  }
  return box;
}
// 範囲 [mn, mx)（ブロック座標の最小と、最大+1）の中に少しでもはみ出すものを、斜め・0.5マス・傾きから消す
// 戻り値：元に戻す記録（changes）と消した数
function clearBox(mn, mx) {
  const e = 0.05;
  const lo = new THREE.Vector3(mn[0] + e, mn[1] + e, mn[2] + e);
  const hi = new THREE.Vector3(mx[0] - e, mx[1] - e, mx[2] - e);
  const hits = bb => bb.max.x > lo.x && bb.min.x < hi.x && bb.max.y > lo.y && bb.min.y < hi.y && bb.max.z > lo.z && bb.min.z < hi.z;
  const changes = [];
  let count = 0;
  for (const r of [...recs.values()]) {
    const bb = recBox(centerOf(r, r.a), frame(r.a).q, 1, r.ent);
    if (!hits(bb)) continue;
    const snap = snapshotDiag(r.key);
    if (snap) changes.push({ diagRedo: snap });
    dropDiagKey(r.key);
    count++;
  }
  for (const r of [...tlRecs.values()]) {
    const q = new THREE.Quaternion(r.q[0], r.q[1], r.q[2], r.q[3]);
    const bb = recBox(new THREE.Vector3(r.c[0], r.c[1], r.c[2]), q, r.s, r.ent);
    if (!hits(bb)) continue;
    changes.push({ tiltRedo: { id: r.id, c: r.c.slice(), q, st: r.st || null } });
    tlRemove(r.key, true);
    count++;
  }
  return { changes, count };
}

const prevPlace = window.doPlace;
// 斜めグリッドで置くか（斜めのブロックに当てた・設定の角度が0以外）
function diagPlan(p) {
  if (p && p.kind === 'tilt' && p.ent && p.ent.diag) return angleFor(p);
  if (deg) return deg;
  return null;
}
window.doPlace = function () {
  const id = HOTBAR[selIdx];
  const p = isTool(id) ? null : pickTarget();
  const a = p ? diagPlan(p) : null;
  if (a !== null) { placeDiag(id, a); return; }
  const before = tiltList.length;
  const res = prevPlace();
  for (let i = before; i < tiltList.length; i++) tlAdopt(tiltList[i]);
  return res;
};

// 置く前のプレビュー（斜めの角度・格子に合わせて表示する）
VoxelExt.setPlaceHook((p, id) => {
  if (isTool(id)) return null;
  const a = diagPlan(p);
  if (a === null) return null;
  const q = p.point.clone().addScaledVector(p.normal, 0.5);
  const c = diagCellFor(p, a, q);
  const cc = centerOf(c, a);
  const F = frame(a);
  const rt = id >= CUSTOM_BASE ? defRT.get(id) : null;
  const o = orientFor(rt && rt.def, p);
  const fq = o.model ? F.q.clone().multiply(modelLocalQuat({ rot: o.rot, qb: o.qb })) : F.q;
  const off = o.model ? modelShiftD(id, fq) : new THREE.Vector3();
  const pos = cc.clone().add(off);
  const pp = player.pos;
  const blocked = recs.has(keyFor(a, c)) || isSolidAt3(cc) ||
    (Math.abs(cc.x - pp.x) < 0.9 && Math.abs(cc.z - pp.z) < 0.9 && cc.y + 0.5 > pp.y && cc.y - 0.5 < pp.y + 1.8);
  return { pos, q: fq, valid: !blocked };
});
function isSolidAt3(v) {
  const x = Math.floor(v.x), y = Math.floor(v.y), z = Math.floor(v.z);
  const b = getBlock(x, y, z);
  return b !== AIR && b !== WATER;
}
const prevBreak = window.doBreak;
window.doBreak = function () {
  let p = null;
  try { p = pickTarget(); } catch (e) { p = null; }
  if (p && p.kind === 'tilt' && p.ent && p.ent.diag) {
    const r = recs.get(p.ent.diag);
    if (r) { removeDiag(r); return; }
  }
  if (p && p.kind === 'tilt' && p.ent && p.ent.tl) {
    const id = p.ent.id;
    tlRemove(p.ent.tl, true);
    if (typeof playBreak === 'function') playBreak(id);
    return;
  }
  return prevBreak();
};

// ============================================================
// 5. 相手の置いた斜めブロック
// ============================================================
LIVE.onOp('dg', rec => {
  const s = dgScopeNow();
  if (s === 'local') return;
  dgApply(String(rec.key).slice(3), { v: rec.v, del: !!rec.del, ts: rec.ts || 0 }, s);
});

// 届くのを待っている理由を、15秒ごとに console に出す（原因の確認用）
let lastWaitLog = 0;
function logWaitingReasons(tag, list) {
  const now = Date.now();
  if (!list.length || now - lastWaitLog < 15000) return;
  lastWaitLog = now;
  for (const r of list.slice(0, 5)) {
    const id = r.h ? VoxelCustom.localIdFor(r.h) : r.id;
    const rt = id != null && id >= CUSTOM_BASE ? defRT.get(id) : null;
    console.warn('[' + tag + '] 待機中:', r.key, { id, hashFound: r.h ? id != null : 'n/a', defReady: rt ? !!rt.ready : 'n/a' });
  }
}
function retryWaiting() {
  for (let n = waiting.length - 1; n >= 0; n--) {
    const r = waiting[n];
    if (recs.get(r.key) !== r) { waiting.splice(n, 1); continue; }
    if (tryVisual(r)) waiting.splice(n, 1);
  }
  logWaitingReasons('斜めブロック', waiting);
}
VoxelCustom.onAdopt(retryWaiting);
setInterval(retryWaiting, 1000);

// ============================================================
// 6. 起動（保存していた斜めブロックを、画面に戻す）
// ============================================================
(async function loadDiagStore() {
  let list;
  try { list = JSON.parse((await readStore(KEY)) || '[]'); }
  catch (e) { console.error('斜めブロックの保存データを読めませんでした', e); return; }   // 読めないときは上書きしない
  for (const r of list) {
    if (!r || typeof r.key !== 'string' || locRecs.has(r.key)) continue;
    r.src = 'local';
    locRecs.set(r.key, r);
  }
  diagLoaded = true;
  dgSync();
})();

// ============================================================
// 6b. グリッド（0.5マスなど）で傾けて置いたブロックの保存と通信
//  ・この端末（ローカル）と、部屋（マルチ）で別々に覚える。部屋に入ると部屋のものを、出るとローカルのものを出す
// ============================================================
const TL_KEY = 'voxelcraft_tilt_v1';
const tlRecs = new Map();     // キー -> 記録 { key, id, h, c, q, st, ts, src, ent }
const tlWaiting = [];         // 定義がまだ届いていない記録
let tlScope = null;
const tlLocRecs = new Map();   // この端末の傾きブロック（保存の元）。部屋にいる間に画面から外しても、ここは消さない
function tlNewKey() { return 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
function tlScopeNow() { return LIVE.roomId() || 'local'; }
function tlStrip(r) { return { key: r.key, id: r.id, h: r.h, c: r.c, q: r.q, st: r.st, ts: r.ts, s: r.s }; }
let tlLocalReady = false;
function tlSaveLocal() {
  if (!tlLocalReady) return;
  writeStore(TL_KEY, JSON.stringify([...tlLocRecs.values()].map(tlStrip)));
}
function tlAddVisual(r) {
  const id = r.h ? VoxelCustom.localIdFor(r.h) : r.id;
  if (id == null) return false;
  if (id >= CUSTOM_BASE) {
    const rt = defRT.get(id);
    if (!rt || !rt.ready) return false;
  }
  const q = new THREE.Quaternion(r.q[0], r.q[1], r.q[2], r.q[3]);
  if (!addTilt(id, r.c, q, r.st)) return false;
  const ent = tiltList[tiltList.length - 1];
  ent.tl = r.key;
  r.ent = ent;
  r.id = id;
  if (r.s && r.s !== 1) tlPlaceEnt(ent, ent.c, ent.q, r.s);      // 大きさ（エディットで伸ばしたもの）
  return true;
}
// 画面の傾きブロックの位置・向き・大きさを変える（記録は変えない。保存は tlMove で行う）
function tlPlaceEnt(ent, c, q, s) {
  const k = s || 1;
  const off = ent.isModel ? new THREE.Vector3(0, -0.5 * k, 0).applyQuaternion(q) : new THREE.Vector3();
  ent.c = [c[0], c[1], c[2]];
  ent.q = q.clone();
  ent.s = k;
  ent.obj.position.set(c[0] + off.x, c[1] + off.y, c[2] + off.z);
  ent.obj.quaternion.copy(q);
  ent.obj.scale.setScalar(k);
  ent.obj.updateMatrixWorld(true);
}
// 記録の位置・向き・大きさを変えて、保存と部屋への送信をする（エディットの保存で使う）
function tlMove(key, ent, c, q, s) {
  const r = tlRecs.get(key);
  if (!r || r.ent !== ent) return false;
  r.c = [c[0], c[1], c[2]];
  r.q = [q.x, q.y, q.z, q.w];
  r.s = s || 1;
  r.ts = LIVE.nowTs();
  r.sig = tlSig(r);
  if (r.src === 'local') tlSaveLocal();
  else { r.own = true; r.room = r.src; LIVE.send('tl:' + r.key, tlStrip(r)); }
  return true;
}
function tlDropRec(r) {
  if (r.ent) removeTilt(r.ent);
  r.ent = null;
  tlRecs.delete(r.key);
}
const tlTombs = new Map();     // 部屋で壊したもの key -> { ts, room }（部屋に届くまで送り続ける）
function tlSig(o) { return JSON.stringify([o.h || null, o.h ? null : (o.id ?? null), o.c, o.q, o.st || null, o.s || 1]); }
function tlRemove(key, notify) {
  const r = tlRecs.get(key);
  if (!r) return;
  const wasLocal = r.src === 'local';
  tlDropRec(r);
  if (wasLocal) { tlLocRecs.delete(key); tlSaveLocal(); }
  else if (notify) { tlTombs.set(key, { ts: LIVE.nowTs(), room: r.src }); LIVE.send('tl:' + key, undefined, true); }
}
// 部屋の記録を一つ反映する（新しい方が勝つ。部屋で壊したものは、相手が後から置き直すまで戻さない）
function tlApply(key, val, s) {
  const t = tlTombs.get(key);
  if (t) { if (!val.del && (val.ts || 0) > t.ts) tlTombs.delete(key); else return; }
  const cur = tlRecs.get(key);
  if (val.del) { if (cur && cur.src === s && (cur.ts || 0) <= (val.ts || 0)) tlDropRec(cur); return; }
  const v = val.v || {};
  if (!Array.isArray(v.c) || !Array.isArray(v.q)) return;
  if (cur && cur.src === s) {
    if ((cur.ts || 0) >= (val.ts || 0)) return;
    if (cur.sig === tlSig(v)) { cur.ts = val.ts || 0; return; }      // 中身が同じなら描き直さない
  }
  if (cur) tlDropRec(cur);
  dgLog('傾き 受け取り ' + key.slice(0, 24));
  const r = { key, id: v.id, h: v.h || null, c: v.c, q: v.q, st: v.st || null, s: v.s, ts: val.ts || v.ts || 0, src: s, ent: null, sig: tlSig(v) };
  tlRecs.set(key, r);
  if (!tlAddVisual(r)) tlWaiting.push(r);
}
// 部屋の記録と食い違うものを直す（通信が切れていた間の置く・壊すを、つながった時に届ける）
function tlSync() {
  const s = tlScopeNow();
  if (s === 'local' || !LIVE.connected()) return;
  const kv = LIVE.kv();
  if (!kv) return;
  for (const [k, val] of kv) if (k.startsWith('tl:')) tlApply(k.slice(3), val, s);
  for (const r of [...tlRecs.values()]) {
    if (r.src !== s || kv.has('tl:' + r.key)) continue;
    if (r.own) LIVE.send('tl:' + r.key, tlStrip(r)); else tlDropRec(r);
  }
  for (const [key, t] of [...tlTombs]) {
    if (t.room !== s) { tlTombs.delete(key); continue; }
    const e = kv.get('tl:' + key);
    if (e && (e.del || (e.ts || 0) > t.ts)) { tlTombs.delete(key); continue; }
    LIVE.send('tl:' + key, undefined, true);
  }
}
// 傾けて置いたブロック（ext の傾き配置）を記録し、部屋にも送る
function tlAdopt(ent) {
  if (ent.diag || ent.tl) return;
  const rt = ent.id >= CUSTOM_BASE ? defRT.get(ent.id) : null;
  const scope = tlScopeNow();
  const r = {
    key: tlNewKey(), id: ent.id, h: rt && rt.def ? VoxelCustom.publishDef(rt.def) : null,
    c: [ent.c[0], ent.c[1], ent.c[2]], q: [ent.q.x, ent.q.y, ent.q.z, ent.q.w],
    st: ent.st || null, s: ent.s, ts: (LIVE.nowTs()), src: scope
  };
  ent.tl = r.key;
  r.ent = ent;
  r.sig = tlSig(r);
  tlRecs.set(r.key, r);
  if (scope === 'local') { tlLocRecs.set(r.key, r); tlSaveLocal(); }
  else {
    r.own = true; r.room = scope;                     // 通信が切れていたら、つながった時に tlSync が送り直す
    LIVE.send('tl:' + r.key, tlStrip(r));
  }
}
// 通信が切れている間に置いた・壊したものも、つながった時に部屋へ届くよう、1秒ごとに部屋の記録と照らし合わせる
setInterval(dgSync, 1000);
async function tlLoadLocal() {
  tlLocalReady = false;
  let list;
  try { list = JSON.parse((await readStore(TL_KEY)) || '[]'); }
  catch (e) { console.error('傾きブロックの保存データを読めませんでした', e); return; }
  for (const v of list) {
    if (!v || typeof v.key !== 'string' || tlLocRecs.has(v.key)) continue;
    const r = { ...v, src: 'local', ent: null };
    tlLocRecs.set(r.key, r);
    if (tlScopeNow() === 'local' && !tlRecs.has(r.key)) { tlRecs.set(r.key, r); if (!tlAddVisual(r)) tlWaiting.push(r); }
  }
  tlLocalReady = true;
  tlSaveLocal();                                // 読み込み中に置いたものも、合わせて保存し直す
}
function tlSwitchScope(s) {
  for (const r of [...tlRecs.values()]) if (r.src !== s) tlDropRec(r);   // 画面から外すだけ（保存の元 tlLocRecs は残す）
  tlScope = s;
  if (s === 'local') {
    for (const r of tlLocRecs.values()) if (!tlRecs.has(r.key)) { r.ent = null; tlRecs.set(r.key, r); if (!tlAddVisual(r)) tlWaiting.push(r); }
    tlLoadLocal();
  }
}
function tlRetry() {
  for (let n = tlWaiting.length - 1; n >= 0; n--) {
    const r = tlWaiting[n];
    if (tlRecs.get(r.key) !== r) { tlWaiting.splice(n, 1); continue; }
    if (tlAddVisual(r)) tlWaiting.splice(n, 1);
  }
  logWaitingReasons('傾きブロック', tlWaiting);
}
// 相手の置いたもの（部屋の保存データを読み込んだときも、ここに届く）
LIVE.onOp('tl', rec => {
  const s = tlScopeNow();
  if (s === 'local') return;
  tlApply(String(rec.key).slice(3), { v: rec.v, del: !!rec.del, ts: rec.ts || 0 }, s);
});
setInterval(tlSync, 1000);
VoxelCustom.onAdopt(tlRetry);
setInterval(() => {
  const s = tlScopeNow();
  if (s !== tlScope) tlSwitchScope(s);
  tlRetry();
}, 500);
// 新しい世界を作ったときは、この端末のローカルの傾きブロックも消す
// 注意：部屋に入るときも「新しい世界」の合図が出る（保存は消さない）。
// 画面から外したものは、部屋を出たときに保存から読み直す。保存を消すのは、新しい世界を作るときだけ（wipeStoredTilts）
window.addEventListener('voxelworld:fresh', () => {
  for (const r of [...tlRecs.values()]) if (r.src === 'local') tlDropRec(r);
});
function wipeStoredTilts() {
  for (const r of [...tlRecs.values()]) if (r.src === 'local') tlDropRec(r);
  tlLocRecs.clear();
  tlLocalReady = true;
  writeStore(TL_KEY, '[]');
}

// ============================================================
// 7. 設定画面の項目（角度）
// ============================================================
function setDeg(v) {
  deg = Math.min(89.5, Math.max(0, Number(v) || 0));
  try { localStorage.setItem(DEG_KEY, String(deg)); } catch (e) {}
  const inp = document.getElementById('diagDeg');
  if (inp) inp.value = String(deg);
}
function addSection() {
  const sbox = document.querySelector('#settings .sbox');
  const closeBtn = document.getElementById('settingsClose');
  if (!sbox || !closeBtn) return;
  const sec = document.createElement('div');
  sec.innerHTML = `
    <h3>斜めグリッド配置</h3>
    <label style="display:block;margin-top:6px">角度（度）
      <input class="ext-input" id="diagDeg" type="number" min="0" max="89.5" step="0.5" style="width:100px;margin-left:6px">
    </label>
    <div class="ext-row" style="margin-top:6px">
      <button class="ext-btn sub" data-d="0">0°（通常）</button>
      <button class="ext-btn sub" data-d="15">15°</button>
      <button class="ext-btn sub" data-d="30">30°</button>
      <button class="ext-btn sub" data-d="45">45°</button>
    </div>
    <p class="note">0°以外にすると、ブロックは選んだ角度に傾いた格子に置かれます（都市の斜めの区画向け）。当たり判定はなく、歩けてしまいます。置いたブロックは保存され、マルチプレイでは相手にも届きます。</p>`;
  sbox.insertBefore(sec, closeBtn);
  const inp = document.getElementById('diagDeg');
  inp.value = String(deg);
  inp.addEventListener('change', () => setDeg(inp.value));
  sec.querySelectorAll('[data-d]').forEach(b => b.addEventListener('click', () => setDeg(b.getAttribute('data-d'))));
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', addSection);
else addSection();

window.VoxelDiag = {
  angle: () => deg, setAngle: setDeg, count: () => recs.size,
  adoptTilt: ent => tlAdopt(ent),                                  // 貼り付けた傾きブロックを記録して部屋へ送る
  // エディットモード用：傾きブロックの記録の取得・移動・削除・画面の配置
  tilt: {
    move: tlMove, place: tlPlaceEnt,
    remove: key => tlRemove(key, true)
  },
  dropTilt: ent => { if (ent.tl) tlRemove(ent.tl, true); else if (ent.diag) dropDiagKey(ent.diag); else removeTilt(ent); },   // 元に戻す用
  clearBox, snapshotDiag, restoreDiag, dropDiagKey,                // フィル・空気で埋める・元に戻す用
  wipeStoredTilts                                                  // 新しい世界を作るときだけ、保存された傾きブロックを消す
};
})();
