import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

// Each entry upgrades the database by one version. Never edit a shipped entry;
// add a new one instead.
export const MIGRATIONS = [
  `
  CREATE TABLE orders (
    id            INTEGER PRIMARY KEY,
    code          TEXT NOT NULL UNIQUE,          -- e.g. FP-1042
    title         TEXT NOT NULL,                 -- e.g. The Martin Family Collection
    slug          TEXT NOT NULL UNIQUE,          -- e.g. fp-1042-k7q3mx (the gallery URL)
    access_hash   TEXT NOT NULL,                 -- scrypt hash of the access code
    expires_at    TEXT,                          -- ISO date; NULL = never
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Scanned folders (albums, boxes), as Jason organised the scans. Customers
  -- can read but never change them.
  CREATE TABLE source_folders (
    id        INTEGER PRIMARY KEY,
    order_id  INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    name      TEXT NOT NULL,
    position  INTEGER NOT NULL DEFAULT 0,
    UNIQUE (order_id, name)
  );

  -- One row per scan. The photo's details live here once, so every
  -- custom-folder "copy" (a link in photo_custom_folders) shares them.
  CREATE TABLE photos (
    id                INTEGER PRIMARY KEY,
    order_id          INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    source_folder_id  INTEGER NOT NULL REFERENCES source_folders(id) ON DELETE CASCADE,
    filename          TEXT NOT NULL,
    position          INTEGER NOT NULL DEFAULT 0,
    sha256            TEXT NOT NULL,
    bytes             INTEGER NOT NULL,
    width             INTEGER,
    height            INTEGER,
    original_key      TEXT NOT NULL,
    screen_key        TEXT NOT NULL,
    thumb_key         TEXT NOT NULL,
    year              TEXT,
    place             TEXT,
    event             TEXT,
    caption           TEXT,
    enhance           INTEGER NOT NULL DEFAULT 0,
    created_at        TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (order_id, source_folder_id, filename)
  );

  -- The customer's own folders. Photos in them are links, not file copies.
  CREATE TABLE custom_folders (
    id        INTEGER PRIMARY KEY,
    order_id  INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    name      TEXT NOT NULL,
    position  INTEGER NOT NULL DEFAULT 0,
    UNIQUE (order_id, name)
  );

  CREATE TABLE photo_custom_folders (
    photo_id   INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    folder_id  INTEGER NOT NULL REFERENCES custom_folders(id) ON DELETE CASCADE,
    PRIMARY KEY (photo_id, folder_id)
  );

  CREATE TABLE people (
    id        INTEGER PRIMARY KEY,
    order_id  INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    name      TEXT NOT NULL,
    UNIQUE (order_id, name)
  );

  CREATE TABLE photo_people (
    photo_id   INTEGER NOT NULL REFERENCES photos(id) ON DELETE CASCADE,
    person_id  INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
    PRIMARY KEY (photo_id, person_id)
  );

  CREATE INDEX photos_by_order ON photos (order_id, source_folder_id, position);
  `,
  // 2: photos are the enhanced (colour-corrected) versions; some have a back
  // scan. Raw scans are stored as plain files, only for download.
  `
  ALTER TABLE photos RENAME COLUMN original_key TO enhanced_key;
  -- Degrees clockwise the customer turned the photo: 0, 90, 180 or 270.
  ALTER TABLE photos ADD COLUMN rotation INTEGER NOT NULL DEFAULT 0;

  CREATE TABLE photo_backs (
    photo_id      INTEGER PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE,
    filename      TEXT NOT NULL,
    sha256        TEXT NOT NULL,
    bytes         INTEGER NOT NULL,
    width         INTEGER,
    height        INTEGER,
    enhanced_key  TEXT NOT NULL,
    screen_key    TEXT NOT NULL,
    thumb_key     TEXT NOT NULL,
    rotation      INTEGER NOT NULL DEFAULT 0
  );

  -- Everything from the order's "raw" folders, exactly as scanned.
  CREATE TABLE raw_files (
    id        INTEGER PRIMARY KEY,
    order_id  INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    path      TEXT NOT NULL,                     -- e.g. Album 1/raw/scan001.tif
    sha256    TEXT NOT NULL,
    bytes     INTEGER NOT NULL,
    key       TEXT NOT NULL,
    UNIQUE (order_id, path)
  );
  `,
  // 3: the admin page can show a customer the welcome screen again. Browsers
  // remember the version they last saw; raising it shows the screen once more.
  `
  ALTER TABLE orders ADD COLUMN welcome_version INTEGER NOT NULL DEFAULT 1;
  `,
  // 4: the customer can rename a photo. The name (without extension) is used
  // in the gallery and for the downloaded files; NULL keeps the scan's name.
  `
  ALTER TABLE photos ADD COLUMN name TEXT;
  `,
  // 5: what the customer wants restored on a photo they marked Restore.
  `
  ALTER TABLE photos ADD COLUMN restore_note TEXT;
  `,
  // 6: a photo can come in two versions. The photos row (and its back) is
  // the ORIGINAL, as scanned or delivered; its enhanced_key column is just
  // the full-size file. An enhanced (colour-corrected) version, when there is
  // one, lives here. Customers switch between the two; backs have one version.
  `
  CREATE TABLE photo_enhanced (
    photo_id    INTEGER PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE,
    filename    TEXT NOT NULL,
    sha256      TEXT NOT NULL,
    bytes       INTEGER NOT NULL,
    width       INTEGER,
    height      INTEGER,
    file_key    TEXT NOT NULL,
    screen_key  TEXT NOT NULL,
    thumb_key   TEXT NOT NULL
  );
  `,
  // 7: a custom-folder copy is of the version the customer was looking at
  // when they added it ('original' or 'enhanced'). NULL (copies made before
  // this) means the enhanced version when there is one.
  `
  ALTER TABLE photo_custom_folders ADD COLUMN version TEXT;
  `,
  // 8: which version the customer was looking at when they ticked "Restore
  // this photo" ('original' or 'enhanced'; NULL before this).
  `
  ALTER TABLE photos ADD COLUMN restore_version TEXT;
  `,
];

