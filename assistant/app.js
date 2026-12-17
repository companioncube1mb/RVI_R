'use strict';
// 同人アシスタント — ローカルLLM（Ollama / LM Studio / llama.cpp）に、スプレッドシートを読むツールを渡して会話する

const $ = (id) => document.getElementById(id);
const MAX_ROUNDS = 8; // 1つの質問でツールを呼べる回数の上限
const SUGGESTIONS = [
  '本ごとの累計の収支を、多い順に教えて',
  'イベント参加費の合計と、そのうち推定の分は？',
  'FANBOXとFantiaの売上を比べて',
  '次のイベントの前にやることは？',
  '在庫（一次）で、なくなりそうな本は？',
  '使っていない備品はある？',
];

// ---------- 設定 ----------
// 家族のPCなど、別のPCから http://（このPCのIP）:8000/ で開かれたときは、
// LLMも同じPC（ページを配っているPC）にあるとみなす
const PAGE_HOST = ['localhost', '127.0.0.1', '[::1]', ''].includes(location.hostname) ? 'localhost' : location.hostname;
const hostUrl = (url) => url.replace('//localhost', `//${PAGE_HOST}`);

const settings = {
  provider: localStorage.getItem('assistant.provider') || 'ollama',
  url: localStorage.getItem('assistant.url') || hostUrl('http://localhost:11434'),
  model: localStorage.getItem('assistant.model') || '',
  numCtx: Number(localStorage.getItem('assistant.numCtx')) || 16384,
  showTools: localStorage.getItem('assistant.showTools') === '1',
  // 考える過程（qwen3 などの thinking）。オフの方がずっと速い
  think: localStorage.getItem('assistant.think') === '1',
  // 返事の読み上げ。はじめからオン（オフにしたらそれを覚えておく）
  speak: localStorage.getItem('assistant.speak') !== '0',
  voice: localStorage.getItem('assistant.voice') || '',
  rate: Number(localStorage.getItem('assistant.rate')) || 1.1,
};
function saveSettings() {
  localStorage.setItem('assistant.provider', settings.provider);
  localStorage.setItem('assistant.url', settings.url);
  localStorage.setItem('assistant.model', settings.model);
  localStorage.setItem('assistant.numCtx', String(settings.numCtx));
  localStorage.setItem('assistant.showTools', settings.showTools ? '1' : '0');
  localStorage.setItem('assistant.think', settings.think ? '1' : '0');
  localStorage.setItem('assistant.speak', settings.speak ? '1' : '0');
  localStorage.setItem('assistant.voice', settings.voice);
  localStorage.setItem('assistant.rate', String(settings.rate));
}

// ---------- 読み込んだ表の保存（IndexedDB） ----------
const Store = {
  open() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('dojin-assistant', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  },
  async get(key) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const req = db.transaction('kv').objectStore('kv').get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  },
  async delete(key) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').delete(key);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  },
  async set(key, value) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(value, key);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  },
};

// ---------- LLM への接続 ----------
const llmConfig = () => ({ provider: settings.provider, url: settings.url, model: settings.model, numCtx: settings.numCtx, think: settings.think });

async function refreshModels() {
  const sel = $('model');
  const label = LLM.preset(settings).label;
  try {
    const models = await LLM.listModels(llmConfig());
    sel.replaceChildren();
    if (!models.length) {
      sel.append(new Option('（モデルがありません）', ''));
      setStatus(`${label}: モデルがありません`, 'ng');
      return;
    }
    for (const m of models) sel.append(new Option(m, m));
    if (!models.includes(settings.model)) settings.model = models[0];
    sel.value = settings.model;
    saveSettings();
    setStatus(`${label} 接続中`, 'ok');
  } catch (e) {
    sel.replaceChildren(new Option('（接続できません）', ''));
    setStatus(`${label} 未接続`, 'ng');
    console.warn(e);
  }
}

// ---------- 会話 ----------
let history = []; // system を除いた会話

