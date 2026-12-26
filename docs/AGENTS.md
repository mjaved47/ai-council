# Choose your agents

A council has two to eight agents, in any mix. Click **Add or remove agents** on the page. Your list is saved in `data/agents.json`, which Git ignores.

Agents from different companies are less likely to make the same mistake. If you only have one subscription, add the same agent twice with different models. That still helps, but less.

## Your subscription

Claude (Claude Code), Codex (Codex CLI) and Gemini (Antigravity CLI) use the login of their own program. You can choose a model for each.

## A model on this computer

[Ollama](https://ollama.com) and [LM Studio](https://lmstudio.ai) need no account, and your files stay on your computer.

1. Install the program, download a model that supports tools, and start it.
2. Choose Ollama or LM Studio under **Add an agent**, click **Show available models**, and pick one.

Give the model a context length of at least 32,000 tokens in its own settings. With less, it silently forgets the start of the task. Small models often fail at this work. If one does, the run says so and carries on without it, unless it is the agent doing the work.

## An API key

OpenRouter, OpenAI, Anthropic, Google Gemini, Mistral, DeepSeek, Groq and xAI are listed. Any other service with an OpenAI-compatible address works through **Another OpenAI-compatible service**.

- The service charges you for each run, and one run can send many requests. Set a spending limit there first.
- AI Council reads the key from an environment variable and saves only the variable's name. The page shows a command that stores the key without displaying it.

## Any other command-line agent

Choose **Another command-line program**. The program must:

1. run without asking questions,
2. work in the folder it is started in,
3. read the task from standard input, or from the file you write as `{prompt_file}` in its options,
4. print its answer as JSON. The task text describes the form. Other text around it is fine.

Fill in two sets of options: one for planning and reviewing, which should not allow changes, and one for doing the work.

**AI Council cannot limit such a program.** It runs with your permissions. Use its own options to restrict it.

## Support another agent directly

An agent is an object with a name and two functions:

```js
export function createMyAgent({ name = 'My agent', model } = {}) {
  return {
    name, simulated: false,
    // Throw a SetupError from setup.js, with the command that fixes it.
    async ready() {},
    // access is 'read' or 'write'. cwd is a copy of the project.
    // Return an object that matches schema, and stop when signal is aborted.
    async run({ prompt, cwd, access, schema, signal }) {},
  };
}
```

Save it in `src/`, then add it to `KINDS` and `CHOICES` in `src/roster.js`. Set its limits as `src/claude.js` does, and test that it cannot read or write outside `cwd`.
