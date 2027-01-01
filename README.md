# ideaSquared Bot

Cloudflare Worker that receives GitHub webhooks and posts them to Discord **as the bot** (no per-channel Discord webhooks).

## Routing

One GitHub webhook per project, pointing at `https://<worker>/<project>`:

| Path               | Project                                                     |
| ------------------ | ----------------------------------------------------------- |
| `/ads`             | AdoptDontShop                                               |
| `/pairflix`        | Pairflix                                                    |
| `/creatrgrid`      | CreatrGrid                                                  |
| `/ideasquared`     | ideaSquared                                                 |
| `/muck-in`         | Muck In, a Wellyboot Games game (see [Ventures](#ventures)) |
| `/the-black-tower` | The Black Tower, a Wellyboot Games game                     |
| `/gatehouse`       | Project Gatehouse, a Wellyboot Games game                   |

Events → channels (see `src/config.ts`):

| Event                                                               | Channels                                           |
| ------------------------------------------------------------------- | -------------------------------------------------- |
| `pull_request`, `issues` (and push/discussion/star/fork if enabled) | `<project>-github` (private)                       |
| `release` (published)                                               | `<project>-releases` (public) + `<project>-github` |
| `deployment_status` (success / failure / error)                     | `<project>-deployments` (private)                  |
| `check_run` (completed, Cloudflare Workers Builds only)             | `<project>-deployments`                            |
| shipper deploy reports (`POST /ship`)                               | `<project>-deployments`                            |
| alerts (`/alert`, Alertmanager, GlitchTip)                          | `<project>-alerts` (private)                       |

An alpha release (`v1.0.0-alpha.2`) does not go to the public `<project>-releases`: one is cut on every staging deploy. It
still goes to `<project>-github` and to `#all-releases` (see [ideaSquared overview](#ideasquared-overview)).

Until a project's `-deployments` or `-alerts` channel exists, what would go there is posted to `<project>-github`,
and `#bot-logs` notes it; the cron creates the channel within 5 minutes.

## ideaSquared overview

ideaSquared is the parent company, so its server gets a copy of the important posts from every project, in every
venture, each naming its project:

| Channel            | Gets                                                                                                  |
| ------------------ | ----------------------------------------------------------------------------------------------------- |
| `#all-releases`    | published releases                                                                                    |
| `#all-deployments` | deploy results (shipper reports, deployment statuses, Workers Builds)                                 |
| `#all-alerts`      | alerts (`/alert`, Alertmanager, GlitchTip), without a ping: the project's own channel pings if needed |

PRs and issues are not copied. The channels are found by name in the ideaSquared server (or pinned with
`DISCORD_CHANNEL_ALL_RELEASES`, `_DEPLOYMENTS`, `_ALERTS`), and the cron creates missing ones in its **Dev** category. A failed or missing copy is reported to `#bot-logs` and never fails the request.

## Reports from scheduled tasks

ideaSquared's scheduled tasks post a short report to `POST /report`. The channels are in the ideaSquared server, in a
private **Management** category (Finance for fin-ops). The cron creates what is missing, starting the category with the
**Dev** category's permissions, and moves a management channel back into it if it is anywhere else:

| Channel                  | Gets                                                            |
| ------------------------ | --------------------------------------------------------------- |
| `#needs-you`             | problems and decisions waiting on the owner                     |
| `#to-review`             | pull requests and drafts that are ready for the owner to review |
| `#weekly-digest`         | the weekly digest                                               |
| `#security-ops`          | how many security findings there are, never what they are       |
| `#social-ops`            | social planning and drafts                                      |
| `#task-reports`          | routine results                                                 |
| `#fin-ops-announcements` | the monthly bookkeeping result                                  |

An `ok` report pings nobody. An `attention` or `failed` report pings `@Team` in the ideaSquared server. A report never pings
`@everyone` (see [Who gets pinged](#who-gets-pinged)).

```json
{
	"channel": "task-reports",
	"task": "Dependency sweep",
	"status": "ok",
	"summary": "3 PRs ready to merge",
	"lines": ["optional, at most 10, each at most 300 characters"],
	"link": "optional, https only"
}
```

- `status` is `ok`, `attention` or `failed`. `task` is at most 100 characters and `summary` at most 300.
- Requests carry `Authorization: Bearer <TASK_REPORT_SECRET>`. The scheduled tasks' environment adds that header, so no
  task sees the secret. It can only post reports to these channels.
- Never put a security finding's details, personal data or a secret in a report: say how many there are and link to it.
- Responses: `200 {"ok": true}`; `400` invalid body (names the fields); `401` missing or wrong token; `502` Discord
  failed; `503` the secret is not configured or the channel does not exist yet. Failures are reported to `#bot-logs`.

## Copies of social posts

When a social post goes live, the publishing tool sends it to `POST /media`. The bot posts one embed (text, links to the
post on each platform, image) to `#media-announcements` in the brand's Discord server, never with a ping. It is a separate
channel so that the copies do not crowd an announcements channel.

```json
{
	"id": "7f1c9a52-6f0e-4d0b-9a53-0f5a3a1c2b4d",
	"brand": "creatrgrid",
	"text": "at most 2000 characters",
	"links": [{ "platform": "instagram", "url": "https://www.instagram.com/p/abc/" }],
	"imageUrl": "optional, https only"
}
```

- `brand` is a key of `MEDIA_VENTURES` in `src/config.ts`: `ideasquared`, `adoptdontshop`, `creatrgrid` or `wellyboot`.
- `links` has 1 to 6 entries; `platform` is `instagram`, `facebook`, `linkedin`, `tiktok`, `youtube` or `x`. Send a post
  only once it is public: the channel can be read by everyone who can read the server's **Info** category.
- Requests carry `Authorization: Bearer <MEDIA_ANNOUNCE_SECRET>`.
- `id` is the sender's UUID for the post. The same `id` is posted once (kept in `BOT_STATE` for 7 days), so retrying is safe.
- The cron creates the channel in the **Info** category with that category's permissions. In a server without an Info
  category it creates nothing and `#bot-logs` says so: create `#media-announcements` by hand there, and the bot finds it
  by name. An existing channel is never moved and its permissions are never changed.
- Responses: `200 {"ok": true}` (with `"duplicate": true` if it was posted before); `400` invalid body (names the
  fields); `401` missing or wrong token; `502` Discord failed; `503` the secret is not configured or the channel does not
  exist yet. Failures are reported to `#bot-logs`.

## Fin-ops

The ideaSquared server has two money channels, in a **Finance** category:

| Channel                  | Gets                                |
| ------------------------ | ----------------------------------- |
| `#fin-ops-announcements` | posts by the bot, pinging `@Team`   |
| `#fin-ops-chat`          | conversation; the bot posts nothing |

The cron creates the category and both channels if they are missing. The category starts with the **Dev** category's
permissions, so anyone who can see Dev can see it: tighten it in Discord before adding people who should not.

On the 1st of each month at 18:40 UK time the bot posts a bookkeeping reminder for the month before. A failed post is
reported to `#bot-logs` and retried every 5 minutes until the day ends. The month is saved in `BOT_STATE` under
`fin-ops-reminder` before the post, so a failed save cannot ping the team again and again; if the post fails, it is
removed so the next run retries. To make the reminder link to the folder the files go in, set it as a secret (this
repository is public): `pnpm exec wrangler secret put FIN_OPS_INBOX_URL`.

## Ventures

ideaSquared is the parent company. Each venture under it has its own Discord server, made from the venture server
template, holding the channels of its projects:

| Server          | Projects                                                          |
| --------------- | ----------------------------------------------------------------- |
| AdoptDontShop   | AdoptDontShop (`ads`)                                             |
| Pairflix        | Pairflix                                                          |
| CreatrGrid      | CreatrGrid                                                        |
| Wellyboot Games | one project per game: Muck In, The Black Tower, Project Gatehouse |
| ideaSquared     | ideaSquared (no venture server of its own yet)                    |

The ideaSquared server gives the overview of every venture (see [ideaSquared overview](#ideasquared-overview)) and keeps
the shared channels (`#bot-logs`, `#ship-status`, `#github-status`, domain alerts), configured by ID.

Every project names its venture (`venture` in `PROJECTS`, server ID in `VENTURES`, both in `src/config.ts`), so it
needs no channel IDs. The bot finds `#<key>-github`, `-releases`, `-deployments` and `-alerts` (e.g. `#ads-github`,
`#muck-in-alerts`; underscores in the key become hyphens) by name in the venture's server. Every 5 minutes the cron
creates any that are missing, with no webhook or ping needed: `-releases` in the **Releases** category and the rest in
the **Dev** category, copying the category's permissions. The template has no Releases category, so the bot makes one
with the **Info** category's permissions, and moves every `-releases` channel into it (syncing its permissions). It also recreates a deleted channel and keeps the IDs cached in
`BOT_STATE`. Without the category the channel is not created, and `#bot-logs` says what is missing. A
`DISCORD_CHANNEL_<KEY>_<KIND>` env var, if set, still wins over the lookup.

The bot needs **View Channel**, **Manage Channels** and **Manage Roles** in the venture server, plus the permissions below for posting.

New venture:

1. Create the server from the template link, invite the bot, give it the `Bots` role.
2. Add the server ID to `VENTURES` and the project to `PROJECTS` with `venture` set.
3. Deploy. Within 5 minutes the project's channels exist.
4. If the repo should post PRs, issues and releases: `wrangler secret put GITHUB_WEBHOOK_SECRET_<KEY>`, then add the
   GitHub webhook pointing at `/<key>`.

New project in an existing venture: steps 2 to 4.

Deployments: subscribe the webhook to **Deployment statuses** if the repo deploys via a GitHub Actions job with an `environment`, or **Check runs** if it deploys via Cloudflare Workers Builds.

Failures and misconfiguration are reported to `#bot-logs`. The same report is posted at most once every 10 minutes
(the `LogThrottle` Durable Object, `LOG_THROTTLE` binding); the next one says how many were held back. A send that
Discord rate-limits is retried for up to 8 seconds.

## Deploy reports from shipper

Repos that deploy with [ideaSquared/shipper](https://github.com/ideaSquared/shipper) send a signed report to
`POST /ship` after every deploy, and when a deploy is blocked. The bot posts one embed to `<project>-deployments`:

- the product, its version and the outcome in the title (shipped, rolled back, failed, blocked), linking to the Actions run;
  shipper reads the version from the repo's GitHub Releases, e.g. `v1.0.0-beta.3`, or `v1.0.0-beta.3 + 5 commits`
  for a commit past that release. Without a release the title has no version;
- who shipped it and when (shown in each reader's own time zone);
- the commit that was live before and the one now live, with a compare link and the newest ten commits;
- each component's result, including why a rollback happened. A report with more than ten components groups them by
  status instead, failures and rollbacks first: each group shows its count and names its components, and a detail they all
  share appears once. A group too long for Discord ends with how many were left out.

The report's `project` must be a key of `PROJECTS`. Requests are checked with `X-Ship-Signature-256` (HMAC-SHA256
of the body, like GitHub's webhook signature) using the project's secret, `SHIP_NOTIFY_SECRET_<PROJECT>` (for example
`SHIP_NOTIFY_SECRET_CREATRGRID`). A project without its own uses the shared `SHIP_NOTIFY_SECRET`; once its own is set, the
shared one no longer works for it. Shipper always reads a GitHub Actions secret called `SHIP_NOTIFY_SECRET`: the shared value
is the org-level one, and a repo-level secret of that name overrides it for a project with its own. Change the bot and the
repo (or every repo of the project) together.

A product can only be reported by its own project: one named after a project (`ads`) belongs to it, and the others are listed
in `products` in `PROJECTS`. A product nobody lists is accepted from any project.

Once a repo deploys with shipper, untick **Deployment statuses** on its webhook, or both messages are posted.

### Live deploy board

Every report also updates one message in `#ship-status` (`DISCORD_CHANNEL_SHIP_STATUS`): each product and
environment, the version (when it has one) and commit live there, who shipped it and when. A failed, rolled-back or blocked attempt shows as an
extra line under the environment.

The board is split into **Products**, **Tools** and **ideaSquared** (`BOARD_SECTIONS` in `src/config.ts`). A product
listed in none of them appears under **Other** until it is added there. One that has been shut down or finished goes in
`BOARD_RETIRED`, which leaves it off the board.

- 🟢 shipped · 🟡 rolled back (the previous commit is shown as live) · 🔴 failed · ⛔ blocked (what was live stays live)
- The board has one writer, the `ShipBoard` Durable Object (`SHIP_BOARD` binding). Reports that arrive together are
  applied one after another, Discord calls included, so none is lost and each board message is posted only once.
  Its state and message ids live in that object's storage; if the message is deleted, the next report posts a new one.
- A board failure is logged to `#bot-logs` and never fails the report.

The board only knows what shipper has reported since it started, so a product appears after its first ship.

A product whose report has more than ten components (today `ads`, one per container image) also gets its own message in
`#ship-status` for each environment, "🚢 ads deployables · staging", with a line per deployable: the commit it is running
and when that shipped. Commits fill in as images deploy; until then a line says "no change seen yet". The commit is where
the image last changed: an unchanged image at an older commit is identical to one built from the newest. A rolled-back
(🟡) or failed (🔴) image keeps its last known commit. The mark stays until that image deploys, or until a deploy ships
with the image unchanged: it is then healthy and running that deploy's version. The board only sees deploy reports. `ads`'
own `rollback.yml` sends one too, naming the commit rolled back to, so a rollback that succeeds shows that commit as
shipped (🟢).

## Break-glass approvals

`ship break-glass` deploys from someone's machine while GitHub Actions is down
(see [shipper](https://github.com/ideaSquared/shipper#breaking-glass)). It asks here first:

1. `POST /break-glass` posts who wants to deploy what, why, and which rules it skips to `<project>-deployments`, with
   **Approve** and **Deny** buttons.
2. A **server administrator** presses one within 15 minutes. The first answer stands; anyone else gets a private refusal.
3. `ship` polls `POST /break-glass/status`, deploys if it was approved, and sends the result to
   `POST /break-glass/<id>/report`. That is posted like any deploy report, marked 🧨, and updates the board.

`ship`'s calls are signed like deploy reports (`X-Ship-Signature-256`), with their own secret because people hold it on
their machines. Button presses arrive at `POST /discord/interactions` and are checked with the app's public key, which the
bot reads from Discord. Each request lives in its own `BreakGlass` Durable Object and is wiped a day after it expires.

Setup, once, after the bot is deployed:

1. `openssl rand -hex 32`, then `pnpm exec wrangler secret put SHIP_BREAK_GLASS_SECRET` and paste it. Whoever may break
   glass sets the same value as `SHIP_BREAK_GLASS_SECRET` on their machine.
2. In the [Discord developer portal](https://discord.com/developers/applications), open the bot's app →
   **General Information**, set **Interactions Endpoint URL** to
   `https://ideasquared-bot.idea-squared.workers.dev/discord/interactions` and save. Discord checks it as you save.

## Who gets pinged

| Level       | Examples                                                                       | Pings       |
| ----------- | ------------------------------------------------------------------------------ | ----------- |
| Information | an `info` alert, a resolved alert, an `ok` report                              | nobody      |
| Warning     | a `warning` alert, an `attention` or `failed` report, the bookkeeping reminder | `@Team`     |
| Critical    | a `critical` alert                                                             | `@everyone` |

The team role is called `Team` in every venture's server (`TEAM_ROLE` in `src/config.ts`). The cron creates it if it is
missing, with no permissions of its own, which needs **Manage Roles**. Add people to it by hand. Until it exists, a warning
is still posted, without a ping, and `#bot-logs` says so.

## Alerts from products

Products send operational alerts to `POST /alert` instead of keeping their own Discord webhook. The bot posts each
alert to `<project>-alerts` (private) as an embed titled with 🚨 (critical, red), ⚠️ (warning, amber) or ℹ️ (info, blue), the details
as the description and the source and project in the footer. A critical alert mentions `@everyone` and a warning `@Team`.

```json
{
	"project": "creatrgrid",
	"severity": "critical",
	"title": "Sync queue is failing",
	"details": "optional, max 1500",
	"source": "optional, max 100, e.g. the service name"
}
```

- `project` must be a key of `PROJECTS`, `severity` is `critical`, `warning` or `info`, `title` is 1-200 characters; unknown keys are ignored.
- For an `@everyone` or role mention to ping, the bot needs **Mention @everyone, @here, and All Roles** in each
  `<project>-alerts` channel (as well as View Channel, Send Messages and Embed Links). Without it Discord still
  posts the alert, and `/alert` still answers 200, but nobody is notified.
- Requests are checked with `X-Alert-Signature-256: sha256=<hex>` (HMAC-SHA256 of the raw body, like `/ship`) using the
  project's secret, `ALERT_SECRET_<PROJECT>` (for example `ALERT_SECRET_CREATRGRID`). A project without its own uses the
  shared `ALERT_SECRET`; once its own is set, the shared one no longer works for it. The sending Worker keeps its copy
  under the name `ALERT_SECRET`, so to give a project its own secret, change the value on the bot and on the sender together.
- Responses: `200 {"ok": true}`; `401` missing or bad signature; `400` invalid body or unknown project; `503`
  no secret is configured for the project; `502` Discord failed (also reported to `#bot-logs`, so the sender should retry).

### From Alertmanager

Alertmanager cannot sign a body, so it posts its standard webhook JSON to `POST /alert/alertmanager/<project>` with
`Authorization: Bearer <the project's alert secret>` (`http_config.authorization` with a `credentials_file` in `webhook_configs`).

- Firing: 🚨 with an `@everyone` mention when the group's `severity` label is `critical`; ℹ️ with no ping when it is `info`; ⚠️ with
  `@Team` otherwise.
  The title is `Firing: <alertname>`, followed by `(<env>)` when the group has an `env` label (for example
  `staging`); each alert's `summary`, `description` and `runbook` annotations make the description. A `runbook`
  that is a path such as `docs/runbooks/x.md` becomes a link into the project's repository (`repo` in
  `src/config.ts`, `main` branch).
- Resolved: posted as ✅ `Resolved: <alertname>` with no ping.
- Responses match `/alert`, with `401` for a missing or wrong token.

### GlitchTip alerts

Products that report errors to a self-hosted GlitchTip (Adopt Don't Shop does) post GlitchTip's alerts to
`POST /alert/glitchtip/<project>?secret=<GLITCHTIP_WEBHOOK_SECRET_<PROJECT>>`. The bot reads GlitchTip's **Generic
webhook** body (`text`, `attachments[]` with `title`, `title_link`, `color`, `fields`, as sent by GlitchTip 7's
`apps/alerts/webhooks.py`) and posts one embed per issue (at most 10) to `<project>-alerts`, **without** a ping: a new
error is not a page.

- The title keeps only the error type before the first `:` (`TypeError: ... alex@example.com` becomes `🐞 TypeError`;
  a title that does not start with an identifier becomes `🐞 Error`). The message, the culprit and the tags other than
  the GlitchTip project are dropped, because they can carry personal data.
- The embed links to the issue in GlitchTip (`title_link`, a staff URL) and shows the GlitchTip project name.
- GlitchTip cannot send headers, so the per-project secret is in the URL's query string, compared in constant time. The
  bot never logs it, but Cloudflare's invocation logs record request URLs, so the secret is scoped to GlitchTip and to
  one project: it can only post a ping-free GlitchTip embed to that project's channel. Rotate it if it leaks.
- Responses: `200 {"ok": true}`; `401` missing or wrong secret; `400` invalid body or unknown project; `503`
  `GLITCHTIP_WEBHOOK_SECRET_<PROJECT>` is not configured; `502` Discord failed (reported to `#bot-logs` by status).

Operator steps (Adopt Don't Shop, project key `ads`):

1. Generate a secret and set it on the Worker: `openssl rand -hex 32`, then
   `pnpm exec wrangler secret put GLITCHTIP_WEBHOOK_SECRET_ADS` and paste it.
2. In GlitchTip, open the project, then **Settings → Alerts → Create alert**. Choose the trigger (for example a new
   issue: 1 event in 1 minute).
3. Add a recipient of type **Generic webhook** (not Discord: that would post straight to a Discord webhook and bypass
   the bot) with the URL
   `https://ideasquared-bot.idea-squared.workers.dev/alert/glitchtip/ads?secret=<the secret>`. Use **Send test
   notification** to check it: a `🐞` embed appears in `ads-alerts`.
4. Repeat steps 2-3 for each GlitchTip project of the product; they share the product's secret.

GlitchTip runs on the product's Docker network and needs outbound HTTPS to the Worker (it has it). Keep
`GLITCHTIP_ALLOW_PRIVATE_IPS` off: the Worker is a public address.

## Configuration

Secrets (`wrangler secret put <NAME>`):

- `DISCORD_BOT_TOKEN` – shared bot token
- `FIN_OPS_INBOX_URL` – optional, the folder the bookkeeping reminder links to; see [Fin-ops](#fin-ops)
- `SHIP_NOTIFY_SECRET_<PROJECT>` – per-project secret for shipper's deploy reports (`POST /ship`)
- `SHIP_NOTIFY_SECRET` – shared secret for reports from projects without their own; remove it once they all have one
- `SHIP_BREAK_GLASS_SECRET` – shared secret for `ship break-glass` (`POST /break-glass`); see [Break-glass approvals](#break-glass-approvals)
- `ALERT_SECRET_<PROJECT>` – per-project secret for product alerts (`POST /alert` and `POST /alert/alertmanager/<project>`)
- `ALERT_SECRET` – shared secret for alerts from projects without their own; remove it once they all have one
- `TASK_REPORT_SECRET` – shared secret for scheduled task reports (`POST /report`)
- `MEDIA_ANNOUNCE_SECRET` – shared secret for copies of social posts (`POST /media`); set the same value on the sender
- `GLITCHTIP_WEBHOOK_SECRET_<PROJECT>` – per-project secret for GlitchTip alerts (`POST /alert/glitchtip/<project>`), set for `ADS`
- `GITHUB_WEBHOOK_SECRET_<PROJECT>` – per-project GitHub webhook secret (`ADS`, `PAIRFLIX`, `CREATRGRID`, `IDEASQUARED`, `MUCK_IN`, `THE_BLACK_TOWER`, `GATEHOUSE`); set the same value in that repo's webhook settings. Requests without a valid `X-Hub-Signature-256` are rejected.

Shared channel IDs (not secret; `wrangler.jsonc` `vars`). Project channels are found by name (see [Ventures](#ventures)); a
`DISCORD_CHANNEL_<PROJECT>_<KIND>` var (KIND `GITHUB`, `RELEASES`, `DEPLOYMENTS` or `ALERTS`) overrides that if ever needed.

| Variable                        | Channel ID            |
| ------------------------------- | --------------------- |
| `DISCORD_CHANNEL_SHIP_STATUS`   | `1570920375708287046` |
| `DISCORD_CHANNEL_BOT_LOGS`      | `1568708548605771797` |
| `DISCORD_CHANNEL_DOMAIN_ALERTS` | `1568741669954654338` |
| `DISCORD_CHANNEL_GITHUB_STATUS` | `1570181749642891386` |

The bot needs **View Channel** and **Send Messages** (plus **Embed Links**) on each channel it posts to, granted via category permissions.

## Domain watcher

A cron trigger (every 30 minutes) watches `ideasquared.com` (`WATCHED_DOMAIN` in `src/config.ts`) and posts an **IDEASQUARED DOMAIN ALERT** to the domain alerts channel whenever something changes:

- RDAP (Verisign): registration status, registrar, registration/expiry dates, nameservers. A 404 means the domain is unregistered → "Available for registration / Register immediately".
- `redemption period` / `pending delete` statuses are flagged as urgent (the domain is about to drop).
- Afternic listing (GoDaddy aftermarket): for-sale flag, buy-now price, minimum bid, seller. Fetched every 6 hours, not every run. Best effort: if the page can't be fetched twice in a row (12 hours), `#bot-logs` is warned once and the last known listing is kept.

The first run posts a baseline alert. The latest snapshot and a change history (last 500 entries) are kept in the `DOMAIN_WATCH` KV namespace under the `snapshot` and `history` keys:

```bash
pnpm exec wrangler kv key get --binding DOMAIN_WATCH history --remote
```

Setup:

- `DISCORD_CHANNEL_DOMAIN_ALERTS` – channel ID for alerts (`wrangler.jsonc` `vars`)
- `DOMAIN_WATCH` KV namespace – created automatically on `wrangler deploy` (or create it with `pnpm exec wrangler kv namespace create DOMAIN_WATCH` and add the `id` to `wrangler.jsonc`)

Test the cron locally with `pnpm exec wrangler dev --test-scheduled`, then `curl "http://localhost:8787/__scheduled?cron=*/30+*+*+*+*"`.

## GitHub status watcher

A second cron trigger (every 5 minutes) reads [githubstatus.com](https://www.githubstatus.com/api/v2/incidents.json)
and posts each new incident update to the GitHub status channel (`DISCORD_CHANNEL_GITHUB_STATUS`,
`1570181749642891386`): the incident, its status (🔍 investigating, 🧭 identified, 👀 monitoring, ✅ resolved),
impact, affected components and GitHub's message.

- The first run posts only incidents that are still open, so old ones are not replayed.
- The newest update posted for each incident is kept in the `BOT_STATE` KV namespace under `github-status`.
- If the status page can't be read, the error goes to `#bot-logs` and the next run tries again.

## Adding a project

Add an entry to `PROJECTS` in `src/config.ts`, set its env vars, and point the repo's webhook at `/<path>`.

## Deploying

Every push to `master` deploys the bot through [ideaSquared/shipper](https://github.com/ideaSquared/shipper) once the
type-check, tests and a wrangler dry run pass (`.github/workflows/ci.yml`, described by `ship.yaml`). After deploying,
shipper checks `GET /health` answers and rolls the Worker back to the previous version if it doesn't.

One-time setup: add `CLOUDFLARE_API_TOKEN` (Cloudflare's **Edit Cloudflare Workers** template) and
`CLOUDFLARE_ACCOUNT_ID` as repo secrets. To deploy `master` again without a new commit, run
`ship deploy ideasquared-bot` (install with `pnpm add -g github:ideaSquared/shipper`) or Actions → CI → Run workflow.

Secrets set with `wrangler secret put` stay in place across deploys.

## Development

Needs Node 24 (`.nvmrc`) and pnpm (`corepack enable`). Copy `.dev.vars.example` to `.dev.vars` and fill in the secrets for `pnpm dev`.

```bash
pnpm install
pnpm dev               # wrangler dev
pnpm test              # watch mode; CI runs pnpm test --run
pnpm typecheck
pnpm lint
pnpm format:check      # pnpm format fixes it
pnpm cf-typegen        # after changing wrangler.jsonc
```

Commits follow Conventional Commits (checked by commitlint in a husky `commit-msg` hook).
