// Uploading album folders from the admin page.
//
// The browser sends each file of the chosen folders to the server, which
// keeps them in DATA_DIR/staging/<batch>/ exactly as laid out on the PC
// ("Album 3/scan001.jpg", "Album 3/Enhanced/scan001.jpg", "Album 3/raw/scan001.tif"). When the browser says
// it's finished, the server runs the same code as the upload tool on that
// folder (thumbnails, backs, raw scans, skipping anything already uploaded),
// then deletes the staged copy.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { uploadOrder } from '../uploader/upload.js';

export const MAX_FILE_BYTES = 4 * 1024 ** 3; // a very large raw TIFF
const KEEP_FINISHED_MS = 6 * 3600 * 1000;
const LOG_LINES = 300;

// A relative path with / separators, at least "folder/file", that can't
// climb out of the batch folder.
export function checkPath(p) {
  const parts = String(p || '').split('/');
  if (parts.length < 2) throw new Error('Upload folders, not single files.');
  for (const s of parts) {
    if (!s || s === '.' || s === '..' || s.length > 200 || /[\x00-\x1f\x7f\\:*?"<>|]/.test(s)) throw new Error(`Bad file path: ${p}`);
  }
  if (p.length > 600) throw new Error(`File path too long: ${p}`);
  return parts;
}

export function createBatches({ dataDir, galleryUrl, adminToken }) {
  const root = path.join(dataDir, 'staging');
  // Staged files left by a restart are of no use; start clean.
  fs.rmSync(root, { recursive: true, force: true });
  const batches = new Map();

  const prune = () => {
    for (const [id, b] of batches) {
      if (b.finishedAt && Date.now() - b.finishedAt > KEEP_FINISHED_MS) batches.delete(id);
    }
  };

  const view = (b) => ({
    id: b.id,
    code: b.code,
    status: b.status, // receiving | processing | done | failed
    files: b.files,
    bytes: b.bytes,
    progress: b.progress,
    result: b.result,
    error: b.error,
    log: b.log.slice(-40),
  });

  return {
    create(code) {
      prune();
      for (const b of batches.values()) {
        if (b.code === code && (b.status === 'receiving' || b.status === 'processing')) {
          throw new Error(`An upload to ${code} is already running. Wait for it to finish first.`);
        }
      }
      const id = crypto.randomBytes(9).toString('base64url');
      const b = { id, code, dir: path.join(root, id), status: 'receiving', files: 0, bytes: 0, progress: null, result: null, error: null, log: [] };
      fs.mkdirSync(b.dir, { recursive: true });
      batches.set(id, b);
      return view(b);
    },

    get(id) {
      const b = batches.get(id);
      return b ? view(b) : null;
    },

    async receive(id, relPath, stream) {
      const b = batches.get(id);
      if (!b) throw new Error('That upload has expired. Start again.');
      if (b.status !== 'receiving') throw new Error('That upload is already being processed.');
      const dest = path.join(b.dir, ...checkPath(relPath));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const tmp = `${dest}.${crypto.randomBytes(4).toString('hex')}.part`;
      let size = 0;
      stream.on('data', (c) => (size += c.length));
      try {
        await pipeline(stream, fs.createWriteStream(tmp));
        fs.renameSync(tmp, dest);
      } catch (err) {
        fs.rmSync(tmp, { force: true });
        throw err;
      }
      b.files++;
      b.bytes += size;
      return size;
    },

    // Runs in the background; the page polls get(id) for progress.
    // skipEnhanced: the page left the Enhanced folders out on purpose, so
    // enhanced versions uploaded earlier are kept.
    finish(id, { skipEnhanced = false } = {}) {
      const b = batches.get(id);
      if (!b) throw new Error('That upload has expired. Start again.');
      if (b.status !== 'receiving') return view(b);
      if (b.files === 0) throw new Error('No files arrived.');
      b.status = 'processing';
      const log = (line) => {
        for (const l of String(line).split('\n')) if (l.trim()) b.log.push(l);
        if (b.log.length > LOG_LINES) b.log.splice(0, b.log.length - LOG_LINES);
      };
      uploadOrder({ dir: b.dir, order: b.code, galleryUrl, adminToken, log, progress: (p) => (b.progress = p), skipEnhanced })
        .then((r) => {
          b.result = {
            uploaded: r.uploaded,
            skipped: r.skipped,
            rawUploaded: r.rawUploaded,
            rawSkipped: r.rawSkipped,
            failed: r.failed.map((f) => `${f.label}: ${f.error}`),
          };
          b.status = r.failed.length ? 'failed' : 'done';
          if (r.failed.length) b.error = `${r.failed.length} files could not be saved. Upload those folders again to retry.`;
        })
        .catch((err) => {
          b.status = 'failed';
          b.error = err.message;
        })
        .finally(() => {
          b.finishedAt = Date.now();
          fs.rm(b.dir, { recursive: true, force: true }, () => {});
        });
      return view(b);
    },

    cancel(id) {
      const b = batches.get(id);
      if (!b || b.status !== 'receiving') return;
      batches.delete(id);
      fs.rmSync(b.dir, { recursive: true, force: true });
    },

  };
}
