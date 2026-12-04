// Which attachments the file viewer can show in the page, and the pure helpers it uses to show them.

/** How a previewable attachment is shown. */
export type PreviewKind = 'text' | 'json' | 'csv' | 'pdf' | 'docx';

/** Text-like files are read up to this many bytes; the rest stays behind Download. */
export const TEXT_MAX_BYTES = 1024 * 1024;
/** PDF and Word files are loaded whole: past this size, they are only downloaded. */
export const DOC_MAX_BYTES = 30 * 1024 * 1024;
/** A CSV shows this many rows at most. */
export const CSV_MAX_ROWS = 500;
/** Past this size, text is shown without colours: highlighting it would hold the page for too long. */
export const HIGHLIGHT_MAX_BYTES = 512 * 1024;

const TEXT_EXT = new Set(
  (
    'txt text log md markdown rst ini cfg conf toml yaml yml xml env properties jsonl ndjson ' +
    'html htm css scss less js mjs cjs jsx ts tsx vue svelte py rb go rs java kt kts swift c h cc cpp hpp cs ' +
    'php pl lua r sql sh bash zsh fish ps1 bat cmd dart scala ex exs erl hs clj gradle makefile dockerfile ' +
    'gitignore editorconfig tex bib srt vtt diff patch'
  ).split(' '),
);
const TEXT_MIME = new Set([
  'application/xml',
  'application/x-yaml',
  'application/yaml',
  'application/javascript',
  'application/x-sh',
  'application/sql',
  'application/x-ndjson',
]);

/**
 * The preview for a file, from its extension first: the browser that uploaded it often sends
 * application/octet-stream for text files, or an Excel type for a .csv. Legacy .doc stays download-only.
 */
export function previewKind(name: string, mime: string): PreviewKind | null {
  const dot = name.lastIndexOf('.');
  const ext = (dot >= 0 ? name.slice(dot + 1) : name).toLowerCase();
  if (ext === 'pdf') return 'pdf';
  if (ext === 'docx') return 'docx';
  if (ext === 'json' || ext === 'geojson' || ext === 'webmanifest') return 'json';
  if (ext === 'csv' || ext === 'tsv') return 'csv';
  if (TEXT_EXT.has(ext)) return 'text';
  if (dot >= 0 && ext !== '') {
    // A known extension that isn't one of the above (.doc, .zip, .png …) is not guessed from its type.
    if (mime === 'application/pdf') return 'pdf';
    if (mime === 'application/json') return 'json';
    if (mime === 'text/csv' || mime === 'text/tab-separated-values') return 'csv';
  }
  if (mime.startsWith('text/') || TEXT_MIME.has(mime)) return 'text';
  return null;
}

// Extensions highlighted as another language, and those left plain on purpose.
const LANG_ALIAS: Record<string, string> = {
  cfg: 'ini',
  conf: 'ini',
  editorconfig: 'ini',
  env: 'ini',
  htm: 'xml',
  vue: 'xml',
  svelte: 'xml',
  fish: 'bash',
  jsonl: 'json',
  ndjson: 'json',
  geojson: 'json',
  webmanifest: 'json',
};
const PLAIN_EXT = new Set('txt text log rst gitignore bib srt vtt'.split(' '));

/**
 * The highlight.js language for a file, from its extension (or its whole name, as in Makefile).
 * null for plain text. The name may still be unknown to highlight.js: then it is shown plain.
 */
export function codeLanguage(name: string): string | null {
  const dot = name.lastIndexOf('.');
  const ext = (dot >= 0 ? name.slice(dot + 1) : name).toLowerCase();
  if (ext === '' || PLAIN_EXT.has(ext)) return null;
  return LANG_ALIAS[ext] ?? ext;
}

/** NUL bytes in the first 8 KB: a binary file that only has a text-like name. */
export function looksBinary(bytes: Uint8Array): boolean {
  return bytes.subarray(0, 8192).includes(0);
}

/** UTF-8 when the bytes are valid UTF-8, else Windows-1252. In a `cut` file, a cut-off last character is fine. */
export function decodeText(bytes: Uint8Array, cut = false): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: cut });
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

