import { beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';

const SECRET = 'media-secret';
const SERVERS = {
	ideasquared: '1066068524109414473',
	adoptdontshop: '1579227789201121361',
	creatrgrid: '1579228636274499697',
	wellyboot: '1579228949731479734',
};
const post = {
	id: '7f1c9a52-6f0e-4d0b-9a53-0f5a3a1c2b4d',
	brand: 'creatrgrid',
	text: 'Hello @everyone',
	links: [
		{ platform: 'instagram', url: 'https://www.instagram.com/p/abc/' },
		{ platform: 'linkedin', url: 'https://www.linkedin.com/feed/update/(1)' },
	],
	imageUrl: 'https://example.com/media/a.jpg',
};

let stored: Map<string, string>;
let kv: { get: (key: string) => Promise<string | null>; put: (key: string, value: string) => Promise<void> };
let channelName: string;
let postStatus: number;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
	stored = new Map();
	kv = {
		get: async (key) => stored.get(key) ?? null,
		put: async (key, value) => void stored.set(key, value),
	};
	channelName = 'media-announcements';
	postStatus = 200;
	fetchMock = vi.fn(async (url: string) => {
		const guild = /\/guilds\/(\d+)\/channels$/.exec(url)?.[1];
		if (guild)
			return Response.json([
				{ id: `announcements-${guild}`, name: 'announcements', type: 0 },
				{ id: `media-${guild}`, name: channelName, type: 0 },
			]);
		return url.includes('/channels/logs-id/') ? new Response('{}') : new Response('secret body', { status: postStatus });
	});
	globalThis.fetch = fetchMock as unknown as typeof fetch;
});

const send = (body: unknown, auth: string | null = `Bearer ${SECRET}`, overrides: Record<string, unknown> = {}) =>
	worker.fetch(
		new Request('http://example.com/media', {
			method: 'POST',
			body: typeof body === 'string' ? body : JSON.stringify(body),
			headers: auth ? { Authorization: auth } : {},
		}),
		{
			DISCORD_BOT_TOKEN: 'bot-token',
			MEDIA_ANNOUNCE_SECRET: SECRET,
			DISCORD_CHANNEL_BOT_LOGS: 'logs-id',
			BOT_STATE: kv,
			...overrides,
		} as unknown as Record<string, string>,
	);
const messages = () =>
	fetchMock.mock.calls
		.filter(([url]) => String(url).endsWith('/messages'))
		.map(([url, init]) => ({
			channel: String(url).split('/channels/')[1].split('/')[0],
			body: JSON.parse(String((init as RequestInit).body)),
		}));

describe('POST /media', () => {
	it('posts one embed with the text, links and image, and no ping', async () => {
		expect((await send(post)).status).toBe(200);
		expect(messages()).toHaveLength(1);
		const [{ channel, body }] = messages();
		expect(channel).toBe(`media-${SERVERS.creatrgrid}`);
		expect(body.content).toBeUndefined();
		expect(body.allowed_mentions).toEqual({ parse: [] });
		expect(body.embeds).toEqual([
			expect.objectContaining({
				title: '📣 New post from CreatrGrid',
				url: 'https://www.instagram.com/p/abc/',
				description:
					'Hello @everyone\n\n[Instagram](https://www.instagram.com/p/abc/) · [LinkedIn](https://www.linkedin.com/feed/update/%281%29)',
				image: { url: 'https://example.com/media/a.jpg' },
			}),
		]);
	});

	it.each(Object.entries(SERVERS))('sends %s posts to its own server', async (brand, guild) => {
		expect((await send({ ...post, brand })).status).toBe(200);
		expect(messages().map((m) => m.channel)).toEqual([`media-${guild}`]);
	});

	it('posts the same post once, however often it is sent', async () => {
		await send(post);
		const again = await send(post);
		expect(await again.json()).toEqual({ ok: true, duplicate: true });
		expect(messages()).toHaveLength(1);
		expect(messages()[0].body).toMatchObject({ nonce: '7f1c9a526f0e4d0b9a530f5a3', enforce_nonce: true });
	});

	it('can be sent again after Discord failed, which is reported by status only', async () => {
		postStatus = 403;
		expect((await send(post)).status).toBe(502);
		const report = messages().find((m) => m.channel === 'logs-id');
		expect(report?.body.content).toContain('HTTP 403');
		expect(report?.body.content).not.toContain('secret body');
		expect(report?.body.content).not.toContain('Hello');
		postStatus = 200;
		expect(await (await send(post)).json()).toEqual({ ok: true });
	});

	it('still answers 200 when the marker cannot be saved, because the post is out', async () => {
		const { put } = kv;
		kv.put = async (key, value) => {
			if (key.startsWith('media:')) throw new Error('KV is down');
			return put(key, value);
		};
		expect((await send(post)).status).toBe(200);
	});

	it('refuses a missing or wrong token, and an unset secret', async () => {
		expect((await send(post, null)).status).toBe(401);
		expect((await send(post, 'Bearer nope')).status).toBe(401);
		expect((await send(post, `Bearer ${SECRET}`, { MEDIA_ANNOUNCE_SECRET: undefined })).status).toBe(503);
		expect((await send(post, 'Bearer other', { TASK_REPORT_SECRET: 'other' })).status).toBe(401);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it.each([
		['a brand without a channel', { ...post, brand: 'pairflix' }, 'brand'],
		['a post with no public link', { ...post, links: [] }, 'links'],
		['a link that is not https', { ...post, links: [{ platform: 'x', url: 'http://x.com/a' }] }, 'links.0.url'],
		['an image that is not https', { ...post, imageUrl: 'http://example.com/a.jpg' }, 'imageUrl'],
		['a long text', { ...post, text: 'x'.repeat(2001) }, 'text'],
		['an id that is not a UUID', { ...post, id: 'abc' }, 'id'],
	])('refuses %s, naming the field', async (_, body, field) => {
		const res = await send(body);
		expect(res.status).toBe(400);
		expect(await res.text()).toBe(`Invalid post: ${field}`);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('refuses a body that is not JSON', async () => {
		expect((await send('not json')).status).toBe(400);
	});

	it('never falls back to another channel when its own is missing', async () => {
		channelName = 'something-else';
		expect((await send(post)).status).toBe(503);
		expect(messages().map((m) => m.channel)).toEqual(['logs-id']);
		expect(messages()[0].body.content).toContain('#media-announcements channel in the CreatrGrid server');
	});

	it('keeps the longest accepted post inside the embed limit', async () => {
		const url = `https://example.com/${'a'.repeat(280)}`;
		const links = Array.from({ length: 6 }, () => ({ platform: 'instagram', url }));
		expect((await send({ ...post, text: 'x'.repeat(2000), links })).status).toBe(200);
		expect(messages()[0].body.embeds[0].description.length).toBeLessThanOrEqual(4096);
	});
});
