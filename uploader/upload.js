#!/usr/bin/env node
// Upload one order folder from Jason's PC to the gallery.
//
//   npm run upload -- "C:\Orders\FP-1042 Martin" --order FP-1042 --title "The Martin Family Collection"
//
// Add --no-raw to leave the raw folders out, or --no-enhanced to leave the
// enhanced folders out (upload them later by running it again without).
//
// Each album folder can hold three versions of its photos:
//
//   Original  the photos as scanned or delivered (a slide after cropping, a
//             FastFoto scan as it came off the scanner). These can sit right
//             in the album folder or in an "Original" folder inside it.
//             Every photo has one.
//   Enhanced  colour-corrected copies with the same names as the originals,
//             in an "Enhanced" folder. Optional: slides usually have none.
//             Customers can switch between the two in the gallery.
//   Raw       anything in a "Raw" folder (camera ARW files, big TIFFs),
//             uploaded exactly as it is, only for the customer to download;
//             never matched, resized or shown. Loose photos usually have none.
//
// A file ending in _b is the back of the photo with the same name, or the
// same name ending in _a. Backs are only scanned once, so they live with the
// originals.
//
// The admin page's "Upload folders" button runs this same code on the server.
//
//   FP-1042 Martin\Album 1\scan001.jpg            original photo (front)
//   FP-1042 Martin\Album 1\scan001_b.jpg          back of the same photo
//   FP-1042 Martin\Album 1\Enhanced\scan001.jpg   enhanced version of it
//   FP-1042 Martin\Album 1\Raw\…                  raw files, for download
//
// Each album folder becomes one of the customer's scanned folders. Safe to run
// again: anything already uploaded is skipped, so an interrupted upload picks
// up where it stopped.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const IMAGE_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
};
const RAW_DIR = /^raw$/i;
const ENHANCED_DIR = /^enhanced$/i;
const ORIGINAL_DIR = /^originals?$/i; // its photos belong to the album folder around it
const BACK = /^(.*)_b$/i; // scan001_b is the back of scan001 (or of scan001_a)
const SCREEN_EDGE = 2048; // what customers browse
const THUMB_EDGE = 480; // grid and filmstrip
const LOOSE_FOLDER = 'Other photos'; // for files sitting directly in the order folder, next to album folders
const ONLY_FOLDER = 'Photos'; // when the order folder has no album folders at all
const BATCH = 50;
const CONCURRENCY = 3;

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

// ------------------------------------------------------------------ scanning

// album: the album folder a file belongs to, relative to the order folder
// ("" for the order folder itself). Original and Enhanced folders belong to
// the album folder around them, so both layouts work:
//   Album 1\Enhanced\scan001.jpg   and   Enhanced\Album 1\scan001.jpg
function walkOrder(orderDir) {
  const originals = [];
  const enhanced = [];
  const raws = [];
  const walk = (dir, album, kind) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'gallery-access.txt') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (kind === 'raw' || RAW_DIR.test(entry.name)) walk(full, album, 'raw');
        else if (kind) walk(full, path.join(album, entry.name), kind); // Enhanced\Album 1 is Album 1's
        else if (ENHANCED_DIR.test(entry.name)) walk(full, album, 'enhanced');
        else if (ORIGINAL_DIR.test(entry.name)) walk(full, album, 'original');
        else walk(full, path.relative(orderDir, full), null);
      } else if (kind === 'raw') {
        // Paths use / so they read the same on every computer and in the zip.
        raws.push({ file: full, path: path.relative(orderDir, full).split(path.sep).join('/') });
      } else if (IMAGE_TYPES[path.extname(entry.name).toLowerCase()]) {
        (kind === 'enhanced' ? enhanced : originals).push({ file: full, filename: entry.name, relDir: album, shown: path.relative(orderDir, full) });
      }
    }
  };
  walk(orderDir, '', null);
  return { originals, enhanced, raws };
}