/**
 * Re-indents valid JSON by its tokens, so numbers keep their exact digits (JSON.parse would round
 * big integers). Invalid or cut-off JSON comes back as it was.
 */
export function prettyJson(text: string): string {
  try {
    JSON.parse(text);
  } catch {
    return text;
  }
  let out = '';
  let depth = 0;
  const pad = () => `\n${'  '.repeat(depth)}`;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '{' || c === '[') {
      // An empty object or array stays on one line.
      const close = c === '{' ? '}' : ']';
      let j = i + 1;
      while (/\s/.test(text[j])) j++;
      if (text[j] === close) {
        out += c + close;
        i = j;
      } else {
        depth++;
        out += c + pad();
      }
    } else if (c === '}' || c === ']') {
      depth--;
      out += pad() + c;
    } else if (c === ',') {
      out += `,${pad()}`;
    } else if (c === ':') {
      out += ': ';
    } else if (!/\s/.test(c)) {
      out += c;
    }
  }
  return out;
}

/** A JSON value for the tree view. Scalars keep their source text: numbers their exact digits, strings their escapes. */
export type JsonNode =
  | { type: 'object'; entries: [key: string, value: JsonNode][] }
  | { type: 'array'; items: JsonNode[] }
  | { type: 'string' | 'number' | 'boolean' | 'null'; raw: string };

/**
 * Parses JSON for the tree view by its tokens (JSON.parse would round big integers and merge
 * duplicate keys). Keys are given as written, without their quotes. null when the text is not valid JSON.
 */
export function parseJsonTree(text: string): JsonNode | null {
  try {
    JSON.parse(text);
  } catch {
    return null;
  }
  let i = 0;
  const space = () => {
    while (i < text.length && /\s/.test(text[i])) i++;
  };
  const string = () => {
    const start = i++;
    while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    return text.slice(start, ++i);
  };
  const value = (): JsonNode => {
    space();
    const c = text[i];
    if (c === '{' || c === '[') {
      const close = c === '{' ? '}' : ']';
      const entries: [string, JsonNode][] = [];
      const items: JsonNode[] = [];
      i++;
      space();
      if (text[i] === close) i++;
      else {
        for (;;) {
          if (c === '{') {
            space();
            const key = string().slice(1, -1);
            space();
            i++; // :
            entries.push([key, value()]);
          } else items.push(value());
          space();
          if (text[i++] === close) break;
        }
      }
      return c === '{' ? { type: 'object', entries } : { type: 'array', items };
    }
    if (c === '"') return { type: 'string', raw: string() };
    const start = i;
    while (i < text.length && !/[\s,\]}]/.test(text[i])) i++;
    const raw = text.slice(start, i);
    return { type: raw === 'null' ? 'null' : raw === 'true' || raw === 'false' ? 'boolean' : 'number', raw };
  };
  try {
    return value();
  } catch {
    // Nesting deep enough to overflow the stack: the text view still shows it.
    return null;
  }
}

/** The likeliest separator of a CSV: the most frequent of , ; and tab in its first line. */
export function csvDelimiter(text: string): string {
  const line = text.slice(0, text.search(/\r?\n|$/));
  let best = ',';
  let bestCount = 0;
  for (const d of [',', ';', '\t']) {
    const count = line.split(d).length - 1;
    if (count > bestCount) {
      best = d;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Splits CSV text into rows of cells (RFC 4180: quoted cells may hold the separator, "" and line
 * breaks; CRLF or LF ends a row). Stops after `maxRows` rows; `more` says rows were left out.
 */
export function parseCsv(text: string, delimiter = ',', maxRows = Infinity): { rows: string[][]; more: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let i = 0;
  const endRow = () => {
    row.push(cell);
    rows.push(row);
    row = [];
    cell = '';
  };
  while (i < text.length) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 2;
        continue;
      }
      if (c === '"') quoted = false;
      else cell += c;
      i++;
      continue;
    }
    if (c === '"' && cell === '') quoted = true;
    else if (c === delimiter) {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      endRow();
      if (rows.length >= maxRows) return { rows, more: i + 1 < text.length };
    } else cell += c;
    i++;
  }
  if (cell !== '' || row.length > 0) endRow();
  return { rows, more: false };
}
