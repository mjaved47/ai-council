// Runs Google's official Antigravity program with the Google login it already
// has. AI Council never reads or stores that login.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runProgram } from './program.js';
import { find, signIn } from './setup.js';
import { listFiles, isAgentFolder } from './workspace.js';

const MAX_LISTED = 3000;

// Antigravity's permission rules cannot turn off web search, scheduling or
// helper agents. An agent that is only given file tools does not have them.
// ("finish" only hands back the structured answer.)
const agentFile = access => `---
name: council
description: Works on one project folder with file tools only.
tools: ${JSON.stringify(access === 'write' ? ['read_file', 'write_file', 'edit_file', 'finish'] : ['read_file', 'finish'])}
excludeDefaultComponents: true
mainAgent: true
subagent: false
commandExecutionPolicy: "off"
---
You are a careful software engineer. You only have file tools, and they need absolute paths. Never open anything outside the project folder you are given: that ends your work immediately.
`;

const settings = (access, temp) => ({
  agentMode: 'accept-edits', // the default, "auto", may read files anywhere on the computer
  allowNonWorkspaceAccess: false,
  enableTerminalSandbox: true,
  permissions: {
    allow: [],
    deny: ['command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)', `write_file(${access === 'write' ? temp : '*'})`],
  },
});

// Antigravity runs commands ("hooks") that it finds in these folders, outside
// every limit above. cwd is always a copy, so they can be removed. While Gemini
// can edit, a file with the same name makes it impossible to create the folder.
const BLOCKED = ['.agents', '.agent', '_agents', '_agent', '.gemini'];
async function clearAgentFolders(cwd) {
  for (const name of await fs.readdir(cwd)) {
    if (isAgentFolder(name)) await fs.rm(path.join(cwd, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

export function createGemini({ name = 'Gemini', model, command, prefix = [], timeoutMs = 30 * 60 * 1000 } = {}) {
  return {
    name, simulated: false,

    /** Throws a message the user can act on when Gemini cannot be used. */
    async ready() {
      const program = find('agy', command);
      const { code } = await runProgram(name, program, [...prefix, 'login', '--status'], { timeoutMs: 30000 });
      if (code !== 0) throw signIn('agy', program);
    },

    async run({ prompt, cwd, access, schema, signal }) {
      const program = find('agy', command);
      // The real path, because the rules below compare paths and macOS reaches its temp folder through a link.
      const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'council-gemini-')));
      try {
        await clearAgentFolders(cwd);
        const { files } = await listFiles(cwd);
        if (access === 'write') for (const name of BLOCKED) await fs.writeFile(path.join(cwd, name), 'Reserved by AI Council while Gemini works.\n');
        await fs.mkdir(path.join(temp, '.agents', 'agents'), { recursive: true });
        await fs.writeFile(path.join(temp, '.agents', 'agents', 'council.md'), agentFile(access));
        await fs.writeFile(path.join(temp, 'settings.json'), JSON.stringify(settings(access, temp)));
        await fs.writeFile(path.join(temp, 'schema.json'), JSON.stringify(schema));

        const listing = files.slice(0, MAX_LISTED).map(f => f.rel).join('\n');
        const content = `The project folder is ${cwd}\nIts files are:\n${listing}${files.length > MAX_LISTED ? `\n(and ${files.length - MAX_LISTED} more)` : ''}\n\n${prompt}`;
        const args = [...prefix, '--no-server', '--disable-slash-commands', '--settings', path.join(temp, 'settings.json'),
          '--add-dir', temp, '--agent', 'council', ...(model ? ['--model', model] : []), '--json-schema', path.join(temp, 'schema.json'),
          '--input-format', 'stream-json', '--output-format', 'stream-json', '-p', ''];
        const { code, stdout, stderr } = await runProgram(name, program, args,
          { cwd, input: JSON.stringify({ event: 'user', message: { content } }) + '\n', signal, timeoutMs });
        const result = lastResult(stdout);
        // Antigravity saves every conversation, so remove the one this call made.
        if (/^[\w-]{8,}$/.test(result?.conversation_id ?? '')) {
          await runProgram(name, program, [...prefix, 'conversations', 'clean', '--yes', result.conversation_id], { timeoutMs: 20000 }).catch(() => {});
        }
        if (result?.structured_output && result.status === 'SUCCESS' && code === 0) return result.structured_output;
        if (result?.denied_actions?.length) throw new Error(`${name} tried to use something outside the project copy, so Antigravity stopped it.`);
        throw new Error(`${name}: ${String(result?.error?.message ?? result?.error ?? (stderr.trim() || 'stopped without an answer')).slice(0, 500)}`);
      } finally {
        await clearAgentFolders(cwd).catch(() => {});
        await fs.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
      }
    },
  };
}

function lastResult(stdout) {
  let result = null;
  for (const line of stdout.split('\n')) {
    try {
      const event = JSON.parse(line);
      if (event.event === 'result') result = event.result;
    } catch { /* not an event */ }
  }
  return result;
}
