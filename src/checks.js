// Runs the user's real build or test command.
import { spawn } from 'node:child_process';
import { killTree, withoutKeys } from './program.js';

const MAX_OUTPUT = 60 * 1024;

export function runCheck(command, cwd, { signal, timeoutMs = 15 * 60 * 1000 } = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const env = withoutKeys();
    delete env.NODE_TEST_CONTEXT; // otherwise a nested "node --test" reports to our own test runner
    const child = spawn(command, { cwd, env, shell: true, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let timedOut = false;
    const add = chunk => { output = (output + chunk).slice(-MAX_OUTPUT); };
    child.stdout.setEncoding('utf8').on('data', add);
    child.stderr.setEncoding('utf8').on('data', add);
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    const onAbort = () => killTree(child);
    signal?.addEventListener('abort', onAbort, { once: true });
    const finish = fn => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); fn(); };
    child.on('error', err => finish(() => reject(err)));
    child.on('close', code => finish(() => {
      if (signal?.aborted) return reject(signal.reason);
      if (timedOut) add(`\nStopped: the command ran longer than ${Math.round(timeoutMs / 1000)} seconds.`);
      resolve({ command, passed: code === 0 && !timedOut, exitCode: code, output, durationMs: Date.now() - started });
    }));
  });
}
