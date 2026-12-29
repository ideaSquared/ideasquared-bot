// Operational alerts from ideaSquared products, posted to the project's alerts channel. Critical alerts ping
// @everyone, warnings ping the venture's team role and information pings nobody (see ping.ts).
import { z } from 'zod';
import { Env, Project } from './config';
import { Level, pingFor } from './ping';

export const ALERT_SECRET_ENV_VAR = 'ALERT_SECRET';
export const alertSecretEnvVar = (project: Project): string => `${ALERT_SECRET_ENV_VAR}_${project.key}`;

// The secret an alert for this project must carry: the project's own once it is set, and the shared one until then.
export const alertSecretFor = (env: Env, project: Project | undefined): string | undefined =>
	(project && env[alertSecretEnvVar(project)]) || env[ALERT_SECRET_ENV_VAR];

// The project an alert says it is for. Read before the signature is checked, only to choose the secret to check it with.
export const claimedProject = (body: unknown): string | undefined => z.object({ project: z.string() }).safeParse(body).data?.project;

export const ALERT_SIGNATURE_HEADER = 'X-Alert-Signature-256';

export const AlertSchema = z.object({
	project: z.string(),
	severity: z.enum(['critical', 'warning', 'info']),
	title: z.string().min(1).max(200),
	details: z.string().max(1500).optional(),
	source: z.string().max(100).optional(),
});

export type Alert = z.infer<typeof AlertSchema>;

const STYLES: Record<Alert['severity'], { emoji: string; color: number }> = {
	critical: { emoji: '🚨', color: 0xe01e5a },
	warning: { emoji: '⚠️', color: 0xecb22e },
	info: { emoji: 'ℹ️', color: 0x2b82ea },
};

export const createAlertMessage = (alert: Alert, project: Project, teamRoleId?: string) => ({
	...pingFor(alert.severity, teamRoleId),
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

// Alertmanager's webhook body (version 4). Alertmanager cannot sign a body, so this route takes the project's
// alert secret as a bearer token instead. Only the fields the message uses are read.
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

// Anything that is not marked critical or info is a warning.
export const severityOf = (payload: AlertmanagerPayload): Alert['severity'] => {
	const { severity } = payload.commonLabels;
	return severity === 'critical' || severity === 'info' ? severity : 'warning';
};

// A resolved alert is information, whatever its severity was while firing.
export const levelOf = (payload: AlertmanagerPayload): Level => (payload.status === 'firing' ? severityOf(payload) : 'info');

export const createAlertmanagerMessage = (payload: AlertmanagerPayload, project: Project, teamRoleId?: string) => {
	const firing = payload.status === 'firing';
	const severity = severityOf(payload);
	const style = firing ? STYLES[severity] : RESOLVED;
	const name = payload.commonLabels.alertname ?? payload.alerts[0]?.labels.alertname ?? 'Alert';
	const details = payload.alerts
		.map((a) => describeAlert(a, project))
		.filter(Boolean)
		.join('\n\n');
	return {
		...pingFor(levelOf(payload), teamRoleId),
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
