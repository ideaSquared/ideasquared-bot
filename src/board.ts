// The live deploy board: one message in #ship-status, edited after every shipper report, plus one per
// environment of each product with many deployables, showing what each of them is running.
import { DurableObject } from 'cloudflare:workers';
import { BOARD_OTHER, BOARD_RETIRED, BOARD_SECTIONS, Env, SHIP_STATUS_ENV_VAR } from './config';
import { editMessage, postToChannel } from './discord';
import { MAX_COMPONENT_FIELDS, ShipOutcome, ShipReport, joinWithin } from './ship';

export type BoardBindings = { SHIP_BOARD?: DurableObjectNamespace<ShipBoard> };

const STATE_KEY = 'ship-board';

type Attempt = { sha: string; version?: string; at: string; actor: string; runUrl: string };

export type BoardEntry = {
	product: string;
	repository: string;
	environment: string;
	// What is running now, as far as shipper reports tell us.
	live?: Attempt;
	last: Attempt & { outcome: ShipOutcome };
};

type Deployable = {
	name: string;
	// The commit it last changed at; missing until the bot has seen it deploy.
	live?: { sha: string; at: string };
	// The last attempt to change it, when that did not work.
	problem?: { status: 'rolled-back' | 'failed'; sha: string; at: string };
};

export type DeployableBoard = {
	product: string;
	repository: string;
	environment: string;
	messageId?: string;
	// In the order of the latest report.
	deployables: Deployable[];
};

export type BoardState = {
	messageId?: string;
	entries: Record<string, BoardEntry>;
	// Missing in state saved before deployables boards existed.
	deployables?: Record<string, DeployableBoard>;
};

const emptyState = (): BoardState => ({ entries: {} });

// Shipped: the new commit is live. Rolled back: the previous one still is. Failed or blocked: unchanged.
const liveAfter = (report: ShipReport, before: Attempt | undefined): Attempt | undefined => {
	const attempt = { sha: report.sha, version: report.productVersion, at: report.at, actor: report.actor, runUrl: report.runUrl };
	if (report.outcome === 'shipped') return attempt;
	if (report.outcome === 'rolled-back' && report.previousSha && before?.sha !== report.previousSha) {
		// The report names the version that failed, not the one that is back.
		return { ...attempt, sha: report.previousSha, version: undefined };
	}
	return before;
};

const keyOf = (report: ShipReport) => `${report.product}/${report.environment}`;

export const applyReport = (state: BoardState, report: ShipReport): BoardState => {
	const key = keyOf(report);
	const before = state.entries[key];
	const entry: BoardEntry = {
		product: report.product,
		repository: report.repository,
		environment: report.environment,
		live: liveAfter(report, before?.live),
		last: {
			sha: report.sha,
			version: report.productVersion,
			at: report.at,
			actor: report.actor,
			runUrl: report.runUrl,
			outcome: report.outcome,
		},
	};
	return { ...state, entries: { ...state.entries, [key]: entry } };
};

// shipper adds these to a report's components itself: `deploy` is the deploy job, `smoke` a failed smoke
// check. Neither is something the product deploys.
const SHIPPER_COMPONENTS: readonly string[] = ['deploy', 'smoke'];

const hasDeployablesBoard = (report: ShipReport) => report.components.length > MAX_COMPONENT_FIELDS;

const deployableAfter = (
	{ name, status }: ShipReport['components'][number],
	report: ShipReport,
	before: Deployable | undefined,
): Deployable => {
	const attempt = { sha: report.sha, at: report.at };
	if (status === 'deployed') return { name, live: attempt };
	if (status === 'skipped') {
		// Already running this commit's image. A deploy only ships when every image is healthy, so that also settles
		// an earlier rollback or failure, e.g. when a stopped deploy is run again. Any other outcome settles nothing.
		if (before?.problem && report.outcome === 'shipped') return { name, live: attempt };
		return before ?? { name };
	}
	return { ...before, name, problem: { status, ...attempt } };
};

export const applyDeployables = (state: BoardState, report: ShipReport): BoardState => {
	if (!hasDeployablesBoard(report)) return state;
	const key = keyOf(report);
	const before = state.deployables?.[key];
	const board: DeployableBoard = {
		...before,
		product: report.product,
		repository: report.repository,
		environment: report.environment,
		deployables: report.components
			.filter((c) => !SHIPPER_COMPONENTS.includes(c.name))
			.map((c) =>
				deployableAfter(
					c,
					report,
					before?.deployables.find((d) => d.name === c.name),
				),
			),
	};
	return { ...state, deployables: { ...state.deployables, [key]: board } };
};

