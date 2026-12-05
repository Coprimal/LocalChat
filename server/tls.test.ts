import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { connect, createServer } from 'node:tls';
import { type Ca, caFingerprint, issueLeaf, loadCa, signLeaf } from './tls.ts';

const dir = mkdtempSync(join(tmpdir(), 'localchat-tls-'));
let ca: Ca;

before(async () => {
  ca = await loadCa(join(dir, 'ca'));
});

after(() => rmSync(dir, { recursive: true, force: true }));

/**
 * Serves `leaf` on 127.0.0.1 and connects to it trusting only the CA: `authorized` when the handshake passes, else the
 * verifier's error code and message.
 */
async function handshake(leaf: { key: string; cert: string }, servername: string) {
  const server = createServer({ key: leaf.key, cert: leaf.cert }, (s) => s.end());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    return await new Promise<{ authorized: boolean } | { code: string; message: string }>((resolve) => {
      const socket = connect({ port, host: '127.0.0.1', ca: [ca.pem], servername }, () => {
        resolve({ authorized: socket.authorized });
        socket.destroy();
      });
      socket.once('error', (err: NodeJS.ErrnoException) => resolve({ code: err.code ?? '', message: err.message }));
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('a leaf for a .local name and a private IP is trusted', async () => {
  const leaf = await issueLeaf(ca, ['chat.local'], ['192.168.1.5']);
  assert.deepEqual(await handshake(leaf, 'chat.local'), { authorized: true });
});

test('a leaf for a public name is refused by the name constraints, not the hostname check', async () => {
  const leaf = await signLeaf(ca, ['example.com'], []);
  // OpenSSL's X509_V_ERR_PERMITTED_VIOLATION has no Node code of its own: Node reports it as UNSPECIFIED. A hostname
  // mismatch would be ERR_TLS_CERT_ALTNAME_INVALID instead.
  assert.deepEqual(await handshake(leaf, 'example.com'), { code: 'UNSPECIFIED', message: 'permitted subtree violation' });
});

test('a leaf for a public IP is refused by the name constraints', async () => {
  // A permitted name first, so only the iPAddress constraint can refuse the leaf.
  const leaf = await signLeaf(ca, ['evil.local'], ['192.168.1.5', '8.8.8.8']);
  assert.deepEqual(await handshake(leaf, 'evil.local'), { code: 'UNSPECIFIED', message: 'permitted subtree violation' });
});

test('the CA is limited to TLS servers', () => {
  // Extended Key Usage serverAuth only: Windows then refuses what it signs for software or email.
  assert.deepEqual(new X509Certificate(ca.pem).keyUsage, ['1.3.6.1.5.5.7.3.1']);
});

test('the CA is created once and its key is private', async () => {
  const keyFile = join(dir, 'ca', 'ca.key');
  if (process.platform !== 'win32') chmodSync(keyFile, 0o644);
  const again = await loadCa(join(dir, 'ca'));
  assert.equal(caFingerprint(again), caFingerprint(ca));
  if (process.platform !== 'win32') assert.equal(statSync(keyFile).mode & 0o777, 0o600);
});

test('two loads at once share one CA', async () => {
  const fresh = join(dir, 'race');
  const [a, b] = await Promise.all([loadCa(fresh), loadCa(fresh)]);
  assert.equal(caFingerprint(a), caFingerprint(b));
  assert.equal(caFingerprint(await loadCa(fresh)), caFingerprint(a));
});

test('a key that cannot be read is kept, not replaced', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const keyFile = join(dir, 'ca', 'ca.key');
  chmodSync(keyFile, 0o000);
  try {
    await assert.rejects(loadCa(join(dir, 'ca')), { code: 'EACCES' });
  } finally {
    chmodSync(keyFile, 0o600);
  }
  assert.equal(caFingerprint(await loadCa(join(dir, 'ca'))), caFingerprint(ca));
});

test('a damaged CA, or a key without its certificate, is kept and reported', async () => {
  const damaged = join(dir, 'damaged');
  mkdirSync(damaged);
  writeFileSync(join(damaged, 'ca.key'), 'garbage');
  writeFileSync(join(damaged, 'ca.crt'), 'garbage');
  await assert.rejects(loadCa(damaged), /can't be used/);
  const orphan = join(dir, 'orphan');
  mkdirSync(orphan);
  writeFileSync(join(orphan, 'ca.key'), 'garbage');
  await assert.rejects(loadCa(orphan), /has a key but no certificate/);
  assert.equal(readFileSync(join(damaged, 'ca.key'), 'utf8'), 'garbage');
  assert.equal(readFileSync(join(orphan, 'ca.key'), 'utf8'), 'garbage');
});
