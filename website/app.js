// LocalChat website: copy buttons and the in-page demo (a laptop and a phone chatting through the host).
// Nothing leaves the page: the other people are scripted.

const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
const wait = (ms) => new Promise((r) => setTimeout(r, reduced ? Math.min(ms, 60) : ms));
const $ = (s, root = document) => root.querySelector(s);

/* Copy buttons: react on click, then write to the clipboard */

for (const box of document.querySelectorAll('[data-copy]')) {
  const btn = $('.copy', box);
  const label = $('.copy-label', btn);
  let timer;
  btn.addEventListener('click', () => {
    btn.classList.add('done');
    label.textContent = 'Copied';
    clearTimeout(timer);
    timer = setTimeout(() => {
      btn.classList.remove('done');
      label.textContent = 'Copy';
    }, 1600);
    copy(box.dataset.copy);
  });
}

function copy(text) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text).catch(() => legacyCopy(text));
  legacyCopy(text);
}

function legacyCopy(text) {
  const t = document.createElement('textarea');
  t.value = text;
  t.style.cssText = 'position:fixed;opacity:0';
  document.body.append(t);
  t.select();
  document.execCommand('copy');
  t.remove();
}

/* "Try it right here": scroll to the demo and put the cursor in the name field */

$('.try-link').addEventListener('click', (e) => {
  e.preventDefault();
  $('#demo').scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
  const field = joined ? $('#msg') : $('#name');
  field.focus({ preventScroll: true });
});

/* Host terminal: the startup block printed by server/cli.ts */

const term = $('#term');
const LINES = [
  ['c-ok', 'LocalChat is running.'],
  ['', ''],
  ['', '  This machine:   <span class="c-url">http://localhost</span>'],
  ['', '  Other devices:  <span class="c-url">http://chat.local</span>'],
  ['', '                  <span class="c-url">http://192.168.1.24</span>'],
  ['', '  Admin:          <span class="c-url">http://localhost/admin</span> (this machine only)'],
  ['', ''],
  ['c-dim', 'Data: /Users/you/.localchat'],
];

async function bootHost() {
  const cmd = 'npx -y @coprimal/localchat@latest';
  term.innerHTML = '<span class="c-dim">$</span> <span class="typed"></span><span class="cursor"></span>';
  const typed = $('.typed', term);
  await wait(500);
  for (const ch of cmd) {
    typed.textContent += ch;
    await wait(55);
  }
  await wait(350);
  $('.cursor', term).remove();
  term.insertAdjacentHTML('beforeend', '\n');
  for (const [cls, html] of LINES) {
    term.insertAdjacentHTML('beforeend', `<span class="${cls}">${html}</span>\n`);
    await wait(70);
  }
  term.append(qr());
}

// A QR-shaped picture, drawn for the demo (not a code to scan)
function qr() {
  const n = 21;
  const grid = document.createElement('div');
  grid.className = 'qr';
  const finder = (x, y) => {
    for (const [fx, fy] of [[0, 0], [n - 7, 0], [0, n - 7]]) {
      const dx = x - fx;
      const dy = y - fy;
      if (dx >= 0 && dx < 7 && dy >= 0 && dy < 7) {
        const edge = dx === 0 || dx === 6 || dy === 0 || dy === 6;
        const core = dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4;
        return edge || core ? 1 : 0;
      }
    }
    return -1;
  };
  let seed = 7;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const cell = document.createElement('i');
      const f = finder(x, y);
      seed = (seed * 9301 + 49297) % 233280;
      if (f === 1 || (f === -1 && seed / 233280 > 0.52)) cell.className = 'on';
      grid.append(cell);
    }
  }
  return grid;
}

/* People and messages */

const PEOPLE = {
  linh: { name: 'Linh Nguyen', initials: 'LN', av: 1 },
  minh: { name: 'Minh Pham', initials: 'MP', av: 2 }, // holds the phone
  an: { name: 'An Le', initials: 'AL', av: 3 },
};

const messages = [];
let nextId = 1;
let joined = false;

const views = {
  laptop: { el: $('#chat-laptop'), me: 'you', items: new Map(), live: false },
  phone: { el: $('#chat-phone'), me: 'minh', items: new Map(), live: false },
};

const time = (d) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// The small part of markdown the demo needs: `code`, **bold**, *italic*, @mentions
function format(text) {
  const parts = escapeHtml(text).split(/(`[^`]+`)/);
  return parts
    .map((p) => {
      if (/^`[^`]+`$/.test(p)) return `<code>${p.slice(1, -1)}</code>`;
      return p
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
        .replace(/(^|\s)@([\w-]+)/g, '$1<span class="mention">@$2</span>');
    })
    .join('');
}

function renderMsg(view, m) {
  const p = m.who === 'you' ? you : PEOPLE[m.who];
  const li = document.createElement('li');
  li.className = 'msg' + (m.who === view.me ? ' mine' : '');
  li.innerHTML = `
    <span class="av" style="background: var(--av-${p.av})">${escapeHtml(p.initials)}</span>
    <span class="who">${escapeHtml(p.name)}<time>${time(m.at)}</time></span>
    <span class="text">${format(m.text)}</span>
    <span class="reacts"></span>`;
  renderReacts(li, m);
  return li;
}

function renderReacts(li, m) {
  $('.reacts', li).innerHTML = Object.entries(m.reacts)
    .map(([e, n]) => `<span class="react">${e} ${n}</span>`)
    .join('');
}

function show(viewName, m, animate = true) {
  const view = views[viewName];
  if (!view.live || view.items.has(m.id)) return;
  const li = renderMsg(view, m);
  if (animate) li.classList.add('new');
  view.items.set(m.id, li);
  const list = $('.msgs', view.el);
  list.append(li);
  list.scrollTop = list.scrollHeight;
}