// ---------- 会話の履歴（IndexedDB に保存） ----------
// convIndex: [{id, title, updatedAt}]（新しい順）、conv:<id>: その会話の history
const Convs = {
  index: [],
  currentId: null,
  async load() {
    this.index = (await Store.get('convIndex')) || [];
  },
  async save() {
    if (!history.length) return;
    const now = new Date().toISOString();
    if (!this.currentId) this.currentId = `c${Date.now().toString(36)}`;
    const first = history.find((m) => m.role === 'user')?.content || '（無題）';
    const title = first.replace(/\s+/g, ' ').slice(0, 40);
    this.index = [{ id: this.currentId, title, updatedAt: now }, ...this.index.filter((c) => c.id !== this.currentId)];
    await Store.set(`conv:${this.currentId}`, history);
    await Store.set('convIndex', this.index);
    localStorage.setItem('assistant.currentConv', this.currentId);
    renderConvList();
  },
  async open(id) {
    const h = await Store.get(`conv:${id}`);
    if (!h) return;
    this.currentId = id;
    history = h;
    localStorage.setItem('assistant.currentConv', id);
    renderHistory();
    renderConvList();
  },
  startNew() {
    this.currentId = null;
    history = [];
    localStorage.removeItem('assistant.currentConv');
    renderHistory();
    renderConvList();
  },
  async remove(id) {
    await Store.delete(`conv:${id}`);
    this.index = this.index.filter((c) => c.id !== id);
    await Store.set('convIndex', this.index);
    if (this.currentId === id) this.startNew(); else renderConvList();
  },
};
let busy = false;

