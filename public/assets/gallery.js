// Family Preserves customer gallery: sort copies into custom folders, add
// details, tag people, turn photos, mark photos to restore.
//
// Every edit shows on screen at once and is queued as a "change" (see
// server/changes.js). The queue sends changes in the background and retries
// until they're saved; step 3 adds keeping the queue on the device too.

const slug = location.pathname.split('/')[2];
const api = (p) => `/api/g/${encodeURIComponent(slug)}${p}`;
const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------------ helpers

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const fmtBytes = (n) =>
  n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${Math.max(1, Math.round(n / 1e6))} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`;

const ICON = {
  check: (s = 14) => `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12l5 5L20 7"/></svg>`,
  plus: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>`,
  x: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>`,
  folder: (s = 22) => `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"/></svg>`,
  lock: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>`,
  trash: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>`,
  left: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>`,
  rotL: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9V4M4 9h5"/><path d="M4.6 9A8 8 0 1 1 4 13"/></svg>`,
  rotR: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 9V4M20 9h-5"/><path d="M19.4 9A8 8 0 1 0 20 13"/></svg>`,
  right: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>`,
  download: `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11"/><path d="M7 10l5 5 5-5"/><path d="M5 20h14"/></svg>`,
  chevron: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>`,
};

// -------------------------------------------------------------------- state

const S = {
  order: null,
  sources: [], // [{ name, count }]
  custom: [], // custom folder names, in order
  people: [], // every person the customer has added
  maxCustom: 500, // the server's safety cap; customers never see it
  menu: null, // the open folder dropdown: 'source', 'custom' or 'pick:<photo id>'
  menuFilter: '',
  photos: [],
  view: { kind: 'all' }, // all | source | folder
  onlyUnfiled: false,
  mode: 'photo', // photo | grid
  sort: 'scan',
  openId: null,
  keepId: null, // a just-filed photo that stays on screen until the customer moves on
  barOpen: true,
  confirmDelete: false,
  zoom: null, // { id, side } when one side of a two-sided photo is shown on its own
  raw: { files: 0, bytes: 0 },
  enhanced: { files: 0, bytes: 0 }, // photos that also have an enhanced version
  version: 'enhanced', // which version to show where a photo has both: enhanced | original
  dl: null, // the download screen: { scanned: Set, custom: Set, raw, started }
  welcome: false, // the welcome screen, shown on a first visit from this device
  folderDraft: '',
};

const byId = new Map();
const inFolder = (p, name) => p.customFolders.includes(name);

// Original or enhanced: the gallery-wide switch, remembered on this device.
// Photos without an enhanced version always show the original.
const versionKey = `fpg-version:${slug}`;
const hasVersions = () => S.enhanced.files > 0;
// A custom-folder copy is of the version that was on screen when it was
// added; copies from before that are of the enhanced one.
const copyVersion = (p, name) => p.copyVersions?.[name] || (p.enhanced ? 'enhanced' : 'original');
// Inside a custom folder each copy shows its own version; elsewhere the switch decides.
const showsEnhanced = (p) =>
  Boolean(p.enhanced) && (S.view.kind === 'folder' && inFolder(p, S.view.name) ? copyVersion(p, S.view.name) === 'enhanced' : S.version === 'enhanced');
const inCopyView = () => S.view.kind === 'folder';
// Beside a ticked folder: which version its copy is, when there's a choice.
const copyTag = (p, name) => (p.enhanced ? `<span class="copy-version"> · ${copyVersion(p, name) === 'enhanced' ? 'enhanced' : 'original'}</span>` : '');
const thumbOf = (p) => (showsEnhanced(p) ? p.enhanced.thumb : p.thumb);
const screenOf = (p) => (showsEnhanced(p) ? p.enhanced.screen : p.screen);
function setVersion(v) {
  S.version = v;
  try {
    localStorage.setItem(versionKey, v);
  } catch {
    // Private browsing: it just won't be remembered.
  }
}
function savedVersion() {
  try {
    return localStorage.getItem(versionKey) === 'original' ? 'original' : 'enhanced';
  } catch {
    return 'enhanced';
  }
}

function visiblePhotos() {
  const v = S.view;
  let list = S.photos.filter((p) => {
    if (v.kind === 'source' && p.folder !== v.name) return false;
    if (v.kind === 'folder' && !inFolder(p, v.name)) return false;
    if (S.onlyUnfiled && v.kind !== 'folder' && p.customFolders.length > 0 && !(p.id === S.keepId && p.id === S.openId)) return false;
    return true;
  });
  const year = (p) => {
    const m = /\d{4}/.exec(p.year);
    return m ? Number(m[0]) : null;
  };
  if (S.sort === 'old' || S.sort === 'new') {
    const dir = S.sort === 'old' ? 1 : -1;
    list = list
      .map((p, i) => ({ p, i, y: year(p) }))
      .sort((a, b) => (a.y === null) - (b.y === null) || (a.y - b.y) * dir || a.i - b.i)
      .map((x) => x.p);
  } else if (S.sort === 'place') {
    list = list
      .map((p, i) => ({ p, i }))
      .sort((a, b) => !a.p.place - !b.p.place || collator.compare(a.p.place, b.p.place) || a.i - b.i)
      .map((x) => x.p);
  }
  return list;
}

function viewTitle() {
  const v = S.view;
  let t = v.kind === 'all' ? 'All photos' : v.kind === 'source' ? `${v.name} (scanned folder)` : v.name;
  if (S.onlyUnfiled && v.kind !== 'folder') t += ', not in a custom folder';
  return t;
}

// ------------------------------------------------------------ saving changes
//
// Every change is written to this device (localStorage) before it is sent,
// and only forgotten once the server has it. Closing the tab, losing signal
// or a flat battery just means the changes go up on the next visit. Each
// change states an end result, so sending one twice is harmless.

const device = {
  key: `fpg-pending:${slug}`,
  ok: true, // false if this browser won't let us store anything
  save(list) {
    try {
      if (list.length) localStorage.setItem(this.key, JSON.stringify(list));
      else localStorage.removeItem(this.key);
      this.ok = true;
    } catch {
      this.ok = false;
    }
  },
  read() {
    try {
      const list = JSON.parse(localStorage.getItem(this.key) || '[]');
      return Array.isArray(list) ? list.filter((x) => x && x.change && typeof x.change.op === 'string') : [];
    } catch {
      return [];
    }
  },
};

const saver = {
  queue: [], // [{ key, change }] not yet sent
  inflight: [], // sent, waiting for the server's answer
  failures: 0,
  timer: null,
  lastError: '',

  persist() {
    device.save([...this.inflight, ...this.queue]);
  },

  add(change, key, delay = 400) {
    if (key) {
      // Newest value wins. It moves to the end, so it still follows any
      // folder change made before it.
      const i = this.queue.findIndex((q) => q.key === key);
      if (i >= 0) this.queue.splice(i, 1);
    }
    this.queue.push({ key, change });
    this.persist();
    this.later(delay);
    renderSaveStatus();
  },

  later(ms) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), ms);
  },

  async flush({ keepalive = false } = {}) {
    if (this.inflight.length || this.queue.length === 0) return;
    this.inflight = this.queue.splice(0, 100);
    renderSaveStatus();
    try {
      const res = await fetch(api('/changes'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ changes: this.inflight.map((b) => b.change) }),
        keepalive,
      });
      if (res.status === 401) {
        this.queue.unshift(...this.inflight);
        this.inflight = [];
        this.lastError = 'You were signed out. Sign in again to keep saving. Your changes are kept on this device.';
        renderSaveStatus();
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { results } = await res.json();
      const refused = results.filter((r) => !r.ok);
      this.inflight = [];
      this.persist();
      this.failures = 0;
      this.lastError = '';
      if (refused.length) {
        // The server said no (for example a ninth folder): show why and reload
        // so the screen matches what was actually saved.
        showNotice(refused[0].error);
        await load({ keepPlace: true });
      }
    } catch {
      this.queue.unshift(...this.inflight); // keep order; try again shortly
      this.inflight = [];
      this.failures += 1;
      this.later(Math.min(30000, 1000 * 2 ** this.failures));
    }
    renderSaveStatus();
    if (this.queue.length && !this.failures) this.later(50);
  },

  pending() {
    return this.queue.length + this.inflight.length;
  },
};

window.addEventListener('online', () => {
  saver.failures = 0;
  saver.later(0);
});
// Leaving or hiding the page: send what we can right away.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') saver.flush({ keepalive: true });
});
window.addEventListener('beforeunload', (e) => {
  // Changes are safe on this device, so only warn if it can't store them.
  if (saver.pending() && !device.ok) {
    saver.flush({ keepalive: true });
    e.preventDefault();
    e.returnValue = '';
  }
});

// --------------------------------------------------- applying changes locally

// Applies a change to the screen's copy of the gallery, the same way the
// server does. Used for every edit, for undo, and to put back changes that
// were still waiting on this device from an earlier visit.
function applyLocal(c) {
  const photo = c.photoId != null ? byId.get(Number(c.photoId)) : null;
  switch (c.op) {
    case 'folder.create':
      if (!S.custom.includes(c.name)) S.custom.push(c.name);
      return;
    case 'folder.delete':
      S.custom = S.custom.filter((f) => f !== c.name);
      for (const p of S.photos) p.customFolders = p.customFolders.filter((f) => f !== c.name);
      if (S.view.kind === 'folder' && S.view.name === c.name) S.view = { kind: 'all' };
      return;
    case 'photo.folder':
      if (!photo) return;
      if (c.on) {
        if (!S.custom.includes(c.name)) S.custom.push(c.name);
        if (!photo.customFolders.includes(c.name)) {
          photo.customFolders = S.custom.filter((f) => f === c.name || photo.customFolders.includes(f));
        }
        if (c.version) photo.copyVersions = { ...photo.copyVersions, [c.name]: c.version };
      } else {
        photo.customFolders = photo.customFolders.filter((f) => f !== c.name);
      }
      return;
    case 'photo.person':
      if (!photo) return;
      if (c.on) {
        if (!S.people.includes(c.name)) S.people = [...S.people, c.name].sort(collator.compare);
        if (!photo.people.includes(c.name)) photo.people = [...photo.people, c.name].sort(collator.compare);
      } else {
        photo.people = photo.people.filter((n) => n !== c.name);
      }
      return;
    case 'photo.field':
      if (photo) photo[c.field] = c.value;
      return;
    case 'photo.enhance':
      if (photo) photo.enhance = Boolean(c.on);
      if (photo && c.on && c.version) photo.restoreVersion = c.version;
      return;
    case 'photo.rotate': {
      const target = c.side === 'back' ? photo?.back : photo;
      if (target) target.rotation = c.degrees;
      return;
    }
  }
}

// The change(s) that would put things back the way they are right now.
function inverseOf(c) {
  const photo = c.photoId != null ? byId.get(Number(c.photoId)) : null;
  switch (c.op) {
    case 'folder.create':
      return S.custom.includes(c.name) ? [] : [{ op: 'folder.delete', name: c.name }];
    case 'folder.delete':
      if (!S.custom.includes(c.name)) return [];
      return [
        { op: 'folder.create', name: c.name },
        ...S.photos.filter((p) => inFolder(p, c.name)).map((p) => ({ op: 'photo.folder', photoId: p.id, name: c.name, on: true })),
      ];
    case 'photo.folder':
      if (!photo) return [];
      return [
        ...(S.custom.includes(c.name) ? [] : [{ op: 'folder.delete', name: c.name }]),
        { ...c, on: inFolder(photo, c.name), ...(inFolder(photo, c.name) ? { version: copyVersion(photo, c.name) } : {}) },
      ].reverse();
    case 'photo.person':
      return photo ? [{ ...c, on: photo.people.includes(c.name) }] : [];
    case 'photo.field':
      return photo ? [{ ...c, value: photo[c.field] || '' }] : [];
    case 'photo.enhance':
      return photo ? [{ ...c, on: photo.enhance, ...(photo.restoreVersion ? { version: photo.restoreVersion } : {}) }] : [];
    case 'photo.rotate': {
      const target = c.side === 'back' ? photo?.back : photo;
      return target ? [{ ...c, degrees: target.rotation }] : [];
    }
    default:
      return [];
  }
}

// Changes to the same thing replace each other in the queue.
function changeKey(c) {
  switch (c.op) {
    case 'photo.folder': return `f:${c.photoId}:${c.name}`;
    case 'photo.person': return `p:${c.photoId}:${c.name}`;
    case 'photo.field': return `t:${c.photoId}:${c.field}`;
    case 'photo.enhance': return `e:${c.photoId}`;
    case 'photo.rotate': return `r:${c.photoId}:${c.side}`;
    default: return undefined; // folder create/delete keep their order
  }
}

const undoStack = []; // [{ label, changes, merge }]
const UNDO_LIMIT = 50;

// Makes an edit: shows it now, keeps it on the device, sends it, and
// remembers how to undo it. Edits with the same `merge` in a row (typing in
// one box) undo together.
function act(label, changes, { merge = null, delay } = {}) {
  const inverse = [];
  for (const c of changes) {
    inverse.unshift(...inverseOf(c));
    applyLocal(c);
    saver.add(c, changeKey(c), delay);
  }
  const top = undoStack[undoStack.length - 1];
  if (merge && top && top.merge === merge) return renderUndo();
  if (inverse.length) {
    undoStack.push({ label, changes: inverse, merge });
    if (undoStack.length > UNDO_LIMIT) undoStack.shift();
  }
  renderUndo();
}

function undo() {
  const entry = undoStack.pop();
  if (!entry) return;
  for (const c of entry.changes) {
    applyLocal(c);
    saver.add(c, changeKey(c), 200);
  }
  showNotice(`Undone: ${entry.label}`);
  render();
  renderUndo();
}

function renderUndo() {
  const btn = $('undo');
  const top = undoStack[undoStack.length - 1];
  btn.hidden = !top;
  if (top) {
    btn.title = `Undo: ${top.label}`;
    btn.setAttribute('aria-label', `Undo: ${top.label}`);
  }
}

function renderSaveStatus() {
  const el = $('save-status');
  const n = saver.pending();
  let state = 'saved';
  let text = `${ICON.check(16)} All changes saved`;
  if (saver.lastError) {
    state = 'error';
    text = esc(saver.lastError);
  } else if (n && (saver.failures || !navigator.onLine)) {
    state = 'offline';
    text = device.ok
      ? `Offline · ${plural(n, 'change', 'changes')} kept on this device`
      : `Not connected · ${plural(n, 'change', 'changes')} waiting to save`;
  } else if (n) {
    state = 'saving';
    text = `Saving… ${n} waiting`;
  }
  el.dataset.state = state;
  el.innerHTML = text;
}

function showNotice(message) {
  const n = $('notice');
  n.textContent = message;
  n.hidden = false;
  clearTimeout(showNotice.t);
  showNotice.t = setTimeout(() => (n.hidden = true), 8000);
}

// ---------------------------------------------------------------- actions

function toggleFolder(photo, name) {
  const on = !inFolder(photo, name);
  // With "only show photos not in a custom folder" on, the photo stays on
  // screen after it is filed, so it can go in more than one folder. It drops
  // out of the list once the customer moves to another photo.
  if (on && S.mode === 'photo') {
    S.openId = photo.id;
    S.keepId = photo.id;
  }
  // The copy is of the version on screen (original or enhanced).
  const change = { op: 'photo.folder', photoId: photo.id, name, on };
  if (on) change.version = showsEnhanced(photo) ? 'enhanced' : 'original';
  act(on ? `copy to ${name}` : `remove from ${name}`, [change]);
}

function stepFrom(photo, dir) {
  const list = visiblePhotos();
  const i = list.findIndex((p) => p.id === photo.id);
  const next = list[i + dir] || list[i - dir];
  S.openId = next && next.id !== photo.id ? next.id : null;
}

function addFolder(rawName) {
  const name = rawName.trim().replace(/\s+/g, ' ');
  if (!name) return;
  if (S.custom.some((f) => f.toLowerCase() === name.toLowerCase())) return showNotice(`You already have a folder called ${name}.`);
  if (S.custom.length >= S.maxCustom) return showNotice(`You can have up to ${S.maxCustom} custom folders.`);
  S.folderDraft = '';
  act(`add folder ${name}`, [{ op: 'folder.create', name }]);
}

function deleteFolder(name) {
  S.view = { kind: 'all' };
  S.confirmDelete = false;
  act(`delete folder ${name}`, [{ op: 'folder.delete', name }]);
}

function togglePerson(photo, name) {
  const on = !photo.people.includes(name);
  act(on ? `tag ${name}` : `untag ${name}`, [{ op: 'photo.person', photoId: photo.id, name, on }]);
}

function addPerson(photo, rawName) {
  const name = rawName.trim().replace(/\s+/g, ' ');
  if (!name) return;
  const existing = S.people.find((n) => n.toLowerCase() === name.toLowerCase());
  const final = existing || name;
  if (!photo.people.includes(final)) togglePerson(photo, final);
}

function setField(photo, field, value) {
  act(`edit ${field}`, [{ op: 'photo.field', photoId: photo.id, field, value }], { merge: `t:${photo.id}:${field}`, delay: 900 });
}

function rotate(photo, side, dir) {
  const target = side === 'back' ? photo.back : photo;
  if (!target) return;
  act(`turn the ${side}`, [{ op: 'photo.rotate', photoId: photo.id, side, degrees: (target.rotation + dir + 360) % 360 }]);
}

function toggleEnhance(photo) {
  const change = { op: 'photo.enhance', photoId: photo.id, on: !photo.enhance };
  // Which version they want restored: the one on screen.
  if (change.on) change.version = showsEnhanced(photo) ? 'enhanced' : 'original';
  act(photo.enhance ? 'untick Restore' : 'tick Restore', [change]);
}

// --------------------------------------------------------------- rendering

function chip(cls, act, label, count, pressed, extra = '') {
  return `<button type="button" class="chip ${cls}" data-act="${act}" ${extra} aria-pressed="${pressed}">${esc(label)} <span class="n">${count}</span></button>`;
}

// Past this many folders, a row of buttons becomes a dropdown list.
const DROPDOWN_AFTER = 8;
const useDropdown = (list) => list.length > DROPDOWN_AFTER;

// A dropdown of folders. `rows` are { act, name, id?, on, count? }. With
// `ticks` each row has a checkbox and the list stays open while you tick;
// without, picking a row opens that folder and closes the list.
function dropdown({ key, label, rows, ticks, wide = false }) {
  const open = S.menu === key;
  const q = S.menuFilter.trim().toLowerCase();
  const list = rows
    .map((r) => {
      const hidden = q && !r.name.toLowerCase().includes(q) ? ' hidden' : '';
      const id = r.id ? ` data-id="${r.id}"` : '';
      const state = ticks ? `role="menuitemcheckbox" aria-checked="${r.on}"` : `role="menuitem"${r.on ? ' aria-current="true"' : ''}`;
      return `<button type="button" class="dd-row" data-act="${r.act}"${id} data-name="${esc(r.name)}" ${state}${hidden}>
          ${ticks ? `<span class="tick">${r.on ? ICON.check(12) : ''}</span>` : ''}<span class="label">${esc(r.name)}</span>${r.count != null ? `<span class="n">${r.count}</span>` : ''}</button>`;
    })
    .join('');
  return `<div class="dd${open ? ' open' : ''}${wide ? ' dd-wide' : ''}">
      <button type="button" class="dd-btn" data-act="dd" data-key="${key}" aria-expanded="${open}" aria-haspopup="true">${label} ${ICON.chevron}</button>
      ${
        open
          ? `<div class="dd-menu" role="menu">
              <input type="search" class="dd-filter" data-act="dd-filter" aria-label="Find a folder" placeholder="Find a folder" value="${esc(S.menuFilter)}">
              <div class="dd-list">${list}</div>
              <p class="dd-none"${rows.some((r) => !q || r.name.toLowerCase().includes(q)) ? ' hidden' : ''}>No folder by that name.</p>
            </div>`
          : ''
      }
    </div>`;
}

// The folder ticks for one photo: buttons, or a dropdown once there are many.
function folderPicker(p, style) {
  if (!useDropdown(S.custom)) return null;
  const n = p.customFolders.length;
  const label =
    style === 'grid'
      ? `<span>${n ? `In ${plural(n, 'folder', 'folders')}` : 'Add to folders'}</span>`
      : `<span>${n ? `${n} ticked` : 'Choose folders'}</span>`;
  return dropdown({
    key: `pick:${p.id}`,
    label,
    ticks: true,
    wide: style !== 'grid',
    rows: S.custom.map((f) => ({ act: 'toggle-folder', id: p.id, name: f, on: inFolder(p, f) })),
  });
}

function renderShelves() {
  $('shelves').hidden = Boolean(S.dl || S.welcome);
  if (S.dl || S.welcome) return;
  const filed = S.photos.filter((p) => p.customFolders.length).length;
  const unfiled = S.photos.length - filed;
  const pct = S.photos.length ? Math.round((filed / S.photos.length) * 100) : 0;
  const v = S.view;
  let html = `<div class="shelves-inner">
    <div class="shelves-head">
      <button type="button" class="toggle-bar" data-act="toggle-bar" aria-expanded="${S.barOpen}" aria-controls="shelf-body">
        ${ICON.chevron} ${S.barOpen ? 'Hide folders' : `Folders · showing ${esc(viewTitle())}`}
      </button>
      <span class="progress">${filed} of ${S.photos.length} in a custom folder
        <span class="progress-bar"><span id="progress-fill"></span></span></span>
    </div>`;
  if (S.barOpen) {
    html += `<div id="shelf-body" class="shelves-inner shelf-body">
      <div class="shelf" role="group" aria-label="Scanned folders">
        <span class="shelf-label">Scanned folders</span>
        ${chip('chip-source', 'view-all', 'All', S.photos.length, v.kind === 'all')}
        ${
          useDropdown(S.sources)
            ? dropdown({
                key: 'source',
                label: v.kind === 'source' ? `<span class="dd-current">${esc(v.name)}</span>` : `<span>Choose a folder</span> <span class="n">${S.sources.length}</span>`,
                rows: S.sources.map((f) => ({ act: 'view-source', name: f.name, count: f.count, on: v.kind === 'source' && v.name === f.name })),
              })
            : S.sources
                .map((f) => chip('chip-source', 'view-source', f.name, f.count, v.kind === 'source' && v.name === f.name, `data-name="${esc(f.name)}"`))
                .join('')
        }
        <button type="button" class="switch" role="switch" data-act="only-unfiled" aria-checked="${S.onlyUnfiled}">
          <span class="switch-track"></span> Only show photos not in a custom folder <span class="left">(${unfiled} left)</span>
        </button>
      </div>
      <div class="shelf" role="group" aria-label="Your custom folders">
        <span class="shelf-label">Your custom folders</span>
        ${
          useDropdown(S.custom)
            ? dropdown({
                key: 'custom',
                label: v.kind === 'folder' ? `<span class="dd-current">${esc(v.name)}</span>` : `<span>Choose a folder</span> <span class="n">${S.custom.length}</span>`,
                rows: S.custom.map((name) => ({
                  act: 'view-folder',
                  name,
                  count: S.photos.filter((p) => inFolder(p, name)).length,
                  on: v.kind === 'folder' && v.name === name,
                })),
              })
            : S.custom
                .map((name) =>
                  chip('chip-custom', 'view-folder', name, S.photos.filter((p) => inFolder(p, name)).length, v.kind === 'folder' && v.name === name, `data-name="${esc(name)}"`)
                )
                .join('')
        }
        ${
          S.custom.length < S.maxCustom
            ? `<form class="add-folder" data-form="add-folder">
                <input type="text" name="name" aria-label="New folder name" placeholder="New folder name" maxlength="40" value="${esc(S.folderDraft)}">
                <button type="submit">Add folder</button>
              </form>`
            : `<span class="hint">${S.maxCustom} folders is the limit. Delete one to add another.</span>`
        }
      </div>
    </div>`;
  }
  $('shelves').innerHTML = html + '</div>';
  // Set through the DOM because the page's security policy blocks style attributes.
  $('progress-fill').style.width = `${pct}%`;
}

function renderBanner() {
  const v = S.view;
  if (v.kind === 'source') {
    return `<section class="banner banner-original" aria-label="You are viewing a scanned folder">
      ${ICON.folder()}
      <div class="banner-text">
        <span class="kicker">${ICON.lock} Scanned folder · as we received them</span>
        <span class="name serif">${esc(v.name)}</span>
        <span class="sub">These photos stay here permanently. Copy them into your custom folders and add details as you go.</span>
      </div>
    </section>`;
  }
  if (v.kind === 'folder') {
    const n = S.photos.filter((p) => inFolder(p, v.name)).length;
    const actions = S.confirmDelete
      ? `<span class="q" role="alert">Delete “${esc(v.name)}” and its ${plural(n, 'copy', 'copies')}? The photos stay in your scanned folders.</span>
         <button type="button" class="btn-light" data-act="delete-folder">Yes, delete</button>
         <button type="button" class="btn-outline-light" data-act="cancel-delete">Cancel</button>`
      : `<button type="button" class="btn-outline-light" data-act="ask-delete">${ICON.trash} Delete this folder</button>`;
    return `<section class="banner banner-custom" aria-label="You are viewing one of your custom folders">
      ${ICON.folder()}
      <div class="banner-text">
        <span class="kicker">Custom folder · copies</span>
        <span class="name serif">${esc(v.name)}</span>
        <span class="sub">Removing a photo here only removes this copy. It stays in its scanned folder.</span>
      </div>
      <div class="banner-actions">${actions}</div>
    </section>`;
  }
  return '';
}

function summary(p) {
  const bits = [p.year, p.place, p.people.length === 1 ? p.people[0] : p.people.length ? `${p.people.length} people` : ''].filter(Boolean);
  return bits.length ? bits.join(' · ') : 'Tap to add details';
}

function renderGrid(list) {
  const removeFrom = S.view.kind === 'folder' ? S.view.name : null;
  return `<div class="photo-grid">${list
    .map(
      (p) => `<figure class="tile">
        <button type="button" class="tile-img" data-act="open" data-id="${p.id}" aria-label="Open ${esc(p.filename)}">
          <img src="${esc(thumbOf(p))}" alt="" loading="lazy" decoding="async" class="r${p.rotation}">
          ${p.back ? '<span class="badge badge-left">Front &amp; back</span>' : ''}
          ${p.enhance ? '<span class="badge">Restore</span>' : ''}
        </button>
        ${removeFrom ? `<button type="button" class="pill pill-remove" data-act="remove-here" data-id="${p.id}">${ICON.x} Remove from ${esc(removeFrom)}</button>` : ''}
        <figcaption>
          <div class="summary">${esc(summary(p))}</div>
          <div class="pills" role="group" aria-label="Copy ${esc(p.filename)} to a custom folder">
            ${
              folderPicker(p, 'grid') ??
              S.custom
                .map((f) => {
                  const on = inFolder(p, f);
                  return `<button type="button" class="pill" data-act="toggle-folder" data-id="${p.id}" data-name="${esc(f)}" aria-pressed="${on}">${on ? ICON.check(12) : ''}${esc(f)}</button>`;
                })
                .join('')
            }
          </div>
        </figcaption>
      </figure>`
    )
    .join('')}</div>`;
}

// The big photo. A photo with a back shows both sides next to each other;
// tapping one shows it on its own, tapping again goes back to both.
function renderStage(p) {
  const sides = [{ side: 'front', label: 'Front', src: screenOf(p), rot: p.rotation }];
  if (p.back) sides.push({ side: 'back', label: 'Back', src: p.back.screen, rot: p.back.rotation });
  const zoom = p.back && S.zoom?.id === p.id ? S.zoom.side : null;
  const shown = zoom ? sides.filter((x) => x.side === zoom) : sides;
  const alt = (x) => `${p.back ? `${x.label} of ` : ''}${p.caption || p.filename}`;
  const img = (x) => `<img src="${esc(x.src)}" alt="${esc(alt(x))}" class="r${x.rot}">`;
  const frame = shown
    .map((x) =>
      p.back
        ? `<button type="button" class="side" data-act="zoom-side" data-id="${p.id}" data-side="${x.side}" aria-label="${zoom ? 'Show both sides' : `Look closer at the ${x.label.toLowerCase()}`}">
            ${img(x)}<span class="side-label">${x.label}</span></button>`
        : `<div class="side">${img(x)}</div>`
    )
    .join('');
  const turn = (x) => `<span class="rotate-group">${p.back ? `<span class="rotate-label">${x.label}</span>` : ''}
      <button type="button" class="turn" data-act="rotate" data-id="${p.id}" data-side="${x.side}" data-dir="-90" aria-label="Turn the ${x.label.toLowerCase()} left">${ICON.rotL}<span>Turn left</span></button>
      <button type="button" class="turn" data-act="rotate" data-id="${p.id}" data-side="${x.side}" data-dir="90" aria-label="Turn the ${x.label.toLowerCase()} right"><span>Turn right</span>${ICON.rotR}</button>
    </span>`;
  // Which version is on screen, when the gallery has both.
  const tag = hasVersions()
    ? `<p class="version-tag${showsEnhanced(p) ? ' is-enhanced' : ''}">${
        inCopyView() && p.enhanced
          ? `${showsEnhanced(p) ? 'Enhanced' : 'Original'} copy`
          : showsEnhanced(p)
            ? 'Enhanced'
            : p.enhanced
              ? 'Original, as scanned'
              : 'Original · this photo has no enhanced version'
      }</p>`
    : '';
  const front = showsEnhanced(p) ? 'enhanced' : 'front';
  return `${tag}<div class="stage-frame${shown.length > 1 ? ' two' : ''}${zoom ? ' zoomed' : ''}">${frame}</div>
    <div class="rotate-bar">${shown.map(turn).join('')}
      <span class="dl-one">
        <a class="turn" href="${fileUrl(p, front)}" download>${ICON.download}<span>Download ${p.back ? 'front' : 'this photo'}</span></a>
        ${p.back ? `<a class="turn" href="${fileUrl(p, 'back')}" download>${ICON.download}<span>Download back</span></a>` : ''}
      </span>
      ${zoom ? `<button type="button" class="pill" data-act="zoom-side" data-id="${p.id}" data-side="${zoom}">Show both sides</button>` : ''}
    </div>`;
}

// The customer's name for a photo, or the scan's own file name.
const extOf = (f) => (/\.[^.]+$/.exec(f)?.[0] || '').toLowerCase();
const baseName = (f) => f.replace(/\.[^.]+$/, '');
const displayName = (p) => (p.name ? `${p.name}${extOf(p.filename)}` : p.filename);
const fileUrl = (p, side) => `/api/g/${encodeURIComponent(slug)}/photos/${p.id}/file${side && side !== 'front' ? `?side=${side}` : ''}`;

function renderViewer(list) {
  let i = list.findIndex((p) => p.id === S.openId);
  if (i < 0) i = 0;
  const p = list[i];
  S.openId = p.id;
  const enhancedCount = S.photos.filter((x) => x.enhance).length;
  const where = p.customFolders.length
    ? `Edits here apply to this photo in ${p.folder} and its copies in ${p.customFolders.join(', ')}.`
    : `Edits here apply to this photo in ${p.folder}, and any copies you make later.`;
  const removeFrom = S.view.kind === 'folder' ? S.view.name : null;

  return `<div class="viewer-nav">
      <span>${esc(displayName(p))} · Scanned folder: <strong>${esc(p.folder)}</strong></span>
      <span class="arrows">${i + 1} of ${list.length}
        <button type="button" class="round" data-act="prev" aria-label="Previous photo">${ICON.left}</button>
        <button type="button" class="round primary" data-act="next" aria-label="Next photo">${ICON.right}</button>
      </span>
    </div>
    <div class="viewer">
      <div class="stage">
        ${renderStage(p)}
      </div>
      <aside class="panel" data-photo="${p.id}">
        ${removeFrom ? `<button type="button" class="remove-here" data-act="remove-here" data-id="${p.id}">${ICON.x} Remove from ${esc(removeFrom)}</button>` : ''}
        <section>
          <h3>Copy to custom folders</h3>
          ${p.enhanced && !inCopyView() ? `<p class="note">Copies the <strong>${showsEnhanced(p) ? 'enhanced' : 'original'}</strong> version you're looking at.</p>` : ''}
          ${
            useDropdown(S.custom)
              ? `${folderPicker(p, 'viewer')}${
                  p.customFolders.length
                    ? `<div class="pills ticked">${p.customFolders
                        .map((f) => `<button type="button" class="pill" data-act="toggle-folder" data-id="${p.id}" data-name="${esc(f)}" aria-pressed="true" aria-label="Take out of ${esc(f)}">${ICON.check(12)}${esc(f)}${copyTag(p, f)} ${ICON.x}</button>`)
                        .join('')}</div>`
                    : ''
                }`
              : S.custom.length
              ? `<div class="boxes">${S.custom
                  .map((f) => {
                    const on = inFolder(p, f);
                    return `<button type="button" class="box" data-act="toggle-folder" data-id="${p.id}" data-name="${esc(f)}" aria-pressed="${on}">
                      <span class="tick">${on ? ICON.check(12) : ''}</span><span class="label">${esc(f)}${on && p.enhanced ? `<small class="copy-version">${copyVersion(p, f)}</small>` : ''}</span></button>`;
                  })
                  .join('')}</div>`
              : '<p class="note">Add a custom folder above to start sorting.</p>'
          }
        </section>
        <section>
          <h3>Photo details</h3>
          <p class="note">${esc(where)}</p>
          <div class="fields">
            <label class="field wide">File name
              <span class="name-input"><input type="text" data-field="name" maxlength="100" placeholder="${esc(baseName(p.filename))}" value="${esc(p.name)}"><span class="ext">${esc(extOf(p.filename))}</span></span>
            </label>
            <label class="field">Year<input type="text" data-field="year" maxlength="20" placeholder="1978 or 1970s" value="${esc(p.year)}"></label>
            <label class="field">Place<input type="text" data-field="place" maxlength="100" placeholder="The cottage" value="${esc(p.place)}"></label>
            <label class="field wide">Event<input type="text" data-field="event" maxlength="100" placeholder="Christmas morning, Dad's 40th…" value="${esc(p.event)}"></label>
            <div class="field wide">People
              <div class="people">
                ${S.people
                  .map((n) => {
                    const on = p.people.includes(n);
                    return `<button type="button" class="person" data-act="toggle-person" data-id="${p.id}" data-name="${esc(n)}" aria-pressed="${on}">${on ? ICON.check(14) : ICON.plus}${esc(n)}</button>`;
                  })
                  .join('')}
                <form class="new-person" data-form="add-person" data-id="${p.id}">
                  <input type="text" name="name" aria-label="Add a new person" placeholder="New person" maxlength="40">
                  <button type="submit">Add</button>
                </form>
              </div>
            </div>
            <label class="field wide">Caption<textarea data-field="caption" rows="3" maxlength="1000" placeholder="What's happening in this photo?">${esc(p.caption)}</textarea></label>
          </div>
        </section>
        <button type="button" class="enhance" data-act="enhance" data-id="${p.id}" aria-pressed="${p.enhance}">
          <span class="tick">${p.enhance ? ICON.check(18) : ''}</span>
          <span class="enhance-text">
            <span class="t serif">Restore this photo</span>
            <span class="d">Repair of tears, creases, stains, fading and missing pieces. We'll send you a quote before doing any work.</span>
            <span class="c">${plural(enhancedCount, 'photo', 'photos')} marked for restoration so far</span>
          </span>
        </button>
        ${p.enhance && p.enhanced && p.restoreVersion ? `<p class="note">Marked on the <strong>${p.restoreVersion}</strong> version. To change that, untick it, switch versions and tick it again.</p>` : ''}
        ${p.enhance ? `<label class="field restore-note">What needs restoring?<textarea data-field="restore_note" rows="3" maxlength="500" placeholder="The tear in the top corner, the faded colours, the stain on Grandma's dress…">${esc(p.restore_note)}</textarea></label>` : ''}
      </aside>
    </div>
    <nav class="filmstrip" aria-label="Photos in this view">
      ${list
        .map(
          (x) => `<button type="button" data-act="open" data-id="${x.id}" aria-label="Go to ${esc(x.filename)}${x.customFolders.length ? ' (in a custom folder)' : ''}" aria-current="${x.id === p.id}">
            <img src="${esc(thumbOf(x))}" alt="" loading="lazy" decoding="async" class="r${x.rotation}">
            ${x.customFolders.length ? `<span class="filed">${ICON.check(10)}</span>` : ''}
          </button>`
        )
        .join('')}
    </nav>`;
}

// ------------------------------------------------------------ download screen

function openDownload() {
  S.dl = {
    scanned: new Set(S.sources.map((f) => f.name)),
    custom: new Set(S.custom),
    raw: S.raw.files > 0,
    original: true,
    enhanced: hasVersions(),
    started: false,
    parts: null, // [{ number, files, bytes, started }] once a big download is split
    qs: '',
  };
}

// What the ticked choices add up to. Scanned folders come in the ticked
// versions; custom folders hold the enhanced version when there is one.
function downloadTotals() {
  const d = S.dl;
  let bytes = 0;
  let photos = 0;
  let missing = 0; // photos in ticked folders that only come as an original, which isn't ticked
  for (const name of d.scanned) {
    for (const p of S.photos.filter((x) => x.folder === name)) {
      if (d.original) {
        bytes += p.bytes || 0;
        photos++;
      }
      if (d.enhanced && p.enhanced) {
        bytes += p.enhanced.bytes || 0;
        photos++;
      }
      if (!d.original && !p.enhanced) missing++;
    }
  }
  for (const name of d.custom) {
    for (const p of S.photos.filter((x) => inFolder(x, name))) {
      bytes += (p.enhanced ? p.enhanced.bytes : p.bytes) || 0;
      photos++;
    }
  }
  if (d.raw) bytes += S.raw.bytes;
  return { bytes, photos, missing, any: photos > 0 || (d.raw && S.raw.files > 0) };
}

function renderDownload() {
  const d = S.dl;
  const sizeOf = (list, pick = (p) => p.bytes) => fmtBytes(list.reduce((t, p) => t + (pick(p) || 0), 0));
  const box = (kind, name, label, on, extra, wide = false) => `<button type="button" class="box${wide ? ' box-wide' : ''}" data-act="dl-toggle" data-kind="${kind}" ${name != null ? `data-name="${esc(name)}"` : ''} aria-pressed="${on}">
      <span class="tick">${on ? ICON.check(12) : ''}</span><span class="label">${esc(label)}</span><span class="size">${extra}</span></button>`;
  const scanned = S.sources
    .map((f) => {
      const list = S.photos.filter((p) => p.folder === f.name);
      return box('scanned', f.name, f.name, d.scanned.has(f.name), plural(list.length, 'photo', 'photos'));
    })
    .join('');
  const custom = S.custom
    .map((name) => {
      const list = S.photos.filter((p) => inFolder(p, name));
      return box('custom', name, name, d.custom.has(name), `${list.length} · ${sizeOf(list, (p) => (p.enhanced ? p.enhanced.bytes : p.bytes))}`);
    })
    .join('');
  const withEnhanced = S.photos.filter((p) => p.enhanced);
  const versions = hasVersions()
    ? `<fieldset><legend>Versions</legend><div class="boxes">
        ${box('enhanced', null, 'Enhanced', d.enhanced, `colour-corrected · ${plural(withEnhanced.length, 'photo', 'photos')} · ${sizeOf(withEnhanced, (p) => p.enhanced.bytes)}`, true)}
        ${box('original', null, 'Original', d.original, `as scanned · ${plural(S.photos.length, 'photo', 'photos')} · ${sizeOf(S.photos)}`, true)}
      </div></fieldset>`
    : '';
  const t = downloadTotals();
  return `<section class="download" aria-labelledby="dl-title">
      <h2 id="dl-title" class="serif">Download your photos</h2>
      <p class="lead">Choose what to include. It comes as a zip file, or as a few zip files of about 2 GB each for a big download. ${
        hasVersions() ? 'Each version comes in its own folder (Enhanced and Original). ' : ''
      }The year, place, event, people and caption you added are written into each photo, so other photo apps can show and search them.</p>
      ${versions}
      <fieldset><legend>${hasVersions() ? 'Scanned folders' : 'Photos, by scanned folder'}</legend><div class="boxes">${scanned}</div></fieldset>
      ${t.missing ? `<p class="note">${plural(t.missing, 'photo', 'photos')} in the folders you chose ${t.missing === 1 ? 'has' : 'have'} no enhanced version. Tick Original to include ${t.missing === 1 ? 'it' : 'them'}.</p>` : ''}
      ${custom ? `<fieldset><legend>Your custom folders</legend><div class="boxes">${custom}</div></fieldset>` : ''}
      ${
        S.raw.files
          ? `<fieldset><legend>Raw files</legend><div class="boxes">${box('raw', null, 'Raw files, straight from the scanner or camera', d.raw, `${plural(S.raw.files, 'file', 'files')} · ${fmtBytes(S.raw.bytes)}`, true)}</div></fieldset>`
          : ''
      }
      <div class="row">
        <button type="button" class="btn" data-act="dl-start" ${t.any ? '' : 'disabled'}>Download zip</button>
        <span class="total">${t.any ? `About ${fmtBytes(t.bytes)}` : 'Choose at least one folder'}</span>
      </div>
      ${d.parts ? renderParts(d) : ''}
      ${
        d.parts
          ? ''
          : d.started
          ? '<p class="started" role="status">Your download has started. Your browser shows its progress. A large download can take a while, so keep this window open until it finishes.</p>'
          : '<p class="note">Large downloads are best on a computer with a good internet connection.</p>'
      }
    </section>`;
}

// Big downloads come in parts of about 2 GB, one button each, so a dropped
// connection only costs one part and every zip opens on a Mac too.
function renderParts(d) {
  const all = d.parts.length;
  const buttons = d.parts
    .map(
      (p) => `<li><button type="button" class="btn ${p.started ? 'btn-outline' : ''}" data-act="dl-part" data-part="${p.number}">
          ${p.started ? ICON.check(12) : ICON.download}<span>${p.started ? 'Started: ' : ''}Part ${p.number} of ${all}</span></button>
          <span class="size">${plural(p.files, 'file', 'files')} · ${fmtBytes(p.bytes)}</span></li>`
    )
    .join('');
  return `<div class="parts" role="status">
      <p>This download is big, so it comes in <strong>${all} parts</strong>. Download them one at a time: when one finishes, start the next. If one stops partway, just press its button again. You won't have to start over.</p>
      <ol>${buttons}</ol>
      <p class="note">Each part opens to its own folder with the same layout inside. Together they hold everything you chose.</p>
    </div>`;
}

function clickDownload(href) {
  const a = document.createElement('a');
  a.href = href;
  a.download = '';
  document.body.append(a);
  a.click();
  a.remove();
}

function downloadPart(number) {
  const part = S.dl.parts.find((p) => p.number === number);
  part.started = true;
  clickDownload(`${api('/download')}?${S.dl.qs}&part=${number}`);
}

async function startDownload() {
  if (saver.pending()) {
    await saver.flush();
    if (saver.pending()) {
      showNotice("Some of your latest changes aren't saved yet, so they won't be in this download. Check your internet connection and try again.");
      return;
    }
  }
  const qs = new URLSearchParams();
  if (S.dl.raw) qs.append('raw', '1');
  qs.append('original', S.dl.original ? '1' : '0');
  qs.append('enhanced', S.dl.enhanced ? '1' : '0');
  for (const n of S.dl.scanned) qs.append('scanned', n);
  for (const n of S.dl.custom) qs.append('custom', n);
  S.dl.qs = qs.toString();
  let parts = [];
  try {
    const res = await fetch(`${api('/download/parts')}?${qs}`);
    if (res.ok) parts = (await res.json()).parts;
  } catch {
    // Offline or the server is busy: fall back to the single zip below.
  }
  if (parts.length > 1) {
    S.dl.parts = parts.map((p) => ({ ...p, started: false }));
    downloadPart(1);
  } else {
    clickDownload(`${api('/download')}?${qs}`);
    S.dl.started = true;
  }
  render();
}

// ------------------------------------------------------------ welcome screen
// Shown the first time someone opens the gallery on a device (remembered per
// gallery), again from the ? button, and again everywhere when Jason presses
// "Show welcome again" on the admin page (that raises welcomeVersion).

const welcomeKey = `fpg-welcomed:${slug}`;
const welcomeVersion = () => S.order?.welcomeVersion || 1;
function welcomeSeen() {
  try {
    return Number(localStorage.getItem(welcomeKey) || 0) >= welcomeVersion();
  } catch {
    return false;
  }
}
function closeWelcome() {
  S.welcome = false;
  try {
    localStorage.setItem(welcomeKey, String(welcomeVersion()));
  } catch {
    // Private browsing: they'll just see it again next time.
  }
}

const WELCOME_ICON = {
  look: `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-8 8"/></svg>`,
  sort: `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 11v5M9.5 13.5h5"/></svg>`,
  save: `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"/></svg>`,
};

