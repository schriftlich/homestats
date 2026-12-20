import './style.css';
import { api, ApiError } from './api.js';
import { createEditor } from './editor.js';
import * as fm from './frontmatter.js';
import { ancestors, encodePath, isExternal, relHref, resolveHref, titleOf } from './paths.js';

const $ = (sel) => document.querySelector(sel);
const el = (tag, attrs = {}, ...children) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, '');
    else if (v !== false && v != null) e.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) if (c != null) e.append(c.nodeType ? c : document.createTextNode(c));
  return e;
};

const state = {
  tree: [],
  page: null, // {path, mtime, saved}
  editor: null,
  dirty: false,
  saving: null,
  saveTimer: null,
  expanded: new Set(JSON.parse(localStorage.getItem('notizen.expanded') || '[]')),
  info: null,
};

// --- Meldungen ------------------------------------------------------------------

function setStatus(text, kind = '') {
  const s = $('#status');
  s.textContent = text;
  s.className = kind;
}

function toast(text) {
  const t = el('div', { class: 'toast' }, text);
  document.body.append(t);
  setTimeout(() => t.remove(), 3500);
}

function fail(e) {
  console.error(e);
  toast(e instanceof ApiError ? e.message : 'Etwas ist schiefgegangen.');
}

// --- Routing ------------------------------------------------------------------

function route() {
  const h = decodeURIComponent(location.hash.slice(1));
  if (h.startsWith('/p/')) return { view: 'page', path: h.slice(3) };
  if (h === '/aufgaben') return { view: 'tasks' };
  return { view: 'home' };
}

const go = (path) => {
  location.hash = '/p/' + encodePath(path);
};

async function onRoute() {
  await flushSave();
  const r = route();
  closeSidebar();
  if (r.view === 'page') await openPage(r.path);
  else if (r.view === 'tasks') await showTasks();
  else showHome();
  renderTree();
}

// --- Seitenbaum ---------------------------------------------------------------

function saveExpanded() {
  localStorage.setItem('notizen.expanded', JSON.stringify([...state.expanded]));
}

async function loadTree() {
  try {
    state.tree = (await api.tree()).tree;
  } catch (e) {
    if (!(e instanceof ApiError && e.data.ort)) fail(e);
    state.tree = [];
  }
  renderTree();
}

let dragPath = null;

function renderTree() {
  const current = state.page?.path;
  const nav = $('#tree');
  nav.replaceChildren(renderNodes(state.tree, 0, current));
  if (!state.tree.length) nav.append(el('p', { class: 'leer' }, 'Noch keine Seiten.'));
}

function renderNodes(nodes, depth, current) {
  const ul = el('ul', { role: depth ? 'group' : 'tree', style: `--tiefe:${depth}` });
  for (const n of nodes) {
    const key = n.dir || n.page;
    const open = state.expanded.has(n.dir);
    const hasKids = n.children.length > 0;
    const row = el('div', {
      class: 'row' + (n.page && n.page === current ? ' aktiv' : '') + (n.page ? '' : ' ordner'),
      style: `--tiefe:${depth}`,
      draggable: n.page ? 'true' : 'false',
      title: key,
    });
    const chevron = el('button', {
      class: 'chev' + (open ? ' offen' : '') + (hasKids ? '' : ' leer'),
      type: 'button',
      'aria-label': open ? 'Zuklappen' : 'Aufklappen',
      onclick: (e) => {
        e.stopPropagation();
        toggle(n.dir);
      },
    }, '›');
    const label = el('span', { class: 'label' }, n.title);
    const add = el('button', {
      class: 'mini', type: 'button', title: 'Unterseite anlegen',
      onclick: (e) => {
        e.stopPropagation();
        newPage(n.page || n.dir);
      },
    }, '+');
    const more = n.page
      ? el('button', {
          class: 'mini', type: 'button', title: 'Mehr',
          onclick: (e) => {
            e.stopPropagation();
            pageMenu(n.page, e.currentTarget);
          },
        }, '⋯')
      : null;
    row.append(chevron, label, add, more || '');
    row.addEventListener('click', () => {
      if (n.page) go(n.page);
      else toggle(n.dir);
    });
    // Ziehen & Ablegen zum Verschieben
    row.addEventListener('dragstart', (e) => {
      dragPath = n.page;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', n.page);
    });
    row.addEventListener('dragover', (e) => {
      if (!dragPath || dragPath === n.page) return;
      e.preventDefault();
      row.classList.add('ziel');
    });
    row.addEventListener('dragleave', () => row.classList.remove('ziel'));
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      row.classList.remove('ziel');
      if (dragPath) movePage(dragPath, n.page || n.dir);
      dragPath = null;
    });
    const li = el('li', { role: 'treeitem', 'aria-expanded': hasKids ? String(open) : false }, row);
    if (hasKids && open) li.append(renderNodes(n.children, depth + 1, current));
    ul.append(li);
  }
  return ul;
}

