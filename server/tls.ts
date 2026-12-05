import { createHash, createPrivateKey, X509Certificate as NodeCert } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { AsnConvert } from '@peculiar/asn1-schema';
import { GeneralName, GeneralSubtree, GeneralSubtrees, NameConstraints, id_ce_nameConstraints } from '@peculiar/asn1-x509';
import type * as X509 from '@peculiar/x509';

// A local CA that each guest device trusts once. Its Name Constraints limit it to `.local` names, `localhost` and
// private IPv4 ranges, so a leaked key can't vouch for any public site; its Extended Key Usage limits it to TLS servers,
// which Windows enforces on a trusted root (signed software or email from it is refused there; macOS ignores it).

const DAY = 24 * 60 * 60 * 1000;
const EC = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const SIGN = { name: 'ECDSA', hash: 'SHA-256' } as const;
/** The IPv4 ranges the CA may sign for: [network, prefix length]. */
const IP_RANGES: [string, number][] = [
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['127.0.0.0', 8],
];

/** The CA: its certificate (also as PEM) and its private key. */
export interface Ca {
  cert: X509.X509Certificate;
  pem: string;
  key: CryptoKey;
}

let loading: Promise<typeof X509> | undefined;

/**
 * Loads @peculiar/x509 on first use. Its DI container (tsyringe) throws on import without a Reflect metadata
 * polyfill; it only reads metadata that is never set, so two stubs are enough. A static import would run before them.
 */
function x509(): Promise<typeof X509> {
  const reflect = Reflect as unknown as Record<string, unknown>;
  reflect.getMetadata ??= () => undefined;
  reflect.getOwnMetadata ??= () => undefined;
  return (loading ??= import('@peculiar/x509'));
}

const toPem = (lib: typeof X509, der: ArrayBuffer, tag: string) => lib.PemConverter.encode(der, tag);

/** A random 16-byte serial, positive and without a leading zero byte. */
function serial(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[0] = (bytes[0] & 0x7f) | 0x40;
  return Buffer.from(bytes).toString('hex');
}

/** The CA's Name Constraints extension (critical): permitted `local`, `localhost` and the private IPv4 ranges. */
function nameConstraints(lib: typeof X509): X509.Extension {
  const permitted = new GeneralSubtrees([
    new GeneralSubtree({ base: new GeneralName({ dNSName: 'local' }) }),
    new GeneralSubtree({ base: new GeneralName({ dNSName: 'localhost' }) }),
    ...IP_RANGES.map(([net, bits]) => new GeneralSubtree({ base: new GeneralName({ iPAddress: `${net}/${bits}` }) })),
  ]);
  const value = AsnConvert.serialize(new NameConstraints({ permittedSubtrees: permitted }));
  return new lib.Extension(id_ce_nameConstraints, true, value);
}

async function createCa(lib: typeof X509): Promise<Ca> {
  const keys = await crypto.subtle.generateKey(EC, true, ['sign', 'verify']);
  const now = Date.now();
  const cert = await lib.X509CertificateGenerator.createSelfSigned({
    serialNumber: serial(),
    name: [{ CN: [`LocalChat CA (${hostname()})`] }],
    notBefore: new Date(now - DAY),
    notAfter: new Date(now + 3650 * DAY),
    signingAlgorithm: SIGN,
    keys,
    extensions: [
      new lib.BasicConstraintsExtension(true, 0, true),
      new lib.KeyUsagesExtension(lib.KeyUsageFlags.keyCertSign | lib.KeyUsageFlags.cRLSign, true),
      await lib.SubjectKeyIdentifierExtension.create(keys.publicKey),
      nameConstraints(lib),
      // Not critical, as on public CAs. Windows refuses other uses of what it signs (NotValidForUsage); macOS doesn't
      // check a trusted root's EKU, so there the trust step itself is limited to SSL.
      new lib.ExtendedKeyUsageExtension([lib.ExtendedKeyUsage.serverAuth]),
    ],
  });
  return { cert, pem: cert.toString('pem'), key: keys.privateKey };
}

/**
 * The CA saved in `dir`; `missing` when there is no `ca.key` yet, `pending` when there is a key but no `ca.crt` yet
 * (another process is saving them). A pair that can't be used, or can't be read, is an error: `loadCa` never deletes,
 * moves or overwrites a `ca.key`, since a new CA means every device has to trust it again.
 */
async function readCa(lib: typeof X509, dir: string): Promise<Ca | 'missing' | 'pending'> {
  const keyFile = join(dir, 'ca.key');
  // The certificate first: it is renamed into place after the key is fully written, so once it exists the key is whole
  // (unless an old ca.crt was left without its key: then a load racing the new CA reports a mismatch).
  const pem = await readFile(join(dir, 'ca.crt'), 'utf8').catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  });
  let keyPem: string;
  try {
    keyPem = await readFile(keyFile, 'utf8');
  } catch (err) {
    // No key: a certificate on its own is no use, a new CA replaces it.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw err;
  }
  if (process.platform !== 'win32') await chmod(keyFile, 0o600);
  if (pem === undefined) return 'pending';
  try {
    // Node's own check, so the verdict on an existing CA never depends on the X.509 library's version.
    if (!new NodeCert(pem).checkPrivateKey(createPrivateKey(keyPem))) throw new Error('mismatch');
    const cert = new lib.X509Certificate(pem);
    const key = await crypto.subtle.importKey('pkcs8', lib.PemConverter.decodeFirst(keyPem), EC, false, ['sign']);
    return { cert, pem, key };
  } catch {
    throw new Error(`The LocalChat CA in ${dir} can't be used: ca.key and ca.crt are damaged or don't match. ${REMOVE}`);
  }
}

