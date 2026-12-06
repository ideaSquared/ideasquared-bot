import { beforeEach, describe, expect, it, vi } from 'vitest';
import { env as testEnv, reset } from 'cloudflare:test';
import { logToBotLogs } from '../src/discord';
import worker from '../src/index';
import { decide, THROTTLE_WINDOW_MS, throttleKey, type ThrottleBindings } from '../src/throttle';

const bindings = testEnv as unknown as ThrottleBindings;
const env = {
	DISCORD_BOT_TOKEN: 'bot-token',
	DISCORD_CHANNEL_BOT_LOGS: 'logs-id',
	DISCORD_CHANNEL_ALL_RELEASES: 'all-releases-id',
	DISCORD_CHANNEL_ALL_DEPLOYMENTS: 'all-deployments-id',
	DISCORD_CHANNEL_ALL_ALERTS: 'all-alerts-id',
	LOG_THROTTLE: bindings.LOG_THROTTLE,
} as unknown as Record<string, string>;

let fetchMock: ReturnType<typeof vi.fn>;
const logPosts = (): string[] =>
	fetchMock.mock.calls
		.filter(([url]) => String(url).includes('/channels/logs-id/'))
		.map(([, init]) => JSON.parse(String((init as RequestInit).body)).content);

beforeEach(async () => {
	await reset();
	fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
	globalThis.fetch = fetchMock as unknown as typeof fetch;
});

describe('decide', () => {
	it('posts the first report, holds back repeats, then posts again with the count once the window has passed', () => {
		const first = decide({}, 'k', 0);
		expect(first.decision).toEqual({ post: true, suppressed: 0 });
		const second = decide(first.state, 'k', 1000);
		const third = decide(second.state, 'k', 2000);
		expect(second.decision.post).toBe(false);
		expect(third.decision.post).toBe(false);
		expect(decide(third.state, 'k', THROTTLE_WINDOW_MS + 1).decision).toEqual({ post: true, suppressed: 2 });
	});

	it('keeps different reports apart and forgets expired ones', () => {
		const { state } = decide({}, 'a', 0);
		expect(decide(state, 'b', 1).decision.post).toBe(true);
		expect(Object.keys(decide(state, 'b', THROTTLE_WINDOW_MS + 1).state)).toEqual(['b']);
	});

	it('keeps the held-back count of an expired report when a different report arrives', () => {
		const a1 = decide({}, 'a', 0);
		const a2 = decide(a1.state, 'a', 1);
		const a3 = decide(a2.state, 'a', 2);
		const b = decide(a3.state, 'b', THROTTLE_WINDOW_MS + 1);
		expect(decide(b.state, 'a', THROTTLE_WINDOW_MS + 2).decision).toEqual({ post: true, suppressed: 2 });
	});
});

describe('throttleKey', () => {
	it('treats reports that differ only in numbers as the same', () => {
		const a = throttleKey('webhook-delivery-failed', 'ADS issues delivery failed: {"retry_after": 0.909}');
		const b = throttleKey('webhook-delivery-failed', 'ADS issues delivery failed: {"retry_after": 0.94}');
		expect(a).toBe(b);
		expect(throttleKey('webhook-delivery-failed', 'Pairflix issues delivery failed')).not.toBe(a);
	});

	it('keeps reports with different HTTP statuses apart', () => {
		expect(throttleKey('alert-delivery-failed', 'Alert delivery failed: HTTP 429')).not.toBe(
			throttleKey('alert-delivery-failed', 'Alert delivery failed: HTTP 403'),
		);
	});
});

describe('#bot-logs throttling', () => {
	it('posts one report when the same failure is reported many times at once', async () => {
		const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
		await Promise.all(
			Array.from({ length: 20 }, (_, i) => logToBotLogs(env, 'webhook-delivery-failed', `ADS issues delivery failed: retry_after 0.9${i}`)),
		);
		expect(logPosts()).toHaveLength(1);
		// The console still records every one.
		expect(spy.mock.calls).toHaveLength(20);
		spy.mockRestore();
	});

	it('still posts a different report straight away', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		await logToBotLogs(env, 'webhook-delivery-failed', 'ADS issues delivery failed');
		await logToBotLogs(env, 'domain-error', 'Domain watcher error: RDAP 503');
		expect(logPosts()).toHaveLength(2);
		vi.restoreAllMocks();
	});
});

describe('rate limits', () => {
	const sign = async (secret: string, body: string) => {
		const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
		const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
		return 'sha256=' + [...sig].map((b) => b.toString(16).padStart(2, '0')).join('');
	};

	it('keeps retrying a rate-limited send beyond two attempts and delivers it', async () => {
		let calls = 0;
		fetchMock.mockImplementation(async () =>
			calls++ < 5 ? new Response(JSON.stringify({ retry_after: 0 }), { status: 429 }) : new Response('{}', { status: 200 }),
		);
		const body = JSON.stringify({ repository: { name: 'repo' }, sender: { login: 'user' }, action: 'closed', issue: { number: 1 } });
		const res = await worker.fetch(
			new Request('http://example.com/ads', {
				method: 'POST',
				body,
				headers: { 'X-GitHub-Event': 'issues', 'X-Hub-Signature-256': await sign('s', body) },
			}),
			{ ...env, GITHUB_WEBHOOK_SECRET_ADS: 's', DISCORD_CHANNEL_ADS_GITHUB: 'ads-github-id' },
		);
		expect(res.status).toBe(200);
		expect(logPosts()).toHaveLength(0);
	});
});