function toggle(dir) {
  if (!dir) return;
  if (state.expanded.has(dir)) state.expanded.delete(dir);
  else state.expanded.add(dir);
  saveExpanded();
  renderTree();
}

const rootDrop = $('#root-drop');
rootDrop.addEventListener('dragover', (e) => {
  if (!dragPath) return;
  e.preventDefault();
  rootDrop.classList.add('ziel');
});
rootDrop.addEventListener('dragleave', () => rootDrop.classList.remove('ziel'));
rootDrop.addEventListener('drop', (e) => {
  e.preventDefault();
  rootDrop.classList.remove('ziel');
  if (dragPath) movePage(dragPath, '');
  dragPath = null;
});

// --- Seite öffnen und speichern -------------------------------------------------

async function openPage(path, { keepScroll = false } = {}) {
  let page;
  try {
    page = await api.page(path);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) {
      showHome('Diese Seite gibt es nicht (mehr).');
      state.page = null;
      return;
    }
    throw e;
  }
  const scroll = keepScroll ? $('#main').scrollTop : 0;
  if (state.page?.path !== page.path) {
    // Beim Öffnen einer anderen Seite die Ordner darüber einmal aufklappen
    for (const a of ancestors(page.path)) state.expanded.add(a);
    saveExpanded();
  }
  const parts = fm.split(page.content);
  state.page = {
    path: page.path, mtime: page.mtime, saved: page.content,
    head: parts.raw, // Eigenschaften (YAML) unverändert übernehmen
    body: parts.body, // Originaltext, solange im Editor nichts geändert wurde
    lead: parts.body.match(/^\s*/)[0],
    bodyEdited: false,
  };
  state.dirty = false;
  $('#view').hidden = true;
  $('#page').hidden = false;
  $('#page-menu-btn').hidden = false;
  $('#title').value = page.title;
  document.title = page.title + ' – Notizen';
  renderCrumbs(page.path);
  renderBacklinks(page.backlinks);
  renderProps();
  await mountEditor(parts.body);
  $('#main').scrollTop = scroll;
  setStatus('');
}

async function mountEditor(content) {
  if (state.editor) {
    const old = state.editor;
    state.editor = null;
    await old.destroy();
  }
  const host = $('#editor');
  host.replaceChildren();
  state.editor = await createEditor(host, content, {
    onChange: () => {
      if (state.page) state.page.bodyEdited = true;
      state.dirty = true;
      setStatus('Ungespeichert', 'leise');
      clearTimeout(state.saveTimer);
      state.saveTimer = setTimeout(() => save().catch(fail), 800);
    },
    onUpload: async (file) => {
      const { href } = await api.upload(state.page.path, file);
      return href;
    },
    imageUrl: (src) => {
      const p = state.page && resolveHref(state.page.path, src);
      return p ? 'files/' + encodePath(p) : src;
    },
    pickLink: () => pickPageLink(),
    newSubpage: () => subpageLink(),
  });
}

function renderCrumbs(path) {
  const nav = $('#crumbs');
  nav.replaceChildren();
  const parts = path.split('/');
  parts.forEach((part, i) => {
    const isLast = i === parts.length - 1;
    const p = parts.slice(0, i + 1).join('/');
    const label = isLast ? titleOf(part) : part;
    if (i) nav.append(el('span', { class: 'sep' }, '/'));
    if (isLast) nav.append(el('span', { class: 'aktuell' }, label));
    else nav.append(el('a', { href: '#/p/' + encodePath(p + '.md') }, label));
  });
}

function renderBacklinks(list) {
  const s = $('#backlinks');
  s.hidden = !list.length;
  s.replaceChildren(
    el('h3', {}, 'Verlinkt von'),
    el('ul', {}, list.map((b) => el('li', {}, el('a', { href: '#/p/' + encodePath(b.path) }, b.title),
      el('span', { class: 'leise' }, ' ' + b.path)))),
  );
}

