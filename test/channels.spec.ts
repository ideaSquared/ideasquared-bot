import { beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';

const SECRET = 'wb-secret';
const GUILD = '1579228949731479734';
// The ideaSquared server, which holds the #all-* overview channels
const PARENT = '1066068524109414473';

const env = {
	DISCORD_BOT_TOKEN: 'bot-token',
	GITHUB_WEBHOOK_SECRET_MUCK_IN: SECRET,
	DISCORD_CHANNEL_BOT_LOGS: 'logs-id',
};

const sign = async (secret: string, body: string) => {
	const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
	return 'sha256=' + [...sig].map((b) => b.toString(16).padStart(2, '0')).join('');
};

const send = async (event: string, payload: unknown, e: Record<string, string> = env) => {
	const body = JSON.stringify(payload);
	return worker.fetch(
		new Request('http://example.com/muck-in', {
			method: 'POST',
			body,
			headers: { 'X-GitHub-Event': event, 'X-Hub-Signature-256': await sign(SECRET, body) },
		}),
		e,
	);
};

// Runs the 5-minute cron, which creates missing channels, and waits for its work to finish.
const runCron = async (e: Record<string, string> = env) => {
	const work: Promise<unknown>[] = [];
	const ctx = { waitUntil: (p: Promise<unknown>) => work.push(p) } as unknown as ExecutionContext;
	await worker.scheduled({ cron: '*/5 * * * *' } as ScheduledController, e, ctx);
	await Promise.all(work);
};

const base = { repository: { name: 'repo' }, sender: { login: 'user' } };
const pr = { ...base, action: 'opened', pull_request: { number: 1, title: 'T', html_url: 'u', state: 'open' } };

const privateOverwrites = [{ id: GUILD, type: 0, allow: '0', deny: '1024' }];
const dev = { id: 'dev-cat', name: 'Dev', type: 4, permission_overwrites: privateOverwrites };
const info = { id: 'info-cat', name: 'Info', type: 4, permission_overwrites: [] };

type Channel = { id: string; name: string; type: number; permission_overwrites?: unknown[] };
let guildChannels: Channel[];
let parentChannels: Channel[];
const parentDev = { id: 'parent-dev', name: 'dev', type: 4, permission_overwrites: [{ id: PARENT, type: 0, allow: '0', deny: '1024' }] };
let fetchMock: ReturnType<typeof vi.fn>;

const calls = () =>
	fetchMock.mock.calls.map(([url, init]) => ({
		url: String(url),
		method: (init as RequestInit | undefined)?.method ?? 'GET',
		body: (init as RequestInit | undefined)?.body ? JSON.parse(String((init as RequestInit).body)) : undefined,
	}));
const postedTo = () =>
	calls()
		.filter((c) => c.url.endsWith('/messages'))
		.map((c) => c.url.split('/channels/')[1].split('/')[0]);
const createdIn = (guild: string) => calls().filter((c) => c.method === 'POST' && c.url.endsWith(`/guilds/${guild}/channels`));
const created = () => createdIn(GUILD);
const postBody = (channel: string) => calls().find((c) => c.url.includes(`/channels/${channel}/messages`))?.body;

beforeEach(() => {
	guildChannels = [dev, info];
	parentChannels = [parentDev];
	fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
		const guild = /\/guilds\/(\d+)\/channels$/.exec(url)?.[1];
		if (guild) {
			const channels = guild === GUILD ? guildChannels : parentChannels;
			if (init?.method === 'POST') {
				const req = JSON.parse(String(init.body)) as { name: string };
				const channel = { id: `new-${req.name}`, name: req.name, type: 0 };
				channels.push(channel);
				return Response.json(channel);
			}
			return Response.json(channels);
		}
		return new Response('{}', { status: 200 });
	});
	globalThis.fetch = fetchMock as unknown as typeof fetch;
});