function systemPrompt() {
  const today = new Date().toLocaleDateString('ja-JP', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' });
  const list = Sheets.summary();
  return [
    'あなたは、同人活動（同人誌・イラスト・グッズの制作と頒布）をしている人のアシスタントです。日本語で、短く分かりやすく答えてください。',
    `今日は${today}です。`,
    'ユーザーの記録（スプレッドシート「同人作業ノート」など）は、読み込まれたファイルにあり、ツールで読めます。',
    '守ること:',
    '- 数字・作品名・日付は、必ずツールで確かめてから答える。記憶や推測で答えない。',
    '- 合計・平均・件数は、自分で計算せず aggregate ツールを使う。',
    '- 答えには、どのシートを見たかを書く。表にすると分かりやすいときは Markdown の表を使う。',
    '- 記録に無いことは「記録に見当たりません」と答える。シートの数字が推定値だと書かれていれば、そう伝える。',
    '- あなたはシートを読めるだけで、書き換えることはできない。記録を変えたいと言われたら、どのシートのどこを直せばよいかを案内する。',
    '- 税金や申告の判断は断定せず、数字の整理までにとどめる。',
    list ? `\n読み込まれているファイルとシート:\n${list}` : '\n（まだファイルが読み込まれていません。左の「ファイルを追加」から読み込むよう案内してください）',
  ].join('\n');
}

async function send(text) {
  if (busy || !text.trim()) return;
  if (!settings.model) {
    addError(`モデルが選ばれていません。${LLM.preset(settings).label} を起動し、モデルを用意してください（README 参照）。\n接続先は右上の ⚙️ で変えられます。`);
    return;
  }
  busy = true;
  setBusy(true);
  Speech.stop();
  $('messages').querySelector('.welcome')?.remove();
  addMessage('user', text);
  history.push({ role: 'user', content: text });

  const tools = Sheets.hasData() ? Sheets.tools : [];
  try {
    for (let round = 0; ; round++) {
      const bubble = addMessage('assistant', '');
      bubble.classList.add('typing');
      const started = performance.now();
      bubble.innerHTML = '<span class="muted small">準備中…（最初の1回はモデルの読み込みで時間がかかります）</span>';
      const messages = [{ role: 'system', content: systemPrompt() }, ...history];
      const { content, toolCalls } = await LLM.chat(llmConfig(), {
        messages,
        tools: round < MAX_ROUNDS ? tools : [],
        onText: (t) => { bubble.innerHTML = renderMarkdown(stripThink(t)); scrollDown(); },
        onThinking: (n) => {
          const sec = Math.round((performance.now() - started) / 1000);
          bubble.innerHTML = `<span class="muted small">🤔 考えています…（${n}文字・${sec}秒）<br>⚙️ で「考える過程」をオフにすると速くなります</span>`;
        },
      });
      bubble.classList.remove('typing');
      const visible = stripThink(content).trim();
      if (visible) bubble.innerHTML = renderMarkdown(visible); else bubble.remove();
      history.push({ role: 'assistant', content: visible, ...(toolCalls.length ? { toolCalls } : {}) });
      if (visible) addSpeakButton(bubble, visible);
      if (!toolCalls.length) {
        if (!visible) addError('応答が空でした。別のモデルを試すか、質問を言い換えてください。');
        else if (settings.speak) speakMessage(bubble, visible);
        break;
      }
      for (const call of toolCalls) {
        const { name, args } = call;
        const tool = Sheets.tools.find((t) => t.name === name);
        let result;
        try {
          if (!tool) throw new Error(`ツール「${name}」はありません`);
          result = tool.run(args);
        } catch (e) {
          result = { エラー: e.message };
        }
        addToolNote(name, args, result);
        history.push({ role: 'tool', id: call.id, name, content: JSON.stringify(result) });
      }
    }
  } catch (e) {
    console.error(e);
    $('messages').querySelector('.typing')?.remove();
    addError(e.message || String(e));
    // 失敗した質問は会話から外す（次の質問に影響しないように）
    while (history.length && history[history.length - 1].role !== 'user') history.pop();
    history.pop();
  } finally {
    try { await Convs.save(); } catch (e) { console.warn('会話を保存できませんでした', e); }
    busy = false;
    setBusy(false);
    $('input').focus();
  }
}

// 考える過程を出すモデル（<think>…</think>）の部分は表示しない
function stripThink(t) {
  return t.replace(/<think>[\s\S]*?(<\/think>|$)/g, '');
}

// ---------- 表示 ----------
function setStatus(text, kind) {
  $('status').textContent = text;
  $('status').className = `pill ${kind || ''}`;
}
function setBusy(b) {
  $('sendBtn').disabled = b;
  $('sendBtn').textContent = b ? '考え中…' : '送信';
}
function scrollDown() {
  const m = $('messages');
  m.scrollTop = m.scrollHeight;
}
function addMessage(role, text) {
  const div = document.createElement('div');
  div.className = `msg ${role}`;
  if (role === 'user') div.textContent = text;
  else div.innerHTML = renderMarkdown(text);
  $('messages').append(div);
  scrollDown();
  return div;
}
// ---------- 読み上げ ----------
let speakSeq = 0;
function speakMessage(div, text) {
  if (!div.dataset.speakId) div.dataset.speakId = `s${++speakSeq}`;
  Speech.speak(text, { id: div.dataset.speakId, voice: settings.voice, rate: settings.rate });
}
// 返事ごとの 🔊 ボタン（もう一度聞く／止める）
function addSpeakButton(div, text) {
  if (!Speech.supported || div.querySelector('.speak-btn')) return;
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'speak-btn';
  b.textContent = '🔊';
  b.title = '読み上げる';
  b.onclick = () => {
    if (Speech.speaking && Speech.currentId === div.dataset.speakId) Speech.stop();
    else speakMessage(div, text);
  };
  div.append(b);
}
function updateSpeechUi() {
  $('stopSpeak').hidden = !Speech.speaking;
  document.querySelectorAll('.msg.assistant').forEach((m) => {
    const b = m.querySelector('.speak-btn');
    if (!b) return;
    const on = Speech.speaking && Speech.currentId === m.dataset.speakId;
    b.textContent = on ? '⏹' : '🔊';
    b.title = on ? '読み上げを止める' : '読み上げる';
    m.classList.toggle('speaking', on);
  });
  const t = $('speakToggle');
  t.textContent = settings.speak ? '🔊' : '🔇';
  t.setAttribute('aria-pressed', String(settings.speak));
  t.title = settings.speak ? '返事の読み上げ: オン（押すとオフ）' : '返事の読み上げ: オフ（押すとオン）';
}
function fillVoices() {
  const sel = $('voice');
  const list = Speech.listVoices();
  sel.replaceChildren(new Option('おまかせ', ''), ...list.map((v) => new Option(`${v.name}${v.localService ? '（このPC）' : '（オンライン）'}`, v.name)));
  sel.value = list.some((v) => v.name === settings.voice) ? settings.voice : '';
}

function addError(text) {
  const div = addMessage('error', '');
  div.textContent = text;
}

const TOOL_LABEL = {
  list_sheets: () => 'シートの一覧を確認しました',
  read_sheet: (a) => `シート「${a.sheet}」を読みました`,
  search: (a) => `「${a.text}」で検索しました`,
  aggregate: (a) => `シート「${a.sheet}」の${a.column ? `「${a.column}」` : '行'}を集計しました${a.group_by ? `（${a.group_by}ごと）` : ''}`,
};
function addToolNote(name, args, result) {
  const det = document.createElement('details');
  det.className = 'tool';
  const sum = document.createElement('summary');
  sum.textContent = `🔧 ${(TOOL_LABEL[name] || (() => name))(args)}${result?.エラー ? '（エラー）' : ''}`;
  const pre = document.createElement('pre');
  pre.textContent = `${JSON.stringify(args)}\n→ ${JSON.stringify(result, null, 1).slice(0, 4000)}`;
  det.append(sum, pre);
  det.hidden = !settings.showTools && !result?.エラー;
  $('messages').append(det);
  scrollDown();
}

// 最小限の Markdown（見出し・箇条書き・表・太字・コード）
function renderMarkdown(src) {
  const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const inline = (s) => esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  const lines = src.replace(/\r/g, '').split('\n');
  const out = [];
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const rows = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(lines[i++]);
      const cells = (r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const isSep = (r) => /^\s*\|?[\s:|-]+\|?\s*$/.test(r) && r.includes('-');
      const head = rows.length > 1 && isSep(rows[1]) ? cells(rows[0]) : null;
      const body = rows.slice(head ? 2 : 0).filter((r) => !isSep(r)).map(cells);
      const td = (c) => `<td${/^[-+¥￥]?[\d,.]+\s*(円|部|冊|件|回|%|か月)?$/.test(c) ? ' class="num"' : ''}>${inline(c)}</td>`;
      out.push(`<table>${head ? `<thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead>` : ''}<tbody>${body.map((r) => `<tr>${r.map(td).join('')}</tr>`).join('')}</tbody></table>`);
      continue;
    }
    if (/^\s*([-*・]|\d+[.)])\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]/.test(line);
      const items = [];
      while (i < lines.length && /^\s*([-*・]|\d+[.)])\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*([-*・]|\d+[.)])\s+/, ''));
      const tag = ordered ? 'ol' : 'ul';
      out.push(`<${tag}>${items.map((t) => `<li>${inline(t)}</li>`).join('')}</${tag}>`);
      continue;
    }
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) { out.push(`<p><b>${inline(h[2])}</b></p>`); i++; continue; }
    if (!line.trim()) { i++; continue; }
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^\s*\|/.test(lines[i]) && !/^\s*([-*・]|\d+[.)])\s+/.test(lines[i]) && !/^#{1,4}\s/.test(lines[i])) para.push(inline(lines[i++]));
    out.push(`<p>${para.join('<br>')}</p>`);
  }
  return out.join('');
}

