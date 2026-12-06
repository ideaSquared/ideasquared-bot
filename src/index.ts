import {
	CHANNEL_FALLBACK,
	CLOUDFLARE_BUILDS_APP_SLUG,
	ChannelKind,
	DOMAIN_CRON,
	GITHUB_STATUS_CRON,
	ENABLED_EVENTS,
	EVENT_ROUTES,
	Env,
	GitHubEventType,
	OVERVIEW_KINDS,
	OVERVIEW_ROUTES,
	OverviewKind,
	PROJECTS,
	Project,
	overviewChannelName,
	secretEnvVar,
} from './config';
import {
	ALERT_SECRET_ENV_VAR,
	ALERT_SIGNATURE_HEADER,
	AlertmanagerSchema,
	AlertSchema,
	createAlertmanagerMessage,
	createAlertMessage,
	secretsMatch,
	severityOf,
	verifyBearer,
} from './alert';
import { GLITCHTIP_SECRET_PARAM, GlitchTipSchema, createGlitchTipMessage, glitchtipSecretEnvVar } from './glitchtip';
import { updateBoard } from './board';
import { channelHint, findChannel, findOverviewChannel } from './channels';
import { DiscordError, logToBotLogs, postToChannel } from './discord';
import { DomainBindings, checkDomain } from './domain';
import { verifySignature } from './github';
import { log } from './log';
import { StatusBindings, checkGitHubStatus } from './github-status';
import { SHIP_SECRET_ENV_VAR, SHIP_SIGNATURE_HEADER, ShipReport, createShipEmbed, invalidReason } from './ship';

// Durable Object classes must be exported from the Worker's main module.
export { ShipBoard } from './board';
export { LogThrottle } from './throttle';

export interface GitHubRepository {
	name: string;
	html_url?: string;
	description?: string;
}

export interface GitHubSender {
	login: string;
	avatar_url?: string;
	html_url?: string;
}

// Enhanced webhook payload to support different event types
export interface GitHubWebhookPayload {
	action?: string;
	repository?: GitHubRepository;
	sender?: GitHubSender;
	ref?: string;
	commits?: Array<{
		message: string;
		url: string;
		id: string;
	}>;
	pull_request?: {
		title: string;
		html_url: string;
		body?: string;
		state: string;
		number: number;
	};
	issue?: {
		title: string;
		html_url: string;
		body?: string;
		state: string;
		number: number;
	};
	discussion?: {
		title: string;
		html_url: string;
		body?: string;
		number: number;
	};
	release?: {
		name?: string | null;
		tag_name: string;
		html_url: string;
		body?: string | null;
		prerelease?: boolean;
	};
	deployment_status?: {
		state: string;
		environment?: string;
		target_url?: string | null;
		log_url?: string | null;
		environment_url?: string | null;
	};
	deployment?: {
		sha: string;
		ref?: string;
		environment?: string;
	};
	check_run?: {
		name: string;
		head_sha: string;
		conclusion?: string | null;
		html_url?: string;
		details_url?: string | null;
		app?: { slug?: string };
	};
}

// Final deployment states worth announcing (pending / queued / in_progress are skipped)
const FINAL_DEPLOYMENT_STATES = ['success', 'failure', 'error'];

const deployOutcome = (payload: GitHubWebhookPayload, eventType: GitHubEventType): string | undefined =>
	eventType === 'deployment_status'
		? payload.deployment_status?.state
		: eventType === 'check_run'
			? (payload.check_run?.conclusion ?? undefined)
			: undefined;