async function save() {
  clearTimeout(state.saveTimer);
  if (!state.page || !state.editor || !state.dirty) return;
  if (state.saving) {
    await state.saving;
    return save();
  }
  const page = state.page;
  let body = page.body;
  if (page.bodyEdited) {
    body = state.editor.getMarkdown();
    if (page.lead && !/^\s/.test(body)) body = page.lead + body;
  }
  const content = page.head + body;
  state.dirty = false;
  if (content === page.saved) {
    setStatus('');
    return;
  }
  setStatus('Speichert …', 'leise');
  state.saving = (async () => {
    try {
      const { mtime } = await api.save(page.path, content, page.mtime);
      page.mtime = mtime;
      page.saved = content;
      setStatus('Gespeichert', 'leise');
    } catch (e) {
      state.dirty = true;
      if (e instanceof ApiError && e.status === 409) {
        setStatus('Konflikt', 'fehler');
        await resolveConflict(page, content, e.data);
      } else {
        setStatus('Nicht gespeichert', 'fehler');
        throw e;
      }
    } finally {
      state.saving = null;
    }
  })();
  return state.saving;
}

async function flushSave() {
  try {
    await save();
  } catch (e) {
    fail(e);
  }
}

async function resolveConflict(page, mine, theirs) {
  const choice = await dialog({
    title: 'Seite wurde woanders geändert',
    body: el('p', {}, 'Während du geschrieben hast, wurde die Datei außerhalb der App geändert (z. B. über die Dateien-App, eine KI oder ein anderes Gerät).'),
    buttons: [
      { label: 'Andere Version laden', value: 'theirs' },
      { label: 'Meine Version behalten', value: 'mine', primary: true },
    ],
  });
  if (choice === 'mine') {
    const { mtime } = await api.save(page.path, mine, theirs.mtime);
    page.mtime = mtime;
    page.saved = mine;
    state.dirty = false;
    setStatus('Gespeichert', 'leise');
  } else {
    state.dirty = false;
    await openPage(page.path, { keepScroll: true });
  }
}

// Bei Rückkehr ins Fenster auf Änderungen von außen prüfen
async function checkExternal() {
  if (document.hidden) return;
  loadTree();
  if (!state.page || state.dirty || state.saving) return;
  try {
    const { mtime } = await api.meta(state.page.path);
    if (mtime !== state.page.mtime && !state.dirty) await openPage(state.page.path, { keepScroll: true });
  } catch {
    /* z. B. gelöscht: beim nächsten Klick sichtbar */
  }
}
document.addEventListener('visibilitychange', checkExternal);
window.addEventListener('focus', checkExternal);
window.addEventListener('beforeunload', (e) => {
  if (state.dirty || state.saving) {
    save();
    e.preventDefault();
  }
});

// Klick auf Links im Editor
$('#editor').addEventListener('click', (e) => {
  const a = e.target.closest('a[href]');
  if (!a || !state.page) return;
  const href = a.getAttribute('href');
  if (isExternal(href)) {
    if (e.ctrlKey || e.metaKey) window.open(href, '_blank', 'noopener');
    return;
  }
  const target = resolveHref(state.page.path, href);
  if (!target) return;
  e.preventDefault();
  if (target.endsWith('.md')) go(target);
  else window.open('files/' + encodePath(target), '_blank', 'noopener');
});

// Titel = Dateiname
$('#title').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    state.editor?.focus();
  }
});
$('#title').addEventListener('change', async () => {
  if (!state.page) return;
  const title = $('#title').value.trim();
  if (!title || title === titleOf(state.page.path)) {
    $('#title').value = titleOf(state.page.path);
    return;
  }
  await flushSave();
  try {
    const { path } = await api.rename(state.page.path, title);
    await afterMove(state.page.path, path);
  } catch (e) {
    $('#title').value = titleOf(state.page.path);
    fail(e);
  }
});

async function afterMove(oldPath, newPath) {
  for (const d of [...state.expanded]) {
    const oldDir = oldPath.slice(0, -3);
    if (d === oldDir || d.startsWith(oldDir + '/')) {
      state.expanded.delete(d);
      state.expanded.add(newPath.slice(0, -3) + d.slice(oldDir.length));
    }
  }
  saveExpanded();
  await loadTree();
  const cur = state.page?.path;
  if (cur && (cur === oldPath || cur.startsWith(oldPath.slice(0, -3) + '/'))) {
    const moved = newPath.slice(0, -3) + cur.slice(oldPath.length - 3);
    const target = cur === oldPath ? newPath : moved;
    if (route().path !== target) history.replaceState(null, '', '#/p/' + encodePath(target));
    await openPage(target, { keepScroll: true });
  } else if (state.page) {
    // Links in der offenen Seite könnten angepasst worden sein
    await checkExternal();
  }
  renderTree();
}

