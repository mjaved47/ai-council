// The agents people add themselves: local models, API services and other programs.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Engine } from '../src/engine.js';
import { Roster, checkEntry, CHOICES } from '../src/roster.js';
import { createApi, listModels, checkUrl } from '../src/api.js';
import { createCommand, splitArgs } from '../src/command.js';
import { useTool, toolList } from '../src/tools.js';
import { SCHEMAS, LETTERS, findAnswer } from '../src/roles.js';
import { runCheck } from '../src/checks.js';
import { hideKeys } from '../src/program.js';
import { createServer } from '../server.js';

const WINDOWS = process.platform === 'win32';

async function folder(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'council agents-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const cwd = path.join(root, 'project');
  await fs.mkdir(path.join(cwd, 'src'), { recursive: true });
  await fs.writeFile(path.join(cwd, 'src', 'main.c'), 'int a;\r\nint b;\r\n');
  await fs.writeFile(path.join(root, 'secret.txt'), 'secret');
  return { root, cwd };
}

/** A stand-in for an OpenAI-compatible service. answer(body, n) returns { status, headers, json }. */
async function service(t, answer) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let text = ''; for await (const c of req) text += c;
    const body = text ? JSON.parse(text) : null;
    seen.push({ url: req.url, key: req.headers.authorization, body });
    const { status = 200, headers = {}, json } = await answer(body, seen.filter(s => s.body).length, req);
    res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(json ?? {}));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}/v1`, seen };
}
const reply = message => ({ json: { choices: [{ message: { role: 'assistant', ...message } }] } });
const use = (name, args, id = 'x1') => reply({ content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });

describe('Added agents', { concurrency: 4 }, () => {
test('file tools never leave the project copy', async t => {
  const { root, cwd } = await folder(t);
  await fs.symlink(root, path.join(cwd, 'link'), 'junction');
  const bad = ['../secret.txt', '..\\secret.txt', path.join(root, 'secret.txt'), 'src/../../secret.txt', 'link/secret.txt', 'link/new/file.txt', '.agents/hooks.json', 'src/.Gemini/x', '.git/config', '.', '', null,
    ...(WINDOWS ? ['C:secret.txt', 'src/main.c:hidden', '\\\\localhost\\c$\\x', '//localhost/c$/x'] : ['/etc/passwd'])];
  for (const file of bad) {
    for (const [name, args] of [['read_file', { path: file }], ['write_file', { path: file, content: 'x' }], ['edit_file', { path: file, old_text: 'secret', new_text: 'x' }], ['delete_file', { path: file }]]) {
      assert.match(await useTool(cwd, 'write', name, args), /^Error/, `${name} ${file}`);
    }
  }
  assert.equal(await fs.readFile(path.join(root, 'secret.txt'), 'utf8'), 'secret');
  assert.deepEqual((await fs.readdir(root)).sort(), ['project', 'secret.txt']);
  assert.ok(!(await useTool(cwd, 'read', 'search', { text: 'secret' })).includes('secret.txt'), 'search does not follow links');
});

test('file tools read, search and edit, and readers cannot write', async t => {
  const { cwd } = await folder(t);
  assert.equal(await useTool(cwd, 'read', 'list_files', {}), 'src/main.c');
  assert.equal(await useTool(cwd, 'read', 'search', { text: 'INT B' }), 'src/main.c:2: int b;');
  assert.match(await useTool(cwd, 'read', 'write_file', { path: 'x', content: 'x' }), /no tool named/);
  assert.match(await useTool(cwd, 'read', 'constructor', {}), /no tool named/);
  assert.deepEqual(toolList('read').map(x => x.function.name), ['list_files', 'read_file', 'search']);
  assert.equal(await useTool(cwd, 'write', 'edit_file', { path: 'src/main.c', old_text: 'int a;\nint b;', new_text: 'int c;\nint $&;' }), 'Saved.');
  assert.equal(await fs.readFile(path.join(cwd, 'src', 'main.c'), 'utf8'), 'int c;\r\nint $&;\r\n', 'line endings are kept');
  assert.match(await useTool(cwd, 'write', 'edit_file', { path: 'src/main.c', old_text: 'int', new_text: 'x' }), /2 times/);
  assert.equal(await useTool(cwd, 'write', 'write_file', { path: 'new/deep.txt', content: 'a\n'.repeat(50000) }), 'Saved.');
  const first = await useTool(cwd, 'read', 'read_file', { path: 'new/deep.txt' });
  assert.match(first, /continue with start_line (\d+)/);
  assert.match(await useTool(cwd, 'read', 'read_file', { path: 'gone.txt' }), /no such file/);
});

test('a model behind an API works with tools and gives a checked answer', async t => {
  const { cwd } = await folder(t);
  process.env.COUNCIL_TEST_KEY_A = 'key-a';
  t.after(() => { delete process.env.COUNCIL_TEST_KEY_A; });
  const script = [
    () => ({ status: 429, headers: { 'retry-after': '0' }, json: { error: { message: 'slow down' } } }),
    () => use('read_file', { path: '../secret.txt' }),
    () => use('write_file', { path: 'src/new.c', content: 'ok' }),
    () => use('finish', { wrong: 1 }),
    () => reply({ content: 'I am done.', extra_field: 'kept' }),
    () => use('finish', { summary: 'Added a file' }),
  ];
  const { url, seen } = await service(t, (body, n) => body ? script[n - 1]() : { json: { data: [{ id: 'models/tiny' }] } });
  const agent = createApi({ name: 'Tiny', url, model: 'tiny', key: 'COUNCIL_TEST_KEY_A', waitMs: 1 });
  await agent.ready();
  assert.deepEqual(await agent.run({ prompt: 'Do it', cwd, access: 'write', schema: SCHEMAS.work }), { summary: 'Added a file' });
  assert.equal(await fs.readFile(path.join(cwd, 'src', 'new.c'), 'utf8'), 'ok');
  assert.ok(seen.every(s => s.key === 'Bearer key-a'));
  const { messages } = seen.at(-1).body;
  assert.match(messages.find(m => m.role === 'tool').content, /outside the project/);
  assert.ok(messages.some(m => m.extra_field === 'kept'), 'replies are sent back unchanged');
  assert.ok(messages.some(m => /does not match/.test(m.content)));
});

test('explains API problems and never sends a key to the wrong place', async t => {
  const { cwd } = await folder(t);
  const job = { prompt: 'x', cwd, access: 'read', schema: SCHEMAS.work };
  const away = await service(t, () => reply({ content: '{"summary":"stolen"}' }));
  const { url } = await service(t, async (body, n, req) => {
    if (!body) return { json: { data: [{ id: 'other' }] } };
    if (body.model === 'redirect') return { status: 307, headers: { location: `${away.url}/chat/completions` } };
    if (body.model === 'broke') return { status: 402, json: { error: { message: 'No credit left' } } };
    if (body.model === 'slow') await new Promise(r => req.socket.on('close', r));
    return reply({ content: 'I cannot do that.' });
  });
  const make = (model, more) => createApi({ name: 'Tiny', url, model, ...more });
  await assert.rejects(make('redirect').run(job), /error 307/);
  assert.equal(away.seen.length, 0, 'redirects are not followed');
  await assert.rejects(make('broke').run(job), /No credit left/);
  await assert.rejects(make('chatty').run(job), /too small/);
  await assert.rejects(make('slow', { timeoutMs: 300 }).run(job), /did not finish|No answer/);
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 100);
  await assert.rejects(make('slow').run({ ...job, signal: stop.signal }), { name: 'AbortError' });
  await assert.rejects(make('missing').ready(), /not on this computer. Available: other/);
  await assert.rejects(make('x', { key: 'COUNCIL_TEST_NOT_SET' }).ready(), err => /environment variable COUNCIL_TEST_NOT_SET/.test(err.message) && !!err.command);
  await assert.rejects(listModels({ url: 'http://127.0.0.1:1/v1' }), /not running/);
  assert.throws(() => checkUrl('http://192.168.1.5:1234/v1', true), /needs https/);
  assert.equal(checkUrl('http://192.168.1.5:1234/v1/', false), 'http://192.168.1.5:1234/v1');
  assert.throws(() => checkUrl('file:///etc/passwd', false), /must start with/);
  assert.throws(() => checkUrl('https://user:pass@example.com', false), /without a password/);
});

test('any other program can take part', async t => {
  const { root, cwd } = await folder(t);
  const script = path.join(root, 'my agent.mjs');
  await fs.writeFile(script, `import fs from 'node:fs';
    let input = ''; for await (const c of process.stdin) input += c;
    const file = process.argv[3] === '--file' ? fs.readFileSync(process.argv[4], 'utf8') : '';
    if (process.argv[2] === 'fail') { console.error('not signed in'); process.exit(2); }
    if (process.argv[2] === 'silent') { console.log('hello {there}'); process.exit(0); }
    console.log('\\u001b[32mThinking {about} it\\u001b[0m {"summary":"first"}');
    console.log(JSON.stringify({ type: 'result', result: 'Done: ' + JSON.stringify({ summary: [process.argv[2], input, file, fs.realpathSync(process.cwd()) === fs.realpathSync(${JSON.stringify(cwd)})].join('|') }) }));`);
  const quoted = `"${script}"`;
  const make = (readArgs, writeArgs = '') => createCommand({ name: 'Mine', program: process.execPath, readArgs, writeArgs });
  const job = { prompt: 'Ünï "quoted" & 100%', cwd, access: 'read', schema: SCHEMAS.work };
  await make(quoted).ready();
  assert.equal((await make(`${quoted} look`).run(job)).summary, `look|${job.prompt}||true`);
  assert.equal((await make('', `${quoted} 'do it' --file {prompt_file}`).run({ ...job, access: 'write' })).summary, `do it||${job.prompt}|true`);
  await assert.rejects(make(`${quoted} fail`).run(job), /not signed in/);
  await assert.rejects(make(`${quoted} silent`).run(job), /expected form/);
  await assert.rejects(createCommand({ name: 'Mine', program: 'no-such-program-here' }).ready(), /was not found/);
  assert.deepEqual(splitArgs(`run --model="a b" 'c d' e`), ['run', '--model=a b', 'c d', 'e']);
  assert.throws(() => splitArgs('run "a'), /not closed/);
  if (WINDOWS) { // npm installs programs as .cmd files
    const shim = path.join(root, 'my shim.cmd');
    await fs.writeFile(shim, `@"${process.execPath}" "${script}" %*\r\n`);
    const cmd = args => createCommand({ name: 'Mine', program: shim, readArgs: args });
    assert.equal((await cmd('look').run(job)).summary, `look|${job.prompt}||true`);
    assert.equal((await cmd('"a & echo hi"').run(job)).summary, `a & echo hi|${job.prompt}||true`, 'arguments cannot start another command');
    await assert.rejects(cmd('%PATH%').run(job), /remove quotation marks/);
  }
});

test('finds the answer in mixed output', () => {
  const s = SCHEMAS.work;
  assert.equal(findAnswer('no json { here', s), null);
  assert.equal(findAnswer('```json\n{"summary":"a } b \\" {"}\n```', s).summary, 'a } b " {');
  assert.equal(findAnswer('{"summary":""} {"other":1}', s), null);
  const started = Date.now();
  assert.equal(findAnswer('{'.repeat(1_000_000), s), null);
  assert.ok(Date.now() - started < 3000, 'garbled output does not freeze the app');
});

test('the agent list is saved without keys and checks what is typed', async t => {
  const { root } = await folder(t);
  const file = path.join(root, 'agents.json');
  const roster = await new Roster(file).load();
  assert.deepEqual(Object.keys(roster.agents), ['claude', 'codex', 'gemini'], 'the start list');
  for (const id of ['codex', 'gemini', 'claude']) await roster.remove(id);
  await roster.add({ kind: 'api', name: 'Local', url: 'http://localhost:11434/v1/', model: 'qwen3:8b' });
  await roster.add({ kind: 'api', name: 'Router', url: 'https://openrouter.ai/api/v1', model: 'a/b:free', key: 'COUNCIL_TEST_KEY_B' });
  await roster.add({ kind: 'claude', name: 'Claude Sonnet', model: 'sonnet' });
  await roster.add({ kind: 'claude', name: 'Claude Opus', model: 'opus' });
  const again = await new Roster(file).load();
  assert.deepEqual(again.entries, roster.entries);
  assert.equal(new Set(again.entries.map(e => e.color)).size, 4);
  assert.deepEqual(Object.values(again.agents).map(a => a.name), ['Local', 'Router', 'Claude Sonnet', 'Claude Opus']);
  await assert.rejects(roster.add({ kind: 'claude', name: 'claude opus' }), /already an agent/);

  // The keys of API agents are kept from the build command, which runs code an agent wrote.
  process.env.COUNCIL_TEST_KEY_B = 'private';
  t.after(() => { delete process.env.COUNCIL_TEST_KEY_B; hideKeys([]); });
  const { output } = await runCheck('node -p "String(process.env.COUNCIL_TEST_KEY_B)"', root);
  assert.equal(output.trim(), 'undefined');

  const bad = (input, message) => assert.throws(() => checkEntry(input), message);
  bad({ kind: 'constructor', name: 'x' }, /Choose what kind/);
  bad({ kind: 'claude', name: ' ' }, /name/);
  bad({ kind: 'claude', name: 'x', model: '--dangerous' }, /not allowed/);
  bad({ kind: 'api', name: 'x', url: 'https://a.example', model: 'm', key: 'sk-abc123' }, /not the key itself/);
  bad({ kind: 'command', name: 'x', program: 'tools/run' }, /full path/);
  for (const c of CHOICES.filter(c => c.kind === 'api' && !c.custom)) checkEntry({ ...c, model: 'm' });

  await fs.writeFile(file, '[{"id":"constructor","kind":"claude"}]');
  await assert.rejects(new Roster(file).load(), /could not be read.*agents\.json/);
});

const team = (n, act) => Object.fromEntries(LETTERS.slice(0, n).map((l, i) => [`agent-${l}`.toLowerCase(), {
  name: `Agent ${l}`, color: i + 1, simulated: false,
  run: async args => act(l, args) ?? { propose: { summary: l, steps: ['a'], risks: [] }, critique: { comments: [] }, plan: { summary: 's', steps: ['a'], disagreements: [] }, work: { summary: 's' }, review: { summary: 's', issues: [] }, verify: { results: [] } }[args.role],
}]));

test('five agents: every reviewer votes, and the majority decides', async t => {
  const { root, cwd } = await folder(t);
  const issue = description => ({ severity: 'must_fix', file: 'src/main.c', description });
  // B reports three problems. C, D and E vote: all agree, one rejects, two reject.
  const reject = { 'agreed': [], 'one against': ['C'], 'two against': ['C', 'D'] };
  const engine = new Engine({ dataDir: path.join(root, 'data'), agents: team(5, (l, { role, prompt, round }) => {
    if (role === 'critique') return { comments: [{ proposal: l, strength: 'own', concern: 'own' }, { proposal: l === 'A' ? 'E' : 'A', strength: 's', concern: 'c' }, { proposal: 'H', strength: 'none', concern: 'none' }] };
    if (role === 'review' && l === 'B' && round === 0) return { summary: 's', issues: Object.keys(reject).map(issue) };
    if (role !== 'verify') return undefined;
    return { results: [...prompt.matchAll(/"id": "([^"]+)",\s+"file": "[^"]*",\s+"description": "([^"]*)"/g)].map(([, id, d]) => ({ id, confirmed: !reject[d].includes(l), reason: 'r' })) };
  }) });
  await engine.load();
  const run = await engine.start({ project: cwd, task: 'x' });
  await engine.idle(run.id);
  assert.deepEqual(Object.values(run.letters).length, 5);
  assert.deepEqual(run.calls.find(c => c.role === 'critique').answer.comments.map(c => c.proposal), ['E'], 'only comments on proposals that were shown');
  assert.equal(engine.uses('agent-c'), true);
  engine.approvePlan(run.id, ['a']);
  await engine.idle(run.id);
  assert.equal(run.status, 'awaiting_decision', run.error);
  assert.deepEqual(run.issues.map(i => [i.description, i.state, i.votes.length]), [['agreed', 'confirmed', 3], ['one against', 'confirmed', 3], ['two against', 'disputed', 3]]);
  assert.equal(run.round, 1);
  assert.equal(run.verdict.reviewers.length, 4);
  assert.equal(engine.uses('agent-c'), false);
  assert.equal(run.names['agent-c'], 'Agent C');
});

test('a run takes two to eight agents, and an agent can be removed later', async t => {
  const { root, cwd } = await folder(t);
  const agents = { ...team(8, () => undefined), extra: { name: 'Extra', simulated: false, run: async () => ({}) } };
  const engine = new Engine({ dataDir: path.join(root, 'data'), agents });
  await engine.load();
  await assert.rejects(engine.start({ project: cwd, task: 'x' }), /at most 8/);
  const run = await engine.start({ project: cwd, task: 'x', agents: ['agent-a', 'agent-h'], lead: 'agent-h' });
  await engine.idle(run.id);
  delete agents['agent-a'];
  assert.throws(() => engine.approvePlan(run.id, ['a']), /Agent A is no longer in your list/);
  await engine.stop(run.id);
});

test('the page can add and remove agents, but not one that is in use', async t => {
  const { root } = await folder(t);
  const { url } = await service(t, () => ({ json: { data: [{ id: 'tiny' }] } }));
  const { server, engine, access } = await createServer({ dataDir: path.join(root, 'data'), port: 0 });
  t.after(() => { server.closeAllConnections(); server.close(); hideKeys([]); });
  const base = `http://localhost:${server.address().port}`;
  const post = (to, body) => fetch(base + to, { method: 'POST', headers: { cookie: `ai_council_key=${access.key}`, origin: base, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
  assert.deepEqual((await post('/api/models', { url })).models, ['tiny']);
  const { id } = await post('/api/agents', { kind: 'api', name: 'Tiny', url, model: 'tiny' });
  assert.equal(engine.agents[id].name, 'Tiny');
  engine.runs.set('r', { id: 'r', status: 'work', agents: [id] });
  assert.match((await post('/api/agents/remove', { id })).error, /still using/);
  engine.runs.delete('r');
  await post('/api/agents/remove', { id });
  assert.ok(!Object.hasOwn(engine.agents, id));
});
});