function openView(viewName) {
  const view = views[viewName];
  view.live = true;
  for (const m of messages) show(viewName, m, false);
}

// Which wire a message crosses, and in which direction, to reach a device
const wires = { laptop: $('.link[data-side="left"] .pulse'), phone: $('.link[data-side="right"] .pulse') };

function pulse(device, inbound) {
  const dot = wires[device];
  // laptop sits left of the host, phone right of it
  const dir = (device === 'laptop') === inbound ? 'go-left' : 'go-right';
  dot.classList.remove('go-left', 'go-right');
  void dot.offsetWidth;
  dot.classList.add(dir);
}

const deviceOf = (who) => (who === 'you' ? 'laptop' : who === 'minh' ? 'phone' : null);

// Post a message: the sender's device shows it at once, the others after it crosses the host
async function post(who, text) {
  const m = { id: nextId++, who, text, at: new Date(), reacts: {} };
  messages.push(m);
  const from = deviceOf(who);
  if (from) {
    show(from, m);
    pulse(from, false);
    await wait(420);
  }
  for (const to of ['laptop', 'phone']) {
    if (to === from || !views[to].live) continue;
    pulse(to, true);
  }
  await wait(420);
  for (const to of ['laptop', 'phone']) if (to !== from) show(to, m);
  return m;
}

async function react(m, emoji) {
  m.reacts[emoji] = (m.reacts[emoji] || 0) + 1;
  for (const to of ['laptop', 'phone']) if (views[to].live) pulse(to, true);
  await wait(420);
  for (const view of Object.values(views)) {
    const li = view.items.get(m.id);
    if (li) renderReacts(li, m);
  }
}

function typing(who, on) {
  for (const view of Object.values(views)) {
    const line = $('.typing', view.el);
    if (!on) line.textContent = '';
    else if (view.me !== who) {
      line.innerHTML = `<span class="dots"><i></i><i></i><i></i></span>${escapeHtml(PEOPLE[who].name.split(' ')[0])} is typing`;
    }
  }
}

// Minh types on the phone: the phone's composer fills in, then sends
async function say(who, text) {
  typing(who, true);
  if (who === 'minh') {
    const box = $('.composer.fake span', views.phone.el);
    box.textContent = '';
    box.style.color = 'var(--ink)';
    for (const ch of text) {
      box.textContent += ch;
      await wait(reduced ? 0 : 28);
    }
    await wait(250);
    box.textContent = 'Message #general';
    box.style.color = '';
  } else {
    await wait(900 + text.length * 18);
  }
  typing(who, false);
  return post(who, text);
}

/* The script */

const ago = (min) => new Date(Date.now() - min * 60000);

// History the server already holds, so anyone who joins early sees it too
messages.push(
  { id: nextId++, who: 'linh', text: 'Morning all. The printer on floor 2 is jammed again, use the one by the kitchen.', at: ago(6), reacts: {} },
  { id: nextId++, who: 'minh', text: 'Thanks. Is anyone ordering lunch today?', at: ago(4), reacts: {} },
);

async function boot() {
  await bootHost();
  pulse('phone', true);
  await wait(420);
  openView('phone');
  await wait(1600);
  const an = await say('an', 'I can. **Pho** or **banh mi**? Reply by 11:30 please.');
  await wait(1200);
  await react(an, '🍜');
}

/* You */

let you = null;
let replying = false;
let sent = 0;

$('#join').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('#name').value.trim().replace(/\s+/g, ' ');
  if (!name) return $('#name').focus();
  const initials = name
    .split(' ')
    .slice(0, 2)
    .map((w) => w[0])
    .join('')
    .toUpperCase();
  you = { name, initials, av: 4 };
  joined = true;

  // The click switches the screen at once
  $('#join').hidden = true;
  const chat = views.laptop.el;
  chat.hidden = false;
  chat.classList.add('enter');
  openView('laptop');
  $('#msg').focus({ preventScroll: true });
  for (const el of document.querySelectorAll('.members')) el.textContent = '4';
  pulse('laptop', false);
  await wait(420);
  pulse('phone', true);
});

$('#composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('#msg');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  sent++;
  const mine = await post('you', text);
  respond(mine, text);
});

function replyTo(text, first) {
  const t = text.toLowerCase();
  const firstName = you.name.split(' ')[0];
  if (first) return ['minh', `Hi ${firstName}! Your message just showed up on my phone.`];
  if (/\bpho\b|phở/.test(t)) return ['an', 'Pho it is. Adding you to the list.'];
  if (/banh ?mi|bánh mì/.test(t)) return ['an', 'Banh mi, good call.'];
  if (/lunch|hungry|food|eat|ăn/.test(t)) return ['an', 'I order at 11:30. **Pho** or **banh mi**?'];
  if (/^(hi|hello|hey|yo|chào|xin chào)\b/.test(t)) return ['linh', `Hey ${firstName} 👋`];
  if (/\?\s*$/.test(t)) return ['linh', 'Not sure. Ask @minh.'];
  const pool = [
    ['minh', 'Try **bold** or `code`, markdown works here.'],
    ['linh', 'Got it 👍'],
    ['an', 'Ha, same here.'],
    ['minh', 'No internet on this Wi-Fi and it still works. Nice.'],
  ];
  return pool[(sent - 2) % pool.length];
}

async function respond(mine, text) {
  if (replying) {
    // Someone still answers with a reaction
    await wait(700);
    return react(mine, '👍');
  }
  replying = true;
  const first = sent === 1;
  const [who, reply] = replyTo(text, first);
  await wait(600);
  if (first) react(mine, '👋');
  await say(who, reply);
  replying = false;
}

boot();
