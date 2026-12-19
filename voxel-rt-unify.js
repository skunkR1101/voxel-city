/* voxel-rt-unify.js  ワールド作業データの「統一」（同じ部屋の全員を、いま押した端末のワールドに揃える）
 *  ・統一ボタンを押した端末の、ワールド全体（シード＝地形の種類、ブロックの変更、道路・線路・列車などの作業データ、サウンド）を、
 *    部屋の記録（uni:…）に少しずつ入れる。記録ができたら、部屋にいる全員が、その内容に置き換わる（強制）
 *  ・統一用パスワード：初めて押すときに決める（PBKDF2 でハッシュにして部屋の記録に入れる）。
 *    押すときに、これを合わせないと統一できない。うっかり・気軽な上書きを防ぐためのもので、
 *    部屋の中の人が記録を読めば確かめられるので、完全な秘密ではない。
 *  ・統一の記録が新しくなったとき：入っている端末は強制的に読み込む（この端末の作業は置き換わる）。
 *    後から入った端末は、確認してから読み込む。
 *  ・統一より前のブロックの変更（blk:…）は、統一のあとは無視する（古い地形の変更が戻らないように）
 *  読み込み順：voxel-rt-state.js の後（voxel-rt-world.js より前でも後でもよい）
 */
(function () {
'use strict';

const L = window.VoxelRTLogic;
const KEYS = [
  'voxelcraft_road_v1', 'voxelcraft_dia_v1', 'voxelcraft_station_v1', 'voxelcraft_train_v1',
  'voxelcraft_traffic_v1', 'voxelcraft_crowd_v1', 'voxelcraft_ext_v1', 'voxelcraft_bag_v1',
  'voxelcraft_defdel_v1', 'voxelcraft_tilt_v1', 'voxelcraft_bstate_v1'
];
const GEN = 'uni:gen';                 // 統一の記録 {id, n, fp}（最後に入れる）
const PW = 'uni:pw';                   // パスワードの確かめ用 {salt, h}
const PART = 16000;                    // 統一データを分ける大きさ（文字数）
const PACE_MS = 40;                    // 1通ごとの間隔
const POLL_MS = 2000;
const JOIN_WINDOW_MS = 20000;          // 入ってからこの時間内に見つけた統一は「確認してから」読み込む
const PW_MIN = 4, PW_MAX = 64;
const ITER = 100000;
const ADOPT_LS = 'vcrt_uni_adopted_v1';// 端末ごとに、部屋ごとの「読み込み済みの統一」{roomId: {id, ts}}

let rm = null;
let attachedAt = 0;
let obsGen = null, obsForced = false;  // 見つけた統一の印と、入ったあとに出てきたものかどうか
let timers = [];
let pressing = false;
let adopting = false;
const declined = new Set();
let card = null, statusEl = null, unifyBtn = null, recvBtn = null, idEl = null;

function getLocal(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
function setLocal(k, v) { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } }
function fpOf(text) { return window.VoxelRTState.fpOf(text); }
function kvEntry(room, key) { return room.kv.get(key) || null; }
function kvGet(room, key) {
  const e = kvEntry(room, key);
  return e && !e.del && e.v !== undefined ? e.v : null;
}
function adoptedMap() {
  try { return JSON.parse(localStorage.getItem(ADOPT_LS) || '{}') || {}; } catch (e) { return {}; }
}
function adoptedFor(roomId) { const m = adoptedMap(); return m[roomId] || null; }
function setAdopted(roomId, rec) {
  const m = adoptedMap();
  m[roomId] = rec;
  setLocal(ADOPT_LS, JSON.stringify(m));
}
// 部屋に統一があって、まだこの端末が読み込んでいない（＝ワールド作業の同期は止めておく）
function busy() {
  if (!rm) return false;
  const g = kvGet(rm, GEN);
  if (!g || typeof g.id !== 'string') return false;
  const a = adoptedFor(rm.roomId);
  return !(a && a.id === g.id);
}

// ---------- パスワード ----------
function hex(bytes) { return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join(''); }
function unhex(s) { const a = new Uint8Array(s.length / 2); for (let i = 0; i < a.length; i++) a[i] = parseInt(s.substr(i * 2, 2), 16); return a; }
async function hashPw(pw, saltHex) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: unhex(saltHex), iterations: ITER }, base, 256);
  return hex(new Uint8Array(bits));
}
function newSalt() { return hex(crypto.getRandomValues(new Uint8Array(16))); }
function newId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

