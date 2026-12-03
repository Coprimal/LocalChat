import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The web UI lives in web/ and is built into dist/web, which the server serves.
// emptyOutDir only empties dist/web (outDir), so dist/cli.js is untouched.
export default defineConfig({
  root: 'web',
  plugins: [react()],
  build: {
    outDir: '../dist/web',
    emptyOutDir: true,
  },
});
