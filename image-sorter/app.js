'use strict';
// 画像仕分け — CLIP（transformers.js）でブラウザ内だけで画像を分類するミニアプリ

const TF_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';
const MODEL_ID = 'Xenova/clip-vit-base-patch32';
const MOCK = new URLSearchParams(location.search).has('mock'); // 開発用: AIの代わりに色ヒストグラムで動かす
const MODEL_KEY = MOCK ? 'mock' : MODEL_ID;
const IMAGE_EXT = /\.(jpe?g|png|webp|gif|bmp|avif|psd|psb|clip|ai)$/i;
const UNSORTED = '未分類';
const PAGE = 200;
const TEMPLATES = ['{}', 'an image of {}', 'an artwork of {}'];
const DEFAULT_LABELS = [
  'イラスト = a digital illustration',
  '写真 = a photograph',
  'ラフ・スケッチ = a rough pencil sketch',
  'キャラクター = a character illustration of a person',
  '背景・風景 = a background art of a landscape',
  'ドット絵 = pixel art',
  '3DCG = a 3D render',
].join('\n');

const $ = (id) => document.getElementById(id);
// 画面の更新のために一息つく。setTimeout は裏のタブで大きく遅らされるので MessageChannel を使う
const tickChannel = new MessageChannel();
const tickQueue = [];
tickChannel.port1.onmessage = () => tickQueue.shift()?.();
const tick = () => new Promise((r) => { tickQueue.push(r); tickChannel.port2.postMessage(0); });

// ---------- 保存（IndexedDB） ----------
const DB = {
  db: null,
  open() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('image-sorter', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('images', { keyPath: 'id' });
      req.onsuccess = () => { this.db = req.result; resolve(); };
      req.onerror = () => reject(req.error);
    });
  },
  run(mode, fn) {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction('images', mode);
      const req = fn(tx.objectStore('images'));
      tx.oncomplete = () => resolve(req ? req.result : undefined);
      tx.onerror = () => reject(tx.error);
    });
  },
  getAll() { return this.run('readonly', (s) => s.getAll()); },
  putMany(recs) { return this.run('readwrite', (s) => { recs.forEach((r) => s.put(r)); }); },
  clear() { return this.run('readwrite', (s) => s.clear()); },
};

// ---------- 状態 ----------
const S = {
  items: [],          // {id, path, name, emb, thumb, thumbUrl, manualLabel, autoLabel, label, score, scores, cluster}
  files: new Map(),   // id -> File（今回選んだフォルダの分だけ）
  labels: [],         // {name, prompt, emb}
  tab: 'labels',
  groups: [],         // 今表示しているグループ {title, items, scoreOf}
  clusters: null,
  busy: false,
};

// ---------- 表示まわりの小物 ----------
function setStatus(text, ok = false) {
  $('status').textContent = text;
  $('status').classList.toggle('ok', ok);
}
function showProgress(text, ratio) {
  $('progressBox').hidden = false;
  $('progressText').textContent = text;
  $('progressBar').value = ratio;
}
function hideProgress() { $('progressBox').hidden = true; }
function notice(text) {
  $('notice').hidden = !text;
  $('notice').textContent = text || '';
}
function setBusy(b) {
  S.busy = b;
  document.querySelectorAll('button, #folderInput').forEach((el) => {
    if (!el.closest('dialog')) el.disabled = b;
  });
  document.querySelector('label.btn').style.opacity = b ? 0.5 : '';
}
function updateCount() {
  const live = S.items.filter((it) => S.files.has(it.id)).length;
  $('count').textContent = S.items.length
    ? `${S.items.length}枚` + (live < S.items.length ? `（前回の保存分を表示中）` : '')
    : '';
}

// ---------- ベクトル計算 ----------
function normalize(v) {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  s = Math.sqrt(s) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= s;
  return v;
}
function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}
function softmax(xs) {
  const m = Math.max(...xs);
  const e = xs.map((x) => Math.exp(x - m));
  const sum = e.reduce((a, b) => a + b, 0);
  return e.map((x) => x / sum);
}
function splitRows(tensor) {
  const [n, d] = tensor.dims;
  const out = [];
  for (let i = 0; i < n; i++) out.push(normalize(Float32Array.from(tensor.data.subarray(i * d, (i + 1) * d))));
  return out;
}

