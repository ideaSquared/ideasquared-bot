// Short reports from ideaSquared's scheduled tasks (POST /report), posted to one of the studio channels.
import { z } from 'zod';

export const REPORT_SECRET_ENV_VAR = 'TASK_REPORT_SECRET';

// The channels a report may go to, and whether a post there pings @everyone.
const REPORT_CHANNELS = {
	'needs-you': { ping: true },
	'to-review': { ping: true },
	'weekly-digest': { ping: true },
	'security-ops': { ping: false },
	'task-reports': { ping: false },
	'social-ops': { ping: false },
	'fin-ops-announcements': { ping: true },
} as const;

const Channel = z.enum(['needs-you', 'to-review', 'weekly-digest', 'security-ops', 'task-reports', 'social-ops', 'fin-ops-announcements']);

export const ReportSchema = z.object({
	channel: Channel,
	task: z.string().min(1).max(100),
	status: z.enum(['ok', 'attention', 'failed']),
	summary: z.string().min(1).max(300),
	lines: z.array(z.string().min(1).max(300)).max(10).default([]),
	link: z.url({ protocol: /^https$/ }).optional(),
});

export type Report = z.infer<typeof ReportSchema>;

const STYLES: Record<Report['status'], { emoji: string; color: number }> = {
	ok: { emoji: '✅', color: 0x2eb67d },
	attention: { emoji: '👉', color: 0xecb22e },
	failed: { emoji: '❌', color: 0xe01e5a },
};

export const createReportMessage = (report: Report) => {
	const { ping } = REPORT_CHANNELS[report.channel];
	const style = STYLES[report.status];
	return {
		...(ping ? { content: '@everyone' } : {}),
		// Discord ignores @everyone in content unless the message allows it.
		allowed_mentions: { parse: ping ? ['everyone'] : [] },
		embeds: [
			{
				title: `${style.emoji} ${report.task}`,
				url: report.link,
				color: style.color,
				description: [report.summary, ...report.lines.map((line) => `- ${line}`)].join('\n'),
				timestamp: new Date().toISOString(),
				footer: { text: 'Scheduled task' },
			},
		],
	};
};
