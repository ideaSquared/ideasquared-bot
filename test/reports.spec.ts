import { beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';

const SECRET = 'report-secret';
const env = { DISCORD_BOT_TOKEN: 'bot-token', TASK_REPORT_SECRET: SECRET, DISCORD_CHANNEL_BOT_LOGS: 'logs-id' };
const report = { channel: 'task-reports', task: 'Dependency sweep', status: 'ok', summary: '3 PRs ready to merge' };

let channels: { id: string; name: string; type: number }[];
let postStatus: number;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
	channels = [
		'needs-you',
		'to-review',
		'weekly-digest',
		'security-ops',
		'task-reports',
		'social-ops',
		'fin-ops-announcements',
		'fin-ops-chat',
	].map((name) => ({
		id: `${name}-id`,
		name,
		type: 0,
	}));
	postStatus = 200;
	fetchMock = vi.fn(async (url: string) => {
		if (url.endsWith('/guilds/1066068524109414473/channels')) return Response.json(channels);
		if (url.endsWith('/guilds/1066068524109414473/roles')) return Response.json([{ id: 'team-id', name: 'ideaSquared' }]);
		return url.includes('/channels/logs-id/') ? new Response('{}') : new Response('secret body', { status: postStatus });
	});
	globalThis.fetch = fetchMock as unknown as typeof fetch;
});

const send = (body: unknown, auth: string | null = `Bearer ${SECRET}`, e: Record<string, string> = env) =>
	worker.fetch(
		new Request('http://example.com/report', {
			method: 'POST',
			body: typeof body === 'string' ? body : JSON.stringify(body),
			headers: auth ? { Authorization: auth } : {},
		}),
		e,
	);
const postsTo = (channel: string) =>
	fetchMock.mock.calls
		.filter(([url]) => String(url).endsWith(`/channels/${channel}/messages`))
		.map(([, init]) => JSON.parse(String((init as RequestInit).body)));

describe('POST /report', () => {
	it('posts a routine report without a ping', async () => {
		const res = await send({ ...report, lines: ['creatrgrid: #170', 'eng: @everyone'], link: 'https://example.com/run' });
		expect(res.status).toBe(200);
		const [message] = postsTo('task-reports-id');
		expect(message.content).toBeUndefined();
		expect(message.allowed_mentions).toEqual({ parse: [] });
		expect(message.embeds[0]).toMatchObject({
			title: '✅ Dependency sweep',
			url: 'https://example.com/run',
			description: '3 PRs ready to merge\n- creatrgrid: #170\n- eng: @everyone',
		});
	});

	it.each(['needs-you', 'to-review', 'weekly-digest', 'security-ops', 'task-reports', 'social-ops', 'fin-ops-announcements'])(
		'posts an ok report to #%s without pinging anyone',
		async (channel) => {
			expect((await send({ ...report, channel })).status).toBe(200);
			expect(postsTo(`${channel}-id`)[0].allowed_mentions).toEqual({ parse: [] });
			expect(postsTo(`${channel}-id`)[0].content).toBeUndefined();
		},
	);

	it.each(['attention', 'failed'])('pings the ideaSquared team role, never @everyone, when the status is %s', async (status) => {
		expect((await send({ ...report, channel: 'needs-you', status })).status).toBe(200);
		const [message] = postsTo('needs-you-id');
		expect(message.content).toBe('<@&team-id>');
		expect(message.allowed_mentions).toEqual({ parse: [], roles: ['team-id'] });
	});

	it('refuses a missing or wrong token, and an unset secret', async () => {
		expect((await send(report, null)).status).toBe(401);
		expect((await send(report, 'Bearer nope')).status).toBe(401);
		expect((await send(report, `Bearer ${SECRET}`, { DISCORD_BOT_TOKEN: 'bot-token' })).status).toBe(503);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it.each([
		['another channel', { ...report, channel: 'fin-ops-chat' }, 'channel'],
		['a link that is not https', { ...report, link: 'http://example.com' }, 'link'],
		['a long line', { ...report, lines: ['x'.repeat(301)] }, 'lines.0'],
		['an empty summary', { ...report, summary: '' }, 'summary'],
	])('refuses %s, naming the field', async (_, body, field) => {
		const res = await send(body);
		expect(res.status).toBe(400);
		expect(await res.text()).toBe(`Invalid report: ${field}`);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('refuses a body that is not JSON', async () => {
		expect((await send('not json')).status).toBe(400);
	});

	it('says when the channel does not exist yet', async () => {
		channels = [];
		expect((await send(report)).status).toBe(503);
		expect(postsTo('logs-id')[0].content).toContain('#task-reports');
	});

	it("reports a Discord failure by status only, never Discord's reply or the report", async () => {
		postStatus = 403;
		expect((await send(report)).status).toBe(502);
		const [log] = postsTo('logs-id');
		expect(log.content).toContain('HTTP 403');
		expect(log.content).not.toContain('secret body');
		expect(log.content).not.toContain('3 PRs');
	});
});
