'use strict';

// ============================================================
// タスク倉庫 — 倉庫業務の流れでタスクを管理するミニアプリ
//   仕入れ(登録) → 保管(棚に配置) → ピッキング(今日やる分を選ぶ) → 出荷(実行・完了)
// ============================================================

const STORAGE_KEY = 'task-warehouse-v1';
const DOCK = 'dock';       // 荷受け場（未配置）
const CART = 'cart';       // ピッキングカート（今日やる）
const SHIPPED = 'shipped'; // 出荷済み（完了）

const SIZES = [
  { value: 1, label: 'S', desc: '15分くらい' },
  { value: 2, label: 'M', desc: '30分〜1時間' },
  { value: 3, label: 'L', desc: '半日' },
  { value: 5, label: 'XL', desc: '1日がかり' },
];
const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];

// ---------- 日付ユーティリティ ----------
function ymd(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function parseYmd(s) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}
const today = () => ymd(new Date());
function lastDayOfMonth(d) {
  return new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
}

// ---------- 状態 ----------
function defaultState() {
  return {
    shelves: [
      { id: uid(), name: 'A棚：すぐやる', capacity: 6 },
      { id: uid(), name: 'B棚：今週中', capacity: 10 },
      { id: uid(), name: 'C棚：いつか', capacity: 15 },
    ],
    items: [],
    templates: [],
    cartCapacity: 8,
  };
}

function uid() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

function load() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return { ...defaultState(), ...JSON.parse(raw) };
  } catch (e) {
    console.warn('load failed', e);
  }
  return defaultState();
}

let state = load();
let currentView = 'inbound';

function save() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (e) {
    console.warn('save failed', e);
  }
}

// ---------- 容量計算 ----------
function itemsAt(location) {
  return state.items.filter((i) => i.location === location);
}
function usedAt(location) {
  return itemsAt(location).reduce((sum, i) => sum + i.size, 0);
}
function capacityOf(location) {
  if (location === CART) return state.cartCapacity;
  const shelf = state.shelves.find((s) => s.id === location);
  return shelf ? shelf.capacity : Infinity; // 荷受け場は上限なし
}
// item を location に置けるか（既にそこにある場合は自身を除いて計算）
function fits(item, location) {
  if (location === DOCK || location === SHIPPED) return true;
  const used = usedAt(location) - (item.location === location ? item.size : 0);
  return used + item.size <= capacityOf(location);
}
function locationName(location) {
  if (location === DOCK) return '荷受け場';
  if (location === CART) return 'ピッキングカート';
  if (location === SHIPPED) return '出荷済み';
  const shelf = state.shelves.find((s) => s.id === location);
  return shelf ? shelf.name : '不明';
}
function sizeLabel(size) {
  const s = SIZES.find((x) => x.value === size);
  return s ? s.label : String(size);
}

function moveItem(item, location) {
  if (item.location === location) return true;
  if (!fits(item, location)) {
    toast(`「${locationName(location)}」に空きがありません（サイズ ${sizeLabel(item.size)} が入らない）`);
    return false;
  }
  // カートに入れるとき元の棚を覚えておく（戻すときに使う）
  if (location === CART && item.location !== SHIPPED) item.home = item.location;
  item.location = location;
  if (location === SHIPPED) item.shippedAt = new Date().toISOString();
  else delete item.shippedAt;
  save();
  return true;
}

