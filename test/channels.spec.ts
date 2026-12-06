import { beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';

const SECRET = 'wb-secret';
const GUILD = '1579228949731479734';

const env = {
	DISCORD_BOT_TOKEN: 'bot-token',
	GITHUB_WEBHOOK_SECRET_WELLYBOOT: SECRET,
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
		new Request('http://example.com/wellyboot', {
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
		guildChannels.push({ id: 'wb-github', name: 'wellyboot-github', type: 0 });
		expect((await send('pull_request', pr)).status).toBe(200);
		expect(postedTo()).toEqual(['wb-github']);
		expect(created()).toHaveLength(0);
	});

	it('creates missing channels on the ping, in their categories with their permissions', async () => {
		expect((await send('ping', { zen: 'z', hook_id: 1, ...base })).status).toBe(200);
		expect(created().map((c) => c.body)).toEqual([
			{ name: 'wellyboot-github', type: 0, parent_id: 'dev-cat', permission_overwrites: privateOverwrites },
			{ name: 'wellyboot-releases', type: 0, parent_id: 'info-cat', permission_overwrites: [] },
		]);
		expect(postedTo()).toEqual(['new-wellyboot-github']);
	});

	it('does not create channels for other events, and reports the missing channel', async () => {
		expect((await send('pull_request', pr)).status).toBe(500);
		expect(created()).toHaveLength(0);
		const report = calls().find((c) => c.url.includes('/channels/logs-id/'));
		expect(report?.body.content).toContain('#wellyboot-github in the Wellyboot Games server');
	});

	it('creates nothing when the category is missing, so a private channel cannot come out public', async () => {
		guildChannels = [info];
		expect((await send('ping', { zen: 'z', hook_id: 1, ...base })).status).toBe(500);
		expect(created().map((c) => c.body.name)).toEqual(['wellyboot-releases']);
	});

	it('uses the env var over the lookup when one is set', async () => {
		expect((await send('pull_request', pr, { ...env, DISCORD_CHANNEL_WELLYBOOT_GITHUB: 'env-id' })).status).toBe(200);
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
