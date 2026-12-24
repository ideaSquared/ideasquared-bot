// Approvals for `ship break-glass`: a deploy from someone's machine while GitHub Actions is down. shipper asks
// (POST /break-glass), the bot posts Approve and Deny buttons, and shipper polls for the answer.
import { DurableObject } from 'cloudflare:workers';
import { z } from 'zod';
import { Env, Project } from './config';

export const BREAK_GLASS_SECRET_ENV_VAR = 'SHIP_BREAK_GLASS_SECRET';
export const APPROVAL_WINDOW_MS = 15 * 60 * 1000;
// A signed request older than this is refused, so a captured one can't be sent again later.
export const MAX_REQUEST_AGE_MS = 5 * 60 * 1000;
// Kept after it expires so the result can still be reported, then wiped.
const KEEP_MS = 24 * 60 * 60 * 1000;

const text = (max: number) => z.string().min(1).max(max);
export const BreakGlassRequestSchema = z.object({
	version: z.literal(1),
	project: text(50),
	product: text(100),
	repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
	environment: text(50),
	sha: z.string().regex(/^[0-9a-f]{40}$/),
	branch: text(250),
	actor: text(100),
	reason: text(1000),
	bypassed: z.array(z.string().max(500)).max(30),
	at: z.iso.datetime(),
});
export type BreakGlassRequest = z.infer<typeof BreakGlassRequestSchema>;

export const BreakGlassIdSchema = z.uuid();
export const BreakGlassStatusSchema = z.object({ id: BreakGlassIdSchema });

export type Decision = { answer: 'approved' | 'denied'; by: string; userId: string };
export type BreakGlassState = { request: BreakGlassRequest; expiresAt: number; decision?: Decision };
export type BreakGlassStatus = 'pending' | 'approved' | 'denied' | 'expired';

// An answer given in time stands; after that, no answer means no.
export const statusOf = (state: BreakGlassState, now: number): BreakGlassStatus =>
	state.decision?.answer ?? (now >= state.expiresAt ? 'expired' : 'pending');

const STATE_KEY = 'request';

// One object per request, so two people pressing at once get one answer: the first.
export class BreakGlass extends DurableObject<Env> {
	async open(request: BreakGlassRequest): Promise<BreakGlassState> {
		const state: BreakGlassState = { request, expiresAt: Date.now() + APPROVAL_WINDOW_MS };
		await this.ctx.storage.put(STATE_KEY, state);
		await this.ctx.storage.setAlarm(state.expiresAt + KEEP_MS);
		return state;
	}

	async read(): Promise<BreakGlassState | undefined> {
		return this.ctx.storage.get<BreakGlassState>(STATE_KEY);
	}

	async decide(decision: Decision): Promise<BreakGlassState | undefined> {
		const state = await this.read();
		if (!state || statusOf(state, Date.now()) !== 'pending') return state;
		const decided = { ...state, decision };
		await this.ctx.storage.put(STATE_KEY, decided);
		return decided;
	}

	async alarm(): Promise<void> {
		await this.ctx.storage.deleteAll();
	}
}

export type BreakGlassBindings = { BREAK_GLASS?: DurableObjectNamespace<BreakGlass> };

// Durable Object bindings sit on the same env object; Env only declares the string vars.
export const breakGlassNamespace = (env: Env) => (env as unknown as BreakGlassBindings).BREAK_GLASS;

const clip = (value: string, max: number) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

const LOOK: Record<BreakGlassStatus, { title: string; color: number }> = {
	pending: { title: '🧨 Break glass: approve', color: 0xecb22e },
	approved: { title: '✅ Break glass approved:', color: 0x2eb67d },
	denied: { title: '⛔ Break glass denied:', color: 0xe01e5a },
	expired: { title: '⌛ Break glass expired:', color: 0x808080 },
};

const answerLine = (state: BreakGlassState, status: BreakGlassStatus): string => {
	const unix = Math.floor(state.expiresAt / 1000);
	if (status === 'pending') return `Expires <t:${unix}:R>. Only a server administrator can answer.`;
	if (status === 'expired') return 'Nobody answered in time, so it was not deployed.';
	return `${status === 'approved' ? 'Approved' : 'Denied'} by <@${state.decision?.userId}>.`;
};

// The request as a Discord message; the buttons are there only while it can still be answered.
export const breakGlassMessage = (id: string, state: BreakGlassState, project: Project, now: number) => {
	const { request } = state;
	const status = statusOf(state, now);
	const commit = `[\`${request.sha.slice(0, 7)}\`](https://github.com/${request.repository}/commit/${request.sha})`;
	const button = (label: string, style: number, action: string) => ({ type: 2, style, label, custom_id: `break-glass:${action}:${id}` });
	return {
		allowed_mentions: { parse: [] },
		embeds: [
			{
				title: clip(`${LOOK[status].title} ${request.product} to ${request.environment}`, 256),
				color: LOOK[status].color,
				description: clip(
					[
						`**${request.actor}** wants to deploy ${commit} (${request.branch}) from their own machine, without GitHub Actions.`,
						'',
						`**Why:** ${request.reason}`,
						...(request.bypassed.length > 0 ? ['', '**Rules it skips:**', ...request.bypassed.map((rule) => `• ${clip(rule, 200)}`)] : []),
					].join('\n'),
					3500,
				),
				fields: [{ name: 'Answer', value: answerLine(state, status) }],
				footer: { text: clip(`${project.name} · ${request.repository}`, 2048) },
				timestamp: request.at,
			},
		],
		components: status === 'pending' ? [{ type: 1, components: [button('Approve', 3, 'approve'), button('Deny', 4, 'deny')] }] : [],
	};
};
