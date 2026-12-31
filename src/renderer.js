'use strict';

const $ = (id) => document.getElementById(id);

const ICON = {
  folder:
    '<svg viewBox="0 0 24 24" width="18" height="18"><path fill="#f5b301" d="M2.5 6A1.5 1.5 0 0 1 4 4.5h4.6a1.5 1.5 0 0 1 1.2.6l1.1 1.4H20A1.5 1.5 0 0 1 21.5 8v1.2h-19V6z"/><path fill="#ffd23f" d="M2.5 9.2h19a1.3 1.3 0 0 1 1.3 1.6l-1.3 7.6a2 2 0 0 1-2 1.6H5a2 2 0 0 1-2-1.6L1.8 10.8a1.3 1.3 0 0 1 .7-1.6z"/></svg>',
  file:
    '<svg viewBox="0 0 24 24" width="18" height="18"><path fill="#fff" stroke="#98a2b3" stroke-width="1.2" d="M6 2.5h8L19 7.5v14H6z"/><path fill="#eef2f7" stroke="#98a2b3" stroke-width="1.2" d="M14 2.5v5h5"/></svg>',
  empty:
    '<svg viewBox="0 0 24 24" width="44" height="44"><path fill="#f5b301" d="M2.5 6A1.5 1.5 0 0 1 4 4.5h4.6a1.5 1.5 0 0 1 1.2.6l1.1 1.4H20A1.5 1.5 0 0 1 21.5 8v1.2h-19V6z" opacity=".8"/><path fill="#ffd23f" d="M2.5 9.2h19a1.3 1.3 0 0 1 1.3 1.6l-1.3 7.6a2 2 0 0 1-2 1.6H5a2 2 0 0 1-2-1.6L1.8 10.8a1.3 1.3 0 0 1 .7-1.6z" opacity=".8"/></svg>',
};

let snap = null;
const view = { rel: '', back: [], fwd: [] };
const tree = { expanded: new Set(['']), cache: new Map() };
let fsTimer = null;
let treeRenderSeq = 0;

// ---------- helpers ----------

function fmtSize(n) {
  if (n < 1024) return n + ' bytes';
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return (v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)) + ' ' + units[i];
}

function fmtDate(ms) {
  const d = new Date(ms);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleDateString() + ', ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function fmtTime(ms) {
  const d = new Date(ms);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function basename(rel) {
  const i = rel.lastIndexOf('/');
  return i < 0 ? rel : rel.slice(i + 1);
}

// ---------- setup interactions ----------

$('setupChoose').addEventListener('click', async () => {
  $('setupError').classList.add('hidden');
  await window.api.pickFolder();
});

$('joinSaveBtn').addEventListener('click', async () => {
  await window.api.pickSaveLocation();
});

$('backendSaveBtn').addEventListener('click', async () => {
  showError('');
  const btn = $('backendSaveBtn');
  const res = await window.api.setBackend($('backendUrl').value);
  if (!res.ok) {
    showError(res.error);
    return;
  }
  btn.textContent = 'Saved';
  setTimeout(() => (btn.textContent = 'Save'), 1500);
});

$('startHostBtn').addEventListener('click', async () => {
  showError('');
  okBtn($('startHostBtn'), false, 'Starting...');
  const res = await window.api.startHost();
  okBtn($('startHostBtn'), true, 'Start room');
  if (!res.ok) showError(res.error);
});

$('joinBtn').addEventListener('click', async () => {
  showError('');
  const room = $('joinCode').value.trim().toUpperCase();
  okBtn($('joinBtn'), false, 'Joining...');
  const res = await window.api.join({ room });
  okBtn($('joinBtn'), true, 'Join room');
  if (!res.ok) showError(res.error);
});

$('joinCode').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('joinBtn').click();
});

function okBtn(btn, enabled, label) {
  btn.disabled = !enabled;
  btn.textContent = label;
}

function showError(msg) {
  const el = $('setupError');
  if (!msg) {
    el.classList.add('hidden');
    el.textContent = '';
  } else {
    el.textContent = msg;
    el.classList.remove('hidden');
  }
}

// ---------- main view actions ----------

$('changeFolderBtn').addEventListener('click', async () => {
  await window.api.pickFolder();
});

