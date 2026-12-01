// 3D AI 员工总部 — frontend. The scene is the original prototype; state now comes
// live from the Cloudflare Durable Object over a WebSocket instead of a local simulation.
import * as THREE_NS from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { TYPES, SIZES, FLOORS, BOSS, STAFF } from '../shared/roster.ts';

const THREE = { ...THREE_NS, OrbitControls, RoomEnvironment };

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const staff = (id) => (id === 'boss' ? BOSS : STAFF.find((s) => s.id === id));

// ---------- connection ----------
let officeKey = '';
try { officeKey = localStorage.getItem('ai-office-key') || ''; } catch (e) { /* storage blocked */ }

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'content-type': 'application/json', 'x-office-key': officeKey, ...(opts.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) { showGate('口令不对，请重新输入'); throw new Error('unauthorized'); }
  if (!res.ok) throw new Error(body.error || ('HTTP ' + res.status));
  return body;
}

let snap = { tasks: [], events: [], mode: 'demo', model: '' };
let ws = null, wsTimer = null, retry = 0;

function connect() {
  clearTimeout(wsTimer);
  if (ws) { ws.onclose = null; ws.close(); }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(proto + '//' + location.host + '/api/ws?key=' + encodeURIComponent(officeKey));
  ws.onopen = () => { retry = 0; setLive(true); };
  ws.onmessage = (e) => {
    if (e.data === 'pong') return;
    const msg = JSON.parse(e.data);
    if (msg.type === 'snapshot') applySnapshot(msg.data);
  };
  ws.onclose = () => {
    setLive(false);
    // A rejected upgrade (wrong passcode) also lands here; check before retrying.
    api('/api/state').then(applySnapshot).catch(() => {});
    wsTimer = setTimeout(connect, Math.min(15000, 1000 * 2 ** retry++));
  };
}
setInterval(() => { if (ws && ws.readyState === 1) ws.send('ping'); }, 25000);

function setLive(on) {
  $('live').classList.toggle('on', on);
  $('live').lastElementChild.textContent = on ? '实时' : '重连中';
}

function showGate(msg) {
  $('gate').hidden = false;
  $('gate-err').textContent = msg || '';
  $('gate-key').focus();
}
$('gate-form').addEventListener('submit', (e) => {
  e.preventDefault();
  officeKey = $('gate-key').value;
  try { localStorage.setItem('ai-office-key', officeKey); } catch (err) { /* storage blocked */ }
  api('/api/state').then((s) => { $('gate').hidden = true; applySnapshot(s); connect(); }).catch(() => {});
});

async function boot() {
  const cfg = await fetch('/api/config').then((r) => r.json()).catch(() => ({ locked: false, demo: true }));
  if (cfg.locked && !officeKey) { showGate(); return; }
  try { applySnapshot(await api('/api/state')); connect(); } catch (e) { /* gate is shown on 401 */ }
}

// ---------- derived state ----------
const tasksOf = (id) => snap.tasks.filter((t) => t.assignee === id);
function current(id) { return snap.tasks.find((t) => t.assignee === id && t.status === 'working'); }
function queued(id) { return snap.tasks.filter((t) => t.assignee === id && t.status === 'queued'); }
function pending() { return snap.tasks.filter((t) => t.status === 'dispatching'); }
function asks() { return snap.tasks.filter((t) => t.status === 'needs_decision'); }
function floorCounts(f) {
  const ids = STAFF.filter((s) => s.floor === f).map((s) => s.id);
  const ts = snap.tasks.filter((t) => ids.includes(t.assignee));
  return { w: ts.filter((t) => t.status === 'working').length, q: ts.filter((t) => t.status === 'queued').length, d: ts.filter((t) => t.status === 'done').length, n: ids.length };
}
const reportUntil = {}; // staff id -> ms timestamp: walking up to 6F to report a finished task

/** What each employee is doing right now; drives where they stand in the building. */
function activity(id) {
  const ts = tasksOf(id);
  if (ts.some((t) => t.status === 'needs_decision')) return 'asking';
  if ((reportUntil[id] || 0) > Date.now()) return 'reporting';
  if (ts.some((t) => t.status === 'working')) return 'working';
  if (ts.some((t) => t.status === 'stuck')) return 'stuck';
  if (ts.some((t) => t.status === 'queued')) return 'queued';
  return 'idle';
}
const ACT = {
  working: ['工作中', 'working'], queued: ['排队中', 'queued'], stuck: ['卡住了', 'stuck'],
  asking: ['在总管办公室等你决定', 'decide'], reporting: ['去总管办公室汇报', 'done'], idle: ['有空 · 闲逛中', 'idle'],
};
const STATUS = { working: '工作中', queued: '排队中', done: '已完成', dispatching: '总管分派中', needs_decision: '待你决定', stuck: '卡住了' };

let firstSnap = true;
function applySnapshot(next) {
  const prev = new Map(snap.tasks.map((t) => [t.id, t]));
  snap = next;
  for (const t of snap.tasks) {
    const p = prev.get(t.id);
    if (!firstSnap && p && p.status === 'dispatching' && t.status !== 'dispatching' && t.assignee !== 'boss') onDispatched(t);
    if (!firstSnap && p && p.status !== 'done' && t.status === 'done') reportUntil[t.assignee] = Date.now() + 12000;
  }
  firstSnap = false;
  $('mode').textContent = snap.mode === 'demo' ? '演示模式（未接 AI）' : 'Claude · ' + snap.model;
  $('note').textContent = snap.mode === 'demo'
    ? '现在是演示模式：服务器上还没有设置 ANTHROPIC_API_KEY，员工的进度是模拟的，不花钱。设置之后，领航会用 Claude 派单，员工会用 Claude 真正完成任务。'
    : '领航用 Claude 判断谁最适合，员工用 Claude 真正完成任务并实时汇报：开工、完成、卡住、需要你拍板。所有打开这个页面的人看到的是同一个办公室。';
  if (openId) refreshDetail();
  renderAll();
}

// ---------- panel UI ----------
const fType = $('f-type'), fWho = $('f-who'), fTitle = $('f-title'), fDetail = $('f-detail');
fType.add(new Option('自动（总管判断）', ''));
TYPES.forEach((t) => fType.add(new Option(t, t)));
fWho.add(new Option('领航（总管自动分派）', 'boss'));
for (let f = 0; f < 5; f++) {
  const og = document.createElement('optgroup'); og.label = (f + 1) + 'F ' + FLOORS[f].name;
  STAFF.filter((s) => s.floor === f).forEach((s) => og.appendChild(new Option(s.name + ' · ' + s.role, s.id)));
  fWho.appendChild(og);
}
let size = 'm', selected = 'boss', curFloor = -1, lastToast = 0;
$('f-size').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  size = b.dataset.v;
  $('f-size').querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', x === b ? 'true' : 'false'));
});
function toast(msg) { $('toast').textContent = msg; lastToast = performance.now(); }
$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const title = fTitle.value.trim(); if (!title) return;
  const who = fWho.value;
  try {
    await api('/api/tasks', { method: 'POST', body: JSON.stringify({ title, detail: fDetail.value, type: fType.value, size, assignee: who }) });
    fTitle.value = ''; fDetail.value = '';
    toast(who === 'boss' ? '已交给总管领航，正在挑选合适的员工' : '已交给 ' + staff(who).name);
  } catch (err) { toast('没发出去：' + err.message); }
});
$('clear').addEventListener('click', () => api('/api/tasks/done', { method: 'DELETE' }).catch((e) => toast(e.message)));

// ---------- one window, three tabs ----------
const TABS = ['assign', 'tasks', 'log'];
let tab = 'assign';
function showTab(name) {
  tab = name;
  TABS.forEach((n) => {
    $('tab-' + n).setAttribute('aria-selected', String(n === name));
    $('pane-' + n).hidden = n !== name;
  });
}
TABS.forEach((n) => $('tab-' + n).addEventListener('click', () => showTab(n)));
$('st-ask-btn').addEventListener('click', () => { showTab('tasks'); closeDetail(); });
$('asks-hint').addEventListener('click', () => { showTab('tasks'); closeDetail(); });

function setHTML(el, html) { if (el._h !== html) { el.innerHTML = html; el._h = html; return true; } return false; }

function renderAsks() {
  const list = asks();
  $('asks-sec').hidden = list.length === 0 || !!openId;
  $('tasks-badge').hidden = list.length === 0;
  $('tasks-badge').textContent = list.length;
  $('asks-hint').hidden = list.length === 0;
  setHTML($('asks-hint'), '有 <b>' + list.length + '</b> 件事等你拍板，点这里去处理 →');
  const changed = setHTML($('asks'), list.map((t) => {
    const s = staff(t.assignee);
    return '<div class="ask" data-id="' + t.id + '"><div class="who-l">' + esc(s.name) + ' · ' + esc(t.title) + '</div>' +
      '<div class="q">' + esc(t.question) + '</div>' +
      (t.options && t.options.length ? '<div class="opts">' + t.options.map((o) => '<button type="button" class="opt" data-a="' + esc(o) + '">' + esc(o) + '</button>').join('') + '</div>' : '') +
      '<form><input type="text" maxlength="1000" placeholder="或者写下你的决定" aria-label="你的决定"><button class="ghost" type="submit">回复</button></form></div>';
  }).join(''));
  if (!changed) return;
  $('asks').querySelectorAll('.ask').forEach((el) => {
    const send = (answer) => api('/api/tasks/' + el.dataset.id + '/decision', { method: 'POST', body: JSON.stringify({ answer }) }).catch((e) => toast(e.message));
    el.querySelectorAll('.opt').forEach((b) => b.addEventListener('click', () => send(b.dataset.a)));
    el.querySelector('form').addEventListener('submit', (e) => { e.preventDefault(); const v = e.target.querySelector('input').value.trim(); if (v) send(v); });
  });
}

let openId = null, openData = null, detailBusy = false;
function setDetailOpen(on) {
  $('detail-sec').hidden = !on;
  $('list-sec').hidden = on;
  $('asks-sec').hidden = on || asks().length === 0;
}
function openTask(id) { openId = id; openData = null; showTab('tasks'); setDetailOpen(true); refreshDetail(); $('detail-sec').scrollIntoView({ block: 'nearest' }); }
function closeDetail() { openId = null; setDetailOpen(false); }
$('detail-close').addEventListener('click', closeDetail);
async function refreshDetail() {
  const t = snap.tasks.find((x) => x.id === openId);
  if (!t) { closeDetail(); return; }
  const needFetch = !openData || openData.task.id !== t.id || openData.task.status !== t.status;
  if (needFetch && !detailBusy) {
    detailBusy = true;
    try { openData = await api('/api/tasks/' + t.id); } catch (e) { /* keep last */ }
    detailBusy = false;
  }
  renderDetail(t);
}
function renderDetail(t) {
  const s = staff(t.assignee);
  const d = openData && openData.task.id === t.id ? openData : null;
  const changed = setHTML($('detail'),
    '<div class="dh"><b>' + esc(t.title) + '</b><span class="pill p-' + t.status + '">' + STATUS[t.status] + '</span></div>' +
    '<div class="meta">' + esc(s.name) + ' · ' + esc(t.type) + ' · ' + SIZES[t.size].label +
      (t.routeReason ? '<br>总管：' + esc(t.routeReason) : '') +
      (t.summary ? '<br>汇报：' + esc(t.summary) : (t.status === 'working' ? '<br>' + esc(t.note) : '')) +
      (d && d.decisions.length ? '<br>你的决定：' + d.decisions.map(esc).join('；') : '') + '</div>' +
    (t.status === 'stuck' ? '<button class="go" type="button" id="retry">让 TA 再试一次</button>' : '') +
    (d && d.deliverable ? '<pre>' + esc(d.deliverable) + '</pre>' : (t.status === 'done' ? '<div class="empty">没有交付内容。</div>' : '')));
  if (changed && t.status === 'stuck') $('retry').addEventListener('click', () => api('/api/tasks/' + t.id + '/retry', { method: 'POST' }).catch((e) => toast(e.message)));
}

