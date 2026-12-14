'use strict';
// LLMとのやり取り。Ollama 独自の形式と、OpenAI 互換の形式（LM Studio・llama.cpp など）の両方に対応する。
//
// 会話は次の共通の形で持ち、送るときに各形式へ変換する:
//   {role: 'system' | 'user', content}
//   {role: 'assistant', content, toolCalls?: [{id, name, args}]}
//   {role: 'tool', id, name, content}

const LLM = (() => {
  const PRESETS = {
    ollama: {
      label: 'Ollama', kind: 'ollama', url: 'http://localhost:11434',
      help: '・Ollama が起動しているか（タスクトレイのアイコン）確認してください',
    },
    lmstudio: {
      label: 'LM Studio', kind: 'openai', url: 'http://localhost:1234/v1',
      help: '・LM Studio の「Developer」画面でサーバーを起動し、モデルを読み込んでください\n・サーバー設定の「Enable CORS」をオンにしてください',
    },
    llamacpp: {
      label: 'llama.cpp', kind: 'openai', url: 'http://localhost:8080/v1',
      help: '・llama-server が起動しているか確認してください\n・ツールを使うには --jinja を付けて起動してください',
    },
    openai: {
      label: 'OpenAI互換', kind: 'openai', url: 'http://localhost:8080/v1',
      help: '・サーバーが起動しているか、アドレスが合っているか確認してください\n・ブラウザから使えるよう CORS を許可してください',
    },
  };

  const preset = (cfg) => PRESETS[cfg.provider] || PRESETS.ollama;
  const join = (url, path) => url.replace(/\/+$/, '') + path;

  async function request(cfg, path, body) {
    const p = preset(cfg);
    let res;
    try {
      res = await fetch(join(cfg.url, path), body ? {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      } : undefined);
    } catch {
      throw new Error(`${p.label}（${cfg.url}）に接続できませんでした。\n${p.help}\n・このページを http://localhost から開いているか確認してください（README 参照）`);
    }
    if (!res.ok) {
      let msg = `${res.status} ${res.statusText}`;
      try {
        const j = await res.json();
        msg = j.error?.message || j.error || msg;
      } catch { /* そのまま */ }
      throw new Error(`${p.label} のエラー: ${msg}`);
    }
    return res;
  }

  async function listModels(cfg) {
    if (preset(cfg).kind === 'ollama') {
      const { models = [] } = await (await request(cfg, '/api/tags')).json();
      return models.map((m) => m.name);
    }
    const { data = [] } = await (await request(cfg, '/models')).json();
    return data.map((m) => m.id);
  }

  // ---------- 形式の変換 ----------
  function toOllama(messages) {
    return messages.map((m) => {
      if (m.role === 'assistant') {
        return { role: 'assistant', content: m.content || '', ...(m.toolCalls?.length ? { tool_calls: m.toolCalls.map((c) => ({ function: { name: c.name, arguments: c.args } })) } : {}) };
      }
      if (m.role === 'tool') return { role: 'tool', tool_name: m.name, content: m.content };
      return { role: m.role, content: m.content };
    });
  }

  function toOpenAI(messages) {
    return messages.map((m) => {
      if (m.role === 'assistant') {
        return {
          role: 'assistant',
          content: m.content || '',
          ...(m.toolCalls?.length ? { tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) } : {}),
        };
      }
      if (m.role === 'tool') return { role: 'tool', tool_call_id: m.id, content: m.content };
      return { role: m.role, content: m.content };
    });
  }

  const toolDefs = (tools) => tools.map(({ name, description, parameters }) => ({ type: 'function', function: { name, description, parameters } }));

  function parseArgs(a) {
    if (a && typeof a === 'object') return a;
    try { return JSON.parse(a || '{}'); } catch { return {}; }
  }

  // 改行ごとに届くデータを1行ずつ渡す
  async function eachLine(res, fn) {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line && fn(line) === false) return;
      }
    }
    if (buf.trim()) fn(buf.trim());
  }

  // ---------- 会話1回分（文字は届いた分から onText に渡す） ----------
  // onThinking(文字数): 答える前に「考える過程」を出すモデルが、どれだけ考えたか
  async function chat(cfg, { messages, tools, onText, onThinking = () => {} }) {
    const p = preset(cfg);
    let content = '';
    let thought = 0;
    const calls = [];

    if (p.kind === 'ollama') {
      const body = {
        model: cfg.model,
        messages: toOllama(messages),
        ...(tools.length ? { tools: toolDefs(tools) } : {}),
        stream: true,
        options: { num_ctx: cfg.numCtx },
        ...(cfg.think === false ? { think: false } : {}),
      };
      let res;
      try {
        res = await request(cfg, '/api/chat', body);
      } catch (e) {
        // 考える過程の切り替えに対応していないモデル・古い Ollama では、指定を外してやり直す
        if (!('think' in body) || !/think/i.test(e.message)) throw e;
        delete body.think;
        res = await request(cfg, '/api/chat', body);
      }
      await eachLine(res, (line) => {
        const chunk = JSON.parse(line);
        if (chunk.error) throw new Error(`Ollama のエラー: ${chunk.error}`);
        const m = chunk.message || {};
        if (m.thinking) { thought += m.thinking.length; onThinking(thought); }
        if (m.content) { content += m.content; onText(content); }
        for (const c of m.tool_calls || []) calls.push({ id: c.id, name: c.function?.name, args: parseArgs(c.function?.arguments) });
      });
    } else {
      const res = await request(cfg, '/chat/completions', {
        model: cfg.model,
        messages: toOpenAI(messages),
        ...(tools.length ? { tools: toolDefs(tools) } : {}),
        stream: true,
      });
      const parts = []; // ツール呼び出しは細切れで届くので、番号ごとにつなぐ
      await eachLine(res, (line) => {
        if (!line.startsWith('data:')) return;
        const data = line.slice(5).trim();
        if (data === '[DONE]') return false;
        const j = JSON.parse(data);
        if (j.error) throw new Error(`${p.label} のエラー: ${j.error.message || JSON.stringify(j.error)}`);
        const d = j.choices?.[0]?.delta || j.choices?.[0]?.message || {};
        const r = d.reasoning_content || d.reasoning;
        if (r) { thought += r.length; onThinking(thought); }
        if (d.content) { content += d.content; onText(content); }
        for (const tc of d.tool_calls || []) {
          const k = tc.index ?? parts.length;
          const t = (parts[k] ||= { id: '', name: '', args: '' });
          if (tc.id) t.id = tc.id;
          if (tc.function?.name) t.name += tc.function.name;
          if (tc.function?.arguments) t.args += typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments);
        }
        return undefined;
      });
      for (const t of parts.filter(Boolean)) calls.push({ id: t.id, name: t.name, args: parseArgs(t.args) });
    }

    calls.forEach((c, i) => { c.id ||= `call_${Date.now().toString(36)}_${i}`; });
    return { content, toolCalls: calls };
  }

  return { PRESETS, preset, listModels, chat };
})();