$('stopBtn').addEventListener('click', async () => {
  await window.api.stop();
  view.rel = '';
  view.back = [];
  view.fwd = [];
  tree.expanded = new Set(['']);
  tree.cache.clear();
});

$('backBtn').addEventListener('click', () => {
  if (!view.back.length) return;
  view.fwd.push(view.rel);
  navigate(view.back.pop(), false);
});
$('fwdBtn').addEventListener('click', () => {
  if (!view.fwd.length) return;
  view.back.push(view.rel);
  navigate(view.fwd.pop(), false);
});
$('upBtn').addEventListener('click', () => {
  if (!view.rel) return;
  const parent = view.rel.includes('/') ? view.rel.slice(0, view.rel.lastIndexOf('/')) : '';
  navigate(parent);
});
$('refreshBtn').addEventListener('click', () => {
  tree.cache.clear();
  refreshAll();
});
$('openExplorerBtn').addEventListener('click', () => {
  window.api.openFolder(view.rel);
});

function navigate(rel, pushHistory = true) {
  if (pushHistory && rel !== view.rel) {
    view.back.push(view.rel);
    view.fwd = [];
  }
  view.rel = rel;
  if (!tree.expanded.has(rel)) tree.expanded.add(rel);
  // make sure all ancestors are expanded
  let p = rel;
  while (p.includes('/')) {
    p = p.slice(0, p.lastIndexOf('/'));
    tree.expanded.add(p);
  }
  renderCurrent();
  renderTree();
}

// ---------- state handling ----------

window.api.onState((s) => {
  snap = s;
  render();
});

window.api.onFsChanged(() => {
  clearTimeout(fsTimer);
  fsTimer = setTimeout(() => {
    tree.cache.clear();
    refreshAll();
  }, 160);
});

async function refreshAll() {
  await renderCurrent();
  await renderTree();
}

async function init() {
  snap = await window.api.getState();
  render();
  renderCurrent();
  renderTree();
}

function render() {
  if (!snap) return;
  const inRoom = !!snap.role;
  $('setupView').classList.toggle('hidden', inRoom);
  $('mainView').classList.toggle('hidden', !inRoom);

  // pill
  const pill = $('connPill');
  pill.className = 'pill';
  if (snap.status === 'connected') {
    pill.classList.add('pill-ok');
    pill.textContent = 'Live — connected to friend';
  } else if (snap.status === 'waiting') {
    pill.classList.add('pill-waiting');
    pill.textContent = 'Waiting for friend...';
  } else if (snap.status === 'reconnecting') {
    pill.classList.add('pill-bad');
    pill.textContent = 'Reconnecting...';
  } else {
    pill.classList.add('pill-idle');
    pill.textContent = 'Not connected';
  }

  // setup folder
  const sf = $('setupFolder');
  if (snap.folder) {
    sf.textContent = snap.folder;
    sf.classList.remove('empty');
    sf.title = snap.folder;
  } else {
    sf.textContent = 'No folder chosen yet';
    sf.classList.add('empty');
  }
  $('joinSavePath').textContent = snap.saveLocation || 'Desktop';
  $('joinSavePath').title = snap.saveLocation || '';
  const backendInput = $('backendUrl');
  if (document.activeElement !== backendInput) backendInput.value = snap.backendUrl || '';

  if (inRoom) renderMain();
}

