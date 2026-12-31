'use strict';
// Sync engine: watches a local folder and mirrors it with the peer in
// real time. Works in both directions (two-way mirror), including
// nested folders, file edits, new files and deletions.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const chokidar = require('chokidar');
const WebSocket = require('ws');

const TMP_MARK = '.ffsync-tmp-';
const CHUNK_SIZE = 256 * 1024;
const SUPPRESS_MS = 4000;
const MTIME_TOLERANCE = 2; // ms

function toPosixRel(root, abs) {
  return path.relative(root, abs).split(path.sep).join('/');
}

function safeJoin(root, rel) {
  if (typeof rel !== 'string') throw new Error('Bad path');
  const p = rel.replace(/\\/g, '/');
  if (!p || p.startsWith('/') || /^[a-zA-Z]:/.test(p)) throw new Error('Bad path');
  const norm = path.posix.normalize(p);
  if (norm === '..' || norm.startsWith('../') || norm === '.') throw new Error('Bad path');
  const full = path.join(root, ...norm.split('/'));
  if (full !== root && !full.startsWith(root + path.sep)) throw new Error('Bad path');
  return { full, rel: norm };
}

async function buildManifest(root) {
  const dirs = [];
  const files = [];
  async function walk(dir, relBase) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.includes(TMP_MARK)) continue;
      if (e.isSymbolicLink()) continue;
      const rel = relBase ? relBase + '/' + e.name : e.name;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        dirs.push(rel);
        await walk(full, rel);
      } else if (e.isFile()) {
        try {
          const st = await fsp.stat(full);
          files.push({ path: rel, size: st.size, mtime: st.mtimeMs });
        } catch {}
      }
    }
  }
  await walk(root, '');
  return { dirs, files };
}

class SyncEngine extends EventEmitter {
  constructor() {
    super();
    this.peerId = crypto.randomBytes(8).toString('hex');
    this.role = null; // 'host' | 'guest'
    this.root = null;
    this.saveLocation = null; // guest: where the received folder is created
    this.watcher = null;
    this.ws = null;
    this.url = null;
    this.wanted = false;
    this.peerConnected = false;
    this.suppressMap = new Map();
    this.remoteState = new Map();
    this.remoteDirs = new Map();
    this.transfers = new Map();
    this.incoming = Promise.resolve();
    this.retryTimer = null;
    this.quietCount = 0;
    this.quietTimer = null;
  }

  // ---------- folder + watcher ----------

  setFolder(dir) {
    this.root = path.resolve(dir);
    if (this.peerConnected) {
      this.startWatcher();
      this.sendManifest().catch(() => {});
    }
    this.emit('fs');
  }

  // Guest side: choose where the friend's folder will be created.
  setSaveLocation(dir) {
    this.saveLocation = path.resolve(dir);
    this.root = null;
    this.stopWatcher();
  }

  // Guest side: create <saveLocation>/<friend's folder name> and use it as root.
  async prepareGuestRoot(folderName) {
    if (this.root || !this.saveLocation) return;
    let name = String(folderName || '')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .replace(/[. ]+$/g, '')
      .trim();
    if (!name || name === '.' || name === '..') name = 'Shared Folder';
    const root = path.join(this.saveLocation, name);
    await fsp.mkdir(root, { recursive: true });
    this.root = root;
    this.emit('root', root);
    this.emit('fs');
    if (this.peerConnected) this.startWatcher();
  }