const createDiscordEmbed = (payload: GitHubWebhookPayload, eventType: GitHubEventType, project: Project) => {
	const branch = payload.ref ? payload.ref.replace('refs/heads/', '') : 'unknown';

	const getEventSpecificFields = () => {
		switch (eventType) {
			case 'push':
				return [
					{
						name: 'Branch',
						value: branch,
						inline: true,
					},
					...(payload.commits
						? [
								{
									name: 'Latest Commit',
									value: `[\`${payload.commits[0].id.substring(0, 7)}\`](${payload.commits[0].url}): ${payload.commits[0].message}`,
								},
							]
						: []),
				];
			case 'pull_request':
				return [
					{
						name: 'Pull Request',
						value: `[#${payload.pull_request?.number}](${payload.pull_request?.html_url}): ${payload.pull_request?.title}`,
					},
				];
			case 'issues':
				return [
					{
						name: 'Issue',
						value: `[#${payload.issue?.number}](${payload.issue?.html_url}): ${payload.issue?.title}`,
					},
				];
			case 'discussion':
				return [
					{
						name: 'Discussion',
						value: `[#${payload.discussion?.number}](${payload.discussion?.html_url}): ${payload.discussion?.title}`,
					},
				];
			case 'deployment_status': {
				const status = payload.deployment_status;
				const link = status?.log_url || status?.target_url;
				return [
					{ name: 'Environment', value: status?.environment || payload.deployment?.environment || 'unknown', inline: true },
					{ name: 'State', value: status?.state || 'unknown', inline: true },
					{ name: 'Commit', value: `\`${payload.deployment?.sha.substring(0, 7)}\``, inline: true },
					...(link ? [{ name: 'Logs', value: link }] : []),
					...(status?.environment_url ? [{ name: 'URL', value: status.environment_url }] : []),
				];
			}
			case 'check_run': {
				const run = payload.check_run;
				const link = run?.details_url || run?.html_url;
				return [
					{ name: 'Build', value: run?.name || 'unknown', inline: true },
					{ name: 'Conclusion', value: run?.conclusion || 'unknown', inline: true },
					{ name: 'Commit', value: `\`${run?.head_sha.substring(0, 7)}\``, inline: true },
					...(link ? [{ name: 'Logs', value: link }] : []),
				];
			}
			default:
				return [];
		}
	};

	const outcome = deployOutcome(payload, eventType);
	const color = outcome === undefined ? 0x2b82ea : outcome === 'success' ? 0x2eb67d : 0xe01e5a;

	return {
		embeds: [
			{
				title: `${project.name} / ${payload.repository?.name} - ${eventType.toUpperCase()} Event`,
				url: payload.repository?.html_url,
				color,
				author: {
					name: payload.sender?.login,
					url: payload.sender?.html_url,
					icon_url: payload.sender?.avatar_url,
				},
				description: payload.repository?.description,
				fields: [
					{
						name: 'Event Type',
						value: eventType,
						inline: true,
					},
					{
						name: 'Action',
						value: payload.action || 'none',
						inline: true,
					},
					...getEventSpecificFields(),
				],
				timestamp: new Date().toISOString(),
				footer: {
					text: 'ideaSquared Bot',
					icon_url: 'https://github.githubassets.com/images/modules/logos_page/GitHub-Mark.png',
				},
			},
		],
	};
};

// POST /ship: a deploy report from ideaSquared/shipper, signed with SHIP_NOTIFY_SECRET.
const handleShip = async (request: Request, env: Env): Promise<Response> => {
	const token = env.DISCORD_BOT_TOKEN;
	const secret = env[SHIP_SECRET_ENV_VAR];
	if (!token || !secret) {
		return new Response(`Error: ${!token ? 'DISCORD_BOT_TOKEN' : SHIP_SECRET_ENV_VAR} is not set`, { status: 500 });
	}
	const rawBody = await request.text();
	if (!(await verifySignature(secret, rawBody, request.headers.get(SHIP_SIGNATURE_HEADER)))) {
		return new Response('Invalid signature', { status: 401 });
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(rawBody);
	} catch {
		return new Response('Body is not JSON', { status: 400 });
	}
	const reason = invalidReason(parsed);
	if (reason) return new Response(`Invalid report: ${reason}`, { status: 400 });
	// invalidReason has checked every field ShipReport declares.
	const report = parsed as ShipReport;

	const project = PROJECTS[report.project.toLowerCase()];
	if (!project) {
		await logToBotLogs(env, 'ship-unknown-project', `Ship report for unknown project '${report.project}' (${report.repository})`);
		return new Response('Unknown project', { status: 404 });
	}
	const channelId = await channelFor(env, project, 'deployments');
	if (!channelId) {
		const msg = `No channel configured for ${project.name} ship report (expected ${channelHint(project, 'deployments')})`;
		await logToBotLogs(env, 'ship-no-channel', msg);
		return new Response(`Error: ${msg}`, { status: 500 });
	}

	const message = createShipEmbed(report, project);
	try {
		await postToChannel(token, channelId, message);
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		await logToBotLogs(env, 'ship-delivery-failed', `${project.name} ship report delivery failed: ${msg}`, error);
		return new Response('Error sending message to Discord', { status: 502 });
	}
	await postToOverview(env, token, 'deployments', message);
	// The board is a convenience: a failure is logged, never returned to shipper.
	try {
		await updateBoard(env, token, report);
	} catch (error) {
		await logToBotLogs(
			env,
			'ship-board-failed',
			`Ship board update failed: ${error instanceof Error ? error.message : String(error)}`,
			error,
		);
	}
	return new Response('Ship report posted', { status: 200 });
};

