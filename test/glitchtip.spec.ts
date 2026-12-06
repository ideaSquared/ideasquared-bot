import { beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { issueType } from '../src/glitchtip';

const SECRET = 'glitchtip-secret';

const env = {
	DISCORD_BOT_TOKEN: 'bot-token',
	GLITCHTIP_WEBHOOK_SECRET_ADS: SECRET,
	DISCORD_CHANNEL_ADS_ALERTS: 'ads-alerts-id',
	DISCORD_CHANNEL_BOT_LOGS: 'logs-id',
	DISCORD_CHANNEL_ALL_RELEASES: 'all-releases-id',
	DISCORD_CHANNEL_ALL_DEPLOYMENTS: 'all-deployments-id',
	DISCORD_CHANNEL_ALL_ALERTS: 'all-alerts-id',
};

// What GlitchTip 7's generic webhook recipient sends for an issue alert (apps/alerts/webhooks.py).
const issueAlert = {
	text: 'GlitchTip Alert',
	attachments: [
		{
			mrkdown_in: ['text'],
			title: 'TypeError: Cannot read properties of undefined (user alex@example.com)',
			title_link: 'https://glitchtip.example.com/ideasquared/issues/42',
			text: 'handler in src/routes/users.ts',
			color: '#e52b50',
			fields: [
				{ title: 'Project', value: 'service-gateway', short: true },
				{ title: 'Environment', value: 'production', short: true },
				{ title: 'User', value: 'alex@example.com', short: false },
			],
		},
	],
};

const send = (payload: unknown, secret: string | null = SECRET, project = 'ads', e: Record<string, string> = env, raw?: string) =>
	worker.fetch(
		new Request(`http://example.com/alert/glitchtip/${project}${secret === null ? '' : `?secret=${encodeURIComponent(secret)}`}`, {
			method: 'POST',
			body: raw ?? JSON.stringify(payload),
		}),
		e,
	);

type Message = {
	content?: string;
	allowed_mentions: { parse: string[] };
	embeds: { title: string; url?: string; color: number; fields: { name: string; value: string }[]; footer: { text: string } }[];
};

let fetchMock: ReturnType<typeof vi.fn>;
const posted = (): { channel: string; message: Message }[] =>
	fetchMock.mock.calls
		// Copies to the #all-* overview channels are checked in channels.spec.ts
		.filter(([url]) => !String(url).includes('/channels/all-'))
		.map(([url, init]) => ({
			channel: String(url).split('/channels/')[1].split('/')[0],
			message: JSON.parse(String((init as RequestInit).body)),
		}));

beforeEach(() => {
	fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
	globalThis.fetch = fetchMock as unknown as typeof fetch;
});

describe('POST /alert/glitchtip/:project', () => {
	it('posts the issue to the project alerts channel as an embed without a ping', async () => {
		const res = await send(issueAlert);
		expect(res.status).toBe(200);
		const [{ channel, message }] = posted();
		expect(channel).toBe('ads-alerts-id');
		expect(message.content).toBeUndefined();
		expect(message.allowed_mentions).toEqual({ parse: [] });
		expect(message.embeds).toHaveLength(1);
		expect(message.embeds[0].title).toBe('🐞 TypeError');
		expect(message.embeds[0].url).toBe('https://glitchtip.example.com/ideasquared/issues/42');
		expect(message.embeds[0].color).toBe(0xe52b50);
		expect(message.embeds[0].fields).toEqual([{ name: 'GlitchTip project', value: 'service-gateway', inline: true }]);
		expect(message.embeds[0].footer.text).toBe('GlitchTip · AdoptDontShop');
	});

	it('drops the message part of the title, the culprit and the tags', async () => {
		await send(issueAlert);
		const body = JSON.stringify(posted()[0].message);
		expect(body).not.toContain('alex@example.com');
		expect(body).not.toContain('Cannot read properties');
		expect(body).not.toContain('src/routes/users.ts');
	});

	it('accepts the test notification, which has no link or fields', async () => {
		const res = await send({
			text: 'GlitchTip Test Notification',
			attachments: [{ title: 'GlitchTip Test Notification', title_link: '', text: 'Test' }],
		});
		expect(res.status).toBe(200);
		const [{ message }] = posted();
		expect(message.embeds[0].title).toBe('🐞 Error');
		expect(message.embeds[0].url).toBeUndefined();
		expect(message.embeds[0].fields).toEqual([]);
	});

	it('rejects a wrong or missing secret and posts nothing', async () => {
		expect((await send(issueAlert, 'wrong')).status).toBe(401);
		expect((await send(issueAlert, null)).status).toBe(401);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('rejects a malformed body', async () => {
		expect((await send(undefined, SECRET, 'ads', env, 'not json')).status).toBe(400);
		expect((await send({ text: 'GlitchTip Alert', attachments: [] })).status).toBe(400);
		expect((await send({ attachments: [{ title_link: 'https://x' }] })).status).toBe(400);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('rejects an unknown project', async () => {
		expect((await send(issueAlert, SECRET, 'nope')).status).toBe(400);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('answers 503 when the project has no GlitchTip secret', async () => {
		const { GLITCHTIP_WEBHOOK_SECRET_ADS, ...rest } = env;
		expect((await send(issueAlert, SECRET, 'ads', rest)).status).toBe(503);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('never logs the secret', async () => {
		const spies = (['log', 'info', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
		fetchMock.mockImplementation(async () => new Response('{}', { status: 500 }));
		await send(issueAlert);
		const logged = JSON.stringify([
			...spies.flatMap((s) => s.mock.calls),
			...fetchMock.mock.calls.map(([url, init]) => [String(url), String((init as RequestInit).body)]),
		]);
		expect(logged).not.toContain(SECRET);
		expect(logged).not.toContain('alex@example.com');
		spies.forEach((s) => s.mockRestore());
	});
});

describe('issueType', () => {
	it('keeps only the exception type', () => {
		expect(issueType('ValueError: bad input from bo@example.com')).toBe('ValueError');
		expect(issueType('django.db.IntegrityError')).toBe('django.db.IntegrityError');
		expect(issueType('Something broke for Bo')).toBe('Error');
	});
});