// ---------- AIモデル ----------
const AI = { tf: null, device: null, processor: null, vision: null, tokenizer: null, text: null, loading: null };

function loadModels() {
  if (AI.loading) return AI.loading;
  AI.loading = (async () => {
    if (MOCK) { AI.device = 'mock'; setStatus('テスト用モード（AIなし）', true); return; }
    setStatus('AIを準備中…');
    AI.tf = await import(TF_URL);
    let device = 'wasm';
    try { if (navigator.gpu && (await navigator.gpu.requestAdapter())) device = 'webgpu'; } catch { /* CPUで動かす */ }
    AI.device = device;

    const files = new Map();
    const progress_callback = (p) => {
      if (p.status !== 'progress' || !p.total) return;
      files.set(p.file, p);
      let loaded = 0, total = 0;
      files.forEach((f) => { loaded += f.loaded; total += f.total; });
      showProgress(`AIモデルをダウンロード中… ${(loaded / 1e6).toFixed(0)} / ${(total / 1e6).toFixed(0)} MB（初回のみ）`, loaded / total);
    };
    const opts = { device, dtype: device === 'webgpu' ? 'fp32' : 'q8', progress_callback };
    [AI.processor, AI.vision, AI.tokenizer, AI.text] = await Promise.all([
      AI.tf.AutoProcessor.from_pretrained(MODEL_ID),
      AI.tf.CLIPVisionModelWithProjection.from_pretrained(MODEL_ID, opts),
      AI.tf.AutoTokenizer.from_pretrained(MODEL_ID),
      AI.tf.CLIPTextModelWithProjection.from_pretrained(MODEL_ID, opts),
    ]);
    hideProgress();
    setStatus(`AI準備完了（${device === 'webgpu' ? 'GPU / WebGPU' : 'CPU'}）`, true);
  })();
  AI.loading.catch(() => { AI.loading = null; setStatus('AIの読み込みに失敗'); hideProgress(); });
  return AI.loading;
}

async function embedImages(canvases) {
  if (MOCK) return canvases.map(mockImageEmbed);
  const images = canvases.map((c) => AI.tf.RawImage.fromCanvas(c).rgb());
  const inputs = await AI.processor(images);
  const { image_embeds } = await AI.vision(inputs);
  return splitRows(image_embeds);
}

async function embedTexts(texts) {
  if (MOCK) return texts.map(mockTextEmbed);
  const inputs = AI.tokenizer(texts, { padding: true, truncation: true });
  const { text_embeds } = await AI.text(inputs);
  return splitRows(text_embeds);
}

// 開発用の代用品（?mock をURLにつけたときだけ使う）
function mockImageEmbed(canvas) {
  const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
  const v = new Float32Array(64);
  for (let i = 0; i < data.length; i += 4) v[(data[i] >> 6) * 16 + (data[i + 1] >> 6) * 4 + (data[i + 2] >> 6)]++;
  return normalize(v);
}
function mockTextEmbed(text) {
  const v = new Float32Array(64);
  for (let i = 0; i < text.length; i++) v[(text.charCodeAt(i) * 31 + i) % 64] += 1;
  return normalize(v);
}

// ---------- 画像の読み込み ----------
async function prepare(file) {
  const bmp = await Decoders.decode(file); // PSD / CLIP / AI は decoders.js で中の画像を取り出す
  const { width: w, height: h } = bmp;

  // AI用: 224px の正方形に余白つきで収める（端が切れないように）
  const m = document.createElement('canvas');
  m.width = m.height = 224;
  const mc = m.getContext('2d', { willReadFrequently: true });
  mc.fillStyle = '#ffffff';
  mc.fillRect(0, 0, 224, 224);
  const s = 224 / Math.max(w, h);
  mc.drawImage(bmp, (224 - w * s) / 2, (224 - h * s) / 2, w * s, h * s);

  // サムネイル: 長辺256px
  const ts = Math.min(1, 256 / Math.max(w, h));
  const t = document.createElement('canvas');
  t.width = Math.max(1, Math.round(w * ts));
  t.height = Math.max(1, Math.round(h * ts));
  const tc = t.getContext('2d');
  tc.fillStyle = '#ffffff';
  tc.fillRect(0, 0, t.width, t.height);
  tc.drawImage(bmp, 0, 0, t.width, t.height);
  bmp.close?.();
  const thumb = await new Promise((r) => t.toBlob(r, 'image/jpeg', 0.85));
  return { canvas: m, thumb };
}

