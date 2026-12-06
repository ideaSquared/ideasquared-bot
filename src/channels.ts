import {
	ChannelKind,
	Env,
	OVERVIEW_VENTURE,
	OverviewKind,
	Project,
	VENTURES,
	channelEnvVar,
	channelName,
	overviewChannelName,
	overviewEnvVar,
} from './config';
import { DISCORD_API, DiscordError, USER_AGENT } from './discord';

// A venture's channels are found by name in its Discord server, so a new project needs no channel IDs.
// Found IDs are cached in BOT_STATE for an hour; a deleted or renamed channel is picked up again after that.
const CACHE_TTL_SECONDS = 3600;

// Discord channel types
const GUILD_TEXT = 0;
const GUILD_CATEGORY = 4;

// The category a missing channel is created in. Its permissions are copied, so the private kinds go in the
// template's private Dev category and `releases` in the public Info category.
export const CHANNEL_CATEGORY: Record<ChannelKind, string> = {
	github: 'Dev',
	releases: 'Info',
	deployments: 'Dev',
	alerts: 'Dev',
};

// The overview channels are internal, so they go in the ideaSquared server's private Dev category.
const OVERVIEW_CATEGORY = 'Dev';

type KVBindings = { BOT_STATE?: KVNamespace };

interface GuildChannel {
	id: string;
	name: string;
	type: number;
	parent_id?: string | null;
	permission_overwrites?: unknown[];
}

const cacheKey = (guildId: string, name: string) => `channel:${guildId}:${name}`;

const discord = async <T>(token: string, path: string, method = 'GET', body?: unknown): Promise<T> => {
	const res = await fetch(`${DISCORD_API}${path}`, {
		method,
		headers: { 'Content-Type': 'application/json', Authorization: `Bot ${token}`, 'User-Agent': USER_AGENT },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	// Status only: the response body is not needed and can echo what was sent.
	if (!res.ok) throw new DiscordError(res.status, `Discord ${res.status} on ${method} ${path}`);
	return (await res.json()) as T;
};

/** Where to find a project's channel, for error messages: its env var, or its name in the venture's server. */
export const channelHint = (project: Project, kind: ChannelKind): string =>
	project.venture ? `#${channelName(project, kind)} in the ${VENTURES[project.venture].name} server` : channelEnvVar(project, kind);

/**
 * The channel ID for a project's channel kind. An env var (`DISCORD_CHANNEL_<KEY>_<KIND>`) always wins; otherwise a
 * project in a venture looks the channel up by name in the venture's server. With `create`, a missing channel is
 * made in its category (see CHANNEL_CATEGORY); only the GitHub ping asks for that, so a burst of events cannot
 * create duplicates. Throws a DiscordError when Discord refuses a lookup or creation.
 */
export const findChannel = async (env: Env, project: Project, kind: ChannelKind, create = false): Promise<string | undefined> => {
	const configured = env[channelEnvVar(project, kind)];
	if (configured) return configured;
	if (!project.venture) return undefined;
	return findGuildChannel(env, VENTURES[project.venture].guildId, channelName(project, kind), CHANNEL_CATEGORY[kind], create);
};

/** The ideaSquared server's #all-<kind> channel, which gets a copy of every project's posts of that kind. */
export const findOverviewChannel = async (env: Env, kind: OverviewKind, create = false): Promise<string | undefined> =>
	env[overviewEnvVar(kind)] ??
	findGuildChannel(env, VENTURES[OVERVIEW_VENTURE].guildId, overviewChannelName(kind), OVERVIEW_CATEGORY, create);

const findGuildChannel = async (
	env: Env,
	guildId: string,
	name: string,
	categoryName: string,
	create: boolean,
): Promise<string | undefined> => {
	const token = env.DISCORD_BOT_TOKEN;
	if (!token) return undefined;
	const kv = (env as unknown as KVBindings).BOT_STATE;
	const cached = await kv?.get(cacheKey(guildId, name));
	if (cached) return cached;

	const channels = await discord<GuildChannel[]>(token, `/guilds/${guildId}/channels`);
	let channel = channels.find((c) => c.type === GUILD_TEXT && c.name === name);
	if (!channel && create) {
		const category = channels.find((c) => c.type === GUILD_CATEGORY && c.name.toLowerCase() === categoryName.toLowerCase());
		// Without its category the channel's permissions are unknown (a private channel could come out public).
		if (!category) return undefined;
		channel = await discord<GuildChannel>(token, `/guilds/${guildId}/channels`, 'POST', {
			name,
			type: GUILD_TEXT,
			parent_id: category.id,
			permission_overwrites: category.permission_overwrites ?? [],
		});
	}
	if (!channel) return undefined;
	await kv?.put(cacheKey(guildId, name), channel.id, { expirationTtl: CACHE_TTL_SECONDS });
	return channel.id;
};
