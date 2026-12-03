import { useEffect, useState } from 'react';
import {
  CSV_MAX_ROWS,
  DOC_MAX_BYTES,
  TEXT_MAX_BYTES,
  csvDelimiter,
  decodeText,
  looksBinary,
  parseCsv,
  prettyJson,
  type PreviewKind,
} from './preview.ts';

type Shown =
  | { kind: 'text'; text: string; truncated: boolean }
  | { kind: 'csv'; rows: string[][]; more: boolean }
  | { kind: 'pdf'; url: string }
  | { kind: 'docx'; html: string }
  | { kind: 'message'; text: string };

// Word's HTML (from mammoth) is shown in a sandboxed frame without scripts: it never reaches the page.
const DOCX_PAGE = (body: string) =>
  '<!doctype html><meta charset="utf-8">' +
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">` +
  '<style>' +
  ':root{color-scheme:light}' +
  'body{margin:0;padding:40px 48px;font:15px/1.6 system-ui,sans-serif;color:#1f2328;background:#fff;overflow-wrap:anywhere}' +
  'img{max-width:100%;height:auto}' +
  'table{border-collapse:collapse;margin:1em 0}td,th{border:1px solid #d0d7de;padding:4px 8px;vertical-align:top}' +
  'a{color:#0969da}' +
  '@media (max-width:600px){body{padding:20px}}' +
  `</style>${body}`;

/** Reads the first `max` bytes of a response and stops the download there. */
async function readStart(res: Response, max: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(await res.arrayBuffer()).subarray(0, max);
  const reader = res.body.getReader();
  const out = new Uint8Array(max);
  let n = 0;
  while (n < max) {
    const { done, value } = await reader.read();
    if (done) break;
    const part = value.subarray(0, max - n);
    out.set(part, n);
    n += part.length;
  }
  reader.cancel().catch(() => {});
  return out.subarray(0, n);
}

async function load(url: string, kind: PreviewKind, size: number, signal: AbortSignal): Promise<Shown> {
  if ((kind === 'pdf' || kind === 'docx') && size > DOC_MAX_BYTES) {
    return { kind: 'message', text: 'This file is too large to preview. Download it to open it.' };
  }
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(String(res.status));

  if (kind === 'pdf') {
    // The type is set here, never taken from the upload: the browser's PDF viewer shows it.
    const blob = new Blob([await res.arrayBuffer()], { type: 'application/pdf' });
    return { kind: 'pdf', url: URL.createObjectURL(blob) };
  }
  if (kind === 'docx') {
    const [{ default: mammoth }, arrayBuffer] = await Promise.all([
      import('mammoth/mammoth.browser.min.js'),
      res.arrayBuffer(),
    ]);
    const { value } = await mammoth.convertToHtml({ arrayBuffer });
    return value.trim() ? { kind: 'docx', html: value } : { kind: 'message', text: 'This document is empty.' };
  }

  const bytes = await readStart(res, TEXT_MAX_BYTES);
  if (looksBinary(bytes)) return { kind: 'message', text: "This file can't be previewed. Download it to open it." };
  const truncated = size > bytes.length;
  const text = decodeText(bytes, truncated);
  if (kind === 'csv') {
    const { rows, more } = parseCsv(text, csvDelimiter(text), CSV_MAX_ROWS);
    // A file cut at TEXT_MAX_BYTES ends in a partial row.
    if (truncated && !more) rows.pop();
    return { kind: 'csv', rows, more: more || truncated };
  }
  return { kind: 'text', text: kind === 'json' && !truncated ? prettyJson(text) : text, truncated };
}

/**
 * A text, CSV, JSON, PDF or Word attachment, read in the page. A placeholder of the same shape shows
 * until it has loaded. `onOpenUrl` gets the PDF's own URL, for opening it in a tab.
 */
export function DocPreview({
  url,
  name,
  kind,
  size,
  onOpenUrl,
}: {
  url: string;
  name: string;
  kind: PreviewKind;
  size: number;
  onOpenUrl: (url: string | null) => void;
}) {
  const [shown, setShown] = useState<Shown | null>(null);

  useEffect(() => {
    const ctl = new AbortController();
    let objectUrl: string | null = null;
    setShown(null);
    load(url, kind, size, ctl.signal)
      .then((s) => {
        if (s.kind === 'pdf') {
          if (ctl.signal.aborted) return URL.revokeObjectURL(s.url);
          objectUrl = s.url;
          onOpenUrl(s.url);
        }
        if (!ctl.signal.aborted) setShown(s);
      })
      .catch(() => {
        if (!ctl.signal.aborted) setShown({ kind: 'message', text: "Couldn't load this file." });
      });
    return () => {
      ctl.abort();
      if (objectUrl) {
        onOpenUrl(null);
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [url, kind, size]);

  if (!shown) {
    return (
      <div className="doc-view doc-center" aria-busy="true">
        <div className="spinner" aria-hidden="true" />
      </div>
    );
  }

  switch (shown.kind) {
    case 'message':
      return (
        <div className="doc-view doc-center">
          <p className="hint">{shown.text}</p>
        </div>
      );
    case 'pdf':
      return (
        <div className="doc-view doc-frame">
          <iframe src={shown.url} title={name} />
        </div>
      );
    case 'docx':
      return (
        <div className="doc-view doc-frame">
          <iframe srcDoc={DOCX_PAGE(shown.html)} sandbox="" title={name} />
        </div>
      );
    case 'csv':
      return (
        <div className="doc-view">
          <table className="doc-table">
            {shown.rows.length > 0 && (
              <thead>
                <tr>
                  {shown.rows[0].map((cell, i) => (
                    <th key={i}>{cell}</th>
                  ))}
                </tr>
              </thead>
            )}
            <tbody>
              {shown.rows.slice(1).map((row, r) => (
                <tr key={r}>
                  {row.map((cell, i) => (
                    <td key={i}>{cell}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {shown.more && <p className="doc-note hint">Showing the first rows only. Download the file to see all of it.</p>}
        </div>
      );
    case 'text':
      return (
        <div className="doc-view">
          <pre className="doc-text">{shown.text}</pre>
          {shown.truncated && <p className="doc-note hint">Showing the first 1 MB. Download the file to see all of it.</p>}
        </div>
      );
  }
}