function toItem(rec) {
  return { ...rec, thumbUrl: URL.createObjectURL(rec.thumb), label: UNSORTED, autoLabel: UNSORTED, score: 0, scores: [], cluster: null };
}
function toRecord(it) {
  return { id: it.id, path: it.path, name: it.name, model: MODEL_KEY, emb: it.emb, thumb: it.thumb, manualLabel: it.manualLabel };
}
function replaceItems(items) {
  S.items.forEach((it) => URL.revokeObjectURL(it.thumbUrl));
  S.items = items.sort((a, b) => a.path.localeCompare(b.path, 'ja'));
  S.clusters = null;
  updateCount();
}

async function onFolder(fileList) {
  const files = [...fileList].filter((f) => IMAGE_EXT.test(f.name));
  if (!files.length) { notice('このフォルダには対応するファイル（jpg / png / webp / gif / bmp / avif / psd / psb / clip / ai）がありませんでした。'); return; }
  notice('');
  setBusy(true);
  try {
    await loadModels();
    const cached = new Map((await DB.getAll()).map((r) => [r.id, r]));
    const items = [];
    const todo = [];
    S.files = new Map();
    for (const f of files) {
      const path = f.webkitRelativePath || f.name;
      const id = `${path}|${f.size}|${f.lastModified}`;
      S.files.set(id, f);
      const rec = cached.get(id);
      if (rec && rec.model === MODEL_KEY) items.push(toItem(rec));
      else todo.push({ id, path, file: f });
    }

    const batch = AI.device === 'webgpu' ? 16 : 4;
    const failed = [];
    const t0 = performance.now();
    for (let i = 0; i < todo.length; i += batch) {
      const chunk = todo.slice(i, i + batch);
      const prepared = [];
      for (const job of chunk) {
        try {
          prepared.push({ job, ...(await prepare(job.file)) });
        } catch (e) {
          console.warn(job.path, e);
          // ブラウザが出す英語のエラー（壊れた画像など）は日本語にする
          const reason = /[ぁ-んァ-ン一-龥]/.test(e.message || '') ? e.message : '画像として読めませんでした';
          failed.push(`${job.path}（${reason}）`);
        }
      }
      if (prepared.length) {
        const embs = await embedImages(prepared.map((p) => p.canvas));
        const recs = prepared.map((p, j) => ({ id: p.job.id, path: p.job.path, name: p.job.file.name, model: MODEL_KEY, emb: embs[j], thumb: p.thumb }));
        await DB.putMany(recs);
        recs.forEach((r) => items.push(toItem(r)));
      }
      const done = Math.min(i + batch, todo.length);
      const sec = (performance.now() - t0) / 1000;
      const left = Math.round((sec / done) * (todo.length - done));
      showProgress(`画像を解析中… ${done} / ${todo.length}（新規分）　残り約${left}秒`, done / todo.length);
      await tick();
    }
    hideProgress();
    replaceItems(items);
    if (failed.length) notice(`${failed.length}件は読み込めなかったため飛ばしました: ${failed.slice(0, 5).join(' / ')}${failed.length > 5 ? ' ほか' : ''}`);
    await refreshTab();
  } catch (e) {
    console.error(e);
    notice(`エラー: ${e.message || e}`);
  } finally {
    hideProgress();
    setBusy(false);
  }
}