  startWatcher() {
    this.stopWatcher();
    if (!this.root) return;
    this.watcher = chokidar.watch(this.root, {
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: 250, pollInterval: 100 },
      ignored: (p) => typeof p === 'string' && p.includes(TMP_MARK),
    });
    this.watcher.on('addDir', (p) => this.onLocalEvent('dir', p));
    this.watcher.on('add', (p) => this.onLocalEvent('file', p));
    this.watcher.on('change', (p) => this.onLocalEvent('file', p));
    this.watcher.on('unlink', (p) => this.onLocalEvent('delete', p));
    this.watcher.on('unlinkDir', (p) => this.onLocalEvent('deleteDir', p));
    this.watcher.on('error', () => {});
  }

  stopWatcher() {
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {}
      this.watcher = null;
    }
  }

  onLocalEvent(kind, abs) {
    if (!this.root) return;
    let rel;
    try {
      rel = toPosixRel(this.root, abs);
    } catch {
      return;
    }
    if (!rel || rel.startsWith('..') || rel.includes(TMP_MARK)) return;

    if (kind === 'file') {
      // File writes use state-based echo detection: if the file on disk is
      // exactly the one we just wrote from the friend's PC, ignore it.
      fsp
        .stat(abs)
        .then((st) => {
          if (!st.isFile()) return;
          if (this.isRemoteEcho(rel, st)) return;
          this.emit('fs');
          if (!this.peerConnected || !this.ws || this.ws.readyState !== 1) return;
          return this.sendFile(rel, st.size, st.mtimeMs);
        })
        .catch(() => {});
      return;
    }

    if (kind === 'dir') {
      // Skip the echo of a folder we just created for the friend.
      const until = this.remoteDirs.get(rel);
      if (until !== undefined) {
        this.remoteDirs.delete(rel);
        if (until > Date.now()) return;
      }
      this.emit('fs');
      if (!this.peerConnected || !this.ws || this.ws.readyState !== 1) return;
      this.sendJson({ type: 'op', op: 'mkdir', path: rel });
      this.emit('log', { text: `Created folder ${rel}`, kind: 'send' });
      return;
    }

    // Delete echoes (a delete we applied from the friend's PC, including the
    // child unlinks of a deleted folder) are skipped with a short time window.
    if (this.isSuppressed(rel)) return;
    this.emit('fs');
    if (!this.peerConnected || !this.ws || this.ws.readyState !== 1) return;
    if (kind === 'delete') {
      this.sendJson({ type: 'op', op: 'delete', path: rel });
      this.emit('log', { text: `Deleted ${rel}`, kind: 'del' });
    } else if (kind === 'deleteDir') {
      this.sendJson({ type: 'op', op: 'delete', path: rel });
      this.emit('log', { text: `Deleted folder ${rel}`, kind: 'del' });
    }
  }

  isRemoteEcho(rel, st) {
    const entry = this.remoteState.get(rel);
    if (!entry) return false;
    this.remoteState.delete(rel);
    if (Date.now() - entry.at > 60000) return false;
    return st.size === entry.size && Math.abs(st.mtimeMs - entry.mtime) <= 3;
  }

  // ---------- echo suppression ----------

  suppress(rel, cascade = false) {
    const until = Date.now() + SUPPRESS_MS;
    this.suppressMap.set(rel, { until, cascade });
    if (this.suppressMap.size > 4000) {
      const now = Date.now();
      for (const [p, e] of this.suppressMap) if (e.until <= now) this.suppressMap.delete(p);
    }
  }

  isSuppressed(rel) {
    const now = Date.now();
    for (const [p, e] of this.suppressMap) {
      if (e.until <= now) continue;
      if (rel === p) return true;
      if (e.cascade && rel.startsWith(p + '/')) return true;
    }
    return false;
  }

  // ---------- connection ----------

  connect(url) {
    return new Promise((resolve, reject) => {
      this.url = url;
      this.wanted = true;
      let settled = false;
      const ws = new WebSocket(url, { handshakeTimeout: 6000 });
      this.ws = ws;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.wanted = false;
        try {
          ws.terminate();
        } catch {}
        reject(new Error('Connection timed out'));
      }, 8000);

      ws.on('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });
      ws.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.wanted = false;
          reject(err);
        }
      });
      ws.on('close', (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.wanted = false;
          reject(new Error('Connection closed (' + code + ')'));
          return;
        }
        this.handleClose(ws);
      });
      ws.on('message', (data, isBinary) => this.onWire(data, isBinary));
    });
  }

  reconnect() {
    if (!this.wanted || !this.url) return;
    const ws = new WebSocket(this.url, { handshakeTimeout: 6000 });
    this.ws = ws;
    ws.on('open', () => {
      this.emit('log', { text: 'Reconnected to sync server', kind: 'info' });
      this.emit('conn', 'open');
    });
    ws.on('error', () => {});
    ws.on('close', () => this.handleClose(ws));
    ws.on('message', (data, isBinary) => this.onWire(data, isBinary));
  }

  handleClose(ws) {
    if (ws !== this.ws) return;
    this.ws = null;
    this.transfers.clear();
    const hadPeer = this.peerConnected;
    if (hadPeer) {
      this.peerConnected = false;
      this.remoteState.clear();
      this.remoteDirs.clear();
      this.suppressMap.clear();
      this.stopWatcher();
      this.emit('peer', false);
    }
    if (this.wanted) {
      this.emit('conn', 'reconnecting');
      clearTimeout(this.retryTimer);
      this.retryTimer = setTimeout(() => {
        if (this.wanted) this.reconnect();
      }, 2500);
    } else {
      this.emit('conn', 'closed');
    }
  }

  disconnect() {
    this.wanted = false;
    clearTimeout(this.retryTimer);
    clearTimeout(this.quietTimer);
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close();
      } catch {}
    }
    const hadPeer = this.peerConnected;
    this.peerConnected = false;
    this.transfers.clear();
    this.remoteState.clear();
    this.remoteDirs.clear();
    this.suppressMap.clear();
    this.stopWatcher();
    if (hadPeer) this.emit('peer', false);
    this.emit('conn', 'closed');
  }

  // ---------- wire receive ----------

  onWire(data, isBinary) {
    this.incoming = this.incoming
      .then(() => (isBinary ? this.handleBinary(data) : this.handleText(data)))
      .catch((err) => {
        this.emit('log', { text: 'Sync error: ' + err.message, kind: 'err' });
      });
  }

  async handleText(data) {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'peers':
        if (msg.connected && !this.peerConnected) this.onPeerUp();
        else if (!msg.connected && this.peerConnected) this.onPeerDown();
        break;
      case 'manifest':
        await this.handleManifest(msg);
        break;
      case 'op':
        await this.handleOp(msg);
        break;
      case 'put':
        await this.handlePut(msg);
        break;
    }
  }

  onPeerUp() {
    this.peerConnected = true;
    this.emit('peer', true);
    this.emit('log', { text: 'Friend device connected. Syncing folder...', kind: 'info' });
    // A guest without a folder waits for the host's manifest, which carries
    // the folder name. The folder is created, then normal sync starts.
    if (this.root) {
      this.startWatcher();
      this.sendManifest().catch(() => {});
    }
  }

  onPeerDown() {
    this.peerConnected = false;
    this.transfers.clear();
    this.remoteState.clear();
    this.remoteDirs.clear();
    this.suppressMap.clear();
    this.stopWatcher();
    this.emit('peer', false);
    this.emit('log', { text: 'Friend device disconnected', kind: 'info' });
  }

  handleBinary(buf) {
    if (buf.length < 4) return;
    const len = buf.readUInt32LE(0);
    if (buf.length < 4 + len) return;
    let header;
    try {
      header = JSON.parse(buf.subarray(4, 4 + len).toString());
    } catch {
      return;
    }
    if (header.t !== 'c') return;
    const t = this.transfers.get(header.id);
    if (!t) return;
    const payload = buf.subarray(4 + len);
    if (payload.length) {
      t.chunks.push(Buffer.from(payload));
      t.received += payload.length;
    }
    if (header.last) return this.finalizeTransfer(t);
  }

  async handlePut(msg) {
    if (!this.root || typeof msg.id !== 'string' || typeof msg.path !== 'string') return;
    if (this.transfers.has(msg.id)) return;
    const t = {
      id: msg.id,
      path: msg.path,
      mtime: Number(msg.mtime) || Date.now(),
      size: Number(msg.size) || 0,
      quiet: !!msg.quiet,
      chunks: [],
      received: 0,
    };
    if (t.size === 0) return this.finalizeTransfer(t);
    this.transfers.set(t.id, t);
  }

  async finalizeTransfer(t) {
    this.transfers.delete(t.id);
    if (!this.root) return;
    let target;
    try {
      target = safeJoin(this.root, t.path);
    } catch {
      return;
    }
    try {
      await fsp.mkdir(path.dirname(target.full), { recursive: true });
      const tmp = target.full + TMP_MARK + t.id;
      const data = Buffer.concat(t.chunks);
      await fsp.writeFile(tmp, data);
      try {
        const dt = new Date(t.mtime);
        await fsp.utimes(tmp, dt, dt);
      } catch {}
      await fsp.rename(tmp, target.full);
      this.remoteState.set(target.rel, { mtime: t.mtime, size: data.length, at: Date.now() });
      if (this.watcher) {
        try {
          this.watcher.add(target.full);
        } catch {}
      }
      this.emit('fs');
      if (t.quiet) this.bumpQuiet();
      else this.emit('log', { text: `Received ${target.rel}`, kind: 'recv' });
    } catch (err) {
      this.emit('log', { text: `Could not save ${t.path}: ${err.message}`, kind: 'err' });
      try {
        await fsp.rm(target.full + TMP_MARK + t.id, { force: true });
      } catch {}
    }
  }

  bumpQuiet() {
    this.quietCount++;
    clearTimeout(this.quietTimer);
    this.quietTimer = setTimeout(() => {
      if (!this.quietCount) return;
      const n = this.quietCount;
      this.quietCount = 0;
      this.emit('log', { text: `Synced ${n} item${n > 1 ? 's' : ''} from friend`, kind: 'recv' });
    }, 700);
  }

  async handleOp(msg) {
    if (!this.root) return;
    let target;
    try {
      target = safeJoin(this.root, msg.path);
    } catch {
      return;
    }
    if (msg.op === 'mkdir') {
      this.remoteDirs.set(target.rel, Date.now() + 10000);
      try {
        await fsp.mkdir(target.full, { recursive: true });
        if (this.watcher) {
          try {
            this.watcher.add(target.full);
          } catch {}
        }
        this.emit('fs');
        if (msg.quiet) this.bumpQuiet();
        else this.emit('log', { text: `Created folder ${target.rel}`, kind: 'recv' });
      } catch {}
    } else if (msg.op === 'delete') {
      this.suppress(target.rel, true);
      try {
        await fsp.rm(target.full, { recursive: true, force: true });
        this.emit('fs');
        if (!msg.quiet) this.emit('log', { text: `Deleted ${target.rel}`, kind: 'del' });
      } catch {}
    }
  }

  // ---------- manifest sync ----------

  async sendManifest() {
    if (!this.root || !this.canSend()) return;
    const m = await buildManifest(this.root);
    this.sendJson({
      type: 'manifest',
      peerId: this.peerId,
      folderName: path.basename(this.root),
      dirs: m.dirs,
      files: m.files,
    });
  }

  async handleManifest(msg) {
    if (!Array.isArray(msg.files) || !this.canSend()) return;
    let createdRoot = false;
    if (!this.root) {
      if (this.role !== 'guest' || !this.saveLocation) return;
      await this.prepareGuestRoot(msg.folderName);
      if (!this.root) return;
      createdRoot = true;
    }
    const local = await buildManifest(this.root);
    const remoteFiles = new Map(msg.files.map((f) => [f.path, f]));
    const remoteDirs = new Set(Array.isArray(msg.dirs) ? msg.dirs : []);

    for (const d of local.dirs) {
      if (!remoteDirs.has(d)) this.sendJson({ type: 'op', op: 'mkdir', path: d, quiet: true });
    }

    let sent = 0;
    for (const f of local.files) {
      if (!this.canSend()) break;
      const r = remoteFiles.get(f.path);
      let send = false;
      if (!r) send = true;
      else if (f.mtime > r.mtime + MTIME_TOLERANCE) send = true;
      else if (Math.abs(f.mtime - r.mtime) <= MTIME_TOLERANCE && f.size !== r.size && this.peerId < msg.peerId) {
        send = true;
      }
      if (send) {
        await this.sendFile(f.path, f.size, f.mtime, true);
        sent++;
      }
    }
    if (sent) this.emit('log', { text: `Sent ${sent} item${sent > 1 ? 's' : ''} to friend`, kind: 'send' });
    // Tell the host our new (empty) folder is ready so it can send everything.
    if (createdRoot) this.sendManifest().catch(() => {});
  }

  // ---------- wire send ----------

  canSend() {
    return !!(this.ws && this.ws.readyState === 1);
  }

  sendJson(obj) {
    if (!this.canSend()) return;
    try {
      this.ws.send(JSON.stringify(obj));
    } catch {}
  }

  sendChunk(id, payload, last) {
    if (!this.canSend()) return;
    const header = Buffer.from(JSON.stringify({ t: 'c', id, last: !!last }));
    const frame = Buffer.allocUnsafe(4 + header.length + payload.length);
    frame.writeUInt32LE(header.length, 0);
    header.copy(frame, 4);
    if (payload.length) payload.copy(frame, 4 + header.length);
    try {
      this.ws.send(frame, { binary: true });
    } catch {}
  }

  async sendFile(rel, size, mtime, quiet = false) {
    if (!this.root || !this.canSend()) return;
    let target;
    try {
      target = safeJoin(this.root, rel);
    } catch {
      return;
    }
    let handle;
    try {
      handle = await fsp.open(target.full, 'r');
    } catch {
      return;
    }
    try {
      const id = crypto.randomBytes(6).toString('hex');
      this.sendJson({ type: 'put', id, path: target.rel, size, mtime, quiet });
      const buf = Buffer.allocUnsafe(CHUNK_SIZE);
      let pos = 0;
      let lastSent = false;
      while (pos < size && this.canSend()) {
        const want = Math.min(CHUNK_SIZE, size - pos);
        const { bytesRead } = await handle.read(buf, 0, want, pos);
        if (bytesRead <= 0) break;
        const last = pos + bytesRead >= size;
        this.sendChunk(id, buf.subarray(0, bytesRead), last);
        pos += bytesRead;
        lastSent = last;
      }
      if (!lastSent) this.sendChunk(id, Buffer.alloc(0), true);
    } catch (err) {
      this.emit('log', { text: `Could not send ${rel}: ${err.message}`, kind: 'err' });
      return;
    } finally {
      try {
        await handle.close();
      } catch {}
    }
    if (!quiet) this.emit('log', { text: `Sent ${rel}`, kind: 'send' });
  }
}

module.exports = { SyncEngine, buildManifest, safeJoin };
