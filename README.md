# artex-omp

ARTEX-style goal engine for [omp](https://github.com/can1357/oh-my-pi): `/artex <prompt>` turns a prompt into a goal, a planner subagent splits it into intents, worker subagents execute them and record facts, and everything lands in an exploration graph stored per project in `.omp/artex/graph.sqlite`.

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
| `/artex <prompt>` | Create a goal and run it (one goal at a time). The main agent is told the goal, checks that ARTEX started and confirms in a sentence or two |
| `/artex web` | Print the URL of the live web view. The server runs only while a goal exists (started with the goal, on `resume` or `/artex web`; stopped by `drop`), on a random localhost port with a token in the URL: exploration graph, and an Agents page (running agents on top, the planner as one agent with all its rounds, each worker with its intent and transcript) |
| `/artex show` | Fullscreen view with two tabs (`Tab` or `1`/`2`), drawn natively in Tern (click an agent to select it, hover a graph node for its full text) and as text rows in other terminals. **Agents**: running agents first, then finished ones, newest first; the planner is one agent whose transcript joins all its rounds (as in ARTEX), each round headed by its time and what woke it; the selected agent's live transcript on the right. **Graph**: the exploration graph, laid out left to right like the web view; in Tern scroll it with the mouse or trackpad, elsewhere (box characters) with arrows/`hjkl`, `H`/`L` and PgUp/PgDn by page, `g` back to the top-left |
| `/artex config` | Set worker concurrency, planner heartbeat, and the planner/worker model and effort; see below |
| `/artex hint <text>` | Add a user hint; the planner takes it into account next round |
| `/artex stop` / `/artex resume` | Stop all agents (graph kept) / continue |
| `/artex drop` | Stop and delete the goal and its graph |

Typing `/artex ` suggests subcommands; `/artex config …` suggests each next word, including effort levels and the session's models (`provider/id`, matched anywhere).

## Config

`/artex config` opens a sheet like omp's `/models` in Tern: settings on the left, their values in the middle (models by provider, with context window and price), details on the right. Type to search, `Tab` for the next setting, `Enter` to use a value. Other terminals show a menu. Every pick is saved at once and `Esc` only closes. Efforts list only the levels the chosen model supports. omp's own `/model` and `/effort` are not changed. The same settings can be set directly:

```text
/artex config show
/artex config workers 3                                 # 1-8 workers at once (default 2)
/artex config heartbeat 10m                             # planner heartbeat, 60s-24h (default 10m, as in ARTEX)
/artex config planner model anthropic/claude-opus-5-5   # any model omp resolves; stored as provider/id
/artex config worker effort low                         # off | minimal | low | medium | high | xhigh | max
/artex config worker model default                      # back to the session's model
```

Settings live in `.omp/artex/config.json` in the project. A change applies to the next agent that starts (the worker count whenever a worker slot frees up); running agents keep theirs. With no model set, an agent uses the model of its custom `.omp/agents` file if it names one, otherwise the session's current model.

## How a goal runs

Like ARTEX, the engine is event-driven and the planner works alongside the workers:

- The planner runs when the goal starts or resumes, when workers finish (bursts within 800 ms become one round), when you add a hint, and on a heartbeat when nothing else woke it for the configured time. It never runs twice at once.
- Pending intents go to free worker slots as soon as they exist, also while the planner is still planning.
- A planner round adds at most 3 intents; `artex_graph_submit` refuses a fourth. Further directions come in later rounds.
- Workers do not read the graph as a whole (as in ARTEX). Their assignment carries the context instead: the user's hints, the nodes the planner linked to the intent with `derived_from` (up to 16), and the facts of its lineage (earlier runs of the intent, the intents it derives from and what they yielded; up to 12, shortened to 300 characters, the rest counted). With no lineage, the 5 latest facts. A worker looks up more only by id: `artex_node_detail`, `artex_worker_trace`, `artex_worker_search`.
- The goal belongs to the omp process that started or resumed it; that process renews a lease every second. Another omp opened in the same project leaves a goal whose owner is alive alone and refuses `stop`/`resume`/`drop` for it. The goal becomes `interrupted` only when its owner exits or stops renewing for 30 s, seen at the next omp start.
- When the planner resolves the goal, running workers are stopped. When a round ends with nothing pending, nothing running and no verdict, the goal is blocked. After 60 planner rounds the goal stops (`/artex resume` continues).
- `achieved` must cite `evidence_ids`: facts of the goal, at least one an observed worker fact (not an engine note or a `Confidence: inferred` fact), as ARTEX's `prove_goal` requires evidence.
- An intent with the same wording (ignoring case, spacing and trailing punctuation) as a pending or running one is refused, as ARTEX's `add_intent` does. Unlike ARTEX, numbers count: "chapter 1" and "chapter 2" are different intents.
- Cold blocks: before each planner round, settled intents and facts that no live intent depends on, and that have stayed so for 6 rounds, are folded into blocks of 2-32 (ARTEX's cold digests). The overview shows one summary line per block instead of their members; a member returns when a new intent derives from it. ARTEX writes block summaries with a model call; here they are built from the members (counts by status and the first intents), so folding costs no tokens.

Graph reading tools: `artex_graph_overview`, `artex_graph_query` (newest first, 20 per page, filter by kind/status/`q`, next page with `before`), `artex_node_detail` (one node in full with its lineage, as ARTEX's `node_detail`/`get_intent_context`), `artex_graph_expand` (a cold block's members, as `expand_digest`).

Who may use which tool, after ARTEX's `PlannerTools` / `WorkerTools` / `MainAgentTools`. Each session only sees its own tools, and every call is checked again:

| Tool | Main session | Planner | Worker |
|---|---|---|---|
| `artex_graph_overview`, `artex_graph_query`, `artex_graph_digest`, `artex_graph_expand`, `artex_worker_output` | ✓ | ✓ | |
| `artex_node_detail`, `artex_worker_trace`, `artex_worker_search` | ✓ | ✓ | ✓ |
| `artex_graph_submit` | | intent, digest | fact |
| `artex_goal_resolve` | | ✓ | |
| `artex_intent_finish`, `artex_ask_operator` | | | ✓ |
| `artex_work_kill`, `artex_work_steer` | ✓ | ✓ | |
| `artex_operator_answer`, `artex_add_hint` | ✓ | | |

Other subagents (omp task helpers, subagents a worker starts) get no ARTEX tool. One deviation from ARTEX: its main agent can only steer work; here the main session can also kill it.

Tools for following and steering workers:

| Tool | Does |
|---|---|
| `artex_worker_output` | An intent's final worker output (its latest message while it runs) and the facts it wrote |
| `artex_worker_trace` | The worker's steps: summaries, steps matching `q`, or the full content of up to 5 `step_ids` |
| `artex_worker_search` | Keyword search over every worker's trace in the goal |
| `artex_work_kill` | Stop a running intent or cancel a pending one; it becomes `stopped` with a fact saying who and why |
| `artex_work_steer` | Send a correction into a running worker; it reads it before its next action, without losing progress |

**Asking the operator** (ARTEX `ask_operator`): a worker that needs something only you can give (a code, credentials, a decision, a command to run on your machine) calls `artex_ask_operator`. The call waits while the worker keeps its progress. The engine wakes the main agent with the question (a turn starts when the session is idle, otherwise after the current one); the main agent asks you with omp's `ask` form, then coordinates: `artex_operator_answer` passes your reply to the worker, and it can also steer or kill that worker or relay your decision to the planner with `artex_add_hint`. The status line shows `· 1 question for you` while one waits. A question with no answer after 30 minutes ends the wait; the worker records the blocker and finishes as failed. The planner leaves waiting workers alone.

| Main-session tool | Does |
|---|---|
| `artex_operator_answer` | Pass the user's reply to the waiting worker |
| `artex_add_hint` | Relay a user decision to the planner as a hint (marked as relayed by the main agent); it wakes the planner |

Steering goes through omp's agent messaging (the same delivery as writing to `agent://<id>`), so the worker sees it as a message from `ArtexPlanner` or `ArtexUser`. Ask the main agent, for example "kill the ARTEX worker that is stuck on X" or "tell the running worker to skip the tests".

## Prompts

The planner and worker prompts ship in `prompts/`. To customize one, copy it to your project's `.omp/agents/artex-planner.md` or `.omp/agents/artex-worker.md` (or `~/.omp/agent/agents/` for every project) and edit it; a custom file with the same `name` replaces the bundled prompt.

## Develop

```bash
BUN_BE_BUN=1 omp run build:web   # rebuild web/dist
BUN_BE_BUN=1 omp run test
```

Workers run as omp subagents without an approval prompt (subagents use `tools.approvalMode: yolo`); per-tool `deny` policies still apply. The extension uses omp exports that are not part of the documented extension API (`runSubprocess`, `discoverAgents`, `AgentRegistry` and `AgentSession.deliverIrcMessage` for steering), verified against omp 19.6.1.