const ICONS: Record<ShipOutcome, string> = { shipped: '🟢', 'rolled-back': '🟡', failed: '🔴', blocked: '⛔' };
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const short = (sha: string) => sha.slice(0, 7);
const when = (iso: string) => `<t:${Math.floor(new Date(iso).getTime() / 1000)}:R>`;
const commit = (repository: string, sha: string) => `[\`${short(sha)}\`](https://github.com/${repository}/commit/${sha})`;

// The version, when known, before the commit it stands for.
const running = (repository: string, a: Attempt) =>
	a.version ? `${clip(a.version, 100)} · ${commit(repository, a.sha)}` : commit(repository, a.sha);

const entryLines = (e: BoardEntry): string[] => {
	const live = e.live
		? `${ICONS[e.last.outcome]} **${e.environment}** · ${running(e.repository, e.live)} · by ${e.live.actor} ${when(e.live.at)}`
		: `${ICONS[e.last.outcome]} **${e.environment}** · nothing shipped yet`;
	if (e.last.outcome === 'shipped') return [live];
	return [
		live,
		`└ last attempt [${e.last.outcome}](${e.last.runUrl}): ${running(e.repository, e.last)} by ${e.last.actor} ${when(e.last.at)}`,
	];
};

// When production and staging run different commits, one line linking GitHub's compare view
// (production...staging) so the gap is a click away. No API call: GitHub shows ahead/behind itself.
// Short SHAs keep the line small; GitHub resolves them in a compare URL.
const driftLines = (entries: readonly BoardEntry[]): string[] => {
	const prod = entries.find((e) => e.environment === 'production')?.live;
	const staging = entries.find((e) => e.environment === 'staging')?.live;
	const repository = entries.find((e) => e.environment === 'production')?.repository;
	if (!prod || !staging || !repository || prod.sha === staging.sha) return [];
	return [
		`↕ production and staging differ · [compare](https://github.com/${repository}/compare/${short(prod.sha)}...${short(staging.sha)})`,
	];
};

// A field value is at most 1024 characters. The environment lines are clipped, never the drift
// line, so its compare link is never cut in half.
const FIELD_VALUE_MAX = 1024;
const productValue = (entries: BoardEntry[]): string => {
	const sorted = [...entries].sort((a, b) => a.environment.localeCompare(b.environment));
	const body = sorted.flatMap(entryLines).join('\n');
	const [drift] = driftLines(sorted);
	return drift ? `${clip(body, FIELD_VALUE_MAX - drift.length - 1)}\n${drift}` : clip(body, FIELD_VALUE_MAX);
};

// Discord rejects a message whose embeds are over 6000 characters in total, or an embed with more than 25 fields;
// this leaves room for the titles, description, footer and the overflow line.
const FIELD_BUDGET = 5500;
const MAX_FIELDS = 24;

type Field = { name: string; value: string };
type SectionField = Field & { section: string };

// Keeps whole fields, in order, while they fit. The limits are shared by every section.
const withinBudget = (fields: readonly SectionField[]): SectionField[] =>
	fields.reduce<{ kept: SectionField[]; used: number; full: boolean }>(
		(acc, field) => {
			const size = field.name.length + field.value.length;
			if (acc.full || acc.kept.length >= MAX_FIELDS || acc.used + size > FIELD_BUDGET) return { ...acc, full: true };
			return { ...acc, kept: [...acc.kept, field], used: acc.used + size };
		},
		{ kept: [], used: 0, full: false },
	).kept;

const SECTION_TITLES = [...BOARD_SECTIONS.map((s) => s.title), BOARD_OTHER];
const sectionOf = (product: string) => BOARD_SECTIONS.find((s) => s.products.includes(product))?.title ?? BOARD_OTHER;

type Embed = { title: string; description?: string; color: number; fields?: Field[]; footer?: { text: string }; timestamp?: string };

// One message: a heading, then an embed for each section that has products. The last one carries the legend and time.
export const renderBoard = (state: BoardState, now: Date): { embeds: Embed[] } => {
	const byProduct = Object.values(state.entries).reduce<Record<string, BoardEntry[]>>(
		(groups, e) => ({ ...groups, [e.product]: [...(groups[e.product] ?? []), e] }),
		{},
	);
	const products = Object.keys(byProduct)
		.filter((product) => !BOARD_RETIRED.includes(product))
		.sort();
	const all = SECTION_TITLES.flatMap((section) =>
		products
			.filter((product) => sectionOf(product) === section)
			.map((product) => ({ section, name: clip(product, 256), value: productValue(byProduct[product] ?? []) })),
	);
	const kept = withinBudget(all);
	const left = all.length - kept.length;
	const sections = SECTION_TITLES.map((title): Embed => ({
		title,
		color: 0x5865f2,
		fields: kept.filter((f) => f.section === title).map(({ name, value }) => ({ name, value })),
	})).filter((embed) => embed.fields?.length);
	const embeds: Embed[] = [
		{
			title: '🚢 ideaSquared deploys',
			description: all.length > 0 ? 'What is live where, updated after every ship.' : 'No ships reported yet.',
			color: 0x5865f2,
		},
		...sections,
	];
	const overflow = left > 0 ? [{ name: '…', value: `${left} more product${left === 1 ? '' : 's'} not shown` }] : [];
	return {
		embeds: embeds.map((embed, i) =>
			i < embeds.length - 1
				? embed
				: {
						...embed,
						fields: [...(embed.fields ?? []), ...overflow],
						footer: { text: '🟢 live · 🟡 rolled back · 🔴 failed · ⛔ blocked' },
						timestamp: now.toISOString(),
					},
		),
	};
};

