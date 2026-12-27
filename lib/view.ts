import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { agentRows } from "./agent-state";
import { type ShowStyle, renderShow, renderTabBar, type ShowTab } from "./agents-view";
import type { Engine } from "./engine";
import { nativeShowSupported, showNative } from "./native-view";
import { renderGraphTab } from "./graph-ascii";
import type { GraphStore } from "./store";
import { agentTranscript, TranscriptReader } from "./transcript";

function fitAnsi(text: string, width: number): string {
	if (width <= 0) return "";
	const cut = visibleWidth(text) > width ? truncate(text, width) : text;
	return cut + " ".repeat(Math.max(0, width - visibleWidth(cut)));
}

/** Fullscreen view with two tabs: agents + transcript, and the exploration graph. Tern draws it natively, other terminals as rows. */
export async function showArtex(ctx: ExtensionContext, store: GraphStore, engine: Engine): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify("ARTEX: /artex show needs the TUI", "warning");
		return;
	}
	if (nativeShowSupported()) return showNative(ctx, store, engine);
	await ctx.ui.custom<undefined>(
		(ui, theme, _keys, done) => {
			const reader = new TranscriptReader();
			/** Selected row key; undefined follows the top row (running agents come first). */
			let selected: string | undefined;
			let cursor = 0;
			let count = 0;
			let scroll = 0;
			let page = 1;
			let follow = true;
			/** Index chosen by a key press, resolved to a row key on the next render. */
			let pick: number | undefined;
			let tab: ShowTab = "agents";
			// Graph tab scroll and page size (columns, rows).
			let gx = 0;
			let gy = 0;
			let gPageW = 1;
			let gPageH = 1;
			const timer = ctx.setInterval(() => ui.requestRender(), 1000);
			const style: ShowStyle = {
				accent: s => theme.fg("accent", s),
				muted: s => theme.fg("muted", s),
				bold: s => theme.bold(s),
				error: s => theme.fg("error", s),
				select: s => theme.inverse(s),
			};
			const select = (index: number) => {
				cursor = Math.max(0, Math.min(index, count - 1));
				selected = undefined;
				follow = true;
				scroll = 0;
				pick = cursor;
			};
			return {
				render(width: number): string[] {
					// The host keeps its status line below fullscreen views; leave that row free. One row for the tabs.
					const height = Math.max(4, ui.size().rows - 2);
					const bar = renderTabBar(tab, width, style, fitAnsi);
					if (tab === "graph") {
						const out = renderGraphTab({ snapshot: store.snapshot(), scrollX: gx, scrollY: gy, width, height }, style, fitAnsi);
						gx = out.scrollX;
						gy = out.scrollY;
						gPageW = out.pageW;
						gPageH = out.pageH;
						return [bar, ...out.rows];
					}
					const goal = store.getGoal();
					const agents = goal ? agentRows(store.listRuns(), store.listNodes({ kind: "intent" }), engine.agents()) : [];
					count = agents.length;
					if (pick !== undefined) {
						selected = agents[pick]?.key;
						pick = undefined;
					}
					const found = selected ? agents.findIndex(a => a.key === selected) : -1;
					cursor = found >= 0 ? found : 0;
					const row = agents[cursor];
					const transcript = goal && row ? agentTranscript(ctx.cwd, goal.id, row.key, row.runs, reader) : [];
					const out = renderShow(
						{ goal, agents, cursor, transcript, scroll, follow, width, height, now: Date.now() },
						style,
						fitAnsi,
					);
					scroll = out.scroll;
					page = Math.max(1, out.page);
					return [bar, ...out.rows];
				},
				handleInput(data: string): void {
					if (data === "\t" || data === "1" || data === "2") {
						tab = data === "1" ? "agents" : data === "2" ? "graph" : tab === "agents" ? "graph" : "agents";
						ui.requestRender();
						return;
					}
					if (data === "q" || data === "\x1b" || data === "\x03") {
						done(undefined);
						return;
					}
					if (tab === "graph") {
						const stepX = 4;
						switch (data) {
							case "h":
							case "\x1b[D":
							case "\x1bOD":
								gx = Math.max(0, gx - stepX);
								break;
							case "l":
							case "\x1b[C":
							case "\x1bOC":
								gx += stepX;
								break;
							case "H":
								gx = Math.max(0, gx - Math.floor(gPageW / 2));
								break;
							case "L":
								gx += Math.floor(gPageW / 2);
								break;
							case "k":
							case "\x1b[A":
							case "\x1bOA":
								gy = Math.max(0, gy - 1);
								break;
							case "j":
							case "\x1b[B":
							case "\x1bOB":
								gy += 1;
								break;
							case "\x1b[5~":
								gy = Math.max(0, gy - gPageH);
								break;
							case "\x1b[6~":
								gy += gPageH;
								break;
							case "g":
							case "\x1b[H":
							case "\x1b[1~":
								gx = 0;
								gy = 0;
								break;
							default:
								return;
						}
						ui.requestRender();
						return;
					}
					switch (data) {
						case "j":
						case "\x1b[B":
						case "\x1bOB":
							select(cursor + 1);
							break;
						case "k":
						case "\x1b[A":
						case "\x1bOA":
							select(cursor - 1);
							break;
						case "\x1b[6~":
						case "J":
							follow = false;
							scroll += data === "J" ? 1 : page;
							break;
						case "\x1b[5~":
						case "K":
							follow = false;
							scroll = Math.max(0, scroll - (data === "K" ? 1 : page));
							break;
						case "g":
							follow = false;
							scroll = 0;
							break;
						case "G":
							follow = true;
							break;
						default:
							return;
					}
					ui.requestRender();
				},
				dispose(): void {
					ctx.clearTimer(timer);
				},
			};
		},
		{ overlay: true, fullscreen: true },
	);
}
