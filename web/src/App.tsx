import {
	Background,
	BackgroundVariant,
	Controls,
	Handle,
	MiniMap,
	type NodeProps,
	type OnNodesChange,
	Panel,
	Position,
	ReactFlow,
	ReactFlowProvider,
	useReactFlow,
} from "@xyflow/react";
import { Bot, Compass, FlaskConical, History, Layers, Lightbulb, ListChecks, type LucideIcon, Target } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentView } from "../../lib/engine";
import { kindLabel } from "../../lib/graph-layout";
import type { GraphNode, Snapshot } from "../../lib/store";
import type { WebPayload } from "../../lib/web";
import { AgentsPage } from "./AgentsPage";
import { Badge } from "./Badge";
import { GoalsPage } from "./GoalsPage";
import { type FlowNode, REL_LABEL, toFlow, treeOrder } from "./graph";
import { agentsPath, goalsPath, graphPath, parseRoute, type Route, tasksPath } from "./paths";
import { TasksPage } from "./TasksPage";

type Load = { state: "loading" } | { state: "error"; message: string } | { state: "ready"; task: string | null; payload: WebPayload };
type Connection = "live" | "reconnecting";

const token = new URLSearchParams(location.search).get("token") ?? "";
const eventsUrl = (task: string | null) => `/api/events?token=${encodeURIComponent(token)}${task === null ? "" : `&task=${encodeURIComponent(task)}`}`;

/** Live state of the project's tasks and of the task on screen. */
function useArtexState(task: string | null): { load: Load; connection: Connection; retry: () => void } {
	const [load, setLoad] = useState<Load>({ state: "loading" });
	const [connection, setConnection] = useState<Connection>("live");
	const [attempt, setAttempt] = useState(0);

	useEffect(() => {
		if (!token) {
			setLoad({ state: "error", message: "This page needs the access token. Open the URL that /artex printed in omp." });
			return;
		}
		setLoad({ state: "loading" });
		const source = new EventSource(eventsUrl(task));
		let loaded = false;
		source.onmessage = ev => {
			loaded = true;
			setConnection("live");
			setLoad({ state: "ready", task, payload: JSON.parse(ev.data) as WebPayload });
		};
		source.onerror = () => {
			if (loaded) {
				setConnection("reconnecting");
				return;
			}
			source.close();
			setLoad({ state: "error", message: "Could not reach the ARTEX server. It stops when the omp session ends." });
		};
		return () => source.close();
	}, [attempt, task]);

	// Until the new stream answers, the state still held belongs to the previous task.
	const current: Load = load.state === "ready" && load.task !== task ? { state: "loading" } : load;
	return { load: current, connection, retry: () => setAttempt(a => a + 1) };
}

const KIND: Record<GraphNode["kind"], { label: string; icon: LucideIcon }> = {
	goal: { label: "Main goal", icon: Target },
	subgoal: { label: "Goal", icon: ListChecks },
	intent: { label: "Intent", icon: Compass },
	fact: { label: "Fact", icon: FlaskConical },
	hint: { label: "Hint", icon: Lightbulb },
	digest: { label: "Digest", icon: Layers },
};

function KindTile({ kind, small = false }: { kind: GraphNode["kind"]; small?: boolean }) {
	const Icon = KIND[kind].icon;
	return (
		<span className={small ? "kind-tile kind-tile-sm" : "kind-tile"} data-kind={kind} aria-hidden="true">
			<Icon size={small ? 10 : 14} strokeWidth={2.25} />
		</span>
	);
}

function NodeCard({ node, live }: { node: GraphNode; live: boolean }) {
	return (
		<>
			<span className="node-head">
				<KindTile kind={node.kind} />
				<span className="node-title kind-label">{kindLabel(node)}</span>
				{live && <span className="live-ping" title="Running" />}
			</span>
			<span className="node-text">{node.content}</span>
			<span className="node-foot">
				{node.status ? <Badge status={node.status} dot /> : <span>{node.author}</span>}
				<span className="mono" style={{ fontSize: 10 }} title={node.id}>
					#{shortId(node.id)}
				</span>
			</span>
		</>
	);
}

