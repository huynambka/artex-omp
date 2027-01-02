/** @jsxImportSource @oh-my-pi/pi-tui */
// /artex config in Tern: one sheet like omp's /models hub. Settings on the left, their values in the middle, details
// on the right. Picking a value saves it at once; the sheet stays open.
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { batch, computed, type JSXNode, type KeyEvent, signal } from "@oh-my-pi/pi-tui";
import type { TspPickerColumn, TspPickerGroup, TspPickerItem, TspPickerScope } from "@oh-my-pi/pi-wire";
import { type ArtexConfig, type ConfigChange, EFFORTS, formatHeartbeat, MAX_WORKERS } from "./config";
import { EFFORT_INFO, effortsFor, filterModels, formatCost, formatTokens, HEARTBEAT_CHOICES, type ModelEntry } from "./pickers";
import type { Role } from "./store";

type Section = `${Role}.model` | `${Role}.effort` | "workers" | "heartbeat";

const SECTIONS: Array<{ id: Section; label: string; icon: string; group: string }> = [
	{ id: "planner.model", label: "Model", icon: "cpu", group: "Planner" },
	{ id: "planner.effort", label: "Effort", icon: "brain", group: "Planner" },
	{ id: "worker.model", label: "Model", icon: "cpu", group: "Worker" },
	{ id: "worker.effort", label: "Effort", icon: "brain", group: "Worker" },
	{ id: "workers", label: "Parallel workers", icon: "users", group: "Engine" },
	{ id: "heartbeat", label: "Heartbeat", icon: "clock", group: "Engine" },
];
const ABOUT: Record<"effort" | "workers" | "heartbeat", string> = {
	effort: "How much the model thinks before it answers. Only the levels its model accepts are listed.",
	workers: "Workers running at the same time in each task. A change applies whenever a worker slot frees up.",
	heartbeat: "The planner runs when nothing else woke it for this long.",
};
const MODEL_COLUMNS: TspPickerColumn[] = [
	{ id: "ctx", head: "Ctx", format: "num", priority: 1 },
	{ id: "price", head: "$/M", format: "price", priority: 2 },
];
/** Row of the value that is not set: the session's model, or the model's own effort. */
const UNSET = "default";
const ALL = "all";

interface Listing {
	items: TspPickerItem[];
	order: Array<string | TspPickerGroup>;
	current: string;
}

export interface ConfigHubInput {
	models: ModelEntry[];
	session: ModelEntry | undefined;
	config: ArtexConfig;
	/** Save one change and return the new config. */
	save(change: ConfigChange): ArtexConfig;
}

