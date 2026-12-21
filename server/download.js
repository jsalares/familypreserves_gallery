// Builds a customer's zip download while it is being downloaded, one file at
// a time, so even a very large order needs no waiting and little disk space.
//
//   FP-1042 The Martin Family Collection/
//     Original/Album 1/scan001.jpg          (and scan001_b.jpg, the back)
//     Enhanced/Album 1/scan001.jpg          (photos that have an enhanced version)
//     My custom folders/Christmas/scan001.jpg
//     Raw/Album 1/scan001.tif               exactly as uploaded
//
// Original and enhanced photos and their copies get the customer's details
// written into them (date, caption, place, event, people, folders as tags)
// and their turn applied, using ExifTool. Raw files are never changed.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import yazl from 'yazl';
import { ExifTool } from 'exiftool-vendored';

// One ExifTool helper for the whole app, started on first use.
let exiftool = null;
const tool = () => (exiftool ??= new ExifTool({ maxProcs: 2, taskTimeoutMillis: 60_000 }));
export async function closeExifTool() {
  if (exiftool) await exiftool.end();
  exiftool = null;
}

// File and folder names inside the zip: no characters Windows refuses.
export function safeName(name) {
  const clean = String(name)
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/[. ]+$/, '')
    .trim();
  return clean || '_';
}

// EXIF orientation for a quarter turn, combined with any the file already has
// (scanners sometimes set one). Mirrored orientations are left as they are.
const TURN_FOR = { 1: 0, 6: 90, 3: 180, 8: 270 };
const ORIENTATION_FOR = { 0: 1, 90: 6, 180: 3, 270: 8 };
export function orientationAfterTurn(existing, rotation) {
  const start = TURN_FOR[existing ?? 1];
  if (start === undefined) return existing; // mirrored: leave alone
  return ORIENTATION_FOR[(start + rotation) % 360];
}

// The tags written into a photo. Exported for the tests.
export function tagsFor(photo, { orientation } = {}) {
  const tags = {};
  const year = /\b(1[89]\d\d|20\d\d)\b/.exec(photo.year || '')?.[1];
  if (year) {
    tags['EXIF:DateTimeOriginal'] = `${year}:01:01 00:00:00`;
    tags['XMP-photoshop:DateCreated'] = year; // XMP allows a year on its own
  }
  if (photo.caption) {
    tags['EXIF:ImageDescription'] = photo.caption;
    tags['XMP-dc:Description'] = photo.caption;
    tags['IPTC:Caption-Abstract'] = photo.caption;
  }
  if (photo.place) {
    tags['XMP-iptcCore:Location'] = photo.place;
    tags['IPTC:Sub-location'] = photo.place;
  }
  if (photo.event) tags['XMP-iptcExt:Event'] = photo.event;
  if (photo.people.length) tags['XMP-iptcExt:PersonInImage'] = photo.people;
  const keywords = [...new Set([...photo.people, ...photo.customFolders, ...(photo.event ? [photo.event] : [])])];
  if (keywords.length) {
    tags['XMP-dc:Subject'] = keywords;
    tags['IPTC:Keywords'] = keywords;
  }
  if (orientation) tags['EXIF:Orientation#'] = orientation;
  if (Object.keys(tags).some((k) => k.startsWith('IPTC:'))) tags['IPTC:CodedCharacterSet'] = 'UTF8';
  return tags;
}

// One side of a photo: 'front' (the original), 'back', or 'enhanced' (the
// enhanced version of the front, which takes the front's turn).
const sourceOf = (photo, side) => (side === 'front' ? photo : photo[side]);
const rotationOf = (photo, side) => (side === 'back' ? photo.back.rotation : photo.rotation);

// The file name a photo downloads as: the customer's name for it when they
// gave one (the back gets "_b"), otherwise the scan's own name. The enhanced
// version has the same name as the original (it sits in its own folder).
export function downloadName(photo, side = 'front') {
  const source = sourceOf(photo, side);
  if (!photo.name) return safeName(source.filename);
  const ext = path.posix.extname(source.filename).toLowerCase();
  return safeName(`${photo.name}${side === 'back' ? '_b' : ''}`) + ext;
}

