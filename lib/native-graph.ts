// The exploration graph for Tern: HTML boxes placed by a generated stylesheet (Tern's `el` nodes take classes, not
// inline styles, and no SVG). Pure: snapshot in, class names and CSS out; native-view.tsx draws it.
import { computeGrid, type DrawnKind, drawnEdges, visibleNodes } from "./graph-layout";
import type { GraphNode, Snapshot } from "./store";

const NODE_W = 240;
const NODE_H = 108;
const COL_W = 330;
const ROW_H = 128;
const PAD = 16;
/** An edge turns this far before its target, so edges that skip a column run straight until then. */
const TURN = 42;
const ARROW = 6;

export interface NativeGraph {
	nodes: Array<{ node: GraphNode; place: string }>;
	/** Each edge is one straight line, or two rounded corners that meet halfway. */
	edges: Array<{ key: string; kind: DrawnKind; live: boolean; parts: string[] }>;
	/** Rules for the canvas size and every `place`/`parts` class. */
	css: string;
}

function rule(name: string, left: number, top: number, width: number, height: number): string {
	return `.${name}{left:${left}px;top:${top}px;width:${width}px;height:${height}px}`;
}

export function nativeGraph(snapshot: Snapshot): NativeGraph {
	const shown = visibleNodes(snapshot);
	const drawn = drawnEdges(snapshot, new Set(shown.map(n => n.id)));
	const grid = computeGrid(
		shown.map(n => n.id),
		drawn,
	);
	const at = new Map<string, { x: number; y: number }>();
	let width = 0;
	let height = 0;
	for (const [id, p] of grid) {
		const x = PAD + p.col * COL_W;
		const y = PAD + p.row * ROW_H;
		at.set(id, { x, y });
		width = Math.max(width, x + NODE_W + PAD);
		height = Math.max(height, y + NODE_H + PAD);
	}
	const css = [`.ax-canvas{width:${width}px;height:${height}px}`];
	const nodes = shown.map((node, i) => {
		const p = at.get(node.id)!;
		css.push(rule(`ax-n${i}`, p.x, p.y, NODE_W, NODE_H));
		return { node, place: `ax-n${i}` };
	});
	const running = new Set(shown.filter(n => n.kind === "intent" && n.status === "running").map(n => n.id));
	const edges = drawn.map((e, i) => {
		const s = at.get(e.source)!;
		const t = at.get(e.target)!;
		// Edges only ever point to a later column: a node links to nodes that existed before it.
		const sx = s.x + NODE_W;
		const sy = s.y + NODE_H / 2;
		const tx = t.x - ARROW;
		const ty = t.y + NODE_H / 2;
		const name = `ax-e${i}`;
		const edge = { key: e.id, kind: e.kind, live: running.has(e.target) };
		if (sy === ty) {
			css.push(rule(name, sx, ty - 1, tx - sx, 2));
			return { ...edge, parts: [`${name} ax-line ax-tip`] };
		}
		// Lines are 2px borders centred on the path; the corners meet at the middle height.
		const turn = tx - TURN;
		const middle = (sy + ty) / 2;
		const dir = ty > sy ? "down" : "up";
		const box = (suffix: string, left: number, right: number, y1: number, y2: number) =>
			css.push(rule(`${name}${suffix}`, left, Math.min(y1, y2), right - left, Math.abs(y2 - y1)));
		box("a", sx, turn + 1, dir === "down" ? sy - 1 : sy + 1, middle);
		box("b", turn - 1, tx, middle, dir === "down" ? ty + 1 : ty - 1);
		return { ...edge, parts: [`${name}a ax-out-${dir}`, `${name}b ax-in-${dir} ax-tip`] };
	});
	return { nodes, edges, css: css.join("\n") };
}