export async function showConfigHub(ctx: ExtensionContext, input: ConfigHubInput): Promise<void> {
	const { models, session } = input;
	const byKey = new Map(models.map(m => [m.key, m]));
	const providers = [...new Set(models.map(m => m.provider))].sort();
	const config = signal(input.config);
	const section = signal<Section>("planner.model");
	const provider = signal(ALL);
	const query = signal("");
	const focus = signal<"list" | "scopes">("list");
	/** The highlighted row; undefined is the value in use. */
	const highlighted = signal<string | undefined>(undefined);

	const roleOf = (id: Section): Role => (id.startsWith("planner") ? "planner" : "worker");
	const modelOf = (role: Role): ModelEntry | undefined => {
		const key = config()[role].model;
		return key ? byKey.get(key) : session;
	};
	const usedBy = (key: string | undefined) => (["planner", "worker"] as const).filter(role => config()[role].model === key);

	const modelItems = computed((): TspPickerItem[] => [
		{ id: UNSET, label: "Session model", icon: "message-square", detail: session?.key, chips: usedBy(undefined).map(text => ({ text, on: true })) },
		...models.map(m => ({
			id: m.key,
			label: m.key,
			mono: true,
			mark: { text: m.provider.slice(0, 2), seed: m.provider, icon: `provider:${m.provider}` },
			facts: { ctx: formatTokens(m.contextWindow), price: formatCost(m.cost).replace("$", "") },
			chips: usedBy(m.key).map(text => ({ text, on: true })),
			...(m.cost && m.cost.input === 0 && m.cost.output === 0 ? { badges: [{ text: "free", tone: "success" as const }] } : {}),
		})),
	]);

	const modelListing = (role: Role): Listing => {
		const found = filterModels(models, query()).filter(m => provider() === ALL || m.provider === provider());
		const order: Listing["order"] = query() || provider() !== ALL ? [] : [{ group: "session", label: "Follow the session" }, UNSET];
		// Grouped by everything before the model's own name: a gateway's keys name the upstream too (`magpie/claude/…`).
		const groups = Map.groupBy(found, m => m.key.slice(0, m.key.lastIndexOf("/")));
		for (const [name, own] of groups) order.push({ group: name, label: name, count: own.length }, ...own.map(m => m.key));
		return { items: modelItems(), order, current: config()[role].model ?? UNSET };
	};

	/** A short fixed list, narrowed by the query. */
	const choices = (items: TspPickerItem[], current: string): Listing => {
		const words = query().toLowerCase().split(/\s+/).filter(Boolean);
		return { items, order: items.filter(i => words.every(w => `${i.label} ${i.detail ?? ""}`.toLowerCase().includes(w))).map(i => i.id), current };
	};

	const listing = computed((): Listing => {
		const id = section();
		if (id === "planner.model" || id === "worker.model") return modelListing(roleOf(id));
		if (id === "workers") {
			const items = Array.from({ length: MAX_WORKERS }, (_, i) => ({ id: String(i + 1), label: `${i + 1} worker${i === 0 ? "" : "s"}` }));
			return choices(items, String(config().workers));
		}
		if (id === "heartbeat") {
			const seconds = [...new Set([...HEARTBEAT_CHOICES, config().heartbeatSeconds])].sort((a, b) => a - b);
			return choices(seconds.map(s => ({ id: String(s), label: formatHeartbeat(s) })), String(config().heartbeatSeconds));
		}
		const role = roleOf(id);
		const levels = effortsFor(modelOf(role)).map(level => ({
			id: level,
			label: level,
			detail: EFFORT_INFO[level],
			facts: { depth: EFFORTS.indexOf(level) / (EFFORTS.length - 1) },
		}));
		return choices([{ id: UNSET, label: "default", detail: "Model's own default" }, ...levels], config()[role].effort ?? UNSET);
	});
	const rows = computed(() => listing().order.filter((o): o is string => typeof o === "string"));
	const selected = (): string | null => {
		const ids = rows();
		return [highlighted(), listing().current].find(id => id !== undefined && ids.includes(id)) ?? ids[0] ?? null;
	};
	const hits = computed(() => {
		const words = query().toLowerCase().split(/\s+/).filter(Boolean);
		if (words.length === 0) return undefined;
		const labels = new Map(listing().items.map(i => [i.id, String(i.label).toLowerCase()]));
		return Object.fromEntries(
			rows().map(id => {
				const label = labels.get(id) ?? "";
				return [id, words.filter(w => label.includes(w)).map(w => [label.indexOf(w), label.indexOf(w) + w.length] as const)];
			}),
		);
	});

	const open = (id: string) =>
		batch(() => {
			section.set(id as Section);
			query.set("");
			highlighted.set(undefined);
		});
	const step = (by: number) => {
		const at = SECTIONS.findIndex(s => s.id === section());
		open(SECTIONS[(at + by + SECTIONS.length) % SECTIONS.length]!.id);
	};
	const search = (text: string) =>
		batch(() => {
			query.set(text);
			highlighted.set(text ? rows()[0] : undefined);
			focus.set("list");
		});
	const pick = (id: string | null) => {
		if (id === null) return;
		const at = section();
		const value = id === UNSET ? undefined : id;
		let change: ConfigChange;
		if (at === "workers" || at === "heartbeat") change = { kind: at, value: Number(id) };
		else if (at.endsWith(".model")) change = { kind: "model", role: roleOf(at), value };
		else change = { kind: "effort", role: roleOf(at), value: EFFORTS.find(e => e === value) };
		batch(() => {
			config.set(input.save(change));
			highlighted.set(id);
		});
	};

	const preview = (): JSXNode => {
		const id = section();
		const row = selected();
		if (id === "workers" || id === "heartbeat" || id.endsWith(".effort")) {
			const kind = id === "workers" || id === "heartbeat" ? id : "effort";
			const item = listing().items.find(i => i.id === row);
			return [
				<text key="title" role="omp.picker.title" text={String(item?.label ?? "")} />,
				kind === "effort" ? <kv key="facts" items={[{ k: "Model", v: modelOf(roleOf(id))?.key ?? "unknown" }]} /> : null,
				<text key="about" spans={[{ t: ABOUT[kind], s: "muted" }]} wrap="word" />,
			];
		}
		const model = row === UNSET ? session : row ? byKey.get(row) : undefined;
		if (!model) return <text key="none" spans={[{ t: "No model selected.", s: "muted" }]} />;
		const facts = [
			{ k: "Context", v: model.contextWindow?.toLocaleString("en-US") },
			{ k: "Max output", v: model.maxTokens?.toLocaleString("en-US") },
			{ k: "Price", v: model.cost ? `$${+model.cost.input.toFixed(3)} in · $${+model.cost.output.toFixed(3)} out per M` : undefined },
			{ k: "Reasoning", v: model.reasoning ? model.efforts.join(" · ") || "yes" : "no" },
			{ k: "Input", v: model.vision ? "text · image" : "text" },
		].flatMap(f => (f.v === undefined ? [] : [{ k: f.k, v: f.v }]));
		return [
			<text key="title" role="omp.picker.title" text={model.name} />,
			<text key="id" spans={[{ t: model.key, s: "mono" }]} truncate="middle" />,
			row === UNSET ? <text key="session" spans={[{ t: "Whatever model the omp session uses.", s: "muted" }]} wrap="word" /> : null,
			<kv key="facts" items={facts} />,
		];
	};

	const onKey = (key: KeyEvent): boolean => {
		if (key.kind === "release") return false;
		if (key.id === "tab" || key.id === "shift+tab") {
			step(key.id === "tab" ? 1 : -1);
			return true;
		}
		if (key.id === "left" || key.id === "right") {
			focus.set(key.id === "left" ? "scopes" : "list");
			return true;
		}
		if (focus() === "scopes" && (key.id === "up" || key.id === "down")) {
			step(key.id === "up" ? -1 : 1);
			return true;
		}
		if (focus() === "scopes" && key.id === "enter") {
			focus.set("list");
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

	await ctx.ui.custom<undefined>(
		(_ui, _theme, _keys, done) => (
			<picker
				title="ARTEX config"
				icon="settings"
				noun={() => (section().endsWith(".model") ? "models" : "choices")}
				size="lg"
				layout="rows"
				preview="side"
				subtitle={() => {
					const at = SECTIONS.find(s => s.id === section())!;
					return `${at.group} · ${at.label}`;
				}}
				placeholder="Search…"
				query={query}
				scopes={() => SECTIONS.map((s): TspPickerScope => (s.id === "workers" ? { ...s, count: config().workers } : s))}
				scope={section}
				tabs={() =>
					section().endsWith(".model") && providers.length > 1
						? [{ id: ALL, label: "All", count: models.length }, ...providers.map(p => ({ id: p, label: p, count: models.filter(m => m.provider === p).length }))]
						: undefined
				}
				tab={() => (section().endsWith(".model") && providers.length > 1 ? provider() : undefined)}
				columns={() => (section().endsWith(".model") ? MODEL_COLUMNS : section().endsWith(".effort") ? [{ id: "depth", format: "bar" }] : [])}
				items={() => listing().items}
				order={() => listing().order}
				hits={hits}
				selected={selected}
				current={() => [listing().current]}
				total={() => listing().items.length}
				empty={() => `Nothing matches "${query()}"`}
				focus={focus}
				actions={() => [
					{ id: "next", label: "Next setting", keys: ["tab"] },
					{ id: "close", label: query() ? "Clear search" : "Close", keys: ["esc"], end: true },
					{ id: "use", label: "Use", keys: ["enter"], primary: true, ...(selected() === null ? { disabled: true as const } : {}) },
				]}
				onKey={onKey}
				onSelect={id => batch(() => (highlighted.set(id), focus.set("list")))}
				onActivate={pick}
				onAction={(act, event) => {
					if (act === "scope" && event.value) open(event.value);
					else if (act === "tab" && event.value) batch(() => (provider.set(event.value!), highlighted.set(undefined)));
					else if (act === "next") step(1);
					else if (act === "use") pick(selected());
					else if (act === "clear" || (act === "close" && query())) search("");
					else if (act === "close") done(undefined);
				}}
			>
				{preview}
			</picker>
		),
		{ overlay: true, fullscreen: true },
	);
}
