// Runs an agent's official program, with the prompt on standard input.
import { spawn, spawnSync } from 'node:child_process';

export function killTree(child) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  else { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already ended */ } }
}

const PRIVATE = new Set();

/** Keys of API agents. Other agents and the build command never see them. */
export function hideKeys(names) { PRIVATE.clear(); for (const n of names) PRIVATE.add(n.toUpperCase()); }
export const withoutKeys = (env = process.env) => Object.fromEntries(Object.entries(env).filter(([k]) => !PRIVATE.has(k.toUpperCase())));

// Without these, a key or setting from another program could switch an agent to
// paid API billing or to a different account.
function cleanEnv() {
  return Object.fromEntries(Object.entries(withoutKeys()).filter(([k]) => !/^(CLAUDE|ANTHROPIC|OPENAI|GEMINI|GOOGLE|ANTIGRAVITY|AGY|CODEX(?!_HOME$))/i.test(k)));
}

export function runProgram(name, command, args, { cwd, input = '', signal, timeoutMs, env = cleanEnv(), verbatim = false }) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, windowsHide: true, windowsVerbatimArguments: verbatim, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', timedOut = false;
    child.stdout.setEncoding('utf8').on('data', d => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', d => { stderr = (stderr + d).slice(-4000); });
    child.stdin.on('error', () => { /* it ended before reading everything; the exit code tells why */ });
    child.stdin.end(input);
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    const onAbort = () => killTree(child);
    signal?.addEventListener('abort', onAbort, { once: true });
    const finish = fn => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); fn(); };
    child.on('error', err => finish(() => reject(err)));
    child.on('close', code => finish(() => {
      if (signal?.aborted) return reject(signal.reason);
      if (timedOut) return reject(new Error(`${name} did not finish within ${Math.round(timeoutMs / 60000)} minutes.`));
      resolve({ code, stdout, stderr });
    }));
  });
}
