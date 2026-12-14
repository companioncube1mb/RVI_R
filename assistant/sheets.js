'use strict';
// 表計算ファイル（.xlsx / .csv など、複数可）を読み込んで、LLMが使える「ツール」として提供する。
// 読むだけで、元のファイルやシートは書き換えない。

const Sheets = (() => {
  const XLSX_URL = 'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js';
  const MAX_ROWS = 60;      // read_sheet で一度に返す行数
  const MAX_HITS = 30;      // search で返す件数
  const MAX_TEXT = 200;     // 1セルの文字数の上限（長いメモは切る）

  // 読み込んだファイルの一覧。1ファイル = {fileName, importedAt, sheets: [{name, rows: {rowNumber: [..]}, firstRow, lastRow, firstCol, lastCol, headerRow, headers}]}
  let books = [];
  let sheetCache = null;

  // 全ファイルのシートを1列に並べる。シート名がファイル間で重なるときは「ファイル名/シート名」と呼ぶ
  function allSheets() {
    if (sheetCache) return sheetCache;
    const count = new Map();
    for (const b of books) for (const s of b.sheets) count.set(s.name, (count.get(s.name) || 0) + 1);
    sheetCache = books.flatMap((b) => b.sheets.map((s) => {
      s.file = b.fileName;
      s.label = count.get(s.name) > 1 ? `${b.fileName.replace(/\.[^.]+$/, '')}/${s.name}` : s.name;
      return s;
    }));
    return sheetCache;
  }
  const hasData = () => books.length > 0;

  // ---------- 読み込み ----------
  let xlsxPromise = null;
  function loadXlsx() {
    xlsxPromise ||= new Promise((resolve, reject) => {
      if (window.XLSX) return resolve(window.XLSX);
      const s = document.createElement('script');
      s.src = XLSX_URL;
      s.onload = () => resolve(window.XLSX);
      s.onerror = () => reject(new Error('表計算ファイルを読むライブラリを読み込めませんでした（インターネット接続を確認してください）'));
      document.head.append(s);
    });
    xlsxPromise.catch(() => { xlsxPromise = null; });
    return xlsxPromise;
  }

  const colName = (c) => { let s = ''; for (c++; c > 0; c = Math.floor((c - 1) / 26)) s = String.fromCharCode(65 + ((c - 1) % 26)) + s; return s; };
  const colIndex = (s) => [...s.toUpperCase()].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
  const pad = (n) => String(n).padStart(2, '0');

  function cellValue(cell) {
    if (!cell || cell.v == null || cell.v === '') return null;
    if (cell.v instanceof Date) {
      const d = cell.v;
      const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      return d.getHours() || d.getMinutes() ? `${date} ${pad(d.getHours())}:${pad(d.getMinutes())}` : date;
    }
    if (typeof cell.v === 'number') return Math.round(cell.v * 1e6) / 1e6;
    if (typeof cell.v === 'boolean') return cell.v;
    return String(cell.v);
  }

  function guessHeader(sheet) {
    const counts = [];
    for (let r = sheet.firstRow; r <= Math.min(sheet.lastRow, sheet.firstRow + 19); r++) {
      counts.push([r, (sheet.rows[r] || []).filter((v) => v != null).length]);
    }
    const max = Math.max(0, ...counts.map(([, n]) => n));
    // 見出し行 = 先頭近くで、セルが2つ以上あり、ほぼ全部が文字の行（数字が混ざる行は見出しではない）
    const isLabels = (r) => (sheet.rows[r] || []).filter((v) => v != null).every((v) => typeof v === 'string');
    const hit = counts.slice(0, 6).find(([r, n]) => n >= 2 && n >= max * 0.6 && isLabels(r));
    return hit ? hit[0] : null;
  }

  // SheetJS でファイルを開く。失敗したら読み方を変えて、もう一度試す
  function readWorkbook(XLSX, data, type) {
    const base = { type, cellDates: true, cellFormula: false };
    const tries = [
      { ...base, dense: false },
      { ...base, dense: true },             // セルを表の形で持つ読み方
      { ...base, dense: true, sheetRows: 20000 }, // それでもだめなら各シート先頭2万行まで
    ];
    let first;
    for (const opts of tries) {
      try { return { wb: XLSX.read(data, opts), limited: !!opts.sheetRows }; } catch (e) {
        console.warn('SheetJS の読み込みに失敗', opts, e);
        first ||= e;
      }
    }
    throw new Error(`ファイルを開けませんでした（${first.message}）`);
  }

  // シートの中の、値が入っているセルを1つずつ渡す（普通の形・表の形のどちらにも対応）
  function eachCell(XLSX, ws, fn) {
    const dense = Array.isArray(ws['!data']) ? ws['!data'] : Array.isArray(ws) ? ws : null; // 0.20 系は !data、古い版はシート自体が配列
    if (dense) {
      dense.forEach((row, r) => { if (row) row.forEach((cell, c) => { if (cell) fn(r, c, cell); }); });
      return;
    }
    for (const addr of Object.keys(ws)) {
      if (addr[0] === '!') continue;
      const { r, c } = XLSX.utils.decode_cell(addr);
      fn(r, c, ws[addr]);
    }
  }

  function parse(XLSX, data, fileName, type) {
    const { wb, limited } = readWorkbook(XLSX, data, type);
    const skipped = [];
    const sheets = wb.SheetNames.map((name) => {
     try {
      const ws = wb.Sheets[name];
      const sheet = { name, rows: {}, firstRow: 1, lastRow: 0, firstCol: 0, lastCol: -1, headerRow: null, headers: [] };
      if (!ws['!ref']) return sheet;
      // 実際に値が入っているセルだけを調べる。ファイルが宣言する範囲（!ref）は
      // 「A1:XFD1048576」のように巨大なことがあり、全マスを回ると固まるため
      let fr = Infinity, lr = 0, fc = Infinity, lc = -1;
      eachCell(XLSX, ws, (r, c, cell) => {
        const v = cellValue(cell);
        if (v == null) return;
        (sheet.rows[r + 1] ||= [])[c] = v;
        fr = Math.min(fr, r + 1); lr = Math.max(lr, r + 1); fc = Math.min(fc, c); lc = Math.max(lc, c);
      });
      if (!lr) return sheet;
      Object.assign(sheet, { firstRow: fr, lastRow: lr, firstCol: fc, lastCol: lc });
      // 行の配列を firstCol から lastCol までそろえる
      for (const r of Object.keys(sheet.rows)) {
        const row = sheet.rows[r];
        sheet.rows[r] = Array.from({ length: lc + 1 }, (_, c) => (row[c] === undefined ? null : row[c]));
      }
      sheet.headerRow = guessHeader(sheet);
      const seen = new Map();
      for (let c = fc; c <= lc; c++) {
        let h = sheet.headerRow ? sheet.rows[sheet.headerRow][c] : null;
        h = h == null ? colName(c) : String(h).trim();
        const n = (seen.get(h) || 0) + 1;
        seen.set(h, n);
        sheet.headers[c] = n > 1 ? `${h}(${n})` : h;
      }
      return sheet;
     } catch (e) {
      // 1つのシートで失敗しても、ほかのシートは読み込む
      console.warn(`シート「${name}」を読めませんでした`, e);
      skipped.push(`${name}（${e.message}）`);
      return null;
     }
    }).filter((s) => s && s.lastRow > 0);
    return { fileName, importedAt: new Date().toISOString(), sheets, skipped, limited };
  }

  async function importFile(file) {
    const XLSX = await loadXlsx();
    const bytes = new Uint8Array(await file.arrayBuffer());
    let book;
    if (/\.(csv|tsv|txt)$/i.test(file.name)) {
      // CSV は文字コードを判定してから読む（Excel で保存した CSV は Shift_JIS のことが多い）
      let text;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { text = new TextDecoder('shift_jis').decode(bytes); }
      book = parse(XLSX, text.replace(/^\uFEFF/, ''), file.name, 'string');
    } else {
      book = parse(XLSX, bytes, file.name, 'array');
    }
    if (!book.sheets.length) throw new Error(`${file.name}: 読み取れるシートがありませんでした`);
    // CSV はシート名が「Sheet1」になるので、ファイル名をシート名にする
    if (/\.(csv|tsv|txt)$/i.test(file.name) && book.sheets.length === 1) book.sheets[0].name = file.name.replace(/\.[^.]+$/, '');
    // 同じ名前のファイルは置き換える（更新した .xlsx を読み込み直したとき）
    books = [...books.filter((b) => b.fileName !== file.name), book];
    sheetCache = null;
    return book;
  }

  // ---------- ツールの中身 ----------
  function findSheet(name) {
    if (!hasData()) throw new Error('ファイルがまだ読み込まれていません');
    const n = String(name || '').trim();
    const list = allSheets();
    const squash = (t) => t.replace(/\s/g, '');
    const sameName = list.filter((x) => x.name === n && x.label !== n);
    if (!list.some((x) => x.label === n) && sameName.length > 1) {
      throw new Error(`「${n}」という名前のシートが複数のファイルにあります。どれかを指定してください: ${sameName.map((x) => x.label).join('、')}`);
    }
    const s = list.find((x) => x.label === n)
      || list.find((x) => x.name === n)
      || list.find((x) => squash(x.label) === squash(n) || squash(x.name) === squash(n))
      || list.find((x) => n && (x.label.includes(n) || n.includes(x.name)));
    if (!s) throw new Error(`シート「${n}」は見つかりません。あるシート: ${list.map((x) => x.label).join('、')}`);
    return s;
  }

  function findColumn(sheet, col) {
    const c = String(col ?? '').trim();
    for (let i = sheet.firstCol; i <= sheet.lastCol; i++) if (sheet.headers[i] === c) return i;
    for (let i = sheet.firstCol; i <= sheet.lastCol; i++) if (sheet.headers[i]?.includes(c) && c) return i;
    if (/^[A-Z]{1,2}$/i.test(c)) return colIndex(c);
    throw new Error(`シート「${sheet.name}」に列「${c}」はありません。列: ${sheet.headers.filter(Boolean).join('、')}`);
  }

  const clip = (v) => (typeof v === 'string' && v.length > MAX_TEXT ? v.slice(0, MAX_TEXT) + '…' : v);

  function rowObject(sheet, r) {
    const row = sheet.rows[r];
    const o = { 行: r };
    if (!row) return o;
    for (let c = sheet.firstCol; c <= sheet.lastCol; c++) if (row[c] != null) o[sheet.headers[c]] = clip(row[c]);
    return o;
  }

  function dataRows(sheet) {
    const start = (sheet.headerRow ?? sheet.firstRow - 1) + 1;
    const out = [];
    for (let r = start; r <= sheet.lastRow; r++) if (sheet.rows[r]) out.push(r);
    return out;
  }

  const isTotalRow = (sheet, r) => (sheet.rows[r] || []).some((v) => typeof v === 'string' && /^(合計|総計|小計|計)$|^合計/.test(v.trim()));

  function listSheets() {
    if (!hasData()) throw new Error('ファイルがまだ読み込まれていません');
    return {
      ファイル: books.map((b) => ({ 名前: b.fileName, 読み込み日時: b.importedAt })),
      シート: allSheets().map((s) => ({
        名前: s.label,
        ファイル: s.file,
        行数: dataRows(s).length,
        見出し行: s.headerRow,
        列: s.headers.filter(Boolean),
      })),
    };
  }

  function readSheet({ sheet: name, from_row, to_row }) {
    const s = findSheet(name);
    const rows = dataRows(s);
    const from = Number(from_row) || rows[0] || s.firstRow;
    const to = Math.min(Number(to_row) || Infinity, s.lastRow);
    const picked = rows.filter((r) => r >= from && r <= to);
    const shown = picked.slice(0, MAX_ROWS);
    const res = { シート: s.label, 列: s.headers.filter(Boolean), 行: shown.map((r) => rowObject(s, r)) };
    if (s.headerRow && s.headerRow > s.firstRow && from <= s.headerRow) {
      res.見出しより上 = [];
      for (let r = s.firstRow; r < s.headerRow; r++) if (s.rows[r]) res.見出しより上.push(rowObject(s, r));
    }
    if (picked.length > shown.length) res.続き = `残り${picked.length - shown.length}行あります。from_row=${picked[shown.length]} で続きを読めます`;
    return res;
  }

  function search({ text }) {
    if (!hasData()) throw new Error('ファイルがまだ読み込まれていません');
    const words = String(text || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) throw new Error('検索する言葉を指定してください');
    const hits = [];
    let total = 0;
    for (const s of allSheets()) {
      for (const r of Object.keys(s.rows).map(Number)) {
        const line = s.rows[r].filter((v) => v != null).join(' ').toLowerCase();
        if (words.every((w) => line.includes(w))) {
          total++;
          if (hits.length < MAX_HITS) hits.push({ シート: s.label, ...rowObject(s, r) });
        }
      }
    }
    return { 件数: total, 結果: hits, ...(total > hits.length ? { 注意: `多いので最初の${hits.length}件だけ表示しています` } : {}) };
  }

  function aggregate({ sheet: name, column, op = 'sum', group_by, filter_column, filter_contains, include_total_rows }) {
    const s = findSheet(name);
    const ops = ['sum', 'count', 'average', 'min', 'max'];
    if (!ops.includes(op)) throw new Error(`op は ${ops.join(' / ')} のどれかにしてください`);
    const vc = op === 'count' && (column == null || column === '') ? null : findColumn(s, column);
    const gc = group_by ? findColumn(s, group_by) : null;
    const fc = filter_column ? findColumn(s, filter_column) : null;
    const groups = new Map();
    let skippedText = 0;
    for (const r of dataRows(s)) {
      if (!include_total_rows && isTotalRow(s, r)) continue;
      const row = s.rows[r];
      if (fc != null && !String(row[fc] ?? '').includes(String(filter_contains ?? ''))) continue;
      const key = gc == null ? '全体' : String(row[gc] ?? '（空欄）');
      const g = groups.get(key) || { values: [], rows: 0 };
      g.rows++;
      if (vc != null) {
        const v = row[vc];
        if (typeof v === 'number') g.values.push(v);
        else if (v != null) skippedText++;
      }
      groups.set(key, g);
    }
    const calc = (g) => {
      const vs = g.values;
      if (op === 'count') return vc == null ? g.rows : vs.length;
      if (!vs.length) return null;
      if (op === 'sum') return Math.round(vs.reduce((a, b) => a + b, 0) * 100) / 100;
      if (op === 'average') return Math.round((vs.reduce((a, b) => a + b, 0) / vs.length) * 100) / 100;
      return op === 'min' ? Math.min(...vs) : Math.max(...vs);
    };
    const result = [...groups].map(([k, g]) => ({ グループ: k, 値: calc(g), 対象の行数: g.rows }));
    return {
      シート: s.label,
      列: vc == null ? '（行数）' : s.headers[vc],
      計算: op,
      ...(gc != null ? { グループ分け: s.headers[gc] } : {}),
      ...(fc != null ? { 条件: `${s.headers[fc]} に「${filter_contains}」を含む` } : {}),
      結果: gc == null ? result[0] ?? { 値: null, 対象の行数: 0 } : result,
      ...(skippedText ? { 注意: `数字ではないセルが${skippedText}個あったので計算から外しました` } : {}),
      ...(!include_total_rows ? { メモ: '「合計」などの集計行は除いています' } : {}),
    };
  }

  // ---------- LLMに渡すツール定義 ----------
  const tools = [
    {
      name: 'list_sheets',
      description: '読み込まれているファイルとシートの一覧、各シートの列名・行数を返す。どのシートを見ればよいか分からないときに使う。',
      parameters: { type: 'object', properties: {} },
      run: listSheets,
    },
    {
      name: 'read_sheet',
      description: `シートの行を読む。一度に最大${MAX_ROWS}行。各行の「行」は元のシートの行番号。続きがあるときは from_row を指定する。`,
      parameters: {
        type: 'object',
        properties: {
          sheet: { type: 'string', description: 'シート名' },
          from_row: { type: 'integer', description: '読み始める行番号（省略可）' },
          to_row: { type: 'integer', description: '読み終える行番号（省略可）' },
        },
        required: ['sheet'],
      },
      run: readSheet,
    },
    {
      name: 'search',
      description: '全ファイルの全シートから言葉を含む行を探す。作品名・イベント名・備品名などで探すときに使う。スペース区切りで複数語（すべて含む行）。',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', description: '探す言葉' } },
        required: ['text'],
      },
      run: search,
    },
    {
      name: 'aggregate',
      description: 'シートの列を正確に集計する（合計・件数・平均・最小・最大）。お金や部数などの数字を答えるときは、自分で足し算せず必ずこれを使う。group_by で列ごとに分けて集計、filter_column と filter_contains で行を絞れる。「合計」行は自動で除く。',
      parameters: {
        type: 'object',
        properties: {
          sheet: { type: 'string', description: 'シート名' },
          column: { type: 'string', description: '集計する列の名前（列記号 A, B… でも可）。op が count なら省略可' },
          op: { type: 'string', enum: ['sum', 'count', 'average', 'min', 'max'], description: '計算の種類' },
          group_by: { type: 'string', description: 'グループ分けする列の名前（省略可）' },
          filter_column: { type: 'string', description: '絞り込みに使う列の名前（省略可）' },
          filter_contains: { type: 'string', description: 'filter_column にこの文字を含む行だけを対象にする' },
        },
        required: ['sheet', 'op'],
      },
      run: aggregate,
    },
  ];

  function summary() {
    if (!hasData()) return null;
    return books.map((b) => `【ファイル: ${b.fileName}】\n` + allSheets().filter((s) => s.file === b.fileName)
      .map((s) => `- ${s.label}（${dataRows(s).length}行）列: ${s.headers.filter(Boolean).slice(0, 25).join(', ')}`).join('\n')).join('\n');
  }

  return {
    importFile,
    tools,
    summary,
    hasData,
    removeFile(fileName) { books = books.filter((b) => b.fileName !== fileName); sheetCache = null; },
    get books() { return books; },
    set books(list) { books = list || []; sheetCache = null; },
  };
})();
