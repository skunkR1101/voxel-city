/* voxel-rt-manual.js（手動接続・2026-12-21）
 *  サーバーを一切使わずに部屋に入る仕組み。最初の「つながり」だけ、招待コードと返答コードを人の手で渡して作ります。
 *  ・部屋を作った人（ホスト）が、参加者ごとに「招待コード」を作る
 *  ・参加者はそれを貼り付けて「返答コード」を作り、ホストに渡す。ホストが貼り付けると、つながる
 *  ・つながった後の通信は、ホストを真ん中にして運ぶ（星型）。参加者どうしの通信はホストが次へ渡す
 *  ・ホストが抜けると、全員のつながりが切れる（ホストは最後まで残ってください）
 *  ・保存は GitHub（voxel-rt-gh.js）が担当。ここでは保存しない
 *  ・使う相手は Google の公開 STUN（つながりの道を探す案内）だけ。自前の中継も、Cloudflare も使わない
 *  注意：回線によっては（会社や学校の回線、携帯の回線など）つながらないことがあります。
 */
(function (root) {
'use strict';

const ICE = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }];
const SLOTS = 8;
const GATHER_MS = 6000;
const FRAME = 180000;

function enc(o) { return 'VCM1:' + btoa(unescape(encodeURIComponent(JSON.stringify(o)))); }
function dec(s) {
  const t = String(s || '').replace(/\s+/g, '');
  if (!t.startsWith('VCM1:')) throw new Error('コードの形が違います（最初から貼り直してください）');
  return JSON.parse(decodeURIComponent(escape(atob(t.slice(5)))));
}

// つながりの道が見つかるまで少し待ってから、まとめて1つのコードにする
function gather(pc) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise(res => {
    let t = null;
    const done = () => { pc.removeEventListener('icegatheringstatechange', onChg); clearTimeout(t); res(); };
    const onChg = () => { if (pc.iceGatheringState === 'complete') done(); };
    t = setTimeout(done, GATHER_MS);
    pc.addEventListener('icegatheringstatechange', onChg);
  });
}

let partSeq = 0;
function rawSend(dc, obj) {
  const s = JSON.stringify(obj);
  if (s.length <= FRAME) { dc.send(s); return; }
  const id = String(++partSeq), n = Math.ceil(s.length / FRAME);
  for (let i = 0; i < n; i++) dc.send(JSON.stringify({ __part: 1, id, i, n, s: s.slice(i * FRAME, (i + 1) * FRAME) }));
}
// 分けて届いたものを、もとの1通に戻して渡す
function makeReader(onMsg) {
  const parts = new Map();
  return function (text) {
    let m;
    try { m = JSON.parse(text); } catch (e) { return; }
    if (m && m.__part) {
      let p = parts.get(m.id);
      if (!p) { p = { n: m.n, got: [], c: 0 }; parts.set(m.id, p); }
      if (p.got[m.i] === undefined) { p.got[m.i] = m.s; p.c++; }
      if (p.c === p.n) {
        parts.delete(m.id);
        let full = null;
        try { full = JSON.parse(p.got.join('')); } catch (e) { return; }
        onMsg(full);
      }
      return;
    }
    onMsg(m);
  };
}

