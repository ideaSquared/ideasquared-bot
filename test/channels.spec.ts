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
const publicOverwrites = [{ id: GUILD, type: 0, allow: '0', deny: '2048' }];
const info = { id: 'info-cat', name: 'Info', type: 4, permission_overwrites: publicOverwrites };

type Channel = { id: string; name: string; type: number; parent_id?: string; permission_overwrites?: unknown[] };
let guildChannels: Channel[];
let parentChannels: Channel[];
// Servers that already have the Team role; creating one in a server listed in roleRefused fails with a 403
let rolesIn: string[];
let roleRefused: string[];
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
const moves = () => calls().filter((c) => c.method === 'PATCH');
const postBody = (channel: string) => calls().find((c) => c.url.includes(`/channels/${channel}/messages`))?.body;

beforeEach(() => {
	guildChannels = [dev, info];
	parentChannels = [parentDev];
	rolesIn = [GUILD, PARENT];
	roleRefused = [];
	fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
		const roleGuild = /\/guilds\/(\d+)\/roles$/.exec(url)?.[1];
		if (roleGuild && init?.method === 'POST') {
			return roleRefused.includes(roleGuild)
				? new Response('{}', { status: 403 })
				: Response.json({ id: `new-${roleGuild}`, name: 'Team' });
		}
		if (roleGuild) return Response.json(rolesIn.includes(roleGuild) ? [{ id: `team-${roleGuild}`, name: 'team' }] : []);
		const guild = /\/guilds\/(\d+)\/channels$/.exec(url)?.[1];
		if (guild) {
			const channels = guild === GUILD ? guildChannels : parentChannels;
			if (init?.method === 'POST') {
				const req = JSON.parse(String(init.body)) as Channel;
				const channel = {
					id: `new-${req.name}`,
					name: req.name,
					type: req.type,
					parent_id: req.parent_id,
					permission_overwrites: req.permission_overwrites,
				};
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
			// The template has no Releases category, so it is made with the Info category's permissions
			{ name: 'Releases', type: 4, permission_overwrites: publicOverwrites },
			{ name: 'muck-in-releases', type: 0, parent_id: 'new-Releases', permission_overwrites: publicOverwrites },
			{ name: 'muck-in-deployments', type: 0, parent_id: 'dev-cat', permission_overwrites: privateOverwrites },
			{ name: 'muck-in-alerts', type: 0, parent_id: 'dev-cat', permission_overwrites: privateOverwrites },
			// Wellyboot Games' second game shares the server and the Releases category made for the first
			{ name: 'the-black-tower-github', type: 0, parent_id: 'dev-cat', permission_overwrites: privateOverwrites },
			{ name: 'the-black-tower-releases', type: 0, parent_id: 'new-Releases', permission_overwrites: publicOverwrites },
			{ name: 'the-black-tower-deployments', type: 0, parent_id: 'dev-cat', permission_overwrites: privateOverwrites },
			{ name: 'the-black-tower-alerts', type: 0, parent_id: 'dev-cat', permission_overwrites: privateOverwrites },
			{ name: 'gatehouse-github', type: 0, parent_id: 'dev-cat', permission_overwrites: privateOverwrites },
			{ name: 'gatehouse-releases', type: 0, parent_id: 'new-Releases', permission_overwrites: publicOverwrites },
			{ name: 'gatehouse-deployments', type: 0, parent_id: 'dev-cat', permission_overwrites: privateOverwrites },
			{ name: 'gatehouse-alerts', type: 0, parent_id: 'dev-cat', permission_overwrites: privateOverwrites },
			// Copies of social posts go in the public Info category itself
			{ name: 'media-announcements', type: 0, parent_id: 'info-cat', permission_overwrites: publicOverwrites },
		]);
		// The ideaSquared server's projects (no Releases or Info category there, so no -releases) and its overview channels
		const parentCreated = createdIn(PARENT).map((c) => c.body.name);
		expect(parentCreated).toContain('ideasquared-deployments');
		expect(parentCreated).not.toContain('ideasquared-releases');
		expect(parentCreated).not.toContain('media-announcements');
		expect(parentCreated.some((name) => name.startsWith('gaminginit-'))).toBe(false);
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
		const management = ['needs-you', 'to-review', 'weekly-digest', 'security-ops', 'social-ops', 'task-reports'];
		expect(createdIn(PARENT).find((c) => c.body.name === 'Management')?.body).toEqual({
			name: 'Management',
			type: 4,
			permission_overwrites: parentDev.permission_overwrites,
		});
		expect(
			createdIn(PARENT)
				.filter((c) => management.includes(c.body.name))
				.map((c) => [c.body.name, c.body.parent_id, c.body.permission_overwrites]),
		).toEqual(management.map((name) => [name, 'new-Management', parentDev.permission_overwrites]));
		// The fin-ops channels go in a Finance category made with the private Dev category's permissions
		const parentOverwrites = parentDev.permission_overwrites;
		expect(
			createdIn(PARENT)
				.filter((c) => c.body.name === 'Finance' || c.body.name.startsWith('fin-ops-'))
				.map((c) => c.body),
		).toEqual([
			{ name: 'Finance', type: 4, permission_overwrites: parentOverwrites },
			{ name: 'fin-ops-announcements', type: 0, parent_id: 'new-Finance', permission_overwrites: parentOverwrites },
			{ name: 'fin-ops-chat', type: 0, parent_id: 'new-Finance', permission_overwrites: parentOverwrites },
		]);
		expect(postBody('logs-id').content).toContain(
			'#ideasquared-releases: no Releases category (or Info category to make it from) the bot can see in the ideaSquared server',
		);

		expect(postBody('logs-id').content).toContain('#media-announcements: no Info category the bot can see in the ideaSquared server');

		// The next run finds them all and creates or moves nothing more.
		const before = createdIn(GUILD).length + createdIn(PARENT).length;
		await runCron();
		expect(createdIn(GUILD).length + createdIn(PARENT).length).toBe(before);
		expect(moves()).toHaveLength(0);
	});

	it('moves an existing -releases channel into the Releases category, syncing its permissions', async () => {
		guildChannels.push(
			{ id: 'rel-cat', name: 'Releases', type: 4, permission_overwrites: publicOverwrites },
			{ id: 'mi-releases', name: 'muck-in-releases', type: 0, parent_id: 'info-cat' },
			{ id: 'mi-github', name: 'muck-in-github', type: 0, parent_id: 'somewhere-else' },
		);
		await runCron();
		expect(moves().map((c) => [c.url.split('/channels/')[1], c.body])).toEqual([
			['mi-releases', { parent_id: 'rel-cat', lock_permissions: true }],
		]);
		// The Releases category already exists, so none is made; the github channel stays where it was put
		expect(created().map((c) => c.body.name)).not.toContain('Releases');
	});

	it('leaves a #media-announcements channel made by hand where it is, and never makes one public without Info', async () => {
		guildChannels = [dev, { id: 'media', name: 'media-announcements', type: 0, parent_id: 'dev-cat' }];
		await runCron();
		expect(moves()).toHaveLength(0);
		expect(created().map((c) => c.body.name)).not.toContain('media-announcements');
	});

	it('moves a management channel made in Dev into the Management category', async () => {
		parentChannels.push({ id: 'ny', name: 'needs-you', type: 0, parent_id: 'parent-dev' });
		await runCron();
		expect(moves().map((c) => [c.url.split('/channels/')[1], c.body])).toEqual([
			['ny', { parent_id: 'new-Management', lock_permissions: true }],
		]);
		expect(createdIn(PARENT).map((c) => c.body.name)).not.toContain('needs-you');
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
		expect(created().map((c) => c.body.name)).toEqual([
			'Releases',
			'muck-in-releases',
			'the-black-tower-releases',
			'gatehouse-releases',
			'media-announcements',
		]);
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

describe('team roles', () => {
	const roleCreates = () => calls().filter((c) => c.method === 'POST' && c.url.endsWith('/roles'));

	it('creates the Team role, with no permissions, only in servers that lack it', async () => {
		await runCron();
		expect(roleCreates()).toHaveLength(3);
		expect(roleCreates().some((c) => c.url.includes(GUILD) || c.url.includes(PARENT))).toBe(false);
		expect(roleCreates()[0].body).toEqual({ name: 'Team', permissions: '0' });
	});

	it('says which permission is missing when Discord refuses', async () => {
		rolesIn = [PARENT];
		roleRefused = [GUILD];
		await runCron();
		const logged = calls().filter((c) => c.url.includes('/channels/logs-id/'));
		expect(
			logged.some((c) => c.body.content.includes('@Team role in the Wellyboot Games server: the bot needs the Manage Roles permission')),
		).toBe(true);
	});
});
