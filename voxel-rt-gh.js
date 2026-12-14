/* voxel-rt-gh.js  部屋の作業を GitHub に保存・読み込み（第5段階・ブロックの分）
 *  ・保存先：リポジトリの worlds/<部屋ID>.json（1つのファイル）。トークンは端末の中だけ（設定の「マルチ」で登録したもの）
 *  ・保存の中身：部屋の記録（blk:…）の全部。新しい方を残す（時刻つき）ので、同時に保存されても消えない
 *  ・保存は、変更が止まってから30秒後に自動で行う。手動の「今すぐ保存」もある
 *  ・部屋に入って少ししたら、保存の内容を読み込んで、足りない分を埋める
 *  ・保存するとき、GitHub の上の版を読んでから書く（同時に書かれたら、読み直してやり直す）
 *  依存：voxel-rt-world.js の後（部屋・画面の反映を使う）
 */
(function () {
'use strict';

const GH_KEY = 'voxelcraft_gh_v1';          // 既存の形式 {repo, token}
const POLL_MS = 3000;
const QUIET_MS = 10000;                      // 変更が止まってから、この時間後に自動保存（相手がオフラインになっても、保存の内容が残るように短め）
const PULL_MS = 30000;                       // 部屋にいる間、GitHub の新しい内容を定期的に受け取る（元の端末や相手がオフラインでも届くように）
const LOAD_AFTER_JOIN_MS = 4000;
const FILE_VERSION = 1;

let rm = null;
let timers = [];
let lastN = -1, lastX = -1;                  // 最後に保存した時点の部屋の印
let changedAt = 0, pending = false, busy = false;
let pulling = false;

// ---------- 設定・通信 ----------
function normRepo(s) {
  return String(s || '').trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/^\/+|\/+$/g, '');
}
function ghCfg() {
  try {
    const c = JSON.parse(localStorage.getItem(GH_KEY) || 'null');
    if (!c || !c.repo || !c.token) return null;
    return { repo: normRepo(c.repo), token: String(c.token).trim() };
  } catch (e) { return null; }
}
function errText(status) {
  const m = {
    401: 'トークンが正しくありません（貼り付けミス・期限切れ）',
    403: '書き込み権限がありません（トークンの Contents を Read and write にしてください）',
    404: 'リポジトリが見つからないか、トークンの対象外です',
    422: '保存できませんでした（データが大きすぎるなど）'
  };
  return m[status] || ('GitHub との通信に失敗しました（' + status + '）');
}
function headers(c, raw) {
  return { Authorization: 'Bearer ' + c.token, Accept: raw ? 'application/vnd.github.raw' : 'application/vnd.github+json' };
}
function b64Enc(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function b64Dec(str) {
  const bin = atob(String(str).replace(/\s/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(out);
}
function pathOf(roomId) { return 'worlds/' + encodeURIComponent(roomId) + '.json'; }
// 0.5マス・傾きブロック（斜め・傾きの記録。キーが dg: / tl: で始まるもの）は、専用のファイルに分けて保存する
function finePathOf(roomId) { return 'worlds/' + encodeURIComponent(roomId) + '-fine.json'; }
function isFine(key) { return typeof key === 'string' && (key.startsWith('dg:') || key.startsWith('tl:')); }
function urlOf(c, path) { return 'https://api.github.com/repos/' + c.repo + '/contents/' + path; }

// ファイルを読む（無ければ null）。大きいファイルは raw で読む
async function getFile(c, path) {
  const r = await fetch(urlOf(c, path), { headers: headers(c), cache: 'no-store' });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(errText(r.status));
  const j = await r.json();
  let text;
  if (j.content && j.encoding === 'base64') text = b64Dec(j.content);
  else {
    const rr = await fetch(urlOf(c, path), { headers: headers(c, true), cache: 'no-store' });
    if (!rr.ok) throw new Error(errText(rr.status));
    text = await rr.text();
  }
  return { sha: j.sha, json: JSON.parse(text) };
}
// ファイルを書く。他の人が先に書いていたら 'conflict'
async function putFile(c, path, obj, sha, message) {
  const body = { message, content: b64Enc(JSON.stringify(obj)) };
  if (sha) body.sha = sha;
  let res = null;
  for (let i = 0; i < 3 && !res; i++) {                 // 電波の一時的な失敗は、少し待って再送
    try {
      const ctl = new AbortController();
      const tmo = setTimeout(() => ctl.abort(), 30000);
      try {
        res = await fetch(urlOf(c, path), { method: 'PUT', headers: { ...headers(c), 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal });
      } finally { clearTimeout(tmo); }
      if (res.status >= 500) res = null;
    } catch (e) { res = null; }
    if (!res) await new Promise(r => setTimeout(r, 600 * (i + 1)));
  }
  if (!res) throw new Error('GitHub に届きませんでした（通信が不安定です）');
  if (res.status === 409) return 'conflict';
  if (!res.ok) {
    let msg = ''; try { msg = (await res.json()).message || ''; } catch (e) {}
    throw new Error(errText(res.status) + (msg ? '［' + msg + '］' : ''));
  }
  let newSha = null;
  try { const j = await res.json(); newSha = (j.content && j.content.sha) || null; } catch (e) {}
  return { ok: true, sha: newSha };
}

// ---------- 部屋との出入り ----------
// 新しい方を残す（同じ時刻なら、作った人の名前の大きい方）
function isNewer(e, cur) {
  if (!cur) return true;
  if (e.ts !== cur.ts) return e.ts > cur.ts;
  return String(e.peer) > String(cur.peer);
}
// 保存の中身を部屋へ入れる（足りない・古いものだけ）。入ったものは、画面の反映にも回す
function mergeInto(room, entries) {
  const changed = [];
  for (const [key, e] of entries) {
    if (typeof key !== 'string' || !e || typeof e.ts !== 'number') continue;
    if (!isNewer(e, room.kv.get(key))) continue;
    if (room.write(key, e, true)) changed.push([key, e]);
  }
  if (changed.length && window.VoxelRTWorld) window.VoxelRTWorld.apply(changed);
  return changed.length;
}

// 1つのファイルへ書く（書く前に、そのファイルの新しい内容を部屋へ取り込む）。戻り値：書いた件数
// 大きい世界は、GitHub の1ファイルの上限を超えて保存できないので、いくつかのファイルに分けて保存する（-p1, -p2 …）
const PART_LIMIT = 600000;   // 1ファイルの大きさの目安（文字数。GitHub の上限より十分小さい）
function partPath(base, i) { return i === 0 ? base : base.replace(/\.json$/, '-p' + i + '.json'); }
function splitParts(list) {
  const parts = [];
  let cur = [], size = 0;
  for (const e of list) {
    const n = JSON.stringify(e).length + 2;
    if (cur.length && size + n > PART_LIMIT) { parts.push(cur); cur = []; size = 0; }
    cur.push(e); size += n;
  }
  if (cur.length || parts.length === 0) parts.push(cur);
  return parts;
}
// 分けたファイルを、番号の順に全部読む（無くなったところで止まる）。戻り値：[{sha, json}]
async function readParts(c, base) {
  const out = [];
  for (let i = 0; ; i++) {
    const f = await getFile(c, partPath(base, i));
    if (!f) break;
    out.push(f);
  }
  return out;
}
async function writeWithMerge(c, room, basePath, message, pick) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const have = await readParts(c, basePath);
    for (const f of have) if (f.json && Array.isArray(f.json.entries)) mergeInto(room, f.json.entries);
    const parts = splitParts([...room.kv.entries()].filter(pick));
    let conflict = false, count = 0;
    for (let i = 0; i < parts.length && !conflict; i++) {
      const obj = { v: FILE_VERSION, room: room.roomId, saved: new Date().toISOString(), part: i, parts: parts.length, entries: parts[i] };
      const r = await putFile(c, partPath(basePath, i), obj, have[i] ? have[i].sha : null, message + room.roomId);
      if (r === 'conflict') conflict = true; else count += parts[i].length;
    }
    if (!conflict) return count;
  }
  throw new Error('ほかの人が同時に保存していて、保存できませんでした。もう一度押してください');
}
// 今の部屋の内容を GitHub へ保存する。通常の内容と、0.5マス・傾きブロック（専用ファイル）を別々に書く。戻り値：保存した件数
async function saveRoom(room) {
  const c = ghCfg();
  if (!c) throw new Error('GitHub のトークンが、この端末にありません（設定の「マルチ」で登録してください）');
  const main = await writeWithMerge(c, room, pathOf(room.roomId), 'world save: ', e => !isFine(e[0]));
  const fine = await writeWithMerge(c, room, finePathOf(room.roomId), 'fine blocks save: ', e => isFine(e[0]));
  lastN = room.dig.n; lastX = room.dig.x; pending = false;
  return main + fine;
}
// GitHub の内容を部屋へ読み込む（通常の保存と、0.5マス・傾きの専用ファイルの両方）。戻り値：増えた件数（保存が無いときは -1）
async function loadRoom(room) {
  const c = ghCfg();
  if (!c) throw new Error('GitHub のトークンが、この端末にありません');
  const [main, fine] = await Promise.all([readParts(c, pathOf(room.roomId)), readParts(c, finePathOf(room.roomId))]);
  let n = 0, found = false;
  for (const f of [...main, ...fine]) {
    if (!f || !f.json || !Array.isArray(f.json.entries)) continue;
    found = true;
    const k = mergeInto(room, f.json.entries);
    n += k > 0 ? k : 0;
  }
  return found ? n : -1;
}

// ---------- 画面（部屋パネルの下） ----------
let statusEl, saveBtn, loadBtn;
function setStatus(t) { if (statusEl) statusEl.textContent = t; }
function updateButtons() {
  const on = !!rm;
  if (saveBtn) saveBtn.disabled = !on || busy;
  if (loadBtn) loadBtn.disabled = !on || busy;
}
function buildCard() {
  const host = document.getElementById('rtCard');
  if (!host) return;
  const box = document.createElement('div');
  box.className = 'card';
  box.style.marginTop = '8px';
  const h = document.createElement('h2'); h.textContent = 'GitHub に保存（部屋の作業）';
  box.appendChild(h);
  statusEl = document.createElement('p'); statusEl.className = 'm';
  statusEl.textContent = ghCfg() ? '部屋に入ると、変更が止まって30秒後に自動で保存されます' : 'GitHub のトークンが、この端末にありません（設定の「マルチ」で登録）';
  box.appendChild(statusEl);
  saveBtn = document.createElement('button'); saveBtn.className = 'go'; saveBtn.textContent = '今すぐ保存';
  saveBtn.addEventListener('click', () => manualSave());
  box.appendChild(saveBtn);
  loadBtn = document.createElement('button'); loadBtn.className = 'go sub'; loadBtn.textContent = 'GitHub から読み込む';
  loadBtn.addEventListener('click', () => manualLoad());
  box.appendChild(loadBtn);
  host.parentNode.insertBefore(box, host.nextSibling);
  updateButtons();
}
async function manualSave() {
  if (!rm) return;
  busy = true; updateButtons(); setStatus('保存しています…');
  try { const n = await saveRoom(rm); setStatus('保存しました（' + n + ' 件）'); }
  catch (e) { setStatus('保存できませんでした：' + (e && e.message || e)); }
  finally { busy = false; updateButtons(); }
}
async function manualLoad() {
  if (!rm) return;
  busy = true; updateButtons(); setStatus('読み込んでいます…');
  try {
    const n = await loadRoom(rm);
    setStatus(n < 0 ? 'まだ保存がありません' : (n ? '読み込みました（新しく入った ' + n + ' 件）' : '読み込みました（新しいものはありませんでした）'));
  } catch (e) { setStatus('読み込めませんでした：' + (e && e.message || e)); }
  finally { busy = false; updateButtons(); }
}

// ---------- 自動保存（変更の印を見て、止まったら保存） ----------
function tick() {
  if (!rm || busy) return;
  const n = rm.dig.n, x = rm.dig.x;
  if (n !== lastN || x !== lastX) {
    if (!pending) { pending = true; changedAt = Date.now(); }
    else if (Date.now() - changedAt < QUIET_MS && (n !== tick.seenN || x !== tick.seenX)) changedAt = Date.now();
    tick.seenN = n; tick.seenX = x;
  }
  if (pending && Date.now() - changedAt >= QUIET_MS && ghCfg()) {
    busy = true; updateButtons();
    setStatus('自動で保存しています…');
    saveRoom(rm).then(k => setStatus('自動保存しました（' + k + ' 件）'))
      .catch(e => { pending = true; changedAt = Date.now(); setStatus('自動保存できませんでした：' + (e && e.message || e)); })
      .finally(() => { busy = false; updateButtons(); });
  }
}
tick.seenN = -1; tick.seenX = -1;

// ---------- 部屋に入った・出た ----------
function attach(room) {
  timers.forEach(clearTimeout); clearInterval(timers.poll); clearInterval(timers.pull); timers = [];
  const left = rm;
  rm = room || null;
  // 部屋を出るとき、変更が残っていれば、出る前の部屋の内容を保存する
  if (!room && left && pending && ghCfg()) {
    saveRoom(left).catch(() => {});
  }
  if (!rm) { lastN = -1; lastX = -1; pending = false; setStatus(ghCfg() ? '部屋に入ると、変更が止まって30秒後に自動で保存されます' : 'GitHub のトークンが、この端末にありません（設定の「マルチ」で登録）'); updateButtons(); return; }
  lastN = -1; lastX = -1; pending = false;
  timers.poll = setInterval(tick, POLL_MS);
  timers.pull = setInterval(() => { pullQuiet(room); }, PULL_MS);
  // 入ってしばらくしたら、保存の内容を読み込む（部屋の中の人がいれば、その人の内容を先に受け取る）
  timers.push(setTimeout(() => {
    if (rm !== room || !ghCfg()) return;
    manualLoadQuiet(room);
  }, LOAD_AFTER_JOIN_MS));
  updateButtons();
}
// 部屋にいる間の、静かな受け取り（画面の表示は変えない。新しいものがあったときだけ知らせる）
async function pullQuiet(room) {
  if (rm !== room || !ghCfg() || busy || pulling || document.visibilityState === 'hidden') return;
  pulling = true;
  try {
    const n = await loadRoom(room);
    if (rm === room && n > 0) setStatus('GitHub から新しい内容を ' + n + ' 件受け取りました');
  } catch (e) { /* 次の回にまた試す */ }
  finally { pulling = false; }
}
// 画面を閉じる・背景に回すときは、変更が残っていれば、すぐ保存する（相手が後からでも受け取れるように）
function flushNow() {
  if (rm && pending && !busy && ghCfg()) { saveRoom(rm).catch(() => {}); }
}
window.addEventListener('pagehide', flushNow);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushNow(); });

async function manualLoadQuiet(room) {
  busy = true; updateButtons();
  try {
    const n = await loadRoom(room);
    if (rm === room) setStatus(n < 0 ? 'この部屋の保存は、まだありません' : (n ? '保存から ' + n + ' 件読み込みました' : '保存と同じ内容です'));
    if (n > 0) { lastN = -1; lastX = -1; pending = true; changedAt = Date.now() - QUIET_MS + 5000; }
  } catch (e) { if (rm === room) setStatus('読み込めませんでした：' + (e && e.message || e)); }
  finally { busy = false; updateButtons(); }
}

// ---------- 起動 ----------
function startUp() {
  buildCard();
  if (window.VoxelRTUI && window.VoxelRTUI.onRoom) window.VoxelRTUI.onRoom(attach);
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startUp);
else startUp();

window.VoxelRTGh = { saveRoom, loadRoom, mergeInto, ghCfg, pathOf, finePathOf };
})();
