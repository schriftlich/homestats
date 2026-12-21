// Plan-Ansicht: Seiten mit „ansicht: woche“ als Wochenraster, Kette und Stundenbilanz.
// Quelle bleibt die Markdown-Datei – hier wird nur angezeigt, nie geschrieben.
//
// Format (siehe auch KI-Regeln in mcp.py):
//   ---
//   ansicht: woche
//   bereiche: [Zott blau, Verlag grün, Diakon violett, Familie orange]
//   soll: [Zott 36-40, Verlag 6-8, Diakon 3-4]
//   ---
//   | Zeit        | Mo   | Di   | … | So |      → Wochenraster
//   | 05:00–06:00 | Stille Zeit | … |
//   | Tag | Blöcke |                            → Kette
//   | Mo  | Buchstudium A, Bewegung |
//   | Block | Bereich | Dauer | … |             → Blöcke
import * as fm from './frontmatter.js';

const COLORS = {
  blau: '#3b7dd8', grün: '#2f9a5c', gruen: '#2f9a5c', violett: '#8a5cc7', lila: '#8a5cc7',
  orange: '#e0802a', türkis: '#1f9fa6', tuerkis: '#1f9fa6', rosa: '#d0578f', pink: '#d0578f',
  gelb: '#c9a321', braun: '#9a6b43', rot: '#cf4436', grau: '#7d7d7d',
  blue: '#3b7dd8', green: '#2f9a5c', purple: '#8a5cc7', teal: '#1f9fa6', yellow: '#c9a321',
  brown: '#9a6b43', red: '#cf4436', gray: '#7d7d7d', grey: '#7d7d7d',
};
const AUTO = ['blau', 'grün', 'violett', 'orange', 'türkis', 'rosa', 'gelb', 'braun', 'rot', 'grau'];
const DAYS = ['mo', 'di', 'mi', 'do', 'fr', 'sa', 'so'];
const DAY_NAMES = ['Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag', 'Sonntag'];
const DITTO = /^(″|〃|"|\^|''|dito|ditto)$/i;
const EMPTY = /^(—|–|-|\.|…)?$/;

export function isPlan(yaml) {
  const p = fm.parse(yaml || '').find((x) => x.key.toLowerCase() === 'ansicht');
  return !!p && /^(woche|wochenplan|plan)$/i.test(p.values[0] || '');
}

// --- Einlesen --------------------------------------------------------------------

function settings(yaml) {
  const props = fm.parse(yaml || '');
  const get = (k) => props.find((x) => x.key.toLowerCase() === k)?.values || [];
  const areas = get('bereiche').map((v, i) => {
    const words = v.trim().split(/\s+/);
    const last = words[words.length - 1].toLowerCase();
    const named = words.length > 1 && COLORS[last];
    const name = named ? words.slice(0, -1).join(' ') : v.trim();
    return { name, color: named ? COLORS[last] : COLORS[AUTO[i % AUTO.length]] };
  });
  const targets = get('soll').map((v) => {
    const m = v.match(/^(.*?)\s+(\d+(?:[.,]\d+)?)(?:\s*[-–]\s*(\d+(?:[.,]\d+)?))?\s*h?$/i);
    if (!m) return null;
    const lo = parseFloat(m[2].replace(',', '.'));
    const hi = m[3] ? parseFloat(m[3].replace(',', '.')) : lo;
    return { name: m[1].trim(), lo, hi };
  }).filter(Boolean);
  return { areas, targets };
}

/** Inline-Markdown zu Klartext. */
export function plain(s) {
  return s
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/!?\[\[([^\]|]*)\|([^\]]*)\]\]/g, '$2')
    .replace(/!?\[\[([^\]]*)\]\]/g, (_, t) => t.split('/').pop())
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(\*|_)(\S.*?)\1/g, '$2')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\\([\\|*_[\]#])/g, '$1')
    .trim();
}

function cells(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => plain(c.trim()));
}

