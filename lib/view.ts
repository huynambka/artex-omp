import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { agentRows } from "./agent-state";
import { nextTab, type ShowExit, type ShowStyle, renderShow, renderTabBar, SHOW_TABS, type ShowTab } from "./agents-view";
import { renderGoalsTab } from "./goals-view";
import { nativeShowSupported, showNative } from "./native-view";
import { renderGraphTab } from "./graph-ascii";
import { type HistoryPick, showHistoryNative } from "./history-view";
import { ArtexError, type Goal } from "./store";
import { taskLine, taskLines, type TaskManager } from "./tasks";
import { agentTranscript, TranscriptReader } from "./transcript";

function fitAnsi(text: string, width: number): string {
	if (width <= 0) return "";
	const cut = visibleWidth(text) > width ? truncate(text, width) : text;
	return cut + " ".repeat(Math.max(0, width - visibleWidth(cut)));
}

/** Ask before a task is deleted for good. */
export function confirmRemoveTask(ctx: ExtensionContext, task: Goal): Promise<boolean> {
	return ctx.ui.confirm(`Delete ARTEX task #${task.number}?`, `${task.prompt}\nIts goals, graph, results and transcripts are deleted for good.`);
}

/** Run a change the user asked for in a view; a refusal is shown instead of closing everything. */
async function attempt(ctx: ExtensionContext, change: () => unknown): Promise<void> {
	try {
		await change();
	} catch (err) {
		if (!(err instanceof ArtexError)) throw err;
		ctx.ui.notify(err.message, "error");
	}
}

/**
 * Fullscreen view of one task: its goals with results, agents with transcripts, and the exploration graph. Tern
 * draws it natively, other terminals as rows. Goals are added and removed in omp's own dialogs, between two showings.
 */
export async function showTask(ctx: ExtensionContext, tasks: TaskManager, id: string): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify("ARTEX: /artex show needs the TUI", "warning");
		return;
	}
	let tab: ShowTab = tasks.store(id)?.getGoal()?.status === "running" ? "agents" : "goals";
	for (;;) {
		const exit = nativeShowSupported() ? await showNative(ctx, tasks, id, tab) : await showRows(ctx, tasks, id, tab);
		const store = tasks.store(id);
		const task = store?.getGoal();
		if (exit.act === "close" || !store || !task) return;
		tab = "goals";
		if (exit.act === "add") {
			const text = (await ctx.ui.input(`New goal for task #${task.number}`, "One final, verifiable result"))?.trim();
			if (text) await attempt(ctx, () => tasks.addGoal(id, text));
		} else {
			const goal = store.subgoals().find(g => g.number === exit.goal);
			if (goal && (await ctx.ui.confirm(`Remove goal ${exit.goal} of task #${task.number}?`, goal.content))) {
				await attempt(ctx, () => tasks.removeGoal(id, exit.goal));
			}
		}
	}
}

/** Every task of the project, finished ones included: open one, or delete it. */
export async function showHistory(ctx: ExtensionContext, tasks: TaskManager): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify(`ARTEX tasks:\n${taskLines(tasks.list())}`, "info");
		return;
	}
	let at: string | undefined;
	while (tasks.list().length > 0) {
		const pick = nativeShowSupported() ? await showHistoryNative(ctx, tasks, at) : await pickFromList(ctx, tasks);
		if (!pick) return;
		at = pick.id;
		if (pick.act === "open") {
			await showTask(ctx, tasks, pick.id);
			continue;
		}
		const task = tasks.store(pick.id)?.getGoal();
		if (task && (await confirmRemoveTask(ctx, task))) await attempt(ctx, () => tasks.remove(task.id));
	}
}

async function pickFromList(ctx: ExtensionContext, tasks: TaskManager): Promise<HistoryPick | undefined> {
	for (;;) {
		const all = tasks.list();
		const line = await ctx.ui.select("ARTEX history", all.map(taskLine));
		const task = all.find(t => taskLine(t) === line);
		if (!task) return undefined;
		const act = await ctx.ui.select(taskLine(task), ["Open", "Delete", "Back"]);
		if (act === "Open") return { act: "open", id: task.id };
		if (act === "Delete") return { act: "remove", id: task.id };
	}
}

function showRows(ctx: ExtensionContext, tasks: TaskManager, id: string, initial: ShowTab): Promise<ShowExit> {
	return ctx.ui.custom<ShowExit>(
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
			let tab = initial;
			const store = tasks.store(id);
			// Goals tab: selected goal (index and number), scroll and page size.
			let goalAt = 0;
			let goalNumber: number | undefined;
			let goalScroll = 0;
			let goalPage = 1;
			let goalReveal = true;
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
					if (tab === "goals") {
						const out = renderGoalsTab(
							{ snapshot: store?.snapshot(), cursor: goalAt, scroll: goalScroll, reveal: goalReveal, width, height },
							style,
							fitAnsi,
						);
						goalAt = out.cursor;
						goalNumber = out.selected;
						goalScroll = out.scroll;
						goalPage = out.page;
						goalReveal = false;
						return [bar, ...out.rows];
					}
					if (tab === "graph") {
						const out = renderGraphTab({ snapshot: store?.snapshot(), scrollX: gx, scrollY: gy, width, height }, style, fitAnsi);
						gx = out.scrollX;
						gy = out.scrollY;
						gPageW = out.pageW;
						gPageH = out.pageH;
						return [bar, ...out.rows];
					}
					const goal = store?.getGoal();
					const agents = store && goal ? agentRows(store.listRuns(), store.listNodes({ kind: "intent" }), tasks.agents(id)) : [];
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
					if (data === "\t" || data === "1" || data === "2" || data === "3") {
						tab = data === "\t" ? nextTab(tab) : (SHOW_TABS[Number(data) - 1] as ShowTab);
						ui.requestRender();
						return;
					}
					if (data === "q" || data === "\x1b" || data === "\x03") {
						done({ act: "close" });
						return;
					}
					if (tab === "goals") {
						switch (data) {
							case "a":
								done({ act: "add" });
								return;
							case "x":
							case "\x1b[3~":
								if (goalNumber !== undefined) done({ act: "remove", goal: goalNumber });
								return;
							case "j":
							case "\x1b[B":
							case "\x1bOB":
								goalAt += 1;
								goalReveal = true;
								break;
							case "k":
							case "\x1b[A":
							case "\x1bOA":
								goalAt = Math.max(0, goalAt - 1);
								goalReveal = true;
								break;
							case "\x1b[6~":
								goalScroll += goalPage;
								break;
							case "\x1b[5~":
								goalScroll = Math.max(0, goalScroll - goalPage);
								break;
							default:
								return;
						}
						ui.requestRender();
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
