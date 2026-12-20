// Obsidian-Links ([[Seite]], [[Seite|Text]], ![[bild.png]]) für den Editor.
// Beim Laden werden sie zu normalen Links auf „#w:Ziel“ (Bilder/Einbettungen „#we:“) –
// ein Sprungziel, damit der Editor den Link nicht als unsicher verwirft –
// beim Speichern wieder zurück. In der Datei steht also weiter [[…]].

const WIKI = /(!?)\[\[([^\[\]|#\n]*)(#[^\[\]|\n]*)?(\|[^\[\]\n]*)?\]\]/g;
const IMAGE = /\.(png|jpe?g|gif|webp|svg|avif|bmp|heic)$/i;

const enc = (s) => encodeURIComponent(s).replace(/%2F/g, '/');
const dec = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};
const escText = (s) => s.replace(/([\\[\]])/g, '\\$1');
const unescText = (s) => s.replace(/\\([\\`*_{}[\]()#+\-.!|<>~])/g, '$1');

/** fn nur auf Text außerhalb von Code-Blöcken und `Code` anwenden. */
function outsideCode(text, fn) {
  const out = [];
  const lines = text.split(/(?<=\n)/);
  let inFence = null;
  let buf = '';
  const flush = () => {
    if (!buf) return;
    out.push(buf.split(/(`[^`\n]*`)/).map((part, i) => (i % 2 ? part : fn(part))).join(''));
    buf = '';
  };
  for (const line of lines) {
    const m = line.match(/^\s*(```|~~~)/);
    if (m && (!inFence || m[1] === inFence)) {
      if (!inFence) {
        flush();
        inFence = m[1];
      } else inFence = null;
      out.push(line);
      continue;
    }
    if (inFence) out.push(line);
    else buf += line;
  }
  flush();
  return out.join('');
}

export const hasWiki = (text) => /\[\[[^\]\n]+\]\]/.test(text);

/** [[…]] → Markdown-Links mit wiki:-Schema (für den Editor). */
export function toEditor(text) {
  if (!hasWiki(text)) return text;
  return outsideCode(text, (s) =>
    s.replace(WIKI, (all, bang, target, anchor = '', alias = '') => {
      const t = target + anchor;
      const shown = alias ? alias.slice(1) : t;
      if (bang && IMAGE.test(target)) return `![${escText(alias ? alias.slice(1) : '')}](#w:${enc(t)})`;
      const scheme = bang ? 'we' : 'w';
      return `[${escText(shown)}](#${scheme}:${enc(t)})`;
    }),
  );
}

const BACK = /(!?)\[((?:\\.|[^\]\\])*)\]\(<?#(we?):([^)\s>]*)>?\)/g;

/** Markdown aus dem Editor → [[…]] wie in der Datei. */
export function fromEditor(md) {
  if (!md.includes('](#w')) return md;
  return outsideCode(md, (s) =>
    s.replace(BACK, (all, bang, text, scheme, href) => {
      const t = dec(href);
      const label = unescText(text);
      if (bang) return `![[${t}${label ? '|' + label : ''}]]`;
      const prefix = scheme === 'we' ? '!' : '';
      return label && label !== t ? `${prefix}[[${t}|${label}]]` : `${prefix}[[${t}]]`;
    }),
  );
}

/** Ziel eines wiki:-Links (ohne Abschnitt). */
export function wikiTarget(href) {
  const m = href.match(/^#we?:(.*)$/);
  if (!m) return null;
  return dec(m[1]).split('#')[0];
}
