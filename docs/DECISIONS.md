# Decision records (ADRs)

> Why the design is the way it is. If a future change feels obvious but contradicts an ADR here, **read the ADR first** — it usually captures a constraint the obvious choice would break. Update an ADR (don't delete it) when its conclusion is overturned by new evidence.
>
> See [ARCHITECTURE.md](ARCHITECTURE.md) for *how* things work and [ROADMAP.md](ROADMAP.md) for *what's next*.

ADRs are numbered and dated. Older context is preserved even when superseded.

---

## ADR-001: Standalone Node CLI, not a wrapper around `gws`
**Date:** 2026-05-26 · **Status:** Accepted

### Context

The original lwchat was a Bash wrapper around the [Google Workspace CLI](https://github.com/googleworkspace/cli) (`gws`). That gave us a working tool fast but locked us to a 40 MB Rust binary the user needed installed separately, and tangled our identity with `gws` ("gws-cli" appeared as the sender label in Chat).

### Decision

Rewrite lwchat as a standalone Node.js ESM CLI that talks directly to the Google Chat + People APIs over plain `fetch`, with its own OAuth2 loopback flow. No npm dependencies. No required external tools (`lwr` is optional enrichment).

### Consequences

- **+** Single-step install (`node install.mjs install`) once published
- **+** Own product identity in Google Cloud (own OAuth client, own Chat app config)
- **+** ~600 lines of JS replacing transitive dependencies on `gws`'s 40 MB
- **−** We re-implement bits `gws` already had (token refresh, paginated message scans). Acceptable: those bits are small and our surface is narrow
- **−** Convenience for existing `gws` users: solved with the `--import-gws` shortcut

---

## ADR-002: One single data directory at `~/.lwchat/`
**Date:** 2026-05-29 · **Status:** Accepted

### Context

An earlier version split state across `~/.config/lwchat/` (config + tokens) and `~/.cache/lwchat/` (caches). Tidy by XDG standards but it made `backup`/`restore`/install paths inconsistent, and the skill snapshot had no obvious home.

### Decision

Consolidate every piece of lwchat runtime state under `~/.lwchat/` — matches the sibling tool `lw-redmine`'s `~/.lwr/` and `lw-db`'s `~/.lwdb/` convention. See [ARCHITECTURE.md §2](ARCHITECTURE.md#2-data-directory-lwchat).

### Consequences

- **+** Uninstall preserves data by simply leaving `~/.lwchat/` alone
- **+** Backup is "everything except the skill snapshot" — easy
- **+** Single permission rule covers the whole tool (`Read(~/.lwchat/**)`)
- **−** Doesn't strictly follow XDG. Tolerated — sibling tools also don't, and the consistency win across our toolset wins out

---

## ADR-003: Cache thread *locations*, never message content
**Date:** 2026-05-29 · **Status:** Accepted

### Context

The user asked whether the cache could go stale and return old messages. Real concern — but it also raised the design question of whether we *should* cache messages for speed.

### Decision

`cache/thread-index.json` stores only the **stable thread location** (space + thread ID). Message content is **always fetched live** by `read`/`reply`/`search`. The cache exists purely to avoid re-running the expensive multi-space scan on every command.

### Consequences

- **+** "Did my cache go stale?" is a non-question for messages — they can't go stale because they're never cached
- **+** Cache survives stale gracefully: thread IDs are immutable in Google Chat, so a stale location is still valid
- **+** TTL only governs when we re-scan to *catch new locations* (a thread newly cross-posted to another space) — see [ARCHITECTURE.md §3](ARCHITECTURE.md#3-the-thread-location-cache-the-most-subtle-piece)
- **−** Every `read` does at least one live API call. Acceptable — `read` is invoked deliberately, not in tight loops

---

## ADR-004: Multi-space per issue, with `reply` refusing ambiguous targets
**Date:** 2026-05-29 · **Status:** Accepted

### Context

The original cache shape was `issue_id → { single space, single thread }`. The user discovered that the same Redmine issue is sometimes cross-posted in multiple spaces (dev-analysis *and* exam-controller, for instance). The old shape silently overwrote — a `reply` could land in the wrong space.

### Decision

Cache shape becomes `issue_id → { space_alias → location }`. Every path is multi-space aware:

| Command | Behaviour with N matching locations |
|---|---|
| `find` | reports all N |
| `read` | reads all N, or one if `--space` is given |
| `reply` | N == 1 → posts; N > 1 + no `--space` → **refuses with a clear error** |
| `index` | accumulates per-space entries, never overwrites |

### Consequences

- **+** Reply hazard eliminated — the tool physically cannot land a message in the wrong space when ambiguity exists
- **+** Agents using `--json` get a list, not a guess
- **−** `read` of a multi-space issue is more verbose by default. Mitigated by `--space` to scope when you want one
- **−** Slight cache-shape upgrade path needed (handled by `normalizeLocations` which auto-converts the legacy single-entry shape on first read)

---

## ADR-005: Cache TTL with stale-but-valid fallback
**Date:** 2026-05-29 · **Status:** Accepted

### Context

Two competing goals: (a) lookups should be fast, so the cache should be sticky; (b) if an issue gets newly cross-posted to a second space after we cached it, we want to catch the new location.

### Decision

`cache_ttl_seconds` (default 300 s = 5 min) controls only when `resolveLocations` does a fresh live scan. Stale cache is **always usable as a fallback** — thread IDs don't change once created, and a network failure during the refresh scan drops back to the cache. Scan merges new findings with cached ones (scanned wins overlap; cached-only locations are preserved).

### Consequences

- **+** Frequent use within 5 min stays instant (no scan, no API call)
- **+** A newly cross-posted thread is caught within ~5 min without explicit user action
- **+** Network blips don't break `read`/`reply` for issues already cached
- **−** First lookup after the TTL window pays the full scan cost. Acceptable — that's once every 5 min in practice

---

## ADR-006: No JavaScript plugin / hook surface
**Date:** 2026-05-30 · **Status:** Accepted

### Context

While planning how to extend lwchat with org-specific behaviour (`#qa_release`/`#prod_release` templates, mention guidelines), one option was to support a plugin loaded from `~/.lwchat/plugins/*.js`.

### Decision

**No plugin/hook surface.** All org customization is expressed as **data** (config + Markdown recipes + an `org.md` overlay) that the core *reads*, not as code the core *executes*.

### Reasoning

- Nothing org-specific actually needs to *run code*. Templates and mention guidelines are advice an agent reads, not logic the CLI executes.
- A plugin mechanism that auto-loads JS from `~/.lwchat/plugins/` is an attack surface (`require()`-ing arbitrary user files).
- Markdown overlay + config keys covers 100% of the org-customization use cases identified in the design analysis.

### Consequences

- **+** Smaller attack surface, simpler core
- **+** Org customizations stay version-controllable as data files
- **−** If a customization genuinely needs executable code in the future, we'd need a different escape hatch — see ADR-009 for the escalation path

---

## ADR-007: Naming — `lwchat` everywhere (not `lw-chat`)
**Date:** 2026-05-29 · **Status:** Accepted

### Context

Mixed naming existed: command was `lw-chat`, data dir was `~/.lwchat`, package was `lw-chat`. Inconsistent.

### Decision

`lwchat` (no hyphen) everywhere — command, npm package name, skill name, data directory. Matches sibling tools `lwr` and `lwdb`'s short binary-name convention.

### Consequences

- **+** Tab-completion-friendly (one word, no shift needed)
- **+** Consistent with the `lw*` family (lwr, lwdb, lwchat)
- **−** Slightly less Google-able than the hyphenated form. Trade-off accepted

---

## ADR-008: Frozen public core + Linways fork for ongoing work
**Date:** 2026-05-30 · **Status:** Accepted

### Context

The user wants to publish lwchat to their personal GitHub for portfolio/community use, *and* continue evolving the Linways-specific use cases. Two repos with different cadences.

### Decision

1. Build the **full Linways-flavoured** lwchat in this repo (current state).
2. When stable, cut a `core` branch and trim Linways-specific values (real names, real space IDs, `#prod_release` strings, the `feedbacks/` dir, the default `redmine.linways.com` URL pattern).
3. Publish the trimmed `core` branch as the user's **personal GitHub repo** and **freeze** it.
4. Create a **separate Linways repo** as a fork from the frozen personal repo. All ongoing Linways work happens there.
5. Credit/attribution always points back to the personal repo (LICENSE, README, package.json `author`).

### Reasoning

The "frozen core" assumption removes the classic fork-merge-cost problem: with no upstream changes, there is nothing to merge back into the fork. We considered an alternative data-only overlay model but it would have required a two-step install for Linways users (core *plus* overlay), which the user vetoed. See conversation history 2026-05-30 for the full debate.

### Consequences

- **+** Single-step install for Linways users (one repo)
- **+** Public repo is a clean portfolio/showcase
- **−** If the core ever needs a security fix or bug fix later, we'd have to update both repos. Acceptable: lwchat's surface is narrow and v0.1 is intended to be stable
- **−** Linways repo carries all the install machinery a downstream fork would, even though "no one is forking it" in practice. Cost is essentially zero

---

## ADR-009: Optional executable enrichment via `enrichment_command` (deferred)
**Date:** 2026-05-30 · **Status:** Deferred (planned for v0.2 if needed)

### Context

When ADR-006 closed the door on a JS plugin surface, we left open: what if some org-specific behaviour genuinely needs to *run code*, not just read templates? Today the only such case is the Redmine-issue enrichment (which shells out to `lwr issue view <id> --json`).

### Decision (deferred)

If the need arises, add a `config.enrichment_command` key (a single shell-out template like `"lwr issue view {ref} --json"`) that replaces today's hardcoded `lwr` call. The output is fed back into `threads --json` and the doctor `integration.enrichment` check.

### Reasoning

- Keeps the core data-driven (no JS plugin surface — ADR-006 still holds)
- Lets a fork point to anything that emits JSON (`gh`, `jira`, custom scripts)
- Until then: `lib/redmine.js` is the org-specific code, and that's acceptable

### Status

Not implemented in v0.1.0 because there's no second org / second tracker to support yet. Captured here so a future implementer doesn't redesign it from scratch.

---

## ADR-010: Don't request the `chat.memberships` write scope for DM creation
**Date:** 2026-05-31 · **Status:** **Superseded by ADR-013 (2026-05-31)** — the friction this ADR accepted ("open a DM in Chat once") turned out to be a real blocker for the agentic UX, so we added the write scope. Kept for context.

### Context

`dm <user> "<msg>"` would ideally work even when no DM space with `<user>` exists yet. Creating a DM space requires the `chat.memberships` *write* scope, which we don't currently request.

### Decision

Request only the **readonly** memberships scope. If `findDirectMessage` returns 404, error with a clear hint: "Open a DM in Chat once, then retry."

### Reasoning

Requesting an additional write scope forces every user through another consent screen on auth and grants more authority than the tool generally needs. The friction of "open a DM in Chat once" is one-time per recipient; we judge that's better than the broader scope grant.

### Consequences

- **+** Smaller token authority footprint
- **+** Less scary consent screen on install
- **−** First-time DM to a person isn't a single step from lwchat
- This is **revisitable** in v0.2 if real usage shows the friction is too high — add the scope, re-auth users (one-time), and ship.

---

## ADR-011: Annotation-based member name resolution (not `spaces.members.list`)
**Date:** 2026-05-26 · **Status:** **Fully superseded by ADR-014 (2026-05-31)** — annotation scraping was removed entirely. ADR-012 had kept it as a fallback layer; ADR-014 deleted it once we confirmed the fallback never fires in our Workspace and was adding ~15s to every warm. Kept for historical context.

### Context

`@mention` resolution needs a `name → users/<id>` map per space. The official endpoint is `chat.spaces.members.list` — but with **user OAuth** (which we use), it **does not return `displayName` for members**. It returns only `users/<id>`. Display names are only populated under app authentication (a service account).

### Decision

Build the member map by scanning past messages for USER_MENTION annotations and reading the name out of `argumentText[startIndex : startIndex + length]`. Cache the result in `~/.lwchat/cache/members.json` with a 24 h TTL.

### Reasoning

- Service-account auth would unlock `displayName` but requires Workspace admin to set up domain-wide delegation and complicates `dm`/`post` semantics
- Annotation scraping requires no extra scope or admin action and gives us the names actually used in chat (i.e. the names people would type after `@`)
- The known gap (people who have *never* been @mentioned aren't in the map) is acceptable — those people don't appear when an agent or user is composing a mention anyway

### Consequences

- **+** Works with stock user OAuth, no admin involvement
- **+** Names are the user-facing names exactly as Chat renders them
- **−** Cold-start: empty map until the cache is built. Mitigated by background build on `members refresh` or first `reply`
- **−** Coverage gap as noted above. Documented, not a blocker

---

## ADR-012: Add `directory.readonly` scope; layered name resolver
**Date:** 2026-05-31 · **Status:** Accepted

### Context

`dm <name>` had two compounding limitations that surfaced when trying to DM Akshay K P:

1. **`spaces.members.list` returns no `displayName` under user OAuth** — empirically confirmed. So the official roster API gave us the right *set* of users in a space but no names to identify them with.
2. **Annotation scraping (ADR-011) only covered people @mentioned in recent messages.** Akshay had never been mentioned, so he was invisible to the name lookup even though he's an active org member.

The People API `people:batchGet` with `personFields=names,emailAddresses` was tested — without the directory scope, it returns only `resourceName` + `etag`, no name fields. Useless for resolution at our scopes.

### Decision

Request **`https://www.googleapis.com/auth/directory.readonly`** in addition to the existing scopes. This unlocks:

- **People API `people:searchDirectoryPeople`** — org-wide name search (powers `lwchat directory <query>`).
- **People API `people:batchGet`** — returns real `displayName` values for `users/<id>` lookups (powers `members` and `read` sender resolution).

Implement a **layered resolver** (`resolveUserRef` for `dm`, `buildSpaceMemberMap` for member maps), in order from most-authoritative to weakest:

1. Already a `users/<id>` → use as-is.
2. Contains `@` → email alias, `users/<email>`.
3. **Directory API search/batch** (org-wide, with names) — needs `directory.readonly`.
4. **Annotation cache** (ADR-011) — free fallback for users not in the directory (Chat apps, external members).
5. Bare `users/<id>` — last-resort fallback so the map entry still exists.

`getMemberMap` now treats `spaces.members.list` as the *source of truth for membership* (cheap, complete) and fills in names via the resolver above. This is the inverse of the v0.1.x behaviour, where annotations were both source-of-truth AND name source.

### Reasoning

The user told us explicitly: "if you think any other permission is needed just tell me." Re-shaping the design around a missing scope when a one-line addition solves the underlying problem is the wrong trade. The user-facing benefit (DM by name to anyone in the org, complete member maps, real sender names everywhere) is large; the cost is one extra consent screen and a slightly broader read authority.

`directory.readonly` is a **read-only** scope — it only grants visibility into the user's existing Workspace directory. No write authority added.

### Consequences

- **+** `dm <name>` finds anyone at the org, not just people we've cached
- **+** `members` returns the *real* roster with real names — Akshay K P appears even without annotations
- **+** `read` sender names populate correctly from a clean install (no need to wait for the annotation cache to warm)
- **+** New `lwchat directory <query>` command for org-wide lookup independent of spaces
- **−** Re-auth required after upgrade (we're in dev, accepted)
- **−** Slightly larger consent screen — but Workspace internal apps typically grant this automatically

### What this didn't change

- Annotation cache (ADR-011) stays as fallback layer 4 — still useful for Chat apps and external members who aren't in the org directory.
- The cache file shape (`members.json`) didn't change; only how it's populated.

---

## ADR-013: Add `chat.memberships` (write) scope; auto-create DM spaces
**Date:** 2026-05-31 · **Status:** Accepted · **Supersedes:** ADR-010

### Context

ADR-010 (same day) decided **against** requesting `chat.memberships` (write) — the rationale being that "open a DM in Chat once" is acceptable one-time friction. Almost immediately, while testing the new layered DM resolver, the friction landed: the agentic UX of `lwchat dm <new-person>` failing with a "go to Chat first" error breaks the entire promise of single-step command execution. The user invoked the standing rule ("if a scope solves it, just ask") and asked us to add the write scope.

### Decision

Request **`https://www.googleapis.com/auth/chat.memberships`** (write — note the absence of `.readonly`). This unlocks `spaces.setup` so a brand-new 1:1 DM space can be created when one doesn't exist.

Implement `getOrCreateDmSpace(userId)` in `chat-api.js`:

1. `findDirectMessage(userId)` → return on 200.
2. On 404 → `spaces.setup` with `spaceType: DIRECT_MESSAGE` and the target user as the sole membership → return that.

`cmdDm` now calls `getOrCreateDmSpace` directly. The "no existing DM, open in Chat first" error path is gone.

### Reasoning

- ADR-010's accepted friction turned out to be a real blocker for agent UX, not just a minor inconvenience.
- The write scope is narrowly scoped to membership management (joining/leaving spaces, creating direct messages). It doesn't grant the ability to delete messages, read content beyond what other scopes allow, or modify other users' state.
- We're in dev with a single user — re-auth cost is zero. For the eventual public release, "re-auth on upgrade" is a one-time message in the CHANGELOG.

### Consequences

- **+** `lwchat dm <anyone>` is now a single command end-to-end; no Chat UI step
- **+** Aligns with the agentic-tool design principle ("commands should complete in one invocation")
- **−** Consent screen is one line longer; broader authority requested
- **−** Re-auth required after upgrade (CHANGELOG note in v0.1.2)
- ADR-010 stays in the file as historical context, marked superseded.

---

## ADR-014: Remove annotation-scrape name resolution; pre-warm member rosters at login
**Date:** 2026-05-31 · **Status:** Accepted · **Supersedes:** ADR-011 (fully)

### Context

ADR-012 added `directory.readonly` and made the People API Directory the primary name source. ADR-011's annotation-scrape (`buildMemberMap`) was kept as a fallback for users not in the org directory.

Two observations made the fallback dead weight in practice:

1. **Every member of every space at Linways is in the org directory.** The fallback never fires in real use.
2. **The fallback is expensive** — ~10 paginated message-list calls per space (~1000 messages scanned just to read names from `USER_MENTION` annotations). When `lwchat warm` pre-fetches 7 spaces, this added ~15s of unnecessary network work even though Directory had already returned every name.

A separate observation: **member rosters are stable.** New members get added "once in a while" (the user's words). Holding the cache for a day is overcautious; we can hold it for a week.

### Decision

1. **Delete `buildMemberMap`** from `lib/chat-api.js` entirely (and remove from the exports). `buildSpaceMemberMap` now consults only `listAllMembers` (real roster) + `peopleBatchGet` (Directory names) + bare `users/<id>` fallback.
2. **Pre-warm every configured space's member map at login** via `warmMemberCaches`, parallel API + single race-safe write. Surface progress (`Warming members for N space(s)… done · X member(s) in Ys`).
3. **`lwchat warm`** — public-facing entry point to the same routine; lets the user re-warm without re-auth (e.g. after `cache clear` or after a new colleague joins).
4. **Race fix in the warm path** — concurrent `getMemberMap` calls each read members.json, modified, and saved → last-writer-wins lost data. `warmMemberCaches` now does one read, parallel API work, single write.
5. **Bump TTLs to 7 days** for both `members.json` rosters and `directory_cache` search results. Member lists rarely change; aggressive expiration only forced redundant work.
6. **Extend `lwchat cache show` / `cache clear`** to cover all three caches (thread / members / directory) so the user always has a single command to inspect or reset everything.

### Reasoning

- Removing `buildMemberMap` cuts ~30 lines, deletes a known race-prone code path, and shaves ~15s off the warm flow.
- Pre-warm at login keeps the agentic UX promise: every command after first auth runs cache-hot.
- 7-day TTL is honest about how stable the data actually is. Login auto-warms; `warm` is the manual refresh path.

### Consequences

- **+** Login takes a few seconds longer (one-time, with progress); every subsequent command is cache-hot.
- **+** Code is meaningfully simpler — the resolver is 4 layers but layer 4 is a tiny lookup against the same Directory-sourced data, not a separate scrape.
- **+** Race condition (silent data loss when warming concurrently) eliminated.
- **−** lwchat without `directory.readonly` (admin-disabled Workspace or a personal Google account) no longer gets name resolution at all. **Documented limitation; revisitable** — the public-core trim can re-introduce the annotation path behind a config flag if it ships to orgs that lock down directory access. For Linways, every member is in the directory, so this case never occurs.
- **−** TTL bump means a colleague who joins today won't be findable by `dm <name>` until the user runs `lwchat warm`. Acceptable: the message has a clear path to refresh (`lwchat warm`), and login auto-warms.

---

## ADR-015: Bundle OAuth `client_id` + `client_secret`; PKCE for defense-in-depth
**Date:** 2026-06-01 · **Status:** Accepted

### Context

Through ADR-011 → ADR-014 the auth flow was UX-correct (`lwchat auth login --client-id <id> --client-secret <secret>`) but required every new user to walk through 5+ Google Cloud Console screens (create project, enable APIs, configure consent screen, create Desktop OAuth client, configure the Chat API tab) before they could even start. Asking an AI agent to walk a human through Cloud Console for a "just install this tool" request burns most of the agentic-install goodwill we were trying to capture.

gcloud, gh, doppler, supabase, and basically every CLI that talks to a SaaS API ships with a bundled OAuth client. The user types one command and a browser opens. The catch for Google specifically: the "Desktop app" client type still requires `client_secret` in the token exchange — Google has no PKCE-only public-client flow for native apps the way GitHub does. So either we ship both `client_id` AND `client_secret`, or we keep asking users to BYO Cloud project.

### Decision

1. **Bundle `DEFAULT_CLIENT_ID` and `DEFAULT_CLIENT_SECRET`** from the Linways Workspace project (`lwchat-498010`, Internal consent screen) directly in [`lib/auth.js`](../lib/auth.js). `cmdAuthLogin` falls back to these when `--client-id` / `--client-secret` aren't passed.
2. **Keep `--client-id` / `--client-secret` as an override.** Anyone forking lwchat outside Linways, or wanting to isolate quota / abuse exposure to their own Cloud project, can still pass them explicitly.
3. **Add PKCE (RFC 7636, S256) on top of the bundled secret.** One pair per login attempt: `code_challenge` in the authorize URL, `code_verifier` in the token exchange. The verifier never leaves the lwchat process — it lives in memory for the ~30 seconds the flow takes, then gets garbage-collected.
4. **Document the security model publicly** in [`SECURITY.md`](../SECURITY.md) so a stranger seeing the embedded secret on GitHub immediately knows it's deliberate, not leaked, with the gcloud/gh precedent right there.
5. **Add scanner allowlists** ([`.gitguardian.yaml`](../.gitguardian.yaml), [`.gitleaks.toml`](../.gitleaks.toml)) that match only the two known intentional values. Never broadly suppress `lib/auth.js` — a real secret added there later should still trigger.

### Reasoning

- **Why bundling is OK.** Google's own native-app OAuth doc says: *"Although the client_secret is generally considered confidential, the client_secret for installed applications is not."* The real security boundary is the loopback redirect URI: only a process running on the same machine as the consenting user can complete the flow.
- **Why PKCE matters MORE once the secret is public.** An attacker who has the embedded secret AND intercepts an authorization code (e.g., via a compromised browser extension or a malicious redirect handler) could otherwise redeem it. PKCE closes that hole: redemption now also requires the per-attempt `code_verifier` that only the original lwchat process held in memory.
- **Why Internal consent screen.** No "unverified app" warning for `@linways.com` users; no need for Google's CASA security review (which is required for sensitive scopes like `directory.readonly` + `chat.memberships` on External consent screens). Forks for other orgs would create their own External or Internal client depending on their context — that's exactly what the `--client-id` / `--client-secret` override is for.
- **Why allowlist by value, not by path.** A `lib/auth.js`-wide suppression would hide a real future leak (a misplaced secret in some new code path). Matching only the two known intentional values keeps the scanner useful for everything else.

### Consequences

- **+** Install UX collapses from 5+ Cloud Console screens to `lwchat auth login`. Agent-driven installs no longer need to walk a user through the consent screen flow.
- **+** PKCE is in place even if Google later changes Desktop-app policy to allow secret-less flows — we'd just drop the `client_secret` parameter and ship a minor release.
- **+** SECURITY.md gives auditors and curious readers a clear "this is intentional" signal with citations, instead of leaving them to guess.
- **−** Linways's Cloud project is now the OAuth front door for every install. Quota and any abuse-related suspension flow to one place. Mitigation: Cloud Console quota alerts and a rotation runbook (both follow-ups — see ROADMAP).
- **−** Two persistent GitHub Security alerts (Google OAuth Client ID + Client Secret), dismissed as "won't fix — intentional" but visible to every contributor onboarding to the repo. SECURITY.md is the explanation surface.
- **Note:** if a fork rolls its own Cloud project and forgets to override the defaults via `--client-id` / `--client-secret`, they'll silently authenticate against Linways's project. Worth a follow-up callout in DEVELOPMENT.md for fork authors.

---

## ADR-016: Server-side Chat search first; scan as fallback
**Date:** 2026-11-23 · **Status:** Accepted

### Context

`find` and `search` were built on the belief that Google Chat has no server-side message search, so both paged `spaces.messages.list` newest-first per space. Old dormant threads were unreachable without `index --deep`. Measured on 2026-11-23 for Redmine #133321 with an empty thread cache: `lwchat find` failed after **7m11s**, while the company Claude Google Chat connector found the thread in ~35s through Google's search. The API has `spaces.messages.search` (GA): `POST /v1/spaces/-/messages:search` with a free-text `filter` (plus `createTime`, `sender.name`, `space.name` clauses), `pageSize` ≤ 100. It needs `chat.messages` or `chat.messages.readonly`, which lwchat already requests.

### Decision

1. `searchMessages(filter, {pageSize, pageToken, orderBy})` in `lib/chat-api.js`.
2. `find` (`resolveLocations` → `findLocations`) runs `searchLocations` first: quoted issue id, ≤3 pages, keep hits in configured spaces, verify the thread root carries the issue URL (root hit parsed directly, reply hits via `getThreadRoot` + `thread-roots.json`), collect every space. Locations record `found_by`.
3. `search` runs server-side search first, re-applies the substring match, and reports `method: "chat_search" | "scan"` in `--json`.
4. The page-by-page scan stays as the fallback in both commands when search finds nothing or errors.

### Reasoning

- One indexed call beats tens of paged calls per space, and reaches any age. #133321 now resolves in ~1.6s cold.
- Search is blind to messages from Chat apps/bots, Chat-app DMs, blocked users and muted spaces. Redmine notifications posted by a bot are a real case, so the scan cannot be removed.
- Re-checking the substring keeps `search` semantics stable whichever method ran.
- No new scope, no dependency (ADR-001).

### Consequences

- **+** `find` on a cold cache: 7m11s not-found → ~1.6s found (#133321). `index --deep` is no longer needed for human-posted threads.
- **+** `search` covers full history instead of the last `page_limit` pages.
- **−** Fallback triggers only on an *empty* search. If an issue has a human thread in one space and a bot-only thread in another, `find` returns just the human one. Resolved by ADR-018 (`--scan` + `complete` flag).
- **−** Search POST is not retried on 5xx (only 429), matching the write-safety rule in `fetchWithRetry`; a 5xx simply falls back to the scan.
- **−** Search hits only spaces in the configured scope (`default_spaces`), so aliases stay usable by `read`/`reply`.

---

## ADR-017: Space catalog for reads; allowed list for scans and writes
**Date:** 2026-11-24 · **Status:** Accepted

### Context

With server-side search (ADR-016) a read no longer costs one scan per space, so limiting reads to the hand-configured `default_spaces` only hides results. The user is in 160 spaces (64 named spaces, 65 DMs, 31 group chats), while 33 were configured. Writes are different: an agent must never post into a space the user didn't choose.

### Decision

1. **Catalog** — `spaces sync` pages `spaces.list` (all types) into `cache/spaces.json`; find/search refresh it when older than 24h, best effort.
2. **Allowed list = `default_spaces`** — no new key. `spaces allow|disallow` resolve against the catalog (exact alias/id/name, else a unique substring; ambiguity returns candidates) and edit `default_spaces`, ensuring a `config.spaces` alias exists. `spaces add/remove` keep working.
3. **Scope rules** — server-side search reads the whole catalog (DMs/group chats per `search_include_dms`, default `true`); `--allowed-only` narrows to the allowed list. The scan fallback and `redmine_spaces` learning stay on allowed spaces. Results carry `allowed: true|false`.
4. **Writes** — `reply`/`post` refuse non-allowed spaces with a `spaces allow` hint. `dm` to a person is unchanged.
5. **No silent allow** — only explicit commands change the list; each change appends `{time, action, alias, id, source}` to `~/.lwchat/space-changes.ndjson`.

### Reasoning

- Reads are cheap now; writes are the risk. Separating "can see" from "can post" gives agents full recall without widening where they can speak.
- Reusing `default_spaces` keeps every existing config, `spaces add`, and the scan cost model unchanged.
- The change log lives outside `cache/` so `cache clear` never erases the audit trail.
- Unnamed DMs are aliased `dm-<id>`: naming them by member would cost one `members.list` per DM on every sync.

### Consequences

- **+** `find`/`search` find threads in spaces the user never configured, flagged `allowed: false`.
- **+** Agents can widen the allowed list at runtime with `--json` commands, and the user can audit it.
- **−** Catalog-wide `search` can be flooded by a busy non-allowed group chat (e.g. a bot audit chat); use `--allowed-only` or `--spaces`.
- **−** With all 160 spaces in scope the `space.name` clause exceeds the 1000-char filter limit, so catalog-wide search filters scope client-side.
- **−** `search --json` `scope` is `"catalog"` (a string) for the default scope, not the alias array.
- **−** `dm-<id>` aliases are not human-friendly; agents should resolve DMs by person with `dm <user>`.

---

## ADR-018: `find` is search-only by default; `--scan` opts into the slow complete lookup
**Date:** 2026-11-24 · **Status:** Accepted

### Context

After ADR-016, `find` skipped the scan whenever search found anything. Search never returns threads a bot started, so an issue with a human-started thread in space A and a *Redmine Notifier* thread in space B (with no human reply mentioning the issue id) silently lost B, breaking the old "reports every space" promise. Always running the scoped `redmine_spaces` scan after a search hit restores it, but measured cold for #133321 it took **68–70s** on one run and **6m18s** on another (Chat API page latency ~2s), against **~1.7s** for search alone.

### Decision

The user chose a flag plus a hint over always scanning:

1. Default `find` (and `read`/`digest`/`reply`): search only. If search found ≥1 location and no scan ran, the result is `complete: false` with a `hint` naming `lwchat find <id> --scan`; the human output prints the hint as one line.
2. `--scan`: search, then the scoped `redmine_spaces` scan (allowed spaces, minus those search covered), merged with `mergeLocations`; `complete: true`. It bypasses a fresh cache.
3. Zero search hits (or a search error): the full scan fallback runs as before; `complete: true`.
4. Locations store `scan_ran`; `complete` is computed from them (`isComplete`), so a cached search-only result stays `complete: false` until a scan covers it. Search-only results never drop cached scan-only locations (existing cached-first merge).

### Reasoning

- The bot-only-in-another-space case is rare (no example found among sampled issues; bot threads seen were next to human ones in test spaces), so a 40–200× slowdown on every cold lookup is the wrong default.
- `complete: false` makes the gap explicit instead of silent, and tells an agent exactly what to run when completeness matters.

### Consequences

- **+** Cold `find` stays ~2s.
- **+** Callers can tell a possibly-partial answer from a complete one.
- **−** Agents must read `complete`; one that ignores it can miss a bot-started thread.
- **−** `--scan` time depends on Chat API latency (1–6+ minutes cold).

---

## ADR-019: Search-only for `search`, `inbox`, `standup` and `by`; scan kept for the bot/muted gap
**Date:** 2026-11-24 · **Status:** Accepted

### Context

After ADR-016/017, `inbox`, `standup` and `by` still paged `messages.list` space by space, and `search` fell back to that scan on zero hits. Baselines with the old code (2026-11-24): `inbox` (14 days) 62.6s (70.8s in an earlier run), `standup` (24h) 8.7s, `by --limit 20` 39.5s. Probing `spaces.messages.search` (read-only) showed:
- `annotations.user_mentions.user.name:<users/id>` works for **any** user id, not only `users/me` (so `mentions --user` can use it too).
- `sender.name = "users/<id>"` works; `sender.name:` does not.
- Every `createTime` clause is rejected with `400 Invalid filter query`, including the documented examples verbatim.
- Results come newest-first, with neighbours occasionally swapped by a few seconds (max displacement 1 in 100).

### Decision

1. `inbox`: phase 1 = one search on the mention filter for the user; phase 2 (read each candidate thread for `awaiting_reply`) unchanged.
2. `standup`: candidates = union of a `sender.name` search and a mention search (no cross-field OR in the API); bucket classification unchanged. DMs and group chats are always excluded, because the card goes to a shared webhook.
3. `by`: one `sender.name` search, stopping at `--limit` items.
4. `search`: server-side only; a search error fails the command; `method` stays `"chat_search"`.
5. Scope everywhere = `search`'s rules (`--space`, else catalog, `--allowed-only`).
6. Time windows client-side (`searchInScope` + `pageBeyondWindow`: stop after a page wholly an hour older than the cutoff; 20-page cap with a stderr warning).
7. The page-by-page scan remains only where search cannot answer: `find --scan` and `find`'s zero-hit fallback (bot-started threads), `index`/`index --deep`, `threads`, `read`.

### Reasoning

- Old-vs-new on the same windows: `inbox` 24 vs 27 threads (21 both); the 3 old-only were all posted by the *Redmine Notifier* bot (`users/114022495153014004089`), the 6 new-only were in spaces the old scan never covered (it only scanned the learned `redmine_spaces`). `standup` 3 vs 3 (1 old-only = the same bot post; 1 new-only in a space outside `redmine_spaces`). `by`: identical 20 messages.
- Nothing missed was a human message, so the scan's cost (minutes, rate limits) buys only bot mentions, which Redmine already records.

### Consequences

- **+** `inbox` ~9× faster, `by` ~25× faster, `standup` ~2× faster, and all cover every space the user is in instead of the learned subset.
- **−** Mentions in bot / Chat-app posts and anything in muted spaces are invisible to `inbox`, `standup`, `by` and `search`.
- **Accepted (user decision, 2026-11-24):** *Redmine Notifier* bot mentions are intentionally not covered by `inbox`/`standup`, and there is no `--include-bots` option; for assignment notices use Redmine (`lwr`) instead.
- **−** Time windows depend on result ordering; a page cap bounds very large windows.
- **−** `search` can no longer find partial words the index doesn't match.
- **`mentions`:** `--user <id>` uses the same mention-filter search (7 days: 34.8s → 4.6s; 24 → 28 groups, the 3 old-only from the Redmine Notifier bot). Without `--user` (everyone's mentions) it **keeps the scan**: the `annotations.user_mentions.user.name:"users/*"` wildcard is accepted but is not "any mention" — over the same 7 days it returned 1,079 groups vs 1,640 from the scan, missing 616 mostly human-written mentions.

---

## ADR-020: Release status and audit from thread hashtags
**Date:** 2026-11-24 · **Status:** Accepted

### Context

The team tracks releases with hashtags in issue threads and checks for stuck items by hand in a "Daily #qa_release vs #prod_release Audit" group chat. A read-only sample of 1,743 tagged messages (90 days) showed: developers post `#qa_release`/`#prod_release` (one developer) or `#movedToQa`/`#movedToProduction` (most others, in several casings); QA posts `#tested` (also `#Tested`, `#TESTED`) and `#reopened` (also `#Reopened`, `#re-opened`). `#Test` heads QA "Test Note" messages, and `#verified` is used both for "QA passed" and "bug confirmed". Most `#qa_release`/`#prod_release` occurrences are top-level report messages in two group chats, not release signals. No `#reopen`, `#failed` or `#qa_failed` usage was found.

### Decision

1. Reuse standup's vocabulary (`SIGNAL_TARGETS` / `hasSignal` in `lib/standup.js`); it already covers every variant found. `#Test` and `#verified` are not signals.
2. `lib/release.js` (pure): events from messages; a state machine where the latest tag wins, a `#qa_release` after `#tested`/`#prod_release` or a `#reopened` counts as a reopen; mismatch rules against Redmine status and git; stuck rules (`awaiting_qa`, `awaiting_prod` after `--stale-days`, `reopened` at any age).
3. `release-status <issue>`: thread(s) via `find`, Redmine via `lwr`, git via `config.release_repos` (local refs only, `release_branches` default `ams-qa`/`master-v4`; a branch "contains" the issue if a commit on it mentions the id or a branch named after the id is an ancestor).
4. `release-audit`: server-side search for the tags in `--days` across named spaces (never DMs/group chats, which excludes the report chats), threads mapped to issues via their roots, state computed from the whole thread. `--card` and `cron` reuse the standup card builder (now taking a section order/titles) and a shared `manageCron` helper.

### Reasoning

- Data, not guesses: the existing vocabulary matched every variant in the sample; the two ambiguous tags are excluded rather than mis-read.
- Counting only threads rooted in a Redmine issue removes the report-chat noise without a sender blocklist.
- `--days` is the search window and `--stale-days` the stuck threshold, so "stuck for 2 days" can be evaluated inside a 14-day window.

### Consequences

- **+** `release-status 133321` reproduces the hand-checked timeline in ~1.7s; the 14-day audit covers 121 issues in ~25s.
- **−** Issues whose last tag is older than `--days` are not audited; widen the window.
- **−** Git answers depend on local refs (no fetch).
- **−** Tags posted by bots are invisible to the audit (search limitation).

---

## How to add a new ADR

1. Bump the number (ADR-012, etc.).
2. Capture **Context** (what problem), **Decision** (what we chose), **Reasoning** (why), and **Consequences** (good and bad).
3. Mark **Status**: `Accepted`, `Deferred`, `Superseded by ADR-NNN`, or `Rejected`.
4. **Never delete** an ADR. If overturned, write a new one referencing the old one and mark the old one `Superseded`.

ADRs are how a future Claude session knows what was deliberate vs what was an accident.

---

## ADR-021: `drive.readonly` scope for `lwchat doc`
**Date:** 2026-12-15 · **Status:** Accepted

### Context
Redmine issues link requirement docs. The one that prompted this (#134588) is an uploaded `.docx` (`?rtpof=true&sd=true` in the URL), not a native Google Doc. The Docs API (`documents.readonly`, the narrower scope) rejects uploaded Office files, so it can't cover them.

### Decision
Add `https://www.googleapis.com/auth/drive.readonly`. Native Docs → `files.export` (Markdown, plain-text fallback); `.docx` → `files.get?alt=media` + a small zip/XML text extractor in `lib/docs.js` (`node:zlib`, ADR-001 holds). Output is text only; other MIME types error clearly.

### Consequences
- **+** Works with the user's own permissions: Drive 404s anything they can't open.
- **+** One scope covers both doc kinds, and Sheets/Slides export later.
- **−** Broader grant than the Docs API: read access to the user's whole Drive. Mitigated by read-only + Internal consent screen (no external users). Nothing in lwchat lists or searches Drive — it only fetches a file id it is given.
- **−** Existing users re-run `lwchat auth login` once; the Drive API must be enabled on the OAuth client's Cloud project.
- **−** `.docx` extraction drops images, hyperlinks, headers/footers and comments.

---

## ADR-022: `documents` scope for creating and editing Docs
**Date:** 2026-12-15 · **Status:** Accepted

### Context
Reading docs (ADR-021) isn't enough; the user wants to create and modify them from the CLI/agent.

### Decision
Add `https://www.googleapis.com/auth/documents` and expose `lwchat doc create|append|write|replace|batch`. Considered `drive.file` + `documents` and full `drive`:
- `documents` alone covers create, append, overwrite, replace and arbitrary `batchUpdate` on any native Doc the user can edit. `drive.file` would only add placing/moving files in Drive folders and sharing, which nothing here needs — not requested (least privilege).
- Full `drive` would also allow editing uploaded `.docx` in place; rejected as the largest grant. A `.docx` is copied into a native Doc instead (`doc <url> | doc create --stdin`).
Markdown is translated to Docs requests locally (no reliance on Drive's markdown import); `doc batch` is the escape hatch for everything else. `append`/`write` send `requiredRevisionId` so a concurrent edit aborts instead of being overwritten.

### Consequences
- **+** Edits run as the user: Google enforces their edit rights, and Docs version history can undo `write`.
- **+** `--dry-run` shows the exact requests before anything is sent; SKILL.md tells agents to confirm first (same stance as Chat posting).
- **−** The token can now modify any Doc the user can edit, not just read. Mitigated by the Internal consent screen and the confirm-first rule; revoke at myaccount.google.com/permissions.
- **−** New docs land in the Drive root (no `--folder`); no nested lists/tables in the markdown subset.
- **−** Existing users re-run `lwchat auth login` once more; the Docs API must be enabled on the OAuth client's Cloud project.

