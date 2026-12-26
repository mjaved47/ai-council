// What each role is asked to do, and the JSON schema its answer must match.
const text = { type: 'string' };
const list = items => ({ type: 'array', items });
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const oneOf = (...values) => ({ type: 'string', enum: values });

// One letter for each agent that can take part in a run.
export const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];

export const SCHEMAS = {
  propose: object({ summary: text, steps: list(text), risks: list(text) }),
  critique: object({ comments: list(object({ proposal: oneOf(...LETTERS), strength: text, concern: text })) }),
  plan: object({ summary: text, steps: list(text), disagreements: list(text) }),
  work: object({ summary: text }),
  review: object({ summary: text, issues: list(object({ severity: oneOf('must_fix', 'minor'), file: text, description: text })) }),
  verify: object({ results: list(object({ id: text, confirmed: { type: 'boolean' }, reason: text })) }),
};

/** Checks the parts of JSON Schema used above. Extra fields are ignored. */
export function matches(schema, value) {
  if (schema.type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value) && schema.required.every(k => matches(schema.properties[k], value[k]));
  if (schema.type === 'array') return Array.isArray(value) && value.every(v => matches(schema.items, v));
  if (schema.type === 'string') return typeof value === 'string' && value.trim() !== '' && (!schema.enum || schema.enum.includes(value));
  return typeof value === schema.type;
}

/** The last JSON object in a text that matches the schema, also when it is wrapped in other JSON. */
export function findAnswer(output, schema) {
  const text = output.slice(-2 * 1024 * 1024).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
  const work = { left: 50_000_000 }; // characters to look at, so garbled output cannot freeze the app
  let answer = null;
  for (let start = text.indexOf('{'); start >= 0 && work.left > 0; start = text.indexOf('{', start)) {
    const end = closing(text, start, work);
    let value;
    try { value = end < 0 ? undefined : JSON.parse(text.slice(start, end + 1)); } catch { /* text with a brace in it */ }
    if (value === undefined) { start++; continue; }
    answer = unwrap(value, schema) ?? answer;
    start = end + 1;
  }
  return answer;
}

function closing(text, start, work) {
  let depth = 0, quoted = false;
  for (let i = start; i < text.length && work.left-- > 0; i++) {
    const c = text[i];
    if (quoted) { if (c === '\\') i++; else if (c === '"') quoted = false; }
    else if (c === '"') quoted = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i;
  }
  return -1;
}

function unwrap(value, schema, depth = 0) {
  if (matches(schema, value)) return value;
  if (depth > 4 || value === null) return null;
  if (typeof value === 'string') return value.includes('{') && depth < 4 ? findAnswer(value, schema) : null;
  if (typeof value !== 'object') return null;
  return Object.values(value).map(v => unwrap(v, schema, depth + 1)).filter(Boolean).at(-1) ?? null;
}

const TASK = {
  propose: 'Read the project and propose how to do the task. Do not change any files. Check facts in the project instead of guessing, and put anything you could not check under risks.',
  critique: 'Other engineers wrote the proposals below. For each one, give its main strength and its most serious concern. Do not change any files.',
  plan: 'Merge the proposals and critiques into one plan. If there is only one proposal, check it against the project and improve it. Do not change any files. List every point where the engineers still disagree; do not hide disagreement.',
  work: 'Carry out the task by editing files in the current folder. Fix every problem listed below, if any. The build or test command runs automatically afterwards, so do not say that you ran it. Then say what you changed.',
  review: 'Review the changes below against the task. Read the files to confirm each problem before reporting it. Use must_fix only for something that is wrong or missing. An empty issue list is a good answer. Do not change any files.',
  verify: 'Another engineer reported the problems below. Check each one against the actual files and say whether it is real. Do not change any files.',
};

export function buildPrompt(role, task, context = {}) {
  const parts = [TASK[role], `The task from the user:\n${task}`];
  for (const [name, value] of Object.entries(context)) {
    if (value === undefined || value === '' || (Array.isArray(value) && !value.length)) continue;
    parts.push(`${name}:\n${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}`);
  }
  parts.push(`Answer with JSON only, matching this JSON schema:\n${JSON.stringify(SCHEMAS[role])}`);
  return parts.join('\n\n');
}
