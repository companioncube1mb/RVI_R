'use strict';
// 返事の読み上げ — ブラウザに入っている音声合成（Web Speech API）を使う。
// インストール不要。「このPCの中の声」を優先して選ぶ（オンラインの声は文章がネットに送られるため）。

const Speech = (() => {
  const synth = window.speechSynthesis;
  const supported = !!synth && typeof SpeechSynthesisUtterance === 'function';
  let voices = [];
  let onChange = () => {};
  let current = null; // 今読んでいる「ひとまとまり」の id
  let queue = 0;      // まだ読み終わっていない文の数

  function loadVoices() {
    if (!supported) return [];
    voices = synth.getVoices().filter((v) => /^ja/i.test(v.lang));
    return voices;
  }
  if (supported) {
    loadVoices();
    // Chrome などは声の一覧があとから届く
    synth.addEventListener?.('voiceschanged', () => { loadVoices(); onChange(); });
  }

  // 声の候補（このPCの中の声を先に）
  function listVoices() {
    return [...voices].sort((a, b) => (b.localService - a.localService) || a.name.localeCompare(b.name, 'ja'));
  }

  function pickVoice(name) {
    return voices.find((v) => v.name === name)
      || voices.find((v) => v.localService)
      || voices[0]
      || null;
  }

  // Markdown の返事から、声に出す文章だけを取り出す（表・コードは読まない）
  function toSpeakable(md) {
    let hadTable = false;
    const lines = md.replace(/\r/g, '').split('\n').filter((line) => {
      if (/^\s*\|.*\|\s*$/.test(line)) { hadTable = true; return false; }
      return true;
    });
    let text = lines.join('\n')
      .replace(/```[\s\S]*?```/g, '')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/^\s*#{1,4}\s+/gm, '')
      .replace(/^\s*([-*・]|\d+[.)])\s+/gm, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/https?:\/\/\S+/g, '')
      // 絵文字は読まない（「レンチ」などと読まれてしまうため）
      .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, '')
      .replace(/[ \t]+/g, ' ')
      .trim();
    if (hadTable) text += (text ? '\n' : '') + '表は画面で確認してください。';
    return text;
  }

  // 長い文章を一度に渡すと途中で止まるブラウザがあるので、文ごとに分けて読む
  function splitSentences(text) {
    const parts = text.split(/(?<=[。！？!?])|\n+/).map((s) => s.trim()).filter(Boolean);
    const out = [];
    for (const p of parts) {
      for (let i = 0; i < p.length; i += 120) out.push(p.slice(i, i + 120));
    }
    return out;
  }

  function stop() {
    if (!supported) return;
    current = null;
    queue = 0;
    synth.cancel();
    onChange();
  }

  // id: 何を読んでいるかの目印（同じボタンで止められるように）
  function speak(md, { id = null, voice = '', rate = 1 } = {}) {
    if (!supported) return false;
    stop();
    const sentences = splitSentences(toSpeakable(md));
    if (!sentences.length) return false;
    const v = pickVoice(voice);
    const token = id ?? Symbol('speech');
    current = token;
    queue = sentences.length;
    for (const s of sentences) {
      const u = new SpeechSynthesisUtterance(s);
      u.lang = v?.lang || 'ja-JP';
      if (v) u.voice = v;
      u.rate = rate;
      const done = () => {
        if (current !== token) return;
        queue -= 1;
        if (queue <= 0) { current = null; onChange(); }
      };
      u.onend = done;
      u.onerror = done;
      synth.speak(u);
    }
    // 一時停止のまま固まっていることがあるので、念のため再開しておく
    synth.resume();
    onChange();
    return true;
  }

  return {
    supported,
    listVoices,
    speak,
    stop,
    toSpeakable,
    get speaking() { return current !== null; },
    get currentId() { return current; },
    set onChange(fn) { onChange = fn; },
  };
})();
