// Runs the official Claude Code program with the login it already has.
// AI Council never reads or stores that login.
import { runProgram } from './program.js';
import { find, signIn } from './setup.js';

const READ_TOOLS = ['Read', 'Glob', 'Grep'];
const WRITE_TOOLS = [...READ_TOOLS, 'Edit', 'Write'];

export function createClaude({ name = 'Claude', model, command, prefix = [], timeoutMs = 30 * 60 * 1000 } = {}) {
  return {
    name, simulated: false,

    /** Throws a message the user can act on when Claude cannot be used. */
    async ready() {
      const program = find('claude', command);
      const { code } = await runProgram(name, program, [...prefix, 'auth', 'status'], { timeoutMs: 30000 });
      if (code !== 0) throw signIn('claude', program);
    },

    async run({ prompt, cwd, access, schema, signal }) {
      const args = [...prefix, '-p', '--output-format', 'json', '--json-schema', JSON.stringify(schema),
        '--restricted', // no commands or web, and files only inside cwd
        '--tools', (access === 'write' ? WRITE_TOOLS : READ_TOOLS).join(','),
        '--permission-mode', access === 'write' ? 'acceptEdits' : 'dontAsk', '--permission-prompts', 'none',
        ...(model ? ['--model', model] : []),
        '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence'];
      const { code, stdout, stderr } = await runProgram(name, find('claude', command), args, { cwd, input: prompt, signal, timeoutMs });
      let result;
      try { result = JSON.parse(stdout); } catch { throw new Error(`${name} stopped with an error. ${(stderr || stdout).trim().slice(0, 500)}`); }
      if (result.is_error || code !== 0) throw new Error(`${name}: ${String(result.result ?? result.subtype ?? 'unknown error').slice(0, 500)}`);
      return result.structured_output;
    },
  };
}
