import './style.css';
import { api, ApiError } from './api.js';
import { createEditor } from './editor.js';
import * as fm from './frontmatter.js';
import { renderProps as propsForm } from './props.js';
import { fromEditor, toEditor, wikiTarget } from './wikilinks.js';
import { isPlan, renderPlan } from './plan.js';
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

// Pro Person getrennt: aufgeklappte Ordner und zuletzt geöffnete Seiten
let personKey = '';
const pkey = (name) => `notizen.${name}${personKey ? '.' + personKey : ''}`;

const state = {
  tree: [],
  page: null, // {path, mtime, saved}
  editor: null,
  dirty: false,
  saving: null,
  saveTimer: null,
  expanded: new Set(JSON.parse(localStorage.getItem('notizen.expanded') || '[]')),
  recent: JSON.parse(localStorage.getItem('notizen.recent') || '[]'),
  info: null,
  propValues: null,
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
  if (h.startsWith('/t/')) return { view: 'table', path: h.slice(3) };
  if (h.startsWith('/tag/')) return { view: 'tag', tag: h.slice(5) };
  if (h === '/aufgaben') return { view: 'tasks' };
  if (h === '/papierkorb') return { view: 'trash' };
  return { view: 'home' };
}

const go = (path) => {
  location.hash = '/p/' + encodePath(path);
};

async function onRoute() {
  await flushSave();
  const r = route();
  closeSidebar();
  if (state.display && (r.view !== 'page' || r.path !== state.page?.path)) exitDisplay();
  if (r.view === 'page') await openPage(r.path);
  else if (r.view === 'tasks') await showTasks();
  else if (r.view === 'table') await showTable(r.path);
  else if (r.view === 'tag') await showTag(r.tag);
  else if (r.view === 'trash') await showTrash();
  else showHome();
  renderTree();
  renderSideLists();
}

// --- Seitenbaum ---------------------------------------------------------------

function saveExpanded() {
  localStorage.setItem(pkey('expanded'), JSON.stringify([...state.expanded]));
}

async function loadTree() {
  try {
    state.tree = (await api.tree()).tree;
  } catch (e) {
    if (!(e instanceof ApiError && e.data.ort)) fail(e);
    state.tree = [];
  }
  const known = new Set();
  const walk = (nodes) => nodes.forEach((n) => {
    if (n.page) known.add(n.page);
    walk(n.children);
  });
  walk(state.tree);
  state.knownPages = known;
  state.recent = state.recent.filter((p) => known.has(p));
  renderTree();
  renderSideLists();
  loadTags();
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
    const isCurrent = n.page ? n.page === current : route().view === 'table' && route().path === n.dir;
    const row = el('div', {
      class: 'row' + (isCurrent ? ' aktiv' : '') + (n.page ? '' : ' ordner'),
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
      else location.hash = '/t/' + encodePath(n.dir);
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
  renderFavButton();
  rememberRecent(page.path);
  await mountEditor(toEditor(parts.body));
  applyMode();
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
      scheduleSave();
      scheduleOutline();
    },
    onUpload: async (file) => {
      const { href } = await api.upload(state.page.path, file);
      return href;
    },
    imageUrl: (src) => {
      if (!state.page) return src;
      const w = wikiTarget(src);
      if (w != null) {
        const from = state.page.path;
        return api.resolve(w, from).then((r) => (r.path ? 'files/' + encodePath(r.path) : '')).catch(() => '');
      }
      const p = resolveHref(state.page.path, src);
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
  const content = currentContent(page);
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

function currentBody(page) {
  let body = page.body;
  if (page.bodyEdited && state.editor) {
    body = fromEditor(state.editor.getMarkdown());
    if (page.lead && !/^\s/.test(body)) body = page.lead + body;
  }
  return body;
}
const currentContent = (page) => page.head + currentBody(page);

// --- Plan-Ansicht (Seiten mit „ansicht: woche“) -------------------------------------

const planModes = new Map(); // Pfad → 'plan' | 'text' (für diese Sitzung)

function applyMode() {
  const page = state.page;
  const yaml = page ? fm.split(page.head).yaml : null;
  const plan = !!page && isPlan(yaml);
  const mode = plan ? planModes.get(page.path) || 'plan' : 'text';
  $('#ansicht').hidden = !plan;
  $('#ansicht').querySelectorAll('button').forEach((b) => b.classList.toggle('aktiv', b.dataset.modus === mode));
  document.body.classList.toggle('planmodus', mode === 'plan');
  const showPlan = mode === 'plan';
  $('#plan').hidden = !showPlan;
  $('#editor').hidden = showPlan;
  if (showPlan) {
    $('#props').hidden = true;
    $('#today-box').hidden = true;
    $('#outline').hidden = true;
    renderPlan($('#plan'), yaml, currentBody(page), el, { display: state.display, onDisplay: () => enterDisplay() });
    if (state.display) fitRaster();
  } else {
    $('#plan').replaceChildren();
    renderProps();
    renderOutline();
    renderTodayBox(page?.path).catch(() => {});
  }
}
$('#ansicht').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-modus]');
  if (!b || !state.page) return;
  planModes.set(state.page.path, b.dataset.modus);
  applyMode();
});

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
  const wiki = wikiTarget(href);
  if (wiki != null) {
    e.preventDefault();
    openWiki(wiki);
    return;
  }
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

async function openWiki(target) {
  const from = state.page.path;
  try {
    const r = await api.resolve(target, from);
    if (r.path) {
      if (r.page) go(r.path);
      else window.open('files/' + encodePath(r.path), '_blank', 'noopener');
      return;
    }
    const name = target.split('/').pop();
    const ok = await dialog({
      title: `„${name}“ gibt es noch nicht`,
      body: el('p', {}, 'Soll die Seite als Unterseite der aktuellen Seite angelegt werden? Der Link funktioniert dann sofort.'),
      buttons: [{ label: 'Abbrechen', value: false }, { label: 'Seite anlegen', value: true, primary: true }],
    });
    if (!ok) return;
    await flushSave();
    const { path } = await api.create(name, from);
    state.expanded.add(from.slice(0, -3));
    await loadTree();
    go(path);
  } catch (e) {
    fail(e);
  }
}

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
  renameRecent(oldPath, newPath);
  api.state().then((s) => {
    state.info.favorites = s.favorites;
    renderSideLists();
    renderFavButton();
  }).catch(() => {});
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

