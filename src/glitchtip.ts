// GlitchTip issue alerts, posted to the project's github channel without a ping: a new error is not a page.
//
// GlitchTip's "Generic webhook" recipient (apps/alerts/webhooks.py, send_issue_as_webhook, GlitchTip 7.0.0) posts
// Slack-style JSON and cannot set headers:
//   { "text": "GlitchTip Alert", "attachments": [{ "title": "<issue title>", "title_link": "<issue URL>",
//     "text": "<culprit>", "color": "#rrggbb", "fields": [{ "title": "Project", "value": "<name>", "short": true }, ...],
//     "mrkdown_in": ["text"] }] }
// Uptime alerts and the "send test notification" button use the same shape. Only the fields the message uses are read.
import { z } from 'zod';
import { Project } from './config';

export const glitchtipSecretEnvVar = (project: Project): string => `GLITCHTIP_WEBHOOK_SECRET_${project.key}`;

// GlitchTip cannot send a header, so the secret travels in the webhook URL's query string.
export const GLITCHTIP_SECRET_PARAM = 'secret';

const Attachment = z.object({
	title: z.string(),
	title_link: z.string().optional(),
	color: z.string().optional(),
	fields: z.array(z.object({ title: z.string(), value: z.string() })).optional(),
});

export const GlitchTipSchema = z.object({
	text: z.string().optional(),
	attachments: z.array(Attachment).min(1),
});

export type GlitchTipPayload = z.infer<typeof GlitchTipSchema>;

// Discord takes at most 10 embeds per message.
const MAX_EMBEDS = 10;
const DEFAULT_COLOR = 0xecb22e;

// An issue title is usually `Type: message`, and the message is free text that can name a person, so only the
// exception type is kept. Anything that does not start with an identifier becomes `Error`. Same rule as
// agent-idea's issueType.
export const issueType = (title: string): string => /^([A-Za-z_$][\w$.]{0,99})(?::|$)/.exec(title.trim())?.[1] ?? 'Error';

const httpLink = (link: string | undefined): string | undefined => {
	if (!link) return undefined;
	try {
		const url = new URL(link);
		return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : undefined;
	} catch {
		return undefined;
	}
};

const hexColor = (color: string | undefined): number =>
	color && /^#[0-9a-f]{6}$/i.test(color) ? parseInt(color.slice(1), 16) : DEFAULT_COLOR;

// The culprit (attachment `text`) and tag fields other than Project are left out: they can carry personal data.
export const createGlitchTipMessage = (payload: GlitchTipPayload, project: Project) => ({
	allowed_mentions: { parse: [] },
	embeds: payload.attachments.slice(0, MAX_EMBEDS).map((a) => {
		const glitchtipProject = a.fields?.find((f) => f.title === 'Project')?.value.slice(0, 100);
		return {
			title: `🐞 ${issueType(a.title)}`,
			url: httpLink(a.title_link),
			color: hexColor(a.color),
			fields: glitchtipProject ? [{ name: 'GlitchTip project', value: glitchtipProject, inline: true }] : [],
			timestamp: new Date().toISOString(),
			footer: { text: `GlitchTip · ${project.name}` },
		};
	}),
});
