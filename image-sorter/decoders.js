'use strict';
// 画像以外の作品ファイル（PSD / PSB / CLIP / AI）から、分類用の画像を取り出す。
// どれもファイル全体を描き直すのではなく、中に入っている「完成画像」や「プレビュー」を使う。

const Decoders = (() => {
  const SQLJS_URL = 'https://cdn.jsdelivr.net/npm/sql.js@1.17.0/dist/sql-wasm-inline.js';
  const PDFJS_URL = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/build/pdf.min.mjs';
  const PDFJS_WORKER_URL = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/build/pdf.worker.min.mjs';
  const MAX_SIDE = 1024; // 取り出す画像の長辺の上限（AIに渡すのは224pxなので十分）
  const EXT = /\.(psd|psb|clip|ai)$/i;

  // ---------- バイト操作 ----------
  const read = async (file, start, end) => new Uint8Array(await file.slice(start, end).arrayBuffer());
  const u16 = (b, o) => (b[o] << 8) | b[o + 1];
  const i16 = (b, o) => (u16(b, o) << 16) >> 16;
  const u32 = (b, o) => b[o] * 0x1000000 + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]);
  const u64 = (b, o) => u32(b, o) * 0x100000000 + u32(b, o + 4);
  const ascii = (b, o, n) => String.fromCharCode(...b.subarray(o, o + n));
  const toBytes = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));

  function find(bytes, pattern, from = 0) {
    const p = typeof pattern === 'string' ? toBytes(pattern) : pattern;
    for (let i = bytes.indexOf(p[0], from); i >= 0 && i + p.length <= bytes.length; i = bytes.indexOf(p[0], i + 1)) {
      let ok = true;
      for (let j = 1; j < p.length; j++) if (bytes[i + j] !== p[j]) { ok = false; break; }
      if (ok) return i;
    }
    return -1;
  }

  const bitmapFrom = (bytes, type) => createImageBitmap(new Blob([bytes], { type }));

  function loadScript(url) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = url;
      s.onload = resolve;
      s.onerror = () => reject(new Error(`ライブラリを読み込めませんでした: ${url}`));
      document.head.append(s);
    });
  }

  // ---------- PSD / PSB ----------
  async function psd(file) {
    const h = await read(file, 0, 26);
    if (ascii(h, 0, 4) !== '8BPS') throw new Error('PSDファイルとして読めませんでした');
    const info = {
      big: u16(h, 4) === 2, // PSB（大きいドキュメント形式）
      channels: u16(h, 12),
      height: u32(h, 14),
      width: u32(h, 18),
      depth: u16(h, 22),
      mode: u16(h, 24),
      hasAlpha: false,
    };
    const L = info.big ? 8 : 4;
    let pos = 26;
    pos += 4 + u32(await read(file, pos, pos + 4), 0); // カラーモードデータ
    const resLen = u32(await read(file, pos, pos + 4), 0);
    const resources = await read(file, pos + 4, pos + 4 + resLen);
    pos += 4 + resLen;
    const lm = await read(file, pos, pos + L * 2 + 2); // レイヤーとマスク情報
    const lmLen = info.big ? u64(lm, 0) : u32(lm, 0);
    if (lmLen > 0) {
      const liLen = info.big ? u64(lm, L) : u32(lm, L);
      // レイヤー数がマイナス = 統合画像の最初の追加チャンネルが透明度
      if (liLen > 0) info.hasAlpha = i16(lm, L * 2) < 0;
    }
    pos += L + lmLen;

    try {
      return await psdComposite(file, pos, info);
    } catch (e) {
      const thumb = psdThumbnail(resources); // 統合画像が使えないときは埋め込みサムネイル
      if (thumb) return bitmapFrom(thumb, 'image/jpeg');
      throw e;
    }
  }

  function unpackBits(src, off, n, dst) {
    const end = off + n;
    let o = 0;
    while (off < end && o < dst.length) {
      const hdr = src[off++];
      if (hdr < 128) {
        const len = hdr + 1;
        dst.set(src.subarray(off, off + len), o);
        off += len;
        o += len;
      } else if (hdr > 128) {
        const len = 257 - hdr;
        dst.fill(src[off++], o, o + len);
        o += len;
      }
    }
  }

  async function psdComposite(file, pos, { big, channels, width, height, depth, mode, hasAlpha }) {
    // 1=グレー 8=ダブルトーン（グレー扱い） 3=RGB 4=CMYK
    const colorCh = { 1: 1, 8: 1, 3: 3, 4: 4 }[mode];
    if (!colorCh || ![8, 16, 32].includes(depth) || channels < colorCh || !width || !height) {
      throw new Error('このPSDのカラーモードには対応していません');
    }
    const useCh = colorCh + (hasAlpha && channels > colorCh ? 1 : 0);
    const data = await read(file, pos, file.size);
    const comp = u16(data, 0);
    const bps = depth / 8;
    const rowBytes = width * bps;
    const step = Math.max(1, Math.ceil(Math.max(width, height) / MAX_SIDE));
    const ow = Math.ceil(width / step);
    const oh = Math.ceil(height / step);
    const planes = Array.from({ length: useCh }, () => new Uint8ClampedArray(ow * oh));
    // 1行分（bytes の rowOff から）を、step ごとに間引いて planes[c] に書く
    const keepRow = (c, y, bytes, rowOff) => {
      const plane = planes[c];
      const base = (y / step) * ow;
      const view = depth === 32 ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null;
      for (let x = 0, ox = 0; x < width; x += step, ox++) {
        let v;
        if (depth === 8) v = bytes[rowOff + x];
        else if (depth === 16) v = bytes[rowOff + x * 2]; // 上位バイト
        else v = Math.pow(Math.min(1, Math.max(0, view.getFloat32(rowOff + x * 4))), 1 / 2.2) * 255; // 32bitはリニア
        plane[base + ox] = v;
      }
    };

    if (comp === 0) { // 無圧縮
      if (data.length < 2 + rowBytes * height * useCh) throw new Error('PSDのデータが途中で切れています');
      for (let c = 0; c < useCh; c++) {
        for (let y = 0; y < height; y += step) keepRow(c, y, data, 2 + (c * height + y) * rowBytes);
      }
    } else if (comp === 1) { // RLE（PackBits）
      const cw = big ? 4 : 2;
      let off = 2 + channels * height * cw;
      const row = new Uint8Array(rowBytes);
      for (let c = 0; c < useCh; c++) {
        for (let y = 0; y < height; y++) {
          const ci = 2 + (c * height + y) * cw;
          const n = big ? u32(data, ci) : u16(data, ci);
          if (y % step === 0) {
            if (off + n > data.length) throw new Error('PSDのデータが途中で切れています');
            unpackBits(data, off, n, row);
            keepRow(c, y, row, 0);
          }
          off += n;
        }
      }
    } else {
      throw new Error('このPSDの圧縮方式には対応していません');
    }

    const rgba = new Uint8ClampedArray(ow * oh * 4);
    for (let i = 0; i < ow * oh; i++) {
      let r, g, b;
      if (colorCh === 1) {
        r = g = b = planes[0][i];
      } else if (colorCh === 3) {
        r = planes[0][i]; g = planes[1][i]; b = planes[2][i];
      } else { // CMYK はインクが少ないほど値が大きい形で保存されている
        const k = planes[3][i] / 255;
        r = planes[0][i] * k; g = planes[1][i] * k; b = planes[2][i] * k;
      }
      const a = useCh > colorCh ? planes[colorCh][i] / 255 : 1;
      rgba[i * 4] = r * a + 255 * (1 - a); // 透明部分は白にする
      rgba[i * 4 + 1] = g * a + 255 * (1 - a);
      rgba[i * 4 + 2] = b * a + 255 * (1 - a);
      rgba[i * 4 + 3] = 255;
    }
    return createImageBitmap(new ImageData(rgba, ow, oh));
  }

  function psdThumbnail(res) {
    let found = null;
    for (let i = 0; i + 12 <= res.length && ascii(res, i, 4) === '8BIM';) {
      const id = u16(res, i + 4);
      let p = i + 6 + ((res[i + 6] + 2) & ~1); // 名前（パスカル文字列、偶数に揃える）
      const size = u32(res, p);
      p += 4;
      if ((id === 1036 || (id === 1033 && !found)) && size > 28) found = res.subarray(p + 28, p + size);
      i = p + size + (size & 1);
    }
    return found;
  }

  // ---------- CLIP（CLIP STUDIO PAINT） ----------
  // .clip は "CSFCHUNK" で始まるチャンクの集まりで、"CHNKSQLi" チャンクに SQLite データベースが入っている。
  // その CanvasPreview テーブルにキャンバス全体のプレビュー（PNG）がある。
  let sqlPromise = null;
  function sqlite() {
    sqlPromise ||= loadScript(SQLJS_URL).then(() => window.initSqlJs());
    sqlPromise.catch(() => { sqlPromise = null; });
    return sqlPromise;
  }

  async function clipDatabase(file) {
    const head = await read(file, 0, Math.min(file.size, 64));
    if (ascii(head, 0, 8) !== 'CSFCHUNK') throw new Error('CLIPファイルとして読めませんでした');
    // チャンクを順にたどって、データベースの部分だけを読む（大きいファイルでも全体を読まずに済む）
    let pos = find(head, 'CHNKHead');
    while (pos >= 0 && pos + 16 <= file.size) {
      const ch = await read(file, pos, pos + 16);
      const type = ascii(ch, 0, 8);
      if (!type.startsWith('CHNK')) break;
      const size = u64(ch, 8);
      if (type === 'CHNKSQLi') return read(file, pos + 16, pos + 16 + size);
      pos += 16 + size;
    }
    // たどれなかったときは全体から探す
    const all = await read(file, 0, file.size);
    const at = find(all, 'SQLite format 3\0');
    if (at < 0) throw new Error('CLIPファイルの中にプレビューが見つかりませんでした');
    return all.subarray(at);
  }

  async function clip(file) {
    let db = await clipDatabase(file);
    const at = find(db.subarray(0, 1024), 'SQLite format 3\0');
    if (at < 0) throw new Error('CLIPファイルの中にプレビューが見つかりませんでした');
    db = db.subarray(at);
    const pageSize = u16(db, 16) === 1 ? 65536 : u16(db, 16);
    const pages = u32(db, 28);
    if (pages && pageSize * pages <= db.length) db = db.subarray(0, pageSize * pages);

    const SQL = await sqlite();
    const d = new SQL.Database(db);
    let best = null;
    try {
      const hasTable = d.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='CanvasPreview'").length;
      if (hasTable) {
        const res = d.exec('SELECT ImageData FROM CanvasPreview');
        for (const [blob] of res[0]?.values || []) {
          if (blob instanceof Uint8Array && (!best || blob.length > best.length)) best = blob;
        }
      }
    } finally {
      d.close();
    }
    if (!best) throw new Error('CLIPファイルの中にプレビューが見つかりませんでした');
    return bitmapFrom(best, 'image/png');
  }

  // ---------- AI（Illustrator） ----------
  // まず埋め込みサムネイル（XMPの xmpGImg:image、JPEG）を使い、無ければ PDF として1ページ目を描画する。
  function xmpThumbnail(bytes) {
    const text = new TextDecoder('latin1').decode(bytes);
    let best = '';
    const re = /<xmpGImg:image>([\s\S]*?)<\/xmpGImg:image>|xmpGImg:image="([^"]*)"/g;
    for (let m; (m = re.exec(text));) {
      const b64 = (m[1] ?? m[2]).replace(/&#xA;|&#10;|&#xD;|&#13;|\s/g, '');
      if (b64.length > best.length) best = b64;
    }
    if (!best) return null;
    try { return toBytes(atob(best)); } catch { return null; }
  }

  let pdfPromise = null;
  function pdfjs() {
    pdfPromise ||= import(PDFJS_URL).then((m) => { m.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL; return m; });
    pdfPromise.catch(() => { pdfPromise = null; });
    return pdfPromise;
  }

  async function ai(file) {
    const LIMIT = 16 * 1024 * 1024;
    const head = await read(file, 0, Math.min(file.size, LIMIT));
    const thumb = xmpThumbnail(head) || (file.size > LIMIT ? xmpThumbnail(await read(file, 0, file.size)) : null);
    if (thumb) {
      try { return await bitmapFrom(thumb, 'image/jpeg'); } catch { /* PDFとして描画する */ }
    }
    if (ascii(head, 0, 5) !== '%PDF-') {
      throw new Error('PDF互換ではないAIファイルで、サムネイルもありませんでした');
    }
    const lib = await pdfjs();
    const task = lib.getDocument({ data: await read(file, 0, file.size) });
    try {
      const doc = await task.promise;
      const page = await doc.getPage(1);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: Math.min(4, MAX_SIDE / Math.max(base.width, base.height)) });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      await page.render({ canvasContext: canvas.getContext('2d'), viewport, background: '#ffffff' }).promise;
      return canvas;
    } finally {
      task.destroy();
    }
  }

  // ---------- 入口 ----------
  async function decode(file) {
    const ext = file.name.split('.').pop().toLowerCase();
    if (ext === 'psd' || ext === 'psb') return psd(file);
    if (ext === 'clip') return clip(file);
    if (ext === 'ai') return ai(file);
    return createImageBitmap(file);
  }

  return { handles: (name) => EXT.test(name), decode };
})();
