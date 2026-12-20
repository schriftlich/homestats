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
  create: (title, parent = '') => request('POST', 'api/page', { title, parent }),
  rename: (path, title) => request('POST', 'api/page/rename', { path, title }),
  move: (path, parent) => request('POST', 'api/page/move', { path, parent }),
  remove: (path) => request('DELETE', 'api/page' + q({ path })),
  search: (text) => request('GET', 'api/search' + q({ q: text })),
  tasks: () => request('GET', 'api/tasks'),
  setTask: (path, line, text, done) => request('POST', 'api/task', { path, line, text, done }),
  journal: () => request('POST', 'api/journal', {}),
  upload: (page, file) => {
    const fd = new FormData();
    fd.append('page', page);
    fd.append('file', file);
    return request('POST', 'api/upload', fd);
  },
  folders: (path) => request('GET', 'api/folders' + q({ path })),
  settings: (body) => request('POST', 'api/settings', body),
  tokens: () => request('GET', 'api/tokens'),
  newToken: (name) => request('POST', 'api/tokens', { name }),
  deleteToken: (id) => request('DELETE', 'api/tokens/' + encodeURIComponent(id)),
};
