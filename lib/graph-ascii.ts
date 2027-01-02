// The exploration graph drawn with box characters for the TUI, laid out like the web view (left to right,
// lib/graph-layout). The whole graph is drawn once onto a cell canvas; the view shows a scrolled window of it.
import { computeGrid, drawnEdges, kindLabel, visibleNodes } from "./graph-layout";
import type { GraphNode, Snapshot } from "./store";

export const BOX_W = 36;
const BOX_LINES = 3;
const BOX_H = BOX_LINES + 2;
const ROW_H = BOX_H + 2;
const GAP = 12;
const COL_W = BOX_W + GAP;
const MARGIN = 1;

type Tone = "plain" | "accent" | "error" | "muted" | "bold";

interface Cell {
	/** One character; "" marks the second column of a wide character. */
	ch: string;
	tone: Tone;
	/** Line directions through this cell (N=1, E=2, S=4, W=8) while it holds an edge. */
	dirs: number;
}

export interface GraphCanvas {
	width: number;
	height: number;
	cells: Cell[][];
	nodes: number;
}

export interface GraphStyle {
	accent(s: string): string;
	muted(s: string): string;
	bold(s: string): string;
	error(s: string): string;
}

const N = 1;
const E = 2;
const S = 4;
const W = 8;
const LINE: Record<number, string> = {
	[E]: "─", [W]: "─", [E | W]: "─",
	[N]: "│", [S]: "│", [N | S]: "│",
	[E | S]: "┌", [W | S]: "┐", [N | E]: "└", [N | W]: "┘",
	[N | E | S]: "├", [N | W | S]: "┤", [E | W | S]: "┬", [N | E | W]: "┴", [N | E | S | W]: "┼",
};

