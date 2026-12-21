/* voxel-rt-p2p.js（段階2・2026-12-20）
 *  端末同士を直接つなぐ（WebRTC）。部屋の中の全員と、交通・スキン・ブロック・チャットなどのデータは、この直接のつながりを通ります。
 *  中継（Cloudflare）は、「つながるための連絡（接続の申し出・回答）」を運ぶだけに使います。データは中継を通りません。
 *  ・席の取り方・部屋の合言葉・誰がいるかは、今までの中継の仕組み（voxel-rt-transport.js）をそのまま使います
 *  ・core（voxel-rt-core.js）には、今までの中継の「つながり」と同じ形（open / send / on('data') など）で渡すので、core は変更なし
 *  ・部屋の全部の記録は、最初につながった相手から一度だけ受け取ります（その後は変更だけが届く）
 *  ・保存（storePut）は中継に送りません。GitHub の保存（voxel-rt-gh.js）が担当します
 *  注意：WebRTC の接続は、端末の回線によって届かないことがあります（TURN というつなぎ役が無い場合）。その場合は、つながりません。
 *  読み込み順：voxel-rt-transport.js の後、voxel-rt-ui.js の前
 */
(function (root) {
'use strict';

const ICE = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }];
const MAX_FRAME = 180000;        // 1通の大きさの目安（文字数）。これより大きいものは分けて送る
const SNAP_BYTES = 60000;        // 全部の記録を送るときの1かたまり（文字数）
const SNAP_TIMEOUT_MS = 15000;
const SIG_POLL_MS = 500;
const SIG_WAIT_MS = 10000;

function slotOf(pid) { return Number(String(pid).split('-').pop()); }

