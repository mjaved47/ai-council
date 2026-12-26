// Three simulated agents with prepared answers, for practice mode and the automated
// tests. The real ones are made in roster.js. Every agent has:
//
//   run({ role, prompt, schema, cwd, access, round, scenario, signal }) -> answer object (see roles.js)
//   ready() -> throws a SetupError when it cannot be used (real agents only)
//
//   access is 'read' or 'write'. cwd is always a copy, never the real project.
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export const SIMULATED = {
  claude: { name: 'Claude', color: 1, simulated: true, run: args => simulate('claude', args) },
  codex: { name: 'Codex', color: 2, simulated: true, run: args => simulate('codex', args) },
  gemini: { name: 'Gemini', color: 3, simulated: true, run: args => simulate('gemini', args) },
};

export const SCENARIOS = {
  normal: 'A mistake is found and fixed',
  limit: 'Gemini runs out of usage',
  stubborn: 'The mistake is never fixed',
};

const speed = () => Number(process.env.COUNCIL_SIM_SPEED ?? 1);
const PACE = { claude: 1.0, codex: 1.35, gemini: 0.75 };
const BASE_MS = { propose: 2600, critique: 2200, plan: 2400, work: 3200, review: 2600, verify: 1600 };

async function simulate(agent, { role, cwd, round, scenario, prompt, signal }) {
  await sleep(BASE_MS[role] * PACE[agent] * speed(), undefined, { signal });
  if (scenario === 'limit' && agent === 'gemini') throw new Error('Usage limit reached. It resets in 3 hours. (simulated)');
  const isDemo = await fs.access(path.join(cwd, 'temperature.js')).then(() => true, () => false);
  const fixed = round > 0 && scenario !== 'stubborn';
  if (role === 'work') return isDemo ? workOnDemo(cwd, fixed) : workOnOther(cwd, fixed);
  if (role === 'verify') {
    // Only the planted problem is real; the other report is a false alarm.
    const ids = [...prompt.matchAll(/"id": "([^"]+)",\s+"file": "[^"]*",\s+"description": "([^"]*)"/g)];
    return { results: ids.map(([, id, description]) => /-127|Status line/.test(description)
      ? { id, confirmed: true, reason: 'I read the file and the problem is there.' }
      : { id, confirmed: false, reason: 'The file already handles this case, so there is nothing to fix.' }) };
  }
  if (role === 'review') {
    // In the demo, look at the real file, because a real agent may have written it.
    const correct = isDemo ? /-127/.test(await fs.readFile(path.join(cwd, 'temperature.js'), 'utf8')) : fixed;
    return review(agent, isDemo, correct);
  }
  if (role === 'critique') {
    const labels = [...prompt.matchAll(/"proposal": "([ABC])"/g)].map(m => m[1]).slice(0, 2);
    return { comments: labels.map((proposal, i) => CRITIQUES[agent][i]).map((c, i) => ({ proposal: labels[i], ...c })) };
  }
  if (role === 'plan') return PLAN;
  return PROPOSALS[agent];
}

const PROPOSALS = {
  claude: {
    summary: 'Filter out bad readings first, then average whatever is left.',
    steps: ['Read the current function and its tests', 'Drop missing values and the sensor error code', 'Return null when no valid reading is left'],
    risks: ['I have not confirmed that -127 is the only error code this sensor returns'],
  },
  codex: {
    summary: 'Keep a running total and count, and skip bad readings inside the loop.',
    steps: ['Count only valid readings in the existing loop', 'Divide by that count instead of the list length', 'Run the tests'],
    risks: ['Code that calls this function may not expect null'],
  },
  gemini: {
    summary: 'Reject any reading outside the range the sensor can measure.',
    steps: ['Set the valid range to -55 to 125 degrees C', 'Ignore everything outside it', 'Add a test for each limit'],
    risks: ['A range check could hide a wiring fault that should be reported'],
  },
};

const CRITIQUES = {
  claude: [
    { strength: 'Changes very little code.', concern: 'Does not say which readings count as bad.' },
    { strength: 'Also catches faults nobody listed.', concern: 'Adds behaviour the task did not ask for.' }],
  codex: [
    { strength: 'Easy to read and test.', concern: 'Goes through the list twice, which is fine for short lists.' },
    { strength: 'Uses the limits of the real sensor.', concern: 'The limits would be wrong for a different sensor.' }],
  gemini: [
    { strength: 'Keeps the rule in one clear place.', concern: 'Would miss an error code other than -127.' },
    { strength: 'Uses the least memory, which suits an ESP32.', concern: 'Mixes the validity rule into the arithmetic.' }],
};

const PLAN = {
  summary: 'Skip missing readings and the -127 error code, and return null when nothing valid is left.',
  steps: ['Add one clear rule for what counts as a valid reading', 'Average only the valid readings', 'Return null when there are none', 'Run the existing tests'],
  disagreements: ['Gemini wants to reject everything outside -55 to 125 degrees C. Claude and Codex prefer only the -127 error code, because the task did not ask for a range.'],
};

async function workOnDemo(cwd, fixed) {
  const rule = fixed ? 'value !== null && value !== DISCONNECTED' : 'value !== null';
  await fs.writeFile(path.join(cwd, 'temperature.js'), `// Average of the readings from a DS18B20 temperature sensor, in degrees C.
// Skips failed readings. Returns null when no reading is valid.
${fixed ? '\nconst DISCONNECTED = -127; // returned by the sensor library when the sensor is unplugged\n' : ''}
export function averageTemperature(readings) {
  const valid = readings.filter(value => ${rule});
  if (valid.length === 0) return null;
  return valid.reduce((sum, value) => sum + value, 0) / valid.length;
}
`);
  return { summary: fixed ? 'The average now skips the -127 error code too.' : 'The average now skips missing readings and returns null when there are none.' };
}

async function workOnOther(cwd, fixed) {
  await fs.writeFile(path.join(cwd, 'AI_COUNCIL_DEMO.md'),
    `# AI Council demo\n\nA simulated agent wrote this file. Your task was not carried out.\n${fixed ? '\nStatus: complete\n' : ''}`);
  return { summary: fixed ? 'Added the missing status line to the demo note.' : 'Added a demo note. Simulated agents do not carry out your task.' };
}

function review(agent, isDemo, fixed) {
  if (fixed) return { summary: 'Every case in the task is handled and I found no problems.', issues: [] };
  const file = isDemo ? 'temperature.js' : 'AI_COUNCIL_DEMO.md';
  const real = { severity: 'must_fix', file, description: isDemo ? 'The -127 disconnect code is still included in the average.' : 'Status line is missing from the note.' };
  const falseAlarm = { severity: 'must_fix', file, description: isDemo ? 'An empty list still causes a division by zero.' : 'The note has no title.' };
  return agent === 'gemini'
    ? { summary: 'One case looks unsafe.', issues: [falseAlarm] }
    : { summary: 'Mostly right, but one case is missing.', issues: [real] };
}