async function chooseTemplate() {
  let templates = [];
  try {
    templates = (await api.templates()).templates;
  } catch {
    /* ohne Vorlagen weiter */
  }
  if (!templates.length) return null;
  const res = await dialog({
    title: 'Neue Seite',
    body: el('div', {},
      el('p', { class: 'leise' }, 'Leer anfangen oder eine Vorlage verwenden:'),
      el('ul', { class: 'auswahl' },
        el('li', { onclick: () => $('#dlg')._close(''), class: 'aktiv' }, el('strong', {}, 'Leere Seite')),
        templates.map((t) => el('li', { onclick: () => $('#dlg')._close(t.path) },
          el('strong', {}, t.title), el('small', {}, t.path))))),
    buttons: [{ label: 'Abbrechen', value: undefined }],
  });
  return res === undefined ? false : res || null;
}

async function newPage(parent = '') {
  await flushSave();
  try {
    const template = await chooseTemplate();
    if (template === false) return;
    const { path } = await api.create('Neue Seite', parent, template);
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
    body: el('p', {}, 'Die Seite und ihre Unterseiten kommen in den Papierkorb. Von dort lassen sie sich jederzeit zurückholen.'),
    buttons: [{ label: 'Abbrechen', value: false }, { label: 'Löschen', value: true, danger: true }],
  });
  if (!ok) return;
  try {
    state.dirty = false;
    clearTimeout(state.saveTimer);
    await api.remove(path);
    await loadTree();
    if (state.info?.favorites?.includes(path)) await setFavorite(path, false);
    forgetRecent(path);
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

function renderProps(open = false) {
  const box = $('#props');
  const page = state.page;
  const yaml = page ? fm.split(page.head).yaml : null;
  if (!page || (yaml === null && !open)) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  if (!state.propValues) {
    state.propValues = {};
    api.properties().then((r) => (state.propValues = r.values)).catch(() => {});
  }
  propsForm(box, yaml, {
    el,
    open,
    onChange: (next) => {
      page.head = next.trim() ? fm.build(next) : '';
      if (!page.head && page.body.startsWith('\n')) page.body = page.body.replace(/^\n+/, '');
      scheduleSave();
    },
    onTag: (tag) => (location.hash = '/tag/' + encodeURIComponent(tag)),
    suggest: (key) => state.propValues?.[key] || [],
  });
}

function pageMenu(path, anchor) {
  const isOpen = state.page?.path === path;
  const fav = state.info?.favorites?.includes(path);
  showMenu(anchor, [
    ...(isOpen && !fm.split(state.page.head).yaml
      ? [{ label: 'Eigenschaften hinzufügen', run: () => renderProps(true) }]
      : []),
    { label: fav ? 'Aus Favoriten entfernen' : 'Zu Favoriten', run: () => setFavorite(path, !fav) },
    { label: 'Unterseite anlegen', run: () => newPage(path) },
    { label: 'Unterseiten als Tabelle', run: () => (location.hash = '/t/' + encodePath(path.slice(0, -3))) },
    ...(isOpen ? [{ label: 'Gliederung', run: showOutlineDialog }] : []),
    ...(isOpen ? [{ label: 'Vollbild-Anzeige', run: () => enterDisplay() }] : []),
    { label: 'Frühere Fassungen …', run: () => showHistory(path) },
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
  const input = el('input', { type: 'search', placeholder: 'Suchen … (#schlagwort geht auch)', autocomplete: 'off' });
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
        const v = input.value.trim();
        const m = v.match(/^#(\S+)\s*(.*)$/);
        results = (await (m ? api.search(m[2], m[1]) : api.search(v))).results;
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
  $('#fav-btn').hidden = true;
  $('#outline').hidden = true;
  $('#today-box').hidden = true;
  $('#crumbs').replaceChildren();
  setStatus('');
  const v = $('#view');
  v.hidden = false;
  v.replaceChildren(...children);
}

function showHome(msg) {
  document.title = 'Notizen';
  const favs = (state.info?.favorites || []).filter((p) => state.knownPages?.has(p));
  const recent = state.recent.filter((p) => !favs.includes(p)).slice(0, 6);
  const karte = (p) => el('a', { class: 'karte', href: '#/p/' + encodePath(p) },
    el('strong', {}, titleOf(p)), el('small', {}, p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : ' '));
  showView(
    el('div', { class: 'start' },
      el('img', { src: 'icon.svg', alt: '' }),
      el('h1', {}, 'Notizen'),
      msg ? el('p', { class: 'fehler' }, msg) : '',
      el('p', { class: 'leise' }, `Markdown-Dateien in „${state.info?.notes_dir || '…'}“`),
      el('div', { class: 'knoepfe mitte' },
        el('button', { type: 'button', class: 'primaer', onclick: () => newPage('') }, 'Neue Seite'),
        el('button', { type: 'button', onclick: openToday }, 'Tagesnotiz'),
        el('button', { type: 'button', onclick: openCapture }, 'Schnellnotiz'),
        el('button', { type: 'button', onclick: () => (location.hash = '/aufgaben') }, 'Aufgaben'))),
    favs.length ? el('section', { class: 'start-liste' }, el('h2', {}, 'Favoriten'), el('div', { class: 'karten' }, favs.map(karte))) : '',
    recent.length ? el('section', { class: 'start-liste' }, el('h2', {}, 'Zuletzt geöffnet'), el('div', { class: 'karten' }, recent.map(karte))) : '',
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
  const sections = groups.map(([name, f]) => {
    const list = tasks.filter(f);
    if (!list.length) return null;
    return el('section', { class: 'gruppe' + (name === 'Überfällig' ? ' rot' : '') },
      el('h2', {}, name, el('span', { class: 'zahl' }, String(list.length))),
      el('ul', { class: 'aufgaben' }, list.map((t) => taskItem(t))));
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

  const personBox = el('div', { class: 'personen' });
  async function renderPersons() {
    const { personen, aktuell } = await api.persons();
    const neuName = el('input', { type: 'text', placeholder: 'Name, z. B. Anna' });
    const neuPw = el('input', { type: 'password', autocomplete: 'new-password',
      placeholder: state.info.strikt ? 'Passwort für die Person' : 'Passwort (freiwillig)' });
    personBox.replaceChildren(
      el('ul', {}, personen.map((p) => el('li', {},
        el('span', { class: 'avatar' }, p.name.slice(0, 1).toUpperCase()),
        el('span', { class: 'person-info' }, el('strong', {}, p.name, p.geschuetzt ? el('span', { class: 'schloss', title: 'Mit Passwort geschützt' }, ' 🔒') : '',
          p.id === aktuell ? el('small', { class: 'leise' }, ' (du auf diesem Gerät)') : ''),
          el('small', { class: 'leise' }, p.notes_dir)),
        el('span', { class: 'zeile' },
          p.id !== aktuell ? el('button', { type: 'button', class: 'klein', onclick: () => choosePerson(p.id) }, 'Wechseln') : '',
          p.darf ? el('button', { type: 'button', class: 'klein', onclick: () => passwordDialog(p, p.id === aktuell) },
            p.geschuetzt ? 'Passwort ändern' : 'Passwort festlegen') : '',
          p.darf ? el('button', { type: 'button', class: 'klein', onclick: async () => {
            const input = el('input', { type: 'text', value: p.name });
            const ok = await dialog({ title: 'Umbenennen', body: input,
              buttons: [{ label: 'Abbrechen', value: false }, { label: 'Speichern', value: true, primary: true }],
              onOpen: () => input.select() });
            if (!ok) return openSettings().catch(fail);
            try {
              await api.renamePerson(p.id, input.value);
              state.info = await api.state();
              renderPersonChip();
            } catch (e) {
              fail(e);
            }
            openSettings().catch(fail);
          } }, 'Umbenennen') : '',
          p.darf && personen.length > 1 ? el('button', { type: 'button', class: 'klein gefahr', onclick: async () => {
            const ok = await dialog({
              title: `„${p.name}“ entfernen?`,
              body: el('p', {}, `Die Person und ihre KI-Zugänge werden entfernt. Die Notizen im Ordner „${p.notes_dir}“ bleiben erhalten und lassen sich über die Dateien-App weiter öffnen.`),
              buttons: [{ label: 'Abbrechen', value: false }, { label: 'Entfernen', value: true, danger: true }],
            });
            if (ok) {
              try {
                await api.deletePerson(p.id);
                if (p.id === aktuell) return choosePerson(personen.find((x) => x.id !== p.id).id);
                state.info = await api.state();
                renderPersonChip();
              } catch (e) {
                fail(e);
              }
            }
            openSettings().catch(fail);
          } }, 'Entfernen') : '')))),
      el('div', { class: 'zeile person-neu' }, neuName, neuPw, el('button', { type: 'button', onclick: async () => {
        try {
          const p = await api.addPerson(neuName.value, null, neuPw.value);
          toast(`„${p.name}“ angelegt – Ordner ${p.notes_dir}`);
          state.info = await api.state();
          renderPersonChip();
          renderPersons();
        } catch (e) {
          fail(e);
        }
      } }, 'Person hinzufügen')),
      el('p', { class: 'leise klein' }, 'Jede Person hat ihren eigenen Notizen-Ordner, Eingang, Favoriten und eigene KI-Zugänge. Neue Personen bekommen den Ordner „Documents/Notizen-Name“ – in der Umbrel-Dateien-App kannst du ihn mit dem passenden Umbrel-Benutzer teilen. Mit Passwort kommt niemand sonst an deine Notizen; eine geschützte Person kann nur sie selbst ändern oder entfernen.'),
    );
  }
  renderPersons().catch(fail);
  const wer = s.personen?.length > 1 ? ` von ${s.person.name}` : '';

  const body = el('div', { class: 'einstellungen' },
    el('section', {}, el('h3', {}, 'Personen'), personBox),
    el('section', {},
      el('h3', {}, 'Notizen-Ordner' + wer),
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
    el('section', {}, el('h3', {}, 'KI-Zugang (MCP)' + wer), tokenBox),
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

// --- Favoriten, Zuletzt geöffnet, Schlagwörter (Seitenleiste) ------------------------

function rememberRecent(path) {
  state.recent = [path, ...state.recent.filter((p) => p !== path)].slice(0, 8);
  localStorage.setItem(pkey('recent'), JSON.stringify(state.recent));
}

function forgetRecent(path) {
  const dir = path.slice(0, -3) + '/';
  state.recent = state.recent.filter((p) => p !== path && !p.startsWith(dir));
  localStorage.setItem(pkey('recent'), JSON.stringify(state.recent));
}

function renameRecent(oldPath, newPath) {
  const oldDir = oldPath.slice(0, -3);
  state.recent = state.recent.map((p) => (p === oldPath ? newPath
    : p.startsWith(oldDir + '/') ? newPath.slice(0, -3) + p.slice(oldDir.length) : p));
  localStorage.setItem(pkey('recent'), JSON.stringify(state.recent));
}

async function setFavorite(path, on) {
  try {
    const { favorites } = await api.favorite(path, on);
    state.info.favorites = favorites;
    renderFavButton();
    renderSideLists();
    toast(on ? 'Zu Favoriten hinzugefügt' : 'Aus Favoriten entfernt');
  } catch (e) {
    fail(e);
  }
}

function renderFavButton() {
  const b = $('#fav-btn');
  const page = state.page;
  b.hidden = !page;
  if (!page) return;
  const on = state.info?.favorites?.includes(page.path);
  b.textContent = on ? '★' : '☆';
  b.classList.toggle('an', !!on);
  b.title = on ? 'Aus Favoriten entfernen' : 'Zu Favoriten';
}
$('#fav-btn').addEventListener('click', () => {
  if (state.page) setFavorite(state.page.path, !state.info?.favorites?.includes(state.page.path));
});

const pageLink = (path, current) => el('li', {},
  el('a', { href: '#/p/' + encodePath(path), class: 'row' + (path === current ? ' aktiv' : ''), style: '--tiefe:0', title: path },
    el('span', { class: 'label' }, titleOf(path))));

function renderSideLists() {
  const current = state.page?.path;
  const favs = (state.info?.favorites || []).filter((p) => !state.knownPages || state.knownPages.has(p));
  $('#favs-wrap').hidden = !favs.length;
  $('#favs').replaceChildren(...favs.map((p) => pageLink(p, current)));
}

async function loadTags() {
  try {
    const { tags } = await api.tags();
    $('#tags-wrap').hidden = !tags.length;
    $('#tags').replaceChildren(...tags.slice(0, 60).map((t) => el('a', {
      class: 'tag', href: '#/tag/' + encodeURIComponent(t.tag), title: `${t.count} Seite(n)`,
    }, '#' + t.tag)));
  } catch {
    $('#tags-wrap').hidden = true;
  }
}
const tagsWrap = $('#tags-wrap');
tagsWrap.open = localStorage.getItem('notizen.tagsOpen') === '1';
tagsWrap.addEventListener('toggle', () => localStorage.setItem('notizen.tagsOpen', tagsWrap.open ? '1' : '0'));

// --- Gliederung (Überschriften der Seite) --------------------------------------------

function headings() {
  return [...$('#editor').querySelectorAll('.ProseMirror > h1, .ProseMirror > h2, .ProseMirror > h3, .ProseMirror > h4')]
    .filter((h) => h.textContent.trim());
}

function outlineList(onPick) {
  const hs = headings();
  const min = Math.min(...hs.map((h) => +h.tagName[1]));
  return el('ul', { class: 'gliederung' }, hs.map((h) => el('li', { style: `--ebene:${+h.tagName[1] - min}` },
    el('button', { type: 'button', onclick: () => {
      onPick?.();
      h.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } }, h.textContent.trim()))));
}

let outlineTimer;
function scheduleOutline() {
  clearTimeout(outlineTimer);
  outlineTimer = setTimeout(renderOutline, 600);
}

function renderOutline() {
  const box = $('#outline');
  const hs = state.page ? headings() : [];
  box.hidden = hs.length < 2;
  if (box.hidden) return box.replaceChildren();
  box.replaceChildren(el('div', { class: 'outline-titel' }, 'Auf dieser Seite'), outlineList());
}

function showOutlineDialog() {
  const hs = headings();
  dialog({
    title: 'Gliederung',
    body: hs.length ? outlineList(() => $('#dlg')._close()) : el('p', { class: 'leise' }, 'Diese Seite hat noch keine Überschriften.'),
    buttons: [{ label: 'Schließen', value: undefined }],
  });
}

// --- Heute: fällige Aufgaben über der Tagesnotiz -------------------------------------

const fmtDay = (d) => new Date(d + 'T12:00').toLocaleDateString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit' });
const taskText = (t) => t.text.replace(/\s*(📅|@)\s?\d{4}-\d{2}-\d{2}/, '');

function taskItem(t, { showPage = true } = {}) {
  const box = el('input', { type: 'checkbox' });
  const li = el('li', {},
    el('label', {}, box, el('span', {}, taskText(t))),
    el('div', { class: 'meta' },
      t.due ? el('span', { class: 'datum' }, fmtDay(t.due)) : '',
      showPage ? el('a', { href: '#/p/' + encodePath(t.page) }, titleOf(t.page)) : ''));
  box.addEventListener('change', async () => {
    try {
      await api.setTask(t.page, t.line, t.text, box.checked);
      li.classList.toggle('erledigt', box.checked);
      if (state.page?.path === t.page && !state.dirty) await openPage(t.page, { keepScroll: true });
    } catch (e) {
      box.checked = !box.checked;
      fail(e);
    }
  });
  return li;
}

async function renderTodayBox(path) {
  const box = $('#today-box');
  box.hidden = true;
  box.replaceChildren();
  if (!state.info?.today || path !== state.info.today) return;
  const { tasks, heute } = await api.tasksBis(state.info.today.match(/(\d{4}-\d{2}-\d{2})/)?.[1] || '');
  if (state.page?.path !== path) return;
  const list = tasks.filter((t) => t.due && t.page !== path);
  if (!list.length) return;
  const late = list.filter((t) => t.due < heute).length;
  box.replaceChildren(
    el('div', { class: 'heute-kopf' },
      el('strong', {}, 'Heute fällig'),
      late ? el('span', { class: 'rot' }, ` · ${late} überfällig`) : '',
      el('a', { href: '#/aufgaben' }, 'Alle Aufgaben')),
    el('ul', { class: 'aufgaben' }, list.map((t) => taskItem(t))),
  );
  box.hidden = false;
}

// --- Tabelle: Unterseiten mit ihren Eigenschaften ---------------------------------------

async function showTable(dir) {
  const data = await api.table(dir.endsWith('.md') ? dir : dir ? dir + '.md' : '');
  const title = dir ? dir.split('/').pop() : 'Alle Seiten';
  document.title = title + ' – Notizen';
  if (dir && !state.expanded.has(dir)) {
    state.expanded.add(dir);
    saveExpanded();
  }
  const pageExists = state.knownPages?.has(dir + '.md');
  let sortKey = null;
  let sortDir = 1;
  const filter = el('input', { type: 'search', placeholder: 'Filtern …', class: 'filter' });
  const wrap = el('div', { class: 'tabelle-wrap' });
  const cols = data.columns.slice(0, 8);
  const cell = (v) => (Array.isArray(v) ? v.join(', ') : v === true ? '✓' : v === false ? '–' : v == null ? '' : String(v));
  const render = () => {
    const words = filter.value.toLowerCase().split(/\s+/).filter(Boolean);
    let rows = data.rows.filter((r) => {
      const hay = (r.title + ' ' + Object.values(r.props).map(cell).join(' ')).toLowerCase();
      return words.every((w) => hay.includes(w));
    });
    if (sortKey) {
      const val = (r) => (sortKey === '__titel' ? r.title : sortKey === '__mtime' ? r.mtime : cell(r.props[sortKey]));
      rows = [...rows].sort((a, b) => {
        const x = val(a);
        const y = val(b);
        if (x === '' && y !== '') return 1;
        if (y === '' && x !== '') return -1;
        return (typeof x === 'number' ? x - y : String(x).localeCompare(String(y), 'de', { numeric: true })) * sortDir;
      });
    }
    const th = (key, label) => el('th', {
      class: sortKey === key ? 'sortiert' : '',
      onclick: () => {
        if (sortKey === key) sortDir = -sortDir;
        else {
          sortKey = key;
          sortDir = key === '__mtime' ? -1 : 1;
        }
        render();
      },
    }, label, sortKey === key ? (sortDir > 0 ? ' ↑' : ' ↓') : '');
    wrap.replaceChildren(rows.length || data.rows.length
      ? el('table', { class: 'tabelle' },
          el('thead', {}, el('tr', {}, th('__titel', 'Seite'), cols.map((c) => th(c, c)), th('__mtime', 'Geändert'))),
          el('tbody', {}, rows.map((r) => el('tr', { onclick: () => go(r.path) },
            el('td', { class: 'titel' }, el('a', { href: '#/p/' + encodePath(r.path) }, r.title), r.children ? el('span', { class: 'leise' }, ' ›') : ''),
            cols.map((c) => el('td', {}, cell(r.props[c]))),
            el('td', { class: 'leise' }, new Date(r.mtime * 1000).toLocaleDateString('de-DE'))))))
      : el('p', { class: 'leise' }, 'Hier gibt es noch keine Seiten.'));
  };
  filter.addEventListener('input', render);
  render();
  showView(el('div', { class: 'tabelle-seite' },
    el('div', { class: 'kopfzeile' },
      el('h1', {}, title),
      el('div', { class: 'knoepfe' },
        pageExists ? el('button', { type: 'button', onclick: () => go(dir + '.md') }, 'Seite öffnen') : '',
        el('button', { type: 'button', class: 'primaer', onclick: () => newPage(dir) }, 'Neue Seite'))),
    data.rows.length > 5 ? filter : '',
    wrap,
    cols.length ? '' : el('p', { class: 'leise klein' }, 'Tipp: Gibst du den Seiten Eigenschaften (⋯ → Eigenschaften hinzufügen), erscheinen sie hier als Spalten.')));
  const crumbs = $('#crumbs');
  const parts = dir.split('/');
  parts.forEach((part, i) => {
    if (i) crumbs.append(el('span', { class: 'sep' }, '/'));
    if (i === parts.length - 1) crumbs.append(el('span', { class: 'aktuell' }, part));
    else crumbs.append(el('a', { href: '#/t/' + encodePath(parts.slice(0, i + 1).join('/')) }, part));
  });
}

// --- Schlagwort-Ansicht -------------------------------------------------------------------

async function showTag(tag) {
  document.title = '#' + tag + ' – Notizen';
  const { results } = await api.search('', tag);
  showView(el('div', { class: 'liste-seite' },
    el('h1', {}, '#' + tag),
    el('p', { class: 'leise' }, results.length === 1 ? '1 Seite' : `${results.length} Seiten`),
    el('ul', { class: 'auswahl treffer gross' }, results.map((r) => el('li', { onclick: () => go(r.path) },
      el('strong', {}, r.title), el('small', {}, r.path), r.snippet ? el('p', {}, r.snippet) : '')))));
  $('#crumbs').replaceChildren(el('span', { class: 'aktuell' }, 'Schlagwort'));
}

// --- Papierkorb ---------------------------------------------------------------------------

const fmtStamp = (s) => {
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2})-(\d{2})/);
  return m ? `${m[3]}.${m[2]}.${m[1]}, ${m[4]}:${m[5]} Uhr` : s;
};

async function showTrash() {
  document.title = 'Papierkorb – Notizen';
  const { items } = await api.trash();
  const list = el('ul', { class: 'papierkorb' }, items.map((it) => el('li', {},
    el('div', {}, el('strong', {}, it.title),
      el('small', { class: 'leise' }, ` ${it.path} · gelöscht am ${fmtStamp(it.deleted)}${it.subpages ? ` · mit ${it.subpages} Unterseite(n)` : ''}`)),
    el('div', { class: 'zeile' },
      el('button', { type: 'button', class: 'klein', onclick: async () => {
        try {
          const { path } = await api.trashRestore(it.id);
          await loadTree();
          toast('Wiederhergestellt');
          go(path);
        } catch (e) {
          fail(e);
        }
      } }, 'Zurückholen'),
      el('button', { type: 'button', class: 'klein gefahr', onclick: async () => {
        const ok = await dialog({
          title: `„${it.title}“ endgültig löschen?`,
          body: el('p', {}, 'Das lässt sich nicht rückgängig machen.'),
          buttons: [{ label: 'Abbrechen', value: false }, { label: 'Endgültig löschen', value: true, danger: true }],
        });
        if (!ok) return;
        try {
          await api.trashPurge(it.id);
          await showTrash();
        } catch (e) {
          fail(e);
        }
      } }, 'Endgültig löschen')))));
  showView(el('div', { class: 'liste-seite' },
    el('div', { class: 'kopfzeile' },
      el('h1', {}, 'Papierkorb'),
      items.length ? el('div', { class: 'knoepfe' }, el('button', { type: 'button', class: 'gefahr', onclick: async () => {
        const ok = await dialog({
          title: 'Papierkorb leeren?',
          body: el('p', {}, `${items.length} Seite(n) werden endgültig gelöscht.`),
          buttons: [{ label: 'Abbrechen', value: false }, { label: 'Leeren', value: true, danger: true }],
        });
        if (!ok) return;
        try {
          await api.trashPurge(null);
          await showTrash();
        } catch (e) {
          fail(e);
        }
      } }, 'Papierkorb leeren')) : ''),
    items.length ? list : el('p', { class: 'leise' }, 'Der Papierkorb ist leer.')));
  $('#crumbs').replaceChildren(el('span', { class: 'aktuell' }, 'Papierkorb'));
}
$('#trash-btn').addEventListener('click', () => {
  if (location.hash === '#/papierkorb') onRoute();
  else location.hash = '/papierkorb';
});

// --- Frühere Fassungen ---------------------------------------------------------------------

async function showHistory(path) {
  await flushSave();
  let items;
  try {
    items = (await api.history(path)).items;
  } catch (e) {
    fail(e);
    return;
  }
  const preview = el('pre', { class: 'fassung' });
  const list = el('ul', { class: 'auswahl fassungen' });
  let chosen = null;
  const pick = async (it, li) => {
    chosen = it.id;
    [...list.children].forEach((x) => x.classList.toggle('aktiv', x === li));
    preview.textContent = 'Lädt …';
    try {
      preview.textContent = (await api.historyItem(path, it.id)).content;
    } catch (e) {
      preview.textContent = '';
      fail(e);
    }
  };
  list.replaceChildren(...items.map((it) => {
    const li = el('li', { onclick: () => pick(it, li) }, el('strong', {}, fmtStamp(it.id)));
    return li;
  }));
  const body = items.length
    ? el('div', { class: 'fassungen-box' }, list, preview)
    : el('p', { class: 'leise' }, 'Noch keine früheren Fassungen. Beim Bearbeiten wird höchstens alle 10 Minuten automatisch eine Sicherung angelegt.');
  const res = await dialog({
    title: `Frühere Fassungen von „${titleOf(path)}“`, wide: true, body,
    buttons: items.length
      ? [{ label: 'Schließen', value: false }, { label: 'Diese Fassung wiederherstellen', value: true, primary: true }]
      : [{ label: 'Schließen', value: false }],
    onOpen: () => list.firstChild && pick(items[0], list.firstChild),
  });
  if (!res || !chosen) return;
  try {
    await api.historyRestore(path, chosen);
    toast('Fassung wiederhergestellt – die bisherige ist ebenfalls gesichert.');
    if (state.page?.path === path) await openPage(path, { keepScroll: true });
  } catch (e) {
    fail(e);
  }
}

// --- Schnellnotiz ----------------------------------------------------------------------------

async function openCapture() {
  closeSidebar();
  const ta = el('textarea', { rows: 5, placeholder: 'Was dir gerade einfällt …', class: 'schnell' });
  const res = await dialog({
    title: 'Schnellnotiz',
    body: el('div', {}, ta, el('p', { class: 'leise klein' }, `Landet mit Datum und Uhrzeit auf der Seite „${state.info?.inbox || 'Eingang'}“. Später einsortieren – oder die KI machen lassen.`)),
    buttons: [{ label: 'Abbrechen', value: false }, { label: 'Speichern', value: true, primary: true }],
    onOpen: (close) => {
      ta.focus();
      ta.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) close(true);
      });
    },
  });
  const text = ta.value.trim();
  if (!res || !text) return;
  try {
    const { path } = await api.capture(text);
    await loadTree();
    toast('Notiz gespeichert');
    if (state.page?.path === path && !state.dirty) await openPage(path, { keepScroll: true });
  } catch (e) {
    fail(e);
  }
}
$('#capture-btn').addEventListener('click', openCapture);

// --- Breite der Seitenleiste ----------------------------------------------------------------

{
  const saved = +localStorage.getItem('notizen.sidebar');
  if (saved) document.documentElement.style.setProperty('--breite-seite', saved + 'px');
  const handle = $('#resizer');
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    document.body.classList.add('ziehen');
    const move = (ev) => {
      const w = Math.max(200, Math.min(480, ev.clientX));
      document.documentElement.style.setProperty('--breite-seite', w + 'px');
    };
    const up = (ev) => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      document.body.classList.remove('ziehen');
      localStorage.setItem('notizen.sidebar', String(Math.max(200, Math.min(480, ev.clientX))));
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
  });
  handle.addEventListener('dblclick', () => {
    document.documentElement.style.removeProperty('--breite-seite');
    localStorage.removeItem('notizen.sidebar');
  });
}

// --- Mobil: Seitenleiste ein-/ausblenden -------------------------------------------------

const closeSidebar = () => document.body.classList.remove('nav-offen');
const narrow = () => window.matchMedia('(max-width: 720px)').matches;
function toggleSidebar() {
  if (narrow()) {
    document.body.classList.toggle('nav-offen');
    return;
  }
  const zu = document.body.classList.toggle('nav-zu');
  localStorage.setItem('notizen.navZu', zu ? '1' : '0');
  $('#menu-btn').title = zu ? 'Seitenleiste einblenden (Strg+\\)' : 'Seitenleiste ausblenden (Strg+\\)';
}
if (localStorage.getItem('notizen.navZu') === '1') document.body.classList.add('nav-zu');
$('#menu-btn').title = document.body.classList.contains('nav-zu') ? 'Seitenleiste einblenden (Strg+\\)' : 'Seitenleiste ausblenden (Strg+\\)';
$('#menu-btn').addEventListener('click', toggleSidebar);
$('#side-close').addEventListener('click', toggleSidebar);
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && (e.key === '\\' || e.code === 'Backslash' || e.code === 'IntlBackslash')) {
    e.preventDefault();
    toggleSidebar();
  }
  if (e.key === 'Escape' && state.display && !$('#dlg').open) exitDisplay();
});

