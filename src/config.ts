// Project + channel routing. Adding a project = one entry in PROJECTS plus its webhook secret.
//
// Each project belongs to a venture (a Discord server, see VENTURES) and finds its channels there by name:
// #<key>-github, -releases, -deployments and -alerts, e.g. #muck-in-github. The cron creates any that are
// missing within 5 minutes (see channels.ts).
//
// Env vars (naming is the same for every project):
//   DISCORD_BOT_TOKEN                      secret, shared (the bot's identity)
//   DISCORD_CHANNEL_<PROJECT>_<KIND>       channel ID, e.g. DISCORD_CHANNEL_ADS_GITHUB; overrides the lookup by name
//   DISCORD_CHANNEL_BOT_LOGS               channel ID for bot errors / unrouted events
//   GITHUB_WEBHOOK_SECRET_<PROJECT>        secret, scoped to the project (e.g. GITHUB_WEBHOOK_SECRET_ADS)
//
// GitHub webhook URL per project: https://<worker>/<path>   e.g. /ads

// github: PRs, issues and pings (private) · releases: published releases (public)
// deployments: deploy reports and results (private) · alerts: operational alerts (private)
export type ChannelKind = 'github' | 'releases' | 'deployments' | 'alerts';
export const CHANNEL_KINDS: ChannelKind[] = ['github', 'releases', 'deployments', 'alerts'];

// The parent company's server gets a copy of every project's releases, deploys and alerts, in #all-<kind>.
export const OVERVIEW_VENTURE = 'ideasquared';
export type OverviewKind = 'releases' | 'deployments' | 'alerts';
export const OVERVIEW_KINDS: OverviewKind[] = ['releases', 'deployments', 'alerts'];
export const overviewChannelName = (kind: OverviewKind): string => `all-${kind}`;
// Optional: pins an overview channel by ID instead of finding it by name
export const overviewEnvVar = (kind: OverviewKind): string => `DISCORD_CHANNEL_ALL_${kind.toUpperCase()}`;

// Channels for running the studio, in the ideaSquared server, each with the private category it is kept in.
// needs-you: problems and decisions · to-review: work waiting for a review · weekly-digest, security-ops, social-ops,
// task-reports: results of scheduled tasks (all of these take reports, see reports.ts)
// fin-ops-announcements: money posts by the bot · fin-ops-chat: for people
export type StudioChannel =
	'needs-you' | 'to-review' | 'weekly-digest' | 'security-ops' | 'social-ops' | 'task-reports' | 'fin-ops-announcements' | 'fin-ops-chat';
export const STUDIO_CHANNELS: Record<StudioChannel, { category: 'Management' | 'Finance' }> = {
	'needs-you': { category: 'Management' },
	'to-review': { category: 'Management' },
	'weekly-digest': { category: 'Management' },
	'security-ops': { category: 'Management' },
	'social-ops': { category: 'Management' },
	'task-reports': { category: 'Management' },
	'fin-ops-announcements': { category: 'Finance' },
	'fin-ops-chat': { category: 'Finance' },
};
// Optional: the folder the bookkeeping reminder links to. Set as a secret, because this repository is public.
export const FIN_OPS_INBOX_URL_ENV_VAR = 'FIN_OPS_INBOX_URL';

// Until a project's deployments or alerts channel exists, what would go there is posted to its github channel.
export const CHANNEL_FALLBACK: Partial<Record<ChannelKind, ChannelKind>> = {
	deployments: 'github',
	alerts: 'github',
};

export interface Project {
	/** Env var key segment, e.g. "ADS" */
	key: string;
	/** Display name used in messages */
	name: string;
	/** GitHub repository ("owner/name") that an alert's runbook path is linked into */
	repo?: string;
	/** Products it deploys whose name is not the project's own; no other project may report them (see ship.ts) */
	products?: readonly string[];
	/** Key of VENTURES: the Discord server whose channels this project posts to, found by name */
	venture?: string;
}

export interface Venture {
	/** Display name used in messages */
	name: string;
	/** Discord server (guild) ID. The bot must be in the server, created from the venture template. */
	guildId: string;
}

// One Discord server per venture; a venture can have several projects (Wellyboot Games has one per game).
// ideaSquared is the parent company: its server gets the #all-* overview of every venture (see OVERVIEW_VENTURE),
// keeps the shared channels configured by ID (#bot-logs, #ship-status, #github-status, domain alerts), and holds
// the projects that have no venture server of their own.
export const VENTURES: Record<string, Venture> = {
	ideasquared: { name: 'ideaSquared', guildId: '1066068524109414473' },
	adoptdontshop: { name: 'AdoptDontShop', guildId: '1579227789201121361' },
	pairflix: { name: 'Pairflix', guildId: '1579244057085874366' },
	creatrgrid: { name: 'CreatrGrid', guildId: '1579228636274499697' },
	wellyboot: { name: 'Wellyboot Games', guildId: '1579228949731479734' },
};

// The role a warning pings, in every venture's server. The cron creates it if it is missing; people are added by hand.
export const TEAM_ROLE = 'Team';

// Ventures whose published social posts are copied to #media-announcements in their server (see media.ts). It is a
// separate channel so the copies never crowd an announcements channel, and it is as public as the server's Info category.
export const MEDIA_VENTURES = ['ideasquared', 'adoptdontshop', 'creatrgrid', 'wellyboot'] as const;
export type MediaVenture = (typeof MEDIA_VENTURES)[number];
export const MEDIA_CHANNEL = { name: 'media-announcements', category: 'Info' } as const;

