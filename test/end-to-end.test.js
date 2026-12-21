// Runs the real app on local storage, uploads a small order folder with the
// upload tool, then signs in and checks the gallery like a customer would.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import sharp from 'sharp';
import { loadConfig } from '../server/config.js';
import { createApp } from '../server/app.js';
import { uploadOrder, findPhotos, scanOrder } from '../uploader/upload.js';
import Database from 'better-sqlite3';
import yauzl from 'yauzl';
import { exiftool } from 'exiftool-vendored';
import { Readable, PassThrough } from 'node:stream';
import { orientationAfterTurn, tagsFor, safeName, splitPlan, sendZip } from '../server/download.js';
import { openDb, MIGRATIONS } from '../server/db.js';
import { todayLocal, addDays, isExpired } from '../server/app.js';
import { KEEP_BACKUPS } from '../server/backup.js';

const ADMIN_TOKEN = 'test-admin-token-0123456789abcdef';
let tmp, server, base, close, orderDir, db, backups;
const quiet = () => {};

async function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function makeImage(file, width, height, color) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await sharp({ create: { width, height, channels: 3, background: color } }).jpeg().toFile(file);
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-gallery-'));
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const config = loadConfig({
    SESSION_SECRET: 's'.repeat(48),
    ADMIN_TOKEN,
    STORAGE: 'local',
    DATA_DIR: path.join(tmp, 'data'),
    PUBLIC_URL: base,
    PORT: String(port),
  });
  const created = createApp(config);
  close = created.close;
  db = created.db;
  backups = created.backups;
  await new Promise((resolve) => (server = created.app.listen(port, '127.0.0.1', resolve)));

  orderDir = path.join(tmp, 'FP-1042 Martin');
  await makeImage(path.join(orderDir, 'Album 1', 'scan10.jpg'), 3000, 2000, '#a08a68');
  await makeImage(path.join(orderDir, 'Album 1', 'scan2.jpg'), 1200, 1600, '#6f7f72');
  await makeImage(path.join(orderDir, 'Shoebox', 'old.jpg'), 800, 600, '#9c7458');
  await makeImage(path.join(orderDir, 'loose.jpg'), 640, 480, '#5f6f80');
  fs.writeFileSync(path.join(orderDir, 'Album 1', 'notes.txt'), 'not a photo');
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await close();
  await exiftool.end();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('finds photos in natural order and ignores other files', () => {
  const found = findPhotos(orderDir).map((p) => `${p.folder}/${p.filename}`);
  assert.deepEqual(found, ['Album 1/scan2.jpg', 'Album 1/scan10.jpg', 'Other photos/loose.jpg', 'Shoebox/old.jpg']);
});

let access, cookie, apiBase;

test('admin API refuses a wrong token', async () => {
  const res = await fetch(`${base}/api/admin/orders`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer nope' },
    body: JSON.stringify({ code: 'FP-1', title: 'x' }),
  });
  assert.equal(res.status, 401);
});

test('uploads an order and creates its gallery link and code', async () => {
  const result = await uploadOrder({
    dir: orderDir,
    order: 'fp-1042',
    title: 'The Martin Family Collection',
    galleryUrl: base,
    adminToken: ADMIN_TOKEN,
    log: quiet,
  });
  assert.equal(result.uploaded, 4);
  assert.equal(result.failed.length, 0);
  assert.match(result.url, new RegExp(`^${base}/g/fp-1042-[a-z2-9]{8}$`));
  assert.ok(result.accessCode);
  assert.match(fs.readFileSync(path.join(orderDir, 'gallery-access.txt'), 'utf8'), new RegExp(result.accessCode));
  access = result;
});

test('running the upload again skips everything already there', async () => {
  const again = await uploadOrder({ dir: orderDir, order: 'FP-1042', galleryUrl: base, adminToken: ADMIN_TOKEN, log: quiet });
  assert.equal(again.uploaded, 0);
  assert.equal(again.skipped, 4);
  assert.equal(again.accessCode, undefined, 'the access code is not shown again');
});

test('the gallery asks for the code, then shows the photos', async () => {
  const page = await fetch(access.url);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Access code/);

  const slug = access.url.split('/').pop();
  apiBase = `${base}/api/g/${slug}`;
  assert.equal((await fetch(`${apiBase}/gallery`)).status, 401);

  const wrong = await fetch(`${apiBase}/sign-in`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: 'WRONG-0000' }),
  });
  assert.equal(wrong.status, 401);

  const right = await fetch(`${apiBase}/sign-in`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: access.accessCode.toLowerCase() }),
  });
  assert.equal(right.status, 200);
  cookie = right.headers.get('set-cookie').split(';')[0];
  assert.match(right.headers.get('set-cookie'), /HttpOnly/);

  const galleryPage = await fetch(access.url, { headers: { cookie } });
  assert.match(await galleryPage.text(), /gallery\.js/);

  const data = await (await fetch(`${apiBase}/gallery`, { headers: { cookie } })).json();
  assert.equal(data.order.title, 'The Martin Family Collection');
  assert.deepEqual(data.folders, [
    { name: 'Album 1', count: 2 },
    { name: 'Other photos', count: 1 },
    { name: 'Shoebox', count: 1 },
  ]);
  assert.deepEqual(data.photos.map((p) => p.filename), ['scan2.jpg', 'scan10.jpg', 'loose.jpg', 'old.jpg']);

  // Screen copies are shrunk to 2048 px; thumbnails to 480 px.
  const big = data.photos[1];
  assert.deepEqual([big.width, big.height], [3000, 2000]);
  const screen = await sharp(Buffer.from(await (await fetch(big.screen)).arrayBuffer())).metadata();
  assert.equal(Math.max(screen.width, screen.height), 2048);
  const thumb = await sharp(Buffer.from(await (await fetch(big.thumb)).arrayBuffer())).metadata();
  assert.equal(Math.max(thumb.width, thumb.height), 480);

  // A file link without its signature is refused.
  assert.equal((await fetch(big.thumb.split('?')[0])).status, 403);
});

