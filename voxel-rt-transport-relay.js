/* voxel-rt-transport.js  通信の差し替え口：Cloudflare の中継サーバー版（第3段階）
 *  ・中継サーバー（Durable Objects）を使う。中継の合言葉は不要
 *  ・入場は「部屋の合言葉」で確かめる。合言葉そのものは送らず、そこから作った印だけを送る
 *  ・席（0〜7）はサーバーが管理する。同じ席は1人だけ
 *  ・core が使う形（claimSlot / onConnection / connect / close、conn の peer・open・send・on・close）は、PeerJS版と同じ
 *  読み込み順：voxel-rt-core.js の後
 *  ファイル名：voxel-rt-transport-relay.js（PeerJS版の voxel-rt-transport.js と並べて置くため）
 */
(function (root) {
'use strict';

const RELAY_URL = 'https://voxel-room.hirashi.workers.dev';   // 中継サーバーのアドレス（公開してよい情報）
const CLAIM_TIMEOUT_MS = 12000;
const RECONNECT_MS = 3000;
const HB_MS = 10000;            // 生きているか確かめる間隔（中継へ ping を送る）
const DEAD_MS = 35000;          // この間、中継から何も届かなければ、つながりが止まったとみなして取り直す
const MAX_TAKEN_TRIES = 60;     // 席がまだ使用中の間の取り直し回数（おおよそ数分）

function tlog(m) { try { if (root.VoxelDebug) root.VoxelDebug.log('通信（中継）', m); } catch (e) {} }

// 部屋の合言葉から、入場の印を作る（合言葉は送らない）
async function authOf(roomId, password) {
  const data = new TextEncoder().encode('vcr-auth|' + roomId + '|' + password);
  const buf = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}
function wsUrl(auth, roomId, slot, p2p) {
  const base = RELAY_URL.replace(/^https:/i, 'wss:');
  return base + '/?room=' + encodeURIComponent(roomId) + '&slot=' + slot + (p2p ? '&p2p=1' : '&auth=' + auth);
}

// 相手1人との「つながり」。core には、PeerJS の接続と同じ形に見せる
function makeConn(st, slot, roomId) {
  const c = {
    peer: roomId + '-' + slot,
    open: false,
    get bufferedAmount() { return 0; },
    send(m) {
      if (!c.open || !st.ws || st.ws.readyState !== 1) throw new Error('つながっていません');
      st.ws.send(JSON.stringify({ to: slot, data: m }));
    },
    on(ev, fn) {
      (c._h[ev] || (c._h[ev] = [])).push(fn);
      if (ev === 'data' && c._q.length) { const q = c._q.splice(0); for (const m of q) fn(m); }
    },
    close() {
      c.open = false;
      if (st.conns.get(slot) === c) st.conns.delete(slot);
    },
    _h: {},
    _q: [],
    _emit(ev, arg) {
      if (ev === 'data' && !(c._h.data && c._h.data.length)) { c._q.push(arg); return; }
      for (const fn of (c._h[ev] || [])) { try { fn(arg); } catch (e) { console.error(e); } }
    }
  };
  return c;
}

// 中継につなぐ（席を取る）。成功なら WebSocket、席が使用中なら null、失敗なら例外
async function openSocket(st, k, roomId) {
  if (!st.pw) throw new Error('部屋の合言葉が設定されていません');
  if (!st.auth) st.auth = await authOf(roomId, st.pw);
  return new Promise((res, rej) => {
    let done = false;
    const ws = new WebSocket(wsUrl(st.auth, roomId, k, st.p2p));
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { ws.close(); } catch (e) {}
      rej(new Error('中継サーバーに接続できません（時間切れ）'));
    }, CLAIM_TIMEOUT_MS);
    ws.onmessage = ev => {
      let m;
      st.lastSeen = Date.now();          // 何か届いた＝つながっている（生きているかの確認に使う）
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (!done && m.t === 'welcome') { done = true; clearTimeout(timer); res(ws); return; }
      onMsg(st, m);
    };
    ws.onclose = ev => {
      if (!done) {
        done = true; clearTimeout(timer);
        if (ev.code === 4409) res(null);
        else rej(new Error('部屋に入れませんでした（合言葉が違うか、通信できません。コード ' + ev.code + '）'));
        return;
      }
      if (st.ws === ws) onDrop(st);
    };
    ws.onerror = () => {};
  });
}