// POST /alert: an operational alert from a product, signed with ALERT_SECRET.
const handleAlert = async (request: Request, env: Env): Promise<Response> => {
	const secret = env[ALERT_SECRET_ENV_VAR];
	if (!secret) return new Response(`Error: ${ALERT_SECRET_ENV_VAR} is not set`, { status: 503 });
	const token = env.DISCORD_BOT_TOKEN;
	if (!token) return new Response('Error: DISCORD_BOT_TOKEN is not set', { status: 500 });
	const rawBody = await request.text();
	if (!(await verifySignature(secret, rawBody, request.headers.get(ALERT_SIGNATURE_HEADER)))) {
		return new Response('Invalid signature', { status: 401 });
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(rawBody);
	} catch {
		return new Response('Body is not JSON', { status: 400 });
	}
	const result = AlertSchema.safeParse(parsed);
	if (!result.success) return new Response('Invalid alert', { status: 400 });
	const alert = result.data;

	const projectKey = alert.project.toLowerCase();
	if (!Object.prototype.hasOwnProperty.call(PROJECTS, projectKey)) return new Response('Unknown project', { status: 400 });
	const project = PROJECTS[projectKey];
	const channelId = await channelFor(env, project, 'alerts');
	if (!channelId) {
		const msg = `No channel configured for ${project.name} alert (expected ${channelHint(project, 'alerts')})`;
		await logToBotLogs(env, 'alert-no-channel', msg);
		return new Response(`Error: ${msg}`, { status: 500 });
	}

	const message = createAlertMessage(alert, project);
	try {
		await postToChannel(token, channelId, message);
	} catch (error) {
		// Status only: Discord's response body can echo the alert, so it goes neither to the console nor to #bot-logs.
		const reason = error instanceof DiscordError ? `HTTP ${error.status}` : 'request failed';
		await logToBotLogs(env, 'alert-delivery-failed', `${project.name} alert delivery failed: ${reason}`);
		return new Response('Error sending message to Discord', { status: 502 });
	}
	await postToOverview(env, token, 'alerts', message);
	log.info('alert posted', { project: projectKey, severity: alert.severity });
	return Response.json({ ok: true });
};

// POST /alert/alertmanager/<project>: Alertmanager's webhook, authorised with ALERT_SECRET as a bearer token.
const handleAlertmanager = async (request: Request, env: Env, projectKey: string): Promise<Response> => {
	const secret = env[ALERT_SECRET_ENV_VAR];
	if (!secret) return new Response(`Error: ${ALERT_SECRET_ENV_VAR} is not set`, { status: 503 });
	const token = env.DISCORD_BOT_TOKEN;
	if (!token) return new Response('Error: DISCORD_BOT_TOKEN is not set', { status: 500 });
	if (!(await verifyBearer(secret, request.headers.get('Authorization')))) return new Response('Unauthorized', { status: 401 });
	if (!Object.prototype.hasOwnProperty.call(PROJECTS, projectKey)) return new Response('Unknown project', { status: 400 });

	let parsed: unknown;
	try {
		parsed = await request.json();
	} catch {
		return new Response('Body is not JSON', { status: 400 });
	}
	const result = AlertmanagerSchema.safeParse(parsed);
	if (!result.success) return new Response('Invalid Alertmanager payload', { status: 400 });
	const payload = result.data;

	const project = PROJECTS[projectKey];
	const channelId = await channelFor(env, project, 'alerts');
	if (!channelId) {
		const msg = `No channel configured for ${project.name} alert (expected ${channelHint(project, 'alerts')})`;
		await logToBotLogs(env, 'alert-no-channel', msg);
		return new Response(`Error: ${msg}`, { status: 500 });
	}

	const message = createAlertmanagerMessage(payload, project);
	try {
		await postToChannel(token, channelId, message);
	} catch (error) {
		// Status only: Discord's response body can echo the alert, so it goes neither to the console nor to #bot-logs.
		const reason = error instanceof DiscordError ? `HTTP ${error.status}` : 'request failed';
		await logToBotLogs(env, 'alert-delivery-failed', `${project.name} alert delivery failed: ${reason}`);
		return new Response('Error sending message to Discord', { status: 502 });
	}
	await postToOverview(env, token, 'alerts', message);
	log.info('alertmanager alert posted', { project: projectKey, severity: severityOf(payload), status: payload.status });
	return Response.json({ ok: true });
};

