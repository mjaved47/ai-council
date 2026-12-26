// The user's own list of agents, kept in data/agents.json. It holds no passwords
// or keys, only the name of the environment variable that has the key.
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { createClaude } from './claude.js';
import { createCodex } from './codex.js';
import { createGemini } from './gemini.js';
import { createApi, checkUrl } from './api.js';
import { createCommand, splitArgs } from './command.js';
import { hideKeys } from './program.js';

// Every kind of agent. To support a new one directly, write a file like claude.js
// and add it here. Each creates { name, simulated, ready(), run() }, see agents.js.
const KINDS = { claude: createClaude, codex: createCodex, gemini: createGemini, api: createApi, command: createCommand };

/** What the "Add an agent" form offers. */
export const CHOICES = [
  { id: 'claude', kind: 'claude', group: 'Your subscription', name: 'Claude', needs: 'Claude Code and a paid Claude plan', modelExample: 'sonnet' },
  { id: 'codex', kind: 'codex', group: 'Your subscription', name: 'Codex', needs: 'Codex CLI and a ChatGPT plan that includes Codex' },
  { id: 'gemini', kind: 'gemini', group: 'Your subscription', name: 'Gemini', needs: 'Antigravity CLI and a Google account with Antigravity access' },
  { id: 'ollama', kind: 'api', group: 'On this computer, no account', name: 'Ollama', url: 'http://localhost:11434/v1' },
  { id: 'lmstudio', kind: 'api', group: 'On this computer, no account', name: 'LM Studio', url: 'http://localhost:1234/v1' },
  { id: 'openrouter', kind: 'api', group: 'API key, paid per use', name: 'OpenRouter', url: 'https://openrouter.ai/api/v1', key: 'OPENROUTER_API_KEY' },
  { id: 'openai', kind: 'api', group: 'API key, paid per use', name: 'OpenAI', url: 'https://api.openai.com/v1', key: 'OPENAI_API_KEY' },
  { id: 'anthropic', kind: 'api', group: 'API key, paid per use', name: 'Anthropic', url: 'https://api.anthropic.com/v1', key: 'ANTHROPIC_API_KEY' },
  { id: 'google', kind: 'api', group: 'API key, paid per use', name: 'Google Gemini', url: 'https://generativelanguage.googleapis.com/v1beta/openai', key: 'GEMINI_API_KEY' },
  { id: 'mistral', kind: 'api', group: 'API key, paid per use', name: 'Mistral', url: 'https://api.mistral.ai/v1', key: 'MISTRAL_API_KEY' },
  { id: 'deepseek', kind: 'api', group: 'API key, paid per use', name: 'DeepSeek', url: 'https://api.deepseek.com/v1', key: 'DEEPSEEK_API_KEY' },
  { id: 'groq', kind: 'api', group: 'API key, paid per use', name: 'Groq', url: 'https://api.groq.com/openai/v1', key: 'GROQ_API_KEY' },
  { id: 'xai', kind: 'api', group: 'API key, paid per use', name: 'xAI', url: 'https://api.x.ai/v1', key: 'XAI_API_KEY' },
  { id: 'service', kind: 'api', group: 'Something else', name: 'Another OpenAI-compatible service', custom: true },
  { id: 'command', kind: 'command', group: 'Something else', name: 'Another command-line program', custom: true },
];

const STANDARD = ['claude', 'codex', 'gemini'].map((id, i) => ({ id, kind: id, name: CHOICES[i].name, color: i + 1 }));
export const COLORS = 8;
const MAX_AGENTS = 20;