function onMsg(st, m) {
  if (!m || typeof m !== 'object') return;
  if (m.t === 'pong') { st.pongSeen = true; return; }   // 中継が生きていると確かめられた（新しい中継のみ返す）
  if (m.t === 'roster') {
    const next = new Set((m.slots || []).filter(s => s !== st.slot));
    for (const s of [...st.roster]) if (!next.has(s)) goOffline(st, s);
    for (const s of next) goOnline(st, s);
    st.roster = next;
    return;
  }
  if (m.t === 'msg') {
    const c = connFor(st, m.from, true);
    c._emit('data', m.data);
    return;
  }
  if (m.t === 'snapshot') {
    if (st.onSnap) { try { st.onSnap(m.entries || [], !!m.end, !!m.limited); } catch (e) { console.error(e); } }
    return;
  }
  if (m.t === 'notice') { showLimitBanner(m.text); return; }
}

// 読み取り上限のお知らせを、画面の上に出す（短い時間だけ。何度も出さないように間をあける）
let limitBannerAt = 0;
function showLimitBanner(text) {
  try {
    const now = Date.now();
    if (now - limitBannerAt < 60000) return;
    limitBannerAt = now;
    let el = document.getElementById('voxelLimitBanner');
    if (!el) {
      el = document.createElement('div');
      el.id = 'voxelLimitBanner';
      el.setAttribute('role', 'status');
      el.style.cssText = 'position:fixed;left:50%;top:env(safe-area-inset-top,0px);transform:translateX(-50%);margin-top:8px;max-width:92vw;z-index:10000;background:rgba(40,30,0,.92);color:#ffe9a8;font:13px/1.5 sans-serif;padding:8px 14px;border-radius:8px;pointer-events:none;text-align:center;box-shadow:0 2px 8px rgba(0,0,0,.4)';
      document.body.appendChild(el);
    }
    el.textContent = text;
    el.style.display = 'block';
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.style.display = 'none'; }, 12000);
  } catch (e) {}
}
function connFor(st, slot, incoming) {
  let c = st.conns.get(slot);
  if (c) return c;
  c = makeConn(st, slot, st.room);
  st.conns.set(slot, c);
  if (incoming) {
    if (st.onConn) st.onConn(c); else st.pending.push(c);
    c.open = true;
    c._emit('open');
  } else {
    c.open = st.roster.has(slot);
  }
  return c;
}
function goOnline(st, slot) {
  const c = st.conns.get(slot);
  if (c && !c.open) { c.open = true; c._emit('open'); }
}
function goOffline(st, slot) {
  const c = st.conns.get(slot);
  if (!c) return;
  c.open = false;
  st.conns.delete(slot);
  c._emit('close');
}
function onDrop(st) {
  st.ws = null;
  const list = [...st.conns.values()];
  st.conns.clear();
  st.roster = new Set();
  for (const c of list) { c.open = false; c._emit('close'); }
  tlog('中継から切れました（自動で席を取り直します）');
  if (!st.closed) scheduleReconnect(st);
}
// つなぎ直す。席がまだ使用中（古い接続が中継から消えていない）なら、消えるまで何度でも取り直す
function scheduleReconnect(st, tries, errored) {
  const n = tries || 0;
  // 入れなかったとき（上限・通信エラー）は、間隔を少しずつ延ばす（何度も接続して上限を使い切らないように）
  const wait = errored
    ? Math.min(RECONNECT_MS * Math.pow(2, Math.min(n, 4)), 48000)
    : Math.min(RECONNECT_MS + n * 1000, 8000);
  setTimeout(() => {
    if (st.closed || st.ws) return;
    openSocket(st, st.slot, st.room).then(ws => {
      if (st.closed) { if (ws) { try { ws.close(); } catch (e) {} } return; }
      if (!ws) {
        if (n % 5 === 0) tlog('席 ' + (st.slot + 1) + ' がまだ使用中です。消えるまで取り直します');
        if (n < MAX_TAKEN_TRIES) scheduleReconnect(st, n + 1);
        else { tlog('席が戻らなかったので、つなぎ直しを止めました（入り直してください）'); st.closed = true; }
        return;
      }
      st.ws = ws;
      st.lastSeen = Date.now();
      tlog('中継に戻りました');
      for (const f of st.readyFns) { try { f(); } catch (e) { console.error(e); } }
    }).catch(() => scheduleReconnect(st, n + 1, true));
  }, wait);
}