// A fan of real prints from this order, spread evenly from first scan to last.
const COLLAGE_MAX = 7;
function renderCollage() {
  const all = S.photos;
  if (!all.length) return '';
  const count = Math.min(COLLAGE_MAX, all.length);
  const picks = [];
  for (let i = 0; i < count; i++) picks.push(all[Math.floor(((i + 0.5) * all.length) / count)]);
  return `<div class="collage n${count}" aria-hidden="true">${picks
    .map(
      (p) => `<span class="print"><span class="print-img"><img src="${esc(thumbOf(p))}" alt="" decoding="async" class="r${p.rotation}"></span></span>`,
    )
    .join('')}</div>`;
}

function renderWelcome() {
  const n = S.photos.length;
  const backs = S.photos.filter((p) => p.back).length;
  return `<section class="welcome" aria-labelledby="welcome-title">
      ${renderCollage()}
      <div class="welcome-thanks">
        <p class="eyebrow">Welcome to your photo gallery</p>
        <h2 id="welcome-title" class="serif">Thank you for trusting us with your memories</h2>
        <p class="lead">All ${plural(n, 'photo has', 'photos have')} been carefully scanned${hasVersions() ? ' and enhanced' : ''} here in Ottawa. It's been a joy bringing them back to life, and we hope you enjoy reliving every one.</p>
        <p class="signoff">Jason, Family Preserves</p>
      </div>
      <p class="welcome-intro">Here's what you can do in your gallery.</p>
      <ol class="welcome-steps">
        <li>
          <span class="icon">${WELCOME_ICON.look}</span>
          <div><h3>Look through your photos</h3>
          <p>They're in the same albums and boxes you gave us${backs ? ', and photos with something on the back show both sides' : ''}. You can turn any photo the right way up.${hasVersions() ? ' Switch between <strong>Enhanced</strong> and <strong>Original</strong> above the photos to compare.' : ''}</p></div>
        </li>
        <li>
          <span class="icon">${WELCOME_ICON.sort}</span>
          <div><h3>Organize them your way <span class="optional">optional</span></h3>
          <p>Make as many custom folders as you like, such as “Christmas” or “Grandma's house”, and copy photos into them. Add the year, place, event and who's in each photo so they're easy to find later. Everything saves as you go.</p>
          <p>See one that's torn, stained or faded? Tick <strong>Restore this photo</strong> and we'll send you a quote.</p></div>
        </li>
        <li>
          <span class="icon">${WELCOME_ICON.save}</span>
          <div><h3>Download them</h3>
          <p>Get everything in one zip file: ${hasVersions() ? 'the enhanced and original photos' : 'your photos'}, your custom folders${S.raw.files ? ' and the raw files' : ''}. The details you add are saved inside each photo, so other photo apps can show and search them.</p></div>
        </li>
      </ol>
      <div class="welcome-actions">
        <button type="button" class="btn" data-act="welcome-start">Start organizing</button>
        <button type="button" class="btn btn-outline" data-act="welcome-download">Skip to download</button>
      </div>
      <p class="note">You can come back and organize any time. To see this again, tap the ? at the top.</p>
    </section>`;
}

