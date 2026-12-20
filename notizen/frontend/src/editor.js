// Milkdown Crepe: Notion-ähnlicher Editor, der Markdown liest und schreibt.
import { Crepe } from '@milkdown/crepe';
import { editorViewCtx } from '@milkdown/kit/core';
import { Fragment, Slice } from '@milkdown/kit/prose/model';
import { TextSelection } from '@milkdown/kit/prose/state';
import '@milkdown/crepe/theme/common/style.css';
import '@milkdown/crepe/theme/classic.css';

const DE = {
  'common.confirm': 'Übernehmen',
  'placeholder.text': 'Schreiben … oder / für Blöcke, [[ für Links',
  'format.bold': 'Fett',
  'format.italic': 'Kursiv',
  'format.strikethrough': 'Durchgestrichen',
  'format.inlineCode': 'Code',
  'format.inlineMath': 'Formel',
  'format.link': 'Link',
  'block.paragraph': 'Text',
  'block.heading1': 'Überschrift 1',
  'block.heading2': 'Überschrift 2',
  'block.heading3': 'Überschrift 3',
  'block.heading4': 'Überschrift 4',
  'block.heading5': 'Überschrift 5',
  'block.heading6': 'Überschrift 6',
  'block.quote': 'Zitat',
  'block.divider': 'Trennlinie',
  'block.bulletList': 'Aufzählung',
  'block.orderedList': 'Nummerierte Liste',
  'block.taskList': 'Aufgabenliste',
  'block.image': 'Bild',
  'block.table': 'Tabelle',
  'block.codeBlock': 'Code-Block',
  'block.mathBlock': 'Formel',
  'slashMenu.textGroup': 'Text',
  'slashMenu.listGroup': 'Listen',
  'slashMenu.advancedGroup': 'Weitere',
  'slashMenu.componentGroup': 'Bausteine',
  'slashMenu.text': 'Text',
  'slashMenu.bulletList': 'Aufzählung',
  'slashMenu.orderedList': 'Nummerierte Liste',
  'slashMenu.taskList': 'Aufgabenliste',
  'slashMenu.codeBlock': 'Code',
  'slashMenu.math': 'Formel',
  'blockHandle.add': 'Block hinzufügen',
  'link.placeholder': 'Link einfügen …',
  'link.copy': 'Link kopieren',
  'link.edit': 'Link bearbeiten',
  'link.remove': 'Link entfernen',
  'image.upload': 'Hochladen',
  'image.uploadFile': 'Datei hochladen',
  'image.pasteLink': 'oder Link einfügen',
  'image.caption': 'Bildunterschrift',
  'code.searchLanguage': 'Sprache suchen',
  'code.noResult': 'Nichts gefunden',
  'code.noLanguage': 'Text',
  'code.copy': 'Kopieren',
  'code.edit': 'Bearbeiten',
  'code.hide': 'Ausblenden',
  'code.preview': 'Vorschau',
  'code.previewLoading': 'Lädt …',
  'table.addRow': 'Zeile hinzufügen',
  'table.addColumn': 'Spalte hinzufügen',
  'table.deleteRow': 'Zeile löschen',
  'table.deleteColumn': 'Spalte löschen',
  'table.alignLeft': 'Linksbündig',
  'table.alignCenter': 'Zentriert',
  'table.alignRight': 'Rechtsbündig',
};

const ICON_LINK =
  '<svg viewBox="0 0 24 24" width="24" height="24"><path fill="currentColor" d="M10.6 13.4a1 1 0 0 1 0-1.4l3.5-3.5a1 1 0 1 1 1.4 1.4L12 13.4a1 1 0 0 1-1.4 0ZM8.5 18.5a3.5 3.5 0 0 1-2.5-6l2.1-2.1a1 1 0 0 1 1.4 1.4l-2.1 2.1a1.5 1.5 0 0 0 2.1 2.1l2.1-2.1a1 1 0 0 1 1.4 1.4L11 17.5a3.5 3.5 0 0 1-2.5 1Zm7-5.5a1 1 0 0 1-.7-1.7l2.1-2.1a1.5 1.5 0 0 0-2.1-2.1l-2.1 2.1a1 1 0 1 1-1.4-1.4L13.4 5.7a3.5 3.5 0 0 1 5 5l-2.2 2a1 1 0 0 1-.7.3Z"/></svg>';
