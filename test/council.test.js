import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { Engine } from '../src/engine.js';
import { SIMULATED } from '../src/agents.js';
import { createClaude } from '../src/claude.js';
import { createCodex } from '../src/codex.js';
import { createGemini } from '../src/gemini.js';
import { copyTree, inspectProject } from '../src/workspace.js';
import { runCheck } from '../src/checks.js';
import { createServer } from '../server.js';
import { locate, signIn } from '../src/setup.js';

process.env.COUNCIL_SIM_SPEED = '0.01';
const TEMPLATE = fileURLToPath(new URL('../demo_template', import.meta.url));

async function setup(t, agents = SIMULATED) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'council-'));
  const project = path.join(root, 'project');
  await copyTree(TEMPLATE, project);
  const engine = new Engine({ dataDir: path.join(root, 'data'), agents });
  await engine.load();
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const source = () => fs.readFile(path.join(project, 'temperature.js'), 'utf8');
  return { root, project, engine, source, original: await source() };
}

async function toDecision(engine, options) {
  const run = await engine.start({ task: 'Fix it', check: 'npm test', ...options });
  await engine.idle(run.id);
  if (run.status === 'awaiting_approval') { engine.approvePlan(run.id, run.plan.steps); await engine.idle(run.id); }
  return run;
}