/** Display columns of one code point: 0 for combining marks, 2 for wide CJK and emoji, else 1. */
export function charWidth(ch: string): number {
	const cp = ch.codePointAt(0) ?? 0;
	if (cp === 0 || (cp >= 0x300 && cp <= 0x36f) || cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0;
	if (
		(cp >= 0x1100 && cp <= 0x115f) ||
		(cp >= 0x2e80 && cp <= 0xa4cf) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe30 && cp <= 0xfe4f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		cp >= 0x1f300
	)
		return 2;
	return 1;
}

function chars(text: string): string[] {
	return [...text.normalize("NFC").replace(/\s+/g, " ")].filter(ch => charWidth(ch) > 0);
}

function textWidth(text: string): number {
	return chars(text).reduce((w, ch) => w + charWidth(ch), 0);
}

/** Word-wrap into at most `lines` lines of `width` columns; the last line ends with … when text is cut. */
export function wrapBox(text: string, width: number, lines: number): string[] {
	const words = text.normalize("NFC").replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
	const out: string[] = [];
	let line = "";
	const flush = () => {
		out.push(line);
		line = "";
	};
	for (let word of words) {
		while (textWidth(word) > width) {
			// A word longer than the box: hard-break it.
			if (line) flush();
			let head = "";
			let rest = "";
			for (const ch of chars(word)) {
				if (rest || textWidth(head + ch) > width) rest += ch;
				else head += ch;
			}
			out.push(head);
			word = rest;
		}
		if (!word) continue;
		if (!line) line = word;
		else if (textWidth(`${line} ${word}`) <= width) line += ` ${word}`;
		else {
			flush();
			line = word;
		}
	}
	if (line) flush();
	if (out.length <= lines) return out;
	const kept = out.slice(0, lines);
	let last = kept[lines - 1] ?? "";
	while (last && textWidth(`${last}…`) > width) last = chars(last).slice(0, -1).join("");
	kept[lines - 1] = `${last}…`;
	return kept;
}

function toneOf(node: GraphNode): Tone {
	const status = node.status;
	if (status === "running") return "accent";
	if (status === "failed") return "error";
	if (status === "pending" || status === "interrupted" || status === "stopped") return "muted";
	if (node.kind === "goal" || node.kind === "subgoal") return "bold";
	if (node.kind === "fact" || node.kind === "digest") return "muted";
	return "plain";
}

function header(node: GraphNode, goalStatus: string): string {
	if (node.kind === "goal") return `${kindLabel(node)} · ${goalStatus}`;
	if (node.kind === "subgoal") return `${kindLabel(node)} · ${node.status ?? "open"}`;
	if (node.kind === "intent") return `intent · ${node.status ?? "pending"}`;
	if (node.kind === "fact") return `fact · ${node.author}`;
	return node.kind;
}

class Canvas {
	readonly cells: Cell[][];
	constructor(
		readonly width: number,
		readonly height: number,
	) {
		this.cells = Array.from({ length: height }, () => Array.from({ length: width }, (): Cell => ({ ch: " ", tone: "plain", dirs: 0 })));
	}

	put(x: number, y: number, ch: string, tone: Tone): void {
		const cell = this.cells[y]?.[x];
		if (!cell) return;
		cell.ch = ch;
		cell.tone = tone;
		cell.dirs = 0;
	}

	/** Write text from (x, y), at most `max` columns; wide characters take two cells. */
	text(x: number, y: number, text: string, tone: Tone, max: number): void {
		let col = 0;
		for (const ch of chars(text)) {
			const w = charWidth(ch);
			if (col + w > max) break;
			this.put(x + col, y, ch, tone);
			if (w === 2) this.put(x + col + 1, y, "", tone);
			col += w;
		}
	}

	line(x1: number, y1: number, x2: number, y2: number, tone: Tone): void {
		const mark = (x: number, y: number, dirs: number) => {
			const cell = this.cells[y]?.[x];
			if (!cell) return;
			cell.dirs |= dirs;
			cell.ch = LINE[cell.dirs] ?? "┼";
			if (cell.tone !== "accent") cell.tone = tone;
		};
		if (y1 === y2) {
			const [a, b] = x1 < x2 ? [x1, x2] : [x2, x1];
			for (let x = a; x <= b; x++) mark(x, y1, (x > a ? W : 0) | (x < b ? E : 0) || E | W);
		} else {
			const [a, b] = y1 < y2 ? [y1, y2] : [y2, y1];
			for (let y = a; y <= b; y++) mark(x1, y, (y > a ? N : 0) | (y < b ? S : 0));
		}
	}
}

/** Draw the whole graph: boxes on the ARTEX grid, edges routed right → down/up → right with an arrow. */
export function buildGraphCanvas(snapshot: Snapshot): GraphCanvas {
	const shown = visibleNodes(snapshot);
	const edges = drawnEdges(snapshot, new Set(shown.map(n => n.id)));
	const grid = computeGrid(
		shown.map(n => n.id),
		edges,
	);
	const at = new Map<string, { x: number; y: number }>();
	let maxX = 0;
	let maxY = 0;
	for (const [id, p] of grid) {
		const x = MARGIN + p.col * COL_W;
		const y = MARGIN + Math.round(p.row * ROW_H);
		at.set(id, { x, y });
		maxX = Math.max(maxX, x + BOX_W);
		maxY = Math.max(maxY, y + BOX_H);
	}
	const canvas = new Canvas(maxX + MARGIN, maxY + MARGIN);
	const byId = new Map(shown.map(n => [n.id, n]));

	// Each source gets its own vertical lane in the gap, so edges of different sources do not merge.
	const laneIndex = new Map<string, number>();
	const perColumn = new Map<number, number>();
	for (const id of [...grid.keys()].sort((a, b) => (grid.get(a)?.row ?? 0) - (grid.get(b)?.row ?? 0))) {
		const col = grid.get(id)?.col ?? 0;
		const i = perColumn.get(col) ?? 0;
		laneIndex.set(id, i);
		perColumn.set(col, i + 1);
	}
	const lanes = GAP - 5;
	const exits: Array<{ x: number; y: number }> = [];
	const arrows: Array<{ x: number; y: number; tone: Tone }> = [];
	for (const e of edges) {
		const s = at.get(e.source);
		const t = at.get(e.target);
		if (!s || !t) continue;
		const live = byId.get(e.target)?.status === "running";
		const tone: Tone = live ? "accent" : "muted";
		const sx = s.x + BOX_W;
		const sy = s.y + 2;
		const tx = t.x - 2;
		const ty = t.y + 2;
		const lane = Math.min(tx - 1, sx + 2 + ((laneIndex.get(e.source) ?? 0) % lanes));
		if (tx < sx) {
			// Back edge (cycle): loop below the boxes.
			const under = Math.max(s.y, t.y) + BOX_H;
			canvas.line(sx, sy, sx + 1, sy, tone);
			canvas.line(sx + 1, sy, sx + 1, under, tone);
			canvas.line(t.x - 3, under, sx + 1, under, tone);
			canvas.line(t.x - 3, ty, t.x - 3, under, tone);
			canvas.line(t.x - 3, ty, tx, ty, tone);
		} else {
			canvas.line(sx, sy, lane, sy, tone);
			canvas.line(lane, sy, lane, ty, tone);
			canvas.line(lane, ty, tx, ty, tone);
		}
		exits.push({ x: sx - 1, y: sy });
		arrows.push({ x: t.x - 1, y: ty, tone });
	}

	// Boxes go on top of edges (an edge that skips a column passes under the boxes in between).
	for (const node of shown) {
		const p = at.get(node.id);
		if (!p) continue;
		const tone = toneOf(node);
		const border: Tone = tone === "bold" || tone === "plain" ? "plain" : tone;
		const label = ` ${header(node, snapshot.goal.status)} `;
		canvas.put(p.x, p.y, "┌", border);
		for (let x = 1; x < BOX_W - 1; x++) canvas.put(p.x + x, p.y, "─", border);
		canvas.put(p.x + BOX_W - 1, p.y, "┐", border);
		canvas.text(p.x + 2, p.y, label, tone === "plain" ? "bold" : tone, BOX_W - 4);
		const body = wrapBox(node.content, BOX_W - 4, BOX_LINES);
		for (let i = 0; i < BOX_LINES; i++) {
			const y = p.y + 1 + i;
			canvas.put(p.x, y, "│", border);
			for (let x = 1; x < BOX_W - 1; x++) canvas.put(p.x + x, y, " ", "plain");
			canvas.put(p.x + BOX_W - 1, y, "│", border);
			canvas.text(p.x + 2, y, body[i] ?? "", node.kind === "goal" ? "bold" : "plain", BOX_W - 4);
		}
		canvas.put(p.x, p.y + BOX_H - 1, "└", border);
		for (let x = 1; x < BOX_W - 1; x++) canvas.put(p.x + x, p.y + BOX_H - 1, "─", border);
		canvas.put(p.x + BOX_W - 1, p.y + BOX_H - 1, "┘", border);
	}
	for (const x of exits) canvas.put(x.x, x.y, "├", canvas.cells[x.y]?.[x.x]?.tone ?? "plain");
	for (const a of arrows) canvas.put(a.x, a.y, "▶", a.tone);
	return { width: canvas.width, height: canvas.height, cells: canvas.cells, nodes: shown.length };
}

function paint(tone: Tone, text: string, style: GraphStyle): string {
	switch (tone) {
		case "accent":
			return style.accent(text);
		case "error":
			return style.error(text);
		case "muted":
			return style.muted(text);
		case "bold":
			return style.bold(text);
		default:
			return text;
	}
}

/** Rows `y .. y+height` and columns `x .. x+width` of the canvas, padded to exactly `width` columns. */
export function viewport(canvas: GraphCanvas, x: number, y: number, width: number, height: number, style: GraphStyle): string[] {
	const rows: string[] = [];
	for (let r = 0; r < height; r++) {
		const line = canvas.cells[y + r];
		let out = "";
		let run = "";
		let runTone: Tone = "plain";
		for (let c = 0; c < width; c++) {
			const cell = line?.[x + c];
			let ch = cell?.ch ?? " ";
			// Half of a wide character at either edge of the window is shown as a space.
			if (ch === "" && c === 0) ch = " ";
			if (ch !== "" && charWidth(ch) === 2 && c === width - 1) ch = " ";
			const tone = cell?.tone ?? "plain";
			if (tone !== runTone) {
				out += paint(runTone, run, style);
				run = "";
				runTone = tone;
			}
			run += ch;
		}
		rows.push(out + paint(runTone, run, style));
	}
	return rows;
}

export interface GraphTabInput {
	snapshot: Snapshot | undefined;
	scrollX: number;
	scrollY: number;
	width: number;
	height: number;
}

export interface GraphTabOutput {
	rows: string[];
	/** Scroll actually used, clamped to the graph. */
	scrollX: number;
	scrollY: number;
	pageW: number;
	pageH: number;
}

export const GRAPH_FOOTER = " ←→/hl ↑↓/jk scroll · H/L PgUp/PgDn page · g top-left · Tab next view · q/esc close";

export function renderGraphTab(
	input: GraphTabInput,
	style: GraphStyle,
	fit: (text: string, width: number) => string,
): GraphTabOutput {
	const { width, height } = input;
	const pageH = Math.max(1, height - 2);
	const footer = fit(style.muted(GRAPH_FOOTER), width);
	if (!input.snapshot) {
		const rows = [fit(style.bold(" Exploration graph"), width), fit(" ARTEX: this task was deleted.", width)];
		while (rows.length < height - 1) rows.push(fit("", width));
		return { rows: [...rows, footer].slice(0, height), scrollX: 0, scrollY: 0, pageW: width, pageH };
	}
	const canvas = buildGraphCanvas(input.snapshot);
	const scrollX = Math.max(0, Math.min(input.scrollX, canvas.width - width));
	const scrollY = Math.max(0, Math.min(input.scrollY, canvas.height - pageH));
	const pos = `x ${scrollX + 1}-${Math.min(canvas.width, scrollX + width)}/${canvas.width} · y ${scrollY + 1}-${Math.min(canvas.height, scrollY + pageH)}/${canvas.height}`;
	const title = fit(`${style.bold(" Exploration graph")}${style.muted(` · ${canvas.nodes} nodes · ${pos} · task #${input.snapshot.goal.number} ${input.snapshot.goal.status}`)}`, width);
	return { rows: [title, ...viewport(canvas, scrollX, scrollY, width, pageH, style), footer], scrollX, scrollY, pageW: width, pageH };
}
