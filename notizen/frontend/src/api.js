// Kleine Hülle um fetch: JSON hin und zurück, Fehlertext aus „detail“.

export class ApiError extends Error {
  constructor(status, data) {
    super((data && data.detail) || `Fehler ${status}`);
    this.status = status;
    this.data = data || {};
  }
}

async function request(method, url, body) {
  const opts = { method, headers: {} };
  if (body instanceof FormData) {
    opts.body = body;
  } else if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* leer */
  }
  // Abgemeldet (z. B. Passwort auf einem anderen Gerät geändert): neu laden zeigt die Auswahl
  if (res.status === 401 && data?.waehlen) location.reload();
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

const q = (params) => '?' + new URLSearchParams(params).toString();

export const api = {
  state: () => request('GET', 'api/state'),
  tree: () => request('GET', 'api/tree'),
  pages: () => request('GET', 'api/pages'),
  page: (path) => request('GET', 'api/page' + q({ path })),
  meta: (path) => request('GET', 'api/page/meta' + q({ path })),
  save: (path, content, base_mtime) => request('PUT', 'api/page', { path, content, base_mtime }),
  create: (title, parent = '', template = null) => request('POST', 'api/page', { title, parent, template }),
  rename: (path, title) => request('POST', 'api/page/rename', { path, title }),
  move: (path, parent) => request('POST', 'api/page/move', { path, parent }),
  remove: (path) => request('DELETE', 'api/page' + q({ path })),
  search: (text, tag) => request('GET', 'api/search' + q(tag ? { q: text, tag } : { q: text })),
  resolve: (target, src) => request('GET', 'api/resolve' + q({ target, src })),
  table: (path) => request('GET', 'api/table' + q({ path })),
  tags: () => request('GET', 'api/tags'),
  properties: () => request('GET', 'api/properties'),
  templates: () => request('GET', 'api/templates'),
  history: (path) => request('GET', 'api/history' + q({ path })),
  historyItem: (path, id) => request('GET', 'api/history/item' + q({ path, id })),
  historyRestore: (path, id) => request('POST', 'api/history/restore', { path, id }),
  trash: () => request('GET', 'api/trash'),
  trashRestore: (id) => request('POST', 'api/trash/restore', { id }),
  trashPurge: (id = null) => request('POST', 'api/trash/purge', { id }),
  capture: (text) => request('POST', 'api/capture', { text }),
  favorite: (path, on) => request('POST', 'api/favorites', { path, on }),
  tasks: () => request('GET', 'api/tasks'),
  tasksBis: (bis) => request('GET', 'api/tasks' + q({ bis })),
  setTask: (path, line, text, done) => request('POST', 'api/task', { path, line, text, done }),
  journal: () => request('POST', 'api/journal', {}),
  upload: (page, file) => {
    const fd = new FormData();
    fd.append('page', page);
    fd.append('file', file);
    return request('POST', 'api/upload', fd);
  },
  persons: () => request('GET', 'api/personen'),
  addPerson: (name, notes_dir, passwort = '') => request('POST', 'api/personen', { name, notes_dir, passwort }),
  choosePerson: (id, passwort = '', merken = false) => request('POST', 'api/person/waehlen', { id, passwort, merken }),
  setPassword: (id, neu, alt = '') => request('POST', 'api/person/passwort', { id, neu, alt }),
  logout: () => request('POST', 'api/person/abmelden'),
  renamePerson: (id, name) => request('POST', 'api/person/umbenennen', { id, name }),
  deletePerson: (id) => request('DELETE', 'api/personen/' + encodeURIComponent(id)),
  folders: (path) => request('GET', 'api/folders' + q({ path })),
  settings: (body) => request('POST', 'api/settings', body),
  tokens: () => request('GET', 'api/tokens'),
  newToken: (name) => request('POST', 'api/tokens', { name }),
  deleteToken: (id) => request('DELETE', 'api/tokens/' + encodeURIComponent(id)),
};