function renderWho() {
  const box = $('who');
  if (selected === 'boss') {
    $('who-h').textContent = '总管';
    box.classList.add('isboss');
    const p = pending();
    const done = snap.tasks.filter((t) => t.status === 'done').length;
    let busiest = 0, bw = -1;
    for (let f = 0; f < 5; f++) { const c = floorCounts(f); if (c.w + c.q > bw) { bw = c.w + c.q; busiest = f; } }
    const idle = STAFF.filter((s) => activity(s.id) === 'idle').map((s) => s.name);
    const changed = setHTML(box,
      '<div class="head"><div class="avatar" style="background:' + BOSS.color + '">领</div>' +
      '<div style="flex:1;min-width:0"><div class="name">领航</div><div class="role">AI 总管 · 6F · 管理 ' + STAFF.length + ' 名员工</div></div>' +
      '<span class="pill p-boss">' + (p.length ? '分派中 ' + p.length : '巡视中') + '</span></div>' +
      '<div class="report">已完成 <b>' + done + '</b> 项任务。' + (asks().length ? '有 <b>' + asks().length + '</b> 件事等你拍板。' : '') +
      '目前' + (bw > 0 ? FLOORS[busiest].name + '最忙（' + bw + ' 项在手）' : '各部门都比较空') + '。' +
      (idle.length ? '有空的：' + idle.map(esc).join('、') + '。' : '所有员工都在忙。') + '</div>' +
      '<div class="depts">' + [4, 3, 2, 1, 0].map((f) => {
        const c = floorCounts(f);
        return '<div class="dept" data-f="' + f + '"><span class="fl">' + (f + 1) + 'F</span><div style="min-width:0"><div>' + FLOORS[f].name + '</div>' +
          '<div class="bar"><i style="width:' + Math.min(100, (c.w / c.n) * 100) + '%;background:var(--gold)"></i></div></div>' +
          '<span class="n">' + c.w + ' 工作 · ' + c.q + ' 排队</span></div>';
      }).join('') + '</div>');
    if (changed) box.querySelectorAll('.dept').forEach((el) => el.addEventListener('click', () => goFloor(+el.dataset.f)));
    return;
  }
  box.classList.remove('isboss');
  $('who-h').textContent = '选中的员工';
  const s = staff(selected);
  const cur = current(s.id), q = queued(s.id), act = activity(s.id);
  const done = snap.tasks.filter((t) => t.assignee === s.id && t.status === 'done').length;
  const other = tasksOf(s.id).find((t) => t.status === 'needs_decision' || t.status === 'stuck');
  setHTML(box,
    '<div class="head"><div class="avatar" style="background:' + s.color + '">' + esc(s.name[0]) + '</div>' +
    '<div style="flex:1;min-width:0"><div class="name">' + esc(s.name) + '</div><div class="role">' + (s.floor + 1) + 'F ' + FLOORS[s.floor].name + ' · ' + esc(s.role) + ' · 已完成 ' + done + ' 项</div></div>' +
    '<span class="pill p-' + (act === 'asking' ? 'needs_decision' : act === 'reporting' ? 'done' : act === 'stuck' ? 'stuck' : act === 'working' ? 'working' : 'idle') + '">' + ACT[act][0] + '</span></div>' +
    '<div class="skills">' + s.skills.map((k) => '<span class="chip">擅长' + esc(k) + '</span>').join('') + '</div>' +
    (cur ? '<div><div style="font-size:13px">' + esc(cur.title) + '</div><div class="m" style="font-size:11px;color:var(--muted)">' + esc(cur.note) + '</div><div class="bar"><i style="width:' + (cur.progress * 100).toFixed(1) + '%;background:' + s.color + '"></i></div></div>'
      : other ? '<div style="font-size:13px">' + esc(other.title) + '：' + esc(other.status === 'stuck' ? other.note : other.question) + '</div>'
      : '<div class="empty">现在没有任务，在办公室里闲逛。可以在下面给 TA 分配一个，或者交给总管来安排。</div>') +
    (q.length ? '<div class="queue"><span>接下来（' + q.length + '）</span>' + q.map((t) => '<span>· ' + esc(t.title) + '</span>').join('') + '</div>' : ''));
}

function renderList() {
  const order = { needs_decision: 0, stuck: 1, dispatching: 2, working: 3, queued: 4, done: 5 };
  const items = snap.tasks.slice().sort((a, b) => order[a.status] - order[b.status] || (b.doneAt || b.createdAt) - (a.doneAt || a.createdAt)).slice(0, 20);
  const changed = setHTML($('list'), items.length ? items.map((t) => {
    const s = staff(t.assignee);
    const who = t.status === 'dispatching' ? '领航 · 总管' : s.name + ' · ' + (s.floor + 1) + 'F';
    return '<div class="item" data-id="' + t.id + '"><span class="dot" style="background:' + s.color + '"></span>' +
      '<div style="min-width:0"><div class="t">' + esc(t.title) + '</div><div class="m">' + esc(who) + ' · ' + esc(t.type) + ' · ' + SIZES[t.size].label + '</div></div>' +
      '<span class="pill p-' + t.status + '">' + (t.status === 'working' ? Math.floor(t.progress * 100) + '%' : STATUS[t.status]) + '</span></div>';
  }).join('') : '<div class="empty">还没有任务。到「派任务」写一个，交给领航试试。</div>');
  if (changed) $('list').querySelectorAll('.item').forEach((el) => el.addEventListener('click', () => openTask(el.dataset.id)));
  $('st-work').textContent = snap.tasks.filter((t) => t.status === 'working').length;
  $('st-queue').textContent = snap.tasks.filter((t) => t.status === 'queued' || t.status === 'dispatching').length;
  $('st-ask').textContent = asks().length;
  $('st-done').textContent = snap.tasks.filter((t) => t.status === 'done').length;
}
function renderLog() {
  const fmt = (ts) => new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  setHTML($('log'), snap.events.slice(-12).reverse().map((e) => '<div>' + fmt(e.ts) + ' <b>' + esc(e.who) + '</b> ' + esc(e.text) + '</div>').join('') || '<div>暂无动态</div>');
}
function renderNav() {
  const nav = $('floors');
  let html = '<button type="button" data-f="-1" aria-pressed="' + (curFloor === -1) + '"><span>全景</span></button>';
  for (let f = 5; f >= 0; f--) {
    const busy = f === 5 ? (pending().length > 0 || asks().length > 0) : floorCounts(f).w > 0;
    html += '<button type="button" data-f="' + f + '" aria-pressed="' + (curFloor === f) + '"><span><b>' + (f + 1) + 'F</b> <span class="lbl">' + FLOORS[f].short + '</span></span><i class="busy' + (busy ? '' : ' off') + '"></i></button>';
  }
  setHTML(nav, html);
}
$('floors').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) goFloor(+b.dataset.f); });
function renderAll() { renderAsks(); renderWho(); renderList(); renderLog(); renderNav(); if (sceneReady) renderTags(); }
function select(id, go) {
  selected = id;
  fWho.value = id; // picking someone in the building pre-fills "交给"
  if (go) showTab('assign');
  if (go) { const f = id === 'boss' ? 5 : (people[id] ? people[id].floorNow : staff(id).floor); if (curFloor !== f) goFloor(f); }
  renderWho(); renderTags();
}
let sceneReady = false;