// What to put in the zip for the parts the customer ticked.
//   parts: { raw, original, enhanced: bool, scanned: Set<name>, custom: Set<name> }
// original and enhanced pick the versions of the scanned folders (both when
// left out). A custom-folder copy is of the version the customer added
// (photo.copyVersions); older copies are of the enhanced one when there is one.
// A photo's back goes along with each copy of its front.
export function planDownload({ order, photos, rawFiles, parts }) {
  const root = safeName(`${order.code} ${order.title}`);
  const wantOriginal = parts.original ?? true;
  const wantEnhanced = parts.enhanced ?? true;
  const used = new Set();
  const unique = (p) => {
    let name = p;
    for (let i = 2; used.has(name.toLowerCase()); i++) {
      const ext = path.posix.extname(p);
      name = `${p.slice(0, p.length - ext.length)} (${i})${ext}`;
    }
    used.add(name.toLowerCase());
    return name;
  };

  const items = []; // { photo, side, paths[] } or { raw, path }
  for (const photo of photos) {
    const original = [];
    const enhanced = [];
    if (parts.scanned.has(photo.folder)) {
      if (wantOriginal) original.push(`Original/${safeName(photo.folder)}`);
      if (wantEnhanced && photo.enhanced) enhanced.push(`Enhanced/${safeName(photo.folder)}`);
    }
    for (const f of photo.customFolders) {
      if (!parts.custom.has(f)) continue;
      const v = photo.copyVersions?.[f] ?? (photo.enhanced ? 'enhanced' : 'original');
      (v === 'enhanced' && photo.enhanced ? enhanced : original).push(`My custom folders/${safeName(f)}`);
    }
    const front = (side, dirs) => {
      if (dirs.length) items.push({ photo, side, paths: dirs.map((d) => unique(`${root}/${d}/${downloadName(photo, side)}`)) });
    };
    front('front', original);
    front('enhanced', enhanced);
    const backDirs = [...original, ...enhanced];
    if (photo.back && backDirs.length) {
      items.push({ photo, side: 'back', paths: backDirs.map((d) => unique(`${root}/${d}/${downloadName(photo, 'back')}`)) });
    }
  }
  if (parts.raw) {
    for (const r of rawFiles) {
      // Album 1/raw/scan001.tif -> Raw/Album 1/scan001.tif
      const segments = r.path.split('/').filter((s) => !/^raw$/i.test(s)).map(safeName);
      items.push({ raw: r, path: unique(`${root}/Raw/${segments.join('/')}`) });
    }
  }
  return { root, items };
}

// How many bytes an item adds to the zip (before details are written in,
// which adds only a little).
export function itemBytes(item) {
  if (item.raw) return item.raw.bytes || 0;
  const bytes = sourceOf(item.photo, item.side)?.bytes;
  return (bytes || 0) * item.paths.length;
}

// Big downloads come in parts of about `maxBytes` each, so a dropped
// connection only costs one part, not the whole order, and every part stays
// under the 4 GB that some unzip tools (the Mac's built-in one) can't handle.
// A photo's front, back and copies stay in the same part. Parts follow the
// plan's order, so the same choices always give the same parts.
export const PART_BYTES = 2 * 1024 ** 3;
export function splitPlan(plan, maxBytes = PART_BYTES) {
  const parts = [];
  let current = null;
  for (let i = 0; i < plan.items.length; i++) {
    const item = plan.items[i];
    // A back and an enhanced version always ride with the front before them.
    const joinsFront = item.photo && item.side !== 'front' && plan.items[i - 1]?.photo === item.photo;
    const size = itemBytes(item);
    if (!current || (!joinsFront && current.bytes > 0 && current.bytes + size > maxBytes)) {
      current = { items: [], bytes: 0, files: 0 };
      parts.push(current);
    }
    current.items.push(item);
    current.bytes += size;
    current.files += item.raw ? 1 : item.paths.length;
  }
  return parts.map((p, i) => ({ ...p, number: i + 1, of: parts.length }));
}

