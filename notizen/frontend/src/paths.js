// Pfade und relative Links zwischen Seiten (gleiche Regeln wie im Backend).

export const encodePath = (p) => p.split('/').map(encodeURIComponent).join('/');

export const titleOf = (p) => {
  const name = p.split('/').pop();
  return name.endsWith('.md') ? name.slice(0, -3) : name;
};

export const isExternal = (href) => /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//');

/** Link-Ziel relativ zur Seite → Pfad im Notizen-Ordner (ohne Anker), sonst null. */
export function resolveHref(fromPath, href) {
  if (!href || isExternal(href) || href.startsWith('#') || href.startsWith('/')) return null;
  const clean = href.replace(/^<|>$/g, '');
  const u = new URL(clean, 'http://n/' + encodePath(fromPath));
  try {
    return decodeURIComponent(u.pathname.slice(1));
  } catch {
    return u.pathname.slice(1);
  }
}

export function encodeHref(rel) {
  return rel.replace(/[ %()<>#?[\]]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
}

/** Relativer Link von einer Seite zu einer anderen. */
export function relHref(fromPath, toPath) {
  const from = fromPath.split('/').slice(0, -1);
  const to = toPath.split('/');
  let i = 0;
  while (i < from.length && i < to.length - 1 && from[i] === to[i]) i++;
  const up = from.length - i;
  return encodeHref('../'.repeat(up) + to.slice(i).join('/'));
}

/** „Projekte/Haus.md“ → ["Projekte.md", "Projekte/Haus.md"] (mögliche Elternseiten). */
export function ancestors(path) {
  const parts = path.split('/');
  const out = [];
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join('/'));
  return out;
}
