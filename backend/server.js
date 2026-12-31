'use strict';
// FolderSync backend
// - REST API for room codes (stored in Neon Postgres)
// - WebSocket room pairing for live sync between two FolderSync desktop apps
// Deploy on Render as a Web Service. Start command: npm start
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { createStore } = require('./db');

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I

function makeCode() {
  let s = '';
  for (let i = 0; i < 6; i++) s += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
  return s;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 20 * 1024) {
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function createBackend(options = {}) {
  const port = options.port !== undefined ? options.port : Number(process.env.PORT) || 8080;
  const host = options.host || '0.0.0.0';
  const databaseUrl = options.databaseUrl !== undefined ? options.databaseUrl : process.env.DATABASE_URL;
  const log = options.log || console.log;
  const ttlHours = Number(options.ttlHours || process.env.ROOM_TTL_HOURS || 24);
  const roomTtlMs = ttlHours * 3600 * 1000;
  const cleanupMinutes = Number(
    options.cleanupMinutes || process.env.CLEANUP_INTERVAL_MINUTES || 10
  );
  const cleanupIntervalMs = Math.max(1, cleanupMinutes) * 60 * 1000;

  return new Promise((resolve, reject) => {
    const store = createStore(databaseUrl);

    store
      .init()
      .then(() => {
        const sockets = new Map(); // code -> { host: ws, guest: ws }

        const server = http.createServer(async (req, res) => {
          try {
            if (req.method === 'OPTIONS') {
              res.writeHead(204, {
                'access-control-allow-origin': '*',
                'access-control-allow-headers': 'content-type',
                'access-control-allow-methods': 'GET, POST, OPTIONS',
              });
              return res.end();
            }
            const url = new URL(req.url, 'http://localhost');
            const parts = url.pathname.split('/').filter(Boolean);

            if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/health')) {
              return sendJson(res, 200, { ok: true, service: 'foldersync-backend', db: store.kind });
            }

            // Create a room -> get a room code.
            if (req.method === 'POST' && url.pathname === '/api/rooms') {
              const body = await readJsonBody(req);
              const hostName = String(body.hostName || '').slice(0, 80);
              const folderName = String(body.folderName || '').slice(0, 200);
              const hostToken = crypto.randomBytes(16).toString('hex');
              const expiresAt = new Date(Date.now() + roomTtlMs);
              for (let i = 0; i < 8; i++) {
                const code = makeCode();
                const room = await store.createRoom({ code, hostToken, hostName, folderName, expiresAt });
                if (room) {
                  log(`room created: ${code} (${folderName || 'folder'})`);
                  return sendJson(res, 201, {
                    code: room.code,
                    token: hostToken,
                    expiresAt: new Date(room.expiresAt).getTime(),
                  });
                }
              }
              return sendJson(res, 500, { error: 'Could not generate a room code. Try again.' });
            }

            // Check a room code (used by the friend before joining).
            if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'rooms' && parts[2] && !parts[3]) {
              const code = decodeURIComponent(parts[2]).toUpperCase();
              const room = await store.getRoom(code);
              if (!room) return sendJson(res, 404, { exists: false });
              const open = room.status === 'open' && new Date(room.expiresAt).getTime() > Date.now();
              const r = sockets.get(code);
              return sendJson(res, 200, {
                exists: true,
                open,
                folderName: room.folderName || '',
                connected: !!(r && r.host && r.guest),
                expiresAt: new Date(room.expiresAt).getTime(),
              });
            }

            // Close a room (host presses Disconnect, or app quits).
            if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'rooms' && parts[2] && parts[3] === 'close') {
              const code = decodeURIComponent(parts[2]).toUpperCase();
              const body = await readJsonBody(req);
              const room = await store.getRoom(code);
              if (!room) return sendJson(res, 404, { error: 'Room not found' });
              if (req.headers['x-host-token'] !== room.hostToken) {
                return sendJson(res, 403, { error: 'Bad host token' });
              }
              await store.closeRoom(code, room.hostToken);
              const r = sockets.get(code);
              if (r) {
                for (const k of ['host', 'guest']) {
                  if (r[k]) {
                    try {
                      r[k].close(4002, 'Room closed');
                    } catch {}
                  }
                }
                sockets.delete(code);
              }
              log(`room closed: ${code}`);
              return sendJson(res, 200, { ok: true });
            }

            return sendJson(res, 404, { error: 'Not found' });
          } catch (err) {
            log('request error:', err.message);
            try {
              return sendJson(res, 500, { error: 'Server error' });
            } catch {}
          }
        });

        const wss = new WebSocketServer({ server });
        wss.on('connection', async (ws, req) => {
          let url;
          try {
            url = new URL(req.url, 'http://localhost');
          } catch {
            return ws.close(1008, 'Bad request');
          }
          if (url.pathname !== '/ws') return ws.close(1008, 'Bad path');

          const code = (url.searchParams.get('room') || '').trim().toUpperCase();
          const role = url.searchParams.get('role');
          const token = url.searchParams.get('token') || '';
          if (!/^[A-Z0-9]{4,10}$/.test(code) || (role !== 'host' && role !== 'guest')) {
            return ws.close(1008, 'Bad request');
          }

          let room;
          try {
            room = await store.getRoom(code);
          } catch (err) {
            log('room lookup error:', err.message);
            return ws.close(1011, 'Server error');
          }
          if (!room) return ws.close(4004, 'Room not found');
          if (room.status !== 'open' || new Date(room.expiresAt).getTime() <= Date.now()) {
            return ws.close(4002, 'Room closed');
          }
          if (role === 'host' && token !== room.hostToken) return ws.close(4003, 'Bad host token');

          let r = sockets.get(code);
          if (!r) {
            r = {};
            sockets.set(code, r);
          }
          // A fresh connection replaces an old socket for the same role.
          if (r[role] && r[role] !== ws) {
            try {
              r[role].close(4005, 'Replaced by a new connection');
            } catch {}
          }
          r[role] = ws;
          ws.roomCode = code;
          ws.role = role;

          const other = () => r[role === 'host' ? 'guest' : 'host'];
          const send = (sock, obj) => {
            if (sock && sock.readyState === 1) sock.send(JSON.stringify(obj));
          };
          const notify = () => {
            const connected = !!(r.host && r.guest);
            send(r.host, { type: 'peers', connected });
            send(r.guest, { type: 'peers', connected });
          };

          ws.on('message', (data, isBinary) => {
            const o = other();
            if (o && o.readyState === 1) o.send(data, { binary: isBinary });
          });
          ws.on('close', () => {
            if (r[role] !== ws) return; // already replaced by a newer socket
            delete r[role];
            const o = other();
            if (o && o.readyState === 1) send(o, { type: 'peers', connected: false });
            if (!r.host && !r.guest) sockets.delete(code);
          });
          ws.on('error', () => {});

          if (!other()) log(`room ${code}: ${role} waiting`);
          else log(`room ${code}: ${role} joined, pairing done`);
          notify();
        });

        // Delete expired rooms from the database. Runs once at startup (Render's
        // free tier wakes the process from sleep on a request, so this clears
        // rows that expired while the server was asleep) and then on a timer.
        const sweepExpired = async () => {
          try {
            const removed = await store.deleteExpired();
            if (removed > 0) log(`cleanup: removed ${removed} expired room(s)`);
            return removed;
          } catch (err) {
            log('cleanup error:', err.message);
            return 0;
          }
        };
        sweepExpired();
        const cleanup = setInterval(sweepExpired, cleanupIntervalMs);
        if (cleanup.unref) cleanup.unref();

        server.on('error', reject);
        server.listen(port, host, () => {
          const actualPort = server.address().port;
          resolve({
            port: actualPort,
            db: store.kind,
            sweepExpired,
            close: () =>
              new Promise((res) => {
                clearInterval(cleanup);
                for (const r of sockets.values()) {
                  for (const k of ['host', 'guest']) {
                    if (r[k]) {
                      try {
                        r[k].terminate();
                      } catch {}
                    }
                  }
                }
                for (const c of wss.clients) {
                  try {
                    c.terminate();
                  } catch {}
                }
                server.close(() => res());
              }),
          });
        });
      })
      .catch(reject);
  });
}

module.exports = { createBackend };

if (require.main === module) {
  createBackend()
    .then((b) => {
      console.log(`FolderSync backend listening on port ${b.port} (room store: ${b.db})`);
      if (b.db === 'memory') {
        console.log('WARNING: DATABASE_URL is not set. Rooms are kept in memory only.');
      }
    })
    .catch((err) => {
      console.error('Backend failed to start:', err.message);
      process.exit(1);
    });
}