// Copies a stored file to disk, trying again if storage hiccups, so one
// failed read doesn't end a download that has been running for an hour.
async function fetchToFile(storage, key, file, { tries = 4, log = console.error } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      await pipeline(await storage.read(key), fs.createWriteStream(file));
      return file;
    } catch (err) {
      if (attempt >= tries) throw err;
      log(`Reading ${key} failed (${err.message}); trying again (${attempt + 1} of ${tries}).`);
      await new Promise((r) => setTimeout(r, 1000 * 2 ** (attempt - 1)));
    }
  }
}

// Copies one side of a photo into `dir` with the customer's details and turn
// written in. Returns the file's path.
async function preparedFile({ storage, photo, side, dir, log }) {
  const source = sourceOf(photo, side);
  const rotation = rotationOf(photo, side);
  const file = path.join(dir, `${crypto.randomBytes(8).toString('hex')}${path.extname(source.filename).toLowerCase()}`);
  await fetchToFile(storage, source.enhanced_key, file, { log });
  try {
    const current = await tool().read(file, ['-Orientation#']);
    const orientation = rotation ? orientationAfterTurn(current.Orientation, rotation) : undefined;
    const tags = tagsFor(photo, { orientation });
    if (Object.keys(tags).length) await tool().write(file, tags, { writeArgs: ['-overwrite_original', '-m'] });
  } catch (err) {
    // Better a photo without its details than a missing photo.
    log(`Could not write details into ${source.filename}: ${err.message}`);
  }
  return file;
}

// Sends one photo (front or back) as a download, details written in.
export async function sendPhoto({ res, storage, photo, side, log = console.error }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpg-one-'));
  try {
    const file = await preparedFile({ storage, photo, side, dir, log });
    const name = downloadName(photo, side);
    const types = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.tif': 'image/tiff', '.tiff': 'image/tiff' };
    res.set({
      'Content-Type': types[path.extname(name).toLowerCase()] || 'application/octet-stream',
      'Content-Length': String(fs.statSync(file).size),
      'Content-Disposition': `attachment; filename="${name.replace(/[^\x20-\x7e]|"/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      'Cache-Control': 'no-store',
    });
    await pipeline(fs.createReadStream(file), res);
  } catch (err) {
    log(`Photo download stopped: ${err.message}`);
    if (!res.headersSent) res.status(500).json({ error: 'That photo could not be downloaded. Please try again.' });
    else res.destroy(err);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Streams the zip into `res`. Stops quietly if the customer cancels.
export async function sendZip({ res, storage, plan, log = console.error }) {
  const zip = new yazl.ZipFile();
  let cancelled = false;
  res.on('close', () => {
    if (!res.writableFinished) cancelled = true;
  });
  const done = pipeline(zip.outputStream, res).catch(() => {
    cancelled = true;
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpg-zip-'));
  // Adds one entry and waits until it has been read into the zip, so files
  // are fetched one at a time and the download controls the pace.
  const addStream = (stream, name) =>
    new Promise((resolve, reject) => {
      stream.once('end', resolve);
      stream.once('error', reject);
      zip.addReadStream(stream, name, { compress: false, mtime: new Date() });
    });

  try {
    for (const item of plan.items) {
      if (cancelled) break;
      if (item.raw) {
        // Fetched to disk first (with retries) rather than streamed straight
        // from storage: a slow download would otherwise hold the storage
        // connection open and idle until it gets dropped.
        const file = path.join(tmpDir, crypto.randomBytes(8).toString('hex'));
        await fetchToFile(storage, item.raw.key, file, { log });
        if (!cancelled) await addStream(fs.createReadStream(file), item.path);
        fs.rmSync(file, { force: true });
        continue;
      }
      const file = await preparedFile({ storage, photo: item.photo, side: item.side, dir: tmpDir, log });
      for (const name of item.paths) {
        if (cancelled) break;
        await addStream(fs.createReadStream(file), name);
      }
      fs.rmSync(file, { force: true });
    }
  } catch (err) {
    log(`Download stopped: ${err.message}`);
    cancelled = true;
    res.destroy(err);
  } finally {
    zip.end();
    await done;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
