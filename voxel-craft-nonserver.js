/* voxel-craft-nonserver.js（段階1・2026-12-20）
 *  設定の「GitHub連携・ノンサーバー」パネル。
 *  ・ホスト：GitHub のリポジトリとトークンを、この端末に保存。「連携コード」を作れる
 *  ・プレイヤー：連携コードを貼り付けると、同じ保存先が使えるようになる
 *  ・移行：今までのサーバーの部屋の記録を、GitHub の保存ファイルへ一度だけ書き出す（管理者の合言葉は保存しない）
 *  ・ノンサーバーの切り替えは、この段階では「次の設定」として保存するだけ（実際の動作は次の段階）
 *  注意：連携コードとトークンは、同じ秘密情報です。信頼できる人以外に渡さないでください。
 */
(function () {
'use strict';

const NS_KEY = 'voxelcraft_nonserver_v1';   // 既定はオン（'0' のときだけオフ）
const GH_KEY = 'voxelcraft_gh_v1';          // 既存の保存先の設定 {repo, token}（rt/voxel-rt-gh.js と同じ）
const RELAY = 'https://voxel-room.hirashi.workers.dev';

function nsOn() { try { return localStorage.getItem(NS_KEY) !== '0'; } catch (e) { return true; } }
function setNsOn(v) { try { localStorage.setItem(NS_KEY, v ? '1' : '0'); } catch (e) {} }
function normRepo(s) { return String(s || '').trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/^\/+|\/+$/g, ''); }
function validRepo(r) { return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r); }
function loadGh() { try { return JSON.parse(localStorage.getItem(GH_KEY) || 'null'); } catch (e) { return null; } }
function saveGh(repo, token) { localStorage.setItem(GH_KEY, JSON.stringify({ repo, token })); }
function encCode(obj) { return btoa(unescape(encodeURIComponent(JSON.stringify(obj)))); }
function decCode(s) { return JSON.parse(decodeURIComponent(escape(atob(String(s).replace(/\s+/g, ''))))); }

// 連携コード（ホストが作り、プレイヤーが貼る）を読み取って、この端末に保存する
function linkFromCode(code) {
  let o;
  try { o = decCode(code); } catch (e) { throw new Error('連携コードの形が正しくありません'); }
  const repo = normRepo(o && o.repo), token = String(o && o.token || '').trim();
  if (!validRepo(repo) || !token) throw new Error('連携コードの中身が足りません');
  saveGh(repo, token);
  return repo;
}

// サーバーの記録を、GitHub の保存ファイルへ書き出す（既にある GitHub の内容は消さず、合わせて残す）
async function migrate(roomId, adminToken) {
  const cfg = loadGh();
  if (!cfg || !cfg.repo || !cfg.token) throw new Error('先に、この端末の GitHub 連携を設定してください');
  if (!window.VoxelRTGh || typeof VoxelRTGh.saveRoom !== 'function') throw new Error('GitHub の保存の仕組みが、まだ読み込まれていません（画面を再読み込みしてください）');
  const url = RELAY + '/admin/export?room=' + encodeURIComponent(roomId) + '&token=' + encodeURIComponent(adminToken);
  const r = await fetch(url, { cache: 'no-store' });
  if (r.status === 403) throw new Error('管理者の合言葉が違います');
  if (r.status === 400) throw new Error('部屋IDの形が正しくありません');
  if (!r.ok) throw new Error('サーバーから取り出せませんでした（コード ' + r.status + '）。上限に達している場合は、回復後に試してください');
  const data = await r.json();
  const list = (data.entries || []).filter(p => Array.isArray(p) && typeof p[0] === 'string' && p[1] && typeof p[1] === 'object');
  const room = { roomId, kv: new Map(list), dig: { n: 0, x: 0 } };
  const saved = await VoxelRTGh.saveRoom(room);
  return { total: list.length, saved };
}

// ---------- 画面 ----------
function css() {
  if (document.getElementById('nsCss')) return;
  const s = document.createElement('style');
  s.id = 'nsCss';
  s.textContent = `
#nsPanel{position:fixed;inset:0;z-index:20000;background:rgba(0,0,0,.6);display:none;overflow:auto;padding:16px 12px}
#nsPanel.show{display:block}
#nsPanel .nsBox{max-width:520px;margin:0 auto;background:#1b2530;color:#e8eef5;border-radius:12px;padding:16px;font:14px/1.6 sans-serif}
#nsPanel h3{margin:14px 0 6px;font-size:16px;color:#9fd3ff}
#nsPanel input,#nsPanel textarea{width:100%;box-sizing:border-box;padding:8px;border-radius:6px;border:1px solid #3c4d5e;background:#0f1720;color:#e8eef5;font:13px monospace}
#nsPanel textarea{min-height:64px}
#nsPanel button{margin:6px 6px 0 0;padding:8px 12px;border-radius:8px;border:0;background:#2f6a9a;color:#fff;font-size:14px}
#nsPanel button.sub{background:#3c4d5e}
#nsPanel .warn{color:#ffd58a;font-size:12px}
#nsPanel .msg{margin-top:8px;color:#bff0c8;min-height:1.6em;white-space:pre-wrap}
#nsPanel .err{color:#ffb3b3}
#nsBtnNs{margin-top:6px}`;
  document.head.appendChild(s);
}

let panel = null, msgEl = null;
function say(t, isErr) { if (!msgEl) return; msgEl.textContent = t; msgEl.className = 'msg' + (isErr ? ' err' : ''); }
function el(tag, props, kids) {
  const e = document.createElement(tag);
  if (props) for (const k in props) { if (k === 'text') e.textContent = props[k]; else if (k === 'on') e.addEventListener('click', props[k]); else e[k] = props[k]; }
  for (const c of kids || []) e.appendChild(c);
  return e;
}

