import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { agentRows } from "./agent-state";
import { type ShowStyle, renderShow } from "./agents-view";
import type { Engine } from "./engine";
import type { GraphStore } from "./store";
import { TranscriptReader, transcriptFile } from "./transcript";

export function fitAnsi(text: string, width: number): string {
	if (width <= 0) return "";
	const cut = visibleWidth(text) > width ? truncate(text, width) : text;
	return cut + " ".repeat(Math.max(0, width - visibleWidth(cut)));
}

/** Fullscreen view: ARTEX subagents top-left, the selected agent's transcript on the right. */
export async function showArtex(ctx: ExtensionContext, store: GraphStore, engine: Engine): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify("ARTEX: /artex show needs the TUI", "warning");
		return;
	}
	await ctx.ui.custom<undefined>(
		(ui, theme, _keys, done) => {
			const reader = new TranscriptReader();
			/** Selected run token; undefined follows the newest agent. */
			let selected: string | undefined;
			let cursor = 0;
			let count = 0;
			let scroll = 0;
			let page = 1;
			let follow = true;
			/** Index chosen by a key press, resolved to a run token on the next render. */
			let pick: number | undefined;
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
					const goal = store.getGoal();
					const agents = goal ? agentRows(store.listRuns(), store.listNodes({ kind: "intent" }), engine.agents()) : [];
					count = agents.length;
					if (pick !== undefined) {
						selected = agents[pick]?.run.token;
						pick = undefined;
					}
					const found = selected ? agents.findIndex(a => a.run.token === selected) : -1;
					cursor = found >= 0 ? found : Math.max(0, agents.length - 1);
					const row = agents[cursor];
					const transcript =
						goal && row?.run.agent_id ? reader.read(transcriptFile(ctx.cwd, goal.id, row.run.agent_id)) : [];
					// The host keeps its status line below fullscreen views; leave that row free.
					const height = Math.max(4, ui.size().rows - 1);
					const out = renderShow(
						{ goal, agents, cursor, transcript, scroll, follow, width, height, now: Date.now() },
						style,
						fitAnsi,
					);
					scroll = out.scroll;
					page = Math.max(1, out.page);
					return out.rows;
				},
				handleInput(data: string): void {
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
						case "q":
						case "\x1b":
						case "\x03":
							done(undefined);
							return;
					}
					ui.requestRender();
				},
				dispose(): void {
					ctx.clearTimer(timer);
				},
			};
		},
		{ fullscreen: true },
	);
}
