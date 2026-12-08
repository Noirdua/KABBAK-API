# KABBAK — agent reference

KABBAK is a correspondence encyclopedia (tarot, kabbalah, astrology, alphabets, I Ching, etc.). This repo is the **API**. The browser app is a sibling checkout: `../KABBAK-GUI`. The native Android/iPhone shell is `../KABBAK-APP` (Capacitor wrapping that GUI).

Do not invent a bundler or framework. API is Express + SQLite JSON blobs. GUI is static HTML + IIFE scripts on `window.*`.

## Repos

| Repo | Role |
|---|---|
| `KABBAK-API` (this) | HTTP API, SQLite snapshot, DLC/plugin serving, admin, profiles |
| `KABBAK-GUI` | Static SPA (`index.html` + `app/*.js`), no build step |
| `KABBAK-APP` | Capacitor Android/iPhone shell; syncs GUI into `www/` |
| `KABBAK-DLC` | Operator-provided DLC catalog (plugins, packs). No default URL; live checkout is `imports/dlc/` |

Local run order:

1. API: `npm install && npm start` → `http://127.0.0.1:3100` (override bind with `HOST`)
2. GUI: `cd ../KABBAK-GUI && npm start` → `http://127.0.0.1:8080`
3. Browser: connection gate asks for API base URL + key
4. Native: API must bind `HOST=0.0.0.0`; in `../KABBAK-APP` run `npm install && npm run android`. On a phone the gate needs the computer's LAN URL, not `localhost`.

## API layout

```
src/server.js          listen, storage bootstrap
src/app.js             middleware order, route mount
src/config/            env, paths, access policy
src/middleware/        api-key, access levels, rate limit, errors
src/routes/            HTTP only
src/routes/domains/    thin slices over magick/reference blobs
src/services/          domain logic (tarot, dlc-catalog, profile, …)
  post-model.js        pure post/evidence normalizers (leaf; no service deps)
  post-share-service.js post share/preview page rendering + signed post tokens
  (profile-service.js is large; further post split — post-service.js, routes/posts.js — is a planned stage)
src/lib/               envelopes, pagination, http errors
source/                canonical data + runtime JS copied into the snapshot
imports/               DLC checkout, decks, texts, references
storage/               kabbak.db, assets, config, runtime copy of GUI tarot JS
```

Layering: **routes → services → data-loader (SQLite documents)**. Do not query SQLite ad hoc; documents are JSON blobs (`magickDataset`, `referenceData`, decks, texts).

### Middleware order (`src/app.js`)

Compression → request id → IP ban → observability → security headers → CORS → JSON body (runtime limit) → **health + public assets + `/auth/*` (own limiter)** → `requireApiKey` → rate limit → access level → protected routers.

Public without a key: `/api/v1/health*`, `/branding`, `/fonts`, `/fonts.css`, non-tarot `/assets/img`, `/assets/fonts`, and the inbound webhooks `/api/v1/webhooks/email/{resend,generic}` (signature/token verified, own rate limit). Shared glyph fonts live in `source/assets/fonts` (not the storage asset copy) so the GUI and bot can load them without a migrate. The optional `font-manager` DLC adds an admin Fonts section for operator-uploaded text fonts and sets the GUI's `--font-custom-*` stacks; it leaves this public catalog (and the bot's `/fonts` contract) unchanged. Trial account routes are core and pre-auth too: `GET /auth/providers`, `POST /auth/challenge|signup|verify|resend|login|forgot|reset`, and the email link `GET /auth/verify`. DLC plugins can add their own public routes via a manifest `server` entry (mounted at `/api/v1/plugins/<name>/server/…`) — e.g. the `demo-users` plugin serves `/demo-access`.

### Success envelope

```json
{ "data": <payload>, "meta": { "requestId", "version", "total?", "offset?", "limit?" } }
```

Use `response.apiSuccess(data)` or `response.apiPaginated(items, { offset, limit })`. Errors: `{ error, message, requestId, details? }`. GUI `TarotDataService.requestJson` unwraps `.data`.

### Auth

Keys: `x-api-key` or `Authorization: Bearer`. Query `apiKey` still works for `<img>`/`<audio>` tags; prefer headers. Precedence: managed `storage/config/api-clients.json` → env clients → `KABBAK_API_KEYS` → `KABBAK_API_KEY`. Managed clients can set `hidden: true` (kept out of Admin → Users) and `expiresAt` (ISO; expired keys stop authenticating) — used by the `demo-users` plugin. Auth fails closed: no keys/clients configured → protected routes 503 `auth_not_configured`; `KABBAK_AUTH_DISABLED=1` (legacy `KABBAK_NO_AUTH`) opens routes, dev only, ignored when `NODE_ENV=production`. Access levels (`basic` / `premium` / …) are hardcoded in `src/config/api-access.js`; admin “tiers” UI does not remap routes. Admin mutations need role `admin` or scope `api:admin`.

