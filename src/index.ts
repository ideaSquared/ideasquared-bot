import {
	CHANNEL_FALLBACK,
	CHANNEL_SETUP_CRON,
	CLOUDFLARE_BUILDS_APP_SLUG,
	ChannelKind,
	DOMAIN_CRON,
	GITHUB_STATUS_CRON,
	ENABLED_EVENTS,
	EVENT_ROUTES,
	Env,
	FIN_OPS_CRON,
	GitHubEventType,
	MEDIA_CHANNEL,
	OVERVIEW_ROUTES,
	OverviewKind,
	PROJECTS,
	Project,
	OVERVIEW_VENTURE,
	overviewChannelName,
	projectFor,
	secretEnvVar,
} from './config';
import {
	ALERT_SIGNATURE_HEADER,
	AlertmanagerSchema,
	AlertSchema,
	alertSecretFor,
	claimedProject,
	createAlertmanagerMessage,
	createAlertMessage,
	levelOf,
	secretsMatch,
	severityOf,
	verifyBearer,
} from './alert';
import { GLITCHTIP_SECRET_PARAM, GlitchTipSchema, createGlitchTipMessage, glitchtipSecretEnvVar } from './glitchtip';
import { updateBoard } from './board';
import {
	BREAK_GLASS_SECRET_ENV_VAR,
	BreakGlassIdSchema,
	BreakGlassRequestSchema,
	BreakGlassStatusSchema,
	MAX_REQUEST_AGE_MS,
	breakGlassMessage,
	breakGlassNamespace,
	statusOf,
} from './break-glass';
import {
	channelHint,
	ensureChannels,
	ensureTeamRoles,
	findChannel,
	findMediaChannel,
	findOverviewChannel,
	findStudioChannel,
	findTeamRole,
} from './channels';
import { DiscordError, logToBotLogs, postToChannel } from './discord';
import { DomainBindings, checkDomain } from './domain';
import { FinOpsBindings, sendBookkeepingReminder } from './fin-ops';
import { verifySignature } from './github';
import { COMPONENT, InteractionSchema, PING, REPLY, isAdministrator, privateReply, verifyInteraction } from './interactions';
import { log } from './log';
import { Level } from './ping';
import { MEDIA_SECRET_ENV_VAR, MEDIA_SEEN_TTL_SECONDS, MediaPostSchema, createMediaMessage, mediaSeenKey, mediaServerName } from './media';
import { StatusBindings, checkGitHubStatus } from './github-status';
import { REPORT_SECRET_ENV_VAR, ReportSchema, createReportMessage, reportLevel } from './reports';
import {
	SHIP_SECRET_ENV_VAR,
	SHIP_SIGNATURE_HEADER,
	ShipReport,
	claimedShipProject,
	createShipEmbed,
	invalidReason,
	isOtherProjectsProduct,
	shipSecretFor,
} from './ship';

// Durable Object classes must be exported from the Worker's main module.
export { ShipBoard } from './board';
export { BreakGlass } from './break-glass';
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

// POST /ship: a deploy report from ideaSquared/shipper, signed with the project's ship secret.
const handleShip = async (request: Request, env: Env): Promise<Response> => {
	const token = env.DISCORD_BOT_TOKEN;
	if (!token) return new Response('Error: DISCORD_BOT_TOKEN is not set', { status: 500 });
	const rawBody = await request.text();
	const parsed = parseJson(rawBody);
	const project = claimedShipProject(parsed);
	const secret = shipSecretFor(env, project);
	if (!secret) return new Response(`Error: ${SHIP_SECRET_ENV_VAR} is not set`, { status: 500 });
	if (!(await verifySignature(secret, rawBody, request.headers.get(SHIP_SIGNATURE_HEADER)))) {
		return new Response('Invalid signature', { status: 401 });
	}

	if (parsed === undefined) return new Response('Body is not JSON', { status: 400 });
	const reason = invalidReason(parsed);
	if (reason) return new Response(`Invalid report: ${reason}`, { status: 400 });
	// invalidReason has checked every field ShipReport declares.
	const report = parsed as ShipReport;
	if (project && isOtherProjectsProduct(report.product, project)) {
		return new Response('Invalid report: product belongs to another project', { status: 400 });
	}
	return deliverShipReport(env, token, report);
};