// POST /alert/glitchtip/<project>?secret=<GLITCHTIP_WEBHOOK_SECRET_<PROJECT>>: GlitchTip's generic webhook. GlitchTip
// cannot set headers, so the per-project secret is in the URL; neither the URL nor the secret is ever logged.
const handleGlitchTip = async (request: Request, env: Env, projectKey: string): Promise<Response> => {
	if (!Object.prototype.hasOwnProperty.call(PROJECTS, projectKey)) return new Response('Unknown project', { status: 400 });
	const project = PROJECTS[projectKey];
	const secretVar = glitchtipSecretEnvVar(project);
	const secret = env[secretVar];
	if (!secret) return new Response(`Error: ${secretVar} is not set`, { status: 503 });
	const token = env.DISCORD_BOT_TOKEN;
	if (!token) return new Response('Error: DISCORD_BOT_TOKEN is not set', { status: 500 });
	const given = new URL(request.url).searchParams.get(GLITCHTIP_SECRET_PARAM);
	if (!given || !(await secretsMatch(given, secret))) return new Response('Unauthorized', { status: 401 });

	let parsed: unknown;
	try {
		parsed = await request.json();
	} catch {
		return new Response('Body is not JSON', { status: 400 });
	}
	const result = GlitchTipSchema.safeParse(parsed);
	if (!result.success) return new Response('Invalid GlitchTip payload', { status: 400 });

	const channelId = await channelFor(env, project, 'alerts');
	if (!channelId) {
		const msg = `No channel configured for ${project.name} GlitchTip alert (expected ${channelHint(project, 'alerts')})`;
		await logToBotLogs(env, 'alert-no-channel', msg);
		return new Response(`Error: ${msg}`, { status: 500 });
	}

	const message = createGlitchTipMessage(result.data, project);
	try {
		await postToChannel(token, channelId, message);
	} catch (error) {
		// Status only: Discord's response body can echo the alert, so it goes neither to the console nor to #bot-logs.
		const reason = error instanceof DiscordError ? `HTTP ${error.status}` : 'request failed';
		await logToBotLogs(env, 'alert-delivery-failed', `${project.name} GlitchTip alert delivery failed: ${reason}`);
		return new Response('Error sending message to Discord', { status: 502 });
	}
	await postToOverview(env, token, 'alerts', message);
	log.info('glitchtip alert posted', { project: projectKey });
	return Response.json({ ok: true });
};

const getEventType = (request: Request): GitHubEventType | null => {
	return request.headers.get('X-GitHub-Event') as GitHubEventType | null;
};

const isEventEnabled = (eventType: GitHubEventType | null): eventType is GitHubEventType => {
	return !!eventType && ENABLED_EVENTS[eventType] === true;
};

// A project's channel: its env var, or found by name in its venture's server. A Discord failure during the lookup
// is reported to #bot-logs and treated as not found. A missing deployments or alerts channel falls back to the
// github channel (see CHANNEL_FALLBACK) until the next ping creates it.
const channelFor = async (env: Env, project: Project, kind: ChannelKind, create = false): Promise<string | undefined> => {
	let id: string | undefined;
	try {
		id = await findChannel(env, project, kind, create);
	} catch (error) {
		const reason = error instanceof DiscordError ? `HTTP ${error.status}` : 'request failed';
		await logToBotLogs(env, 'channel-lookup-failed', `${project.name}: could not find ${channelHint(project, kind)}: ${reason}`, error);
	}
	const fallback = CHANNEL_FALLBACK[kind];
	if (id || create || !fallback) return id;
	await logToBotLogs(
		env,
		'channel-fallback',
		`${project.name}: no ${channelHint(project, kind)}, posted to its ${fallback} channel instead. Redeliver the GitHub webhook's ping to create it.`,
	);
	return channelFor(env, project, fallback);
};

