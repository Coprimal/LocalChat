import { existsSync, readFileSync } from 'node:fs';
import { access, constants, cp, mkdir, readdir, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

// The data can live outside the base folder (--data, default ~/.localchat), e.g. in a folder that iCloud Drive or
// Google Drive syncs: <base>/location.json then names it. The admin page writes that file.

const POINTER = 'location.json';
/** What a data folder holds, copied when the data moves. */
const DATA_ENTRIES = ['localchat.db', 'files', 'avatars'];
/** Entries that don't make a folder "not empty" (`tls`: the base folder's CA, which never moves). */
const IGNORED = new Set(['.DS_Store', 'desktop.ini', 'Icon\r', POINTER, 'tls']);

/** An error whose message is safe to show on the admin page. */
export class StorageError extends Error {}

/** The data folder: the one named by <base>/location.json, else `base` itself. */
export function resolveDataDir(base: string): string {
  try {
    const { dataDir } = JSON.parse(readFileSync(join(base, POINTER), 'utf8'));
    if (typeof dataDir === 'string' && isAbsolute(dataDir)) return dataDir;
  } catch {}
  return base;
}

export const hasData = (dir: string) => existsSync(join(dir, 'localchat.db'));

const inside = (child: string, parent: string) => {
  const rel = relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
};

/**
 * Checks that the data can move from `from` to `target`. "existing": the target already holds LocalChat data and is
 * used as it is; "copy": the target is a new or empty folder that gets a copy.
 */
export async function checkTarget(from: string, target: string): Promise<{ path: string; mode: 'copy' | 'existing' }> {
  if (!isAbsolute(target)) throw new StorageError('Enter a full path.');
  const path = resolve(target);
  if (path === resolve(from)) throw new StorageError('The data is already in this folder.');
  if (inside(path, from)) throw new StorageError('Pick a folder outside the current data folder.');
  if (hasData(path)) return { path, mode: 'existing' };
  const info = await stat(path).catch(() => undefined);
  if (info && !info.isDirectory()) throw new StorageError('This is a file, not a folder.');
  if (info && (await readdir(path)).some((name) => !IGNORED.has(name))) {
    throw new StorageError('This folder is not empty. Pick an empty folder, or a new one (it is created).');
  }
  // The nearest existing folder must be writable, so the folder can be created and filled.
  let probe = path;
  while (!existsSync(probe) && dirname(probe) !== probe) probe = dirname(probe);
  try {
    await access(probe, constants.W_OK);
  } catch {
    throw new StorageError(`Can't write to ${probe}.`);
  }
  return { path, mode: 'copy' };
}

/** Copies the data of `from` into the empty folder `to` (the database must be closed). Leaves `from` as it is. */
export async function copyData(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true, mode: 0o700 });
  const copied: string[] = [];
  try {
    for (const entry of DATA_ENTRIES) {
      if (!existsSync(join(from, entry))) continue;
      copied.push(entry);
      await cp(join(from, entry), join(to, entry), { recursive: true, errorOnExist: true, force: false });
    }
  } catch (err) {
    for (const entry of copied) await rm(join(to, entry), { recursive: true, force: true });
    throw err;
  }
}

/** Remembers the data folder for the next starts: location.json in `base`, or none when it is `base` itself. */
export async function setDataDir(base: string, dataDir: string): Promise<void> {
  const file = join(base, POINTER);
  if (resolve(dataDir) === resolve(base)) await unlink(file).catch(() => {});
  else await writeFile(file, `${JSON.stringify({ dataDir: resolve(dataDir) }, null, 2)}\n`, { mode: 0o600 });
}

const isDir = (path: string) => stat(path).then((s) => s.isDirectory(), () => false);

/** Folders worth a shortcut on the admin page: home, iCloud Drive and the cloud drives found on this machine. */
export async function suggestions(): Promise<{ label: string; path: string }[]> {
  const home = homedir();
  const found: { label: string; path: string }[] = [{ label: 'Home', path: home }];
  const add = async (label: string, path: string) => {
    if (await isDir(path)) found.push({ label, path });
  };
  await add('iCloud Drive', join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs'));
  // macOS File Provider drives: GoogleDrive-<account>, OneDrive-<account>, Dropbox, Box, ...
  const cloud = join(home, 'Library', 'CloudStorage');
  for (const name of await readdir(cloud).catch(() => [] as string[])) {
    const [kind, account] = name.split(/-(.*)/s);
    const label = { GoogleDrive: 'Google Drive', OneDrive: 'OneDrive', Dropbox: 'Dropbox', Box: 'Box' }[kind] ?? kind;
    const path = join(cloud, name);
    const myDrive = join(path, 'My Drive');
    await add(account ? `${label} (${account})` : label, (await isDir(myDrive)) ? myDrive : path);
  }
  for (const name of ['Dropbox', 'Google Drive', 'OneDrive']) await add(name, join(home, name));
  return found;
}

/** The subfolders of a folder (no hidden ones), for the folder picker. */
export async function listFolders(path: string): Promise<{ path: string; parent: string | null; folders: string[] }> {
  if (!isAbsolute(path)) throw new StorageError('Enter a full path.');
  const dir = resolve(path);
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new StorageError(code === 'ENOENT' ? 'No such folder.' : code === 'ENOTDIR' ? 'Not a folder.' : `Can't open this folder (${code}).`);
  }
  const folders = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
  return { path: dir, parent: dirname(dir) === dir ? null : dirname(dir), folders };
}
