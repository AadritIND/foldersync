'use strict';
// Room storage. Uses Neon Postgres when DATABASE_URL is set.
// Without DATABASE_URL it falls back to an in-memory store (local dev only).

function pgStore(url) {
  const { Pool } = require('pg');
  const isLocal = /localhost|127\.0\.0\.1/i.test(url);
  const pool = new Pool({
    connectionString: url,
    ssl: isLocal ? undefined : { rejectUnauthorized: false },
    max: 5,
    idleTimeoutMillis: 30000,
  });
  const map = (row) =>
    row
      ? {
          code: row.code,
          hostToken: row.host_token,
          hostName: row.host_name,
          folderName: row.folder_name,
          status: row.status,
          createdAt: row.created_at,
          expiresAt: row.expires_at,
        }
      : null;

  return {
    kind: 'postgres',
    async init() {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS rooms (
          code TEXT PRIMARY KEY,
          host_token TEXT NOT NULL,
          host_name TEXT,
          folder_name TEXT,
          status TEXT NOT NULL DEFAULT 'open',
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          expires_at TIMESTAMPTZ NOT NULL
        )
      `);
      await pool.query('CREATE INDEX IF NOT EXISTS rooms_expires_idx ON rooms (expires_at)');
    },
    async createRoom({ code, hostToken, hostName, folderName, expiresAt }) {
      try {
        const r = await pool.query(
          `INSERT INTO rooms (code, host_token, host_name, folder_name, expires_at)
           VALUES ($1, $2, $3, $4, $5) RETURNING *`,
          [code, hostToken, hostName || '', folderName || '', new Date(expiresAt)]
        );
        return map(r.rows[0]);
      } catch (err) {
        if (err.code === '23505') return null; // duplicate code, caller retries
        throw err;
      }
    },
    async getRoom(code) {
      const r = await pool.query('SELECT * FROM rooms WHERE code = $1', [code]);
      return map(r.rows[0]);
    },
    async closeRoom(code, hostToken) {
      const r = await pool.query(
        `UPDATE rooms SET status = 'closed' WHERE code = $1 AND host_token = $2 RETURNING *`,
        [code, hostToken]
      );
      return map(r.rows[0]);
    },
    async deleteExpired() {
      const r = await pool.query('DELETE FROM rooms WHERE expires_at < now()');
      return r.rowCount || 0;
    },
  };
}

function memoryStore() {
  const rooms = new Map();
  return {
    kind: 'memory',
    async init() {},
    async createRoom(data) {
      if (rooms.has(data.code)) return null;
      const room = { ...data, status: 'open', createdAt: new Date() };
      rooms.set(data.code, room);
      return room;
    },
    async getRoom(code) {
      return rooms.get(code) || null;
    },
    async closeRoom(code, hostToken) {
      const room = rooms.get(code);
      if (!room || room.hostToken !== hostToken) return null;
      room.status = 'closed';
      return room;
    },
    async deleteExpired() {
      const now = Date.now();
      let removed = 0;
      for (const [code, room] of rooms) {
        if (new Date(room.expiresAt).getTime() < now) {
          rooms.delete(code);
          removed++;
        }
      }
      return removed;
    },
  };
}

function createStore(databaseUrl) {
  if (databaseUrl) return pgStore(databaseUrl);
  return memoryStore();
}

module.exports = { createStore };