/** Static look of /artex show in Tern. Theme variables are Tern's, with fallbacks. */
export const NATIVE_CSS = `
.ax{display:flex;flex-direction:column;gap:12px;padding:12px 16px;font-size:13px;min-width:0}
.ax-bar{display:flex;align-items:center;gap:12px;min-width:0}
.ax-goal{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
.ax-body{display:flex;align-items:flex-start;gap:20px;min-width:0}
.ax-agents{position:sticky;top:12px;flex:none;width:280px;max-height:80vh;overflow-y:auto;display:flex;flex-direction:column;gap:2px}
.ax-group{padding:8px 10px 4px;font-size:11px;color:var(--t3,GrayText)}
.ax-agent{display:flex;flex-direction:column;gap:2px;padding:7px 10px;border-radius:8px;cursor:pointer;min-width:0}
.ax-agent:hover{background:var(--l1,rgb(127 127 127 / 8%))}
.ax-agent.sel{background:rgb(from var(--accent,#5b8dff) r g b / 14%)}
.ax-row{display:flex;align-items:center;gap:7px;min-width:0}
.ax-name{flex:1;font-weight:600}
.ax-sub{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:var(--t3,GrayText)}
.ax-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:10px}
.ax-goals{display:flex;flex-direction:column;gap:10px;max-width:960px;min-width:0}
.ax-goalrow{display:flex;flex-direction:column;gap:6px;padding:9px 12px;border-radius:8px;min-width:0}
.ax-goalrow.pick{cursor:pointer}
.ax-goalrow.pick:hover{background:var(--l1,rgb(127 127 127 / 8%))}
.ax-goalrow.sel{background:rgb(from var(--accent,#5b8dff) r g b / 14%)}
.ax-goaltext{flex:1;min-width:0;font-weight:600}
.ax-num{flex:none;color:var(--t3,GrayText);font-variant-numeric:tabular-nums}
.ax-dot{flex:none;width:8px;height:8px;border-radius:50%;background:var(--ax-c,var(--t3,GrayText))}
.ax-scroll{overflow-x:auto;padding-bottom:8px}
.ax-canvas{position:relative}
.ax-node,.ax-line,.ax-out-down,.ax-out-up,.ax-in-down,.ax-in-up{position:absolute;box-sizing:border-box}
.ax-node{z-index:1;display:flex;flex-direction:column;gap:5px;padding:9px 11px;border:1px solid rgb(127 127 127 / 28%);border-radius:10px;background:light-dark(#fff,#1d1d1f);overflow:hidden}
.ax-node.running{border-color:var(--accent,#5b8dff);box-shadow:0 0 0 1px var(--accent,#5b8dff)}
.ax-text{flex:1;min-height:0;overflow:hidden;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;font-size:12px;line-height:16px;max-height:48px;color:var(--t2,inherit)}
.ax-foot{display:flex;justify-content:space-between;gap:8px;font-size:11px;color:var(--ax-c,var(--t3,GrayText))}
.ax-goal-k{--ax-k:var(--lane-2,light-dark(#2fae74,#3ecf8e))}
.ax-subgoal-k{--ax-k:var(--lane-3,light-dark(#d6457f,#ff7eb0))}
.ax-intent-k{--ax-k:var(--lane-0,light-dark(#3d6fff,#5b8dff))}
.ax-fact-k{--ax-k:var(--lane-5,light-dark(#d98a0b,#f5b13d))}
.ax-hint-k{--ax-k:var(--lane-1,light-dark(#a86af4,#b98cff))}
.ax-digest-k{--ax-k:var(--lane-4,light-dark(#16a3c4,#35c7e6))}
.ax-kind{font-weight:600;color:var(--ax-k)}
.ax-id{margin-left:auto;font-size:11px;color:var(--t3,GrayText)}
.running{--ax-c:var(--accent,#5b8dff)}
.done,.achieved,.met{--ax-c:light-dark(#1f8f5c,#3ecf8e)}
.failed,.blocked{--ax-c:light-dark(#d13438,#ff6b6b)}
.interrupted,.stopped{--ax-c:light-dark(#b26a00,#f5b13d)}
.ax-edge{color:var(--ax-e);opacity:.6}
.ax-edge.live{opacity:1}
.ax-edge.live>*{border-style:dashed}
.ax-spawns,.ax-summarizes{--ax-e:var(--lane-2,light-dark(#2fae74,#3ecf8e))}
.ax-yields{--ax-e:var(--lane-5,light-dark(#d98a0b,#f5b13d))}
.ax-derived_from{--ax-e:var(--lane-0,light-dark(#3d6fff,#5b8dff))}
.ax-informs{--ax-e:var(--lane-1,light-dark(#a86af4,#b98cff))}
.ax-line,.ax-out-down,.ax-out-up,.ax-in-down,.ax-in-up{border:0 solid currentColor}
.ax-line{border-top-width:2px}
.ax-out-down{border-top-width:2px;border-right-width:2px;border-top-right-radius:10px}
.ax-out-up{border-bottom-width:2px;border-right-width:2px;border-bottom-right-radius:10px}
.ax-in-down{border-bottom-width:2px;border-left-width:2px;border-bottom-left-radius:10px}
.ax-in-up{border-top-width:2px;border-left-width:2px;border-top-left-radius:10px}
.ax-tip::after{content:"";position:absolute;right:-${ARROW}px;border:5px solid transparent;border-left:${ARROW}px solid currentColor;border-right:0}
.ax-line.ax-tip::after,.ax-in-up.ax-tip::after{top:-6px}
.ax-in-down.ax-tip::after{bottom:-6px}
`;
