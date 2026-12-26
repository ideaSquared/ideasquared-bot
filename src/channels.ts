import {
	CHANNEL_KINDS,
	ChannelKind,
	Env,
	MEDIA_CHANNEL,
	MEDIA_VENTURES,
	MediaVenture,
	OVERVIEW_KINDS,
	OVERVIEW_VENTURE,
	OverviewKind,
	PROJECTS,
	Project,
	STUDIO_CHANNELS,
	StudioChannel,
	TEAM_ROLE,
	VENTURES,
	channelEnvVar,
	channelName,
	overviewChannelName,
	overviewEnvVar,
} from './config';
import { DISCORD_API, DiscordError, USER_AGENT, logToBotLogs } from './discord';

// A venture's channels are found by name in its Discord server, so a new project needs no channel IDs.
// Found IDs are cached in BOT_STATE. The cron (ensureChannels) checks every channel every 5 minutes, recreates a
// deleted one and corrects the cache, so the cache can live a day; it writes only when an ID changes.
const CACHE_TTL_SECONDS = 86400;

// Discord channel types
const GUILD_TEXT = 0;
const GUILD_CATEGORY = 4;

// The category a missing channel is created in. Its permissions are copied, so the private kinds go in the
// template's private Dev category and `releases` in its own public Releases category.
export const CHANNEL_CATEGORY: Record<ChannelKind, string> = {
	github: 'Dev',
	releases: 'Releases',
	deployments: 'Dev',
	alerts: 'Dev',
};

// The template has no Releases category, so the bot creates one with the public Info category's permissions, and moves
// every -releases channel into it (including ones made before it existed), syncing the channel to its permissions.
// The Management and Finance categories are made the same way, from the private Dev category.
const CATEGORY_TEMPLATE: Partial<Record<string, string>> = { Releases: 'Info', Management: 'Dev', Finance: 'Dev' };
const KEEP_IN_CATEGORY: ReadonlySet<ChannelKind> = new Set(['releases']);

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
 * The channel ID for a project's channel kind. An env var (`DISCORD_CHANNEL_<KEY>_<KIND>`) always wins; otherwise the
 * channel is looked up by name in the project's venture server. Missing channels are created by ensureChannels, not
 * here. Throws a DiscordError when Discord refuses the lookup.
 */
export const findChannel = async (env: Env, project: Project, kind: ChannelKind): Promise<string | undefined> => {
	const configured = env[channelEnvVar(project, kind)];
	if (configured) return configured;
	if (!project.venture) return undefined;
	return findGuildChannel(env, VENTURES[project.venture].guildId, channelName(project, kind));
};

/** The ideaSquared server's #all-<kind> channel, which gets a copy of every project's posts of that kind. */
export const findOverviewChannel = async (env: Env, kind: OverviewKind): Promise<string | undefined> =>
	env[overviewEnvVar(kind)] ?? findGuildChannel(env, VENTURES[OVERVIEW_VENTURE].guildId, overviewChannelName(kind));

/** A studio channel in the ideaSquared server, e.g. #needs-you. */
export const findStudioChannel = async (env: Env, name: StudioChannel): Promise<string | undefined> =>
	findGuildChannel(env, VENTURES[OVERVIEW_VENTURE].guildId, name);

/** #media-announcements in a venture's server. */
export const findMediaChannel = async (env: Env, venture: MediaVenture): Promise<string | undefined> =>
	findGuildChannel(env, VENTURES[venture].guildId, MEDIA_CHANNEL.name);

const findGuildChannel = async (env: Env, guildId: string, name: string): Promise<string | undefined> => {
	const token = env.DISCORD_BOT_TOKEN;
	if (!token) return undefined;
	const kv = (env as unknown as KVBindings).BOT_STATE;
	const cached = await kv?.get(cacheKey(guildId, name));
	if (cached) return cached;
	const channels = await discord<GuildChannel[]>(token, `/guilds/${guildId}/channels`);
	const channel = channels.find((c) => c.type === GUILD_TEXT && c.name === name);
	if (channel) await kv?.put(cacheKey(guildId, name), channel.id, { expirationTtl: CACHE_TTL_SECONDS });
	return channel?.id;
};

