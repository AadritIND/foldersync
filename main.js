'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, Menu } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { SyncEngine } = require('./lib/sync');

const DEFAULT_BACKEND = 'https://foldersync-backend.onrender.com';

let win = null;
let engine = null;

const state = {
  role: null, // 'host' | 'guest' | null
  room: null,
  hostToken: null, // kept in main process only
  backendUrl: DEFAULT_BACKEND,
  status: 'idle', // 'idle' | 'waiting' | 'connected' | 'reconnecting'
  peerConnected: false,
  folder: null,
  folderName: null,
  saveLocation: null, // guest: where the friend's folder is created
  logs: [],
  hostName: os.hostname(),
};

function snapshot() {
  const { hostToken, ...rest } = state;
  return JSON.parse(JSON.stringify(rest));
}

function pushState() {
  if (win && !win.isDestroyed()) win.webContents.send('state', snapshot());
}

function addLog(text, kind = 'info') {
  state.logs.push({ t: Date.now(), text, kind });
  if (state.logs.length > 100) state.logs.splice(0, state.logs.length - 100);
}

// ---------- settings ----------

function settingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function loadSettings() {
  try {
    const s = JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
    if (s && typeof s.backendUrl === 'string' && s.backendUrl) state.backendUrl = s.backendUrl;
  } catch {}
}

function saveSettings() {
  try {
    fs.writeFileSync(settingsPath(), JSON.stringify({ backendUrl: state.backendUrl }, null, 2));
  } catch {}
}

function normalizeBackendUrl(input) {
  let u = String(input || '').trim();
  if (!u) return null;
  if (!/^https?:\/\//i.test(u)) {
    u = (/^(localhost|127\.0\.0\.1|\[::1\])(:|$)/i.test(u) ? 'http://' : 'https://') + u;
  }
  u = u.replace(/\/+$/, '');
  try {
    const parsed = new URL(u);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return u;
  } catch {
    return null;
  }
}

function wsBaseFor(backendUrl) {
  return backendUrl.replace(/^http/i, 'ws');
}

async function fetchJson(url, opts = {}, timeoutMs = 70000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal });
    let body = null;
    try {
      body = await res.json();
    } catch {}
    return { status: res.status, ok: res.ok, body };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- keep-alive ----------
// Render's free tier sleeps after about 15 minutes without traffic.
// While the app is open, ping /health every 10 minutes so the server stays awake
// and starting a room does not hit a cold start.

const KEEPALIVE_INTERVAL_MS = 10 * 60 * 1000;
let keepAliveTimer = null;
let keepAliveBusy = false;

async function keepAlivePing() {
  if (keepAliveBusy) return;
  const base = normalizeBackendUrl(state.backendUrl);
  if (!base) return;
  keepAliveBusy = true;
  try {
    // A sleeping server can take up to a minute to wake, so allow a long timeout.
    await fetchJson(`${base}/health`, { method: 'GET' }, 65000);
  } catch {
    // Offline or backend down: try again on the next tick.
  } finally {
    keepAliveBusy = false;
  }
}

function startKeepAlive() {
  if (keepAliveTimer) return;
  keepAlivePing();
  keepAliveTimer = setInterval(keepAlivePing, KEEPALIVE_INTERVAL_MS);
}

function stopKeepAlive() {
  if (keepAliveTimer) clearInterval(keepAliveTimer);
  keepAliveTimer = null;
}

// ---------- connection ----------

async function stopConnection() {
  const prevRole = state.role;
  if (prevRole === 'host' && state.room && state.hostToken && state.backendUrl) {
    // Best effort: close the room on the backend.
    try {
      await fetchJson(
        `${state.backendUrl}/api/rooms/${encodeURIComponent(state.room)}/close`,
        { method: 'POST', headers: { 'x-host-token': state.hostToken } },
        4000
      );
    } catch {}
  }
  if (engine) engine.disconnect();
  if (prevRole === 'guest') {
    // Guest folder comes from the host, so forget it on disconnect.
    state.folder = null;
    state.folderName = null;
  }
  state.role = null;
  state.room = null;
  state.hostToken = null;
  state.status = 'idle';
  state.peerConnected = false;
}

function createWindow() {
  Menu.setApplicationMenu(null);
  win = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: '#f3f5f8',
    title: 'FolderSync — Live Folder Sync',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(__dirname, 'src', 'index.html'));
  win.on('closed', () => {
    win = null;
  });
}

engine = new SyncEngine();

engine.on('log', (e) => {
  addLog(e.text, e.kind);
  pushState();
});