// ---------- 定期便（繰り返しタスク） ----------
function matchesRule(rule, date) {
  switch (rule.type) {
    case 'daily': return true;
    case 'weekdays': return date.getDay() >= 1 && date.getDay() <= 5;
    case 'weekly': return date.getDay() === Number(rule.weekday);
    case 'monthly': {
      // 31日指定などは月末日に丸める
      const day = Math.min(Number(rule.day), lastDayOfMonth(date));
      return date.getDate() === day;
    }
    default: return false;
  }
}
function ruleText(rule) {
  switch (rule.type) {
    case 'daily': return '毎日 朝';
    case 'weekdays': return '平日 朝';
    case 'weekly': return `毎週${WEEKDAYS[rule.weekday]}曜`;
    case 'monthly': return `毎月${rule.day}日`;
    default: return '';
  }
}
// 今日以前で直近の発生日（最大62日さかのぼる）
function latestOccurrence(rule, from) {
  const d = new Date(from);
  for (let i = 0; i < 62; i++) {
    if (matchesRule(rule, d)) return ymd(d);
    d.setDate(d.getDate() - 1);
  }
  return null;
}

// アプリを開いたとき・日付が変わったときに定期便を入荷する
function receiveRecurring() {
  const now = new Date();
  const arrived = [];
  for (const t of state.templates) {
    const occ = latestOccurrence(t.rule, now);
    if (!occ || occ < t.since || (t.last && occ <= t.last)) continue;
    t.last = occ;
    // 前回分がまだ倉庫にあるなら増やさない（滞留させない）
    const pending = state.items.find((i) => i.templateId === t.id && i.location !== SHIPPED);
    if (pending) {
      pending.due = occ;
      continue;
    }
    const item = {
      id: uid(), title: t.title, size: t.size, note: t.note || '',
      due: occ, location: DOCK, createdAt: now.toISOString(), templateId: t.id,
    };
    if (t.shelfId && fits(item, t.shelfId)) item.location = t.shelfId;
    state.items.push(item);
    arrived.push(item);
  }
  if (arrived.length) {
    save();
    toast(`定期便が ${arrived.length} 件入荷しました`);
  }
  return arrived.length;
}

// ---------- ピッキング優先度 ----------
// 期限切れ → 期限が近い → 定期便 → 先入れ先出し(FIFO)
function pickPriority(a, b) {
  const da = a.due || '9999-99-99';
  const db = b.due || '9999-99-99';
  if (da !== db) return da < db ? -1 : 1;
  const ra = a.templateId ? 0 : 1;
  const rb = b.templateId ? 0 : 1;
  if (ra !== rb) return ra - rb;
  return a.createdAt < b.createdAt ? -1 : 1;
}
function storedItems() {
  const shelfIds = new Set(state.shelves.map((s) => s.id));
  return state.items.filter((i) => shelfIds.has(i.location) || i.location === DOCK);
}
function autoPick() {
  let free = state.cartCapacity - usedAt(CART);
  let count = 0;
  for (const item of storedItems().sort(pickPriority)) {
    if (item.size <= free) {
      item.home = item.location;
      item.location = CART;
      free -= item.size;
      count++;
    }
  }
  save();
  toast(count ? `${count} 件ピッキングしました` : 'カートに入る荷物がありません');
}

// ---------- 描画ヘルパ ----------
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

let toastTimer;
function toast(msg) {
  document.querySelector('.toast')?.remove();
  const el = h('div', { class: 'toast', role: 'status' }, msg);
  document.body.append(el);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.remove(), 2600);
}

function isOverdue(item) {
  return item.due && item.due < today() && item.location !== SHIPPED;
}
function dueText(item) {
  if (!item.due) return '';
  if (item.due === today()) return '今日';
  const d = parseYmd(item.due);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}
function sizeChip(size) {
  return h('span', { class: 'size-chip', dataset: { size }, style: `--size:${size}` }, sizeLabel(size));
}
function sizeOptions(select, selected) {
  select.replaceChildren(...SIZES.map((s) =>
    h('option', { value: s.value, selected: s.value === selected }, `${s.label}（${s.value}枠・${s.desc}）`)));
}

