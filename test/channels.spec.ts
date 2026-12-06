import { beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';

const SECRET = 'wb-secret';
const GUILD = '1579228949731479734';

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

const base = { repository: { name: 'repo' }, sender: { login: 'user' } };
const pr = { ...base, action: 'opened', pull_request: { number: 1, title: 'T', html_url: 'u', state: 'open' } };

const privateOverwrites = [{ id: GUILD, type: 0, allow: '0', deny: '1024' }];
const dev = { id: 'dev-cat', name: 'Dev', type: 4, permission_overwrites: privateOverwrites };
const info = { id: 'info-cat', name: 'Info', type: 4, permission_overwrites: [] };

let guildChannels: { id: string; name: string; type: number; permission_overwrites?: unknown[] }[];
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
const created = () => calls().filter((c) => c.method === 'POST' && c.url.endsWith(`/guilds/${GUILD}/channels`));

beforeEach(() => {
	guildChannels = [dev, info];
	fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
		if (url.endsWith(`/guilds/${GUILD}/channels`)) {
			if (init?.method === 'POST') {
				const req = JSON.parse(String(init.body)) as { name: string };
				const channel = { id: `new-${req.name}`, name: req.name, type: 0 };
				guildChannels.push(channel);
				return Response.json(channel);
			}
			return Response.json(guildChannels);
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

	it('creates missing channels on the ping, in their categories with their permissions', async () => {
		expect((await send('ping', { zen: 'z', hook_id: 1, ...base })).status).toBe(200);
		expect(created().map((c) => c.body)).toEqual([
			{ name: 'muck-in-github', type: 0, parent_id: 'dev-cat', permission_overwrites: privateOverwrites },
			{ name: 'muck-in-releases', type: 0, parent_id: 'info-cat', permission_overwrites: [] },
			{ name: 'muck-in-deployments', type: 0, parent_id: 'dev-cat', permission_overwrites: privateOverwrites },
			{ name: 'muck-in-alerts', type: 0, parent_id: 'dev-cat', permission_overwrites: privateOverwrites },
		]);
		expect(postedTo()).toEqual(['new-muck-in-github']);
	});

	it('does not create channels for other events, and reports the missing channel', async () => {
		expect((await send('pull_request', pr)).status).toBe(500);
		expect(created()).toHaveLength(0);
		const report = calls().find((c) => c.url.includes('/channels/logs-id/'));
		expect(report?.body.content).toContain('#muck-in-github in the Wellyboot Games server');
	});

	it('creates nothing when the category is missing, so a private channel cannot come out public', async () => {
		guildChannels = [info];
		expect((await send('ping', { zen: 'z', hook_id: 1, ...base })).status).toBe(500);
		expect(created().map((c) => c.body.name)).toEqual(['muck-in-releases']);
	});

	it('posts deploys to the deployments channel once it exists', async () => {
		guildChannels.push({ id: 'mi-deployments', name: 'muck-in-deployments', type: 0 });
		const deploy = { ...base, action: 'created', deployment: { sha: 'abcdef1' }, deployment_status: { state: 'success' } };
		expect((await send('deployment_status', deploy)).status).toBe(200);
		expect(postedTo()).toEqual(['mi-deployments']);
	});

	it('falls back to the github channel until the deployments channel exists, and says how to create it', async () => {
		guildChannels.push({ id: 'mi-github', name: 'muck-in-github', type: 0 });
		const deploy = { ...base, action: 'created', deployment: { sha: 'abcdef1' }, deployment_status: { state: 'success' } };
		expect((await send('deployment_status', deploy)).status).toBe(200);
		expect(postedTo()).toContain('mi-github');
		expect(created()).toHaveLength(0);
		const report = calls().find((c) => c.url.includes('/channels/logs-id/'));
		expect(report?.body.content).toContain('#muck-in-deployments');
		expect(report?.body.content).toContain('Redeliver');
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
