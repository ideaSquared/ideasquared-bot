// Deploy reports from ideaSquared/shipper (POST /ship), turned into one clear embed per deploy.
import { Env, PROJECTS, Project, projectFor } from './config';

// Shared secret for the deploy reports of projects without their own.
export const SHIP_SECRET_ENV_VAR = 'SHIP_NOTIFY_SECRET';
export const shipSecretEnvVar = (project: Project): string => `${SHIP_SECRET_ENV_VAR}_${project.key}`;

// The secret a report for this project must be signed with: the project's own once it is set, and the shared one until then.
export const shipSecretFor = (env: Env, project: Project | undefined): string | undefined =>
	(project && env[shipSecretEnvVar(project)]) || env[SHIP_SECRET_ENV_VAR];

// The project a report says it is for. Read before the signature is checked, only to choose the secret to check it with.
export const claimedShipProject = (body: unknown): Project | undefined =>
	isObject(body) && isString(body.project) ? projectFor(body.project) : undefined;

// Whether a product belongs to a project other than this one. A product that no project lists is allowed anywhere.
export const isOtherProjectsProduct = (product: string, project: Project): boolean => {
	const name = product.toLowerCase();
	const owner = projectFor(name) ?? Object.values(PROJECTS).find((candidate) => candidate.products?.includes(name));
	return owner !== undefined && owner !== project;
};

export const SHIP_SIGNATURE_HEADER = 'X-Ship-Signature-256';

export type ShipOutcome = 'shipped' | 'rolled-back' | 'failed' | 'blocked';
export type ComponentStatus = 'deployed' | 'failed' | 'rolled-back' | 'skipped';

export interface ShipReport {
	version: 1;
	project: string;
	product: string;
	repository: string;
	environment: string;
	outcome: ShipOutcome;
	actor: string;
	at: string;
	sha: string;
	// The product's version, e.g. `v1.0.0-beta.3 + 5 commits`; missing when it has no published release.
	productVersion?: string;
	previousSha: string | null;
	compareUrl: string | null;
	runUrl: string;
	totalCommits: number;
	commits: { sha: string; message: string; author: string; url: string }[];
	components: { name: string; status: ComponentStatus; url?: string; detail?: string }[];
	failures: string[];
	// Set when `ship break-glass` deployed it from someone's machine.
	breakGlass?: { reason: string; approvedBy: string };
}

const OUTCOMES: readonly string[] = ['shipped', 'rolled-back', 'failed', 'blocked'];
const STATUSES: readonly string[] = ['deployed', 'failed', 'rolled-back', 'skipped'];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === 'string';
const isOptionalString = (v: unknown): boolean => v === undefined || isString(v);

// Checks the shape before anything is rendered; returns why it is invalid, or undefined.
export const invalidReason = (value: unknown): string | undefined => {
	if (!isObject(value)) return 'body is not an object';
	if (value.version !== 1) return 'unsupported version';
	const strings = ['project', 'product', 'repository', 'environment', 'actor', 'at', 'sha', 'runUrl'];
	const missing = strings.find((key) => !isString(value[key]) || value[key] === '');
	if (missing) return `${missing} must be a non-empty string`;
	if (!isString(value.outcome) || !OUTCOMES.includes(value.outcome)) return 'unknown outcome';
	if (Number.isNaN(Date.parse(value.at as string))) return 'at is not a date';
	if (!isOptionalString(value.productVersion)) return 'productVersion must be a string';
	if (value.previousSha !== null && !isString(value.previousSha)) return 'previousSha must be a string or null';
	if (value.compareUrl !== null && !isString(value.compareUrl)) return 'compareUrl must be a string or null';
	if (typeof value.totalCommits !== 'number') return 'totalCommits must be a number';
	const commitsOk =
		Array.isArray(value.commits) &&
		value.commits.every((c) => isObject(c) && isString(c.sha) && isString(c.message) && isString(c.author) && isString(c.url));
	if (!commitsOk) return 'commits are malformed';
	const componentsOk =
		Array.isArray(value.components) &&
		value.components.every(
			(c) =>
				isObject(c) &&
				isString(c.name) &&
				isString(c.status) &&
				STATUSES.includes(c.status) &&
				isOptionalString(c.url) &&
				isOptionalString(c.detail),
		);
	if (!componentsOk) return 'components are malformed';
	if (!Array.isArray(value.failures) || !value.failures.every(isString)) return 'failures are malformed';
	const note = value.breakGlass;
	if (note !== undefined && !(isObject(note) && isString(note.reason) && isString(note.approvedBy))) return 'breakGlass is malformed';
	return undefined;
};

const COLORS: Record<ShipOutcome, number> = {
	shipped: 0x2eb67d,
	'rolled-back': 0xecb22e,
	failed: 0xe01e5a,
	blocked: 0xe01e5a,
};

const titleOf = (r: ShipReport): string => {
	const name = r.productVersion ? `${r.product} ${r.productVersion}` : r.product;
	return {
		shipped: `🚀 ${name} shipped to ${r.environment}`,
		'rolled-back': `↩️ ${name} rolled back on ${r.environment}`,
		failed: `❌ ${name} failed to ship to ${r.environment}`,
		blocked: `⛔ ${name} blocked from ${r.environment}`,
	}[r.outcome];
};

const short = (sha: string): string => sha.slice(0, 7);
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const repoUrl = (r: ShipReport): string => `https://github.com/${r.repository}`;
const commitLink = (r: ShipReport, sha: string): string => `[\`${short(sha)}\`](${repoUrl(r)}/commit/${sha})`;