const send = (changes, withCookie = true) =>
  fetch(`${apiBase}/changes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(withCookie ? { cookie } : {}) },
    body: JSON.stringify({ changes }),
  });
const gallery = async () => (await fetch(`${apiBase}/gallery`, { headers: { cookie } })).json();

test('customers can sort photos into custom folders and add details', async () => {
  assert.equal((await send([{ op: 'folder.create', name: 'Christmas' }], false)).status, 401);

  const before = await gallery();
  const [a, b, c] = before.photos.map((p) => p.id);
  const changes = [
    { op: 'folder.create', name: '  Christmas  ' },
    { op: 'photo.folder', photoId: a, name: 'Christmas', on: true },
    { op: 'photo.folder', photoId: a, name: 'Christmas', on: true }, // repeat is harmless
    { op: 'photo.folder', photoId: b, name: 'Cottage', on: true }, // creates the folder
    { op: 'photo.folder', photoId: c, name: 'Christmas', on: true },
    { op: 'photo.folder', photoId: c, name: 'Christmas', on: false },
    { op: 'photo.person', photoId: a, name: 'Grandma Rose', on: true },
    { op: 'photo.person', photoId: b, name: 'Grandma Rose', on: true },
    { op: 'photo.person', photoId: b, name: 'Uncle Pete', on: true },
    { op: 'photo.person', photoId: b, name: 'Uncle Pete', on: false },
    { op: 'photo.field', photoId: a, field: 'year', value: ' 1985 ' },
    { op: 'photo.field', photoId: a, field: 'caption', value: 'First snow' },
    { op: 'photo.field', photoId: a, field: 'owner', value: 'x' },
    { op: 'photo.enhance', photoId: b, on: true },
    { op: 'photo.folder', photoId: 999999, name: 'Christmas', on: true },
  ];
  const { results } = await (await send(changes)).json();
  assert.equal(results.length, changes.length);
  assert.deepEqual(
    results.map((r) => r.ok),
    [true, true, true, true, true, true, true, true, true, true, true, true, false, true, false]
  );

  const after = await gallery();
  assert.deepEqual(after.customFolders, ['Christmas', 'Cottage']);
  assert.deepEqual(after.people, ['Grandma Rose', 'Uncle Pete']);
  const byId = new Map(after.photos.map((p) => [p.id, p]));
  assert.deepEqual(byId.get(a).customFolders, ['Christmas']);
  assert.deepEqual(byId.get(b).customFolders, ['Cottage']);
  assert.deepEqual(byId.get(c).customFolders, []);
  assert.deepEqual(byId.get(a).people, ['Grandma Rose']);
  assert.deepEqual(byId.get(b).people, ['Grandma Rose']);
  assert.equal(byId.get(a).year, '1985');
  assert.equal(byId.get(a).caption, 'First snow');
  assert.equal(byId.get(b).enhance, true);
  assert.equal(byId.get(a).enhance, false);

  // Deleting a custom folder removes the copies, never the photos.
  await send([{ op: 'folder.delete', name: 'Christmas' }]);
  const later = await gallery();
  assert.deepEqual(later.customFolders, ['Cottage']);
  assert.equal(later.photos.length, 4);
  assert.deepEqual(later.photos.find((p) => p.id === a).customFolders, []);
});

test('custom folders have no practical limit, and other galleries are off limits', async () => {
  const names = Array.from({ length: 20 }, (_, i) => `Folder ${i + 1}`);
  const { results } = await (await send(names.map((name) => ({ op: 'folder.create', name })))).json();
  assert.ok(results.every((r) => r.ok));
  assert.equal((await gallery()).customFolders.length, 21); // plus "Cottage"

  const tooMany = await send(Array.from({ length: 201 }, () => ({ op: 'folder.create', name: 'x' })));
  assert.equal(tooMany.status, 400);

  // A second order's photo cannot be changed from this gallery.
  const other = path.join(tmp, 'FP-2000');
  await makeImage(path.join(other, 'Box', 'a.jpg'), 400, 300, '#888888');
  await uploadOrder({ dir: other, order: 'FP-2000', title: 'Other', galleryUrl: base, adminToken: ADMIN_TOKEN, log: quiet });
  const ids = new Set((await gallery()).photos.map((p) => p.id));
  const foreignId = Math.max(...ids) + 1;
  const res = await (await send([{ op: 'photo.enhance', photoId: foreignId, on: true }])).json();
  assert.equal(res.results[0].ok, false);
});

test('wrong codes lock the gallery for that address after five tries', async () => {
  const slug = access.url.split('/').pop();
  const tryCode = (code) =>
    fetch(`${base}/api/g/${slug}/sign-in`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    });
  for (let i = 0; i < 5; i++) await tryCode('WRONG-1111');
  const locked = await tryCode(access.accessCode);
  assert.equal(locked.status, 429, 'even the right code waits during the lockout');
});

test('unknown galleries show a friendly not-found page', async () => {
  const res = await fetch(`${base}/g/fp-9999-aaaaaaaa`);
  assert.equal(res.status, 404);
  assert.match(await res.text(), /couldn't find that gallery/);
});

test('scripts and styles are re-checked after updates', async () => {
  const js = await fetch(`${base}/assets/gallery.js`);
  assert.equal(js.headers.get('cache-control'), 'no-cache');
  const css = await fetch(`${base}/assets/app.css`);
  assert.equal(css.headers.get('cache-control'), 'no-cache');
  const img = await fetch(`${base}/assets/jar.png`);
  assert.match(img.headers.get('cache-control'), /max-age=3600/);
});

test('backs go with their fronts, and raw folders upload untouched', async () => {
  const dir = path.join(tmp, 'FP-3000 Lee');
  await makeImage(path.join(dir, 'Album 1', 'scan1.jpg'), 1000, 800, '#998877');
  await makeImage(path.join(dir, 'Album 1', 'scan1_b.jpg'), 1000, 800, '#ddddcc');
  await makeImage(path.join(dir, 'Album 1', 'scan2.jpg'), 900, 700, '#887766');
  await makeImage(path.join(dir, 'Album 1', 'stray_b.jpg'), 600, 400, '#556677'); // no front
  fs.mkdirSync(path.join(dir, 'Album 1', 'raw'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Album 1', 'raw', 'scan1.tif'), 'raw front bytes');
  fs.writeFileSync(path.join(dir, 'Album 1', 'raw', 'notes.xmp'), 'any file in raw is kept');
  fs.mkdirSync(path.join(dir, 'RAW', 'Box'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'RAW', 'Box', 'b.tif'), 'order-level raw');

  const scan = scanOrder(dir);
  assert.deepEqual(
    scan.photos.map((p) => [p.folder, p.filename, p.back?.filename ?? null]),
    [
      ['Album 1', 'scan1.jpg', 'scan1_b.jpg'],
      ['Album 1', 'scan2.jpg', null],
      ['Album 1', 'stray_b.jpg', null],
    ]
  );
  assert.deepEqual(scan.raws.map((r) => r.path), ['Album 1/raw/notes.xmp', 'Album 1/raw/scan1.tif', 'RAW/Box/b.tif']);
  assert.match(scan.warnings.join('\n'), /stray_b\.jpg looks like the back/);

  const result = await uploadOrder({ dir, order: 'FP-3000', title: 'Lee', galleryUrl: base, adminToken: ADMIN_TOKEN, log: quiet });
  assert.equal(result.uploaded, 3);
  assert.equal(result.rawUploaded, 3);
  assert.equal(result.failed.length, 0);

  const raws = db.prepare(`SELECT r.path, r.key, r.bytes FROM raw_files r JOIN orders o ON o.id = r.order_id WHERE o.code = 'FP-3000' ORDER BY r.path`).all();
  assert.equal(raws.length, 3);
  assert.match(raws[1].key, /^orders\/FP-3000\/raw\/[a-f0-9]{64}\.tif$/);
  assert.equal(fs.readFileSync(path.join(tmp, 'data', 'files', raws[1].key), 'utf8'), 'raw front bytes');

  const again = await uploadOrder({ dir, order: 'FP-3000', galleryUrl: base, adminToken: ADMIN_TOKEN, log: quiet });
  assert.equal(again.skipped, 3);
  assert.equal(again.rawSkipped, 3);

  // The customer sees the back with its photo, and can turn each side.
  const reset = await fetch(`${base}/api/admin/orders/FP-3000/reset-code`, { method: 'POST', headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
  const { accessCode, order } = await reset.json();
  const slug = order.url.split('/').pop();
  const signIn = await fetch(`${base}/api/g/${slug}/sign-in`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.9' },
    body: JSON.stringify({ code: accessCode }),
  });
  assert.equal(signIn.status, 200);
  const leeCookie = signIn.headers.get('set-cookie').split(';')[0];
  const load = async () => (await fetch(`${base}/api/g/${slug}/gallery`, { headers: { cookie: leeCookie } })).json();
  const data = await load();
  const [front, plain] = data.photos;
  assert.equal(front.back.filename, 'scan1_b.jpg');
  assert.ok(front.back.screen && front.back.thumb);
  assert.equal(plain.back, null);
  assert.equal(front.rotation, 0);

  const change = async (changes) =>
    (await (await fetch(`${base}/api/g/${slug}/changes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: leeCookie },
      body: JSON.stringify({ changes }),
    })).json()).results;
  const results = await change([
    { op: 'photo.rotate', photoId: front.id, side: 'front', degrees: 90 },
    { op: 'photo.rotate', photoId: front.id, side: 'back', degrees: 270 },
    { op: 'photo.rotate', photoId: plain.id, side: 'back', degrees: 90 },
    { op: 'photo.rotate', photoId: plain.id, side: 'front', degrees: 45 },
  ]);
  assert.deepEqual(results.map((r) => r.ok), [true, true, false, false]);
  const after = await load();
  assert.equal(after.photos[0].rotation, 90);
  assert.equal(after.photos[0].back.rotation, 270);

  // Re-running the upload keeps the customer's turns.
  await uploadOrder({ dir, order: 'FP-3000', galleryUrl: base, adminToken: ADMIN_TOKEN, log: quiet });
  const kept = await load();
  assert.equal(kept.photos[0].rotation, 90);
  assert.equal(kept.photos[0].back.rotation, 270);
});