// 今のつながりを、生きていないものとして捨てて、すぐつなぎ直す（閉じる合図が届かないこともあるので、先に手放す）
function dropNow(st, why) {
  if (!st.ws) return;
  const dead = st.ws;
  tlog(why);
  try { dead.close(); } catch (e) {}
  onDrop(st);
}
// 定期的に生きているか確かめる。新しい中継は ping に pong を返す（古い中継では何もしない）
function heartbeat(st) {
  if (st.closed || !st.ws || st.ws.readyState !== 1) return;
  if (st.pongSeen && Date.now() - st.lastSeen > DEAD_MS) {
    dropNow(st, '中継からの応答が止まったので、つなぎ直します');
    return;
  }
  try { st.ws.send(JSON.stringify({ ping: 1 })); } catch (e) {}
}

function createTransport(opts) {
  const st = {
    p2p: !!(opts && opts.p2p),
    ws: null, room: null, slot: null,
    conns: new Map(), roster: new Set(),
    onConn: null, pending: [], closed: false,
    onSnap: null, readyFns: [],
    pw: '', auth: null,
    lastSeen: 0, pongSeen: false, hb: null, hiddenAt: 0
  };
  // 画面が長く隠れていた後（スリープ・別アプリから戻った時）は、古いつながりを捨てて取り直す
  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') { st.hiddenAt = Date.now(); return; }
      const was = st.hiddenAt;
      st.hiddenAt = 0;
      if (was && Date.now() - was > 3000 && st.ws && !st.closed) dropNow(st, '画面が戻ったので、中継につなぎ直します');
    });
  }
  const t = {
    myId: '',
    lastError: '',

    // 部屋の合言葉を渡す（席を取る前に呼ぶ）
    setRoomPassword(pw) { st.pw = String(pw || ''); st.auth = null; },

    // 席を取る（取れたら true。使用中なら false）
    async claimSlot(k, roomId) {
      let ws;
      try {
        ws = await openSocket(st, k, roomId);
      } catch (e) {
        t.lastError = e.message;
        tlog(e.message);
        throw new Error(e.message);
      }
      if (!ws) { tlog('席 ' + (k + 1) + ' はほかの人が使っています'); return false; }
      st.ws = ws; st.room = roomId; st.slot = k; st.closed = false;
      st.lastSeen = Date.now();
      if (!st.hb) st.hb = setInterval(() => heartbeat(st), HB_MS);
      t.lastError = '';
      t.myId = roomId + '-' + k;
      tlog('席 ' + (k + 1) + ' を取りました');
      return true;
    },

    // 部屋の内容の保存（段階A）
    storePut(entries) {
      if (!st.ws || st.ws.readyState !== 1) return false;
      st.ws.send(JSON.stringify({ store: 'put', entries }));
      return true;
    },
    storeGet() {
      if (!st.ws || st.ws.readyState !== 1) return false;
      st.ws.send(JSON.stringify({ store: 'get' }));
      return true;
    },
    onSnapshot(fn) { st.onSnap = fn; },
    onReady(fn) { st.readyFns.push(fn); },
    isReady() { return !!(st.ws && st.ws.readyState === 1); },

    onConnection(fn) {
      st.onConn = fn;
      while (st.pending.length) fn(st.pending.shift());
    },

    // 相手へつなぐ（remoteId は「部屋ID-席番号」）
    connect(remoteId) {
      if (!st.ws) throw new Error('まだ席を取っていません');
      const slot = Number(String(remoteId).split('-').pop());
      return connFor(st, slot, false);
    },

    // 通信をすべて閉じて、席を空ける
    close() {
      st.closed = true;
      if (st.hb) { clearInterval(st.hb); st.hb = null; }
      try { if (st.ws) st.ws.close(); } catch (e) {}
      st.ws = null; st.conns.clear(); st.roster = new Set();
      st.onConn = null; st.pending = [];
      t.myId = '';
    }
  };
  return t;
}

const api = { createTransport };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
else root.VoxelRTTransportRelay = api;   // 中継サーバー版（選んだときだけ使う）
})(typeof window !== 'undefined' ? window : globalThis);
