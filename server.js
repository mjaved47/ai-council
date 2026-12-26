// Local web server. Only this computer can reach it.
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine, MAX_IN_RUN } from './src/engine.js';
import { SIMULATED, SCENARIOS } from './src/agents.js';
import { Roster, CHOICES } from './src/roster.js';
import { listModels } from './src/api.js';
import { inspectProject, copyTree } from './src/workspace.js';
import { createAccess } from './src/access.js';
import { agentStatus, doctor, hasGit } from './src/doctor.js';
import { SHELL, EXAMPLE_FOLDER } from './src/setup.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const ASSETS = { '/app.js': 'text/javascript', '/style.css': 'text/css', '/logo.svg': 'image/svg+xml' };
const HEADERS = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
};
const LOCKED = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>AI Council</title><link rel="stylesheet" href="/style.css">
<body class="locked"><main><h1>Open AI Council from its own link</h1><p>The link is in the window where AI Council is running. You need it once in each browser. It keeps other people who use this computer out.</p></main></body></html>`;

/** practice: simulated agents and the demo project only, so no subscription is used. */
export async function createServer({ dataDir = path.join(ROOT, 'data'), port = 4317, practice = false } = {}) {
  const roster = practice ? null : new Roster(path.join(path.resolve(dataDir), 'agents.json'));
  await roster?.load();
  const engine = new Engine({ dataDir, agents: practice ? SIMULATED : roster.agents });
  await engine.load();
  const access = await createAccess(engine.dataDir);
  const demoDir = engine.demoDir;
  const editable = () => { if (!roster) throw new Error('Practice mode always uses the same three agents.'); return roster; };
  const chosenProject = value => {
    const project = path.normalize(String(value ?? '').trim());
    if (practice && path.relative(demoDir, project) !== '') throw new Error('Practice mode only works on the demo project.');
    return project;
  };

  const api = {
    'GET /api/setup': async () => ({
      practice, shell: SHELL, exampleFolder: EXAMPLE_FOLDER,
      agents: await agentStatus(engine.agents), git: await hasGit(),
      choices: practice ? [] : CHOICES, maxInRun: MAX_IN_RUN,
      scenarios: practice ? SCENARIOS : {},
      projects: practice ? [] : await suggestedProjects(engine),
    }),
    'GET /api/runs': () => engine.list(),
    'POST /api/runs': async body => ({ id: (await engine.start({ ...body, project: chosenProject(body.project) })).id }),
    'POST /api/agents': async body => ({ id: (await editable().add(body)).id }),
    'POST /api/agents/remove': async body => {
      if (engine.uses(body.id)) throw new Error('A run is still using this agent. Finish or stop that run first.');
      await editable().remove(body.id);
    },
    'POST /api/models': async body => { editable(); return { models: await listModels({ url: String(body.url ?? ''), key: String(body.key ?? '') }) ?? [] }; },
    'POST /api/inspect': async body => {
      const project = chosenProject(body.project);
      return { ...await inspectProject(project, engine.dataDir), agents: engine.participants(project) };
    },
    'POST /api/demo': async () => {
      await fs.rm(demoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      await copyTree(path.join(ROOT, 'demo_template'), demoDir);
      return { project: demoDir, task: 'Make averageTemperature skip failed sensor readings (null and -127), and return null when no reading is valid.' };
    },
  };
  const runActions = {
    'GET diff': id => engine.diff(id).then(diff => ({ diff })),
    'POST approve': (id, body) => engine.approvePlan(id, body.steps),
    'POST stop': id => engine.stop(id),
    'POST accept': id => engine.accept(id),
    'POST reject': id => engine.reject(id),
    'POST undo': id => engine.undo(id),
  };

  const json = (res, status, value) => {
    res.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json' });
    res.end(JSON.stringify(value ?? {}));
  };

  function events(req, res, id) {
    const run = engine.get(id);
    res.writeHead(200, { ...HEADERS, 'Content-Type': 'text/event-stream' });
    const send = r => { if (r.id === id) res.write(`data: ${JSON.stringify(r)}\n\n`); };
    send(run);
    engine.on('update', send);
    const beat = setInterval(() => res.write(': still here\n\n'), 20000);
    req.on('close', () => { clearInterval(beat); engine.off('update', send); });
  }

  const server = http.createServer(async (req, res) => {
    try {
      // This server can run commands, so other websites open in the browser must not be able to use it.
      const here = server.address().port;
      const hosts = [`localhost:${here}`, `127.0.0.1:${here}`];
      if (!hosts.includes(req.headers.host)) return json(res, 403, { error: 'Open AI Council at http://localhost.' });
      if (req.method === 'POST' && (!hosts.some(h => req.headers.origin === `http://${h}`) || req.headers['content-type'] !== 'application/json')) {
        return json(res, 403, { error: 'This request did not come from the AI Council page.' });
      }
      const { pathname, searchParams } = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && ASSETS[pathname]) {
        res.writeHead(200, { ...HEADERS, 'Content-Type': `${ASSETS[pathname]}; charset=utf-8` });
        return res.end(await fs.readFile(path.join(ROOT, 'public', pathname.slice(1))));
      }
      if (req.method === 'GET' && pathname === '/' && searchParams.has('key')) {
        const cookie = access.redeem(searchParams.get('key'));
        if (cookie) { res.writeHead(303, { ...HEADERS, Location: '/', 'Set-Cookie': cookie }); return res.end(); }
      }
      if (!access.allowed(req.headers.cookie)) {
        if (pathname !== '/') return json(res, 401, { error: 'Open AI Council from the link in the window where it is running.' });
        res.writeHead(401, { ...HEADERS, 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(LOCKED);
      }
      if (req.method === 'GET' && pathname === '/') {
        res.writeHead(200, { ...HEADERS, 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(await fs.readFile(path.join(ROOT, 'public', 'index.html')));
      }
      const body = req.method === 'POST' ? await readBody(req) : {};
      const route = api[`${req.method} ${pathname}`];
      if (route) return json(res, 200, await route(body));
      const match = pathname.match(/^\/api\/runs\/([\w-]+)\/(\w+)$/);
      if (match && req.method === 'GET' && match[2] === 'events') return events(req, res, match[1]);
      const action = match && runActions[`${req.method} ${match[2]}`];
      if (action) return json(res, 200, await action(match[1], body));
      json(res, 404, { error: 'Not found.' });
    } catch (err) {
      if (!res.headersSent) json(res, 400, { error: err.message });
      else res.end();
    }
  });

  await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
  return { server, engine, access };
}