function renderMain() {
  if (S.welcome) {
    // The welcome screen is static; re-rendering it would replay the collage animation.
    if (!$('main').querySelector('.welcome')) $('main').innerHTML = renderWelcome();
    return;
  }
  if (S.dl) {
    $('main').innerHTML = renderDownload();
    return;
  }
  const list = visiblePhotos();
  const empty =
    S.onlyUnfiled && S.view.kind !== 'folder'
      ? 'Every photo here has a copy in one of your custom folders. Nice work!'
      : S.view.kind === 'folder'
        ? 'No photos in this folder yet. Tick it beside a photo to add one.'
        : 'No photos here yet.';
  $('main').innerHTML = `${renderBanner()}
    <div class="toolbar">
      <h2>${esc(viewTitle())} · ${list.length}</h2>
      <div class="toolbar-right">
        ${
          hasVersions() && !inCopyView()
            ? `<div class="segmented versions" role="group" aria-label="Which version to show">
          <button type="button" data-act="version-enhanced" aria-pressed="${S.version === 'enhanced'}">Enhanced</button>
          <button type="button" data-act="version-original" aria-pressed="${S.version === 'original'}">Original</button>
        </div>`
            : ''
        }
        <div class="segmented" role="group" aria-label="View">
          <button type="button" data-act="mode-photo" aria-pressed="${S.mode === 'photo'}">One at a time</button>
          <button type="button" data-act="mode-grid" aria-pressed="${S.mode === 'grid'}">Grid</button>
        </div>
        <label class="sort">Sort by
          <select data-act="sort">
            <option value="scan"${S.sort === 'scan' ? ' selected' : ''}>Scan order</option>
            <option value="old"${S.sort === 'old' ? ' selected' : ''}>Year, oldest first</option>
            <option value="new"${S.sort === 'new' ? ' selected' : ''}>Year, newest first</option>
            <option value="place"${S.sort === 'place' ? ' selected' : ''}>Place, A to Z</option>
          </select>
        </label>
      </div>
    </div>
    ${list.length === 0 ? `<p class="empty">${empty}</p>` : S.mode === 'photo' ? renderViewer(list) : renderGrid(list)}`;
}

