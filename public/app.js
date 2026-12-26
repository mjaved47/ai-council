const $ = id => document.getElementById(id);
const main = $('main');
let setup, current = null, source = null, clock = null, diffKey = null, diff = '', planDraft = null, problem = '';
const opened = new Map(); // which sections the user opened or closed

/** Build an element. Text is always added as text, never as HTML. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style') Object.assign(el.style, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...children.flat().filter(c => c !== null && c !== undefined && c !== false && c !== ''));
  return el;
}

async function api(url, body) {
  const res = await fetch(url, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .catch(() => { throw new Error('AI Council is not running. Start it again.'); });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}

// An agent in an older run may have been removed from the list since.
const name = id => current?.names?.[id] ?? setup.agents.find(a => a.id === id)?.name ?? ({ claude: 'Claude', codex: 'Codex', gemini: 'Gemini' })[id] ?? id;
const color = id => `c${current?.colors?.[id] ?? setup.agents.find(a => a.id === id)?.color ?? ['claude', 'codex', 'gemini'].indexOf(id) + 1}`;
const listed = words => words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : words.join('');
const folder = p => p.split(/[\\/]/).filter(Boolean).at(-1) ?? p;
const names = ids => listed(ids.map(name));
const namesIn = (run, ids) => listed(ids.map(id => name(id) + (run.simulated.includes(id) ? ' (simulated)' : '')));
const seconds = ms => ms < 60000 ? `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} s` : `${Math.floor(ms / 60000)} min ${Math.round(ms % 60000 / 1000)} s`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

const STATUS = {
  preparing: 'Copying the project', brainstorm: r => r.agents.length > 1 ? 'The agents are proposing an approach' : `${name(r.agents[0])} is proposing an approach`, critique: 'The agents are reviewing each other\'s proposals',
  plan: r => `${name(r.lead)} is writing the plan`, awaiting_approval: 'Waiting for you to approve the plan',
  work: r => `${name(r.lead)} is ${r.round ? 'fixing the problems' : 'doing the work'}`, validate: 'Checking the changes',
  awaiting_decision: 'Waiting for your decision', accepted: 'Accepted. Your project has been updated.', rejected: 'Rejected. Your project was not changed.',
  undone: 'Undone. Your project is back to how it was.', stopped: 'Stopped. Your project was not changed.', failed: 'This run could not continue',
};
const SHORT = { awaiting_approval: 'Needs your approval', awaiting_decision: 'Needs your decision', accepted: 'Accepted', rejected: 'Rejected', undone: 'Undone', stopped: 'Stopped', failed: 'Failed' };
const ROLE = { propose: 'Propose', critique: 'Critique', plan: 'Plan', work: 'Work', review: 'Review', verify: 'Confirm' };
const working = r => !(r.status in SHORT);

// ---- New task form ----
const usable = () => setup.agents.filter(a => !a.problem);
const chosen = () => [...document.querySelectorAll('#agents input:checked')].map(i => i.value);

function agentChoices() {
  const before = $('lead').value;
  $('agents').replaceChildren(...setup.agents.map(a => h('div', { class: `part c${a.color}` },
    h('label', {}, h('input', { type: 'checkbox', value: a.id, checked: !a.problem, disabled: !!a.problem, onchange: leadChoices }), h('span', {}, a.name)),
    a.problem ? h('button', { type: 'button', class: 'link', 'aria-label': `Set up ${a.name}`, onclick: () => home(true) }, 'Set up') : h('span', { class: 'soft' }, a.simulated ? 'Simulated' : 'Connected'))));
  // A run has a limit, so with a long list only the first ones start selected.
  [...document.querySelectorAll('#agents input:checked')].slice(setup.maxInRun).forEach(i => { i.checked = false; });
  leadChoices();
  if (chosen().includes(before)) $('lead').value = before;
}

/** Only an agent that takes part can do the work, and one alone cannot check itself. */
function leadChoices() {
  const before = $('lead').value, ids = chosen();
  $('lead').replaceChildren(...ids.map(id => h('option', { value: id }, name(id))));
  if (ids.includes(before)) $('lead').value = before;
  const wrong = ids.length < 2 ? 'Choose at least two agents, so one can check the other.' : ids.length > setup.maxInRun ? `Choose at most ${setup.maxInRun} agents for one run.` : '';
  $('start').disabled = !!wrong;
  $('formError').textContent = wrong;
  // Each agent proposes, critiques and either works or reviews, and one also writes the plan.
  $('cost').textContent = wrong || setup.practice ? '' : `Full mode makes about ${ids.length * 3 + 1} agent calls, and more if something needs fixing.`;
}