// 保存してある会話を画面に描き直す
function renderHistory() {
  Speech.stop();
  const box = $('messages');
  box.replaceChildren();
  if (!history.length) {
    box.innerHTML = '<div class="welcome"><p>スプレッドシートの内容をもとに、ローカルLLMが答えます。データはこのPCの外に出ません。</p></div>';
    return;
  }
  const calls = new Map();
  for (const m of history) {
    if (m.role === 'user') addMessage('user', m.content);
    else if (m.role === 'assistant') {
      if (m.content) addSpeakButton(addMessage('assistant', m.content), m.content);
      (m.toolCalls || []).forEach((c) => calls.set(c.id, c));
    } else if (m.role === 'tool') {
      let result;
      try { result = JSON.parse(m.content); } catch { result = m.content; }
      addToolNote(m.name, calls.get(m.id)?.args || {}, result);
    }
  }
}

function renderConvList() {
  const ul = $('convList');
  ul.replaceChildren(...Convs.index.map((c) => {
    const li = document.createElement('li');
    li.className = c.id === Convs.currentId ? 'active' : '';
    const open = document.createElement('button');
    open.className = 'conv-open';
    open.title = c.title;
    open.innerHTML = `<span class="conv-title"></span><span class="conv-date"></span>`;
    open.querySelector('.conv-title').textContent = c.title;
    open.querySelector('.conv-date').textContent = new Date(c.updatedAt).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    open.onclick = () => { if (!busy) Convs.open(c.id); };
    const del = document.createElement('button');
    del.className = 'conv-del';
    del.textContent = '×';
    del.title = 'この会話を削除';
    del.onclick = () => {
      if (busy || !confirm(`「${c.title}」を削除しますか？`)) return;
      Convs.remove(c.id);
    };
    li.append(open, del);
    return li;
  }));
  $('convEmpty').hidden = Convs.index.length > 0;
  $('exportConv').disabled = !history.length;
}

