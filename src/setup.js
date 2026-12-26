// Finds each agent's program on this computer, and tells the user how to
// install it or sign in. Installing and signing in is always done by the user.
import { existsSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const WINDOWS = process.platform === 'win32';
const HOME = os.homedir();
const LOCAL = process.env.LOCALAPPDATA ?? path.join(HOME, 'AppData', 'Local');

// The official installers, from each company's own documentation.
const PROGRAMS = {
  claude: {
    title: 'Claude Code', plan: 'a paid Claude plan', login: 'auth login', docs: 'https://code.claude.com/docs/en/setup',
    install: WINDOWS ? 'irm https://claude.ai/install.ps1 | iex' : 'curl -fsSL https://claude.ai/install.sh | bash',
    folders: [path.join(HOME, '.local', 'bin')],
  },
  codex: {
    title: 'Codex CLI', plan: 'a ChatGPT plan that includes Codex', login: 'login', docs: 'https://learn.chatgpt.com/docs/codex/cli',
    install: WINDOWS ? 'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"' : 'curl -fsSL https://chatgpt.com/codex/install.sh | sh',
    folders: [WINDOWS ? path.join(LOCAL, 'Programs', 'OpenAI', 'Codex', 'bin') : path.join(HOME, '.local', 'bin')],
  },
  agy: {
    title: 'Antigravity CLI', plan: 'a Google account with Antigravity access', login: 'login', docs: 'https://antigravity.google/docs/cli',
    install: WINDOWS ? 'irm https://antigravity.google/cli/install.ps1 | iex' : 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    folders: [WINDOWS ? path.join(LOCAL, 'agy', 'bin') : path.join(HOME, '.local', 'bin')],
  },
};

const isFile = file => { try { return statSync(file).isFile(); } catch { return false; } };

/** A problem the user can fix, with the command that fixes it when there is one. */
export class SetupError extends Error {
  constructor(message, { command, docs } = {}) { super(message); this.command = command; this.docs = docs; }
}

/** Full path of a program: AI_COUNCIL_<NAME> if set, then PATH, then the installer's own folder. */
export function locate(name, { env = process.env, folders = PROGRAMS[name].folders } = {}) {
  const chosen = env[`AI_COUNCIL_${name.toUpperCase()}`];
  if (chosen) return path.isAbsolute(chosen) && isFile(chosen) ? chosen : null;
  const file = WINDOWS ? `${name}.exe` : name;
  // Relative PATH entries are skipped, so a program inside a project is never picked up.
  const onPath = (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(dir => path.isAbsolute(dir));
  const brew = WINDOWS ? [] : ['/opt/homebrew/bin', '/usr/local/bin'];
  return [...onPath, ...folders, ...brew].map(dir => path.join(dir, file)).find(isFile) ?? null;
}

/** The path of a program, or a SetupError that says how to install it. */
export function find(name, command = locate(name)) {
  if (command && existsSync(command)) return command;
  const { title, plan, install, docs } = PROGRAMS[name];
  const npm = WINDOWS && (process.env.PATH ?? '').split(path.delimiter).some(dir => path.isAbsolute(dir) && isFile(path.join(dir, `${name}.cmd`)));
  throw new SetupError(npm
    ? `${title} was installed with npm, which AI Council cannot start on Windows. Install it with the official installer too.`
    : `${title} is not installed. It needs ${plan}.`, { command: install, docs });
}

/** The full path of any other program, by name or full path. */
export function findProgram(program) {
  if (path.isAbsolute(program)) { if (isFile(program)) return program; throw new SetupError(`There is no program at ${program}.`); }
  const files = WINDOWS ? /\.(exe|cmd|bat)$/i.test(program) ? [program] : [`${program}.exe`, `${program}.cmd`, `${program}.bat`] : [program];
  const folders = [...(process.env.PATH ?? '').split(path.delimiter).filter(dir => path.isAbsolute(dir)), path.join(HOME, '.local', 'bin'), ...(WINDOWS ? [] : ['/opt/homebrew/bin', '/usr/local/bin'])];
  const found = folders.flatMap(dir => files.map(f => path.join(dir, f))).find(isFile);
  if (!found) throw new SetupError(`The program ${program} was not found. Install it, or enter its full path.`);
  return found;
}

/** How to store an API key without it appearing on screen or in the command history. */
export const setKeyCommand = name => WINDOWS
  ? `[Environment]::SetEnvironmentVariable('${name}', [Net.NetworkCredential]::new('', (Read-Host 'Paste the key' -AsSecureString)).Password, 'User')`
  : `read -rs ${name} && export ${name} && npm start`;

/** The error for a program that is installed but not signed in. */
export function signIn(name, command, { onPath = (process.env.PATH ?? '').split(path.delimiter).includes(path.dirname(command)) } = {}) {
  const { title, login, docs } = PROGRAMS[name];
  return new SetupError(`${title} is not signed in.`, { command: `${onPath ? name : shellPath(command)} ${login}`, docs });
}

// Written with variables, so a screenshot of the page does not show the user's name.
function shellPath(command) {
  const [variable, base] = WINDOWS && inside(LOCAL, command) ? ['$env:LOCALAPPDATA', LOCAL] : inside(HOME, command) ? [WINDOWS ? '$env:USERPROFILE' : '$HOME', HOME] : ['', ''];
  return `${WINDOWS ? '& ' : ''}"${variable}${command.slice(base.length)}"`;
}
const inside = (dir, file) => { const rel = path.relative(dir, file); return !rel.startsWith('..') && !path.isAbsolute(rel); };

export const SHELL = WINDOWS ? 'PowerShell' : 'a terminal';
export const EXAMPLE_FOLDER = WINDOWS ? 'C:\\projects\\my_robot' : path.posix.join(process.platform === 'darwin' ? '/Users/you' : '/home/you', 'my_robot');
