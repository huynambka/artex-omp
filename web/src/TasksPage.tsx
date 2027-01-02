import { useState } from "react";
import { filterTasks, TASK_GROUPS, taskGroup } from "../../lib/results";
import type { TaskSummary } from "../../lib/store";
import { Badge } from "./Badge";
import { goalsPath } from "./paths";

function TaskRow({ task }: { task: TaskSummary }) {
	const verdict = task.summary?.split("\n")[0];
	return (
		<li>
			<a className="task-item" href={goalsPath(task.id)}>
				<span className="row">
					<span className="tabular muted">#{task.number}</span>
					<Badge status={task.status} />
					<span className="tabular muted small">
						{task.goals_met}/{task.goals_total} goals
					</span>
					<time className="tabular muted small task-time" dateTime={new Date(task.created_at).toISOString()}>
						{new Date(task.created_at).toLocaleString([], { dateStyle: "short", timeStyle: "short" })}
					</time>
				</span>
				<span className="task-prompt">{task.prompt}</span>
				{verdict && <span className="muted small truncate">{verdict}</span>}
			</a>
		</li>
	);
}

/** Every task of the project, finished ones included. */
export function TasksPage({ tasks }: { tasks: TaskSummary[] }) {
	const [query, setQuery] = useState("");
	if (tasks.length === 0) {
		return (
			<div className="state">
				<h2>No tasks yet</h2>
				<p>
					Run <span className="mono">/artex &lt;prompt&gt;</span> in omp.
				</p>
			</div>
		);
	}
	const byGroup = Map.groupBy(filterTasks(tasks, query), t => taskGroup(t.status));
	return (
		<div className="page">
			<div className="page-column">
				<input
					type="search"
					className="search"
					placeholder="Search tasks"
					aria-label="Search tasks"
					value={query}
					onChange={e => setQuery(e.currentTarget.value)}
				/>
				{byGroup.size === 0 && <p className="muted">No task matches "{query}".</p>}
				{TASK_GROUPS.map(name => {
					const own = byGroup.get(name);
					return (
						own && (
							<section key={name} className="agent-group" aria-label={name}>
								<h2 className="agent-group-title">
									{name} <span className="tabular">{own.length}</span>
								</h2>
								<ul className="agent-list">
									{own.map(task => (
										<TaskRow key={task.id} task={task} />
									))}
								</ul>
							</section>
						)
					);
				})}
			</div>
		</div>
	);
}
