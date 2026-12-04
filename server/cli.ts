import { existsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { VERSION } from './version.ts';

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
  --name <name>       mDNS name, served as http://<name>.local (default: chat)
  --data <dir>        Data folder (default: ~/.localchat). The admin page can move
                      the data elsewhere; this folder then remembers where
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
      name: { type: 'string', default: 'chat' },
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
const baseDir = resolve(opts.data);

// No top-level await: the desktop build bundles this file as CommonJS.
async function main() {
  if (opts.help) {
    console.log(HELP);
  } else if (opts.version) {
    console.log(VERSION);
  } else if (positionals[0] === 'reset-user') {
    await resetUser(positionals[1]);
  } else if (positionals.length) {
    fail(`Unknown command: ${positionals[0]}`);
  } else {
    await serve();
  }
}
void main();

async function resetUser(handle: string | undefined) {
  if (!handle || positionals.length > 2) fail('Usage: localchat reset-user <handle> [--data <dir>]');
  const { resolveDataDir } = await import('./storage.ts');
  const dataDir = resolveDataDir(baseDir);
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
  // App mode (desktop tray app): JSON lines on stdout, and the end of stdin stops the server (Windows has no
  // SIGTERM for a child process).
  const appMode = process.env.LOCALCHAT_APP === '1';
  const line = (o: object) => process.stdout.write(JSON.stringify(o) + '\n');

  const { buildApp } = await import('./app.ts');
  const { attachSocket } = await import('./socket.ts');
  const { lanAddresses, startMdns, urlSuffix } = await import('./mdns.ts');
  const { copyData, hasData, resolveDataDir, setDataDir } = await import('./storage.ts');
  const { default: qrcode } = await import('qrcode-terminal');

  let dataDir = resolveDataDir(baseDir);
  // A synced or external folder that is not there (drive not mounted, app signed out) must not start empty.
  if (dataDir !== baseDir && !hasData(dataDir)) {
    fail(
      `The data folder ${dataDir} (set on the admin page) has no LocalChat data.\n` +
        `Make it available again, or delete ${join(baseDir, 'location.json')} to use ${baseDir}.`,
    );
  }

  // fail(): only when the old folder can't start again either.
  const onRelocate = (to: string) => void relocate(to).catch((err) => fail(`LocalChat stopped: ${(err as Error).message}`));
  const build = (relocateError?: string) => {
    const built = buildApp({ dataDir, baseDir, maxUploadMB, relocate: onRelocate, relocateError });
    attachSocket(built.app, built.db, built.events);
    // Here, so it survives a data-folder move (which builds the app again).
    if (appMode) built.events.on('clients', (count) => line({ event: 'clients', count }));
    return built;
  };
  let { app, db } = build();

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

  // From the admin page: stop, copy the data unless the folder already has some, start again there, and only then
  // remember it. On any failure the server starts again on the old folder, and the admin page shows why.
  async function relocate(to: string) {
    const from = dataDir;
    await app.close();
    db.close();
    let next: ReturnType<typeof build> | undefined;
    try {
      if (!hasData(to)) await copyData(from, to);
      dataDir = to;
      next = build();
      await next.app.listen({ port, host: '0.0.0.0' });
      await setDataDir(baseDir, to);
      ({ app, db } = next);
      console.log(`\nData moved to ${to} (the copy in ${from} is kept; delete it when you no longer need it).`);
    } catch (err) {
      const error = `Could not move the data: ${(err as Error).message}`;
      console.error(error);
      if (next) {
        await next.app.close().catch(() => {});
        next.db.close();
      }
      dataDir = from;
      ({ app, db } = build(error));
      await app.listen({ port, host: '0.0.0.0' });
    }
  }

  const suffix = urlSuffix(port);
  const ipUrls = lanAddresses().map((a) => `http://${a.address}${suffix}`);
  console.log(`LocalChat is running.\n`);
  console.log(`  This machine:   http://localhost${suffix}`);
  console.log(`  Other devices:  http://${mdns.name}.local${suffix}`);
  for (const url of ipUrls) console.log(`                  ${url}`);
  console.log(`  Admin:          http://localhost${suffix}/admin (this machine only)`);
  if (process.env.LOCALCHAT_UI_PORT) {
    console.log(`\n  Dev mode: these are Vite's URLs (hot reload). Don't open the server's own port ${port}.`);
  }
  console.log(`\nData: ${dataDir}`);
  if (ipUrls[0]) qrcode.generate(ipUrls[0], { small: true });
  if (appMode) {
    line({
      event: 'ready',
      port,
      name: mdns.name,
      urls: {
        local: `http://localhost${suffix}`,
        lan: `http://${mdns.name}.local${suffix}`,
        ips: ipUrls,
        admin: `http://localhost${suffix}/admin`,
      },
      version: VERSION,
    });
  }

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
  if (appMode) {
    // A dead tray app breaks the stdout pipe: ignore EPIPE so a later line can't crash the shutdown below.
    process.stdout.on('error', () => {});
    process.stdin.on('end', shutdown);
    process.stdin.resume();
  }
}
