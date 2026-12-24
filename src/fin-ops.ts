// Fin-ops: posts a bookkeeping reminder to #fin-ops-announcements in the ideaSquared server on the 1st of each month.
import { findFinOpsChannel } from './channels';
import { Env, FIN_OPS_INBOX_URL_ENV_VAR, finOpsChannelName } from './config';
import { logToBotLogs, postToChannel } from './discord';

export type FinOpsBindings = { BOT_STATE?: KVNamespace };

// UK time. The cron runs every 5 minutes, so a failed post is retried until the day ends.
const REMINDER_DAY = 1;
const REMINDER_MINUTE_OF_DAY = 18 * 60 + 40;
const STATE_KEY = 'fin-ops-reminder';

const ukTime = new Intl.DateTimeFormat('en-GB', {
	timeZone: 'Europe/London',
	year: 'numeric',
	month: 'numeric',
	day: 'numeric',
	hour: 'numeric',
	minute: 'numeric',
	hourCycle: 'h23',
});

/** The month the books are due for ("December 2026") if the reminder is due now, otherwise undefined. */
export const reminderMonth = (now: Date): string | undefined => {
	const parts = Object.fromEntries(ukTime.formatToParts(now).map((p) => [p.type, Number(p.value)]));
	if (parts.day !== REMINDER_DAY || parts.hour * 60 + parts.minute < REMINDER_MINUTE_OF_DAY) return undefined;
	const lastMonth = new Date(Date.UTC(parts.year, parts.month - 2, 1));
	return new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', month: 'long', year: 'numeric' }).format(lastMonth);
};

export const createReminder = (month: string, inboxUrl?: string) => ({
	content: '@everyone',
	// Discord ignores @everyone in content unless the message allows it.
	allowed_mentions: { parse: ['everyone'] },
	embeds: [
		{
			title: `📒 Bookkeeping for ${month}`,
			color: 0x2b82ea,
			description: [
				'Do this by the 3rd:',
				`1. Export ${month} from Monzo as a CSV.`,
				`2. Put the CSV and that month's invoices in ${inboxUrl ? `[0 Inbox](${inboxUrl})` : '0 Inbox'}.`,
				'3. The Monthly bookkeeping task updates the books on the 3rd. If you are late, run it by hand.',
			].join('\n'),
		},
	],
});

export const sendBookkeepingReminder = async (env: Env, bindings: FinOpsBindings, now = new Date()): Promise<void> => {
	const kv = bindings.BOT_STATE;
	const token = env.DISCORD_BOT_TOKEN;
	const month = reminderMonth(now);
	if (!kv || !token || !month) return;
	try {
		if ((await kv.get(STATE_KEY)) === month) return;
		const channelId = await findFinOpsChannel(env, 'announcements');
		if (!channelId) throw new Error(`no #${finOpsChannelName('announcements')} channel yet`);
		await postToChannel(token, channelId, createReminder(month, env[FIN_OPS_INBOX_URL_ENV_VAR]));
		await kv.put(STATE_KEY, month);
	} catch (error) {
		await logToBotLogs(
			env,
			'fin-ops-reminder-failed',
			'Bookkeeping reminder could not be posted; it is retried every 5 minutes today',
			error,
		);
	}
};
