import { ArrowDown } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type AgentRow, agentRows, agentState, agentTask } from "../../lib/agent-state";
import type { TranscriptItem } from "../../lib/transcript-model";
import type { TranscriptPayload, WebPayload } from "../../lib/web";
import { AgentTimeline, duration } from "./transcript/AgentTimeline";

const MARK = { running: "◉", done: "✓", failed: "✗", interrupted: "◌", stopped: "■" } as const;
const TONE = { running: "info", done: "success", failed: "destructive", interrupted: "warning", stopped: "warning" } as const;

type Load = { state: "loading" } | { state: "error"; message: string } | { state: "ready"; items: TranscriptItem[] };

/** The selected agent's transcript, fetched again whenever the server pushes a change. */
function useTranscript(token: string, agentId: string | null, version: unknown): { load: Load; retry: () => void } {
	const [load, setLoad] = useState<Load>({ state: "loading" });
	const [attempt, setAttempt] = useState(0);
	const shown = useRef<string | null>(null);
	useEffect(() => {
		if (!agentId) return;
		if (shown.current !== agentId) setLoad({ state: "loading" });
		const controller = new AbortController();
		const timer = setTimeout(() => {
			fetch(`/api/transcript?token=${encodeURIComponent(token)}&agent=${encodeURIComponent(agentId)}`, { signal: controller.signal })
				.then(async res => {
					if (!res.ok) throw new Error(res.status === 404 ? "This agent is not part of the current goal." : `Server answered ${res.status}.`);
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
	}, [token, agentId, version, attempt]);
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

function AgentList({ rows, selected, onSelect, now }: { rows: AgentRow[]; selected: string | null; onSelect: (id: string) => void; now: number }) {
	if (rows.length === 0) return <p className="muted agent-empty">No agents yet. The planner starts as soon as the goal runs.</p>;
	return (
		<ul className="agent-list" aria-label="Agents">
			{rows.map(row => {
				const state = agentState(row);
				const id = row.run.agent_id ?? row.run.token;
				return (
					<li key={row.run.token}>
						<button type="button" className="agent-item" aria-current={id === selected ? "true" : undefined} onClick={() => onSelect(id)}>
							<span className="row">
								<span className={`agent-mark tone-${TONE[state]}`} aria-label={state}>
									{MARK[state]}
								</span>
								<span className="agent-role">{row.run.role}</span>
								<span className="mono truncate muted" title={id}>
									{id}
								</span>
								<span className="tabular muted agent-time">{duration((row.run.ended_at ?? now) - row.run.started_at)}</span>
							</span>
							<span className="agent-task">{agentTask(row)}</span>
							{row.live && <span className="agent-live truncate">{row.live.lastLine}</span>}
						</button>
					</li>
				);
			})}
		</ul>
	);
}

export function AgentsPage({ token, payload, selected, onSelect }: { token: string; payload: WebPayload; selected: string | null; onSelect: (id: string) => void }) {
	const snapshot = payload.snapshot;
	const rows = useMemo(
		() => (snapshot ? agentRows(snapshot.runs, snapshot.nodes.filter(n => n.kind === "intent"), payload.agents) : []),
		[snapshot, payload.agents],
	);
	const now = useNow();
	// No choice yet: follow the newest agent.
	const current = rows.find(r => (r.run.agent_id ?? r.run.token) === selected) ?? rows.at(-1);
	const currentId = current ? (current.run.agent_id ?? current.run.token) : null;
	const { load, retry } = useTranscript(token, current?.run.agent_id ?? null, payload);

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
					Agents <span className="muted">{rows.length}</span>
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
				) : !current.run.agent_id ? (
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