let inspected = 0;
async function inspect() {
  const project = $('project').value.trim();
  const turn = ++inspected;
  $('info').replaceChildren();
  if (!project) return;
  try {
    const info = await api('/api/inspect', { project });
    if (turn !== inspected) return;
    $('check').value = info.check;
    $('info').replaceChildren(h('p', { class: 'soft' }, `${plural(info.fileCount, 'file')} will be copied.`),
      info.sensitive.length ? h('p', { class: 'warn' }, `May contain passwords or keys, which the agents could read: ${info.sensitive.slice(0, 5).join(', ')}${info.sensitive.length > 5 ? `, and ${info.sensitive.length - 5} more` : ''}`) : '');
  } catch (err) {
    if (turn === inspected) $('info').replaceChildren(h('p', { class: 'warn' }, err.message));
  }
}
$('project').addEventListener('change', inspect);

async function useDemo() {
  $('formError').textContent = '';
  try {
    const demo = await api('/api/demo', {});
    $('project').value = demo.project;
    $('task').value = demo.task;
    await inspect();
    $('start').focus();
  } catch (err) { $('formError').textContent = err.message; }
}
$('demo').addEventListener('click', useDemo);

$('new').addEventListener('submit', async event => {
  event.preventDefault();
  $('formError').textContent = '';
  $('start').disabled = true;
  try {
    const { id } = await api('/api/runs', {
      task: $('task').value, project: $('project').value, check: $('check').value,
      mode: document.querySelector('[name=mode]:checked').value, lead: $('lead').value, agents: chosen(),
      ...(setup.practice ? { scenario: $('scenario').value } : {}),
    });
    open(id);
  } catch (err) { $('formError').textContent = err.message; }
  $('start').disabled = chosen().length < 2 || chosen().length > setup.maxInRun;
});

// ---- Run list ----
async function refreshRuns() {
  const runs = await api('/api/runs');
  $('runs').replaceChildren(...(runs.length ? runs.map(r => h('li', {}, h('button', { type: 'button', 'aria-current': String(r.id === current?.id), onclick: () => open(r.id) },
    h('span', { class: 'name' }, r.task), h('span', { class: r.status.startsWith('awaiting') ? 'waiting' : 'soft' }, SHORT[r.status] ?? 'Working')))) : [h('li', { class: 'soft' }, 'Your runs will be listed here.')]));
}

function open(id) {
  source?.close();
  planDraft = null; problem = ''; diffKey = null; diff = ''; opened.clear(); current = null;
  source = new EventSource(`/api/runs/${id}/events`);
  source.onmessage = async event => {
    const run = JSON.parse(event.data);
    const changed = current?.status !== run.status;
    current = run;
    render();
    if (changed) refreshRuns().catch(() => {});
    const key = `${run.id} ${run.round} ${run.changes.length} ${run.status}`;
    if (run.changes.length && key !== diffKey) {
      diffKey = key;
      const result = await api(`/api/runs/${id}/diff`).catch(() => null);
      if (result && current?.id === id) { diff = result.diff; render(); }
    }
  };
  source.onerror = () => { if (current) { problem = 'Connection lost. If you closed AI Council, start it again.'; render(); } };
  source.onopen = () => { if (problem) { problem = ''; if (current) render(); } };
}

async function act(action, body = {}) {
  problem = '';
  try { await api(`/api/runs/${current.id}/${action}`, body); }
  catch (err) { problem = err.message; render(); }
}

// ---- Where the run is ----
const STEPS = [['Propose', 'brainstorm'], ['Critique', 'critique'], ['Plan', 'plan'], ['You approve', 'awaiting_approval'], ['Work', 'work'], ['Check', 'validate'], ['You decide', 'awaiting_decision']];
function steps(run) {
  const list = run.mode === 'quick' ? STEPS.slice(4) : STEPS;
  const now = list.findIndex(([, status]) => status === run.status);
  const finished = ['accepted', 'rejected', 'undone'].includes(run.status);
  return h('ol', { class: 'steps' }, list.map(([label], i) => h('li', { class: finished || i < now ? 'done' : i === now ? 'now' : false, 'aria-current': i === now && 'step' }, label)));
}

