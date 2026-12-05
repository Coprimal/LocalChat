import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The web UI lives in web/ and is built into dist/web, which the server serves.
// emptyOutDir only empties dist/web (outDir), so dist/cli.js is untouched.
// `pnpm dev`: Vite serves web/ with hot reload and passes the API to the dev server on port 3000.
// The object form keeps the Host header (the string form sets changeOrigin), so the server's Host and Origin checks see the Vite address.
const api = 'http://127.0.0.1:3000';
const dir = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const { version } = JSON.parse(readFileSync(dir('./package.json'), 'utf8'));

export default defineConfig({
  root: 'web',
  // The web UI ships in the same package as the server: its version is fixed at build time.
  define: { __APP_VERSION__: JSON.stringify(version) },
  plugins: [
    react(),
    {
      // Vite takes an extensionless URL for a module: /admin would serve web/Admin.tsx (case-insensitive disk) as code,
      // /setup web/Setup.tsx. Serve the page instead; the browser keeps the path, which main.tsx reads.
      name: 'admin-page',
      configureServer(server) {
        server.middlewares.use((req, _res, next) => {
          if (/^\/(?:admin|setup)\/?(?:\?|$)/.test(req.url ?? '')) req.url = '/';
          next();
        });
      },
    },
  ],
  server: {
    host: true,
    port: 5173,
    strictPort: true,
    allowedHosts: ['.local'],
    // The dev server is open to the LAN (for phones): serve only what the UI needs,
    // never the dev database in .localchat-dev/ or the rest of the repo.
    fs: { strict: true, allow: [dir('./web'), dir('./assets'), dir('./node_modules')] },
    // Regex keys: a plain '/api' is a prefix match and would also send the module /api.ts to the server.
    // xfwd: the server sees every request come from 127.0.0.1; X-Forwarded-For names the real client, so a phone
    // on the LAN can't open the admin page (local only) through Vite.
    proxy: {
      '^/api/': { target: api, xfwd: true },
      '^/files/': { target: api, xfwd: true },
      '/socket.io': { target: api, ws: true, xfwd: true },
    },
  },
  build: {
    outDir: '../dist/web',
    emptyOutDir: true,
  },
});