const deployableLine = (repository: string, { name, live, problem }: Deployable): string => {
	const label = clip(name, 100);
	const at = live ? [commit(repository, live.sha)] : [];
	if (problem) {
		const what = problem.status === 'failed' ? 'failed at' : 'rolled back from';
		// This commit is not a link: with two links a line, 17 lines would not fit in a description.
		return [`${ICONS[problem.status]} ${label}`, ...at, `${what} \`${short(problem.sha)}\` ${when(problem.at)}`].join(' · ');
	}
	return live ? [`${ICONS.shipped} ${label}`, ...at, when(live.at)].join(' · ') : `⚪ ${label} · no change seen yet`;
};

const DESCRIPTION_MAX = 4096;

export const renderDeployables = (board: DeployableBoard, now: Date) => {
	const intro = 'What each deployable is running, updated after every ship.\n';
	const lines = board.deployables.map((d) => deployableLine(board.repository, d));
	return {
		embeds: [
			{
				title: clip(`🚢 ${board.product} deployables · ${board.environment}`, 256),
				description: intro + joinWithin(lines, '\n', DESCRIPTION_MAX - intro.length),
				color: 0x5865f2,
				footer: { text: '🟢 live · 🟡 rolled back · 🔴 failed · ⚪ no change seen yet' },
				timestamp: now.toISOString(),
			},
		],
	};
};

type Store = { get: () => Promise<BoardState | undefined>; put: (state: BoardState) => Promise<void> };

// Edits the message, or posts a new one if it is missing. Returns the new message's id.
const editOrPost = async (token: string, channelId: string, messageId: string | undefined, body: unknown): Promise<string | undefined> => {
	const edited = messageId ? await editMessage(token, channelId, messageId, body) : false;
	return edited ? undefined : postToChannel(token, channelId, body);
};

const updateDeployables = async (store: Store, token: string, channelId: string, report: ShipReport, now: Date): Promise<void> => {
	// Read again: the main board may just have saved its message id.
	const state = await store.get();
	const key = keyOf(report);
	const board = state?.deployables?.[key];
	if (!state || !board) return;
	const messageId = await editOrPost(token, channelId, board.messageId, renderDeployables(board, now));
	if (messageId) await store.put({ ...state, deployables: { ...state.deployables, [key]: { ...board, messageId } } });
};

// Records the report, then updates the board message and, when the report has one, its deployables message.
const recordReport = async (store: Store, token: string, channelId: string, report: ShipReport, now: Date): Promise<void> => {
	const state = applyDeployables(applyReport((await store.get()) ?? emptyState(), report), report);
	// Saved before Discord is called, so a failed edit never loses what is live.
	await store.put(state);
	try {
		const messageId = await editOrPost(token, channelId, state.messageId, renderBoard(state, now));
		if (messageId) await store.put({ ...state, messageId });
	} finally {
		// Runs even when the main board failed; that error still reaches the caller.
		if (hasDeployablesBoard(report)) await updateDeployables(store, token, channelId, report, now);
	}
};

// The one writer of the board. Reports from different products can arrive together; each waits
// for the one before it, including its Discord calls, so none is lost and each message is posted only once.
export class ShipBoard extends DurableObject<Env> {
	private queue: Promise<unknown> = Promise.resolve();

	async record(report: ShipReport, token: string, channelId: string): Promise<void> {
		const store: Store = {
			get: () => this.ctx.storage.get<BoardState>(STATE_KEY),
			put: (state) => this.ctx.storage.put(STATE_KEY, state),
		};
		const run = this.queue.then(() => recordReport(store, token, channelId, report, new Date()));
		this.queue = run.catch(() => undefined);
		return run;
	}
}

// Hands the report to the board's Durable Object. Does nothing when the board isn't set up.
export const updateBoard = async (env: Env, token: string, report: ShipReport): Promise<void> => {
	// Durable Object bindings sit on the same env object; Env only declares the string vars.
	const namespace = (env as unknown as BoardBindings).SHIP_BOARD;
	const channelId = env[SHIP_STATUS_ENV_VAR];
	if (!namespace || !channelId) return;
	await namespace.getByName('board').record(report, token, channelId);
};