/** Recently used projects first, then the folders next to AI Council. */
async function suggestedProjects(engine) {
  const recent = engine.list().map(r => r.project).filter(p => p !== engine.demoDir);
  const parent = path.dirname(ROOT);
  const beside = await fs.readdir(parent, { withFileTypes: true }).catch(() => []);
  return [...new Set([...recent, ...beside.filter(d => d.isDirectory() && !d.name.startsWith('.')).map(d => path.join(parent, d.name)).filter(p => p !== ROOT)])].slice(0, 50);
}

async function readBody(req) {
  let text = '';
  for await (const chunk of req.setEncoding('utf8')) {
    text += chunk;
    if (text.length > 1024 * 1024) throw new Error('The request is too large.');
  }
  const value = JSON.parse(text || '{}');
  if (value === null || typeof value !== 'object') throw new Error('The request is incomplete.');
  return value;
}

function openBrowser(url) {
  const [command, args] = process.platform === 'win32' ? ['cmd.exe', ['/d', '/c', `start "" "${url}"`]]
    : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
  const child = spawn(command, args, { stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true });
  child.on('error', () => { /* no browser to open: the link is printed too */ });
  child.unref();
}

async function main(flags) {
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error(`AI Council needs Node.js 22 or newer. You have ${process.versions.node}. Get it from https://nodejs.org`);
  const base = path.resolve(process.env.AI_COUNCIL_DATA ?? path.join(ROOT, 'data'));
  if (flags.includes('--doctor')) { process.exitCode = await doctor((await new Roster(path.join(base, 'agents.json')).load()).agents) ? 0 : 1; return; }
  const practice = flags.includes('--practice');
  const port = Number(process.env.PORT ?? 4317);
  const { engine, access } = await createServer({ port, practice, dataDir: practice ? path.join(base, 'practice') : base })
    .catch(err => { throw err.code === 'EADDRINUSE' ? new Error(`Port ${port} is in use. If AI Council is already running, open http://localhost:${port}. Otherwise set PORT to another number.`) : err; });
  const url = key => `http://localhost:${port}/?key=${key}`;
  console.log(`AI Council is running${practice ? ' in practice mode' : ''}. Your private link:\n\n  ${url(access.key)}\n\nKeep this window open. Press Ctrl+C to stop.`);
  if (flags.includes('--open')) openBrowser(url(access.oneTimeKey()));
  // Agents run in their own process group, so they have to be ended explicitly.
  let closing = false;
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => {
    if (closing) return;
    closing = true;
    setTimeout(() => process.exit(1), 4000);
    engine.stopAll().finally(() => process.exit(0));
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(err => { console.error(err.message); process.exitCode = 1; });
}
