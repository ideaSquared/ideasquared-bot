import { beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';

const SECRET = 'ads-secret';

const env = {
	DISCORD_BOT_TOKEN: 'bot-token',
	GITHUB_WEBHOOK_SECRET_ADS: SECRET,
	GITHUB_WEBHOOK_SECRET_PAIRFLIX: 'pf-secret',
	DISCORD_CHANNEL_ADS_GITHUB: 'ads-github-id',
	DISCORD_CHANNEL_ADS_RELEASES: 'ads-releases-id',
	DISCORD_CHANNEL_ADS_DEPLOYMENTS: 'ads-deployments-id',
	DISCORD_CHANNEL_ADS_ALERTS: 'ads-alerts-id',
	DISCORD_CHANNEL_PAIRFLIX_GITHUB: 'pf-github-id',
	DISCORD_CHANNEL_BOT_LOGS: 'logs-id',
	DISCORD_CHANNEL_ALL_RELEASES: 'all-releases-id',
	DISCORD_CHANNEL_ALL_DEPLOYMENTS: 'all-deployments-id',
	DISCORD_CHANNEL_ALL_ALERTS: 'all-alerts-id',
};

const sign = async (secret: string, body: string) => {
	const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
	return 'sha256=' + [...sig].map((b) => b.toString(16).padStart(2, '0')).join('');
};

const send = async (path: string, event: string, payload: unknown, secret = SECRET, e: Record<string, string> = env) => {
	const body = JSON.stringify(payload);
	return worker.fetch(
		new Request(`http://example.com${path}`, {
			method: 'POST',
			body,
			headers: { 'X-GitHub-Event': event, 'X-Hub-Signature-256': await sign(secret, body) },
		}),
		e,
	);
};

const base = { repository: { name: 'repo' }, sender: { login: 'user' } };
const pr = { ...base, action: 'opened', pull_request: { number: 1, title: 'T', html_url: 'u', state: 'open' } };
const release = { ...base, action: 'published', release: { tag_name: 'v1', html_url: 'u' } };

let fetchMock: ReturnType<typeof vi.fn>;
// Messages only: a channel missing from env is looked up in the venture's server first.
const postedChannels = () =>
	fetchMock.mock.calls
		.map(([url]) => String(url))
		.filter((url) => url.endsWith('/messages') && !url.includes('/channels/all-'))
		.map((url) => url.split('/channels/')[1].split('/')[0]);

beforeEach(() => {
	// A venture server with no channels; every other Discord call succeeds.
	fetchMock = vi.fn(async (url: string) => new Response(url.includes('/guilds/') ? '[]' : '{}', { status: 200 }));
	globalThis.fetch = fetchMock as unknown as typeof fetch;
});

describe('ideaSquared bot', () => {
	it('answers GET /health so deploys can check the Worker is up', async () => {
		const res = await worker.fetch(new Request('http://example.com/health', { method: 'GET' }), env);
		expect(res.status).toBe(200);
		expect(res.headers.get('content-type')).toContain('application/json');
		expect(await res.json()).toEqual({ status: 'ok' });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('405 for non-POST', async () => {
		const res = await worker.fetch(new Request('http://example.com/ads', { method: 'GET' }), env);
		expect(res.status).toBe(405);
	});

	it('404 for unknown project', async () => {
		expect((await send('/nope', 'issues', pr)).status).toBe(404);
	});

	it('401 for bad signature, nothing posted', async () => {
		const res = await send('/ads', 'pull_request', pr, 'wrong-secret');
		expect(res.status).toBe(401);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("401 when signed with another project's secret", async () => {
		expect((await send('/ads', 'pull_request', pr, 'pf-secret')).status).toBe(401);
	});

	it('posts PRs to the private github channel only, as the bot', async () => {
		const res = await send('/ads', 'pull_request', pr);
		expect(res.status).toBe(200);
		expect(postedChannels()).toEqual(['ads-github-id']);
		const [, init] = fetchMock.mock.calls[0];
		expect((init as RequestInit).headers).toMatchObject({ Authorization: 'Bot bot-token' });
	});

	it('routes by project', async () => {
		await send('/pairflix', 'pull_request', pr, 'pf-secret');
		expect(postedChannels()).toEqual(['pf-github-id']);
	});

	it('posts published releases to releases + github, never public chat', async () => {
		await send('/ads', 'release', release);
		expect(postedChannels().sort()).toEqual(['ads-github-id', 'ads-releases-id']);
	});

	it('keeps alpha releases out of the public releases channel, but not betas', async () => {
		await send('/ads', 'release', { ...release, release: { tag_name: 'v1.0.0-alpha.2', html_url: 'u' } });
		expect(postedChannels()).toEqual(['ads-github-id']);
		fetchMock.mockClear();
		await send('/ads', 'release', { ...release, release: { tag_name: 'v1.0.0-beta.1', html_url: 'u' } });
		expect(postedChannels().sort()).toEqual(['ads-github-id', 'ads-releases-id']);
	});

	it('ignores non-published release actions', async () => {
		await send('/ads', 'release', { ...release, action: 'created' });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('ignores disabled events', async () => {
		const res = await send('/ads', 'push', base);
		expect(res.status).toBe(200);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('accepts ping and announces in the github channel', async () => {
		const res = await send('/ads', 'ping', { zen: 'Keep it logically awesome.', hook_id: 1, ...base });
		expect(res.status).toBe(200);
		expect(postedChannels()).toEqual(['ads-github-id']);
	});

	it('accepts ping without a repository (org webhook)', async () => {
		expect((await send('/ads', 'ping', { zen: 'z', hook_id: 1 })).status).toBe(200);
		expect(postedChannels()).toEqual(['ads-github-id']);
	});

	it('401 for ping with bad signature', async () => {
		expect((await send('/ads', 'ping', { zen: 'z' }, 'wrong-secret')).status).toBe(401);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('400 for invalid payload', async () => {
		expect((await send('/ads', 'issues', { invalid: 'data' })).status).toBe(400);
	});

	it('still succeeds if one channel fails, and reports to bot-logs', async () => {
		fetchMock.mockImplementation(async (url: string) =>
			String(url).includes('ads-releases-id') ? new Response('nope', { status: 403 }) : new Response('{}', { status: 200 }),
		);
		const res = await send('/ads', 'release', release);
		expect(res.status).toBe(200);
		expect(postedChannels()).toContain('logs-id');
	});

	it('retries once after a 429, honouring retry_after', async () => {
		let calls = 0;
		fetchMock.mockImplementation(async () =>
			calls++ === 0 ? new Response(JSON.stringify({ retry_after: 0 }), { status: 429 }) : new Response('{}', { status: 200 }),
		);
		const res = await send('/ads', 'pull_request', pr);
		expect(res.status).toBe(200);
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it('delivers to configured channels and alerts bot-logs when one is missing', async () => {
		const { DISCORD_CHANNEL_ADS_RELEASES: _omit, ...partial } = env;
		const res = await send('/ads', 'release', release, SECRET, partial);
		expect(res.status).toBe(200);
		expect(postedChannels().sort()).toEqual(['ads-github-id', 'logs-id']);
	});

	it('console-logs a failed Discord delivery with its event code and HTTP status only, not the response body', async () => {
		const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
		fetchMock.mockImplementation(async (url: string) =>
			String(url).includes('ads-releases-id') ? new Response('secret-detail', { status: 403 }) : new Response('{}', { status: 200 }),
		);
		await send('/ads', 'release', release);
		const lines = spy.mock.calls.map(([line]) => JSON.parse(String(line)));
		spy.mockRestore();
		const reports = lines.filter((line) => line.message === 'bot-logs report');
		expect(reports).toContainEqual(expect.objectContaining({ meta: { event: 'webhook-delivery-failed', status: 403 } }));
		expect(reports.every((line) => line.error === undefined)).toBe(true);
		expect(JSON.stringify(lines)).not.toContain('secret-detail');
		expect(lines.every((line) => !line.message.includes('ads'))).toBe(true);
	});

	it('posts #bot-logs reports with mentions disabled', async () => {
		fetchMock.mockImplementation(async (url: string) =>
			String(url).includes('ads-releases-id') ? new Response('nope', { status: 403 }) : new Response('{}', { status: 200 }),
		);
		await send('/ads', 'release', release);
		const logPosts = fetchMock.mock.calls.filter(([url]) => String(url).includes('/channels/logs-id/'));
		expect(logPosts.length).toBeGreaterThan(0);
		for (const [, init] of logPosts) {
			expect(JSON.parse(String((init as RequestInit).body)).allowed_mentions).toEqual({ parse: [] });
		}
	});

	it('console-logs a failed bot-logs post with its event code only, no error detail', async () => {
		const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		fetchMock.mockImplementation(async (url: string) =>
			String(url).includes('ads-releases-id') || String(url).includes('logs-id')
				? new Response('secret-detail', { status: 403 })
				: new Response('{}', { status: 200 }),
		);
		await send('/ads', 'release', release);
		const lines = spy.mock.calls.map(([line]) => JSON.parse(String(line)));
		spy.mockRestore();
		const failed = lines.filter((line) => line.message === 'bot-logs post failed');
		expect(failed).toContainEqual(expect.objectContaining({ meta: { event: 'webhook-delivery-failed' } }));
		expect(failed.every((line) => line.error === undefined)).toBe(true);
		expect(JSON.stringify(failed)).not.toContain('secret-detail');
	});

	it('502 when every channel fails', async () => {
		fetchMock.mockImplementation(async () => new Response('nope', { status: 500 }));
		expect((await send('/ads', 'pull_request', pr)).status).toBe(502);
	});

	describe('deployments', () => {
		const deploy = (state: string) => ({
			...base,
			action: 'created',
			deployment: { sha: 'abcdef1234', environment: 'production' },
			deployment_status: { state, environment: 'production', log_url: 'https://logs' },
		});
		const build = (action: string, slug: string, conclusion: string | null = 'success') => ({
			...base,
			action,
			check_run: { name: 'Workers Builds: site', head_sha: 'abcdef1234', conclusion, details_url: 'https://dash', app: { slug } },
		});
		const embed = () => JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string).embeds[0];

		it('posts finished deployment_status to the deployments channel, green on success', async () => {
			expect((await send('/ads', 'deployment_status', deploy('success'))).status).toBe(200);
			expect(postedChannels()).toEqual(['ads-deployments-id']);
			expect(embed().color).toBe(0x2eb67d);
		});

		it('posts failed deployments in red', async () => {
			await send('/ads', 'deployment_status', deploy('failure'));
			expect(embed().color).toBe(0xe01e5a);
		});

		it('ignores in-progress deployment states', async () => {
			for (const state of ['pending', 'queued', 'in_progress']) await send('/ads', 'deployment_status', deploy(state));
			expect(fetchMock).not.toHaveBeenCalled();
		});

		it('posts completed Cloudflare Workers Builds check runs to the deployments channel', async () => {
			await send('/ads', 'check_run', build('completed', 'cloudflare-workers-and-pages', 'failure'));
			expect(postedChannels()).toEqual(['ads-deployments-id']);
			expect(embed().color).toBe(0xe01e5a);
		});

		it('ignores other check runs and unfinished builds', async () => {
			await send('/ads', 'check_run', build('completed', 'github-actions'));
			await send('/ads', 'check_run', build('created', 'cloudflare-workers-and-pages', null));
			expect(fetchMock).not.toHaveBeenCalled();
		});
	});

	it('500 when the project has no channel configured', async () => {
		const { DISCORD_CHANNEL_ADS_GITHUB: _omit, ...partial } = env;
		expect((await send('/ads', 'pull_request', pr, SECRET, partial)).status).toBe(500);
	});
});