// ---------- 3D scene (ported from the prototype) ----------
const people = {};
// 6F guest stools in front of 领航's desk, one per employee: 2 rows of 5.
const REPORT_SLOTS = STAFF.map((s, k) => [-4.2 + (k % 5) * 1.6, k < 5 ? 1.0 : 2.5]);
// Bar stools in each floor's pantry corner (front-left, by the left wall).
const PANTRY_SPOTS = [[-10.3, 3.6], [-10.3, 5.0]];
  // ---------- 3D ----------
  const canvas = $('scene'), stage = $('stage');
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.outputEncoding = THREE.sRGBEncoding;
  const scene = new THREE.Scene();
  scene.background = skyTexture();
  scene.fog = new THREE.Fog('#141b2b', 70, 150);
  if (THREE.RoomEnvironment) { const pm = new THREE.PMREMGenerator(renderer); scene.environment = pm.fromScene(new THREE.RoomEnvironment(), 0.04).texture; }
  const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 400);
  const controls = new THREE.OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.maxPolarAngle = Math.PI * 0.47;
  controls.minDistance = 8; controls.maxDistance = 90;
  controls.enablePan = false;

  scene.add(new THREE.HemisphereLight('#c8d4f5', '#3a2e2a', 0.7));
  const moon = new THREE.DirectionalLight('#dfe7ff', 0.55);
  moon.position.set(30, 50, 40); moon.castShadow = true;
  moon.shadow.mapSize.set(2048, 2048);
  Object.assign(moon.shadow.camera, { left: -26, right: 26, top: 30, bottom: -30, near: 1, far: 140 });
  moon.target.position.set(0, 10, 0); scene.add(moon.target);
  scene.add(moon);

  function skyTexture() {
    const c = document.createElement('canvas'); c.width = 4; c.height = 256;
    const g = c.getContext('2d'), gr = g.createLinearGradient(0, 0, 0, 256);
    gr.addColorStop(0, '#0a0f1c'); gr.addColorStop(0.6, '#18213a'); gr.addColorStop(1, '#2d2a3a');
    g.fillStyle = gr; g.fillRect(0, 0, 4, 256);
    const t = new THREE.CanvasTexture(c); t.encoding = THREE.sRGBEncoding; return t;
  }
  function marbleTexture() {
    const c = document.createElement('canvas'); c.width = c.height = 512;
    const g = c.getContext('2d');
    g.fillStyle = '#ece6dc'; g.fillRect(0, 0, 512, 512);
    for (let i = 0; i < 26; i++) {
      g.strokeStyle = 'rgba(120,110,100,' + (0.05 + Math.random() * 0.12) + ')';
      g.lineWidth = 0.5 + Math.random() * 2;
      g.beginPath(); let x = Math.random() * 512, y = Math.random() * 512; g.moveTo(x, y);
      for (let k = 0; k < 6; k++) { x += (Math.random() - 0.3) * 120; y += (Math.random() - 0.5) * 90; g.lineTo(x, y); }
      g.stroke();
    }
    g.strokeStyle = 'rgba(160,140,110,.35)'; g.lineWidth = 2;
    for (let i = 0; i <= 512; i += 128) { g.beginPath(); g.moveTo(i, 0); g.lineTo(i, 512); g.moveTo(0, i); g.lineTo(512, i); g.stroke(); }
    const t = new THREE.CanvasTexture(c); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(4, 2.4); t.encoding = THREE.sRGBEncoding; t.anisotropy = 4; return t;
  }
  function textTexture(lines, w, h, opts) {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const t = new THREE.CanvasTexture(c); t.encoding = THREE.sRGBEncoding;
    t.draw = () => {
      const g = c.getContext('2d'); g.clearRect(0, 0, w, h);
      if (opts.bg) { g.fillStyle = opts.bg; g.fillRect(0, 0, w, h); }
      g.textAlign = 'center'; g.textBaseline = 'middle';
      lines.forEach(([txt, size, color, y, font]) => { g.fillStyle = color; g.font = (font || '700 ') + size + 'px "Noto Sans SC", "Space Grotesk", sans-serif'; g.fillText(txt, w / 2, y); });
      t.needsUpdate = true;
    };
    t.draw(); return t;
  }
  const textures = [];

  const M = (c, o) => new THREE.MeshStandardMaterial(Object.assign({ color: c, roughness: 0.75, envMapIntensity: 0.25 }, o || {}));
  const gold = M('#d9b56c', { metalness: 0.85, roughness: 0.28, envMapIntensity: 1.1, emissive: '#2a1d06', emissiveIntensity: 0.3 });
  const marble = M('#e6e0d6', { map: marbleTexture(), roughness: 0.22, envMapIntensity: 0.18 });
  const wood = M('#3d2a20', { roughness: 0.5 });
  const darkStone = M('#1d2333', { roughness: 0.6 });
  const glassM = new THREE.MeshStandardMaterial({ color: '#8fb6e0', transparent: true, opacity: 0.13, roughness: 0.05, metalness: 0.2, depthWrite: false, side: THREE.DoubleSide });
  const leather = M('#2a2f3d', { roughness: 0.5 });
  const cream = M('#e9dfcf', { roughness: 0.6 });
  const legM = M('#2d3446', { metalness: 0.3, roughness: 0.5 });
  const leafM = M('#3f8f63', { flatShading: true });
  const potM = M('#2b2f3a', { roughness: 0.4, metalness: 0.2 });

  function box(w, h, d, m, x, y, z, parent, shadow) {
    const o = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m); o.position.set(x, y, z);
    if (shadow !== false) { o.castShadow = true; o.receiveShadow = true; }
    parent.add(o); return o;
  }
  function plant(p, x, z, s) {
    s = s || 1;
    const pot = new THREE.Mesh(new THREE.CylinderGeometry(0.32 * s, 0.26 * s, 0.6 * s, 16), potM); pot.position.set(x, 0.3 * s, z); pot.castShadow = true; p.add(pot);
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.32 * s, 0.03, 6, 20), gold); ring.rotation.x = Math.PI / 2; ring.position.set(x, 0.6 * s, z); p.add(ring);
    const leaf = new THREE.Mesh(new THREE.IcosahedronGeometry(0.65 * s, 0), leafM); leaf.position.set(x, 1.15 * s, z); leaf.castShadow = true; p.add(leaf);
  }
  function sofa(p, x, z, rot, color) {
    const g = new THREE.Group(); g.position.set(x, 0, z); g.rotation.y = rot || 0; p.add(g);
    const m = M(color || '#3d3550', { roughness: 0.85 });
    box(2.6, 0.45, 1, m, 0, 0.3, 0, g); box(2.6, 0.7, 0.25, m, 0, 0.75, -0.4, g);
    box(0.25, 0.55, 1, m, -1.3, 0.55, 0, g); box(0.25, 0.55, 1, m, 1.3, 0.55, 0, g);
    box(2.7, 0.06, 1.05, gold, 0, 0.06, 0, g);
    return g;
  }
  function coffeeTable(p, x, z) {
    const top = new THREE.Mesh(new THREE.CylinderGeometry(0.7, 0.7, 0.08, 32), marble); top.position.set(x, 0.45, z); top.castShadow = true; p.add(top);
    const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.2, 0.42, 12), gold); leg.position.set(x, 0.21, z); p.add(leg);
  }
  function rug(p, w, d, x, z, color) {
    const r = new THREE.Mesh(new THREE.BoxGeometry(w, 0.02, d), M(color, { roughness: 0.95 })); r.position.set(x, 0.01, z); r.receiveShadow = true; p.add(r);
    const edge = new THREE.Mesh(new THREE.BoxGeometry(w + 0.12, 0.012, d + 0.12), gold); edge.position.set(x, 0.006, z); p.add(edge);
  }

  // ---------- Anime characters (original chibi designs, toon-shaded with ink outlines) ----------
  const toonGrad = (() => { const d = new Uint8Array([70, 70, 70, 255, 150, 150, 150, 255, 212, 212, 212, 255]); const t = new THREE.DataTexture(d, 3, 1, THREE.RGBAFormat); t.minFilter = t.magFilter = THREE.NearestFilter; t.needsUpdate = true; return t; })();
  const TM = {};
  const tm = c => TM[c] || (TM[c] = new THREE.MeshToonMaterial({ color: c, gradientMap: toonGrad }));
  const inkM = new THREE.MeshBasicMaterial({ color: '#2b1d26', side: THREE.BackSide });
  function part(geo, mat, parent, pos, opts) {
    opts = opts || {};
    const m = new THREE.Mesh(geo, mat);
    if (pos) m.position.set(pos[0], pos[1], pos[2]);
    if (opts.rot) m.rotation.set(opts.rot[0], opts.rot[1], opts.rot[2]);
    if (opts.scale) m.scale.set(opts.scale[0], opts.scale[1], opts.scale[2]);
    m.castShadow = true;
    if (opts.ink !== false) { const o = new THREE.Mesh(geo, inkM); o.scale.setScalar(opts.ink || 1.07); m.add(o); }
    parent.add(m); return m;
  }
  function faceTexture(eye, kind, mouth) {
    const c = document.createElement('canvas'); c.width = c.height = 256;
    const g = c.getContext('2d');
    g.lineCap = 'round'; g.lineJoin = 'round';
    // blush
    g.fillStyle = 'rgba(255,120,140,.35)';
    [[62, 178], [194, 178]].forEach(([x, y]) => { g.beginPath(); g.ellipse(x, y, 22, 9, 0, 0, Math.PI * 2); g.fill(); });
    const eyes = [[84, 138], [172, 138]];
    eyes.forEach(([x, y], k) => {
      const flip = k ? -1 : 1;
      if (kind === 'blink') {
        g.strokeStyle = '#2b1d26'; g.lineWidth = 6;
        g.beginPath(); g.moveTo(x - 24, y + 2); g.quadraticCurveTo(x, y + 14, x + 24, y + 2); g.stroke();
        return;
      }
      if (kind === 'happy') {
        g.strokeStyle = '#2b1d26'; g.lineWidth = 7;
        g.beginPath(); g.moveTo(x - 22, y + 10); g.quadraticCurveTo(x, y - 16, x + 22, y + 10); g.stroke();
        return;
      }
      // sclera
      g.fillStyle = '#ffffff'; g.beginPath(); g.ellipse(x, y + 4, 23, 30, 0, 0, Math.PI * 2); g.fill();
      // iris gradient
      const gr = g.createLinearGradient(0, y - 26, 0, y + 30);
      gr.addColorStop(0, '#1c1424'); gr.addColorStop(0.45, eye); gr.addColorStop(1, '#ffffff');
      g.fillStyle = gr; g.beginPath(); g.ellipse(x + flip * 2, y + 6, 17, 25, 0, 0, Math.PI * 2); g.fill();
      g.fillStyle = '#1a1220'; g.beginPath(); g.ellipse(x + flip * 2, y + 6, 8, 12, 0, 0, Math.PI * 2); g.fill();
      // highlights
      g.fillStyle = '#ffffff'; g.beginPath(); g.ellipse(x - 6, y - 5, 7, 9, -0.3, 0, Math.PI * 2); g.fill();
      g.beginPath(); g.arc(x + 7, y + 18, 3.5, 0, Math.PI * 2); g.fill();
      // upper lash line + flick
      g.strokeStyle = '#2b1d26'; g.lineWidth = 7;
      g.beginPath(); g.moveTo(x - 26 * flip, y - 12); g.quadraticCurveTo(x, y - 34, x + 26 * flip, y - 18); g.lineTo(x + 31 * flip, y - 24); g.stroke();
      // brow
      g.lineWidth = 4; g.beginPath(); g.moveTo(x - 16, y - 50); g.quadraticCurveTo(x, y - 57, x + 16, y - 50); g.stroke();
    });
    // mouth
    g.strokeStyle = '#7a2b3a'; g.fillStyle = '#c94a5e'; g.lineWidth = 4;
    if (kind === 'happy' || mouth === 'open') { g.beginPath(); g.moveTo(114, 196); g.quadraticCurveTo(128, 218, 142, 196); g.closePath(); g.fill(); g.stroke(); }
    else if (mouth === 'cat') { g.beginPath(); g.moveTo(114, 198); g.quadraticCurveTo(121, 206, 128, 198); g.quadraticCurveTo(135, 206, 142, 198); g.stroke(); }
    else { g.beginPath(); g.moveTo(118, 200); g.quadraticCurveTo(128, 207, 138, 200); g.stroke(); }
    const t = new THREE.CanvasTexture(c); t.encoding = THREE.sRGBEncoding; return t;
  }

  function makeChar(sp) {
    const body = new THREE.Group();
    const R = 0.34;
    const skin = tm(sp.skin || '#ffe2d2'), hairM = tm(sp.hair), top = tm(sp.outfit), low = tm(sp.bottom || '#2c2f45'), acc = tm(sp.accent || '#ffffff');
    // torso + hips
    part(new THREE.CapsuleGeometry(0.19, 0.2, 6, 16), top, body, [0, 0.32, 0], { scale: [1.08, 1, 0.82] });
    part(new THREE.CylinderGeometry(0.2, 0.25, 0.16, 18), low, body, [0, 0.1, 0]);
    part(new THREE.CylinderGeometry(0.055, 0.06, 0.1, 10), skin, body, [0, 0.53, 0], { ink: false });
    // collar + chest detail
    part(new THREE.TorusGeometry(0.1, 0.03, 8, 20), tm('#ffffff'), body, [0, 0.5, 0], { rot: [Math.PI / 2, 0, 0], ink: false });
    if (sp.tie) part(new THREE.BoxGeometry(0.06, 0.2, 0.03), tm(sp.tie), body, [0, 0.38, -0.16], { ink: false });
    else { [-1, 1].forEach(s => part(new THREE.ConeGeometry(0.05, 0.11, 4), acc, body, [s * 0.05, 0.46, -0.15], { rot: [0, 0, s * Math.PI / 2], ink: false })); part(new THREE.SphereGeometry(0.03, 8, 6), acc, body, [0, 0.46, -0.16], { ink: false }); }
    // buttons
    [0.34, 0.24].forEach(y => part(new THREE.SphereGeometry(0.016, 6, 4), tm('#f4e8c8'), body, [0, y, -0.165], { ink: false }));
    if (sp.cape) part(new THREE.BoxGeometry(0.5, 0.62, 0.03), tm(sp.cape), body, [0, 0.2, 0.17], { rot: [0.12, 0, 0] });
    // arms (pivot at shoulder)
    const arms = [];
    [-1, 1].forEach(s => {
      const pv = new THREE.Group(); pv.position.set(s * 0.25, 0.46, 0); pv.rotation.z = s * 0.1; body.add(pv);
      part(new THREE.CapsuleGeometry(0.06, 0.24, 4, 10), top, pv, [0, -0.15, 0]);
      part(new THREE.CylinderGeometry(0.07, 0.07, 0.05, 10), tm('#ffffff'), pv, [0, -0.3, 0], { ink: false });
      part(new THREE.SphereGeometry(0.065, 12, 10), skin, pv, [0, -0.36, 0]);
      arms.push(pv);
    });
    // legs (seated: thighs forward, shins down)
    [-1, 1].forEach(s => {
      part(new THREE.CapsuleGeometry(0.075, 0.24, 4, 10), low, body, [s * 0.1, 0.06, -0.17], { rot: [Math.PI / 2, 0, 0] });
      part(new THREE.CapsuleGeometry(0.062, 0.28, 4, 10), tm(sp.legs || '#f4efe8'), body, [s * 0.1, -0.18, -0.34]);
      part(new THREE.BoxGeometry(0.12, 0.08, 0.2), tm(sp.shoes || '#3a2a2a'), body, [s * 0.1, -0.4, -0.38]);
    });
    // head
    const head = new THREE.Group(); head.position.y = 0.86; body.add(head);
    part(new THREE.SphereGeometry(R, 32, 24), skin, head, [0, 0, 0], { scale: [1, 0.96, 0.98], ink: 1.05 });
    [-1, 1].forEach(s => part(new THREE.SphereGeometry(0.06, 10, 8), skin, head, [s * R * 0.97, -0.03, 0], { ink: false }));
    const texOpen = faceTexture(sp.eye, 'open', sp.mouth), texBlink = faceTexture(sp.eye, 'blink', sp.mouth), texHappy = faceTexture(sp.eye, 'happy', sp.mouth);
    const faceM = new THREE.MeshBasicMaterial({ map: texOpen, transparent: true });
    const face = new THREE.Mesh(new THREE.SphereGeometry(R * 1.004, 32, 24, Math.PI * 1.5 - 0.7, 1.4, Math.PI / 2 - 0.55, 1.1), faceM);
    face.scale.set(1, 0.96, 0.98); head.add(face);
    // hair: cap + back + bangs + side locks
    part(new THREE.SphereGeometry(R * 1.08, 32, 16, 0, Math.PI * 2, 0, Math.PI * 0.4), hairM, head, [0, 0.01, 0], { ink: 1.05 });
    part(new THREE.SphereGeometry(R * 1.09, 32, 18, Math.PI * 0.5 - Math.PI * 0.56, Math.PI * 1.12, 0, Math.PI * 0.8), hairM, head, [0, 0, 0], { ink: 1.04 });
    for (let k = -2; k <= 2; k++) {
      const a = k * 0.32;
      part(new THREE.ConeGeometry(0.1, 0.18, 5), hairM, head, [Math.sin(a) * R * 0.97, R * 0.5, -Math.cos(a) * R * 0.97], { rot: [Math.PI + 0.35, a, -a * 0.35], scale: [1, 1, 0.55], ink: 1.08 });
    }
    const lockLen = sp.style === 'bob' ? 0.34 : 0.24;
    [-1, 1].forEach(s => part(new THREE.CapsuleGeometry(0.06, lockLen, 4, 8), hairM, head, [s * R * 0.9, -0.12 - (lockLen - 0.24) / 2, -R * 0.3], { rot: [0.1, 0, s * 0.12], scale: [1, 1, 0.6], ink: 1.1 }));
    const st = sp.style;
    if (st === 'ponytail') {
      part(new THREE.SphereGeometry(0.06, 10, 8), acc, head, [0, 0.12, R * 1.02], { ink: false });
      part(new THREE.CapsuleGeometry(0.1, 0.42, 6, 10), hairM, head, [0, -0.18, R * 1.2], { rot: [-0.35, 0, 0], scale: [1, 1, 0.8] });
    } else if (st === 'twintail') {
      [-1, 1].forEach(s => {
        part(new THREE.SphereGeometry(0.055, 10, 8), acc, head, [s * R * 0.92, R * 0.35, R * 0.35], { ink: false });
        part(new THREE.CapsuleGeometry(0.09, 0.5, 6, 10), hairM, head, [s * R * 1.25, -0.1, R * 0.4], { rot: [0, 0, s * 0.3] });
      });
    } else if (st === 'long') {
      part(new THREE.CapsuleGeometry(0.28, 0.45, 6, 14), hairM, head, [0, -0.38, R * 0.62], { scale: [1.05, 1, 0.35] });
    } else if (st === 'bob') {
      part(new THREE.SphereGeometry(R * 1.12, 24, 14, Math.PI * 0.5 - Math.PI * 0.4, Math.PI * 0.8, Math.PI * 0.35, Math.PI * 0.35), hairM, head, [0, -0.02, 0], { ink: 1.03 });
    } else if (st === 'bun') {
      part(new THREE.SphereGeometry(R * 0.42, 18, 14), hairM, head, [0, R * 0.95, R * 0.45]);
      part(new THREE.TorusGeometry(R * 0.3, 0.025, 6, 18), acc, head, [0, R * 0.78, R * 0.38], { rot: [Math.PI / 2 - 0.5, 0, 0], ink: false });
    } else if (st === 'spiky') {
      for (let k = 0; k < 7; k++) {
        const a = (k / 7) * Math.PI * 2;
        part(new THREE.ConeGeometry(0.09, 0.24, 5), hairM, head, [Math.sin(a) * R * 0.55, R * 0.88, Math.cos(a) * R * 0.55 + 0.05], { rot: [Math.cos(a) * 0.8, 0, -Math.sin(a) * 0.8] });
      }
    } else if (st === 'swept') {
      part(new THREE.SphereGeometry(R * 0.7, 18, 12), hairM, head, [0.06, R * 0.86, 0.02], { scale: [1.3, 0.45, 1.2], rot: [0, 0, -0.2] });
    }
    if (sp.ahoge) part(new THREE.TorusGeometry(0.1, 0.018, 6, 14, Math.PI * 1.3), hairM, head, [0.02, R * 1.15, 0], { rot: [0, Math.PI / 2, 0.4], ink: false });
    // accessories
    (sp.acc || []).forEach(a => {
      if (a === 'glasses') {
        const gm = tm(sp.glassColor || '#3a2a3a');
        [-1, 1].forEach(s => part(new THREE.TorusGeometry(0.075, 0.012, 6, 20), gm, head, [s * 0.115, -0.04, -R * 0.99], { ink: false }));
        part(new THREE.BoxGeometry(0.07, 0.014, 0.014), gm, head, [0, -0.03, -R * 1.0], { ink: false });
      } else if (a === 'headset') {
        const hm = tm('#2a2f3d');
        part(new THREE.TorusGeometry(R * 1.14, 0.022, 6, 28, Math.PI), hm, head, [0, 0, 0.02], { ink: false });
        [-1, 1].forEach(s => part(new THREE.CylinderGeometry(0.08, 0.08, 0.06, 14), hm, head, [s * R * 1.12, -0.02, 0.02], { rot: [0, 0, Math.PI / 2], ink: false }));
        part(new THREE.CapsuleGeometry(0.012, 0.22, 4, 6), hm, head, [R * 0.85, -0.16, -0.18], { rot: [1.2, 0.4, 0], ink: false });
        part(new THREE.SphereGeometry(0.025, 8, 6), tm(sp.eye), head, [R * 0.55, -0.22, -0.3], { ink: false });
      } else if (a === 'beret') {
        part(new THREE.CylinderGeometry(R * 1.0, R * 1.06, 0.1, 24), acc, head, [0.04, R * 0.88, 0.02], { rot: [0.15, 0, -0.25] });
        part(new THREE.CylinderGeometry(0.015, 0.015, 0.07, 6), acc, head, [0.08, R * 1.05, 0.02], { ink: false });
      } else if (a === 'clip') {
        part(new THREE.BoxGeometry(0.12, 0.04, 0.03), acc, head, [R * 0.55, R * 0.48, -R * 0.75], { rot: [0, 0.5, 0.4], ink: false });
        part(new THREE.SphereGeometry(0.035, 8, 6), tm('#fff2a8'), head, [R * 0.48, R * 0.52, -R * 0.82], { ink: false });
      } else if (a === 'ribbon') {
        [-1, 1].forEach(s => part(new THREE.ConeGeometry(0.08, 0.16, 4), acc, head, [s * 0.09, R * 0.98, 0.08], { rot: [0, 0, s * Math.PI / 2] }));
        part(new THREE.SphereGeometry(0.035, 8, 6), acc, head, [0, R * 0.98, 0.08], { ink: false });
      } else if (a === 'cap') {
        part(new THREE.SphereGeometry(R * 1.1, 24, 12, 0, Math.PI * 2, 0, Math.PI * 0.42), acc, head, [0, 0.03, 0], { ink: 1.04 });
        part(new THREE.CylinderGeometry(0.22, 0.22, 0.025, 20, 1, false, Math.PI * 0.5, Math.PI), acc, head, [0, R * 0.45, -R * 0.95], { rot: [-0.15, 0, 0], ink: false });
      }
    });
    // floating holo tablet (used by the manager)
    let holo = null;
    if (sp.holo) {
      holo = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.32), new THREE.MeshBasicMaterial({ color: '#ffd98a', transparent: true, opacity: 0.55, side: THREE.DoubleSide, blending: THREE.AdditiveBlending, depthWrite: false }));
      holo.position.set(0.32, 0.62, -0.42); holo.rotation.x = -0.5; body.add(holo);
    }
    const faceAPI = { mat: faceM, open: texOpen, blink: texBlink, happy: texHappy, next: 2 + Math.random() * 3, t: 0 };
    return { body, head, arms, face: faceAPI, holo };
  }
  // ---------- 阿码 is a rigged robot (Xbot from the three.js examples, by mixamo.com) ----------
  // He blends idle / walk / run, plus additive poses: nodding when he reports, slumping when stuck.
  const XBOT_ID = 'a';
  function makeXbot() {
    const body = new THREE.Group();
    // stand-ins so the shared animation code (head / arms / face) has something to move
    const head = new THREE.Group(), arms = [new THREE.Group(), new THREE.Group()];
    const face = { mat: new THREE.MeshBasicMaterial(), open: null, blink: null, happy: null, next: Infinity, t: 0 };
    const bot = { mixer: null, base: {}, add: {} };
    new GLTFLoader().load('/models/xbot.glb', (gltf) => {
      const m = gltf.scene;
      m.scale.setScalar(0.95); m.position.y = -0.68; // body sits at seat height; put his feet on the floor
      m.rotation.y = Math.PI; // the model faces +z; our characters face -z
      m.traverse((o) => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
      body.add(m);
      bot.mixer = new THREE.AnimationMixer(m);
      const clip = (n) => gltf.animations.find((a) => a.name === n);
      ['idle', 'walk', 'run'].forEach((n) => { const a = bot.mixer.clipAction(clip(n)); a.setEffectiveWeight(n === 'idle' ? 1 : 0); a.play(); bot.base[n] = a; });
      [['sad_pose', true], ['agree', false]].forEach(([n, pose]) => {
        let c = clip(n);
        if (pose) c = THREE.AnimationUtils.subclip(c, n, 2, 3, 30);
        THREE.AnimationUtils.makeClipAdditive(c);
        const a = bot.mixer.clipAction(c); a.setEffectiveWeight(0); a.play(); bot.add[n] = a;
      });
    }, undefined, () => { /* model missing: he just stays invisible-free (empty group) */ });
    return { body, head, arms, face, holo: null, bot };
  }
  function stepXbot(bot, dt, state) {
    if (!bot.mixer) return;
    const want = { idle: state.walking ? 0 : 1, walk: state.walking && state.stroll ? 1 : 0, run: state.walking && !state.stroll ? 1 : 0 };
    const k = Math.min(1, dt * 6);
    for (const n in bot.base) { const a = bot.base[n]; a.setEffectiveWeight(a.getEffectiveWeight() + (want[n] - a.getEffectiveWeight()) * k); }
    const addWant = { sad_pose: state.stuck ? 1 : 0, agree: state.happy ? 1 : 0 };
    for (const n in bot.add) { const a = bot.add[n]; a.setEffectiveWeight(a.getEffectiveWeight() + (addWant[n] - a.getEffectiveWeight()) * k); }
    bot.mixer.update(dt);
  }

  function updateFace(f, dt, happy) {
    f.next -= dt;
    let tex = f.open;
    if (happy) tex = f.happy;
    else if (f.next < 0) { tex = f.blink; if (f.next < -0.13) f.next = 2.5 + Math.random() * 3.5; }
    if (f.mat.map !== tex) { f.mat.map = tex; f.mat.needsUpdate = true; }
  }
  const LOOKS = {
    e: { hair: '#ff9ec7', style: 'twintail', outfit: '#b9a3f0', bottom: '#3d3366', accent: '#ff5d8f', acc: ['headset'], mouth: 'open' },
    g: { hair: '#8fa3c8', style: 'bob', outfit: '#a7b2f5', bottom: '#2d3560', accent: '#5d7bff', acc: ['headset', 'clip'] },
    a: { hair: '#2e3557', style: 'spiky', outfit: '#5b8fe8', bottom: '#2c2f45', accent: '#ffd25e', acc: ['glasses'], ahoge: true, legs: '#2c2f45', shoes: '#e8e8f0' },
    h: { hair: '#3fb8b8', style: 'short', outfit: '#2f3b52', bottom: '#20283a', accent: '#4fd1d9', acc: [], ahoge: true, legs: '#20283a', shoes: '#4fd1d9', mouth: 'cat' },
    b: { hair: '#ffb3c9', style: 'long', outfit: '#fff0f4', bottom: '#e8668e', accent: '#d94a74', acc: ['beret'] },
    i: { hair: '#ff8a4c', style: 'bob', outfit: '#ffcf9e', bottom: '#8a4a2c', accent: '#ff5e3a', acc: ['clip'], mouth: 'open' },
    c: { hair: '#1f1a24', style: 'ponytail', outfit: '#f2b648', bottom: '#3b2a1e', accent: '#c23a3a', acc: [] },
    j: { hair: '#f5d36a', style: 'bun', outfit: '#fff6d8', bottom: '#6b5a3a', accent: '#e0a23a', acc: ['glasses'], glassColor: '#b07a2a', mouth: 'cat' },
    d: { hair: '#4fb07a', style: 'short', outfit: '#e9f5ee', bottom: '#2f5a44', accent: '#2f8a5a', acc: ['glasses'], tie: '#2f8a5a', legs: '#2f5a44', shoes: '#3a2a2a' },
    f: { hair: '#b07a4a', style: 'ponytail', outfit: '#9be27a', bottom: '#3b4a2c', accent: '#f2f2f2', acc: ['cap'], mouth: 'open' },
    boss: { hair: '#b9c2e0', style: 'swept', outfit: '#1f2540', bottom: '#151a2c', accent: '#d9b56c', acc: ['glasses'], glassColor: '#d9b56c', tie: '#a3243a', cape: '#5a1a2a', legs: '#151a2c', shoes: '#2a1d1a', holo: true, eye: '#d9a040' },
  };

  const spinners = [];
  // ---------- Detail props ----------
  const keyTex = (() => { const c = document.createElement('canvas'); c.width = 256; c.height = 96; const g = c.getContext('2d'); g.fillStyle = '#1b1f2b'; g.fillRect(0, 0, 256, 96); g.fillStyle = '#d9dce6'; for (let r = 0; r < 4; r++) for (let k = 0; k < 14; k++) g.fillRect(6 + k * 17.6 + (r % 2) * 4, 6 + r * 22, 14, 17); g.fillRect(60, 6 + 4 * 22 - 2, 130, 0); const t = new THREE.CanvasTexture(c); t.encoding = THREE.sRGBEncoding; return t; })();
  const keyM = new THREE.MeshStandardMaterial({ map: keyTex, roughness: 0.6 });
  const paperM = M('#f7f3ea', { roughness: 0.9 });
  const ceramic = M('#f4f1ec', { roughness: 0.3 });
  function deskProps(g, color) {
    box(0.95, 0.04, 0.32, keyM, -0.05, 1.07, -0.5, g, false);
    const mouse = new THREE.Mesh(new THREE.SphereGeometry(0.07, 12, 8), M('#e8e8ee', { roughness: 0.3 })); mouse.scale.set(0.8, 0.45, 1.2); mouse.position.set(0.62, 1.07, -0.5); g.add(mouse);
    const mug = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.065, 0.16, 16), ceramic); mug.position.set(-0.95, 1.13, -0.55); mug.castShadow = true; g.add(mug);
    const handle = new THREE.Mesh(new THREE.TorusGeometry(0.045, 0.014, 6, 12), ceramic); handle.position.set(-0.87, 1.13, -0.55); g.add(handle);
    const coffee = new THREE.Mesh(new THREE.CircleGeometry(0.065, 16), M('#4a2c1c')); coffee.rotation.x = -Math.PI / 2; coffee.position.set(-0.95, 1.2, -0.55); g.add(coffee);
    [0, 1, 2].forEach(k => { const pp = box(0.42, 0.012, 0.56, paperM, 0.85 + k * 0.01, 1.06 + k * 0.012, -1.0, g, false); pp.rotation.y = 0.15 * k - 0.1; });
    // desk lamp: base, arm, shade, glowing bulb
    const lamp = new THREE.Group(); lamp.position.set(-1.0, 1.05, -1.15); g.add(lamp);
    const lb = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.12, 0.04, 16), gold); lamp.add(lb);
    const la = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.015, 0.55, 6), gold); la.position.set(0.08, 0.27, 0); la.rotation.z = -0.3; lamp.add(la);
    const sh = new THREE.Mesh(new THREE.ConeGeometry(0.13, 0.16, 16, 1, true), M('#1d2433', { side: THREE.DoubleSide })); sh.position.set(0.2, 0.55, 0.05); sh.rotation.z = -0.6; lamp.add(sh);
    const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.05, 10, 8), new THREE.MeshBasicMaterial({ color: '#ffe6b0' })); bulb.position.set(0.24, 0.5, 0.05); lamp.add(bulb);
    // little succulent + nameplate
    const sp = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.05, 0.08, 12), M(color, { roughness: 0.4 })); sp.position.set(1.12, 1.09, -0.45); g.add(sp);
    const sl = new THREE.Mesh(new THREE.IcosahedronGeometry(0.07, 0), leafM); sl.position.set(1.12, 1.17, -0.45); g.add(sl);
    box(0.36, 0.08, 0.02, gold, 0.3, 1.09, -0.27, g, false);
  }
  function artTexture(seed) {
    const c = document.createElement('canvas'); c.width = 256; c.height = 320; const g = c.getContext('2d');
    const pal = [['#e9dccb', '#c9a45c', '#7a1f2b', '#203050'], ['#dfe6ef', '#3a6ea5', '#d9b56c', '#1d2433'], ['#efe2e6', '#c9667e', '#3f6b4f', '#d9b56c']][seed % 3];
    g.fillStyle = pal[0]; g.fillRect(0, 0, 256, 320);
    g.fillStyle = pal[1]; g.beginPath(); g.arc(90 + seed * 30, 120, 70, 0, Math.PI * 2); g.fill();
    g.fillStyle = pal[2]; g.fillRect(40, 190, 180, 26); g.fillRect(150, 60, 22, 200);
    g.strokeStyle = pal[3]; g.lineWidth = 5; g.beginPath(); g.moveTo(20, 280); g.bezierCurveTo(90, 220, 160, 320, 236, 250); g.stroke();
    const t = new THREE.CanvasTexture(c); t.encoding = THREE.sRGBEncoding; return t;
  }
  function wallArt(room, x, y, z, seed, rotY) {
    const g = new THREE.Group(); g.position.set(x, y, z); g.rotation.y = rotY || 0; room.add(g);
    box(1.5, 1.85, 0.06, gold, 0, 0, 0, g, false);
    const pic = new THREE.Mesh(new THREE.PlaneGeometry(1.3, 1.65), new THREE.MeshBasicMaterial({ map: artTexture(seed), toneMapped: false })); pic.position.z = 0.035; g.add(pic);
  }
  function sconce(room, x, z, rotY) {
    const g = new THREE.Group(); g.position.set(x, 2.3, z); g.rotation.y = rotY || 0; room.add(g);
    box(0.08, 0.4, 0.06, gold, 0, 0, 0, g, false);
    const glow = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.07, 0.22, 12), new THREE.MeshBasicMaterial({ color: '#ffe2a8' })); glow.position.set(0, 0.12, 0.14); g.add(glow);
  }
  function chandelier(parent, x, y, z, s) {
    const g = new THREE.Group(); g.position.set(x, y, z); g.scale.setScalar(s || 1); parent.add(g);
    const rod = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.02, 0.6, 6), gold); rod.position.y = 0.3; g.add(rod);
    [0.9, 0.6].forEach((r, k) => {
      const ring = new THREE.Mesh(new THREE.TorusGeometry(r, 0.03, 8, 40), gold); ring.rotation.x = Math.PI / 2; ring.position.y = -k * 0.35; g.add(ring);
      const n = k ? 8 : 12;
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        const cr = new THREE.Mesh(new THREE.OctahedronGeometry(0.07, 0), new THREE.MeshBasicMaterial({ color: '#fff3d6' }));
        cr.position.set(Math.cos(a) * r, -k * 0.35 - 0.15, Math.sin(a) * r); cr.scale.y = 1.8; g.add(cr);
      }
    });
    const core = new THREE.Mesh(new THREE.SphereGeometry(0.18, 16, 12), new THREE.MeshBasicMaterial({ color: '#ffe6b0' })); core.position.y = -0.5; g.add(core);
    spinners.push(g);
    return g;
  }

  // ---------- Building ----------
  const H = 4, W = 24, D = 14;
  const floorsG = [], facades = [], clickable = [], rooms = [];

  function buildFloor(i) {
    const fg = new THREE.Group(); fg.position.y = i * H; scene.add(fg); floorsG.push(fg);
    // slab
    const slab = box(W, 0.3, D, marble, 0, 0.15, 0, fg, false); slab.receiveShadow = true;
    box(W + 0.3, 0.32, 0.18, gold, 0, 0.16, D / 2 + 0.05, fg, false);
    box(0.18, 0.32, D + 0.3, gold, W / 2 + 0.05, 0.16, 0, fg, false);
    // walls: back + left solid wood, front + right glass
    const back = box(W, H, 0.25, wood, 0, H / 2, -D / 2, fg, false); back.receiveShadow = true;
    box(W, 0.08, 0.05, gold, 0, 1.1, -D / 2 + 0.15, fg, false);
    const left = box(0.25, H, D, wood, -W / 2, H / 2, 0, fg, false); left.receiveShadow = true;
    box(0.05, 0.08, D, gold, -W / 2 + 0.15, 1.1, 0, fg, false);
    const fac = new THREE.Group(); fg.add(fac); facades.push(fac);
    const gf = new THREE.Mesh(new THREE.PlaneGeometry(W, H - 0.3), glassM); gf.position.set(0, 0.3 + (H - 0.3) / 2, D / 2); fac.add(gf);
    const gr = new THREE.Mesh(new THREE.PlaneGeometry(D, H - 0.3), glassM); gr.rotation.y = Math.PI / 2; gr.position.set(W / 2, 0.3 + (H - 0.3) / 2, 0); fac.add(gr);
    for (let x = -W / 2; x <= W / 2 + 0.01; x += 4) box(0.1, H, 0.1, gold, x, H / 2, D / 2, fac, false);
    for (let z = -D / 2; z <= D / 2 + 0.01; z += 3.5) box(0.1, H, 0.1, gold, W / 2, H / 2, z, fac, false);
    // ceiling light panels
    const lightM = new THREE.MeshBasicMaterial({ color: '#ffe8c2' });
    for (let x = -8; x <= 8; x += 8) { const l = new THREE.Mesh(new THREE.PlaneGeometry(4, 0.4), lightM); l.rotation.x = Math.PI / 2; l.position.set(x, H - 0.02, 0); fg.add(l); }
    const dlM = new THREE.MeshBasicMaterial({ color: '#fff1d6' });
    for (let x = -10; x <= 10; x += 4) for (let z = -4.5; z <= 4.5; z += 4.5) { const d = new THREE.Mesh(new THREE.CircleGeometry(0.16, 16), dlM); d.rotation.x = Math.PI / 2; d.position.set(x, H - 0.02, z); fg.add(d); }
    box(W - 0.3, 0.12, 0.04, gold, 0, 0.36, -D / 2 + 0.14, fg, false);
    box(0.04, 0.12, D - 0.3, gold, -W / 2 + 0.14, 0.36, 0, fg, false);
    const pl = new THREE.PointLight('#ffe6c4', 0.55, 22, 1.6); pl.position.set(0, H - 0.6, 1); fg.add(pl);
    // department sign
    const tex = textTexture([[(i + 1) + 'F', 96, '#d9b56c', 70, '500 '], [FLOORS[i].name, 92, '#f4ead6', 190]], 1024, 256, {});
    textures.push(tex);
    const sign = new THREE.Mesh(new THREE.PlaneGeometry(7, 1.75), new THREE.MeshBasicMaterial({ map: tex, transparent: true }));
    sign.position.set(i === 5 ? 7 : -3, i === 5 ? 3.3 : 2.7, -D / 2 + 0.14); fg.add(sign);
    // elevator shaft segment
    const shaft = new THREE.Mesh(new THREE.BoxGeometry(2.2, H, 2.2), glassM); shaft.position.set(-10, H / 2, -4.8); fg.add(shaft);
    [[-1.1, -1.1], [1.1, -1.1], [-1.1, 1.1], [1.1, 1.1]].forEach(([dx, dz]) => box(0.08, H, 0.08, gold, -10 + dx, H / 2, -4.8 + dz, fg, false));
    const room = new THREE.Group(); room.position.y = 0.3; fg.add(room);
    return room;
  }

  function desk(room, s, x, z) {
    const g = new THREE.Group(); g.position.set(x, 0, z); room.add(g);
    box(2.6, 0.1, 1.3, M('#3a2618', { roughness: 0.35 }), 0, 1.0, -0.9, g);
    box(2.64, 0.03, 1.34, gold, 0, 0.94, -0.9, g, false);
    box(2.4, 0.9, 0.06, wood, 0, 0.5, -1.5, g);
    [-1.2, 1.2].forEach(lx => box(0.07, 0.95, 1.2, wood, lx, 0.47, -0.9, g));
    box(0.08, 0.35, 0.08, legM, 0, 1.22, -1.25, g);
    box(1.5, 0.9, 0.07, M('#141824'), 0, 1.85, -1.28, g);
    const screenM = new THREE.MeshStandardMaterial({ color: '#0e1320', emissive: new THREE.Color(s.color), emissiveIntensity: 0.1, roughness: 0.4 });
    const screen = new THREE.Mesh(new THREE.PlaneGeometry(1.38, 0.78), screenM); screen.position.set(0, 1.85, -1.24); g.add(screen);
    const lines = [];
    for (let k = 0; k < 4; k++) {
      const ln = new THREE.Mesh(new THREE.PlaneGeometry(0.3 + Math.random() * 0.6, 0.05), new THREE.MeshBasicMaterial({ color: s.color, transparent: true, opacity: 0 }));
      ln.position.set(-0.2, 2.1 - k * 0.15, -1.235); g.add(ln); lines.push(ln);
    }
    deskProps(g, s.color);
    // chair
    const isBot = s.id === XBOT_ID;
    if (!isBot) { // the robot works standing up, so his desk has no chair
      const seat = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.5, 0.14, 20), leather); seat.position.set(0, 0.6, 0.3); seat.castShadow = true; g.add(seat);
      const post = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.55, 8), gold); post.position.set(0, 0.3, 0.3); g.add(post);
    }
    const look = Object.assign({ eye: s.color }, LOOKS[s.id]);
    const r = isBot ? makeXbot() : makeChar(look);
    r.body.scale.setScalar(isBot ? 1 : 1.15); r.body.position.set(x, 0.68, isBot ? z + 0.45 : z + 0.3); room.add(r.body);
    const ring = new THREE.Mesh(new THREE.RingGeometry(0.75, 0.9, 40), new THREE.MeshBasicMaterial({ color: '#d9b56c', transparent: true, opacity: 0.95, side: THREE.DoubleSide }));
    ring.rotation.x = -Math.PI / 2; ring.position.set(x, 0.03, z + 0.3); ring.visible = false; room.add(ring);
    const hit = new THREE.Mesh(new THREE.BoxGeometry(1.6, 2.8, 2.2), new THREE.MeshBasicMaterial({ visible: false }));
    hit.position.set(0, 1.3, -0.2); hit.userData.id = s.id; hit.userData.floor = s.floor; g.add(hit); clickable.push(hit);
    const tag = document.createElement('div'); tag.className = 'tag';
    tag.addEventListener('click', () => select(s.id, true));
    $('tags').appendChild(tag);
    const mark = statusMark(); mark.position.set(0, 1.55, 0); r.body.add(mark);
    const bodyHit = new THREE.Mesh(new THREE.BoxGeometry(0.9, 1.6, 0.9), new THREE.MeshBasicMaterial({ visible: false }));
    bodyHit.position.y = 0.4; bodyHit.userData.id = s.id; r.body.add(bodyHit); clickable.push(bodyHit);
    people[s.id] = { body: r.body, head: r.head, arms: r.arms, face: r.face, bot: r.bot, screenM, lines, ring, tag, mark, phase: Math.random() * 6, floor: s.floor, floorNow: s.floor,
      seat: { floor: s.floor, x, z: isBot ? z + 0.45 : z + 0.3, rot: 0 }, at: { floor: s.floor, x, z: z + 0.3 }, path: [], goal: '', hideT: 0, moving: false };
  }

  const ROOM_DECOR = [
    room => { // lobby
      const recep = box(4.4, 1.1, 1.0, marble, 6.5, 0.55, 2.8, room); box(4.5, 0.08, 1.1, gold, 6.5, 1.12, 2.8, room);
      const ft = new THREE.Mesh(new THREE.CylinderGeometry(1.2, 1.3, 0.5, 32), marble); ft.position.set(7.5, 0.25, -2.6); ft.castShadow = true; room.add(ft);
      const wtr = new THREE.Mesh(new THREE.CylinderGeometry(1.05, 1.05, 0.05, 32), M('#5aa6d6', { roughness: 0.1, emissive: '#1d4b6b', emissiveIntensity: 0.6 })); wtr.position.set(7.5, 0.5, -2.6); room.add(wtr);
      const orb = new THREE.Mesh(new THREE.IcosahedronGeometry(0.45, 1), gold); orb.position.set(7.5, 1.1, -2.6); orb.userData.spin = true; room.add(orb); spinners.push(orb);
      sofa(room, 2.8, 4.8, Math.PI, '#3b3346'); plant(room, 10.8, 5.8); plant(room, 10.8, -5.8);
      rug(room, 7, 3.6, -3, 1.2, '#2c3550');
      chandelier(room, 4, H - 1.0, 1.5, 1.1);
    },
    room => { rug(room, 9, 4.2, -2.5, 0.6, '#1f3048'); meetingTable(room, 7.5, -1); plant(room, 10.8, 5.8); plant(room, 4, -5.8); },
    room => { rug(room, 9, 4.2, -2.5, 0.6, '#3a2436'); easel(room, 7, -3); sofa(room, 7.5, 3.6, -Math.PI / 2, '#5a2f3e'); plant(room, 10.8, 5.8); },
    room => { rug(room, 9, 4.2, -2.5, 0.6, '#38301d'); shelf(room, 7, -6.5); sofa(room, 7.5, 2.8, Math.PI, '#33402f'); coffeeTable(room, 7.5, 1.2); plant(room, 10.8, 5.8); },
    room => { rug(room, 9, 4.2, -2.5, 0.6, '#1d3a33'); meetingTable(room, 7.5, -1); plant(room, 10.8, 5.8); plant(room, 4, -5.8); },
  ];
  function meetingTable(room, x, z) {
    box(3.6, 0.1, 1.8, marble, x, 0.85, z, room); box(0.3, 0.8, 0.3, gold, x - 1.2, 0.4, z, room); box(0.3, 0.8, 0.3, gold, x + 1.2, 0.4, z, room);
    [[-1, -1.3], [0, -1.3], [1, -1.3], [-1, 1.3], [0, 1.3], [1, 1.3]].forEach(([dx, dz]) => { const c = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.3, 0.5, 14), leather); c.position.set(x + dx * 1.1, 0.25, z + dz); c.castShadow = true; room.add(c); });
  }
  function easel(room, x, z) {
    box(0.08, 2.2, 0.08, wood, x - 0.6, 1.1, z, room); box(0.08, 2.2, 0.08, wood, x + 0.6, 1.1, z, room);
    box(1.6, 1.1, 0.05, M('#f4ede0'), x, 1.6, z + 0.06, room);
    box(1.0, 0.5, 0.02, M('#ff8fb1', { emissive: '#ff8fb1', emissiveIntensity: 0.15 }), x - 0.15, 1.65, z + 0.1, room, false);
  }
  function shelf(room, x, z) {
    box(4, 3, 0.5, wood, x, 1.5, z, room);
    const cols = ['#7a1f2b', '#d9b56c', '#2c4a6b', '#3f6b4f', '#e9dfcf'];
    for (let r = 0; r < 4; r++) for (let k = 0; k < 9; k++) box(0.25 + Math.random() * 0.1, 0.5, 0.3, M(cols[(r + k) % 5]), x - 1.7 + k * 0.42, 0.35 + r * 0.72, z + 0.15, room, false);
  }

  // floors 1-5 (departments)
  for (let i = 0; i < 5; i++) {
    const room = buildFloor(i);
    rooms[i] = room;
    const list = STAFF.filter(s => s.floor === i);
    list.forEach((s, k) => desk(room, s, k === 0 ? -6 : -0.5, 1.4));
    ROOM_DECOR[i](room); pantry(room);
    wallArt(room, 3.2, 1.9, -D / 2 + 0.16, i); if (i !== 3 && i !== 4 && i !== 1) wallArt(room, 5.2, 1.9, -D / 2 + 0.16, i + 1);
    wallArt(room, -W / 2 + 0.16, 1.9, -0.2, i + 2, Math.PI / 2);
    sconce(room, -9, -D / 2 + 0.16); sconce(room, 1.6, -D / 2 + 0.16);
  }
  // 6F executive office
  const bossRoom = buildFloor(5); rooms[5] = bossRoom;
  // guest stools where employees sit when they come up to report or ask
  REPORT_SLOTS.forEach(([x, z]) => { const st = new THREE.Mesh(new THREE.CylinderGeometry(0.42, 0.42, 0.14, 18), leather); st.position.set(x, 0.6, z); st.castShadow = true; bossRoom.add(st); const pp = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 0.55, 8), gold); pp.position.set(x, 0.3, z); bossRoom.add(pp); });
  rug(bossRoom, 12, 7, -1, 0, '#3a1f26');
  box(4.6, 0.12, 1.8, M('#2a1a12', { roughness: 0.3 }), -1, 1.05, -1.3, bossRoom);
  box(4.7, 0.04, 1.9, gold, -1, 0.98, -1.3, bossRoom, false);
  box(4.4, 0.95, 0.1, wood, -1, 0.5, -0.45, bossRoom); box(4.4, 0.06, 0.12, gold, -1, 0.8, -0.4, bossRoom, false);
  const throne = new THREE.Group(); throne.position.set(-1, 0, -3.2); bossRoom.add(throne);
  box(1.3, 0.2, 1.1, leather, 0, 0.6, 0, throne); box(1.3, 1.9, 0.2, leather, 0, 1.4, -0.55, throne); box(1.36, 0.06, 0.24, gold, 0, 2.36, -0.55, throne, false);
  const bossBot = makeChar(LOOKS.boss);
  bossBot.body.scale.setScalar(1.35); bossBot.body.position.set(-1, 0.72, -3.0); bossBot.body.rotation.y = Math.PI; bossRoom.add(bossBot.body);
  const bossRing = new THREE.Mesh(new THREE.RingGeometry(1.0, 1.15, 48), new THREE.MeshBasicMaterial({ color: '#d9b56c', transparent: true, opacity: 0.95, side: THREE.DoubleSide }));
  bossRing.rotation.x = -Math.PI / 2; bossRing.position.set(-1, 0.03, -3.0); bossRoom.add(bossRing);
  const bossHit = new THREE.Mesh(new THREE.BoxGeometry(2, 3.4, 2.4), new THREE.MeshBasicMaterial({ visible: false }));
  bossHit.position.set(-1, 1.6, -2.8); bossHit.userData.id = 'boss'; bossHit.userData.floor = 5; bossRoom.add(bossHit); clickable.push(bossHit);
  // wall of screens showing every department
  const wallCanvas = document.createElement('canvas'); wallCanvas.width = 1024; wallCanvas.height = 384;
  const wallTex = new THREE.CanvasTexture(wallCanvas); wallTex.encoding = THREE.sRGBEncoding;
  const wallScreen = new THREE.Mesh(new THREE.PlaneGeometry(8, 3), new THREE.MeshBasicMaterial({ map: wallTex }));
  wallScreen.position.set(-1, 2.0, -D / 2 + 0.2); bossRoom.add(wallScreen);
  box(8.3, 3.3, 0.06, gold, -1, 2.0, -D / 2 + 0.12, bossRoom, false);
  function drawWall() {
    const g = wallCanvas.getContext('2d');
    g.fillStyle = '#0c1220'; g.fillRect(0, 0, 1024, 384);
    g.fillStyle = '#d9b56c'; g.font = '700 30px "Noto Sans SC", sans-serif'; g.textAlign = 'left'; g.textBaseline = 'middle';
    g.fillText('运营总览', 36, 36);
    g.fillStyle = '#949cb0'; g.font = '500 22px "Noto Sans SC", sans-serif';
    g.fillText('待分派 ' + pending().length + '   待决定 ' + asks().length + '   已完成 ' + snap.tasks.filter(t => t.status === 'done').length, 520, 36);
    for (let f = 4; f >= 0; f--) {
      const y = 84 + (4 - f) * 60, c = floorCounts(f);
      g.fillStyle = '#ece9e2'; g.font = '500 24px "Noto Sans SC", sans-serif'; g.fillText((f + 1) + 'F ' + FLOORS[f].name, 36, y + 16);
      g.fillStyle = '#1f2839'; g.fillRect(330, y + 6, 560, 22);
      g.fillStyle = '#6aa8ff'; g.fillRect(330, y + 6, 560 * Math.min(1, c.w / c.n), 22);
      g.fillStyle = '#c49bff'; g.fillRect(330 + 560 * Math.min(1, c.w / c.n), y + 6, Math.min(560 * (1 - c.w / c.n), 560 * c.q / 4), 22);
      g.fillStyle = '#949cb0'; g.fillText(c.w + '/' + c.n, 910, y + 16);
    }
    wallTex.needsUpdate = true;
  }
  sofa(bossRoom, 7.5, 3.2, Math.PI, '#5a2430'); sofa(bossRoom, 10.2, 0.6, -Math.PI / 2, '#5a2430'); coffeeTable(bossRoom, 7.6, 1.2);
  shelf(bossRoom, 7.5, -6.5);
  chandelier(bossRoom, -1, H - 1.0, 0.5, 1.2);
  wallArt(bossRoom, -W / 2 + 0.16, 1.9, 2.5, 4, Math.PI / 2); sconce(bossRoom, -6.2, -D / 2 + 0.16); sconce(bossRoom, 4.2, -D / 2 + 0.16);
  // whisky cart
  box(1.2, 0.06, 0.6, gold, -8.5, 0.9, -5.6, bossRoom); box(1.2, 0.06, 0.6, gold, -8.5, 0.4, -5.6, bossRoom);
  [0, 1, 2].forEach(k => { const b = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.08, 0.32, 12), M(['#7a3a1a', '#2c4a2c', '#c9a45c'][k], { roughness: 0.1, transparent: true, opacity: 0.85 })); b.position.set(-8.9 + k * 0.4, 1.1, -5.6); bossRoom.add(b); });
  plant(bossRoom, 10.8, 5.8, 1.2); plant(bossRoom, -8, 5.8, 1.2);
  // globe on a stand
  const globe = new THREE.Mesh(new THREE.SphereGeometry(0.45, 24, 16), M('#2c5a85', { roughness: 0.4, emissive: '#10283f', emissiveIntensity: 0.6 })); globe.position.set(3, 1.3, -3.8); bossRoom.add(globe); spinners.push(globe);
  const gring = new THREE.Mesh(new THREE.TorusGeometry(0.55, 0.03, 8, 32), gold); gring.position.copy(globe.position); gring.rotation.y = 0.4; bossRoom.add(gring);
  box(0.1, 0.85, 0.1, gold, 3, 0.42, -3.8, bossRoom);
  const bossTag = document.createElement('div'); bossTag.className = 'tag boss';
  bossTag.addEventListener('click', () => select('boss', true));
  $('tags').appendChild(bossTag);
  people.boss = { body: bossBot.body, head: bossBot.head, arms: bossBot.arms, face: bossBot.face, ring: bossRing, tag: bossTag, floor: 5, floorNow: 5, phase: 0 };

  // roof
  const roof = new THREE.Group(); roof.position.y = 6 * H; scene.add(roof);
  box(W + 0.6, 0.5, D + 0.6, darkStone, 0, 0.25, 0, roof);
  box(W + 0.8, 0.12, D + 0.8, gold, 0, 0.5, 0, roof, false);
  [[0, D / 2 + 0.2, W + 0.6, 0.2], [0, -D / 2 - 0.2, W + 0.6, 0.2]].forEach(([x, z, w, d]) => box(w, 0.9, d, darkStone, x, 0.95, z, roof));
  [[W / 2 + 0.2, 0], [-W / 2 - 0.2, 0]].forEach(([x, z]) => box(0.2, 0.9, D + 0.6, darkStone, x, 0.95, z, roof));
  const pad = new THREE.Mesh(new THREE.CylinderGeometry(4, 4, 0.08, 48), M('#2a3042')); pad.position.set(5, 0.54, 0); roof.add(pad);
  const padRing = new THREE.Mesh(new THREE.TorusGeometry(3.6, 0.08, 8, 64), new THREE.MeshBasicMaterial({ color: '#d9b56c' })); padRing.rotation.x = Math.PI / 2; padRing.position.set(5, 0.6, 0); roof.add(padRing);
  const hTex = textTexture([['H', 200, '#d9b56c', 128]], 256, 256, {});
  const hMark = new THREE.Mesh(new THREE.PlaneGeometry(3, 3), new THREE.MeshBasicMaterial({ map: hTex, transparent: true })); hMark.rotation.x = -Math.PI / 2; hMark.position.set(5, 0.6, 0); roof.add(hMark);
  for (let k = 0; k < 4; k++) { box(2.4, 0.5, 1.2, wood, -9 + k * 2.8, 0.75, -4.6, roof); const b = new THREE.Mesh(new THREE.IcosahedronGeometry(0.7, 0), leafM); b.position.set(-9 + k * 2.8, 1.3, -4.6); b.castShadow = true; roof.add(b); }
  const crown = textTexture([['AI 员工总部', 120, '#d9b56c', 128]], 1024, 256, {});
  textures.push(crown);
  const crownSign = new THREE.Mesh(new THREE.PlaneGeometry(10, 2.5), new THREE.MeshBasicMaterial({ map: crown, transparent: true, side: THREE.DoubleSide }));
  crownSign.position.set(-4, 2.4, D / 2 + 0.3); roof.add(crownSign);
  box(10.4, 0.1, 0.1, gold, -4, 1.1, D / 2 + 0.3, roof, false);
  const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.2, 12, 10), new THREE.MeshBasicMaterial({ color: '#ff5d5d' })); beacon.position.set(-11, 3, -6); roof.add(beacon);
  box(0.1, 2.4, 0.1, legM, -11, 1.7, -6, roof);

  // elevator car
  const car = box(1.9, 3.0, 1.9, M('#d9b56c', { metalness: 0.5, roughness: 0.3, emissive: '#5a4314', emissiveIntensity: 0.5 }), -10, 0, -4.8, scene, false);

  // ground plaza, entrance and city
  const ground = new THREE.Mesh(new THREE.CircleGeometry(150, 64), M('#151b28', { roughness: 0.95 })); ground.rotation.x = -Math.PI / 2; ground.position.y = -0.01; ground.receiveShadow = true; scene.add(ground);
  const plaza = box(W + 16, 0.12, D + 16, M('#262c3a', { roughness: 0.8 }), 2, 0.0, 4, scene, false); plaza.receiveShadow = true;
  box(8, 0.1, 9, M('#7a1f2b', { roughness: 0.9 }), 0, 0.06, D / 2 + 4.5, scene, false);
  const canopy = new THREE.Group(); scene.add(canopy);
  box(8, 0.2, 2.2, gold, 0, 3.4, D / 2 + 1.1, canopy, false);
  [-3.8, 3.8].forEach(x => box(0.18, 3.4, 0.18, gold, x, 1.7, D / 2 + 2.1, canopy, false));
  for (let k = 0; k < 6; k++) {
    const x = -14 + k * 5.6 + (k > 2 ? 4 : -4), z = D / 2 + 9;
    const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.2, 1.4, 8), wood); trunk.position.set(x, 0.7, z); trunk.castShadow = true; scene.add(trunk);
    const crownT = new THREE.Mesh(new THREE.IcosahedronGeometry(1.1, 0), leafM); crownT.position.set(x, 2.1, z); crownT.castShadow = true; scene.add(crownT);
    const lampPost = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 3, 8), legM); lampPost.position.set(x + 2.8, 1.5, z - 1); scene.add(lampPost);
    const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.16, 10, 8), new THREE.MeshBasicMaterial({ color: '#ffe2a8' })); bulb.position.set(x + 2.8, 3.05, z - 1); scene.add(bulb);
  }
  const winM = new THREE.MeshBasicMaterial({ color: '#2a3550' });
  const winLit = new THREE.MeshBasicMaterial({ color: '#c9a86a' });
  for (let k = 0; k < 22; k++) {
    const a = Math.PI * 0.95 + (k / 22) * Math.PI * 1.15, r = 60 + (k % 3) * 14;
    const h = 10 + Math.random() * 34, w = 6 + Math.random() * 6;
    const b = box(w, h, w, M('#1a2133', { roughness: 0.9 }), Math.cos(a) * r, h / 2, Math.sin(a) * r, scene, false);
    for (let j = 0; j < 6; j++) { const wl = new THREE.Mesh(new THREE.PlaneGeometry(0.8, 0.6), Math.random() < 0.4 ? winLit : winM); wl.position.set((Math.random() - 0.5) * w * 0.8, (Math.random() - 0.5) * h * 0.8, w / 2 + 0.02); b.add(wl); }
    b.lookAt(0, h / 2, 0);
  }


  // ---------- Pantry (where idle employees hang out) ----------
  function pantry(room) {
    box(0.7, 1.0, 3.6, wood, -11.45, 0.5, 4.3, room);
    box(0.76, 0.06, 3.66, marble, -11.45, 1.03, 4.3, room, false);
    box(0.5, 0.55, 0.45, M('#1d2433', { metalness: 0.6, roughness: 0.3 }), -11.5, 1.33, 3.0, room);
    const led = new THREE.Mesh(new THREE.PlaneGeometry(0.2, 0.08), new THREE.MeshBasicMaterial({ color: '#5ed39a' })); led.rotation.y = Math.PI / 2; led.position.set(-11.24, 1.45, 3.0); room.add(led);
    [3.8, 4.4, 5.0].forEach((z, k) => { const c = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.06, 0.14, 12), ceramic); c.position.set(-11.4, 1.13, z + k * 0.05); room.add(c); });
    const bowl = new THREE.Mesh(new THREE.SphereGeometry(0.22, 16, 8, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2), gold); bowl.position.set(-11.45, 1.28, 5.7); room.add(bowl);
    [-0.08, 0.08].forEach((d, k) => { const f = new THREE.Mesh(new THREE.SphereGeometry(0.08, 10, 8), M(k ? '#ff9f6b' : '#e8d35a')); f.position.set(-11.45 + d, 1.26, 5.7 + d); room.add(f); });
    PANTRY_SPOTS.forEach(([x, z]) => {
      const st = new THREE.Mesh(new THREE.CylinderGeometry(0.36, 0.36, 0.1, 16), leather); st.position.set(x, 0.6, z); st.castShadow = true; room.add(st);
      const pp = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.06, 0.55, 8), gold); pp.position.set(x, 0.3, z); room.add(pp);
    });
  }

  // A floating "!" (stuck) or "?" (waiting for your decision) above a head.
  function statusMark() {
    const mk = (ch, color) => {
      const c = document.createElement('canvas'); c.width = c.height = 128;
      const g = c.getContext('2d');
      g.fillStyle = color; g.beginPath(); g.arc(64, 64, 54, 0, Math.PI * 2); g.fill();
      g.fillStyle = '#10141f'; g.font = '900 86px "Space Grotesk", sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(ch, 64, 70);
      const t = new THREE.CanvasTexture(c); t.encoding = THREE.sRGBEncoding; return t;
    };
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: mk('?', '#d9b56c'), depthTest: false, transparent: true }));
    sp.userData.tex = { asking: sp.material.map, stuck: mk('!', '#ff6b6b') };
    sp.scale.setScalar(0.42); sp.visible = false; sp.renderOrder = 5;
    return sp;
  }

  // ---------- Walking around the building ----------
  const ELEVATOR = { x: -10, z: -3.2 };
  const aisleZ = (f) => (f === 5 ? 3.6 : 3.0);
  // Places on a department floor where someone with free time strolls to.
  // rot: 0 faces the back wall, PI faces the windows, PI/2 faces the left wall.
  const WANDER_SPOTS = [
    { x: PANTRY_SPOTS[0][0], z: PANTRY_SPOTS[0][1], rot: Math.PI / 2, pantry: true },
    { x: PANTRY_SPOTS[1][0], z: PANTRY_SPOTS[1][1], rot: Math.PI / 2, pantry: true },
    { x: -7.5, z: 6.0, rot: Math.PI }, { x: -3.5, z: 6.0, rot: Math.PI }, { x: 0.5, z: 6.0, rot: Math.PI }, { x: -5.5, z: 4.8, rot: Math.PI },
    { x: -10.4, z: -0.2, rot: Math.PI / 2 }, // painting on the left wall
    { x: 2.6, z: -5.4, rot: 0 }, // painting on the back wall
    { x: -3.2, z: 2.6, rot: -Math.PI / 2, chat: true }, // between the two desks, chatting
  ];
  // Per-person stroll state: which spot they are heading to and how long they linger there.
  const strolls = {};
  function stroll(id) { return strolls[id] || (strolls[id] = { spot: -1, linger: 0, breakIn: 25 + Math.random() * 50, onBreak: false }); }
  function pickSpot(id) {
    const s = staff(id), st = stroll(id);
    const taken = new Set(STAFF.filter(o => o.floor === s.floor && o.id !== id).map(o => stroll(o.id).spot));
    const free = WANDER_SPOTS.map((_, k) => k).filter(k => k !== st.spot && !taken.has(k));
    // the pantry is the favourite hangout
    const weighted = free.flatMap(k => (WANDER_SPOTS[k].pantry ? [k, k] : [k]));
    st.spot = weighted[Math.floor(Math.random() * weighted.length)];
    st.linger = WANDER_SPOTS[st.spot].pantry ? 7 + Math.random() * 8 : 4 + Math.random() * 6;
  }
  function spotFor(id, act) {
    const p = people[id], s = staff(id), st = stroll(id);
    if (act === 'asking' || act === 'reporting') { const [x, z] = REPORT_SLOTS[STAFF.indexOf(s)]; return { floor: 5, x, z: id === XBOT_ID ? z + 0.6 : z, rot: 0, key: 'report' }; } // the robot stands behind his stool
    const free = act === 'idle' || act === 'queued';
    if (free || (act === 'working' && st.onBreak)) {
      if (st.spot < 0) pickSpot(id);
      const w = WANDER_SPOTS[st.spot];
      return { floor: s.floor, x: w.x, z: w.z, rot: w.rot, key: 'stroll' };
    }
    return { ...p.seat, rot: act === 'working' ? 0 : Math.PI, key: 'desk' };
  }
  /** After someone reaches where they were going: decide whether to stroll on, take a break, or go back to work. */
  function tickStroll(id, act, arrived, dt) {
    const st = stroll(id);
    if (reduce) { st.onBreak = false; return; }
    if (act === 'idle' || act === 'queued') {
      st.onBreak = false;
      if (arrived) { st.linger -= dt; if (st.linger <= 0) pickSpot(id); }
    } else if (act === 'working') {
      if (st.onBreak) {
        if (arrived) { st.linger -= dt; if (st.linger <= 0) { st.onBreak = false; st.spot = -1; st.breakIn = 40 + Math.random() * 60; } }
      } else if (arrived) {
        st.breakIn -= dt;
        // now and then a working employee gets up for a drink and comes straight back
        if (st.breakIn <= 0) { st.onBreak = true; st.spot = Math.random() < 0.5 ? 0 : 1; st.linger = 3 + Math.random() * 3; }
      }
    } else { st.onBreak = false; st.spot = -1; }
  }
  function planPath(from, to) {
    const path = [];
    const near = (a, b) => Math.hypot(a.x - b.x, a.z - b.z) < 0.05;
    if (from.floor === to.floor) {
      const az = aisleZ(from.floor);
      if (Math.abs(from.x - to.x) > 1) { path.push({ floor: from.floor, x: from.x, z: az }, { floor: from.floor, x: to.x, z: az }); }
      path.push({ floor: to.floor, x: to.x, z: to.z });
      return path.filter((w, i) => i === path.length - 1 || !near(w, from));
    }
    const a1 = aisleZ(from.floor), a2 = aisleZ(to.floor);
    path.push({ floor: from.floor, x: from.x, z: a1 }, { floor: from.floor, x: ELEVATOR.x, z: a1 }, { floor: from.floor, ...ELEVATOR });
    path.push({ floor: to.floor, ...ELEVATOR, ride: true });
    path.push({ floor: to.floor, x: ELEVATOR.x, z: a2 }, { floor: to.floor, x: to.x, z: a2 }, { floor: to.floor, x: to.x, z: to.z });
    return path;
  }
  function moveTo(p, floor) {
    rooms[floor].add(p.body); rooms[floor].add(p.ring);
    p.floorNow = floor; p.at.floor = floor;
  }
  function stepWalk(p, dt) {
    if (p.hideT > 0) { p.hideT -= dt; p.body.visible = p.hideT <= 0; return true; }
    const w = p.path[0];
    if (!w) return false;
    if (w.ride) { moveTo(p, w.floor); p.at.x = w.x; p.at.z = w.z; p.path.shift(); p.hideT = reduce ? 0 : 0.9; p.body.visible = false; return true; }
    const dx = w.x - p.at.x, dz = w.z - p.at.z, dist = Math.hypot(dx, dz), sp = (p.stroll ? 2.2 : 3.4) * dt;
    if (dist > 0.001) p.body.rotation.y = Math.atan2(-dx, -dz);
    if (dist <= sp) { p.at.x = w.x; p.at.z = w.z; p.path.shift(); } else { p.at.x += dx / dist * sp; p.at.z += dz / dist * sp; }
    return true;
  }

  // ---------- Flights (manager → employee) ----------
  const orbTex = (() => { const c = document.createElement('canvas'); c.width = c.height = 64; const g = c.getContext('2d'); const gr = g.createRadialGradient(32, 32, 0, 32, 32, 32); gr.addColorStop(0, 'rgba(255,236,190,1)'); gr.addColorStop(0.3, 'rgba(217,181,108,.8)'); gr.addColorStop(1, 'rgba(217,181,108,0)'); g.fillStyle = gr; g.fillRect(0, 0, 64, 64); return new THREE.CanvasTexture(c); })();
  const flights = [];
  function worldAnchor(id, out) { const p = people[id]; p.body.getWorldPosition(out); out.y += id === 'boss' ? 2.4 : 2.07; return out; }
  function onDispatched(task) {
    if (!people[task.assignee]) return;
    const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: orbTex, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }));
    sp.scale.setScalar(1.4); scene.add(sp);
    const p0 = worldAnchor('boss', new THREE.Vector3()); p0.y -= 1;
    const p2 = worldAnchor(task.assignee, new THREE.Vector3()); p2.y -= 1;
    const p1 = p0.clone().lerp(p2, 0.5).add(new THREE.Vector3(14, 3, 12));
    flights.push({ to: task.assignee, sp, p0, p1, p2, t: 0 });
  }
  function stepFlights(dt) {
    for (let k = flights.length - 1; k >= 0; k--) {
      const f = flights[k]; f.t += dt / 2.0;
      const t = Math.min(1, f.t), a = 1 - t;
      f.sp.position.set(a * a * f.p0.x + 2 * a * t * f.p1.x + t * t * f.p2.x, a * a * f.p0.y + 2 * a * t * f.p1.y + t * t * f.p2.y, a * a * f.p0.z + 2 * a * t * f.p1.z + t * t * f.p2.z);
      f.sp.visible = curFloor < 0 || people[f.to].floorNow <= curFloor || t < 0.9;
      if (t >= 1) { scene.remove(f.sp); flights.splice(k, 1); }
    }
  }

  // ---------- Camera & floors ----------
  let camAnim = null;
  function presets(f) {
    const narrow = stage.clientWidth < 600;
    if (f < 0) return { t: new THREE.Vector3(0, 12, 0), p: narrow ? new THREE.Vector3(44, 30, 56) : new THREE.Vector3(34, 22, 42) };
    const y = f * H;
    const tx = f === 5 ? -2 : -5;
    if (f === 5) return { t: new THREE.Vector3(tx, y + 1.4, 0.5), p: narrow ? new THREE.Vector3(tx + 10, y + 13, 18) : new THREE.Vector3(tx + 9, y + 8.5, 14) };
    return { t: new THREE.Vector3(tx, y + 1.2, 1.5), p: narrow ? new THREE.Vector3(tx + 6, y + 14, 20) : new THREE.Vector3(tx + 5, y + 9.5, 16) };
  }
  function goFloor(f) {
    curFloor = f;
    floorsG.forEach((g, i) => { g.visible = f < 0 || i <= f; });
    roof.visible = f < 0;
    facades.forEach((g, i) => { g.visible = !(f >= 0 && i === f); });
    canopy.visible = f !== 0;
    const to = presets(f);
    camAnim = { t: 0, fromT: controls.target.clone(), fromP: camera.position.clone(), toT: to.t, toP: to.p };
    renderNav(); renderTags();
  }

  // picking
  const ray = new THREE.Raycaster(), ptr = new THREE.Vector2();
  let downAt = null;
  canvas.addEventListener('pointerdown', e => { downAt = [e.clientX, e.clientY]; });
  canvas.addEventListener('pointerup', e => {
    if (!downAt || Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) > 6) return;
    const r = canvas.getBoundingClientRect();
    ptr.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ptr, camera);
    const vis = clickable.filter(h => { let o = h; while (o) { if (!o.visible) return false; o = o.parent; } return true; });
    const hit = ray.intersectObjects(vis, false)[0];
    if (hit) select(hit.object.userData.id, true);
  });

  // floor tags (overview)
  const ftags = FLOORS.map((fl, i) => {
    const el = document.createElement('div'); el.className = 'ftag';
    el.addEventListener('click', () => goFloor(i));
    $('tags').appendChild(el); return el;
  });

  function renderTags() {
    STAFF.forEach(s => {
      const p = people[s.id];
      const cur = current(s.id), q = queued(s.id).length, act = activity(s.id);
      const other = tasksOf(s.id).find(t => t.status === (act === 'asking' ? 'needs_decision' : 'stuck'));
      const line = cur ? cur.title : act === 'asking' && other ? '等你决定：' + other.title : act === 'stuck' && other ? '卡住：' + other.title : ACT[act][0];
      p.tag.classList.toggle('sel', selected === s.id);
      setHTML(p.tag, '<div class="nm"><span>' + esc(s.name) + '</span><span class="dot s-' + ACT[act][1] + '"></span></div>' +
        '<div class="tk">' + esc(line) + (q ? ' · +' + q : '') + '</div>' +
        (cur ? '<div class="bar"><i style="width:' + (cur.progress * 100).toFixed(1) + '%;background:' + s.color + '"></i></div>' : ''));
      p.ring.visible = selected === s.id;
    });
    const pd = pending();
    bossTag.classList.toggle('sel', selected === 'boss');
    setHTML(bossTag, '<div class="nm"><span>领航 · 总管</span><span class="dot s-boss"></span></div><div class="tk">' + (pd.length ? '正在分派：' + esc(pd[0].title) : (asks().length ? asks().length + ' 件事等你拍板' : '巡视 ' + STAFF.length + ' 名员工')) + '</div>');
    people.boss.ring.visible = selected === 'boss';
    ftags.forEach((el, i) => {
      if (i === 5) { setHTML(el, '6F 总管办公室<span>' + (pd.length ? '待分派 ' + pd.length : asks().length ? '待你决定 ' + asks().length : '领航坐镇') + '</span>'); return; }
      const c = floorCounts(i);
      setHTML(el, (i + 1) + 'F ' + FLOORS[i].name + '<span>' + c.w + '/' + c.n + ' 工作中' + (c.q ? ' · 排队 ' + c.q : '') + '</span>');
    });
  }

  function resize() {
    const w = stage.clientWidth, h = stage.clientHeight;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  window.addEventListener('resize', resize); resize();
  { const p = presets(-1); camera.position.copy(p.p); controls.target.copy(p.t); }
  goFloor(-1); camAnim = null;
  scene.updateMatrixWorld(true);

  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { textures.forEach(t => t.draw()); drawWall(); });

  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const v = new THREE.Vector3();
  let last = performance.now(), uiTimer = 0, wallTimer = 0;
  function place(el, worldPos, show, dx) {
    if (!show) { el.style.display = 'none'; return; }
    v.copy(worldPos).project(camera);
    const w = stage.clientWidth, h = stage.clientHeight;
    if (v.z > 1) { el.style.display = 'none'; return; }
    el.style.display = '';
    el.style.left = ((v.x + 1) / 2 * w + (dx || 0)) + 'px';
    el.style.top = ((1 - v.y) / 2 * h) + 'px';
    el.style.zIndex = String(Math.round((1 - v.z) * 1000));
  }
  const fPos = new THREE.Vector3();
  function frame(now) {
    const dt = Math.min(0.1, (now - last) / 1000); last = now;
    const t = now / 1000;
    stepFlights(dt);
    if (camAnim) {
      camAnim.t = Math.min(1, camAnim.t + dt / (reduce ? 0.01 : 1.1));
      const e = camAnim.t < 0.5 ? 2 * camAnim.t * camAnim.t : 1 - Math.pow(-2 * camAnim.t + 2, 2) / 2;
      controls.target.lerpVectors(camAnim.fromT, camAnim.toT, e);
      camera.position.lerpVectors(camAnim.fromP, camAnim.toP, e);
      if (camAnim.t >= 1) camAnim = null;
    }
    controls.update();
    STAFF.forEach(s => {
      const p = people[s.id], act = activity(s.id);
      const goal = spotFor(s.id, act);
      const goalKey = goal.floor + ':' + goal.x + ':' + goal.z;
      if (!firstSnap && goalKey !== p.goal) {
        if (!p.goal) { moveTo(p, goal.floor); p.at.x = goal.x; p.at.z = goal.z; p.path = []; p.body.rotation.y = goal.rot; }
        else p.path = planPath(p.at, goal);
        p.goal = goalKey;
        p.stroll = goal.key === 'stroll' && act !== 'working';
      }
      const walking = stepWalk(p, dt);
      const arrived = !walking && p.path.length === 0;
      tickStroll(s.id, act, arrived, dt);
      const working = arrived && act === 'working' && goal.key === 'desk';
      const happy = act === 'reporting' && arrived;
      p.body.position.x = p.at.x; p.body.position.z = p.at.z;
      p.ring.position.x = p.at.x; p.ring.position.z = p.at.z;
      if (walking) {
        p.body.position.y = 0.68 + (reduce ? 0 : Math.abs(Math.sin(t * 11 + p.phase)) * 0.12);
        p.arms.forEach((a, k) => { a.rotation.x = reduce ? 0.3 : Math.sin(t * 11 + k * Math.PI) * 0.7; });
        p.head.rotation.set(0, 0, 0);
      } else {
        const bob = happy && !reduce ? Math.abs(Math.sin(t * 5 + p.phase)) * 0.25 : 0;
        p.body.position.y = 0.68 + bob + (reduce ? 0 : (working ? Math.abs(Math.sin(t * 6 + p.phase)) * 0.03 : Math.sin(t * 1.5 + p.phase) * 0.04));
        let r = goal.rot - p.body.rotation.y; r = Math.atan2(Math.sin(r), Math.cos(r));
        p.body.rotation.y += r * Math.min(1, dt * 4);
        p.head.rotation.x = working && !reduce ? Math.sin(t * 3 + p.phase) * 0.08 + 0.12 : (act === 'stuck' ? 0.35 : 0);
        p.head.rotation.y = goal.key === 'stroll' && !reduce ? Math.sin(t * 0.6 + p.phase) * 0.35 : 0;
        p.arms.forEach((a, k) => {
          const target = working ? 1.15 + (reduce ? 0 : Math.sin(t * 14 + k * 2 + p.phase) * 0.1)
            : happy ? 2.6 : act === 'asking' && k === 1 ? 2.2 : goal.key === 'stroll' && k === 1 && (act === 'working' || WANDER_SPOTS[stroll(s.id).spot]?.pantry) ? 1.4 : 0.12;
          a.rotation.x += (target - a.rotation.x) * Math.min(1, dt * 10);
        });
      }
      if (p.bot) { p.body.position.y = 0.68; stepXbot(p.bot, dt, { walking, stroll: p.stroll, stuck: arrived && act === 'stuck', happy }); }
      updateFace(p.face, dt, happy || (goal.key === 'stroll' && arrived && Math.sin(t * 0.4 + p.phase) > 0.85));
      const markOn = act === 'asking' || act === 'stuck';
      p.mark.visible = markOn && p.body.visible;
      if (markOn) { p.mark.material.map = p.mark.userData.tex[act]; p.mark.position.y = 1.55 + (reduce ? 0 : Math.sin(t * 3) * 0.05); }
      const deskOn = act === 'working';
      p.screenM.emissiveIntensity = deskOn ? 0.6 + (reduce ? 0 : Math.sin(t * 8 + p.phase) * 0.05) : 0.08;
      p.lines.forEach((ln, k) => { ln.material.opacity = deskOn ? (reduce ? 0.9 : 0.5 + 0.5 * Math.sin(t * 2 + k + p.phase)) : 0; });
      p.ring.rotation.z = t * 0.8;
      place(p.tag, worldAnchor(s.id, fPos), curFloor >= 0 && p.floorNow === curFloor && p.body.visible);
    });
    // manager: hologram on while routing a task
    const thinking = pending().length > 0;
    bossBot.holo.visible = thinking;
    bossBot.holo.material.opacity = 0.4 + (reduce ? 0 : Math.sin(t * 10) * 0.15);
    bossBot.arms[1].rotation.x += ((thinking ? 1.3 : 0.12) - bossBot.arms[1].rotation.x) * Math.min(1, dt * 6);
    bossBot.arms[0].rotation.x += ((thinking ? 0.5 : 0.12) - bossBot.arms[0].rotation.x) * Math.min(1, dt * 6);
    updateFace(bossBot.face, dt, false);
    bossBot.head.rotation.y = reduce ? 0 : Math.sin(t * 0.5) * 0.4;
    bossBot.body.position.y = 0.72 + (reduce ? 0 : Math.sin(t * 1.3) * 0.03);
    bossRing.rotation.z = -t * 0.5;
    place(bossTag, worldAnchor('boss', fPos), curFloor === 5);
    ftags.forEach((el, i) => place(el, fPos.set(W / 2 + 0.6, i * H + 2, D / 2), curFloor < 0, 6));
    car.position.y = 1.8 + (Math.sin(t * 0.35) * 0.5 + 0.5) * (5 * H);
    car.visible = curFloor < 0 || car.position.y < (curFloor + 1) * H;
    if (!reduce) spinners.forEach(o => { o.rotation.y = t * 0.6; });
    beacon.visible = Math.sin(t * 3) > 0;
    uiTimer += dt; wallTimer += dt;
    if (uiTimer > 0.5) { uiTimer = 0; renderTags(); if (now - lastToast > 4000) $('toast').textContent = ''; }
    if (wallTimer > 0.5) { wallTimer = 0; drawWall(); }
    renderer.render(scene, camera);
    requestAnimationFrame(frame);
  }
  sceneReady = true;
  drawWall(); renderAll();
  requestAnimationFrame(frame);
  boot();