Trial accounts: `storage/config/accounts.json` stores a public `username`, a **private** email (never returned to clients), a scrypt password hash, and exactly one hidden managed client with `expiresAt`, so the trial key expires on its own. Signup needs a captcha first (`POST /auth/challenge` → arithmetic challenge, answer kept server-side), then emails a 6-digit code; the 30-day `premium` key is minted on `POST /auth/verify` and login reissues it while the trial is active. Login, resend, and verify accept the public username or the private email (the request body field is `username`; `identifier` is accepted as an alias); forgot password already uses the username-or-email identifier. The Demo Users plugin Settings holds optional `supportEmail`/`supportPhone`; the expired-trial login/verify error includes them, with `KABBAK_TRIAL_SUPPORT_EMAIL`/`KABBAK_TRIAL_SUPPORT_PHONE` as fallbacks. Forgot password is `POST /auth/forgot` (identifier = username or email; always reports `sent` to avoid enumeration) → `POST /auth/reset` with the 6-digit code and a new password (proving the email also verifies it). Reset **rotates** the trial key, so other devices holding the old key are signed out; the resetting device gets the new key back and reconnects. Email uses Resend or SMTP (`KABBAK_MAIL_TRANSPORT=auto|resend|smtp`; auto picks Resend when `KABBAK_RESEND_API_KEY` is set, else SMTP via `KABBAK_SMTP_URL` or `KABBAK_SMTP_HOST/PORT/USER/PASS/SECURE`), plus `KABBAK_MAIL_FROM` which must be a verified sender. Signup, resend-code, and forgot-password all need a deliverable code, so `GET /auth/providers` reports `emailAvailable` (`isMailConfigured() || isDevFallbackEnabled()`) and marks `signupEnabled`/`passwordReset` false when it is not; those routes return `403 email_not_configured` instead of accepting work they cannot finish. The gate hides the signup and “Forgot password?” links accordingly. When delivery is impossible the operator can verify by hand: `POST /api/v1/admin/accounts/:accountId/verify` (Admin → Users → Verify, or `npm run accounts -- verify @username`) marks the account verified and returns its trial key once; unverified accounts are listed in `/admin/users` even though they have no managed client yet (the panel edits it as sender name/address/domain and builds the value). Delivery webhooks post to `/api/v1/webhooks/email/resend` (Svix-signed, `KABBAK_RESEND_WEBHOOK_SECRET`) or `/api/v1/webhooks/email/generic` (`KABBAK_EMAIL_WEBHOOK_TOKEN`); recent events are stored in `storage/config/email-events.json` and shown in Admin → Server → Email. Admin can also send a test email (`POST /api/v1/admin/mail-test`) and read events (`GET /api/v1/admin/email-events`). Stripe comps are a **DLC plugin** (`stripe`), not core: `POST /api/v1/plugins/stripe/server/webhook` (Stripe-signed via the official `stripe` npm package over the raw body, secret stored in the plugin's config) grants/revokes the tier roles of the tier whose `role.price.providerPlanId` matches the subscription price — or the roles in `metadata.roles` — and applies that tier's `accessLevel`, remembering the previous one; target the client with `metadata.clientId` or `client_reference_id`, or it falls back to the client already linked to the Stripe customer. The applied state lives on the client as `subscription`; the plugin's own admin routes are `/settings` (write-only secret + toggle) and `/events` (recent log), edited in that plugin's settings. `stripe` is a dependency of this package because plugin servers run in-process. without any transport the code is logged; it is only returned as `devCode` when `KABBAK_EMAIL_DEV_FALLBACK=1` is set explicitly (default: off) and never when `NODE_ENV=production`. `POST /auth/verify` returns `409 already_verified` (no key) for an account that is already verified; that user signs in with `POST /auth/login` instead. Captcha challenges are stored server-side in memory, single-use (consumed on the first attempt), and expire after 5 minutes; the token carries only a signed random id, never the answer. Most server settings (request log, CORS/origins, body limit, upload limit, auto-migrate, profile encryption secret, browser title plus branding header label/logo, overlay/favicon, email transport + Resend/SMTP, signup and trial policy, public API URL, default client connection URL) are editable at runtime in **Admin → Server**: `GET/PATCH /api/v1/admin/settings` backed by `src/services/runtime-settings.js`, persisted to `storage/config/runtime-settings.json`, which wins over the env vars. From a shell on the API host, `npm run settings -- show` prints the GUI default connection URL and allowed origins, and `npm run settings -- fix --url http://api.example.com:3100 --gui http://gui.example.com:8080` sets the default URL and adds the GUI origin to the allowed list (live when an admin key is available; otherwise it saves and asks for a restart). Secrets (Resend key, SMTP URL/password, profile encryption secret) are persisted but returned only as `<key>Set: true/false`; sending `null` clears them and an empty string keeps them. `PORT`/`HOST` stay restart-only. Consume values with `getRuntimeSettingValue(key)` rather than `process.env` so an edit applies without a restart. `KABBAK_RUNTIME_SETTINGS_PATH` / `KABBAK_EMAIL_EVENTS_PATH` point those stores at a different file (used by tests so they never clobber operator data). `GET /branding` serves `title`, `homeLabel`, `logoUrl`, `overlayBackgroundUrl`, `faviconUrl`, and `apiBaseUrl` (the Admin → Server default connection URL, empty when unset) publicly, and the shell re-fetches it after connecting so a freshly signed-in device gets the server's customizations.

Board authors store the posting client id; responses resolve the display name from the profile display name, then the account username, then the managed API client name, so a raw `cli_*` id only appears when none is set.

Env: `KABBAK_SIGNUP_ENABLED`, `KABBAK_TRIAL_DAYS` (default 30), `KABBAK_TRIAL_ACCESS_LEVEL` (default `premium`), `KABBAK_AUTH_SECRET` (HMAC for captcha/verify tokens; auto-generated to `storage/config/auth-secret.json` when unset), `KABBAK_PUBLIC_API_URL` (public base for verify links). Manage both trial accounts and API clients with one CLI: `npm run accounts -- list` (add `accounts`/`clients` to filter), `show <id|@username|email>`, `passwd <id|@username>` (`reset` is the same command; sets a password, generating one if omitted, and rotates the trial key). A client name is not a login: `passwd --client "<name>" --username <login>` attaches a password username to an existing API client without renaming the profile or rotating its key, `verify <id|@username>` (verifies by hand and issues the trial key when the code email could not be delivered), `extend <id|@username|email> --days <n>` or `--until YYYY-MM-DD` (extends or reactivates an expired trial), `rekey`, `remove`. `npm run trial:extend -- <selector> --days <n>` and `npm run trial:remove -- <selector>` are aliases for the same account operations. Client commands (`add`, `set`, `rekey`, `remove`) work too, and `npm run accounts -- help tiers` prints the current access levels (labels, default roles/scopes, limits, price), the current custom roles, and the scope/capability vocabulary read from `storage/config/api-access-levels.json` and `storage/config/api-roles.json`; `scripts/manage-api-clients.js` is the low-level engine the merged CLI delegates to. The GUI connection gate (`app/auth-signup.js`) signs in with a username or the account's private email plus password (the raw API key is an advanced option), runs signup → verify → auto-connect, and Settings → API Connection has Log out. Google/Apple login is not implemented; the provider flags are placeholders. SMTP/ signup env vars are listed in `.env.example`; verify email delivery with `npm run mail:test -- --to <address>` before opening signup.

### Data

- First boot: `KABBAK_AUTO_MIGRATE` (default true) builds `storage/kabbak.db` from `source/` via `scripts/migrate-data-to-sqlite.js`. The startup staleness check compares only migration inputs — `source/`, `imports/decks`, `imports/text`, text sources, and runtime JS — and deliberately **ignores `imports/dlc`** (plugins/DLC are served live; apply DLC content with the explicit hot reload). Migration heap is capped to 60% of RAM (512–4096MB, `KABBAK_MIGRATE_HEAP_MB` override) so a small host fails fast instead of getting OOM-killed.
- Hot reload after DLC install: `POST /api/v1/admin/dlc/reload` → `storage-bootstrap` resets data-loader **and** tarot/quiz/VM caches.
- Domain routes load the whole magick/reference document then slice in JS.
- Profile status: `profile.tagline` (≤120 chars) set with `PATCH /profile/tagline` and exposed by `getProfileSummary`.
- Journal sharing: `profile.journalVisibility` (`private` default, `friends`, `public`), set with `PATCH /profile/journal-visibility` and read by `GET /profile/directory/users/:clientId/journal` (403 `journal_private` unless the viewer is the owner, a friend for `friends`, or `public`). `getProfileSummary` exposes `journalVisibility`. Journal entries can also be **shared as profile posts** (`profile.posts`, snapshot of the entry body): `POST|GET /profile/posts` (also creates free posts/threads from `{ body }`, ≤999 chars, or from an ordered `entries` draft plus `evidenceIds`, where entries are `kind:"text"` or `kind:"evidence"` + `evidenceId` and an entry-only evidence reference joins the bucket), `DELETE /profile/posts/:postId`, `POST|DELETE /profile/posts/:postId/items[/:itemId]` (the "add to post" evidence bucket), `GET|POST|DELETE /profile/evidence[/:evidenceId]` (list, collect, and remove store items): a post is a **theory** (editable `title`/`body` via `PATCH /profile/posts/:postId`; `body`/entry `text` are rich HTML sanitized with `sanitizeMessageHtml`, and posts/evidence carry `attachments`) with an ordered thread of `entries` (`POST|PATCH|DELETE /profile/posts/:postId/entries[/:entryId]`) whose entries are either prose (`kind:"text"`) or a reference to a piece of collected evidence (`kind:"evidence"`, `evidenceId`), so evidence can be inserted anywhere and reordered (`move:"up"|"down"`), `GET /profile/feed` combines your shares with friends' and public shares, and for other users `GET /profile/directory/users/:clientId/posts` plus `POST /profile/directory/users/:clientId/posts/:postId/comments` (same visibility rule as the journal; comments only, no likes). Posts render as a full page through the same share template as messages/announcements: owner-only `POST /profile/posts/preview` returns `{ html }` for the current draft and `GET /profile/posts/:postId/share` returns `{ path, token, html }`, and owner-facing post payloads carry `sharePath` (a signed `s1` token, same feed-token secret as attachment shares, `""` when no feed secret). `GET /api/v1/share/<token>` renders the page with title, body, entries, evidence and attachments, but only while the author's `journalVisibility` is `public` (otherwise 404, no existence leak).
- Calendar subscriptions: each profile has one ICS feed (`profile.calendarFeed`, token in `GET /calendar/feed.ics?token=`) with stored layers — `user`, `notes`, `holidays`, `moon` (four principal phases), `astrology` (decan/degree/sign boundaries), `planetary` (planetary hours as timed events, rolling ~14 days back / 60 forward around now), `sun` (sunrise/sunset day boundaries at the profile location, same rolling window; the future angel-hours expansion lives here and is skipped without a saved location) — edited via `GET|POST /profile/calendar-feed` (no action needed to set `layers`/`notesFormat`/`options`). Calendar apps color a whole ICS URL, not events inside it, so curated calendars live on `profile.calendarFeed.calendars[]` (`add-calendar`, `set-calendar`, `remove-calendar`, `rotate-calendar`, `split-calendars`), each with its own token, layers, and `COLOR`/`X-APPLE-CALENDAR-COLOR`. The combined token still emits the saved layers; a calendar token ignores `?layers=` and emits only that calendar. Disabling the feed 404s every URL. Per-calendar `options`: `moonPhases` (any of `new`/`first-quarter`/`full`/`last-quarter`), `astrologyDetail` (`decan` = 10° steps, `degree` = 1° steps, `sign` = ingresses only), and `sunEvents` (any of `sunrise`/`sunset`; an explicit empty array emits neither). The URL is token-only and layers come from the stored feed, so changing the selection applies on the next calendar refresh without re-subscribing (a legacy `?layers=` URL is honored only until a selection is saved; old `decan`/`moon-full`/`moon-new` names map to `astrology`/`moon`). Sky events are computed with `astronomy-engine` (`SearchSunLongitude` for exact 10° decan boundaries, `SearchMoonPhase` for exact phase instants). The ICS feed emits them as timed UTC (`DTSTART...Z`) so calendar apps convert to the subscriber's timezone; the description still has the civil clock time from `utcOffsetMinutes` (set with `PATCH /profile/location`, falling back to longitude). User-created timed events use a `VTIMEZONE`/`TZID` for that same offset. The in-app calendar sends the browser offset as `utcOffsetMinutes` on `GET /profile/calendar-events`, plus its enabled planner filters as `layers=` (comma-separated override for that read only), so the toggles work even before a subscription selection is saved; without `layers` the saved subscription layers, or the defaults when none are saved, are used. `GET /profile/calendar-events?from&to` returns the same events as JSON (with an exact local `time`); planetary hours and the profile's own events stay local (computed from the profile location via `/calendar/week-events` and the events API).
- Tarot commentaries: native card poems/meditations/commentary live in `source/data/tarot-commentaries/*.json` (one collection file; multiple entries and multiple collections per card are supported; entries use canonical `cardId` or a card name). The migration writes the `tarotCommentaries` document and `GET /api/v1/tarot/cards/:cardId/commentaries` returns collections grouped for the GUI card panel. Import with `npm run import:tarot-commentaries -- <file-or-dir>` (`--dry-run`, `--force`, `--allow-unknown`, `--migrate`; unknown cards are rejected by default), then run `npm run migrate:data` if you did not pass `--migrate`. The GUI lazy-loads the panel in `ui-tarot-detail.js`/`ui-tarot.js` and offers a fullscreen `Read Text` mode in `ui-tarot-lightbox.js`, independent of deck data and text-library sources.

### DLC / plugins (API)

Catalog + install: `src/services/dlc-catalog.js` + `src/routes/dlc.js`. Installed plugins live under `imports/dlc/plugins/<name>/` (or extra sources).

Plugin list: `GET /api/v1/plugins` → `{ plugins[], uploadLimitBytes }`. Fields the GUI host needs: `name`, `kind`, `id`, `title`, `entry`, `css`, `section`, `role`, `preserveChrome`. A plugin needs a browser `entry` or a `server.entry`; **server-only** plugins (a billing/webhook integration) are valid and validate their server entry too.

`role`: `widget` (top bar), `section` / `kind: "api"` (extra page), `skin` (layout overhaul; `overhaul` and `ui` are accepted aliases). `preserveChrome: true` = official default layout (do not hide the top bar).

Plugin JS/CSS: `GET /plugins/:name/:file` (`Cache-Control: no-cache` for code). Nested files: `/plugins/:name/files/:dir/:file`. Config GET redacts secret fields (`key`/`secret`/`password`/`token` segments; `keywords` and `keyboard` stay readable) and adds `<field>Set` flags. Config POST is admin-only, restores stored secrets sent back as `***`, drops the helper flags, and returns only the redacted config.

**Admin menu pages:** a browser plugin can add its own page under Admin → Plugins with `window.TaroTimePluginHost.registerAdminPage({ id, label, title, description, mount })`. `mount(container)` runs once on first open; keep `id` equal to the plugin name so DLC refresh/uninstall removes the nav entry. The host exposes `listAdminPages()` / `getAdminPage(id)`, and `window.TaroTimeAdminUi.openPluginPage(id)` (or `window.__kabbakAdminPendingPluginPage`) opens one. `demo-users` uses this for its Settings and Demo & Trial Accounts page; its inline settings renderer is `window.TaroTimeDlcShop.renderPluginSettingsInto(container, plugin)`. The admin also auto-lists installed plugins that have a designed settings renderer (`TaroTimeDlcShop.hasPluginSettings`); config-only plugins are not listed and the DLC shop hides their raw JSON Settings button. `menu-plugin` keeps its dedicated menu editor in the DLC shop.

**Journal / Notes:** `journal` opens the diary directly (no Diary/Note landing). Quick Notes are the separate `notes` plugin section. Both are singleton views of `#profile-notes-panel`; use `ProfileUi.showJournalPage(root, helpers, { mode, onBack })` and `ProfileUi.releaseJournalPage(root)` so the previous page releases the panel before the next mounts. The stock menu config includes `open-journal` and `open-notes`.

**Do not delete `source/` on uninstall.** Shop uninstall removes import/checkout copies only.

**Plugin data is split:** stock code in the checkout (`resolvePluginRoot`, multi-source); operator data in `storage/plugin-data/<name>/` (`config.json`, `logs/`, `media/`, `.tombstones.json`). That dir is outside git, so refresh is pull-only and data survives update/uninstall. Operator `config.json` wins over the checkout default; do not overwrite it by hand — back it up first, ship new stock layouts as a preset, and let `showUnlisted:false` hide nothing the operator configured. Legacy in-checkout `user-data/` + `media/` + root `config.json` are read and migrated once (marker `.migrated-from-checkout`). Deleting a stock asset writes a tombstone instead of touching the repo. Plugin servers receive `ctx.dataDir` / `ctx.mediaDir` / `ctx.readConfig()` / `ctx.writeConfig()`.

**Plugin messaging + scheduling (generic, not calendar-specific):** `ctx.inbox.send(clientId, { title, description, kind, attachments, visibility, publishAt, expiresAt, requiresAck })` writes to one user's inbox; `ctx.inbox.broadcast(message)` sends to everyone; `ctx.inbox.listFor(clientId)` reads a user's inbox. `ctx.links.create(clientId, link)` makes a public/internal share link. `ctx.users.list()` enumerates profiles for fan-out. `ctx.schedule.daily(jobId, hour, run, { minute })` / `ctx.schedule.interval(jobId, ms, run)` register durable jobs on the shared scheduler (ids namespaced `plugin:<name>:<jobId>`, cleared on reload); `ctx.schedule.cancel/list` manage them. `visibility` defaults to `internal` (public share route refuses it; use the authenticated inbox attachment route instead).

**Turn-based games (generic, not game-specific):** builtin Hangman plus any plugin game. A plugin server registers one with `ctx.games.register({ id, title, description, create, view, move })`; ids are namespaced `plugin:<name>:<gameId>` (builtin ids stay bare), and registrations are cleared on plugin reload like scheduler jobs. `create({ hostClientId, guestClientId, settings })` returns `{ secret, public, firstClientId? }`; `view(session, viewerId)` returns the per-viewer board and must not leak hidden state before the game ends; `move(session, playerId, move)` mutates `session.public` and, like Hangman, may set `session.status` / `session.winnerClientId` / `session.result`. `firstClientId` decides who opens after acceptance (default: the challenged player). Sessions are durable in `storage/config/game-sessions.json`; routes are `GET /games`, `GET|POST /games/sessions`, `GET /games/sessions/:id`, and `POST /games/sessions/:id/{accept,decline,moves}`. The GUI only renders Hangman itself — a plugin game must ship a browser entry that calls `window.GamesSectionUi.registerRenderer("<namespaced id>", { render(session, container, actions) })` (queue it on `window.__kabbakGameRenderers` if the Games panel has not loaded yet) and uses `actions.move({ from, to })`.

Layout skins currently in the DLC checkout:

| id | What |
|---|---|
| `layout-default` | Built-in top bar (`preserveChrome`) |
| `layout-dock` | Left dock + HUD |
| `layout-terminal` | Fixed terminal index + breadcrumb bar; pairs with the `homepage-terminal` widget |
| `layout-phone` | Native-first mobile chrome: app bar + horizontally scrollable bottom rail with a pinned More sheet; default skin in `KABBAK-APP`. Its page area is a positioning context so the full-bleed `#home-welcome` overlay cannot cover the chrome. |
| `mindmap-layout` | Correspondence mindmap; tools/admin/plugin pages stay real screens |

Home-replacing widgets: `homepage` (static `index.html`) and `homepage-terminal` (terminal feed/index with filters and a status rail). Install at most one.

Only one skin is active (`kabbak-active-skin` in the browser). Default if unset: `layout-default`. Native shell (`KABBAK-APP`) defaults to `layout-phone`.

## GUI layout (`KABBAK-GUI`)

No modules, no bundler. Scripts are IIFEs that assign `window.TarotDataService`, `window.TaroTimePluginHost`, `window.TarotSectionStateUi`, etc.

| Path | Role |
|---|---|
| `index.html` | Full chrome + every section shell (large) |
| `app.js` | Boot: gate, reconnect, visibility, init orchestration |
| `app/data-service.js` | API client, caches, `requestJson` unwraps `{ data }` |
| `app/plugins-host.js` | Load/mount widgets, section plugins, skins |
| `app/ui-section-state.js` | `VALID_SECTIONS`, show/hide, history |
| `app/ui-navigation.js` | Top-bar clicks + `nav:*` custom events |
| `app/ui-settings.js` | User prefs; UI Overhaul `<select id="ui-skin">` |
| `app/ui-admin.js` | Admin panel (lazy) |
| `app/ui-dlc-shop.js` | Plugin settings editors (eager) |
| `app/lazy-sections.js` | Injects section JS on first open; bump `?v=` when editing those files |
| `app/styles.css` | Global CSS; bump `index.html` query when changing |

Navigation is **DOM id coupling**: `#open-tarot-cards` → `setActiveSection("tarot")`. Skins call `helpers.ui.openNav("open-tarot-cards")` which `.click()`s the original (possibly hidden) button. Do not rename those ids lightly.

The topbar is grouped into labeled accordions: Tarot, Kabbalah, I Ching, Astrology, Alphabet, Numbers, Lore, Audio, Social (Inbox/Board/Quiz/Games/Profile), plus Home, Admin, and Settings. Group triggers use `.topbar-dropdown` + `button[aria-haspopup="menu"]`; children are `role="menuitem"` buttons that keep their original section ids. Add a new page as a child of the closest group rather than a new top-level button. `ui-section-state.js` marks active items (`aria-pressed`/`is-active`), derives `aria-current="page"`, and lights group triggers for the `open-lore`/`open-community-menu` groups that have no section of their own. The DLC `menu-plugin` (Menu Order) ships the same grouping as its default config and a `Default (grouped)` preset.

### Skin host contract

`window.TaroTimePluginHost.register({ id, role, preserveChrome, mount })`.

Skins that replace chrome must call `helpers.ui.hideDefaultChrome()` **inside** `mount` (host hides chrome only after mount succeeds). `attachPages(el)` moves `body > section` + `#home-welcome` into the skin. Unmount restores parents. Widget `mount` return value is `_pluginUnmount` (not a `"remove"` event).

JS/CSS for plugins are fetched with `x-api-key` and injected as blob URLs. `<audio>`/`<img>` helpers may still put `apiKey` on the query string.

Mindmap: correspondence catalogs stay graphs; Admin, Settings, Quiz, Scriber, Spread, Frame, House, plugin API pages (`data-plugin-section-open`) open the real page drawer.

## Conventions

- **Package manager:** npm + `package-lock.json` on API and GUI. Do not switch to pnpm — GUI is unbundled and serves `node_modules/` (fonts, calendar, astronomy, html2canvas, jspdf) as static files; pnpm’s symlink layout breaks that on Windows/`serve`. Trees are tiny (~9–11 direct deps); npm ships with Node.
- **JS:** Node 18+, `"use strict"` IIFEs in the GUI, no new comments unless asked.
- **Cache-bust GUI** script tags in `index.html` and `lazy-sections.js` when you change those files.
- **Do not commit secrets.** Managed keys live in `storage/config/api-clients.json` (plaintext today).
- **Do not `rm` `source/`** from DLC uninstall/install paths.
- **One skin at a time.** Add overhauls as `role: "skin"` plugins, not forks of `index.html`.
- Prefer `response.apiSuccess` on new routes. Keep `{ data, meta }` in tests.

## Commands

API (this repo):

```text
npm start                 # src/server.js
npm test                  # integration + service tests
npm run accounts -- list  # trial accounts + API clients (one CLI; see help)
npm run settings -- show  # GUI default connection URL + allowed origins
npm run settings -- fix --url http://api.example.com:3100 --gui http://gui.example.com:8080
npm run mail:test -- --to you@example.com   # SMTP smoke test for verification email
npm run logs -- -n 200    # tail the API log file (storage/logs/api.log; -f to follow)
npm run logs -- --remote  # read the running API's in-memory log buffer (needs an admin key)
npm run check:syntax
npm run migrate:data      # rebuild SQLite snapshot
npm run import:tarot-commentaries -- <file-or-dir>   # import native card poems/meditations
npm run dlc               # DLC checkout helpers
npm run scrape:sacred-texts -- --root <folder>   # archive HTML/TXT -> canonical text JSON
npm run scrape:zio-scans                        # archive zio.cards scans -> imports/scans/zio/<deck>/NN-<card>.webp
```

GUI:

```text
npm start                 # serve (port 8080)
npm run check:syntax
npm run check:html        # untagged innerHTML linter
```

## KABBAK-BOT sync

The chat bot is a sibling checkout: `../KABBAK-BOT` (Discord + Matrix adapters over one command core). It talks to this API over HTTP with `x-api-key`.

**Mandatory rule: every API change ships with a matching `../KABBAK-BOT` update.** Do not let the bot drift behind the API. Any change here that touches a route, response shape, query/body params, auth behavior, error codes, deck/data systems, or a domain feature may be consumed by the bot, so:

1. Before finishing, open `../KABBAK-BOT` and grep it for the affected route/field (`lib/kabbak-api.js`, `lib/catalog.js`, `lib/commands.js`).
2. Update the bot in the **same change** so it matches the new contract (new endpoint, renamed field, new `system`/`language`/`method` values, envelope/error change, etc.). Add new bot behavior in `lib/`, not in a `platforms/*` adapter.
3. Verify the bot: `node --check <changed-file>` for each edited bot file (no build step).
4. Note the bot update in the commit/summary. If the bot genuinely needs no change, say so explicitly and cite what you checked — "no bot change needed" must be a verified statement, not an assumption.

When you add or change a bot-facing endpoint, update the list below in the same edit. Prefer additive, backward-compatible changes; if you must break the contract, bump the bot in lockstep.

Endpoints the bot calls (keep these shapes/names):

- Envelope: `{ data, meta }`; the bot unwraps `res.data.data || res.data`.
- Key check + status: `GET /health`, `GET /profile`; bot keys may be per chat-user (`x-api-key`).
- Astro: `GET /now`, `GET /calendar/week-events`, `GET /astrology/natal` (`date` or `datetime`, optional `time` / `timeUnknown` / `utcOffsetMinutes`, plus location like `/now`).
- Tarot: `GET /tarot/cards`, `GET /tarot/cards/:cardId`, `GET /tarot/cards/:cardId/image`, `GET /tarot/spreads` (`{ spreads: [...] }`), `GET /tarot/spreads/:spreadId/pull`.
- Decks: `GET /decks/options` (items are `{ id, name, label, system }`), `GET /decks`. `system` is `tarot` | `iching` | `playing-cards` | … — tarot-only features (spreads, card lookups) must filter out non-`tarot` decks.
- I Ching: `GET /iching`, `GET /iching/hexagrams/:number`.
- Texts: `GET /texts`, `GET /texts/search`, `GET /texts/:sourceId/works/:workId/sections/:sectionId`.
- Library: `GET /tattvas`, `GET /tattvas/:id`, `GET /locations/*`, `GET /quiz/session` (`count` 1–25, default 5), `GET /quiz/questions/pull`, `GET /quiz/categories`.
- Correspondences: `GET /correspondences` (`{ kinds: [{ kind, count }] }`), `GET /correspondences/:kind/:id` (`{ kind, id, name, entity, relations: [{ direction, relation, kind, id, label }] }`). `entity` is the original nested object. Relations are indexed edges, not a replacement for that payload. Shem HaMephorash angels are kind `shem-angel` (ids `01`–`72`); they relate to `tarot-card`, `decan`, `sign`, `planet`, `enochian-letter`, and `enochian-tablet`.
- Shem HaMephorash: `GET /kabbalah/shemhamphorash` (`{ meta, choirs, angels }`; optional `sign`, `decan`, `tarot`, `planet`, `choir`, `element`, `enochian`, `q`), `GET /kabbalah/shemhamphorash/:value` (number, English name, Reuchlin spelling, or Hebrew). Each angel includes `quinance`, `tarot` (`minorArcana` + `majorArcana`), `enochianLetterIds`, and `relations`.
- Gematria: `GET /gematria/words` (`value` + optional `language` = `english`|`hebrew`|`greek`, `method`, `ciphers`), `GET /gematria/methods` (`{ hebrew: [{id,label,description}], greek: [...] }`), `GET /gematria/calculate` (`text`, `language`, `method`). `language`/`method` are additive — bots that only send `value` keep the English behavior.
- Assets: `GET /assets/<path>`. Media tags use short-lived signed URLs (`?ms=`): `POST /media/token` (any media path, a few minutes) or `POST /media/sign { urls }` (one path+query each). `?apiKey=` still works but is deprecated (Deprecation header + one warning per client per hour).
- Fonts: `GET /fonts` (`{ revision, families: [{ id, family, role, scripts, stacks?, unicodeRange?, aliases?, files: [{ file, url, weight, style, format }], symbols? }] }`), `GET /fonts.css`, `GET /assets/fonts/<file>` (public, no key). `listFonts()`, `fontFileUrl()`, and `fontSymbol()` in `lib/kabbak-api.js`. I Ching lookups render the symbol font to `hexagram.png` when the catalog is reachable; chat text still uses the ASCII line diagram.

Bot layout: `lib/kabbak-api.js` (client), `lib/catalog.js` (autocomplete + caches), `lib/commands.js` (command core), `lib/spread-stitch.js` / `lib/tattva-image.js` (image rendering), `platforms/*` (thin adapters). Add new bot behavior in `lib/`, not in an adapter.

## Pitfalls

- Bind default is `127.0.0.1`. LAN access needs `HOST=0.0.0.0` and matching `KABBAK_ALLOWED_ORIGINS`. Capacitor origins (`https://localhost`, `capacitor://localhost`) are always allowed.
- No default DLC/plugin catalog URL. `npm run dlc -- repo <url>` (more than one repo is allowed; `dlc list` groups by source). Or Admin → DLC.
- Demo user is a DLC plugin (`demo-users`): GUI + server routes. Demo gate key is **not** public unless loopback or `KABBAK_DEMO_ACCESS=1`. Install the plugin to use it. Shared `cli_demo_*` keys are browse-only (no journal/friends/inbox/posts); trial accounts keep personal features.
- Hydrus has no hardcoded key; plugin config GET redacts secrets; file URLs are proxied through `/api/v1/integrations/hydrus-network/…`. `_web-url` returns a signed URL to that proxy (never the Hydrus key); the proxy blocks `/session_key`, `/request_new_permissions`, `/verify_access_key` and never forwards `apiKey`/`ms` upstream.
- Failed skin `mount` must not leave `html[data-plugin-skin]` set (host restores chrome on throw).
- `unregisterSection` must not delete builtin ids (`home`, `tarot`, `admin`, …).
- Magick dataset is large; first paint should not wait on it (cache loader idles it).
- Tarot card images resolve from Thoth names (Knight/Queen/Prince/Princess). RWS-style file-maps (Page/Knight/Queen/King) alias automatically (Princess→Page, Prince→Knight, Knight→King). Filenames like `32.jpg` come from that deck’s `minors.cards` map, not a global numbering. Funky ranks/suits: `courtRankAliases` (`"sibyl": "princess"`), `courtNameOverrides`, `suitNameOverrides`, or `rankIndexByKey`. Keep `src/services/deck-service.js` and `../KABBAK-GUI/app/card-images.js` in sync.
- Scraper targets differ: `npm run scrape:sacred-texts -- --install` writes the **runtime library** (`source/data/text` + `library.json`; reload the API to show them in the reader). Add `--dlc` to also write DLC text items into `imports/dlc/texts/<id>/` (`metadata.json` + `<id>.json`) so they appear under Admin → DLC → Texts. The Admin DLC list only ever scans the DLC checkout, never `source/`.
- Query-string API keys leak; do not add new ones. Media tags that cannot send headers use signed media URLs (`src/services/media-signing.js`); signatures only work for GET/HEAD on media paths and never carry admin rights.
- `dlc-catalog.js` is a god module — extend carefully; invalidate catalog cache on install/uninstall.
