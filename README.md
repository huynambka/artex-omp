# artex-omp

ARTEX-style goal engine for [omp](https://github.com/can1357/oh-my-pi): `/artex <prompt>` turns a prompt into a goal, a planner subagent splits it into intents, worker subagents execute them and record facts, and everything lands in an exploration graph stored per project in `.omp/artex/graph.sqlite`.

## Install

```bash
omp plugin link ./artex-omp                    # local development (symlink)
omp plugin install github:huynambka/artex-omp     # from GitHub
omp plugin install --scope project github:huynambka/artex-omp
```

Restart omp after installing.

## Commands

| Command | Effect |
|---|---|
| `/artex <prompt>` | Create a goal and run it (one goal at a time) |
| `/artex web` | Print the URL of the live web view. The server runs only while a goal exists (started with the goal, on `resume` or `/artex web`; stopped by `drop`), on a random localhost port with a token in the URL: exploration graph, and an Agents page with each subagent's transcript |
| `/artex show` | Fullscreen TUI with two tabs (`Tab` or `1`/`2`). **Agents**: ARTEX subagents top-left (state, duration, task), the selected agent's live transcript on the right. **Graph**: the exploration graph drawn with box characters, laid out left to right like the web view; scroll with arrows/`hjkl`, `H`/`L` and PgUp/PgDn by page, `g` back to the top-left |
| `/artex config` | Pick worker concurrency and the planner/worker model and effort (TUI picker); see below |
| `/artex hint <text>` | Add a user hint; the planner takes it into account next round |
| `/artex stop` / `/artex resume` | Stop all agents (graph kept) / continue |
| `/artex drop` | Stop and delete the goal and its graph |

Typing `/artex ` suggests subcommands; `/artex config …` suggests each next word, including effort levels and the session's models (`provider/id`, matched anywhere).

## Config

`/artex config` opens a menu in the TUI; the model and effort entries open ARTEX's own pickers, laid out like omp's `/model` (providers, search, context window, price, reasoning) and `/effort` (only the levels the chosen model supports). omp's own `/model` and `/effort` are not changed. The same settings can be set directly:

```text
/artex config show
/artex config workers 3                                 # 1-8 workers at once (default 2)
/artex config planner model anthropic/claude-opus-5-5   # any model omp resolves; stored as provider/id
/artex config worker effort low                         # off | minimal | low | medium | high | xhigh | max
/artex config worker model default                      # back to the session's model
```

Settings live in `.omp/artex/config.json` in the project. A change applies to the next agent that starts (the worker count to the next round); running agents keep theirs. With no model set, an agent uses the model of its custom `.omp/agents` file if it names one, otherwise the session's current model.

## Prompts

The planner and worker prompts ship in `prompts/`. To customize one, copy it to your project's `.omp/agents/artex-planner.md` or `.omp/agents/artex-worker.md` (or `~/.omp/agent/agents/` for every project) and edit it; a custom file with the same `name` replaces the bundled prompt.

## Develop

```bash
BUN_BE_BUN=1 omp run build:web   # rebuild web/dist
BUN_BE_BUN=1 omp run test
```

Workers run as omp subagents without an approval prompt (subagents use `tools.approvalMode: yolo`); per-tool `deny` policies still apply. The extension uses omp exports that are not part of the documented extension API (`runSubprocess`, `discoverAgents`), verified against omp 19.6.1.