engine.on('peer', (connected) => {
  state.peerConnected = connected;
  state.status = connected ? 'connected' : state.role ? 'waiting' : 'idle';
  pushState();
});

engine.on('conn', (c) => {
  if (c === 'reconnecting') {
    state.peerConnected = false;
    state.status = 'reconnecting';
    addLog('Connection lost. Reconnecting...', 'err');
    pushState();
  }
});

engine.on('fs', () => {
  if (win && !win.isDestroyed()) win.webContents.send('fs-changed');
});

// Guest side: the host's folder was created inside the save location.
engine.on('root', (root) => {
  state.folder = root;
  state.folderName = path.basename(root) || root;
  addLog(`Folder "${state.folderName}" is ready at ${root}`, 'info');
  pushState();
});

// ---------- IPC ----------

ipcMain.handle('state:get', () => snapshot());

ipcMain.handle('settings:setBackend', (e, url) => {
  const norm = normalizeBackendUrl(url);
  if (!norm) return { ok: false, error: 'Enter a valid backend URL, for example https://your-app.onrender.com' };
  state.backendUrl = norm;
  saveSettings();
  addLog(`Backend server set to ${norm}`, 'info');
  pushState();
  keepAlivePing(); // wake the new server right away
  return { ok: true, state: snapshot() };
});

ipcMain.handle('folder:pick', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: 'Choose a folder to share',
    properties: ['openDirectory'],
  });
  if (res.canceled || !res.filePaths[0]) return { ok: false };
  const dir = res.filePaths[0];
  state.folder = dir;
  state.folderName = path.basename(dir) || dir;
  engine.setFolder(dir);
  addLog(`Sharing folder: ${dir}`, 'info');
  pushState();
  return { ok: true, state: snapshot() };
});

ipcMain.handle('folder:pickSave', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: 'Choose where to save the received folder',
    defaultPath: state.saveLocation || app.getPath('desktop'),
    properties: ['openDirectory', 'createDirectory'],
  });
  if (res.canceled || !res.filePaths[0]) return { ok: false };
  state.saveLocation = res.filePaths[0];
  pushState();
  return { ok: true, state: snapshot() };
});

ipcMain.handle('sync:host', async () => {
  if (!state.folder) return { ok: false, error: 'Choose a folder first.' };
  const base = normalizeBackendUrl(state.backendUrl);
  if (!base) return { ok: false, error: 'Enter a valid backend URL first.' };
  state.backendUrl = base;
  await stopConnection();

  // Register the room in the backend. The room code is saved in Neon Postgres.
  let resp;
  try {
    resp = await fetchJson(
      `${base}/api/rooms`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hostName: os.hostname(), folderName: state.folderName || '' }),
      },
      70000
    );
  } catch (err) {
    const timeout = err && err.name === 'AbortError';
    addLog(`Backend server did not answer (${base})`, 'err');
    pushState();
    return {
      ok: false,
      error: timeout
        ? 'Backend server did not answer in time. A free Render server can take up to 1 minute to wake up. Try again.'
        : `Could not reach the backend server at ${base}. Check the backend URL and your internet.`,
    };
  }
  if (!resp.ok || !resp.body || !resp.body.code) {
    addLog(`Backend refused to create a room (status ${resp.status})`, 'err');
    pushState();
    return { ok: false, error: `Backend error (status ${resp.status}). Try again in a moment.` };
  }

  const { code, token } = resp.body;
  state.role = 'host';
  state.room = code;
  state.hostToken = token;
  engine.role = 'host';
  engine.setFolder(state.folder);
  try {
    await engine.connect(`${wsBaseFor(base)}/ws?room=${code}&role=host&token=${token}`);
  } catch (err) {
    await stopConnection();
    addLog('Could not open the live room connection', 'err');
    pushState();
    return { ok: false, error: 'Room was created, but the live connection failed. Try again.' };
  }
  state.status = 'waiting';
  addLog(`Room started. Room code: ${code}`, 'info');
  pushState();
  return { ok: true, state: snapshot() };
});

