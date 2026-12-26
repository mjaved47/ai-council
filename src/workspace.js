// Agents never touch the real project. They work in a copy, and changes are
// only written back when the user accepts them.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { EXAMPLE_FOLDER } from './setup.js';

// Generated or bulky folders that are not copied.
const SKIP = new Set(['.git', 'node_modules', '.pio', 'build', 'dist', '__pycache__', '.venv', 'venv',
  '.gradle', '.idea', '.vs', 'managed_components', '.next', '.cache']);
// Antigravity runs commands it finds in these folders, so they never enter a copy
// and are never written back. Windows ignores upper and lower case in names.
export const isAgentFolder = name => /^([._]agents?|\.gemini)$/i.test(name);

const MAX_FILES = 20000;
const MAX_BYTES = 500 * 1024 * 1024;
const MAX_DIFF = 400 * 1024;
const SENSITIVE = /^(\.env(\..+)?|.*secrets?\.(h|hpp|ya?ml|json|py|ini)|credentials.*|service[-_]?account.*\.json|.*\.(pem|key|pfx|p12|ppk|keystore|jks)|id_(rsa|dsa|ecdsa|ed25519)|\.(npmrc|pypirc|netrc|htpasswd)|wpa_supplicant\.conf|sdkconfig)$/i;

const samePath = (a, b) => path.relative(a, b) === '';
const toNative = (root, rel) => path.join(root, ...rel.split('/'));

/** Every file under root as {rel, size}, using forward slashes. Links are not followed. */
export async function listFiles(root, excludeDir) {
  root = await fs.realpath(root); // so excludeDir is recognised even when root is reached through a link
  const files = [];
  const links = [];
  let bytes = 0;
  async function walk(dir, prefix) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = prefix + entry.name;
      if (isAgentFolder(entry.name)) continue;
      if (entry.isSymbolicLink()) { links.push(rel); continue; }
      if (entry.isDirectory()) {
        if (SKIP.has(entry.name) || (excludeDir && samePath(full, excludeDir))) continue;
        await walk(full, rel + '/');
      } else if (entry.isFile()) {
        const { size } = await fs.stat(full);
        bytes += size;
        files.push({ rel, size });
        if (files.length > MAX_FILES || bytes > MAX_BYTES) {
          throw new Error('This folder is too large to copy (over 20,000 files or 500 MB). Choose a single project folder.');
        }
      }
    }
  }
  await walk(root, '');
  return { files, bytes, links };
}

export async function inspectProject(root, excludeDir) {
  if (!path.isAbsolute(root)) throw new Error('Enter the full folder path, for example ' + EXAMPLE_FOLDER);
  const stat = await fs.stat(root).catch(() => null);
  if (!stat?.isDirectory()) throw new Error(`There is no folder at ${root}.`);
  const { files, bytes, links } = await listFiles(root, excludeDir);
  return {
    fileCount: files.length, bytes, links,
    sensitive: files.map(f => f.rel).filter(rel => SENSITIVE.test(rel.split('/').pop())),
    check: await suggestCheck(root, new Set(files.map(f => f.rel))),
  };
}

async function suggestCheck(root, names) {
  if (names.has('platformio.ini')) return 'pio run';
  if (names.has('package.json')) {
    try {
      const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
      const hasDeps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).length > 0;
      const install = !hasDeps ? '' : names.has('package-lock.json') ? 'npm ci && ' : 'npm install && ';
      if (pkg.scripts?.test) return install + 'npm test';
      if (pkg.scripts?.build) return install + 'npm run build';
    } catch { /* unreadable package.json: suggest nothing */ }
  }
  if ([...names].some(n => /(^|\/)(test_[^/]*|[^/]*_test)\.py$/.test(n))) return 'python -m pytest';
  if (names.has('Cargo.toml')) return 'cargo test';
  return '';
}

export async function copyTree(from, to, excludeDir) {
  const { files } = await listFiles(from, excludeDir);
  await fs.mkdir(to, { recursive: true });
  for (const { rel } of files) {
    const target = toNative(to, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(toNative(from, rel), target);
  }
}

async function hashFile(file) {
  try {
    return createHash('sha256').update(await fs.readFile(file)).digest('hex');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/** Compare two copies: [{path, kind: added|modified|deleted, before, after}] */
export async function compare(base, work) {
  const names = new Set();
  for (const root of [base, work]) for (const f of (await listFiles(root)).files) names.add(f.rel);
  const changes = [];
  for (const rel of [...names].sort()) {
    const before = await hashFile(toNative(base, rel));
    const after = await hashFile(toNative(work, rel));
    if (before === after) continue;
    changes.push({ path: rel, kind: before === null ? 'added' : after === null ? 'deleted' : 'modified', before, after });
  }
  return changes;
}

/** Text diff between folders named base and work that share a parent. */
export function diffText(parent) {
  return new Promise(resolve => {
    execFile('git', ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', 'diff', '--no-index', '--no-color', '--no-ext-diff', '--no-renames', 'base', 'work'],
      { cwd: parent, maxBuffer: 50 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
        // git exits with 1 when there are differences, which is the normal case.
        if (err && err.code !== 1) return resolve('The text diff is unavailable because Git could not run. The changed files are listed above.');
        const text = stdout.replaceAll('a/base/', 'a/').replaceAll('b/work/', 'b/');
        resolve(text.length > MAX_DIFF ? text.slice(0, MAX_DIFF) + '\n[Diff shortened here]' : text);
      });
  });
}

async function put(source, target) {
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.copyFile(source, target);
}

async function assertUnchanged(project, changes, key, message) {
  const conflicts = [];
  for (const c of changes) if (await hashFile(toNative(project, c.path)) !== c[key]) conflicts.push(c.path);
  if (conflicts.length) throw new Error(`${message} ${conflicts.join(', ')}. Nothing was changed.`);
}

/** Write accepted changes to the real project, after backing up what they replace. */
export async function applyChanges({ project, work, backup, changes }) {
  await assertUnchanged(project, changes, 'before', 'These files changed in your project after the run started:');
  for (const c of changes) if (c.before !== null) await put(toNative(project, c.path), toNative(backup, c.path));
  try {
    for (const c of changes) {
      const target = toNative(project, c.path);
      if (c.after === null) await fs.rm(target);
      else await put(toNative(work, c.path), target);
    }
  } catch (err) {
    await restore({ project, backup, changes });
    throw new Error(`Could not write to the project, so the original files were put back. ${err.message}`);
  }
}

async function restore({ project, backup, changes }) {
  for (const c of changes) {
    const target = toNative(project, c.path);
    if (c.before === null) await fs.rm(target, { force: true });
    else await put(toNative(backup, c.path), target);
  }
}

export async function undoChanges({ project, backup, changes }) {
  await assertUnchanged(project, changes, 'after', 'These files were edited after you accepted the changes:');
  await restore({ project, backup, changes });
}