/** A clean entry from what the user typed, or an error that says what to correct. */
export function checkEntry(input, others = []) {
  const get = (field, max = 300) => {
    const value = input[field] ?? '';
    if (typeof value !== 'string' || value.length > max || /[\0\r\n]/.test(value)) throw new Error(`The ${field} is not valid.`);
    return value.trim();
  };
  if (!Object.hasOwn(KINDS, input.kind)) throw new Error('Choose what kind of agent to add.');
  const name = get('name', 40);
  if (!name) throw new Error('Give the agent a name.');
  if (others.some(o => o.name.toLowerCase() === name.toLowerCase())) throw new Error(`There is already an agent called ${name}. Choose another name.`);
  const entry = { kind: input.kind, name };
  const model = get('model', 150);
  if (model && !/^[\w@][\w.:/@+-]*$/.test(model)) throw new Error('The model name has characters that are not allowed.');
  if (input.kind !== 'command' && model) entry.model = model;
  if (input.kind === 'api') {
    if (!model) throw new Error('Enter the model name.');
    const key = get('key', 100);
    if (key && (!/^[A-Za-z_]\w*$/.test(key) || /^(sk|gsk|xai|key)[_-]/.test(key))) throw new Error('Enter the name of the environment variable that holds the key, not the key itself.');
    if (/^PATH$/i.test(key)) throw new Error('Choose another environment variable for the key.');
    entry.url = checkUrl(get('url'), !!key);
    if (key) entry.key = key;
  }
  if (input.kind === 'command') {
    entry.program = get('program');
    if (!entry.program) throw new Error('Enter the program to run.');
    if (/[\\/]/.test(entry.program) && !path.isAbsolute(entry.program)) throw new Error('Enter only the name of the program, or its full path.');
    entry.readArgs = get('readArgs', 2000);
    entry.writeArgs = get('writeArgs', 2000);
    splitArgs(entry.readArgs); splitArgs(entry.writeArgs);
  }
  return entry;
}

export class Roster {
  /** agents is the object the engine uses. It is changed in place. */
  constructor(file) { this.file = file; this.entries = []; this.agents = Object.create(null); }

  async load() {
    const text = await fs.readFile(this.file, 'utf8').catch(err => { if (err.code === 'ENOENT') return null; throw err; });
    if (text === null) { this.use(STANDARD); return this; }
    try {
      const entries = [];
      for (const [i, saved] of JSON.parse(text).entries()) {
        if (!/^[a-z][a-z0-9-]{0,40}$/.test(saved.id) || saved.id === 'checkrun' || entries.some(e => e.id === saved.id)) throw new Error(`Agent ${i + 1} needs its own id.`);
        const color = Number.isInteger(saved.color) && saved.color >= 1 && saved.color <= COLORS ? saved.color : i % COLORS + 1;
        entries.push({ id: saved.id, color, ...checkEntry(saved, entries) });
      }
      this.use(entries);
    } catch (err) { throw new Error(`Your agent list could not be read. Correct or delete ${this.file}. ${err.message}`); }
    return this;
  }

  use(entries) {
    this.entries = entries;
    for (const id of Object.keys(this.agents)) if (!entries.some(e => e.id === id)) delete this.agents[id];
    for (const entry of entries) {
      const { id, kind, color, ...options } = entry;
      this.agents[id] ??= { ...KINDS[kind](options), color, entry };
    }
    hideKeys(entries.map(e => e.key).filter(Boolean));
  }

  async save(entries) {
    await fs.writeFile(this.file + '.tmp', JSON.stringify(entries, null, 2), { mode: 0o600 });
    await fs.rename(this.file + '.tmp', this.file);
    this.use(entries);
  }

  async add(input) {
    if (this.entries.length >= MAX_AGENTS) throw new Error(`The list is full. Remove an agent first (at most ${MAX_AGENTS}).`);
    const entry = checkEntry(input, this.entries);
    // The usual id for the first of each kind, so removing and adding Claude keeps its colour.
    const usual = STANDARD.find(s => s.kind === entry.kind && !this.entries.some(e => e.id === s.id));
    const used = this.entries.map(e => e.color);
    const free = Array.from({ length: COLORS }, (_, i) => i + 1).filter(c => !used.includes(c));
    const color = usual && free.includes(usual.color) ? usual.color : free.at(-1) > 3 ? free.find(c => c > 3) : free[0] ?? this.entries.length % COLORS + 1;
    const added = { id: usual?.id ?? `agent-${randomBytes(4).toString('hex')}`, color, ...entry };
    await this.save([...this.entries, added]);
    return added;
  }

  async remove(id) {
    if (!this.entries.some(e => e.id === id)) throw new Error('That agent is no longer in the list.');
    await this.save(this.entries.filter(e => e.id !== id));
  }
}
