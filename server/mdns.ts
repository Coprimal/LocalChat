import { networkInterfaces } from 'node:os';
import makeMdns from 'multicast-dns';

/** Non-internal IPv4 addresses of this machine, read fresh on every call. */
export function lanAddresses() {
  return Object.values(networkInterfaces())
    .flatMap((list) => list ?? [])
    .filter((a) => a.family === 'IPv4' && !a.internal);
}

/**
 * The port part of the URLs people open (empty for port 80). In `pnpm dev` they open Vite (LOCALCHAT_UI_PORT=5173),
 * which passes the API to this server, so the URLs name Vite's port, not the server's.
 */
export function urlSuffix(serverPort: number): string {
  const port = Number(process.env.LOCALCHAT_UI_PORT) || serverPort;
  return port === 80 ? '' : `:${port}`;
}

/** The port part of the HTTPS URLs (empty for port 443). HTTPS is off in `pnpm dev`, so no Vite override here. */
export function httpsSuffix(port: number): string {
  return port === 443 ? '' : `:${port}`;
}

const toInt =(ip: string) => ip.split('.').reduce((n, b) => n * 256 + Number(b), 0);

/** The address on the same subnet as `remote`, else the first one (also for this host's own queries). */
function addressFor(remote: string): string | undefined {
  const addrs = lanAddresses();
  // This host asks on every interface (VM bridges too): answer each with the main address, so
  // bridge-only addresses don't end up in the caches of other devices.
  if (addrs.some((a) => a.address === remote)) return addrs[0]?.address;
  const r = toInt(remote);
  const same = addrs.find((a) => {
    const mask = toInt(a.netmask);
    return (toInt(a.address) & mask) >>> 0 === (r & mask) >>> 0;
  });
  return (same ?? addrs[0])?.address;
}

/**
 * Answers `<name>.local` over mDNS. Probes ~1 s first: when another host answers for the name,
 * tries `<name>-2`, `<name>-3`, ... Returns the final name and a `stop()` that sends a goodbye.
 */
export async function startMdns(base: string) {
  const mdns = makeMdns();
  mdns.on('error', (err) => console.warn(`mDNS unavailable (${err.message}): use the IP address instead.`));

  function isTaken(host: string): Promise<boolean> {
    return new Promise((resolve) => {
      const onResponse = (res: makeMdns.ResponsePacket) => {
        if (res.answers.some((a) => a.type === 'A' && a.name.toLowerCase() === host && (a.ttl ?? 1) > 0)) done(true);
      };
      const ask = () => mdns.query({ questions: [{ name: host, type: 'A' }] });
      const retry = setTimeout(ask, 500);
      const timer = setTimeout(() => done(false), 1000);
      function done(taken: boolean) {
        clearTimeout(retry);
        clearTimeout(timer);
        mdns.off('response', onResponse);
        resolve(taken);
      }
      mdns.on('response', onResponse);
      ask();
    });
  }

  let name = base;
  for (let i = 2; await isTaken(`${name}.local`); i++) name = `${base}-${i}`;
  const host = `${name}.local`;
  const answered = new Set<string>();

  mdns.on('query', (query, rinfo) => {
    for (const q of query.questions) {
      if (q.name.toLowerCase() !== host) continue;
      if (q.type === 'A') {
        const ip = addressFor(rinfo.address);
        if (!ip) continue;
        answered.add(ip);
        mdns.respond({ answers: [{ name: host, type: 'A', ttl: 120, flush: true, data: ip }] });
      } else if (q.type === 'AAAA') {
        // "No IPv6 here": without it macOS waits ~2 s for an AAAA answer before using the A record.
        mdns.respond({
          answers: [{ name: host, type: 'NSEC', ttl: 120, flush: true, data: { nextDomain: host, rrtypes: ['A'] } }],
        });
      }
    }
  });

  /** Sends a goodbye (TTL 0) for every address it answered with, then closes the socket. */
  function stop(): Promise<void> {
    return new Promise((resolve) => {
      const answers = [...answered].map((ip) => ({ name: host, type: 'A' as const, ttl: 0, flush: true, data: ip }));
      const close = () => mdns.destroy(() => resolve());
      if (answers.length) mdns.respond({ answers }, close);
      else close();
    });
  }

  return { name, stop };
}
