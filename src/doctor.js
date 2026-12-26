// "npm run doctor": shows what is ready on this computer and what is missing.
import { SHELL } from './setup.js';
import { runProgram } from './program.js';

export const hasGit = () => runProgram('Git', 'git', ['--version'], { timeoutMs: 15000 }).then(r => r.code === 0, () => false);

/** Every agent with what stops it from being used, if anything. */
export function agentStatus(agents) {
  return Promise.all(Object.entries(agents).map(async ([id, a]) => {
    const problem = await a.ready?.().then(() => null, err => err) ?? null;
    return { id, name: a.name, color: a.color, simulated: a.simulated, unlimited: !!a.unlimited, entry: a.entry ?? null, problem: problem?.message ?? null, command: problem?.command ?? null, docs: problem?.docs ?? null };
  }));
}

export async function doctor(agentList, print = console.log) {
  print(`OK    Node.js ${process.versions.node}`);
  print(await hasGit() ? 'OK    Git' : 'TODO  Git is not installed. It is needed to show changes line by line: https://git-scm.com/downloads');
  const agents = await agentStatus(agentList);
  for (const a of agents) {
    print(a.problem ? `TODO  ${a.name}: ${a.problem}` : `OK    ${a.name}`);
    if (a.command) print(`      In ${SHELL}, run: ${a.command}`);
  }
  const ready = agents.filter(a => !a.problem).length;
  print(ready >= 2 ? `\nReady. Start with: npm start` : `\nConnect ${2 - ready} more to begin, or try it without subscriptions: npm run practice`);
  return ready >= 2;
}