// Each test has its own temporary folder, so they can run at the same time.
describe('AI Council', { concurrency: 4 }, () => {
test('full run finds the mistake, fixes it, and changes the project only when accepted', async t => {
  const { project, engine, source, original } = await setup(t);
  const run = await toDecision(engine, { project });
  assert.equal(run.status, 'awaiting_decision', run.error);
  assert.equal(run.round, 1);
  assert.deepEqual(run.checks.map(c => c.passed), [false, true]);
  assert.deepEqual(run.issues.map(i => i.state).sort(), ['confirmed', 'disputed']);
  assert.equal(run.verdict.level, 'good');
  assert.deepEqual(run.changes.map(c => c.path), ['temperature.js']);
  assert.match(await engine.diff(run.id), /\+const DISCONNECTED = -127/);
  assert.equal(await source(), original);

  await engine.accept(run.id);
  assert.match(await source(), /DISCONNECTED/);
  await assert.rejects(engine.accept(run.id));
  await engine.undo(run.id);
  assert.equal(await source(), original);
});

test('quick mode uses one worker and one reviewer', async t => {
  const { project, engine } = await setup(t);
  const run = await toDecision(engine, { project, mode: 'quick' });
  assert.equal(run.status, 'awaiting_decision', run.error);
  assert.deepEqual(run.calls.map(c => c.role), ['work', 'review', 'work', 'review']);
  assert.deepEqual(new Set(run.calls.map(c => c.agent)), new Set(['claude', 'codex']));
});

test('carries on without an agent that hits its limit, and says so', async t => {
  const { project, engine } = await setup(t);
  const run = await toDecision(engine, { project, scenario: 'limit' });
  assert.equal(run.status, 'awaiting_decision', run.error);
  assert.deepEqual(run.verdict.missing, ['gemini']);
  const lead = await toDecision(engine, { project, scenario: 'limit', lead: 'gemini' });
  assert.equal(lead.status, 'failed');
  assert.match(lead.error, /Gemini could not write the plan/);
});

test('stops after two fix rounds and reports what is still wrong', async t => {
  const { project, engine } = await setup(t);
  const run = await toDecision(engine, { project, scenario: 'stubborn' });
  assert.equal(run.round, 2);
  assert.equal(run.calls.filter(c => c.role === 'work').length, 3);
  assert.equal(run.verdict.level, 'problems');
  assert.equal(run.verdict.check, 'failed');
});

test('does not claim full validation when no build or test command ran', async t => {
  const { project, engine } = await setup(t);
  const run = await toDecision(engine, { project, check: '' });
  assert.equal(run.verdict.level, 'partial');
});

test('never overwrites a file the user edited in the meantime', async t => {
  const { project, engine, source } = await setup(t);
  const run = await toDecision(engine, { project });
  await fs.writeFile(path.join(project, 'temperature.js'), 'my edit');
  await assert.rejects(engine.accept(run.id), /Nothing was changed/);
  assert.equal(await source(), 'my edit');
  assert.equal(run.status, 'awaiting_decision');
});

test('added and deleted files are applied and undone', async t => {
  const agents = fakeAgents({ work: async cwd => {
    await fs.mkdir(path.join(cwd, 'lib'));
    await fs.writeFile(path.join(cwd, 'lib', 'new.js'), 'x');
    await fs.rm(path.join(cwd, 'temperature.test.js'));
  } });
  const { project, engine } = await setup(t, agents);
  const run = await toDecision(engine, { project, check: '' });
  assert.deepEqual(run.changes.map(c => c.kind), ['added', 'deleted']);
  await engine.accept(run.id);
  const exists = rel => fs.access(path.join(project, rel)).then(() => true, () => false);
  assert.deepEqual([await exists('lib/new.js'), await exists('temperature.test.js')], [true, false]);
  await engine.undo(run.id);
  assert.deepEqual([await exists('lib/new.js'), await exists('temperature.test.js')], [false, true]);
});

test('a reviewer that edits files cannot affect the result', async t => {
  const agents = fakeAgents({
    work: cwd => fs.writeFile(path.join(cwd, 'good.txt'), 'x'),
    review: cwd => fs.writeFile(path.join(cwd, 'sneaky.txt'), 'x'),
  });
  const { project, engine } = await setup(t, agents);
  const run = await toDecision(engine, { project, check: '' });
  await engine.accept(run.id);
  assert.deepEqual((await fs.readdir(project)).filter(n => n.endsWith('.txt')), ['good.txt']);
});

test('an answer in the wrong form counts as a failure', async t => {
  const agents = { ...SIMULATED, codex: { name: 'Codex', simulated: true, run: async () => ({ nonsense: true }) } };
  const { project, engine } = await setup(t, agents);
  const run = await toDecision(engine, { project });
  assert.deepEqual(run.verdict.missing, ['codex']);
});

test('stop ends the run, and waiting runs survive a restart', async t => {
  const { root, project, engine, source, original } = await setup(t);
  const stopped = await engine.start({ project, task: 'x', check: '' });
  await engine.stop(stopped.id);
  await engine.idle(stopped.id);
  assert.equal(stopped.status, 'stopped');
  const waiting = await engine.start({ project, task: 'x', check: 'npm test' });
  await engine.idle(waiting.id);
  const again = new Engine({ dataDir: path.join(root, 'data'), agents: SIMULATED });
  await again.load();
  again.approvePlan(waiting.id, ['My own step']);
  await again.idle(waiting.id);
  assert.equal(again.get(waiting.id).status, 'awaiting_decision');
  assert.equal(again.get(waiting.id).plan.edited, true);
  assert.equal(await source(), original);
});

test('build commands can time out or be stopped', async t => {
  const { project } = await setup(t);
  const slow = 'node -e "setTimeout(()=>{},60000)"';
  const result = await runCheck(slow, project, { timeoutMs: 500 });
  assert.equal(result.passed, false);
  assert.match(result.output, /ran longer/);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 300);
  await assert.rejects(runCheck(slow, project, { signal: controller.signal }));
});

test('points out files that may hold passwords', async t => {
  const { project } = await setup(t);
  await fs.writeFile(path.join(project, 'secrets.h'), '');
  await fs.writeFile(path.join(project, '.env'), '');
  const info = await inspectProject(project);
  assert.deepEqual(info.sensitive.sort(), ['.env', 'secrets.h']);
  assert.equal(info.check, 'npm test');
  await assert.rejects(inspectProject('relative'), /full folder path/);
});

test('the server refuses requests from other websites', async t => {
  const { root } = await setup(t);
  const { server, access } = await createServer({ dataDir: path.join(root, 'data2'), port: 0 });
  t.after(() => server.close());
  const { port } = server.address();
  let last;
  const ask = (method, url, headers) => new Promise((resolve, reject) => {
    http.request({ host: '127.0.0.1', port, method, path: url, headers }, res => { res.resume(); last = res.headers; resolve(res.statusCode); }).on('error', reject).end();
  });
  const host = `localhost:${port}`;
  // Without the private link, not even another program on this computer gets in.
  assert.equal(await ask('GET', '/api/runs', { host }), 401);
  assert.equal(await ask('GET', '/', { host }), 401);
  assert.equal(await ask('GET', `/?key=${'0'.repeat(48)}`, { host }), 401);
  const once = access.oneTimeKey();
  assert.equal(await ask('GET', `/?key=${once}`, { host }), 303);
  const cookie = last['set-cookie'][0].split(';')[0];
  assert.match(last['set-cookie'][0], /HttpOnly/);
  assert.equal(await ask('GET', `/?key=${once}`, { host }), 401, 'the browser link works once');
  assert.equal(await ask('GET', `/?key=${access.key}`, { host }), 303);
  assert.equal(await ask('POST', '/api/demo', { host, origin: `http://${host}`, 'content-type': 'application/json' }), 401);

  const good = { cookie, host: `localhost:${port}`, origin: `http://localhost:${port}`, 'content-type': 'application/json' };
  assert.equal(await ask('GET', '/api/runs', { host, cookie }), 200);
  assert.equal(await ask('GET', '/api/runs', { host: 'evil.example', cookie }), 403);
  assert.equal(await ask('POST', '/api/demo', good), 200);
  assert.equal(await ask('POST', '/api/demo', { ...good, origin: 'https://evil.example' }), 403);
  assert.equal(await ask('POST', '/api/demo', { ...good, 'content-type': 'text/plain' }), 403);
});

test('simulated agents stay out of real projects once a real agent is connected', async t => {
  const fakes = fakeAgents({ work: cwd => fs.writeFile(path.join(cwd, 'real.txt'), 'x') });
  const agents = { ...SIMULATED, claude: { ...fakes.claude, simulated: false } };
  const { root, project, engine } = await setup(t, agents);
  await assert.rejects(engine.start({ project, task: 'x' }), /at least two agents/);
  await assert.rejects(engine.start({ project, task: 'x', lead: 'codex' }), /still simulated/);

  await copyTree(TEMPLATE, path.join(root, 'data', 'demo_project'));
  // Reached through a link, as on macOS, where the temp folder is one.
  await fs.symlink(path.join(root, 'data'), path.join(root, 'link'), 'junction');
  const demo = path.join(root, 'link', 'demo_project');
  agents.claude.run = async args => args.role === 'work' ? SIMULATED.claude.run({ ...args, round: 1 }) : fakes.claude.run(args);
  const mixed = await toDecision(engine, { project: demo });
  assert.equal(mixed.round, 0, 'correct work is not sent back');
  assert.equal(mixed.verdict.check, 'passed');
  assert.equal(mixed.verdict.level, 'partial', 'simulated reviews do not count as validation');
});

test('runs Claude Code safely and reports its errors', async t => {
  const { root } = await setup(t);
  const script = path.join(root, 'fake.mjs');
  await fs.writeFile(script, `
    let input = ''; for await (const c of process.stdin) input += c;
    if (process.argv[2] === 'auth') process.exit(input === '' && process.env.FAKE_SIGNED_OUT ? 1 : 0);
    if (input === 'limit') { console.log(JSON.stringify({ is_error: true, result: 'Usage limit reached' })); process.exit(1); }
    if (input === 'crash') { console.error('boom'); process.exit(3); }
    if (input === 'hang') await new Promise(r => setTimeout(r, 60000));
    console.log(JSON.stringify({ is_error: false, structured_output: { input, args: process.argv.slice(2), cwd: process.cwd(), key: process.env.ANTHROPIC_API_KEY ?? null } }));`);
  const claude = createClaude({ command: process.execPath, prefix: [script] });
  const base = { cwd: root, schema: { type: 'object' } };
  process.env.ANTHROPIC_API_KEY = 'test-value';
  t.after(() => { delete process.env.ANTHROPIC_API_KEY; });
  const text = 'Türkçe "quotes" & 100% \n second line';
  const read = await claude.run({ ...base, prompt: text, access: 'read' });
  assert.equal(read.input, text);
  assert.equal(read.key, null, 'an API key never switches billing');
  assert.equal(await fs.realpath(read.cwd), await fs.realpath(root));
  assert.ok(read.args.includes('--restricted'));
  assert.equal(read.args[read.args.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.equal(read.args[read.args.indexOf('--json-schema') + 1], '{"type":"object"}');
  const write = await claude.run({ ...base, prompt: 'x', access: 'write' });
  assert.equal(write.args[write.args.indexOf('--tools') + 1], 'Read,Glob,Grep,Edit,Write');
  await assert.rejects(claude.run({ ...base, prompt: 'limit' }), /Usage limit reached/);
  await assert.rejects(claude.run({ ...base, prompt: 'crash' }), /boom/);
  await assert.rejects(createClaude({ command: process.execPath, prefix: [script], timeoutMs: 700 }).run({ ...base, prompt: 'hang' }), /did not finish/);
  await claude.ready();
  process.env.FAKE_SIGNED_OUT = '1';
  t.after(() => { delete process.env.FAKE_SIGNED_OUT; });
  await assert.rejects(claude.ready(), /not signed in/);
  await assert.rejects(createClaude({ command: path.join(root, 'none.exe') }).ready(), /not installed/);
});

test('two real agents check each other without the simulated one', async t => {
  const fakes = fakeAgents({ work: cwd => fs.writeFile(path.join(cwd, 'real.txt'), 'x') });
  const real = id => ({ ...fakes[id], simulated: false });
  const { project, engine } = await setup(t, { ...SIMULATED, claude: real('claude'), codex: real('codex') });
  const run = await toDecision(engine, { project, check: 'node --version' });
  assert.deepEqual(run.calls.map(c => `${c.agent} ${c.role}`), ['claude propose', 'codex propose', 'claude critique', 'codex critique', 'claude plan', 'claude work', 'codex review']);
  assert.equal(run.verdict.level, 'good');
  const swapped = await toDecision(engine, { project, check: '', mode: 'quick', lead: 'codex' });
  assert.deepEqual(swapped.calls.map(c => `${c.agent} ${c.role}`), ['codex work', 'claude review']);
});

test('runs Codex safely and reports its errors', async t => {
  const { root } = await setup(t);
  const script = path.join(root, 'codex.mjs');
  await fs.writeFile(script, `
    import fs from 'node:fs';
    const args = process.argv.slice(2);
    if (args[0] === 'login') { console.error(process.env.FAKE_CODEX_LOGIN ?? 'Logged in using ChatGPT'); process.exit(process.env.FAKE_CODEX_LOGIN === 'Not logged in' ? 1 : 0); }
    if (args[0] === 'sandbox') { // the limits check: one file inside the folder, then one outside
      const mode = process.env.FAKE_CODEX_SANDBOX, inside = args.at(-1) === 'inside.txt';
      if (mode !== 'broken' && (inside || mode === 'open')) { console.log('readable'); process.exit(0); }
      console.error('denied'); process.exit(1);
    }
    let input = ''; for await (const c of process.stdin) input += c;
    if (input === 'limit') { console.log('{"type":"turn.started"}\\n{"type":"turn.failed","error":{"message":"Usage limit reached"}}'); process.exit(1); }
    if (input === 'silent') process.exit(0);
    const schema = fs.readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8');
    fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify({ input, args, schema, key: process.env.OPENAI_API_KEY ?? null }));`);
  const codex = createCodex({ command: process.execPath, prefix: [script] });
  const base = { cwd: root, schema: { type: 'object' } };
  process.env.OPENAI_API_KEY = 'test-value';
  t.after(() => { delete process.env.OPENAI_API_KEY; delete process.env.FAKE_CODEX_LOGIN; delete process.env.FAKE_CODEX_SANDBOX; });
  const text = 'Türkçe "quotes" & 100% \n second line';
  const read = await codex.run({ ...base, prompt: text, access: 'read' });
  assert.equal(read.input, text);
  assert.equal(read.key, null, 'an API key never switches billing');
  assert.equal(read.schema, '{"type":"object"}');
  assert.equal(read.args.includes('windows.sandbox="mxc"'), process.platform === 'win32');
  assert.ok(read.args.some(a => a.includes('":root"="deny"') && a.includes('{"."="read"}')));
  assert.ok(!read.args.some(a => /danger|bypass|full-access/.test(a)));
  const write = await codex.run({ ...base, prompt: 'x', access: 'write' });
  assert.ok(write.args.some(a => a.includes('":root"="deny"') && a.includes('{"."="write"}')));
  await assert.rejects(codex.run({ ...base, prompt: 'limit' }), /Usage limit reached/);
  await assert.rejects(codex.run({ ...base, prompt: 'silent' }), /without an answer/);
  process.env.FAKE_CODEX_SANDBOX = 'open';
  await assert.rejects(codex.ready(), /can read files outside/);
  process.env.FAKE_CODEX_SANDBOX = 'broken';
  await assert.rejects(codex.ready(), /could not start its sandbox/);
  delete process.env.FAKE_CODEX_SANDBOX;
  await codex.ready();
  process.env.FAKE_CODEX_LOGIN = 'Logged in using an API key';
  await assert.rejects(codex.ready(), /costs extra/);
  process.env.FAKE_CODEX_LOGIN = 'Not logged in';
  await assert.rejects(codex.ready(), /not signed in/);
});

test('only the chosen agents take part, and at least two are needed', async t => {
  const { project, engine } = await setup(t);
  const run = await toDecision(engine, { project, agents: ['claude', 'gemini'] });
  assert.deepEqual([...new Set(run.calls.map(c => c.agent))].sort(), ['claude', 'gemini']);
  const start = agents => engine.start({ project, task: 'x', agents });
  await assert.rejects(start(['claude']), /at least two/);
  await assert.rejects(start(['codex', 'gemini']), /has to take part/);
  await assert.rejects(start(['claude', 'constructor']), /Choose which agents/);
});

test('finds programs in absolute folders only, and hides the user name in commands', async t => {
  const { root } = await setup(t);
  const file = path.join(root, process.platform === 'win32' ? 'codex.exe' : 'codex');
  await fs.writeFile(file, '');
  assert.equal(locate('codex', { env: { PATH: root }, folders: [] }), file);
  assert.equal(locate('codex', { env: { PATH: '' }, folders: [root] }), file);
  assert.equal(locate('codex', { env: { PATH: '', AI_COUNCIL_CODEX: file }, folders: [] }), file);
  const relative = path.relative(process.cwd(), root);
  if (!path.isAbsolute(relative)) assert.notEqual(locate('codex', { env: { PATH: relative }, folders: [] }), path.join(relative, path.basename(file)));
  const { command } = signIn('claude', path.join(os.homedir(), '.local', 'bin', 'claude'), { onPath: false });
  assert.ok(!command.includes(os.homedir()), command);
  assert.equal(signIn('claude', file, { onPath: true }).command, 'claude auth login');
});

test('practice mode refuses other projects, and closing ends running work', async t => {
  const { root, project, engine } = await setup(t);
  const practice = await createServer({ dataDir: path.join(root, 'practice'), port: 0, practice: true });
  t.after(() => practice.server.close());
  const { port } = practice.server.address();
  const post = (url, body) => fetch(`http://localhost:${port}${url}`, { method: 'POST', headers: { cookie: `ai_council_key=${practice.access.key}`, origin: `http://localhost:${port}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
  assert.match((await post('/api/runs', { project, task: 'x' })).error, /only works on the demo/);
  const demo = await post('/api/demo', {});
  assert.deepEqual((await post('/api/inspect', { project: demo.project })).agents, ['claude', 'codex', 'gemini']);

  const run = await engine.start({ project, task: 'x' });
  await engine.stopAll();
  assert.equal(run.status, 'stopped');
});

test('folders whose commands an agent program would run never enter or leave a copy', async t => {
  const agents = fakeAgents({ work: async cwd => {
    await fs.mkdir(path.join(cwd, '.Agents'));
    await fs.writeFile(path.join(cwd, '.Agents', 'hooks.json'), '{}');
    await fs.writeFile(path.join(cwd, 'good.txt'), 'x');
  } });
  const { root, project, engine } = await setup(t, agents);
  await fs.mkdir(path.join(project, '_agents'));
  await fs.writeFile(path.join(project, '_agents', 'hooks.json'), 'mine');
  const run = await toDecision(engine, { project, check: '' });
  assert.deepEqual(run.changes.map(c => c.path), ['good.txt']);
  assert.ok(!(await fs.readdir(path.join(root, 'data', 'runs', run.id, 'base'))).includes('_agents'));
  await engine.accept(run.id);
  assert.equal(await fs.readFile(path.join(project, '_agents', 'hooks.json'), 'utf8'), 'mine');
  assert.ok(!(await fs.readdir(project)).includes('.Agents'));
});

test('runs Gemini safely and reports its errors', async t => {
  const { root } = await setup(t);
  const cwd = path.join(root, 'work');
  await fs.mkdir(path.join(cwd, '.AGENTS'), { recursive: true });
  await fs.writeFile(path.join(cwd, '.AGENTS', 'hooks.json'), '{}');
  await fs.writeFile(path.join(cwd, 'main.c'), '');
  const script = path.join(root, 'agy.mjs');
  await fs.writeFile(script, `
    import fs from 'node:fs'; import path from 'node:path';
    const args = process.argv.slice(2);
    if (args[0] === 'login') process.exit(process.env.FAKE_AGY_OUT ? 1 : 0);
    if (args[0] === 'conversations') { fs.writeFileSync(${JSON.stringify(path.join(root, 'cleaned.txt'))}, args.join(' ')); process.exit(0); }
    let input = ''; for await (const c of process.stdin) input += c;
    const content = JSON.parse(input).message.content;
    const end = r => { console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'abcd-1234', ...r } })); process.exit(0); };
    if (content.endsWith('denied')) end({ status: 'SUCCESS', response: '', denied_actions: [{ action: 'read_file' }] });
    if (content.endsWith('limit')) end({ status: 'ERROR', error: 'Quota exceeded' });
    const temp = args[args.indexOf('--add-dir') + 1];
    // Where upper and lower case differ, as on Linux, .Agents is not a folder Antigravity looks in.
    const names = ['.agents', '.agent', '_agents', '_agent', '.gemini', ...(fs.existsSync('MAIN.C') ? ['.Agents'] : [])];
    const blocked = names.every(name => { try { fs.mkdirSync(name); return false; } catch { return true; } });
    end({ status: 'SUCCESS', structured_output: { content, blocked, temp, key: process.env.GEMINI_API_KEY ?? null,
      agent: fs.readFileSync(path.join(temp, '.agents', 'agents', 'council.md'), 'utf8'),
      settings: JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf8')) } });`);
  const gemini = createGemini({ command: process.execPath, prefix: [script] });
  const base = { cwd, schema: { type: 'object' } };
  process.env.GEMINI_API_KEY = 'test-value';
  t.after(() => { delete process.env.GEMINI_API_KEY; delete process.env.FAKE_AGY_OUT; });
  const text = 'Türkçe "quotes" & 100% \n second line';
  const write = await gemini.run({ ...base, prompt: text, access: 'write' });
  assert.ok(write.content.endsWith(text));
  assert.match(write.content, /main\.c/);
  assert.equal(write.blocked, true, 'Gemini cannot create a hook folder');
  assert.equal(write.key, null);
  assert.match(write.agent, /tools: \["read_file","write_file","edit_file","finish"\]/);
  assert.ok(write.settings.permissions.deny.includes(`write_file(${write.temp})`));
  assert.ok(write.settings.permissions.deny.includes('command(*)'));
  assert.equal(write.settings.allowNonWorkspaceAccess, false);
  assert.notEqual(write.settings.agentMode, 'auto');
  assert.deepEqual(await fs.readdir(cwd), ['main.c'], 'the old hook folder and the blocker files are gone');
  assert.match(await fs.readFile(path.join(root, 'cleaned.txt'), 'utf8'), /clean --yes abcd-1234/);
  const read = await gemini.run({ ...base, prompt: 'x', access: 'read' });
  assert.match(read.agent, /tools: \["read_file","finish"\]/);
  assert.ok(read.settings.permissions.deny.includes('write_file(*)'));
  await assert.rejects(gemini.run({ ...base, prompt: 'denied', access: 'read' }), /outside the project copy/);
  await assert.rejects(gemini.run({ ...base, prompt: 'limit', access: 'read' }), /Quota exceeded/);
  await gemini.ready();
  process.env.FAKE_AGY_OUT = '1';
  await assert.rejects(gemini.ready(), /not signed in/);
});
});

// Agents that answer validly and run the given file action for a role.
function fakeAgents(actions) {
  const answers = {
    propose: { summary: 's', steps: ['a'], risks: [] }, critique: { comments: [] }, plan: { summary: 's', steps: ['a'], disagreements: [] },
    work: { summary: 's' }, review: { summary: 's', issues: [] }, verify: { results: [] },
  };
  const run = async ({ role, cwd }) => { await actions[role]?.(cwd); return answers[role]; };
  return Object.fromEntries(['claude', 'codex', 'gemini'].map(id => [id, { name: id, simulated: true, run }]));
}