// --- Vollbild-Anzeige (z. B. iPad als Wochenplan-Display auf dem Schreibtisch) ------------

let wakeLock = null;
let displayTimer = null;

async function keepAwake() {
  try {
    if (state.display && 'wakeLock' in navigator && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
    }
  } catch {
    /* nicht unterstützt oder abgelehnt */
  }
}

function fitRaster() {
  const box = $('#plan .raster-box');
  if (!box) return;
  const grid = box.querySelector('.raster');
  const dauer = +getComputedStyle(grid).getPropertyValue('--dauer') || 0;
  if (!dauer) return;
  box.style.removeProperty('--ppm');
  const top = grid.getBoundingClientRect().top - $('#main').getBoundingClientRect().top + $('#main').scrollTop;
  const kopf = box.querySelector('.raster-kopf')?.offsetHeight || 30;
  const avail = window.innerHeight - (top - $('#main').scrollTop) - kopf - 16;
  const ppm = Math.max(0.45, Math.min(2.2, avail / dauer));
  box.style.setProperty('--ppm', ppm + 'px');
}

function requestFs() {
  // Muss direkt im Tipp/Klick passieren – nach einem await lehnt Safari ab.
  const root = document.documentElement;
  try {
    const r = root.requestFullscreen ? root.requestFullscreen({ navigationUI: 'hide' })
      : root.webkitRequestFullscreen ? root.webkitRequestFullscreen() : null;
    r?.catch?.(() => {});
  } catch {
    /* Vollbild nicht erlaubt – die Anzeige funktioniert trotzdem */
  }
}

