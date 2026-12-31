# FolderSync

Live folder sync between two PCs, with a desktop app that looks like a normal file explorer.

The host shares a folder and gets a **room code**. The friend enters only that room code. The app creates the same-named folder on the friend's PC (with all files, nested folders and empty folders) and keeps both sides in sync live. Edits, new files, renames and deletes sync in both directions.

## How it works

- **Desktop app** (Electron, this repo root): file sync engine (`lib/sync.js`) + explorer UI (`src/`).
- **Backend** (`backend/`): small Node server with a REST API and WebSocket rooms. Room codes are stored in **Neon Postgres**. It runs on **Render**.
- The backend pairs the two PCs by room code and forwards live changes between them. No LAN or port forwarding needed — both PCs only need internet.

## Full setup guide

See **[SETUP_GUIDE.md](SETUP_GUIDE.md)** for step-by-step instructions: GitHub, Neon Postgres, Render deploy, and using the app.

## Run locally (quick)

```bash
# terminal 1: backend (in-memory rooms when DATABASE_URL is not set)
cd backend
npm install
npm start          # http://localhost:8080

# terminal 2: desktop app
npm install
npm start
```

In the app, the default backend URL is `http://localhost:8080`. Host: choose a folder and click **Start room**. Guest: enter the room code and click **Join room**.

## Build the Windows app

```bash
npm run dist       # -> dist/FolderSync 1.0.0.exe (portable)
```

## Check the sync engine + backend

```bash
npm run check:sync
```

## Good to know

- Files are copied as exact bytes. Folder structure is kept exactly the same.
- If the same file changes on both sides, the newer modified time wins.
- Rooms expire after 24 hours. The host can close the room with **Disconnect**.
- Live deletes sync while connected. If a file is deleted while the other PC is offline, the file is copied back when the PC reconnects.
- Temp files named `*.ffsync-tmp-*` are used while receiving a file and are renamed to the real name when done.