// ---------- ラベル分類 ----------
function parseLabels(text) {
  const seen = new Set();
  return text.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const i = l.indexOf('=');
    const name = (i >= 0 ? l.slice(0, i) : l).trim();
    const prompt = (i >= 0 ? l.slice(i + 1) : l).trim() || name;
    return { name, prompt };
  }).filter((l) => l.name && l.name !== UNSORTED && !seen.has(l.name) && seen.add(l.name));
}

async function classify() {
  const labels = parseLabels($('labelsText').value);
  localStorage.setItem('image-sorter.labels', $('labelsText').value);
  if (labels.length < 2) { notice('ラベルを2つ以上書いてください。'); return; }
  if (!S.items.length) return;
  if (labels.some((l) => /[^\x00-\x7F]/.test(l.prompt))) {
    notice('ヒント: 「表示名 = 英語の説明」の形にすると精度が上がります（このAIは英語が得意です）。');
  }
  await loadModels();
  const texts = labels.flatMap((l) => TEMPLATES.map((t) => t.replace('{}', l.prompt)));
  const embs = await embedTexts(texts);
  S.labels = labels.map((l, i) => {
    const v = new Float32Array(embs[0].length);
    for (let j = 0; j < TEMPLATES.length; j++) embs[i * TEMPLATES.length + j].forEach((x, k) => { v[k] += x; });
    return { ...l, emb: normalize(v) };
  });
  applyClassification();
  renderLabels();
}

function applyClassification() {
  const th = Number($('threshold').value) / 100;
  for (const it of S.items) {
    if (!S.labels.length) { it.label = it.manualLabel || UNSORTED; continue; }
    it.scores = softmax(S.labels.map((l) => dot(it.emb, l.emb) * 100));
    let best = 0;
    it.scores.forEach((p, i) => { if (p > it.scores[best]) best = i; });
    it.score = it.scores[best];
    it.autoLabel = it.score >= th ? S.labels[best].name : UNSORTED;
    it.label = it.manualLabel || it.autoLabel;
  }
}

function renderLabels() {
  const names = [...S.labels.map((l) => l.name)];
  S.items.forEach((it) => { if (it.manualLabel && !names.includes(it.manualLabel)) names.push(it.manualLabel); });
  names.push(UNSORTED);
  S.groups = names.map((name) => ({
    title: name,
    items: S.items.filter((it) => it.label === name).sort((a, b) => b.score - a.score),
    scoreOf: (it) => (it.manualLabel ? null : it.score),
  })).filter((g) => g.items.length);
  renderGroups();
}

// ---------- 自動グループ（k-means） ----------
function kmeans(vecs, k, iters = 25) {
  const n = vecs.length;
  k = Math.min(k, n);
  // k-means++ で初期値を選ぶ
  const cents = [Float32Array.from(vecs[Math.floor(Math.random() * n)])];
  const dist = new Float32Array(n).fill(Infinity);
  while (cents.length < k) {
    const c = cents[cents.length - 1];
    let sum = 0;
    for (let i = 0; i < n; i++) { dist[i] = Math.min(dist[i], Math.max(0, 1 - dot(vecs[i], c))); sum += dist[i]; }
    let r = Math.random() * sum, pick = n - 1;
    for (let i = 0; i < n; i++) { r -= dist[i]; if (r <= 0) { pick = i; break; } }
    cents.push(Float32Array.from(vecs[pick]));
  }
  const assign = new Int32Array(n).fill(-1);
  for (let it = 0; it < iters; it++) {
    let changed = 0;
    for (let i = 0; i < n; i++) {
      let best = 0, bs = -Infinity;
      for (let c = 0; c < k; c++) { const s = dot(vecs[i], cents[c]); if (s > bs) { bs = s; best = c; } }
      if (assign[i] !== best) { assign[i] = best; changed++; }
    }
    if (!changed) break;
    const sums = cents.map(() => new Float32Array(vecs[0].length));
    for (let i = 0; i < n; i++) { const s = sums[assign[i]]; vecs[i].forEach((x, j) => { s[j] += x; }); }
    sums.forEach((s, c) => { if (s.some((x) => x !== 0)) cents[c] = normalize(s); });
  }
  return { assign, cents };
}

