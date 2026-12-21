// Family Preserves gallery admin: sign in with the admin token, then see every
// gallery, change end dates, give new access codes, delete galleries or
// scanned folders, and back up the database.

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && url !== '/api/admin-session') location.reload();
  if (!res.ok) throw new Error(data.error || `Something went wrong (HTTP ${res.status}).`);
  return data;
}

// ------------------------------------------------------------------ sign-in

const signin = $('admin-signin');
if (signin) {
  signin.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = signin.querySelector('button');
    btn.disabled = true;
    $('message').textContent = '';
    try {
      await api('POST', '/api/admin-session', { token: $('token').value });
      location.reload();
    } catch (err) {
      $('message').textContent = err.message;
      btn.disabled = false;
      $('token').focus();
    }
  });
}

// --------------------------------------------------------------- the page

const S = { data: null, find: '', ui: {} }; // ui[code] = { confirm, newCode, msg, err, busy, open }
const ui = (code) => (S.ui[code] ||= {});

const fmtBytes = (n) => {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  if (n >= 1e6) return `${Math.round(n / 1e6)} MB`;
  return n ? `${Math.max(1, Math.round(n / 1e3))} KB` : '0 KB';
};
const fmtDate = (d) =>
  new Date(`${d.slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-CA', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const plural = (n, one, many) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const addDays = (date, days) => {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

async function load() {
  try {
    S.data = await api('GET', '/api/admin/overview');
  } catch (err) {
    $('orders').innerHTML = `<p class="error">${esc(err.message)}</p>`;
    return;
  }
  render();
}

function renderBackup() {
  const b = S.data.backup;
  const latest = b.latest
    ? `Last backup <strong>${esc(new Date(b.latest.modified).toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' }))}</strong> · ${fmtBytes(b.latest.bytes)} · ${plural(b.count, 'copy', 'copies')} kept (up to ${b.keep})`
    : 'No backups yet. The first one runs tonight after 3 AM, or press the button.';
  const busy = S.backupBusy;
  $('backup').innerHTML = `<div>
      <h2>Database backup</h2>
      <p>${latest}</p>
      ${b.lastError ? `<p class="error">The last try failed: ${esc(b.lastError.message)}</p>` : ''}
      ${S.backupMsg ? `<p class="ok">${esc(S.backupMsg)}</p>` : ''}
    </div>
    <button type="button" class="btn" data-act="backup"${busy ? ' disabled' : ''}>${busy ? 'Backing up…' : 'Back up now'}</button>`;
}

function statusOf(o) {
  if (!o.expiresOn) return { cls: 'none', text: 'No end date' };
  if (o.expired) return { cls: 'closed', text: `Closed · ended ${fmtDate(o.expiresOn)}` };
  return { cls: 'open', text: `Open until ${fmtDate(o.expiresOn)}` };
}

function renderConfirm(o, u) {
  const c = u.confirm;
  if (!c) return '';
  const what =
    c.kind === 'order'
      ? `Delete <strong>${esc(o.title)}</strong> with all ${plural(o.photos, 'photo', 'photos')}, ${plural(o.rawFiles, 'raw file', 'raw files')} and the customer's folders and details? The files are removed from storage. This can't be undone.`
      : c.kind === 'folder'
        ? `Delete the scanned folder <strong>${esc(c.folder)}</strong> and its ${plural(c.photos, 'photo', 'photos')} (with their enhanced versions and raw files)? They also leave any custom folders the customer put them in. This can't be undone.`
        : c.kind === 'raw'
          ? `Delete all ${plural(o.rawFiles, 'raw file', 'raw files')} of this gallery? The photos stay. Customers can no longer download raw files. This can't be undone.`
          : `Give ${esc(o.code)} a new access code? The current code stops working right away.`;
  const typed = c.kind !== 'code';
  return `<div class="confirm" role="alertdialog" aria-label="Confirm">
      <p>${what}</p>
      ${typed ? `<label>Type <strong>${esc(o.code)}</strong> to confirm <input type="text" data-confirm="${esc(o.code)}" autocomplete="off" spellcheck="false"></label>` : ''}
      <div class="actions">
        <button type="button" class="btn ${typed ? 'btn-danger' : ''}" data-act="do-confirm" data-code="${esc(o.code)}"${u.busy ? ' disabled' : ''}>${
          u.busy ? 'Working…' : c.kind === 'code' ? 'Make a new code' : 'Delete'
        }</button>
        <button type="button" class="btn-plain" data-act="cancel" data-code="${esc(o.code)}">Cancel</button>
      </div>
    </div>`;
}

// The photos the customer marked "Restore this photo", opened from the order.
function renderRestore(o, u) {
  if (!o.restore) return '';
  const r = u.restore || {};
  const code = esc(o.code);
  const base = `/api/admin/orders/${encodeURIComponent(o.code)}`;
  let body = '';
  if (r.err) body = `<p class="error" role="alert">${esc(r.err)}</p>`;
  else if (!r.data) body = r.open ? '<p class="note">Loading…</p>' : '';
  else {
    const d = r.data;
    const one = (p, side) => {
      const src = side === 'back' ? p.back : p;
      const label = side === 'back' ? 'Back' : p.back ? 'Front' : 'Download';
      return `<figure>
          <a href="${base}/photos/${p.id}/file${side === 'back' ? '?side=back' : p.restoreVersion === 'enhanced' ? '?side=enhanced' : ''}" download title="Download ${esc(src.filename)}">
            <img src="${esc(src.thumb)}" alt="${esc(src.filename)}" loading="lazy" class="r${src.rotation || 0}"></a>
          <figcaption>${label}</figcaption>
        </figure>`;
    };
    body = `<div class="actions">
        <a class="btn" href="${base}/restore/download" download>Download all ${plural(d.photos.length, 'photo', 'photos')} (zip)</a>
        <span class="hint">${d.rawFiles ? `Includes ${plural(d.rawFiles, 'raw scan', 'raw scans')}.` : 'No raw scans found for these photos.'}</span>
      </div>
      <ul class="marked">${d.photos
        .map(
          (p) => `<li>
            <div class="sides">${one(p, 'front')}${p.back ? one(p, 'back') : ''}</div>
            <div class="info">
              <strong>${esc(p.filename)}</strong>
              <span>${esc(p.folder)}${p.name ? ` · customer calls it “${esc(p.name)}”` : ''}</span>
              ${p.hasEnhanced ? `<span class="restore-version">${p.restoreVersion ? `Restore the <strong>${p.restoreVersion}</strong> version` : 'Version not recorded (marked before versions)'}</span>` : ''}
              ${p.restoreNote ? `<span class="note-restore">Restore: ${esc(p.restoreNote)}</span>` : '<span class="note-restore none">No restore note</span>'}
              ${p.year || p.caption ? `<span class="cap">${esc([p.year, p.caption].filter(Boolean).join(' · '))}</span>` : ''}
            </div>
          </li>`
        )
        .join('')}</ul>`;
  }
  return `<details class="folders restore-list"${r.open ? ' open' : ''} data-code="${code}">
      <summary>Marked Restore (${o.restore.toLocaleString()})</summary>
      ${body}
    </details>`;
}

async function openRestore(code) {
  const u = ui(code);
  const r = (u.restore ||= {});
  if (r.data || r.loading) return;
  r.loading = true;
  r.err = '';
  try {
    r.data = await api('GET', `/api/admin/orders/${encodeURIComponent(code)}/restore`);
  } catch (err) {
    r.err = err.message;
  }
  r.loading = false;
  render();
}

function renderOrder(o) {
  const u = ui(o.code);
  const st = statusOf(o);
  const stats = [
    plural(o.photos, 'photo', 'photos'),
    o.backs ? `${o.backs.toLocaleString()} with backs` : '',
    o.enhanced ? `${o.enhanced.toLocaleString()} enhanced` : '',
    plural(o.rawFiles, 'raw file', 'raw files'),
    fmtBytes(o.bytes),
    plural(o.customFolders, 'custom folder', 'custom folders'),
  ].filter(Boolean);
  const code = esc(o.code);
  return `<article class="ord" data-order="${code}">
      <header>
        <div>
          <span class="eyebrow">${code} · added ${fmtDate(o.createdAt)}</span>
          <h2 class="serif">${esc(o.title)}</h2>
        </div>
        <span class="status ${st.cls}">${st.text}</span>
      </header>
      <p class="stats">${stats.join(' · ')}${o.restore ? ` · <strong class="restore">${plural(o.restore, 'photo', 'photos')} marked Restore</strong>` : ''}</p>
      <div class="actions">
        <a class="btn-plain" href="${esc(o.url)}" target="_blank" rel="noopener">Open gallery</a>
        <button type="button" class="btn-plain" data-act="copy" data-code="${code}">Copy link</button>
        <button type="button" class="btn-plain" data-act="ask-code" data-code="${code}">New access code</button>
        <button type="button" class="btn-plain" data-act="welcome" data-code="${code}">Show welcome again</button>
        ${u.up ? '' : `<button type="button" class="btn-plain" data-act="up-open" data-code="${code}">Upload folders</button>`}
      </div>
      ${u.newCode ? `<p class="new-code">New access code: <strong>${esc(u.newCode)}</strong> <button type="button" class="btn-plain" data-act="copy-code" data-code="${code}">Copy</button></p>` : ''}
      <div class="expiry">
        <label>End date <input type="date" data-date="${code}" value="${esc(o.expiresOn || '')}"></label>
        <button type="button" class="btn-plain" data-act="save-date" data-code="${code}">Save</button>
        <button type="button" class="btn-plain" data-act="add-days" data-code="${code}">+${S.data.galleryDays || 90} days</button>
        ${o.expiresOn ? `<button type="button" class="btn-plain" data-act="no-end" data-code="${code}">No end date</button>` : ''}
      </div>
      ${renderRestore(o, u)}
      <details class="folders"${u.open ? ' open' : ''} data-code="${code}">
        <summary>Scanned folders (${o.folders.length})</summary>
        <ul>${o.folders
          .map(
            (f) => `<li><span class="name">${esc(f.name)}</span><span class="n">${plural(f.photos, 'photo', 'photos')}</span>
              <button type="button" class="btn-plain danger" data-act="ask-folder" data-code="${code}" data-folder="${esc(f.name)}" data-photos="${f.photos}">Delete</button></li>`
          )
          .join('')}</ul>
      </details>
      ${renderUpload(o, u)}
      ${u.msg ? `<p class="ok" role="status">${esc(u.msg)}</p>` : ''}
      ${u.err ? `<p class="error" role="alert">${esc(u.err)}</p>` : ''}
      ${renderConfirm(o, u)}
      ${u.confirm ? '' : `<div class="actions end">${o.rawFiles ? `<button type="button" class="btn-plain danger" data-act="ask-raw" data-code="${code}">Delete raw files</button>` : ''}<button type="button" class="btn-plain danger" data-act="ask-order" data-code="${code}">Delete gallery</button></div>`}
    </article>`;
}

function render() {
  const d = S.data;
  renderBackup();
  $('defaults').textContent = d.galleryDays
    ? `New galleries stay open for ${d.galleryDays} days. Closed galleries keep their files until you delete them.`
    : 'New galleries have no end date.';
  const q = S.find.trim().toLowerCase();
  const list = d.orders.filter((o) => !q || `${o.code} ${o.title}`.toLowerCase().includes(q));
  $('count').textContent = `· ${d.orders.length}`;
  $('orders').innerHTML = (S.flash ? `<p class="ok flash" role="status">${esc(S.flash)}</p>` : '') + (list.length
    ? list.map(renderOrder).join('')
    : `<p class="note">${d.orders.length ? 'No gallery matches that.' : 'No galleries yet. Make one above.'}</p>`);
  renderNew();
  setBars();
}

const order = (code) => S.data.orders.find((o) => o.code === code);

async function act(code, fn) {
  const u = ui(code);
  u.err = '';
  u.msg = '';
  try {
    await fn(u);
  } catch (err) {
    u.err = err.message;
  }
  render();
}

async function setDate(code, expiresOn) {
  await act(code, async (u) => {
    const out = await api('POST', `/api/admin/orders/${encodeURIComponent(code)}/expiry`, { expiresOn });
    Object.assign(order(code), { expiresOn: out.expiresOn, expired: out.expired });
    u.msg = out.expiresOn ? `Saved. ${out.expired ? 'The gallery is closed.' : `Open until ${fmtDate(out.expiresOn)}.`}` : 'Saved. No end date.';
  });
}

async function confirmed(code) {
  const u = ui(code);
  const c = u.confirm;
  if (c.kind !== 'code') {
    const typed = document.querySelector(`[data-confirm="${CSS.escape(code)}"]`)?.value.trim().toUpperCase();
    if (typed !== code) {
      u.err = `Type ${code} to confirm.`;
      render();
      document.querySelector(`[data-confirm="${CSS.escape(code)}"]`)?.focus();
      return;
    }
  }
  u.busy = true;
  render();
  const path = `/api/admin/orders/${encodeURIComponent(code)}`;
  await act(code, async () => {
    try {
      if (c.kind === 'code') {
        const out = await api('POST', `${path}/reset-code`);
        u.newCode = out.accessCode;
        u.msg = 'Give the customer this new code. The old one no longer works.';
      } else if (c.kind === 'order') {
        const out = await api('DELETE', path, { confirm: code });
        S.flash = `Deleted ${order(code).title} (${code}) and ${plural(out.filesDeleted, 'stored file', 'stored files')}.`;
        S.data.orders = S.data.orders.filter((o) => o.code !== code);
      } else {
        if (c.kind === 'raw') {
          const out = await api('DELETE', `${path}/raw-files`, { confirm: code });
          u.msg = `Deleted ${plural(out.rawDeleted, 'raw file', 'raw files')}.`;
        } else {
          const out = await api('DELETE', `${path}/folders`, { confirm: code, folder: c.folder });
          u.msg = `Deleted ${c.folder}: ${plural(out.photosDeleted, 'photo', 'photos')}${out.rawDeleted ? ` and ${plural(out.rawDeleted, 'raw file', 'raw files')}` : ''}.`;
        }
        await load();
      }
      u.confirm = null;
    } finally {
      u.busy = false;
    }
  });
}

if ($('orders')) {
  load();

  $('find').addEventListener('input', (e) => {
    S.find = e.target.value;
    if (S.data) render();
  });

  $('sign-out').addEventListener('click', async () => {
    await api('DELETE', '/api/admin-session').catch(() => {});
    location.reload();
  });

  document.addEventListener('toggle', (e) => {
    if (e.target.matches?.('details.restore-list')) {
      const u = ui(e.target.dataset.code);
      u.restore = { ...(u.restore || {}), open: e.target.open };
      if (e.target.open) openRestore(e.target.dataset.code);
    } else if (e.target.matches?.('details.folders')) ui(e.target.dataset.code).open = e.target.open;
  }, true);

  document.addEventListener('click', async (e) => {
    const t = e.target.closest('[data-act]');
    if (!t) return;
    const code = t.dataset.code;
    const u = code ? ui(code) : null;
    S.flash = '';
    switch (t.dataset.act) {
      case 'backup':
        S.backupBusy = true;
        S.backupMsg = '';
        renderBackup();
        try {
          await api('POST', '/api/admin/backup');
          S.backupMsg = 'Backed up.';
        } catch (err) {
          S.backupMsg = '';
          alertBackup(err.message);
        }
        S.backupBusy = false;
        await load();
        return;
      case 'copy':
        await navigator.clipboard?.writeText(order(code).url).catch(() => {});
        u.msg = 'Link copied.';
        u.err = '';
        break;
      case 'copy-code':
        await navigator.clipboard?.writeText(u.newCode).catch(() => {});
        u.msg = 'Code copied.';
        break;
      case 'ask-code': u.confirm = { kind: 'code' }; u.err = ''; break;
      case 'ask-order': u.confirm = { kind: 'order' }; u.err = ''; break;
      case 'ask-raw': u.confirm = { kind: 'raw' }; u.err = ''; break;
      case 'ask-folder':
        u.confirm = { kind: 'folder', folder: t.dataset.folder, photos: Number(t.dataset.photos) };
        u.err = '';
        break;
      case 'cancel': u.confirm = null; u.err = ''; break;
      case 'do-confirm': return confirmed(code);
      case 'save-date': {
        const v = document.querySelector(`[data-date="${CSS.escape(code)}"]`).value;
        return setDate(code, v || null);
      }
      case 'add-days': {
        const o = order(code);
        const from = o.expiresOn && !o.expired ? o.expiresOn : S.data.today;
        return setDate(code, addDays(from, S.data.galleryDays || 90));
      }
      case 'no-end': return setDate(code, null);
      case 'up-open': u.up = { phase: 'pick', items: [], raw: true, enhanced: true }; break;
      case 'up-raw': u.up.raw = !u.up.raw; break;
      case 'up-enhanced': u.up.enhanced = !u.up.enhanced; break;
      case 'up-close': if (u.up?.phase !== 'sending' && u.up?.phase !== 'processing') u.up = null; break;
      case 'up-again': u.up = { phase: 'pick', items: [], raw: u.up?.raw ?? true, enhanced: u.up?.enhanced ?? true }; break;
      case 'up-remove': u.up.items = u.up.items.filter((i) => classify(i.path).album !== t.dataset.folder); break;
      case 'up-start': return startUpload(code);
      case 'new-open': S.newOpen = true; S.newResult = null; S.newErr = ''; renderNew(); document.querySelector('[data-new="code"]')?.focus(); return;
      case 'new-close': S.newOpen = false; S.newResult = null; renderNew(); return;
      case 'welcome':
        return act(code, async () => {
          await api('POST', `/api/admin/orders/${encodeURIComponent(code)}/welcome`);
          u.msg = 'Done. The next time this gallery is opened, on any device, it starts on the welcome screen.';
        });
      default: return;
    }
    render();
    if (u?.confirm) document.querySelector(`[data-confirm="${CSS.escape(code)}"]`)?.focus();
  });
}

function alertBackup(message) {
  S.data.backup.lastError = { message };
}

// ------------------------------------------------------------ uploading folders
// Pick or drop album folders; each file goes to the server, which then makes
// thumbnails and saves everything exactly like the upload tool does.

const SKIP_FILE = /^(\.|thumbs\.db$|desktop\.ini$|gallery-access\.txt$)/i;
const IMAGE = /\.(jpe?g|png|tiff?)$/i;
const PARALLEL = 3;
const RAW_DIR = /^raw$/i;
const VERSION_DIR = /^(originals?|enhanced)$/i;

// A chosen folder whose own files aren't photos (only album folders inside)
// is the order folder: its albums become the scanned folders. An album
// folder may hold only its Original and Enhanced folders, with the photos
// inside them; that still makes it an album.
function normalize(items) {
  const tops = new Map();
  for (const it of items) {
    const parts = it.path.split('/');
    const top = parts[0];
    if (!tops.has(top)) tops.set(top, { direct: false });
    const albumFile = parts.length === 2 || (parts.length === 3 && VERSION_DIR.test(parts[1]));
    if (albumFile && IMAGE.test(parts[parts.length - 1])) tops.get(top).direct = true;
  }
  return items
    .map((it) => {
      const parts = it.path.split('/');
      const keep = tops.get(parts[0]).direct ? parts : parts.slice(1);
      return { file: it.file, path: keep.join('/') };
    })
    .filter((it) => it.path.includes('/') && !it.path.split('/').some((s) => SKIP_FILE.test(s)));
}

function addFiles(code, items) {
  const up = (ui(code).up ||= { phase: 'pick', items: [], raw: true, enhanced: true });
  const seen = new Set(up.items.map((i) => i.path));
  for (const it of normalize(items)) {
    if (seen.has(it.path)) continue;
    seen.add(it.path);
    up.items.push(it);
  }
  up.note = items.some((i) => !i.path.includes('/')) ? 'Single files were left out. Drop or choose whole album folders.' : '';
  render();
}

// Everything inside dropped folders (Chrome, Edge and Firefox).
async function filesFromDrop(dataTransfer) {
  const out = [];
  const readAll = (reader) =>
    new Promise((resolve, reject) => {
      const all = [];
      const next = () =>
        reader.readEntries((batch) => {
          if (!batch.length) return resolve(all);
          all.push(...batch);
          next();
        }, reject);
      next();
    });
  const walk = async (entry) => {
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      out.push({ file, path: entry.fullPath.replace(/^\//, '') });
    } else if (entry.isDirectory) {
      for (const child of await readAll(entry.createReader())) await walk(child);
    }
  };
  const entries = [...dataTransfer.items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
  for (const e of entries) await walk(e);
  return out;
}

// Which version a file is, and the album it belongs to, the way the upload
// tool sees it: anything in a Raw folder is raw; a photo in an Enhanced
// folder is enhanced; everything else is an original. Original and Enhanced
// folders belong to the album around them (Album 1/Enhanced/x.jpg and
// Enhanced/Album 1/x.jpg are both Album 1's).
function classify(p) {
  let kind = null;
  const album = [];
  for (const d of p.split('/').slice(0, -1)) {
    if (kind === 'raw') continue;
    if (RAW_DIR.test(d)) kind = 'raw';
    else if (kind) album.push(d); // Enhanced/Album 1
    else if (/^enhanced$/i.test(d)) kind = 'enhanced';
    else if (VERSION_DIR.test(d)) kind = 'original';
    else album.push(d);
  }
  return { kind: kind || 'original', album: album.join(' - ') || '(order folder)' };
}

function folderSummary(up) {
  const m = new Map();
  for (const it of up.items) {
    const { kind, album: name } = classify(it.path);
    const f = m.get(name) || { name, photos: 0, backs: 0, enhanced: 0, raw: 0, bytes: 0 };
    if (kind === 'raw') f.raw++;
    else if (!IMAGE.test(it.path)) continue;
    else if (kind === 'enhanced') f.enhanced++;
    else if (/_b\.[a-z]+$/i.test(it.path)) f.backs++;
    else f.photos++;
    f.bytes += it.file.size;
    m.set(name, f);
  }
  return [...m.values()].sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
}

const toSend = (up) =>
  up.items.filter((i) => {
    const { kind } = classify(i.path);
    return (kind !== 'raw' || up.raw) && (kind !== 'enhanced' || up.enhanced);
  });

function renderUpload(o, u) {
  const up = u.up;
  if (!up) return '';
  const code = esc(o.code);
  if (up.phase === 'pick') {
    const folders = folderSummary(up);
    const total = toSend(up).reduce((n, i) => n + i.file.size, 0);
    const anyRaw = folders.some((f) => f.raw);
    const anyEnhanced = folders.some((f) => f.enhanced);
    return `<section class="upload" aria-label="Upload folders">
        <div class="dropzone" data-drop="${code}">
          <p><strong>Drag album folders here</strong>, or</p>
          <label class="btn-plain">Choose a folder<input type="file" data-pick="${code}" webkitdirectory multiple hidden></label>
          <p class="hint">Each album folder becomes a scanned folder. Its photos are the <strong>originals</strong> (they can also sit in an <em>Original</em> folder inside it). Put enhanced copies, with the same names, in an <em>Enhanced</em> folder, and camera or other raw files in a <em>Raw</em> folder. Backs end in <em>_b</em>. Anything already uploaded is skipped.</p>
        </div>
        ${up.note ? `<p class="error">${esc(up.note)}</p>` : ''}
        ${
          folders.length
            ? `<ul class="up-list">${folders
                .map(
                  (f) => `<li><span class="name">${esc(f.name)}</span><span class="n">${plural(f.photos, 'original', 'originals')}${f.backs ? ` · ${plural(f.backs, 'back', 'backs')}` : ''}${f.enhanced ? ` · ${f.enhanced.toLocaleString()} enhanced` : ''}${f.raw ? ` · ${plural(f.raw, 'raw file', 'raw files')}` : ''} · ${fmtBytes(f.bytes)}</span>
                    <button type="button" class="btn-plain" data-act="up-remove" data-code="${code}" data-folder="${esc(f.name)}">Remove</button></li>`
                )
                .join('')}</ul>`
            : ''
        }
        ${
          anyEnhanced
            ? `<label class="check"><input type="checkbox" data-act="up-enhanced" data-code="${code}"${up.enhanced ? ' checked' : ''}> Include enhanced photos <span class="hint">${up.enhanced ? '' : '(the Enhanced folders will be left out; enhanced photos already uploaded stay)'}</span></label>`
            : ''
        }
        ${
          anyRaw
            ? `<label class="check"><input type="checkbox" data-act="up-raw" data-code="${code}"${up.raw ? ' checked' : ''}> Include raw files <span class="hint">${up.raw ? '' : '(the Raw folders will be left out)'}</span></label>`
            : ''
        }
        <div class="actions">
          <button type="button" class="btn" data-act="up-start" data-code="${code}"${folders.length ? '' : ' disabled'}>${folders.length ? `Upload ${plural(folders.length, 'folder', 'folders')} (${fmtBytes(total)})` : 'Upload'}</button>
          <button type="button" class="btn-plain" data-act="up-close" data-code="${code}">Cancel</button>
        </div>
      </section>`;
  }
  const s = up.status;
  let line;
  let pct = 0;
  if (up.phase === 'sending') {
    pct = up.totalBytes ? (up.sentBytes / up.totalBytes) * 100 : 0;
    line = `Sending files: ${up.sent.toLocaleString()} of ${up.items.length.toLocaleString()} (${fmtBytes(up.sentBytes)} of ${fmtBytes(up.totalBytes)}). Keep this page open.`;
  } else if (up.phase === 'processing') {
    const p = s?.progress;
    pct = p ? (p.done / Math.max(1, p.total)) * 100 : 0;
    line = p
      ? `${p.phase === 'raw' ? 'Saving raw files' : 'Making thumbnails and saving photos'}: ${p.done.toLocaleString()} of ${p.total.toLocaleString()}. You can close this page; it carries on.`
      : 'Getting started…';
  } else {
    pct = 100;
    const r = s?.result;
    line =
      up.phase === 'done'
        ? `Done. ${r ? `${plural(r.uploaded, 'photo', 'photos')} added${r.skipped ? `, ${r.skipped.toLocaleString()} already there` : ''}${r.rawUploaded || r.rawSkipped ? `; ${plural(r.rawUploaded, 'raw file', 'raw files')} added` : ''}.` : ''}`
        : `Stopped: ${esc(up.error || s?.error || 'something went wrong')}`;
  }
  return `<section class="upload" aria-label="Upload progress" aria-live="polite">
      <p class="${up.phase === 'failed' ? 'error' : ''}">${line}</p>
      <div class="up-bar"><span data-bar="${code}" data-pct="${Math.round(pct)}"></span></div>
      ${up.phase === 'failed' && s?.result?.failed?.length ? `<ul class="up-failed">${s.result.failed.slice(0, 10).map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : ''}
      ${up.phase === 'done' || up.phase === 'failed' ? `<div class="actions"><button type="button" class="btn-plain" data-act="up-again" data-code="${code}">Upload more folders</button><button type="button" class="btn-plain" data-act="up-close" data-code="${code}">Close</button></div>` : ''}
    </section>`;
}

async function startUpload(code) {
  const u = ui(code);
  const up = u.up;
  const path = (p) => `/api/admin/batches/${encodeURIComponent(up.batch)}${p}`;
  try {
    up.batch = (await api('POST', `/api/admin/orders/${encodeURIComponent(code)}/batches`)).id;
    up.phase = 'sending';
    up.sent = 0;
    up.sentBytes = 0;
    up.items = toSend(up);
    up.totalBytes = up.items.reduce((n, i) => n + i.file.size, 0);
    render();
    let next = 0;
    const worker = async () => {
      while (next < up.items.length) {
        const it = up.items[next++];
        for (let attempt = 1; ; attempt++) {
          try {
            const res = await fetch(path(`/file?path=${encodeURIComponent(it.path)}`), {
              method: 'PUT',
              headers: { 'content-type': 'application/octet-stream' },
              body: it.file,
            });
            if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
            break;
          } catch (err) {
            if (attempt >= 3) throw new Error(`${it.path}: ${err.message}`);
            await new Promise((r) => setTimeout(r, 1500 * attempt));
          }
        }
        up.sent++;
        up.sentBytes += it.file.size;
        renderProgressOnly(code);
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));
    up.status = await api('POST', path('/finish'), { skipEnhanced: !up.enhanced });
    up.phase = 'processing';
    render();
    while (up.phase === 'processing') {
      await new Promise((r) => setTimeout(r, 1500));
      up.status = await api('GET', path(''));
      if (up.status.status === 'done' || up.status.status === 'failed') up.phase = up.status.status;
      if (up.phase === 'processing') renderProgressOnly(code);
    }
    up.items = [];
    await load();
  } catch (err) {
    up.phase = 'failed';
    up.error = err.message;
    if (up.batch) api('DELETE', path('')).catch(() => {});
    render();
  }
}

// Updates just the upload panel, so typing elsewhere isn't interrupted.
function renderProgressOnly(code) {
  const card = document.querySelector(`[data-order="${CSS.escape(code)}"] .upload`);
  if (!card) return render();
  const tmp = document.createElement('div');
  tmp.innerHTML = renderUpload(order(code), ui(code));
  card.replaceWith(tmp.firstElementChild);
  setBars();
}

// The page's security policy blocks style attributes, so bar widths are set here.
function setBars() {
  for (const el of document.querySelectorAll('[data-bar]')) el.style.width = `${el.dataset.pct}%`;
}

const uploading = () => Object.values(S.ui).some((u) => u.up?.phase === 'sending');
window.addEventListener('beforeunload', (e) => {
  if (uploading()) e.preventDefault();
});

document.addEventListener('change', (e) => {
  const input = e.target.closest('[data-pick]');
  if (!input) return;
  addFiles(input.dataset.pick, [...input.files].map((file) => ({ file, path: file.webkitRelativePath || file.name })));
});
document.addEventListener('dragover', (e) => {
  const zone = e.target.closest?.('[data-drop]');
  if (!zone) return;
  e.preventDefault();
  zone.classList.add('over');
});
document.addEventListener('dragleave', (e) => {
  e.target.closest?.('[data-drop]')?.classList.remove('over');
});
document.addEventListener('drop', async (e) => {
  const zone = e.target.closest?.('[data-drop]');
  if (!zone) return;
  e.preventDefault();
  zone.classList.remove('over');
  addFiles(zone.dataset.drop, await filesFromDrop(e.dataTransfer));
});

// ------------------------------------------------------------- new gallery

function renderNew() {
  const box = $('new-gallery');
  if (!box) return;
  if (S.newResult) {
    const r = S.newResult;
    box.innerHTML = `<div class="new-made">
        <h2>Gallery made: ${esc(r.order.title)}</h2>
        <p>Link: <a href="${esc(r.order.url)}" target="_blank" rel="noopener">${esc(r.order.url)}</a></p>
        <p>Access code: <strong class="big">${esc(r.accessCode)}</strong></p>
        <p class="hint">Write the code down or copy it now. It's only shown once (you can always make a new one). Next, press <strong>Upload folders</strong> on the gallery below.</p>
        <div class="actions"><button type="button" class="btn-plain" data-act="new-close">Done</button></div>
      </div>`;
    return;
  }
  box.innerHTML = S.newOpen
    ? `<form class="new-form" data-form="new">
        <label>Order number <input data-new="code" placeholder="FP-1050" autocomplete="off" spellcheck="false" required></label>
        <label class="grow">Gallery title <input data-new="title" placeholder="The Martin Family Collection" maxlength="120" required></label>
        <button type="submit" class="btn">Make gallery</button>
        <button type="button" class="btn-plain" data-act="new-close">Cancel</button>
        ${S.newErr ? `<p class="error">${esc(S.newErr)}</p>` : ''}
      </form>`
    : `<button type="button" class="btn" data-act="new-open">New gallery</button>`;
}

async function createGallery() {
  const code = document.querySelector('[data-new="code"]').value.trim();
  const title = document.querySelector('[data-new="title"]').value.trim();
  try {
    const out = await api('POST', '/api/admin/orders', { code, title });
    if (!out.created) throw new Error(`${out.order.code} already exists. Use Upload folders on it below.`);
    S.newResult = out;
    S.newOpen = false;
    await load();
  } catch (err) {
    S.newErr = err.message;
    renderNew();
  }
}
document.addEventListener('submit', (e) => {
  if (!e.target.matches('[data-form="new"]')) return;
  e.preventDefault();
  createGallery();
});
