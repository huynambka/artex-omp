import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Engine } from "./engine";
import { renderRows, type ViewStyle } from "./render";
import type { GraphStore } from "./store";

export function fitAnsi(text: string, width: number): string {
	if (width <= 0) return "";
	const cut = visibleWidth(text) > width ? truncate(text, width) : text;
	return cut + " ".repeat(Math.max(0, width - visibleWidth(cut)));
}

export async function showArtex(ctx: ExtensionContext, store: GraphStore, engine: Engine): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify("ARTEX: /artex show cần TUI", "warning");
		return;
	}
	await ctx.ui.custom<undefined>(
		(ui, theme, _keys, done) => {
			let cursor = 0;
			const timer = ctx.setInterval(() => ui.requestRender(), 1000);
			const style: ViewStyle = {
				accent: s => theme.fg("accent", s),
				muted: s => theme.fg("muted", s),
				bold: s => theme.bold(s),
				select: s => theme.inverse(s),
			};
			return {
				render(width: number): string[] {
					// The host keeps its status line below fullscreen views; leave that row free.
					const height = Math.max(3, ui.size().rows - 1);
					const out = renderRows(store.snapshot(), engine.agents(), width, height, cursor, style, fitAnsi);
					cursor = out.cursor;
					return out.rows;
				},
				handleInput(data: string): void {
					switch (data) {
						case "j":
						case "\x1b[B":
						case "\x1bOB":
							cursor++;
							break;
						case "k":
						case "\x1b[A":
						case "\x1bOA":
							cursor = Math.max(0, cursor - 1);
							break;
						case "g":
						case "\x1b[H":
							cursor = 0;
							break;
						case "G":
						case "\x1b[F":
							cursor = Number.MAX_SAFE_INTEGER;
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
