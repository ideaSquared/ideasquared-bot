import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createReminder, reminderMonth, sendBookkeepingReminder } from '../src/fin-ops';

const env = { DISCORD_BOT_TOKEN: 'bot-token', DISCORD_CHANNEL_BOT_LOGS: 'logs-id' };
const DUE = new Date('2027-01-01T18:40:00Z');

const fakeKv = () => {
	const store = new Map<string, string>();
	return {
		get: async (k: string) => store.get(k) ?? null,
		put: async (k: string, v: string) => void store.set(k, v),
		delete: async (k: string) => void store.delete(k),
	} as unknown as KVNamespace;
};

let channels: { id: string; name: string; type: number }[];
let postStatus: number;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
	channels = [{ id: 'fin-id', name: 'fin-ops-announcements', type: 0 }];
	postStatus = 200;
	fetchMock = vi.fn(async (url: string) => {
		if (url.endsWith('/guilds/1066068524109414473/channels')) return Response.json(channels);
		if (url.endsWith('/guilds/1066068524109414473/roles')) return Response.json([{ id: 'team-id', name: 'ideaSquared' }]);
		return new Response('{}', { status: url.includes('/channels/fin-id/') ? postStatus : 200 });
	});
	globalThis.fetch = fetchMock as unknown as typeof fetch;
});

const postsTo = (channel: string) =>
	fetchMock.mock.calls
		.filter(([url]) => String(url).endsWith(`/channels/${channel}/messages`))
		.map(([, init]) => JSON.parse(String((init as RequestInit).body)));

describe('reminderMonth', () => {
	it('is due from 18:40 UK time on the 1st, for the month before', () => {
		expect(reminderMonth(new Date('2027-01-01T18:39:00Z'))).toBeUndefined();
		expect(reminderMonth(DUE)).toBe('December 2026');
		expect(reminderMonth(new Date('2027-01-01T23:55:00Z'))).toBe('December 2026');
		expect(reminderMonth(new Date('2027-01-02T18:40:00Z'))).toBeUndefined();
	});

	it('follows British Summer Time', () => {
		expect(reminderMonth(new Date('2027-07-01T17:35:00Z'))).toBeUndefined();
		expect(reminderMonth(new Date('2027-07-01T17:40:00Z'))).toBe('June 2027');
		// Already the 2nd in the UK
		expect(reminderMonth(new Date('2027-07-01T23:30:00Z'))).toBeUndefined();
	});
});

describe('sendBookkeepingReminder', () => {
	it('posts once a month', async () => {
		const kv = fakeKv();
		await sendBookkeepingReminder(env, { BOT_STATE: kv }, DUE);
		await sendBookkeepingReminder(env, { BOT_STATE: kv }, new Date('2027-01-01T18:45:00Z'));
		expect(postsTo('fin-id')).toEqual([createReminder('December 2026', undefined, 'team-id')]);
		expect(postsTo('fin-id')[0].content).toBe('<@&team-id>');
		await sendBookkeepingReminder(env, { BOT_STATE: kv }, new Date('2027-02-01T18:40:00Z'));
		expect(postsTo('fin-id')).toHaveLength(2);
	});

	it('does nothing when it is not due', async () => {
		await sendBookkeepingReminder(env, { BOT_STATE: fakeKv() }, new Date('2027-01-03T18:40:00Z'));
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('links to the inbox folder when one is configured', async () => {
		await sendBookkeepingReminder({ ...env, FIN_OPS_INBOX_URL: 'https://example.com/inbox' }, { BOT_STATE: fakeKv() }, DUE);
		expect(postsTo('fin-id')[0].embeds[0].description).toContain('[0 Inbox](https://example.com/inbox)');
	});

	it('reports a failed post and tries again on the next run', async () => {
		const kv = fakeKv();
		postStatus = 403;
		await sendBookkeepingReminder(env, { BOT_STATE: kv }, DUE);
		expect(postsTo('logs-id')[0].content).toContain('Bookkeeping reminder could not be posted');
		postStatus = 200;
		await sendBookkeepingReminder(env, { BOT_STATE: kv }, new Date('2027-01-01T18:45:00Z'));
		expect(postsTo('fin-id')).toHaveLength(2);
	});

	it('pings nobody while the month cannot be saved, then posts once', async () => {
		const kv = fakeKv();
		const put = vi.spyOn(kv, 'put').mockRejectedValue(new Error('KV is down'));
		await sendBookkeepingReminder(env, { BOT_STATE: kv }, DUE);
		await sendBookkeepingReminder(env, { BOT_STATE: kv }, new Date('2027-01-01T18:45:00Z'));
		expect(postsTo('fin-id')).toHaveLength(0);
		expect(postsTo('logs-id')[0].content).toContain('it is retried every 5 minutes today');
		put.mockRestore();
		await sendBookkeepingReminder(env, { BOT_STATE: kv }, new Date('2027-01-01T18:50:00Z'));
		await sendBookkeepingReminder(env, { BOT_STATE: kv }, new Date('2027-01-01T18:55:00Z'));
		expect(postsTo('fin-id')).toHaveLength(1);
	});

	it('says so when a failed post cannot be retried', async () => {
		const kv = fakeKv();
		vi.spyOn(kv, 'delete').mockRejectedValue(new Error('KV is down'));
		postStatus = 403;
		await sendBookkeepingReminder(env, { BOT_STATE: kv }, DUE);
		expect(postsTo('logs-id')[0].content).toContain('will not be retried');
	});

	it('waits for the channel when it does not exist yet', async () => {
		channels = [];
		await sendBookkeepingReminder(env, { BOT_STATE: fakeKv() }, DUE);
		expect(postsTo('logs-id')).toHaveLength(1);
	});
});