function useNow(intervalMs: number): number {
	const [now, setNow] = useState(Date.now());
	useEffect(() => {
		const id = setInterval(() => setNow(Date.now()), intervalMs);
		return () => clearInterval(id);
	}, [intervalMs]);
	return now;
}

function shortId(id: string): string {
	return id.slice(0, 8);
}

const ArtexNode = memo(function ArtexNode({ data, selected }: NodeProps<FlowNode>) {
	return (
		<div className="node-frame" data-selected={selected} data-live={data.live}>
			<div className="node">
				<Handle type="target" position={Position.Left} className="handle" isConnectable={false} />
				<NodeCard node={data.node} live={data.live} />
				<Handle type="source" position={Position.Right} className="handle" isConnectable={false} />
			</div>
		</div>
	);
});

const nodeTypes = { artex: ArtexNode };
const FIT = { padding: 0.2, maxZoom: 1, duration: 200 };

function Legend() {
	return (
		<div className="legend">
			<div className="legend-row">
				{(Object.keys(KIND) as GraphNode["kind"][]).map(kind => (
					<span key={kind} className="legend-item">
						<KindTile kind={kind} small />
						{KIND[kind].label}
					</span>
				))}
			</div>
			<div className="legend-row legend-rel">
				{(Object.keys(REL_LABEL) as Array<keyof typeof REL_LABEL>).map(rel => (
					<span key={rel} className="legend-item">
						<span className="legend-line" style={{ background: `var(--rel-${rel})` }} />
						{REL_LABEL[rel]}
					</span>
				))}
			</div>
		</div>
	);
}

function Canvas({
	snapshot,
	selectedId,
	onSelect,
	dark,
	follow,
	onUserMove,
}: {
	snapshot: Snapshot;
	selectedId?: string;
	onSelect: (id?: string) => void;
	dark: boolean;
	/** Re-fit when the graph grows; off once the user pans, zooms or drags. */
	follow: boolean;
	onUserMove: () => void;
}) {
	const { nodes, edges } = useMemo(() => toFlow(snapshot), [snapshot]);
	// Positions the user dragged nodes to; they survive live updates (until reload).
	const [moved, setMoved] = useState<ReadonlyMap<string, { x: number; y: number }>>(new Map());
	// Sizes React Flow measured. It hides a node passed without `measured` until it is measured again,
	// so dropping them blanks the whole graph on every drag step and live update.
	const [measured, setMeasured] = useState<ReadonlyMap<string, { width: number; height: number }>>(new Map());
	const shown = useMemo(
		() => nodes.map(n => ({ ...n, position: moved.get(n.id) ?? n.position, measured: measured.get(n.id), selected: n.id === selectedId })),
		[nodes, moved, measured, selectedId],
	);
	const onNodesChange = useCallback<OnNodesChange<FlowNode>>(changes => {
		const moves = changes.getByType("position").filter(c => c.position);
		if (moves.length > 0) {
			setMoved(prev => {
				const next = new Map(prev);
				for (const c of moves) if (c.position) next.set(c.id, c.position);
				return next;
			});
		}
		const sizes = changes.getByType("dimensions").filter(c => c.dimensions);
		if (sizes.length > 0) {
			setMeasured(prev => {
				const next = new Map(prev);
				for (const c of sizes) if (c.dimensions) next.set(c.id, c.dimensions);
				return next;
			});
		}
	}, []);
	const flow = useReactFlow();
	const count = nodes.length;
	const followRef = useRef(follow);
	followRef.current = follow;
	useEffect(() => {
		if (count > 0 && followRef.current) void flow.fitView(FIT);
	}, [count, flow]);
	return (
		<ReactFlow
			nodes={shown}
			edges={edges}
			nodeTypes={nodeTypes}
			forceColorMode={dark ? "dark" : "light"}
			onNodesChange={onNodesChange}
			onNodeDragStart={onUserMove}
			// `event` is null for programmatic moves such as fitView.
			onMoveStart={event => {
				if (event) onUserMove();
			}}
			nodesConnectable={false}
			elementsSelectable
			onNodeClick={(_, node) => onSelect(node.id)}
			onPaneClick={() => onSelect(undefined)}
			minZoom={0.1}
			onlyRenderVisibleElements
			fitView
			fitViewOptions={FIT}
		>
			<Background variant={BackgroundVariant.Dots} gap={16} size={1} />
			<Controls showInteractive={false} />
			<MiniMap<FlowNode> pannable zoomable nodeColor={n => `var(--kind-${n.data.node.kind})`} nodeStrokeWidth={0} nodeBorderRadius={4} />
			<Panel position="top-left">
				<Legend />
			</Panel>
		</ReactFlow>
	);
}