// ---------- 画面: ① 仕入れ ----------
function renderInbound() {
  const sizeSel = h('select', { name: 'size' });
  sizeOptions(sizeSel, 1);
  const shelfSel = h('select', { name: 'location' },
    h('option', { value: DOCK }, '荷受け場（あとで配置）'),
    state.shelves.map((s) => h('option', { value: s.id }, `${s.name}（空き ${s.capacity - usedAt(s.id)}）`)));

  const form = h('form', {
    class: 'row',
    onsubmit: (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const item = {
        id: uid(), title: fd.get('title').trim(), size: Number(fd.get('size')),
        due: fd.get('due') || '', note: '', location: DOCK, createdAt: new Date().toISOString(),
      };
      if (!item.title) return;
      const dest = fd.get('location');
      if (dest !== DOCK && !fits(item, dest)) {
        toast(`「${locationName(dest)}」に空きがないので荷受け場に置きました`);
      } else {
        item.location = dest;
      }
      state.items.push(item);
      save();
      render();
      toast(`「${item.title}」を入荷しました`);
    },
  },
    h('label', { class: 'grow' }, '品名（タスク）', h('input', { name: 'title', required: true, maxlength: 60, placeholder: '例：請求書を送る' })),
    h('label', {}, 'サイズ', sizeSel),
    h('label', {}, '期限', h('input', { name: 'due', type: 'date' })),
    h('label', {}, '入れる棚', shelfSel),
    h('button', { class: 'btn primary', type: 'submit' }, '入荷'),
  );

  // 定期便
  const tSize = h('select', { name: 'size' });
  sizeOptions(tSize, 1);
  const ruleSel = h('select', { name: 'type' },
    h('option', { value: 'daily' }, '毎日（朝）'),
    h('option', { value: 'weekdays' }, '平日（朝）'),
    h('option', { value: 'weekly' }, '毎週'),
    h('option', { value: 'monthly' }, '毎月'),
  );
  const weekdaySel = h('select', { name: 'weekday' }, WEEKDAYS.map((w, i) => h('option', { value: i, selected: i === 1 }, `${w}曜`)));
  const dayInput = h('input', { name: 'day', type: 'number', min: 1, max: 31, value: 1, style: 'width:5em' });
  const weekdayLabel = h('label', {}, '曜日', weekdaySel);
  const dayLabel = h('label', {}, '日付', dayInput);
  const syncRule = () => {
    weekdayLabel.hidden = ruleSel.value !== 'weekly';
    dayLabel.hidden = ruleSel.value !== 'monthly';
  };
  ruleSel.addEventListener('change', syncRule);
  syncRule();
  const tShelf = h('select', { name: 'shelf' },
    h('option', { value: '' }, '荷受け場'),
    state.shelves.map((s) => h('option', { value: s.id }, s.name)));

  const tForm = h('form', {
    class: 'row',
    onsubmit: (e) => {
      e.preventDefault();
      const fd = new FormData(tForm);
      const title = fd.get('title').trim();
      if (!title) return;
      const rule = { type: fd.get('type') };
      if (rule.type === 'weekly') rule.weekday = Number(fd.get('weekday'));
      if (rule.type === 'monthly') rule.day = Math.min(31, Math.max(1, Number(fd.get('day')) || 1));
      state.templates.push({
        id: uid(), title, size: Number(fd.get('size')), shelfId: fd.get('shelf'), rule,
        since: today(), last: null,
      });
      save();
      receiveRecurring();
      render();
    },
  },
    h('label', { class: 'grow' }, '品名', h('input', { name: 'title', required: true, maxlength: 60, placeholder: '例：日報を書く / 家賃を振り込む' })),
    h('label', {}, 'サイズ', tSize),
    h('label', {}, '頻度', ruleSel),
    weekdayLabel, dayLabel,
    h('label', {}, '入れる棚', tShelf),
    h('button', { class: 'btn primary', type: 'submit' }, '登録'),
  );

  const tList = state.templates.length
    ? h('ul', { class: 'list' }, state.templates.map((t) => h('li', {},
      sizeChip(t.size),
      h('div', { class: 'grow' }, h('div', {}, t.title),
        h('div', { class: 'sub' }, `${ruleText(t.rule)} → ${t.shelfId ? locationName(t.shelfId) : '荷受け場'}`)),
      h('button', {
        class: 'btn small danger',
        onclick: () => {
          if (!confirm(`定期便「${t.title}」を解約しますか？（倉庫にある分は残ります）`)) return;
          state.templates = state.templates.filter((x) => x !== t);
          save();
          render();
        },
      }, '解約'),
    )))
    : h('p', { class: 'empty' }, 'まだ定期便はありません。');

  return [
    h('section', { class: 'panel' },
      h('h2', {}, '入荷（タスクを登録）'),
      h('p', { class: 'hint' }, 'サイズは作業の重さ。棚には容量があるので、大きい荷物ほど場所をとります。'),
      form),
    h('section', { class: 'panel' },
      h('h2', {}, '🔁 定期便（繰り返しタスク）'),
      h('p', { class: 'hint' }, '毎朝・毎週・毎月、決まった日に自動で入荷します。前回分が残っている間は増えません。'),
      tForm, h('div', { style: 'margin-top:12px' }, tList)),
  ];
}

