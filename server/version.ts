import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Replaced by esbuild's --define in the desktop (SEA) build, where import.meta.dirname is not available.
declare const __LOCALCHAT_VERSION__: string | undefined;

export const VERSION: string = (() => {
  // typeof: an unbundled run has no such name, and reading it directly would throw.
  if (typeof __LOCALCHAT_VERSION__ === 'string') return __LOCALCHAT_VERSION__;
  try {
    // package.json is one level up from both server/version.ts and the bundled dist/cli.js.
    return JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')).version;
  } catch {
    return '';
  }
})();