// ---------- 送る（少しずつ・部屋が変わったら止める） ----------
function sendAll(room, items) {
  return new Promise(resolve => {
    const list = items.slice();
    const step = () => {
      if (rm !== room) { resolve(false); return; }
      const it = list.shift();
      if (!it) { resolve(true); return; }
      try { if (it.del) room.del(it.key); else room.set(it.key, it.value); } catch (e) { console.error(e); }
      setTimeout(step, PACE_MS);
    };
    step();
  });
}

// この端末に無い素材への参照だけを、中身から外す（外さないと、受け取る側が永久に待つため）
function dropMissingRefs(text, missing) {
  if (typeof text !== 'string') return text;
  let o;
  try { o = JSON.parse(text); } catch (e) { return text; }
  const walk = v => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      if (typeof v.__blob === 'string' && missing.has(v.__blob)) return null;
      const r = {};
      for (const k of Object.keys(v)) r[k] = walk(v[k]);
      return r;
    }
    return v;
  };
  return JSON.stringify(walk(o));
}

// ---------- 統一する（押した端末） ----------
async function press() {
  const room = rm;
  if (!room) { say('部屋に入ってから押してください'); return; }
  if (pressing) return;
  if (busy()) { say('部屋に統一データがあります。先に「統一データを受け取る」を押してください'); return; }
  if (!window.crypto || !crypto.subtle) { say('この画面では統一できません（暗号の機能がありません）'); return; }
  const pw = window.prompt('統一用パスワードを入力してください（初めての統一では、新しく決めて入力します）');
  if (pw === null) return;
  if (pw.length < PW_MIN || pw.length > PW_MAX) { say('パスワードは' + PW_MIN + '文字以上' + PW_MAX + '文字以下で入力してください'); return; }
  const v = kvGet(room, PW);
  if (v && typeof v.h === 'string') {
    if ((await hashPw(pw, v.salt)) !== v.h) { say('パスワードが違います'); return; }
  } else {
    const salt = newSalt();
    room.set(PW, { salt, h: await hashPw(pw, salt) });
  }
  if (!window.confirm('この端末のワールドを、同じ部屋の全員に上書きします。' +
    '地形・道路・線路・カスタムブロックなど、全員の今の作業は置き換わります。よろしいですか？')) return;
  // この端末に無い素材は、相手に届かない（そのままだと、相手の画面で受け取りが終わらなくなる）
  const missList = window.VoxelRTState && VoxelRTState.missingLocalBlobs ? await VoxelRTState.missingLocalBlobs() : [];
  if (missList.length && !window.confirm(`この端末にない素材が ${missList.length} 個あります。その素材は統一の中身から外して送ります（その部分は相手の画面に出ない場合があります）。このまま統一しますか？`)) return;
  const missing = new Set(missList);

  pressing = true; updateUi();
  try {
    say('統一データを準備しています…');
    if (window.VoxelRTState && VoxelRTState.pushLocal) {
      VoxelRTState.forgetSent && VoxelRTState.forgetSent();   // 中身（テクスチャなど）も、すべて送り直す
      VoxelRTState.pushLocal(room, true);
    }
    // 作業データの送信が終わるまで待つ（最大1分）
    for (let i = 0; i < 300 && window.VoxelRTState && VoxelRTState.pending() > 0; i++) {
      await new Promise(r => setTimeout(r, 200));
      if (rm !== room) return;
    }
    const save = VoxelWorld.buildSave();
    const ws = {};
    for (const k of KEYS) ws[k] = missing.size ? dropMissingRefs(getLocal(k), missing) : getLocal(k);
    // 統一の前に、参照している素材を全部、今の中身で送り直す（部屋の古い部分と混ざった状態で統一しないため）
    if (window.VoxelRTState && VoxelRTState.resendBlobs) {
      const refKeys = new Set();
      for (const k of KEYS) if (typeof ws[k] === 'string') for (const key of VoxelRTState.refsOf(ws[k])) refKeys.add(key);
      await VoxelRTState.resendBlobs(room, [...refKeys]);
      for (let i = 0; i < 1500 && VoxelRTState.pending() > 0; i++) {
        await new Promise(r => setTimeout(r, 200));
        if (rm !== room) return;
      }
    }
    const payload = JSON.stringify({
      format: 'vcrt-unify-2', seed: save.seed ?? null,
      edits: aidEdits((save.base && save.base.edits) || []), sounds: save.sounds || [], ws
    });
    const id = newId();
    const parts = VoxelRTState.splitText(payload, PART);
    const n = parts.length;
    const ph = parts.map(fpOf);
    const items = parts.map((p, i) => ({ key: 'uni:' + id + ':p' + i, value: p }));
    sent = { id, items };
    say('統一データを送っています…（' + n + '通）');
    if (!(await sendAll(room, items))) return;
    const prev = kvGet(room, GEN);
    room.set(GEN, { id, n, fp: fpOf(payload), ph });
    const entry = kvEntry(room, GEN);
    if (!entry || !entry.v || entry.v.id !== id) { say('統一できませんでした（部屋につながっていません）'); return; }
    setAdopted(room.roomId, { id, ts: entry.ts });
    // 前の統一データは片づける
    if (prev && typeof prev.id === 'string' && prev.n) {
      const dels = [];
      for (let i = 0; i < prev.n; i++) dels.push({ key: 'uni:' + prev.id + ':p' + i, del: true });
      sendAll(room, dels);
    }
    say('統一しました。同じ部屋の全員が、この端末のワールドに置き換わります');
    // GitHub に保存しておく（全員がオフラインでも、統一IDとパスワードで、あとから再開できるように）
    if (window.VoxelRTGh && VoxelRTGh.ghCfg && VoxelRTGh.ghCfg()) {
      Promise.resolve().then(() => VoxelRTGh.saveRoom(room)).then(
        () => say('統一しました。GitHub にも保存しました（統一IDとパスワードで、あとから再開できます）'),
        e => say('統一しました。GitHub への保存は失敗しました：' + ((e && e.message) || 'エラー')));
    } else {
      say('統一しました。GitHub が未設定のため、部屋の人がオンラインのときだけ再開できます');
    }
  } catch (e) {
    console.error(e);
    say('統一できませんでした：' + ((e && e.message) || 'エラー'));
  } finally {
    pressing = false; updateUi();
  }
}

