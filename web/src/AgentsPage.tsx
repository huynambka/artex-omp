import { ArrowDown } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type AgentRow, agentRows, agentState, agentTask, busyMs, roundsText } from "../../lib/agent-state";
import type { TranscriptItem } from "../../lib/transcript-model";
import type { TranscriptPayload, WebPayload } from "../../lib/web";
import { AgentTimeline, duration } from "./transcript/AgentTimeline";

const MARK = { running: "◉", done: "✓", failed: "✗", interrupted: "◌", stopped: "■" } as const;
const TONE = { running: "info", done: "success", failed: "destructive", interrupted: "warning", stopped: "warning" } as const;

type Load = { state: "loading" } | { state: "error"; message: string } | { state: "ready"; items: TranscriptItem[] };

const ROLE = { planner: "Planner", worker: "Worker" } as const;

/** The selected row's transcript (the merged rounds for the planner), fetched again whenever the server pushes a change. */
function useTranscript(token: string, task: string, agentId: string | null, version: unknown): { load: Load; retry: () => void } {
	const [load, setLoad] = useState<Load>({ state: "loading" });
	const [attempt, setAttempt] = useState(0);
	const shown = useRef<string | null>(null);
	useEffect(() => {
		if (!agentId) return;
		if (shown.current !== agentId) setLoad({ state: "loading" });
		const controller = new AbortController();
		const timer = setTimeout(() => {
			fetch(`/api/transcript?token=${encodeURIComponent(token)}&task=${encodeURIComponent(task)}&agent=${encodeURIComponent(agentId)}`, { signal: controller.signal })
				.then(async res => {
					if (!res.ok) throw new Error(res.status === 404 ? "This agent is not part of this task." : `Server answered ${res.status}.`);
					const body = (await res.json()) as TranscriptPayload;
					shown.current = agentId;
					setLoad({ state: "ready", items: body.items });
				})
				.catch((err: unknown) => {
					if (controller.signal.aborted) return;
					setLoad({ state: "error", message: err instanceof Error ? err.message : String(err) });
				});
		}, 150);
		return () => {
			clearTimeout(timer);
			controller.abort();
		};
	}, [token, task, agentId, version, attempt]);
	return { load, retry: () => setAttempt(a => a + 1) };
}

function useNow(): number {
	const [now, setNow] = useState(Date.now());
	useEffect(() => {
		const id = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(id);
	}, []);
	return now;
}

function AgentItem({ row, selected, onSelect, now }: { row: AgentRow; selected: boolean; onSelect: (key: string) => void; now: number }) {
	const state = agentState(row);
	const running = state === "running";
	return (
		<li>
			<button type="button" className="agent-item" aria-current={selected ? "true" : undefined} onClick={() => onSelect(row.key)}>
				<span className="row">
					<span className={`agent-mark tone-${TONE[state]}${running ? " pulse" : ""}`} aria-label={state}>
						{MARK[state]}
					</span>
					<span className="agent-role">{ROLE[row.role]}</span>
					{row.role === "planner" ? (
						<span className="badge badge-outline tabular">{roundsText(row)}</span>
					) : (
						<span className="mono truncate muted" title={row.key}>
							{row.key.replace(/^ArtexWorker/, "")}
						</span>
					)}
					<span className="tabular muted agent-time" title="Time spent working">
						{duration(busyMs(row, now))}
					</span>
				</span>
				<span className={row.role === "planner" ? "agent-task muted" : "agent-task"}>
					{row.role === "planner" ? "Plans intents and judges the goals" : agentTask(row)}
				</span>
				{running && row.live && <span className="agent-live truncate">{row.live.lastLine}</span>}
			</button>
		</li>
	);
}

function AgentList({ rows, selected, onSelect, now }: { rows: AgentRow[]; selected: string | null; onSelect: (key: string) => void; now: number }) {
	if (rows.length === 0) return <p className="muted agent-empty">No agents yet. The planner starts as soon as the task runs.</p>;
	const running = rows.filter(r => agentState(r) === "running");
	const finished = rows.filter(r => agentState(r) !== "running");
	const group = (title: string, items: AgentRow[]) =>
		items.length > 0 && (
			<section className="agent-group" aria-label={title}>
				<h4 className="agent-group-title">
					{title} <span className="tabular">{items.length}</span>
				</h4>
				<ul className="agent-list">
					{items.map(row => (
						<AgentItem key={row.key} row={row} selected={row.key === selected} onSelect={onSelect} now={now} />
					))}
				</ul>
			</section>
		);
	return (
		<>
			{group("Running", running)}
			{group("Finished", finished)}
		</>
	);
}

export function AgentsPage({ token, task, payload, selected, onSelect }: { token: string; task: string; payload: WebPayload; selected: string | null; onSelect: (id: string) => void }) {
	const snapshot = payload.snapshot;
	const rows = useMemo(
		() => (snapshot ? agentRows(snapshot.runs, snapshot.nodes.filter(n => n.kind === "intent"), payload.agents) : []),
		[snapshot, payload.agents],
	);
	const now = useNow();
	// No choice yet: follow the top row (running agents come first).
	const current = rows.find(r => r.key === selected) ?? rows[0];
	const currentId = current?.key ?? null;
	const recorded = current !== undefined && (current.role === "planner" || current.run.agent_id !== null);
	const { load, retry } = useTranscript(token, task, recorded ? currentId : null, payload);

	const scroller = useRef<HTMLDivElement>(null);
	const [atEnd, setAtEnd] = useState(true);
	const itemsLength = load.state === "ready" ? load.items.length : -1;
	useLayoutEffect(() => {
		const el = scroller.current;
		if (el && atEnd) el.scrollTop = el.scrollHeight;
	}, [itemsLength, currentId, atEnd]);

	return (
		<div className="body agents-body">
			<aside className="agents-side" aria-label="Agents">
				<div className="side-title">
					Agents <span className="muted tabular">{rows.length}</span>
				</div>
				<AgentList rows={rows} selected={currentId} onSelect={onSelect} now={now} />
			</aside>
			<div
				className="transcript-pane"
				ref={scroller}
				onScroll={e => {
					const el = e.currentTarget;
					setAtEnd(el.scrollHeight - el.scrollTop - el.clientHeight < 48);
				}}
			>
				{!current ? (
					<div className="state">
						<h2>No agent selected</h2>
						<p>Agents appear here as the planner and workers start.</p>
					</div>
				) : !recorded ? (
					<AgentTimeline row={current} items={[]} now={now} />
				) : load.state === "loading" ? (
					<div className="timeline" aria-busy="true">
						<div className="skeleton" style={{ height: 20, width: "40%" }} />
						<div className="skeleton" style={{ height: 16, width: "70%" }} />
						<div className="skeleton" style={{ height: 16, width: "55%" }} />
					</div>
				) : load.state === "error" ? (
					<div className="state">
						<div className="alert" role="alert">
							<strong>Transcript unavailable</strong>
							<span>{load.message}</span>
							<button type="button" className="btn" onClick={retry}>
								Retry
							</button>
						</div>
					</div>
				) : (
					<AgentTimeline row={current} items={load.items} now={now} />
				)}
				{!atEnd && current && (
					<button
						type="button"
						className="btn jump"
						onClick={() => {
							const el = scroller.current;
							if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
							setAtEnd(true);
						}}
					>
						<ArrowDown size={14} aria-hidden="true" /> Jump to latest
					</button>
				)}
			</div>
		</div>
	);
}
