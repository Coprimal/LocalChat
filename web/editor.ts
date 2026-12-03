// The composer's editor: CodeMirror 6 on the markdown source. The text stays markdown; the
// highlighter styles it the way a sent message looks, with the markers (**, _, `, #, >) kept but dimmed.
import { type Extension, type Range } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, keymap, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { HighlightStyle, Language, defineLanguageFacet, syntaxHighlighting, syntaxTree } from '@codemirror/language';
import { GFM, parser } from '@lezer/markdown';
import { tags as t } from '@lezer/highlight';

// The bare Lezer parser (CommonMark + GFM): @codemirror/lang-markdown would also bundle the HTML, CSS and JS
// languages for embedded code and autocompletion, about three times the size of the rest.
const markdownLanguage = new Language(defineLanguageFacet(), parser.configure(GFM), [], 'markdown');

const highlight = HighlightStyle.define([
  { tag: [t.heading1, t.heading2, t.heading3, t.heading4, t.heading5, t.heading6], class: 'cm-md-heading' },
  { tag: t.strong, class: 'cm-md-strong' },
  { tag: t.emphasis, class: 'cm-md-em' },
  { tag: t.strikethrough, class: 'cm-md-strike' },
  { tag: t.monospace, class: 'cm-md-code' },
  { tag: [t.link, t.url], class: 'cm-md-link' },
  { tag: t.processingInstruction, class: 'cm-md-mark' },
]);

/** Whole-line styles the highlighter can't give: code blocks and quotes, as in a message. */
function blockLines(view: EditorView): DecorationSet {
  const { doc } = view.state;
  const decos: Range<Decoration>[] = [];
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(view.state).iterate({
      from,
      to,
      enter(node) {
        const cls =
          node.name === 'FencedCode' || node.name === 'CodeBlock'
            ? 'cm-md-codeblock'
            : node.name === 'Blockquote'
              ? 'cm-md-blockquote'
              : null;
        if (!cls) return;
        const first = doc.lineAt(node.from).number;
        const last = doc.lineAt(node.to).number;
        for (let n = first; n <= last; n++) {
          const edge = (n === first ? ' cm-md-first' : '') + (n === last ? ' cm-md-last' : '');
          decos.push(Decoration.line({ class: cls + edge }).range(doc.line(n).from));
        }
        return false;
      },
    });
  }
  return Decoration.set(decos, true);
}

const blockLinesPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = blockLines(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged || u.viewportChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) {
        this.decorations = blockLines(u.view);
      }
    }
  },
  { decorations: (v) => v.decorations },
);

// Layout only; the colours and the markdown classes live in styles.css.
const theme = EditorView.theme({
  '&': { maxHeight: '40dvh', color: 'inherit', backgroundColor: 'transparent' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: 'inherit', lineHeight: '1.4', overflowY: 'auto' },
  '.cm-content': { padding: '0', caretColor: 'var(--color-ink)' },
  '.cm-line': { padding: '0' },
  '.cm-placeholder': { color: 'var(--color-muted)' },
});

/** Everything but the composer's own keys, paste and change handling. */
export function markdownEditor(): Extension {
  return [
    history(),
    keymap.of([...historyKeymap, ...defaultKeymap]),
    markdownLanguage,
    syntaxHighlighting(highlight),
    blockLinesPlugin,
    EditorView.lineWrapping,
    theme,
  ];
}

/* Formatting commands */

export type Format = 'bold' | 'italic' | 'strike' | 'code' | 'codeblock' | 'link' | 'quote' | 'list';

/** Replaces [from, to) with `insert` and selects [anchor, head], as one undo step. */
export function replaceRange(view: EditorView, from: number, to: number, insert: string, anchor = from + insert.length, head = anchor) {
  view.dispatch({ changes: { from, to, insert }, selection: { anchor, head }, userEvent: 'input', scrollIntoView: true });
  view.focus();
}

