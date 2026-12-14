'use strict';
// 同人アシスタント — Ollama（ローカルLLM）に、スプレッドシートを読むツールを渡して会話する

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
const settings = {
  url: localStorage.getItem('assistant.url') || 'http://localhost:11434',
  model: localStorage.getItem('assistant.model') || '',
  numCtx: Number(localStorage.getItem('assistant.numCtx')) || 16384,
  showTools: localStorage.getItem('assistant.showTools') === '1',
};
function saveSettings() {
  localStorage.setItem('assistant.url', settings.url);
  localStorage.setItem('assistant.model', settings.model);
  localStorage.setItem('assistant.numCtx', String(settings.numCtx));
  localStorage.setItem('assistant.showTools', settings.showTools ? '1' : '0');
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

// ---------- Ollama ----------
async function ollama(path, body) {
  let res;
  try {
    res = await fetch(settings.url.replace(/\/$/, '') + path, body ? {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    } : undefined);
  } catch {
    throw new Error(`Ollama（${settings.url}）に接続できませんでした。\n・Ollama が起動しているか確認してください\n・このページを http://localhost から開いているか確認してください（README 参照）`);
  }
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    try { msg = (await res.json()).error || msg; } catch { /* そのまま */ }
    throw new Error(`Ollama のエラー: ${msg}`);
  }
  return res;
}

async function refreshModels() {
  const sel = $('model');
  try {
    const { models = [] } = await (await ollama('/api/tags')).json();
    sel.replaceChildren();
    if (!models.length) {
      sel.append(new Option('（モデルがありません）', ''));
      setStatus('モデル未インストール', 'ng');
      return;
    }
    for (const m of models) sel.append(new Option(m.name, m.name));
    if (!models.some((m) => m.name === settings.model)) settings.model = models[0].name;
    sel.value = settings.model;
    saveSettings();
    setStatus('Ollama 接続中', 'ok');
  } catch (e) {
    sel.replaceChildren(new Option('（接続できません）', ''));
    setStatus('Ollama 未接続', 'ng');
    console.warn(e);
  }
}

// 1回分の応答を受け取る（文字は届いた分から表示する）
async function chatOnce(messages, tools, onText) {
  const res = await ollama('/api/chat', {
    model: settings.model,
    messages,
    tools,
    stream: true,
    options: { num_ctx: settings.numCtx },
  });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '', content = '';
  const toolCalls = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const chunk = JSON.parse(line);
      if (chunk.error) throw new Error(`Ollama のエラー: ${chunk.error}`);
      const m = chunk.message || {};
      if (m.content) { content += m.content; onText(content); }
      if (m.tool_calls) toolCalls.push(...m.tool_calls);
    }
  }
  return { content, toolCalls };
}

// ---------- 会話 ----------
let history = []; // system を除いた会話
let busy = false;