// ---------- 画面: ② 保管 ----------
let dragId = null;

function boxEl(item, cols) {
  const span = cols ? Math.min(item.size, cols) : null;
  const el = h('div', {
    class: `box${isOverdue(item) ? ' overdue' : ''}${item.templateId ? ' recurring' : ''}`,
    draggable: 'true',
    title: `${item.title}（${sizeLabel(item.size)}）${item.due ? ' 期限 ' + item.due : ''}`,
    dataset: { size: item.size, id: item.id },
    style: `--size:${item.size};${span ? `grid-column: span ${span}` : ''}`,
    ondragstart: (e) => {
      dragId = item.id;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', item.id);
    },
    ondragend: () => { dragId = null; },
    onclick: () => openItemDialog(item),
  },
    h('span', { class: 't' }, item.title),
    h('span', { class: 'm' }, [sizeLabel(item.size), dueText(item) && `・${dueText(item)}`].filter(Boolean).join('')),
  );
  return el;
}

function dropZone(el, location) {
  el.addEventListener('dragover', (e) => {
    const item = state.items.find((i) => i.id === dragId);
    if (!item) return;
    e.preventDefault();
    const ok = fits(item, location);
    el.classList.toggle('drag-ok', ok);
    el.classList.toggle('drag-ng', !ok);
    e.dataTransfer.dropEffect = ok ? 'move' : 'none';
  });
  el.addEventListener('dragleave', () => el.classList.remove('drag-ok', 'drag-ng'));
  el.addEventListener('drop', (e) => {
    e.preventDefault();
    el.classList.remove('drag-ok', 'drag-ng');
    const item = state.items.find((i) => i.id === (dragId || e.dataTransfer.getData('text/plain')));
    if (item && moveItem(item, location)) render();
  });
}

function shelfEl(shelf) {
  const used = usedAt(shelf.id);
  const cols = Math.min(shelf.capacity, 10);
  const slots = h('div', { class: 'slots', style: `grid-template-columns: repeat(${cols}, minmax(0, 1fr))` },
    itemsAt(shelf.id).sort(pickPriority).map((i) => boxEl(i, cols)));
  dropZone(slots, shelf.id);

  return h('div', { class: 'shelf' },
    h('div', { class: 'shelf-head' },
      h('span', { class: 'shelf-name' }, shelf.name),
      h('span', { class: `shelf-meter${used >= shelf.capacity ? ' full' : ''}` }, `${used} / ${shelf.capacity} 枠`),
      h('span', { class: 'spacer' }),
      h('button', {
        class: 'btn small',
        onclick: () => {
          const name = prompt('棚の名前', shelf.name);
          if (name === null) return;
          const cap = Number(prompt('容量（枠数）', shelf.capacity));
          if (!Number.isFinite(cap) || cap < 1) return toast('容量は1以上の数字で入力してください');
          if (cap < used) return toast(`今 ${used} 枠使っているので、それより小さくはできません`);
          shelf.name = name.trim() || shelf.name;
          shelf.capacity = Math.floor(cap);
          save();
          render();
        },
      }, '設定'),
      h('button', {
        class: 'btn small danger',
        onclick: () => {
          if (!confirm(`「${shelf.name}」を撤去しますか？中の荷物は荷受け場に移ります。`)) return;
          itemsAt(shelf.id).forEach((i) => { i.location = DOCK; });
          state.templates.forEach((t) => { if (t.shelfId === shelf.id) t.shelfId = ''; });
          state.shelves = state.shelves.filter((s) => s !== shelf);
          save();
          render();
        },
      }, '撤去'),
    ),
    slots,
  );
}