async function cluster() {
  if (!S.items.length) return;
  const k = Math.max(2, Math.min(100, Number($('kInput').value) || 8));
  showProgress('グループ分け中…', 0.5);
  await tick();
  const { assign, cents } = kmeans(S.items.map((it) => it.emb), k);
  S.items.forEach((it, i) => { it.cluster = assign[i]; it.clusterName = null; it.clusterScore = dot(it.emb, cents[assign[i]]); });
  S.clusters = cents;
  hideProgress();
  renderClusters();
}

function renderClusters() {
  if (!S.clusters) { S.groups = []; renderGroups(); return; }
  const groups = S.clusters.map((c, i) => ({
    items: S.items.filter((it) => it.cluster === i).sort((a, b) => b.clusterScore - a.clusterScore),
    scoreOf: null,
  })).filter((g) => g.items.length).sort((a, b) => b.items.length - a.items.length);
  groups.forEach((g, i) => {
    g.title = `グループ${String(i + 1).padStart(2, '0')}`;
    g.items.forEach((it) => { it.clusterName = g.title; });
  });
  S.groups = groups;
  renderGroups();
}

// ---------- 検索 ----------
function showSimilar(title, vec) {
  const scored = S.items.map((it) => ({ it, s: dot(it.emb, vec) })).sort((a, b) => b.s - a.s).slice(0, 300);
  const scoreMap = new Map(scored.map((x) => [x.it, x.s]));
  S.groups = [{ title, items: scored.map((x) => x.it), scoreOf: (it) => scoreMap.get(it) }];
  renderGroups(true);
}

async function search(q) {
  if (!q || !S.items.length) return;
  await loadModels();
  const [vec] = await embedTexts([q]);
  showSimilar(`「${q}」の検索結果`, vec);
}

// ---------- 一覧の描画 ----------
function tile(it, scoreOf) {
  const b = document.createElement('button');
  b.className = 'tile';
  b.title = it.path;
  const img = document.createElement('img');
  img.loading = 'lazy';
  img.src = it.thumbUrl;
  img.alt = it.name;
  b.append(img);
  const s = scoreOf ? scoreOf(it) : null;
  if (s != null) {
    const sp = document.createElement('span');
    sp.className = 'score';
    sp.textContent = s <= 1 && S.tab !== 'search' ? `${Math.round(s * 100)}%` : s.toFixed(2);
    b.append(sp);
  }
  if (it.manualLabel) {
    const m = document.createElement('span');
    m.className = 'manual';
    m.textContent = '✋';
    m.title = '手動で指定したラベル';
    b.append(m);
  }
  b.onclick = () => openDetail(it);
  return b;
}

function renderGroups(flat = false) {
  const root = $('results');
  root.replaceChildren();
  if (!S.items.length) {
    root.innerHTML = '<div class="empty"><p>「📁 フォルダを選ぶ」で画像フォルダを選んでください。</p></div>';
    return;
  }
  if (!S.groups.length) {
    root.innerHTML = '<div class="empty muted"><p>上のボタンで実行すると、ここに結果が出ます。</p></div>';
    return;
  }
  for (const g of S.groups) {
    const det = document.createElement('details');
    det.className = 'group';
    det.open = true;
    const sum = document.createElement('summary');
    sum.textContent = g.title;
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = `${g.items.length}枚`;
    sum.append(badge);
    const grid = document.createElement('div');
    grid.className = 'grid';
    det.append(sum, grid);
    let shown = 0;
    const more = document.createElement('button');
    more.className = 'btn more';
    const showMore = () => {
      g.items.slice(shown, shown + PAGE).forEach((it) => grid.append(tile(it, g.scoreOf)));
      shown = Math.min(shown + PAGE, g.items.length);
      more.textContent = `さらに表示（残り${g.items.length - shown}枚）`;
      more.hidden = shown >= g.items.length;
    };
    more.onclick = showMore;
    showMore();
    det.append(more);
    root.append(det);
  }
  if (flat) root.scrollIntoView({ block: 'start' });
}

async function refreshTab() {
  if (S.tab === 'labels') await classify();
  else if (S.tab === 'cluster') { if (S.clusters) renderClusters(); else await cluster(); }
  else { S.groups = []; renderGroups(); }
}