ipcMain.handle('sync:join', async (e, opts = {}) => {
  const room = (opts.room || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{4,10}$/.test(room)) return { ok: false, error: 'Enter the 6-letter room code from your friend.' };
  const base = normalizeBackendUrl(state.backendUrl);
  if (!base) return { ok: false, error: 'Enter a valid backend URL first.' };
  if (!state.saveLocation) state.saveLocation = app.getPath('desktop');
  state.backendUrl = base;
  await stopConnection();

  // Check the room code in the backend (Neon Postgres).
  let resp;
  try {
    resp = await fetchJson(`${base}/api/rooms/${encodeURIComponent(room)}`, { method: 'GET' }, 70000);
  } catch (err) {
    const timeout = err && err.name === 'AbortError';
    addLog(`Backend server did not answer (${base})`, 'err');
    pushState();
    return {
      ok: false,
      error: timeout
        ? 'Backend server did not answer in time. A free Render server can take up to 1 minute to wake up. Try again.'
        : `Could not reach the backend server at ${base}. Check the backend URL and your internet.`,
    };
  }
  if (resp.status === 404 || !resp.body || !resp.body.exists) {
    return { ok: false, error: `Room code "${room}" was not found. Check the code and try again.` };
  }
  if (!resp.body.open) {
    return { ok: false, error: 'This room is closed now. Ask your friend for a new room code.' };
  }

  state.role = 'guest';
  state.room = room;
  state.folder = null;
  state.folderName = null;
  engine.role = 'guest';
  engine.setSaveLocation(state.saveLocation);
  try {
    await engine.connect(`${wsBaseFor(base)}/ws?room=${room}&role=guest`);
  } catch (err) {
    await stopConnection();
    addLog(`Could not connect to room ${room}`, 'err');
    pushState();
    return { ok: false, error: 'Found the room, but the live connection failed. Try again.' };
  }
  state.status = 'waiting';
  addLog(`Joined room ${room}. Waiting for friend...`, 'info');
  pushState();
  return { ok: true, state: snapshot() };
});

ipcMain.handle('sync:stop', async () => {
  await stopConnection();
  addLog('Disconnected', 'info');
  pushState();
  return snapshot();
});

function resolveInFolder(rel) {
  if (!state.folder) throw new Error('No folder chosen');
  const r = (rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const full = path.resolve(state.folder, ...r.split('/').filter(Boolean));
  const root = path.resolve(state.folder);
  if (full !== root && !full.startsWith(root + path.sep)) throw new Error('Bad path');
  return { full, rel: r };
}

ipcMain.handle('fs:list', async (e, rel) => {
  if (!state.folder) return { folders: [], files: [] };
  const { full } = resolveInFolder(rel);
  const folders = [];
  const files = [];
  let entries = [];
  try {
    entries = await fs.promises.readdir(full, { withFileTypes: true });
  } catch {
    return { folders, files };
  }
  for (const ent of entries) {
    if (ent.name.includes('.ffsync-tmp-')) continue;
    if (ent.isSymbolicLink()) continue;
    const childRel = rel ? rel + '/' + ent.name : ent.name;
    const childFull = path.join(full, ent.name);
    let st;
    try {
      st = await fs.promises.stat(childFull);
    } catch {
      continue;
    }
    if (ent.isDirectory()) folders.push({ name: ent.name, rel: childRel, mtime: st.mtimeMs });
    else if (ent.isFile()) files.push({ name: ent.name, rel: childRel, size: st.size, mtime: st.mtimeMs });
  }
  return { folders, files };
});

ipcMain.handle('fs:dirs', async (e, rel) => {
  if (!state.folder) return [];
  const { full } = resolveInFolder(rel);
  const out = [];
  let entries = [];
  try {
    entries = await fs.promises.readdir(full, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
    out.push({ name: ent.name, rel: rel ? rel + '/' + ent.name : ent.name });
  }
  return out;
});

ipcMain.handle('fs:open', async (e, rel) => {
  try {
    const { full } = resolveInFolder(rel);
    const err = await shell.openPath(full);
    return err || null;
  } catch (err) {
    return err.message;
  }
});

ipcMain.handle('fs:openFolder', async (e, rel) => {
  try {
    const { full } = resolveInFolder(rel);
    const err = await shell.openPath(full);
    return err || null;
  } catch (err) {
    return err.message;
  }
});

ipcMain.handle('clip:write', (e, text) => {
  clipboard.writeText(String(text || ''));
  return true;
});

app.whenReady().then(() => {
  state.saveLocation = app.getPath('desktop');
  loadSettings();
  createWindow();
  startKeepAlive();
});

app.on('window-all-closed', async () => {
  stopKeepAlive();
  if (state.role === 'host' && state.room && state.hostToken && state.backendUrl) {
    try {
      await fetchJson(
        `${state.backendUrl}/api/rooms/${encodeURIComponent(state.room)}/close`,
        { method: 'POST', headers: { 'x-host-token': state.hostToken } },
        3000
      );
    } catch {}
  }
  engine.disconnect();
  app.quit();
});

app.on('before-quit', () => {
  stopKeepAlive();
});
