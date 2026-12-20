// YAML-Frontmatter (Eigenschaften wie in Obsidian): abtrennen, anzeigen, wieder zusammensetzen.
// Der YAML-Text bleibt unverändert, solange man ihn nicht selbst bearbeitet.

const FM = /^---[ \t]*\r?\n([\s\S]*?)\r?\n?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

/** Text → { raw, yaml, body } ; raw = kompletter Kopf samt Trennern (oder ''). */
export function split(text) {
  const m = text.match(FM);
  if (!m) return { raw: '', yaml: null, body: text };
  return { raw: m[0], yaml: m[1], body: text.slice(m[0].length) };
}

/** Kopf neu bauen, wenn der YAML-Text bearbeitet wurde. */
export function build(yaml) {
  const y = yaml.replace(/\s+$/, '');
  return y ? `---\n${y}\n---\n` : '';
}

const unquote = (v) => {
  v = v.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) return v.slice(1, -1);
  return v;
};

/** Einfache Lesart für die Anzeige: [{key, values: [...]}]. Kein vollständiger YAML-Parser. */
export function parse(yaml) {
  const out = [];
  const lines = yaml.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^([^\s#-][^:]*):\s*(.*)$/);
    if (!m) continue;
    const key = m[1].trim();
    let val = m[2].trim();
    let values;
    if (val === '' || val === '|' || val === '>') {
      values = [];
      while (i + 1 < lines.length && /^\s+(-\s+)?\S/.test(lines[i + 1])) {
        i++;
        values.push(unquote(lines[i].replace(/^\s+(-\s+)?/, '')));
      }
    } else if (val.startsWith('[') && val.endsWith(']')) {
      values = val.slice(1, -1).split(',').map(unquote).filter((v) => v !== '');
    } else {
      values = [unquote(val)];
    }
    out.push({ key, values: values.filter((v) => v !== '') });
  }
  return out;
}