function unzip(buffer) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (err, zip) => {
      if (err) return reject(err);
      const files = new Map();
      zip.on('entry', (entry) => {
        zip.openReadStream(entry, (err2, stream) => {
          if (err2) return reject(err2);
          const chunks = [];
          stream.on('data', (c) => chunks.push(c));
          stream.on('end', () => {
            files.set(entry.fileName, Buffer.concat(chunks));
            zip.readEntry();
          });
        });
      });
      zip.on('end', () => resolve(files));
      zip.on('error', reject);
      zip.readEntry();
    });
  });
}

test('the zip download has enhanced photos with details, copies, and untouched raw scans', async () => {
  const reset = await fetch(`${base}/api/admin/orders/FP-3000/reset-code`, { method: 'POST', headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
  const { accessCode, order } = await reset.json();
  const slug = order.url.split('/').pop();
  const signIn = await fetch(`${base}/api/g/${slug}/sign-in`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: accessCode }),
  });
  const ck = signIn.headers.get('set-cookie').split(';')[0];
  const data = await (await fetch(`${base}/api/g/${slug}/gallery`, { headers: { cookie: ck } })).json();
  assert.deepEqual(data.raw, { files: 3, bytes: fs.statSync(path.join(tmp, 'FP-3000 Lee', 'Album 1', 'raw', 'scan1.tif')).size + 23 + 15 });
  const [front, plain] = data.photos;
  assert.ok(front.bytes > plain.bytes, 'a photo with a back counts both files');

  await fetch(`${base}/api/g/${slug}/changes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: ck },
    body: JSON.stringify({
      changes: [
        { op: 'photo.folder', photoId: front.id, name: 'Christmas', on: true },
        { op: 'photo.person', photoId: front.id, name: 'Grandma Rose', on: true },
        { op: 'photo.field', photoId: front.id, field: 'year', value: 'about 1962' },
        { op: 'photo.field', photoId: front.id, field: 'caption', value: 'Café on the lake' },
        { op: 'photo.field', photoId: front.id, field: 'place', value: 'Lac Philippe' },
        { op: 'photo.field', photoId: front.id, field: 'event', value: 'Summer trip' },
      ],
    }),
  });

  assert.equal((await fetch(`${base}/api/g/${slug}/download?raw=1`)).status, 401, 'needs the access code');
  assert.equal((await fetch(`${base}/api/g/${slug}/download`, { headers: { cookie: ck } })).status, 400, 'nothing chosen');

  const res = await fetch(`${base}/api/g/${slug}/download?raw=1&scanned=Album%201&custom=Christmas`, { headers: { cookie: ck } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), /FP-3000%20Lee\.zip/);
  const files = await unzip(Buffer.from(await res.arrayBuffer()));
  const names = [...files.keys()].sort();
  assert.deepEqual(names, [
    'FP-3000 Lee/My custom folders/Christmas/scan1.jpg',
    'FP-3000 Lee/My custom folders/Christmas/scan1_b.jpg',
    'FP-3000 Lee/Original/Album 1/scan1.jpg',
    'FP-3000 Lee/Original/Album 1/scan1_b.jpg',
    'FP-3000 Lee/Original/Album 1/scan2.jpg',
    'FP-3000 Lee/Original/Album 1/stray_b.jpg',
    'FP-3000 Lee/Raw/Album 1/notes.xmp',
    'FP-3000 Lee/Raw/Album 1/scan1.tif',
    'FP-3000 Lee/Raw/Box/b.tif',
  ]);
  // Raw scans are byte for byte what was uploaded.
  assert.equal(files.get('FP-3000 Lee/Raw/Album 1/scan1.tif').toString(), 'raw front bytes');

  // The enhanced front carries the details and its turn (90 degrees -> orientation 6).
  const out = path.join(tmp, 'check-front.jpg');
  fs.writeFileSync(out, files.get('FP-3000 Lee/My custom folders/Christmas/scan1.jpg'));
  const tags = await exiftool.read(out, ['-G1', '-n']);
  const t = (name) => Object.entries(tags).find(([k]) => k === name || k.endsWith(`:${name}`))?.[1];
  assert.equal(t('Orientation'), 6);
  assert.equal(String(t('DateTimeOriginal')).slice(0, 4), '1962');
  assert.equal(t('Description'), 'Café on the lake');
  assert.equal(t('Location'), 'Lac Philippe');
  assert.equal(t('Event'), 'Summer trip');
  assert.deepEqual([t('PersonInImage')].flat(), ['Grandma Rose']);
  assert.deepEqual([t('Subject')].flat().sort(), ['Christmas', 'Grandma Rose', 'Summer trip']);
  // The back has its own turn (270 -> orientation 8).
  fs.writeFileSync(out, files.get('FP-3000 Lee/Original/Album 1/scan1_b.jpg'));
  assert.equal((await exiftool.read(out, ['-n'])).Orientation, 8);
  // A photo with nothing to add is left as uploaded.
  fs.writeFileSync(out, files.get('FP-3000 Lee/Original/Album 1/scan2.jpg'));
  assert.equal((await exiftool.read(out, ['-n'])).Orientation, undefined);

  // Small orders come as one part, and asking for that part gives the same zip.
  const q = 'raw=1&scanned=Album%201&custom=Christmas';
  assert.deepEqual((await (await fetch(`${base}/api/g/${slug}/download/parts?${q}`, { headers: { cookie: ck } })).json()).parts.map((p) => p.number), [1]);
  const one = await fetch(`${base}/api/g/${slug}/download?${q}&part=1`, { headers: { cookie: ck } });
  assert.match(one.headers.get('content-disposition'), /FP-3000%20Lee\.zip/);
  assert.deepEqual([...(await unzip(Buffer.from(await one.arrayBuffer()))).keys()].sort(), names);
  assert.equal((await fetch(`${base}/api/g/${slug}/download?${q}&part=2`, { headers: { cookie: ck } })).status, 404);
  assert.equal((await fetch(`${base}/api/g/${slug}/download/parts?${q}`)).status, 401, 'parts need the access code too');

  // Only the raw scans.
  const rawOnly = await unzip(Buffer.from(await (await fetch(`${base}/api/g/${slug}/download?raw=1`, { headers: { cookie: ck } })).arrayBuffer()));
  assert.equal([...rawOnly.keys()].every((n) => n.startsWith('FP-3000 Lee/Raw/')), true);
});

test('download helpers: turns, tags and safe names', () => {
  assert.equal(orientationAfterTurn(undefined, 90), 6);
  assert.equal(orientationAfterTurn(6, 90), 3);
  assert.equal(orientationAfterTurn(8, 90), 1);
  assert.equal(orientationAfterTurn(2, 90), 2, 'mirrored is left alone');
  const tags = tagsFor({ year: '1970s', caption: '', place: '', event: '', people: [], customFolders: [] });
  assert.deepEqual(tags, {}, 'no exact year, nothing to write');
  assert.equal(tagsFor({ year: 'Summer 1985', caption: '', place: '', event: '', people: [], customFolders: [] })['XMP-photoshop:DateCreated'], '1985');
  assert.equal(safeName('Mom & Dad: 1980/81?'), 'Mom & Dad_ 1980_81_');
});

test('big downloads split into parts, keeping each photo with its back and copies', () => {
  const photo = (id, bytes, back) => ({ id, bytes, back: back ? { bytes: back } : null });
  const a = photo(1, 600, 100);
  const b = photo(2, 500);
  const c = photo(3, 300, 300);
  const plan = {
    items: [
      { photo: a, side: 'front', paths: ['x/1', 'y/1'] }, // 1200
      { photo: a, side: 'back', paths: ['x/1b', 'y/1b'] }, // 200, rides with its front
      { photo: b, side: 'front', paths: ['x/2'] }, // 500
      { photo: c, side: 'front', paths: ['x/3'] }, // 300
      { photo: c, side: 'back', paths: ['x/3b'] }, // 300
      { raw: { bytes: 5000 }, path: 'r/big.tif' }, // bigger than a part on its own
      { raw: { bytes: 10 }, path: 'r/small.tif' },
    ],
  };
  const parts = splitPlan(plan, 1000);
  // Photo 3's back goes over 1000 but stays with its front.
  assert.deepEqual(parts.map((p) => p.bytes), [1400, 1100, 5000, 10]);
  assert.deepEqual(parts.map((p) => p.files), [4, 3, 1, 1]);
  assert.deepEqual(parts.map((p) => `${p.number}/${p.of}`), ['1/4', '2/4', '3/4', '4/4']);
  assert.deepEqual(parts[1].items.map((i) => i.side), ['front', 'front', 'back']);
  assert.equal(splitPlan(plan).length, 1, 'everything fits in one 2 GB part');
});

test('a zip download tries again when storage fails to read a file', async () => {
  let failures = 0;
  const storage = {
    async read(key) {
      if (key === 'flaky' && failures++ < 2) {
        const s = new PassThrough();
        setImmediate(() => s.destroy(new Error('socket hang up')));
        return s;
      }
      return Readable.from([Buffer.from(`bytes of ${key}`)]);
    },
  };
  const out = new PassThrough();
  const chunks = [];
  out.on('data', (c) => chunks.push(c));
  const logs = [];
  const plan = { items: [{ raw: { key: 'flaky' }, path: 'r/a.tif' }, { raw: { key: 'fine' }, path: 'r/b.tif' }] };
  await sendZip({ res: out, storage, plan, log: (m) => logs.push(m) });
  const files = await unzip(Buffer.concat(chunks));
  assert.equal(files.get('r/a.tif').toString(), 'bytes of flaky');
  assert.equal(files.get('r/b.tif').toString(), 'bytes of fine');
  assert.equal(logs.filter((l) => /trying again/.test(l)).length, 2);
});

test('raw file paths cannot climb out of the order', async () => {
  const res = await fetch(`${base}/api/admin/orders/FP-3000/raw-files`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN_TOKEN}` },
    body: JSON.stringify({ files: [{ path: '../x.tif', sha256: 'a'.repeat(64), bytes: 1, key: `orders/FP-3000/raw/${'a'.repeat(64)}.tif` }] }),
  });
  assert.equal(res.status, 400);
});

