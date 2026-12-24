// Operational alerts from ideaSquared products, posted to the project's alerts channel. Only critical alerts ping
// @everyone (for Alertmanager, only while firing); warnings post the same embed without a ping.
import { z } from 'zod';
import { Project } from './config';

export const ALERT_SECRET_ENV_VAR = 'ALERT_SECRET';
export const ALERT_SIGNATURE_HEADER = 'X-Alert-Signature-256';

export const AlertSchema = z.object({
	project: z.string(),
	severity: z.enum(['critical', 'warning']),
	title: z.string().min(1).max(200),
	details: z.string().max(1500).optional(),
	source: z.string().max(100).optional(),
});

export type Alert = z.infer<typeof AlertSchema>;

const STYLES: Record<Alert['severity'], { emoji: string; color: number }> = {
	critical: { emoji: '🚨', color: 0xe01e5a },
	warning: { emoji: '⚠️', color: 0xecb22e },
};

export const createAlertMessage = (alert: Alert, project: Project) => ({
	...(alert.severity === 'critical' ? { content: '@everyone' } : {}),
	// Discord ignores @everyone in content unless the message allows it.
	allowed_mentions: { parse: alert.severity === 'critical' ? ['everyone'] : [] },
	embeds: [
		{
			title: `${STYLES[alert.severity].emoji} ${alert.title}`,
			color: STYLES[alert.severity].color,
			description: alert.details,
			timestamp: new Date().toISOString(),
			footer: { text: [alert.source, project.name].filter(Boolean).join(' · ') },
		},
	],
});

// Alertmanager's webhook body (version 4). Alertmanager cannot sign a body, so this route takes ALERT_SECRET as a
// bearer token instead. Only the fields the message uses are read.
const Labels = z.record(z.string(), z.string());
export const AlertmanagerSchema = z.object({
	status: z.enum(['firing', 'resolved']),
	commonLabels: Labels.default({}),
	alerts: z.array(z.object({ status: z.enum(['firing', 'resolved']), labels: Labels.default({}), annotations: Labels.default({}) })).min(1),
});

export type AlertmanagerPayload = z.infer<typeof AlertmanagerSchema>;

const RESOLVED = { emoji: '✅', color: 0x2eb67d };
const MAX_DETAILS = 1500;

// A runbook annotation is a path in the product's repository (docs/runbooks/x.md). Link it when the project names
// its repository and the value is a plain relative path; anything else is printed as it came.
const RUNBOOK_PATH = /^[\w-]+(\/[\w.-]+)*\.md$/;
const DEFAULT_BRANCH = 'main';

const runbookLine = (runbook: string | undefined, project: Project): string | undefined => {
	if (!runbook) return undefined;
	if (!project.repo || !RUNBOOK_PATH.test(runbook) || runbook.includes('..')) return `Runbook: ${runbook}`;
	return `Runbook: [${runbook}](https://github.com/${project.repo}/blob/${DEFAULT_BRANCH}/${runbook})`;
};

const describeAlert = (a: AlertmanagerPayload['alerts'][number], project: Project): string =>
	[a.annotations.summary, a.annotations.description, runbookLine(a.annotations.runbook, project)].filter(Boolean).join('\n');

// The environment that fired (Prometheus `env` external label), shown only when it is a plain name.
const ENV_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const envSuffix = (payload: AlertmanagerPayload): string => {
	const env = payload.commonLabels.env;
	return env && ENV_NAME.test(env) ? ` (${env})` : '';
};

export const severityOf = (payload: AlertmanagerPayload): Alert['severity'] =>
	payload.commonLabels.severity === 'critical' ? 'critical' : 'warning';

// Only a critical firing alert pings @everyone; a warning firing alert and a resolved alert post the same embed
// without a ping, so noisy warnings and recoveries don't wake anyone.
export const createAlertmanagerMessage = (payload: AlertmanagerPayload, project: Project) => {
	const firing = payload.status === 'firing';
	const severity = severityOf(payload);
	const ping = firing && severity === 'critical';
	const style = firing ? STYLES[severity] : RESOLVED;
	const name = payload.commonLabels.alertname ?? payload.alerts[0]?.labels.alertname ?? 'Alert';
	const details = payload.alerts
		.map((a) => describeAlert(a, project))
		.filter(Boolean)
		.join('\n\n');
	return {
		...(ping ? { content: '@everyone' } : {}),
		allowed_mentions: { parse: ping ? ['everyone'] : [] },
		embeds: [
			{
				title: `${style.emoji} ${firing ? 'Firing' : 'Resolved'}: ${name}${envSuffix(payload)}`.slice(0, 256),
				color: style.color,
				description: details.length > MAX_DETAILS ? `${details.slice(0, MAX_DETAILS - 1)}…` : details || undefined,
				timestamp: new Date().toISOString(),
				footer: { text: `Alertmanager · ${project.name}` },
			},
		],
	};
};

// Constant-time comparison of two secrets (both hashed first, so their lengths do not leak).
export const secretsMatch = async (given: string, expected: string): Promise<boolean> => {
	const encoder = new TextEncoder();
	const [a, b] = await Promise.all(
		[given, expected].map(async (v) => new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(v)))),
	);
	return crypto.subtle.timingSafeEqual(a, b);
};

// Constant-time check of `Authorization: Bearer <secret>`.
export const verifyBearer = async (secret: string, header: string | null): Promise<boolean> => {
	const match = /^Bearer (.+)$/.exec(header ?? '');
	if (!match) return false;
	return secretsMatch(match[1], secret);
};