const REMOVE = 'Remove that folder to create a new CA; every device must then trust the new one.';

/**
 * The CA in `dir` (`ca.key`, `ca.crt`), created on the first run: ECDSA P-256, valid ~10 years, limited by Name
 * Constraints to `.local` names, `localhost` and private IPv4 ranges, and by Extended Key Usage to TLS servers (a CA
 * saved before that has no EKU and is kept as it is). `dir` is kept at mode 0700, `ca.key` at 0600.
 */
export async function loadCa(dir: string): Promise<Ca> {
  const lib = await x509();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await chmod(dir, 0o700);
  const saved = await readCa(lib, dir);
  if (typeof saved === 'object') return saved;
  if (saved === 'missing') {
    const ca = await createCa(lib);
    const keyPem = toPem(lib, await crypto.subtle.exportKey('pkcs8', ca.key), 'PRIVATE KEY');
    // The certificate is written first, so a single rename separates the key from a complete pair.
    const tmp = join(dir, `ca.crt.${crypto.randomUUID()}.tmp`);
    await writeFile(tmp, ca.pem);
    try {
      // `wx` makes the key file a lock: when two processes start at once, one saves its CA and the other uses it.
      await writeFile(join(dir, 'ca.key'), keyPem, { flag: 'wx', mode: 0o600 });
      await rename(tmp, join(dir, 'ca.crt'));
      return ca;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    } finally {
      await rm(tmp, { force: true });
    }
  }
  // Another process holds the key and is saving the certificate: wait ~3 s for it.
  for (let i = 0; i < 30; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const ca = await readCa(lib, dir);
    if (typeof ca === 'object') return ca;
  }
  throw new Error(`The LocalChat CA in ${dir} has a key but no certificate: another process is still saving it, or one stopped while saving it. ${REMOVE}`);
}

/**
 * Signs a TLS server leaf for `names` and `ips` with no filtering: valid 397 days from yesterday, CN = the first name
 * (or IP). Returns the PEM key, `cert` = leaf + CA chain, and the expiry. For tests and the spike only: the app calls
 * `issueLeaf`.
 */
export async function signLeaf(ca: Ca, names: string[], ips: string[]): Promise<{ key: string; cert: string; notAfter: Date }> {
  const lib = await x509();
  const cn = names[0] ?? ips[0];
  if (!cn) throw new Error('A leaf needs at least one name or IP.');
  const keys = await crypto.subtle.generateKey(EC, true, ['sign', 'verify']);
  const now = Date.now();
  const notAfter = new Date(now + 396 * DAY);
  const leaf = await lib.X509CertificateGenerator.create({
    serialNumber: serial(),
    subject: [{ CN: [cn] }],
    issuer: ca.cert.subjectName,
    notBefore: new Date(now - DAY),
    notAfter,
    signingAlgorithm: SIGN,
    publicKey: keys.publicKey,
    signingKey: ca.key,
    extensions: [
      new lib.BasicConstraintsExtension(false, undefined, true),
      new lib.KeyUsagesExtension(lib.KeyUsageFlags.digitalSignature, true),
      new lib.ExtendedKeyUsageExtension([lib.ExtendedKeyUsage.serverAuth]),
      new lib.SubjectAlternativeNameExtension([
        ...names.map((value) => ({ type: 'dns' as const, value })),
        ...ips.map((value) => ({ type: 'ip' as const, value })),
      ]),
      await lib.SubjectKeyIdentifierExtension.create(keys.publicKey),
      await lib.AuthorityKeyIdentifierExtension.create(ca.cert.publicKey),
    ],
  });
  const key = toPem(lib, await crypto.subtle.exportKey('pkcs8', keys.privateKey), 'PRIVATE KEY');
  return { key, cert: `${leaf.toString('pem')}\n${ca.pem}\n`, notAfter };
}

const toInt = (ip: string) => ip.split('.').reduce((n, b) => n * 256 + Number(b), 0);
const isIPv4 = (ip: string) => /^(\d{1,3}\.){3}\d{1,3}$/.test(ip) && ip.split('.').every((b) => Number(b) <= 255);

/** True for an IPv4 address inside the CA's permitted ranges. */
export function permittedIp(ip: string): boolean {
  if (!isIPv4(ip)) return false;
  return IP_RANGES.some(([net, bits]) => (toInt(ip) >>> (32 - bits)) === (toInt(net) >>> (32 - bits)));
}

/** True for `localhost` and `*.local` names, the ones the CA's Name Constraints permit. */
function permittedName(name: string): boolean {
  const n = name.toLowerCase();
  return n === 'localhost' || n.endsWith('.local');
}

/**
 * Signs a TLS server leaf for the names and IPv4 addresses the CA may vouch for. Others are dropped: a single name
 * outside the CA's constraints gets the whole leaf rejected. Throws when no name is left.
 */
export async function issueLeaf(ca: Ca, names: string[], ips: string[]) {
  const kept = names.filter(permittedName);
  // A leaf without a DNS name gets an IP as its CN, which verifiers check against the dNSName constraint and refuse.
  if (!kept.length) throw new Error('A leaf needs at least one .local name or localhost.');
  return signLeaf(ca, kept, ips.filter(permittedIp));
}

/** The CA's DER bytes, for download. */
export const caDer = (ca: Ca) => Buffer.from(ca.cert.rawData);

/** SHA-256 of the CA's DER as uppercase colon hex (AB:CD:...), to compare with what a device shows. */
export function caFingerprint(ca: Ca): string {
  return createHash('sha256').update(caDer(ca)).digest('hex').toUpperCase().match(/../g)!.join(':');
}
