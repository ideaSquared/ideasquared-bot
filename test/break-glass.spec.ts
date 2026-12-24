import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { env as testEnv, reset, runInDurableObject } from 'cloudflare:test';
import type { BreakGlass, BreakGlassBindings, BreakGlassState } from '../src/break-glass';
import worker from '../src/index';

const SECRET = 'break-glass-secret';
const SHA = '505da4508a889b459857e278f1d54d451b5bb522';
const BREAK_GLASS = (testEnv as unknown as Required<BreakGlassBindings>).BREAK_GLASS;

const env = {
	DISCORD_BOT_TOKEN: 'bot-token',
	SHIP_NOTIFY_SECRET: 'ship-secret',
	SHIP_BREAK_GLASS_SECRET: SECRET,
	DISCORD_CHANNEL_CREATRGRID_DEPLOYMENTS: 'deployments-id',
	DISCORD_CHANNEL_BOT_LOGS: 'logs-id',
	DISCORD_CHANNEL_ALL_RELEASES: 'all-releases-id',
	DISCORD_CHANNEL_ALL_DEPLOYMENTS: 'all-deployments-id',
	DISCORD_CHANNEL_ALL_ALERTS: 'all-alerts-id',
	BREAK_GLASS,
} as unknown as Record<string, string>;

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
const encode = (value: string) => new TextEncoder().encode(value);

// Stands in for the Discord app's key pair; the bot reads the public half from Discord.
let discord: CryptoKeyPair;
let publicKey: string;
beforeAll(async () => {
	discord = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
	publicKey = hex((await crypto.subtle.exportKey('raw', discord.publicKey)) as ArrayBuffer);
});

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(async () => {
	await reset();
	fetchMock = vi.fn(async (url: string) =>
		String(url).endsWith('/applications/@me') ? Response.json({ verify_key: publicKey }) : Response.json({ id: 'message-id' }),
	);
	globalThis.fetch = fetchMock as unknown as typeof fetch;
});

type Message = {
	embeds: { title: string; description: string; fields: { value: string }[] }[];
	components: { components: { label: string; custom_id: string }[] }[];
};
const posts = (channel = 'deployments-id'): Message[] =>
	fetchMock.mock.calls
		.filter(([url]) => String(url).includes(`/channels/${channel}/`))
		.map(([, init]) => JSON.parse(String((init as RequestInit).body)));

const request = (overrides: Record<string, unknown> = {}) => ({
	version: 1,
	project: 'creatrgrid',
	product: 'creatrgrid',
	repository: 'ideaSquared/creatrgrid',
	environment: 'staging',
	sha: SHA,
	branch: 'my-fix',
	actor: 'octocat',
	reason: 'Actions is down',
	bypassed: ["check 'test' did not pass"],
	at: new Date().toISOString(),
	...overrides,
});