// --- Anlegen, Verschieben, Löschen -----------------------------------------------

async function newPage(parent = '') {
  await flushSave();
  try {
    const { path } = await api.create('Neue Seite', parent);
    if (parent) state.expanded.add(parent.endsWith('.md') ? parent.slice(0, -3) : parent);
    await loadTree();
    go(path);
    setTimeout(() => {
      $('#title').focus();
      $('#title').select();
    }, 150);
  } catch (e) {
    fail(e);
  }
}

async function movePage(path, parent) {
  if (!path) return;
  await flushSave();
  try {
    const { path: np } = await api.move(path, parent);
    if (parent) state.expanded.add(parent.endsWith('.md') ? parent.slice(0, -3) : parent);
    if (np !== path) await afterMove(path, np);
  } catch (e) {
    fail(e);
  }
}

async function deletePage(path) {
  const ok = await dialog({
    title: `„${titleOf(path)}“ löschen?`,
    body: el('p', {}, 'Die Seite und ihre Unterseiten kommen in den Papierkorb-Ordner „.papierkorb“ im Notizen-Ordner und lassen sich über die Dateien-App zurückholen.'),
    buttons: [{ label: 'Abbrechen', value: false }, { label: 'Löschen', value: true, danger: true }],
  });
  if (!ok) return;
  try {
    state.dirty = false;
    clearTimeout(state.saveTimer);
    await api.remove(path);
    await loadTree();
    if (state.page && (state.page.path === path || state.page.path.startsWith(path.slice(0, -3) + '/'))) {
      state.page = null;
      location.hash = '';
    }
  } catch (e) {
    fail(e);
  }
}

// --- Eigenschaften (YAML-Frontmatter) --------------------------------------------------

function scheduleSave() {
  state.dirty = true;
  setStatus('Ungespeichert', 'leise');
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(() => save().catch(fail), 800);
}

function renderProps(editing = false) {
  const box = $('#props');
  const page = state.page;
  const yaml = page ? fm.split(page.head).yaml : null;
  box.hidden = !page || (yaml === null && !editing);
  if (box.hidden) return box.replaceChildren();
  if (editing) {
    const ta = el('textarea', { spellcheck: 'false', rows: Math.max(3, (yaml || '').split('\n').length + 1) });
    ta.value = yaml || '';
    ta.addEventListener('input', () => {
      page.head = fm.build(ta.value);
      scheduleSave();
    });
    box.replaceChildren(
      ta,
      el('div', { class: 'props-fuss' },
        el('small', { class: 'leise' }, 'YAML, eine Eigenschaft pro Zeile, z. B. „status: offen“'),
        el('button', { type: 'button', onclick: () => renderProps(false) }, 'Fertig')),
    );
    ta.focus();
    return;
  }
  const props = fm.parse(yaml);
  box.replaceChildren(
    el('dl', {}, props.map((p) => [
      el('dt', {}, p.key),
      el('dd', {}, p.values.length ? p.values.map((v) => el('span', { class: 'wert' }, v)) : el('span', { class: 'leer' }, '–')),
    ])),
    el('button', { type: 'button', class: 'props-edit', title: 'Eigenschaften bearbeiten', onclick: () => renderProps(true) }, 'Bearbeiten'),
  );
}

function pageMenu(path, anchor) {
  showMenu(anchor, [
    ...(state.page?.path === path && !state.page.head
      ? [{ label: 'Eigenschaften hinzufügen', run: () => renderProps(true) }]
      : []),
    { label: 'Unterseite anlegen', run: () => newPage(path) },
    { label: 'Umbenennen', run: async () => {
        if (state.page?.path !== path) go(path);
        setTimeout(() => { $('#title').focus(); $('#title').select(); }, 200);
      } },
    { label: 'Verschieben …', run: async () => {
        const target = await pickPage({ title: 'Verschieben nach …', root: true, exclude: path });
        if (target != null) movePage(path, target);
      } },
    { label: 'Löschen', danger: true, run: () => deletePage(path) },
  ]);
}

$('#page-menu-btn').addEventListener('click', (e) => state.page && pageMenu(state.page.path, e.currentTarget));

