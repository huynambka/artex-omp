/** @jsxImportSource @oh-my-pi/pi-tui */
// /artex history in Tern: every task of the project on one sheet, with the selected one's results on the right.
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { batch, computed, type JSXNode, type KeyEvent, signal } from "@oh-my-pi/pi-tui";
import { installNativeStylesheet } from "@oh-my-pi/pi-tui/native/stylesheets";
import type { TspPickerGroup, TspPickerItem } from "@oh-my-pi/pi-wire";
import { NATIVE_CSS } from "./native-graph";
import { changed, GoalList, statusTone } from "./native-view";
import { filterTasks, TASK_GROUPS, taskGroup } from "./results";
import type { TaskSummary } from "./store";
import type { TaskManager } from "./tasks";

export type HistoryPick = { act: "open" | "remove"; id: string };

const label = (task: TaskSummary) => `#${task.number} ${task.prompt.replace(/\s+/g, " ").trim()}`;

function item(task: TaskSummary): TspPickerItem {
	const tone = statusTone(task.status);
	return {
		id: task.id,
		label: label(task),
		dot: tone,
		badges: [{ text: task.status, tone }],
		facts: { goals: `${task.goals_met}/${task.goals_total}`, when: new Date(task.created_at).toLocaleString([], { dateStyle: "short", timeStyle: "short" }) },
	};
}

/** Resolves to what the user chose, or undefined when closed. `at` is the task highlighted first. */
export async function showHistoryNative(ctx: ExtensionContext, tasks: TaskManager, at?: string): Promise<HistoryPick | undefined> {
	installNativeStylesheet("artex", NATIVE_CSS);
	const all = changed(tasks.list());
	const query = signal("");
	const highlighted = signal<string | undefined>(at);

	const groups = computed(() => {
		const byGroup = Map.groupBy(filterTasks(all.get(), query()), t => taskGroup(t.status));
		return TASK_GROUPS.flatMap(name => {
			const own = byGroup.get(name);
			return own ? [{ name, own }] : [];
		});
	});
	const order = computed(() => groups().flatMap(({ name, own }): Array<string | TspPickerGroup> => [{ group: name, label: name, count: own.length }, ...own.map(t => t.id)]));
	const rows = computed(() => groups().flatMap(g => g.own.map(t => t.id)));
	const selected = (): string | null => {
		const id = highlighted();
		return id !== undefined && rows().includes(id) ? id : (rows()[0] ?? null);
	};
	const hits = computed(() => {
		const words = query().toLowerCase().split(/\s+/).filter(Boolean);
		if (words.length === 0) return undefined;
		return Object.fromEntries(
			all.get().map(t => {
				const text = label(t).toLowerCase();
				return [t.id, words.filter(w => text.includes(w)).map(w => [text.indexOf(w), text.indexOf(w) + w.length] as const)];
			}),
		);
	});
	const snapshotOf = (id: string | null) => (id === null ? undefined : tasks.store(id)?.snapshot());
	const shown = changed(snapshotOf(selected()));
	const refresh = () => {
		all.set(tasks.list());
		shown.set(snapshotOf(selected()));
	};
	const highlight = (id: string) => {
		highlighted.set(id);
		refresh();
	};
	const search = (text: string) => {
		batch(() => {
			query.set(text);
			highlighted.set(undefined);
		});
		refresh();
	};

	const onKey = (key: KeyEvent, done: (pick: HistoryPick | undefined) => void): boolean => {
		if (key.kind === "release") return false;
		if (key.id === "delete") {
			const id = selected();
			if (id !== null) done({ act: "remove", id });
			return true;
		}
		if (key.id === "backspace") {
			if (query()) search([...query()].slice(0, -1).join(""));
			return true;
		}
		if (key.text && key.text >= " " && (query() || key.text.trim())) {
			search(query() + key.text);
			return true;
		}
		return false;
	};
	const preview = (): JSXNode => {
		const snapshot = shown.get();
		return snapshot ? <GoalList snapshot={snapshot} /> : <text key="none" spans={[{ t: "No task selected.", s: "muted" }]} />;
	};

	const timer = ctx.setInterval(refresh, 1000);
	try {
		return await ctx.ui.custom<HistoryPick | undefined>(
			(_ui, _theme, _keys, done) => (
				<picker
					title="ARTEX history"
					icon="history"
					noun="tasks"
					size="lg"
					layout="rows"
					preview="side"
					placeholder="Search…"
					query={query}
					columns={[
						{ id: "goals", head: "Goals" },
						{ id: "when", head: "Started", format: "dim", priority: 1 },
					]}
					items={() => all.get().map(item)}
					order={order}
					hits={hits}
					selected={selected}
					total={() => all.get().length}
					empty={() => `Nothing matches "${query()}"`}
					actions={() => {
						const none = selected() === null ? { disabled: true as const } : {};
						return [
							{ id: "remove", label: "Delete", keys: ["delete"], danger: true, ...none },
							{ id: "close", label: query() ? "Clear search" : "Close", keys: ["esc"], end: true },
							{ id: "open", label: "Open", keys: ["enter"], primary: true, ...none },
						];
					}}
					onKey={key => onKey(key, done)}
					onSelect={highlight}
					onActivate={id => done({ act: "open", id })}
					onAction={act => {
						const id = selected();
						if ((act === "open" || act === "remove") && id !== null) done({ act, id });
						else if (act === "clear" || (act === "close" && query())) search("");
						else if (act === "close") done(undefined);
					}}
				>
					{preview}
				</picker>
			),
			{ overlay: true, fullscreen: true },
		);
	} finally {
		ctx.clearTimer(timer);
	}
}
