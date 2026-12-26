// Who a post notifies. Information pings nobody, a warning pings the venture's team role, and only a critical alert
// pings @everyone.
export type Level = 'info' | 'warning' | 'critical';

// Discord ignores a mention in content unless allowed_mentions permits it, so both are set together. Without a team
// role (none in the server yet, or Discord refused the lookup) a warning is posted without a ping.
export const pingFor = (level: Level, teamRoleId?: string) => {
	if (level === 'critical') return { content: '@everyone', allowed_mentions: { parse: ['everyone'] } };
	if (level === 'warning' && teamRoleId) {
		return { content: `<@&${teamRoleId}>`, allowed_mentions: { parse: [], roles: [teamRoleId] } };
	}
	return { allowed_mentions: { parse: [] } };
};
