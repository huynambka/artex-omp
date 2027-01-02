# artex-omp

ARTEX-style goal engine for [omp](https://github.com/can1357/oh-my-pi): `/artex <prompt>` turns a prompt into a **task**. A goal decomposer splits the task's main goal into goals, a planner subagent adds intents for them, worker subagents execute those and record facts, and the planner proves each goal with the facts. A project can run several tasks at once; each keeps its exploration graph, results and transcripts in `.omp/artex/` until you delete it.

## Install

```bash
omp plugin link ./artex-omp                    # local development (symlink)
omp plugin install github:huynambka/artex-omp     # from GitHub
omp plugin install --scope project github:huynambka/artex-omp
```

Restart omp after installing. A project gets its `graph.sqlite` with its first `/artex <prompt>`; until then ARTEX creates and opens no database there.

## Commands

| Command | Effect |
|---|---|
| `/artex <prompt>` | Create a task and run it, alongside any other. The main agent is told the task, checks that ARTEX started and confirms in a sentence or two |
| `/artex history` | Every task of the project, running, paused and finished, with its results: search, open one, or delete it. A native sheet in Tern, a menu elsewhere |
| `/artex [#n] show` | Fullscreen view of one task, see below. `/artex #n` is short for it |
| `/artex [#n] --add <goal>` | Add a goal. A task that was stopped, achieved or blocked continues with it |
| `/artex [#n] --remove <goal number>` | Remove a goal (not the last one). When every goal left is met, the task is achieved |
| `/artex --remove-task [n]` | Stop a task and delete it with its graph, results and transcripts, after a confirmation |
| `/artex [#n] hint <text>` | Add a user hint; the planner takes it into account next round |
| `/artex [#n] stop` / `/artex [#n] resume` | Stop all agents of a task (graph kept) / continue |
| `/artex [#n] web` | Print the URL of the live web view |
| `/artex config` | Set worker concurrency, planner heartbeat, and the planner/worker model and effort; see below |

`#n` is the task's number. Without it a command takes the only task, or the only one it fits (`stop` the running one, `resume` the paused one); otherwise it lists the tasks and asks for a number.

**`show`** has three tabs (`Tab` or `1`/`2`/`3`), drawn natively in Tern and as text rows in other terminals:

- **Goals**: the main goal, the verdict, and each goal with its result and the facts that prove it. `a` adds a goal, `x` removes the selected one.
- **Agents**: running agents first, then finished ones, newest first. The planner is one agent whose transcript joins the goal decomposition and all its rounds (as in ARTEX), each headed by its time and what woke it. The selected agent's live transcript is on the right.
- **Graph**: the exploration graph, laid out left to right like the web view. In Tern scroll it with the mouse or trackpad and hover a node for its full text; elsewhere use arrows/`hjkl`, `H`/`L` and PgUp/PgDn by page, `g` back to the top-left.

**The web view** shows the same and is read-only: a searchable task list, and per task its goals with results and evidence, the graph, and the agents with their transcripts. The server starts with a task, on `resume` or with `/artex web`, on a random localhost port with a token in the URL, and stops when the last task is deleted or omp exits.

Typing `/artex ` suggests subcommands; `#` suggests the tasks, and `/artex config …` each next word, including effort levels and the session's models (`provider/id`, matched anywhere).

## Config

`/artex config` opens a sheet like omp's `/models` in Tern: settings on the left, their values in the middle (models by provider, with context window and price), details on the right. Type to search, `Tab` for the next setting, `Enter` to use a value. Other terminals show a menu. Every pick is saved at once and `Esc` only closes. Efforts list only the levels the chosen model supports. omp's own `/model` and `/effort` are not changed. The same settings can be set directly:

```text
/artex config show
/artex config workers 3                                 # 1-8 workers at once in each task (default 2)
/artex config heartbeat 10m                             # planner heartbeat, 60s-24h (default 10m, as in ARTEX)
/artex config planner model anthropic/claude-opus-5-5   # any model omp resolves; stored as provider/id
/artex config worker effort low                         # off | minimal | low | medium | high | xhigh | max
/artex config worker model default                      # back to the session's model
```

Settings live in `.omp/artex/config.json` in the project. A change applies to the next agent that starts (the worker count whenever a worker slot frees up); running agents keep theirs. With no model set, an agent uses the model of its custom `.omp/agents` file if it names one, otherwise the session's current model.

## How a task runs

Like ARTEX, the engine is event-driven and the planner works alongside the workers. Each task has its own engine, planner and workers:

- Before the first round, the goal decomposer (on the planner's model and effort) splits the main goal into goals: one for each independent final result, often just one. If it submits none, it is asked once more; then the task stops, and `resume` tries again.
- The planner runs when the task starts or resumes, when workers finish (bursts within 800 ms become one round), when you add a hint or add or remove a goal, and on a heartbeat when nothing else woke it for the configured time. It never runs twice at once.
- Pending intents go to free worker slots as soon as they exist, also while the planner is still planning.
- A planner round adds at most 3 intents; `artex_graph_submit` refuses a fourth. Further directions come in later rounds.
- Every intent serves one open goal; the planner names it with `goal_id` when several are open.
- Workers do not read the graph as a whole (as in ARTEX). Their assignment carries the context instead: the main goal and the goal the intent serves, the user's hints, the nodes the planner linked to the intent with `derived_from` (up to 16), and the facts of its lineage (earlier runs of the intent, the intents it derives from and what they yielded; up to 12, shortened to 300 characters, the rest counted). With no lineage, the 5 latest facts. A worker looks up more only by id: `artex_node_detail`, `artex_worker_trace`, `artex_worker_search`.
- A task belongs to the omp process that started or resumed it; that process renews a lease every second. Another omp opened in the same project leaves a task whose owner is alive alone: it can show and hint it, but not stop, resume, change or delete it. The task becomes `interrupted` only when its owner exits or stops renewing for 30 s, seen at the next omp start.
- When the last open goal is met, the task is achieved and running workers are stopped. When a round ends with nothing pending, nothing running and a goal still open, the task is blocked. After 60 planner rounds the task stops (`/artex resume` continues).
- Meeting a goal must cite `evidence_ids`: facts of the task, at least one an observed worker fact (not an engine note or a `Confidence: inferred` fact), as ARTEX's `prove_goal` requires evidence.
- An intent with the same wording (ignoring case, spacing and trailing punctuation) as a pending or running one is refused, as ARTEX's `add_intent` does. Unlike ARTEX, numbers count: "chapter 1" and "chapter 2" are different intents.
- Cold blocks: before each planner round, settled intents and facts that no live intent depends on, and that have stayed so for 6 rounds, are folded into blocks of 2-32 (ARTEX's cold digests). The overview shows one summary line per block instead of their members; a member returns when a new intent derives from it. ARTEX writes block summaries with a model call; here they are built from the members (counts by status and the first intents), so folding costs no tokens.

Graph reading tools: `artex_graph_overview`, `artex_graph_query` (newest first, 20 per page, filter by kind/status/`q`, next page with `before`), `artex_node_detail` (one node in full with its lineage, as ARTEX's `node_detail`/`get_intent_context`), `artex_graph_expand` (a cold block's members, as `expand_digest`).

Who may use which tool, after ARTEX's `PlannerTools` / `WorkerTools` / `MainAgentTools`. Each session only sees its own tools, and every call is checked again:

| Tool | Main session | Planner | Worker | Goal decomposer |
|---|---|---|---|---|
| `artex_graph_overview`, `artex_graph_query`, `artex_graph_digest`, `artex_graph_expand`, `artex_worker_output` | ✓ | ✓ | | |
| `artex_node_detail`, `artex_worker_trace`, `artex_worker_search` | ✓ | ✓ | ✓ | |
| `artex_graph_submit` | | intent, digest | fact | |
| `artex_goals_set` | | | | ✓ |
| `artex_goal_prove`, `artex_task_block` | | ✓ | | |
| `artex_intent_finish`, `artex_ask_operator` | | | ✓ | |
| `artex_work_kill`, `artex_work_steer` | ✓ | ✓ | | |
| `artex_operator_answer`, `artex_add_hint` | ✓ | | | |

A subagent only reaches the task it was launched for. The main session names a task with `task: <number>` where a tool takes no id.

Other subagents (omp task helpers, subagents a worker starts) get no ARTEX tool. One deviation from ARTEX: its main agent can only steer work; here the main session can also kill it.

Tools for following and steering workers:

| Tool | Does |
|---|---|
| `artex_worker_output` | An intent's final worker output (its latest message while it runs) and the facts it wrote |
| `artex_worker_trace` | The worker's steps: summaries, steps matching `q`, or the full content of up to 5 `step_ids` |
| `artex_worker_search` | Keyword search over every worker's trace in the task |
| `artex_work_kill` | Stop a running intent or cancel a pending one; it becomes `stopped` with a fact saying who and why |
| `artex_work_steer` | Send a correction into a running worker; it reads it before its next action, without losing progress |

**Asking the operator** (ARTEX `ask_operator`): a worker that needs something only you can give (a code, credentials, a decision, a command to run on your machine) calls `artex_ask_operator`. The call waits while the worker keeps its progress. The engine wakes the main agent with the question (a turn starts when the session is idle, otherwise after the current one); the main agent asks you with omp's `ask` form, then coordinates: `artex_operator_answer` passes your reply to the worker, and it can also steer or kill that worker or relay your decision to the planner with `artex_add_hint`. The status line shows `· 1 question for you` while one waits. A question with no answer after 30 minutes ends the wait; the worker records the blocker and finishes as failed. The planner leaves waiting workers alone.

| Main-session tool | Does |
|---|---|
| `artex_operator_answer` | Pass the user's reply to the waiting worker |
| `artex_add_hint` | Relay a user decision to the planner as a hint (marked as relayed by the main agent); it wakes the planner |

Steering goes through omp's agent messaging (the same delivery as writing to `agent://<id>`), so the worker sees it as a message from `ArtexPlanner` or `ArtexUser`. Ask the main agent, for example "kill the ARTEX worker that is stuck on X" or "tell the running worker to skip the tests".

## Prompts

The planner, worker and goal decomposer prompts ship in `prompts/`. To customize one, copy it to your project's `.omp/agents/artex-planner.md`, `artex-worker.md` or `artex-goals.md` (or `~/.omp/agent/agents/` for every project) and edit it; a custom file with the same `name` replaces the bundled prompt.

A custom planner prompt written for 0.3 must be updated: `artex_goal_resolve` is gone. Use `artex_goal_prove` to mark a goal met and `artex_task_block` to close the task as blocked.

## Upgrading from 0.3

`/artex drop` is now `/artex --remove-task`. The goal of an existing project becomes task #1, with its graph and transcripts. The database is upgraded in place, and 0.3 cannot use it again once it holds several tasks.

## Develop

```bash
BUN_BE_BUN=1 omp run build:web   # rebuild web/dist
BUN_BE_BUN=1 omp run test
```

Workers run as omp subagents without an approval prompt (subagents use `tools.approvalMode: yolo`); per-tool `deny` policies still apply. The extension uses omp exports that are not part of the documented extension API (`runSubprocess`, `discoverAgents`, `AgentRegistry` and `AgentSession.deliverIrcMessage` for steering), verified against omp 19.6.1.