// Finds the photos in an order folder, attaching each back (scan001_b) and
// enhanced version to its original, plus the raw files to upload as they are.
// Returns { photos, raws, warnings }.
export function scanOrder(orderDir) {
  const { originals, enhanced, raws } = walkOrder(orderDir);
  const warnings = [];
  const nameKey = (relDir, filename) => path.join(relDir, path.parse(filename).name).toLowerCase();

  const byName = new Map();
  const duplicates = [];
  for (const e of originals) {
    const k = nameKey(e.relDir, e.filename);
    if (byName.has(k)) duplicates.push(e.shown);
    else byName.set(k, e);
  }
  if (duplicates.length) {
    throw new Error(`These share a name with another photo in the same folder (only the extension differs), so a back can't be matched to them:\n  ${duplicates.join('\n  ')}`);
  }

  const hasAlbums = originals.some((e) => e.relDir !== '');
  const folderName = (relDir) => (relDir === '' ? (hasAlbums ? LOOSE_FOLDER : ONLY_FOLDER) : relDir.split(path.sep).join(' - '));

  const backOf = new Map(); // front -> back
  for (const e of originals) {
    const m = BACK.exec(path.parse(e.filename).name);
    if (!m) continue;
    // The front is scan001 or scan001_a.
    const front = byName.get(nameKey(e.relDir, m[1])) || byName.get(nameKey(e.relDir, `${m[1]}_a`));
    if (front) backOf.set(front, e);
    else warnings.push(`${e.shown} looks like the back of a photo, but there is no front called ${m[1]} or ${m[1]}_a. Uploading it as its own photo.`);
  }
  const backs = new Set(backOf.values());

  // Each enhanced file goes with the original of the same name in its album
  // (scan001 or scan001_a).
  const enhancedOf = new Map(); // original -> enhanced
  const enhancedSeen = new Set();
  for (const e of enhanced) {
    const stem = path.parse(e.filename).name;
    const k = nameKey(e.relDir, e.filename);
    if (enhancedSeen.has(k)) {
      warnings.push(`${e.shown} shares a name with another enhanced photo in the same folder (only the extension differs). Left out.`);
      continue;
    }
    enhancedSeen.add(k);
    if (BACK.test(stem)) {
      warnings.push(`${e.shown} looks like an enhanced back. Backs only have one version, so it was left out.`);
      continue;
    }
    const a = /^(.*)_a$/i.exec(stem);
    const original = byName.get(k) || byName.get(nameKey(e.relDir, `${stem}_a`)) || (a && byName.get(nameKey(e.relDir, a[1])));
    if (!original || backs.has(original)) {
      warnings.push(`${e.shown} is an enhanced photo with no original called ${stem} next to its Enhanced folder. Left out.`);
      continue;
    }
    enhancedOf.set(original, e);
  }

  const photos = originals
    .filter((e) => !backs.has(e))
    .map((e) => {
      const back = backOf.get(e);
      const enh = enhancedOf.get(e);
      return {
        folder: folderName(e.relDir),
        file: e.file,
        filename: e.filename,
        back: back ? { file: back.file, filename: back.filename } : null,
        enhanced: enh ? { file: enh.file, filename: enh.filename } : null,
      };
    })
    .sort((a, b) => collator.compare(a.folder, b.folder) || collator.compare(a.filename, b.filename));

  raws.sort((a, b) => collator.compare(a.path, b.path));
  return { photos, raws, warnings };
}

export function findPhotos(orderDir) {
  return scanOrder(orderDir).photos;
}

// ---------------------------------------------------------------- talking to the app