describe('venture channels', () => {
	it('finds an existing channel by name in the venture server', async () => {
		guildChannels.push({ id: 'wb-github', name: 'muck-in-github', type: 0 });
		expect((await send('pull_request', pr)).status).toBe(200);
		expect(postedTo()).toEqual(['wb-github']);
		expect(created()).toHaveLength(0);
	});

	it('the cron creates missing channels in their categories with their permissions, no ping needed', async () => {
		await runCron();
		expect(created().map((c) => c.body)).toEqual([
			{ name: 'muck-in-github', type: 0, parent_id: 'dev-cat', permission_overwrites: privateOverwrites },
			{ name: 'muck-in-releases', type: 0, parent_id: 'info-cat', permission_overwrites: [] },
			{ name: 'muck-in-deployments', type: 0, parent_id: 'dev-cat', permission_overwrites: privateOverwrites },
			{ name: 'muck-in-alerts', type: 0, parent_id: 'dev-cat', permission_overwrites: privateOverwrites },
		]);
		// The ideaSquared server's projects (no Info category there, so no -releases) and its overview channels
		const parentCreated = createdIn(PARENT).map((c) => c.body.name);
		expect(parentCreated).toContain('ideasquared-deployments');
		expect(parentCreated).not.toContain('gaminginit-releases');
		// AdoptDontShop is a venture with its own server, so nothing of it is created in ideaSquared's
		expect(parentCreated.some((name) => name.startsWith('ads-'))).toBe(false);
		expect(
			createdIn(PARENT)
				.filter((c) => c.body.name.startsWith('all-'))
				.map((c) => [c.body.name, c.body.parent_id]),
		).toEqual([
			['all-releases', 'parent-dev'],
			['all-deployments', 'parent-dev'],
			['all-alerts', 'parent-dev'],
		]);
		expect(postBody('logs-id').content).toContain('#gaminginit-releases: no Info category the bot can see in the ideaSquared server');

		// The next run finds them all and creates nothing more.
		const before = createdIn(GUILD).length + createdIn(PARENT).length;
		await runCron();
		expect(createdIn(GUILD).length + createdIn(PARENT).length).toBe(before);
	});

	it('the ping only announces, it creates nothing', async () => {
		guildChannels.push({ id: 'mi-github', name: 'muck-in-github', type: 0 });
		expect((await send('ping', { zen: 'z', hook_id: 1, ...base })).status).toBe(200);
		expect(postedTo()).toEqual(['mi-github']);
		expect(calls().some((c) => c.method === 'POST' && c.url.includes('/guilds/'))).toBe(false);
	});

	it('does not create channels for other events, and reports the missing channel', async () => {
		expect((await send('pull_request', pr)).status).toBe(500);
		expect(created()).toHaveLength(0);
		const report = calls().find((c) => c.url.includes('/channels/logs-id/'));
		expect(report?.body.content).toContain('#muck-in-github in the Wellyboot Games server');
	});

	it('creates nothing when the category is missing, so a private channel cannot come out public', async () => {
		guildChannels = [info];
		await runCron();
		expect(created().map((c) => c.body.name)).toEqual(['muck-in-releases']);
		expect(postBody('logs-id').content).toContain('#muck-in-github: no Dev category the bot can see in the Wellyboot Games server');
	});

	it('reports a server the bot cannot read by status only', async () => {
		fetchMock.mockImplementation(async (url: string) =>
			url.includes(`/guilds/${GUILD}/`)
				? new Response('secret body', { status: 403 })
				: Response.json(url.includes('/guilds/') ? parentChannels : {}),
		);
		await runCron();
		expect(postBody('logs-id').content).toContain('Wellyboot Games server: HTTP 403');
		expect(postBody('logs-id').content).not.toContain('secret body');
	});

	it('posts deploys to the deployments channel once it exists', async () => {
		guildChannels.push({ id: 'mi-deployments', name: 'muck-in-deployments', type: 0 });
		const deploy = { ...base, action: 'created', deployment: { sha: 'abcdef1' }, deployment_status: { state: 'success' } };
		expect((await send('deployment_status', deploy)).status).toBe(200);
		expect(postedTo()[0]).toBe('mi-deployments');
	});

	it('falls back to the github channel until the deployments channel exists, and says it will be created', async () => {
		guildChannels.push({ id: 'mi-github', name: 'muck-in-github', type: 0 });
		const deploy = { ...base, action: 'created', deployment: { sha: 'abcdef1' }, deployment_status: { state: 'success' } };
		expect((await send('deployment_status', deploy)).status).toBe(200);
		expect(postedTo()).toContain('mi-github');
		expect(created()).toHaveLength(0);
		const report = calls().find((c) => c.url.includes('/channels/logs-id/'));
		expect(report?.body.content).toContain('#muck-in-deployments');
		expect(report?.body.content).toContain('every 5 minutes');
	});

	it('uses the env var over the lookup when one is set', async () => {
		expect((await send('pull_request', pr, { ...env, DISCORD_CHANNEL_MUCK_IN_GITHUB: 'env-id' })).status).toBe(200);
		expect(postedTo()).toEqual(['env-id']);
		expect(calls().some((c) => c.url.includes('/guilds/'))).toBe(false);
	});

	it('reports a failed lookup by status only', async () => {
		fetchMock.mockImplementation(async (url: string) =>
			url.includes('/guilds/') ? new Response('secret body', { status: 403 }) : new Response('{}', { status: 200 }),
		);
		expect((await send('pull_request', pr)).status).toBe(500);
		const reports = calls().filter((c) => c.url.includes('/channels/logs-id/'));
		expect(reports.map((r) => r.body.content).join()).toContain('HTTP 403');
		expect(reports.map((r) => r.body.content).join()).not.toContain('secret body');
	});
});