function showMenu(anchor, items) {
  const m = $('#menu');
  m.replaceChildren(...items.map((it) => el('button', {
    type: 'button', class: it.danger ? 'gefahr' : '',
    onclick: () => {
      hideMenu();
      it.run();
    },
  }, it.label)));
  m.hidden = false;
  const r = anchor.getBoundingClientRect();
  const w = m.offsetWidth;
  m.style.left = Math.min(r.left, window.innerWidth - w - 8) + 'px';
  m.style.top = r.bottom + 4 + 'px';
  setTimeout(() => document.addEventListener('click', hideMenu, { once: true }), 0);
}
function hideMenu() {
  $('#menu').hidden = true;
}

// --- Dialoge -------------------------------------------------------------------

function dialog({ title, body, buttons, wide = false, onOpen }) {
  return new Promise((resolve) => {
    const d = $('#dlg');
    d.className = wide ? 'breit' : '';
    let result;
    const close = (v) => {
      result = v;
      d.close();
    };
    d.replaceChildren(
      el('h2', {}, title),
      body || '',
      buttons?.length
        ? el('div', { class: 'knoepfe' }, buttons.map((b) => el('button', {
            type: 'button',
            class: b.primary ? 'primaer' : b.danger ? 'gefahr' : '',
            onclick: () => close(b.value),
          }, b.label)))
        : '',
    );
    d.onclose = () => resolve(result);
    // Tipp/Klick neben den Dialog (auf den abgedunkelten Hintergrund) schließt ihn
    d.onclick = (e) => {
      if (e.target !== d) return;
      const r = d.getBoundingClientRect();
      const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
      if (!inside) close(undefined);
    };
    d._close = close;
    d.showModal();
    onOpen?.(close);
  });
}

/** Seitenauswahl. root: „Oberste Ebene“ anbieten, create: Anlegen anbieten. */
async function pickPage({ title, root = false, create = false, exclude = null, initial = '' }) {
  let pages = [];
  try {
    pages = (await api.pages()).pages;
  } catch (e) {
    fail(e);
    return null;
  }
  if (exclude) pages = pages.filter((p) => p.path !== exclude && !p.path.startsWith(exclude.slice(0, -3) + '/'));
  const input = el('input', { type: 'search', placeholder: 'Seite suchen …', value: initial, autocomplete: 'off' });
  const list = el('ul', { class: 'auswahl', role: 'listbox' });
  let items = [];
  let idx = 0;
  let closeFn;
  const render = () => {
    const words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
    const hits = pages.filter((p) => words.every((w) => p.path.toLowerCase().includes(w))).slice(0, 50);
    items = [];
    if (root && !words.length) items.push({ label: 'Oberste Ebene', sub: '', value: '' });
    for (const p of hits) items.push({ label: p.title, sub: p.path, value: p.path });
    if (create && input.value.trim()) items.push({ label: `„${input.value.trim()}“ neu anlegen`, sub: 'Unterseite der aktuellen Seite', value: { create: input.value.trim() } });
    idx = Math.min(idx, Math.max(items.length - 1, 0));
    list.replaceChildren(...items.map((it, i) => el('li', {
      class: i === idx ? 'aktiv' : '', role: 'option',
      onmousedown: (e) => {
        e.preventDefault();
        closeFn(it.value);
      },
    }, el('strong', {}, it.label), it.sub ? el('small', {}, it.sub) : '')));
    if (!items.length) list.append(el('li', { class: 'leise' }, 'Keine Treffer'));
  };
  input.addEventListener('input', () => {
    idx = 0;
    render();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') idx = Math.min(idx + 1, items.length - 1);
    else if (e.key === 'ArrowUp') idx = Math.max(idx - 1, 0);
    else if (e.key === 'Enter') {
      e.preventDefault();
      if (items[idx]) closeFn(items[idx].value);
      return;
    } else return;
    e.preventDefault();
    render();
    list.children[idx]?.scrollIntoView({ block: 'nearest' });
  });
  render();
  const res = await dialog({
    title, body: el('div', {}, input, list), buttons: [{ label: 'Abbrechen', value: undefined }],
    onOpen: (close) => {
      closeFn = close;
      input.focus();
    },
  });
  return res === undefined ? null : res;
}

async function pickPageLink() {
  if (!state.page) return null;
  const res = await pickPage({ title: 'Link zu Seite', create: true });
  if (res == null || res === '') return null;
  if (typeof res === 'object') return createLinked(res.create);
  return { title: titleOf(res), href: relHref(state.page.path, res) };
}

