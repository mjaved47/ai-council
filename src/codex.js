// Runs the official Codex program with the ChatGPT login it already has.
// AI Council never reads or stores that login.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProgram } from './program.js';
import { find, signIn, SetupError } from './setup.js';

const WINDOWS = process.platform === 'win32';
const OUTSIDE = fileURLToPath(new URL('../package.json', import.meta.url)); // any readable file that is not in the project copy

// Codex reads files by running commands, so the operating system has to enforce
// the limits: only the project copy and system files are readable, and no network.
// On Windows, "mxc" is the only sandbox we tested that can block reading elsewhere.
// macOS uses Seatbelt and Linux uses bubblewrap, which Codex selects itself.
function limits(access) {
  return [...(WINDOWS ? ['-c', 'windows.sandbox="mxc"'] : []), '-c', 'approval_policy="never"', '-c', 'default_permissions="council"',
    '-c', `permissions.council={filesystem={":root"="deny",":minimal"="read",":tmpdir"="deny",":workspace_roots"={"."="${access === 'write' ? 'write' : 'read'}"}}}`];
}

/**
 * Tries the limits on this computer, without using the plan: a file in the current
 * folder must be readable, and one outside it must not. Otherwise Codex is not used.
 */
export async function checkLimits(program, prefix = []) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'council-limits-'));
  try {
    await fs.writeFile(path.join(temp, 'inside.txt'), 'readable');
    const read = file => runProgram('Codex', program, [...prefix, 'sandbox', ...limits('read'), '-P', 'council', '--',
      ...(WINDOWS ? ['cmd.exe', '/d', '/c', 'type', file] : ['/bin/cat', file])], { cwd: temp, timeoutMs: 30000 });
    const inside = await read('inside.txt');
    if (inside.code !== 0 || !inside.stdout.includes('readable')) {
      throw new SetupError(`Codex could not start its sandbox on this computer, so it is not used. ${process.platform === 'linux' ? 'Install bubblewrap with your package manager, then check again.'
        : WINDOWS ? 'It needs an up-to-date Windows 11.' : 'Update Codex, then check again.'} ${inside.stderr.trim().slice(0, 300)}`.trim());
    }
    const outside = await read(OUTSIDE);
    if (outside.code === 0 || outside.stdout.trim()) throw new SetupError('On this computer, Codex can read files outside the project copy, so it is not used.');
  } finally {
    await fs.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  }
}

export function createCodex({ name = 'Codex', model, command, prefix = [], timeoutMs = 30 * 60 * 1000 } = {}) {
  let checked = null; // the program whose limits were tried and hold
  return {
    name, simulated: false,

    /** Throws a message the user can act on when Codex cannot be used. */
    async ready() {
      const program = find('codex', command);
      const { code, stdout, stderr } = await runProgram(name, program, [...prefix, 'login', 'status'], { timeoutMs: 30000 });
      if (code !== 0) throw signIn('codex', program);
      if (!/ChatGPT/i.test(stdout + stderr)) throw new SetupError('Codex is signed in with an API key, which costs extra. Sign in with your ChatGPT account instead.', { command: signIn('codex', program).command });
      if (checked !== program) { await checkLimits(program, prefix); checked = program; }
    },

    async run({ prompt, cwd, access, schema, signal }) {
      const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'council-codex-'));
      try {
        const schemaFile = path.join(temp, 'schema.json');
        const answerFile = path.join(temp, 'answer.json');
        await fs.writeFile(schemaFile, JSON.stringify(schema));
        const args = [...prefix, 'exec', '--ignore-user-config', '--ignore-rules', '--ephemeral', '--skip-git-repo-check',
          '--web-search', 'disabled', '--disable', 'plugins', '--disable', 'apps', '--disable', 'hooks', '--no-subagents',
          ...(model ? ['--model', model] : []), ...limits(access), '-C', cwd, '--json', '--output-schema', schemaFile, '-o', answerFile, '-'];
        const { code, stdout, stderr } = await runProgram(name, find('codex', command), args, { cwd, input: prompt, signal, timeoutMs });
        const answer = await fs.readFile(answerFile, 'utf8').catch(() => '');
        if (code !== 0 || !answer.trim()) throw new Error(`${name}: ${(lastError(stdout) || stderr.trim() || 'stopped without an answer').slice(0, 500)}`);
        try { return JSON.parse(answer); } catch { throw new Error(`${name}: the answer was not valid JSON.`); }
      } finally {
        await fs.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
      }
    },
  };
}

/** The most recent error in Codex's event stream. */
function lastError(stdout) {
  let message = '';
  for (const line of stdout.split('\n')) {
    try {
      const event = JSON.parse(line);
      if (event.type === 'turn.failed' || event.type === 'error') message = event.error?.message ?? event.message ?? message;
    } catch { /* not an event */ }
  }
  return message;
}