/** Text → Blöcke: Überschriften, Tabellen, Textabsätze (Code bleibt außen vor). */
export function blocks(body) {
  const out = [];
  const lines = body.split(/\r?\n/);
  let fence = null;
  let text = [];
  const flushText = () => {
    if (text.some((l) => l.trim())) out.push({ type: 'text', lines: text });
    text = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const f = line.match(/^\s*(```|~~~)/);
    if (f) {
      fence = fence ? (f[1] === fence ? null : fence) : f[1];
      continue;
    }
    if (fence) continue;
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      flushText();
      out.push({ type: 'heading', level: h[1].length, text: plain(h[2]) });
      continue;
    }
    if (/^\s*\|/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
      flushText();
      const head = cells(line);
      const rows = [];
      i += 2;
      while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(cells(lines[i++]));
      i--;
      out.push({ type: 'table', kind: kindOf(head), head, rows });
      continue;
    }
    text.push(line);
  }
  flushText();
  return out;
}

function kindOf(head) {
  const first = (head[0] || '').toLowerCase();
  if (/^(zeit|uhrzeit|uhr)$/.test(first) && head.length > 1) return 'raster';
  if (/^(tag|wochentag)$/.test(first)) return 'kette';
  if (/^(block|blöcke|bloecke)$/.test(first)) return 'bloecke';
  return 'tabelle';
}

const minutes = (h, m) => +h * 60 + +m;
function times(s) {
  const all = [...s.matchAll(/(\d{1,2})[:.](\d{2})/g)].map((m) => minutes(m[1], m[2]));
  if (!all.length) {
    const h = s.match(/^(\d{1,2})\s*(uhr)?$/i);
    if (h) return [minutes(h[1], 0)];
  }
  return all;
}
const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const dayIndex = (name) => DAYS.indexOf(name.trim().slice(0, 2).toLowerCase());

/** Bereich eines Eintrags: „Zott“, „Zott: Meeting“, „Zott – Meeting“ … */
function areaOf(text, areas) {
  const t = text.toLowerCase();
  let best = null;
  for (const a of areas) {
    const n = a.name.toLowerCase();
    if ((t === n || (t.startsWith(n) && /^[\s:–—\-(/,]/.test(t.slice(n.length)))) && (!best || n.length > best.name.length)) best = a;
  }
  return best;
}
function labelOf(text, area) {
  if (!area) return text;
  const rest = text.slice(area.name.length).replace(/^\s*[:–—-]\s*/, '').trim();
  return rest || area.name;
}

function raster(table, areas) {
  const slots = table.rows.map((r) => ({ t: times(r[0] || ''), cells: r.slice(1) })).filter((s) => s.t.length);
  slots.forEach((s, i) => {
    s.start = s.t[0];
    s.end = s.t[1] ?? slots[i + 1]?.t[0] ?? s.start + 60;
    if (s.end <= s.start) s.end = s.start + 30;
  });
  const days = table.head.slice(1).map((name, j) => {
    const items = [];
    let prev = null;
    for (const s of slots) {
      const raw = (s.cells[j] || '').trim();
      if (EMPTY.test(raw)) {
        prev = null;
        continue;
      }
      if (prev && (DITTO.test(raw) || raw === prev.text) && prev.end === s.start) {
        prev.end = s.end;
        continue;
      }
      if (DITTO.test(raw)) continue;
      const area = areaOf(raw, areas);
      prev = { text: raw, label: labelOf(raw, area), area, start: s.start, end: s.end };
      items.push(prev);
    }
    return { name, idx: dayIndex(name), items };
  });
  const all = days.flatMap((d) => d.items);
  const from = Math.floor(Math.min(...slots.map((s) => s.start)) / 60) * 60;
  const to = Math.ceil(Math.max(...slots.map((s) => s.end)) / 60) * 60;
  return { days, from, to, all };
}

// --- Anzeige -----------------------------------------------------------------------

/**
 * box: Container; yaml/body: Seiteninhalt; el: DOM-Helfer.
 * opts: {onPrint}
 */
export function renderPlan(box, yaml, body, el, opts = {}) {
  const { areas, targets } = settings(yaml);
  const parts = blocks(body);
  const tables = parts.filter((b) => b.type === 'table');
  const rasters = tables.filter((t) => t.kind === 'raster').map((t) => ({ t, r: raster(t, areas) }));
  const blockTable = tables.find((t) => t.kind === 'bloecke');
  const today = (new Date().getDay() + 6) % 7;

  // Blockname → Bereich (aus der Blöcke-Tabelle, Spalte „Bereich“)
  const blockArea = new Map();
  if (blockTable) {
    const col = blockTable.head.findIndex((h) => /^bereich/i.test(h));
    for (const r of blockTable.rows) {
      const a = col > 0 ? areaOf(r[col] || '', areas) : areaOf(r[0] || '', areas);
      if (r[0]) blockArea.set(r[0].toLowerCase(), a);
    }
  }
  const colorStyle = (a) => (a ? `--c:${a.color}` : '--c:var(--leise)');

  // Stunden je Bereich
  const hours = new Map();
  for (const { r } of rasters) for (const it of r.all) if (it.area) hours.set(it.area.name, (hours.get(it.area.name) || 0) + (it.end - it.start) / 60);
  const fmtH = (h) => (Math.round(h * 10) / 10).toLocaleString('de-DE') + ' h';

  const legend = areas.length
    ? el('div', { class: 'plan-legende' }, areas.map((a) => el('span', { class: 'plan-chip', style: colorStyle(a) },
        a.name, hours.has(a.name) ? el('small', {}, ' ' + fmtH(hours.get(a.name))) : '')))
    : '';

  const bilanz = targets.length && rasters.length
    ? el('section', { class: 'plan-bilanz' }, el('h3', {}, 'Stundenbilanz'),
        targets.map((t) => {
          const ist = hours.get(areas.find((a) => a.name.toLowerCase() === t.name.toLowerCase())?.name) || 0;
          const max = Math.max(t.hi, ist) * 1.15 || 1;
          const area = areas.find((a) => a.name.toLowerCase() === t.name.toLowerCase());
          const lage = ist < t.lo ? 'unter' : ist > t.hi ? 'ueber' : 'im';
          return el('div', { class: 'bilanz-zeile' },
            el('span', { class: 'bilanz-name' }, t.name),
            el('div', { class: 'bilanz-balken', style: colorStyle(area) },
              el('div', { class: 'bilanz-soll', style: `left:${(t.lo / max) * 100}%;width:${(Math.max(t.hi - t.lo, 0.15) / max) * 100}%` }),
              el('div', { class: 'bilanz-ist', style: `width:${(ist / max) * 100}%` })),
            el('span', { class: 'bilanz-wert ' + lage },
              fmtH(ist), el('small', {}, ` / ${t.lo === t.hi ? t.lo : `${t.lo}–${t.hi}`} h`)));
        }))
    : '';

  const renderRaster = ({ r }) => {
    if (!r.days.length || !isFinite(r.from)) return el('p', { class: 'leise' }, 'Das Raster enthält keine Uhrzeiten.');
    let shown = r.days.findIndex((d) => d.idx === today);
    if (shown < 0) shown = 0;
    const grid = el('div', { class: 'raster', style: `--spalten:${r.days.length};--dauer:${r.to - r.from}` });
    const tabs = el('div', { class: 'raster-tage' });
    const select = (i) => {
      shown = i;
      grid.querySelectorAll('[data-tag]').forEach((x) => x.classList.toggle('gewaehlt', +x.dataset.tag === i));
      tabs.querySelectorAll('button').forEach((b, j) => b.classList.toggle('aktiv', j === i));
    };
    r.days.forEach((d, i) => tabs.append(el('button', { type: 'button', onclick: () => select(i) }, d.name.slice(0, 2))));
    grid.append(el('div', { class: 'raster-ecke' }));
    r.days.forEach((d, i) => grid.append(el('div', { class: 'raster-kopf' + (d.idx === today ? ' heute' : ''), 'data-tag': i },
      d.idx >= 0 && d.name.trim().length <= 3 ? DAY_NAMES[d.idx] : d.name)));
    const axis = el('div', { class: 'raster-achse' });
    for (let m = r.from; m <= r.to; m += 60) axis.append(el('span', { style: `top:calc(${m - r.from} * var(--ppm))` }, hhmm(m)));
    grid.append(axis);
    const now = new Date();
    const nowMin = now.getHours() * 60 + now.getMinutes();
    r.days.forEach((d, i) => {
      const col = el('div', { class: 'raster-tag' + (d.idx === today ? ' heute' : ''), 'data-tag': i });
      for (let m = r.from + 60; m < r.to; m += 60) col.append(el('i', { class: 'linie', style: `top:calc(${m - r.from} * var(--ppm))` }));
      for (const it of d.items) {
        const len = it.end - it.start;
        col.append(el('div', {
          class: 'raster-block' + (len < 45 ? ' kurz' : '') + (d.idx === today && it.start <= nowMin && nowMin < it.end ? ' laeuft' : ''),
          style: `${colorStyle(it.area)};top:calc(${it.start - r.from} * var(--ppm));height:calc(${len} * var(--ppm))`,
          title: `${hhmm(it.start)}–${hhmm(it.end)}  ${it.text}`,
        }, el('strong', {}, it.label), el('small', {}, `${hhmm(it.start)}–${hhmm(it.end)}${it.area && it.label !== it.area.name ? ' · ' + it.area.name : ''}`)));
      }
      if (d.idx === today && nowMin > r.from && nowMin < r.to) col.append(el('i', { class: 'jetzt', style: `top:calc(${nowMin - r.from} * var(--ppm))` }));
      grid.append(col);
    });
    select(shown);
    return el('div', { class: 'raster-box' }, tabs, grid);
  };

  const chip = (name) => {
    const a = blockArea.get(name.toLowerCase()) ?? areaOf(name, areas);
    return el('span', { class: 'plan-chip', style: colorStyle(a) }, name);
  };

  const renderKette = (t) => el('div', { class: 'kette' }, t.rows.filter((r) => r[0]).map((r) => {
    const items = r.slice(1).join(',').split(/[,;·\n]+/).map((x) => x.trim()).filter((x) => x && !EMPTY.test(x));
    const idx = dayIndex(r[0]);
    return el('div', { class: 'kette-tag' + (idx === today ? ' heute' : '') + (items.length ? '' : ' leer') },
      el('div', { class: 'kette-name' }, idx >= 0 && r[0].trim().length <= 3 ? DAY_NAMES[idx] : r[0]),
      items.length ? el('div', { class: 'kette-chips' }, items.map(chip)) : el('div', { class: 'kette-frei' }, '—'));
  }));

  const renderBloecke = (t) => el('div', { class: 'bloecke' }, t.rows.filter((r) => r[0]).map((r) => {
    const a = blockArea.get(r[0].toLowerCase());
    return el('div', { class: 'block-karte', style: colorStyle(a) },
      el('strong', {}, r[0]),
      el('dl', {}, t.head.slice(1).map((h, j) => (r[j + 1] ? [el('dt', {}, h), el('dd', {}, r[j + 1])] : null))));
  }));

  const renderTable = (t) => el('table', { class: 'plan-tabelle' },
    el('thead', {}, el('tr', {}, t.head.map((h) => el('th', {}, h)))),
    el('tbody', {}, t.rows.map((r) => el('tr', {}, t.head.map((_, j) => el('td', {}, r[j] || ''))))));

  const renderText = (b) => {
    const out = [];
    let list = null;
    let para = [];
    const flush = () => {
      if (para.length) out.push(el('p', {}, para.join(' ')));
      para = [];
    };
    for (const raw of b.lines) {
      const li = raw.match(/^\s*(?:[-*+]|\d+[.)])\s+(\[( |x|X)\]\s+)?(.*)$/);
      if (li) {
        flush();
        if (!list) out.push((list = el('ul', { class: 'plan-liste' })));
        list.append(el('li', { class: li[1] ? (li[2] === ' ' ? 'offen' : 'fertig') : '' }, plain(li[3])));
        continue;
      }
      list = null;
      if (!raw.trim() || /^\s*(---|\*\*\*|___)\s*$/.test(raw)) flush();
      else para.push(plain(raw.replace(/^>\s?/, '')));
    }
    flush();
    return out;
  };

  // Kopfzeile der Vollbild-Anzeige: Uhrzeit, jetzt, danach, heute in der Kette
  function focusBar() {
    const now = new Date();
    const nowMin = now.getHours() * 60 + now.getMinutes();
    const day = rasters.map(({ r }) => r.days.find((d) => d.idx === today)).find(Boolean);
    const items = day ? day.items : [];
    const cur = items.find((it) => it.start <= nowMin && nowMin < it.end);
    const next = items.filter((it) => it.start > nowMin).sort((a, b) => a.start - b.start)[0];
    const kette = tables.find((t) => t.kind === 'kette');
    const ketteHeute = kette?.rows.find((r) => dayIndex(r[0] || '') === today);
    const ketteItems = ketteHeute ? ketteHeute.slice(1).join(',').split(/[,;·\n]+/).map((x) => x.trim()).filter((x) => x && !EMPTY.test(x)) : null;
    const rest = (m) => {
      const h = Math.floor(m / 60);
      return h ? `noch ${h} h ${String(m % 60).padStart(2, '0')} min` : `noch ${m} min`;
    };
    const slot = (title, it, extra) => el('div', { class: 'fokus-feld' + (it ? '' : ' leer'), style: it ? colorStyle(it.area) : '' },
      el('small', {}, title),
      it ? [el('strong', {}, it.label), el('span', {}, `${hhmm(it.start)}–${hhmm(it.end)}${it.area && it.label !== it.area.name ? ' · ' + it.area.name : ''}${extra ? ' · ' + extra : ''}`)]
        : el('strong', {}, '—'));
    return el('div', { class: 'fokus' },
      el('div', { class: 'fokus-uhr' },
        el('strong', {}, now.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })),
        el('span', {}, now.toLocaleDateString('de-DE', { weekday: 'long', day: 'numeric', month: 'long' }))),
      rasters.length ? [slot('Jetzt', cur, cur ? rest(cur.end - nowMin) : ''), slot('Danach', next)] : '',
      ketteItems ? el('div', { class: 'fokus-feld fokus-kette' }, el('small', {}, 'Heute in der Kette'),
        ketteItems.length ? el('div', { class: 'kette-chips' }, ketteItems.map(chip)) : el('strong', {}, '—')) : '');
  }

  const content = parts.map((b) => {
    if (b.type === 'heading') return el(b.level <= 2 ? 'h2' : 'h3', { class: 'plan-titel' }, b.text);
    if (b.type === 'text') return renderText(b);
    if (b.kind === 'raster') return renderRaster(rasters.find((x) => x.t === b));
    if (b.kind === 'kette') return renderKette(b);
    if (b.kind === 'bloecke') return renderBloecke(b);
    return el('div', { class: 'plan-tabelle-wrap' }, renderTable(b));
  });

  box.replaceChildren(
    opts.display ? focusBar() : '',
    el('div', { class: 'plan-kopf' }, legend,
      el('div', { class: 'plan-knoepfe' },
        opts.onDisplay ? el('button', { type: 'button', class: 'plan-druck plan-vollbild', onclick: opts.onDisplay, title: 'Als Anzeige im Vollbild' }, '⛶ Vollbild') : '',
        el('button', { type: 'button', class: 'plan-druck', onclick: () => window.print(), title: 'Drucken (A4 quer)' }, 'Drucken'))),
    bilanz,
    ...content.flat(Infinity),
  );
  if (!tables.length) {
    box.append(el('p', { class: 'leise' }, 'Für die Plan-Ansicht fehlt noch eine Tabelle (z. B. „| Zeit | Mo | Di | … |“).'));
  }
}