export const PROJECTS: Record<string, Project> = {
	ads: { key: 'ADS', name: 'AdoptDontShop', repo: 'ideaSquared/adopt-dont-shop', venture: 'adoptdontshop' },
	pairflix: { key: 'PAIRFLIX', name: 'Pairflix', venture: 'pairflix' },
	creatrgrid: { key: 'CREATRGRID', name: 'CreatrGrid', venture: 'creatrgrid' },
	ideasquared: {
		key: 'IDEASQUARED',
		name: 'ideaSquared',
		venture: 'ideasquared',
		products: ['agent-idea', 'ideasquared-bot', 'ideasquared-website', 'social-publisher'],
	},
	'muck-in': { key: 'MUCK_IN', name: 'Muck In', venture: 'wellyboot' },
	'the-black-tower': { key: 'THE_BLACK_TOWER', name: 'The Black Tower', venture: 'wellyboot' },
	gatehouse: { key: 'GATEHOUSE', name: 'Project Gatehouse', venture: 'wellyboot' },
};

// Own keys only, so a name like `constructor` finds nothing.
export const projectFor = (name: string): Project | undefined => {
	const key = name.toLowerCase();
	return Object.prototype.hasOwnProperty.call(PROJECTS, key) ? PROJECTS[key] : undefined;
};

// The sections of the live deploy board (see board.ts), in the order shown. `products` are the names shipper reports.
// A product that is in none of them is shown under BOARD_OTHER, so it is never missing: add it here,
// and to its project's `products` when it has another name.
export const BOARD_SECTIONS: readonly { title: string; products: readonly string[] }[] = [
	{ title: 'Products', products: ['ads', 'creatrgrid'] },
	{ title: 'Tools', products: ['agent-idea', 'ideasquared-bot'] },
	{ title: 'ideaSquared', products: ['ideasquared-website', 'social-publisher'] },
];
export const BOARD_OTHER = 'Other';
// Shut down or finished, so left off the board. Their past reports stay in its storage.
export const BOARD_RETIRED: readonly string[] = ['gaminginit', 'gaminginit-bot'];

export type GitHubEventType =
	'push' | 'pull_request' | 'issues' | 'discussion' | 'star' | 'fork' | 'release' | 'deployment_status' | 'check_run';

// Which channels each event goes to. Only releases are public; everything else stays private.
export const EVENT_ROUTES: Record<GitHubEventType, ChannelKind[]> = {
	push: ['github'],
	pull_request: ['github'],
	issues: ['github'],
	discussion: ['github'],
	star: ['github'],
	fork: ['github'],
	release: ['releases', 'github'],
	deployment_status: ['deployments'],
	check_run: ['deployments'],
};

// GitHub events also copied to an overview channel (see OVERVIEW_VENTURE)
export const OVERVIEW_ROUTES: Partial<Record<GitHubEventType, OverviewKind>> = {
	release: 'releases',
	deployment_status: 'deployments',
	check_run: 'deployments',
};

// Configure which events you want to receive notifications for
export const ENABLED_EVENTS: Record<GitHubEventType, boolean> = {
	push: false, // Git pushes
	pull_request: true, // Pull request events
	issues: true, // Issue events
	discussion: false, // GitHub Discussions
	star: false, // Repository stars
	fork: false, // Repository forks
	release: true, // New releases
	deployment_status: true, // GitHub Deployments finishing (e.g. Actions deploy job with an environment)
	check_run: true, // Cloudflare Workers Builds finishing (other check runs are ignored)
};

// GitHub App that reports Cloudflare Workers Builds as check runs
export const CLOUDFLARE_BUILDS_APP_SLUG = 'cloudflare-workers-and-pages';

export interface Env {
	DISCORD_BOT_TOKEN?: string;
	[key: string]: string | undefined;
}

export const channelEnvVar = (project: Project, kind: ChannelKind): string => `DISCORD_CHANNEL_${project.key}_${kind.toUpperCase()}`;

// A venture project's channel name, e.g. muck-in-github for key MUCK_IN
export const channelName = (project: Project, kind: ChannelKind): string => `${project.key.toLowerCase().replace(/_/g, '-')}-${kind}`;

export const secretEnvVar = (project: Project): string => `GITHUB_WEBHOOK_SECRET_${project.key}`;

export const BOT_LOGS_ENV_VAR = 'DISCORD_CHANNEL_BOT_LOGS';

// Channel holding the live deploy board, one message the bot edits after every shipper report
export const SHIP_STATUS_ENV_VAR = 'DISCORD_CHANNEL_SHIP_STATUS';

// Domain watcher (cron): alerts on RDAP / aftermarket listing changes for this domain
export const WATCHED_DOMAIN = 'ideasquared.com';
export const DOMAIN_ALERTS_ENV_VAR = 'DISCORD_CHANNEL_DOMAIN_ALERTS';

// GitHub status watcher (cron): new githubstatus.com incident updates go to this channel
export const GITHUB_STATUS_ENV_VAR = 'DISCORD_CHANNEL_GITHUB_STATUS';
export const DOMAIN_CRON = '*/30 * * * *';
export const GITHUB_STATUS_CRON = '*/5 * * * *';
// The same cron also creates any missing channel, and posts the monthly bookkeeping reminder
export const CHANNEL_SETUP_CRON = GITHUB_STATUS_CRON;
export const FIN_OPS_CRON = GITHUB_STATUS_CRON;