async function createLinked(title) {
  const parent = state.page.path;
  const { path } = await api.create(title, parent);
  state.expanded.add(parent.slice(0, -3));
  loadTree();
  return { title: titleOf(path), href: relHref(parent, path) };
}

async function subpageLink() {
  if (!state.page) return null;
  const input = el('input', { type: 'text', placeholder: 'Titel der Unterseite', autocomplete: 'off' });
  const title = await dialog({
    title: 'Neue Unterseite',
    body: el('form', { onsubmit: (e) => { e.preventDefault(); $('#dlg')._close(input.value.trim()); } }, input),
    buttons: [{ label: 'Abbrechen', value: '' }, { label: 'Anlegen', value: '__ok', primary: true }],
    onOpen: () => input.focus(),
  });
  const t = title === '__ok' ? input.value.trim() : title;
  if (!t) return null;
  return createLinked(t);
}

// --- Suche -----------------------------------------------------------------------

async function openSearch() {
  const input = el('input', { type: 'search', placeholder: 'In allen Seiten suchen …', autocomplete: 'off' });
  const list = el('ul', { class: 'auswahl treffer' });
  let timer;
  let results = [];
  let idx = 0;
  let closeFn;
  const render = () => {
    list.replaceChildren(...results.map((r, i) => el('li', {
      class: i === idx ? 'aktiv' : '',
      onmousedown: (e) => {
        e.preventDefault();
        closeFn(r.path);
      },
    }, el('strong', {}, r.title), el('small', {}, r.path), el('p', {}, r.snippet))));
    if (input.value.trim() && !results.length) list.append(el('li', { class: 'leise' }, 'Keine Treffer'));
  };
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      try {
        results = (await api.search(input.value)).results;
        idx = 0;
        render();
      } catch (e) {
        fail(e);
      }
    }, 150);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') idx = Math.min(idx + 1, results.length - 1);
    else if (e.key === 'ArrowUp') idx = Math.max(idx - 1, 0);
    else if (e.key === 'Enter') {
      e.preventDefault();
      if (results[idx]) closeFn(results[idx].path);
      return;
    } else return;
    e.preventDefault();
    render();
    list.children[idx]?.scrollIntoView({ block: 'nearest' });
  });
  const path = await dialog({
    title: 'Suchen', wide: true, body: el('div', {}, input, list),
    buttons: [{ label: 'Schließen', value: undefined }],
    onOpen: (close) => {
      closeFn = close;
      input.focus();
    },
  });
  if (path) go(path);
}

$('#search-btn').addEventListener('click', openSearch);
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && !$('#dlg').open) {
    e.preventDefault();
    openSearch();
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    flushSave();
  }
});

// --- Startseite und Aufgaben -------------------------------------------------------

function showView(...children) {
  state.page = null;
  if (state.editor) {
    state.editor.destroy();
    state.editor = null;
  }
  $('#page').hidden = true;
  $('#page-menu-btn').hidden = true;
  $('#crumbs').replaceChildren();
  setStatus('');
  const v = $('#view');
  v.hidden = false;
  v.replaceChildren(...children);
}

function showHome(msg) {
  document.title = 'Notizen';
  showView(
    el('div', { class: 'start' },
      el('img', { src: 'icon.svg', alt: '' }),
      el('h1', {}, 'Notizen'),
      msg ? el('p', { class: 'fehler' }, msg) : '',
      el('p', { class: 'leise' }, `Markdown-Dateien in „${state.info?.notes_dir || '…'}“`),
      el('div', { class: 'knoepfe mitte' },
        el('button', { type: 'button', class: 'primaer', onclick: () => newPage('') }, 'Neue Seite'),
        el('button', { type: 'button', onclick: openToday }, 'Tagesnotiz'),
        el('button', { type: 'button', onclick: () => (location.hash = '/aufgaben') }, 'Aufgaben'))),
  );
}

async function openToday() {
  try {
    const { path } = await api.journal();
    await loadTree();
    go(path);
  } catch (e) {
    fail(e);
  }
}