const call = async (path: string, payload: unknown, secret = SECRET) => {
	const body = JSON.stringify(payload);
	const key = await crypto.subtle.importKey('raw', encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	const signature = `sha256=${hex(await crypto.subtle.sign('HMAC', key, encode(body)))}`;
	return worker.fetch(new Request(`http://bot${path}`, { method: 'POST', body, headers: { 'X-Ship-Signature-256': signature } }), env);
};

const open = async (overrides: Record<string, unknown> = {}): Promise<string> => {
	const response = await call('/break-glass', request(overrides));
	expect(response.status).toBe(200);
	return ((await response.json()) as { id: string }).id;
};
const status = async (id: string) => (await call('/break-glass/status', { id })).json();

const interact = async (payload: unknown, tamper = '') => {
	const body = JSON.stringify(payload);
	const timestamp = '1766534400';
	const signature = hex(await crypto.subtle.sign({ name: 'Ed25519' }, discord.privateKey, encode(timestamp + body)));
	return worker.fetch(
		new Request('http://bot/discord/interactions', {
			method: 'POST',
			body: body + tamper,
			headers: { 'X-Signature-Ed25519': signature, 'X-Signature-Timestamp': timestamp },
		}),
		env,
	);
};
const ADMIN = '8';
const press = async (action: string, id: string, permissions = ADMIN, name = 'Alex') => {
	const response = await interact({
		type: 3,
		data: { custom_id: `break-glass:${action}:${id}` },
		member: { permissions, user: { id: '42', username: 'alex', global_name: name } },
	});
	return (await response.json()) as { type: number; data: Message & { content?: string; flags?: number } };
};

describe('asking for approval', () => {
	it('posts who, what, why and the skipped rules, with buttons', async () => {
		const id = await open();
		const [message] = posts();
		expect(message?.embeds[0]?.title).toContain('creatrgrid to staging');
		['octocat', 'Actions is down', "check 'test' did not pass", SHA].forEach((part) =>
			expect(message?.embeds[0]?.description).toContain(part),
		);
		expect(message?.components[0]?.components.map((b) => b.custom_id)).toEqual([`break-glass:approve:${id}`, `break-glass:deny:${id}`]);
		expect(await status(id)).toEqual({ status: 'pending' });
	});

	it('refuses a wrong secret (the deploy report one included), an old request, a bad one and an unknown project', async () => {
		expect((await call('/break-glass', request(), 'ship-secret')).status).toBe(401);
		expect((await call('/break-glass', request({ at: new Date(Date.now() - 10 * 60_000).toISOString() }))).status).toBe(400);
		expect((await call('/break-glass', request({ sha: 'main' }))).status).toBe(400);
		expect((await call('/break-glass', request({ project: 'constructor' }))).status).toBe(404);
		expect(posts()).toEqual([]);
	});

	it('does not know a request it never opened', async () => {
		expect((await call('/break-glass/status', { id: crypto.randomUUID() })).status).toBe(404);
	});
});

describe('answering in Discord', () => {
	it('answers the check Discord makes when the URL is saved', async () => {
		expect(await (await interact({ type: 1 })).json()).toEqual({ type: 1 });
		expect((await interact({ type: 1 }, ' ')).status).toBe(401);
	});

	it.each([
		['approve', 'approved'],
		['deny', 'denied'],
	])('%s: tells shipper, and replaces the buttons with who answered', async (action, answer) => {
		const id = await open();
		const reply = await press(action, id);
		expect(reply.type).toBe(7);
		expect(reply.data.components).toEqual([]);
		expect(reply.data.embeds[0]?.fields[0]?.value).toContain('<@42>');
		expect(await status(id)).toEqual({ status: answer, by: 'Alex' });
	});

	it('ignores anyone who is not an administrator, and tells only them', async () => {
		const id = await open();
		// Every permission except administrator.
		const reply = await press('approve', id, String((1n << 50n) - 1n - 8n));
		expect(reply).toMatchObject({ type: 4, data: { flags: 64 } });
		expect(await status(id)).toEqual({ status: 'pending' });
	});

	it('keeps the first answer', async () => {
		const id = await open();
		await press('deny', id, ADMIN, 'First');
		await press('approve', id, ADMIN, 'Second');
		expect(await status(id)).toEqual({ status: 'denied', by: 'First' });
	});

	it('cannot approve a request after it expired', async () => {
		const id = await open();
		await runInDurableObject(BREAK_GLASS.getByName(id), async (_o: BreakGlass, ctx) => {
			const state = await ctx.storage.get<BreakGlassState>('request');
			await ctx.storage.put('request', { ...state, expiresAt: Date.now() - 1 });
		});
		const reply = await press('approve', id);
		expect(reply.data.embeds[0]?.title).toContain('expired');
		expect(await status(id)).toEqual({ status: 'expired' });
	});
});

describe('reporting the result', () => {
	const report = (overrides: Record<string, unknown> = {}) => ({
		version: 1,
		project: 'creatrgrid',
		product: 'creatrgrid',
		repository: 'ideaSquared/creatrgrid',
		environment: 'staging',
		outcome: 'shipped',
		actor: 'octocat',
		at: new Date().toISOString(),
		sha: SHA,
		previousSha: null,
		compareUrl: null,
		runUrl: `https://github.com/ideaSquared/creatrgrid/commit/${SHA}`,
		totalCommits: 0,
		commits: [],
		components: [{ name: 'api', status: 'deployed' }],
		failures: [],
		...overrides,
	});

	it('posts the result of an approved deploy, marked as break glass', async () => {
		const id = await open();
		await press('approve', id);
		expect((await call(`/break-glass/${id}/report`, report())).status).toBe(200);
		const embed = posts()[1]?.embeds[0];
		expect(embed?.title).toContain('break glass');
		expect(embed?.description).toContain('approved by **Alex**: Actions is down');
		expect(embed?.description).toContain('[View the commit]');
	});

	it('refuses a report nobody approved, or for a different commit', async () => {
		const id = await open();
		expect((await call(`/break-glass/${id}/report`, report())).status).toBe(409);
		await press('approve', id);
		expect((await call(`/break-glass/${id}/report`, report({ sha: 'f'.repeat(40) }))).status).toBe(409);
		expect(posts()).toHaveLength(1);
	});
});
