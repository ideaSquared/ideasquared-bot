import { beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';

const SECRET = 'ship-secret';

const env = {
	DISCORD_BOT_TOKEN: 'bot-token',
	SHIP_NOTIFY_SECRET: SECRET,
	DISCORD_CHANNEL_IDEASQUARED_DEPLOYMENTS: 'gi-deployments-id',
	DISCORD_CHANNEL_BOT_LOGS: 'logs-id',
	DISCORD_CHANNEL_ALL_RELEASES: 'all-releases-id',
	DISCORD_CHANNEL_ALL_DEPLOYMENTS: 'all-deployments-id',
	DISCORD_CHANNEL_ALL_ALERTS: 'all-alerts-id',
};

const report = {
	version: 1,
	project: 'ideasquared',
	product: 'ideasquared-website',
	repository: 'ideaSquared/ideasquared-website',
	environment: 'production',
	outcome: 'shipped',
	actor: 'octocat',
	at: '2026-11-13T20:03:30.000Z',
	sha: '505da4508a889b459857e278f1d54d451b5bb522',
	previousSha: 'ad6b1d3233c597721d44add45436f1cf14670121',
	compareUrl: 'https://github.com/ideaSquared/ideasquared-website/compare/ad6b1d3...505da45',
	runUrl: 'https://github.com/ideaSquared/ideasquared-website/actions/runs/1',
	totalCommits: 2,
	commits: [
		{ sha: '505da45aaaa', message: 'ci: deploy through shipper (#197)', author: 'octocat', url: 'https://github.com/c/505' },
		{ sha: 'c3d95d3bbbb', message: 'chore: switch from npm to pnpm', author: 'hubot', url: 'https://github.com/c/c3d' },
	],
	components: [
		{
			name: 'bot',
			status: 'deployed',
			url: 'https://wardogs-discord-bot.idea-squared.workers.dev',
			detail: 'health check passed',
		},
	],
	failures: [],
};

const sign = async (secret: string, body: string) => {
	const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
	return 'sha256=' + [...sig].map((b) => b.toString(16).padStart(2, '0')).join('');
};

const ship = async (payload: unknown, secret = SECRET, e: Record<string, string> = env) => {
	const body = JSON.stringify(payload);
	return worker.fetch(
		new Request('http://example.com/ship', { method: 'POST', body, headers: { 'X-Ship-Signature-256': await sign(secret, body) } }),
		e,
	);
};

type Embed = {
	title: string;
	url: string;
	color: number;
	description: string;
	fields: { name: string; value: string }[];
	timestamp: string;
};

let fetchMock: ReturnType<typeof vi.fn>;
const posted = (): { channel: string; embed: Embed }[] =>
	fetchMock.mock.calls
		// Copies to the #all-* overview channels are checked in channels.spec.ts
		.filter(([url]) => !String(url).includes('/channels/all-'))
		.map(([url, init]) => ({
			channel: String(url).split('/channels/')[1].split('/')[0],
			embed: JSON.parse(String((init as RequestInit).body)).embeds?.[0],
		}));

beforeEach(() => {
	fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
	globalThis.fetch = fetchMock as unknown as typeof fetch;
});

describe('POST /ship', () => {
	it('posts who shipped what, when, and from which commit to which', async () => {
		const res = await ship(report);
		expect(res.status).toBe(200);
		const [{ channel, embed }] = posted();
		expect(channel).toBe('gi-deployments-id');
		expect(embed.title).toBe('🚀 ideasquared-website shipped to production');
		expect(embed.url).toBe(report.runUrl);
		expect(embed.color).toBe(0x2eb67d);
		expect(embed.timestamp).toBe(report.at);
		expect(embed.description).toContain('Shipped by **octocat** · <t:1794600210:f>');
		expect(embed.description).toContain('`ad6b1d3`');
		expect(embed.description).toContain('→ [`505da45`]');
		expect(embed.description).toContain(`[2 commits](${report.compareUrl})`);
		expect(embed.description).toContain('ci: deploy through shipper (#197) · octocat');
		expect(embed.fields).toEqual([
			{ name: 'bot', value: '✅ Deployed\nhttps://wardogs-discord-bot.idea-squared.workers.dev\nhealth check passed', inline: false },
		]);
	});

	it('names the version in the title when the report has one', async () => {
		await ship({ ...report, productVersion: 'v1.0.0-beta.3 + 5 commits' });
		expect(posted()[0].embed.title).toBe('🚀 ideasquared-website v1.0.0-beta.3 + 5 commits shipped to production');
	});

	it('refuses a version that is not text', async () => {
		expect((await ship({ ...report, productVersion: 3 })).status).toBe(400);
	});

	it('makes a rollback stand out with the reason', async () => {
		await ship({
			...report,
			outcome: 'rolled-back',
			components: [{ name: 'bot', status: 'rolled-back', detail: '/api/stats failed 10 times. Rolled back to the previous version.' }],
		});
		const [{ embed }] = posted();
		expect(embed.title).toBe('↩️ ideasquared-website rolled back on production');
		expect(embed.color).toBe(0xecb22e);
		expect(embed.fields[0].value).toContain('/api/stats failed 10 times');
	});

	it('lists why a deploy was blocked', async () => {
		await ship({
			...report,
			outcome: 'blocked',
			previousSha: null,
			compareUrl: null,
			totalCommits: 0,
			commits: [],
			components: [],
			failures: ["check 'test' did not pass"],
		});
		const [{ embed }] = posted();
		expect(embed.title).toBe('⛔ ideasquared-website blocked from production');
		expect(embed.description).toContain('Tried by **octocat**');
		expect(embed.description).toContain("• check 'test' did not pass");
	});

	it('says when it is the first ship and when commits were cut short', async () => {
		await ship({ ...report, previousSha: null, compareUrl: null });
		expect(posted()[0].embed.description).toContain('First ship to production');

		fetchMock.mockClear();
		await ship({ ...report, totalCommits: 14 });
		expect(posted()[0].embed.description).toContain('…and 12 more');
	});

	it('rejects a bad signature and posts nothing', async () => {
		expect((await ship(report, 'wrong')).status).toBe(401);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('rejects a malformed report', async () => {
		const res = await ship({ ...report, outcome: 'exploded' });
		expect(res.status).toBe(400);
		expect(await res.text()).toBe('Invalid report: unknown outcome');
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('reports an unknown project to bot-logs', async () => {
		expect((await ship({ ...report, project: 'nope' })).status).toBe(404);
		expect(posted().map((p) => p.channel)).toEqual(['logs-id']);
	});

	it('fails clearly when the secret is not configured', async () => {
		const { SHIP_NOTIFY_SECRET, ...noSecret } = env;
		const res = await ship(report, SECRET, noSecret);
		expect(res.status).toBe(500);
		expect(await res.text()).toBe('Error: SHIP_NOTIFY_SECRET is not set');
	});

	describe('when the project has its own secret', () => {
		const own = { ...env, SHIP_NOTIFY_SECRET_CREATRGRID: 'creatrgrid-secret', DISCORD_CHANNEL_CREATRGRID_DEPLOYMENTS: 'cg-deployments-id' };
		const creatrgrid = { ...report, project: 'creatrgrid', product: 'creatrgrid', repository: 'ideaSquared/creatrgrid' };

		it('accepts a report signed with it, whatever the case of the project name', async () => {
			expect((await ship(creatrgrid, 'creatrgrid-secret', own)).status).toBe(200);
			expect((await ship({ ...creatrgrid, project: 'CreatrGrid' }, 'creatrgrid-secret', own)).status).toBe(200);
			expect(posted().map((p) => p.channel)).toEqual(['cg-deployments-id', 'cg-deployments-id']);
		});

		it('rejects a report signed with the shared secret', async () => {
			expect((await ship(creatrgrid, SECRET, own)).status).toBe(401);
			expect(fetchMock).not.toHaveBeenCalled();
		});

		it("rejects another project's report signed with it", async () => {
			expect((await ship(report, 'creatrgrid-secret', own)).status).toBe(401);
			expect(fetchMock).not.toHaveBeenCalled();
		});

		it('still takes the shared secret for a project without its own', async () => {
			expect((await ship(report, SECRET, own)).status).toBe(200);
			expect(posted().map((p) => p.channel)).toEqual(['gi-deployments-id']);
		});

		it('works without the shared secret, which the other projects then lack', async () => {
			const { SHIP_NOTIFY_SECRET: _omitted, ...ownOnly } = own;
			expect((await ship(creatrgrid, 'creatrgrid-secret', ownOnly)).status).toBe(200);
			expect((await ship(report, SECRET, ownOnly)).status).toBe(500);
		});
	});

	it.each(['creatrgrid', 'ADS'])("rejects %s, another project's product", async (product) => {
		const res = await ship({ ...report, product });
		expect(res.status).toBe(400);
		expect(await res.text()).toBe('Invalid report: product belongs to another project');
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("rejects one of ideaSquared's products reported by another project", async () => {
		expect((await ship({ ...report, project: 'ads' })).status).toBe(400);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it('accepts a product no project lists', async () => {
		expect((await ship({ ...report, product: 'something-new' })).status).toBe(200);
	});

	it('keeps a huge report under Discord embed limits', async () => {
		const long = 'x'.repeat(5000);
		await ship({
			...report,
			product: long.slice(0, 300),
			totalCommits: 500,
			commits: Array.from({ length: 10 }, (_, i) => ({
				sha: `sha${i}`,
				message: long,
				author: long.slice(0, 100),
				url: `https://github.com/c/${i}`,
			})),
			components: Array.from({ length: 30 }, (_, i) => ({ name: `component-${i}-${long.slice(0, 200)}`, status: 'failed', detail: long })),
			failures: [long, long],
		});
		const [{ embed }] = posted();
		const author = embed as unknown as { author: { name: string }; footer: { text: string } };
		const total =
			embed.title.length +
			embed.description.length +
			author.author.name.length +
			author.footer.text.length +
			embed.fields.reduce((n, f) => n + f.name.length + f.value.length, 0);
		expect(total).toBeLessThanOrEqual(6000);
		expect(embed.title.length).toBeLessThanOrEqual(256);
		expect(embed.description.length).toBeLessThanOrEqual(4096);
		expect(embed.fields.length).toBeLessThanOrEqual(25);
		embed.fields.forEach((f) => {
			expect(f.name.length).toBeLessThanOrEqual(256);
			expect(f.value.length).toBeLessThanOrEqual(1024);
		});
	});
	describe('a report with more components than fit as one field each', () => {
		const images = [
			'service-gateway',
			'service-auth',
			'service-pets',
			'service-rescue',
			'service-applications',
			'service-chat',
			'service-notifications',
			'service-moderation',
			'service-matching',
			'service-cms',
			'service-audit',
			'service-ops',
			'app-admin',
			'app-client',
			'app-rescue',
			'nginx',
		];
		type Component = { name: string; status: string; detail?: string; url?: string };
		const unchanged = (name: string): Component => ({ name, status: 'skipped', detail: 'unchanged' });
		const withChanges = (changes: Record<string, Omit<Component, 'name'>>) =>
			images.map((name) => (changes[name] ? { name, ...changes[name] } : unchanged(name)));

		it('groups them by status and names every one', async () => {
			const deployed = { status: 'deployed', detail: 'healthy' };
			await ship({ ...report, components: withChanges({ 'service-gateway': deployed, 'app-client': deployed }) });
			const skipped = images.filter((name) => name !== 'service-gateway' && name !== 'app-client');
			expect(posted()[0].embed.fields).toEqual([
				{ name: '✅ Deployed (2)', value: 'healthy\nservice-gateway, app-client', inline: false },
				{ name: '⏭️ Skipped (14)', value: `unchanged\n${skipped.join(', ')}`, inline: false },
			]);
		});

		it('puts failures and rollbacks first with their details', async () => {
			await ship({
				...report,
				outcome: 'failed',
				components: withChanges({
					'service-gateway': { status: 'deployed', detail: 'healthy' },
					'service-auth': { status: 'rolled-back', detail: 'back on its previous version' },
					'service-pets': { status: 'failed', detail: 'manual action needed' },
					'app-client': { status: 'failed', detail: 'deploy stopped before its health was confirmed' },
				}),
			});
			const { fields } = posted()[0].embed;
			expect(fields.map((f) => f.name)).toEqual(['❌ Failed (2)', '↩️ Rolled back (1)', '✅ Deployed (1)', '⏭️ Skipped (12)']);
			expect(fields[0].value).toBe('service-pets · manual action needed\napp-client · deploy stopped before its health was confirmed');
			expect(fields[1].value).toBe('back on its previous version\nservice-auth');
		});

		it('keeps each link next to its component', async () => {
			const components = withChanges({
				'app-admin': { status: 'deployed', detail: 'healthy', url: 'https://admin.example.com' },
				'app-client': { status: 'deployed', detail: 'healthy' },
			});
			await ship({ ...report, components });
			expect(posted()[0].embed.fields[0].value).toBe('app-admin · https://admin.example.com · healthy\napp-client · healthy');
		});

		it('lists names alone when there is no detail', async () => {
			await ship({ ...report, components: images.map((name) => ({ name, status: 'skipped' })) });
			expect(posted()[0].embed.fields).toEqual([{ name: '⏭️ Skipped (16)', value: images.join(', '), inline: false }]);
		});

		it('still gives ten components a field each', async () => {
			await ship({ ...report, components: images.slice(0, 10).map(unchanged) });
			expect(posted()[0].embed.fields).toEqual(images.slice(0, 10).map((name) => ({ name, value: '⏭️ Skipped\nunchanged', inline: true })));
		});

		it.each([
			['a shared detail', () => 'unchanged', ', '],
			['their own details', (i: number) => `reason ${i}`, '\n'],
		])('says how many are left out when a group with %s is too long', async (_, detail, separator) => {
			const components = Array.from({ length: 60 }, (_, i) => ({
				name: `component-${i}-${'x'.repeat(20)}`,
				status: 'skipped',
				detail: detail(i),
			}));
			await ship({ ...report, components });
			const [{ name, value }] = posted()[0].embed.fields;
			expect(name).toBe('⏭️ Skipped (60)');
			expect(value.length).toBeLessThanOrEqual(1024);
			const shown = components.filter((c) => value.includes(c.name)).length;
			expect(shown).toBeGreaterThan(0);
			expect(value.endsWith(`${separator}…and ${60 - shown} more`)).toBe(true);
		});
	});

	it('links the author to their GitHub profile', async () => {
		await ship(report);
		const [{ embed }] = posted();
		expect((embed as unknown as { author: unknown }).author).toEqual({
			name: 'octocat',
			url: 'https://github.com/octocat',
			icon_url: 'https://github.com/octocat.png',
		});
	});

	it('shows an automatic deploy by "GitHub Actions" without a profile link', async () => {
		await ship({ ...report, actor: 'GitHub Actions' });
		const [{ embed }] = posted();
		expect((embed as unknown as { author: unknown }).author).toEqual({
			name: 'GitHub Actions',
			icon_url: 'https://github.com/github-actions.png',
		});
	});
});