// Posts a checked report to the project's channel and the overview, and updates the board.
const deliverShipReport = async (env: Env, token: string, report: ShipReport): Promise<Response> => {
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

// Reads a break-glass call from shipper, signed with its own secret: the JSON body, or the refusal to send back.
const readBreakGlassCall = async (request: Request, env: Env): Promise<{ body: unknown } | { refusal: Response }> => {
	const secret = env[BREAK_GLASS_SECRET_ENV_VAR];
	if (!secret) return { refusal: new Response(`Error: ${BREAK_GLASS_SECRET_ENV_VAR} is not set`, { status: 503 }) };
	const rawBody = await request.text();
	if (!(await verifySignature(secret, rawBody, request.headers.get(SHIP_SIGNATURE_HEADER)))) {
		return { refusal: new Response('Invalid signature', { status: 401 }) };
	}
	try {
		return { body: JSON.parse(rawBody) };
	} catch {
		return { refusal: new Response('Body is not JSON', { status: 400 }) };
	}
};

// POST /break-glass asks for approval, /break-glass/status reads the answer, /break-glass/<id>/report posts the result.
const handleBreakGlass = async (request: Request, env: Env, path: string): Promise<Response> => {
	const token = env.DISCORD_BOT_TOKEN;
	const namespace = breakGlassNamespace(env);
	if (!token || !namespace) return new Response(`Error: ${!token ? 'DISCORD_BOT_TOKEN' : 'BREAK_GLASS'} is not set`, { status: 500 });
	const call = await readBreakGlassCall(request, env);
	if ('refusal' in call) return call.refusal;

	if (path === 'status') {
		const query = BreakGlassStatusSchema.safeParse(call.body);
		const state = query.success ? await namespace.getByName(query.data.id).read() : undefined;
		if (!state) return new Response('Unknown request', { status: 404 });
		return Response.json({ status: statusOf(state, Date.now()), by: state.decision?.by });
	}

	if (path !== '') {
		const [id, action, ...rest] = path.split('/');
		const known = BreakGlassIdSchema.safeParse(id);
		if (!known.success || action !== 'report' || rest.length > 0) return new Response('Not found', { status: 404 });
		const reason = invalidReason(call.body);
		if (reason) return new Response(`Invalid report: ${reason}`, { status: 400 });
		// invalidReason has checked every field ShipReport declares.
		const report = call.body as ShipReport;
		const state = await namespace.getByName(known.data).read();
		// Only the deploy that was approved can be reported.
		const matches =
			state?.decision?.answer === 'approved' &&
			(['project', 'product', 'repository', 'environment', 'sha'] as const).every((key) => state.request[key] === report[key]);
		if (!matches) return new Response('No approved request matches this report', { status: 409 });
		return deliverShipReport(env, token, {
			...report,
			actor: state.request.actor,
			breakGlass: { reason: state.request.reason, approvedBy: state.decision?.by ?? 'unknown' },
		});
	}

	const parsed = BreakGlassRequestSchema.safeParse(call.body);
	if (!parsed.success) return new Response('Invalid break-glass request', { status: 400 });
	if (Math.abs(Date.now() - Date.parse(parsed.data.at)) > MAX_REQUEST_AGE_MS) {
		return new Response("Request is too old. Check this machine's clock.", { status: 400 });
	}
	const project = projectFor(parsed.data.project);
	if (!project) return new Response('Unknown project', { status: 404 });
	const channelId = await channelFor(env, project, 'deployments');
	if (!channelId) return new Response(`Error: no ${channelHint(project, 'deployments')}`, { status: 500 });

	const id = crypto.randomUUID();
	// Saved before it is posted, so a button can't be pressed before the request exists.
	const state = await namespace.getByName(id).open(parsed.data);
	try {
		await postToChannel(token, channelId, breakGlassMessage(id, state, project, Date.now()));
	} catch (error) {
		await logToBotLogs(env, 'break-glass-delivery-failed', `${project.name}: could not post a break-glass request`, error);
		return new Response('Error sending message to Discord', { status: 502 });
	}
	log.info('break glass requested', { project: parsed.data.project });
	return Response.json({ id, expiresAt: new Date(state.expiresAt).toISOString() });
};

// POST /discord/interactions: someone pressed a button. Discord also sends pings and badly signed calls to check this.
const handleInteraction = async (request: Request, env: Env): Promise<Response> => {
	const token = env.DISCORD_BOT_TOKEN;
	if (!token) return new Response('Error: DISCORD_BOT_TOKEN is not set', { status: 500 });
	const rawBody = await request.text();
	if (!(await verifyInteraction(token, request.headers, rawBody))) return new Response('Invalid signature', { status: 401 });

	const parsed = InteractionSchema.safeParse(JSON.parse(rawBody));
	if (!parsed.success) return new Response('Invalid interaction', { status: 400 });
	const { type, data, member } = parsed.data;
	if (type === PING) return Response.json({ type: REPLY.pong });

	const [prefix, action, id] = (data?.custom_id ?? '').split(':');
	const known = BreakGlassIdSchema.safeParse(id);
	const namespace = breakGlassNamespace(env);
	if (type !== COMPONENT || prefix !== 'break-glass' || !['approve', 'deny'].includes(action ?? '') || !known.success || !namespace) {
		return privateReply("I don't know that button.");
	}
	if (!member || !isAdministrator(member)) return privateReply('Only a server administrator can answer a break-glass request.');

	const state = await namespace.getByName(known.data).decide({
		answer: action === 'approve' ? 'approved' : 'denied',
		by: member.user.global_name ?? member.user.username,
		userId: member.user.id,
	});
	const project = state && projectFor(state.request.project);
	if (!state || !project) return privateReply('That request is gone.');
	log.info('break glass answered', { project: state.request.project, status: statusOf(state, Date.now()) });
	return Response.json({ type: REPLY.updateMessage, data: breakGlassMessage(known.data, state, project, Date.now()) });
};

// POST /alert: an operational alert from a product, signed with its project's alert secret.
const handleAlert = async (request: Request, env: Env): Promise<Response> => {
	const rawBody = await request.text();
	const parsed = parseJson(rawBody);
	const claimed = claimedProject(parsed);
	const project = claimed === undefined ? undefined : projectFor(claimed);
	const secret = alertSecretFor(env, project);
	if (!secret) return new Response('Error: no alert secret is set', { status: 503 });
	const token = env.DISCORD_BOT_TOKEN;
	if (!token) return new Response('Error: DISCORD_BOT_TOKEN is not set', { status: 500 });
	if (!(await verifySignature(secret, rawBody, request.headers.get(ALERT_SIGNATURE_HEADER)))) {
		return new Response('Invalid signature', { status: 401 });
	}

	if (parsed === undefined) return new Response('Body is not JSON', { status: 400 });
	const result = AlertSchema.safeParse(parsed);
	if (!result.success) return new Response('Invalid alert', { status: 400 });
	const alert = result.data;
	if (!project) return new Response('Unknown project', { status: 400 });

	const channelId = await channelFor(env, project, 'alerts');
	if (!channelId) {
		const msg = `No channel configured for ${project.name} alert (expected ${channelHint(project, 'alerts')})`;
		await logToBotLogs(env, 'alert-no-channel', msg);
		return new Response(`Error: ${msg}`, { status: 500 });
	}

	const message = createAlertMessage(alert, project, await teamRoleFor(env, project, alert.severity));
	try {
		await postToChannel(token, channelId, message);
	} catch (error) {
		// Status only: Discord's response body can echo the alert, so it goes neither to the console nor to #bot-logs.
		const reason = error instanceof DiscordError ? `HTTP ${error.status}` : 'request failed';
		await logToBotLogs(env, 'alert-delivery-failed', `${project.name} alert delivery failed: ${reason}`);
		return new Response('Error sending message to Discord', { status: 502 });
	}
	await postToOverview(env, token, 'alerts', message);
	log.info('alert posted', { project: alert.project.toLowerCase(), severity: alert.severity });
	return Response.json({ ok: true });
};

// POST /alert/alertmanager/<project>: Alertmanager's webhook, authorised with the project's alert secret as a bearer token.
const handleAlertmanager = async (request: Request, env: Env, projectKey: string): Promise<Response> => {
	const project = Object.prototype.hasOwnProperty.call(PROJECTS, projectKey) ? PROJECTS[projectKey] : undefined;
	const secret = alertSecretFor(env, project);
	if (!secret) return new Response('Error: no alert secret is set', { status: 503 });
	const token = env.DISCORD_BOT_TOKEN;
	if (!token) return new Response('Error: DISCORD_BOT_TOKEN is not set', { status: 500 });
	if (!(await verifyBearer(secret, request.headers.get('Authorization')))) return new Response('Unauthorized', { status: 401 });
	if (!project) return new Response('Unknown project', { status: 400 });

	let parsed: unknown;
	try {
		parsed = await request.json();
	} catch {
		return new Response('Body is not JSON', { status: 400 });
	}
	const result = AlertmanagerSchema.safeParse(parsed);
	if (!result.success) return new Response('Invalid Alertmanager payload', { status: 400 });
	const payload = result.data;

	const channelId = await channelFor(env, project, 'alerts');
	if (!channelId) {
		const msg = `No channel configured for ${project.name} alert (expected ${channelHint(project, 'alerts')})`;
		await logToBotLogs(env, 'alert-no-channel', msg);
		return new Response(`Error: ${msg}`, { status: 500 });
	}

	const message = createAlertmanagerMessage(payload, project, await teamRoleFor(env, project, levelOf(payload)));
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

// POST /report: a short report from a scheduled task, authorised with TASK_REPORT_SECRET as a bearer token (the tasks'
// environment adds the header, so a task never sees the secret).
const handleReport = async (request: Request, env: Env): Promise<Response> => {
	const secret = env[REPORT_SECRET_ENV_VAR];
	if (!secret) return new Response(`Error: ${REPORT_SECRET_ENV_VAR} is not set`, { status: 503 });
	const token = env.DISCORD_BOT_TOKEN;
	if (!token) return new Response('Error: DISCORD_BOT_TOKEN is not set', { status: 500 });
	if (!(await verifyBearer(secret, request.headers.get('Authorization')))) return new Response('Unauthorized', { status: 401 });

	let parsed: unknown;
	try {
		parsed = await request.json();
	} catch {
		return new Response('Body is not JSON', { status: 400 });
	}
	const result = ReportSchema.safeParse(parsed);
	if (!result.success) {
		// Field names only, so a caller can fix its report without its text being echoed back.
		const fields = [...new Set(result.error.issues.map((issue) => issue.path.join('.') || 'body'))];
		return new Response(`Invalid report: ${fields.join(', ')}`, { status: 400 });
	}

	const report = result.data;
	try {
		const channelId = await findStudioChannel(env, report.channel);
		if (!channelId) {
			const msg = `No #${report.channel} channel in the ideaSquared server yet`;
			await logToBotLogs(env, 'report-no-channel', `${msg}; the bot creates missing channels every 5 minutes`);
			return new Response(`Error: ${msg}`, { status: 503 });
		}
		const teamRoleId = reportLevel(report) === 'warning' ? await findTeamRole(env, OVERVIEW_VENTURE) : undefined;
		await postToChannel(token, channelId, createReportMessage(report, teamRoleId));
	} catch (error) {
		// Status only: Discord's response body can echo the report.
		const reason = error instanceof DiscordError ? `HTTP ${error.status}` : 'request failed';
		await logToBotLogs(env, 'report-delivery-failed', `Scheduled task report for #${report.channel} failed: ${reason}`);
		return new Response('Error sending message to Discord', { status: 502 });
	}
	log.info('task report posted', { status: report.status });
	return Response.json({ ok: true });
};

// POST /media: a social post that has gone live, authorised with MEDIA_ANNOUNCE_SECRET as a bearer token. The same post
// ID is posted once, so the sender can retry when it does not know whether the first call worked.
const handleMedia = async (request: Request, env: Env): Promise<Response> => {
	const secret = env[MEDIA_SECRET_ENV_VAR];
	if (!secret) return new Response(`Error: ${MEDIA_SECRET_ENV_VAR} is not set`, { status: 503 });
	const token = env.DISCORD_BOT_TOKEN;
	if (!token) return new Response('Error: DISCORD_BOT_TOKEN is not set', { status: 500 });
	if (!(await verifyBearer(secret, request.headers.get('Authorization')))) return new Response('Unauthorized', { status: 401 });

	let parsed: unknown;
	try {
		parsed = await request.json();
	} catch {
		return new Response('Body is not JSON', { status: 400 });
	}
	const result = MediaPostSchema.safeParse(parsed);
	if (!result.success) {
		// Field names only, so the post is not echoed back.
		const fields = [...new Set(result.error.issues.map((issue) => issue.path.join('.') || 'body'))];
		return new Response(`Invalid post: ${fields.join(', ')}`, { status: 400 });
	}

	const post = result.data;
	const server = mediaServerName(post.brand);
	const kv = (env as unknown as { BOT_STATE?: KVNamespace }).BOT_STATE;
	try {
		if (await kv?.get(mediaSeenKey(post.id))) return Response.json({ ok: true, duplicate: true });
		const channelId = await findMediaChannel(env, post.brand);
		if (!channelId) {
			const msg = `No #${MEDIA_CHANNEL.name} channel in the ${server} server yet`;
			await logToBotLogs(env, 'media-no-channel', `${msg}; the bot creates missing channels every 5 minutes`);
			return new Response(`Error: ${msg}`, { status: 503 });
		}
		await postToChannel(token, channelId, createMediaMessage(post));
	} catch (error) {
		// Status only: Discord's response body can echo the post.
		const reason = error instanceof DiscordError ? `HTTP ${error.status}` : 'request failed';
		await logToBotLogs(env, 'media-delivery-failed', `Copy of a social post for the ${server} server failed: ${reason}`);
		return new Response('Error sending message to Discord', { status: 502 });
	}
	try {
		await kv?.put(mediaSeenKey(post.id), '1', { expirationTtl: MEDIA_SEEN_TTL_SECONDS });
	} catch (error) {
		// The post is out, so a failure here must not make the sender try again.
		log.warn('media post marker not saved', {}, error);
	}
	log.info('media post copied');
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

const parseJson = (text: string): unknown => {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
};

const getEventType = (request: Request): GitHubEventType | null => {
	return request.headers.get('X-GitHub-Event') as GitHubEventType | null;
};

const isEventEnabled = (eventType: GitHubEventType | null): eventType is GitHubEventType => {
	return !!eventType && ENABLED_EVENTS[eventType] === true;
};

// A project's channel: its env var, or found by name in its venture's server. A Discord failure during the lookup
// is reported to #bot-logs and treated as not found. A missing deployments or alerts channel falls back to the
// github channel (see CHANNEL_FALLBACK) until the cron creates it.
const channelFor = async (env: Env, project: Project, kind: ChannelKind): Promise<string | undefined> => {
	let id: string | undefined;
	try {
		id = await findChannel(env, project, kind);
	} catch (error) {
		const reason = error instanceof DiscordError ? `HTTP ${error.status}` : 'request failed';
		await logToBotLogs(env, 'channel-lookup-failed', `${project.name}: could not find ${channelHint(project, kind)}: ${reason}`, error);
	}
	const fallback = CHANNEL_FALLBACK[kind];
	if (id || !fallback) return id;
	await logToBotLogs(
		env,
		'channel-fallback',
		`${project.name}: no ${channelHint(project, kind)}, posted to its ${fallback} channel instead. The bot creates missing channels every 5 minutes.`,
	);
	return channelFor(env, project, fallback);
};

// The role a warning pings. Only looked up for a warning: nothing else mentions it.
const teamRoleFor = async (env: Env, project: Project, level: Level): Promise<string | undefined> =>
	level === 'warning' && project.venture ? findTeamRole(env, project.venture) : undefined;

// Copies a post to the ideaSquared server's #all-<kind> overview channel, without pinging anyone (the project's own
// channel already did). Best effort: a failure is reported to #bot-logs and never fails the request.
const postToOverview = async (env: Env, token: string, kind: OverviewKind, body: Record<string, unknown>): Promise<void> => {
	try {
		const channelId = await findOverviewChannel(env, kind);
		if (!channelId) {
			await logToBotLogs(
				env,
				'overview-no-channel',
				`No #${overviewChannelName(kind)} in the ideaSquared server yet. The bot creates missing channels every 5 minutes.`,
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

// Cron: creates missing project and overview channels and team roles; what could not be set up goes to #bot-logs.
const setUpChannels = async (env: Env): Promise<void> => {
	const problems = [...(await ensureChannels(env)), ...(await ensureTeamRoles(env))];
	if (problems.length > 0)
		await logToBotLogs(env, 'channel-setup-failed', `Could not set up channels or roles:\n- ${problems.join('\n- ')}`);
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
		if (controller.cron === CHANNEL_SETUP_CRON) ctx.waitUntil(setUpChannels(env));
		if (controller.cron === FIN_OPS_CRON) ctx.waitUntil(sendBookkeepingReminder(env, env as unknown as FinOpsBindings));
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
		return Response.json({ status: 'ok' });
	}

	if (request.method !== 'POST') {
		return new Response('Method Not Allowed', { status: 405 });
	}

	// Route by project: POST /<project>
	const projectPath = new URL(request.url).pathname.replace(/^\/+|\/+$/g, '').toLowerCase();
	if (projectPath === 'ship') return handleShip(request, env);
	if (projectPath === 'break-glass' || projectPath.startsWith('break-glass/')) {
		return handleBreakGlass(request, env, projectPath.slice('break-glass/'.length));
	}
	if (projectPath === 'discord/interactions') return handleInteraction(request, env);
	if (projectPath === 'report') return handleReport(request, env);
	if (projectPath === 'media') return handleMedia(request, env);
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
			const channelId = await channelFor(env, project, 'github');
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

		// An alpha is cut on every staging deploy: too many, and too early, for the public releases channel
		const isAlpha = eventType === 'release' && /-alpha\.\d+$/.test(payload.release?.tag_name ?? '');
		const routes = EVENT_ROUTES[eventType].filter((kind) => !(isAlpha && kind === 'releases'));

		const channels = await resolveChannels(env, project, routes);
		if (channels.length === 0) {
			const msg = `No channels configured for ${project.name} ${eventType} (expected ${routes
				.map((k) => channelHint(project, k))
				.join(', ')})`;
			await logToBotLogs(env, 'webhook-no-channels', msg);
			return new Response(`Error: ${msg}`, { status: 500 });
		}

		// Partial config: still deliver to what's configured, but flag what's missing
		const missing = routes.filter((k) => !channels.some((c) => c.kind === k));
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
