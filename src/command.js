// Any other agent that runs from the command line. It gets the prompt as text and
// must print its answer as JSON. AI Council cannot limit what such a program does:
// it works in a copy, but it runs with the user's own permissions.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runProgram, withoutKeys } from './program.js';
import { findProgram } from './setup.js';
import { findAnswer } from './roles.js';

/** Splits "run --model 'a b'" into its parts, without running a shell. */
export function splitArgs(line) {
  const parts = [];
  for (const m of line.matchAll(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g)) parts.push(m[0].replace(/"([^"]*)"|'([^']*)'/g, (_, a, b) => a ?? b));
  if ((line.replace(/"[^"]*"|'[^']*'/g, '').match(/["']/))) throw new Error('A quotation mark in the arguments is not closed.');
  return parts;
}

export function createCommand({ name, program, readArgs = '', writeArgs = '', timeoutMs = 30 * 60 * 1000 }) {
  return {
    name, simulated: false, unlimited: true,

    async ready() { findProgram(program); },

    async run({ prompt, cwd, access, schema, signal }) {
      let file = findProgram(program);
      const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'council-command-'));
      try {
        const line = access === 'write' ? writeArgs : readArgs;
        const useFile = line.includes('{prompt_file}');
        const promptFile = path.join(temp, 'prompt.txt');
        if (useFile) await fs.writeFile(promptFile, prompt, { mode: 0o600 });
        let args = splitArgs(line).map(a => a.replaceAll('{prompt_file}', promptFile));
        let verbatim = false;
        if (/\.(cmd|bat)$/i.test(file)) { // programs installed with npm on Windows
          if ([file, ...args].some(a => /["%\r\n]/.test(a))) throw new Error(`${name}: remove quotation marks and % signs from the arguments.`);
          args = ['/d', '/s', '/v:off', '/c', `"${[file, ...args].map(a => `"${a}"`).join(' ')}"`];
          file = process.env.ComSpec ?? 'cmd.exe';
          verbatim = true;
        }
        const { code, stdout, stderr } = await runProgram(name, file, args, { cwd, input: useFile ? '' : prompt, signal, timeoutMs, verbatim, env: withoutKeys() });
        const answer = findAnswer(stdout, schema);
        if (answer) return answer;
        throw new Error(code !== 0 ? `${name}: ${(stderr.trim() || stdout.trim() || `stopped with error ${code}`).slice(-500)}` : `${name} did not print an answer in the expected form.`);
      } finally {
        await fs.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
      }
    },
  };
}
