import { beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';

const SECRET = 'alert-secret';

const env = {
	DISCORD_BOT_TOKEN: 'bot-token',
	ALERT_SECRET: SECRET,
	DISCORD_CHANNEL_ADS_ALERTS: 'ads-alerts-id',
	DISCORD_CHANNEL_BOT_LOGS: 'logs-id',
	DISCORD_CHANNEL_ALL_RELEASES: 'all-releases-id',
	DISCORD_CHANNEL_ALL_DEPLOYMENTS: 'all-deployments-id',
	DISCORD_CHANNEL_ALL_ALERTS: 'all-alerts-id',
};

const firing = {
	version: '4',
	status: 'firing',
	receiver: 'bot',
	groupLabels: { alertname: 'ServiceDown' },
	commonLabels: { alertname: 'ServiceDown', severity: 'critical', job: 'service-pets' },
	commonAnnotations: {},
	externalURL: 'http://alertmanager:9093',
	alerts: [
		{
			status: 'firing',
			labels: { alertname: 'ServiceDown', severity: 'critical', job: 'service-pets' },
			annotations: { summary: 'service-pets is down', description: 'No scrape for 2 minutes', runbook: 'docs/runbooks/service-down.md' },
			startsAt: '2026-11-14T23:00:00Z',
		},
	],
};

const send = (payload: unknown, auth: string | null = `Bearer ${SECRET}`, project = 'ads', e: Record<string, string> = env) =>
	worker.fetch(
		new Request(`http://example.com/alert/alertmanager/${project}`, {
			method: 'POST',
			body: JSON.stringify(payload),
			headers: auth ? { Authorization: auth } : {},
		}),
		e,
	);

type Message = {
	content?: string;
	allowed_mentions: { parse: string[]; roles?: string[] };
	embeds: { title: string; color: number; description?: string; footer: { text: string } }[];
};

let fetchMock: ReturnType<typeof vi.fn>;
const posted = (): { channel: string; message: Message }[] =>
	fetchMock.mock.calls
		// Copies to the #all-* overview channels are checked in channels.spec.ts
		.filter(([url]) => String(url).endsWith('/messages') && !String(url).includes('/channels/all-'))
		.map(([url, init]) => ({
			channel: String(url).split('/channels/')[1].split('/')[0],
			message: JSON.parse(String((init as RequestInit).body)),
		}));

beforeEach(() => {
	fetchMock = vi.fn(async (url: string) =>
		url.endsWith('/guilds/1579227789201121361/roles')
			? Response.json([{ id: 'team-id', name: 'Team' }])
			: new Response('{}', { status: 200 }),
	);
	globalThis.fetch = fetchMock as unknown as typeof fetch;
});

describe('POST /alert/alertmanager/:project', () => {
	it('posts a critical firing alert to the project alerts channel with @everyone', async () => {
		const res = await send(firing);
		expect(res.status).toBe(200);
		const [{ channel, message }] = posted();
		expect(channel).toBe('ads-alerts-id');
		expect(message.content).toBe('@everyone');
		expect(message.allowed_mentions).toEqual({ parse: ['everyone'] });
		expect(message.embeds[0].title).toBe('🚨 Firing: ServiceDown');
		expect(message.embeds[0].description).toBe(
			'service-pets is down\nNo scrape for 2 minutes\nRunbook: [docs/runbooks/service-down.md](https://github.com/ideaSquared/adopt-dont-shop/blob/main/docs/runbooks/service-down.md)',
		);
		expect(message.embeds[0].footer.text).toBe('Alertmanager · AdoptDontShop');
	});

	it('names the environment in the title when the alert carries an env label', async () => {
		await send({ ...firing, commonLabels: { ...firing.commonLabels, env: 'staging' } });
		expect(posted()[0].message.embeds[0].title).toBe('🚨 Firing: ServiceDown (staging)');

		await send({ ...firing, status: 'resolved', commonLabels: { ...firing.commonLabels, env: 'production' } });
		expect(posted()[1].message.embeds[0].title).toBe('✅ Resolved: ServiceDown (production)');
	});

	it('leaves an env label that is not a plain name out of the title', async () => {
		await send({ ...firing, commonLabels: { ...firing.commonLabels, env: '[x](https://evil.example)' } });
		expect(posted()[0].message.embeds[0].title).toBe('🚨 Firing: ServiceDown');
	});

	it('prints a runbook that is not a repository path as plain text', async () => {
		const withRunbook = (runbook: string) => ({
			...firing,
			alerts: [{ ...firing.alerts[0], annotations: { summary: 'down', runbook } }],
		});
		await send(withRunbook('../../secrets.md'));
		await send(withRunbook('https://wiki.example/runbook'));
		await send(withRunbook('docs/../../other/x.md'));
		expect(posted().map((p) => p.message.embeds[0].description)).toEqual([
			'down\nRunbook: ../../secrets.md',
			'down\nRunbook: https://wiki.example/runbook',
			'down\nRunbook: docs/../../other/x.md',
		]);
	});

	it('treats a non-critical severity as a warning', async () => {
		await send({ ...firing, commonLabels: { alertname: 'HighLatency', severity: 'warning' } });
		expect(posted()[0].message.embeds[0].title).toBe('⚠️ Firing: HighLatency');
	});

	it('pings the team role for a warning firing alert', async () => {
		await send({ ...firing, commonLabels: { alertname: 'HighGrpcErrorRate', severity: 'warning' } });
		const [{ channel, message }] = posted();
		expect(channel).toBe('ads-alerts-id');
		expect(message.content).toBe('<@&team-id>');
		expect(message.allowed_mentions).toEqual({ parse: [], roles: ['team-id'] });
		expect(message.embeds[0].title).toBe('⚠️ Firing: HighGrpcErrorRate');
	});

	it('posts an info firing alert without pinging anyone', async () => {
		await send({ ...firing, commonLabels: { alertname: 'BackupDone', severity: 'info' } });
		const [{ message }] = posted();
		expect(message.content).toBeUndefined();
		expect(message.allowed_mentions).toEqual({ parse: [] });
		expect(message.embeds[0].title).toBe('ℹ️ Firing: BackupDone');
	});

	it('posts a resolved alert without pinging anyone', async () => {
		await send({ ...firing, status: 'resolved', alerts: [{ ...firing.alerts[0], status: 'resolved' }] });
		const [{ message }] = posted();
		expect(message.content).toBeUndefined();
		expect(message.allowed_mentions).toEqual({ parse: [] });
		expect(message.embeds[0].title).toBe('✅ Resolved: ServiceDown');
	});

	it('rejects a missing or wrong token', async () => {
		expect((await send(firing, null)).status).toBe(401);
		expect((await send(firing, 'Bearer wrong')).status).toBe(401);
		expect((await send(firing, SECRET)).status).toBe(401);
		expect(posted()).toEqual([]);
	});

	it('rejects an unknown project and a payload that is not from Alertmanager', async () => {
		expect((await send(firing, `Bearer ${SECRET}`, 'nope')).status).toBe(400);
		expect((await send({ hello: 'world' })).status).toBe(400);
		expect(posted()).toEqual([]);
	});

	it("takes only the project's own secret once it is set", async () => {
		const own = { ...env, ALERT_SECRET_ADS: 'ads-secret' };
		expect((await send(firing, `Bearer ${SECRET}`, 'ads', own)).status).toBe(401);
		expect((await send(firing, 'Bearer ads-secret', 'pairflix', own)).status).toBe(401);
		expect(posted()).toEqual([]);
		expect((await send(firing, 'Bearer ads-secret', 'ads', own)).status).toBe(200);
		expect(posted().map((p) => p.channel)).toEqual(['ads-alerts-id']);
	});

	it('fails clearly when ALERT_SECRET is not set', async () => {
		const { ALERT_SECRET, ...noSecret } = env;
		expect((await send(firing, `Bearer ${SECRET}`, 'ads', noSecret)).status).toBe(503);
	});

	it('reports a Discord failure by status only', async () => {
		fetchMock.mockImplementationOnce(async () => new Response('{"message":"echo"}', { status: 403 }));
		const res = await send(firing);
		expect(res.status).toBe(502);
		const logPost = posted().find((p) => p.channel === 'logs-id');
		expect(JSON.stringify(logPost)).not.toContain('service-pets is down');
	});
});