function NodeList({ snapshot, selectedId, onSelect }: { snapshot: Snapshot; selectedId?: string; onSelect: (id: string) => void }) {
	const order = useMemo(() => treeOrder(snapshot), [snapshot]);
	return (
		<div className="node-list" aria-label="Graph nodes">
			{order.map(({ node, depth }) => (
				<button
					key={node.id}
					type="button"
					className="node node-frame"
					data-selected={node.id === selectedId}
					style={{ marginLeft: Math.min(depth, 4) * 16 }}
					onClick={() => onSelect(node.id)}
				>
					<NodeCard node={node} live={node.kind === "intent" && node.status === "running"} />
				</button>
			))}
		</div>
	);
}

function GoalCard({ snapshot }: { snapshot: Snapshot }) {
	const count = (kind: GraphNode["kind"]) => snapshot.nodes.filter(n => n.kind === kind).length;
	return (
		<section className="card" aria-labelledby="goal-title">
			<div className="card-header" id="goal-title">
				Main goal <Badge status={snapshot.goal.status} />
			</div>
			<div className="card-body">
				<p className="prose">{snapshot.goal.prompt}</p>
				{snapshot.goal.summary && <p className="prose muted">{snapshot.goal.summary}</p>}
				<div className="counts">
					{(["intent", "fact", "hint", "digest"] as const).map(kind => (
						<div className="count" key={kind}>
							<span className="count-value">{count(kind)}</span>
							<span className="muted">{kind}s</span>
						</div>
					))}
				</div>
			</div>
		</section>
	);
}

function SelectedCard({ snapshot, node }: { snapshot: Snapshot; node?: GraphNode }) {
	if (!node) {
		return (
			<section className="card">
				<div className="card-header">Selected node</div>
				<div className="card-body muted">Select a node in the graph to see its full text and links.</div>
			</section>
		);
	}
	const byId = new Map(snapshot.nodes.map(n => [n.id, n]));
	const links = snapshot.edges.flatMap(e => {
		if (e.from_id === node.id) {
			const to = byId.get(e.to_id);
			return to ? [{ dir: "→", kind: e.kind, other: to }] : [];
		}
		if (e.to_id === node.id) {
			const from = byId.get(e.from_id);
			return from ? [{ dir: "←", kind: e.kind, other: from }] : [];
		}
		return [];
	});
	return (
		<section className="card">
			<div className="card-header">
				<span className="kind-label">{kindLabel(node)}</span> <Badge status={node.status} />
			</div>
			<div className="card-body">
				<dl className="facts">
					<dt>Author</dt>
					<dd>{node.author}</dd>
					<dt>ID</dt>
					<dd className="mono truncate" title={node.id}>
						{node.id}
					</dd>
					<dt>Created</dt>
					<dd>{new Date(node.created_at).toLocaleTimeString()}</dd>
				</dl>
				<p className="prose">{node.content}</p>
				{node.result && <p className="prose muted">{node.result}</p>}
				{snapshot.runs
					.filter(r => r.intent_id === node.id && r.agent_id)
					.map(r => (
						<a key={r.token} className="btn btn-link" href={agentsPath(snapshot.goal.id, r.agent_id)}>
							Open transcript · <span className="mono">{r.agent_id}</span>
						</a>
					))}
				{links.length > 0 && (
					<ul className="list" aria-label="Links">
						{links.map(l => (
							<li key={`${l.dir}${l.kind}${l.other.id}`}>
								<span className="mono muted">
									{l.dir} {l.kind} {l.other.kind}
								</span>
								<span className="truncate" title={l.other.content}>
									{l.other.content}
								</span>
							</li>
						))}
					</ul>
				)}
			</div>
		</section>
	);
}

