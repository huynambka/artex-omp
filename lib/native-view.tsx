/** @jsxImportSource @oh-my-pi/pi-tui */
// /artex show in Tern: the same two tabs as view.ts, described as nodes the terminal draws itself.
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { computed, type JSXNode, type KeyEvent, nativeFeature, nativeSupports, type ScrollRequest, signal } from "@oh-my-pi/pi-tui";
import { installNativeStylesheet } from "@oh-my-pi/pi-tui/native/stylesheets";
import { type AgentRow, agentRows, agentState, agentTask, busyMs } from "./agent-state";
import type { Engine } from "./engine";
import { NATIVE_CSS, nativeGraph } from "./native-graph";
import type { GraphStore, Snapshot } from "./store";
import { agentTranscript, type TranscriptItem, TranscriptReader } from "./transcript";
import { argSummary, buildSteps, capItems, type Step } from "./transcript-model";

/** Whether the terminal draws this view itself (Tern with `el` nodes and program stylesheets). */
export function nativeShowSupported(): boolean {
	return nativeSupports("el") && nativeFeature("styles");
}

const ROLE: Record<AgentRow["role"], string> = { planner: "Planner", worker: "Worker" };
const TOOL_STATUS = { running: "running", completed: "done", failed: "error" } as const;
/** Click actions of our own: Tern turns `select`/`activate` into other events. */
const PICK = "ax-pick";
const FOLLOW = "ax-follow";

function StepNode(props: { step: Step; id: string }): JSXNode {
	const { step, id } = props;
	switch (step.kind) {
		case "message":
			return <md key={id} text={step.text} />;
		case "thinking":
			return (
				<section key={id} head="Thinking" collapsible collapsed>
					<md text={step.text} />
				</section>
			);
		case "incoming":
			return (
				<card key={id} head={`Message from ${step.from}`}>
					<md text={step.text} />
				</card>
			);
		case "round":
			return (
				<section key={id} head={`Round ${step.round} · ${new Date(step.startedAt).toLocaleTimeString()}`}>
					{step.woken ? <text spans={[{ t: `Woken by: ${step.woken}`, s: "muted" }]} wrap="word" /> : null}
				</section>
			);
		case "tool":
			return (
				<tool key={id} name={step.name} title={step.name} target={argSummary(step.input)} status={TOOL_STATUS[step.status]} collapsible collapsed preview="none">
					{step.output ? <ansi text={step.output} preview={{ lines: 40 }} /> : null}
				</tool>
			);
	}
}

function Graph(props: { snapshot: Snapshot }): JSXNode {
	const graph = nativeGraph(props.snapshot);
	installNativeStylesheet("artex-graph", graph.css);
	return (
		<el key="graph" class="ax-scroll">
			<el key="canvas" class="ax-canvas">
				{graph.edges.map(e => (
					<el key={e.key} class={`ax-edge ax-${e.kind}${e.live ? " live" : ""}`}>
						{e.parts.map(part => (
							<el key={part} class={part} />
						))}
					</el>
				))}
				{graph.nodes.map(({ node, place }) => {
					const status = node.kind === "goal" ? props.snapshot.goal.status : node.status;
					return (
						<el key={node.id} class={`ax-node ${place} ax-${node.kind}-k ${status ?? ""}`} hovercard={{ k: "md", p: { text: node.content } }}>
							<el key="head" class="ax-row">
								<el key="kind" tag="span" class="ax-kind" text={node.kind} />
								<el key="id" tag="span" class="ax-id" text={`#${node.id.slice(0, 8)}`} />
							</el>
							<el key="text" class="ax-text" text={node.content} />
							<el key="foot" class="ax-foot" text={status ?? node.author} />
						</el>
					);
				})}
			</el>
		</el>
	);
}

/** Set `target` only when the value changed, so an idle view sends nothing to the terminal. */
function changed<T>(initial: T) {
	const target = signal(initial);
	let last = JSON.stringify(initial);
	return {
		get: target,
		set(next: T) {
			const text = JSON.stringify(next);
			if (text === last) return;
			last = text;
			target.set(next);
		},
	};
}

