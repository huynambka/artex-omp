// Every in-app URL is built and parsed here. Routes live in the hash so the `?token=` query stays untouched.

export type Route = { page: "tasks" } | { page: "goals" | "graph"; task: string } | { page: "agents"; task: string; agent: string | null };

const taskPath = (task: string, page: string) => `#/t/${encodeURIComponent(task)}/${page}`;

export function tasksPath(): string {
	return "#/tasks";
}

export function goalsPath(task: string): string {
	return taskPath(task, "goals");
}

export function graphPath(task: string): string {
	return taskPath(task, "graph");
}

export function agentsPath(task: string, agent?: string | null): string {
	return taskPath(task, agent ? `agents/${encodeURIComponent(agent)}` : "agents");
}

export function parseRoute(hash: string): Route {
	const m = /^#\/t\/([^/]+)\/(?:(goals|graph)|agents(?:\/(.+))?)$/.exec(hash);
	if (!m) return { page: "tasks" };
	const task = decodeURIComponent(m[1] as string);
	if (m[2]) return { page: m[2] as "goals" | "graph", task };
	return { page: "agents", task, agent: m[3] ? decodeURIComponent(m[3]) : null };
}