// Which control has focus, as a selector that finds its twin after a re-render.
function focusKey() {
  const el = document.activeElement;
  if (!el || el === document.body) return null;
  const d = el.dataset || {};
  if (d.field) return `[data-field="${d.field}"]`;
  if (!d.act) return null;
  let sel = `[data-act="${d.act}"]`;
  if (d.id) sel += `[data-id="${d.id}"]`;
  if (d.name) sel += `[data-name="${CSS.escape(d.name)}"]`;
  if (d.side) sel += `[data-side="${d.side}"]`;
  if (d.dir) sel += `[data-dir="${d.dir}"]`;
  if (d.key) sel += `[data-key="${d.key}"]`;
  return sel;
}

let lastOpenId = null;

// Re-draws the screen without moving the page: the filmstrip keeps its
// sideways scroll, focus stays on the same control, and only a change of
// photo slides the filmstrip (never the page) to the current thumbnail.
function render() {
  renderDownloadButton();
  const strip = document.querySelector('.filmstrip');
  const stripLeft = strip ? strip.scrollLeft : 0;
  const key = focusKey();
  renderShelves();
  renderMain();
  renderSaveStatus();
  const newStrip = document.querySelector('.filmstrip');
  if (newStrip) {
    newStrip.scrollLeft = stripLeft;
    const current = newStrip.querySelector('[aria-current="true"]');
    if (current && S.openId !== lastOpenId) {
      newStrip.scrollLeft = current.offsetLeft - (newStrip.clientWidth - current.offsetWidth) / 2;
    }
  }
  lastOpenId = S.mode === 'photo' ? S.openId : null;
  if (key) document.querySelector(key)?.focus({ preventScroll: true });
}

