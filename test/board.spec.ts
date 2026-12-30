import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env as testEnv, reset, runInDurableObject } from 'cloudflare:test';
import {
	applyDeployables,
	applyReport,
	renderBoard,
	renderDeployables,
	type BoardBindings,
	type BoardState,
	type ShipBoard,
} from '../src/board';
import worker from '../src/index';
import type { ShipReport } from '../src/ship';

const SECRET = 'ship-secret';
const LIVE = 'ad6b1d3233c597721d44add45436f1cf14670121';
const NEW = '505da4508a889b459857e278f1d54d451b5bb522';

const report = (overrides: Partial<ShipReport> = {}): ShipReport => ({
	version: 1,
	project: 'ideasquared',
	product: 'ideasquared-website',
	repository: 'ideaSquared/ideasquared-website',
	environment: 'production',
	outcome: 'shipped',
	actor: 'octocat',
	at: '2026-11-13T20:03:30.000Z',
	sha: NEW,
	previousSha: LIVE,
	compareUrl: null,
	runUrl: 'https://github.com/ideaSquared/ideasquared-website/actions/runs/1',
	totalCommits: 1,
	commits: [],
	components: [],
	failures: [],
	...overrides,
});

const empty: BoardState = { entries: {} };
const liveSha = (state: BoardState) => state.entries['ideasquared-website/production']?.live?.sha;

describe('applyReport', () => {
	it('makes a shipped commit the live one', () => {
		expect(liveSha(applyReport(empty, report()))).toBe(NEW);
	});

	it('keeps what was live when a deploy fails or is blocked', () => {
		const shipped = applyReport(empty, report({ sha: LIVE }));
		expect(liveSha(applyReport(shipped, report({ outcome: 'failed' })))).toBe(LIVE);
		expect(liveSha(applyReport(shipped, report({ outcome: 'blocked' })))).toBe(LIVE);
		expect(applyReport(shipped, report({ outcome: 'failed' })).entries['ideasquared-website/production']?.last.outcome).toBe('failed');
	});

	it('shows the previous commit as live after a rollback', () => {
		expect(liveSha(applyReport(empty, report({ outcome: 'rolled-back' })))).toBe(LIVE);
	});
});

describe('renderBoard', () => {
	it('lists each product with its environments and the last failed attempt', () => {
		const state = [
			report({ sha: LIVE }),
			report({ outcome: 'failed' }),
			report({ product: 'creatrgrid', repository: 'ideaSquared/creatrgrid', environment: 'staging' }),
		].reduce(applyReport, empty);
		const fields = renderBoard(state, new Date('2026-11-13T21:00:00Z')).embeds.flatMap((e) => e.fields ?? []);
		expect(fields.map((f) => f.name)).toEqual(['creatrgrid', 'ideasquared-website']);
		const bot = fields[1]?.value ?? '';
		expect(bot).toContain('🔴 **production** · [`ad6b1d3`]');
		expect(bot).toContain('last attempt [failed]');
		expect(bot).toContain('`505da45`');
	});
});

describe('renderBoard sections', () => {
	const render = (...products: string[]) =>
		renderBoard(products.map((product) => report({ product })).reduce(applyReport, empty), new Date()).embeds;

	it('puts each product in its section, in order, and an unlisted one under Other', () => {
		const embeds = render('brand-new', 'social-publisher', 'ideasquared-website', 'ideasquared-bot', 'agent-idea', 'creatrgrid', 'ads');
		expect(embeds.map((e) => [e.title, e.fields?.map((f) => f.name)])).toEqual([
			['🚢 ideaSquared deploys', undefined],
			['Products', ['ads', 'creatrgrid']],
			['Tools', ['agent-idea', 'ideasquared-bot']],
			['ideaSquared', ['ideasquared-website', 'social-publisher']],
			['Other', ['brand-new']],
		]);
	});

	it('leaves out empty sections and puts the legend on the last embed only', () => {
		const embeds = render('ads', 'agent-idea');
		expect(embeds.map((e) => e.title)).toEqual(['🚢 ideaSquared deploys', 'Products', 'Tools']);
		expect(embeds.map((e) => Boolean(e.footer))).toEqual([false, false, true]);
	});

	it('leaves out retired products', () => {
		expect(render('ads', 'gaminginit', 'gaminginit-bot').flatMap((e) => e.fields?.map((f) => f.name) ?? [])).toEqual(['ads']);
	});

	it('says so when nothing has shipped yet', () => {
		const embeds = render();
		expect(embeds).toHaveLength(1);
		expect(embeds[0]?.description).toBe('No ships reported yet.');
	});
});