// ---- Trace: who worked when. Time spent waiting for the user is left out. ----
function trace(run) {
  const now = Date.now();
  const rows = [...run.agents.map(id => ({ id: color(id), label: name(id), items: run.calls.filter(c => c.agent === id).map(c => ({ ...c, text: ROLE[c.role] })) }))];
  if (run.check) rows.push({ id: 'checkrun', label: 'Build/test', items: run.checks.map(c => ({ ...c, status: c.status === 'done' && !c.passed ? 'failed' : c.status, text: c.status === 'running' ? 'Running' : c.passed ? 'Passed' : c.status === 'done' ? 'Failed' : 'Stopped' })) });
  const spans = rows.flatMap(r => r.items).map(i => [i.startedAt, i.endedAt ?? now]).sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [s, e] of spans) { const last = merged.at(-1); if (last && s <= last[1] + 1000) last[1] = Math.max(last[1], e); else merged.push([s, e]); }
  const at = t => merged.reduce((sum, [s, e]) => sum + Math.max(0, Math.min(t, e) - s), 0);
  const total = Math.max(1, at(Infinity));
  return h('div', { class: 'trace' }, steps(run), h('div', { class: 'rows' }, rows.map(r => h('div', { class: `channel ${r.id}` }, h('b', { title: r.label }, r.label), h('div', { class: 'wire' }, r.items.map(i => {
    const left = at(i.startedAt), width = at(i.endedAt ?? now) - left;
    const label = `${r.label}: ${i.text}, ${seconds((i.endedAt ?? now) - i.startedAt)}${i.status === 'failed' ? ', failed' : ''}`;
    return h('span', { class: `pulse ${i.status}`, role: 'img', 'aria-label': label, title: label, style: { left: `${left / total * 100}%`, width: `${width / total * 100}%` } }, width / total > .055 ? i.text : '');
  }))))), h('div', { class: 'axis' }, h('span', {}, '0 s'), h('span', {}, `${seconds(total)} of work`)));
}

// ---- Answers ----
const items = list => list.length ? h('ul', {}, list.map(t => h('li', {}, t))) : null;
function answer(run, call) {
  const a = call.answer;
  const letter = call.role === 'propose' && Object.entries(run.letters ?? {}).find(([, v]) => v === call.agent)?.[0];
  let body;
  if (call.status === 'running') body = h('p', { class: 'soft' }, 'Working');
  else if (call.status === 'failed') body = h('p', { class: 'error' }, call.error);
  else if (!a) body = h('p', { class: 'soft' }, 'Stopped');
  else if (call.role === 'propose') body = [h('p', {}, a.summary), items(a.steps), a.risks.length ? h('p', { class: 'soft' }, `Risk: ${a.risks.join('; ')}`) : ''];
  else if (call.role === 'critique') body = a.comments.map(c => h('p', {}, h('b', {}, `On ${name(run.letters?.[c.proposal] ?? c.proposal)}: `), `${c.strength} ${c.concern}`));
  else body = [h('p', {}, a.summary), call.role === 'review' ? h('p', { class: 'soft' }, a.issues.length ? `${plural(a.issues.length, 'problem')} reported` : 'No problems reported') : ''];
  return h('div', { class: `answer ${color(call.agent)}` }, h('strong', {}, namesIn(run, [call.agent]) + (letter ? `, proposal ${letter}` : '')), body);
}

function stage(key, title, isOpen, ...content) {
  const el = h('details', { class: 'stage', open: opened.get(key) ?? isOpen }, h('summary', {}, h('h3', {}, title)), ...content);
  el.querySelector('summary').addEventListener('click', () => opened.set(key, !el.open));
  return el;
}

