import { type GoalResult, goalResults } from "../../lib/results";
import type { Snapshot } from "../../lib/store";
import { Badge } from "./Badge";
import { agentsPath, graphPath } from "./paths";
import { Markdown } from "./transcript/Markdown";

const when = (at: number) => new Date(at).toLocaleString([], { dateStyle: "short", timeStyle: "short" });

function GoalCard({ task, result: { goal, evidence } }: { task: string; result: GoalResult }) {
	return (
		<section className="card" aria-labelledby={goal.id}>
			<div className="card-header">
				<span className="tabular muted">#{goal.number}</span>
				<h2 className="goal-title" id={goal.id}>
					{goal.content}
				</h2>
				<Badge status={goal.status} />
			</div>
			<div className="card-body">
				{goal.result ? <Markdown text={goal.result} /> : <p className="muted small">Not met yet.</p>}
				{evidence.length > 0 && (
					<details className="evidence">
						<summary>
							Evidence <span className="tabular">{evidence.length}</span>
						</summary>
						<ul className="list">
							{evidence.map(({ fact, agentId }) => (
								<li key={fact.id}>
									<Markdown text={fact.content} />
									{agentId && (
										<a className="link small" href={agentsPath(task, agentId)}>
											Open transcript · <span className="mono">{agentId}</span>
										</a>
									)}
								</li>
							))}
						</ul>
					</details>
				)}
			</div>
		</section>
	);
}

/** What a task came to: the main goal, the verdict, and each goal with its result and evidence. */
export function GoalsPage({ snapshot }: { snapshot: Snapshot }) {
	const { goal: task, nodes } = snapshot;
	const results = goalResults(snapshot);
	const count = (kind: "intent" | "fact") => {
		const n = nodes.filter(node => node.kind === kind).length;
		return `${n} ${kind}${n === 1 ? "" : "s"}`;
	};
	return (
		<div className="page">
			<div className="page-column">
				<section className="card" aria-labelledby="main-goal">
					<div className="card-header">
						<h2 className="goal-title" id="main-goal">
							Main goal
						</h2>
						<Badge status={task.status} />
					</div>
					<div className="card-body">
						<p className="prose">{task.prompt}</p>
						<div className="meta">
							<span>Started {when(task.created_at)}</span>
							<span>Updated {when(task.updated_at)}</span>
							<a className="link" href={graphPath(task.id)}>
								{count("intent")}, {count("fact")}
							</a>
							<a className="link" href={agentsPath(task.id)}>
								Agents
							</a>
						</div>
					</div>
				</section>
				{task.summary && (
					<section className="card" aria-labelledby="result">
						<div className="card-header">
							<h2 className="goal-title" id="result">
								Result
							</h2>
						</div>
						<div className="card-body">
							<Markdown text={task.summary} />
						</div>
					</section>
				)}
				{results.length === 0 && (
					<p className="muted">{task.decomposed_at === null ? "The main goal is not split into goals yet." : "This task ran before goals were split."}</p>
				)}
				{results.map(result => (
					<GoalCard key={result.goal.id} task={task.id} result={result} />
				))}
			</div>
		</div>
	);
}