/** Wraps the selection in `mark` (spaces at its edges stay outside), or unwraps it when already wrapped. */
function wrap(view: EditorView, mark: string) {
  const v = view.state.doc.toString();
  let { from: s, to: e } = view.state.selection.main;
  while (s < e && /\s/.test(v[s])) s++;
  while (e > s && /\s/.test(v[e - 1])) e--;
  const sel = v.slice(s, e);
  const n = mark.length;
  if (v.slice(s - n, s) === mark && v.slice(e, e + n) === mark) {
    replaceRange(view, s - n, e + n, sel, s - n, e - n);
  } else {
    replaceRange(view, s, e, mark + sel + mark, s + n, e + n);
  }
}

/** Adds `prefix` to every selected line, or removes it when all of them have it. */
function prefixLines(view: EditorView, prefix: string) {
  const v = view.state.doc.toString();
  const { from: s, to: e } = view.state.selection.main;
  const start = v.lastIndexOf('\n', s - 1) + 1;
  let end = v.indexOf('\n', e);
  if (end < 0) end = v.length;
  // A selection that ends right after a newline doesn't take the next line.
  if (e > s && v[e - 1] === '\n') end = e - 1;
  const lines = v.slice(start, end).split('\n');
  const all = lines.every((l) => l.startsWith(prefix));
  const out = lines.map((l) => (all ? l.slice(prefix.length) : prefix + l)).join('\n');
  if (s === e) {
    const caret = Math.max(start, s + out.length - (end - start));
    replaceRange(view, start, end, out, caret, caret);
  } else {
    replaceRange(view, start, end, out, start, start + out.length);
  }
}

export const isUrl = (s: string) => /^(https?:\/\/|www\.)\S+$/i.test(s);

export function applyFormat(view: EditorView, f: Format) {
  const v = view.state.doc.toString();
  const { from: s, to: e } = view.state.selection.main;
  const sel = v.slice(s, e);
  switch (f) {
    case 'bold':
      return wrap(view, '**');
    case 'italic':
      return wrap(view, '_');
    case 'strike':
      return wrap(view, '~~');
    case 'code':
      return wrap(view, '`');
    case 'quote':
      return prefixLines(view, '> ');
    case 'list':
      return prefixLines(view, '- ');
    case 'link':
      if (isUrl(sel)) return replaceRange(view, s, e, `[text](${sel})`, s + 1, s + 5);
      if (!sel) return replaceRange(view, s, e, '[text](url)', s + 1, s + 5);
      return replaceRange(view, s, e, `[${sel}](url)`, s + sel.length + 3, s + sel.length + 6);
    case 'codeblock': {
      // The fence lines need lines of their own.
      const before = s > 0 && v[s - 1] !== '\n' ? '\n' : '';
      const after = e < v.length && v[e] !== '\n' ? '\n' : '';
      const inner = s + before.length + 4;
      return replaceRange(view, s, e, `${before}\`\`\`\n${sel}\n\`\`\`${after}`, inner, inner + sel.length);
    }
  }
}

/** A URL pasted over selected text links it: `[text](url)`. False when the paste is something else. */
export function pasteLink(view: EditorView, pasted: string): boolean {
  const url = pasted.trim();
  const { from, to } = view.state.selection.main;
  if (from === to || !isUrl(url)) return false;
  const sel = view.state.sliceDoc(from, to);
  // Replacing one URL with another, or a selection over several lines, is an ordinary paste.
  if (isUrl(sel.trim()) || sel.includes('\n')) return false;
  replaceRange(view, from, to, `[${sel}](${url})`);
  return true;
}

/** True when the caret is inside a ``` fence that isn't closed before it. */
export function inOpenFence(v: string, caret: number): boolean {
  let open = false;
  for (const line of v.slice(0, caret).split('\n')) if (/^ {0,3}```/.test(line)) open = !open;
  return open;
}
