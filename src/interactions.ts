// Discord interactions (POST /discord/interactions): Discord calls this when someone presses a bot's button.
import { z } from 'zod';
import { DISCORD_API, USER_AGENT } from './discord';

const ADMINISTRATOR = 8n;

export const PING = 1;
export const COMPONENT = 3;
export const REPLY = { pong: 1, message: 4, updateMessage: 7 } as const;
// Shown only to whoever pressed the button.
const EPHEMERAL = 64;

export const InteractionSchema = z.object({
	type: z.number(),
	data: z.object({ custom_id: z.string().optional() }).optional(),
	// Missing in a direct message, where nobody is a server administrator.
	member: z
		.object({
			permissions: z.string().regex(/^\d+$/),
			user: z.object({ id: z.string(), username: z.string(), global_name: z.string().nullish() }),
		})
		.optional(),
});
export type Interaction = z.infer<typeof InteractionSchema>;

export const isAdministrator = (member: Interaction['member']): boolean =>
	member !== undefined && (BigInt(member.permissions) & ADMINISTRATOR) === ADMINISTRATOR;

export const privateReply = (content: string): Response => Response.json({ type: REPLY.message, data: { content, flags: EPHEMERAL } });

const fromHex = (hex: string | null, bytes: number): Uint8Array<ArrayBuffer> | undefined =>
	hex && new RegExp(`^[0-9a-f]{${bytes * 2}}$`, 'i').test(hex) ? new Uint8Array(hex.match(/../g)!.map((b) => parseInt(b, 16))) : undefined;

const ApplicationSchema = z.object({ verify_key: z.string() });
// The app's public key never changes, so one lookup per isolate and token is enough.
const keys = new Map<string, string>();

const publicKey = async (token: string): Promise<string> => {
	const known = keys.get(token);
	if (known) return known;
	const res = await fetch(`${DISCORD_API}/applications/@me`, { headers: { Authorization: `Bot ${token}`, 'User-Agent': USER_AGENT } });
	if (!res.ok) throw new Error(`Discord ${res.status} reading the application's public key`);
	const { verify_key } = ApplicationSchema.parse(await res.json());
	keys.set(token, verify_key);
	return verify_key;
};

// Discord signs timestamp + body with the app's key. Anything else is not from Discord.
export const verifyInteraction = async (token: string, headers: Headers, rawBody: string): Promise<boolean> => {
	const signature = fromHex(headers.get('X-Signature-Ed25519'), 64);
	const timestamp = headers.get('X-Signature-Timestamp');
	if (!signature || !timestamp) return false;
	const raw = fromHex(await publicKey(token), 32);
	if (!raw) return false;
	const key = await crypto.subtle.importKey('raw', raw, { name: 'Ed25519' }, false, ['verify']);
	return crypto.subtle.verify({ name: 'Ed25519' }, key, signature, new TextEncoder().encode(timestamp + rawBody));
};