// mode: 'host'（部屋を作った人）／ 'join'（招待コードで入る人）
function makeTransport(mode, roomId) {
  const conns = new Map();     // pid -> core に渡したつながり
  const links = new Map();     // host 側：席 -> { dc, pc, open }
  const pending = new Map();   // host 側：まだつながっていない招待（席 -> { pc, dc }）
  let hostLink = null;         // join 側：ホストへのつながり
  let joinPc = null;
  let onInbound = null, onChange = null;
  let mySlot = mode === 'host' ? 0 : -1;
  let welcomeResolve = null;
  const welcomed = new Promise(res => { welcomeResolve = res; });
  const pidOf = k => roomId + '-' + k;
  const slotOf = pid => Number(String(pid).split('-').pop());
  const hostPid = pidOf(0);

  function changed() { if (onChange) { try { onChange(); } catch (e) { console.error(e); } } }
  function isOpenPid(pid) {
    if (mode === 'host') { const L = links.get(slotOf(pid)); return !!(L && L.open); }
    return !!(hostLink && hostLink.open);
  }
  function sendOut(pid, m) {
    if (mode === 'host') {
      const L = links.get(slotOf(pid));
      if (!L || !L.open) throw new Error('つながっていません');
      rawSend(L.dc, m);
    } else {
      if (!hostLink || !hostLink.open) throw new Error('ホストとつながっていません');
      rawSend(hostLink.dc, pid === hostPid ? m : { __fwd: 1, to: pid, data: m });
    }
  }
  function makeConn(pid) {
    const W = {
      peer: pid, closed: false, _h: {},
      get open() { return !W.closed && isOpenPid(pid); },
      on(ev, fn) { (W._h[ev] || (W._h[ev] = [])).push(fn); },
      send(m) { if (W.closed) throw new Error('閉じています'); sendOut(pid, m); },
      close() { if (W.closed) return; W.closed = true; if (conns.get(pid) === W) conns.delete(pid); },
      _emit(ev, arg) { for (const fn of (W._h[ev] || [])) { try { fn(arg); } catch (e) { console.error(e); } } }
    };
    return W;
  }
  // 相手からの荷物を、その相手のつながりへ渡す（初めての相手なら、core に新しいつながりとして知らせる）
  function dispatch(pid, data) {
    let W = conns.get(pid);
    if (!W || W.closed) {
      W = makeConn(pid);
      conns.set(pid, W);
      if (onInbound) { try { onInbound(W); } catch (e) { console.error(e); } }
    }
    W._emit('data', data);
  }
  function notifyOpen(pid) { const W = conns.get(pid); if (W && !W.closed) W._emit('open'); }
  function notifyClose(pid) { const W = conns.get(pid); if (W && !W.closed) W._emit('close'); }
  function notifyAllOpen() { for (const W of [...conns.values()]) if (!W.closed) W._emit('open'); }
  function notifyAllClose() { for (const W of [...conns.values()]) if (!W.closed) W._emit('close'); }

  // ---------- ホスト側 ----------
  function onHostMsg(slot, m) {
    if (m && m.__fwd) {
      // 参加者どうしの荷物：行き先の参加者へ渡す（自分宛てなら自分の核へ）
      const to = slotOf(m.to);
      if (to === 0) { dispatch(pidOf(slot), m.data); return; }
      const L = links.get(to);
      if (L && L.open) rawSend(L.dc, { __fwd: 1, from: pidOf(slot), data: m.data });
      return;
    }
    dispatch(pidOf(slot), m);
  }
  function wireHostDc(slot, dc, pc) {
    const reader = makeReader(m => onHostMsg(slot, m));
    dc.onmessage = e => reader(e.data);
    dc.onopen = () => {
      const p = pending.get(slot);
      if (p && p.dc === dc) pending.delete(slot);
      links.set(slot, { dc, pc, open: true });
      try { rawSend(dc, { __welcome: 1, slot }); } catch (e) {}
      notifyOpen(pidOf(slot));
      changed();
    };
    const drop = () => {
      const L = links.get(slot);
      if (L && L.dc === dc) { links.delete(slot); notifyClose(pidOf(slot)); changed(); }
      try { pc.close(); } catch (e) {}
    };
    dc.onclose = drop;
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed' || pc.connectionState === 'closed') drop(); };
  }
  function pickSlot() {
    for (let s = 1; s < SLOTS; s++) if (!links.has(s)) return s;
    throw new Error('席がいっぱいです（8人まで）');
  }

  // ---------- 参加者側 ----------
  function wireJoinDc(dc, pc) {
    joinPc = pc;
    const reader = makeReader(m => {
      if (m && m.__welcome) { mySlot = m.slot; welcomeResolve(m.slot); return; }
      if (m && m.__fwd) { dispatch(m.from, m.data); return; }
      dispatch(hostPid, m);
    });
    dc.onmessage = e => reader(e.data);
    dc.onopen = () => { hostLink = { dc, pc, open: true }; notifyAllOpen(); changed(); };
    const lost = () => {
      if (hostLink && hostLink.dc === dc) { hostLink.open = false; notifyAllClose(); changed(); }
    };
    dc.onclose = lost;
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed' || pc.connectionState === 'closed') lost(); };
  }

  const t = {
    isP2P: true,
    mode,
    _wireJoin: (dc, pc) => wireJoinDc(dc, pc),
    roomId,
    closed: false,
    lastError: '',
    get myId() { return mySlot >= 0 ? pidOf(mySlot) : ''; },
    setRoomPassword() {},
    async claimSlot(k) { return mode === 'host' ? k === 0 : k === mySlot; },
    onConnection(fn) { onInbound = fn; },
    connect(remoteId) {
      const pid = String(remoteId);
      const old = conns.get(pid);
      if (old && !old.closed) old.closed = true;   // 古い道は、core が自分で片付ける
      const W = makeConn(pid);
      conns.set(pid, W);
      return W;
    },
    storePut() { return true; },
    storeGet() { return true; },
    onSnapshot() {},
    onReady(fn) { if (fn) { try { fn(); } catch (e) {} } },
    isReady() { return true; },
    setKvSource() {},
    // 参加者：ホストが受け入れて、席を知らせてくれるまで待つ
    ready() { return welcomed; },
    // ホスト：招待コードを1つ作る
    async invite() {
      if (mode !== 'host') throw new Error('招待コードは、部屋を作った人だけが作れます');
      const slot = pickSlot();
      const old = pending.get(slot);
      if (old) { try { old.pc.close(); } catch (e) {} }
      const pc = new RTCPeerConnection({ iceServers: ICE });
      const dc = pc.createDataChannel('vc', { ordered: true });
      pending.set(slot, { pc, dc });
      wireHostDc(slot, dc, pc);
      await pc.setLocalDescription(await pc.createOffer());
      await gather(pc);
      return enc({ v: 1, r: roomId, i: slot, o: pc.localDescription.sdp });
    },
    // ホスト：参加者の返答コードを受け入れる（つながりが始まる）
    async acceptAnswer(code) {
      if (mode !== 'host') throw new Error('返答コードは、部屋を作った人だけが受け取れます');
      const d = dec(code);
      if (!d.a || d.r !== roomId) throw new Error('この返答コードは、この部屋のものではありません');
      const p = pending.get(d.i);
      if (!p) throw new Error('この返答コードの招待は、もう使われていないか、作り直されています（招待コードを作り直してください）');
      await p.pc.setRemoteDescription({ type: 'answer', sdp: d.a });
      return d.i;
    },
    linkedCount() { return links.size; },
    onChange(fn) { onChange = fn; },
    close() {
      t.closed = true;
      for (const W of conns.values()) W.closed = true;
      conns.clear();
      for (const L of links.values()) { try { L.dc.close(); } catch (e) {} try { L.pc.close(); } catch (e) {} }
      links.clear();
      for (const p of pending.values()) { try { p.pc.close(); } catch (e) {} }
      pending.clear();
      if (hostLink) { try { hostLink.dc.close(); } catch (e) {} try { hostLink.pc.close(); } catch (e) {} hostLink = null; }
      if (joinPc) { try { joinPc.close(); } catch (e) {} joinPc = null; }
      changed();
    }
  };
  return t;
}