const ICON_PAGE =
  '<svg viewBox="0 0 24 24" width="24" height="24"><path fill="currentColor" d="M7 3h7l5 5v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm6 1.5V9h4.5L13 4.5ZM11 12v2H9v2h2v2h2v-2h2v-2h-2v-2h-2Z"/></svg>';

/**
 * Editor für eine Seite anlegen.
 * hooks: onChange(), onUpload(file) → href, imageUrl(src) → url,
 *        pickLink() → {title, href} | null, newSubpage() → {title, href} | null
 */
export async function createEditor(root, markdown, hooks) {
  const crepe = new Crepe({
    root,
    defaultValue: markdown,
    preserveSource: true,
    locale: DE,
    features: { [Crepe.Feature.Latex]: false },
    featureConfigs: {
      [Crepe.Feature.ImageBlock]: {
        onUpload: hooks.onUpload,
        proxyDomURL: hooks.imageUrl,
      },
      [Crepe.Feature.BlockEdit]: {
        buildMenu: (builder) => {
          builder
            .addGroup('notizen', 'Seiten')
            .addItem('page-link', {
              label: 'Link zu Seite',
              icon: ICON_LINK,
              onRun: () => setTimeout(() => insertFrom(hooks.pickLink), 0),
            })
            .addItem('subpage', {
              label: 'Neue Unterseite',
              icon: ICON_PAGE,
              onRun: () => setTimeout(() => insertFrom(hooks.newSubpage), 0),
            });
        },
      },
    },
  });

  let ready = false;
  crepe.on((l) => {
    l.markdownUpdated(() => {
      if (ready) hooks.onChange();
    });
  });
  await crepe.create();
  ready = true;

  const view = () => crepe.editor.ctx.get(editorViewCtx);

  /** Link als Text mit Link-Markierung an der Cursorposition einfügen. */
  function insertLink(title, href, range) {
    const v = view();
    const { state } = v;
    const mark = state.schema.marks.link.create({ href });
    const frag = Fragment.fromArray([state.schema.text(title, [mark]), state.schema.text(' ')]);
    let tr = state.tr;
    if (range) tr = tr.delete(range.from, range.to);
    tr = tr.replaceSelection(new Slice(frag, 0, 0)).scrollIntoView();
    v.dispatch(tr);
    v.focus();
  }

  async function insertFrom(pick, range) {
    const v = view();
    const sel = v.state.selection;
    const res = await pick();
    if (!res) {
      v.focus();
      return;
    }
    // Auswahl wiederherstellen, falls der Dialog den Fokus genommen hat
    try {
      v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, sel.from, sel.to)));
    } catch {
      /* Dokument hat sich geändert: an aktueller Stelle einfügen */
    }
    insertLink(res.title, res.href, range && range.from <= v.state.doc.content.size ? range : null);
  }

  // „[[“ öffnet die Seitenauswahl
  const onKeyup = (e) => {
    if (e.key !== '[' || crepe.readonly) return;
    const v = view();
    const { from, empty } = v.state.selection;
    if (!empty || from < 2) return;
    if (v.state.doc.textBetween(from - 2, from) === '[[') {
      insertFrom(hooks.pickLink, { from: from - 2, to: from });
    }
  };
  root.addEventListener('keyup', onKeyup);

  return {
    getMarkdown: () => crepe.getMarkdown(),
    destroy: () => {
      root.removeEventListener('keyup', onKeyup);
      return crepe.destroy();
    },
    focus: () => view().focus(),
  };
}
