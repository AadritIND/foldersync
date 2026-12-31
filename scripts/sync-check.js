'use strict';
// Manual check for the backend + sync engine (no Neon needed: the backend
// runs in in-memory mode here). It verifies:
//  - room codes through the REST API (create, check, close)
//  - guest gets the same-named folder with full structure
//  - edits, new files, renames and deletes sync both ways
// Run: npm run check:sync
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { createBackend } = require('../backend/server');
const { SyncEngine } = require('../lib/sync');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, label, timeout = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      if (await fn()) return;
    } catch {}
    await sleep(100);
  }
  throw new Error('Timed out: ' + label);
}

async function exists(p) {
  try {
    await fsp.stat(p);
    return true;
  } catch {
    return false;
  }
}

async function read(p) {
  return fsp.readFile(p, 'utf8');
}

async function main() {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'foldersync-check-'));
  const pcA = path.join(base, 'pcA');
  const pcB = path.join(base, 'pcB');
  const hostDir = path.join(pcA, 'School Project');
  const guestSave = path.join(pcB, 'Desktop');
  const guestDir = path.join(guestSave, 'School Project');
  await fsp.mkdir(hostDir, { recursive: true });
  await fsp.mkdir(guestSave, { recursive: true });

  const backend = await createBackend({ port: 0, host: '127.0.0.1', databaseUrl: '', log: () => {} });
  const baseUrl = `http://127.0.0.1:${backend.port}`;
  const a = new SyncEngine();
  const b = new SyncEngine();
  const errors = [];
  a.on('log', (l) => l.kind === 'err' && errors.push('A: ' + l.text));
  b.on('log', (l) => l.kind === 'err' && errors.push('B: ' + l.text));

  let failures = 0;
  const check = (cond, label) => {
    if (cond) console.log('PASS  ' + label);
    else {
      failures++;
      console.log('FAIL  ' + label);
    }
  };

  try {
    // Host shares a folder with nested folders, an empty folder and files.
    a.role = 'host';
    a.setFolder(hostDir);
    // Guest only picks a save location; the folder is created from the host.
    b.role = 'guest';
    b.setSaveLocation(guestSave);
    await fsp.mkdir(path.join(hostDir, 'docs', 'nested', 'deep'), { recursive: true });
    await fsp.mkdir(path.join(hostDir, 'empty-folder'), { recursive: true });
    await fsp.writeFile(path.join(hostDir, 'readme.txt'), 'hello from host');
    await fsp.writeFile(path.join(hostDir, 'docs', 'nested', 'deep', 'note.txt'), 'deep note');
    await fsp.writeFile(path.join(hostDir, 'docs', 'data.bin'), Buffer.alloc(700 * 1024, 7));

    // 1. REST API: create a room and get a code
    const createRes = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hostName: 'pcA', folderName: 'School Project' }),
    });
    const room = await createRes.json();
    check(createRes.status === 201 && /^[A-Z0-9]{6}$/.test(room.code) && !!room.token, 'POST /api/rooms gives a room code');

    const checkRes = await fetch(`${baseUrl}/api/rooms/${room.code}`);
    const checkBody = await checkRes.json();
    check(checkRes.status === 200 && checkBody.exists === true && checkBody.open === true, 'GET /api/rooms/:code finds the room');
    check(checkBody.folderName === 'School Project', 'room stores the folder name in the database');

    const badRes = await fetch(`${baseUrl}/api/rooms/ZZZZZZ`);
    check(badRes.status === 404, 'unknown room code returns 404');

    // 2. Both apps connect with only the room code (host also has its token)
    const wsUrl = `ws://127.0.0.1:${backend.port}/ws?room=${room.code}`;
    await a.connect(`${wsUrl}&role=host&token=${room.token}`);
    await b.connect(`${wsUrl}&role=guest`);

    // 3. guest gets the same-named folder with full structure
    await waitFor(() => exists(path.join(guestDir, 'docs', 'nested', 'deep', 'note.txt')), 'initial nested file');
    check(b.root === guestDir, 'same-named folder created on guest side');
    check((await read(path.join(guestDir, 'readme.txt'))) === 'hello from host', 'initial file copied host -> guest');
    check((await read(path.join(guestDir, 'docs', 'nested', 'deep', 'note.txt'))) === 'deep note', 'deep nested file copied');
    check(await exists(path.join(guestDir, 'empty-folder')), 'empty folder copied');
    const binB = await fsp.readFile(path.join(guestDir, 'docs', 'data.bin'));
    check(binB.length === 700 * 1024 && binB.every((x) => x === 7), 'large binary file copied intact');

    // 4. live edit on host
    await fsp.writeFile(path.join(hostDir, 'readme.txt'), 'edited on host');
    await waitFor(async () => (await read(path.join(guestDir, 'readme.txt'))) === 'edited on host', 'live edit host -> guest');
    check(true, 'live file edit synced host -> guest');
    await sleep(600);
    check((await read(path.join(hostDir, 'readme.txt'))) === 'edited on host', 'edit did not bounce back');

    // 5. new nested folder + file created on guest -> host
    await fsp.mkdir(path.join(guestDir, 'fromGuest', 'inner'), { recursive: true });
    await fsp.writeFile(path.join(guestDir, 'fromGuest', 'inner', 'g.txt'), 'made on guest');
    await waitFor(async () => (await read(path.join(hostDir, 'fromGuest', 'inner', 'g.txt'))) === 'made on guest', 'guest -> host nested file');
    check(true, 'new nested folder + file synced guest -> host');

    // 6. rename-style edit (new file + delete old) on host
    await fsp.rename(path.join(hostDir, 'fromGuest', 'inner', 'g.txt'), path.join(hostDir, 'fromGuest', 'inner', 'g2.txt'));
    await waitFor(
      async () => !(await exists(path.join(guestDir, 'fromGuest', 'inner', 'g.txt'))) && (await exists(path.join(guestDir, 'fromGuest', 'inner', 'g2.txt'))),
      'rename sync'
    );
    check(true, 'rename synced host -> guest');

    // 7. delete file on guest -> host
    await fsp.rm(path.join(guestDir, 'readme.txt'));
    await waitFor(async () => !(await exists(path.join(hostDir, 'readme.txt'))), 'delete file guest -> host');
    check(true, 'file delete synced guest -> host');

    // 8. delete nested folder on host -> guest
    await fsp.rm(path.join(hostDir, 'docs'), { recursive: true, force: true });
    await waitFor(async () => !(await exists(path.join(guestDir, 'docs'))), 'delete folder host -> guest');
    check(true, 'nested folder delete synced host -> guest');

    // 9. wrong host token is rejected on the socket
    const badWs = new WebSocket(`${wsUrl}&role=host&token=wrongtoken`);
    const badCode = await new Promise((resolve) => {
      badWs.addEventListener('close', (ev) => resolve(ev.code));
      badWs.addEventListener('error', () => resolve('error'));
      setTimeout(() => resolve('timeout'), 4000);
    });
    check(badCode === 4003, 'bad host token rejected (close code ' + badCode + ')');

    // 10. no temp files left behind
    const leftA = (await fsp.readdir(hostDir)).filter((n) => n.includes('.ffsync-tmp-'));
    const leftB = (await fsp.readdir(guestDir)).filter((n) => n.includes('.ffsync-tmp-'));
    check(leftA.length === 0 && leftB.length === 0, 'no temp files left behind');

    // 11. host closes the room
    const closeBad = await fetch(`${baseUrl}/api/rooms/${room.code}/close`, { method: 'POST', headers: { 'x-host-token': 'nope' } });
    check(closeBad.status === 403, 'close room needs the right host token');
    const closeRes = await fetch(`${baseUrl}/api/rooms/${room.code}/close`, { method: 'POST', headers: { 'x-host-token': room.token } });
    check(closeRes.status === 200, 'host can close the room');
    const afterClose = await (await fetch(`${baseUrl}/api/rooms/${room.code}`)).json();
    check(afterClose.exists === true && afterClose.open === false, 'closed room cannot be joined');

    check(errors.length === 0, 'no sync errors' + (errors.length ? ': ' + errors.join(' | ') : ''));
  } finally {
    a.disconnect();
    b.disconnect();
    await backend.close();
    await sleep(200);
    try {
      await fsp.rm(base, { recursive: true, force: true });
    } catch {}
  }

  console.log(failures ? `\n${failures} check(s) failed` : '\nAll sync checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error('Check crashed:', err);
  process.exit(1);
});
