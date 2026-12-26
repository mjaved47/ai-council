// Any model behind an OpenAI-compatible address: local ones (Ollama, LM Studio)
// and paid services. AI Council gives the model its own file tools (tools.js), so
// it can only reach the project copy. It has no commands and no web access.
import http from 'node:http';
import https from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import { SetupError, setKeyCommand } from './setup.js';
import { toolList, useTool } from './tools.js';
import { matches, findAnswer } from './roles.js';
import { listFiles } from './workspace.js';

const MAX_STEPS = 60;
const MAX_REPLY = 20 * 1024 * 1024;
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])$/;

export const isLocal = url => LOCAL.test(new URL(url).hostname);

/** Checks an address. A key is never sent without encryption, except to this computer. */
export function checkUrl(value, hasKey) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Enter the full address, for example http://localhost:11434/v1.'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('The address must start with http:// or https://.');
  if (url.username || url.password || url.search || url.hash) throw new Error('Enter only the address, without a password or anything after a question mark.');
  if (hasKey && url.protocol === 'http:' && !LOCAL.test(url.hostname)) throw new Error('This address needs https://, because an API key would be sent to it.');
  return url.href.replace(/\/+$/, '');
}

// node:http instead of fetch: fetch gives up after five minutes, which local
// models can exceed. Redirects are not followed, so a key only goes to this address.
function request(method, url, { key, body, signal, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = (url.startsWith('https:') ? https : http).request(url, {
      method, signal, headers: { accept: 'application/json', ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}), ...(key ? { authorization: `Bearer ${key}` } : {}) },
    }, res => {
      let reply = '';
      res.setEncoding('utf8').on('data', d => { reply += d; if (reply.length > MAX_REPLY) req.destroy(new Error('The answer is too large.')); });
      res.on('error', reject);
      res.on('end', () => {
        let value = null;
        try { value = JSON.parse(reply); } catch { /* not JSON: the status code tells what happened */ }
        resolve({ status: res.statusCode, value, retryAfter: Number(res.headers['retry-after']) || 0 });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`No answer within ${Math.round(timeoutMs / 60000)} minutes.`)));
    req.on('error', reject);
    req.end(data);
  });
}

const detail = value => { const e = value?.error ?? value?.[0]?.error ?? value?.message; return typeof e === 'string' ? e : e?.message ?? ''; };

function readKey(name, keyName) {
  if (!keyName) return '';
  const key = process.env[keyName]?.trim();
  if (!key) throw new SetupError(`${name} needs an API key in the environment variable ${keyName}. Set it, then start AI Council again.`, { command: setKeyCommand(keyName) });
  return key;
}

/** The models an address offers. Costs nothing. */
export async function listModels({ name = 'This service', url, key: keyName }) {
  const key = readKey(name, keyName);
  let reply;
  try { reply = await request('GET', `${checkUrl(url, !!keyName)}/models`, { key, timeoutMs: 15000 }); }
  catch (err) { throw new SetupError(isLocal(url) ? `${name} is not running at ${url}. Start the program that serves the model, then check again.` : `${name} could not be reached: ${err.message}`); }
  if (reply.status === 401 || reply.status === 403) throw new SetupError(`${name} did not accept the API key${keyName ? ` in ${keyName}` : ''}.`);
  if (reply.status !== 200 || !Array.isArray(reply.value?.data)) return null; // some services have no such list
  return reply.value.data.map(m => String(m.id).replace(/^models\//, ''));
}

export function createApi({ name, url, model, key: keyName, timeoutMs = 30 * 60 * 1000, waitMs = 5000 }) {
  return {
    name, simulated: false,

    async ready() {
      const models = await listModels({ name, url, key: keyName });
      if (models?.length && !models.some(m => m === model || m === `${model}:latest`)) {
        throw new SetupError(isLocal(url) ? `The model ${model} is not on this computer. Available: ${models.slice(0, 8).join(', ')}.` : `${name} has no model called ${model}.`);
      }
      if (models && !models.length) throw new SetupError(`${name} is running, but it has no models yet.`);
    },

    async run({ prompt, cwd, access, schema, signal }) {
      const key = readKey(name, keyName);
      const stop = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)].filter(Boolean));
      const files = (await listFiles(cwd)).files.map(f => f.rel);
      const messages = [
        { role: 'system', content: 'You are a careful software engineer working in one project folder. Use the tools to read files before you make claims about them. Paths are relative to the project folder. When you are done, call finish with your answer.' },
        { role: 'user', content: `${prompt}\n\nThe project files:\n${files.slice(0, 500).join('\n')}${files.length > 500 ? `\n(and ${files.length - 500} more)` : ''}` },
      ];
      const tools = [...toolList(access), { type: 'function', function: { name: 'finish', description: 'Give your final answer and end your work.', parameters: schema } }];

      async function ask() {
        for (let attempt = 0; ; attempt++) {
          let reply;
          try { reply = await request('POST', `${checkUrl(url, !!keyName)}/chat/completions`, { key, body: { model, messages, tools }, signal: stop, timeoutMs }); }
          catch (err) {
            signal?.throwIfAborted();
            throw new Error(stop.aborted ? `${name} did not finish within ${Math.round(timeoutMs / 60000)} minutes.` : `${name}: ${err.message}`);
          }
          const message = reply.value?.choices?.[0]?.message;
          if (reply.status === 200 && message) return message;
          if ((reply.status === 429 || reply.status >= 500) && attempt < 2 && reply.retryAfter <= 60) {
            await sleep(reply.retryAfter * 1000 || waitMs * (attempt + 1), undefined, { signal: stop });
            continue;
          }
          throw new Error(`${name}: ${(detail(reply.value) || `the service answered with error ${reply.status}`).slice(0, 500)}`);
        }
      }

      let reminders = 0;
      for (let step = 0; step < MAX_STEPS; step++) {
        const message = await ask();
        // Sent back unchanged: some services need their own extra fields again.
        messages.push(message);
        const calls = message.tool_calls ?? [];
        if (!calls.length) {
          const answer = findAnswer(String(message.content ?? ''), schema);
          if (answer) return answer;
          if (reminders++ >= 2) throw new Error(`${name} did not give an answer in the expected form. Its model may be too small for this work.`);
          messages.push({ role: 'user', content: 'Call the finish tool with your answer now, or keep working with the other tools.' });
        }
        for (const call of calls) {
          let args = null;
          try { args = typeof call.function.arguments === 'string' ? JSON.parse(call.function.arguments || '{}') : call.function.arguments; } catch { /* explained to the model below */ }
          let content;
          if (args === null || typeof args !== 'object') content = 'Error: the arguments are not valid JSON.';
          else if (call.function.name !== 'finish') content = await useTool(cwd, access, call.function.name, args);
          else if (matches(schema, args)) return args;
          else content = `Error: the answer does not match the required form: ${JSON.stringify(schema)}`;
          messages.push({ role: 'tool', tool_call_id: call.id, content });
          stop.throwIfAborted();
        }
      }
      throw new Error(`${name} did not finish within ${MAX_STEPS} steps.`);
    },
  };
}