const ISSUE = {
  confirmed: i => i.votes.length ? 'Treated as real' : 'Not double-checked, treated as real',
  disputed: () => 'Not fixed, because the other reviewers disagree', noted: () => 'Minor, not fixed automatically',
};
const voteView = v => h('p', { class: 'soft' }, `${name(v.agent)} ${v.confirmed ? 'confirms' : 'disagrees'}: ${v.reason}`);
const issueView = i => h('div', { class: `issue ${color(i.agent)}` }, h('p', {}, h('b', {}, `${name(i.agent)}: `), i.description), h('p', { class: 'soft' }, `${i.file}. ${ISSUE[i.state](i)}.`), (i.votes ?? []).map(voteView));

function rounds(run) {
  return Array.from({ length: run.round + 1 }, (_, n) => {
    const calls = run.calls.filter(c => c.round === n && ['work', 'review'].includes(c.role));
    if (!calls.length) return null;
    const check = run.checks.find(c => c.round === n);
    const issues = run.issues.filter(i => i.round === n);
    return stage(`round${n}`, n ? `Fix round ${n}` : 'Work and validation', n === run.round,
      h('div', { class: 'answers' }, calls.map(c => answer(run, c))), issues.map(issueView),
      check ? h('div', { style: { marginTop: '16px' } }, h('p', {}, h('b', {}, check.command), ' ', check.status !== 'done' ? h('span', { class: 'soft' }, check.status === 'running' ? 'is running' : 'was stopped')
        : h('span', { class: check.passed ? 'ok' : 'no' }, check.passed ? 'passed' : 'failed')), check.output ? h('details', {}, h('summary', {}, 'Show output'), h('pre', { tabindex: '0' }, check.output)) : '') : '');
  });
}

const KIND = { added: 'Added', modified: 'Changed', deleted: 'Deleted' };
function changes(run) {
  if (!run.changes.length) return null;
  return stage('changes', `${plural(run.changes.length, 'changed file')}`, run.status === 'awaiting_decision',
    h('ul', { style: { marginTop: '10px' } }, run.changes.map(c => h('li', {}, `${KIND[c.kind]} ${c.path}`))),
    h('pre', { tabindex: '0', 'aria-label': 'Line by line changes' }, diff.split('\n').map(l => h('span', { class: /^\+(?!\+\+)/.test(l) ? 'add' : /^-(?!--)/.test(l) ? 'del' : 'ctx' }, l || ' '))));
}

function approval(run) {
  if (run.status !== 'awaiting_approval') return null;
  const box = h('textarea', { id: 'plan', rows: Math.max(5, run.plan.steps.length + 1), oninput: e => { planDraft = e.target.value; } });
  box.value = planDraft ?? run.plan.steps.join('\n');
  return h('section', { class: 'decide' }, h('h2', {}, 'Approve the plan'), h('p', {}, run.plan.summary),
    run.plan.disagreements.length ? h('div', {}, h('h3', {}, 'Where the agents disagree'), items(run.plan.disagreements)) : '',
    h('div', {}, h('label', { for: 'plan' }, h('b', {}, 'Steps, one per line. Edit them if you like.')), box),
    h('div', { class: 'actions' }, h('button', { class: 'primary', onclick: () => act('approve', { steps: box.value.split('\n') }) }, 'Approve plan')));
}

function decision(run) {
  if (run.status !== 'awaiting_decision') return null;
  const v = run.verdict;
  const title = { good: 'The changes passed validation', partial: 'The changes were only partly validated', problems: 'The changes still have problems' }[v.level];
  return h('section', { class: `decide ${v.level}` }, h('h2', {}, title),
    h('ul', { class: 'facts' },
      h('li', { class: v.check === 'failed' ? 'no' : v.check === 'passed' ? 'ok' : '' }, v.check === 'none' ? 'No build or test command ran.' : `Build or test command ${v.check}.`),
      h('li', {}, v.reviewers.length ? `Reviewed by ${namesIn(run, v.reviewers)}.` : 'No agent reviewed the changes.'),
      v.missing.length ? h('li', { class: 'no' }, `${names(v.missing)} could not review.`) : '',
      h('li', { class: v.open ? 'no' : '' }, v.open ? `${plural(v.open, 'confirmed problem')} not fixed.` : 'No confirmed problems left.'),
      v.disputed ? h('li', {}, `The reviewers disagree about ${plural(v.disputed, 'problem')}. See below.`) : ''),
    run.changes.length ? h('p', {}, `Accepting writes ${plural(run.changes.length, 'file')} to your ${folder(run.project)} folder. You can undo it afterwards.`) : h('p', {}, 'No files were changed.'),
    h('div', { class: 'actions' }, run.changes.length ? h('button', { class: 'primary', onclick: () => act('accept') }, 'Accept changes') : '', h('button', { onclick: () => act('reject') }, 'Reject changes')));
}