// ------------------------------------------------------------------ events

document.addEventListener('click', (e) => {
  // A click anywhere outside an open dropdown closes it.
  if (S.menu && !e.target.closest('.dd')) {
    S.menu = null;
    if (!e.target.closest('[data-act]')) return render();
  }
  const t = e.target.closest('[data-act]');
  if (!t || t.tagName === 'SELECT' || t.tagName === 'INPUT') return;
  const photo = t.dataset.id ? byId.get(Number(t.dataset.id)) : null;
  const name = t.dataset.name;
  const go = (view) => {
    S.view = view;
    S.openId = null;
    S.confirmDelete = false;
    S.menu = null;
  };
  switch (t.dataset.act) {
    case 'dd':
      S.menu = S.menu === t.dataset.key ? null : t.dataset.key;
      S.menuFilter = '';
      render();
      if (S.menu && !matchMedia('(pointer: coarse)').matches) document.querySelector('.dd.open .dd-filter')?.focus({ preventScroll: true });
      return;
    case 'toggle-bar': S.barOpen = !S.barOpen; break;
    case 'view-all': go({ kind: 'all' }); break;
    case 'view-source': go({ kind: 'source', name }); break;
    case 'view-folder': go({ kind: 'folder', name }); break;
    case 'only-unfiled': S.onlyUnfiled = !S.onlyUnfiled; S.openId = null; break;
    case 'mode-photo': S.mode = 'photo'; break;
    case 'mode-grid': S.mode = 'grid'; break;
    case 'version-enhanced': setVersion('enhanced'); break;
    case 'version-original': setVersion('original'); break;
    case 'open':
      // From the grid, jump up to the big photo. From the filmstrip, stay put.
      if (S.mode === 'grid') window.scrollTo({ top: $('main').offsetTop - 80 });
      S.openId = photo.id;
      S.mode = 'photo';
      break;
    case 'prev': case 'next': move(t.dataset.act === 'next' ? 1 : -1); return;
    case 'toggle-folder': toggleFolder(photo, name); break;
    case 'remove-here': if (S.mode === 'photo') stepFrom(photo, 1); toggleFolder(photo, S.view.name); break;
    case 'toggle-person': togglePerson(photo, name); break;
    case 'enhance': toggleEnhance(photo); break;
    case 'zoom-side': S.zoom = S.zoom?.id === photo.id ? null : { id: photo.id, side: t.dataset.side }; break;
    case 'rotate': rotate(photo, t.dataset.side, Number(t.dataset.dir)); break;
    case 'dl-toggle': {
      const k = t.dataset.kind;
      if (k === 'raw' || k === 'original' || k === 'enhanced') S.dl[k] = !S.dl[k];
      else {
        const set = k === 'scanned' ? S.dl.scanned : S.dl.custom;
        if (set.has(name)) set.delete(name);
        else set.add(name);
      }
      S.dl.parts = null; // the parts no longer match what's ticked
      S.dl.started = false;
      break;
    }
    case 'dl-start': startDownload(); return;
    case 'dl-part': downloadPart(Number(t.dataset.part)); break;
    case 'welcome-start': closeWelcome(); window.scrollTo({ top: 0 }); break;
    case 'welcome-download': closeWelcome(); openDownload(); window.scrollTo({ top: 0 }); break;
    case 'show-welcome': setHelp(false); S.dl = null; S.welcome = true; window.scrollTo({ top: 0 }); break;
    case 'ask-delete': S.confirmDelete = true; break;
    case 'cancel-delete': S.confirmDelete = false; break;
    case 'delete-folder': deleteFolder(S.view.name); break;
    default: return;
  }
  render();
});

