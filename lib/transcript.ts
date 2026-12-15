import * as fs from "node:fs";
import * as path from "node:path";
import { parseTranscript, type TranscriptItem } from "./transcript-model";

export type { TranscriptItem } from "./transcript-model";

export function transcriptDir(cwd: string, goalId: string): string {
	return path.join(cwd, ".omp", "artex", "transcripts", goalId);
}

export function transcriptFile(cwd: string, goalId: string, agentId: string): string {
	return path.join(transcriptDir(cwd, goalId), `${agentId}.jsonl`);
}

interface CacheEntry {
	size: number;
	mtimeMs: number;
	items: TranscriptItem[];
}

/** Reads a transcript, re-parsing only when the file changed. A missing file is an empty transcript. */
export class TranscriptReader {
	readonly #cache = new Map<string, CacheEntry>();

	read(file: string): TranscriptItem[] {
		let stat: fs.Stats;
		try {
			stat = fs.statSync(file);
		} catch {
			return [];
		}
		const hit = this.#cache.get(file);
		if (hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs) return hit.items;
		const items = parseTranscript(fs.readFileSync(file, "utf8"));
		this.#cache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, items });
		return items;
	}
}

export interface TranscriptStyle {
	accent(s: string): string;
	muted(s: string): string;
	bold(s: string): string;
	error(s: string): string;
}

export function wrap(text: string, width: number): string[] {
	const out: string[] = [];
	for (const para of text.replace(/\t/g, "  ").split("\n")) {
		let line = "";
		for (const word of para.split(" ")) {
			for (let w = word; ; ) {
				const room = width - (line ? line.length + 1 : 0);
				if (w.length <= room) {
					line = line ? `${line} ${w}` : w;
					break;
				}
				if (line) {
					out.push(line);
					line = "";
				} else {
					out.push(w.slice(0, width));
					w = w.slice(width);
					if (!w) break;
				}
			}
		}
		out.push(line);
	}
	while (out.length > 1 && out.at(-1) === "") out.pop();
	return out;
}

const RESULT_LINES = 4;

/** Lay out transcript items as display rows of at most `width` characters (styles add no visible width). */
export function transcriptLines(items: TranscriptItem[], width: number, style: TranscriptStyle): string[] {
	const w = Math.max(10, width);
	const rows: string[] = [];
	const indent = (lines: string[], pad: string, paint: (s: string) => string = s => s) => {
		for (const l of lines) rows.push(paint(pad + l));
	};
	for (const item of items) {
		switch (item.kind) {
			case "user":
				rows.push(style.bold("▌ Assignment"));
				indent(wrap(item.text, w - 2), "  ", style.muted);
				rows.push("");
				break;
			case "text":
				indent(wrap(item.text, w - 2), "  ");
				rows.push("");
				break;
			case "thinking":
				rows.push(style.muted(`∴ thinking (${item.text.length} chars)`));
				break;
			case "incoming":
				rows.push(style.bold(`✉ message from ${item.from}`));
				indent(wrap(item.text, w - 2), "  ", style.accent);
				rows.push("");
				break;
			case "tool":
				indent(wrap(`→ ${item.name}  ${item.summary}`, w), "", style.accent);
				break;
			case "result": {
				const body = wrap(item.text.trim() || "(empty)", w - 4);
				const shown = body.slice(0, RESULT_LINES);
				const more = body.length - shown.length;
				const paint = item.isError ? style.error : style.muted;
				rows.push(paint(`  ← ${item.isError ? "error" : "ok"}${more > 0 ? ` · ${body.length} lines` : ""}`));
				indent(shown, "    ", paint);
				if (more > 0) rows.push(style.muted(`    … ${more} more`));
				break;
			}
		}
	}
	return rows;
}