// 今の会話を Markdown で書き出す（振り返りのメモなどに使えるように）
function exportConversation() {
  if (!history.length) return;
  const title = Convs.index.find((c) => c.id === Convs.currentId)?.title || '会話';
  const lines = [`# ${title}`, '', `書き出し: ${new Date().toLocaleString('ja-JP')}`, ''];
  for (const m of history) {
    if (m.role === 'user') lines.push('## 🙋 質問', '', m.content, '');
    else if (m.role === 'assistant' && m.content) lines.push('## 🤖 答え', '', m.content, '');
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/markdown' }));
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  // ファイル名は英数字だけにする（日本語の名前を付けられないブラウザがあるため。タイトルは1行目にある）
  a.download = `chat-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}.md`;
  document.body.append(a); // ページ上に置いてからクリックしないと、ファイル名が付かないブラウザがある
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function showBookInfo() {
  const books = Sheets.books;
  const ul = $('fileList');
  ul.replaceChildren(...books.map((b) => {
    const li = document.createElement('li');
    const info = document.createElement('div');
    info.className = 'file-info';
    const name = document.createElement('span');
    name.className = 'file-name';
    name.textContent = b.fileName;
    name.title = b.sheets.map((x) => x.name).join('、');
    const meta = document.createElement('span');
    meta.className = 'file-meta';
    meta.textContent = `${b.sheets.length}シート・${new Date(b.importedAt).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`;
    info.append(name, meta);
    const del = document.createElement('button');
    del.className = 'conv-del';
    del.textContent = '×';
    del.title = 'このファイルを外す（元のファイルは消えません）';
    del.onclick = async () => {
      if (busy || !confirm(`「${b.fileName}」を外しますか？（元のファイルは消えません）`)) return;
      Sheets.removeFile(b.fileName);
      await Store.set('books', Sheets.books);
      showBookInfo();
    };
    li.append(info, del);
    return li;
  }));
  $('bookInfo').textContent = books.length ? '' : 'まだ読み込んでいません。';
  $('bookInfo').hidden = books.length > 0;
}

// ---------- 起動 ----------
function bind() {
  $('chatForm').onsubmit = (e) => {
    e.preventDefault();
    const text = $('input').value;
    $('input').value = '';
    send(text);
  };
  $('input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('chatForm').requestSubmit(); }
  });
  $('newChat').onclick = () => { if (!busy) Convs.startNew(); };
  $('exportConv').onclick = exportConversation;
  $('model').onchange = () => { settings.model = $('model').value; saveSettings(); };
  $('xlsxInput').onchange = async (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    if (!files.length) return;
    $('bookInfo').hidden = false;
    $('bookInfo').textContent = '読み込み中…';
    const failed = [];
    const notes = [];
    for (const file of files) {
      try {
        const book = await Sheets.importFile(file);
        if (book.skipped?.length) notes.push(`${file.name} のうち読めなかったシート: ${book.skipped.join('、')}`);
        if (book.limited) notes.push(`${file.name} は大きすぎたため、各シートの先頭2万行だけを読み込みました`);
      } catch (err) {
        console.error(err);
        // どこで失敗したかが分かるよう、エラーの出どころ（関数名・行）も添える
        const where = (err.stack || '').split('\n').find((l) => /\bat\b/.test(l))?.trim().replace(/^at\s+/, '') || '';
        failed.push(`${file.name}（${err.message}${where ? ` ／ 場所: ${where}` : ''}）`);
      }
    }
    try { await Store.set('books', Sheets.books); } catch (err) { console.warn(err); }
    showBookInfo();
    if (failed.length || notes.length) {
      $('bookInfo').hidden = false;
      $('bookInfo').textContent = [...(failed.length ? [`読み込めませんでした: ${failed.join(' / ')}`] : []), ...notes].join('\n');
      $('bookInfo').style.whiteSpace = 'pre-line';
    }
  };
  $('settingsBtn').onclick = () => {
    $('provider').value = settings.provider;
    $('ollamaUrl').value = settings.url;
    $('numCtxRow').hidden = LLM.preset(settings).kind !== 'ollama';
    $('numCtx').value = settings.numCtx;
    $('showTools').checked = settings.showTools;
    $('think').checked = settings.think;
    $('speak').checked = settings.speak;
    fillVoices();
    $('rate').value = settings.rate;
    $('rateVal').textContent = `×${settings.rate.toFixed(1)}`;
    $('settings').showModal();
  };
  $('provider').onchange = () => {
    const p = LLM.PRESETS[$('provider').value];
    $('ollamaUrl').value = hostUrl(p.url); // 接続先を変えたら、そのソフトの標準のアドレスにする
    $('numCtxRow').hidden = p.kind !== 'ollama';
  };
  $('settings').addEventListener('close', () => {
    settings.provider = $('provider').value;
    settings.url = $('ollamaUrl').value.trim() || hostUrl(LLM.preset(settings).url);
    settings.numCtx = Math.max(2048, Number($('numCtx').value) || 16384);
    settings.showTools = $('showTools').checked;
    settings.think = $('think').checked;
    if (Speech.supported) {
      settings.speak = $('speak').checked;
      settings.voice = $('voice').value;
      settings.rate = Number($('rate').value) || 1.1;
      if (!settings.speak) Speech.stop();
    }
    saveSettings();
    updateSpeechUi();
    document.querySelectorAll('.tool').forEach((t) => { t.hidden = !settings.showTools && !t.textContent.includes('（エラー）'); });
    refreshModels();
  });
  // 読み上げ
  Speech.onChange = updateSpeechUi;
  if (!Speech.supported) {
    $('speakToggle').hidden = true;
    $('speechRow').hidden = true;
    $('speechNone').hidden = false;
  }
  $('speakToggle').onclick = () => {
    settings.speak = !settings.speak;
    if (!settings.speak) Speech.stop();
    saveSettings();
    updateSpeechUi();
  };
  $('stopSpeak').onclick = () => Speech.stop();
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && Speech.speaking && !$('settings').open) Speech.stop();
  });
  $('rate').oninput = () => { $('rateVal').textContent = `×${Number($('rate').value).toFixed(1)}`; };
  // 設定の画面で声を選んだら、試しに少し読む
  $('voice').onchange = () => Speech.speak('この声で読み上げます。', { voice: $('voice').value, rate: Number($('rate').value) || 1.1 });
  updateSpeechUi();

  $('suggestions').replaceChildren(...SUGGESTIONS.map((s) => {
    const b = document.createElement('button');
    b.textContent = s;
    b.onclick = () => send(s);
    return b;
  }));
}

async function init() {
  bind();
  try {
    let books = await Store.get('books');
    if (!books) { // 1ファイルだけ読み込めた頃の保存形式から引き継ぐ
      const old = await Store.get('book');
      books = old ? [old] : [];
    }
    Sheets.books = books;
    showBookInfo();
  } catch (e) { console.warn(e); }
  try {
    await Convs.load();
    const last = localStorage.getItem('assistant.currentConv');
    if (last && Convs.index.some((c) => c.id === last)) await Convs.open(last);
    else renderConvList();
  } catch (e) { console.warn(e); }
  await refreshModels();
}

init();
