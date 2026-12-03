// Message markdown -> HTML. Raw HTML is escaped (html: false) and markdown-it's validateLink
// drops javascript:/vbscript:/file:/data: links, so the output is safe for innerHTML.
import MarkdownIt from 'markdown-it';

export type RenderOptions = {
  /** Known handles, lowercase. Only these become mentions. */
  handles: Set<string>;
  /** Own handle: its mentions get the extra class `mention-me`. */
  me?: string;
};

type Env = { opts?: RenderOptions };

const md = new MarkdownIt({ html: false, linkify: true, breaks: true, typographer: false });

// Attachments are the only images.
md.disable('image');

// Links open in a new tab without access to the opener.
const renderToken: NonNullable<typeof md.renderer.rules.link_open> = (tokens, idx, options, _env, self) =>
  self.renderToken(tokens, idx, options);
const linkOpen = md.renderer.rules.link_open ?? renderToken;
md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  tokens[idx].attrSet('target', '_blank');
  tokens[idx].attrSet('rel', 'noopener noreferrer');
  return linkOpen(tokens, idx, options, env, self);
};

md.renderer.rules.mention = (tokens, idx) => {
  const token = tokens[idx];
  return `<span class="${token.attrGet('class')}">@${md.utils.escapeHtml(token.content)}</span>`;
};

const MENTION_RE = /@([a-z0-9_.-]+)/gi;
// A mention follows start, whitespace or punctuation (no regex lookbehind: Safari < 16.4).
const WORD_CHAR = /[\p{L}\p{N}_]/u;

/** Finds the known handle a match names: trailing `.`/`-` may be sentence punctuation. */
function knownHandle(raw: string, handles: Set<string>): string | null {
  let handle = raw.toLowerCase();
  while (!handles.has(handle) && /[.-]$/.test(handle)) handle = handle.slice(0, -1);
  return handle.length <= 32 && handles.has(handle) ? handle : null;
}

// Runs after text_join, so each run of plain text is one token. Code spans are `code_inline`
// tokens and code blocks are block tokens, so neither is touched; text inside links is skipped.
md.core.ruler.push('mention', (state) => {
  const opts = (state.env as Env).opts;
  if (!opts || opts.handles.size === 0) return;
  const me = opts.me?.toLowerCase();

  for (const block of state.tokens) {
    if (block.type !== 'inline' || !block.children) continue;
    const out: typeof block.children = [];
    let linkDepth = 0;

    for (const child of block.children) {
      if (child.type === 'link_open') linkDepth++;
      if (child.type === 'link_close') linkDepth--;
      if (child.type !== 'text' || linkDepth > 0 || !child.content.includes('@')) {
        out.push(child);
        continue;
      }

      const text = child.content;
      let last = 0;
      for (const m of text.matchAll(MENTION_RE)) {
        const start = m.index;
        if (start > 0 && WORD_CHAR.test(text[start - 1])) continue;
        const handle = knownHandle(m[1], opts.handles);
        if (!handle) continue;
        if (start > last) out.push(textToken(state, text.slice(last, start), child.level));
        const mention = new state.Token('mention', '', 0);
        mention.content = handle;
        mention.level = child.level;
        mention.attrSet('class', handle === me ? 'mention mention-me' : 'mention');
        out.push(mention);
        last = start + 1 + handle.length;
      }
      if (last === 0) out.push(child);
      else if (last < text.length) out.push(textToken(state, text.slice(last), child.level));
    }
    block.children = out;
  }
});

function textToken(state: { Token: typeof md.core.State.prototype.Token }, content: string, level: number) {
  const token = new state.Token('text', '', 0);
  token.content = content;
  token.level = level;
  return token;
}

export function renderMarkdown(src: string, opts: RenderOptions): string {
  const env: Env = { opts };
  return md.render(src, env);
}

/** One line of plain text (reply quotes, previews): markers dropped, code kept, whitespace collapsed. Not HTML. */
export function plainText(src: string): string {
  const parts: string[] = [];
  for (const block of md.parse(src, {})) {
    if (block.type === 'fence' || block.type === 'code_block') parts.push(block.content, ' ');
    if (block.type !== 'inline') continue;
    for (const t of block.children ?? []) {
      if (t.type === 'text' || t.type === 'code_inline') parts.push(t.content);
      else if (t.type === 'softbreak' || t.type === 'hardbreak') parts.push(' ');
    }
    parts.push(' ');
  }
  return parts.join('').replace(/\s+/g, ' ').trim();
}