function renderStorage() {
  const dockItems = itemsAt(DOCK).sort(pickPriority);
  const dock = h('div', { class: 'slots dock' },
    dockItems.length ? dockItems.map((i) => boxEl(i)) : h('span', { class: 'empty' }, '荷受け場は空です'));
  dropZone(dock, DOCK);

  return [
    h('section', { class: 'panel' },
      h('h2', {}, `荷受け場（未配置 ${dockItems.length} 件）`),
      h('p', { class: 'hint' }, '荷物をドラッグして棚へ。クリックで詳細・移動。赤枠は期限切れ、🔁は定期便。'),
      dock),
    h('section', { class: 'panel' },
      h('h2', {}, '棚'),
      h('p', { class: 'hint' }, '棚ごとに容量の上限があります。S=1枠 / M=2枠 / L=3枠 / XL=5枠。'),
      state.shelves.map(shelfEl),
      h('button', {
        class: 'btn',
        onclick: () => {
          const name = prompt('新しい棚の名前', `${String.fromCharCode(65 + state.shelves.length)}棚`);
          if (!name) return;
          const cap = Math.floor(Number(prompt('容量（枠数）', 10)));
          if (!Number.isFinite(cap) || cap < 1) return toast('容量は1以上の数字で入力してください');
          state.shelves.push({ id: uid(), name: name.trim(), capacity: cap });
          save();
          render();
        },
      }, '＋ 棚を増設'),
    ),
  ];
}

// ---------- 画面: ③ ピッキング ----------
function renderPicking() {
  const used = usedAt(CART);
  const cap = state.cartCapacity;
  const free = cap - used;
  const cartItems = itemsAt(CART).sort(pickPriority);
  const candidates = storedItems().sort(pickPriority);

  const capInput = h('input', {
    type: 'number', min: 1, max: 99, value: cap, style: 'width:5em',
    onchange: (e) => {
      const v = Math.floor(Number(e.target.value));
      if (!Number.isFinite(v) || v < 1) return render();
      if (v < used) {
        toast(`カートに ${used} 枠入っているので、それより小さくはできません`);
        return render();
      }
      state.cartCapacity = v;
      save();
      render();
    },
  });

  return [
    h('section', { class: 'panel' },
      h('h2', {}, '🛒 ピッキングカート（今日やる分）'),
      h('p', { class: 'hint' }, '今日の作業量の上限を決めて、棚から荷物を集めます。'),
      h('div', { class: 'row' },
        h('label', {}, '今日の容量（枠）', capInput),
        h('button', { class: 'btn primary', onclick: () => { autoPick(); render(); }, disabled: !candidates.length || free <= 0 }, 'おまかせピッキング'),
        h('button', {
          class: 'btn', disabled: !cartItems.length,
          onclick: () => { cartItems.forEach(returnToShelf); save(); render(); },
        }, '全部棚に戻す'),
      ),
      h('div', { class: 'meter' }, h('div', { style: `width:${Math.min(100, (used / cap) * 100)}%` })),
      h('div', { class: 'sub' }, `${used} / ${cap} 枠（空き ${free}）`),
      cartItems.length
        ? h('ul', { class: 'list' }, cartItems.map((i) => itemRow(i, [
          h('button', { class: 'btn small', onclick: () => { returnToShelf(i); save(); render(); } }, '戻す'),
        ])))
        : h('p', { class: 'empty' }, 'カートは空です。'),
    ),
    h('section', { class: 'panel' },
      h('h2', {}, 'ピッキングリスト（優先順）'),
      h('p', { class: 'hint' }, '期限切れ → 期限が近い → 定期便 → 先に入荷したもの、の順です。'),
      candidates.length
        ? h('ul', { class: 'list' }, candidates.map((i) => itemRow(i, [
          h('button', {
            class: 'btn small primary', disabled: i.size > free,
            title: i.size > free ? 'カートに入りません' : '',
            onclick: () => { if (moveItem(i, CART)) render(); },
          }, 'カートへ'),
        ])))
        : h('p', { class: 'empty' }, '倉庫に荷物がありません。'),
    ),
  ];
}