function AgentsCard({ task, agents }: { task: string; agents: AgentView[] }) {
	const now = useNow(1000);
	return (
		<section className="card">
			<div className="card-header">
				Agents <span className="muted">{agents.length}</span>
			</div>
			<div className="card-body">
				{agents.length === 0 ? (
					<span className="muted">No agents running.</span>
				) : (
					<ul className="list">
						{agents.map(a => (
							<li key={a.id}>
								<span className="row">
									<span className="badge badge-info">{a.role}</span>
									<a className="mono truncate link" title={a.id} href={agentsPath(task, a.id)}>
										{a.id}
									</a>
									<span className="muted" style={{ marginLeft: "auto", fontVariantNumeric: "tabular-nums" }}>
										{Math.max(0, Math.round((now - a.startedAt) / 1000))}s
									</span>
								</span>
								<span className="muted truncate" title={a.lastLine}>
									{a.lastLine}
								</span>
							</li>
						))}
					</ul>
				)}
			</div>
		</section>
	);
}

function Loading() {
	return (
		<div className="body" aria-busy="true">
			<div className="canvas" style={{ padding: 24 }}>
				<div className="skeleton" style={{ width: 280, height: 112, margin: "40px auto" }} />
				<div className="skeleton" style={{ width: 280, height: 112, margin: "0 auto" }} />
			</div>
			<div className="side">
				<div className="skeleton" style={{ height: 140 }} />
				<div className="skeleton" style={{ height: 180 }} />
			</div>
		</div>
	);
}

function GraphIcon() {
	return (
		<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
			<rect x="3" y="3" width="6" height="6" rx="1" />
			<rect x="15" y="15" width="6" height="6" rx="1" />
			<rect x="15" y="3" width="6" height="6" rx="1" />
			<path d="M9 6h6M18 9v6" />
		</svg>
	);
}

function ThemeIcon({ dark }: { dark: boolean }) {
	return dark ? (
		<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
			<circle cx="12" cy="12" r="4" />
			<path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
		</svg>
	) : (
		<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
			<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
		</svg>
	);
}

function useDarkMode(): [boolean, () => void] {
	const [dark, setDark] = useState(() => {
		const saved = localStorage.getItem("artex-theme");
		return saved ? saved === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
	});
	useEffect(() => {
		document.documentElement.classList.toggle("dark", dark);
		localStorage.setItem("artex-theme", dark ? "dark" : "light");
	}, [dark]);
	return [dark, useCallback(() => setDark(d => !d), [])];
}

function useRoute(): Route {
	const [route, setRoute] = useState(() => parseRoute(location.hash));
	useEffect(() => {
		const onHash = () => setRoute(parseRoute(location.hash));
		addEventListener("hashchange", onHash);
		return () => removeEventListener("hashchange", onHash);
	}, []);
	return route;
}

const PAGE: Record<Route["page"], string> = { tasks: "Tasks", goals: "Goals", graph: "Exploration graph", agents: "Agents" };

