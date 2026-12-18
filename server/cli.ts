import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import type { Server as HttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { homedir, hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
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
  --https-port <n>    HTTPS port (default: the last one, else 443, else 8443, else any free port)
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

/** Listens on 0.0.0.0:`port`. A failed listen leaves the server as it was, ready to try another port. */
function listen(server: HttpsServer, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen({ port, host: '0.0.0.0' });
  });
}

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      port: { type: 'string' },
      'https-port': { type: 'string' },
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
  const httpsPortArg = opts['https-port'] === undefined ? undefined : Number(opts['https-port']);
  if (httpsPortArg !== undefined && !(Number.isInteger(httpsPortArg) && httpsPortArg >= 0 && httpsPortArg <= 65535)) {
    fail(`Invalid --https-port: ${opts['https-port']}`);
  }
  const maxUploadMB = Number(opts['max-upload']);
  if (!(maxUploadMB > 0)) fail(`Invalid --max-upload: ${opts['max-upload']}`);
  if (!/^[a-z0-9]([a-z0-9-]{0,50}[a-z0-9])?$/i.test(opts.name)) fail(`Invalid --name: ${opts.name}`);
  // App mode (desktop tray app): JSON lines on stdout, and the end of stdin stops the server (Windows has no
  // SIGTERM for a child process).
  const appMode = process.env.LOCALCHAT_APP === '1';
  const line = (o: object) => process.stdout.write(JSON.stringify(o) + '\n');
  // The update the tray app has downloaded (it says so on stdin), applied when the admin asks: see appUpdate.
  let updateVersion: string | null = null;
  const appUpdate = appMode
    ? { available: () => updateVersion, apply: () => line({ event: 'apply-update' }) }
    : undefined;

  const { buildApp } = await import('./app.ts');
  const { attachSecure, attachSocket } = await import('./socket.ts');
  const { httpsSuffix, lanAddresses, startMdns, urlSuffix } = await import('./mdns.ts');
  const { caDer, caFingerprint, issueLeaf, loadCa, permittedIp } = await import('./tls.ts');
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

  // The final mDNS name, known once mDNS answers (after the HTTP listen).
  let mdnsName: string | undefined;
  const permittedIps = () => lanAddresses().map((a) => a.address).filter(permittedIp);
  // The CA lives in the base folder, never in a moved data folder. Off in `pnpm dev`: people open Vite over HTTP.
  const tlsDir = join(baseDir, 'tls');
  const tls = process.env.LOCALCHAT_UI_PORT ? undefined : await setupTls();

  /** The CA, and a leaf for this host's names and IPs that is kept until they change or it nears its expiry. */
  async function setupTls() {
    let ca: Awaited<ReturnType<typeof loadCa>>;
    try {
      ca = await loadCa(tlsDir);
    } catch (err) {
      console.log(`HTTPS is off: ${(err as Error).message}`);
      return undefined;
    }
    const own = hostname().toLowerCase().replace(/\.local$/, '');
    let leaf: { key: string; cert: string; notAfter: Date; id: string } | undefined;
    const wanted = () => {
      const names = [`${mdnsName ?? opts.name.toLowerCase()}.local`, 'localhost'];
      // This machine's own .local name too (macOS answers it over mDNS), when it is a valid DNS label.
      if (/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(own) && !names.includes(`${own}.local`)) names.push(`${own}.local`);
      const ips = ['127.0.0.1', ...permittedIps()];
      return { names, ips, id: JSON.stringify([names, ips]) };
    };
    return {
      caDer: caDer(ca),
      fingerprint: caFingerprint(ca),
      /** The same object until the names or IPs change, or it expires within 30 days. */
      async leaf() {
        const w = wanted();
        if (!leaf || leaf.id !== w.id || leaf.notAfter.getTime() - Date.now() < 30 * 24 * 3600 * 1000) {
          leaf = { ...(await issueLeaf(ca, w.names, w.ips)), id: w.id };
        }
        return leaf;
      },
    };
  }

  // fail(): only when the old folder can't start again either.
  const onRelocate = (to: string) => void relocate(to).catch((err) => fail(`LocalChat stopped: ${(err as Error).message}`));
  const build = (relocateError?: string) => {
    const built = buildApp({
      dataDir, baseDir, maxUploadMB, relocate: onRelocate, relocateError, tls, mdnsName: () => mdnsName, appUpdate,
    });
    const io = attachSocket(built.app, built.db, built.events);
    // Here, so it survives a data-folder move (which builds the app again).
    if (appMode) built.events.on('clients', (count) => line({ event: 'clients', count }));
    return { ...built, io };
  };
  let { app, db, secureServer, io } = build();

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
  mdnsName = mdns.name;

  // An explicit --https-port is strict; otherwise the last one (a stable origin keeps an installed web app and its
  // notification permission), then 443, then 8443, then any free port. A data-folder move keeps the bound one.
  let httpsPort: number | undefined;
  const portFile = join(tlsDir, 'port');
  const saved = Number(await readFile(portFile, 'utf8').catch(() => ''));
  const httpsPorts =
    httpsPortArg !== undefined
      ? [httpsPortArg]
      : [...new Set([...(Number.isInteger(saved) && saved > 0 && saved <= 65535 ? [saved] : []), 443, 8443, 0])];
  let applied: object | undefined;
  await startHttps();

  /**
   * Sets the leaf on the current app's HTTPS server, listens it, then serves Socket.IO there too. Never throws: on any
   * failure HTTPS stays off with one warning on stdout (stderr lines become the tray app's error), and HTTP goes on.
   */
  async function startHttps() {
    const server = secureServer;
    if (!server || !tls) return;
    let error = '';
    try {
      const leaf = await tls.leaf();
      server.setSecureContext({ key: leaf.key, cert: leaf.cert });
      applied = leaf;
      for (const p of httpsPort === undefined ? httpsPorts : [httpsPort]) {
        try {
          await listen(server, p);
          httpsPort = (server.address() as AddressInfo).port;
          await writeFile(portFile, String(httpsPort)).catch(() => {});
          attachSecure(io, server);
          return;
        } catch (err) {
          error = `port ${p}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`;
        }
      }
    } catch (err) {
      error = (err as Error).message;
    }
    console.log(`HTTPS is off (${error}). HTTP keeps working.`);
  }

  // A host that moves to another network gets a new IP: a new leaf keeps https://<ip> valid (and renews it in time).
  if (tls) {
    setInterval(async () => {
      const server = secureServer;
      if (!server?.listening) return;
      try {
        const leaf = await tls.leaf();
        if (leaf !== applied) server.setSecureContext({ key: leaf.key, cert: leaf.cert });
        applied = leaf;
      } catch (err) {
        console.log(`HTTPS certificate not renewed: ${(err as Error).message}`);
      }
    }, 60_000).unref();
  }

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
      ({ app, db, secureServer, io } = next);
      console.log(`\nData moved to ${to} (the copy in ${from} is kept; delete it when you no longer need it).`);
    } catch (err) {
      const error = `Could not move the data: ${(err as Error).message}`;
      console.error(error);
      if (next) {
        await next.app.close().catch(() => {});
        next.db.close();
      }
      dataDir = from;
      ({ app, db, secureServer, io } = build(error));
      await app.listen({ port, host: '0.0.0.0' });
    }
    // Outside the try: HTTPS failures only warn, and never undo the move.
    await startHttps();
  }

  const suffix = urlSuffix(port);
  const ipUrls = lanAddresses().map((a) => `http://${a.address}${suffix}`);
  console.log(`LocalChat is running.\n`);
  console.log(`  This machine:   http://localhost${suffix}`);
  console.log(`  Other devices:  http://${mdns.name}.local${suffix}`);
  for (const url of ipUrls) console.log(`                  ${url}`);
  console.log(`  Admin:          http://localhost${suffix}/admin (this machine only)`);
  if (tls && httpsPort !== undefined) {
    const sfx = httpsSuffix(httpsPort);
    const urls = [`https://${mdns.name}.local${sfx}`, `https://localhost${sfx}`, ...permittedIps().map((ip) => `https://${ip}${sfx}`)];
    console.log(`  HTTPS:          ${urls.join('\n                  ')}`);
    console.log(`  CA fingerprint: ${tls.fingerprint}`);
    console.log(`  Trust the CA:   http://${mdns.name}.local${suffix}/setup`);
  }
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
    // JSON lines from the tray: {"event":"update","version":"1.2.4"} once an update is downloaded, version null
    // when it is no longer offered.
    createInterface({ input: process.stdin }).on('line', (text) => {
      try {
        const msg = JSON.parse(text) as { event?: unknown; version?: unknown };
        if (msg.event === 'update') updateVersion = typeof msg.version === 'string' && msg.version ? msg.version : null;
      } catch {
        // Not a line for us.
      }
    });
    process.stdin.resume();
  }
}