function createTransport() {
  const relay = root.VoxelRTTransportRelay.createTransport({ p2p: true });   // 合図だけに使う（保存の記録を読まない）
  const sigs = new Map();          // 相手の pid -> 連絡用の中継の接続
  const outs = new Map();          // 相手の pid -> こちらから作ったつながり（core に渡したもの）
  const pcs = new Map();           // 相手の pid -> RTCPeerConnection（つながり本体）
  let kvSource = null;             // 全部の記録を返す関数（部屋の内容）
  let onInbound = null;
  let onSnap = null;
  let mySlot = -1;
  let snapFrom = null, snapTimer = null, snapDone = false;
  let partSeq = 0;
  const partsIn = new Map();

  // ---------- 連絡（中継を通す小さなメッセージ） ----------
  function attachSig(sig) {
    if (!sig || sig._p2p) return sig;
    sig._p2p = true;
    sig.on('data', m => { try { handleSignal(sig.peer, m); } catch (e) { console.error(e); } });
    sigs.set(sig.peer, sig);
    return sig;
  }
  function sendSig(pid, msg) {
    const sig = attachSig(relay.connect(pid));
    if (!sig.open) return false;
    try { sig.send({ rtc: 1, ...msg }); return true; } catch (e) { return false; }
  }

  // ---------- つながり本体（WebRTC） ----------
  function makeConn(pid) {
    const W = {
      peer: pid, open: false, closed: false, dc: null, pc: null, ice: [], remoteSet: false, sdpSent: false, preIce: [],
      bufferedAmount: 0, _h: {}, _q: [],
      on(ev, fn) {
        (W._h[ev] || (W._h[ev] = [])).push(fn);
        if (ev === 'data' && W._q.length) { const q = W._q.splice(0); for (const m of q) fn(m); }
      },
      send(m) {
        if (!W.open || !W.dc || W.dc.readyState !== 'open') throw new Error('つながっていません');
        const s = JSON.stringify(m);
        if (s.length <= MAX_FRAME) { W.dc.send(s); return; }
        const id = (++partSeq) + '';
        const n = Math.ceil(s.length / MAX_FRAME);
        for (let i = 0; i < n; i++) W.dc.send(JSON.stringify({ t: '__part', id, i, n, s: s.slice(i * MAX_FRAME, (i + 1) * MAX_FRAME) }));
      },
      close() { closeConn(W); },
      _emit(ev, arg) {
        if (ev === 'data' && !(W._h.data && W._h.data.length)) { W._q.push(arg); return; }
        for (const fn of (W._h[ev] || [])) { try { fn(arg); } catch (e) { console.error(e); } }
      }
    };
    return W;
  }
  function closeConn(W) {
    if (W.closed) return;
    W.closed = true;
    W.open = false;
    try { if (W.dc) W.dc.close(); } catch (e) {}
    try { if (W.pc) W.pc.close(); } catch (e) {}
    if (outs.get(W.peer) === W) outs.delete(W.peer);
    if (pcs.get(W.peer) === W) pcs.delete(W.peer);
    if (snapFrom === W) { snapFrom = null; clearTimeout(snapTimer); }
    W._emit('close');
  }
  function startPc(W, initiate) {
    const pc = new RTCPeerConnection({ iceServers: ICE });
    W.pc = pc;
    pcs.set(W.peer, W);
    // 相手に届く順番を守る：申し出（offer / answer）を送るまで、接続の候補は手元で待たせる
    pc.onicecandidate = e => {
      if (!e.candidate) return;
      if (W.sdpSent) sendSig(W.peer, { k: 'ice', c: e.candidate });
      else W.preIce.push(e.candidate);
    };
    pc.onconnectionstatechange = () => {
      const st = pc.connectionState;
      if (st === 'failed' || st === 'closed') closeConn(W);
    };
    if (initiate) {
      wireDc(W, pc.createDataChannel('vc', { ordered: true }));
      pc.createOffer()
        .then(o => pc.setLocalDescription(o))
        .then(() => sdpOut(W, { k: 'offer', sdp: pc.localDescription }))
        .catch(() => closeConn(W));
    } else {
      pc.ondatachannel = e => wireDc(W, e.channel);
    }
    return pc;
  }
  function wireDc(W, dc) {
    W.dc = dc;
    dc.onopen = () => {
      if (W.closed) return;
      W.open = true;
      W._emit('open');
      askSnapshot(W);
    };
    dc.onclose = () => closeConn(W);
    dc.onerror = () => {};
    dc.onmessage = ev => {
      let m;
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m && m.t === '__part') { takePart(W, m); return; }
      handleFrame(W, m);
    };
  }
  function takePart(W, m) {
    const key = W.peer + '#' + m.id;
    let p = partsIn.get(key);
    if (!p) { p = { n: m.n, got: 0, s: [] }; partsIn.set(key, p); }
    p.s[m.i] = m.s; p.got++;
    if (p.got === p.n) {
      partsIn.delete(key);
      let full;
      try { full = JSON.parse(p.s.join('')); } catch (e) { return; }
      handleFrame(W, full);
    }
  }
  function handleFrame(W, m) {
    if (!m || typeof m !== 'object') return;
    if (m.t === 'x_snapreq') { sendSnapshot(W); return; }
    if (m.t === 'x_snap') { takeSnapshot(W, m); return; }
    W._emit('data', m);
  }

  // ---------- 相手からの連絡を受ける ----------
  function handleSignal(fromPid, m) {
    if (!m || m.rtc !== 1) return;
    if (m.k === 'offer') return onOffer(fromPid, m.sdp);
    const W = outs.get(fromPid) || pcs.get(fromPid);
    if (!W || !W.pc) return;
    if (m.k === 'answer') {
      W.pc.setRemoteDescription(m.sdp).then(() => { W.remoteSet = true; flushIce(W); }).catch(() => closeConn(W));
    } else if (m.k === 'ice') {
      if (W.remoteSet) W.pc.addIceCandidate(m.c).catch(() => {});
      else W.ice.push(m.c);
    }
  }
  function sdpOut(W, msg) {
    sendSig(W.peer, msg);
    W.sdpSent = true;
    for (const c of W.preIce.splice(0)) sendSig(W.peer, { k: 'ice', c });
  }
  function flushIce(W) {
    for (const c of W.ice.splice(0)) W.pc.addIceCandidate(c).catch(() => {});
  }
  function onOffer(fromPid, sdp) {
    let W = outs.get(fromPid);
    if (W && W.open) return;                       // もうつながっている
    if (W && W.pc) { closeConn(W); W = null; }      // 途中のものは作りなおす
    const isNew = !W;
    if (isNew) {
      W = makeConn(fromPid);
      outs.set(fromPid, W);
    }
    const pc = startPc(W, false);
    pc.setRemoteDescription(sdp)
      .then(() => { W.remoteSet = true; flushIce(W); return pc.createAnswer(); })
      .then(a => pc.setLocalDescription(a))
      .then(() => sdpOut(W, { k: 'answer', sdp: pc.localDescription }))
      .catch(() => closeConn(W));
    if (isNew && onInbound) { try { onInbound(W); } catch (e) { console.error(e); } }
  }

  // ---------- 全部の記録（最初につながった相手から一度だけ） ----------
  function askSnapshot(W) {
    if (snapDone || snapFrom) return;
    snapFrom = W;
    try { W.dc.send(JSON.stringify({ t: 'x_snapreq' })); } catch (e) {}
    clearTimeout(snapTimer);
    snapTimer = setTimeout(() => { if (snapFrom === W) snapFrom = null; }, SNAP_TIMEOUT_MS);
  }
  function sendSnapshot(W) {
    const all = kvSource ? kvSource() : [];
    const list = all instanceof Map ? [...all.entries()] : (all || []);
    let cur = [], size = 0;
    const flushOut = (end) => {
      try { W.dc.send(JSON.stringify({ t: 'x_snap', e: cur, end })); } catch (e) {}
      cur = []; size = 0;
    };
    for (const it of list) {
      const n = JSON.stringify(it).length + 1;
      if (cur.length && size + n > SNAP_BYTES) flushOut(false);
      cur.push(it); size += n;
    }
    flushOut(true);
  }
  function takeSnapshot(W, m) {
    if (onSnap) { try { onSnap(m.e || [], !!m.end, false); } catch (e) { console.error(e); } }
    if (m.end) { snapDone = true; snapFrom = null; clearTimeout(snapTimer); }
  }

  // ---------- core に渡す形 ----------
  const t = {
    isP2P: true,
    myId: '',
    get lastError() { return relay.lastError; },
    setRoomPassword(pw) { relay.setRoomPassword(pw); },
    async claimSlot(k, roomId) {
      const ok = await relay.claimSlot(k, roomId);
      if (ok) { mySlot = k; t.myId = relay.myId; }
      return ok;
    },
    onConnection(fn) {
      onInbound = fn;
      // 中継の「入ってきた連絡」は、ここで受けて、つながりの本体へ回す（core には直接渡さない）
      relay.onConnection(sig => attachSig(sig));
    },
    connect(remoteId) {
      const pid = String(remoteId);
      const W = makeConn(pid);
      outs.set(pid, W);
      // 番号の小さい方から申し出る（両方から申し出て食い違わないように）
      if (mySlot >= 0 && mySlot < slotOf(pid)) {
        const timer = setInterval(() => {
          if (W.closed) return clearInterval(timer);
          if (W.pc) return clearInterval(timer);
          if (sendSigReady(pid)) { clearInterval(timer); startPc(W, true); }
        }, SIG_POLL_MS);
        setTimeout(() => clearInterval(timer), SIG_WAIT_MS * 3);
      }
      return W;
    },
    // 保存は中継に送らない（GitHub の保存が担当）。送ったことにして、次へ進む
    storePut() { return true; },
    storeGet() { if (snapDone || snapFrom) return true; for (const W of outs.values()) if (W.open) { askSnapshot(W); break; } return true; },
    onSnapshot(fn) { onSnap = fn; },
    onReady(fn) { relay.onReady(fn); },
    isReady() { return relay.isReady(); },
    setKvSource(fn) { kvSource = fn; },
    close() {
      for (const W of [...outs.values(), ...pcs.values()]) closeConn(W);
      outs.clear(); pcs.clear();
      relay.close();
      t.myId = '';
    }
  };
  // 連絡の道が開いているか（相手が部屋にいて、中継でつながれるか）
  function sendSigReady(pid) {
    const sig = attachSig(relay.connect(pid));
    return !!sig.open;
  }
  // 最初に開いたつながりに、全部の記録を頼む（まだ無いとき）
  return t;
}

root.VoxelRTP2P = { createTransport };
})(typeof window !== 'undefined' ? window : globalThis);