interface GuildRole {
	id: string;
	name: string;
}

const roleKey = (guildId: string) => `role:${guildId}:${TEAM_ROLE}`;

const fetchTeamRole = async (token: string, guildId: string): Promise<GuildRole | undefined> =>
	(await discord<GuildRole[]>(token, `/guilds/${guildId}/roles`)).find((r) => r.name.toLowerCase() === TEAM_ROLE.toLowerCase());

/**
 * The @Team role in a venture's server. Best effort: a missing role (the cron creates it, see ensureTeamRoles) or a
 * failed lookup is reported to #bot-logs and never stops the post.
 */
export const findTeamRole = async (env: Env, venture: string): Promise<string | undefined> => {
	const token = env.DISCORD_BOT_TOKEN;
	if (!token) return undefined;
	const { guildId, name: server } = VENTURES[venture];
	const kv = (env as unknown as KVBindings).BOT_STATE;
	try {
		const cached = await kv?.get(roleKey(guildId));
		if (cached) return cached;
		const role = await fetchTeamRole(token, guildId);
		if (role) await kv?.put(roleKey(guildId), role.id, { expirationTtl: CACHE_TTL_SECONDS });
		else await logToBotLogs(env, 'team-role-missing', `No @${TEAM_ROLE} role in the ${server} server yet, so a warning pinged nobody`);
		return role?.id;
	} catch (error) {
		const reason = error instanceof DiscordError ? `HTTP ${error.status}` : 'request failed';
		await logToBotLogs(env, 'team-role-lookup-failed', `Could not look up the @${TEAM_ROLE} role in the ${server} server: ${reason}`);
		return undefined;
	}
};

/**
 * Creates the @Team role in any venture server that lacks it, with no permissions of its own, and caches every role's
 * ID. Runs from the cron, so two warnings can never create it twice. Returns what could not be set up, for #bot-logs.
 */
export const ensureTeamRoles = async (env: Env): Promise<string[]> => {
	const token = env.DISCORD_BOT_TOKEN;
	if (!token) return [];
	const kv = (env as unknown as KVBindings).BOT_STATE;
	const problems: string[] = [];
	for (const { guildId, name: server } of Object.values(VENTURES)) {
		try {
			const role =
				(await fetchTeamRole(token, guildId)) ??
				(await discord<GuildRole>(token, `/guilds/${guildId}/roles`, 'POST', { name: TEAM_ROLE, permissions: '0' }));
			if (kv && (await kv.get(roleKey(guildId))) !== role.id) await kv.put(roleKey(guildId), role.id, { expirationTtl: CACHE_TTL_SECONDS });
		} catch (error) {
			const status = error instanceof DiscordError ? error.status : undefined;
			const reason = status === 403 ? 'the bot needs the Manage Roles permission' : status ? `HTTP ${status}` : 'request failed';
			problems.push(`@${TEAM_ROLE} role in the ${server} server: ${reason}`);
		}
	}
	return problems;
};

interface WantedChannel {
	name: string;
	category: string;
	/** Move the channel into its category if it is anywhere else. */
	keepInCategory: boolean;
}

