// Keeps #bot-logs readable: the same kind of report is posted once per window, and the next one
// that gets through says how many were held back.
import { DurableObject } from 'cloudflare:workers';
import { Env } from './config';

export type ThrottleBindings = { LOG_THROTTLE?: DurableObjectNamespace<LogThrottle> };

export const THROTTLE_WINDOW_MS = 10 * 60 * 1000;

const STATE_KEY = 'reports';

type Entry = { until: number; suppressed: number };
export type ThrottleState = Record<string, Entry>;
export type Decision = { post: boolean; suppressed: number };

// Reports that differ only in numbers (a retry delay, a channel id) count as the same report.
// An HTTP status is kept: a 403 after a burst of 429s is a different failure and must get through.
export const throttleKey = (event: string, message: string): string =>
	`${event}|${message.replace(/(?<!HTTP |\d)\d+(?:\.\d+)?/g, '#')}`.slice(0, 512);

export const decide = (state: ThrottleState, key: string, now: number): { state: ThrottleState; decision: Decision } => {
	// An expired entry with a held-back count is kept until its report comes again and posts that count.
	const live = Object.fromEntries(Object.entries(state).filter(([k, e]) => k === key || e.until > now || e.suppressed > 0));
	const entry = live[key];
	if (entry && entry.until > now) {
		return { state: { ...live, [key]: { ...entry, suppressed: entry.suppressed + 1 } }, decision: { post: false, suppressed: 0 } };
	}
	return {
		state: { ...live, [key]: { until: now + THROTTLE_WINDOW_MS, suppressed: 0 } },
		decision: { post: true, suppressed: entry?.suppressed ?? 0 },
	};
};

// One instance decides for every invocation, so reports that arrive together are counted correctly.
export class LogThrottle extends DurableObject<Env> {
	async check(key: string): Promise<Decision> {
		const { state, decision } = decide((await this.ctx.storage.get<ThrottleState>(STATE_KEY)) ?? {}, key, Date.now());
		await this.ctx.storage.put(STATE_KEY, state);
		return decision;
	}
}

// Posts when the throttle isn't set up or can't be reached: a repeated report beats a lost one.
export const shouldPost = async (env: Env, event: string, message: string): Promise<Decision> => {
	// Durable Object bindings sit on the same env object; Env only declares the string vars.
	const namespace = (env as unknown as ThrottleBindings).LOG_THROTTLE;
	if (!namespace) return { post: true, suppressed: 0 };
	try {
		return await namespace.getByName('bot-logs').check(throttleKey(event, message));
	} catch {
		return { post: true, suppressed: 0 };
	}
};
