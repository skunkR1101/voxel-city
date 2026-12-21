/* voxel-craft-manual.js（手動接続・2026-12-21）
 *  設定メニューの「手動接続（サーバーなし）」の画面。
 *  中継サーバーも GitHub も使わず、招待コードと返答コードを手で渡して同じ部屋に入ります。
 *  ・部屋を作った人：「部屋を作って入る」→「招待コードを作る」→ 参加者の返答コードを貼って「つなぐ」（参加者ごとに繰り返す）
 *  ・参加する人：招待コードを貼る →「返答コードを作る」→ その返答コードをホストに渡す →「部屋に入る」
 *  ホストは最後まで残ってください。ホストが抜けると全員つながりが切れます。
 */
(function () {
'use strict';

const ID_RE = /^[A-Za-z0-9_-]{3,32}$/;
const TAG = 'voxelcraft_manual_name_v1';
const STYLE = `
#mnPanel{position:fixed;inset:0;z-index:10050;background:rgba(0,0,0,.55);display:none;align-items:flex-start;justify-content:center;overflow:auto;padding:max(12px,env(safe-area-inset-top,0px)) 12px 24px}
#mnPanel.show{display:flex}
#mnPanel .card{background:#1b2430;color:#e8eef5;border-radius:12px;max-width:560px;width:100%;padding:16px;font:14px/1.6 system-ui,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.45)}
#mnPanel h2{font-size:18px;margin:0 0 6px}
#mnPanel h3{font-size:15px;margin:16px 0 6px;color:#9fd0ff}
#mnPanel p{margin:4px 0;color:#c4d0dc}
#mnPanel input,#mnPanel textarea{width:100%;box-sizing:border-box;background:#0f151d;color:#e8eef5;border:1px solid #3a4a5c;border-radius:8px;padding:8px;font:13px/1.4 system-ui,sans-serif;margin:4px 0}
#mnPanel textarea{min-height:64px;font-family:monospace;font-size:12px}
#mnPanel button{background:#2f6b9a;color:#fff;border:0;border-radius:8px;padding:9px 12px;margin:4px 4px 4px 0;font:14px system-ui,sans-serif}
#mnPanel button.sub{background:#3a4a5c}
#mnPanel .msg{min-height:1.6em;margin-top:8px;color:#ffd58a}
#mnPanel .msg.err{color:#ff9b9b}
#mnPanel .warn{color:#ffd58a;font-size:13px}
`;

let panel = null, msgEl = null;
const refs = {};

function el(tag, props, kids) {
  const e = document.createElement(tag);
  if (props) for (const k of Object.keys(props)) {
    if (k === 'text') e.textContent = props[k];
    else if (k === 'on') e.addEventListener('click', props[k]);
    else if (k === 'value') e.value = props[k];
    else e.setAttribute(k, props[k]);
  }
  for (const c of kids || []) e.appendChild(c);
  return e;
}
function say(t, isErr) { if (msgEl) { msgEl.textContent = t; msgEl.className = 'msg' + (isErr ? ' err' : ''); } }
function errText(e) { return (e && e.message) || String(e); }
function cleanName() {
  const v = String((refs.name && refs.name.value) || '').trim().slice(0, 16);
  return v || 'プレイヤー';
}
function saveName() { try { localStorage.setItem(TAG, cleanName()); } catch (e) {} }
function loadName() { try { return localStorage.getItem(TAG) || ''; } catch (e) { return ''; } }
function copyTo(textarea) {
  try { navigator.clipboard.writeText(textarea.value).then(() => say('コピーしました'), () => { textarea.select(); say('選んでから、コピーしてください', true); }); }
  catch (e) { textarea.select(); say('選んでから、コピーしてください', true); }
}
function roomOk() {
  const id = String(refs.room.value || '').trim();
  if (!ID_RE.test(id)) { say('部屋IDは、英数字・-・_ で3〜32文字にしてください', true); return null; }
  const pw = String(refs.pw.value || '');
  if (!pw || pw.length > 64) { say('合言葉を入れてください（64文字まで）', true); return null; }
  return { id, pw };
}
function joinNow(id, pw) {
  saveName();
  return window.VoxelRTUI.join(id, pw, cleanName());
}

function buildPanel() {
  const s = document.createElement('style'); s.textContent = STYLE; document.head.appendChild(s);

  refs.room = el('input', { type: 'text', placeholder: '部屋ID（例：NumaduShizuoka）', autocomplete: 'off' });
  refs.pw = el('input', { type: 'password', placeholder: '合言葉（部屋の全員で同じもの）', autocomplete: 'off' });
  refs.name = el('input', { type: 'text', placeholder: 'ゲーマータグ（16文字まで）', value: loadName() || '' });

  // ホスト
  refs.hostBtn = el('button', { text: '部屋を作って入る', on: onHostOpen });
  refs.inviteBtn = el('button', { text: '招待コードを作る', class: 'sub', on: onInvite });
  refs.inviteOut = el('textarea', { readonly: 'readonly', placeholder: '「招待コードを作る」を押すと、ここに出ます（参加者ごとに1つずつ作ります）' });
  refs.copyInvite = el('button', { text: '招待コードをコピー', class: 'sub', on: () => copyTo(refs.inviteOut) });
  refs.answerIn = el('textarea', { placeholder: '参加者から受け取った「返答コード」をここに貼り付け' });
  refs.acceptBtn = el('button', { text: 'つなぐ', on: onAccept });

  // 参加者
  refs.inviteIn = el('textarea', { placeholder: 'ホストから受け取った「招待コード」をここに貼り付け' });
  refs.answerBtn = el('button', { text: '返答コードを作る', on: onAnswer });
  refs.answerOut = el('textarea', { readonly: 'readonly', placeholder: '「返答コードを作る」を押すと、ここに出ます（この返答コードをホストに渡してください）' });
  refs.copyAnswer = el('button', { text: '返答コードをコピー', class: 'sub', on: () => copyTo(refs.answerOut) });
  refs.joinBtn = el('button', { text: '部屋に入る', on: onJoin });

  refs.leaveBtn = el('button', { text: '手動の部屋から出る', class: 'sub', on: () => { try { VoxelRTUI.leave(); } catch (e) {} window.VoxelRTManual.close(); say('出ました'); } });
  msgEl = el('div', { class: 'msg' });

  const close = el('button', { text: '閉じる', class: 'sub', on: () => panel.classList.remove('show') });

  panel = el('div', { id: 'mnPanel' }, [
    el('div', { class: 'card' }, [
      el('h2', { text: '手動接続（サーバーなし）' }),
      el('p', { text: '中継サーバーも GitHub も使わず、招待コードと返答コードを手で渡して、同じ部屋に入ります。' }),
      el('p', { class: 'warn', text: 'ホストは最後まで残ってください。ホストが抜けると、全員のつながりが切れます。回線によっては、つながらないことがあります。' }),
      el('div', { text: '部屋IDと合言葉（両方とも同じものを使います）' }),
      refs.room, refs.pw, refs.name,
      el('h3', { text: 'この端末の通信の方法' }),
      netRow(),
      el('h3', { text: '続きのURL（いつでも同じ部屋に入れるリンク）' }),
      el('p', { class: 'warn', text: 'URLには部屋IDと合言葉が入ります。信頼できる人にだけ渡してください。開くと、そのまま部屋に入ります（PeerJS・中継の部屋）。手動接続の部屋は、ホストが部屋を開いていないと入れません。' }),
      el('div', {}, [el('button', { text: '続きのURLを作る', class: 'sub', on: onMakeUrl }), el('button', { text: 'URLをコピー', class: 'sub', on: () => copyTo(refs.urlOut) })]),
      refs.urlOut = el('textarea', { readonly: 'readonly', placeholder: '部屋IDと合言葉を入れて「続きのURLを作る」を押すと、ここに出ます' }),
      el('h3', { text: '部屋を作る人（ホスト）' }),
      refs.hostBtn,
      el('div', {}, [refs.inviteBtn, refs.copyInvite]),
      refs.inviteOut,
      el('div', { text: '参加者から返答コードを受け取ったら、貼り付けて「つなぐ」' }),
      refs.answerIn,
      refs.acceptBtn,
      el('h3', { text: '部屋に入る人（参加者）' }),
      el('div', { text: '1. ホストの招待コードを貼る' }),
      refs.inviteIn,
      el('div', {}, [refs.answerBtn, refs.copyAnswer]),
      refs.answerOut,
      el('div', { text: '2. 返答コードをホストに渡し、ホストが「つなぐ」を押したら、下の「部屋に入る」' }),
      refs.joinBtn,
      el('h3', { text: 'その他' }),
      refs.leaveBtn,
      msgEl,
      el('div', { style: 'margin-top:10px' }, [close])
    ])
  ]);
  document.body.appendChild(panel);
}

function onMakeUrl() {
  const v = roomOk(); if (!v) return;
  const L = window.VoxelRTLogic;
  if (!L || !L.makeInvite) { say('URLを作る部品が読み込まれていません', true); return; }
  refs.urlOut.value = L.makeInvite(location.href, v.id, v.pw);
  say('URLを作りました。ほかの端末では、このURLを開くとそのまま入れます（その端末にもGitHubのトークンが必要です）');
}

async function onHostOpen() {
  const v = roomOk(); if (!v) return;
  try {
    saveName();
    await window.VoxelRTManual.createHost(v.id);
    await joinNow(v.id, v.pw);
    say('部屋を作って入りました。「招待コードを作る」で、参加者を招待してください');
  } catch (e) { say('部屋を作れませんでした：' + errText(e), true); }
}
async function onInvite() {
  try {
    const code = await window.VoxelRTManual.hostInvite();
    refs.inviteOut.value = code;
    say('招待コードを作りました。参加者に渡して、返答コードを受け取ってください');
  } catch (e) { say('招待コードを作れませんでした：' + errText(e), true); }
}
async function onAccept() {
  const code = String(refs.answerIn.value || '').trim();
  if (!code) { say('返答コードを貼り付けてください', true); return; }
  try {
    const slot = await window.VoxelRTManual.hostAccept(code);
    refs.answerIn.value = '';
    say('席 ' + (slot + 1) + ' の人とつながりました（今 ' + window.VoxelRTManual.hostLinked() + ' 人）');
  } catch (e) { say('つなげませんでした：' + errText(e), true); }
}
async function onAnswer() {
  const code = String(refs.inviteIn.value || '').trim();
  if (!code) { say('招待コードを貼り付けてください', true); return; }
  try {
    const r = await window.VoxelRTManual.joinWithInvite(code);
    refs.room.value = r.roomId;
    refs.answerOut.value = r.answerCode;
    say('返答コードを作りました。ホストに渡してください。ホストが「つなぐ」を押したら「部屋に入る」');
  } catch (e) { say('返答コードを作れませんでした：' + errText(e), true); }
}
async function onJoin() {
  const v = roomOk(); if (!v) return;
  try {
    say('ホストの返事を待っています…');
    await window.VoxelRTManual.waitWelcome();
    await joinNow(v.id, v.pw);
    say('部屋に入りました');
  } catch (e) { say('部屋に入れませんでした：' + errText(e), true); }
}

// 通信の方法（既定：PeerJS＋GitHub）。変えたあとは画面を再読み込みしてください
const NET_KEY = 'voxelcraft_net_mode_v1';
function netRow() {
  const sel = document.createElement('select');
  sel.style.cssText = 'width:100%;margin:4px 0;background:#0f151d;color:#e8eef5;border:1px solid #3a4a5c;border-radius:8px;padding:8px';
  let cur = 'peer';
  try { cur = localStorage.getItem(NET_KEY) === 'relay' ? 'relay' : 'peer'; } catch (e) {}
  [['peer', 'PeerJS＋GitHub（既定・安定していた頃の方式）'], ['relay', '中継サーバー（Cloudflare）']].forEach(([v, t]) => {
    const o = document.createElement('option'); o.value = v; o.textContent = t; if (v === cur) o.selected = true; sel.appendChild(o);
  });
  sel.addEventListener('change', () => {
    try { localStorage.setItem(NET_KEY, sel.value); } catch (e) {}
    say('通信の方法を変えました。画面を再読み込みしてから部屋に入ってください');
  });
  return sel;
}
function open() { if (!panel) buildPanel(); panel.classList.add('show'); }

function addEntry() {
  const menu = document.getElementById('settingsMenu');
  if (!menu || document.getElementById('mnBtn')) return !!menu;
  menu.appendChild(el('button', { id: 'mnBtn', class: 'cat-btn', text: '手動接続（サーバーなし）', on: open }));
  return true;
}
(function wait(n) {
  if (addEntry()) return;
  if (n < 200) setTimeout(() => wait(n + 1), 200);
})(0);

window.VoxelManual = { open };
})();
