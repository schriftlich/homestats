// Eigenschaften als einfaches Formular (wie in Notion): Text, Datum, Ja/Nein, Listen.
import * as fm from './frontmatter.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_KEYS = /^(datum|date|start|ziel|ende|end|fällig|faellig|due|deadline|gelesen|erstellt|created)$/i;
const BOOL = /^(true|false)$/i;

let listCounter = 0;

/**
 * box: Container; yaml: Text oder null; opts: {el, onChange(yaml), onTag(tag), suggest(key) → [..], open}
 */
export function renderProps(box, yaml, opts) {
  const { el } = opts;
  const props = fm.parse(yaml || '');
  let current = yaml || '';
  const change = (next) => {
    current = next;
    opts.onChange(next);
  };

  const datalist = (key) => {
    const vals = opts.suggest(key) || [];
    if (!vals.length) return null;
    const id = 'vorschlag-' + ++listCounter;
    return [id, el('datalist', { id }, vals.map((v) => el('option', { value: v })))];
  };

  const rows = props.map((p) => {
    const value = p.values[0] ?? '';
    let editor;
    if (p.list) {
      const [listId, dl] = datalist(p.key) || [];
      const add = el('input', { type: 'text', class: 'neu', placeholder: '+', list: listId, 'aria-label': `${p.key} hinzufügen` });
      const commit = () => {
        const v = add.value.trim().replace(/^#/, '');
        if (!v) return;
        if (p.values.some((x) => x.toLowerCase() === v.toLowerCase())) {
          add.value = '';
          return;
        }
        change(fm.setProp(current, p.key, [...p.values, v], true));
        rerender();
      };
      add.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ',') {
          e.preventDefault();
          commit();
        }
      });
      add.addEventListener('change', commit);
      editor = el('div', { class: 'werte' },
        p.values.map((v, i) => el('span', { class: 'wert' },
          /^tags?$/i.test(p.key)
            ? el('button', { type: 'button', class: 'tag', onclick: () => opts.onTag(v) }, v)
            : el('span', {}, v),
          el('button', { type: 'button', class: 'weg', 'aria-label': `${v} entfernen`, onclick: () => {
            change(fm.setProp(current, p.key, p.values.filter((_, j) => j !== i), true));
            rerender();
          } }, '×'))),
        add, dl || '');
    } else if (BOOL.test(value)) {
      const box2 = el('input', { type: 'checkbox' });
      box2.checked = value.toLowerCase() === 'true';
      box2.addEventListener('change', () => change(fm.setProp(current, p.key, [box2.checked ? 'true' : 'false'])));
      editor = box2;
    } else if (DATE.test(value) || (!value && DATE_KEYS.test(p.key))) {
      const d = el('input', { type: 'date', value });
      d.addEventListener('change', () => change(fm.setProp(current, p.key, d.value ? [d.value] : [])));
      editor = d;
    } else {
      const [listId, dl] = datalist(p.key) || [];
      const t = el('input', { type: 'text', value, list: listId, placeholder: '–' });
      t.addEventListener('change', () => change(fm.setProp(current, p.key, t.value.trim() ? [t.value.trim()] : [])));
      t.addEventListener('keydown', (e) => e.key === 'Enter' && t.blur());
      editor = el('span', { class: 'feld' }, t, dl || '');
    }
    return el('div', { class: 'prop' },
      el('span', { class: 'name' }, p.key),
      editor,
      el('button', { type: 'button', class: 'prop-weg', title: 'Eigenschaft entfernen', onclick: () => {
        change(fm.removeProp(current, p.key));
        rerender();
      } }, '×'));
  });

  // Neue Eigenschaft
  const newName = el('input', { type: 'text', placeholder: 'Name, z. B. status', class: 'neu-name' });
  const adder = el('div', { class: 'prop prop-neu', hidden: !opts.open || props.length > 0 },
    newName,
    el('button', { type: 'button', onclick: () => addProp() }, 'Hinzufügen'));
  function addProp() {
    const k = newName.value.trim().replace(/[:#]/g, '');
    if (!k) return;
    change(fm.setProp(current, k, [], fm.isListKey(k)));
    rerender(true);
  }
  newName.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addProp();
    }
  });

  // Erweitert: YAML direkt
  const raw = el('textarea', { spellcheck: 'false', hidden: true });
  raw.value = current;
  raw.addEventListener('input', () => change(raw.value));

  const footer = el('div', { class: 'props-fuss' },
    el('button', { type: 'button', onclick: () => {
      adder.hidden = false;
      newName.focus();
    } }, '+ Eigenschaft'),
    el('button', { type: 'button', class: 'leise', onclick: () => {
      raw.hidden = !raw.hidden;
      if (raw.hidden) rerender();
      else {
        raw.value = current;
        raw.rows = Math.max(3, current.split('\n').length + 1);
        raw.focus();
      }
    } }, 'Erweitert'));

  function rerender(openNew = false) {
    renderProps(box, current, { ...opts, open: openNew });
    if (openNew) box.querySelector('.prop:last-of-type input, .prop:nth-last-child(4) input')?.focus();
  }

  box.replaceChildren(...rows, adder, raw, footer);
  box.hidden = false;
}
