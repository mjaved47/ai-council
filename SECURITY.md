# Security

AI Council runs AI agents and your own build command on your computer. This page says what protects you, and what does not.

## Report a problem

Please do not open a public issue. On GitHub, open the **Security** tab of this repository and choose **Report a vulnerability**. Leave passwords, keys and private code out of the report.

## What AI Council does

- **Logins stay with the official programs.** It starts Claude Code, Codex CLI and Antigravity CLI, which use the login you gave them. It never reads, copies or stores those logins.
- **API keys are not saved.** If you add an API service, the key is read from an environment variable and sent only to the address you entered, always over an encrypted connection unless that is your own computer. Other agents and the build command do not get it.
- **Nothing is sent to the authors.** There is no telemetry. Your files go only to the agents you chose.
- **Agents work in a copy.** Your project changes only when you accept the result, and not if you edited the same files in the meantime. You can undo it.
- **The page is only for you.** It listens on `127.0.0.1`, needs the private link printed at startup, and refuses requests from other websites and host names.
- **Subscriptions do not switch to paid billing.** Variables such as `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` are removed before Claude, Codex or Gemini starts. Your build command still sees the ones that no agent in your list uses.

## What limits each agent

| Agent | Limit | Enforced by |
|---|---|---|
| Claude | Reads and edits files in the copy. No commands, no web. | Claude Code's tool and permission settings |
| Codex | Runs commands that can only reach the copy and system files. No web search or network. | The operating system's sandbox: `mxc` on Windows, Seatbelt on macOS, bubblewrap on Linux |
| Gemini | Reads and edits files in the copy. No commands, no web. | Antigravity's tool list and permission rules |
| Local models and API services | Read and edit files in the copy. No commands, no web. | AI Council itself, in `src/tools.js` |
| Another command-line program | **None.** It is started in the copy but has your permissions. | Only that program's own options |

Before Codex is used, AI Council tests its sandbox on your computer. If a file outside the copy can be read, or the sandbox does not start, Codex is not used.

Folders named `.agents`, `.agent`, `_agents`, `_agent` and `.gemini` are never copied or written back, because Antigravity runs commands it finds there.

The limits of Claude, Codex and Gemini were tested with the real programs on Windows 11 only. On macOS and Linux, the Codex test above still runs, but the Claude and Gemini limits have not been tried there.

## What you still have to watch

- **The build or test command has no sandbox.** It runs with your permissions and runs code an agent just wrote. Leave it empty for projects you do not trust.
- **Files the agents read go to their companies**, except with local models. AI Council warns about files that often hold passwords, but it cannot find every secret. Remove secrets first.
- **Projects can try to mislead agents.** Text in a file can contain instructions aimed at an AI. Read the changes before accepting them.
- **Agreement is not proof.** Several agents can miss the same mistake.
- **`data/` is private.** It holds copies of your projects, the agents' answers, your access key and your agent list. Git ignores it. Do not share or upload it.
- **Do not put AI Council on the internet** or forward its port.