function renderMain() {
  // sharing card
  $('sideCardTitle').textContent = snap.role === 'host' ? 'Sharing' : 'Shared folder';
  $('sideFolderName').textContent = snap.folderName || '—';
  $('sideFolderName').title = snap.folderName || '';
  $('sideFolderPath').textContent = snap.folder || (snap.role === 'guest' ? 'Waiting for friend\'s folder...' : '');
  $('changeFolderBtn').classList.toggle('hidden', snap.role !== 'host');

  // connection card
  const st = $('sideStatus');
  st.replaceChildren();
  const dot = document.createElement('span');
  dot.className = 'dot ' + (snap.peerConnected ? 'ok' : snap.status === 'reconnecting' ? 'bad' : 'wait');
  st.appendChild(dot);
  const txt = document.createElement('span');
  txt.textContent = snap.peerConnected
    ? 'Connected to friend'
    : snap.status === 'reconnecting'
      ? 'Connection lost — retrying'
      : 'Waiting for friend';
  st.appendChild(txt);

  $('sideRoom').textContent = snap.room || '—';

  const addrs = $('sideAddresses');
  addrs.replaceChildren();
  if (snap.role === 'host' && snap.room) {
    const row = document.createElement('div');
    row.className = 'addr';
    const span = document.createElement('span');
    span.textContent = snap.room;
    span.title = 'Room code';
    const btn = document.createElement('button');
    btn.className = 'copy-btn';
    btn.textContent = 'Copy';
    btn.addEventListener('click', async () => {
      await window.api.copy(snap.room);
      btn.textContent = 'Copied';
      setTimeout(() => (btn.textContent = 'Copy'), 1200);
    });
    row.appendChild(span);
    row.appendChild(btn);
    addrs.appendChild(row);
  }

  // wait banner
  const banner = $('waitBanner');
  if (snap.peerConnected && snap.folder) {
    banner.classList.add('hidden');
  } else if (snap.peerConnected && !snap.folder) {
    banner.classList.remove('hidden');
    banner.textContent = 'Connected. Creating your friend\'s folder...';
  } else {
    banner.classList.remove('hidden');
    if (snap.status === 'reconnecting') {
      banner.textContent = 'Connection to the backend was lost. Retrying...';
    } else if (snap.role === 'host') {
      banner.textContent = `Waiting for your friend. Give them only the room code "${snap.room}". They do not need any address.`;
    } else {
      banner.textContent = `Waiting for your friend to come online in room "${snap.room}"...`;
    }
  }

  // status bar sync text
  $('statusSync').textContent = snap.peerConnected
    ? `Live sync on — ${snap.role === 'host' ? 'hosting' : 'joined'} room ${snap.room}`
    : 'Live sync paused — friend not connected';

  // activity
  const act = $('activity');
  act.replaceChildren();
  const logs = snap.logs.slice(-60).reverse();
  if (!logs.length) {
    const d = document.createElement('div');
    d.className = 'act act-info';
    const m = document.createElement('span');
    m.className = 'msg';
    m.textContent = 'No activity yet.';
    d.appendChild(m);
    act.appendChild(d);
  }
  for (const l of logs) {
    const d = document.createElement('div');
    d.className = 'act act-' + (l.kind || 'info');
    const t = document.createElement('span');
    t.className = 'time';
    t.textContent = fmtTime(l.t);
    const m = document.createElement('span');
    m.className = 'msg';
    m.textContent = l.text;
    d.appendChild(t);
    d.appendChild(m);
    act.appendChild(d);
  }
}

// ---------- breadcrumbs ----------

function renderCrumbs() {
  const crumbs = $('crumbs');
  crumbs.replaceChildren();
  if (!snap || !snap.folder) return;
  const parts = view.rel ? view.rel.split('/') : [];
  const root = document.createElement('span');
  root.className = 'crumb' + (parts.length ? '' : ' last');
  root.textContent = snap.folderName || 'Folder';
  root.addEventListener('click', () => navigate(''));
  crumbs.appendChild(root);
  let acc = '';
  parts.forEach((p, i) => {
    const sep = document.createElement('span');
    sep.className = 'crumb-sep';
    sep.textContent = '›';
    crumbs.appendChild(sep);
    acc = acc ? acc + '/' + p : p;
    const c = document.createElement('span');
    c.className = 'crumb' + (i === parts.length - 1 ? ' last' : '');
    c.textContent = p;
    const target = acc;
    c.addEventListener('click', () => navigate(target));
    crumbs.appendChild(c);
  });
}

// ---------- file list ----------

let listSeq = 0;

