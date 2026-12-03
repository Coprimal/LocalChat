import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The web UI lives in web/ and is built into dist/web, which the server serves.
// emptyOutDir only empties dist/web (outDir), so dist/cli.js is untouched.
// `pnpm dev`: Vite serves web/ with hot reload and passes the API to the dev server on port 3000.
// The object form keeps the Host header (the string form sets changeOrigin), so the server's Host and Origin checks see the Vite address.
const api = 'http://127.0.0.1:3000';

export default defineConfig({
  root: 'web',
  plugins: [react()],
  server: {
    host: true,
    port: 5173,
    strictPort: true,
    allowedHosts: ['.local'],
    proxy: {
      '/api': { target: api },
      '/files': { target: api },
      '/socket.io': { target: api, ws: true },
    },
  },
  build: {
    outDir: '../dist/web',
    emptyOutDir: true,
  },
});
