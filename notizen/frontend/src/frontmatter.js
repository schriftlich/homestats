// YAML-Frontmatter (Eigenschaften): abtrennen, lesen und zeilenweise ändern.
// Geändert wird nur die Zeile der jeweiligen Eigenschaft; alles andere im
// YAML-Kopf (Kommentare, Reihenfolge, Schreibweise) bleibt, wie es ist.

const FM = /^---[ \t]*\r?\n([\s\S]*?)\r?\n?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;
const LIST_KEYS = new Set(['tags', 'tag', 'aliases', 'alias', 'cssclasses']);

/** Text → { raw, yaml, body } ; raw = kompletter Kopf samt Trennern (oder ''). */
export function split(text) {
  const m = text.match(FM);
  if (!m) return { raw: '', yaml: null, body: text };
  return { raw: m[0], yaml: m[1], body: text.slice(m[0].length) };
}

/** Kopf aus YAML-Text bauen. */
export function build(yaml) {
  const y = yaml.replace(/\s+$/, '');
  return y ? `---\n${y}\n---\n` : '';
}

const unquote = (v) => {
  v = v.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) return v.slice(1, -1);
  return v;
};

/** [{key, values, list, block, start, end}] – start/end sind Zeilennummern. */
export function parse(yaml) {
  const out = [];
  const lines = (yaml || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^([^\s#-][^:]*):(?:\s+(.*))?$/) || lines[i].match(/^([^\s#-][^:]*):$/);
    if (!m) continue;
    const key = m[1].trim();
    const val = (m[2] || '').trim();
    const start = i;
    let values;
    let list = false;
    let block = false;
    if (val === '' || val === '|' || val === '>') {
      values = [];
      while (i + 1 < lines.length && /^\s+(-\s+)?\S|^-\s+\S/.test(lines[i + 1])) {
        i++;
        if (/^\s*-\s+/.test(lines[i])) list = true;
        values.push(unquote(lines[i].replace(/^\s*(-\s+)?/, '')));
      }
      block = list;
      if (!values.length && LIST_KEYS.has(key.toLowerCase())) list = true;
    } else if (val.startsWith('[') && val.endsWith(']')) {
      list = true;
      values = val.slice(1, -1).split(',').map(unquote).filter((v) => v !== '');
    } else {
      values = [unquote(val)];
    }
    out.push({ key, values: values.filter((v) => v !== ''), list, block, start, end: i + 1 });
  }
  return out;
}

const needsQuotes = (v) => v === '' || /^[\s\-?:,\[\]{}#&*!|>'"%@`]|: |\s#|\s$/.test(v) || /^(True|TRUE|False|FALSE|null|yes|no|~)$/i.test(v) && !/^(true|false)$/.test(v);
const q = (v) => (needsQuotes(v) ? JSON.stringify(v) : v);

function serialize(key, values, list, block) {
  if (!list) return [values.length ? `${key}: ${q(values[0])}` : `${key}:`];
  if (block) return values.length ? [`${key}:`, ...values.map((v) => `  - ${q(v)}`)] : [`${key}: []`];
  return [`${key}: [${values.map(q).join(', ')}]`];
}

/** Eigenschaft setzen (neu oder ändern) und neuen YAML-Text zurückgeben. */
export function setProp(yaml, key, values, list = false) {
  const lines = (yaml || '').split(/\r?\n/).filter((l, i, a) => !(i === a.length - 1 && l === ''));
  const p = parse(yaml).find((x) => x.key === key);
  if (p) {
    lines.splice(p.start, p.end - p.start, ...serialize(key, values, p.list || list, p.block));
  } else {
    lines.push(...serialize(key, values, list, false));
  }
  return lines.join('\n');
}

export function removeProp(yaml, key) {
  const lines = (yaml || '').split(/\r?\n/);
  const p = parse(yaml).find((x) => x.key === key);
  if (!p) return yaml;
  lines.splice(p.start, p.end - p.start);
  return lines.join('\n');
}

export const isListKey = (key) => LIST_KEYS.has(key.toLowerCase());