// 今の手動の部屋：ホストとして開いた部屋と、招待コードで入った部屋を、別々に持つ
let hostCur = null;   // { roomId, t }
let joinCur = null;   // { roomId, t }

async function createHost(roomId) {
  if (hostCur && hostCur.t && !hostCur.t.closed) hostCur.t.close();
  const t = makeTransport('host', roomId);
  hostCur = { roomId, t };
  return t;
}

// 招待コードを受け取って、返答コードを作る（参加者）。返答コードをホストに渡すと、つながる
async function joinWithInvite(inviteCode) {
  const d = dec(inviteCode);
  if (!d.o || !d.r) throw new Error('招待コードの中身が足りません');
  if (joinCur && joinCur.t && !joinCur.t.closed) joinCur.t.close();
  const t = makeTransport('join', d.r);
  const pc = new RTCPeerConnection({ iceServers: ICE });
  // ホストが作った道（データの通り道）を、この参加者の道として受け取る
  pc.ondatachannel = e => t._wireJoin(e.channel, pc);
  joinCur = { roomId: d.r, t };
  await pc.setRemoteDescription({ type: 'offer', sdp: d.o });
  await pc.setLocalDescription(await pc.createAnswer());
  await gather(pc);
  return { roomId: d.r, answerCode: enc({ v: 1, r: d.r, i: d.i, a: pc.localDescription.sdp }), transport: t };
}

// 部屋に入るとき（voxel-rt-ui.js）に、ここで作った手動の道を渡す
function takeTransport(roomId) {
  if (joinCur && joinCur.t && !joinCur.t.closed && joinCur.roomId === roomId) return joinCur.t;
  if (hostCur && hostCur.t && !hostCur.t.closed && hostCur.roomId === roomId) return hostCur.t;
  return null;
}

root.VoxelRTManual = {
  createHost,
  joinWithInvite,
  takeTransport,
  hostInvite() { if (!hostCur) throw new Error('先に「部屋を作って入る」を押してください'); return hostCur.t.invite(); },
  hostAccept(code) { if (!hostCur) throw new Error('先に「部屋を作って入る」を押してください'); return hostCur.t.acceptAnswer(code); },
  hostLinked() { return hostCur ? hostCur.t.linkedCount() : 0; },
  onChange(fn) { if (hostCur) hostCur.t.onChange(fn); if (joinCur) joinCur.t.onChange(fn); },
  waitWelcome() { if (!joinCur) return Promise.reject(new Error('先に「返答コードを作る」を押してください')); return joinCur.t.ready(); },
  close() {
    if (hostCur) { hostCur.t.close(); hostCur = null; }
    if (joinCur) { joinCur.t.close(); joinCur = null; }
  }
};
})(typeof window !== 'undefined' ? window : globalThis);
