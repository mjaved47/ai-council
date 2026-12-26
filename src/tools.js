// The file tools AI Council gives to models that are reached over an API. The
// model only asks; this code does the work, and only inside the project copy.
import fs from 'node:fs/promises';
import path from 'node:path';
import { listFiles, isAgentFolder } from './workspace.js';

const MAX_READ = 60 * 1024;
const MAX_WRITE = 2 * 1024 * 1024;
const MAX_LISTED = 1000;
const MAX_MATCHES = 80;

const text = description => ({ type: 'string', description });
const tool = (name, description, properties, required = Object.keys(properties)) =>
  ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } });

const READ = [
  tool('list_files', 'List the project files. Give a folder to list only that folder.', { folder: text('Folder, or an empty string for all') }, []),
  tool('read_file', 'Read a text file.', { path: text('File path inside the project'), start_line: { type: 'integer', description: 'First line to read, from 1' } }, ['path']),
  tool('search', 'Find text in the project files, ignoring upper and lower case.', { text: text('Exact text to find') }),
];
const WRITE = [
  tool('write_file', 'Create a file or replace all of its content.', { path: text('File path inside the project'), content: text('The full new content') }),
  tool('edit_file', 'Replace one piece of text in a file. The old text must appear exactly once.', { path: text('File path inside the project'), old_text: text('Text to replace'), new_text: text('Replacement') }),
  tool('delete_file', 'Delete a file.', { path: text('File path inside the project') }),
];

export const toolList = access => access === 'write' ? [...READ, ...WRITE] : READ;

/** The full path of a project file. Throws for anything that would leave the folder, including through a link. */
async function inside(cwd, given) {
  if (typeof given !== 'string' || !given.trim() || given.includes('\0')) throw new Error('Give a file path inside the project.');
  const root = await fs.realpath(cwd);
  const full = path.resolve(root, given);
  const rel = path.relative(root, full);
  // A colon would reach a drive or a hidden data stream on Windows.
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || (process.platform === 'win32' && given.replace(/^[a-z]:[\\/]/i, '').includes(':'))) throw new Error('That path is outside the project.');
  if (rel.split(path.sep).some(part => isAgentFolder(part) || part.toLowerCase() === '.git')) throw new Error('That folder is reserved.');
  let existing = full;
  while (!await fs.lstat(existing).catch(() => null)) existing = path.dirname(existing);
  const real = path.relative(root, await fs.realpath(existing));
  if (real.startsWith('..') || path.isAbsolute(real)) throw new Error('That path is outside the project.');
  return full;
}

async function readText(file) {
  const data = await fs.readFile(file);
  if (data.subarray(0, 8000).includes(0)) throw new Error('This is not a text file.');
  return data.toString('utf8');
}

const actions = {
  async list_files(cwd, { folder = '' }) {
    const prefix = folder.replaceAll('\\', '/').replace(/^\.?\/+|\/+$|^\.$/g, '');
    const files = (await listFiles(cwd)).files.map(f => f.rel).filter(rel => !prefix || rel.startsWith(prefix + '/'));
    return files.slice(0, MAX_LISTED).join('\n') + (files.length > MAX_LISTED ? `\n(and ${files.length - MAX_LISTED} more)` : '') || '(no files)';
  },
  async read_file(cwd, { path: file, start_line = 1 }) {
    const lines = (await readText(await inside(cwd, file))).split('\n').slice(Math.max(0, start_line - 1));
    let size = 0, n = 0;
    while (n < lines.length && (size += lines[n].length + 1) <= MAX_READ) n++;
    if (n === lines.length) return lines.join('\n');
    if (n === 0) return `${lines[0].slice(0, MAX_READ)}\n(line shortened)`;
    return `${lines.slice(0, n).join('\n')}\n(shortened: continue with start_line ${start_line + n})`;
  },
  async search(cwd, { text: wanted }) {
    if (typeof wanted !== 'string' || !wanted) throw new Error('Give the text to find.');
    const found = [];
    for (const { rel, size } of (await listFiles(cwd)).files) {
      if (size > 1024 * 1024) continue;
      const content = await readText(path.join(cwd, ...rel.split('/'))).catch(() => '');
      for (const [i, line] of content.split('\n').entries()) {
        if (line.toLowerCase().includes(wanted.toLowerCase())) found.push(`${rel}:${i + 1}: ${line.trim().slice(0, 200)}`);
        if (found.length >= MAX_MATCHES) return found.join('\n') + '\n(more matches not shown)';
      }
    }
    return found.join('\n') || 'No matches.';
  },
  async write_file(cwd, { path: file, content }) {
    if (typeof content !== 'string' || content.length > MAX_WRITE) throw new Error('The content must be text of at most 2 MB.');
    const full = await inside(cwd, file);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content);
    return 'Saved.';
  },
  async edit_file(cwd, { path: file, old_text: before, new_text: after }) {
    if (typeof before !== 'string' || !before || typeof after !== 'string') throw new Error('Give old_text and new_text.');
    const full = await inside(cwd, file);
    const content = await readText(full);
    // Models write \n even when the file uses Windows line endings.
    const [find, put] = content.includes(before) || !content.includes('\r\n') ? [before, after] : [before, after].map(t => t.replace(/\r?\n/g, '\r\n'));
    const count = content.split(find).length - 1;
    if (count !== 1) throw new Error(count ? `The old text appears ${count} times. Include more of the surrounding text.` : 'The old text is not in the file. Read the file again.');
    await fs.writeFile(full, content.replace(find, () => put));
    return 'Saved.';
  },
  async delete_file(cwd, { path: file }) {
    await fs.rm(await inside(cwd, file));
    return 'Deleted.';
  },
};

/** Runs one request from the model. A mistake is returned as text, so the model can correct it. */
export async function useTool(cwd, access, name, args) {
  if (!toolList(access).some(t => t.function.name === name)) return `Error: there is no tool named ${name}.`;
  try { return await actions[name](cwd, args); } catch (err) { return `Error: ${err.code === 'ENOENT' ? 'There is no such file.' : err.code ? `The file could not be used (${err.code}).` : err.message}`; }
}