function render() {
  const run = current;
  // Rebuilding the page must not steal focus from the plan editor.
  const focus = document.activeElement?.id === 'plan' ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
  const calls = role => run.calls.filter(c => c.role === role);
  const status = STATUS[run.status];
  const canStop = working(run) || run.status === 'awaiting_approval';
  const early = ['brainstorm', 'critique', 'plan', 'awaiting_approval'].includes(run.status);
  main.replaceChildren(...[
    run.simulated.length > 0 && h('p', { class: 'sim' }, `${names(run.simulated)} ${run.simulated.length > 1 ? 'are' : 'is'} simulated and give${run.simulated.length > 1 ? '' : 's'} prepared answers. Everything else is real.`),
    h('div', { class: 'head' }, h('div', {}, h('h2', {}, run.task), h('p', { class: 'soft', title: run.project }, `In ${folder(run.project)}`)), canStop && h('button', { onclick: () => act('stop') }, 'Stop')),
    h('p', { class: 'status', role: 'status' }, typeof status === 'function' ? status(run) : status),
    run.error && h('p', { class: 'error' }, run.error),
    problem && h('p', { class: 'error', role: 'alert' }, problem),
    h('div', { id: 'trace' }, trace(run)),
    approval(run), decision(run),
    run.status === 'accepted' && h('div', { class: 'actions', style: { marginTop: '20px' } }, h('button', { onclick: () => act('undo') }, 'Undo changes')),
    calls('propose').length && stage('propose', 'Proposals', early, h('div', { class: 'answers' }, calls('propose').map(c => answer(run, c)))),
    calls('critique').length && stage('critique', 'Critiques', early, h('div', { class: 'answers' }, calls('critique').map(c => answer(run, c)))),
    run.plan && run.status !== 'awaiting_approval' && stage('plan', run.plan.edited ? 'Plan, edited by you' : 'Plan', false, h('ol', { style: { marginTop: '10px' } }, run.plan.steps.map(s => h('li', {}, s))), run.plan.disagreements.length ? h('p', { class: 'soft' }, `Disagreement: ${run.plan.disagreements.join(' ')}`) : ''),
    ...rounds(run), changes(run),
  ].filter(Boolean));
  if (focus && $('plan')) { $('plan').focus(); $('plan').setSelectionRange(...focus); }
  clearInterval(clock);
  if (working(run)) clock = setInterval(() => $('trace')?.replaceChildren(trace(current)), 250);
}

// ---- First page ----
const EXAMPLE = [
  ['c1', 'Claude', [['Propose', 0, 15], ['Critique', 19, 12], ['Plan', 34, 11], ['Work', 48, 24]]],
  ['c2', 'Codex', [['Propose', 0, 18], ['Critique', 19, 14], ['Review', 74, 17]]],
  ['c3', 'Gemini', [['Propose', 0, 12], ['Critique', 19, 13], ['Review', 74, 24]]],
  ['checkrun', 'Build/test', [['Passed', 74, 10]]],
];
const example = () => h('div', { class: 'trace example', role: 'img', 'aria-label': 'Example: all agents propose and critique, Claude plans and works, then Codex, Gemini and the build test check the result.' },
  steps({ mode: 'full', status: 'accepted' }),
  h('div', { class: 'rows' }, EXAMPLE.map(([id, label, pulses]) => h('div', { class: `channel ${id}` }, h('b', {}, label),
    h('div', { class: 'wire' }, pulses.map(([text, left, width]) => h('span', { class: 'pulse', style: { left: `${left}%`, width: `${width}%` } }, text)))))));