async function showTasks() {
  document.title = 'Aufgaben – Notizen';
  const { tasks, heute } = await api.tasks();
  const groups = [
    ['Überfällig', (t) => t.due && t.due < heute],
    ['Heute', (t) => t.due === heute],
    ['Demnächst', (t) => t.due && t.due > heute],
    ['Ohne Datum', (t) => !t.due],
  ];
  const fmt = (d) => new Date(d + 'T12:00').toLocaleDateString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit' });
  const sections = groups.map(([name, f]) => {
    const list = tasks.filter(f);
    if (!list.length) return null;
    return el('section', { class: 'gruppe' + (name === 'Überfällig' ? ' rot' : '') },
      el('h2', {}, name, el('span', { class: 'zahl' }, String(list.length))),
      el('ul', { class: 'aufgaben' }, list.map((t) => {
        const box = el('input', { type: 'checkbox' });
        box.addEventListener('change', async () => {
          try {
            await api.setTask(t.page, t.line, t.text, box.checked);
            li.classList.toggle('erledigt', box.checked);
          } catch (e) {
            box.checked = !box.checked;
            fail(e);
          }
        });
        const li = el('li', {},
          el('label', {}, box, el('span', {}, t.text.replace(/\s*(📅|@)\s?\d{4}-\d{2}-\d{2}/, ''))),
          el('div', { class: 'meta' },
            t.due ? el('span', { class: 'datum' }, fmt(t.due)) : '',
            el('a', { href: '#/p/' + encodePath(t.page) }, titleOf(t.page))));
        return li;
      })));
  }).filter(Boolean);
  showView(
    el('div', { class: 'aufgaben-seite' },
      el('h1', {}, 'Aufgaben'),
      el('p', { class: 'leise' }, 'Alle offenen „- [ ]“ aus deinen Seiten. Fälligkeit mit „📅 2026-12-24“ oder „@2026-12-24“ hinter der Aufgabe.'),
      sections.length ? sections : el('p', {}, 'Keine offenen Aufgaben. 🎉')),
  );
  $('#crumbs').replaceChildren(el('span', { class: 'aktuell' }, 'Aufgaben'));
}

$('#today-btn').addEventListener('click', openToday);
$('#tasks-btn').addEventListener('click', () => {
  if (location.hash === '#/aufgaben') onRoute();
  else location.hash = '/aufgaben';
});
$('#new-root').addEventListener('click', (e) => {
  e.stopPropagation();
  newPage('');
});

// --- Einstellungen -------------------------------------------------------------------