function Page() {
	const route = useRoute();
	const task = route.page === "tasks" ? null : route.task;
	const { load, connection, retry } = useArtexState(task);
	const [selectedId, setSelectedId] = useState<string>();
	const [follow, setFollow] = useState(true);
	const [dark, toggleDark] = useDarkMode();
	const flow = useReactFlow();
	const snapshot = load.state === "ready" ? load.payload.snapshot : null;
	const selected = snapshot?.nodes.find(n => n.id === selectedId);

	useEffect(() => {
		setSelectedId(undefined);
		setFollow(true);
	}, [task]);

	useEffect(() => {
		document.title = snapshot ? `ARTEX #${snapshot.goal.number} · ${snapshot.goal.status}` : "ARTEX";
	}, [snapshot]);

	let body: React.ReactNode;
	if (load.state === "loading") body = <Loading />;
	else if (load.state === "error")
		body = (
			<div className="state">
				<div className="alert" role="alert">
					<strong>ARTEX unavailable</strong>
					<span>{load.message}</span>
					{token && (
						<button type="button" className="btn" onClick={retry}>
							Retry
						</button>
					)}
				</div>
			</div>
		);
	else if (route.page === "tasks") body = <TasksPage tasks={load.payload.tasks} />;
	else if (!snapshot)
		body = (
			<div className="state">
				<h2>This task was deleted.</h2>
				<p>
					<a className="link" href={tasksPath()}>
						All tasks
					</a>
				</p>
			</div>
		);
	else if (route.page === "goals") body = <GoalsPage snapshot={snapshot} />;
	else if (route.page === "agents")
		body = (
			<AgentsPage
				key={route.task}
				token={token}
				task={route.task}
				payload={load.payload}
				selected={route.agent}
				onSelect={id => (location.hash = agentsPath(route.task, id))}
			/>
		);
	else
		body = (
			<div className="body">
				<div className="canvas">
					<Canvas
						key={snapshot.goal.id}
						snapshot={snapshot}
						selectedId={selectedId}
						onSelect={setSelectedId}
						dark={dark}
						follow={follow}
						onUserMove={() => setFollow(false)}
					/>
				</div>
				<NodeList snapshot={snapshot} selectedId={selectedId} onSelect={setSelectedId} />
				<aside className="side" aria-label="Details">
					<GoalCard snapshot={snapshot} />
					<SelectedCard snapshot={snapshot} node={selected} />
					<AgentsCard task={snapshot.goal.id} agents={load.payload.agents} />
				</aside>
			</div>
		);

	const rail = [
		{ page: "tasks", label: PAGE.tasks, href: tasksPath(), icon: <History size={16} /> },
		...(task === null
			? []
			: [
					{ page: "goals", label: PAGE.goals, href: goalsPath(task), icon: <ListChecks size={16} /> },
					{ page: "graph", label: PAGE.graph, href: graphPath(task), icon: <GraphIcon /> },
					{ page: "agents", label: PAGE.agents, href: agentsPath(task), icon: <Bot size={16} /> },
				]),
	];

	return (
		<div className="shell">
			<nav className="rail" aria-label="Main">
				<div className="brand" aria-hidden="true">
					A
				</div>
				{rail.map(({ page, label, href, icon }) => (
					<a key={page} className="icon-button" href={href} aria-current={route.page === page ? "page" : undefined} aria-label={label} title={label}>
						{icon}
					</a>
				))}
				<div className="rail-spacer" />
				<button type="button" className="icon-button" aria-label="Toggle theme" title="Toggle theme" onClick={toggleDark}>
					<ThemeIcon dark={dark} />
				</button>
			</nav>
			<main className="content">
				<header className="topbar">
					<nav className="breadcrumb" aria-label="Breadcrumb">
						<span className="muted crumb-root">ARTEX</span>
						<span className="sep crumb-root">/</span>
						{task === null ? (
							<span>{PAGE.tasks}</span>
						) : (
							<>
								<a className="link" href={tasksPath()}>
									{PAGE.tasks}
								</a>
								{snapshot && (
									<>
										<span className="sep">/</span>
										<a className="link tabular" href={goalsPath(task)}>
											#{snapshot.goal.number}
										</a>
									</>
								)}
								<span className="sep">/</span>
								<span className="truncate">{PAGE[route.page]}</span>
							</>
						)}
						{route.page === "agents" && route.agent && (
							<>
								<span className="sep">/</span>
								<span className="mono truncate" title={route.agent}>
									{route.agent}
								</span>
							</>
						)}
						{snapshot && <Badge status={snapshot.goal.status} />}
					</nav>
					<div className="topbar-actions">
						{load.state === "ready" && (
							<span className="live" data-state={connection}>
								<span className="live-dot" />
								{connection === "live" ? "Live" : "Reconnecting"}
							</span>
						)}
						{snapshot && route.page === "graph" && (
							<button
								type="button"
								className="btn fit-btn"
								title="Fit the graph and keep fitting as it grows"
								onClick={() => {
									setFollow(true);
									void flow.fitView(FIT);
								}}
							>
								Fit view
							</button>
						)}
					</div>
				</header>
				{body}
			</main>
		</div>
	);
}

export function App() {
	return (
		<ReactFlowProvider>
			<Page />
		</ReactFlowProvider>
	);
}
