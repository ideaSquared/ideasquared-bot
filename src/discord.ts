import { BOT_LOGS_ENV_VAR, Env } from './config';
import { log } from './log';
import { shouldPost } from './throttle';

export const DISCORD_API = 'https://discord.com/api/v10';

// Discord requires a descriptive User-Agent for bot requests.
export const USER_AGENT = 'DiscordBot (https://github.com/ideaSquared/ideasquared-bot, 1.0.0)';

// A burst of events (say 50 issues closed at once) outruns Discord's per-channel limit, so a send keeps
// retrying for a few seconds. GitHub waits 10 seconds for a webhook response.
const MAX_RETRIES = 6;
const MAX_RETRY_WAIT_MS = 5000;
const RETRY_BUDGET_MS = 8000;
// Sends that were limited together would all retry together; a random extra delay spreads them out.
const JITTER_STEP_MS = 400;

// Returns the new message's id when Discord sends one back.
export const postToChannel = async (token: string, channelId: string, body: unknown): Promise<string | undefined> =>
	sendMessage(token, `${DISCORD_API}/channels/${channelId}/messages`, 'POST', body, channelId);

// Edits a message the bot posted earlier. Returns false when the message no longer exists.
export const editMessage = async (token: string, channelId: string, messageId: string, body: unknown): Promise<boolean> => {
	try {
		await sendMessage(token, `${DISCORD_API}/channels/${channelId}/messages/${messageId}`, 'PATCH', body, channelId);
		return true;
	} catch (error) {
		if (error instanceof DiscordError && error.status === 404) return false;
		throw error;
	}
};

export class DiscordError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

const sendMessage = async (token: string, url: string, method: string, body: unknown, channelId: string): Promise<string | undefined> => {
	const deadline = Date.now() + RETRY_BUDGET_MS;
	for (let attempt = 0; ; attempt++) {
		const res = await fetch(url, {
			method,
			headers: {
				'Content-Type': 'application/json',
				Authorization: `Bot ${token}`,
				'User-Agent': USER_AGENT,
			},
			body: JSON.stringify(body),
		});

		if (res.ok) {
			const data = (await res.json().catch(() => ({}))) as { id?: unknown };
			return typeof data.id === 'string' ? data.id : undefined;
		}

		// Rate limited: honour Discord's retry_after (seconds) with a short, bounded wait
		if (res.status === 429 && attempt < MAX_RETRIES) {
			const data = (await res.json().catch(() => ({}))) as { retry_after?: number };
			const retryAfter = data.retry_after ?? (Number(res.headers.get('Retry-After')) || 1);
			const baseMs = Math.ceil(retryAfter * 1000);
			// No delay asked for means none added, which also keeps tests instant.
			const waitMs = baseMs === 0 ? 0 : baseMs + Math.floor(Math.random() * JITTER_STEP_MS * (attempt + 1));
			if (baseMs <= MAX_RETRY_WAIT_MS && Date.now() + waitMs <= deadline) {
				await new Promise((r) => setTimeout(r, waitMs));
				continue;
			}
		}

		throw new DiscordError(res.status, `Discord ${res.status} sending to channel ${channelId}: ${await res.text().catch(() => '')}`);
	}
};

// Best-effort error report to #bot-logs; never throws. `event` is a fixed code for the console log; the
// free-text `message` only goes to Discord. A DiscordError is logged by its HTTP status only: its message
// carries Discord's response body, which can echo what was posted. Repeats of the same report are held back
// (see throttle.ts); the console still gets every one.
export const logToBotLogs = async (env: Env, event: string, message: string, error?: unknown): Promise<void> => {
	if (error instanceof DiscordError) log.error('bot-logs report', { event, status: error.status });
	else log.error('bot-logs report', { event }, error);
	const token = env.DISCORD_BOT_TOKEN;
	const channelId = env[BOT_LOGS_ENV_VAR];
	if (!token || !channelId) return;
	const { post, suppressed } = await shouldPost(env, event, message);
	if (!post) return;
	const held = suppressed > 0 ? `\n(${suppressed} similar report${suppressed === 1 ? '' : 's'} held back since the last one)` : '';
	try {
		await postToChannel(token, channelId, {
			content: `⚠️ ${message}`.slice(0, 2000 - held.length) + held,
			allowed_mentions: { parse: [] },
		});
	} catch {
		log.warn('bot-logs post failed', { event });
	}
};