async function enterDisplay() {
  if (!state.page) return;
  requestFs();
  state.display = true;
  document.body.classList.add('anzeige');
  closeSidebar();
  await flushSave();
  keepAwake();
  applyMode();
  $('#main').scrollTop = 0;
  clearInterval(displayTimer);
  displayTimer = setInterval(refreshDisplay, 60 * 1000);
}

async function refreshDisplay() {
  if (!state.display || !state.page || document.hidden) return;
  try {
    const { mtime } = await api.meta(state.page.path);
    if (mtime !== state.page.mtime && !state.dirty && !state.saving) {
      await openPage(state.page.path, { keepScroll: true });
      return;
    }
  } catch {
    /* offline: Anzeige trotzdem weiterlaufen lassen */
  }
  if (!$('#plan').hidden) {
    const scroll = $('#main').scrollTop;
    applyMode();
    $('#main').scrollTop = scroll;
  }
}

function exitDisplay() {
  if (!state.display) return;
  state.display = false;
  document.body.classList.remove('anzeige');
  clearInterval(displayTimer);
  wakeLock?.release().catch(() => {});
  wakeLock = null;
  const fs = document.fullscreenElement || document.webkitFullscreenElement;
  if (fs) (document.exitFullscreen || document.webkitExitFullscreen)?.call(document)?.catch?.(() => {});
  applyMode();
}