describe('renderBoard versions', () => {
	const value = (...reports: ShipReport[]) =>
		renderBoard(reports.reduce(applyReport, empty), new Date()).embeds[1]?.fields?.[0]?.value ?? '';

	it('shows the live version, and the version of a failed attempt', () => {
		const text = value(
			report({ sha: LIVE, productVersion: 'v1.0.0-beta.3' }),
			report({ outcome: 'failed', productVersion: 'v1.0.0-beta.4' }),
		);
		expect(text).toContain('**production** · v1.0.0-beta.3 · [`ad6b1d3`]');
		expect(text).toContain('v1.0.0-beta.4 · [`505da45`]');
	});

	it('never shows the version that was rolled back as live', () => {
		const text = value(report({ outcome: 'rolled-back', productVersion: 'v1.0.0-beta.4' }));
		expect(text).toContain('**production** · [`ad6b1d3`]');
	});
});

describe('renderBoard drift', () => {
	const value = (...reports: ShipReport[]) =>
		renderBoard(reports.reduce(applyReport, empty), new Date()).embeds[1]?.fields?.[0]?.value ?? '';

	it('links a production...staging compare when the two run different commits', () => {
		const out = value(report({ sha: LIVE }), report({ environment: 'staging', sha: NEW }));
		expect(out).toContain(`/compare/${LIVE.slice(0, 7)}...${NEW.slice(0, 7)})`);
	});

	it('keeps the compare link whole when the field is at the 1024-character limit', () => {
		const actor = 'a'.repeat(400);
		const out = value(
			report({ sha: LIVE }),
			report({ outcome: 'failed', actor }),
			report({ environment: 'staging', sha: NEW }),
			report({ environment: 'staging', sha: LIVE, outcome: 'failed', actor }),
		);
		expect(out.length).toBeLessThanOrEqual(1024);
		expect(out.endsWith(`/compare/${LIVE.slice(0, 7)}...${NEW.slice(0, 7)})`)).toBe(true);
	});

	it('shows nothing when they match or only one environment exists', () => {
		expect(value(report({ sha: LIVE }), report({ environment: 'staging', sha: LIVE }))).not.toContain('compare');
		expect(value(report({ environment: 'staging' }))).not.toContain('compare');
	});
});

describe('renderBoard limits', () => {
	it('stays inside Discord embed limits with many or long-named products', () => {
		const long = Array.from({ length: 40 }, (_, i) =>
			report({ product: `${'p'.repeat(300)}-${String(i).padStart(2, '0')}`, outcome: 'failed' }),
		);
		const listed = ['ads', 'agent-idea', 'social-publisher'].map((product) => report({ product }));
		const { embeds } = renderBoard([...long, ...listed].reduce(applyReport, empty), new Date());
		expect(embeds).toHaveLength(5);
		const fields = embeds.flatMap((e) => e.fields ?? []);
		// Discord's 6000 characters are for all embeds of a message together.
		const total =
			fields.reduce((n, f) => n + f.name.length + f.value.length, 0) +
			embeds.reduce((n, e) => n + e.title.length + (e.description?.length ?? 0) + (e.footer?.text.length ?? 0), 0);
		expect(total).toBeLessThanOrEqual(6000);
		expect(embeds.every((e) => (e.fields?.length ?? 0) <= 25)).toBe(true);
		expect(fields.every((f) => f.name.length <= 256 && f.value.length <= 1024)).toBe(true);
		expect(fields[fields.length - 1]?.value).toMatch(/more products not shown$/);
	});
});