function move(dir) {
  const list = visiblePhotos();
  if (!list.length) return;
  let i = list.findIndex((p) => p.id === S.openId);
  if (i < 0) i = 0;
  S.openId = list[(i + dir + list.length) % list.length].id;
  S.menu = null;
  render();
}

document.addEventListener('change', (e) => {
  if (e.target.matches('select[data-act="sort"]')) {
    S.sort = e.target.value;
    S.openId = null;
    render();
  }
});

// Typing in a detail box saves quietly without redrawing the screen.
document.addEventListener('input', (e) => {
  const field = e.target.dataset.field;
  if (field) {
    const photo = byId.get(Number(e.target.closest('[data-photo]').dataset.photo));
    setField(photo, field, e.target.value);
  } else if (e.target.closest('[data-form="add-folder"]')) {
    S.folderDraft = e.target.value;
  } else if (e.target.matches('.dd-filter')) {
    // Filter the open list in place, so typing never loses its place.
    S.menuFilter = e.target.value;
    const q = S.menuFilter.trim().toLowerCase();
    const menu = e.target.closest('.dd-menu');
    let any = false;
    for (const row of menu.querySelectorAll('.dd-row')) {
      row.hidden = Boolean(q) && !row.dataset.name.toLowerCase().includes(q);
      any ||= !row.hidden;
    }
    menu.querySelector('.dd-none').hidden = any;
  }
});