// ---------- 詳細ダイアログ ----------
let detailItem = null;
let detailUrl = null;
function openDetail(it) {
  detailItem = it;
  if (detailUrl) URL.revokeObjectURL(detailUrl);
  const file = S.files.get(it.id);
  const special = file && Decoders.handles(file.name);
  detailUrl = file && !special ? URL.createObjectURL(file) : null;
  $('detailImg').src = detailUrl || it.thumbUrl;
  if (special) showLargePreview(it, file);
  $('detailName').textContent = it.name;
  $('detailPath').textContent = it.path + (file ? '' : '（サムネイルのみ。元画像を見るにはフォルダを選び直してください）');

  const sel = $('detailLabel');
  sel.replaceChildren();
  const add = (value, text) => { const o = document.createElement('option'); o.value = value; o.textContent = text; sel.append(o); };
  add('', `自動（${it.autoLabel}）`);
  const names = new Set([...S.labels.map((l) => l.name), UNSORTED]);
  if (it.manualLabel) names.add(it.manualLabel);
  names.forEach((n) => add(n, n));
  sel.value = it.manualLabel || '';

  $('detailScores').textContent = S.labels.length && it.scores.length
    ? 'AIの判定: ' + S.labels.map((l, i) => ({ n: l.name, p: it.scores[i] })).sort((a, b) => b.p - a.p).slice(0, 3)
      .map((x) => `${x.n} ${Math.round(x.p * 100)}%`).join(' / ')
    : '';
  $('detail').showModal();
}

// PSD / CLIP / AI はブラウザでそのまま表示できないので、取り出した画像を大きめに表示する
async function showLargePreview(it, file) {
  try {
    const src = await Decoders.decode(file);
    const c = document.createElement('canvas');
    c.width = src.width;
    c.height = src.height;
    c.getContext('2d').drawImage(src, 0, 0);
    src.close?.();
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    if (detailItem !== it || !$('detail').open) return;
    if (detailUrl) URL.revokeObjectURL(detailUrl);
    detailUrl = URL.createObjectURL(blob);
    $('detailImg').src = detailUrl;
  } catch { /* サムネイルのまま */ }
}

// ---------- 書き出し ----------
function rows() {
  return S.items.map((it) => ({
    path: it.path,
    label: it.label,
    manual: !!it.manualLabel,
    confidence: it.manualLabel ? null : Number(it.score.toFixed(4)),
    group: it.clusterName || null,
  }));
}
function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function exportCsv() {
  const esc = (v) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const lines = [['path', 'label', 'manual', 'confidence', 'group'].join(',')]
    .concat(rows().map((r) => [r.path, r.label, r.manual, r.confidence, r.group].map(esc).join(',')));
  download('image-labels.csv', '﻿' + lines.join('\r\n'), 'text/csv'); // BOM付き（Excelで文字化けしない）
}
function exportJson() {
  download('image-labels.json', JSON.stringify(rows(), null, 2), 'application/json');
}

function safeName(s) {
  return s.replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '_').trim() || '_';
}
async function copyToFolders() {
  if (!window.showDirectoryPicker) { notice('この機能は Chrome / Edge でのみ使えます。'); return; }
  if (!S.groups.length) { notice('先に「分類する」か「グループ化」を実行してください。'); return; }
  const missing = S.groups.reduce((n, g) => n + g.items.filter((it) => !S.files.has(it.id)).length, 0);
  if (missing) { notice(`${missing}枚は元画像が手元にありません。「📁 フォルダを選ぶ」で同じフォルダを選び直してからコピーしてください。`); return; }
  let root;
  try { root = await window.showDirectoryPicker({ mode: 'readwrite' }); } catch { return; }
  const total = S.groups.reduce((n, g) => n + g.items.length, 0);
  setBusy(true);
  let done = 0;
  try {
    for (const g of S.groups) {
      const dir = await root.getDirectoryHandle(safeName(g.title), { create: true });
      const used = new Set();
      for (const it of g.items) {
        let name = safeName(it.name);
        for (let n = 2; used.has(name.toLowerCase()); n++) name = safeName(it.name).replace(/(\.[^.]*)?$/, ` (${n})$1`);
        used.add(name.toLowerCase());
        const fh = await dir.getFileHandle(name, { create: true });
        const w = await fh.createWritable();
        await w.write(S.files.get(it.id));
        await w.close();
        if (++done % 10 === 0 || done === total) { showProgress(`コピー中… ${done} / ${total}`, done / total); await tick(); }
      }
    }
    notice(`${done}枚を「${root.name}」にフォルダ分けしてコピーしました。`);
  } catch (e) {
    console.error(e);
    notice(`コピー中にエラー: ${e.message || e}`);
  } finally {
    hideProgress();
    setBusy(false);
  }
}

