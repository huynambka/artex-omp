import * as crypto from "node:crypto";
import * as path from "node:path";
import type { AgentView } from "./engine";
import type { Snapshot, TaskSummary } from "./store";
import { capItems, type TranscriptItem } from "./transcript-model";

export interface WebPayload {
	/** Every task of the project, newest first. */
	tasks: TaskSummary[];
	/** The task asked for, and its live agents; null without one or when it was deleted. */
	snapshot: Snapshot | null;
	agents: AgentView[];
}

export interface TranscriptPayload {
	agentId: string;
	items: TranscriptItem[];
}

export interface WebServer {
	/** Full URL including the access token. */
	url: string;
	port: number;
	/** Address of a task's page, or of the task list. */
	urlOf(task?: string): string;
	/** Push the current payload to every connected browser (debounced). */
	changed(): void;
	stop(): void;
}

const DEBOUNCE_MS = 150;
const HEARTBEAT_MS = 15_000;
const encoder = new TextEncoder();

export function startWebServer(opts: {
	distDir: string;
	payload: (task: string | null) => WebPayload;
	/** Transcript of a subagent of a task; undefined for a task or agent that does not exist. */
	transcript?: (task: string, agentId: string) => TranscriptItem[] | undefined;
	onError?: (err: unknown) => void;
}): WebServer {
	const token = crypto.randomBytes(18).toString("base64url");
	const distDir = path.resolve(opts.distDir);
	/** Connected browsers and the task each one shows. */
	const clients = new Map<ReadableStreamDefaultController<Uint8Array>, string | null>();
	let pending: ReturnType<typeof setTimeout> | undefined;

	const frame = (task: string | null): Uint8Array => encoder.encode(`data: ${JSON.stringify(opts.payload(task))}\n\n`);
	const send = (client: ReadableStreamDefaultController<Uint8Array>, chunk: Uint8Array) => {
		try {
			client.enqueue(chunk);
		} catch {
			clients.delete(client);
		}
	};
	const broadcast = () => {
		pending = undefined;
		if (clients.size === 0) return;
		try {
			for (const [task, viewers] of Map.groupBy([...clients], ([, task]) => task)) {
				const chunk = frame(task);
				for (const [client] of viewers) send(client, chunk);
			}
		} catch (err) {
			opts.onError?.(err);
		}
	};
	const heartbeat = setInterval(() => {
		for (const client of [...clients.keys()]) send(client, encoder.encode(": ping\n\n"));
	}, HEARTBEAT_MS);
	heartbeat.unref?.();

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 60,
		async fetch(req) {
			try {
				const url = new URL(req.url);
				if (url.pathname.startsWith("/api/")) {
					if (url.searchParams.get("token") !== token) return new Response("Forbidden", { status: 403 });
					const task = url.searchParams.get("task");
					if (url.pathname === "/api/state") return Response.json(opts.payload(task));
					if (url.pathname === "/api/transcript") {
						const agentId = url.searchParams.get("agent") ?? "";
						const items = task && agentId ? opts.transcript?.(task, agentId) : undefined;
						if (!items) return new Response("Unknown agent", { status: 404 });
						return Response.json({ agentId, items: capItems(items) } satisfies TranscriptPayload);
					}
					if (url.pathname === "/api/events") {
						let self: ReadableStreamDefaultController<Uint8Array> | undefined;
						const stream = new ReadableStream<Uint8Array>({
							start(controller) {
								self = controller;
								clients.set(controller, task);
								controller.enqueue(frame(task));
							},
							cancel() {
								if (self) clients.delete(self);
							},
						});
						return new Response(stream, {
							headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
						});
					}
					return new Response("Not found", { status: 404 });
				}
				const rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
				const file = path.resolve(distDir, rel);
				if (file !== distDir && !file.startsWith(distDir + path.sep)) return new Response("Not found", { status: 404 });
				const body = Bun.file(file);
				if (!(await body.exists())) return new Response("Not found", { status: 404 });
				return new Response(body);
			} catch (err) {
				opts.onError?.(err);
				return new Response("Internal error", { status: 500 });
			}
		},
	});

	const port = server.port ?? 0;
	const base = `http://127.0.0.1:${port}/?token=${token}`;
	return {
		url: base,
		port,
		urlOf: task => (task === undefined ? base : `${base}#/t/${task}/goals`),
		changed() {
			if (pending === undefined) pending = setTimeout(broadcast, DEBOUNCE_MS);
		},
		stop() {
			clearInterval(heartbeat);
			clearTimeout(pending);
			for (const client of [...clients.keys()]) {
				try {
					client.close();
				} catch {}
			}
			clients.clear();
			server.stop(true);
		},
	};
}