// Copies a post to the ideaSquared server's #all-<kind> overview channel, without pinging anyone (the project's own
// channel already did). Best effort: a failure is reported to #bot-logs and never fails the request.
const postToOverview = async (env: Env, token: string, kind: OverviewKind, body: Record<string, unknown>): Promise<void> => {
	try {
		const channelId = await findOverviewChannel(env, kind);
		if (!channelId) {
			await logToBotLogs(
				env,
				'overview-no-channel',
				`No #${overviewChannelName(kind)} in the ideaSquared server. Redeliver any GitHub webhook's ping to create it.`,
			);
			return;
		}
		const { content: _ping, ...rest } = body;
		await postToChannel(token, channelId, { ...rest, allowed_mentions: { parse: [] } });
	} catch (error) {
		// Status only: Discord's response body can echo what was posted.
		const reason = error instanceof DiscordError ? `HTTP ${error.status}` : 'request failed';
		await logToBotLogs(env, 'overview-delivery-failed', `#${overviewChannelName(kind)} post failed: ${reason}`);
	}
};

const resolveChannels = async (env: Env, project: Project, kinds: ChannelKind[]): Promise<{ kind: ChannelKind; id: string }[]> => {
	const channels: { kind: ChannelKind; id: string }[] = [];
	for (const kind of kinds) {
		const id = await channelFor(env, project, kind);
		if (id) channels.push({ kind, id });
	}
	return channels;
};

export default {
	// Cron trigger (see wrangler.jsonc): domain watcher
	async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
		// KV bindings don't fit Env's string index signature, so they're read separately
		if (controller.cron === DOMAIN_CRON) ctx.waitUntil(checkDomain(env, env as unknown as DomainBindings));
		if (controller.cron === GITHUB_STATUS_CRON) ctx.waitUntil(checkGitHubStatus(env, env as unknown as StatusBindings));
	},

	// GitHub drops the connection after 10 seconds; waitUntil lets a delivery that is still retrying finish.
	async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
		const response = handleRequest(request, env);
		ctx?.waitUntil(response.catch(() => undefined));
		return response;
	},
};