const FIRST = 'cebd18991ad509a396a1a90fe25477b9ee206087';
const LATER = '4687efd1d3ff9c4b6fb24e45e2818533a59ea327';
const FIRST_AT = '2026-12-01T10:00:00.000Z';
const LATER_AT = '2026-12-01T12:00:00.000Z';
const FIRST_WHEN = '<t:1796119200:R>';
const LATER_WHEN = '<t:1796126400:R>';
const IMAGES = [
	...['gateway', 'auth', 'pets', 'rescue', 'applications', 'chat', 'notifications', 'matching', 'moderation', 'cms', 'audit', 'ops'].map(
		(name) => `service-${name}`,
	),
	...['admin', 'client', 'rescue', 'backup'].map((name) => `app-${name}`),
];

type Component = ShipReport['components'][number];

// Every image in the product: `unchanged` unless a status is given.
const images = (changes: Record<string, Component['status']>, names = IMAGES): Component[] =>
	names.map((name) => (changes[name] ? { name, status: changes[name] } : { name, status: 'skipped', detail: 'unchanged' }));

const adsReport = (overrides: Partial<ShipReport> = {}) =>
	report({
		project: 'ads',
		product: 'ads',
		repository: 'ideaSquared/adopt-dont-shop',
		environment: 'staging',
		sha: FIRST,
		at: FIRST_AT,
		...overrides,
	});
const firstAds = adsReport({ components: images({ 'service-gateway': 'deployed', 'service-auth': 'deployed' }) });
const laterAds = (components: Component[]) => adsReport({ sha: LATER, at: LATER_AT, components });

const adsCommit = (sha: string) => `[\`${sha.slice(0, 7)}\`](https://github.com/ideaSquared/adopt-dont-shop/commit/${sha})`;