// カートから元の棚へ。元の棚が満杯なら荷受け場へ
function returnToShelf(item) {
  const home = item.home && state.shelves.some((s) => s.id === item.home) ? item.home : DOCK;
  item.location = fits(item, home) ? home : DOCK;
}

function itemRow(item, actions) {
  return h('li', {},
    sizeChip(item.size),
    h('div', { class: 'grow' },
      h('div', {}, item.templateId ? '🔁 ' : '', item.title),
      h('div', { class: 'sub' },
        isOverdue(item) && h('span', { class: 'tag warn' }, '期限切れ'),
        item.due && h('span', { class: 'tag' }, `期限 ${dueText(item)}`),
        item.location !== CART && item.location !== SHIPPED && locationName(item.location),
        item.note && ` ・${item.note}`),
    ),
    actions,
  );
}

// ---------- 画面: ④ 出荷 ----------
function renderShipping() {
  const cartItems = itemsAt(CART).sort(pickPriority);
  const shipped = itemsAt(SHIPPED).sort((a, b) => (a.shippedAt < b.shippedAt ? 1 : -1));
  const todayShipped = shipped.filter((i) => i.shippedAt && ymd(new Date(i.shippedAt)) === today());
  const weekAgo = Date.now() - 7 * 24 * 3600 * 1000;
  const weekShipped = shipped.filter((i) => new Date(i.shippedAt).getTime() >= weekAgo);
  const units = (list) => list.reduce((s, i) => s + i.size, 0);

  return [
    h('section', { class: 'panel' },
      h('h2', {}, '🚚 出荷待ち（実行中）'),
      h('p', { class: 'hint' }, '終わったら「出荷」。今日できなかったら棚に戻しましょう。'),
      cartItems.length
        ? h('ul', { class: 'list' }, cartItems.map((i) => itemRow(i, [
          h('button', { class: 'btn small', onclick: () => { returnToShelf(i); save(); render(); } }, '棚に戻す'),
          h('button', {
            class: 'btn small primary',
            onclick: () => { moveItem(i, SHIPPED); render(); toast(`「${i.title}」を出荷しました 🎉`); },
          }, '出荷 ✓'),
        ])))
        : h('p', { class: 'empty' }, '出荷待ちはありません。③ピッキングでカートに入れてください。'),
    ),
    h('section', { class: 'panel' },
      h('h2', {}, '出荷実績'),
      h('div', { class: 'stats' },
        h('div', { class: 'stat' }, h('b', {}, todayShipped.length), h('span', {}, `今日の出荷（${units(todayShipped)}枠）`)),
        h('div', { class: 'stat' }, h('b', {}, weekShipped.length), h('span', {}, `直近7日（${units(weekShipped)}枠）`)),
        h('div', { class: 'stat' }, h('b', {}, storedItems().length), h('span', {}, '在庫（未着手）')),
      ),
      h('div', { style: 'margin-top:12px' },
        shipped.length
          ? h('ul', { class: 'list' }, shipped.slice(0, 30).map((i) => itemRow(i, [
            h('span', { class: 'sub' }, new Date(i.shippedAt).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })),
            h('button', {
              class: 'btn small',
              title: '出荷を取り消してカートに戻す',
              onclick: () => { if (moveItem(i, CART)) render(); },
            }, '取消'),
          ])))
          : h('p', { class: 'empty' }, 'まだ出荷実績はありません。'),
      ),
      shipped.length > 0 && h('button', {
        class: 'btn small danger', style: 'margin-top:8px',
        onclick: () => {
          if (!confirm('出荷済みの記録をすべて削除しますか？')) return;
          state.items = state.items.filter((i) => i.location !== SHIPPED);
          save();
          render();
        },
      }, '出荷記録をクリア'),
    ),
  ];
}

