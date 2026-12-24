// Copies of published social posts (POST /media), posted to #media-announcements in the brand's venture server.
import { z } from 'zod';
import { MEDIA_VENTURES, MediaVenture, VENTURES } from './config';

export const MEDIA_SECRET_ENV_VAR = 'MEDIA_ANNOUNCE_SECRET';

const PLATFORM_NAMES = {
	instagram: 'Instagram',
	facebook: 'Facebook',
	linkedin: 'LinkedIn',
	tiktok: 'TikTok',
	youtube: 'YouTube',
	x: 'X',
} as const;

const httpsUrl = z.url({ protocol: /^https$/ });

// The limits keep the text and every link inside Discord's 4096 characters for an embed description.
export const MediaPostSchema = z.object({
	/** The sender's ID for the post. The same ID is posted once, so a retry is safe. */
	id: z.uuid(),
	brand: z.enum(MEDIA_VENTURES),
	text: z.string().max(2000),
	links: z
		.array(z.object({ platform: z.enum(['instagram', 'facebook', 'linkedin', 'tiktok', 'youtube', 'x']), url: httpsUrl.max(300) }))
		.min(1)
		.max(6),
	imageUrl: httpsUrl.max(500).optional(),
});

export type MediaPost = z.infer<typeof MediaPostSchema>;

// Remembers which posts were announced, for longer than any sender retries.
export const MEDIA_SEEN_TTL_SECONDS = 7 * 86400;
export const mediaSeenKey = (id: string): string => `media:${id}`;

export const mediaServerName = (brand: MediaVenture): string => VENTURES[brand].name;

// A bracket would end the Markdown link early.
const linkTarget = (url: string): string => url.replace(/\(/g, '%28').replace(/\)/g, '%29');

export const createMediaMessage = (post: MediaPost) => {
	const links = post.links.map(({ platform, url }) => `[${PLATFORM_NAMES[platform]}](${linkTarget(url)})`).join(' · ');
	return {
		allowed_mentions: { parse: [] },
		// Discord drops a second message with the same nonce for a few minutes, which covers a retry that arrives
		// before BOT_STATE shows the first one. At most 25 characters.
		nonce: post.id.replace(/-/g, '').slice(0, 25),
		enforce_nonce: true,
		embeds: [
			{
				title: `📣 New post from ${mediaServerName(post.brand)}`,
				url: post.links[0].url,
				color: 0x2b82ea,
				description: [post.text, links].filter(Boolean).join('\n\n'),
				...(post.imageUrl ? { image: { url: post.imageUrl } } : {}),
			},
		],
	};
};