$('#anzeige-aus').addEventListener('click', exitDisplay);
const onFsChange = () => {
  if (state.display && !(document.fullscreenElement || document.webkitFullscreenElement)) exitDisplay();
};
document.addEventListener('fullscreenchange', onFsChange);
document.addEventListener('webkitfullscreenchange', onFsChange);
document.addEventListener('visibilitychange', () => {
  if (state.display && document.visibilityState === 'visible') {
    keepAwake();
    refreshDisplay();
  }
});
window.addEventListener('resize', () => state.display && fitRaster());
$('#backdrop').addEventListener('click', closeSidebar);

// --- Start -----------------------------------------------------------------------------

async function init() {
  try {
    state.info = await api.state();
  } catch (e) {
    fail(e);
    return;
  }
  if (state.info.waehlen) {
    showPersonPicker();
    return;
  }
  if (state.info.passwort_noetig) {
    showOwnPassword();
    return;
  }
  const pid = state.info.person?.id || '';
  if (pid !== personKey) {
    // Erste Person übernimmt die bisherigen (gerätweiten) Werte
    if (state.info.personen?.[0]?.id === pid && !localStorage.getItem(`notizen.expanded.${pid}`)) {
      for (const k of ['expanded', 'recent']) {
        const old = localStorage.getItem(`notizen.${k}`);
        if (old) localStorage.setItem(`notizen.${k}.${pid}`, old);
      }
    }
    personKey = pid;
    state.expanded = new Set(JSON.parse(localStorage.getItem(pkey('expanded')) || '[]'));
    state.recent = JSON.parse(localStorage.getItem(pkey('recent')) || '[]');
  }
  renderPersonChip();
  const b = $('#banner');
  if (state.info.fehler) {
    b.hidden = false;
    b.replaceChildren(`Notizen-Ordner nicht erreichbar: ${state.info.fehler} `,
      el('button', { type: 'button', onclick: () => openSettings().catch(fail) }, 'Einstellungen'));
  } else b.hidden = true;
  await loadTree();
  await onRoute();
}