// Leaving a detail box redraws so summaries and sorting pick up the change.
document.addEventListener('focusout', (e) => {
  if (e.target.dataset.field && !e.relatedTarget?.closest('[data-photo]')) renderShelves();
});

document.addEventListener('submit', (e) => {
  const form = e.target.closest('[data-form]');
  if (!form) return;
  e.preventDefault();
  const value = form.elements.name.value;
  if (form.dataset.form === 'add-folder') addFolder(value);
  if (form.dataset.form === 'add-person') addPerson(byId.get(Number(form.dataset.id)), value);
  render();
  const again = document.querySelector(`[data-form="${form.dataset.form}"] input`);
  if (again) again.focus({ preventScroll: true });
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && S.menu) {
    const key = S.menu;
    S.menu = null;
    render();
    document.querySelector(`[data-act="dd"][data-key="${key}"]`)?.focus({ preventScroll: true });
    return;
  }
  // Ctrl+Z / Cmd+Z undoes the last edit, except while typing in a box
  // (there the browser's own undo is more useful).
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z' && !e.target.closest('input, textarea')) {
    e.preventDefault();
    undo();
    return;
  }
  if (S.mode !== 'photo' || e.altKey || e.ctrlKey || e.metaKey) return;
  if (e.target.closest('input, textarea, select')) return;
  if (e.key === 'ArrowRight') move(1);
  if (e.key === 'ArrowLeft') move(-1);
});

