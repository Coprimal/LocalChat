import { existsSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

// node:sqlite warns that it is experimental: hide that one warning. The app is imported
// dynamically below, so this listener is in place before node:sqlite loads.
process.removeAllListeners('warning');
process.on('warning', (w) => {
  if (w.name === 'ExperimentalWarning' && w.message.includes('SQLite')) return;
  console.warn(`(node:${process.pid}) ${w.name}: ${w.message}`);
});

const HELP = `Usage: localchat [options]
       localchat reset-user <handle> [--data <dir>]

Hosts a chat server for everyone on this network.

Options:
  --port <n>          Port (default: 80, else 8080, else any free port)
  --name <name>       mDNS name, served as http://<name>.local (default: localchat)
  --data <dir>        Data folder (default: ~/.localchat)
  --max-upload <MB>   Largest upload in MB (default: 50)
  -h, --help          Show this help
  -v, --version       Show the version

Commands:
  reset-user <handle> Clear the password and devices of a handle, so it can be claimed again`;

function fail(message: string): never {
  console.error(`${message}\nRun "localchat --help" for usage.`);
  process.exit(1);
}

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      port: { type: 'string' },
      name: { type: 'string', default: 'localchat' },
      data: { type: 'string', default: join(homedir(), '.localchat') },
      'max-upload': { type: 'string', default: '50' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
} catch (err) {
  fail((err as Error).message);
}
const { values: opts, positionals } = parsed;
const dataDir = resolve(opts.data);

if (opts.help) {
  console.log(HELP);
} else if (opts.version) {
  // package.json is one level up from both server/cli.ts and dist/cli.js.
  console.log(JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')).version);
} else if (positionals[0] === 'reset-user') {
  await resetUser(positionals[1]);
} else if (positionals.length) {
  fail(`Unknown command: ${positionals[0]}`);
} else {
  await serve();
}

async function resetUser(handle: string | undefined) {
  if (!handle || positionals.length > 2) fail('Usage: localchat reset-user <handle> [--data <dir>]');
  if (!existsSync(join(dataDir, 'localchat.db'))) fail(`No LocalChat data in ${dataDir}.`);
  const { openDb } = await import('./db.ts');
  const db = openDb(dataDir);
  const freed = db.resetUser(handle.toLowerCase());
  db.close();
  if (!freed) {
    console.error(`No user "${handle}" in ${dataDir}.`);
    process.exit(1);
  }
  console.log(
    `Freed "${handle}": password and devices cleared.\n` +
      `The next person who joins as "${handle}" gets its conversations and history.`,
  );
}

async function serve() {
  const portArg = opts.port === undefined ? undefined : Number(opts.port);
  if (portArg !== undefined && !(Number.isInteger(portArg) && portArg >= 0 && portArg <= 65535)) {
    fail(`Invalid --port: ${opts.port}`);
  }
  const maxUploadMB = Number(opts['max-upload']);
  if (!(maxUploadMB > 0)) fail(`Invalid --max-upload: ${opts['max-upload']}`);
  if (!/^[a-z0-9]([a-z0-9-]{0,50}[a-z0-9])?$/i.test(opts.name)) fail(`Invalid --name: ${opts.name}`);

  const { buildApp } = await import('./app.ts');
  const { attachSocket } = await import('./socket.ts');
  const { lanAddresses, startMdns } = await import('./mdns.ts');
  const { default: qrcode } = await import('qrcode-terminal');

  const { app, db, events } = buildApp({ dataDir, maxUploadMB });
  attachSocket(app, db, events);

  // An explicit --port is strict; otherwise 80, then 8080, then any free port.
  const ports = portArg === undefined ? [80, 8080, 0] : [portArg];
  for (const [i, port] of ports.entries()) {
    try {
      await app.listen({ port, host: '0.0.0.0' });
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (i === ports.length - 1 || (code !== 'EACCES' && code !== 'EADDRINUSE')) {
        fail(`Cannot listen on port ${port}: ${code ?? (err as Error).message}`);
      }
    }
  }
  const port = (app.server.address() as AddressInfo).port;
  const mdns = await startMdns(opts.name.toLowerCase());

  const suffix = port === 80 ? '' : `:${port}`;
  const ipUrls = lanAddresses().map((a) => `http://${a.address}${suffix}`);
  console.log(`LocalChat is running. Open it on any device on this network:\n`);
  for (const url of [`http://${mdns.name}.local${suffix}`, ...ipUrls]) console.log(`  ${url}`);
  console.log(`\nData: ${dataDir}`);
  if (ipUrls[0]) qrcode.generate(ipUrls[0], { small: true });

  let stopping = false;
  async function shutdown() {
    if (stopping) process.exit(1);
    stopping = true;
    await mdns.stop();
    await app.close();
    db.close();
    process.exit(0);
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
