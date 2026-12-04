// Syntax colours for the file viewer: highlight.js with its common languages and the others the
// viewer opens. DocPreview imports this module on demand, so the chat page never loads it.
import hljs from 'highlight.js/lib/common';
import clojure from 'highlight.js/lib/languages/clojure';
import dart from 'highlight.js/lib/languages/dart';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import dos from 'highlight.js/lib/languages/dos';
import elixir from 'highlight.js/lib/languages/elixir';
import erlang from 'highlight.js/lib/languages/erlang';
import gradle from 'highlight.js/lib/languages/gradle';
import haskell from 'highlight.js/lib/languages/haskell';
import latex from 'highlight.js/lib/languages/latex';
import powershell from 'highlight.js/lib/languages/powershell';
import properties from 'highlight.js/lib/languages/properties';
import scala from 'highlight.js/lib/languages/scala';

for (const [name, lang] of Object.entries({
  clojure,
  dart,
  dockerfile,
  dos,
  elixir,
  erlang,
  gradle,
  haskell,
  latex,
  powershell,
  properties,
  scala,
})) {
  hljs.registerLanguage(name, lang);
}

/** The text as highlighted HTML (escaped by highlight.js), or null when the language is unknown. */
export function highlight(text: string, language: string): string | null {
  if (!hljs.getLanguage(language)) return null;
  return hljs.highlight(text, { language, ignoreIllegals: true }).value;
}