const rangeLine = (r: ShipReport): string => {
	if (r.previousSha === null) return `First ship to ${r.environment}: ${commitLink(r, r.sha)}`;
	if (r.previousSha === r.sha) return `Redeployed ${commitLink(r, r.sha)}`;
	const count = `${r.totalCommits} commit${r.totalCommits === 1 ? '' : 's'}`;
	const counted = r.compareUrl ? `[${count}](${r.compareUrl})` : count;
	return `${commitLink(r, r.previousSha)} → ${commitLink(r, r.sha)} · ${counted}`;
};

const commitLines = (r: ShipReport): string[] => {
	const lines = r.commits.map((c) => `• [\`${short(c.sha)}\`](${c.url}) ${clip(c.message, 90)} · ${c.author}`);
	const more = r.totalCommits - r.commits.length;
	return more > 0 ? [...lines, `…and ${more} more`] : lines;
};

// Room under Discord's limits: 6000 characters of text per embed, so cap what the fields can take.
const EMBED_TEXT_LIMIT = 5900;
// A report with more components than this is grouped here, and gets a deployables board (see board.ts).
export const MAX_COMPONENT_FIELDS = 10;
const MAX_FIELD_VALUE = 300;
// Discord's own limit. A grouped report has at most four fields, so each can use all of it.
const MAX_GROUP_VALUE = 1024;

const STATUS_LABEL: Record<ComponentStatus, string> = {
	deployed: '✅ Deployed',
	'rolled-back': '↩️ Rolled back',
	failed: '❌ Failed',
	skipped: '⏭️ Skipped',
};

const componentFields = (r: ShipReport) =>
	r.components.map((c) => ({
		name: clip(c.name, 256),
		value: clip([STATUS_LABEL[c.status], c.url, c.detail].filter(Boolean).join('\n'), MAX_FIELD_VALUE),
		inline: r.components.length > 1,
	}));

// Joins as many items as fit in `max` characters and says how many were left out.
export const joinWithin = (items: string[], separator: string, max: number): string => {
	const all = items.join(separator);
	if (all.length <= max) return all;
	const firstOf = (count: number) => [...items.slice(0, count), `…and ${items.length - count} more`].join(separator);
	return firstOf(items.findIndex((_, i) => firstOf(i + 1).length > max));
};

const groupValue = (group: ShipReport['components']): string => {
	const [{ detail }] = group;
	if (group.some((c) => c.url || c.detail !== detail)) {
		const lines = group.map((c) => clip([c.name, c.url, c.detail].filter(Boolean).join(' · '), MAX_FIELD_VALUE));
		return joinWithin(lines, '\n', MAX_GROUP_VALUE);
	}
	const heading = detail ? `${clip(detail, MAX_FIELD_VALUE)}\n` : '';
	const names = group.map((c) => clip(c.name, 256));
	return heading + joinWithin(names, ', ', MAX_GROUP_VALUE - heading.length);
};

// What needs attention comes first.
const GROUP_ORDER: readonly ComponentStatus[] = ['failed', 'rolled-back', 'deployed', 'skipped'];

// One field per status, for reports with too many components to give each its own.
const groupedFields = (r: ShipReport) =>
	GROUP_ORDER.map((status) => ({ status, group: r.components.filter((c) => c.status === status) }))
		.filter(({ group }) => group.length > 0)
		.map(({ status, group }) => ({ name: `${STATUS_LABEL[status]} (${group.length})`, value: groupValue(group), inline: false }));

// Automatic deploys are credited to "GitHub Actions", which is not a login: a profile URL built from it is
// invalid and Discord rejects the whole message.
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const authorOf = (actor: string) =>
	GITHUB_LOGIN.test(actor)
		? { name: actor, url: `https://github.com/${actor}`, icon_url: `https://github.com/${actor}.png` }
		: { name: actor, icon_url: 'https://github.com/github-actions.png' };

export const createShipEmbed = (r: ShipReport, project: Project) => {
	const unix = Math.floor(Date.parse(r.at) / 1000);
	const intro = r.outcome === 'blocked' ? 'Tried by' : 'Shipped by';
	const description = [
		`${intro} **${r.actor}** · <t:${unix}:f> (<t:${unix}:R>)`,
		...(r.breakGlass ? [`🧨 Without GitHub Actions, approved by **${r.breakGlass.approvedBy}**: ${clip(r.breakGlass.reason, 300)}`] : []),
		r.outcome === 'blocked' ? `Commit ${commitLink(r, r.sha)}` : rangeLine(r),
		...(r.outcome === 'blocked' ? ['', '**Blocked because:**', ...r.failures.map((f) => `• ${clip(f, 200)}`)] : []),
		...(r.outcome !== 'blocked' && r.failures.length > 0 ? ['', ...r.failures.map((f) => `• ${clip(f, 200)}`)] : []),
		...(r.commits.length > 0 ? ['', ...commitLines(r)] : []),
		'',
		// A break-glass deploy has no Actions run; its link is the commit.
		`[View the ${r.breakGlass ? 'commit' : 'run'}](${r.runUrl})`,
	].join('\n');

	const title = clip(r.breakGlass ? `🧨 ${titleOf(r)} (break glass)` : titleOf(r), 256);
	const footer = clip(`${project.name} · ${r.repository}`, 2048);
	const fields = r.components.length > MAX_COMPONENT_FIELDS ? groupedFields(r) : componentFields(r);
	// Discord rejects an embed whose text adds up to more than 6000 characters; the description gets what is left.
	const used = title.length + r.actor.length + footer.length + fields.reduce((n, f) => n + f.name.length + f.value.length, 0);
	const descriptionBudget = Math.min(4096, EMBED_TEXT_LIMIT - used);

	return {
		embeds: [
			{
				title,
				url: r.runUrl,
				color: COLORS[r.outcome],
				author: authorOf(r.actor),
				description: clip(description, descriptionBudget),
				fields,
				timestamp: r.at,
				footer: { text: footer },
			},
		],
	};
};