// --- Personen ------------------------------------------------------------------------------

function showPersonPicker() {
  document.body.classList.add('personwahl');
  $('#personwahl')?.remove();
  const box = el('div', { id: 'personwahl' },
    el('div', { class: 'personwahl-karte' },
      el('img', { src: 'icon.svg', alt: '' }),
      el('h1', {}, 'Wer schreibt hier?'),
      el('p', { class: 'leise' }, 'Dieses Gerät merkt sich die Wahl. Wechseln geht jederzeit über die Seitenleiste.'),
      el('div', { class: 'personwahl-liste' }, (state.info.personen || []).map((p) => el('button', {
        type: 'button', onclick: () => ((p.geschuetzt || state.info.strikt) && !p.gemerkt ? askInline(p) : choosePerson(p.id)),
      }, avatar(p.name), el('span', { class: 'name' }, p.name), p.geschuetzt && !p.gemerkt ? el('span', { class: 'schloss', title: 'Mit Passwort' }, '🔒') : '')))));
  document.body.append(box);
  const einzig = state.info.personen || [];
  if (einzig.length === 1 && (einzig[0].geschuetzt || state.info.strikt) && !einzig[0].gemerkt) askInline(einzig[0]);

  function askInline(p) {
    const erstes = !p.geschuetzt;
    const pw = el('input', { type: 'password', placeholder: erstes ? 'Umbrel-Standardpasswort' : 'Passwort', autocomplete: 'current-password' });
    const fehler = el('p', { class: 'fehler' });
    const merk = merkenBox();
    const form = el('form', { class: 'personwahl-pw', onsubmit: async (e) => {
      e.preventDefault();
      try {
        await api.choosePerson(p.id, pw.value, merk.input.checked);
        location.hash = '';
        location.reload();
      } catch (err) {
        fehler.textContent = err.message;
        pw.select();
      }
    } },
    el('div', { class: 'personwahl-wer' }, avatar(p.name), p.name),
    erstes ? el('p', { class: 'leise klein' }, 'Beim ersten Mal: das Standardpasswort, das Umbrel für Notizen erzeugt: im Umbrel lange auf das Notizen-Symbol drücken (am Rechner Rechtsklick) → Einstellungen → Standard-Zugangsdaten. Danach legst du ein eigenes Passwort fest.') : '',
    pw, merk.label, fehler,
    el('div', { class: 'zeile' },
      (state.info.personen || []).length > 1 ? el('button', { type: 'button', onclick: showPersonPicker }, 'Zurück') : '',
      el('button', { type: 'submit', class: 'primaer' }, 'Anmelden')),
    !erstes && state.info.strikt ? el('details', { class: 'leise klein' }, el('summary', {}, 'Passwort vergessen?'),
      'Mit dem Standardpasswort kommst du immer hinein und kannst dann ein neues Passwort festlegen. Du findest es im Umbrel: lange auf das Notizen-Symbol drücken (am Rechner Rechtsklick) → Einstellungen → Standard-Zugangsdaten.') : '');
    box.querySelector('.personwahl-liste').replaceWith(form);
    pw.focus();
  }
}