test('a version 1 database upgrades and keeps its photos', () => {
  const dir = path.join(tmp, 'old-db');
  fs.mkdirSync(dir);
  const old = new Database(path.join(dir, 'gallery.sqlite'));
  old.exec(MIGRATIONS[0]);
  old.pragma('user_version = 1');
  old.exec(`INSERT INTO orders (code, title, slug, access_hash) VALUES ('FP-1', 'x', 'fp-1-aaaaaaaa', 'h');
            INSERT INTO source_folders (order_id, name) VALUES (1, 'Album');
            INSERT INTO photos (order_id, source_folder_id, filename, sha256, bytes, original_key, screen_key, thumb_key)
            VALUES (1, 1, 'a.jpg', 'abc', 1, 'orders/FP-1/original/abc.jpg', 's', 't');`);
  old.close();
  const upgraded = openDb(dir);
  const row = upgraded.prepare('SELECT enhanced_key, rotation FROM photos').get();
  assert.deepEqual({ ...row }, { enhanced_key: 'orders/FP-1/original/abc.jpg', rotation: 0 });
  assert.equal(upgraded.pragma('user_version', { simple: true }), MIGRATIONS.length);
  upgraded.close();
});

// ---------------------------------------------------------------- step 5: admin

async function adminCall(method, url, body, headers = {}) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})), res };
}
const bearer = { authorization: `Bearer ${ADMIN_TOKEN}` };

test('the admin page needs the admin token, then works with a cookie', async () => {
  const page = await fetch(`${base}/admin`);
  assert.match(await page.text(), /Admin sign-in/);
  assert.equal((await adminCall('GET', '/api/admin/overview')).status, 401);
  assert.equal((await adminCall('POST', '/api/admin-session', { token: 'wrong' })).status, 401);

  const ok = await adminCall('POST', '/api/admin-session', { token: ADMIN_TOKEN });
  assert.equal(ok.status, 200);
  const cookie = ok.res.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  const jar = { cookie: cookie.split(';')[0] };
  assert.match(await (await fetch(`${base}/admin`, { headers: jar })).text(), /id="orders"/);
  const { status, data } = await adminCall('GET', '/api/admin/overview', null, jar);
  assert.equal(status, 200);
  const martin = data.orders.find((o) => o.code === 'FP-1042');
  assert.ok(martin.photos > 0);
  assert.ok(martin.folders.some((f) => f.name === 'Album 1'));
  assert.equal(data.galleryDays, 90);
});

