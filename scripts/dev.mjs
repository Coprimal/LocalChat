// `pnpm dev`: the server from source (restarts when server/ changes) plus Vite with hot reload.
// Vite runs in this process and the server is its child, so one Ctrl+C stops both.
import { spawn } from 'node:child_process';
import { createServer } from 'vite';

const server = spawn(
  process.execPath,
  ['--watch-path=server', '--disable-warning=ExperimentalWarning', 'server/cli.ts', '--port', '3000', '--name', 'localchat-dev', '--data', '.localchat-dev'],
  // The server prints the URLs to open: Vite's port, since Vite serves the UI and passes the API on.
  { stdio: 'inherit', env: { ...process.env, LOCALCHAT_UI_PORT: '5173' } },
);
server.on('exit', (code) => {
  console.error(`Server stopped (${code ?? 'signal'}).`);
  process.exit(code ?? 1);
});
process.on('exit', () => server.kill());
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));

const vite = await createServer({ configFile: 'vite.config.ts' });
await vite.listen();
// No vite.printUrls(): the server prints the same URLs, with localchat-dev.local and the admin page.
console.log('Vite is ready on port 5173. Edits in web/ reload at once, edits in server/ restart the server.\n');
