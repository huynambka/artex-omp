import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { TranscriptItem } from "./transcript-model";
import { startWebServer, type WebPayload, type WebServer } from "./web";

const servers: WebServer[] = [];
const dirs: string[] = [];
afterEach(() => {
	for (const s of servers.splice(0)) s.stop();
	for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function start(payload: (task: string | null) => WebPayload, transcript?: (task: string, agentId: string) => TranscriptItem[] | undefined) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "artex-web-"));
	dirs.push(dir);
	fs.mkdirSync(path.join(dir, "dist"));
	fs.writeFileSync(path.join(dir, "dist", "index.html"), "<p>ok</p>");
	fs.writeFileSync(path.join(dir, "secret.txt"), "nope");
	const server = startWebServer({ distDir: path.join(dir, "dist"), payload, transcript });
	servers.push(server);
	const token = new URL(server.url).searchParams.get("token")!;
	return { server, token, base: `http://127.0.0.1:${server.port}` };
}

async function readEvent(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<WebPayload> {
	const decoder = new TextDecoder();
	let buf = "";
	for (;;) {
		const { value, done } = await reader.read();
		if (done) throw new Error("stream ended");
		buf += decoder.decode(value, { stream: true });
		const match = /data: (.*)\n\n/.exec(buf);
		if (match) return JSON.parse(match[1]!) as WebPayload;
	}
}

describe("web server", () => {
	test("binds to a random localhost port and serves the app", async () => {
		const a = start(() => ({ tasks: [], snapshot: null, agents: [] }));
		const b = start(() => ({ tasks: [], snapshot: null, agents: [] }));
		expect(a.server.port).toBeGreaterThan(0);
		expect(a.server.port).not.toBe(b.server.port);
		expect(a.server.url).toStartWith("http://127.0.0.1:");
		expect(await (await fetch(`${a.base}/`)).text()).toBe("<p>ok</p>");
	});

	test("data requires the token", async () => {
		const { base, token } = start(() => ({ tasks: [], snapshot: null, agents: [] }));
		expect((await fetch(`${base}/api/state`)).status).toBe(403);
		expect((await fetch(`${base}/api/state?token=wrong`)).status).toBe(403);
		const ok = await fetch(`${base}/api/state?token=${token}`);
		expect(ok.status).toBe(200);
		expect(await ok.json()).toEqual({ tasks: [], snapshot: null, agents: [] });
	});

	test("does not serve files outside dist", async () => {
		const { base } = start(() => ({ tasks: [], snapshot: null, agents: [] }));
		expect((await fetch(`${base}/..%2Fsecret.txt`)).status).toBe(404);
		expect((await fetch(`${base}/missing.js`)).status).toBe(404);
	});

	test("transcript endpoint needs the token and a known agent, and bounds long output", async () => {
		const known: Record<string, TranscriptItem[]> = {
			A1: [
				{ kind: "user", text: "do it" },
				{ kind: "result", toolCallId: "c", name: "read", text: "z".repeat(30_000), isError: false },
			],
		};
		const { base, token } = start(
			() => ({ tasks: [], snapshot: null, agents: [] }),
			(task, id) => (task === "t1" ? known[id] : undefined),
		);
		expect((await fetch(`${base}/api/transcript?task=t1&agent=A1`)).status).toBe(403);
		expect((await fetch(`${base}/api/transcript?token=${token}&task=t1&agent=nope`)).status).toBe(404);
		expect((await fetch(`${base}/api/transcript?token=${token}&task=t1`)).status).toBe(404);
		// An agent of one task is not reachable through another.
		expect((await fetch(`${base}/api/transcript?token=${token}&task=t2&agent=A1`)).status).toBe(404);
		expect((await fetch(`${base}/api/transcript?token=${token}&agent=A1`)).status).toBe(404);
		const res = await fetch(`${base}/api/transcript?token=${token}&task=t1&agent=A1`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { agentId: string; items: TranscriptItem[] };
		expect(body.agentId).toBe("A1");
		expect(body.items[0]).toEqual({ kind: "user", text: "do it" });
		const result = body.items[1];
		expect(result?.kind === "result" && result.text.length).toBeLessThan(21_000);
	});

	test("events stream sends the current state and pushes changes", async () => {
		let agents = 0;
		const { server, base, token } = start(() => ({
			tasks: [],
			snapshot: null,
			agents: Array.from({ length: agents }, (_, i) => ({ id: `A${i}`, role: "worker" as const, startedAt: 0, lastLine: "" })),
		}));
		const res = await fetch(`${base}/api/events?token=${token}`);
		expect(res.headers.get("content-type")).toBe("text/event-stream");
		const reader = res.body!.getReader();
		expect((await readEvent(reader)).agents).toHaveLength(0);
		agents = 2;
		server.changed();
		expect((await readEvent(reader)).agents).toHaveLength(2);
		await reader.cancel();
	});

	test("each browser gets the task it asked for", async () => {
		const { server, base, token } = start(task => ({
			tasks: [],
			snapshot: null,
			agents: task ? [{ id: `agent of ${task}`, role: "worker" as const, startedAt: 0, lastLine: "" }] : [],
		}));
		const open = async (query: string) => (await fetch(`${base}/api/events?token=${token}${query}`)).body!.getReader();
		const readers = [await open("&task=t1"), await open("&task=t2"), await open("")];
		const ids = () => Promise.all(readers.map(async r => (await readEvent(r)).agents.map(a => a.id)));
		const expected = [["agent of t1"], ["agent of t2"], []];
		expect(await ids()).toEqual(expected);
		server.changed();
		expect(await ids()).toEqual(expected);
		expect(server.urlOf("t1")).toBe(`${server.url}#/t/t1/goals`);
		await Promise.all(readers.map(r => r.cancel()));
	});
});
