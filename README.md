# FolderSync

**Live folder sync between two PCs, controlled by a room code.**  
A Windows desktop app with an Explorer-style UI. One person shares a folder; the other person only enters a 6-character room code. The same folder (same name, all files, nested and empty folders) is created on the other PC automatically and stays in sync live in both directions.

Built with **Electron**, a small **Node.js** backend, **WebSocket** rooms, **Neon Postgres** for room codes, and **Render** for hosting.

## Download

Get the ready-to-run Windows app from the **[latest release](https://github.com/AadritIND/foldersync/releases/latest)**.

- **Download link:** [github.com/AadritIND/foldersync/releases/latest](https://github.com/AadritIND/foldersync/releases/latest)
- **File:** `FolderSync.1.1.0.exe` (portable, no installer needed)
- **Backend URL:** `https://foldersync-backend.onrender.com` — this is already filled in on the app's setup screen. Keep it the same on both PCs.

You only need to change the backend URL if you deploy your own backend. The steps are in [SETUP_GUIDE.md](SETUP_GUIDE.md).

## Screenshots

**Setup screen** — choose a folder to share, or join a friend's room with only the room code:

![FolderSync setup screen](docs/screenshots/setup.png)

**Explorer view** — the shared folder with live connection status, folder tree, and activity log:

![FolderSync explorer view](docs/screenshots/explorer.png)

---

## Features

- **One-code pairing** — host clicks **Start room** and shares a 6-character code. No IP address, LAN, or port forwarding.
- **Same folder, auto-created** — the guest picks a save location (default: Desktop). The host's folder name and full structure are recreated there.
- **Live two-way sync** — new files, edits, renames, new folders, empty folders, and deletes sync as they happen.
- **Nested and empty folders** — the whole tree is mirrored, not just files.
- **Binary-safe** — files are copied as exact bytes with chunked transfer and atomic temp-file rename.
- **Explorer-style desktop UI** — sidebar folder tree, activity log, connection status pill.
- **Room-code backend** — room codes and host tokens live in Postgres (Neon). No relay server or VPN needed; both PCs only need internet.
- **Small and self-contained** — Electron app, backend, and setup scripts in one repository.

---

## How it works

```
 Host PC (FolderSync app)                          Guest PC (FolderSync app)
 ┌──────────────────────┐                          ┌──────────────────────┐
 │  folder watcher      │                          │  folder watcher      │
 │  (chokidar)          │                          │  (chokidar)          │
 └─────────┬────────────┘                          └─────────▲────────────┘
           │ WebSocket                                  WebSocket
           ▼                                                │
 ┌─────────────────────────────────────────────────────────────────────┐
 │              FolderSync backend (Node.js on Render)                 │
 │   REST: POST /api/rooms, GET /api/rooms/:code, GET /health          │
 │   WS:   /ws?room=CODE&role=host|guest   (pairs exactly 2 clients)   │
 └───────────────────────────┬─────────────────────────────────────────┘
                             │ room codes, tokens, expiry
                             ▼
                    ┌─────────────────┐
                    │  Neon Postgres  │
                    └─────────────────┘
```

1. The host picks a folder. The app calls `POST /api/rooms` and gets a room code plus a host token (kept only in the host app's main process).
2. The host connects to `/ws` as `host`. The guest enters the code and connects as `guest`.
3. The host sends a manifest (folder name + file list). The guest creates the same-named folder in the chosen save location and pulls missing files.
4. Both sides watch their folder. Local changes are sent over WebSocket; remote changes are written back without echo loops.
5. When a file changes on both sides, the newer modified time wins. Writes go to a temp file (`*.ffsync-tmp-*`) and are renamed when complete, so half-written files never appear.

---

## Tech stack

| Part | Technology |
|---|---|
| Desktop app | Electron 33, chokidar 3, ws 8 |
| UI | Plain HTML / CSS / JavaScript (no framework) |
| Backend | Node.js `http` server + `ws` WebSocket server |
| Database | Postgres (Neon), accessed with `pg` |
| Hosting | Render (free Web Service, `render.yaml` blueprint included) |
| Packaging | electron-builder (Windows portable `.exe`) |

---

## Requirements

- Windows 10/11
- [Node.js 18+](https://nodejs.org) (for running from source)
- Internet on both PCs
- Optional for your own deployment: free accounts on [Neon](https://neon.tech) and [Render](https://render.com)

---

## Run locally

The backend runs in **memory mode** when `DATABASE_URL` is not set — no database needed for a quick test.

```bash
# Terminal 1 — backend on http://localhost:8080
cd backend
npm install
npm start

# Terminal 2 — desktop app (from repo root)
npm install
npm start
```

In the app:

1. Set **Backend server URL** to `http://localhost:8080` and click **Save** (the app fills in the hosted backend URL by default).
2. **Host:** choose a folder, click **Start room**, note the code.
3. **Guest:** run `npm start` again for a second window, enter the code, click **Join room**.

---

## Deploy your own backend

The repo includes everything needed:

- **Neon Postgres** — create a project and copy the connection string. The `rooms` table is created automatically on first start (or run [`backend/schema.sql`](backend/schema.sql) manually).
- **Render** — use the included [`render.yaml`](render.yaml) blueprint (service `foldersync-backend`, root directory `backend`), or create a Web Service manually:
  - Root Directory: `backend`
  - Build Command: `npm install`
  - Start Command: `npm start`
  - Environment variable: `DATABASE_URL` = your Neon connection string
  - Instance Type: Free
- Check the deploy by opening `https://<your-render-url>/health`. It should return:

```json
{"ok":true,"service":"foldersync-backend","db":"postgres"}
```

If it shows `"db":"memory"`, the `DATABASE_URL` variable is missing on Render.

The app already uses the hosted backend at `https://foldersync-backend.onrender.com`. If you deploy your own, enter `https://<your-render-url>` in **Backend server URL** on both PCs.

> Render's free tier sleeps after about 15 minutes of inactivity. The first request can take 30–60 seconds; the app shows a retry message when it times out. While the FolderSync app is open, it pings `/health` every 10 minutes, so the server stays awake. This needs at least one PC with the app open.

Step-by-step instructions (in Hinglish) are in **[SETUP_GUIDE.md](SETUP_GUIDE.md)**.

---

## Build the Windows app

```bash
npm run dist      # -> dist/FolderSync 1.1.0.exe (portable)
```

The portable exe needs no installer. Copy it to the other PC and run it.

---

## Check the backend and sync engine

```bash
npm run check:sync
```

This starts the backend in memory mode, then tests room creation, code lookup, closed-room rejection, host-token checks, same-named guest folder creation, nested and empty folders, binary transfer, live edits, guest-to-host sync, rename, and deletes.

---

## API reference

Base URL: `http://localhost:8080` or `https://<your-render-url>`.

| Method | Path | Description |
|---|---|---|
| `POST` | `/api/rooms` | Body `{ "hostName": "...", "folderName": "..." }` → `{ code, token, expiresAt }`. Keep `token` private. |
| `GET` | `/api/rooms/:code` | → `{ exists, open, folderName, connected, expiresAt }` |
| `POST` | `/api/rooms/:code/close` | Header `x-host-token` closes the room. |
| `GET` | `/health` | → `{ ok, service, db }` where `db` is `postgres` or `memory`. |
| WebSocket | `/ws?room=CODE&role=host&token=...` | Host connection. |
| WebSocket | `/ws?room=CODE&role=guest` | Guest connection. Only one guest per room. |

Backend environment variables:

| Variable | Default | Description |
|---|---|---|
| `DATABASE_URL` | _(unset)_ | Neon/Postgres connection string. Unset = memory mode. |
| `PORT` | `8080` | Port to listen on (Render sets this). |
| `ROOM_TTL_HOURS` | `24` | Hours a room code stays valid. |
| `CLEANUP_INTERVAL_MINUTES` | `10` | How often expired rooms are deleted from the database. |

---

## Project structure

```
.
├── main.js                Electron main process: settings, backend calls, IPC, folder pickers
├── preload.js             Context-isolated preload API (window.api)
├── lib/
│   └── sync.js            Sync engine: watchers, manifest, echo suppression, chunked transfer
├── src/
│   ├── index.html         App layout (setup screen + explorer view)
│   ├── renderer.js        UI logic
│   └── styles.css         Styling
├── backend/
│   ├── server.js          REST routes + WebSocket room pairing
│   ├── db.js              Postgres store (pg) with in-memory fallback
│   ├── schema.sql         rooms table
│   ├── package.json       Backend dependencies and start script
│   └── .env.example       Environment variable template
├── scripts/
│   └── sync-check.js      End-to-end check for backend + engine
├── render.yaml            Render blueprint
├── SETUP_GUIDE.md         Full setup guide (Hinglish)
└── package.json           Desktop app scripts and electron-builder config
```

---

## Good to know

- Files are copied as exact bytes; folder names and structure are kept exactly the same.
- If the same file changes on both sides, the newer modified time wins.
- Rooms expire after 24 hours. The host can close the room with **Disconnect**.
- Live deletes sync while connected. A file deleted while the other PC is offline is copied back on reconnect.
- Temporary files named `*.ffsync-tmp-*` are used while receiving a file and renamed to the real name when done.
- Symlinks are skipped. Hidden files and dotfiles are synced like normal files.
- Only two people per room: one host and one guest.
- Never share the host token; only the room code is meant to be shared.
- While the app is open, it pings the backend `/health` endpoint every 10 minutes (and once right after the backend URL is saved), so the free Render server does not go to sleep.

---

## Troubleshooting

| Problem | Fix |
|---|---|
| `Could not reach the backend server` | Check the Backend server URL in the app, and that the PC has internet. |
| `Backend server did not answer in time` | Render's free server was asleep. Wait a little and retry. |
| `Room code "XXXXXX" was not found` | Wrong code, or the room expired/closed. Ask the host for a new code. |
| `This room is closed now` | The host disconnected or closed the app. Host should click **Start room** again. |
| `/health` shows `"db":"memory"` | `DATABASE_URL` is missing on Render. Add it and redeploy. |
| Deploy log says `password authentication failed` or `ENOTFOUND` | Copy the full Neon connection string, including `?sslmode=require`, into `DATABASE_URL`. |
| `relation "rooms" does not exist` | The backend did not start successfully once. Check Render logs, or run `backend/schema.sql` in the Neon SQL editor. |

---

## Contact

Built by [AadritIND](https://github.com/AadritIND).  
Repo: [https://github.com/AadritIND/foldersync](https://github.com/AadritIND/foldersync)