function showOwnPassword() {
  document.body.classList.add('personwahl');
  const p = state.info.person;
  const neu = el('input', { type: 'password', placeholder: 'Neues Passwort', autocomplete: 'new-password' });
  const neu2 = el('input', { type: 'password', placeholder: 'Wiederholen', autocomplete: 'new-password' });
  const fehler = el('p', { class: 'fehler' });
  document.body.append(el('div', { id: 'personwahl' },
    el('div', { class: 'personwahl-karte' },
      el('img', { src: 'icon.svg', alt: '' }),
      el('h1', {}, `Hallo ${p.name}!`),
      el('p', { class: 'leise' }, 'Lege jetzt dein eigenes Passwort fest. Damit meldest du dich künftig an, und niemand sonst kommt an deine Notizen.'),
      el('form', { class: 'personwahl-pw', onsubmit: async (e) => {
        e.preventDefault();
        if (neu.value !== neu2.value) {
          fehler.textContent = 'Die beiden Passwörter sind verschieden.';
          return;
        }
        try {
          await api.setPassword(p.id, neu.value);
          location.reload();
        } catch (err) {
          fehler.textContent = err.message;
        }
      } }, neu, neu2, fehler, el('div', { class: 'zeile' }, el('button', { type: 'submit', class: 'primaer' }, 'Passwort speichern'))))));
  neu.focus();
}