function buildPanel() {
  css();
  const cfg = loadGh();
  const repoIn = el('input', { type: 'text', placeholder: 'owner/リポジトリ名（または GitHub の URL）', value: cfg ? cfg.repo : '' });
  const tokIn = el('input', { type: 'password', placeholder: 'GitHub のトークン（この端末に保存されます）', value: cfg ? cfg.token : '' });
  const codeOut = el('textarea', { readOnly: true, placeholder: '「連携コードを作る」を押すと、ここに出ます' });
  const codeIn = el('textarea', { placeholder: 'ホストから受け取った連携コードを貼り付け' });
  const roomIn = el('input', { type: 'text', placeholder: '移行する部屋ID（例：VTCflat8000）' });
  const adminIn = el('input', { type: 'password', placeholder: 'サーバーの管理者の合言葉（保存されません）' });
  const nsChk = el('input', { type: 'checkbox', checked: nsOn() });
  nsChk.style.width = 'auto';
  nsChk.addEventListener('change', () => { setNsOn(nsChk.checked); say('ノンサーバーの設定を保存しました（実際の切り替えは次の段階で有効になります）'); });

  msgEl = el('div', { className: 'msg' });
  const box = el('div', { className: 'nsBox' }, [
    el('div', { text: 'GitHub連携・ノンサーバー', className: '' }),
    el('h3', { text: 'ノンサーバー' }),
    el('label', { style: 'display:flex;gap:8px;align-items:center' }, [nsChk, el('span', { text: '新しい部屋はノンサーバーで作る（既定：オン）' })]),
    el('h3', { text: 'ホスト用：GitHub の保存先' }),
    el('div', { className: 'warn', text: 'トークンは「このリポジトリだけ」「Contents の読み書きだけ」の fine-grained トークンを使ってください。' }),
    repoIn, tokIn,
    el('div', {}, [
      el('button', { text: 'この端末に保存', on: () => {
        const repo = normRepo(repoIn.value), token = tokIn.value.trim();
        if (!validRepo(repo)) return say('リポジトリは owner/名前 の形で入れてください', true);
        if (!token) return say('トークンを入れてください', true);
        saveGh(repo, token);
        say('この端末に保存しました：' + repo);
      } }),
      el('button', { className: 'sub', text: '連携コードを作る', on: () => {
        const repo = normRepo(repoIn.value), token = tokIn.value.trim();
        if (!validRepo(repo) || !token) return say('先に、リポジトリとトークンを入れて保存してください', true);
        codeOut.value = encCode({ repo, token });
        say('連携コードを作りました。このコードはトークンと同じ秘密です。信頼できる人にだけ渡してください', false);
      } }),
      el('button', { className: 'sub', text: 'コードを表示して選択', on: () => { codeOut.focus(); codeOut.select(); } }),
    ]),
    codeOut,
    el('h3', { text: 'プレイヤー用：連携' }),
    codeIn,
    el('div', {}, [
      el('button', { text: '連携する', on: () => {
        try { const repo = linkFromCode(codeIn.value); codeIn.value = ''; repoIn.value = repo; say('連携しました：' + repo); }
        catch (e) { say(e.message, true); }
      } }),
    ]),
    el('h3', { text: '移行：サーバーの記録を GitHub へ（一度だけ）' }),
    el('div', { className: 'warn', text: '移行は、GitHub の内容を消さずに合わせて保存します。管理者の合言葉は、この画面に入力するだけで、保存されません。' }),
    roomIn, adminIn,
    el('div', {}, [
      el('button', { text: 'サーバーの記録を GitHub へ移行', on: async () => {
        const roomId = roomIn.value.trim(), tok = adminIn.value;
        if (!/^[A-Za-z0-9_-]{3,32}$/.test(roomId)) return say('部屋IDの形が正しくありません', true);
        if (!tok) return say('管理者の合言葉を入れてください', true);
        say('移行しています…（件数が多いと、少し時間がかかります）');
        try {
          const r = await migrate(roomId, tok);
          adminIn.value = '';
          say('移行が終わりました：サーバーの記録 ' + r.total + ' 件を、GitHub に合わせて保存しました（保存された件数：' + r.saved + '）');
        } catch (e) { say(e.message || String(e), true); }
      } }),
    ]),
    el('div', {}, [ msgEl ]),
    el('div', {}, [ el('button', { className: 'sub', text: '閉じる', on: () => panel.classList.remove('show') }) ]),
  ]);
  panel = el('div', { id: 'nsPanel' }, [box]);
  panel.addEventListener('click', e => { if (e.target === panel) panel.classList.remove('show'); });
  document.body.appendChild(panel);
}

function openPanel() {
  if (!panel) buildPanel();
  panel.classList.add('show');
}

// 設定メニューの一番下に、入り口のボタンを付ける（設定の画面を作り直す場合にも付け直す）
function addEntry() {
  const menu = document.getElementById('settingsMenu');
  if (!menu || document.getElementById('nsBtnNs')) return !!menu;
  const b = el('button', { id: 'nsBtnNs', className: 'cat-btn', text: 'GitHub連携・ノンサーバー', on: openPanel });
  menu.appendChild(b);
  return true;
}
(function wait(n) {
  if (addEntry()) return;
  if (n < 200) setTimeout(() => wait(n + 1), 200);
})(0);

window.VoxelNonServer = { nsOn, setNsOn, linkFromCode, migrate, open: openPanel };
})();
