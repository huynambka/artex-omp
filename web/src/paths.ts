// Every in-app URL is built and parsed here. Routes live in the hash so the `?token=` query stays untouched.

export type Route = { page: "graph" } | { page: "agents"; agent: string | null };

export function graphPath(): string {
	return "#/graph";
}

export function agentsPath(agent?: string | null): string {
	return agent ? `#/agents/${encodeURIComponent(agent)}` : "#/agents";
}

export function parseRoute(hash: string): Route {
	const m = /^#\/agents(?:\/(.+))?$/.exec(hash);
	if (m) return { page: "agents", agent: m[1] ? decodeURIComponent(m[1]) : null };
	return { page: "graph" };
}
