// Fin-ops: posts a bookkeeping reminder to #fin-ops-announcements in the ideaSquared server on the 1st of each month.
import { findStudioChannel, findTeamRole } from './channels';
import { Env, FIN_OPS_INBOX_URL_ENV_VAR, OVERVIEW_VENTURE } from './config';
import { logToBotLogs, postToChannel } from './discord';
import { pingFor } from './ping';

export type FinOpsBindings = { BOT_STATE?: KVNamespace };

// UK time. The cron runs every 5 minutes, so a failed post is retried until the day ends.
const REMINDER_DAY = 1;
const REMINDER_MINUTE_OF_DAY = 18 * 60 + 40;
const STATE_KEY = 'fin-ops-reminder';
const KV_WRITE_INTERVAL_MS = 1100;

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

export const createReminder = (month: string, inboxUrl?: string, teamRoleId?: string) => ({
	...pingFor('warning', teamRoleId),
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

/** Forgets the saved month, so the next run tries again. Returns false when it stays saved. */
const undoSave = async (kv: KVNamespace): Promise<boolean> => {
	// KV allows one write per second to the same key.
	await new Promise((resolve) => setTimeout(resolve, KV_WRITE_INTERVAL_MS));
	return kv.delete(STATE_KEY).then(
		() => true,
		() => false,
	);
};

export const sendBookkeepingReminder = async (env: Env, bindings: FinOpsBindings, now = new Date()): Promise<void> => {
	const kv = bindings.BOT_STATE;
	const token = env.DISCORD_BOT_TOKEN;
	const month = reminderMonth(now);
	if (!kv || !token || !month) return;
	let willRetry = true;
	try {
		if ((await kv.get(STATE_KEY)) === month) return;
		const channelId = await findStudioChannel(env, 'fin-ops-announcements');
		if (!channelId) throw new Error('no #fin-ops-announcements channel yet');
		// Saved before posting: if the save came second and failed, every run today would ping the team again.
		await kv.put(STATE_KEY, month);
		try {
			const teamRoleId = await findTeamRole(env, OVERVIEW_VENTURE);
			await postToChannel(token, channelId, createReminder(month, env[FIN_OPS_INBOX_URL_ENV_VAR], teamRoleId));
		} catch (error) {
			willRetry = await undoSave(kv);
			throw error;
		}
	} catch (error) {
		await logToBotLogs(
			env,
			'fin-ops-reminder-failed',
			`Bookkeeping reminder could not be posted; ${willRetry ? 'it is retried every 5 minutes today' : 'it will not be retried this month'}`,
			error,
		);
	}
};