// Help popup
function setHelp(open) {
  $('help-pop').hidden = !open;
  $('help-btn').setAttribute('aria-expanded', String(open));
}
$('help-btn').addEventListener('click', () => setHelp($('help-pop').hidden));
$('undo').addEventListener('click', undo);
$('download-btn').addEventListener('click', () => {
  if (S.dl) S.dl = null;
  else openDownload();
  window.scrollTo({ top: 0 });
  render();
});

function renderDownloadButton() {
  const btn = $('download-btn');
  btn.hidden = !S.photos.length || S.welcome;
  btn.setAttribute('aria-expanded', String(Boolean(S.dl)));
  btn.querySelector('span').textContent = S.dl ? 'Back to photos' : 'Download';
}
$('help-close').addEventListener('click', () => setHelp(false));
document.addEventListener('keydown', (e) => e.key === 'Escape' && setHelp(false));

$('signout').addEventListener('click', async () => {
  if (saver.pending()) await saver.flush();
  await fetch(api('/sign-out'), { method: 'POST' });
  location.reload();
});

// ------------------------------------------------------------------- start

let firstLoad = true;
let firstRender = true;

async function load({ keepPlace = false } = {}) {
  const res = await fetch(api('/gallery'));
  if (res.status === 401) return location.reload();
  if (!res.ok) {
    $('main').innerHTML = '<p class="status">We couldn\'t load your photos. Please refresh the page to try again.</p>';
    return;
  }
  const data = await res.json();
  S.order = data.order;
  S.sources = data.folders;
  S.custom = data.customFolders;
  S.people = data.people;
  S.maxCustom = data.maxCustomFolders;
  S.photos = data.photos;
  S.raw = data.raw || { files: 0, bytes: 0 };
  S.enhanced = data.enhanced || { files: 0, bytes: 0 };
  S.version = savedVersion();
  byId.clear();
  for (const p of S.photos) byId.set(p.id, p);
  // Changes not yet on the server (from this visit, or kept on this device
  // from an earlier one) go back on screen and are sent.
  if (firstLoad) {
    firstLoad = false;
    saver.queue = device.read();
  }
  for (const { change } of [...saver.inflight, ...saver.queue]) applyLocal(change);
  if (saver.queue.length) saver.later(0);
  if (!keepPlace) S.openId = null;
  if (S.view.kind === 'folder' && !S.custom.includes(S.view.name)) S.view = { kind: 'all' };
  document.title = `${S.order.title} · Family Preserves`;
  $('eyebrow').textContent = `Order ${S.order.code} · ${plural(S.photos.length, 'photo', 'photos')}`;
  $('title').textContent = S.order.title;
  if (firstRender) {
    firstRender = false;
    S.welcome = !welcomeSeen();
  }
  if (!S.photos.length) {
    $('main').innerHTML = '<p class="empty">Your photos are on their way. Please check back soon.</p>';
    renderSaveStatus();
    return;
  }
  render();
}

load();