async function renderCurrent() {
  if (!snap || !snap.folder) return;
  const seq = ++listSeq;
  const rel = view.rel;
  let data;
  try {
    data = await window.api.list(rel);
  } catch {
    data = { folders: [], files: [] };
  }
  if (seq !== listSeq) return;

  data.folders.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  data.files.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

  $('backBtn').disabled = !view.back.length;
  $('fwdBtn').disabled = !view.fwd.length;
  $('upBtn').disabled = !view.rel;
  renderCrumbs();

  const listEl = $('fileList');
  listEl.replaceChildren();
  const total = data.folders.length + data.files.length;
  $('statusCount').textContent = total + ' item' + (total === 1 ? '' : 's');

  if (!total) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.innerHTML = ICON.empty;
    const b = document.createElement('div');
    b.className = 'big';
    b.textContent = 'This folder is empty';
    const s = document.createElement('div');
    s.textContent = 'New files and folders from your friend will appear here automatically.';
    empty.appendChild(b);
    empty.appendChild(s);
    listEl.appendChild(empty);
    return;
  }

  let selected = null;
  const makeRow = (opts) => {
    const row = document.createElement('div');
    row.className = 'row';
    row.title = opts.name;
    const name = document.createElement('div');
    name.className = 'cell-name';
    name.innerHTML = opts.icon;
    const n = document.createElement('span');
    n.className = 'fname';
    n.textContent = opts.name;
    name.appendChild(n);
    const size = document.createElement('div');
    size.className = 'cell-size';
    size.textContent = opts.size;
    const date = document.createElement('div');
    date.className = 'cell-date';
    date.textContent = opts.date;
    row.appendChild(name);
    row.appendChild(size);
    row.appendChild(date);
    row.addEventListener('click', () => {
      if (selected) selected.classList.remove('selected');
      selected = row;
      row.classList.add('selected');
    });
    row.addEventListener('dblclick', () => {
      if (opts.isDir) navigate(opts.rel);
      else window.api.open(opts.rel);
    });
    return row;
  };

  const frag = document.createDocumentFragment();
  for (const f of data.folders) {
    frag.appendChild(
      makeRow({ icon: ICON.folder, name: f.name, size: '', date: fmtDate(f.mtime), rel: f.rel, isDir: true })
    );
  }
  for (const f of data.files) {
    frag.appendChild(
      makeRow({ icon: ICON.file, name: f.name, size: fmtSize(f.size), date: fmtDate(f.mtime), rel: f.rel, isDir: false })
    );
  }
  listEl.appendChild(frag);
}

// ---------- folder tree ----------

async function getDirs(rel) {
  if (tree.cache.has(rel)) return tree.cache.get(rel);
  let dirs = [];
  try {
    dirs = await window.api.dirs(rel);
  } catch {
    dirs = [];
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  tree.cache.set(rel, dirs);
  return dirs;
}

async function renderTree() {
  if (!snap || !snap.folder) return;
  const seq = ++treeRenderSeq;
  const root = $('tree');
  const container = document.createElement('div');
  container.className = 'tree-node';

  async function buildNode(rel, name, depth) {
    if (seq !== treeRenderSeq) return null;
    const node = document.createElement('div');
    node.className = 'tree-node';

    const dirs = await getDirs(rel);
    if (seq !== treeRenderSeq) return null;

    const row = document.createElement('div');
    row.className = 'tree-row' + (view.rel === rel ? ' active' : '');
    row.style.paddingLeft = depth * 14 + 4 + 'px';

    const twisty = document.createElement('span');
    twisty.className = 'twisty' + (dirs.length ? '' : ' empty');
    twisty.textContent = tree.expanded.has(rel) ? '▾' : '▸';
    twisty.addEventListener('click', (e) => {
      e.stopPropagation();
      if (tree.expanded.has(rel)) tree.expanded.delete(rel);
      else tree.expanded.add(rel);
      renderTree();
    });

    const icon = document.createElement('span');
    icon.innerHTML = ICON.folder;
    icon.style.display = 'inline-flex';

    const label = document.createElement('span');
    label.className = 'tname';
    label.textContent = name;
    label.title = name;

    row.appendChild(twisty);
    row.appendChild(icon);
    row.appendChild(label);
    row.addEventListener('click', () => navigate(rel));
    node.appendChild(row);

    if (dirs.length && tree.expanded.has(rel)) {
      for (const d of dirs) {
        const child = await buildNode(d.rel, d.name, depth + 1);
        if (!child) return null;
        node.appendChild(child);
      }
    }
    return node;
  }

  const rootNode = await buildNode('', snap.folderName || 'Folder', 0);
  if (seq !== treeRenderSeq || !rootNode) return;
  container.appendChild(rootNode);
  root.replaceChildren(container);
}

init();