describe('ideaSquared overview channels', () => {
	const release = { ...base, action: 'published', release: { tag_name: 'v1', html_url: 'u' } };

	it('copies a release to #all-releases in the ideaSquared server, naming the project, without pinging', async () => {
		guildChannels.push({ id: 'mi-releases', name: 'muck-in-releases', type: 0 }, { id: 'mi-github', name: 'muck-in-github', type: 0 });
		parentChannels.push({ id: 'all-rel', name: 'all-releases', type: 0 });
		expect((await send('release', release)).status).toBe(200);
		expect(postedTo().sort()).toEqual(['all-rel', 'mi-github', 'mi-releases']);
		const copy = postBody('all-rel');
		expect(copy.embeds[0].title).toContain('Muck In');
		expect(copy.allowed_mentions).toEqual({ parse: [] });
		expect(copy.content).toBeUndefined();
	});

	it('copies a deploy to #all-deployments', async () => {
		guildChannels.push({ id: 'mi-deployments', name: 'muck-in-deployments', type: 0 });
		parentChannels.push({ id: 'all-dep', name: 'all-deployments', type: 0 });
		const deploy = { ...base, action: 'created', deployment: { sha: 'abcdef1' }, deployment_status: { state: 'failure' } };
		expect((await send('deployment_status', deploy)).status).toBe(200);
		expect(postedTo()).toEqual(['mi-deployments', 'all-dep']);
	});

	it('does not copy PRs', async () => {
		guildChannels.push({ id: 'mi-github', name: 'muck-in-github', type: 0 });
		expect((await send('pull_request', pr)).status).toBe(200);
		expect(postedTo()).toEqual(['mi-github']);
		expect(calls().some((c) => c.url.includes(`/guilds/${PARENT}/`))).toBe(false);
	});

	it('still answers 200 when the overview channel is missing, and says it will be created', async () => {
		guildChannels.push({ id: 'mi-deployments', name: 'muck-in-deployments', type: 0 });
		const deploy = { ...base, action: 'created', deployment: { sha: 'abcdef1' }, deployment_status: { state: 'success' } };
		expect((await send('deployment_status', deploy)).status).toBe(200);
		expect(postBody('logs-id').content).toContain('#all-deployments');
		expect(createdIn(PARENT)).toHaveLength(0);
	});
});