// ---------- 受け取る（ほかの端末が統一したとき） ----------
// 統一データの部品のうち、足りない・中身が合わないものの番号
function uniPartMissing(room, gen) {
  const out = [];
  for (let i = 0; i < gen.n; i++) {
    const e = room.kv.get('uni:' + gen.id + ':p' + i);
    if (!e || e.del || typeof e.v !== 'string') { out.push(i); continue; }
    if (!gen.ph) continue;
    const c = uniSeen.get(e);
    let ok;
    if (c && c.ph === gen.ph) ok = c.ok;
    else { ok = fpOf(e.v) === gen.ph[i]; uniSeen.set(e, { ph: gen.ph, ok }); }
    if (!ok) out.push(i);
  }
  return out;
}
function readPayload(room, gen) {
  if (uniPartMissing(room, gen).length) return null;
  let s = '';
  for (let i = 0; i < gen.n; i++) s += room.kv.get('uni:' + gen.id + ':p' + i).v;
  return fpOf(s) === gen.fp ? s : null;
}
// 足りない部品を、送った端末に頼む（何度でも、少し間をあけて）
function askUni(room, gen, idxs) {
  const t = Date.now();
  if (!idxs.length || t - lastUniAsk < 5000) return;
  lastUniAsk = t;
  try { room.ephemeral('need:' + room.peerId, { uni: gen.id, parts: idxs.slice(0, 300) }); } catch (e) { console.error(e); }
}
// 送った端末：足りないと頼まれた部品だけ、もう一度送る
function onNeedUni(room, v) {
  if (rm !== room || !sent || v.uni !== sent.id) return;
  const idx = Array.isArray(v.parts)
    ? v.parts.filter(i => Number.isInteger(i) && i >= 0 && i < sent.items.length).slice(0, 300)
    : sent.items.map((_, i) => i);
  sendAll(room, idx.map(i => sent.items[i]));
}
// 中身がそろっていれば、統一データを返す（まだなら null）
// 統一データの解析結果を、同じ統一のあいだは使い回す（数MBのデータを毎回つなぎ直さないため）
let uniCache = { id: null, fp: null, data: null };
let forcedGenId = null;   // 強制の書き直しは、統一ごとに一度だけ
let sent = null;          // 押した端末：送った統一の部品（足りないと言われたら、同じものを送り直す）
const uniSeen = new WeakMap();
let lastUniAsk = 0;
function uniData(room, gen) {
  if (uniCache.id === gen.id && uniCache.fp === gen.fp && uniCache.data) return uniCache.data;
  const text = readPayload(room, gen);
  if (text === null) return null;
  let data;
  try { data = JSON.parse(text); } catch (e) { return null; }
  if (!data || (data.format !== 'vcrt-unify-1' && data.format !== 'vcrt-unify-2') || !data.ws) return null;
  uniCache = { id: gen.id, fp: gen.fp, data };
  return data;
}
function readyFor(room, gen) {
  const data = uniData(room, gen);
  if (!data) return null;
  const diffs = {};
  for (const k of KEYS) if (typeof data.ws[k] === 'string') diffs[k] = data.ws[k];
  if (window.VoxelRTState) {
    // 統一の中身は、この端末の同じ名前の中身より優先して書き直す（名前が同じでも別の中身のことがあるため）
    if (forcedGenId !== gen.id) { forcedGenId = gen.id; VoxelRTState.assembleBlobs(room, true); }
    else VoxelRTState.assembleBlobs(room, false);
  }
  // 素材（画像・モデル）がそろうのは待たない。統一データ（地形・作業データ）が届いたら、先に読み込む。
  // 素材はそのあとも届き続けるので、そろったら一度だけ読み直して反映する（finishBlobs）
  return data;
}
function putPending(seed, edits) {
  return new Promise((res, rej) => {
    const r = indexedDB.open('voxelcraft', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => {
      const t = r.result.transaction('kv', 'readwrite');
      t.objectStore('kv').put({ seed, edits }, 'pendingWorld');
      t.oncomplete = () => res();
      t.onerror = () => rej(t.error);
    };
    r.onerror = () => rej(r.error);
  });
}
// 編集のブロック番号：カスタムブロックは端末ごとに番号が違うので、固定の印（aid）に書き換えて送る
function aidEdits(edits) {
  if (!window.VoxelExt || !VoxelExt.ext) return edits;
  const byId = new Map(VoxelExt.ext.defs.map(d => [d.id, d]));
  return edits.map(([cx, cy, cz, list]) => [cx, cy, cz, list.map(([i, v]) => {
    if (typeof v !== 'number' || v < 100) return [i, v];
    const d = byId.get(v);
    return [i, d && typeof d.aid === 'string' ? 'A:' + d.aid : v];
  })]);
}
// この端末のワールドを、統一されたものに置き換えて、再読み込みする
async function adopt(room, gen, ts, data) {
  if (adopting) return;
  adopting = true;
  try {
    // 傾きブロックの一覧は、この端末の記録と合わせる（消して置き換えると、この端末だけのものが消えるため）
    const tiltMerged = await VoxelRTState.mergedTilt(typeof data.ws[VoxelRTState.TILT_KEY] === 'string' ? data.ws[VoxelRTState.TILT_KEY] : '[]');
    try { if (window.VoxelExt && VoxelExt.blobPut) await VoxelExt.blobPut('idb:' + VoxelRTState.TILT_KEY, tiltMerged); } catch (e) {}
    for (const k of KEYS) { try { localStorage.removeItem(k); } catch (e) {} }
    for (const k of KEYS) {
      const v = k === VoxelRTState.TILT_KEY ? tiltMerged : data.ws[k];
      if (typeof v !== 'string') continue;
      if (k === 'voxelcraft_ext_v1' && window.VoxelExt && VoxelExt.importExtJson) await VoxelExt.importExtJson(v);
      else if (!setLocal(k, v)) throw new Error('保存できる容量が足りません');
    }
    if (window.VoxelDia && VoxelDia.importSounds) await VoxelDia.importSounds(data.sounds || []);
    await putPending(data.seed ?? null, data.edits || []);
  } catch (e) {
    adopting = false;
    console.error(e);
    say('統一データを読み込めませんでした（保存領域の容量が足りない可能性があります）');
    return;
  }
  const dIn = {};
  for (const k of KEYS) if (typeof data.ws[k] === 'string') dIn[k] = data.ws[k];
  const blobsReady = window.VoxelRTState ? VoxelRTState.allReady(room, dIn) : true;
  setAdopted(room.roomId, { id: gen.id, ts, pendingBlobs: !blobsReady });
  const inv = L.makeInvite(location.href, room.roomId, room.password);
  try { location.hash = inv.slice(inv.indexOf('#')); } catch (e) {}
  location.reload();
}

// 統一のあとで素材がまだ届いていなかったとき：そろったら、一度だけ読み直して画像・モデルを反映する
function finishBlobs(room, gen, a) {
  const data = uniData(room, gen);
  if (!data || !window.VoxelRTState) return;
  const diffs = {};
  for (const k of KEYS) if (typeof data.ws[k] === 'string') diffs[k] = data.ws[k];
  VoxelRTState.assembleBlobs(room, false);
  if (!VoxelRTState.allReady(room, diffs)) return;
  setAdopted(room.roomId, { id: a.id, ts: a.ts });
  if (window.confirm('統一の素材（画像・モデル）がそろいました。画面に反映するため、再読み込みしますか？')) location.reload();
}

// 自動反映の設定（この端末だけの設定。ワールドの保存とは別の場所に保存する）
const AUTO_KEY = 'vcpref_autosync';
function autoSyncOn() {
  try { return localStorage.getItem(AUTO_KEY) === '1'; } catch (e) { return false; }
}
function setAutoSync(on) {
  try { localStorage.setItem(AUTO_KEY, on ? '1' : '0'); } catch (e) {}
}
// 定期的に見る：統一が新しければ、読み込む（入ったばかりは確認してから）
function check(room) {
  if (!room || rm !== room || adopting) return;
  const e = kvEntry(room, GEN);
  if (!e || !e.v || typeof e.v.id !== 'string' || e.del) return;
  const gen = e.v;
  const a = adoptedFor(room.roomId);
  if (a && a.id === gen.id) { if (a.pendingBlobs) finishBlobs(room, gen, a); return; }
  if (obsGen !== gen.id) {
    // 初めて見た統一：入ったばかりに見つけたものは「確認してから」、入ったあとに出てきたものは強制
    // 自動反映がオンなら、確認せずに読み込む
    obsForced = obsGen !== null || Date.now() - attachedAt > JOIN_WINDOW_MS || autoSyncOn();
    obsGen = gen.id;
  }
  const data = readyFor(room, gen);
  if (!data) { receiveProgress(room, gen); return; }
  if (!obsForced) {
    if (declined.has(gen.id)) return;
    if (!window.confirm('この部屋では、ほかの人がワールドを統一しました。この端末のワールドを、統一されたものに置き換えます。' +
      'よろしいですか？（この端末だけの作業は置き換わります）')) { declined.add(gen.id); hideRecv(); return; }
  }
  showRecv(100, 'ワールドの素材がそろいました。読み込んでいます…');
  adopt(room, gen, e.ts, data);
}
function manualReceive() {
  const room = rm;
  if (!room) return;
  const e = kvEntry(room, GEN);
  if (!e || !e.v) return;
  const data = readyFor(room, e.v);
  if (!data) { receiveProgress(room, e.v); return; }
  if (!window.confirm('この端末のワールドを、統一されたものに置き換えます。この端末だけの作業は置き換わります。よろしいですか？')) return;
  adopt(room, e.v, e.ts, data);
}

// ---------- 統一IDを新しく作る（IDとパスワードを、ほかの人に伝えて共同で作業する） ----------
function newWorkId() {
  const a = new Uint8Array(8);
  crypto.getRandomValues(a);
  const alphabet = '0123456789abcdefghijklmnopqrstuv';
  return 'w' + Array.from(a, b => alphabet[b & 31]).join('');
}
async function createWork() {
  if (pressing) return;
  if (!window.VoxelRTUI || !VoxelRTUI.join) { say('この画面では作れません'); return; }
  const pw = window.prompt('新しい統一IDのパスワードを決めてください（' + PW_MIN + '文字以上）。ほかの人に、IDと一緒に伝えてください');
  if (pw === null) return;
  if (pw.length < PW_MIN || pw.length > PW_MAX) { say('パスワードは' + PW_MIN + '文字以上' + PW_MAX + '文字以下で入力してください'); return; }
  const id = newWorkId();
  const name = (localStorage.getItem('vcrt_name_v1') || '').trim() || 'プレイヤー';
  say('統一IDを作っています…');
  try { await VoxelRTUI.join(id, pw, name); } catch (e) { say('統一IDを作れませんでした'); return; }
  const room = VoxelRTUI.room();
  if (!room || room.roomId !== id) { say('統一IDを作れませんでした（部屋に入れません）'); return; }
  // パスワードの確かめ用を、この統一IDに書く（統一するときに、同じパスワードを入力する）
  const salt = newSalt();
  room.set(PW, { salt, h: await hashPw(pw, salt) });
  say('統一ID：' + id + '　（この IDとパスワードを、ほかの人に伝えてください）');
}

// ---------- 画面 ----------
function say(msg) { setStatusText(msg); }
function setStatusText(msg) { if (statusEl) statusEl.textContent = msg; }

// ---------- 受け取りの進み具合（画面の上の進捗バー） ----------
let recvBar = null, recvFill = null, recvText = null;
let receiving = false;                                  // 受け取り中は、案内文を画面更新で消さない
const recvTrack = { lastPct: -1, lastChangeAt: 0 };     // 進みが止まっている時間を見るため
function ensureRecvBar() {
  if (recvBar) return;
  recvBar = document.createElement('div');
  recvBar.id = 'uniRecvBar';
  recvBar.style.cssText = 'position:fixed;left:50%;top:10px;transform:translateX(-50%);z-index:80;display:none;' +
    'background:rgba(20,30,45,.96);color:#fff;border-radius:10px;padding:10px 14px;width:min(92vw,440px);box-sizing:border-box;' +
    'font:14px/1.5 system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.5)';
  recvText = document.createElement('div');
  const track = document.createElement('div');
  track.style.cssText = 'height:12px;background:#33414f;border-radius:6px;margin-top:6px;overflow:hidden';
  recvFill = document.createElement('div');
  recvFill.style.cssText = 'height:100%;width:0%;background:#4caf50;transition:width .4s';
  track.appendChild(recvFill);
  recvBar.appendChild(recvText);
  recvBar.appendChild(track);
  document.body.appendChild(recvBar);
}
function showRecv(pct, text) {
  ensureRecvBar();
  receiving = true;
  recvBar.style.display = 'block';
  recvFill.style.width = Math.max(0, Math.min(100, pct)).toFixed(1) + '%';
  recvText.textContent = text;
}
function hideRecv() {
  receiving = false;
  recvTrack.lastPct = -1; recvTrack.lastChangeAt = 0;
  if (recvBar) recvBar.style.display = 'none';
}
// 受け取りの段階：統一データの通数（届いて、印も合う数）、そのあとの素材の数（全体に対する割合）
function receiveStatus(room, gen) {
  const miss = uniPartMissing(room, gen);
  if (miss.length) {
    const have = gen.n - miss.length;
    return { pct: 30 * have / Math.max(1, gen.n), text: `統一データを受け取っています（${have} / ${gen.n} 通）`, missing: [], uniMissing: miss, problems: [] };
  }
  const data = uniData(room, gen);
  if (!data) {
    // 部品はそろっているのに全体の印が合わない：全部を送り直してもらう
    return { pct: 30, text: '統一データの全体の印が合いません', missing: [], uniMissing: Array.from({ length: gen.n }, (_, i) => i), problems: [] };
  }
  const diffs = {};
  for (const k of KEYS) if (typeof data.ws[k] === 'string') diffs[k] = data.ws[k];
  const p = VoxelRTState.blobProgress(room, diffs);
  const pct = p.total ? 30 + 70 * p.ready / p.total : 100;
  return { pct, text: `素材を受け取っています（${p.ready} / ${p.total}）`, missing: p.missing, uniMissing: [], problems: p.problems };
}
// 進みを見て、画面に出す。止まったら、足りない部品・素材を送り直してもらう
function receiveProgress(room, gen) {
  const s = receiveStatus(room, gen);
  const now = Date.now();
  if (s.pct !== recvTrack.lastPct || !recvTrack.lastChangeAt) { recvTrack.lastPct = s.pct; recvTrack.lastChangeAt = now; }
  const idle = now - recvTrack.lastChangeAt;
  let text = s.text;
  if (idle > 15000) {
    text += '（進みが止まっています。送り直しを依頼しています）';
    if (s.uniMissing.length) askUni(room, gen, s.uniMissing);
    if (s.missing.length) VoxelRTState.askResend(room, s.missing);
  }
  if (s.problems.length) text += '。理由：' + s.problems[0];
  if (idle > 120000) text += '。統一した端末がオンラインか確かめてください。それでも進まない場合は、その端末で「ワールド作業データを統一」をもう一度押してください';
  showRecv(s.pct, text);
  setStatusText(text);
}
function updateUi() {
  if (!card) return;
  idEl.textContent = rm ? '今の統一ID：' + rm.roomId : '統一IDに入ると、ここに表示されます';
  unifyBtn.disabled = !rm || pressing;
  recvBtn.style.display = busy() ? '' : 'none';
  if (!rm) { setStatusText('部屋に入ると使えます。押した端末のワールドを、同じ部屋の全員に上書きします（統一用パスワードが必要）'); hideRecv(); }
  else if (busy()) { if (!receiving) setStatusText('部屋に統一されたワールドがあります。「統一データを受け取る」を押すと、この端末のワールドが置き換わります'); }
  else hideRecv();
}
function buildCard() {
  const host = document.getElementById('rtCard');
  if (!host) return false;
  card = document.createElement('div');
  card.className = 'card';
  card.style.marginTop = '8px';
  const h = document.createElement('h2'); h.textContent = 'ワールド作業データの統一';
  card.appendChild(h);
  idEl = document.createElement('p'); idEl.className = 'm';
  card.appendChild(idEl);
  statusEl = document.createElement('p'); statusEl.className = 'm';
  card.appendChild(statusEl);
  unifyBtn = document.createElement('button'); unifyBtn.className = 'go'; unifyBtn.textContent = 'ワールド作業データを統一';
  unifyBtn.addEventListener('click', () => { press(); });
  card.appendChild(unifyBtn);
  const newBtn = document.createElement('button'); newBtn.className = 'go sub'; newBtn.textContent = '新しい統一IDを作る';
  newBtn.addEventListener('click', () => { createWork(); });
  card.appendChild(newBtn);
  recvBtn = document.createElement('button'); recvBtn.className = 'go sub'; recvBtn.textContent = '統一データを受け取る';
  recvBtn.style.display = 'none';
  recvBtn.addEventListener('click', () => manualReceive());
  card.appendChild(recvBtn);
  host.parentNode.insertBefore(card, host.nextSibling);
  updateUi();
  return true;
}

// ---------- 部屋に入った・出た ----------
function attach(room) {
  timers.forEach(t => clearInterval(t)); timers = [];
  rm = room || null;
  attachedAt = Date.now();
  obsGen = null; obsForced = false;
  adopting = false;
  if (!rm) { updateUi(); return; }
  timers.push(setInterval(() => { check(rm); updateUi(); }, POLL_MS));
  updateUi();
}

// ブロックの変更を受け取るとき、統一より前のものは無視する（world.js から呼ぶ）
function skipBlk(key) {
  if (!rm) return false;
  const a = adoptedFor(rm.roomId);
  if (!a) return false;
  const e = kvEntry(rm, key);
  return !!e && typeof e.ts === 'number' && e.ts < a.ts;
}

function startUp() {
  let tries = 0;
  const t = setInterval(() => {
    tries++;
    if (buildCard() || tries > 60) clearInterval(t);
  }, 200);
  if (window.VoxelRTUI && window.VoxelRTUI.onRoom) window.VoxelRTUI.onRoom(attach);
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startUp);
else startUp();

// 時刻だけで「統一より前か」を見る（区画のまとめの中の、場所ごとの時刻に使う）
function skipTs(ts) {
  if (!rm || typeof ts !== 'number') return false;
  const a = adoptedFor(rm.roomId);
  return !!a && typeof a.ts === 'number' && ts < a.ts;
}
window.VoxelRTUnify = { skipBlk, skipTs, busy, press, check: () => check(rm), pending: () => pressing, autoSyncOn, setAutoSync, onNeedUni };
})();