async function openSettings() {
  const s = await api.state();
  let chosen = s.notes_dir;
  const ordnerText = el('code', {}, chosen);
  const browser = el('div', { class: 'ordnerwahl', hidden: true });
  const modeBox = el('div', { class: 'modus', hidden: true },
    el('label', {}, el('input', { type: 'radio', name: 'modus', value: 'switch', checked: true }),
      el('span', {}, el('strong', {}, 'Nur umschalten'), el('small', {}, 'Die App zeigt den neuen Ordner. Die bisherigen Notizen bleiben, wo sie sind.'))),
    el('label', {}, el('input', { type: 'radio', name: 'modus', value: 'move' }),
      el('span', {}, el('strong', {}, 'Notizen mitnehmen'), el('small', {}, 'Alle Seiten und Anhänge werden in den neuen (leeren) Ordner verschoben. Links bleiben gültig.'))));

  async function browse(path) {
    const { folders } = await api.folders(path);
    const parts = path ? path.split('/') : [];
    const crumbs = el('div', { class: 'pfad' },
      el('button', { type: 'button', onclick: () => browse('') }, 'Speicher'),
      parts.map((p, i) => [el('span', {}, '/'), el('button', { type: 'button', onclick: () => browse(parts.slice(0, i + 1).join('/')) }, p)]));
    const neu = el('input', { type: 'text', placeholder: 'Neuer Ordner …' });
    browser.replaceChildren(
      crumbs,
      el('ul', {}, folders.map((f) => el('li', {}, el('button', { type: 'button', onclick: () => browse(path ? `${path}/${f}` : f) }, '📁 ' + f)))),
      path && (parts[0] === 'Home' || parts.length > 1)
        ? el('div', { class: 'zeile' },
            neu,
            el('button', { type: 'button', onclick: () => {
              const n = neu.value.trim();
              if (n) select(`${path}/${n}`);
            } }, 'Neuen Ordner wählen'),
            el('button', { type: 'button', class: 'primaer', onclick: () => select(path) }, 'Diesen Ordner wählen'))
        : el('p', { class: 'leise' }, path ? 'Bitte eine Platte wählen.' : '„Home“ ist der Speicher der Dateien-App, „Extern“ sind angeschlossene Platten.'),
    );
  }
  function select(path) {
    chosen = path;
    ordnerText.textContent = path;
    browser.hidden = true;
    modeBox.hidden = chosen === s.notes_dir;
  }

  const inbox = el('input', { type: 'text', value: s.inbox });
  const journal = el('input', { type: 'text', value: s.journal });
  const tokenBox = el('div', { class: 'tokens' });

  async function renderTokens(fresh) {
    const { tokens } = await api.tokens();
    const url = `${location.protocol}//${location.host}/mcp`;
    tokenBox.replaceChildren(
      el('p', { class: 'leise' }, 'Damit kann eine KI (z. B. Claude) deine Notizen lesen, Sprachnotizen einsortieren, Seiten anlegen und dir Tagesübersichten geben. Adresse: ', el('code', {}, url), ', Header ', el('code', {}, 'Authorization: Bearer <Token>'), '. Im Heimnetz unverschlüsselt; von unterwegs nur über VPN/Tailscale.'),
      fresh ? el('div', { class: 'neu-token' }, el('p', {}, 'Neuer Token – wird nur jetzt angezeigt:'), el('code', {}, fresh),
        el('button', { type: 'button', onclick: () => navigator.clipboard?.writeText(fresh).then(() => toast('Kopiert')) }, 'Kopieren')) : '',
      el('ul', {}, tokens.map((t) => el('li', {},
        el('span', {}, el('strong', {}, t.name), el('small', {}, ' angelegt ' + new Date(t.created * 1000).toLocaleDateString('de-DE') +
          (t.last_used ? ', zuletzt ' + new Date(t.last_used * 1000).toLocaleString('de-DE') : ', noch nie benutzt'))),
        el('button', { type: 'button', class: 'gefahr klein', onclick: async () => {
          await api.deleteToken(t.id);
          renderTokens();
        } }, 'Entziehen')))),
      el('div', { class: 'zeile' },
        el('input', { type: 'text', placeholder: 'Name, z. B. Claude', id: 'token-name' }),
        el('button', { type: 'button', onclick: async () => {
          const { token } = await api.newToken($('#token-name').value);
          renderTokens(token);
        } }, 'Neuer Zugang')),
    );
  }
  renderTokens();

  const body = el('div', { class: 'einstellungen' },
    el('section', {},
      el('h3', {}, 'Notizen-Ordner'),
      el('div', { class: 'zeile' }, ordnerText, el('button', { type: 'button', onclick: () => {
        browser.hidden = !browser.hidden;
        if (!browser.hidden) browse(chosen.split('/').slice(0, -1).join('/'));
      } }, 'Ändern …')),
      s.fehler ? el('p', { class: 'fehler' }, s.fehler) : '',
      browser, modeBox),
    el('section', {},
      el('h3', {}, 'Schnellnotizen'),
      el('label', {}, 'Eingangsseite (für unsortierte Notizen der KI)', inbox),
      el('label', {}, 'Ordner für Tagesnotizen', journal)),
    el('section', {}, el('h3', {}, 'KI-Zugang (MCP)'), tokenBox),
    el('p', { class: 'leise klein' }, `Version ${s.version}`),
  );

  const ok = await dialog({
    title: 'Einstellungen', wide: true, body,
    buttons: [{ label: 'Abbrechen', value: false }, { label: 'Speichern', value: true, primary: true }],
  });
  if (!ok) return;
  await flushSave();
  const mode = body.querySelector('input[name=modus]:checked')?.value || 'switch';
  try {
    const res = await api.settings({ notes_dir: chosen, mode, inbox: inbox.value, journal: journal.value });
    if (res.moved) toast(`${res.moved} Einträge verschoben.`);
    await init();
  } catch (e) {
    fail(e);
  }
}
$('#settings-btn').addEventListener('click', () => openSettings().catch(fail));

// --- Mobil: Seitenleiste ein-/ausblenden -------------------------------------------------

const closeSidebar = () => document.body.classList.remove('nav-offen');
$('#menu-btn').addEventListener('click', () => document.body.classList.toggle('nav-offen'));
$('#backdrop').addEventListener('click', closeSidebar);

// --- Start -----------------------------------------------------------------------------

async function init() {
  try {
    state.info = await api.state();
  } catch (e) {
    fail(e);
    return;
  }
  const b = $('#banner');
  if (state.info.fehler) {
    b.hidden = false;
    b.replaceChildren(`Notizen-Ordner nicht erreichbar: ${state.info.fehler} `,
      el('button', { type: 'button', onclick: () => openSettings().catch(fail) }, 'Einstellungen'));
  } else b.hidden = true;
  await loadTree();
  await onRoute();
}

window.addEventListener('hashchange', () => onRoute().catch(fail));
init();
