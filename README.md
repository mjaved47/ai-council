<p align="center"><img src="docs/banner.png" alt="AI Council: Claude, Codex and Gemini each propose and critique, Claude plans and builds, then Codex, Gemini and your tests check the result." width="100%"></p>

<h1 align="center">AI Council</h1>

<p align="center">Your AI agents plan the task together. One builds it. The others check it.<br>Use Claude, Codex, Gemini, local models, API services, or any mix of them.</p>

One AI can be confidently wrong. AI Council makes several of them question the plan before any code is written, then has the ones that did not write the code check it against the real files and your real tests.

- **Nothing changes without you.** Agents work in a copy. You approve the plan, then accept or reject the result. You can undo it.
- **Problems are double-checked.** When one reviewer reports a mistake, the others confirm or dispute it. Confirmed mistakes go back to be fixed, up to two times.
- **It tells you what was not checked.** No tests, or a reviewer that ran out of usage? The result says so.
- **You choose the council.** Two to eight agents: subscriptions you already have, free models on your own computer, API services, or any other command-line agent.
- **Nothing to install with npm.** It is plain Node.js without dependencies.

## See it work

![A practice run: three proposals, a plan to approve, a mistake found by review, a fix, and the final result](docs/demo.gif)

This is practice mode, with prepared answers. You can run it without any subscription. A run with the real agents looks like this:

![A finished run with the real Claude, Codex and Gemini](docs/run.png)

## Get started

You need [Node.js 22 or newer](https://nodejs.org) and [Git](https://git-scm.com/downloads).

```
git clone https://github.com/mjaved47/ai-council.git
cd ai-council
npm run practice
```

Your browser opens and you can try the whole workflow.

### Use your real agents

The list starts with these three. Remove the ones you do not have and add others with **Add or remove agents**. You need at least two in total.

| Agent | Program | Account |
|---|---|---|
| Claude | [Claude Code](https://code.claude.com/docs/en/setup) | Paid Claude plan |
| Codex | [Codex CLI](https://learn.chatgpt.com/docs/codex/cli) | ChatGPT plan that includes Codex |
| Gemini | [Antigravity CLI](https://antigravity.google/docs/cli) | Google account with Antigravity access |

1. Run `npm start`. On Windows you can double-click `start.bat` instead.
2. For each agent that is not connected, click **Set up**. The page shows the official install or sign-in command for your system.
3. Run that command yourself, then click **Check again**.

`npm run doctor` shows the same list in the terminal.

![The page where you add and remove agents](docs/agents.png)

| You have | You can add |
|---|---|
| One subscription | The same agent twice, with different models |
| No subscription | Models on your own computer with Ollama or LM Studio |
| An API key | OpenRouter, OpenAI, Anthropic, Google, Mistral, DeepSeek, Groq, xAI, or any OpenAI-compatible address |
| Another command-line agent | Any program that takes a task and prints an answer |

[How to choose and add agents](docs/AGENTS.md)

### Your first task

1. Choose a small project and describe one specific change.
2. Enter a build or test command if you have one, such as `npm test`, `pio run` or `cargo test`. It catches mistakes the agents can miss.
3. Click **Start**, read the plan, edit it if you like, and approve it.
4. Read the changes, then accept or reject them.

## How it works

```mermaid
flowchart LR
  A[Each agent proposes] --> B[They critique each other,<br>without knowing who wrote what]
  B --> C[One writes the plan]
  C --> D{You approve}
  D --> E[One agent works in a copy]
  E --> F[Your tests run and<br>the others review]
  F -- confirmed problem --> E
  F --> G{You accept or reject}
```

**Quick** mode skips the planning: one agent works and one checks.

## Good to know

- **Usage.** Runs count toward your plan limits, or cost money with an API key. A full run makes about three calls for each agent plus one, so 10 with three agents. Double-checking and fixing add more. Quick mode makes at least 2.
- **What has been tried.** Claude, Codex and Gemini were tested with real runs. The API connection was tested with a stand-in service, not yet with a real local model or paid service.
- **Systems.** Everything was tried on Windows 11. macOS and Linux are supported in the code and have automated tests, but nobody has confirmed a real run there yet. Codex needs an up-to-date Windows 11, or `bubblewrap` on Linux.
- **What is copied.** Folders such as `.git`, `node_modules`, `build` and `.pio` are left out. The limit is 20,000 files or 500 MB.
- **Old runs** stay in `data/runs` until you delete them. Deleting one also removes its undo.

## Privacy and security

AI Council has no telemetry and never sees your account passwords. The project files the agents read are sent to the companies behind them, so remove secrets first. With local models they stay on your computer. Your build command runs with your own permissions. Read [SECURITY.md](SECURITY.md) before using it on anything important.

## Settings

| Environment variable | Purpose |
|---|---|
| `PORT` | Port number, normally 4317 |
| `AI_COUNCIL_DATA` | Folder for runs, normally `data` |
| `AI_COUNCIL_CLAUDE`, `AI_COUNCIL_CODEX`, `AI_COUNCIL_AGY` | Full path of a program that is not found automatically |

## Contribute

Reports from macOS and Linux are especially useful. Run `npm test` before opening a pull request. The tests use stand-in agents, so they cost nothing.

| File | Purpose |
|---|---|
| `server.js` | Local web server |
| `src/engine.js` | The workflow |
| `src/roster.js` | Your list of agents, and every kind that can be added |
| `src/claude.js`, `src/codex.js`, `src/gemini.js` | Start each subscription program and set its limits |
| `src/api.js`, `src/tools.js` | Local models and API services, and the file tools they get |
| `src/command.js` | Any other command-line program |
| `src/agents.js` | The simulated agents |
| `src/setup.js`, `src/doctor.js` | Find the programs and explain what is missing |
| `src/access.js` | The private link |
| `src/roles.js` | Instructions for each role and the answer format |
| `src/workspace.js`, `src/checks.js` | Copying, comparing, undoing, and the build command |
| `public/` | The web page |

## Terms

AI Council is an independent project. It is not made or endorsed by Anthropic, OpenAI, Google or any other company named here, and their names belong to them. Each person uses their own account, and each company's terms apply to it. Do not share a login or offer AI Council as a service using yours. Automated use of a personal plan can be limited, and those terms can change, so check them yourself:
[Anthropic](https://code.claude.com/docs/en/legal-and-compliance), [OpenAI](https://openai.com/policies), [Google Antigravity](https://antigravity.google/terms).

[MIT licence](LICENSE)