export async function showNative(ctx: ExtensionContext, store: GraphStore, engine: Engine): Promise<void> {
	installNativeStylesheet("artex", NATIVE_CSS);
	const reader = new TranscriptReader();
	const tab = signal("agents");
	/** Selected row key; undefined is the top row (running agents come first). */
	const selected = signal<string | undefined>(undefined);
	const follow = signal(true);
	const scroll = signal<ScrollRequest | undefined>(undefined);
	const state = changed({ snapshot: store.snapshot(), live: engine.agents() });
	const items = changed<TranscriptItem[]>([]);

	const rows = computed(() => {
		const { snapshot, live } = state.get();
		return snapshot ? agentRows(snapshot.runs, snapshot.nodes.filter(n => n.kind === "intent"), live) : [];
	});
	const current = computed(() => rows().find(r => r.key === selected()) ?? rows()[0]);
	const steps = computed(() => buildSteps(items.get()));

	const refresh = () => {
		const snapshot = store.snapshot();
		state.set({ snapshot, live: engine.agents() });
		const row = current();
		items.set(snapshot && row ? capItems(agentTranscript(ctx.cwd, snapshot.goal.id, row.key, row.runs, reader)) : []);
	};
	const pick = (key: string | undefined) => {
		if (key === undefined) return;
		selected.set(key);
		follow.set(true);
		refresh();
	};
	const step = (by: number) => {
		const all = rows();
		const at = all.findIndex(r => r.key === current()?.key);
		pick(all[Math.max(0, Math.min(all.length - 1, at + by))]?.key);
	};
	const scrollBy = (by: ScrollRequest["by"]) => {
		follow.set(by === "end");
		scroll.set({ by, n: (scroll()?.n ?? 0) + 1 });
	};

	const agentsTab = (): JSXNode => {
		const all = rows();
		const running = all.filter(r => agentState(r) === "running").length;
		const now = Date.now();
		return (
			<el key="agents" class="ax-body">
				<el key="list" class="ax-agents">
					{all.length === 0 ? <el key="none" class="ax-group" text="No agents have run yet." /> : null}
					{all.map((row, i) => {
						const status = agentState(row);
						const busy = busyMs(row, now);
						const heading = i === 0 && running > 0 ? `Running · ${running}` : i === running ? `Finished · ${all.length - running}` : undefined;
						return [
							heading ? <el key={`h-${heading.split(" ")[0]}`} class="ax-group" text={heading} /> : null,
							<el
								key={row.key}
								class={() => `ax-agent ${status}${current()?.key === row.key ? " sel" : ""}`}
								actions={{ click: PICK }}
								onAction={() => pick(row.key)}
							>
								<el key="top" class="ax-row">
									<el key="dot" tag="span" class="ax-dot" />
									<el key="role" tag="span" class="ax-name" text={ROLE[row.role]} />
									<elapsed key="busy" age={busy} stopped={status === "running" ? undefined : busy} format="short" />
								</el>
								<el key="sub" class="ax-sub" text={row.live?.lastLine ?? agentTask(row)} />
							</el>,
						];
					})}
				</el>
				<el key="main" class="ax-main">
					{() => {
						const row = current();
						if (!row) return null;
						const { steps: list, assignment } = steps();
						const status = agentState(row);
						return [
							<el key="head" class="ax-bar">
								<el key="name" tag="span" class="ax-goal" text={row.role === "planner" ? `Planner · ${row.runs.length} rounds` : (row.run.agent_id ?? "Worker")} />
								<badge key="status" text={status} tone={status === "running" ? "accent" : status === "failed" ? "error" : status === "done" ? "success" : "warning"} />
								<button key="follow" text="Follow" size="sm" on={follow} actions={{ click: FOLLOW }} onAction={() => (follow() ? follow.set(false) : scrollBy("end"))} />
							</el>,
							row.intent ? <text key="intent" text={row.intent.content} wrap="word" /> : null,
							assignment ? (
								<section key="assignment" head="Assignment" collapsible collapsed>
									<md text={assignment} />
								</section>
							) : null,
							list.map((s, i) => <StepNode id={`s${i}`} step={s} />),
							list.length === 0 ? <text key="empty" spans={[{ t: "No transcript yet.", s: "muted" }]} /> : null,
							<el key="end" reveal={() => (follow() ? { at: "end", n: items.get().length } : undefined)} scroll={scroll} />,
						];
					}}
				</el>
			</el>
		);
	};

	const onKey = (key: KeyEvent, done: () => void): boolean => {
		if (key.kind === "release") return false;
		switch (key.id) {
			case "escape":
			case "q":
			case "ctrl+c":
				done();
				return true;
			case "tab":
				tab.set(tab() === "agents" ? "graph" : "agents");
				return true;
			case "1":
			case "2":
				tab.set(key.id === "1" ? "agents" : "graph");
				return true;
		}
		if (tab() !== "agents") return false;
		switch (key.id) {
			case "up":
			case "k":
				step(-1);
				return true;
			case "down":
			case "j":
				step(1);
				return true;
			case "pageUp":
				scrollBy("page-up");
				return true;
			case "pageDown":
				scrollBy("page-down");
				return true;
			case "g":
				scrollBy("start");
				return true;
			case "shift+g":
				scrollBy("end");
				return true;
		}
		return false;
	};

	refresh();
	const timer = ctx.setInterval(refresh, 1000);
	try {
		await ctx.ui.custom<undefined>(
			(_ui, _theme, _keys, done) => (
				<el class="ax" onKey={key => onKey(key, () => done(undefined))}>
					<el key="bar" class="ax-bar">
						<tabs
							key="tabs"
							variant="segmented"
							items={[
								{ id: "agents", label: "Agents" },
								{ id: "graph", label: "Graph" },
							]}
							active={tab}
							onSelect={id => tab.set(id)}
						/>
						<el key="goal" tag="span" class="ax-goal" text={() => state.get().snapshot?.goal.prompt ?? "ARTEX: no goal. Use /artex <prompt>"} />
						{() => {
							const status = state.get().snapshot?.goal.status;
							return status ? <badge key="status" text={status} tone={status === "running" ? "accent" : status === "achieved" ? "success" : "warning"} /> : null;
						}}
					</el>
					{() => {
						const { snapshot } = state.get();
						if (!snapshot) return null;
						return tab() === "graph" ? <Graph snapshot={snapshot} /> : agentsTab();
					}}
				</el>
			),
			{ overlay: true, fullscreen: true },
		);
	} finally {
		ctx.clearTimer(timer);
	}
}