// ---------- 荷物ダイアログ ----------
const dialog = document.getElementById('item-dialog');
const itemForm = document.getElementById('item-form');
let editing = null;

function openItemDialog(item) {
  editing = item;
  const f = itemForm.elements;
  f.title.value = item.title;
  sizeOptions(f.size, item.size);
  f.due.value = item.due || '';
  f.note.value = item.note || '';
  f.location.replaceChildren(
    h('option', { value: DOCK }, '荷受け場'),
    state.shelves.map((s) => h('option', { value: s.id }, `${s.name}（空き ${s.capacity - usedAt(s.id)}）`)),
    h('option', { value: CART }, `ピッキングカート（空き ${state.cartCapacity - usedAt(CART)}）`),
  );
  f.location.value = item.location === SHIPPED ? CART : item.location;
  document.getElementById('item-error').textContent = '';
  dialog.showModal();
}

itemForm.addEventListener('submit', (e) => {
  const action = e.submitter?.value;
  if (!editing || action === 'cancel') return;
  const item = editing;
  if (action === 'delete') {
    if (!confirm(`「${item.title}」を破棄しますか？`)) return e.preventDefault();
    state.items = state.items.filter((i) => i !== item);
    save();
    render();
    return;
  }
  const f = itemForm.elements;
  const next = { ...item, size: Number(f.size.value) };
  const dest = f.location.value;
  if (!fits(next, dest)) {
    e.preventDefault();
    document.getElementById('item-error').textContent = `「${locationName(dest)}」に空きがありません。`;
    return;
  }
  item.title = f.title.value.trim() || item.title;
  item.size = next.size;
  item.due = f.due.value;
  item.note = f.note.value.trim();
  if (dest === CART && item.location !== CART) item.home = item.location;
  item.location = dest;
  delete item.shippedAt;
  save();
  render();
});
dialog.addEventListener('close', () => { editing = null; });

// ---------- ルーティング ----------
const views = {
  inbound: renderInbound,
  storage: renderStorage,
  picking: renderPicking,
  shipping: renderShipping,
};

function render() {
  const main = document.getElementById('view');
  main.replaceChildren(...views[currentView]());
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.view === currentView);
    const counts = {
      inbound: 0,
      storage: itemsAt(DOCK).length,
      picking: 0,
      shipping: itemsAt(CART).length,
    };
    const n = counts[tab.dataset.view];
    tab.querySelector('.badge')?.remove();
    if (n) tab.append(h('span', { class: 'badge tag' }, n));
  });
}

document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    currentView = tab.dataset.view;
    try { localStorage.setItem(STORAGE_KEY + ':view', currentView); } catch (e) { /* ignore */ }
    render();
  });
});
try {
  const v = localStorage.getItem(STORAGE_KEY + ':view');
  if (v && views[v]) currentView = v;
} catch (e) { /* ignore */ }

// 日付が変わったら定期便を入荷（開きっぱなし対策）
let lastDay = today();
setInterval(() => {
  if (today() !== lastDay) {
    lastDay = today();
    if (receiveRecurring()) render();
  }
}, 60 * 1000);

receiveRecurring();
render();