describe('deployables board', () => {
	const embedOf = (...reports: ShipReport[]) => {
		const stored = reports.reduce(applyDeployables, empty).deployables?.['ads/staging'];
		return stored && renderDeployables(stored, new Date('2026-12-01T12:20:00Z')).embeds[0];
	};
	const lines = (...reports: ShipReport[]) =>
		embedOf(...reports)
			?.description.split('\n')
			.slice(1) ?? [];

	it('shows the commit of each image that deployed, and that the others have not been seen to change', () => {
		expect(embedOf(firstAds)?.title).toBe('🚢 ads deployables · staging');
		expect(lines(firstAds)).toEqual([
			`🟢 service-gateway · ${adsCommit(FIRST)} · ${FIRST_WHEN}`,
			`🟢 service-auth · ${adsCommit(FIRST)} · ${FIRST_WHEN}`,
			...IMAGES.slice(2).map((name) => `⚪ ${name} · no change seen yet`),
		]);
	});

	it('moves only the images a later report deployed', () => {
		const shown = lines(firstAds, laterAds(images({ 'service-gateway': 'deployed' })));
		expect(shown[0]).toBe(`🟢 service-gateway · ${adsCommit(LATER)} · ${LATER_WHEN}`);
		expect(shown.slice(1)).toEqual(lines(firstAds).slice(1));
	});

	it('keeps the previous commit when an image is rolled back or fails', () => {
		const shown = lines(firstAds, laterAds(images({ 'service-gateway': 'rolled-back', 'service-auth': 'failed' })));
		expect(shown[0]).toBe(`🟡 service-gateway · ${adsCommit(FIRST)} · rolled back from \`4687efd\` ${LATER_WHEN}`);
		expect(shown[1]).toBe(`🔴 service-auth · ${adsCommit(FIRST)} · failed at \`4687efd\` ${LATER_WHEN}`);
	});

	it('claims no commit for a failed image it has never seen deploy', () => {
		expect(lines(laterAds(images({ 'service-pets': 'failed' })))[2]).toBe(`🔴 service-pets · failed at \`4687efd\` ${LATER_WHEN}`);
	});

	it('clears a failure when the same deploy is run again and finds the image already running', () => {
		const stopped = adsReport({ outcome: 'failed', components: images({ 'service-gateway': 'deployed', 'service-chat': 'failed' }) });
		const again = adsReport({ at: LATER_AT, components: images({}) });
		const shown = lines(stopped, again);
		expect(shown[IMAGES.indexOf('service-chat')]).toBe(`🟢 service-chat · ${adsCommit(FIRST)} · ${LATER_WHEN}`);
		expect(shown[0]).toBe(`🟢 service-gateway · ${adsCommit(FIRST)} · ${FIRST_WHEN}`);
	});

	it.each(['failed', 'rolled-back'] as const)(
		'clears a %s mark when a later deploy ships, whether or not it changed the image',
		(status) => {
			const broken = adsReport({ outcome: 'failed', components: images({ 'service-chat': status }) });
			const chat = `🟢 service-chat · ${adsCommit(LATER)} · ${LATER_WHEN}`;
			expect(lines(broken, laterAds(images({})))).toContain(chat);
			expect(lines(broken, laterAds(images({ 'service-chat': 'deployed' })))).toContain(chat);
		},
	);

	it.each(['failed', 'rolled-back', 'blocked'] as const)(
		'keeps a failure when a later deploy is %s and leaves the image alone',
		(outcome) => {
			const broken = adsReport({ outcome: 'failed', components: images({ 'service-chat': 'failed' }) });
			const later = { ...laterAds(images({ 'service-pets': 'failed' })), outcome };
			expect(lines(broken, later)).toContain(`🔴 service-chat · failed at \`cebd189\` ${FIRST_WHEN}`);
		},
	);

	it("never lists shipper's own deploy and smoke entries", () => {
		const own: Component[] = [
			{ name: 'deploy', status: 'failed' },
			{ name: 'smoke', status: 'failed' },
		];
		expect(lines(adsReport({ components: [...firstAds.components, ...own] }))).toEqual(lines(firstAds));
	});

	it('ignores a report with ten components or fewer', () => {
		const small = laterAds(images({ 'service-gateway': 'deployed' }, IMAGES.slice(0, 10)));
		expect(applyDeployables(empty, small)).toEqual(empty);
		expect(lines(firstAds, small)).toEqual(lines(firstAds));
	});

	it('drops an image the product no longer has, and follows the order of the latest report', () => {
		const names = IMAGES.filter((name) => name !== 'service-gateway').reverse();
		const shown = lines(firstAds, laterAds(images({}, names)));
		expect(shown.map((line) => line.split(' ')[1])).toEqual(names);
		expect(shown).toContain(`🟢 service-auth · ${adsCommit(FIRST)} · ${FIRST_WHEN}`);
	});

	it('fits 17 images in their longest form, and says how many are left out when there are too many', () => {
		const all = (count: number, status: Component['status']) =>
			Array.from({ length: count }, (_, i): Component => ({ name: `service-notifications-${i + 10}`, status }));
		const failing = (count: number) =>
			embedOf(adsReport({ components: all(count, 'deployed') }), laterAds(all(count, 'rolled-back')))?.description ?? '';
		expect(failing(17).length).toBeLessThanOrEqual(4096);
		expect(failing(17)).toContain('service-notifications-26');
		const clipped = failing(60);
		expect(clipped.length).toBeLessThanOrEqual(4096);
		const shown = clipped.split('\n').filter((line) => line.startsWith('🟡')).length;
		expect(clipped.endsWith(`\n…and ${60 - shown} more`)).toBe(true);
	});
});

// ---- Through the worker: first report posts the board, the next edits it.

const sign = async (body: string) => {
	const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
	return 'sha256=' + [...sig].map((b) => b.toString(16).padStart(2, '0')).join('');
};

// The real board Durable Object from the test runtime (bound in wrangler.jsonc), wiped before each test.
// cloudflare:test types its env from the empty generated interface, so the binding is typed here.
const SHIP_BOARD = (testEnv as unknown as Required<BoardBindings>).SHIP_BOARD;
const board = {
	namespace: SHIP_BOARD,
	seed: (state: BoardState) =>
		runInDurableObject(SHIP_BOARD.getByName('board'), (_o: ShipBoard, ctx) => ctx.storage.put('ship-board', state)),
	saved: () => runInDurableObject(SHIP_BOARD.getByName('board'), (_o: ShipBoard, ctx) => ctx.storage.get<BoardState>('ship-board')),
};

