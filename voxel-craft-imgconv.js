/*
 * voxel-craft-imgconv.js — ブロック画像コンバータ（段階3：生成まで）
 * 画像を、指定した幅×高さのマス目に合わせて、64色（RGBそれぞれ4段階）の単色ブロックで配置する。
 * 64色のブロックは、固定のID（imgc0〜imgc63）で登録するので、部屋の相手にも同じブロックとして届く。
 * 生成は、すでにブロックがあるところは残す（空いているところだけに置く）。
 * 傾けた向きでも、マス目へ置き直す（ブロックは傾けず、軸に合わせて置く）。
 * 読み込み：voxel-craft-ext.js が読み込む（window.VoxelImgConv）。
 */
(function () {
  'use strict';

  const T_IMG_CONV = 63;
  const st = {
    open: false, panel: null, btn: null,
    img: null,                  // { name, w, h, thumb }（段階3で色の変換に使う）
    W: 64, H: 64, sizeTouched: false,
    planeMode: 'flat',          // 'flat' = 地面に平行, 'wall' = 垂直の壁
    ax: 0, ay: 0,               // 横軸の角度（X）・縦軸の角度（Y）、度
    posMode: 'auto',            // 'auto' = 自分の足元, 'manual' = 座標指定
    pos: { x: 0, y: 0, z: 0 },
    prev: null,                 // 位置プレビューの表示（THREE.Group）
    prev_on: false,             // プレビューを表示中か
    busy: false,                // 生成の途中か
  };

  function say(m) { try { if (typeof toast === 'function') toast(m); } catch (e) {} }
  function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }
  function rad(d) { return d * Math.PI / 180; }

  // ---------- 色（段階3で使う：64色＝RGBそれぞれ4段階。端末によらず同じ計算になる） ----------
  // 色は「r*16 + g*4 + b」（0〜63）の番号で表す
  function quantize(r, g, b) {
    const q = v => Math.min(3, v >> 6);
    return q(r) * 16 + q(g) * 4 + q(b);
  }
  function paletteRGB(idx) {
    const r = (idx >> 4) & 3, g = (idx >> 2) & 3, b = idx & 3;
    return [r * 64 + 32, g * 64 + 32, b * 64 + 32];
  }

  // ---------- 画像の読み込み（どの大きさでも受け付ける。表示用の小さな見本だけを作る） ----------
  async function loadFile(file) {
    let bmp;
    try {
      bmp = await createImageBitmap(file);
    } catch (e) {
      say('この画像は読み込めませんでした');
      return null;
    }
    const k = Math.min(1, 256 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(bmp.width * k));
    c.height = Math.max(1, Math.round(bmp.height * k));
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    const w = bmp.width, h = bmp.height;
    return { name: file.name, w, h, thumb: c, src: bmp };    // 生成では、元の画像から色を取る（閉じない）
  }

  // ---------- 生成範囲の位置と向き ----------
  // 中心の座標（ブロックの番号）。自動なら自分の足元
  function centerCell() {
    if (st.posMode === 'manual') return { x: Math.floor(st.pos.x), y: Math.floor(st.pos.y), z: Math.floor(st.pos.z) };
    const p = player.pos;
    return { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
  }
  // 生成範囲の中心（3D の点）と、向き（回転）
  function placement() {
    const c = centerCell();
    const flat = st.planeMode === 'flat';
    // 地面に平行なら、足元のブロックの上面に置く。垂直なら、ブロックの中心に置く
    const base = flat ? new THREE.Vector3(c.x + 0.5, c.y + 1.02, c.z + 0.5)
                      : new THREE.Vector3(c.x + 0.5, c.y + 0.5, c.z + 0.5);
    const qx = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), rad(st.ax));
    const qy = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), rad(st.ay));
    const q = qy.multiply(qx);
    return { base, q, flat };
  }

  // ---------- 位置プレビュー（白い半透明の枠。何も生成しない・通信もしない） ----------
  function clearPreview() {
    if (!st.prev) return;
    try {
      scene.remove(st.prev);
      st.prev.traverse(o => {
        if (o.geometry) o.geometry.dispose();
        if (o.material) o.material.dispose();
      });
    } catch (e) {}
    st.prev = null;
  }
  function updatePreview() {
    clearPreview();
    if (!st.open || !st.prev_on) return;
    if (typeof THREE === 'undefined' || typeof scene === 'undefined') return;
    const W = Math.max(1, st.W), H = Math.max(1, st.H);
    const pl = placement();
    let geo = new THREE.PlaneGeometry(W, H);
    if (pl.flat) geo.rotateX(-Math.PI / 2);     // 地面に平行：XZ 面
    const group = new THREE.Group();
    const fill = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
      color: 0xffffff, transparent: true, opacity: 0.3, depthWrite: false, side: THREE.DoubleSide
    }));
    const line = new THREE.LineSegments(new THREE.EdgesGeometry(geo),
      new THREE.LineBasicMaterial({ color: 0xffffff }));
    group.add(fill, line);
    group.position.copy(pl.base);
    group.quaternion.copy(pl.q);
    scene.add(group);
    st.prev = group;
  }

  // ---------- 生成（段階3）----------
  function hex2(v) { return v.toString(16).padStart(2, '0'); }
  function paletteHex(i) { const c = paletteRGB(i); return hex2(c[0]) + hex2(c[1]) + hex2(c[2]); }
  const sleep0 = () => new Promise(r => setTimeout(r, 0));

  // 画像を、幅×高さのマス目に合わせて、64色の番号にする（透明なところは 255）
  function sampleGrid(img, W, H) {
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const g2 = c.getContext('2d', { willReadFrequently: true });
    g2.imageSmoothingEnabled = true;
    g2.imageSmoothingQuality = 'high';
    g2.drawImage(img.src, 0, 0, W, H);
    const d = g2.getImageData(0, 0, W, H).data;
    const out = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) {
      out[i] = d[i * 4 + 3] < 128 ? 255 : quantize(d[i * 4], d[i * 4 + 1], d[i * 4 + 2]);
    }
    return out;
  }

  // 生成範囲の中にある、ブロックの置き場所（x,y,z）と、対応する画像の位置（px,py）を決める。
  // 地面に平行：XZ の面（上から見て、上の行が北＝−Z）。垂直：XY の面（上の行が上）。
  // 傾いた向きのときは、ブロックの中心がどちらの面に近いかで置くかを決める（軸に合わせて置く）。
  function planCells(pl, W, H) {
    const qi = pl.q.clone().invert();
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (const su of [-W / 2, W / 2]) for (const sv of [-H / 2, H / 2]) for (const sw of [-0.5, 0.5]) {
      const local = pl.flat ? new THREE.Vector3(su, sw, sv) : new THREE.Vector3(su, sv, sw);
      const wp = local.applyQuaternion(pl.q).add(pl.base);
      x0 = Math.min(x0, wp.x); x1 = Math.max(x1, wp.x);
      y0 = Math.min(y0, wp.y); y1 = Math.max(y1, wp.y);
      z0 = Math.min(z0, wp.z); z1 = Math.max(z1, wp.z);
    }
    const out = [];
    const p = new THREE.Vector3();
    for (let y = Math.floor(y0); y <= Math.floor(y1); y++)
      for (let z = Math.floor(z0); z <= Math.floor(z1); z++)
        for (let x = Math.floor(x0); x <= Math.floor(x1); x++) {
          p.set(x + 0.5, y + 0.5, z + 0.5).sub(pl.base).applyQuaternion(qi);
          let u, v, w;
          if (pl.flat) { u = p.x; v = p.z; w = p.y; } else { u = p.x; v = p.y; w = p.z; }
          if (Math.abs(w) >= 0.5) continue;                       // 面の厚さ（ブロック1段分）
          if (u < -W / 2 || u >= W / 2 || v < -H / 2 || v >= H / 2) continue;
          const px = Math.min(W - 1, Math.floor(u + W / 2));
          const py = pl.flat ? Math.floor(v + H / 2) : H - 1 - Math.floor(v + H / 2);   // 壁は上が行0（v が大きいほど上）
          out.push([x, y, z, px, py]);
        }
    return out;
  }

  async function generate() {
    if (st.busy) return;
    if (!st.img) { say('先に画像を選んでください'); return; }
    if (!window.VoxelExt || !VoxelExt.addSolidCubeDef) { say('ブロックの仕組みが読み込まれていません'); return; }
    readInputs();
    st.busy = true;
    const btn = st.panel.querySelector('#icGen');
    const info = st.panel.querySelector('#icInfo');
    btn.disabled = true;
    try {
      // 64色のブロックを、まだ無ければ作る（固定のID。作るのは最初の1回だけ）
      const ids = [];
      for (let i = 0; i < 64; i++) {
        info.textContent = '色のブロックを準備中…（' + (i + 1) + ' / 64）';
        const id = await VoxelExt.addSolidCubeDef('imgc' + i, '画像色 #' + paletteHex(i), paletteRGB(i), '画像');
        if (id == null) { say('色のブロックを登録できませんでした（保存領域がいっぱい、または登録できる数の上限です）'); return; }
        ids[i] = id;
        if (i % 8 === 7) await sleep0();
      }
      const grid = sampleGrid(st.img, st.W, st.H);
      const cells = planCells(placement(), st.W, st.H);
      let n = 0, k = 0;
      for (const [x, y, z, px, py] of cells) {
        const idx = grid[py * st.W + px];
        if (idx === 255) continue;                       // 透明
        if (getBlock(x, y, z) !== AIR) continue;         // すでにブロックがあるところは残す
        setBlock(x, y, z, ids[idx]);
        n++;
        if (++k % 2000 === 0) { info.textContent = '生成中…（' + k + ' / ' + cells.length + '）'; await sleep0(); }
      }
      say('画像から ' + n + ' 個のブロックを生成しました');
    } catch (e) {
      console.error(e);
      say('生成に失敗しました：' + (e && e.message ? e.message : e));
    } finally {
      st.busy = false;
      btn.disabled = false;
      refreshInfo();
    }
  }

  // ---------- 画面（設定メニュー） ----------
  function readInputs() {
    if (!st.panel) return;
    const $ = id => st.panel.querySelector('#' + id);
    st.W = Math.max(1, Math.floor(num($('icW').value, 64)));
    st.H = Math.max(1, Math.floor(num($('icH').value, 64)));
    st.planeMode = $('icPlane').value === 'wall' ? 'wall' : 'flat';
    st.ax = num($('icAX').value, 0);
    st.ay = num($('icAY').value, 0);
    st.posMode = $('icPosMode').value === 'manual' ? 'manual' : 'auto';
    st.pos.x = num($('icX').value, 0);
    st.pos.y = num($('icY').value, 0);
    st.pos.z = num($('icZ').value, 0);
    $('icManual').style.display = st.posMode === 'manual' ? 'block' : 'none';
  }
  function writePos(c) {
    const $ = id => st.panel.querySelector('#' + id);
    $('icX').value = c.x; $('icY').value = c.y; $('icZ').value = c.z;
  }
  function refreshInfo() {
    if (!st.panel) return;
    const info = st.panel.querySelector('#icInfo');
    if (!st.img) { info.textContent = '画像を選んでください（どの大きさでも選べます）'; return; }
    info.textContent = '画像：' + st.img.name + '（元の大きさ ' + st.img.w + ' × ' + st.img.h + ' px）';
    const thumb = st.panel.querySelector('#icThumb');
    thumb.innerHTML = '';
    const pic = document.createElement('canvas');
    pic.width = st.img.thumb.width; pic.height = st.img.thumb.height;
    pic.getContext('2d').drawImage(st.img.thumb, 0, 0);
    pic.style.cssText = 'max-width:100%;max-height:120px;image-rendering:pixelated;border-radius:6px';
    thumb.appendChild(pic);
  }

  function buildPanel() {
    if (st.panel) return;
    const d = document.createElement('div');
    d.id = 'icPanel';
    d.style.cssText = 'position:fixed;left:12px;top:108px;width:300px;max-height:min(74vh,calc(100vh - 124px));overflow:auto;' +
      'overscroll-behavior:contain;touch-action:pan-y;-webkit-overflow-scrolling:touch;z-index:2147483000;' +
      'background:rgba(18,26,36,.96);color:#fff;border-radius:10px;padding:12px;box-shadow:0 4px 16px rgba(0,0,0,.4);' +
      'font-size:14px;display:none;box-sizing:border-box';
    const inp = 'style="width:100%;box-sizing:border-box;padding:6px;margin-top:3px"';
    d.innerHTML =
      '<div id="icHead" style="font-size:17px;font-weight:bold;margin-bottom:6px;user-select:none">ブロック画像コンバータ</div>' +
      '<div id="icInfo" style="margin-bottom:6px;opacity:.9"></div>' +
      '<div id="icThumb" style="margin-bottom:8px;text-align:center"></div>' +
      '<label style="display:block;margin:6px 0">画像をアップロード<input type="file" id="icFile" accept="image/*" style="width:100%;margin-top:3px"></label>' +
      '<label style="display:block;margin:6px 0">幅（ブロック数）<input type="number" id="icW" min="1" value="64" ' + inp + '></label>' +
      '<label style="display:block;margin:6px 0">高さ（ブロック数）<input type="number" id="icH" min="1" value="64" ' + inp + '></label>' +
      '<div style="font-size:12px;opacity:.7;margin-bottom:6px">大きさの上限はありません（大きいほど重くなります。自己責任でお使いください）</div>' +
      '<label style="display:block;margin:6px 0">向き' +
      '<select id="icPlane" ' + inp + '><option value="flat">地面に平行</option><option value="wall">垂直（壁状）</option></select></label>' +
      '<label style="display:block;margin:6px 0">横軸の角度（度）<input type="number" id="icAX" step="1" value="0" ' + inp + '></label>' +
      '<label style="display:block;margin:6px 0">縦軸の角度（度）<input type="number" id="icAY" step="1" value="0" ' + inp + '></label>' +
      '<label style="display:block;margin:6px 0">中心の位置' +
      '<select id="icPosMode" ' + inp + '><option value="auto">自動（自分の足元）</option><option value="manual">座標を指定</option></select></label>' +
      '<div id="icManual" style="display:none;margin:4px 0 6px">' +
      '<div style="display:flex;gap:4px"><label style="flex:1">X<input type="number" id="icX" value="0" ' + inp + '></label>' +
      '<label style="flex:1">Y<input type="number" id="icY" value="0" ' + inp + '></label>' +
      '<label style="flex:1">Z<input type="number" id="icZ" value="0" ' + inp + '></label></div>' +
      '<button id="icUseMe" style="margin-top:6px;padding:6px 10px;width:100%">今の位置を入れる</button>' +
      '<div style="font-size:12px;opacity:.7;margin-top:4px">持っている間に地面をタップすると、その場所が入ります</div></div>' +
      '<div style="display:flex;gap:6px;margin-top:10px">' +
      '<button id="icPrev" style="flex:1;padding:8px">位置プレビュー表示</button>' +
      '<button id="icGen" style="flex:1;padding:8px">生成</button></div>' +
      '<div style="display:flex;gap:6px;margin-top:6px">' +
      '<button id="icHide" style="flex:1;padding:8px">プレビューを消す</button>' +
      '<button id="icClose" style="flex:1;padding:8px">閉じる</button></div>';
    document.body.appendChild(d);
    st.panel = d;

    const $ = id => d.querySelector('#' + id);
    $('icFile').addEventListener('change', async e => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      const img = await loadFile(f);
      if (!img) return;
      st.img = img;
      // 向きの比率に合わせて、幅 64 を基準に高さを決める（変更されていれば、そのまま）
      const ratio = img.h / img.w;
      $('icW').value = 64;
      $('icH').value = Math.max(1, Math.round(64 * ratio));
      refreshInfo();
      readInputs();
      updatePreview();
    });
    ['icW', 'icH', 'icPlane', 'icAX', 'icAY', 'icPosMode', 'icX', 'icY', 'icZ'].forEach(id => {
      $(id).addEventListener('change', () => { readInputs(); updatePreview(); });
      $(id).addEventListener('input', () => { readInputs(); updatePreview(); });
    });
    $('icUseMe').addEventListener('click', () => {
      writePos(centerCell());
      $('icPosMode').value = 'manual';
      readInputs(); updatePreview();
    });
    $('icPrev').addEventListener('click', () => {
      if (!st.img) { say('先に画像を選んでください'); return; }
      readInputs();
      st.prev_on = true;
      updatePreview();
      say('白い枠が生成される範囲です');
    });
    $('icHide').addEventListener('click', () => { st.prev_on = false; clearPreview(); });
    $('icClose').addEventListener('click', closePanel);
    $('icGen').addEventListener('click', e => { e.stopPropagation(); generate(); });

    // 画面の下側に隠れても、このメニューは見切れずにスクロールできる（上の style の overflow:auto）
    const b = document.createElement('button');
    b.id = 'icOpenBtn';
    b.textContent = '🖼 画像変換を開く';
    b.style.cssText = 'position:fixed;right:12px;bottom:300px;padding:10px 14px;border:none;border-radius:8px;' +
      'background:#6a3e9a;color:#fff;font-size:15px;z-index:55;display:none';
    b.addEventListener('click', e => { e.stopPropagation(); openPanel(); });
    document.body.appendChild(b);
    st.btn = b;
    setInterval(() => {
      const held = !!window.HOTBAR && typeof selIdx !== 'undefined' && HOTBAR[selIdx] === T_IMG_CONV;
      st.btn.style.display = held ? 'block' : 'none';
    }, 300);
  }

  function openPanel() {
    buildPanel();
    st.open = true;
    st.panel.style.display = 'block';
    refreshInfo();
    readInputs();
  }
  function closePanel() {
    st.open = false;
    st.prev_on = false;
    clearPreview();
    if (st.panel) st.panel.style.display = 'none';
  }

  // 画像変換を持って地面をタップ：パネルが閉じていれば開く。開いていれば、タップした場所を中心にする
  function tap() {
    if (!st.open) { openPanel(); return; }
    if (typeof raycastBlock !== 'function') return;
    const h = raycastBlock(7);
    if (!h) { say('地面をタップしてください'); return; }
    const c = { x: h.x + h.nx, y: h.y + h.ny, z: h.z + h.nz };
    st.posMode = 'manual';
    st.pos = c;
    writePos(c);
    st.panel.querySelector('#icPosMode').value = 'manual';
    readInputs();
    updatePreview();
    say('中心を（' + c.x + ', ' + c.y + ', ' + c.z + '）にしました');
  }

  window.VoxelImgConv = { tap, open: openPanel, close: closePanel, T_IMG_CONV };
})();