function agentSetup(a) {
  const copy = h('button', { type: 'button', 'aria-label': `Copy the command for ${a.name}`, onclick: async () => {
    try { await navigator.clipboard.writeText(a.command); copy.textContent = 'Copied'; } catch { copy.textContent = 'Select and copy it'; }
    setTimeout(() => { copy.textContent = 'Copy'; }, 2000);
  } }, 'Copy');
  const remove = setup.practice ? '' : h('button', { type: 'button', class: 'link', 'aria-label': `Remove ${a.name}`, onclick: () => change('/api/agents/remove', { id: a.id }) }, 'Remove');
  const e = a.entry;
  const about = !e ? '' : e.kind === 'api' ? `${e.model} at ${new URL(e.url).host}` : e.kind === 'command' ? `Runs ${e.program}` : e.model ? `Model ${e.model}` : '';
  return h('div', { class: `agent c${a.color}` }, h('div', { class: 'top' }, h('h3', {}, a.name), remove),
    about && h('p', { class: 'soft' }, about),
    a.problem ? h('p', {}, a.problem) : h('p', { class: 'ok' }, a.unlimited ? 'Found' : 'Connected'),
    a.unlimited && h('p', { class: 'no' }, 'AI Council cannot limit what this program does on your computer.'),
    a.command && h('p', { class: 'soft' }, `Run this in ${setup.shell}:`),
    a.command && h('div', { class: 'command' }, h('pre', {}, a.command), copy),
    a.problem && a.docs && h('p', { class: 'soft' }, h('a', { href: a.docs, target: '_blank', rel: 'noreferrer' }, `Official ${a.name} instructions`)));
}

/** Adds or removes an agent, then shows the new list. */
async function change(url, body) {
  const message = $('setupError');
  message.textContent = '';
  try {
    await api(url, body);
    setup = await api('/api/setup');
    agentChoices();
    home(true);
  } catch (err) { message.textContent = err.message; message.scrollIntoView({ block: 'center' }); }
}

// ---- Add an agent ----
function addForm() {
  const groups = Map.groupBy(setup.choices, c => c.group);
  const pick = h('select', { id: 'addChoice', onchange: () => fill() }, [...groups].map(([label, list]) => h('optgroup', { label }, list.map(c => h('option', { value: c.id }, c.name)))));
  const fields = h('div', { class: 'fields' });
  const field = (id, label, value = '', { hint, list, ...props } = {}) => [h('label', { for: `add-${id}` }, label),
    h('input', { id: `add-${id}`, name: id, value, spellcheck: 'false', autocomplete: 'off', list: list && `add-${id}-list`, ...props }),
    list && h('datalist', { id: `add-${id}-list` }), hint && h('p', { class: 'hint' }, hint)];
  const chosenOne = () => setup.choices.find(c => c.id === pick.value);

  function fill() {
    const c = chosenOne();
    const taken = setup.agents.filter(a => a.name === c.name || a.name.startsWith(`${c.name} `)).length;
    const title = c.custom ? '' : taken ? `${c.name} ${taken + 1}` : c.name;
    fields.replaceChildren(...[
      c.needs && h('p', { class: 'hint' }, `Uses ${c.needs}.`),
      c.group.startsWith('API key') && h('p', { class: 'hint' }, 'The service charges your account for every run. One run can use many requests.'),
      field('name', 'Name', title, { required: true, maxlength: 40 }),
      c.kind === 'api' && c.custom && field('url', 'Address', '', { required: true, placeholder: 'https://example.com/v1' }),
      c.kind === 'api' && (c.key || c.custom) && field('key', 'Environment variable with the API key', c.key ?? '', { required: !!c.key, hint: 'Only the variable\'s name, not the key. AI Council never saves the key. The next page shows how to set it.' }),
      c.kind === 'api' && field('model', 'Model', '', { required: true, list: true, hint: 'The model must support tool use and long inputs.' }),
      c.kind === 'api' && h('div', { class: 'actions' }, h('button', { type: 'button', onclick: loadModels }, 'Show available models')),
      ['claude', 'codex', 'gemini'].includes(c.kind) && field('model', 'Model', '', { placeholder: c.modelExample ? `Normal model, or for example ${c.modelExample}` : 'Normal model', hint: 'Add the same agent twice with different models to let them check each other.' }),
      c.kind === 'command' && h('p', { class: 'warning' }, 'AI Council cannot limit this program. It works in a copy of your project, but it runs with your own permissions, so it could read or change other files and use the internet. Set limits with its own options.'),
      c.kind === 'command' && field('program', 'Program', '', { required: true, hint: 'Its name or full path.' }),
      c.kind === 'command' && field('readArgs', 'Options for planning and reviewing', '', { hint: 'Choose options that do not let it change files.' }),
      c.kind === 'command' && field('writeArgs', 'Options for doing the work', '', { hint: 'It must run without asking questions. It gets the task on standard input, or in a file if you write {prompt_file}.' }),
    ].flat(3).filter(Boolean));
  }

  const values = () => {
    const c = chosenOne();
    return { kind: c.kind, url: c.url, ...Object.fromEntries([...fields.querySelectorAll('input')].map(i => [i.name, i.value])) };
  };
  async function loadModels(event) {
    const button = event.target, { url, key } = values();
    $('setupError').textContent = '';
    button.disabled = true;
    try {
      const { models } = await api('/api/models', { url, key });
      $('add-model-list').replaceChildren(...models.map(m => h('option', { value: m })));
      button.textContent = models.length ? `${plural(models.length, 'model')} found. Click the Model box.` : 'This service has no list. Type the name.';
    } catch (err) { $('setupError').textContent = err.message; }
    button.disabled = false;
  }
  const form = h('form', { class: 'add', onsubmit: event => { event.preventDefault(); change('/api/agents', values()); } },
    h('label', { for: 'addChoice' }, 'Add an agent'), pick, fields, h('div', { class: 'actions' }, h('button', { class: 'primary' }, 'Add agent')),
    h('p', { class: 'error', id: 'setupError', role: 'alert' }));
  fill();
  return form;
}

