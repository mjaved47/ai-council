// The workflow: brainstorm, critique, plan, (user approves), work, validate, fix, (user decides).
import fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { SCHEMAS, LETTERS, matches, buildPrompt } from './roles.js';
import { SCENARIOS } from './agents.js';
import * as workspace from './workspace.js';
import { runCheck } from './checks.js';

const MAX_FIX_ROUNDS = 2;
const RUNNING = new Set(['preparing', 'brainstorm', 'critique', 'plan', 'work', 'validate']);
export const MAX_IN_RUN = LETTERS.length;

export class Engine extends EventEmitter {
  constructor({ dataDir, agents }) {
    super();
    this.setMaxListeners(0);
    this.setDataDir(path.resolve(dataDir));
    this.agents = agents;
    this.runs = new Map();
    this.controllers = new Map();
    this.saves = new Map();
    this.jobs = new Map();
    this.busy = new Set();
  }

  setDataDir(dir) {
    this.dataDir = dir;
    this.runsDir = path.join(dir, 'runs');
    this.demoDir = path.join(dir, 'demo_project');
  }

  async load() {
    // Runs hold copies of the user's projects, so other accounts on this computer may not read them.
    await fs.mkdir(this.runsDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') await fs.chmod(this.dataDir, 0o700);
    this.setDataDir(await fs.realpath(this.dataDir));
    for (const id of await fs.readdir(this.runsDir)) {
      try {
        const run = JSON.parse(await fs.readFile(path.join(this.runsDir, id, 'run.json'), 'utf8'));
        if (RUNNING.has(run.status)) {
          for (const c of run.calls) if (c.status === 'running') Object.assign(c, { status: 'stopped', endedAt: Date.now() });
          Object.assign(run, { status: 'failed', error: 'AI Council was closed while this run was working. Start it again.' });
        }
        // Runs saved before Claude was connected were fully simulated.
        run.agents ??= ['claude', 'codex', 'gemini'];
        if (!Array.isArray(run.simulated)) run.simulated = [...run.agents];
        for (const i of run.issues) i.votes ??= i.checkedBy ? [{ agent: i.checkedBy, confirmed: i.state === 'confirmed', reason: i.reason }] : [];
        this.runs.set(run.id, run);
      } catch { /* incomplete run folder: leave it out of the list */ }
    }
  }

  get(id) {
    const run = this.runs.get(id);
    if (!run) throw new Error('That run no longer exists.');
    return run;
  }

  list() {
    return [...this.runs.values()].sort((a, b) => b.createdAt - a.createdAt)
      .map(({ id, task, status, createdAt, project }) => ({ id, task, status, createdAt, project }));
  }

  dir(run, ...parts) { return path.join(this.runsDir, run.id, ...parts); }

  // Saves are queued per run so an older state can never overwrite a newer one.
  update(run, fields = {}) {
    Object.assign(run, fields);
    this.emit('update', run);
    const save = (this.saves.get(run.id) ?? Promise.resolve()).then(async () => {
      const file = this.dir(run, 'run.json');
      await fs.writeFile(file + '.tmp', JSON.stringify(run, null, 1));
      await fs.rename(file + '.tmp', file);
    }).catch(err => console.error(`Could not save run ${run.id}: ${err.message}`));
    this.saves.set(run.id, save);
    return save;
  }

  // demoDir is a real path, but the user may reach the folder through a link or
  // a short Windows name. A folder that cannot be resolved is not the demo.
  isDemo(project) {
    try { return path.relative(this.demoDir, realpathSync.native(project)) === ''; } catch { return false; }
  }

  // Prepared answers would mislead a real agent, so simulated agents only join
  // real ones in the demo project they were written for.
  participants(project) {
    const ids = Object.keys(this.agents);
    const real = ids.filter(id => !this.agents[id].simulated);
    return !real.length || this.isDemo(project) ? ids : real;
  }

  async start({ project, task, mode = 'full', lead, check = '', scenario = 'normal', agents: chosen }) {
    if (typeof project !== 'string' || typeof task !== 'string' || typeof check !== 'string') throw new Error('The request is incomplete.');
    if (!task.trim()) throw new Error('Describe the task first.');
    if (!['full', 'quick'].includes(mode)) throw new Error('Choose Full or Quick.');
    lead ??= Object.keys(this.agents)[0];
    if (!Object.hasOwn(this.agents, lead)) throw new Error('Choose which agent does the work.');
    if (!Object.hasOwn(SCENARIOS, scenario)) throw new Error('Unknown simulation.');
    project = path.normalize(project.trim());
    await workspace.inspectProject(project, this.dataDir);
    const able = this.participants(project);
    if (!able.includes(lead)) throw new Error(`${this.agents[lead].name} is still simulated, so it can only work on the demo project. Choose ${able.map(a => this.agents[a].name).join(' or ')}.`);
    if (chosen !== undefined && (!Array.isArray(chosen) || !chosen.every(a => Object.hasOwn(this.agents, a)))) throw new Error('Choose which agents take part.');
    const agents = chosen ? able.filter(a => chosen.includes(a)) : able;
    if (agents.length < 2) throw new Error('Choose at least two agents, so one can check the other.');
    if (agents.length > MAX_IN_RUN) throw new Error(`Choose at most ${MAX_IN_RUN} agents for one run.`);
    if (!agents.includes(lead)) throw new Error(`${this.agents[lead].name} does the work, so it has to take part.`);
    await Promise.all(agents.map(a => this.agents[a].ready?.()));
    const run = {
      id: randomUUID(), createdAt: Date.now(), status: 'preparing', project, task: task.trim(), mode, lead, check: check.trim(), scenario,
      agents, simulated: agents.filter(a => this.agents[a].simulated),
      // Kept with the run, so it can still be read after an agent is removed.
      names: Object.fromEntries(agents.map(a => [a, this.agents[a].name])), colors: Object.fromEntries(agents.map(a => [a, this.agents[a].color ?? 1])),
      calls: [], checks: [], issues: [], plan: null, changes: [], round: 0, error: null,
    };
    await fs.mkdir(this.dir(run), { recursive: true });
    this.runs.set(run.id, run);
    await this.update(run);
    this.background(run, async signal => {
      await workspace.copyTree(project, this.dir(run, 'base'), this.dataDir);
      await workspace.copyTree(this.dir(run, 'base'), this.dir(run, 'work'));
      signal.throwIfAborted();
      if (mode === 'quick') await this.workPhase(run, signal);
      else await this.planPhase(run, signal);
    });
    return run;
  }

  background(run, job) {
    const controller = new AbortController();
    this.controllers.set(run.id, controller);
    const done = job(controller.signal).catch(err => {
      if (controller.signal.aborted) return this.update(run, { status: 'stopped' });
      return this.update(run, { status: 'failed', error: err.message });
    }).finally(() => this.controllers.delete(run.id));
    this.jobs.set(run.id, done);
  }

  /** True while a run still needs this agent. */
  uses(agent) { return [...this.runs.values()].some(r => (RUNNING.has(r.status) || r.status === 'awaiting_approval') && r.agents.includes(agent)); }

  /** Ends everything that is working, for when AI Council closes. */
  async stopAll() {
    const ids = [...this.controllers.keys()];
    for (const id of ids) this.controllers.get(id).abort();
    await Promise.all(ids.map(id => this.idle(id)));
  }

  /** Resolves when the current background phase has finished. */
  async idle(id) { await this.jobs.get(id); await this.saves.get(id); }

  others(run) { return run.agents.filter(a => a !== run.lead); }

  // Readers get a throwaway copy, so an agent that edits by mistake cannot affect the result.
  async readCopy(run, source) {
    const target = this.dir(run, 'read');
    await fs.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    await workspace.copyTree(this.dir(run, source), target);
    return target;
  }

  async call(run, agent, role, { context, cwd, signal }) {
    const call = { id: randomUUID(), agent, role, round: run.round, status: 'running', startedAt: Date.now(), endedAt: null, answer: null, error: null };
    run.calls.push(call);
    this.update(run);
    const finish = fields => { Object.assign(call, { endedAt: Date.now() }, fields); this.update(run); };
    try {
      const answer = await this.agents[agent].run({
        role, cwd, signal, round: run.round, scenario: run.scenario,
        access: role === 'work' ? 'write' : 'read', schema: SCHEMAS[role], prompt: buildPrompt(role, run.task, context),
      });
      signal.throwIfAborted();
      if (!matches(SCHEMAS[role], answer)) throw new Error('The answer was not in the expected form.');
      finish({ status: 'done', answer });
      return answer;
    } catch (err) {
      if (signal.aborted) { finish({ status: 'stopped' }); throw err; }
      finish({ status: 'failed', error: err.message });
      return null; // the caller decides whether the run can go on without this agent
    }
  }

  async planPhase(run, signal) {
    this.update(run, { status: 'brainstorm' });
    const cwd = await this.readCopy(run, 'base');
    const ids = run.agents;
    const answers = await Promise.all(ids.map(a => this.call(run, a, 'propose', { cwd, signal })));
    // Critics see letters instead of names, so they judge the idea and not the brand.
    const proposals = ids.map((agent, i) => ({ agent, answer: answers[i] })).filter(p => p.answer)
      .map((p, i) => ({ ...p, letter: LETTERS[i] }));
    if (!proposals.length) throw new Error('None of the agents could answer, so there is nothing to plan from.');
    run.letters = Object.fromEntries(proposals.map(p => [p.letter, p.agent]));
    const show = items => items.map(p => ({ proposal: p.letter, ...p.answer }));

    let critiques = [];
    if (proposals.length > 1) {
      this.update(run, { status: 'critique' });
      critiques = (await Promise.all(proposals.map(p => this.call(run, p.agent, 'critique', {
        cwd, signal, context: { Proposals: show(proposals.filter(o => o !== p)) },
      }).then(answer => {
        // A letter that was not shown to this agent cannot be a comment on a proposal.
        if (answer) answer.comments = answer.comments.filter(c => proposals.some(o => o !== p && o.letter === c.proposal));
        return answer;
      })))).filter(Boolean);
    }

    this.update(run, { status: 'plan' });
    const plan = await this.call(run, run.lead, 'plan', { cwd, signal, context: { Proposals: show(proposals), Critiques: critiques } });
    if (!plan) throw new Error(`${this.agents[run.lead].name} could not write the plan. Start again with another agent doing the work.`);
    await this.update(run, { plan, status: 'awaiting_approval' });
  }

  approvePlan(id, steps) {
    const run = this.get(id);
    if (run.status !== 'awaiting_approval') throw new Error('This plan is not waiting for approval.');
    if (!Array.isArray(steps) || !steps.every(s => typeof s === 'string')) throw new Error('The plan must be a list of steps.');
    const clean = steps.map(s => s.trim()).filter(Boolean);
    if (!clean.length) throw new Error('Keep at least one step in the plan.');
    const gone = run.agents.filter(a => !Object.hasOwn(this.agents, a));
    if (gone.length) throw new Error(`${gone.map(a => run.names?.[a] ?? a).join(' and ')} is no longer in your list. Stop this run and start a new one.`);
    this.update(run, { plan: { ...run.plan, edited: clean.join('\n') !== run.plan.steps.join('\n'), steps: clean }, status: 'work' });
    this.background(run, signal => this.workPhase(run, signal));
  }

  async workPhase(run, signal) {
    const work = this.dir(run, 'work');
    let toFix = [];
    for (;;) {
      this.update(run, { status: 'work' });
      const done = await this.call(run, run.lead, 'work', { cwd: work, signal, context: { Plan: run.plan?.steps, 'Problems to fix': toFix } });
      if (!done) throw new Error(`${this.agents[run.lead].name} could not finish the work. Your project was not changed.`);
      this.update(run, { changes: await workspace.compare(this.dir(run, 'base'), work), status: 'validate' });
      await fs.writeFile(this.dir(run, 'diff.txt'), await workspace.diffText(this.dir(run)));
      toFix = await this.validate(run, signal);
      if (!toFix.length || run.round >= MAX_FIX_ROUNDS) break;
      this.update(run, { round: run.round + 1 });
    }
    await this.update(run, { status: 'awaiting_decision', verdict: this.verdict(run) });
  }

  async validate(run, signal) {
    const cwd = await this.readCopy(run, 'work');
    const reviewers = run.mode === 'quick' ? this.others(run).slice(0, 1) : this.others(run);
    const context = { Plan: run.plan?.steps, 'Changed files': run.changes.map(c => `${c.kind}: ${c.path}`), Diff: await fs.readFile(this.dir(run, 'diff.txt'), 'utf8') };
    // allSettled, so nothing is still running in the background if one of these stops early
    const [check, ...reviews] = (await Promise.allSettled([
      this.check(run, signal), ...reviewers.map(a => this.call(run, a, 'review', { cwd, signal, context })),
    ])).map(r => { if (r.status === 'rejected') throw r.reason; return r.value; });

    const issues = reviewers.flatMap((agent, i) => (reviews[i]?.issues ?? []).map((issue, n) => ({
      id: `${run.round}-${agent}-${n + 1}`, round: run.round, agent, ...issue,
      state: issue.severity === 'must_fix' ? 'confirmed' : 'noted', votes: [],
    })));
    // Every must-fix problem goes to all other reviewers. It stays confirmed unless more of them
    // reject it than confirm it, so it also stays when none of them can answer.
    const working = reviewers.filter((_, i) => reviews[i]);
    if (working.length > 1) {
      await Promise.all(working.map(async agent => {
        const mine = issues.filter(i => i.agent !== agent && i.severity === 'must_fix');
        if (!mine.length) return;
        const answer = await this.call(run, agent, 'verify', { cwd, signal, context: { 'Reported problems': mine.map(({ id, file, description }) => ({ id, file, description })) } });
        for (const issue of mine) {
          const result = answer?.results.find(r => r.id === issue.id);
          if (result) issue.votes.push({ agent, confirmed: result.confirmed, reason: result.reason });
        }
      }));
    }
    for (const issue of issues) if (issue.votes.filter(v => !v.confirmed).length > issue.votes.length / 2) issue.state = 'disputed';
    run.issues.push(...issues);
    this.update(run);
    const toFix = issues.filter(i => i.state === 'confirmed').map(({ file, description }) => ({ file, description }));
    if (check && !check.passed) toFix.push({ file: '(build or test command)', description: `"${check.command}" failed:\n${check.output.slice(-6000)}` });
    return toFix;
  }

  async check(run, signal) {
    if (!run.check) return null;
    const entry = { round: run.round, command: run.check, status: 'running', startedAt: Date.now() };
    run.checks.push(entry);
    this.update(run);
    try {
      const cwd = this.dir(run, `check-${run.round}`);
      await workspace.copyTree(this.dir(run, 'work'), cwd);
      const result = await runCheck(run.check, cwd, { signal });
      Object.assign(entry, result, { status: 'done', endedAt: Date.now() });
      await fs.rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
      return entry;
    } catch (err) {
      Object.assign(entry, { status: 'stopped', endedAt: Date.now() });
      throw err;
    } finally { this.update(run); }
  }

  /** A plain statement of what was and was not validated in the last round. */
  verdict(run) {
    const last = list => list.filter(x => x.round === run.round);
    const check = last(run.checks)[0];
    const reviewers = last(run.calls).filter(c => c.role === 'review' && c.status === 'done').map(c => c.agent);
    // A simulated review proves nothing about work done by a real agent.
    const counted = run.simulated.length === run.agents.length ? reviewers : reviewers.filter(a => !run.simulated.includes(a));
    const open = last(run.issues).filter(i => i.state === 'confirmed').length;
    const disputed = last(run.issues).filter(i => i.state === 'disputed').length;
    const checkState = !check ? 'none' : check.passed ? 'passed' : 'failed';
    const level = open || checkState === 'failed' ? 'problems' : counted.length && checkState === 'passed' ? 'good' : 'partial';
    return { level, check: checkState, reviewers, missing: last(run.calls).filter(c => c.role === 'review' && c.status !== 'done').map(c => c.agent), open, disputed };
  }

  async stop(id) {
    const run = this.get(id);
    if (this.controllers.has(id)) this.controllers.get(id).abort();
    else if (run.status === 'awaiting_approval') await this.update(run, { status: 'stopped' });
    else throw new Error('This run is not working.');
  }

  // One accept, reject or undo at a time per run, so a double click cannot apply twice.
  async exclusive(run, status, message, action) {
    if (run.status !== status || this.busy.has(run.id)) throw new Error(message);
    this.busy.add(run.id);
    try { await action(); } finally { this.busy.delete(run.id); }
  }

  async accept(id) {
    const run = this.get(id);
    await this.exclusive(run, 'awaiting_decision', 'This run is not waiting for a decision.', async () => {
      const now = await workspace.compare(this.dir(run, 'base'), this.dir(run, 'work'));
      if (JSON.stringify(now) !== JSON.stringify(run.changes)) throw new Error('The working copy changed after it was validated, so it was not applied. Start the run again.');
      await workspace.applyChanges({ project: run.project, work: this.dir(run, 'work'), backup: this.dir(run, 'backup'), changes: run.changes });
      await this.update(run, { status: 'accepted' });
    });
  }

  async reject(id) {
    const run = this.get(id);
    await this.exclusive(run, 'awaiting_decision', 'This run is not waiting for a decision.', () => this.update(run, { status: 'rejected' }));
  }

  async undo(id) {
    const run = this.get(id);
    await this.exclusive(run, 'accepted', 'There are no accepted changes to undo.', async () => {
      await workspace.undoChanges({ project: run.project, backup: this.dir(run, 'backup'), changes: run.changes });
      await this.update(run, { status: 'undone' });
    });
  }

  async diff(id) {
    return fs.readFile(this.dir(this.get(id), 'diff.txt'), 'utf8').catch(() => '');
  }
}