export function openDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, 'gallery.sqlite'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  migrate(db);
  return db;
}

function migrate(db) {
  const current = db.pragma('user_version', { simple: true });
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}

// Natural sort so "scan2" comes before "scan10".
const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
export const naturalCompare = (a, b) => collator.compare(a, b);

export function createQueries(db) {
  const q = {
    orderByCode: db.prepare('SELECT * FROM orders WHERE code = ?'),
    orderBySlug: db.prepare('SELECT * FROM orders WHERE slug = ?'),
    insertOrder: db.prepare(
      'INSERT INTO orders (code, title, slug, access_hash, expires_at) VALUES (@code, @title, @slug, @access_hash, @expires_at)'
    ),
    setAccessHash: db.prepare('UPDATE orders SET access_hash = ? WHERE id = ?'),
    sourceFolder: db.prepare('SELECT * FROM source_folders WHERE order_id = ? AND name = ?'),
    insertSourceFolder: db.prepare('INSERT INTO source_folders (order_id, name) VALUES (?, ?)'),
    sourceFolders: db.prepare('SELECT * FROM source_folders WHERE order_id = ? ORDER BY position, id'),
    setSourceFolderPosition: db.prepare('UPDATE source_folders SET position = ? WHERE id = ?'),
    upsertPhoto: db.prepare(`
      INSERT INTO photos (order_id, source_folder_id, filename, sha256, bytes, width, height,
                          enhanced_key, screen_key, thumb_key)
      VALUES (@order_id, @source_folder_id, @filename, @sha256, @bytes, @width, @height,
              @enhanced_key, @screen_key, @thumb_key)
      ON CONFLICT (order_id, source_folder_id, filename) DO UPDATE SET
        sha256 = excluded.sha256, bytes = excluded.bytes, width = excluded.width,
        height = excluded.height, enhanced_key = excluded.enhanced_key,
        screen_key = excluded.screen_key, thumb_key = excluded.thumb_key
      RETURNING id
    `),
    upsertBack: db.prepare(`
      INSERT INTO photo_backs (photo_id, filename, sha256, bytes, width, height, enhanced_key, screen_key, thumb_key)
      VALUES (@photo_id, @filename, @sha256, @bytes, @width, @height, @enhanced_key, @screen_key, @thumb_key)
      ON CONFLICT (photo_id) DO UPDATE SET
        filename = excluded.filename, sha256 = excluded.sha256, bytes = excluded.bytes,
        width = excluded.width, height = excluded.height, enhanced_key = excluded.enhanced_key,
        screen_key = excluded.screen_key, thumb_key = excluded.thumb_key
    `),
    deleteBack: db.prepare('DELETE FROM photo_backs WHERE photo_id = ?'),
    upsertEnhanced: db.prepare(`
      INSERT INTO photo_enhanced (photo_id, filename, sha256, bytes, width, height, file_key, screen_key, thumb_key)
      VALUES (@photo_id, @filename, @sha256, @bytes, @width, @height, @enhanced_key, @screen_key, @thumb_key)
      ON CONFLICT (photo_id) DO UPDATE SET
        filename = excluded.filename, sha256 = excluded.sha256, bytes = excluded.bytes,
        width = excluded.width, height = excluded.height, file_key = excluded.file_key,
        screen_key = excluded.screen_key, thumb_key = excluded.thumb_key
    `),
    deleteEnhanced: db.prepare('DELETE FROM photo_enhanced WHERE photo_id = ?'),
    enhancedTotals: db.prepare(`
      SELECT COUNT(*) AS files, COALESCE(SUM(e.bytes), 0) AS bytes
      FROM photo_enhanced e JOIN photos p ON p.id = e.photo_id WHERE p.order_id = ?
    `),
    upsertRawFile: db.prepare(`
      INSERT INTO raw_files (order_id, path, sha256, bytes, key) VALUES (@order_id, @path, @sha256, @bytes, @key)
      ON CONFLICT (order_id, path) DO UPDATE SET sha256 = excluded.sha256, bytes = excluded.bytes, key = excluded.key
    `),
    countRawFiles: db.prepare('SELECT COUNT(*) AS n FROM raw_files WHERE order_id = ?'),
    rawFilesForOrder: db.prepare('SELECT * FROM raw_files WHERE order_id = ? ORDER BY path'),
    rawTotals: db.prepare('SELECT COUNT(*) AS files, COALESCE(SUM(bytes), 0) AS bytes FROM raw_files WHERE order_id = ?'),
    photosInFolder: db.prepare('SELECT id, filename FROM photos WHERE source_folder_id = ?'),
    setPhotoPosition: db.prepare('UPDATE photos SET position = ? WHERE id = ?'),
    photosForOrder: db.prepare(`
      SELECT p.*, f.name AS source_folder,
             b.filename AS back_filename, b.width AS back_width, b.height AS back_height,
             b.screen_key AS back_screen_key, b.thumb_key AS back_thumb_key, b.rotation AS back_rotation,
             b.enhanced_key AS back_enhanced_key, b.bytes AS back_bytes,
             e.filename AS enh_filename, e.width AS enh_width, e.height AS enh_height, e.bytes AS enh_bytes,
             e.file_key AS enh_file_key, e.screen_key AS enh_screen_key, e.thumb_key AS enh_thumb_key
      FROM photos p JOIN source_folders f ON f.id = p.source_folder_id
      LEFT JOIN photo_backs b ON b.photo_id = p.id
      LEFT JOIN photo_enhanced e ON e.photo_id = p.id
      WHERE p.order_id = ?
      ORDER BY f.position, f.id, p.position, p.id
    `),
    countPhotos: db.prepare('SELECT COUNT(*) AS n FROM photos WHERE order_id = ?'),
  };

  // Keep folders and photos in natural filename order after every registration,
  // so re-running an upload with new files still sorts correctly.
  q.renumber = db.transaction((orderId) => {
    const folders = q.sourceFolders.all(orderId).sort((a, b) => naturalCompare(a.name, b.name));
    folders.forEach((f, i) => {
      q.setSourceFolderPosition.run(i, f.id);
      q.photosInFolder
        .all(f.id)
        .sort((a, b) => naturalCompare(a.filename, b.filename))
        .forEach((p, j) => q.setPhotoPosition.run(j, p.id));
    });
  });

  return q;
}