function merkenBox() {
  const input = el('input', { type: 'checkbox' });
  const label = el('label', { class: 'merken' }, input, ' Auf diesem Gerät merken',
    el('small', { class: 'leise' }, 'Dann wechselst du hier ohne Passwort zu dieser Person. Nicht auf Geräten, die andere mitbenutzen. „Abmelden“ vergisst es wieder.'));
  return { input, label };
}

const avatar = (name) => el('span', { class: 'avatar' }, name.slice(0, 1).toUpperCase());

async function askPassword(p) {
  const pw = el('input', { type: 'password', placeholder: p.geschuetzt ? 'Passwort' : 'Umbrel-Standardpasswort', autocomplete: 'current-password' });
  const merk = merkenBox();
  const ok = await dialog({
    title: `Zu „${p.name}“ wechseln`,
    body: el('div', { class: 'pw-form' }, pw, merk.label),
    buttons: [{ label: 'Abbrechen', value: false }, { label: 'Anmelden', value: true, primary: true }],
    onOpen: (close) => {
      pw.focus();
      pw.addEventListener('keydown', (e) => e.key === 'Enter' && close(true));
    },
  });
  return ok ? { passwort: pw.value, merken: merk.input.checked } : null;
}

async function choosePerson(id) {
  const p = (state.info.personen || []).find((x) => x.id === id);
  let antwort = { passwort: '', merken: false };
  if ((p?.geschuetzt || state.info.strikt) && !p?.gemerkt) {
    antwort = await askPassword(p);
    if (antwort == null) return;
  }
  await flushSave();
  try {
    await api.choosePerson(id, antwort.passwort, antwort.merken);
  } catch (e) {
    fail(e);
    return;
  }
  if (state.display) exitDisplay();
  location.hash = '';
  location.reload();
}

async function logout() {
  await flushSave();
  try {
    await api.logout();
  } catch (e) {
    fail(e);
    return;
  }
  if (state.display) exitDisplay();
  location.hash = '';
  location.reload();
}

async function passwordDialog(p, istIch) {
  const alt = p.geschuetzt ? el('input', { type: 'password', autocomplete: 'current-password' }) : null;
  const neu = el('input', { type: 'password', autocomplete: 'new-password' });
  const neu2 = el('input', { type: 'password', autocomplete: 'new-password' });
  const v = await dialog({
    title: p.geschuetzt ? 'Passwort ändern' : `Passwort für „${p.name}“`,
    body: el('div', { class: 'pw-form' },
      el('p', { class: 'leise klein' }, istIch
        ? 'Mit Passwort kann niemand sonst zu dir wechseln. Auf diesem Gerät bleibst du angemeldet; ein neues Passwort meldet alle anderen Geräte ab.'
        : `„${p.name}“ braucht dann beim Wechseln dieses Passwort. Ändern kann es danach nur ${p.name} selbst.`),
      alt ? el('label', {}, state.info.strikt ? 'Bisheriges Passwort (oder Umbrel-Standardpasswort)' : 'Bisheriges Passwort', alt) : '',
      el('label', {}, 'Neues Passwort', neu),
      el('label', {}, 'Neues Passwort wiederholen', neu2)),
    buttons: [
      { label: 'Abbrechen', value: false },
      ...(p.geschuetzt && !state.info.strikt ? [{ label: 'Passwort entfernen', value: 'weg', danger: true }] : []),
      { label: 'Speichern', value: 'ok', primary: true },
    ],
    onOpen: () => (alt || neu).focus(),
  });
  if (v) {
    try {
      if (v === 'ok') {
        if (!neu.value) throw new ApiError(0, { detail: 'Bitte ein neues Passwort eingeben.' });
        if (neu.value !== neu2.value) throw new ApiError(0, { detail: 'Die beiden Passwörter sind verschieden.' });
        await api.setPassword(p.id, neu.value, alt?.value || '');
        toast('Passwort gespeichert');
      } else {
        await api.setPassword(p.id, '', alt?.value || '');
        toast('Passwort entfernt');
      }
      state.info = await api.state();
      renderPersonChip();
    } catch (e) {
      fail(e);
    }
  }
  openSettings().catch(fail);
}

function renderPersonChip() {
  const leute = state.info?.personen || [];
  const chip = $('#person-chip');
  chip.hidden = leute.length < 2 && !state.info?.abmelden;
  if (chip.hidden) return;
  const name = state.info.person?.name || '';
  chip.replaceChildren(avatar(name), el('span', {}, name), el('span', { class: 'leise' }, '▾'));
}
$('#person-chip').addEventListener('click', (e) => {
  const cur = state.info?.person?.id;
  showMenu(e.currentTarget, [
    ...(state.info?.personen || []).filter((p) => p.id !== cur).map((p) => ({ label: `Zu „${p.name}“ wechseln`, run: () => choosePerson(p.id) })),
    { label: 'Personen verwalten …', run: () => openSettings().catch(fail) },
    ...(state.info?.abmelden ? [{ label: 'Abmelden', run: logout }] : []),
  ]);
});

window.addEventListener('hashchange', () => onRoute().catch(fail));
init();