/** Every channel the bot needs, per venture server: each project's four, #media-announcements, and the overview and studio channels in ideaSquared's. */
const wantedChannels = (env: Env): Map<string, WantedChannel[]> => {
	const wanted = new Map<string, WantedChannel[]>();
	const add = (venture: string, channel: WantedChannel) => {
		const list = wanted.get(venture) ?? [];
		list.push(channel);
		wanted.set(venture, list);
	};
	for (const project of Object.values(PROJECTS)) {
		if (!project.venture) continue;
		for (const kind of CHANNEL_KINDS) {
			if (env[channelEnvVar(project, kind)]) continue;
			add(project.venture, {
				name: channelName(project, kind),
				category: CHANNEL_CATEGORY[kind],
				keepInCategory: KEEP_IN_CATEGORY.has(kind),
			});
		}
	}
	for (const kind of OVERVIEW_KINDS) {
		if (!env[overviewEnvVar(kind)])
			add(OVERVIEW_VENTURE, { name: overviewChannelName(kind), category: OVERVIEW_CATEGORY, keepInCategory: false });
	}
	for (const [name, { category }] of Object.entries(STUDIO_CHANNELS))
		add(OVERVIEW_VENTURE, { name, category, keepInCategory: category === 'Management' });
	for (const venture of MEDIA_VENTURES) add(venture, { ...MEDIA_CHANNEL, keepInCategory: false });
	return wanted;
};

/**
 * Creates any missing channel in its category, copying the category's permissions, and caches every channel's ID.
 * Creates a missing Releases category from Info's permissions (and Management and Finance from Dev's), and moves -releases and management channels into theirs. Runs from the
 * cron, one run at a time, so two events can never create the same channel twice. Returns what could not be set up,
 * for #bot-logs.
 */
export const ensureChannels = async (env: Env): Promise<string[]> => {
	const token = env.DISCORD_BOT_TOKEN;
	if (!token) return [];
	const kv = (env as unknown as KVBindings).BOT_STATE;
	const problems: string[] = [];
	for (const [venture, wanted] of wantedChannels(env)) {
		const { guildId, name: server } = VENTURES[venture];
		try {
			const channels = await discord<GuildChannel[]>(token, `/guilds/${guildId}/channels`);
			const findCategory = (name: string) => channels.find((c) => c.type === GUILD_CATEGORY && c.name.toLowerCase() === name.toLowerCase());
			const categoryFor = async (name: string): Promise<GuildChannel | undefined> => {
				const found = findCategory(name);
				const templateName = CATEGORY_TEMPLATE[name];
				const template = templateName ? findCategory(templateName) : undefined;
				if (found || !template) return found;
				const created = await discord<GuildChannel>(token, `/guilds/${guildId}/channels`, 'POST', {
					name,
					type: GUILD_CATEGORY,
					permission_overwrites: template.permission_overwrites ?? [],
				});
				channels.push(created);
				return created;
			};
			for (const { name, category: categoryName, keepInCategory } of wanted) {
				let channel = channels.find((c) => c.type === GUILD_TEXT && c.name === name);
				if (channel && keepInCategory) {
					const category = await categoryFor(categoryName);
					if (category && channel.parent_id !== category.id) {
						await discord(token, `/channels/${channel.id}`, 'PATCH', { parent_id: category.id, lock_permissions: true });
						channel.parent_id = category.id;
					}
				}
				if (!channel) {
					const category = await categoryFor(categoryName);
					// Without its category the channel's permissions are unknown (a private channel could come out public).
					if (!category) {
						const template = CATEGORY_TEMPLATE[categoryName];
						problems.push(
							`#${name}: no ${categoryName} category${template ? ` (or ${template} category to make it from)` : ''} the bot can see in the ${server} server`,
						);
						continue;
					}
					channel = await discord<GuildChannel>(token, `/guilds/${guildId}/channels`, 'POST', {
						name,
						type: GUILD_TEXT,
						parent_id: category.id,
						permission_overwrites: category.permission_overwrites ?? [],
					});
					channels.push(channel);
				}
				const key = cacheKey(guildId, name);
				if (kv && (await kv.get(key)) !== channel.id) await kv.put(key, channel.id, { expirationTtl: CACHE_TTL_SECONDS });
			}
		} catch (error) {
			problems.push(`${server} server: ${error instanceof DiscordError ? `HTTP ${error.status}` : 'request failed'}`);
		}
	}
	return problems;
};