function setupView() {
  const again = h('button', { class: usable().length < 2 ? 'primary' : false, onclick: async () => {
    again.disabled = true; again.textContent = 'Checking';
    try { setup = await api('/api/setup'); agentChoices(); home(true); } catch (err) { again.replaceWith(h('p', { class: 'error' }, err.message)); }
  } }, 'Check again');
  return h('section', { class: 'setup' }, h('h2', {}, usable().length < 2 ? 'Connect at least two agents' : 'Your agents'),
    h('p', {}, 'Use any mix, and remove the ones you do not have. Agents from different companies are less likely to make the same mistake.'),
    setup.agents.map(agentSetup),
    !setup.git && h('p', {}, 'Git is not installed. Without it, you cannot see changes line by line.'), again, addForm());
}

function home(showSetup = false) {
  source?.close(); clearInterval(clock); current = null;
  document.querySelector('#runs [aria-current=true]')?.setAttribute('aria-current', 'false');
  const enough = usable().length >= 2;
  main.replaceChildren(h('div', { class: 'intro' }, ...[
    setup.practice && h('p', { class: 'sim' }, 'Practice mode. The agents give prepared answers, so no subscription is used. The files, tests and review steps are real.'),
    !showSetup && h('h2', {}, 'They plan it together. One builds it. The others check it.'),
    !showSetup && example(),
    !showSetup && h('p', {}, 'The work happens in a copy of your project. You approve the plan first, and nothing in your project changes until you accept the result.'),
    !showSetup && enough && h('div', { class: 'actions' }, h('button', { class: 'primary', onclick: useDemo }, 'Set up the demo project'), !setup.practice && h('button', { onclick: () => home(true) }, 'Add or remove agents')),
    !setup.practice && (showSetup || !enough) && setupView(),
  ].filter(Boolean)));
  if (showSetup) { main.querySelector('h2').tabIndex = -1; main.querySelector('h2').focus(); }
}

try {
  main.replaceChildren(h('p', { class: 'soft' }, 'Checking your agents'));
  setup = await api('/api/setup');
  $('project').placeholder = setup.exampleFolder;
  $('projects').append(...setup.projects.map(p => h('option', { value: p })));
  $('scenario').append(...Object.entries(setup.scenarios).map(([id, label]) => h('option', { value: id }, label)));
  $('simulation').hidden = !setup.practice;
  $('project').readOnly = setup.practice;
  $('manage').hidden = setup.practice;
  $('manage').addEventListener('click', () => home(true));
  agentChoices();
  home();
  await refreshRuns();
} catch (err) { main.replaceChildren(h('p', { class: 'error' }, err.message)); }