test('new galleries get an end date, and closed galleries show the closed page', async () => {
  const { data } = await adminCall('POST', '/api/admin/orders', { code: 'FP-5000', title: 'Expiry test' }, bearer);
  const { data: all } = await adminCall('GET', '/api/admin/overview', null, bearer);
  const o = all.orders.find((x) => x.code === 'FP-5000');
  assert.equal(o.expiresOn, addDays(todayLocal(), 90));
  assert.equal(o.expired, false);

  const yesterday = addDays(todayLocal(), -1);
  assert.equal((await adminCall('POST', '/api/admin/orders/FP-5000/expiry', { expiresOn: yesterday }, bearer)).data.expired, true);
  assert.equal((await fetch(data.order.url)).status, 410);
  // The end date itself is still open: it closes the next morning.
  await adminCall('POST', '/api/admin/orders/FP-5000/expiry', { expiresOn: todayLocal() }, bearer);
  assert.equal((await fetch(data.order.url)).status, 200);
  await adminCall('POST', '/api/admin/orders/FP-5000/expiry', { expiresOn: null }, bearer);
  assert.equal((await fetch(data.order.url)).status, 200);
  assert.equal((await adminCall('POST', '/api/admin/orders/FP-5000/expiry', { expiresOn: 'soon' }, bearer)).status, 400);

  assert.equal(isExpired({ expires_at: '2026-11-24' }, new Date('2026-11-25T04:30:00Z')), false, '11:30 PM in Ottawa');
  assert.equal(isExpired({ expires_at: '2026-11-24' }, new Date('2026-11-25T05:30:00Z')), true, '12:30 AM in Ottawa');
});

test('deleting a scanned folder removes its photos and only the files nothing else uses', async () => {
  const dir = path.join(tmp, 'FP-6000');
  await makeImage(path.join(dir, 'Kay', 'a.jpg'), 600, 400, '#336699');
  await makeImage(path.join(dir, 'Kay', 'a_b.jpg'), 600, 400, '#eeeeee');
  await makeImage(path.join(dir, 'Kay', 'b.jpg'), 600, 400, '#996633');
  // The mistake from the old upload tool: the raw folder as an album, with an
  // identical copy of the back.
  fs.mkdirSync(path.join(dir, 'Oops'), { recursive: true });
  fs.copyFileSync(path.join(dir, 'Kay', 'a_b.jpg'), path.join(dir, 'Oops', 'a_b.jpg'));
  await makeImage(path.join(dir, 'Oops', 'c.jpg'), 600, 400, '#663399');
  await uploadOrder({ dir, order: 'FP-6000', title: 'Delete test', galleryUrl: base, adminToken: ADMIN_TOKEN, log: quiet });

  const files = () => fs.readdirSync(path.join(tmp, 'data', 'files', 'orders', 'FP-6000', 'enhanced')).length;
  assert.equal(files(), 4); // a, a_b (shared), b, c

  const wrong = await adminCall('DELETE', '/api/admin/orders/FP-6000/folders', { folder: 'Oops', confirm: 'nope' }, bearer);
  assert.equal(wrong.status, 400);
  const { status, data } = await adminCall('DELETE', '/api/admin/orders/FP-6000/folders', { folder: 'Oops', confirm: 'fp-6000' }, bearer);
  assert.equal(status, 200);
  assert.equal(data.photosDeleted, 2);
  assert.equal(files(), 3, 'c is gone; the back shared with Kay/a stays');

  const { data: all } = await adminCall('GET', '/api/admin/overview', null, bearer);
  assert.deepEqual(all.orders.find((o) => o.code === 'FP-6000').folders, [{ name: 'Kay', photos: 2 }]);
});