beforeEach(async () => {
	await reset();
});

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
	fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'board-msg' }), { status: 200 }));
	globalThis.fetch = fetchMock as unknown as typeof fetch;
});

const send = async (env: Record<string, unknown>, payload: ShipReport) => {
	const body = JSON.stringify(payload);
	// The worker reads bindings off the same env object as its string vars.
	const e = env as unknown as Record<string, string>;
	return worker.fetch(
		new Request('http://example.com/ship', { method: 'POST', body, headers: { 'X-Ship-Signature-256': await sign(body) } }),
		e,
	);
};

const calls = () =>
	fetchMock.mock.calls
		// Copies to the #all-* overview channels are checked in channels.spec.ts
		.filter(([url]) => !String(url).includes('/channels/all-'))
		.map(([url, init]) => ({ url: String(url), method: (init as RequestInit).method }));

describe('POST /ship board', () => {
	const baseEnv = {
		DISCORD_BOT_TOKEN: 'bot-token',
		SHIP_NOTIFY_SECRET: SECRET,
		DISCORD_CHANNEL_IDEASQUARED_DEPLOYMENTS: 'gi-deployments-id',
		DISCORD_CHANNEL_CREATRGRID_DEPLOYMENTS: 'cg-deployments-id',
		DISCORD_CHANNEL_ADS_DEPLOYMENTS: 'ads-deployments-id',
		DISCORD_CHANNEL_SHIP_STATUS: 'board-id',
		DISCORD_CHANNEL_BOT_LOGS: 'logs-id',
		DISCORD_CHANNEL_ALL_RELEASES: 'all-releases-id',
		DISCORD_CHANNEL_ALL_DEPLOYMENTS: 'all-deployments-id',
		DISCORD_CHANNEL_ALL_ALERTS: 'all-alerts-id',
	};

	it('posts the board once, then edits the same message', async () => {
		const env = { ...baseEnv, SHIP_BOARD: board.namespace };

		expect((await send(env, report())).status).toBe(200);
		expect(calls()).toEqual([
			{ url: 'https://discord.com/api/v10/channels/gi-deployments-id/messages', method: 'POST' },
			{ url: 'https://discord.com/api/v10/channels/board-id/messages', method: 'POST' },
		]);
		expect((await board.saved())?.messageId).toBe('board-msg');

		fetchMock.mockClear();
		await send(env, report({ outcome: 'failed' }));
		expect(calls()[1]).toEqual({ url: 'https://discord.com/api/v10/channels/board-id/messages/board-msg', method: 'PATCH' });
	});

	it('keeps every product and posts one message when reports arrive together', async () => {
		const env = { ...baseEnv, SHIP_BOARD: board.namespace };
		// Discord is slow, so the second report arrives while the first is still posting the board.
		fetchMock.mockImplementation(async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
			return new Response(JSON.stringify({ id: 'board-msg' }), { status: 200 });
		});

		await Promise.all([
			send(env, report()),
			send(env, report({ product: 'creatrgrid', repository: 'ideaSquared/creatrgrid', project: 'creatrgrid' })),
		]);
		expect(Object.keys((await board.saved())?.entries ?? {}).sort()).toEqual(['creatrgrid/production', 'ideasquared-website/production']);
		const boardCalls = calls().filter((c) => c.url.includes('/channels/board-id/'));
		expect(boardCalls.map((c) => c.method)).toEqual(['POST', 'PATCH']);
	});

	it('posts a new board when the old message was deleted', async () => {
		await board.seed({ messageId: 'gone', entries: {} });
		fetchMock.mockImplementation(async (_url: string, init: RequestInit) =>
			init.method === 'PATCH'
				? new Response('Unknown Message', { status: 404 })
				: new Response(JSON.stringify({ id: 'fresh' }), { status: 200 }),
		);
		await send({ ...baseEnv, SHIP_BOARD: board.namespace }, report());
		expect(calls().map((c) => c.method)).toEqual(['POST', 'PATCH', 'POST']);
		expect((await board.saved())?.messageId).toBe('fresh');
	});

	it('keeps the new live commit when the Discord edit fails, and logs it', async () => {
		await board.seed({ messageId: 'board-msg', entries: {} });
		fetchMock.mockImplementation(async (_url: string, init: RequestInit) =>
			init.method === 'PATCH' ? new Response('bad', { status: 400 }) : new Response(JSON.stringify({ id: 'x' }), { status: 200 }),
		);
		expect((await send({ ...baseEnv, SHIP_BOARD: board.namespace }, report())).status).toBe(200);
		expect((await board.saved())?.entries['ideasquared-website/production']?.live?.sha).toBe(NEW);
		expect((await board.saved())?.messageId).toBe('board-msg');
		expect(calls()[calls().length - 1]?.url).toBe('https://discord.com/api/v10/channels/logs-id/messages');
	});

	it('skips the board when it is not bound', async () => {
		await send(baseEnv, report());
		expect(calls()).toHaveLength(1);
	});

	describe('for a product with many deployables', () => {
		const BOARD_URL = 'https://discord.com/api/v10/channels/board-id/messages';
		const env = { ...baseEnv, SHIP_BOARD: board.namespace };
		const isDeployables = (init: RequestInit) => String(init.body).includes('ads deployables');
		const boardCalls = () => calls().filter((c) => c.url.startsWith(BOARD_URL));
		const ok = (id: string) => new Response(JSON.stringify({ id }), { status: 200 });

		beforeEach(() => {
			fetchMock.mockImplementation(async (_url: string, init: RequestInit) => ok(isDeployables(init) ? 'deployables-msg' : 'board-msg'));
		});

		it('posts a second message once, then edits both, starting from state saved before deployables existed', async () => {
			const old = applyReport({ messageId: 'board-msg', entries: {} }, report());
			await board.seed(old);
			await send(env, firstAds);
			expect(boardCalls()).toEqual([
				{ url: `${BOARD_URL}/board-msg`, method: 'PATCH' },
				{ url: BOARD_URL, method: 'POST' },
			]);
			expect((await board.saved())?.entries).toMatchObject(old.entries);

			fetchMock.mockClear();
			await send(env, laterAds(images({ 'service-pets': 'deployed' })));
			expect(boardCalls()).toEqual([
				{ url: `${BOARD_URL}/board-msg`, method: 'PATCH' },
				{ url: `${BOARD_URL}/deployables-msg`, method: 'PATCH' },
			]);

			// Too few components: only the main board is touched.
			fetchMock.mockClear();
			await send(env, adsReport({ outcome: 'blocked' }));
			expect(boardCalls()).toEqual([{ url: `${BOARD_URL}/board-msg`, method: 'PATCH' }]);
		});

		it('posts a new deployables message when the old one was deleted', async () => {
			await send(env, firstAds);
			fetchMock.mockClear();
			fetchMock.mockImplementation(async (url: string) =>
				url.endsWith('/deployables-msg') ? new Response('Unknown Message', { status: 404 }) : ok('fresh'),
			);
			await send(env, firstAds);
			expect(boardCalls().map((c) => c.method)).toEqual(['PATCH', 'PATCH', 'POST']);
			expect(await board.saved()).toMatchObject({ messageId: 'board-msg', deployables: { 'ads/staging': { messageId: 'fresh' } } });
		});

		it.each([
			['the deployables message', true, { deployables: { 'ads/staging': { product: 'ads' } }, messageId: 'board-msg' }],
			['the main board', false, { deployables: { 'ads/staging': { messageId: 'deployables-msg' } } }],
		])('still updates the other one when %s fails, and logs it', async (_name, deployablesFail, saved) => {
			fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
				if (url === BOARD_URL && isDeployables(init) === deployablesFail) return new Response('bad', { status: 400 });
				return ok(isDeployables(init) ? 'deployables-msg' : 'board-msg');
			});
			expect((await send(env, firstAds)).status).toBe(200);
			expect(boardCalls()).toHaveLength(2);
			expect(await board.saved()).toMatchObject(saved);
			expect(calls().slice(-1)[0]?.url).toBe('https://discord.com/api/v10/channels/logs-id/messages');
		});
	});
});