const handleRequest = async (request: Request, env: Env): Promise<Response> => {
	// Health check for deploys (ideaSquared/shipper polls it and rolls back if it never answers)
	if (request.method === 'GET' && new URL(request.url).pathname === '/health') {
		return new Response('ok', { status: 200 });
	}

	if (request.method !== 'POST') {
		return new Response('Method Not Allowed', { status: 405 });
	}

	// Route by project: POST /<project>
	const projectPath = new URL(request.url).pathname.replace(/^\/+|\/+$/g, '').toLowerCase();
	if (projectPath === 'ship') return handleShip(request, env);
	if (projectPath === 'alert') return handleAlert(request, env);
	if (projectPath.startsWith('alert/alertmanager/'))
		return handleAlertmanager(request, env, projectPath.slice('alert/alertmanager/'.length));
	if (projectPath.startsWith('alert/glitchtip/')) return handleGlitchTip(request, env, projectPath.slice('alert/glitchtip/'.length));
	const project = PROJECTS[projectPath];
	if (!project) {
		return new Response('Unknown project', { status: 404 });
	}

	const token = env.DISCORD_BOT_TOKEN;
	if (!token) {
		return new Response('Error: DISCORD_BOT_TOKEN is not set', { status: 500 });
	}

	// Authenticate the sender with the project-scoped secret
	const secret = env[secretEnvVar(project)];
	if (!secret) {
		return new Response(`Error: ${secretEnvVar(project)} is not set`, { status: 500 });
	}
	const rawBody = await request.text();
	if (!(await verifySignature(secret, rawBody, request.headers.get('X-Hub-Signature-256')))) {
		return new Response('Invalid signature', { status: 401 });
	}

	try {
		// GitHub sends a ping when a webhook is created; confirm it in the project's github channel
		if (request.headers.get('X-GitHub-Event') === 'ping') {
			// The ping is the one event that creates a project's missing channels.
			const channelId = await channelFor(env, project, 'github', true);
			for (const kind of ['releases', 'deployments', 'alerts'] as const) await channelFor(env, project, kind, true);
			for (const kind of OVERVIEW_KINDS) {
				try {
					await findOverviewChannel(env, kind, true);
				} catch (error) {
					const reason = error instanceof DiscordError ? `HTTP ${error.status}` : 'request failed';
					await logToBotLogs(env, 'overview-create-failed', `Could not create #${overviewChannelName(kind)}: ${reason}`, error);
				}
			}
			if (!channelId) {
				const msg = `No channel configured for ${project.name} ping (expected ${channelHint(project, 'github')})`;
				await logToBotLogs(env, 'ping-no-channel', msg);
				return new Response(`Error: ${msg}`, { status: 500 });
			}
			const ping: GitHubWebhookPayload & { zen?: string } = JSON.parse(rawBody);
			await postToChannel(token, channelId, {
				embeds: [
					{
						title: `${project.name}${ping.repository?.name ? ` / ${ping.repository.name}` : ''} - Webhook initialised`,
						url: ping.repository?.html_url,
						color: 0x2eb67d,
						description: ping.zen ? `_${ping.zen}_` : undefined,
						timestamp: new Date().toISOString(),
						footer: { text: 'ideaSquared Bot' },
					},
				],
			});
			return new Response('Pong', { status: 200 });
		}

		const eventType = getEventType(request);
		if (!isEventEnabled(eventType)) {
			return new Response('Event type not enabled', { status: 200 });
		}

		const payload: GitHubWebhookPayload = JSON.parse(rawBody);

		if (!payload.repository || !payload.sender || !payload.repository.name || !payload.sender.login) {
			return new Response('Invalid payload structure', { status: 400 });
		}

		// Only announce a release once, when it is published
		if (eventType === 'release' && payload.action !== 'published') {
			return new Response('Release action ignored', { status: 200 });
		}

		// Only announce deployments once they finish
		if (eventType === 'deployment_status' && !FINAL_DEPLOYMENT_STATES.includes(payload.deployment_status?.state ?? '')) {
			return new Response('Deployment state ignored', { status: 200 });
		}

		// Only Cloudflare Workers Builds check runs, once completed (CI test runs etc. are ignored)
		if (eventType === 'check_run' && (payload.action !== 'completed' || payload.check_run?.app?.slug !== CLOUDFLARE_BUILDS_APP_SLUG)) {
			return new Response('Check run ignored', { status: 200 });
		}

		const channels = await resolveChannels(env, project, EVENT_ROUTES[eventType]);
		if (channels.length === 0) {
			const msg = `No channels configured for ${project.name} ${eventType} (expected ${EVENT_ROUTES[eventType]
				.map((k) => channelHint(project, k))
				.join(', ')})`;
			await logToBotLogs(env, 'webhook-no-channels', msg);
			return new Response(`Error: ${msg}`, { status: 500 });
		}

		// Partial config: still deliver to what's configured, but flag what's missing
		const missing = EVENT_ROUTES[eventType].filter((k) => !channels.some((c) => c.kind === k));
		if (missing.length > 0) {
			await logToBotLogs(
				env,
				'webhook-missing-channels',
				`${project.name} ${eventType}: missing ${missing.map((k) => channelHint(project, k)).join(', ')}`,
			);
		}

		const body = createDiscordEmbed(payload, eventType, project);
		const results = await Promise.allSettled(channels.map((c) => postToChannel(token, c.id, body)));

		const failures = results.flatMap((r, i) =>
			r.status === 'rejected' ? [`${channels[i].kind}: ${r.reason instanceof Error ? r.reason.message : r.reason}`] : [],
		);
		if (failures.length > 0) {
			await logToBotLogs(
				env,
				'webhook-delivery-failed',
				`${project.name} ${eventType} delivery failed — ${failures.join('; ')}`,
				results.find((r) => r.status === 'rejected')?.reason,
			);
		}
		if (failures.length === channels.length) {
			return new Response('Error sending message to Discord', { status: 502 });
		}
		const overview = OVERVIEW_ROUTES[eventType];
		if (overview) await postToOverview(env, token, overview, body);

		return new Response('Webhook processed successfully!', { status: 200 });
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		await logToBotLogs(env, 'webhook-error', `${project.name} webhook error: ${msg}`, error);
		return new Response(`Error: ${msg}`, { status: 500 });
	}
};
