/* voxel-rt-world.js  ブロックの設置・破壊の同期（第3段階）＋大量操作の区画まとめ（段階1）
 *  ・1個ずつの設置・破壊は、部屋の記録（blk:x,y,z）に1個ずつ入れて、全員へ送る（今まで通り）
 *  ・ワールドエディットの塗り替え・貼り付け・元に戻す／やり直す は、16×16×16 の区画ごとに1つの記録（bk:cx,cy,cz:送った人）にまとめる
 *    → 1万個塗り替えても、書き込みは数十行で済む
 *  ・どの場所も、一番新しい時刻の変更を採用する（時刻は、ブロックごとに覚える）
 *  ・後から入った人は、スナップショットで今の全ブロックの変更を受け取る（大量のときは少しずつ反映）
 *  ・ゲームの setBlock の、いちばん外側に付ける（ほかの仕組み（ext・save など）の処理はそのまま通る）
 *  注意：地形の種類（シード・フラット）が違う人どうしでは、ブロックの位置がずれて見える
 *  読み込み順：voxel-rt-ui.js の後
 */
(function () {
'use strict';

const APPLY_PER_FRAME = 300;     // 1フレームに反映するブロック数の上限（重くならないように）
const KEY_RE = /^blk:(-?\d+),(-?\d+),(-?\d+)$/;
const BK_RE = /^bk:(-?\d+),(-?\d+),(-?\d+):(.+)$/;
const CHUNK = 16;                // 区画の一辺（大量操作のまとめ単位）

let rm = null;                   // 今の部屋（入っていないときは null）
let applying = false;            // 相手の変更を反映している間は、送り返さない
const queue = [];                // [x, y, z, t] の反映待ち
let pumping = false;
let detach = null;

const lastTs = new Map();        // 'x,y,z' -> その場所の一番新しい変更の時刻（古い変更で上書きしないため）
const bulkPending = new Set();   // 大量操作の中で変わった場所 'x,y,z'
let bulkDepth = 0;               // 大量操作の入れ子の深さ
const myBulk = new Map();        // bk の記録 -> Map(区画の中の番号 -> [中身, 時刻])（自分の大量操作の累計）

const origSet = window.setBlock;
window.setBlock = function (x, y, z, t) {
  if (applying || !rm || typeof getBlock !== 'function') return origSet.apply(this, arguments);
  const old = getBlock(x, y, z);
  const r = origSet.apply(this, arguments);
  const now = getBlock(x, y, z);
  if (now !== old && rm && rm.peerId) {
    if (bulkDepth > 0) bulkPending.add(x + ',' + y + ',' + z);
    else sendCell(x, y, z);
  }
  return r;
};
// 向き・色（ブロックの状態）も、ブロックと一緒に送る。送るのは、同じ手の中の処理が終わったあと（状態を入れてから送るため）
const sendSoon = new Set();
function sendCell(x, y, z) {
  const k = 'blk:' + x + ',' + y + ',' + z;
  if (sendSoon.has(k)) return;
  sendSoon.add(k);
  setTimeout(() => {
    sendSoon.delete(k);
    if (!rm || !rm.peerId || typeof getBlock !== 'function') return;
    rm.set(k, encodeFull(x, y, z, getBlock(x, y, z)));
    const e = rm.kv && rm.kv.get(k);
    if (e) lastTs.set(x + ',' + y + ',' + z, e.ts);
  }, 0);
}

// ---------- 大量操作（区画ごとにまとめる） ----------
// fn が終わったあと、変わった場所を区画ごとに1つの記録へまとめて送る（状態を入れ終わってから送るため、少し後）
function runBulk(fn) {
  return function () {
    bulkDepth++;
    try { return fn.apply(this, arguments); }
    finally {
      bulkDepth--;
      if (bulkDepth === 0) setTimeout(flushBulk, 0);
    }
  };
}
function flushBulk() {
  if (!rm || !rm.peerId || typeof getBlock !== 'function') { bulkPending.clear(); return; }
  if (bulkDepth > 0 || bulkPending.size === 0) return;
  const cells = [...bulkPending];
  bulkPending.clear();
  const touched = new Set();
  for (const ck of cells) {
    const [x, y, z] = ck.split(',').map(Number);
    const cx = Math.floor(x / CHUNK), cy = Math.floor(y / CHUNK), cz = Math.floor(z / CHUNK);
    const key = 'bk:' + cx + ',' + cy + ',' + cz + ':' + rm.peerId;
    const lx = x - cx * CHUNK, ly = y - cy * CHUNK, lz = z - cz * CHUNK;
    const li = lx + ly * CHUNK + lz * CHUNK * CHUNK;
    let cum = myBulk.get(key);
    if (!cum) { cum = new Map(); myBulk.set(key, cum); }
    const ts = rm.nowTs();
    cum.set(li, [encodeFull(x, y, z, getBlock(x, y, z)), ts]);
    lastTs.set(ck, ts);
    touched.add(key);
  }
  for (const key of touched) {
    rm.set(key, { b: Object.fromEntries(myBulk.get(key)) });
  }
}
// 大量操作の入口（ワールドエディット）を包む。画面の読み込みが終わってから、一度だけ
const BULK_OPS = ['fillSel', 'pasteHere', 'undoLast', 'redoLast'];
function wrapBulkOps() {
  for (const name of BULK_OPS) {
    const f = window[name];
    if (typeof f === 'function' && !f.__bulkWrapped) {
      const w = runBulk(f);
      w.__bulkWrapped = true;
      window[name] = w;
    }
  }
}
if (document.readyState === 'complete') wrapBulkOps();
else window.addEventListener('load', wrapBulkOps);

function encodeFull(x, y, z, t) {
  const base = encodeT(t);
  const st = (window.VoxelExt && VoxelExt.stateOf && t !== 0) ? VoxelExt.stateOf(x, y, z) : null;
  if (!st) return base;
  const s = { rot: st.rot ?? 0, color: st.color ?? null, qb: st.qb ?? null };
  return (base !== null && typeof base === 'object') ? { ...base, s } : { t: base, s };
}

// カスタムブロックは、端末ごとに番号が違うことがあるので、番号と「中身のしるし」を一緒に送る
// 受け取る側は、しるしで自分の同じ中身のブロックの番号に読み替える（同じ見た目になるように）
const CUSTOM_MIN = 100;
const unresolved = new Map();      // blk key -> {x,y,z,h}：まだ同じ中身の定義が届いていないもの
// カスタムブロックは、端末ごとに番号が違う。固定の印（aid）と中身のしるし（h）で、この端末の番号に読み替える
function encodeT(t) {
  if (t < CUSTOM_MIN || !window.VoxelExt || !VoxelExt.ext) return t;
  const d = VoxelExt.ext.defs.find(x => x.id === t);
  if (!d) return t;
  return { t, a: typeof d.aid === 'string' ? d.aid : null, h: window.VoxelCustom ? VoxelCustom.defHash(d) : null };
}
function decodeT(v) {
  if (v && typeof v === 'object') return { t: v.t, a: typeof v.a === 'string' ? v.a : null, h: typeof v.h === 'string' ? v.h : null, s: v.s && typeof v.s === 'object' ? v.s : null };
  return { t: v, a: null, h: null, s: null };
}
// 受け取った番号を、この端末の番号に読み替える。見つからなければ found:false（番号はそのまま使わない：別のブロックになるため）
function localT(t, h, a) {
  if (!h && !a) return { t, found: t < CUSTOM_MIN };          // 標準ブロックだけ、番号がそのまま通じる
  if (a && window.VoxelExt && VoxelExt.ext) {
    const d = VoxelExt.ext.defs.find(x => x.aid === a);
    if (d) return { t: d.id, found: true };
  }
  if (h && window.VoxelCustom) {
    const id = VoxelCustom.localIdFor(h);
    if (id !== null) return { t: id, found: true };
  }
  return { t: -1, found: false };
}

// 1つの場所の変更を、新しい時刻のものだけ採用して反映する（enc = 送られてきた中身。undefined は空気）
function applyCell(x, y, z, enc, ts, unKey) {
  const ck = x + ',' + y + ',' + z;
  if (typeof ts === 'number') {
    const last = lastTs.get(ck);
    if (last !== undefined && ts < last) return;   // もっと新しい変更が、もう入っている
    lastTs.set(ck, ts);
  }
  const d = enc === undefined ? { t: 0, a: null, h: null, s: null } : decodeT(enc);     // 削除は空気（0）として扱う
  if (!Number.isInteger(d.t) || d.t < 0 || d.t > 65535) return;
  const r = localT(d.t, d.h, d.a);
  if (!r.found) { unresolved.set(unKey, { x, y, z, t: d.t, h: d.h, a: d.a, s: d.s }); pump(); return; }
  unresolved.delete(unKey);
  queue.push([x, y, z, r.t, d.s]);
  pump();
}
function onBlk(key, v, meta) {
  const m = KEY_RE.exec(key);
  if (!m) return;
  if (window.VoxelRTUnify && VoxelRTUnify.skipBlk(key)) return;   // 統一より前の変更は無視
  applyCell(+m[1], +m[2], +m[3], v, meta && typeof meta.ts === 'number' ? meta.ts : undefined, key);
}
// 区画のまとめ（bk）を受け取る：中の場所を1つずつ、新しい時刻のものだけ採用する
function onBulk(key, v, ts) {
  const m = BK_RE.exec(key);
  if (!m || !v || typeof v !== 'object' || !v.b || typeof v.b !== 'object') return;
  const cx = +m[1], cy = +m[2], cz = +m[3];
  for (const li of Object.keys(v.b)) {
    const n = Number(li);
    const pair = v.b[li];
    if (!Number.isInteger(n) || n < 0 || n >= CHUNK * CHUNK * CHUNK || !Array.isArray(pair)) continue;
    const bts = pair[1];
    if (typeof bts !== 'number') continue;
    if (window.VoxelRTUnify && VoxelRTUnify.skipTs && VoxelRTUnify.skipTs(bts)) continue;
    const x = cx * CHUNK + (n % CHUNK);
    const y = cy * CHUNK + (Math.floor(n / CHUNK) % CHUNK);
    const z = cz * CHUNK + Math.floor(n / (CHUNK * CHUNK));
    applyCell(x, y, z, pair[0], bts, 'blk:' + x + ',' + y + ',' + z);
  }
  pump();
}
// 定義が後から届いたら、待っていたブロックを正しい番号にする
setInterval(() => {
  for (const [key, u] of unresolved) {
    const r = localT(u.t, u.h, u.a);
    if (!r.found || r.t < 0) continue;
    unresolved.delete(key);
    queue.push([u.x, u.y, u.z, r.t, u.s]);
  }
  if (unresolved.size === 0 && queue.length === 0) return;
  pump();
}, 3000);

function pump() {
  if (pumping) return;
  pumping = true;
  const step = () => {
    let n = 0;
    applying = true;
    try {
      while (queue.length && n < APPLY_PER_FRAME) {
        const [x, y, z, t, s] = queue.shift();
        if (getBlock(x, y, z) !== t) window.setBlock(x, y, z, t);
        if (s && t !== 0 && window.VoxelExt && VoxelExt.applyRemoteState) VoxelExt.applyRemoteState(x, y, z, s);
        n++;
      }
    } finally { applying = false; }
    if (queue.length) requestAnimationFrame(step);
    else pumping = false;
  };
  requestAnimationFrame(step);
}

// 保存（GitHub）から読んだ変更を、画面のブロックへ反映する（送り返さない）
function applyEntries(list) {
  for (const [key, e] of list) {
    if (typeof key !== 'string' || !e) continue;
    if (key.startsWith('bk:')) {
      onBulk(key, e.del ? undefined : e.v, e.ts);
      continue;
    }
    const m = KEY_RE.exec(key);
    if (!m) continue;
    if (window.VoxelRTUnify && VoxelRTUnify.skipBlk(key)) continue;
    applyCell(+m[1], +m[2], +m[3], e.del ? undefined : e.v, typeof e.ts === 'number' ? e.ts : undefined, key);
  }
  pump();
}

function attach(room) {
  if (detach) { detach(); detach = null; }
  queue.length = 0;
  unresolved.clear();
  lastTs.clear();
  myBulk.clear();
  bulkPending.clear();
  rm = room || null;
  if (!rm) return;
  rm.on('blk', onBlk);
  rm.on('bk', (key, v, meta) => onBulk(key, v, meta && typeof meta.ts === 'number' ? meta.ts : undefined));
  detach = () => { if (rm && rm.handlers) { rm.handlers.delete('blk'); rm.handlers.delete('bk'); } };
}

if (window.VoxelRTUI && window.VoxelRTUI.onRoom) window.VoxelRTUI.onRoom(attach);
window.VoxelRTWorld = { attach, apply: applyEntries, pending: () => queue.length, touch: (x, y, z) => sendCell(x, y, z) };
})();