function systemPrompt() {
  const today = new Date().toLocaleDateString('ja-JP', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' });
  const list = Sheets.summary();
  return [
    'あなたは、同人活動（同人誌・イラスト・グッズの制作と頒布）をしている人のアシスタントです。日本語で、短く分かりやすく答えてください。',
    `今日は${today}です。`,
    'ユーザーの記録はスプレッドシート「同人作業ノート」にあり、ツールで読めます。',
    '守ること:',
    '- 数字・作品名・日付は、必ずツールで確かめてから答える。記憶や推測で答えない。',
    '- 合計・平均・件数は、自分で計算せず aggregate ツールを使う。',
    '- 答えには、どのシートを見たかを書く。表にすると分かりやすいときは Markdown の表を使う。',
    '- 記録に無いことは「記録に見当たりません」と答える。シートの数字が推定値だと書かれていれば、そう伝える。',
    '- あなたはシートを読めるだけで、書き換えることはできない。記録を変えたいと言われたら、どのシートのどこを直せばよいかを案内する。',
    '- 税金や申告の判断は断定せず、数字の整理までにとどめる。',
    list ? `\nシートの一覧:\n${list}` : '\n（まだスプレッドシートが読み込まれていません。読み込むよう案内してください）',
  ].join('\n');
}

async function send(text) {
  if (busy || !text.trim()) return;
  if (!settings.model) { addError('モデルが選ばれていません。Ollama を起動し、モデルをインストールしてください（README 参照）。'); return; }
  busy = true;
  setBusy(true);
  $('messages').querySelector('.welcome')?.remove();
  addMessage('user', text);
  history.push({ role: 'user', content: text });

  const tools = Sheets.book ? Sheets.tools.map(({ name, description, parameters }) => ({ type: 'function', function: { name, description, parameters } })) : [];
  try {
    for (let round = 0; ; round++) {
      const bubble = addMessage('assistant', '');
      bubble.classList.add('typing');
      const messages = [{ role: 'system', content: systemPrompt() }, ...history];
      const { content, toolCalls } = await chatOnce(messages, round < MAX_ROUNDS ? tools : [], (t) => {
        bubble.innerHTML = renderMarkdown(stripThink(t));
        scrollDown();
      });
      bubble.classList.remove('typing');
      const visible = stripThink(content).trim();
      if (visible) bubble.innerHTML = renderMarkdown(visible); else bubble.remove();
      history.push({ role: 'assistant', content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
      if (!toolCalls.length) {
        if (!visible) addError('応答が空でした。別のモデルを試すか、質問を言い換えてください。');
        break;
      }
      for (const call of toolCalls) {
        const name = call.function?.name;
        let args = call.function?.arguments ?? {};
        if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
        const tool = Sheets.tools.find((t) => t.name === name);
        let result;
        try {
          if (!tool) throw new Error(`ツール「${name}」はありません`);
          result = tool.run(args);
        } catch (e) {
          result = { エラー: e.message };
        }
        addToolNote(name, args, result);
        history.push({ role: 'tool', tool_name: name, content: JSON.stringify(result) });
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

function showBookInfo() {
  const b = Sheets.book;
  if (!b) return;
  const when = new Date(b.importedAt).toLocaleString('ja-JP');
  $('bookInfo').textContent = `${b.fileName}（${b.sheets.length}シート）\n読み込み: ${when}`;
  $('bookInfo').style.whiteSpace = 'pre-line';
  const ul = $('sheetList').querySelector('ul');
  ul.replaceChildren(...b.sheets.map((s) => {
    const li = document.createElement('li');
    li.textContent = s.name;
    return li;
  }));
  $('sheetList').hidden = false;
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
  $('newChat').onclick = () => {
    if (busy) return;
    history = [];
    $('messages').replaceChildren();
  };
  $('model').onchange = () => { settings.model = $('model').value; saveSettings(); };
  $('xlsxInput').onchange = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    $('bookInfo').textContent = '読み込み中…';
    try {
      const book = await Sheets.importFile(file);
      await Store.set('book', book);
      showBookInfo();
    } catch (err) {
      console.error(err);
      $('bookInfo').textContent = `読み込めませんでした: ${err.message}`;
    }
  };
  $('settingsBtn').onclick = () => {
    $('ollamaUrl').value = settings.url;
    $('numCtx').value = settings.numCtx;
    $('showTools').checked = settings.showTools;
    $('settings').showModal();
  };
  $('settings').addEventListener('close', () => {
    settings.url = $('ollamaUrl').value.trim() || 'http://localhost:11434';
    settings.numCtx = Math.max(2048, Number($('numCtx').value) || 16384);
    settings.showTools = $('showTools').checked;
    saveSettings();
    document.querySelectorAll('.tool').forEach((t) => { t.hidden = !settings.showTools && !t.textContent.includes('（エラー）'); });
    refreshModels();
  });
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
    const book = await Store.get('book');
    if (book) { Sheets.book = book; showBookInfo(); }
  } catch (e) { console.warn(e); }
  await refreshModels();
}

init();