function client(galleryUrl, adminToken) {
  const base = galleryUrl.replace(/\/$/, '');
  return async function call(pathname, body) {
    const res = await fetch(`${base}/api/admin${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify(body || {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `${pathname} failed with HTTP ${res.status}`);
    return data;
  };
}

async function withRetries(what, fn, attempts = 4) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= attempts) throw new Error(`${what}: ${err.message}`);
      await new Promise((r) => setTimeout(r, 1000 * 2 ** i));
    }
  }
}

async function put(url, body, contentType) {
  const res = await fetch(url, { method: 'PUT', body, headers: { 'content-type': contentType } });
  if (!res.ok) throw new Error(`upload failed with HTTP ${res.status}`);
}

// ------------------------------------------------------------------ the upload

export async function uploadOrder({ dir, order, title, galleryUrl, adminToken, log = console.log, progress = () => {}, skipRaw = false, skipEnhanced = false }) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`Folder not found: ${dir}`);
  const call = client(galleryUrl, adminToken);
  const code = String(order).trim().toUpperCase();

  const created = await call('/orders', { code, title });
  if (created.created) {
    const note = `Gallery: ${created.order.url}\nAccess code: ${created.accessCode}\n`;
    fs.writeFileSync(path.join(dir, 'gallery-access.txt'), note);
    log(`\nNew gallery for ${code}\n${note}(Saved in gallery-access.txt in the order folder.)\n`);
  } else {
    log(`\nAdding to existing gallery ${code}: ${created.order.url}\n`);
  }

  const scanned = scanOrder(dir);
  const { warnings } = scanned;
  const raws = skipRaw ? [] : scanned.raws;
  if (skipRaw && scanned.raws.length) log(`Leaving out ${scanned.raws.length} raw files.`);
  const enhancedFound = scanned.photos.filter((p) => p.enhanced).length;
  // Left out: the photo is sent without an "enhanced" entry, so an enhanced
  // version uploaded earlier stays in the gallery.
  const photos = skipEnhanced ? scanned.photos.map(({ enhanced, ...p }) => p) : scanned.photos;
  if (skipEnhanced && enhancedFound) log(`Leaving out ${enhancedFound} enhanced photos.`);
  if (photos.length === 0 && raws.length === 0) throw new Error('No photos found (looking for .jpg, .jpeg, .png, .tif, .tiff).');
  const backs = photos.filter((p) => p.back).length;
  const withEnhanced = photos.filter((p) => p.enhanced).length;
  log(`Found ${photos.length} photos${backs ? ` (${backs} with a back)` : ''}${withEnhanced ? ` (${withEnhanced} with an enhanced version)` : ''} in ${new Set(photos.map((p) => p.folder)).size} folders, and ${raws.length} raw files.`);
  for (const w of warnings) log(`\n${w}`);
  log('');

  const stats = { uploaded: 0, skipped: 0, failed: [] };
  let pending = [];
  const flush = async () => {
    if (pending.length === 0) return;
    const batch = pending;
    pending = [];
    await withRetries('Saving photo list', () => call(`/orders/${code}/photos`, { photos: batch }));
  };

  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < photos.length) {
      const item = photos[next++];
      const label = `${item.folder}/${item.filename}`;
      try {
        const result = await withRetries(label, () => uploadOne(call, code, item));
        stats[result.didUpload ? 'uploaded' : 'skipped']++;
        pending.push(result.record);
        if (pending.length >= BATCH) await flush();
        log(`[${++done}/${photos.length}] ${label}  ${result.didUpload ? 'uploaded' : 'already uploaded'}`);
        progress({ phase: 'photos', done, total: photos.length });
      } catch (err) {
        stats.failed.push({ label, error: err.message });
        log(`[${++done}/${photos.length}] ${label}  FAILED: ${err.message}`);
        progress({ phase: 'photos', done, total: photos.length });
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  await flush();

  // Raw scans: uploaded exactly as they are, for the customer's download.
  stats.rawUploaded = 0;
  stats.rawSkipped = 0;
  let pendingRaw = [];
  const flushRaw = async () => {
    if (pendingRaw.length === 0) return;
    const batch = pendingRaw;
    pendingRaw = [];
    await withRetries('Saving raw file list', () => call(`/orders/${code}/raw-files`, { files: batch }));
  };
  next = 0;
  done = 0;
  const rawWorker = async () => {
    while (next < raws.length) {
      const item = raws[next++];
      try {
        const result = await withRetries(item.path, () => uploadRaw(call, code, item));
        stats[result.didUpload ? 'rawUploaded' : 'rawSkipped']++;
        pendingRaw.push(result.record);
        if (pendingRaw.length >= BATCH) await flushRaw();
        log(`[raw ${++done}/${raws.length}] ${item.path}  ${result.didUpload ? 'uploaded' : 'already uploaded'}`);
        progress({ phase: 'raw', done, total: raws.length });
      } catch (err) {
        stats.failed.push({ label: item.path, error: err.message });
        log(`[raw ${++done}/${raws.length}] ${item.path}  FAILED: ${err.message}`);
        progress({ phase: 'raw', done, total: raws.length });
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, rawWorker));
  await flushRaw();

  log(`\nDone. Photos: ${stats.uploaded} uploaded, ${stats.skipped} already there. Raw files: ${stats.rawUploaded} uploaded, ${stats.rawSkipped} already there. ${stats.failed.length} failed.`);
  if (stats.failed.length) log('Run the same command again to retry the failed ones.');
  return { ...stats, url: created.order.url, accessCode: created.accessCode };
}

// Reads one side (front or back) and works out its storage keys. The
// checksum is part of every key, so a re-scanned file never overwrites or gets
// confused with the old one.
async function readSide(code, side) {
  const data = await fs.promises.readFile(side.file);
  const sha256 = crypto.createHash('sha256').update(data).digest('hex');
  const ext = path.extname(side.filename).toLowerCase();
  const meta = await sharp(data).metadata();
  // EXIF orientation 5-8 means the picture is stored sideways.
  const sideways = meta.orientation >= 5;
  return {
    data,
    contentType: IMAGE_TYPES[ext],
    record: {
      filename: side.filename,
      sha256,
      bytes: data.length,
      width: sideways ? meta.height : meta.width,
      height: sideways ? meta.width : meta.height,
      // Every full-size file (original, back or enhanced) lives under
      // "enhanced/" for historical reasons; the checksum keeps them apart.
      enhancedKey: `orders/${code}/enhanced/${sha256}${ext}`,
      screenKey: `orders/${code}/screen/${sha256}.jpg`,
      thumbKey: `orders/${code}/thumb/${sha256}.jpg`,
    },
  };
}

const resized = (data, edge) =>
  sharp(data).rotate().resize(edge, edge, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82, mozjpeg: true }).toBuffer();

async function uploadOne(call, code, item) {
  const sides = [await readSide(code, item)];
  if (item.back) sides.push(await readSide(code, item.back));
  if (item.enhanced) sides.push(await readSide(code, item.enhanced));

  // In upload order. The front's full-size file goes last, so a half-finished
  // photo is retried next run.
  const jobs = [];
  for (const s of sides) {
    const r = s.record;
    jobs.push({ key: r.thumbKey, contentType: 'image/jpeg', body: () => resized(s.data, THUMB_EDGE) });
    jobs.push({ key: r.screenKey, contentType: 'image/jpeg', body: () => resized(s.data, SCREEN_EDGE) });
  }
  for (const s of [...sides].reverse()) {
    jobs.push({ key: s.record.enhancedKey, contentType: s.contentType, body: async () => s.data });
  }

  const { files } = await call(`/orders/${code}/upload-urls`, {
    files: jobs.map(({ key, contentType }) => ({ key, contentType })),
  });
  const byKey = Object.fromEntries(files.map((f) => [f.key, f]));

  let didUpload = false;
  for (const job of jobs) {
    if (byKey[job.key].exists) continue;
    await put(byKey[job.key].url, await job.body(), job.contentType);
    didUpload = true;
  }

  const records = sides.map((s) => s.record);
  const front = records.shift();
  const back = item.back ? records.shift() : null;
  const record = { folder: item.folder, ...front, back };
  if ('enhanced' in item) record.enhanced = item.enhanced ? records.shift() : null;
  return { didUpload, record };
}

const RAW_CONTENT_TYPES = { '.tif': 'image/tiff', '.tiff': 'image/tiff', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png' };

async function uploadRaw(call, code, item) {
  const data = await fs.promises.readFile(item.file);
  const sha256 = crypto.createHash('sha256').update(data).digest('hex');
  const ext = path.extname(item.path).toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 10);
  const key = `orders/${code}/raw/${sha256}${ext}`;
  const contentType = RAW_CONTENT_TYPES[ext] || 'application/octet-stream';
  const { files } = await call(`/orders/${code}/upload-urls`, { files: [{ key, contentType }] });
  let didUpload = false;
  if (!files[0].exists) {
    await put(files[0].url, data, contentType);
    didUpload = true;
  }
  return { didUpload, record: { path: item.path, sha256, bytes: data.length, key } };
}

// ---------------------------------------------------------------------- CLI

async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const envFile = path.join(root, '.env');
  if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { order: { type: 'string' }, title: { type: 'string' }, 'no-raw': { type: 'boolean' }, 'no-enhanced': { type: 'boolean' } },
  });
  const dir = positionals[0];
  if (!dir || !values.order) {
    console.error('Usage: npm run upload -- "C:\\Orders\\FP-1042 Martin" --order FP-1042 --title "The Martin Family Collection" [--no-raw] [--no-enhanced]');
    process.exit(2);
  }
  const galleryUrl = process.env.GALLERY_URL || process.env.PUBLIC_URL;
  const adminToken = process.env.ADMIN_TOKEN;
  if (!galleryUrl || !adminToken) {
    console.error('Set GALLERY_URL and ADMIN_TOKEN in the .env file first (see .env.example).');
    process.exit(2);
  }
  const result = await uploadOrder({ dir: path.resolve(dir), order: values.order, title: values.title, galleryUrl, adminToken, skipRaw: Boolean(values['no-raw']), skipEnhanced: Boolean(values['no-enhanced']) });
  process.exit(result.failed.length ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`\nStopped: ${err.message}`);
    process.exit(1);
  });
}