test('deleting a gallery removes it and all its files', async () => {
  const before = await adminCall('GET', '/api/admin/overview', null, bearer);
  const url = before.data.orders.find((o) => o.code === 'FP-6000').url;
  assert.equal((await adminCall('DELETE', '/api/admin/orders/FP-6000', { confirm: 'FP-1042' }, bearer)).status, 400);
  const { status, data } = await adminCall('DELETE', '/api/admin/orders/FP-6000', { confirm: 'FP-6000' }, bearer);
  assert.equal(status, 200);
  assert.ok(data.filesDeleted >= 9);
  const left = fs.readdirSync(path.join(tmp, 'data', 'files', 'orders', 'FP-6000'), { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
  assert.equal(left.length, 0);
  assert.equal((await fetch(url)).status, 404);
  assert.equal((await adminCall('DELETE', '/api/admin/orders/FP-6000', { confirm: 'FP-6000' }, bearer)).status, 404);
});

test('backs up the database and keeps the newest copies', async () => {
  const dir = path.join(tmp, 'data', 'files', 'backups');
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 1; i <= KEEP_BACKUPS + 2; i++) fs.writeFileSync(path.join(dir, `gallery-2020-01-${String(i).padStart(2, '0')}.sqlite`), 'old');
  const { status, data } = await adminCall('POST', '/api/admin/backup', null, bearer);
  assert.equal(status, 200);
  const kept = fs.readdirSync(dir).sort();
  assert.equal(kept.length, KEEP_BACKUPS);
  assert.ok(kept.includes(data.key.split('/').pop()), 'today’s copy is kept');
  assert.ok(!kept.includes('gallery-2020-01-01.sqlite'), 'the oldest are removed');
  const copy = new Database(path.join(dir, data.key.split('/').pop()), { readonly: true });
  assert.ok(copy.prepare("SELECT COUNT(*) AS n FROM orders WHERE code = 'FP-1042'").get().n === 1);
  copy.close();
  const { data: all } = await adminCall('GET', '/api/admin/overview', null, bearer);
  assert.equal(all.backup.latest.key, data.key);
});

test('a back also matches a front ending in _a', async () => {
  const dir = path.join(tmp, 'a-fronts');
  await makeImage(path.join(dir, 'family', 'family_0004_a.jpg'), 400, 300, '#887766');
  await makeImage(path.join(dir, 'family', 'family_0004_b.jpg'), 400, 300, '#ddddcc');
  await makeImage(path.join(dir, 'family', 'family_0005.jpg'), 400, 300, '#887766');
  await makeImage(path.join(dir, 'family', 'family_0005_b.jpg'), 400, 300, '#ddddcc');
  const scan = scanOrder(dir);
  assert.deepEqual(
    scan.photos.map((p) => [p.filename, p.back?.filename ?? null]),
    [
      ['family_0004_a.jpg', 'family_0004_b.jpg'],
      ['family_0005.jpg', 'family_0005_b.jpg'],
    ]
  );
  assert.ok(!scan.warnings.some((w) => /looks like the back/.test(w)));

  // An older upload that added the back as its own photo is tidied up.
  const front = scan.photos[0];
  const rec = (name, sha) => ({ filename: name, sha256: sha.repeat(64), bytes: 1, enhancedKey: `orders/FP-7000/enhanced/${sha}.jpg`, screenKey: `orders/FP-7000/screen/${sha}.jpg`, thumbKey: `orders/FP-7000/thumb/${sha}.jpg` });
  await adminCall('POST', '/api/admin/orders', { code: 'FP-7000', title: 'Stray backs' }, bearer);
  await adminCall('POST', '/api/admin/orders/FP-7000/photos', { photos: [{ folder: 'family', ...rec('family_0004_a.jpg', 'a') }, { folder: 'family', ...rec('family_0004_b.jpg', 'b') }] }, bearer);
  const fixed = await adminCall('POST', '/api/admin/orders/FP-7000/photos', { photos: [{ folder: 'family', ...rec(front.filename, 'a'), back: rec('family_0004_b.jpg', 'b') }] }, bearer);
  assert.equal(fixed.data.total, 1);
});

test('the admin page can show the welcome screen again', async () => {
  assert.equal((await gallery()).order.welcomeVersion, 1);
  assert.equal((await adminCall('POST', '/api/admin/orders/FP-1042/welcome', null, bearer)).status, 200);
  assert.equal((await gallery()).order.welcomeVersion, 2);
});

test('the admin page can upload album folders a few at a time', async () => {
  await adminCall('POST', '/api/admin/orders', { code: 'FP-8000', title: 'Admin upload' }, bearer);
  const img = async (color) => sharp({ create: { width: 500, height: 400, channels: 3, background: color } }).jpeg().toBuffer();
  const send = async (files) => {
    const { status, data: batch } = await adminCall('POST', '/api/admin/orders/FP-8000/batches', null, bearer);
    assert.equal(status, 201);
    for (const [p, body] of files) {
      const res = await fetch(`${base}/api/admin/batches/${batch.id}/file?path=${encodeURIComponent(p)}`, {
        method: 'PUT',
        headers: { ...bearer, 'content-type': 'application/octet-stream' },
        body,
      });
      assert.equal(res.status, 200, p);
    }
    await adminCall('POST', `/api/admin/batches/${batch.id}/finish`, null, bearer);
    for (let i = 0; i < 100; i++) {
      const { data } = await adminCall('GET', `/api/admin/batches/${batch.id}`, null, bearer);
      if (data.status === 'done' || data.status === 'failed') return data;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('upload did not finish');
  };

  const first = await send([
    ['Album 1/scan1_a.jpg', await img('#335577')],
    ['Album 1/scan1_b.jpg', await img('#eeeeee')],
    ['Album 1/raw/scan1.tif', Buffer.from('raw bytes')],
  ]);
  assert.equal(first.status, 'done', JSON.stringify(first));
  assert.equal(first.result.uploaded, 1);
  assert.equal(first.result.rawUploaded, 1);

  // A second batch adds another album; the first stays as it was.
  const second = await send([['Album 2/x.jpg', await img('#775533')]]);
  assert.equal(second.status, 'done');
  const { data } = await adminCall('GET', '/api/admin/overview', null, bearer);
  const o = data.orders.find((x) => x.code === 'FP-8000');
  assert.deepEqual(o.folders, [{ name: 'Album 1', photos: 1 }, { name: 'Album 2', photos: 1 }]);
  assert.equal(o.backs, 1);
  assert.equal(o.rawFiles, 1);
  assert.equal(fs.readdirSync(path.join(tmp, 'data', 'staging')).length, 0, 'staged copies are removed');

  const { data: batch } = await adminCall('POST', '/api/admin/orders/FP-8000/batches', null, bearer);
  for (const bad of ['../x.jpg', 'loose.jpg', 'a/../../x.jpg']) {
    const res = await fetch(`${base}/api/admin/batches/${batch.id}/file?path=${encodeURIComponent(bad)}`, { method: 'PUT', headers: bearer, body: 'x' });
    assert.equal(res.status, 400, bad);
  }
  assert.equal((await adminCall('POST', '/api/admin/orders/FP-8000/batches', null, bearer)).status, 409, 'one upload at a time per gallery');
  await adminCall('DELETE', `/api/admin/batches/${batch.id}`, null, bearer);
});

test('raw scans can be left out of an upload', async () => {
  const dir = path.join(tmp, 'FP-9000');
  await makeImage(path.join(dir, 'Box', 'a.jpg'), 400, 300, '#445566');
  fs.mkdirSync(path.join(dir, 'Box', 'raw'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Box', 'raw', 'a.tif'), 'raw');
  const lines = [];
  const first = await uploadOrder({ dir, order: 'FP-9000', title: 'No raw', galleryUrl: base, adminToken: ADMIN_TOKEN, log: (l) => lines.push(l), skipRaw: true });
  assert.equal(first.uploaded, 1);
  assert.equal(first.rawUploaded, 0);
  assert.match(lines.join('\n'), /Leaving out 1 raw files/);
  const later = await uploadOrder({ dir, order: 'FP-9000', galleryUrl: base, adminToken: ADMIN_TOKEN, log: quiet });
  assert.equal(later.skipped, 1);
  assert.equal(later.rawUploaded, 1);
});

test('customers can rename a photo and download it on its own', async () => {
  const p = (await gallery()).photos.find((x) => x.folder === 'Album 1');
  await send([
    { op: 'photo.field', photoId: p.id, field: 'name', value: 'Mom/Dad at the lake.JPG' },
    { op: 'photo.field', photoId: p.id, field: 'caption', value: 'Summer at the lake' },
  ]);
  const after = (await gallery()).photos.find((x) => x.id === p.id);
  assert.equal(after.name, 'MomDad at the lake', 'no slashes or extension');

  const one = await fetch(`${apiBase}/photos/${p.id}/file`, { headers: { cookie } });
  assert.equal(one.status, 200);
  assert.equal(one.headers.get('content-type'), 'image/jpeg');
  assert.match(one.headers.get('content-disposition'), /filename="MomDad at the lake\.jpg"/);
  const file = path.join(tmp, 'one.jpg');
  fs.writeFileSync(file, Buffer.from(await one.arrayBuffer()));
  assert.equal((await exiftool.read(file)).ImageDescription, 'Summer at the lake');
  assert.equal((await fetch(`${apiBase}/photos/${p.id}/file`)).status, 401, 'needs the access code');
  assert.equal((await fetch(`${apiBase}/photos/${p.id}/file?side=back`, { headers: { cookie } })).status, 404, 'no back');

  const zip = await unzip(Buffer.from(await (await fetch(`${apiBase}/download?scanned=Album%201`, { headers: { cookie } })).arrayBuffer()));
  assert.ok([...zip.keys()].some((k) => k.endsWith('/Original/Album 1/MomDad at the lake.jpg')));

  await send([{ op: 'photo.field', photoId: p.id, field: 'name', value: '' }]);
  const back = await fetch(`${apiBase}/photos/${p.id}/file`, { headers: { cookie } });
  assert.match(back.headers.get('content-disposition'), new RegExp(`filename="${p.filename}"`), 'blank goes back to the scan name');
  await back.arrayBuffer();
});

test('the admin page lists photos marked Restore and downloads them with their raw scans', async () => {
  const ids = db.prepare(`SELECT p.id, p.filename FROM photos p JOIN orders o ON o.id = p.order_id WHERE o.code = 'FP-3000' ORDER BY p.id`).all();
  const scan1 = ids.find((p) => p.filename === 'scan1.jpg');
  db.prepare('UPDATE photos SET enhance = (id = ?) WHERE order_id = (SELECT id FROM orders WHERE code = ?)').run(scan1.id, 'FP-3000');
  db.prepare('UPDATE photos SET restore_note = ? WHERE id = ?').run('Tear in the top corner', scan1.id);

  assert.equal((await adminCall('GET', '/api/admin/orders/FP-3000/restore')).status, 401);
  const { status, data } = await adminCall('GET', '/api/admin/orders/FP-3000/restore', null, bearer);
  assert.equal(status, 200);
  assert.deepEqual(data.photos.map((p) => [p.folder, p.filename, p.back?.filename]), [['Album 1', 'scan1.jpg', 'scan1_b.jpg']]);
  assert.ok(data.photos[0].thumb && data.photos[0].back.thumb);
  assert.equal(data.rawFiles, 1);
  assert.equal(data.photos[0].restoreNote, 'Tear in the top corner');

  const res = await fetch(`${base}/api/admin/orders/FP-3000/restore/download`, { headers: bearer });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), /Restore\.zip/);
  const zip = await unzip(Buffer.from(await res.arrayBuffer()));
  assert.deepEqual([...zip.keys()].sort(), [
    'FP-3000 Lee - Restore/Original/Album 1/scan1.jpg',
    'FP-3000 Lee - Restore/Original/Album 1/scan1_b.jpg',
    'FP-3000 Lee - Restore/Raw/Album 1/scan1.tif',
  ]);

  const one = await fetch(`${base}/api/admin/orders/FP-3000/photos/${scan1.id}/file?side=back`, { headers: bearer });
  assert.equal(one.status, 200);
  assert.match(one.headers.get('content-disposition'), /scan1_b\.jpg/);
  await one.arrayBuffer();
  db.prepare("UPDATE photos SET enhance = 0 WHERE order_id = (SELECT id FROM orders WHERE code = 'FP-3000')").run();
});

test('customers can say what needs restoring', async () => {
  const p = (await gallery()).photos[0];
  const results = (await send([
    { op: 'photo.enhance', photoId: p.id, on: true },
    { op: 'photo.field', photoId: p.id, field: 'restore_note', value: '  Faded colours, crease down the middle ' },
  ]).then((r) => r.json())).results;
  assert.ok(results.every((r) => r.ok), JSON.stringify(results));
  assert.equal((await gallery()).photos.find((x) => x.id === p.id).restore_note, 'Faded colours, crease down the middle');
  const tooLong = (await send([{ op: 'photo.field', photoId: p.id, field: 'restore_note', value: 'x'.repeat(501) }]).then((r) => r.json())).results;
  assert.equal(tooLong[0].ok, false);
  await send([{ op: 'photo.enhance', photoId: p.id, on: false }, { op: 'photo.field', photoId: p.id, field: 'restore_note', value: '' }]);
});

test('photos can have an original and an enhanced version; customers get either', async () => {
  const dir = path.join(tmp, 'FP-8800 Diaz');
  // Loose photos: originals in the album, enhanced copies in Enhanced.
  await makeImage(path.join(dir, 'Box 1', 'Photo_0001.jpg'), 1000, 800, '#887766');
  await makeImage(path.join(dir, 'Box 1', 'Photo_0001_b.jpg'), 1000, 800, '#ddddcc');
  await makeImage(path.join(dir, 'Box 1', 'Photo_0002.jpg'), 900, 700, '#776655');
  await makeImage(path.join(dir, 'Box 1', 'Enhanced', 'Photo_0001.jpg'), 1000, 800, '#aa8866');
  await makeImage(path.join(dir, 'Box 1', 'Enhanced', 'Photo_0002.jpg'), 900, 700, '#997755');
  await makeImage(path.join(dir, 'Box 1', 'Enhanced', 'Photo_0009.jpg'), 900, 700, '#997755'); // no original
  // Slides: originals inside an Original folder, camera files in Raw.
  await makeImage(path.join(dir, 'Slides', 'Original', 'DSC0005.jpg'), 1200, 800, '#445566');
  fs.mkdirSync(path.join(dir, 'Slides', 'Raw'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Slides', 'Raw', 'DSC0005.ARW'), 'camera bytes');
  // The other layout: Enhanced at the top, with album folders inside.
  await makeImage(path.join(dir, 'Album', 'a1.jpg'), 600, 400, '#334455');
  await makeImage(path.join(dir, 'Enhanced', 'Album', 'a1.jpg'), 600, 400, '#556677');

  const scan = scanOrder(dir);
  assert.deepEqual(
    scan.photos.map((p) => [p.folder, p.filename, p.back?.filename ?? null, p.enhanced?.filename ?? null]),
    [
      ['Album', 'a1.jpg', null, 'a1.jpg'],
      ['Box 1', 'Photo_0001.jpg', 'Photo_0001_b.jpg', 'Photo_0001.jpg'],
      ['Box 1', 'Photo_0002.jpg', null, 'Photo_0002.jpg'],
      ['Slides', 'DSC0005.jpg', null, null],
    ]
  );
  assert.deepEqual(scan.raws.map((r) => r.path), ['Slides/Raw/DSC0005.ARW']);
  assert.match(scan.warnings.join('\n'), /Photo_0009\.jpg is an enhanced photo with no original/);

  const result = await uploadOrder({ dir, order: 'FP-8800', title: 'Diaz', galleryUrl: base, adminToken: ADMIN_TOKEN, log: quiet });
  assert.equal(result.uploaded, 4);
  assert.equal(result.failed.length, 0);

  const reset = await fetch(`${base}/api/admin/orders/FP-8800/reset-code`, { method: 'POST', headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
  const { accessCode, order } = await reset.json();
  const slug = order.url.split('/').pop();
  const signIn = await fetch(`${base}/api/g/${slug}/sign-in`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.0.0.80' },
    body: JSON.stringify({ code: accessCode }),
  });
  const ck = signIn.headers.get('set-cookie').split(';')[0];
  const load = async () => (await fetch(`${base}/api/g/${slug}/gallery`, { headers: { cookie: ck } })).json();
  const data = await load();
  assert.equal(data.enhanced.files, 3);
  const byName = Object.fromEntries(data.photos.map((p) => [`${p.folder}/${p.filename}`, p]));
  const p1 = byName['Box 1/Photo_0001.jpg'];
  assert.ok(p1.enhanced.screen && p1.enhanced.thumb);
  assert.notEqual(p1.enhanced.screen, p1.screen);
  assert.equal(byName['Slides/DSC0005.jpg'].enhanced, null);

  // One photo on its own, in either version.
  const orig = await fetch(`${base}/api/g/${slug}/photos/${p1.id}/file`, { headers: { cookie: ck } });
  const enh = await fetch(`${base}/api/g/${slug}/photos/${p1.id}/file?side=enhanced`, { headers: { cookie: ck } });
  assert.equal(orig.status, 200);
  assert.equal(enh.status, 200);
  const color = async (res) => (await sharp(Buffer.from(await res.arrayBuffer())).stats()).channels[0].mean;
  assert.ok(Math.abs((await color(orig)) - 0x88) < 6, 'original is the original');
  assert.ok(Math.abs((await color(enh)) - 0xaa) < 6, 'enhanced is the enhanced copy');
  const slideEnh = await fetch(`${base}/api/g/${slug}/photos/${byName['Slides/DSC0005.jpg'].id}/file?side=enhanced`, { headers: { cookie: ck } });
  assert.equal(slideEnh.status, 404);

  // A custom folder, to see which version its copies get.
  await fetch(`${base}/api/g/${slug}/changes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: ck },
    body: JSON.stringify({
      changes: [
        { op: 'folder.create', name: 'Best' },
        { op: 'photo.folder', photoId: p1.id, name: 'Best', on: true },
        { op: 'photo.folder', photoId: byName['Slides/DSC0005.jpg'].id, name: 'Best', on: true },
        // Added while looking at the original: the copy is the original.
        { op: 'photo.folder', photoId: byName['Box 1/Photo_0002.jpg'].id, name: 'Best', on: true, version: 'original' },
      ],
    }),
  });
  const bad = await fetch(`${base}/api/g/${slug}/changes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: ck },
    body: JSON.stringify({ changes: [{ op: 'photo.folder', photoId: p1.id, name: 'Best', on: true, version: 'sepia' }] }),
  });
  assert.equal((await bad.json()).results[0].ok, false);
  const reloaded = await load();
  assert.deepEqual(reloaded.photos.find((p) => p.filename === 'Photo_0002.jpg').copyVersions, { Best: 'original' });
  assert.deepEqual(reloaded.photos.find((p) => p.id === p1.id).copyVersions, {});

  // Restore requests say which version the customer was looking at.
  await fetch(`${base}/api/g/${slug}/changes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: ck },
    body: JSON.stringify({
      changes: [
        { op: 'photo.enhance', photoId: p1.id, on: true, version: 'enhanced' },
        { op: 'photo.enhance', photoId: byName['Box 1/Photo_0002.jpg'].id, on: true }, // an older page: not known
        { op: 'photo.enhance', photoId: byName['Slides/DSC0005.jpg'].id, on: true, version: 'original' },
      ],
    }),
  });
  const restore = await (await fetch(`${base}/api/admin/orders/FP-8800/restore`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } })).json();
  assert.deepEqual(
    restore.photos.map((p) => [p.filename, p.restoreVersion]),
    [['Photo_0001.jpg', 'enhanced'], ['Photo_0002.jpg', null], ['DSC0005.jpg', 'original']]
  );
  assert.equal((await load()).photos.find((p) => p.id === p1.id).restoreVersion, 'enhanced');
  const zipOf = async (qs) => {
    const res = await fetch(`${base}/api/g/${slug}/download?${qs}`, { headers: { cookie: ck } });
    assert.equal(res.status, 200);
    return [...(await unzip(Buffer.from(await res.arrayBuffer()))).keys()].sort();
  };
  const all = await zipOf('raw=1&original=1&enhanced=1&scanned=Box%201&scanned=Slides&custom=Best');
  assert.deepEqual(all, [
    'FP-8800 Diaz/Enhanced/Box 1/Photo_0001.jpg',
    'FP-8800 Diaz/Enhanced/Box 1/Photo_0001_b.jpg',
    'FP-8800 Diaz/Enhanced/Box 1/Photo_0002.jpg',
    'FP-8800 Diaz/My custom folders/Best/DSC0005.jpg',
    'FP-8800 Diaz/My custom folders/Best/Photo_0001.jpg',
    'FP-8800 Diaz/My custom folders/Best/Photo_0001_b.jpg',
    'FP-8800 Diaz/My custom folders/Best/Photo_0002.jpg',
    'FP-8800 Diaz/Original/Box 1/Photo_0001.jpg',
    'FP-8800 Diaz/Original/Box 1/Photo_0001_b.jpg',
    'FP-8800 Diaz/Original/Box 1/Photo_0002.jpg',
    'FP-8800 Diaz/Original/Slides/DSC0005.jpg',
    'FP-8800 Diaz/Raw/Slides/DSC0005.ARW',
  ]);
  // Copies are of the version they were added as: Photo_0002 (original) and
  // Photo_0001 (added by an older page, so enhanced).
  const res2 = await fetch(`${base}/api/g/${slug}/download?original=0&enhanced=0&custom=Best`, { headers: { cookie: ck } });
  const best = await unzip(Buffer.from(await res2.arrayBuffer()));
  const mean = async (buf) => (await sharp(buf).stats()).channels[0].mean;
  assert.ok(Math.abs((await mean(best.get('FP-8800 Diaz/My custom folders/Best/Photo_0002.jpg'))) - 0x77) < 6);
  assert.ok(Math.abs((await mean(best.get('FP-8800 Diaz/My custom folders/Best/Photo_0001.jpg'))) - 0xaa) < 6);
  const enhancedOnly = await zipOf('original=0&enhanced=1&scanned=Box%201&scanned=Slides');
  assert.deepEqual(enhancedOnly, [
    'FP-8800 Diaz/Enhanced/Box 1/Photo_0001.jpg',
    'FP-8800 Diaz/Enhanced/Box 1/Photo_0001_b.jpg',
    'FP-8800 Diaz/Enhanced/Box 1/Photo_0002.jpg',
  ]);
  const parts = await (await fetch(`${base}/api/g/${slug}/download/parts?original=0&enhanced=0&scanned=Box%201`, { headers: { cookie: ck } })).json();
  assert.match(parts.error, /Choose at least one/);

  // Uploading again with the enhanced folders left out keeps them; uploading
  // after an Enhanced folder is gone removes those versions.
  await uploadOrder({ dir, order: 'FP-8800', galleryUrl: base, adminToken: ADMIN_TOKEN, log: quiet, skipEnhanced: true });
  assert.equal((await load()).enhanced.files, 3);
  fs.rmSync(path.join(dir, 'Enhanced'), { recursive: true });
  await uploadOrder({ dir, order: 'FP-8800', galleryUrl: base, adminToken: ADMIN_TOKEN, log: quiet });
  assert.equal((await load()).enhanced.files, 2);

  // Deleting a folder removes its enhanced files from storage too.
  const enhKeys = db.prepare(`SELECT e.file_key FROM photo_enhanced e JOIN photos p ON p.id = e.photo_id JOIN source_folders f ON f.id = p.source_folder_id WHERE f.name = 'Box 1'`).all();
  assert.equal(enhKeys.length, 2);
  const del = await fetch(`${base}/api/admin/orders/FP-8800/folders`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN_TOKEN}` },
    body: JSON.stringify({ confirm: 'FP-8800', folder: 'Box 1' }),
  });
  assert.equal(del.status, 200);
  for (const { file_key } of enhKeys) assert.equal(fs.existsSync(path.join(tmp, 'data', 'files', file_key)), false);
});

test('deleting a scanned folder deletes its raw files; raw files can be deleted on their own', async () => {
  const admin = (method, url, body) =>
    fetch(`${base}/api/admin${url}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN_TOKEN}` },
      body: body ? JSON.stringify(body) : undefined,
    });
  const rawOf = (code) => db.prepare(`SELECT r.path, r.key FROM raw_files r JOIN orders o ON o.id = r.order_id WHERE o.code = ? ORDER BY r.path`).all(code);

  // FP-8800 has Slides/Raw/DSC0005.ARW; deleting Slides takes it along.
  const slideRaw = rawOf('FP-8800');
  assert.deepEqual(slideRaw.map((r) => r.path), ['Slides/Raw/DSC0005.ARW']);
  const del = await admin('DELETE', '/orders/FP-8800/folders', { confirm: 'FP-8800', folder: 'Slides' });
  assert.equal((await del.json()).rawDeleted, 1);
  assert.deepEqual(rawOf('FP-8800'), []);
  assert.equal(fs.existsSync(path.join(tmp, 'data', 'files', slideRaw[0].key)), false);

  // FP-3000: raw files in Album 1 and at the top of the order (RAW/Box).
  assert.equal(rawOf('FP-3000').length, 3);
  assert.equal((await admin('DELETE', '/orders/FP-3000/raw-files', { confirm: 'nope' })).status, 400);
  const all = await admin('DELETE', '/orders/FP-3000/raw-files', { confirm: 'FP-3000' });
  assert.equal((await all.json()).rawDeleted, 3);
  assert.deepEqual(rawOf('FP-3000'), []);
  const photos = db.prepare(`SELECT COUNT(*) AS n FROM photos p JOIN orders o ON o.id = p.order_id WHERE o.code = 'FP-3000'`).get().n;
  assert.ok(photos > 0, 'the photos stay');
});