// ---------- イベント ----------
function switchTab(tab) {
  S.tab = tab;
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.panel').forEach((p) => { p.hidden = p.dataset.panel !== tab; });
  if (tab === 'labels') { if (S.labels.length) renderLabels(); else { S.groups = []; renderGroups(); } }
  else if (tab === 'cluster') renderClusters();
  else { S.groups = []; renderGroups(); $('searchInput').focus(); }
}

async function guarded(fn) {
  if (S.busy) return;
  setBusy(true);
  try { await fn(); } catch (e) { console.error(e); notice(`エラー: ${e.message || e}`); } finally { hideProgress(); setBusy(false); }
}

function bind() {
  $('folderInput').addEventListener('change', (e) => { onFolder(e.target.files); e.target.value = ''; });
  $('clearCache').onclick = async () => {
    if (!confirm('保存済みの解析結果とサムネイルをすべて消しますか？（元の画像は消えません）')) return;
    await DB.clear();
    S.files = new Map();
    replaceItems([]);
    S.groups = [];
    renderGroups();
  };
  document.querySelectorAll('.tab').forEach((b) => { b.onclick = () => switchTab(b.dataset.tab); });
  $('classifyBtn').onclick = () => guarded(classify);
  $('threshold').oninput = () => {
    $('thresholdVal').textContent = `${$('threshold').value}%`;
    if (S.labels.length) { applyClassification(); renderLabels(); }
  };
  $('clusterBtn').onclick = () => guarded(cluster);
  $('searchForm').onsubmit = (e) => { e.preventDefault(); guarded(() => search($('searchInput').value.trim())); };
  $('exportCsv').onclick = exportCsv;
  $('exportJson').onclick = exportJson;
  $('copyToFolders').onclick = copyToFolders;

  $('detailLabel').onchange = async () => {
    const it = detailItem;
    it.manualLabel = $('detailLabel').value || undefined;
    it.label = it.manualLabel || it.autoLabel;
    await DB.putMany([toRecord(it)]);
    if (S.tab === 'labels') renderLabels();
    else renderGroups();
  };
  $('detailSimilar').onclick = () => {
    const it = detailItem;
    $('detail').close();
    switchTab('search');
    showSimilar(`「${it.name}」に似た画像`, it.emb);
  };
  $('detail').addEventListener('close', () => {
    if (detailUrl) { URL.revokeObjectURL(detailUrl); detailUrl = null; }
  });
}

async function init() {
  $('labelsText').value = localStorage.getItem('image-sorter.labels') || DEFAULT_LABELS;
  bind();
  if (!('caches' in window) && !MOCK) {
    notice('このブラウザ環境ではAIモデルを保存できないため、開くたびにダウンロードし直します。README の「ローカルサーバーで開く」方法がおすすめです。');
  }
  await DB.open();
  // 前回解析した画像をそのまま表示する（AIを読み込まずに見られる）
  const recs = (await DB.getAll()).filter((r) => r.model === MODEL_KEY);
  if (recs.length) {
    replaceItems(recs.map(toItem));
    S.groups = [];
    renderGroups();
    $('results').querySelector('.empty p').textContent =
      `前回解析した ${recs.length}枚 が保存されています。「分類する」を押すと表示します。`;
  }
}

init().catch((e) => { console.error(e); notice(`起動エラー: ${e.message || e}`); });
