import { loadConfig, saveConfig, loadIndex, saveIndex, clearIndex, loadThreadRoots, saveThreadRoots, loadMembers, saveMembers, loadSpaceCatalog, saveSpaceCatalog, appendSpaceChange, createBackup, restoreBackup, listBackups, deleteBackup, ME_FILE, DATA_DIR, TOKENS_FILE, CRON_DIR } from "./config.js";
import { cronSchedule, installJob, jobStatus, removeJob } from "./cron.js";
import { listSpaces, listAllSpaces, listMessages, searchMessages, listThreadMessages, getLastThreadMessage, getThreadRoot, sendMessage, postToSpace, postToWebhook, uploadAttachment, downloadAttachmentMedia, findDirectMessage, getOrCreateDmSpace, paginateMessages, resolveMentions, getMe, listAllMembers, searchDirectory, peopleBatchGet } from "./chat-api.js";
import { login, importFromGws, requireAuth, tokenCommand, DEFAULT_CLIENT_ID, DEFAULT_CLIENT_SECRET } from "./auth.js";
import { extractIssueId, getIssue, hasLwr } from "./redmine.js";
import { generateMe } from "./me.js";
import { readDoc, createDoc, appendDoc, writeDoc, replaceInDoc, batchDoc } from "./docs.js";
import { humanAge, fail, spacesToScan, chatThreadUrl, redmineIssueUrl } from "./util.js";
import { appendFooter, threadHasOptOut, stripAutoFooter } from "./optout.js";
import { phraseFilter, hitSpaceId, threadCandidates, withSpaceScope, scopedFilter, mentionFilter, senderFilter, pageBeyondWindow, mergeLocations, scanPlan, isComplete, incompleteHint } from "./chat-search.js";
import { DM_TYPES, buildCatalog, allowedIds, aliasById, resolveSpace, readScope, writeGuard, updateAllowed } from "./space-catalog.js";
import { classifyThread, BUCKET_ORDER, BUCKET_LABELS } from "./standup.js";
import { collectMentions, resolveRange, istWindow } from "./mentions.js";
import { buildStandupCard } from "./standup-card.js";
import { releaseEvents, releaseState, releaseMismatches, stuckReason, issueIdPattern, AUDIT_ORDER, AUDIT_TITLES } from "./release.js";
import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, access, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, parse, resolve } from "node:path";

// --- module constants ---

const DEFAULT_CACHE_TTL_SECONDS = 300; // thread-location cache freshness (s)
// Member rosters and the org directory rarely change (one new colleague every
// few weeks at most), so we hold these caches for a week. Login auto-warms,
// and `lwchat warm` / `lwchat cache clear` cover the manual refresh path.
const MEMBERS_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const DIRECTORY_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

function out(data, json) {
  if (json) {
    console.log(JSON.stringify(data, null, 2));
  }
}

// --- auth ---

async function cmdAuthLogin(args) {
  // login still runs the OAuth dance and writes tokens.json — that's the
  // bootstrap that mints the refresh token a user then moves into their
  // vault. Once the hook is set, the file on disk is dead weight.
  if (tokenCommand()) {
    console.error(
      "Note: $LWCHAT_TOKEN_COMMAND is set and takes precedence — API calls use it, not tokens.json.",
    );
    if (existsSync(TOKENS_FILE)) {
      console.error(`      ${TOKENS_FILE} is redundant; you can delete it once the broker is verified.`);
    }
  }

  if (args.includes("--import-gws")) {
    await importFromGws();
    console.log("Imported credentials from gws CLI.");
    await afterLogin();
    return;
  }

  // Pull a value-flag without the indexOf-returns-(-1)-into-args[0] footgun:
  // args.indexOf("--client-id") + 1 would silently consume args[0] when the
  // flag is absent. Explicit -1 check is the safe form.
  const popFlagValue = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };

  // No flags → bundled Linways defaults. --client-id / --client-secret stay
  // available as an explicit override for power users running their own
  // Cloud project (e.g. anyone forking lwchat outside Linways).
  const clientId = popFlagValue("--client-id") ?? DEFAULT_CLIENT_ID;
  const clientSecret = popFlagValue("--client-secret") ?? DEFAULT_CLIENT_SECRET;

  await login(clientId, clientSecret);
  console.log("Authenticated successfully.");
  await afterLogin();
}

// After a successful login, build me.md and auto-configure spaces if empty.
async function afterLogin() {
  try {
    const result = await generateMe({ autoConfig: true });
    console.log(`Wrote me.md — ${result.spaceCount} space(s), ${result.configuredCount} configured.`);
  } catch (e) {
    console.error(`(me.md generation skipped: ${e.message})`);
  }
  await warmMemberCaches({ quiet: false });
}

// Pre-warm members.json for every configured space.
//
// API work runs in parallel; the file write happens **once** at the end so
// concurrent saves can't race-clobber each other (a real bug that surfaced
// the first time multiple spaces tried to update the cache simultaneously).
// Best effort: a single space failing doesn't block login or the others.
async function warmMemberCaches({ quiet = false } = {}) {
  const config = await loadConfig();
  const aliases = Object.keys(config.spaces || {});
  if (aliases.length === 0) return { spaces: 0, warmed: 0, failed: 0, totalMembers: 0, durationMs: 0 };

  const t0 = Date.now();
  if (!quiet) process.stdout.write(`Warming members for ${aliases.length} space(s)… `);

  // Single read up front so each parallel branch sees the same baseline.
  const membersData = await loadMembers();
  if (!membersData.spaces) membersData.spaces = {};

  const settled = await Promise.allSettled(
    aliases.map(async (alias) => {
      const spaceId = config.spaces[alias];
      if (!spaceId) return { spaceId: null, map: new Map() };
      const map = await buildSpaceMemberMap(spaceId);
      return { spaceId, map };
    })
  );

  const fulfilled = settled.filter((r) => r.status === "fulfilled");
  let totalMembers = 0;
  const now = new Date().toISOString();
  for (const r of fulfilled) {
    if (!r.value.spaceId) continue;
    membersData.spaces[r.value.spaceId] = {
      members: Object.fromEntries(r.value.map),
      updated_at: now,
    };
    totalMembers += r.value.map.size;
  }
  // One save covers every space — no race.
  await saveMembers(membersData);

  const failed = settled.length - fulfilled.length;
  const durationMs = Date.now() - t0;

  if (!quiet) {
    const tail = failed ? ` (${failed} failed)` : "";
    console.log(`done · ${totalMembers} member(s) across ${fulfilled.length} space(s) in ${Math.round(durationMs / 100) / 10}s${tail}`);
  }

  return { spaces: aliases.length, warmed: fulfilled.length, failed, totalMembers, durationMs };
}

async function cmdAuthStatus(json) {
  try {
    await requireAuth();
    if (json) {
      out({ ok: true, authenticated: true }, true);
    } else {
      console.log("Authenticated.");
    }
  } catch (e) {
    if (json) {
      out({ ok: false, authenticated: false, error: e.message }, true);
    } else {
      console.log(`Not authenticated: ${e.message}`);
    }
  }
}

// --- doctor ---

// One-shot runtime self-test. Mirrors `lwr doctor`: surfaces what's working
// and what's not across runtime, config, auth, network, and me.md. Each check
// is {name, category, status: ok|warn|fail|skip, message, hint?}. Exits
// non-zero if any check fails so CI/agents can react.
async function cmdDoctor(json) {
  const checks = [];
  const add = (c) => checks.push(c);

  // 1. Runtime
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  add({
    name: "runtime.node",
    category: "Runtime",
    status: nodeMajor >= 18 ? "ok" : "fail",
    message: `Node ${process.versions.node}`,
    hint: nodeMajor >= 18 ? undefined : "Node >= 18 required",
  });

  let dataDirWritable = false;
  try {
    await access(DATA_DIR, fsConstants.W_OK);
    dataDirWritable = true;
  } catch {
    // not writable / missing
  }
  add({
    name: "runtime.dataDir",
    category: "Runtime",
    status: dataDirWritable ? "ok" : "fail",
    message: dataDirWritable ? `${DATA_DIR} writable` : `${DATA_DIR} not writable/missing`,
    hint: dataDirWritable ? undefined : "Run `node install.mjs install`",
  });

  // 2. Config
  let config = null;
  let configuredCount = 0;
  try {
    config = await loadConfig();
    configuredCount = Object.keys(config.spaces || {}).length;
    add({
      name: "config.file",
      category: "Config",
      status: "ok",
      message: `config.json readable · ${configuredCount} space(s) configured`,
      hint: configuredCount === 0 ? "Add spaces: `lwchat spaces sync` then `lwchat spaces allow <alias>`" : undefined,
    });
  } catch (e) {
    add({ name: "config.file", category: "Config", status: "fail", message: `config.json error: ${e.message}` });
  }

  // 3. Auth — where the token comes from, and whether it actually works
  const brokerCmd = tokenCommand();
  const hasTokens = existsSync(TOKENS_FILE);
  const tokenSource = brokerCmd ? "command" : hasTokens ? "file" : "none";
  add({
    name: "auth.tokenSource",
    category: "Auth",
    status: tokenSource === "none" ? "fail" : "ok",
    message:
      tokenSource === "command"
        ? "$LWCHAT_TOKEN_COMMAND (minted per invocation, never stored)"
        : tokenSource === "file"
          ? "tokens.json present"
          : "no token source",
    hint:
      tokenSource === "none"
        ? "Run `lwchat auth login`, or set $LWCHAT_TOKEN_COMMAND to a broker command"
        : tokenSource === "command" && hasTokens
          ? "tokens.json is redundant while the hook is set — you can delete it"
          : undefined,
    details: { tokenSource },
  });

  let accessToken = null;
  if (tokenSource !== "none") {
    try {
      accessToken = await requireAuth();
      add({
        name: "auth.token",
        category: "Auth",
        status: "ok",
        // The broker path performs no refresh — it has no refresh token and
        // needs none, so don't claim one happened.
        message: brokerCmd ? "access token minted by broker command" : "access token refreshed",
      });
    } catch (e) {
      add({
        name: "auth.token",
        category: "Auth",
        status: "fail",
        message: brokerCmd
          ? `broker command failed: ${e.message}${e.stderr ? ` — ${e.stderr}` : ""}`
          : `token refresh failed: ${e.message}`,
        hint: brokerCmd
          ? "Run the command yourself: `echo $LWCHAT_TOKEN_COMMAND`"
          : "Re-authenticate: `lwchat auth login`",
      });
    }
  } else {
    add({ name: "auth.token", category: "Auth", status: "skip", message: "skipped (no token source)" });
  }

  // 4. Network + identity (one call validates connectivity AND auth)
  if (accessToken) {
    try {
      const me = await getMe();
      if (me && me.email) {
        add({
          name: "network.chat",
          category: "Network",
          status: "ok",
          message: `Google API reachable · ${me.name || me.email}`,
        });
      } else {
        add({
          name: "network.chat",
          category: "Network",
          status: "warn",
          message: "reachable but identity unavailable (People API empty)",
        });
      }
    } catch (e) {
      add({
        name: "network.chat",
        category: "Network",
        status: "fail",
        message: `Google API call failed: ${e.message}`,
      });
    }
  } else {
    add({ name: "network.chat", category: "Network", status: "skip", message: "skipped (auth not ready)" });
  }

  // 5. me.md freshness
  if (existsSync(ME_FILE)) {
    const ageMs = Date.now() - statSync(ME_FILE).mtimeMs;
    const ageDays = ageMs / 86_400_000;
    add({
      name: "context.me",
      category: "Context",
      status: ageDays > 30 ? "warn" : "ok",
      message: `me.md present (${humanAge(ageMs)})`,
      hint: ageDays > 30 ? "Stale — refresh with `lwchat me --refresh`" : undefined,
    });
  } else {
    add({
      name: "context.me",
      category: "Context",
      status: "warn",
      message: "me.md not generated",
      hint: "Run `lwchat me --refresh`",
    });
  }

  // 6. Redmine integration (optional)
  add({
    name: "integration.lwr",
    category: "Integration",
    status: hasLwr() ? "ok" : "skip",
    message: hasLwr() ? "lwr on PATH — Redmine enrichment available" : "lwr not found — Redmine enrichment disabled",
  });

  const summary = checks.reduce(
    (acc, c) => ({ ...acc, [c.status]: (acc[c.status] || 0) + 1 }),
    { ok: 0, warn: 0, fail: 0, skip: 0 }
  );

  if (json) {
    out({ ok: summary.fail === 0, checks, summary }, true);
  } else {
    const icon = { ok: "✓", warn: "⚠", fail: "✗", skip: "↷" };
    let lastCat = "";
    for (const c of checks) {
      if (c.category !== lastCat) {
        console.log(`\n${c.category}`);
        lastCat = c.category;
      }
      console.log(`  ${icon[c.status]} ${c.message}`);
      if (c.hint) console.log(`      → ${c.hint}`);
    }
    console.log(`\n${summary.ok} ok · ${summary.warn} warn · ${summary.fail} fail · ${summary.skip} skip`);
  }

  if (summary.fail > 0) process.exitCode = 1;
}

// --- me ---

async function cmdMe(args, json) {
  const refresh = args.includes("--refresh") || !existsSync(ME_FILE);

  if (refresh) {
    const result = await generateMe({ autoConfig: false });
    if (json) {
      out({ ok: true, refreshed: true, ...result }, true);
      return;
    }
    console.log(`Refreshed me.md — ${result.spaceCount} space(s), ${result.configuredCount} configured.`);
    console.log("");
  }

  const content = await readFile(ME_FILE, "utf8");
  if (json) {
    if (!refresh) out({ ok: true, path: ME_FILE, content }, true);
  } else {
    console.log(content);
  }
}

// --- spaces ---

// --- space catalog ---

const CATALOG_TTL_MS = 24 * 60 * 60 * 1000;

// Page every space the user is in (all types) into cache/spaces.json.
async function syncSpaceCatalog(config) {
  const previous = (await loadSpaceCatalog()).spaces || [];
  const spaces = buildCatalog(await listAllSpaces(null), { configSpaces: config.spaces, previous });
  const catalog = { synced_at: new Date().toISOString(), spaces };
  await saveSpaceCatalog(catalog);
  return catalog;
}

// The catalog, re-synced when older than a day. Best effort: a refresh error
// keeps the cached (possibly empty) catalog and never fails the command.
async function freshCatalog(config) {
  const catalog = await loadSpaceCatalog();
  if (Date.now() - Date.parse(catalog.synced_at || "") < CATALOG_TTL_MS) return catalog;
  try {
    return await syncSpaceCatalog(config);
  } catch (e) {
    console.error(`lwchat: space catalog refresh failed (${e.message}); using cached catalog`);
    return catalog;
  }
}

// Read scope for search-backed reads: whole catalog by default, allowed list
// with --allowed-only; DMs/group chats follow config.search_include_dms.
async function searchScope(config, { allowedOnly = false } = {}) {
  const catalog = allowedOnly ? { spaces: [] } : await freshCatalog(config);
  return readScope(config, catalog.spaces, { allowedOnly, includeDms: config.search_include_dms !== false });
}

// Scope for a search-backed command: --space (config/catalog alias or raw id)
// wins; else the catalog (or the allowed list with --allowed-only).
// excludeDms drops DIRECT_MESSAGE / GROUP_CHAT spaces (standup, whose output
// can be posted to a team webhook, must never pull in private chats).
async function commandScope(config, { spaceAlias, allowedOnly = false, excludeDms = false } = {}) {
  if (spaceAlias) {
    const catalog = await freshCatalog(config);
    const hit = catalog.spaces.find((e) => e.alias === spaceAlias);
    const id = config.spaces[spaceAlias] || hit?.id || (spaceAlias.startsWith("spaces/") ? spaceAlias : null);
    return new Map(id ? [[id, spaceAlias]] : []);
  }
  if (!excludeDms) return searchScope(config, { allowedOnly });
  const catalog = allowedOnly ? { spaces: [] } : await freshCatalog(config);
  const scope = readScope(config, catalog.spaces, { allowedOnly, includeDms: false });
  const dmIds = new Set(catalog.spaces.filter((e) => DM_TYPES.has(e.spaceType)).map((e) => e.id));
  for (const id of dmIds) scope.delete(id);
  return scope;
}

// Server-side search hits for `filter` within `scope` (Map id → alias),
// newest first. The API rejects createTime clauses, so the time window is
// applied here: hits older than cutoffMs are dropped, and paging stops after a
// page wholly before the window, after maxPages, or once enough(hits) is true.
// Returns { hits: [{ m, spaceId, alias }], truncated }.
async function searchInScope(filter, scope, { cutoffMs = 0, maxPages = 20, enough } = {}) {
  const f = withSpaceScope(filter, scope.keys());
  const hits = [];
  let pageToken;
  let pages = 0;
  do {
    const res = await searchMessages(f, { pageToken });
    pages++;
    const msgs = (res.results || []).map((r) => r.message);
    for (const m of msgs) {
      const spaceId = hitSpaceId(m);
      if (!scope.has(spaceId) || Date.parse(m.createTime) < cutoffMs) continue;
      hits.push({ m, spaceId, alias: scope.get(spaceId) || spaceId });
    }
    pageToken = res.nextPageToken;
    if (pageBeyondWindow(msgs, cutoffMs) || enough?.(hits)) pageToken = null;
  } while (pageToken && pages < maxPages);
  const truncated = Boolean(pageToken);
  if (truncated) console.error(`lwchat: search stopped after ${maxPages} pages; older results not included`);
  return { hits, truncated };
}

async function cmdSpaces(json) {
  const config = await loadConfig();
  const catalog = await freshCatalog(config);
  const allowed = allowedIds(config);
  const aliases = aliasById(config, catalog.spaces);
  const rows = catalog.spaces.map((e) => ({ ...e, alias: aliases[e.id], allowed: allowed.has(e.id) }));
  // Allowed spaces missing from the catalog (left the space, or never synced).
  const known = new Set(rows.map((r) => r.id));
  for (const alias of spacesToScan(config)) {
    const id = config.spaces[alias];
    if (id && !known.has(id)) rows.push({ id, alias, displayName: null, spaceType: null, lastActiveTime: null, allowed: true, in_catalog: false });
  }

  if (json) {
    out({ ok: true, synced_at: catalog.synced_at, count: rows.length, allowed_count: rows.filter((r) => r.allowed).length, spaces: rows }, true);
    return;
  }
  const allowedRows = rows.filter((r) => r.allowed);
  const others = rows.filter((r) => !r.allowed && !DM_TYPES.has(r.spaceType));
  const dmCount = rows.filter((r) => !r.allowed && DM_TYPES.has(r.spaceType)).length;
  console.log(`Allowed spaces (${allowedRows.length}) — search, scan and post:`);
  for (const r of allowedRows) console.log(`  ${r.alias} → ${r.displayName || r.id}`);
  console.log(`\nOther spaces (${others.length}) — search only:`);
  for (const r of others) console.log(`  ${r.alias} → ${r.displayName || r.id}`);
  console.log(`\n+ ${dmCount} DM / group chat(s) not allowed (see --json).`);
  console.log(`Catalog synced ${catalog.synced_at || "never"}. Allow one with: lwchat spaces allow <alias>`);
}

async function cmdSpacesSync(json) {
  const config = await loadConfig();
  const catalog = await syncSpaceCatalog(config);
  const allowed = allowedIds(config);
  const byType = {};
  for (const e of catalog.spaces) byType[e.spaceType] = (byType[e.spaceType] || 0) + 1;
  const allowedCount = catalog.spaces.filter((e) => allowed.has(e.id)).length;
  if (json) {
    out({ ok: true, synced_at: catalog.synced_at, count: catalog.spaces.length, by_type: byType, allowed_count: allowedCount }, true);
  } else {
    console.log(`Synced ${catalog.spaces.length} spaces (${Object.entries(byType).map(([t, n]) => `${n} ${t}`).join(", ")}); ${allowedCount} allowed.`);
  }
}

// allow / disallow: resolve against the catalog, edit default_spaces, log it.
async function cmdSpacesAllowance(query, action, json) {
  const config = await loadConfig();
  const catalog = await freshCatalog(config);
  const r = resolveSpace(query, { config, catalog: catalog.spaces });
  if (r.error) fail(r.error, { candidates: r.candidates }, json);

  const { id } = r.entry;
  const alias = aliasById(config, catalog.spaces)[id] || r.entry.alias;
  const wasAllowed = allowedIds(config).has(id);
  if (action === "allow") config.spaces[alias] = id;
  config.default_spaces = updateAllowed(config, alias, action);
  const changed = wasAllowed !== (action === "allow");
  if (changed) {
    await saveConfig(config);
    await appendSpaceChange({ action, alias, id });
    await refreshMeQuiet();
  }
  if (json) {
    out({ ok: true, action, alias, id, displayName: r.entry.displayName, spaceType: r.entry.spaceType, allowed: action === "allow", changed }, true);
  } else {
    const verb = action === "allow" ? "Allowed" : "Disallowed";
    console.log(changed ? `${verb}: ${alias} → ${id}` : `No change: ${alias} was already ${action === "allow" ? "allowed" : "not allowed"}.`);
  }
}

// Best-effort me.md refresh after config changes; never throws.
async function refreshMeQuiet() {
  try {
    await generateMe({ autoConfig: false });
  } catch {
    // ignore — me.md will refresh on next `lwchat me --refresh`
  }
}

async function cmdSpacesAdd(alias, spaceId, json) {
  const config = await loadConfig();
  config.spaces[alias] = spaceId;
  if (!config.default_spaces.includes(alias)) {
    config.default_spaces.push(alias);
  }
  await saveConfig(config);
  await appendSpaceChange({ action: "add", alias, id: spaceId });
  await refreshMeQuiet();
  if (json) {
    out({ ok: true, added: { alias, spaceId } }, true);
  } else {
    console.log(`Added: ${alias} → ${spaceId}`);
  }
}

async function cmdSpacesRemove(alias, json) {
  const config = await loadConfig();
  const removedId = config.spaces[alias];
  delete config.spaces[alias];
  config.default_spaces = config.default_spaces.filter((s) => s !== alias);
  await saveConfig(config);
  await appendSpaceChange({ action: "remove", alias, id: removedId || null });
  await refreshMeQuiet();
  if (json) {
    out({ ok: true, removed: alias }, true);
  } else {
    console.log(`Removed: ${alias}`);
  }
}

async function cmdSpacesFetch(json) {
  const result = await listSpaces();
  const spaces = result.spaces || [];
  await refreshMeQuiet();

  if (json) {
    out({ ok: true, spaces: spaces.map((s) => ({ id: s.name, name: s.displayName, type: s.spaceType, threading: s.spaceThreadingState })) }, true);
  } else {
    console.log("Available Google Chat spaces:\n");
    for (const s of spaces) {
      console.log(`  ${s.displayName}`);
      console.log(`    ID: ${s.name}`);
      console.log(`    Type: ${s.spaceType} | Threading: ${s.spaceThreadingState || "N/A"}\n`);
    }
    console.log(`Add with: lwchat spaces add <alias> <space_id>`);
  }
}

// --- find ---

async function cmdFind(issueId, json, { allowedOnly = false, scan = false } = {}) {
  const locations = await resolveLocations(issueId, { allowedOnly, scan });
  const aliases = Object.keys(locations);
  const allowed = allowedIds(await loadConfig());
  for (const loc of Object.values(locations)) loc.allowed = allowed.has(loc.space);

  if (aliases.length === 0) {
    // Residual blind spot: search can't see bot/app posts or muted spaces, and
    // the fallback scan only reaches threads active within the scan window.
    fail(
      `Issue #${issueId} not found in any configured space`,
      { hint: "Chat search found nothing (it can't see bot/Chat-app posts or muted spaces) and the recent-activity scan missed it. A dormant thread like that needs `lwchat index --deep` once to backfill historical roots, then retry." },
      json
    );
  }

  const complete = isComplete(locations);
  const hint = complete ? undefined : incompleteHint(issueId);
  if (json) {
    out({
      ok: true,
      issue_id: issueId,
      count: aliases.length,
      complete,
      ...(hint ? { hint } : {}),
      locations: aliases.map((a) => locations[a]),
    }, true);
  } else {
    const word = aliases.length === 1 ? "space" : "spaces";
    console.log(`Issue #${issueId} found in ${aliases.length} ${word}:`);
    for (const alias of aliases) {
      const e = locations[alias];
      console.log(`  • ${alias}${e.allowed ? "" : " (not allowed: search-only, no posting)"} — thread ${e.thread}`);
      console.log(`    ${e.first_message}`);
    }
    if (aliases.length > 1) {
      console.log(`\nFor read/reply, use --space <alias> to target one.`);
    }
    if (hint) console.log(`\n${hint}`);
  }
  return locations;
}

// --- read ---

const READ_TARGET_KINDS = new Set(["issue", "thread", "space", "dm", "person"]);

function aliasBySpaceId(config) {
  return Object.fromEntries(Object.entries(config.spaces || {}).map(([alias, id]) => [id, alias]));
}

function messageTail(messageName) {
  const tail = String(messageName || "message").split("/messages/").pop() || "message";
  return sanitizeFilename(tail, "message");
}

function spaceTail(spaceId) {
  return sanitizeFilename(String(spaceId || "space").replace(/^spaces\//, ""), "space");
}

function readAttachmentDir(attachment, outDir) {
  if (outDir) return expandHomePath(outDir);
  return join(tmpdir(), "lwchat", spaceTail(attachment.space), messageTail(attachment.message_name));
}

function analysisKindForAttachment(attachment) {
  const contentType = attachment.content_type || "";
  if (/^audio\//i.test(contentType)) return "transcript";
  if (/^image\//i.test(contentType)) return "image_path";
  if (/^(application\/pdf|text\/|application\/json|text\/csv|application\/vnd\.google-apps\.)/i.test(contentType)) return "document_path";
  return null;
}

async function personNameForUserId(userId) {
  try {
    const people = await peopleBatchGet([userId]);
    return people.get(userId)?.name || null;
  } catch {
    return null;
  }
}

async function resolveReadTarget(input, { asHint, spaceAlias, scan = false } = {}) {
  const config = await loadConfig();
  const aliasById = aliasBySpaceId(config);
  const as = asHint ? String(asHint).toLowerCase() : null;
  if (as && !READ_TARGET_KINDS.has(as)) {
    throw new Error(`Invalid --as '${asHint}'. Expected one of: issue, thread, space, dm, person.`);
  }

  const resolveThread = (threadName) => {
    if (!/^spaces\/[^/]+\/threads\/[^/]+$/.test(threadName || "")) {
      throw new Error(`Invalid thread name: '${threadName}'. Expected spaces/<id>/threads/<id>.`);
    }
    const spaceId = threadName.slice(0, threadName.indexOf("/threads/"));
    return {
      kind: "thread",
      resolved_from: input,
      target: { space: spaceId, space_alias: aliasById[spaceId] || null, thread: threadName, user: null, user_name: null },
      threads: [{ space: spaceId, space_alias: aliasById[spaceId] || spaceId, thread: threadName }],
    };
  };

  const resolveSpace = (spaceInput) => {
    const spaceId = spaceInput.startsWith("spaces/") ? spaceInput : config.spaces?.[spaceInput];
    if (!spaceId) {
      throw new Error(`Unknown space '${spaceInput}'. Use a configured alias or spaces/<id>.`);
    }
    return {
      kind: "space",
      resolved_from: input,
      target: { space: spaceId, space_alias: aliasById[spaceId] || spaceInput, thread: null, user: null, user_name: null },
      space: spaceId,
      space_alias: aliasById[spaceId] || spaceInput,
    };
  };

  const resolveIssue = async (issueId) => {
    const locations = await resolveLocations(issueId, { scan });
    const aliases = Object.keys(locations);
    if (aliases.length === 0) throw new Error(`Issue #${issueId} not found in any configured space`);

    const selected = spaceAlias ? [locations[spaceAlias]].filter(Boolean) : aliases.map((alias) => locations[alias]);
    if (spaceAlias && selected.length === 0) {
      throw new Error(`Issue #${issueId} not found in space '${spaceAlias}' (available: ${aliases.join(", ")})`);
    }

    return {
      kind: "issue",
      resolved_from: input,
      target: {
        issue_id: String(issueId),
        space: selected.length === 1 ? selected[0].space : null,
        space_alias: selected.length === 1 ? selected[0].space_alias : null,
        thread: selected.length === 1 ? selected[0].thread : null,
        threads: selected.map((entry) => ({ space: entry.space, space_alias: entry.space_alias, thread: entry.thread })),
        user: null,
        user_name: null,
      },
      threads: selected,
    };
  };

  const resolveDm = async (userInput) => {
    let userId;
    try {
      userId = await resolveUserRef(userInput);
    } catch (e) {
      throw new Error(e.message);
    }
    if (!userId) {
      throw new Error(`Could not resolve '${userInput}' to a Chat user. Use an email, users/<id>, or run \`lwchat directory <name>\`.`);
    }
    const space = await findDirectMessage(userId);
    const userName = await personNameForUserId(userId);
    if (!space) {
      throw new Error(`No DM with ${userName || userId} yet — send one first with \`lwchat dm ${userInput} "..."\`.`);
    }
    return {
      kind: "dm",
      resolved_from: input,
      target: { space: space.name, space_alias: null, thread: null, user: userId, user_name: userName || userId },
      space: space.name,
      space_alias: null,
      user: userId,
      user_name: userName || userId,
    };
  };

  if (as === "thread") return resolveThread(input);
  if (as === "space") return resolveSpace(input);
  if (as === "issue") return resolveIssue(input);
  if (as === "dm" || as === "person") return resolveDm(input);

  if (/^spaces\/[^/]+\/threads\/[^/]+$/.test(input || "")) return resolveThread(input);
  if (/^spaces\/[^/]+$/.test(input || "")) return resolveSpace(input);
  if (/^\d+$/.test(input || "")) return resolveIssue(input);
  if (config.spaces?.[input]) return resolveSpace(input);
  return resolveDm(input);
}

async function mapReadMessages(spaceId, spaceAlias, rawMessages, { threadName = null } = {}) {
  const idToName = Object.fromEntries(await getMemberMap(spaceId));
  return [...(rawMessages || [])]
    .sort((left, right) => (left.createTime || "").localeCompare(right.createTime || ""))
    .map((m, messageIndex) => {
      const messageThread = m.thread?.name || threadName || null;
      return {
        sender: m.sender?.name,
        sender_name: idToName[m.sender?.name] || null,
        sender_type: m.sender?.type,
        text: stripAutoFooter(m.text),
        created: m.createTime,
        is_reply: m.threadReply || false,
        space: spaceId,
        space_alias: spaceAlias,
        thread: messageThread,
        message_name: m.name,
        attachments: (m.attachment || []).map((a, attachmentIndex) => normalizeChatAttachment(m, a, {
          spaceAlias,
          spaceId,
          threadName: messageThread,
          messageIndex,
          attachmentIndex,
          idToName,
        })),
      };
    });
}

function summarizeReadMessages(messages) {
  const participants = new Map();
  let firstTs = null;
  let lastTs = null;
  for (const message of messages) {
    if (message.sender) participants.set(message.sender, message.sender_name || message.sender);
    const ts = message.created;
    if (ts) {
      if (!firstTs || ts < firstTs) firstTs = ts;
      if (!lastTs || ts > lastTs) lastTs = ts;
    }
  }
  return { participants: [...participants.values()], first_activity: firstTs, last_activity: lastTs };
}

function readAttachmentSource(attachment) {
  return {
    space_alias: attachment.space_alias,
    space: attachment.space,
    thread: attachment.thread,
    message_name: attachment.message_name,
    message_created: attachment.message_created,
    sender: attachment.sender,
    sender_name: attachment.sender_name,
    attachment_name: attachment.attachment_name,
    content_name: attachment.content_name,
    content_type: attachment.content_type,
  };
}

async function transcribeDownloadedAttachment(attachment, downloadedPath, { force }) {
  const transcriptPath = transcriptionPathForAttachment(downloadedPath);
  if (existsSync(transcriptPath) && !force) {
    try {
      const cached = JSON.parse(await readFile(transcriptPath, "utf8"));
      return { ok: true, path: transcriptPath, from_cache: true, body: cached };
    } catch {
      // Fall through and regenerate a malformed/partial sidecar.
    }
  }

  const transcription = transcribeAudioFile(downloadedPath);
  if (!transcription.ok) return { ok: false, path: transcriptPath, from_cache: false, error: transcription.error };

  const body = {
    file: downloadedPath,
    profile: transcription.result.profile || null,
    text: transcription.result.text || "",
    source: readAttachmentSource(attachment),
    transcribed_at: new Date().toISOString(),
  };
  await writeFile(transcriptPath, JSON.stringify(body, null, 2));
  return { ok: true, path: transcriptPath, from_cache: false, body };
}

async function enrichReadAttachments(messages, { analyze = false, download = false, outDir, force = false } = {}) {
  if (!analyze && !download) return;

  const usedByDir = new Map();
  for (const message of messages) {
    for (const attachment of message.attachments) {
      const analysisKind = analyze ? analysisKindForAttachment(attachment) : null;
      const shouldDownload = download || !!analysisKind;
      if (!shouldDownload || !attachment.resource_name) continue;

      const targetDir = readAttachmentDir(attachment, outDir);
      await mkdir(targetDir, { recursive: true });
      let usedFilenames = usedByDir.get(targetDir);
      if (!usedFilenames) {
        usedFilenames = new Set();
        usedByDir.set(targetDir, usedFilenames);
      }
      const targetPath = uniqueAttachmentPath(targetDir, attachmentDownloadFilename(attachment), usedFilenames);
      const fromCache = existsSync(targetPath.path) && !force;

      if (!fromCache) {
        const media = await downloadAttachmentMedia(attachment.resource_name);
        await writeFile(targetPath.path, media.data);
      }

      attachment.downloaded_path = targetPath.path;
      attachment.downloaded_filename = targetPath.filename;
      attachment.downloaded_from_cache = fromCache;

      if (!analysisKind) continue;
      if (analysisKind === "transcript") {
        const transcription = await transcribeDownloadedAttachment(attachment, targetPath.path, { force });
        if (transcription.ok) {
          attachment.analysis = {
            kind: "transcript",
            content: transcription.body.text || "",
            path: transcription.path,
            profile: transcription.body.profile || null,
            from_cache: transcription.from_cache,
          };
        } else {
          attachment.analysis = { kind: "transcript", content: null, path: transcription.path, error: transcription.error };
        }
      } else {
        attachment.analysis = { kind: analysisKind, content: targetPath.path };
      }
    }
  }
}

async function summarizeSpaceRead(spaceId, { spaceAlias = null, limit = 30 } = {}) {
  const result = await listMessages(spaceId, { pageSize: limit, orderBy: "createTime desc" });
  const messages = await mapReadMessages(spaceId, spaceAlias, result.messages || []);
  return { messages, ...summarizeReadMessages(messages) };
}

async function summarizeThreadRead(spaceId, threadName, spaceAlias) {
  const result = await listThreadMessages(spaceId, threadName);
  const messages = await mapReadMessages(spaceId, spaceAlias, result.messages || [], { threadName });
  return { messages, ...summarizeReadMessages(messages) };
}

function printReadResult(result) {
  console.log(`Resolved '${result.resolved_from}' as ${result.kind}`);
  if (result.target.space_alias) console.log(`Space: ${result.target.space_alias} (${result.target.space})`);
  else if (result.target.space) console.log(`Space: ${result.target.space}`);
  if (result.target.thread) console.log(`Thread: ${result.target.thread}`);
  if (result.target.user_name) console.log(`User: ${result.target.user_name} (${result.target.user})`);
  if (result.target.issue_id) console.log(`Issue: #${result.target.issue_id}`);
  console.log(`${result.message_count} message(s)${result.first_activity ? ` · ${result.first_activity.split("T")[0]} → ${result.last_activity.split("T")[0]}` : ""}`);
  console.log(`People: ${result.participants.join(", ") || "—"}`);
  console.log("---");
  for (const message of result.messages) {
    const date = message.created?.split("T")[0] || "";
    const time = message.created?.split("T")[1]?.split(".")[0] || "";
    const prefix = message.is_reply ? "  ↳ " : "● ";
    const attachmentNote = message.attachments.length ? ` [${message.attachments.length} attachment(s)]` : "";
    console.log(`${date} ${time}  ${prefix}[${message.sender_name || "unknown"}] ${message.text || ""}${attachmentNote}`);
    for (const attachment of message.attachments) {
      const analysis = attachment.analysis?.kind === "transcript" && attachment.analysis.content
        ? ` · transcript: ${attachment.analysis.content.slice(0, 120)}`
        : attachment.downloaded_path
          ? ` · ${attachment.downloaded_path}`
          : "";
      console.log(`      attachment: ${attachment.content_name || "attachment"} (${attachment.content_type || "unknown"})${analysis}`);
    }
  }
}

async function cmdRead(targetArg, { spaceAlias, asHint, limit = 30, analyze = false, download = false, outDir, force = false, scan = false } = {}, json) {
  if (!targetArg) {
    fail("Usage: lwchat read <target> [--as space|thread|dm|person|issue] [--limit N] [--analyze] [--download] [--out <dir>]", null, json);
  }

  let resolved;
  try {
    resolved = await resolveReadTarget(targetArg, { asHint, spaceAlias, scan });
  } catch (e) {
    fail(e.message, null, json);
  }

  let messages = [];
  if (resolved.kind === "issue" || resolved.kind === "thread") {
    for (const thread of resolved.threads) {
      const summary = await summarizeThreadRead(thread.space, thread.thread, thread.space_alias);
      messages.push(...summary.messages);
    }
    messages.sort((left, right) => (left.created || "").localeCompare(right.created || ""));
  } else {
    const summary = await summarizeSpaceRead(resolved.space, { spaceAlias: resolved.space_alias, limit });
    messages = summary.messages;
  }

  await enrichReadAttachments(messages, { analyze, download, outDir, force });

  const activity = summarizeReadMessages(messages);
  const result = {
    ok: true,
    kind: resolved.kind,
    target: resolved.target,
    resolved_from: resolved.resolved_from,
    message_count: messages.length,
    participants: activity.participants,
    first_activity: activity.first_activity,
    last_activity: activity.last_activity,
    messages,
  };

  if (json) {
    out(result, true);
    return;
  }

  printReadResult(result);
}

// --- digest ---

// Fetch one thread and summarize it for digest's Redmine-enriched view. The
// generic read path uses summarizeThreadRead for the uniform target shape.
async function summarizeThread(spaceId, threadName, spaceAlias) {
  const result = await listThreadMessages(spaceId, threadName);
  const messages = result.messages || [];
  const idToName = Object.fromEntries(await getMemberMap(spaceId));

  const participants = new Map();
  let firstTs = null;
  let lastTs = null;
  for (const m of messages) {
    const id = m.sender?.name;
    if (id) participants.set(id, idToName[id] || id);
    const t = m.createTime;
    if (t) {
      if (!firstTs || t < firstTs) firstTs = t;
      if (!lastTs || t > lastTs) lastTs = t;
    }
  }

  return {
    space_alias: spaceAlias,
    thread: threadName,
    message_count: messages.length,
    participants: [...participants.values()],
    first_activity: firstTs,
    last_activity: lastTs,
    messages: messages.map((m, messageIndex) => ({
      sender: m.sender?.name,
      sender_name: idToName[m.sender?.name] || null,
      sender_type: m.sender?.type,
      text: stripAutoFooter(m.text),
      created: m.createTime,
      is_reply: m.threadReply || false,
      attachments: (m.attachment || []).map((a, attachmentIndex) => normalizeChatAttachment(m, a, {
        spaceAlias,
        spaceId,
        threadName,
        messageIndex,
        attachmentIndex,
        idToName,
      })),
    })),
  };
}

// One-stop brief for picking up an issue: merges the Redmine record (via lwr,
// best-effort) with the chat thread(s) — participants, activity window, and the
// full message timeline. Composes resolveLocations + listThreadMessages + lwr,
// so it inherits the warm-cache fast path.
async function cmdDigest(issueId, spaceAlias, json, { scan = false } = {}) {
  const locations = await resolveLocations(issueId, { scan });
  const aliases = Object.keys(locations);

  if (aliases.length === 0) {
    fail(`Issue #${issueId} not found in any configured space`, null, json);
  }

  let targets;
  if (spaceAlias) {
    if (!locations[spaceAlias]) {
      fail(`Issue #${issueId} not found in space '${spaceAlias}'`, { available: aliases }, json);
    }
    targets = [locations[spaceAlias]];
  } else {
    targets = aliases.map((a) => locations[a]);
  }

  // Redmine enrichment is best-effort: null when lwr isn't on PATH or the
  // issue can't be fetched. The chat brief stands on its own without it.
  const redmine = getIssue(issueId);

  const threads = [];
  for (const entry of targets) {
    threads.push(await summarizeThread(entry.space, entry.thread, entry.space_alias));
  }

  const totalMessages = threads.reduce((n, t) => n + t.message_count, 0);

  if (json) {
    out({ ok: true, issue_id: issueId, redmine, space_count: threads.length, total_messages: totalMessages, threads }, true);
    return;
  }

  console.log(`═══ Issue #${issueId} ═══`);
  if (redmine) {
    console.log(`  ${redmine.subject || "(no subject)"}`);
    const meta = [
      redmine.status && `status: ${redmine.status}`,
      redmine.assignee && `assignee: ${redmine.assignee}`,
      redmine.priority && `priority: ${redmine.priority}`,
      redmine.tracker && `tracker: ${redmine.tracker}`,
    ].filter(Boolean);
    if (meta.length) console.log(`  ${meta.join(" · ")}`);
  } else {
    console.log(`  (Redmine metadata unavailable — lwr not on PATH or issue not fetched)`);
  }
  console.log(`  Discussed in ${threads.length} space(s) · ${totalMessages} message(s)\n`);

  for (const t of threads) {
    console.log(`▼ ${t.space_alias} — ${t.message_count} msg(s), ${t.participants.length} participant(s)`);
    const span = t.first_activity ? `${(t.first_activity || "").split("T")[0]} → ${(t.last_activity || "").split("T")[0]}` : "";
    if (span) console.log(`  active: ${span}`);
    console.log(`  people: ${t.participants.join(", ") || "—"}`);
    console.log("  ---");
    for (const m of t.messages) {
      const date = m.created?.split("T")[0] || "";
      const time = m.created?.split("T")[1]?.split(".")[0] || "";
      const prefix = m.is_reply ? "  ↳ " : "● ";
      console.log(`  ${date} ${time}  ${prefix}[${m.sender_name || "unknown"}] ${m.text}`);
    }
    console.log("");
  }
}

// --- attachment helpers ---

function expandHomePath(inputPath) {
  if (inputPath === "~") return homedir();
  if (inputPath?.startsWith("~/")) return join(homedir(), inputPath.slice(2));
  return resolve(inputPath);
}

function sanitizeFilename(filename, fallback) {
  const cleaned = String(filename || fallback || "attachment")
    .replace(/[\\/\0?%*:|"<>]/g, "-")
    .replace(/\s+/g, "_")
    .trim();
  return cleaned && !/^\.+$/.test(cleaned) ? cleaned : fallback;
}

function uniqueAttachmentPath(targetDir, filename, usedFilenames) {
  const safeFilename = sanitizeFilename(filename, "attachment");
  const parsed = parse(safeFilename);
  let candidate = safeFilename;
  let counter = 2;

  while (usedFilenames.has(candidate)) {
    candidate = `${parsed.name}-${counter}${parsed.ext}`;
    counter += 1;
  }

  usedFilenames.add(candidate);
  return { filename: candidate, path: join(targetDir, candidate) };
}

function attachmentTimestampForFilename(attachment) {
  const created = attachment.message_created || "";
  const match = created.match(/^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})/);
  return match ? `${match[1]}T${match[2]}${match[3]}${match[4]}Z` : null;
}

function attachmentDownloadFilename(attachment) {
  const senderPrefix = sanitizeFilename(attachment.sender_name || attachment.sender || "unknown", "unknown");
  const timestamp = attachmentTimestampForFilename(attachment);
  const contentName = sanitizeFilename(attachment.content_name, "attachment");
  const extension = parse(contentName).ext;
  return `${[timestamp, senderPrefix].filter(Boolean).join("_")}${extension}`;
}

function transcriptionPathForAttachment(filePath) {
  const parsed = parse(filePath);
  return join(parsed.dir, `${parsed.name}_transcribed.json`);
}

function transcribeAudioFile(filePath) {
  try {
    const raw = execFileSync("voice-coder", ["analyze", filePath], {
      encoding: "utf8",
      timeout: 300_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, result: JSON.parse(raw) };
  } catch (error) {
    const stderr = error.stderr?.toString?.().trim();
    return { ok: false, error: stderr || error.message || "voice-coder transcription failed" };
  }
}

function normalizeChatAttachment(message, attachment, { spaceAlias, spaceId, threadName, messageIndex, attachmentIndex, idToName }) {
  const contentType = attachment.contentType || "";
  const contentName = attachment.contentName || `chat-attachment-${messageIndex + 1}-${attachmentIndex + 1}`;
  const resourceName = attachment.attachmentDataRef?.resourceName || null;
  const sender = message.sender?.name || null;
  return {
    space_alias: spaceAlias,
    space: spaceId,
    thread: threadName,
    sender,
    sender_name: idToName?.[sender] || null,
    message_name: message.name,
    message_created: message.createTime || null,
    attachment_name: attachment.name || null,
    content_name: contentName,
    content_type: contentType || null,
    source: attachment.source || null,
    resource_name: resourceName,
    is_audio: /^audio\//i.test(contentType),
  };
}

// --- inbox ---

// Morning triage: messages that @mention YOU across the spaces that host
// Redmine threads, grouped by thread/issue, flagged "awaiting your reply".
// Mentions are detected from the message USER_MENTION annotations (robust —
// the text only carries @DisplayName), bounded to a recent --days window via
// the createTime filter so it stays a couple of API pages per space.
async function cmdInbox(opts, json) {
  const { days = 14, spaceAlias, allowedOnly = false } = opts;
  const config = await loadConfig();

  const me = await getMe();
  const myId = me.userId;
  if (!myId) {
    fail("Could not determine your user id (People API).", null, json);
  }

  // Same scope rules as `search`: --space, else the catalog (--allowed-only →
  // the allowed list).
  const scope = await commandScope(config, { spaceAlias, allowedOnly });

  const cutoffMs = Date.now() - days * 86400000;

  // Reverse the issue->locations index into thread->issue, so a hit can name
  // its issue without re-scanning for the thread starter.
  const index = await loadIndex();
  const threadToIssue = {};
  for (const [issueId, locs] of Object.entries(index)) {
    for (const e of Object.values(normalizeLocations(locs))) {
      if (e.thread) threadToIssue[e.thread] = issueId;
    }
  }

  // Phase 1 — threads that mention me within the window (most recent mention
  // per thread), via one server-side search. Search can't see mentions in
  // messages posted by Chat apps/bots or in muted spaces.
  const candidates = new Map();
  const { hits } = await searchInScope(mentionFilter(myId), scope, { cutoffMs });
  for (const { m, spaceId, alias } of hits) {
    const thread = m.thread?.name;
    if (!thread) continue;
    const prev = candidates.get(thread);
    if (!prev || m.createTime > prev.latestMention) {
      candidates.set(thread, {
        space: spaceId,
        space_alias: alias,
        latestMention: m.createTime,
        mentionedBy: m.sender?.name,
        snippet: stripAutoFooter(m.text).replace(/\s+/g, " ").slice(0, 160),
      });
    }
  }

  // Phase 2 — for each candidate thread, fetch it to decide awaiting-reply
  // precisely (did I post after the latest mention?). Bounded by # of mentions.
  const nameMap = await aggregatedMemberMap();
  const items = await mapWithConcurrency([...candidates.entries()], async ([thread, c]) => {
    const res = await listThreadMessages(c.space, thread);
    const msgs = res.messages || [];
    let myLatest = null;
    let lastActivity = "";
    for (const m of msgs) {
      if (m.createTime > lastActivity) lastActivity = m.createTime;
      if (m.sender?.name === myId && (!myLatest || m.createTime > myLatest)) myLatest = m.createTime;
    }
    const issueId = threadToIssue[thread] || null;
    return {
      issue_id: issueId,
      space_alias: c.space_alias,
      thread,
      mentioned_by: nameMap.get(c.mentionedBy) || c.mentionedBy || "unknown",
      mention_time: c.latestMention,
      awaiting_reply: !myLatest || myLatest < c.latestMention,
      last_activity: lastActivity,
      snippet: c.snippet,
      redmine_status: issueId && hasLwr() ? (getIssue(issueId)?.status || null) : null,
    };
  });

  // Awaiting first, then most-recent mention first.
  items.sort((a, b) => {
    if (a.awaiting_reply !== b.awaiting_reply) return a.awaiting_reply ? -1 : 1;
    return (b.mention_time || "").localeCompare(a.mention_time || "");
  });

  const awaiting = items.filter((i) => i.awaiting_reply);

  if (json) {
    out({ ok: true, me: myId, window_days: days, count: items.length, awaiting_count: awaiting.length, items }, true);
    return;
  }

  console.log(`📥 Inbox — ${items.length} mention(s) in the last ${days} day(s) · ${awaiting.length} awaiting your reply\n`);
  if (items.length === 0) {
    console.log("Nothing mentioning you. 🎉");
    return;
  }
  const printItem = (i) => {
    const id = i.issue_id ? `#${i.issue_id}` : "(no issue)";
    const status = i.redmine_status ? ` ${i.redmine_status}` : "";
    const day = (i.mention_time || "").split("T")[0];
    console.log(`  ${id} [${i.space_alias}]${status}`);
    console.log(`    ${i.mentioned_by} mentioned you · ${day}`);
    console.log(`    "${i.snippet}"`);
  };
  if (awaiting.length) {
    console.log("⚠ AWAITING YOUR REPLY");
    awaiting.forEach(printItem);
    console.log("");
  }
  const replied = items.filter((i) => !i.awaiting_reply);
  if (replied.length) {
    console.log("✓ ALREADY REPLIED");
    replied.forEach(printItem);
  }
}

// Threads where someone was @mentioned, grouped by IST day.
async function cmdMentions({ userArg, spaceAliases, date, from, to, allowedOnly = false }, json) {
  const config = await loadConfig();
  let range;
  try { range = resolveRange({ date, from, to }); } catch (e) { fail(e.message, null, json); }
  const { startIso, endIso } = istWindow(range.from, range.to);

  let userId = null;
  if (userArg) {
    try { userId = await resolveUserRef(userArg); } catch (e) { fail(e.message, null, json); }
    if (userId && userId.includes("@")) {
      // Mention annotations carry numeric ids, never emails.
      const email = userId.slice("users/".length).toLowerCase();
      const { results } = await cachedDirectorySearch(email);
      userId = results.find((r) => (r.email || "").toLowerCase() === email && r.userId)?.userId || null;
      if (!userId) fail(`Could not resolve '${userArg}' to a Chat user id — pass the full name or users/<id>.`, null, json);
    }
    if (!userId) fail(`Could not resolve user '${userArg}'.`, null, json);
  }

  const index = await loadIndex();
  const threadToIssue = {};
  for (const [issueId, locs] of Object.entries(index)) {
    for (const e of Object.values(normalizeLocations(locs))) if (e.thread) threadToIssue[e.thread] = issueId;
  }

  let aliases;
  let messages = [];
  let threadSpace = {}; // thread -> { spaceId, alias }
  let truncated = [];
  let method;
  if (userId) {
    // One user: one server-side search on the mention annotation, across the
    // catalog (--spaces / --allowed-only narrow it). The API rejects createTime
    // clauses, so the window is applied here (newest-first paging stops after
    // a page wholly before it). Search can't see bot / Chat-app posts or muted
    // spaces.
    method = "chat_search";
    let scope;
    if (spaceAliases?.length) {
      const catalog = await freshCatalog(config);
      const ids = Object.fromEntries(catalog.spaces.map((e) => [e.alias, e.id]));
      scope = new Map(spaceAliases.map((a) => [config.spaces[a] || ids[a] || (a.startsWith("spaces/") ? a : null), a]).filter(([id]) => id));
    } else {
      scope = await commandScope(config, { allowedOnly });
    }
    aliases = spaceAliases?.length || allowedOnly ? [...scope.values()] : "catalog";
    const endMs = Date.parse(endIso);
    const { hits, truncated: cut } = await searchInScope(mentionFilter(userId), scope, { cutoffMs: Date.parse(startIso), maxPages: 100 });
    for (const { m, spaceId, alias } of hits) {
      if (Date.parse(m.createTime) >= endMs) continue;
      messages.push(m);
      if (m.thread?.name) threadSpace[m.thread.name] = { spaceId, alias };
    }
    if (cut) truncated.push("search");
  } else {
    // Everyone's mentions: the search API has no reliable "any mention" filter
    // (the users/* wildcard missed 616 of 1,640 human mentions in a 7-day test,
    // 2026-11-24), so this stays a page-by-page scan of the learned spaces.
    method = "scan";
    aliases = spaceAliases?.length ? spaceAliases
      : config.redmine_spaces?.length ? config.redmine_spaces : spacesToScan(config);
    aliases = aliases.filter((a) => config.spaces[a]);
    // Phase 1 — scan the window, collect mentions.
    await mapWithConcurrency(aliases, async (alias) => {
      const spaceId = config.spaces[alias];
      let pageToken, oldest;
      for (let page = 0; page < 300; page++) {
        const res = await listMessages(spaceId, {
          pageSize: 100, orderBy: "createTime desc", pageToken,
          filter: `createTime > "${startIso}" AND createTime < "${endIso}"`,
        });
        for (const m of res.messages || []) {
          messages.push(m);
          if (m.thread?.name) threadSpace[m.thread.name] = { spaceId, alias };
          oldest = m.createTime;
        }
        pageToken = res.nextPageToken;
        if (!pageToken) break;
        if (page === 299) {
          truncated.push(alias);
          console.error(`⚠ mentions: ${alias} hit the 300-page cap; mentions before ${oldest} may be missing — narrow the window`);
        }
      }
    });
  }
  const groups = collectMentions(messages, { userId });

  // Phase 2 — root + newest message once per unique thread.
  const names = await aggregatedMemberMap();
  const nameOf = (id) => names.get(id) || id || "unknown";
  const clean = (t) => stripAutoFooter(t || "").replace(/\s+/g, " ").trim().slice(0, 300);
  const threads = [...new Set(groups.map((g) => g.thread))];
  const info = {};
  await mapWithConcurrency(threads, async (thread) => {
    const { spaceId } = threadSpace[thread];
    const [root, last] = await Promise.all([getThreadRoot(spaceId, thread), getLastThreadMessage(spaceId, thread)]);
    info[thread] = { root, last };
  });

  const byDay = new Map();
  for (const g of groups) {
    const { spaceId, alias } = threadSpace[g.thread];
    const { root, last } = info[g.thread];
    const item = {
      mentioned_user: g.mentioned_user, mentioned_name: nameOf(g.mentioned_user),
      space_id: spaceId, space_alias: alias,
      thread: g.thread, thread_url: chatThreadUrl(g.thread),
      issue_id: threadToIssue[g.thread] || extractIssueId(root?.text, config.redmine_url_pattern) || null,
      title: clean(root?.text), title_by: nameOf(root?.sender?.name), thread_started_at: root?.createTime || null,
      last_message: clean(last?.text), last_message_by: nameOf(last?.sender?.name), last_message_at: last?.createTime || null,
      mentioned_by: g.mentioner_ids.map(nameOf), mention_count: g.mention_count,
      first_mention_at: g.first_mention_at, last_mention_at: g.last_mention_at,
    };
    if (!byDay.has(g.day)) byDay.set(g.day, []);
    byDay.get(g.day).push(item);
  }
  const days = [...byDay].map(([day, items]) => ({ day, items }));

  if (json) {
    out({ ok: true, from: range.from, to: range.to, timezone: "Asia/Kolkata", method, spaces: aliases, truncated, count: groups.length, days }, true);
    return;
  }
  console.log(`Mentions ${range.from}${range.to !== range.from ? ` → ${range.to}` : ""} (IST) — ${groups.length} thread-mention(s)\n`);
  for (const d of days) {
    console.log(`📅 ${d.day}`);
    for (const i of d.items) {
      const hhmm = new Date(Date.parse(i.last_mention_at) + 330 * 60000).toISOString().slice(11, 16);
      const who = userId ? "" : `${i.mentioned_name}: `;
      console.log(`  [${i.space_alias}] ${who}${i.title.slice(0, 80)} — mentioned by ${i.mentioned_by.join(", ")} · ${hhmm} IST`);
      console.log(`    ↳ ${i.last_message_by}: ${i.last_message.slice(0, 100)}`);
    }
    console.log("");
  }
}

// --- standup ---

// Resolve --webhook (an alias in config.standup_webhooks, or a raw https URL) to
// { url, alias }. Never echoes the URL — callers report the alias. Fails clearly
// when nothing resolves.
function resolveStandupWebhook(arg, config, json) {
  const hooks = config.standup_webhooks || {};
  if (arg) {
    if (/^https?:\/\//i.test(arg)) return { url: arg, alias: "(url)" };
    if (hooks[arg]) return { url: hooks[arg], alias: arg };
    fail(`No standup webhook alias '${arg}'. Configured: ${Object.keys(hooks).join(", ") || "(none)"}`, null, json);
  }
  const aliases = Object.keys(hooks);
  if (aliases.length === 1) return { url: hooks[aliases[0]], alias: aliases[0] };
  fail(
    `Specify --webhook <alias|url>. Configured aliases: ${aliases.join(", ") || "(none — add one to ~/.lwchat/config.json standup_webhooks)"}`,
    null, json,
  );
}

// Read-only standup report. Mirrors cmdInbox's two-phase scan but buckets each
// relevant thread by the team's chat conventions instead of awaiting/replied.
// A thread is relevant if, within the window, it @mentions me OR I posted in it
// (so my own #qa_release / #prod_release posts surface). See lib/standup.js for
// the classification rules. With --card, posts a cardsV2 to a Chat webhook.

// Resolve the standup target → { id, name }. --user via resolveUserRef
// (name/email/id); default = the logged-in user. THROWS on failure so a team
// loop can isolate per-member errors; single-user callers convert to fail().
async function resolveStandupTarget(userArg) {
  if (userArg) {
    const id = await resolveUserRef(userArg);
    if (!id) throw new Error(`Could not resolve user '${userArg}' (not found in the directory).`);
    const names = await aggregatedMemberMap();
    return { id, name: names.get(id) || userArg };
  }
  const me = await getMe();
  if (!me.userId) throw new Error("Could not determine your user id (People API).");
  return { id: me.userId, name: me.name || "you" };
}

// Standup card header lines for a target name + window. Title = just the name
// (the large card header); the date goes in a colored banner via `dateLabel`.
function buildStandupMeta(name, hours) {
  const today = new Date().toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
  return {
    title: name,
    subtitle: "Generated by lwchat",
    dateLabel: `${today} · last ${hours}h`,
  };
}

// Scan + classify one target's threads. Returns { buckets, reassignedAway, count }.
// No output, no posting — callers render text / post a card.
async function collectStandup(targetId, { hours, scope }, config) {
  const cutoffMs = Date.now() - hours * 3600000;
  const cutoff = new Date(cutoffMs).toISOString();

  const index = await loadIndex();
  const threadToIssue = {};
  for (const [issueId, locs] of Object.entries(index)) {
    for (const e of Object.values(normalizeLocations(locs))) {
      if (e.thread) threadToIssue[e.thread] = issueId;
    }
  }

  // Phase 1 — candidate threads: authored by target OR @mentions target, in
  // window. The API allows no OR across fields, so two searches, unioned.
  const candidates = new Map();
  const [sent, mentioned] = await Promise.all([
    searchInScope(senderFilter(targetId), scope, { cutoffMs }),
    searchInScope(mentionFilter(targetId), scope, { cutoffMs }),
  ]);
  for (const { m, spaceId, alias } of [...sent.hits, ...mentioned.hits]) {
    const thread = m.thread?.name;
    if (thread && !candidates.has(thread)) candidates.set(thread, { space: spaceId, space_alias: alias });
  }

  // Phase 2 — fetch + classify each candidate.
  const nameMap = await aggregatedMemberMap();
  const classified = await mapWithConcurrency([...candidates.entries()], async ([thread, c]) => {
    const res = await listThreadMessages(c.space, thread);
    const msgs = res.messages || [];
    const cls = classifyThread(msgs, targetId, cutoff);
    const root = msgs.reduce((a, b) => (!a || (b.createTime || "") < (a.createTime || "") ? b : a), null);
    const rootText = stripAutoFooter(root?.text || "").replace(/\s+/g, " ").trim();
    const issueId = threadToIssue[thread] || extractIssueId(rootText, config.redmine_url_pattern);
    const issue = issueId && hasLwr() ? getIssue(issueId) : null;
    const subject = issue?.subject || (rootText ? rootText.slice(0, 80) : null);
    return {
      bucket: cls.bucket,
      issue_id: issueId,
      issue_url: redmineIssueUrl(issueId, config.redmine_url_pattern),
      college: issue?.college || null,
      subject,
      space_alias: c.space_alias,
      thread,
      thread_url: chatThreadUrl(thread),
      redmine_status: issue?.status || null,
      snippet: stripAutoFooter(cls.snippet).replace(/\s+/g, " ").slice(0, 160),
      signal_time: cls.signalTime,
      signal_by: nameMap.get(cls.signalBy) || cls.signalBy || null,
    };
  });

  const buckets = Object.fromEntries(BUCKET_ORDER.map((k) => [k, []]));
  const reassignedAway = [];
  for (const it of classified) {
    if (it.bucket === null) reassignedAway.push(it);
    else buckets[it.bucket].push(it);
  }
  const byTimeDesc = (a, b) => (b.signal_time || "").localeCompare(a.signal_time || "");
  for (const k of BUCKET_ORDER) buckets[k].sort(byTimeDesc);
  reassignedAway.sort(byTimeDesc);
  const count = BUCKET_ORDER.reduce((n, k) => n + buckets[k].length, 0);
  return { buckets, reassignedAway, count };
}

async function cmdStandup(opts, json) {
  const { hours = 24, spaceAlias, card = false, webhook, user, team = false, allowedOnly = false } = opts;
  const config = await loadConfig();
  const scope = await commandScope(config, { spaceAlias, allowedOnly, excludeDms: true });

  if (team) return postTeamStandup({ hours, scope, card, webhook }, config, json);

  let target;
  try {
    target = await resolveStandupTarget(user);
  } catch (e) {
    return fail(e.message, null, json);
  }
  const { buckets, reassignedAway, count } = await collectStandup(target.id, { hours, scope }, config);

  if (card) {
    const { url, alias } = resolveStandupWebhook(webhook, config, json);
    const meta = buildStandupMeta(target.name, hours);
    const payload = buildStandupCard(buckets, meta);
    const res = await postToWebhook(url, payload);
    if (json) {
      out({ ok: true, posted: true, message_name: res.name || null, webhook: alias, count }, true);
    } else {
      console.log(`Posted standup card to ${alias} · ${count} thread(s)`);
      console.log(`Message: ${res.name || "(posted)"}`);
    }
    return;
  }

  if (json) {
    out({ ok: true, user: target.name, me: target.id, window_hours: hours, count, buckets, reassigned_away: reassignedAway }, true);
    return;
  }

  console.log(`🗓 Standup — ${target.name} · last ${hours}h · ${count} thread(s)\n`);
  if (count === 0 && reassignedAway.length === 0) {
    console.log("Nothing to report. 🎉");
    return;
  }
  const printItem = (i) => {
    const id = i.issue_id ? `#${i.issue_id}` : "(no issue)";
    const status = i.redmine_status ? ` ${i.redmine_status}` : "";
    const college = i.college ? ` · ${i.college}` : "";
    const subject = i.subject ? ` — ${i.subject}` : "";
    const day = (i.signal_time || "").split("T")[0];
    const who = i.signal_by ? `${i.signal_by} · ` : "";
    console.log(`  ${id}${college}${subject} [${i.space_alias}]${status}`);
    console.log(`    ${who}${day}`);
    if (i.thread_url) console.log(`    ${i.thread_url}`);
  };
  for (const k of BUCKET_ORDER) {
    if (!buckets[k].length) continue;
    console.log(BUCKET_LABELS[k]);
    buckets[k].forEach(printItem);
    console.log("");
  }
  if (reassignedAway.length) {
    const ids = reassignedAway.map((i) => (i.issue_id ? `#${i.issue_id}` : i.space_alias)).join(", ");
    console.log(`↪ Handed off (reassigned away): ${ids}`);
  }
}

// Batch run: a card per configured team member, to the resolved webhook.
// Per-member errors are isolated (one bad name doesn't abort the rest).
async function postTeamStandup({ hours, scope, card, webhook }, config, json) {
  const team = config.standup_team || [];
  if (!team.length) {
    return fail("standup_team is empty. Add members with `lwchat standup team add <who>`.", null, json);
  }
  // Resolve the webhook once (config error fails fast, not per-member).
  const hook = card ? resolveStandupWebhook(webhook, config, json) : null;
  const results = [];
  for (const member of team) {
    try {
      const target = await resolveStandupTarget(member);
      const { buckets, count } = await collectStandup(target.id, { hours, scope }, config);
      if (card) {
        const res = await postToWebhook(hook.url, buildStandupCard(buckets, buildStandupMeta(target.name, hours)));
        results.push({ user: target.name, ok: true, message_name: res.name || null, count });
      } else {
        results.push({ user: target.name, ok: true, count });
      }
    } catch (e) {
      results.push({ user: member, ok: false, error: e.message });
    }
  }
  const posted = results.filter((r) => r.ok).length;
  if (json) {
    out({ ok: true, team: team.length, posted, webhook: hook?.alias || null, results }, true);
    return;
  }
  const skipped = results.filter((r) => !r.ok);
  console.log(`Standup ${card ? "cards posted" : "collected"}: ${posted}/${team.length}`);
  for (const r of results.filter((x) => x.ok)) console.log(`  ✓ ${r.user} (${r.count})`);
  for (const r of skipped) console.log(`  ✗ ${r.user} — ${r.error}`);
}

// `standup team list|add|remove` — manage config.standup_team (agent-friendly).
// All three end by printing/returning the resulting team.
async function cmdStandupTeam(sub, arg, json) {
  const config = await loadConfig();
  config.standup_team = config.standup_team || [];
  if (sub === "add") {
    if (!arg) return fail("Usage: lwchat standup team add <name|email|users/id>", null, json);
    // Store the resolved display name so the same person can't be added twice
    // under different forms (name/email/id), and `remove <name>` matches what
    // `list` shows. resolveStandupTarget validates + canonicalizes.
    let target;
    try { target = await resolveStandupTarget(arg); } catch (e) { return fail(e.message, null, json); }
    if (!config.standup_team.includes(target.name)) config.standup_team.push(target.name);
    await saveConfig(config);
  } else if (sub === "remove") {
    if (!arg) return fail("Usage: lwchat standup team remove <member>", null, json);
    config.standup_team = config.standup_team.filter((m) => m !== arg);
    await saveConfig(config);
  } else if (sub && sub !== "list") {
    return fail(`Unknown: standup team ${sub}. Use list|add|remove.`, null, json);
  }
  if (json) { out({ ok: true, team: config.standup_team }, true); return; }
  console.log(config.standup_team.length ? config.standup_team.map((m) => `  • ${m}`).join("\n") : "(team empty)");
}

// `standup cron install|status|remove` — manage the Mon–Sat 10:00 schedule that
// runs `standup --team --card`. Agent-friendly; never hand-edits crontab.
// Shared `<feature> cron install|status|remove`. `args` is the lwchat command
// line the job runs; `validate(config)` returns an error string to refuse install.
async function manageCron({ job, label, sub, opts, args, validate }, json) {
  const logFile = `${CRON_DIR}/${job}.log`;
  if (sub === "install") {
    const config = await loadConfig();
    const problem = validate ? await validate(config) : null;
    if (problem) return fail(problem, null, json);
    const at = opts.at || "10:00";
    const days = opts.days || "mon-sat";
    let schedule;
    try { schedule = cronSchedule({ at, days }); } catch (e) { return fail(e.message, null, json); }
    const lwchatPath = process.argv[1]; // absolute path to the lwchat entry
    // The unattended run needs more than the bare cron environment to enrich
    // cards via `lwr`: the node/lwr bin dir on PATH, PLUS the session vars lwr
    // uses to read its API key from the OS keyring (XDG_RUNTIME_DIR + the D-Bus
    // session address). Use just the bin dir for PATH (the full interactive PATH
    // overflows crontab's line-length limit). NOTE: keyring access requires the
    // user to be logged into their desktop session at the scheduled time — see
    // recipes/standup.md.
    const binDir = process.execPath.slice(0, process.execPath.lastIndexOf("/"));
    const envParts = [`PATH="${binDir}:/usr/bin:/bin"`];
    for (const k of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
      if (process.env[k]) envParts.push(`${k}="${process.env[k]}"`);
    }
    const command = `${envParts.join(" ")} ${process.execPath} ${lwchatPath} ${args}`;
    let res;
    try { res = installJob({ job, schedule, command, logFile }); }
    catch (e) { return fail(e.message, null, json); }
    if (json) return out({ ok: true, installed: true, at, days, schedule, command: res.line, log: logFile }, true);
    console.log(`Scheduled ${label}: ${days} at ${at} (cron: ${schedule})`);
    console.log(`Logs: ${logFile}`);
    return;
  }
  if (sub === "status") {
    let st;
    try { st = jobStatus(job); } catch (e) { return fail(e.message, null, json); }
    if (json) return out({ ok: true, ...st, log: logFile }, true);
    console.log(st.installed ? `Installed: ${st.line}` : `${label[0].toUpperCase()}${label.slice(1)} cron not installed.`);
    return;
  }
  if (sub === "remove") {
    let r;
    try { r = removeJob(job); } catch (e) { return fail(e.message, null, json); }
    if (json) return out({ ok: true, removed: r.removed }, true);
    console.log(r.removed ? `Removed ${label} cron.` : `No ${label} cron to remove.`);
    return;
  }
  return fail(`Unknown: ${label} cron ${sub}. Use install|status|remove.`, null, json);
}

async function cmdStandupCron(sub, opts, json) {
  return manageCron({
    job: "standup", label: "standup", sub, opts, args: "standup --team --card",
    validate: (config) => {
      if (!(config.standup_team || []).length) return "standup_team is empty — add members first (`lwchat standup team add <who>`).";
      // The scheduled command posts cards, so a webhook must resolve. Validate
      // now (fails clearly on 0 or 2+ webhooks with no default) rather than
      // letting the unattended run fail silently into the log.
      resolveStandupWebhook(undefined, config, json);
      return null;
    },
  }, json);
}

// --- release status / audit ---

// Every message in a thread, oldest first (paged; threads can pass 100).
async function allThreadMessages(spaceId, threadName, maxPages = 10) {
  const messages = [];
  let pageToken;
  for (let page = 0; page < maxPages; page++) {
    const res = await listMessages(spaceId, { pageSize: 100, orderBy: "createTime asc", pageToken, filter: `thread.name = "${threadName}"` });
    messages.push(...(res.messages || []));
    pageToken = res.nextPageToken;
    if (!pageToken) break;
  }
  return messages;
}

// Is the issue's work merged into the QA / prod branch of each configured repo?
// A branch "contains" the issue when a commit on it mentions the issue id
// (Linways merge commits carry the branch name, e.g. enhancement/133321-…) or
// the tip of a branch named after the id is an ancestor. Local refs only (no
// fetch); origin/<branch> preferred over the local branch. null when no repos.
function gitReleaseCheck(issueId, config) {
  const repos = config.release_repos || [];
  if (!repos.length) return null;
  const branches = config.release_branches || { qa: "ams-qa", prod: "master-v4" };
  const pattern = issueIdPattern(issueId);
  const id = String(issueId).replace(/\D/g, "");
  const git = (repo, args) => {
    try { return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 20_000 }).trim(); }
    catch { return null; }
  };
  return repos.map((repo) => {
    const path = expandHomePath(repo);
    if (git(path, ["rev-parse", "--git-dir"]) === null) return { repo, error: "not a git repository" };
    const idBranches = (git(path, ["for-each-ref", "--format=%(refname)", `refs/heads/*${id}*`, `refs/remotes/*${id}*`]) || "").split("\n").filter(Boolean);
    const anyCommit = git(path, ["log", "--all", "-E", `--grep=${pattern}`, "-n1", "--format=%H"]);
    const related = Boolean(anyCommit) || idBranches.length > 0;
    const contains = (branch) => {
      const ref = git(path, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`]) ? `origin/${branch}`
        : git(path, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]) ? branch : null;
      if (!ref) return null;
      if (git(path, ["log", ref, "-E", `--grep=${pattern}`, "-n1", "--format=%H"])) return true;
      return idBranches.some((b) => git(path, ["merge-base", "--is-ancestor", b, ref]) !== null);
    };
    return { repo, related, qa: related ? contains(branches.qa) : null, prod: related ? contains(branches.prod) : null };
  });
}

async function cmdReleaseStatus(issueId, json, { scan = false } = {}) {
  if (!/^\d+$/.test(String(issueId || ""))) fail("Usage: lwchat release-status <issue_id> [--scan] [--json]", null, json);
  const config = await loadConfig();
  const locations = await resolveLocations(issueId, { scan });
  const locs = Object.values(locations);
  if (!locs.length) fail(`Issue #${issueId} not found in any configured space`, null, json);

  const nameMap = await aggregatedMemberMap();
  const perThread = await mapWithConcurrency(locs, async (l) => {
    const events = releaseEvents(await allThreadMessages(l.space, l.thread));
    return events.map((e) => ({ ...e, space_alias: l.space_alias }));
  });
  const events = perThread.flat().sort((a, b) => a.time.localeCompare(b.time));
  const st = releaseState(events);
  const issue = hasLwr() ? getIssue(issueId) : null;
  const redmine = issue ? { status: issue.status || null, assignee: issue.assignee || null } : null;
  const git = gitReleaseCheck(issueId, config);
  const mismatches = releaseMismatches(st, { redmine, git, branches: config.release_branches });
  const timeline = events.map((e) => ({ signal: e.signal, time: e.time, by: e.by, by_name: nameMap.get(e.by) || null, space_alias: e.space_alias, thread: e.thread }));

  if (json) {
    out({ ok: true, issue_id: String(issueId), state: st.state, since: st.since, cycles: st.cycles, reopens: st.reopens, complete: isComplete(locations), timeline, redmine, git, mismatches }, true);
    return;
  }
  console.log(`#${issueId}: ${st.state}${st.since ? ` since ${st.since.replace("T", " ").slice(0, 16)} UTC` : ""} · ${st.cycles} cycle(s), ${st.reopens} reopen(s)`);
  for (const e of timeline) console.log(`  ${e.time.replace("T", " ").slice(0, 16)}  #${e.signal.padEnd(12)} ${e.by_name || e.by || "?"}  [${e.space_alias}]`);
  if (redmine) console.log(`Redmine: ${redmine.status || "?"}${redmine.assignee ? ` · ${redmine.assignee}` : ""}`);
  for (const g of git || []) console.log(`git ${g.repo}: ${g.error || (g.related ? `qa=${g.qa} prod=${g.prod}` : "no commits/branches for this issue")}`);
  if (mismatches.length) { console.log("Mismatches:"); for (const m of mismatches) console.log(`  ⚠ ${m}`); }
}

// Hashtag phrases searched by the audit (search is case-insensitive; standup's
// fuzzy hasSignal then decides what each message really carries).
const AUDIT_TAGS = ["#qa_release", "#movedToQa", "#tested", "#prod_release", "#movedToProduction", "#reopened"];

async function cmdReleaseAudit(opts, json) {
  const { days = 14, staleDays = 2, spaceList, allowedOnly = false, card = false, webhook } = opts;
  const started = Date.now();
  const config = await loadConfig();
  // Named spaces only — never DMs or group chats (the hand-kept audit/curator
  // group chats repeat the tags in report messages), same rule as standup.
  let scope;
  if (spaceList?.length) {
    const catalog = await freshCatalog(config);
    const ids = Object.fromEntries(catalog.spaces.map((e) => [e.alias, e.id]));
    scope = new Map(spaceList.map((a) => [config.spaces[a] || ids[a] || (a.startsWith("spaces/") ? a : null), a]).filter(([id]) => id));
  } else {
    scope = await commandScope(config, { allowedOnly, excludeDms: true });
  }
  const hook = card ? resolveStandupWebhook(webhook, config, json) : null;

  // 1. Threads with a release tag in the window.
  const cutoffMs = Date.now() - days * 864e5;
  const searches = await Promise.all(AUDIT_TAGS.map((t) => searchInScope(phraseFilter(t), scope, { cutoffMs })));
  const threads = new Map();
  for (const { hits } of searches) {
    for (const { m, spaceId, alias } of hits) {
      if (m.thread?.name && releaseEvents([m]).length) threads.set(m.thread.name, { space: spaceId, space_alias: alias });
    }
  }

  // 2. Thread → issue via its root (permanent root cache).
  const rootCache = await loadThreadRoots();
  const rootsBefore = Object.keys(rootCache).length;
  const names = [...threads.keys()];
  const roots = await mapWithConcurrency(names, (tn) => resolveThreadRoot(threads.get(tn).space, tn, config, rootCache));
  if (Object.keys(rootCache).length !== rootsBefore) await saveThreadRoots(rootCache);
  const byIssue = new Map();
  names.forEach((tn, i) => {
    const issueId = roots[i]?.issue_id;
    if (!issueId) return;
    const list = byIssue.get(issueId) || [];
    list.push({ thread: tn, ...threads.get(tn), first_message: roots[i].first_message });
    byIssue.set(issueId, list);
  });

  // 3. Full state per issue from its whole thread(s) — tags before the window count.
  const now = Date.now();
  const states = await mapWithConcurrency([...byIssue.entries()], async ([issueId, list]) => {
    const msgs = (await Promise.all(list.map((t) => allThreadMessages(t.space, t.thread)))).flat();
    const st = releaseState(releaseEvents(msgs));
    return { issueId, list, st, reason: stuckReason(st, now, staleDays) };
  });

  const counts = { issues: states.length, ...Object.fromEntries(["in-dev", "qa-release", "tested", "prod-release", "reopened"].map((s) => [s, 0])) };
  for (const s of states) counts[s.st.state]++;
  const nameMap = await aggregatedMemberMap();
  const buckets = Object.fromEntries(AUDIT_ORDER.map((k) => [k, []]));
  for (const { issueId, list, st, reason } of states) {
    if (!reason) continue;
    const issue = hasLwr() ? getIssue(issueId) : null;
    const t = list[0];
    buckets[reason].push({
      issue_id: issueId,
      issue_url: redmineIssueUrl(issueId, config.redmine_url_pattern),
      state: st.state,
      since: st.since,
      age_days: st.since ? Math.floor((now - Date.parse(st.since)) / 864e5) : null,
      reopens: st.reopens,
      subject: issue?.subject || (t.first_message || "").replace(/\s+/g, " ").slice(0, 80),
      college: issue?.college || null,
      redmine_status: issue?.status || null,
      space_alias: t.space_alias,
      thread: t.thread,
      thread_url: chatThreadUrl(t.thread),
      signal_time: st.since,
    });
  }
  for (const k of AUDIT_ORDER) buckets[k].sort((a, b) => (a.since || "").localeCompare(b.since || ""));
  const stuck = Object.fromEntries(AUDIT_ORDER.map((k) => [k, buckets[k].length]));
  const tookMs = Date.now() - started;

  if (hook) {
    const today = new Date().toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
    const payload = buildStandupCard(buckets, { title: "Release audit", subtitle: "Generated by lwchat", dateLabel: `${today} · last ${days}d · stuck ≥ ${staleDays}d`, cardId: "lwchat-release-audit" }, { order: AUDIT_ORDER, titles: AUDIT_TITLES });
    const res = await postToWebhook(hook.url, payload);
    if (json) return out({ ok: true, posted: true, webhook: hook.alias, message_name: res.name, window_days: days, stale_days: staleDays, counts, stuck, took_ms: tookMs }, true);
    console.log(`Posted release audit card to '${hook.alias}'.`);
    return;
  }
  if (json) {
    out({ ok: true, window_days: days, stale_days: staleDays, counts, stuck, took_ms: tookMs, items: buckets }, true);
    return;
  }
  console.log(`Release audit — ${counts.issues} issue(s) with release tags in the last ${days}d · stuck ≥ ${staleDays}d (${(tookMs / 1000).toFixed(1)}s)\n`);
  for (const k of AUDIT_ORDER) {
    if (!buckets[k].length) continue;
    console.log(`${AUDIT_TITLES[k]} (${buckets[k].length})`);
    for (const i of buckets[k]) console.log(`  #${i.issue_id} [${i.space_alias}] ${i.age_days}d · ${i.redmine_status || "?"} · ${i.subject}`);
    console.log("");
  }
  if (!AUDIT_ORDER.some((k) => buckets[k].length)) console.log("Nothing stuck. 🎉");
}

async function cmdReleaseAuditCron(sub, opts, json) {
  return manageCron({
    job: "release-audit", label: "release audit", sub, opts, args: "release-audit --card",
    validate: (config) => { resolveStandupWebhook(undefined, config, json); return null; },
  }, json);
}

// --- by (messages from a person) ---

// List a person's recent messages, newest first. Defaults to top-level POSTS
// (threads they started); --include-replies widens to threaded replies too.
// Every item is tagged post vs reply (● / ↳, and is_reply in JSON) so "latest
// post" can never be silently answered with a reply. Scans the spaces the user
// is a member of (bounded + relevant), or a single --space.
async function cmdBy(userArg, opts, json) {
  const { spaceAlias, includeReplies = false, limit = 10, allowedOnly = false } = opts;
  const config = await loadConfig();

  let userId;
  try {
    userId = await resolveUserRef(userArg);
  } catch (e) {
    fail(e.message, null, json);
  }
  if (!userId) {
    fail(`Could not resolve '${userArg}' to a Chat user. Use a full name, email, or users/<id>.`, null, json);
  }

  // Same scope rules as `search`. One server-side search on sender.name,
  // newest first, until `limit` items of the requested kind are collected.
  const scope = await commandScope(config, { spaceAlias, allowedOnly });

  const nameMap = await aggregatedMemberMap();
  const displayName = nameMap.get(userId) || userArg;

  const keep = ({ m }) => includeReplies || !m.threadReply;
  const { hits } = await searchInScope(senderFilter(userId), scope, {
    maxPages: 10,
    enough: (h) => h.filter(keep).length >= limit,
  });
  const collected = hits.filter(keep).map(({ m, alias }) => ({
    space_alias: alias,
    thread: m.thread?.name,
    is_reply: !!m.threadReply,
    created: m.createTime,
    text: stripAutoFooter(m.text).replace(/\s+/g, " ").slice(0, 200),
  }));

  collected.sort((a, b) => (b.created || "").localeCompare(a.created || ""));
  const items = collected.slice(0, limit);
  const spaceCount = new Set(items.map((i) => i.space_alias)).size;

  if (json) {
    out({ ok: true, user: userId, name: displayName, include_replies: includeReplies, method: "chat_search", space_count: spaceCount, count: items.length, items }, true);
    return;
  }

  const kind = includeReplies ? "message(s)" : "post(s)";
  const where = spaceAlias ? `in ${spaceAlias}` : `across ${spaceCount} space(s)`;
  console.log(`${displayName} — latest ${items.length} ${kind} ${where}\n`);
  if (items.length === 0) {
    console.log(includeReplies ? "No messages found." : "No top-level posts found (try --include-replies).");
    return;
  }
  for (const i of items) {
    const date = (i.created || "").split("T")[0];
    const time = (i.created || "").split("T")[1]?.split(".")[0] || "";
    const marker = i.is_reply ? "↳ reply" : "● post ";
    console.log(`  ${marker}  ${date} ${time}  [${i.space_alias}]`);
    console.log(`    ${i.text}`);
    console.log(`    thread: ${i.thread}`);
  }
}

// --- reply ---

async function cmdReply(issueId, message, spaceAlias, attachArg, json, { scan = false } = {}) {
  const locations = await resolveLocations(issueId, { scan });
  const aliases = Object.keys(locations);

  if (aliases.length === 0) {
    fail(`Issue #${issueId} not found in any configured space`, null, json);
  }

  // Writes go only to allowed spaces: search may have found the issue in
  // spaces the user never allowed, and those never become reply targets.
  const config = await loadConfig();
  const allowed = allowedIds(config);
  const writable = aliases.filter((a) => allowed.has(locations[a].space));

  let entry;
  if (spaceAlias) {
    if (!locations[spaceAlias]) {
      fail(`Issue #${issueId} not found in space '${spaceAlias}'`, { available: aliases }, json);
    }
    entry = locations[spaceAlias];
  } else if (writable.length === 0) {
    fail(
      `Issue #${issueId} is only in spaces that are not on the allowed list (${aliases.join(", ")}). Not posting.`,
      { hint: "Run `lwchat spaces allow <alias>` first if this task really needs to post there.", not_allowed: aliases },
      json
    );
  } else if (writable.length === 1) {
    entry = locations[writable[0]];
  } else {
    // Ambiguous — refuse to post rather than guess which thread.
    fail(
      `Issue #${issueId} is in ${writable.length} allowed spaces (${writable.join(", ")}). Specify --space <alias> to choose which thread to reply to.`,
      { available: writable },
      json
    );
  }
  const blocked = writeGuard(config, entry.space, entry.space_alias);
  if (blocked) fail(blocked.error, { hint: blocked.hint, not_allowed: [entry.space_alias] }, json);

  const { text: resolved, unresolved } = await resolveMentionsWithDirectory(message, await getMemberMap(entry.space));
  const options = await resolveAttachOption(attachArg, entry.space, json);

  const optout = config.thread_optout || {};
  let finalText = resolved;
  if (optout.enabled) {
    const { messages = [] } = await listThreadMessages(entry.space, entry.thread);
    if (threadHasOptOut(messages, optout.hashtag)) {
      fail(
        `Thread for issue #${issueId} opted out of lwchat (someone replied ${optout.hashtag}). Not posting.`,
        { opted_out: true },
        json,
      );
    }
    if (optout.footer) finalText = appendFooter(resolved, optout.hashtag);
  }

  const result = await sendMessage(entry.space, entry.thread, finalText, options);

  if (json) {
    out({ ok: true, issue_id: issueId, space_alias: entry.space_alias, message_name: result.name, resolved_text: resolved, unresolved_mentions: unresolved, image: attachArg || null }, true);
  } else {
    if (resolved !== message) console.log(`Mentions resolved: ${resolved}`);
    if (unresolved.length) console.error(`warning: unresolved @mention(s) posted as plain text (no ping): ${unresolved.join(", ")}`);
    const withImg = attachArg ? ` (with image: ${attachArg})` : "";
    console.log(`Replied to issue #${issueId} thread in '${entry.space_alias}'${withImg}`);
    console.log(`Message: ${result.name}`);
  }
}

// --- post ---

// Accept either a configured alias or a raw "spaces/..." id.
function resolveSpaceId(spaceArg, config) {
  if (!spaceArg) return null;
  if (spaceArg.startsWith("spaces/")) return { space: spaceArg, alias: null };
  const id = config.spaces[spaceArg];
  if (id) return { space: id, alias: spaceArg };
  return null;
}

// Union of every cached space's name→userId map. Used so @mentions in
// `post`/`dm` (which aren't scoped to one space) still resolve when the
// mentioned person is known anywhere.
async function aggregatedMemberMap() {
  const data = await loadMembers();
  const map = new Map();
  for (const sp of Object.values(data.spaces || {})) {
    for (const [id, name] of Object.entries(sp.members || {})) {
      if (!map.has(id)) map.set(id, name);
    }
  }
  return map;
}

// Same 1-3 word window grammar resolveMentions uses, so leftover @mentions can
// be re-scanned the same way after the member-map pass.
const MENTION_RE = /@(\p{L}+(?:\s+\p{L}+)?(?:\s+\p{L}+)?)/gu;

// Pick an unambiguous directory hit for a queried name. Conservative because
// posting is irreversible: resolve only on a unique exact-name match, or a
// single candidate overall. Anything ambiguous stays unresolved (→ warned).
function pickDirectoryMatch(query, results) {
  if (!results?.length) return null;
  const lc = query.toLowerCase();
  const exact = results.filter((r) => (r.name || "").toLowerCase() === lc);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return null;
  if (results.length === 1) return results[0];
  return null;
}

// Resolve @mentions against the member map, then fall back to the org People
// directory for any name the roster didn't cover (e.g. someone not a member of
// this space). dm already reaches the directory to resolve its target; this
// brings reply/post mentions to parity instead of silently posting the name as
// plain text. Returns { text, unresolved } — unresolved is surfaced as a
// warning so the caller knows those names won't actually ping anyone.
async function resolveMentionsWithDirectory(message, memberMap) {
  const pass1 = resolveMentions(message, memberMap);

  // Names the roster couldn't resolve survive as literal @Name in pass1.
  const leftover = new Map();
  for (const m of pass1.matchAll(MENTION_RE)) {
    if (m[1].toLowerCase() !== "all") leftover.set(m[1].toLowerCase(), m[1]);
  }
  if (leftover.size === 0) return { text: pass1, unresolved: [] };

  // Best-effort directory lookup per unresolved name, narrowing 3→2→1 words
  // exactly like resolveMentions so "@Alex Biju please" queries "Alex Biju".
  const dirMap = new Map();
  for (const name of leftover.values()) {
    const words = name.split(/\s+/);
    for (let len = words.length; len >= 1; len--) {
      const cand = words.slice(0, len).join(" ");
      try {
        const { results } = await cachedDirectorySearch(cand);
        const hit = pickDirectoryMatch(cand, results);
        if (hit?.userId) {
          dirMap.set(hit.userId, cand); // key by the text the message used
          break;
        }
      } catch {
        // directory unavailable — leave it unresolved, the warning covers it
      }
    }
  }

  const text = dirMap.size ? resolveMentions(pass1, dirMap) : pass1;

  const unresolved = [];
  for (const m of text.matchAll(MENTION_RE)) {
    if (m[1].toLowerCase() !== "all") unresolved.push(m[1]);
  }
  return { text, unresolved };
}

// Resolve a value passed to --attach into the options object sendMessage /
// postToSpace expects. Local file → upload bytes to the given space, then
// hand back { attachmentRef: { attachmentUploadToken } } so the next
// message-create call wires the two together. URL → hard fail with a
// clear pointer at the underlying constraint (Google Chat blocks
// cards/cardsV2 for human-OAuth credentials, so URL embedding via cardsV2
// is architecturally impossible in our auth context — see lib/chat-api.js
// header comment for the full story). No image → empty options.
//
// Shared by cmdPost, cmdReply, cmdDm so the flag behaves identically
// across the three message-sending commands; a future agent who guesses
// `lwchat reply <id> "see screenshot" --attach bug.png` gets the same
// upload-and-attach behaviour without surprises.
async function resolveAttachOption(attachArg, spaceId, json) {
  if (!attachArg) return {};

  // Defensive: if the dispatcher ever passes us a value that LOOKS like
  // another flag (--something), the user almost certainly forgot the
  // path. Flag-shape values can't be valid relative paths in practice.
  // The "dangling --attach at end of args" case is caught earlier in
  // bin/lwchat.js (it can't reach us here as a string).
  if (attachArg.startsWith("--")) {
    fail(
      `--attach needs a value (file path), not another flag (got: ${attachArg}). ` +
      `Did you mean to pass a file path?`,
      null, json,
    );
  }

  if (/^https?:\/\//i.test(attachArg)) {
    fail(
      "--attach takes a local file path, not a URL. " +
      "Google Chat blocks cardsV2 for human-OAuth credentials, so URL embedding isn't possible. " +
      "Either download the image first and pass the path, or include the URL inline in your message (Chat auto-link-previews it).",
      null, json,
    );
  }

  // Pre-flight: check the path exists and is a regular file BEFORE the
  // upload network call. Raw ENOENT / EISDIR error messages are hard
  // for agents to parse — surface a clean "File not found" / "Expected
  // a file, not a directory" instead.
  if (!existsSync(attachArg)) {
    fail(`File not found: ${attachArg}`, null, json);
  }
  const stat = statSync(attachArg);
  if (stat.isDirectory()) {
    fail(`Expected a file path, got a directory: ${attachArg}`, null, json);
  }
  if (!stat.isFile()) {
    fail(`Not a regular file: ${attachArg}`, null, json);
  }

  try {
    const upload = await uploadAttachment(spaceId, attachArg);
    const tokenRef = upload?.attachmentDataRef?.attachmentUploadToken;
    if (!tokenRef) {
      fail(`Upload returned no attachmentUploadToken (response: ${JSON.stringify(upload)})`, null, json);
    }
    return { attachmentRef: { attachmentUploadToken: tokenRef } };
  } catch (e) {
    fail(`Image upload failed: ${e.message}`, { status: e.status }, json);
  }
}

async function cmdPost(spaceArg, message, threadName, attachArg, json) {
  const config = await loadConfig();
  const catalog = (await loadSpaceCatalog()).spaces || [];
  let resolved = resolveSpaceId(spaceArg, config);
  if (!resolved) {
    const hit = catalog.find((e) => e.alias === spaceArg);
    if (hit) resolved = { space: hit.id, alias: hit.alias };
  }
  if (!resolved) {
    fail(`Unknown space: '${spaceArg}'. Run \`lwchat spaces\` for configured aliases.`, null, json);
  }
  // Writes only to allowed spaces — checked before any API call.
  const blocked = writeGuard(config, resolved.space, resolved.alias || aliasById(config, catalog)[resolved.space]);
  if (blocked) fail(blocked.error, { hint: blocked.hint, not_allowed: [resolved.alias || resolved.space] }, json);

  const { text, unresolved } = await resolveMentionsWithDirectory(message, await aggregatedMemberMap());
  const options = await resolveAttachOption(attachArg, resolved.space, json);

  // Opt-out + footer apply only to threaded posts — a brand-new top-level
  // post has no thread to mute, and a fresh thread can't contain the hashtag.
  const optout = config.thread_optout || {};
  let threadText = text;
  if (threadName && optout.enabled) {
    const { messages = [] } = await listThreadMessages(resolved.space, threadName);
    if (threadHasOptOut(messages, optout.hashtag)) {
      fail(
        `Thread opted out of lwchat (someone replied ${optout.hashtag}). Not posting.`,
        { opted_out: true },
        json,
      );
    }
    if (optout.footer) threadText = appendFooter(text, optout.hashtag);
  }

  const result = threadName
    ? await sendMessage(resolved.space, threadName, threadText, options)
    : await postToSpace(resolved.space, text, options);

  if (json) {
    out({
      ok: true,
      space: resolved.space,
      space_alias: resolved.alias,
      thread: result.thread?.name || null,
      message_name: result.name,
      resolved_text: text,
      unresolved_mentions: unresolved,
      image: attachArg || null,
    }, true);
  } else {
    if (text !== message) console.log(`Mentions resolved: ${text}`);
    if (unresolved.length) console.error(`warning: unresolved @mention(s) posted as plain text (no ping): ${unresolved.join(", ")}`);
    const where = resolved.alias ? `'${resolved.alias}'` : resolved.space;
    const what = threadName ? `thread reply in ${where}` : `new thread in ${where}`;
    const withImg = attachArg ? ` (with image: ${attachArg})` : "";
    console.log(`Posted ${what}${withImg}`);
    console.log(`Message: ${result.name}`);
  }
}

// --- dm ---

// Resolve a free-form user input to a "users/<id>" string.
//
// Layered fallback (cheapest + most-specific first):
//   1. Already a "users/<id>" → use as-is.
//   2. Contains '@' → treat as an email alias: "users/<email>" (Chat API
//      accepts this; Google resolves it server-side).
//   3. Directory API search (org-wide). With `directory.readonly` granted
//      we can find anyone at the user's Workspace org, even people who
//      share no space with us and were never @mentioned. Unique match wins;
//      multiple matches throw a disambiguation error.
//   4. Aggregated annotation cache (people we've seen in past message
//      mentions). Free fallback if Directory is unavailable or returns
//      nothing — preserves the v0.1.1 behaviour for known names.
//
// Throws with a clear message on ambiguity (multiple Akshays); returns
// null when no path resolves so the caller can show a "see members" hint.
// Resolve a free-form user input to a "users/<id>" string. With ADR-014 the
// org directory is the sole name source — the annotation-scrape fallback
// was removed because at our Workspace every member is in the directory.
//
//   1. Already a "users/<id>" → use as-is.
//   2. Contains '@' → email alias "users/<email>" (server-side resolution).
//   3. Cached org directory search → unique exact match wins; multiple
//      matches throw a disambiguation error listing the candidates.
//   4. As a last resort, scan the pre-warmed per-space member rosters (also
//      Directory-sourced; no annotations). This catches members already
//      cached locally even if the directory search returned nothing.
async function resolveUserRef(input) {
  if (!input) return null;
  if (input.startsWith("users/")) return input;
  if (input.includes("@")) return `users/${input}`;

  // Layer 3: org directory (cached so a repeat lookup doesn't hit the API
  // again within the TTL window).
  const { results: matches } = await cachedDirectorySearch(input);
  const exact = matches.filter(
    (m) => (m.name || "").toLowerCase() === input.toLowerCase() && m.userId
  );
  if (exact.length === 1) return exact[0].userId;
  if (exact.length > 1) {
    throw new Error(
      `Name '${input}' matches ${exact.length} people in the directory (${exact.map((m) => m.email).join(", ")}) — use the full name or an email.`
    );
  }
  if (matches.length === 1 && matches[0].userId) return matches[0].userId;
  if (matches.length > 1) {
    throw new Error(
      `'${input}' matches ${matches.length} people in the directory (${matches.slice(0, 5).map((m) => `${m.name} <${m.email}>`).join(", ")}${matches.length > 5 ? ", …" : ""}) — be more specific or pass an email.`
    );
  }

  // Layer 4: pre-warmed per-space rosters (also Directory-sourced).
  const members = await aggregatedMemberMap();
  for (const [id, name] of members) {
    if (name.toLowerCase() === input.toLowerCase()) return id;
  }
  return null;
}

async function cmdDm(userArg, message, attachArg, json) {
  let userId;
  try {
    userId = await resolveUserRef(userArg);
  } catch (e) {
    fail(e.message, null, json);
  }
  if (!userId) {
    fail(
      `Could not resolve '${userArg}' to a Chat user. Use an email (sibin@linways.com) or a users/<id>, or run \`lwchat members\` to see known names.`,
      null,
      json
    );
  }

  // With the chat.memberships write scope (ADR-013) we can both find an
  // existing DM and create a brand-new one if needed. Either path returns
  // the Space resource we post into.
  let space;
  try {
    space = await getOrCreateDmSpace(userId);
  } catch (e) {
    fail(`Could not open DM with ${userId}: ${e.message}`, { user_id: userId }, json);
  }

  const { text, unresolved } = await resolveMentionsWithDirectory(message, await aggregatedMemberMap());
  const options = await resolveAttachOption(attachArg, space.name, json);
  const result = await postToSpace(space.name, text, options);

  if (json) {
    out({ ok: true, user_id: userId, space: space.name, message_name: result.name, resolved_text: text, unresolved_mentions: unresolved, image: attachArg || null }, true);
  } else {
    if (text !== message) console.log(`Mentions resolved: ${text}`);
    if (unresolved.length) console.error(`warning: unresolved @mention(s) posted as plain text (no ping): ${unresolved.join(", ")}`);
    const withImg = attachArg ? ` (with image: ${attachArg})` : "";
    console.log(`DM sent to ${userId} (space ${space.name})${withImg}`);
    console.log(`Message: ${result.name}`);
  }
}

// --- warm ---

// Public counterpart of warmMemberCaches — runs the same race-safe pre-warm
// without needing a re-auth. Useful after `cache clear`, adding a new space,
// or whenever you want subsequent commands cache-hot.
async function cmdWarm(json) {
  const r = await warmMemberCaches({ quiet: json });
  if (json) {
    out(
      {
        ok: true,
        spaces: r.spaces,
        warmed: r.warmed,
        failed: r.failed,
        total_members: r.totalMembers,
        duration_ms: r.durationMs,
      },
      true
    );
  }
}

// --- directory ---

// Normalize a query for cache lookup: trim + lowercase so "  Akshay " and
// "akshay" hit the same cached row.
function normalizeQuery(q) {
  return q.trim().toLowerCase();
}

// Cached wrapper around searchDirectory. Stored in members.json under
// `directory_cache` (same file as space rosters — "people-related" cache).
// Returns the cached results within 24 h; otherwise hits the live API,
// caches, and returns. `force` bypasses the cache.
async function cachedDirectorySearch(query, { force = false } = {}) {
  const key = normalizeQuery(query);
  const data = await loadMembers();
  if (!data.directory_cache) data.directory_cache = {};

  const cached = data.directory_cache[key];
  if (!force && cached && cached.fetched_at) {
    const ageMs = Date.now() - Date.parse(cached.fetched_at);
    if (ageMs < DIRECTORY_CACHE_TTL_MS) return { results: cached.results, fromCache: true };
  }

  const results = await searchDirectory(query);
  data.directory_cache[key] = { results, fetched_at: new Date().toISOString() };
  await saveMembers(data);
  return { results, fromCache: false };
}

async function cmdDirectory(query, refresh, json) {
  if (!query) {
    fail("Usage: lwchat directory <name or email> [--refresh]", null, json);
  }
  let matches;
  let fromCache = false;
  try {
    const r = await cachedDirectorySearch(query, { force: refresh });
    matches = r.results;
    fromCache = r.fromCache;
  } catch (e) {
    fail(`Directory search failed: ${e.message}`, null, json);
  }

  if (json) {
    out({ ok: true, query, from_cache: fromCache, count: matches.length, results: matches }, true);
    return;
  }

  if (matches.length === 0) {
    console.log(`No directory matches for "${query}".`);
    return;
  }
  const tag = fromCache ? " (cached)" : "";
  console.log(`${matches.length} match(es) for "${query}"${tag}:\n`);
  for (const m of matches) {
    console.log(`  ${m.name || "(no name)"}`);
    if (m.email) console.log(`    ${m.email}`);
    if (m.userId) console.log(`    ${m.userId}`);
    console.log("");
  }
}

// --- doc ---

// `lwchat doc <url|id>` reads; `doc create|append|write|replace|batch` edit
// native Google Docs. Reading prints bare text so it pipes cleanly; every
// write takes --dry-run (shows the Docs requests, sends nothing).
async function cmdDoc(args, json, caseSensitive) {
  const rest = [...args];
  const bool = (name) => { const i = rest.indexOf(name); if (i < 0) return false; rest.splice(i, 1); return true; };
  const val = (name) => {
    const i = rest.indexOf(name);
    if (i < 0) return undefined;
    if (rest[i + 1] === undefined) fail(`${name} needs a value.`, null, json);
    return rest.splice(i, 2)[1];
  };
  const dryRun = bool("--dry-run"), plain = bool("--plain"), useStdin = bool("--stdin");
  const file = val("--file"), text = val("--text"), find = val("--find"), withText = val("--with"), reqFile = val("--requests");
  const [first, second, ...others] = rest;
  const WRITES = ["create", "append", "write", "replace", "batch"];
  const verb = WRITES.includes(first) ? first : null;
  const target = verb ? second : first;

  const readStdin = async () => { let d = ""; for await (const c of process.stdin) d += c; return d; };
  const content = async () => {
    if ([file, text, useStdin || undefined].filter((x) => x !== undefined).length > 1) fail("Give only one of --file, --text, --stdin.", null, json);
    if (file) return readFile(resolve(file), "utf8");
    if (text !== undefined) return text;
    return useStdin ? readStdin() : "";
  };

  let result;
  try {
    if (!verb) {
      if (!target) fail("Usage: lwchat doc <url|file-id>  |  doc create|append|write|replace|batch (see lwchat help)", null, json);
      const doc = await readDoc(target);
      if (json) out({ ok: true, ...doc, chars: doc.text.length }, true);
      else console.log(doc.text);
      return;
    }
    if (verb === "create") {
      // title is the positional arg, or the rest of it if unquoted
      const title = [second, ...others].filter(Boolean).join(" ");
      result = await createDoc(title, await content(), { plain, dryRun });
    } else if (verb === "replace") {
      if (!target || find === undefined || withText === undefined) fail('Usage: lwchat doc replace <url|id> --find "old" --with "new" [--case-sensitive] [--dry-run]', null, json);
      result = await replaceInDoc(target, find, withText, { matchCase: caseSensitive, dryRun });
    } else if (verb === "batch") {
      if (!target || !reqFile) fail("Usage: lwchat doc batch <url|id> --requests <file.json | -> [--dry-run]", null, json);
      const raw = reqFile === "-" ? await readStdin() : await readFile(resolve(reqFile), "utf8");
      const parsed = JSON.parse(raw);
      result = await batchDoc(target, Array.isArray(parsed) ? parsed : parsed.requests, { dryRun });
    } else {
      if (!target) fail(`Usage: lwchat doc ${verb} <url|id> (--file <path> | --text "..." | --stdin) [--plain] [--dry-run]`, null, json);
      const body = await content();
      if (!body.trim()) fail(`doc ${verb} needs content: --file, --text or --stdin.`, null, json);
      result = await (verb === "append" ? appendDoc : writeDoc)(target, body, { plain, dryRun });
    }
  } catch (e) {
    fail(e.message, null, json);
  }
  if (json) out({ ok: true, ...result }, true);
  else if (result.dry_run) console.log(`Dry run — nothing sent. Requests:\n${JSON.stringify(result.requests, null, 2)}`);
  else if (result.occurrences_changed !== undefined) console.log(`Replaced ${result.occurrences_changed} occurrence(s): ${result.url}`);
  else console.log(result.url);
}

// --- search ---

// Client-side message search across one, several, or all configured spaces.
// Google Chat has no server-side full-text query on messages.list, so we
// paginate (bounded by page_limit) and filter locally. Case-insensitive
// substring match by default.
async function cmdSearch(term, { spaceAlias, spaceList, limit = 30, caseSensitive = false, allowedOnly = false }, json) {
  if (!term) {
    fail("Usage: lwchat search <term> [--space <alias> | --spaces a,b,c] [--allowed-only] [--limit N]", null, json);
  }

  const config = await loadConfig();
  const allowed = allowedIds(config);
  // Scope (Map spaceId → alias): explicit --space/--spaces (config or catalog
  // aliases, or raw ids), else the whole catalog, or the allowed list with
  // --allowed-only. `scopeLabel` is what --json reports as `scope`.
  let scope;
  let scopeLabel;
  if (spaceAlias || spaceList?.length) {
    const wanted = spaceAlias ? [spaceAlias] : spaceList;
    const catalog = await freshCatalog(config);
    const catalogIds = Object.fromEntries(catalog.spaces.map((e) => [e.alias, e.id]));
    scope = new Map();
    for (const a of wanted) {
      const id = config.spaces[a] || catalogIds[a] || (a.startsWith("spaces/") ? a : null);
      if (id) scope.set(id, a);
    }
    scopeLabel = wanted;
  } else {
    scope = await searchScope(config, { allowedOnly });
    scopeLabel = allowedOnly ? spacesToScan(config) : "catalog";
  }
  const scopeText = Array.isArray(scopeLabel) ? scopeLabel.join(", ") : `all ${scope.size} catalog spaces`;

  const needle = caseSensitive ? term : term.toLowerCase();
  const matches = (text) => {
    const t = caseSensitive ? text : text.toLowerCase();
    return t.includes(needle);
  };

  const toResult = (m, text, alias, spaceId, senderName) => ({
    space_alias: alias && !alias.startsWith("spaces/") ? alias : null,
    space: spaceId,
    thread: m.thread?.name || null,
    message: m.name,
    sender: m.sender?.name || null,
    sender_name: senderName || null,
    created: m.createTime,
    is_reply: m.threadReply || false,
    allowed: allowed.has(spaceId),
    snippet: text.length > 200 ? text.slice(0, 200) + "…" : text,
  });

  // Server-side search only (indexed, any age). Hits are re-checked with a
  // substring match so --case-sensitive keeps working. Search can't see
  // messages posted by Chat apps/bots or muted spaces; there is no scan
  // fallback (ADR-019).
  const method = "chat_search";
  let results;
  try {
    results = await chatSearchMessages(term, scope, { limit, matches, toResult });
  } catch (e) {
    fail(`Chat search failed: ${e.message}`, null, json);
  }

  if (json) {
    out({ ok: true, term, scope: scopeLabel, method, count: results.length, limit, results }, true);
  } else {
    if (results.length === 0) {
      console.log(`No matches for "${term}" in ${scopeText}.`);
      return;
    }
    console.log(`${results.length} match(es) for "${term}" in ${scopeText} via Chat search${results.length === limit ? " (limit reached — use --limit to expand)" : ""}\n`);
    for (const r of results) {
      const date = r.created?.split("T")[0] || "";
      const time = r.created?.split("T")[1]?.split(".")[0] || "";
      const sender = r.sender_name || r.sender || "unknown";
      const where = (r.space_alias || r.space) + (r.allowed ? "" : " · not allowed");
      console.log(`[${where}] ${date} ${time} · ${sender}`);
      console.log(`  ${r.snippet.replace(/\n+/g, " ↵ ")}`);
      if (r.thread) console.log(`  thread: ${r.thread}`);
      console.log("");
    }
  }
}

// Pages of server-side search to walk for `search` (100 hits each).
const SEARCH_TERM_MAX_PAGES = 5;

// scope: Map spaceId → alias of the spaces this search may return.
async function chatSearchMessages(term, scope, { limit, matches, toResult }) {
  // Scope server-side (space.name clause, OR'd for several spaces). Past the
  // 1000-char filter limit scopedFilter returns the bare phrase, and the
  // scope check below drops out-of-scope hits.
  const filter = scopedFilter(term, scope.keys());

  const results = [];
  let pageToken;
  for (let page = 0; page < SEARCH_TERM_MAX_PAGES && results.length < limit; page++) {
    const res = await searchMessages(filter, { pageToken });
    for (const { message: m } of res.results || []) {
      const spaceId = hitSpaceId(m);
      if (!scope.has(spaceId)) continue;
      const text = stripAutoFooter(m.text);
      if (!text || !matches(text)) continue;
      results.push(toResult(m, text, scope.get(spaceId), spaceId, m.sender?.displayName));
      if (results.length >= limit) break;
    }
    pageToken = res.nextPageToken;
    if (!pageToken) break;
  }
  return results;
}

// --- threads ---

async function cmdThreads(spaceAlias, json) {
  const config = await loadConfig();
  const aliases = spacesToScan(config, spaceAlias);

  const allThreads = [];

  for (const alias of aliases) {
    const spaceId = config.spaces[alias];
    if (!spaceId) continue;

    for await (const messages of paginateMessages(spaceId, { maxPages: 1, pageSize: 50 })) {
      const byThread = new Map();
      for (const m of messages) {
        const tn = m.thread?.name;
        if (!tn) continue;
        if (!byThread.has(tn)) byThread.set(tn, []);
        byThread.get(tn).push(m);
      }

      for (const [threadName, msgs] of byThread) {
        const starters = msgs.filter((m) => !m.threadReply);
        const first = starters[0] || msgs[0];
        const last = msgs.reduce((a, b) =>
          (a.createTime || "") > (b.createTime || "") ? a : b
        );

        const issueId = extractIssueId(first.text, config.redmine_url_pattern);
        const entry = {
          thread: threadName,
          space_alias: alias,
          first_message: (first.text || "").slice(0, 120),
          last_active: last.createTime,
          reply_count: msgs.filter((m) => m.threadReply).length,
          issue_id: issueId,
        };

        if (json && issueId) {
          entry.redmine = getIssue(issueId);
        }

        allThreads.push(entry);
      }
    }
  }

  allThreads.sort((a, b) => (b.last_active || "").localeCompare(a.last_active || ""));

  if (json) {
    out({ ok: true, threads: allThreads }, true);
  } else {
    for (const t of allThreads) {
      const date = t.last_active?.split("T")[0] || "";
      const id = t.issue_id ? `#${t.issue_id}` : "     ";
      console.log(`${date} | ${t.space_alias} | ${id} | ${t.first_message.slice(0, 70)} | replies: ${t.reply_count}`);
    }
  }
}

// --- index ---

async function cmdIndex(spaceAlias, json, { deep = false } = {}) {
  const config = await loadConfig();
  const index = await loadIndex();
  const rootCache = await loadThreadRoots();
  const rootsBefore = Object.keys(rootCache).length;
  const aliases = spacesToScan(config, spaceAlias);

  // --deep: one-time historical backfill — read far more pages per space so a
  // long-buried root is read directly (and cached forever). Normal index relies
  // on root resolution from in-window replies.
  const maxPages = deep ? Math.max(config.page_limit, 200) : config.page_limit;

  let total = 0;

  // Scan spaces concurrently (bounded), then merge results serially so the
  // shared index object is never written from two branches at once.
  const scannable = aliases.filter((a) => config.spaces[a]);
  const perSpace = await mapWithConcurrency(scannable, (alias) =>
    collectSpaceIssues(config.spaces[alias], alias, config, rootCache, maxPages)
  );
  for (const list of perSpace) {
    for (const { issueId, location } of list) {
      const locations = normalizeLocations(index[issueId]);
      if (!locations[location.space_alias]) {
        locations[location.space_alias] = location;
        index[issueId] = locations;
        total++;
      }
    }
  }

  await saveIndex(index);
  if (Object.keys(rootCache).length !== rootsBefore) await saveThreadRoots(rootCache);

  // Seed redmine_spaces from what we just discovered: index does full
  // discovery, so every alias holding an issue is a space find should scope to.
  // Keeps the scoped fast path in sync with the index instead of waiting for
  // individual find calls to learn each space one at a time.
  const hostingAliases = new Set();
  for (const locations of Object.values(index)) {
    for (const alias of Object.keys(normalizeLocations(locations))) hostingAliases.add(alias);
  }
  const learned = new Set(config.redmine_spaces || []);
  const before = learned.size;
  for (const a of hostingAliases) learned.add(a);
  if (learned.size !== before) {
    config.redmine_spaces = [...learned];
    await saveConfig(config);
  }

  if (json) {
    out({ ok: true, new_entries: total, total_entries: Object.keys(index).length }, true);
  } else {
    console.log(`Indexed ${total} new thread(s). Total: ${Object.keys(index).length} entries.`);
  }
}

// --- cache ---

async function cmdCache(sub, json) {
  if (sub === "clear") {
    // Clear all three caches: thread-index, space member maps, and the
    // directory-search results. Cheap to rebuild; the user opted in.
    const cleared = await clearIndex();
    const members = await loadMembers();
    const spaceCount = Object.keys(members.spaces || {}).length;
    const dirCount = Object.keys(members.directory_cache || {}).length;
    await saveMembers({ spaces: {}, updated_at: null });
    if (json) {
      out({ ok: true, cleared: { threads: cleared, member_spaces: spaceCount, directory_queries: dirCount } }, true);
    } else {
      console.log(`Cleared thread cache (${cleared} issue${cleared === 1 ? "" : "s"}).`);
      console.log(`Cleared member cache (${spaceCount} space${spaceCount === 1 ? "" : "s"}).`);
      console.log(`Cleared directory cache (${dirCount} quer${dirCount === 1 ? "y" : "ies"}).`);
    }
    return;
  }

  // show (default) — three sections: threads, members, directory.
  const config = await loadConfig();
  const index = await loadIndex();
  const members = await loadMembers();
  const ttl = config.cache_ttl_seconds ?? DEFAULT_CACHE_TTL_SECONDS;

  const threadEntries = Object.entries(index).map(([id, raw]) => {
    const locations = normalizeLocations(raw);
    const aliases = Object.keys(locations);
    const newest = freshestTs(locations);
    const ageMs = newest ? Date.now() - newest : null;
    return { issue_id: id, spaces: aliases, fresh: ageMs !== null && ageMs < ttl * 1000, age_ms: ageMs };
  });

  const memberEntries = Object.entries(members.spaces || {}).map(([spaceId, sp]) => {
    const ageMs = sp.updated_at ? Date.now() - Date.parse(sp.updated_at) : null;
    return {
      space: spaceId,
      member_count: Object.keys(sp.members || {}).length,
      age_ms: ageMs,
      fresh: ageMs !== null && ageMs < MEMBERS_CACHE_TTL_MS,
    };
  });

  const directoryEntries = Object.entries(members.directory_cache || {}).map(([query, row]) => {
    const ageMs = row.fetched_at ? Date.now() - Date.parse(row.fetched_at) : null;
    return {
      query,
      result_count: row.results?.length || 0,
      age_ms: ageMs,
      fresh: ageMs !== null && ageMs < DIRECTORY_CACHE_TTL_MS,
    };
  });

  if (json) {
    out(
      {
        ok: true,
        thread: { ttl_seconds: ttl, count: threadEntries.length, entries: threadEntries },
        members: { ttl_ms: MEMBERS_CACHE_TTL_MS, count: memberEntries.length, entries: memberEntries },
        directory: { ttl_ms: DIRECTORY_CACHE_TTL_MS, count: directoryEntries.length, entries: directoryEntries },
      },
      true
    );
  } else {
    const ageStr = (ms) => (ms === null ? "?" : ms < 60_000 ? `${Math.round(ms / 1000)}s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)}m` : `${Math.round(ms / 3_600_000)}h`);

    console.log(`Thread cache: ${threadEntries.length} issue(s) · TTL ${ttl}s`);
    for (const e of threadEntries) {
      const flag = e.fresh ? "fresh" : "stale";
      console.log(`  #${e.issue_id} → ${e.spaces.join(", ")}  [${ageStr(e.age_ms)} old, ${flag}]`);
    }

    console.log(`\nMember cache: ${memberEntries.length} space(s) · TTL 7d`);
    const aliasByIdLocal = Object.fromEntries(Object.entries(config.spaces || {}).map(([a, id]) => [id, a]));
    for (const e of memberEntries) {
      const alias = aliasByIdLocal[e.space] || "(unaliased)";
      const flag = e.fresh ? "fresh" : "stale";
      console.log(`  ${alias} · ${e.member_count} members  [${ageStr(e.age_ms)} old, ${flag}]`);
    }

    console.log(`\nDirectory cache: ${directoryEntries.length} quer${directoryEntries.length === 1 ? "y" : "ies"} · TTL 7d`);
    for (const e of directoryEntries) {
      const flag = e.fresh ? "fresh" : "stale";
      console.log(`  "${e.query}" → ${e.result_count} result(s)  [${ageStr(e.age_ms)} old, ${flag}]`);
    }

    console.log(`\nClear with: lwchat cache clear`);
  }
}

// --- helpers ---

// A single issue can be discussed in multiple spaces, so the cache maps
// issue_id -> { space_alias -> location }. normalizeLocations upgrades the
// legacy single-entry shape ({space, thread, space_alias, ...}) on the fly.
function normalizeLocations(raw) {
  if (!raw || typeof raw !== "object") return {};
  if (typeof raw.space === "string" && raw.space_alias) {
    return { [raw.space_alias]: raw };
  }
  return raw;
}

// Newest indexed_at across a locations map, as epoch ms (0 if none).
function freshestTs(locations) {
  let max = 0;
  for (const e of Object.values(locations)) {
    const t = Date.parse(e.indexed_at || "");
    if (Number.isFinite(t) && t > max) max = t;
  }
  return max;
}

// Run an async fn over items with bounded concurrency. Each space paginates
// sequentially (up to page_limit calls), so an unbounded fan-out over the full
// space list is exactly what trips API 429s. Preserves input order.
const SCAN_CONCURRENCY = 8;
async function mapWithConcurrency(items, fn, limit = SCAN_CONCURRENCY) {
  const out = new Array(items.length);
  for (let i = 0; i < items.length; i += limit) {
    const batch = items.slice(i, i + limit);
    const results = await Promise.all(batch.map((item, j) => fn(item, i + j)));
    for (let j = 0; j < results.length; j++) out[i + j] = results[j];
  }
  return out;
}

// Resolve a thread's root issue id, using the permanent root cache. Returns the
// cache entry { issue_id, first_message } (issue_id null = root has no issue),
// or null on a transient fetch error (left uncached so it retries later). This
// is what lets an active thread be identified from an in-window reply when its
// URL-bearing root is older than the scan window.
async function resolveThreadRoot(spaceId, threadName, config, rootCache) {
  if (rootCache[threadName]) return rootCache[threadName];
  let root;
  try {
    root = await getThreadRoot(spaceId, threadName);
  } catch {
    return null; // transient — don't cache, retry next time
  }
  const issueId = root ? extractIssueId(root.text, config.redmine_url_pattern) : null;
  const entry = {
    issue_id: issueId,
    first_message: issueId ? (root.text || "").slice(0, 120) : null,
    resolved_at: new Date().toISOString(),
  };
  rootCache[threadName] = entry;
  return entry;
}

// Scan one space for an issue's thread-starter. Returns the location entry or
// null. Fast path: an in-window root carrying the URL. Slow path: identify the
// thread from an in-window reply by resolving its (possibly ancient) root via
// the root cache — closes the "active thread, old root" blind spot.
async function scanOneSpace(issueId, alias, config, rootCache = {}) {
  const spaceId = config.spaces[alias];
  if (!spaceId) return null;

  // Fast path: an in-window root carries the URL. Also collect every distinct
  // thread seen in the window (replies included) for the slow path.
  const threadNames = new Set();
  for await (const messages of paginateMessages(spaceId, { maxPages: config.page_limit })) {
    for (const m of messages) {
      const tn = m.thread?.name;
      if (tn) threadNames.add(tn);
      if (!m.threadReply && extractIssueId(m.text, config.redmine_url_pattern) === String(issueId)) {
        rootCache[tn] = { issue_id: String(issueId), first_message: (m.text || "").slice(0, 120), resolved_at: new Date().toISOString() };
        return {
          space: spaceId,
          thread: tn,
          space_alias: alias,
          first_message: (m.text || "").slice(0, 120),
          indexed_at: new Date().toISOString(),
        };
      }
    }
  }

  // Slow path: the root was out of window. Resolve each in-window thread's root
  // (cached forever) and check it — this finds an active thread with an ancient
  // root. Bounded by distinct in-window threads; cache makes repeats ~free.
  const names = [...threadNames];
  const entries = await mapWithConcurrency(names, (tn) => resolveThreadRoot(spaceId, tn, config, rootCache));
  for (let i = 0; i < entries.length; i++) {
    if (entries[i]?.issue_id === String(issueId)) {
      return {
        space: spaceId,
        thread: names[i],
        space_alias: alias,
        first_message: entries[i].first_message,
        indexed_at: new Date().toISOString(),
      };
    }
  }
  return null;
}

// Scan a list of spaces concurrently, collecting EVERY match (no cross-space
// short-circuit, so multi-space issues are fully discovered).
async function scanSpaces(issueId, aliases, config, rootCache = {}) {
  const results = await mapWithConcurrency(aliases, (alias) => scanOneSpace(issueId, alias, config, rootCache));
  const found = {};
  for (const r of results) if (r) found[r.space_alias] = r;
  return found;
}

// Collect EVERY issue thread-starter in one space (for index, which discovers
// all issues rather than hunting one). Dedups per space, keeping the first
// starter seen for a given issue — matching the old sequential indexer.
async function collectSpaceIssues(spaceId, alias, config, rootCache = {}, maxPages) {
  const found = [];
  const seen = new Set();
  const threadNames = new Set();
  const pages = maxPages ?? config.page_limit;

  for await (const messages of paginateMessages(spaceId, { maxPages: pages })) {
    for (const m of messages) {
      const tn = m.thread?.name;
      if (tn) threadNames.add(tn);
      if (m.threadReply) continue;
      const issueId = extractIssueId(m.text, config.redmine_url_pattern);
      if (!issueId) continue;
      rootCache[tn] = { issue_id: issueId, first_message: (m.text || "").slice(0, 120), resolved_at: new Date().toISOString() };
      if (seen.has(issueId)) continue;
      seen.add(issueId);
      found.push({
        issueId,
        location: { space: spaceId, thread: tn, space_alias: alias, first_message: (m.text || "").slice(0, 120), indexed_at: new Date().toISOString() },
      });
    }
  }

  // Identify active threads whose roots are out of window (the find blind spot,
  // proactively): resolve every in-window thread's root via the permanent cache.
  const names = [...threadNames];
  const entries = await mapWithConcurrency(names, (tn) => resolveThreadRoot(spaceId, tn, config, rootCache));
  for (let i = 0; i < entries.length; i++) {
    const issueId = entries[i]?.issue_id;
    if (!issueId || seen.has(issueId)) continue;
    seen.add(issueId);
    found.push({
      issueId,
      location: { space: spaceId, thread: names[i], space_alias: alias, first_message: entries[i].first_message, indexed_at: new Date().toISOString() },
    });
  }
  return found;
}

// Live scan for an issue's thread-starter. Fast path scans only the spaces
// known to host Redmine threads (config.redmine_spaces, learned over time);
// on a scoped miss it falls back to a full default_spaces scan so a brand-new
// issue is never lost. Spaces an issue is found in are merged back into
// redmine_spaces, so the scoped path keeps converging toward the few spaces
// the team actually uses for issue threads.
async function scanLocations(issueId, config, rootCache = {}) {
  const fullList = spacesToScan(config);
  const learned = (config.redmine_spaces || []).filter((a) => fullList.includes(a));

  let found = learned.length ? await scanSpaces(issueId, learned, config, rootCache) : {};

  // Scoped scan empty (or no learned set yet) → full scan, unless the learned
  // set already covers everything (nothing more to scan).
  if (Object.keys(found).length === 0 && learned.length < fullList.length) {
    found = await scanSpaces(issueId, fullList, config, rootCache);
  }

  await learnRedmineSpaces(config, Object.keys(found));
  return found;
}

// Learn: remember every space an issue lives in, so the scan fallback's
// scoped fast path keeps converging on the few spaces that host issue threads.
async function learnRedmineSpaces(config, hits) {
  const allowed = new Set(spacesToScan(config));
  const set = new Set(config.redmine_spaces || []);
  const before = set.size;
  for (const a of hits) if (allowed.has(a)) set.add(a);
  if (set.size !== before) {
    config.redmine_spaces = [...set];
    await saveConfig(config);
  }
}

// Search pages to walk for one issue id. A hundred hits per page; an issue id
// rarely appears in more than a handful of messages.
const SEARCH_MAX_PAGES = 3;

// Locate an issue's thread(s) with Chat's server-side search: one indexed call
// that reaches threads of any age, unlike the page-by-page scan. Every hit in a
// configured space is kept (multi-space aware); a hit that is a reply has its
// root resolved via the permanent root cache. Throws on an API error.
async function searchLocations(issueId, config, rootCache = {}, scope = readScope(config)) {
  const results = [];
  let pageToken;
  for (let page = 0; page < SEARCH_MAX_PAGES; page++) {
    const res = await searchMessages(phraseFilter(issueId), { pageToken });
    results.push(...(res.results || []));
    pageToken = res.nextPageToken;
    if (!pageToken) break;
  }

  const candidates = threadCandidates(results, {
    scope: new Set(scope.values()),
    aliasBySpace: Object.fromEntries(scope),
    urlPattern: config.redmine_url_pattern,
  });
  const now = new Date().toISOString();
  const roots = await mapWithConcurrency(candidates, (c) => {
    if (!c.root) return resolveThreadRoot(c.spaceId, c.thread, config, rootCache);
    return (rootCache[c.thread] = { ...c.root, resolved_at: now });
  });

  const found = {};
  candidates.forEach((c, i) => {
    if (found[c.alias] || roots[i]?.issue_id !== String(issueId)) return;
    found[c.alias] = { space: c.spaceId, thread: c.thread, space_alias: c.alias, first_message: roots[i].first_message, indexed_at: now, found_by: "chat_search" };
  });
  return found;
}

// Search first. Search never returns messages posted by Chat apps/bots,
// Chat-app DMs, blocked users or muted spaces, so a bot-started thread in
// another space can be missed. Default: a search hit returns at once (~1.6s)
// marked scan_ran: false. With `scan`, also run the scoped scan over the
// learned redmine_spaces (minus spaces search covered, ~70s cold) and merge.
// Zero hits or a search error → full scan fallback (scoped, then all allowed).
async function findLocations(issueId, config, rootCache = {}, scope = readScope(config), { scan = false } = {}) {
  let searched = {};
  try {
    searched = await searchLocations(issueId, config, rootCache, scope);
  } catch (e) {
    console.error(`lwchat: Chat search failed (${e.message}); falling back to scan`);
  }

  const plan = scanPlan(Object.keys(searched).length, scan);
  let found;
  if (plan.scan === "none") {
    found = searched;
  } else if (plan.scan === "scoped") {
    const fullList = spacesToScan(config);
    const rest = (config.redmine_spaces || []).filter((a) => fullList.includes(a) && !searched[a]);
    const scanned = rest.length ? await scanSpaces(issueId, rest, config, rootCache) : {};
    found = mergeLocations(searched, scanned);
  } else {
    found = mergeLocations({}, await scanLocations(issueId, config, rootCache));
  }
  for (const loc of Object.values(found)) loc.scan_ran = plan.complete;
  await learnRedmineSpaces(config, Object.keys(found));
  return found;
}

// Resolve which space(s) an issue's thread lives in.
// Cache holds only the thread *location* (stable id), never messages —
// read/reply always fetch live messages. TTL (config.cache_ttl_seconds,
// default 5 min) controls when we re-scan to catch a thread newly appearing
// in another space; a stale cache is still used to identify thread ids, and
// is the fallback if a live re-scan fails.
async function resolveLocations(issueId, { allowedOnly = false, scan = false } = {}) {
  const config = await loadConfig();
  const onlyAllowed = (locs) => {
    if (!allowedOnly) return locs;
    const allowed = allowedIds(config);
    return Object.fromEntries(Object.entries(locs).filter(([, l]) => allowed.has(l.space)));
  };
  const ttlMs = (config.cache_ttl_seconds ?? DEFAULT_CACHE_TTL_SECONDS) * 1000;
  const cached = normalizeLocations((await loadIndex())[issueId]);
  const hasCache = Object.keys(onlyAllowed(cached)).length > 0;
  const fresh = hasCache && Date.now() - freshestTs(cached) < ttlMs;

  // --scan always runs live: the user asked for the slow, complete lookup.
  if (fresh && !scan) return onlyAllowed(cached); // within TTL — trust cache, skip the scan

  // Permanent root cache, shared across the scan and persisted if it grew, so a
  // thread's ancient root is fetched at most once ever.
  const rootCache = await loadThreadRoots();
  const rootsBefore = Object.keys(rootCache).length;

  let scanned;
  try {
    scanned = await findLocations(issueId, config, rootCache, await searchScope(config, { allowedOnly }), { scan });
  } catch (e) {
    if (hasCache) return onlyAllowed(cached); // network failed but the thread id is still valid
    throw e;
  } finally {
    if (Object.keys(rootCache).length !== rootsBefore) await saveThreadRoots(rootCache);
  }

  // Fresh scan wins for overlapping spaces; keep cached-only locations so a
  // thread that aged out of the scan window isn't lost.
  const merged = { ...cached, ...scanned };
  if (Object.keys(merged).length > 0) {
    const idx = await loadIndex();
    idx[issueId] = merged;
    await saveIndex(idx);
  }
  return onlyAllowed(merged);
}

// --- members ---

// Build a complete name → user-id map for a space.
//
// Source of truth for membership: spaces.members.list (the real roster API,
// one call per space, returns every HUMAN). Names come from a layered
// resolver:
//   1. People API batchGet → org-wide displayName (needs directory.readonly).
//   2. Annotation cache → name as actually rendered in past @mentions.
//   3. Fallback → bare users/<id> (so the entry still exists).
//
// Cached in ~/.lwchat/cache/members.json for 24 h. The previous version
// missed anyone who hadn't been @mentioned recently.
async function buildSpaceMemberMap(spaceId) {
  const memberships = await listAllMembers(spaceId);
  const userIds = memberships
    .map((m) => m.member?.name)
    .filter((id) => id && id.startsWith("users/"));

  // Source of truth for membership: spaces.members.list (real roster).
  // Source of truth for names: People API Directory batch lookup. ADR-014
  // removed the legacy annotation-scrape fallback — at Linways every member
  // is in the org directory, so the fallback never fires and just adds
  // ~10 paginated message calls per space to every warm.
  let directoryNames = new Map();
  try {
    directoryNames = await peopleBatchGet(userIds);
  } catch {
    // best-effort — leave names empty so the entry still exists below
  }

  const map = new Map();
  for (const id of userIds) {
    map.set(id, directoryNames.get(id)?.name || id);
  }
  return map;
}

async function getMemberMap(spaceId) {
  const membersData = await loadMembers();
  const cached = membersData.spaces?.[spaceId];

  if (cached && cached.updated_at && (Date.now() - new Date(cached.updated_at).getTime()) < MEMBERS_CACHE_TTL_MS) {
    return new Map(Object.entries(cached.members));
  }

  const map = await buildSpaceMemberMap(spaceId);

  if (!membersData.spaces) membersData.spaces = {};
  membersData.spaces[spaceId] = {
    members: Object.fromEntries(map),
    updated_at: new Date().toISOString(),
  };
  await saveMembers(membersData);

  return map;
}

async function cmdMembers(spaceAlias, json) {
  const config = await loadConfig();
  const aliases = spaceAlias
    ? [spaceAlias]
    : Object.keys(config.spaces);

  const allMembers = {};

  for (const alias of aliases) {
    const spaceId = config.spaces[alias];
    if (!spaceId) continue;

    const map = await getMemberMap(spaceId);
    allMembers[alias] = Object.fromEntries(map);
  }

  if (json) {
    out({ ok: true, members: allMembers }, true);
  } else {
    for (const [alias, members] of Object.entries(allMembers)) {
      console.log(`\n${alias}:`);
      const sorted = Object.entries(members).sort((a, b) => a[1].localeCompare(b[1]));
      for (const [id, name] of sorted) {
        console.log(`  ${name} → ${id}`);
      }
    }
  }
}

async function cmdMembersRefresh(spaceAlias, json) {
  const config = await loadConfig();
  const aliases = spaceAlias
    ? [spaceAlias]
    : Object.keys(config.spaces);

  const membersData = await loadMembers();
  if (!membersData.spaces) membersData.spaces = {};

  let total = 0;
  for (const alias of aliases) {
    const spaceId = config.spaces[alias];
    if (!spaceId) continue;

    const map = await buildMemberMap(spaceId);
    membersData.spaces[spaceId] = {
      members: Object.fromEntries(map),
      updated_at: new Date().toISOString(),
    };
    total += map.size;
  }

  await saveMembers(membersData);

  if (json) {
    out({ ok: true, total_members: total }, true);
  } else {
    console.log(`Refreshed ${total} members across ${aliases.length} space(s).`);
  }
}

// --- backup ---

async function cmdBackup(label, json) {
  const result = await createBackup(label);
  if (json) {
    out({ ok: true, ...result }, true);
  } else {
    console.log(`Backup created: ${result.name}`);
    console.log(`Location: ${result.path}`);
    console.log(`Files: ${result.files.join(", ")}`);
  }
}

async function cmdRestore(name, json) {
  if (!name) {
    const backups = await listBackups();
    if (backups.length === 0) {
      fail("No backups found. Create one with: lwchat backup", null, json);
    }
    name = backups[0].name;
    if (!json) console.log(`Restoring latest backup: ${name}`);
  }

  const result = await restoreBackup(name);
  if (json) {
    out({ ok: true, ...result }, true);
  } else {
    console.log(`Restored from: ${result.name}`);
    console.log(`Files: ${result.restored.join(", ")}`);
  }
}

async function cmdBackupList(json) {
  const backups = await listBackups();
  if (json) {
    out({ ok: true, backups }, true);
  } else {
    if (backups.length === 0) {
      console.log("No backups found.");
      return;
    }
    console.log("Backups:\n");
    for (const b of backups) {
      const label = b.label ? ` (${b.label})` : "";
      const files = b.files ? ` [${b.files.join(", ")}]` : "";
      console.log(`  ${b.name}${label}${files}`);
    }
  }
}

async function cmdBackupDelete(name, json) {
  const result = await deleteBackup(name);
  if (json) {
    out({ ok: true, deleted: result.name }, true);
  } else {
    console.log(`Deleted backup: ${result.name}`);
  }
}

export {
  cmdAuthLogin,
  cmdAuthStatus,
  cmdDoctor,
  cmdDoc,
  cmdMe,
  cmdSpaces,
  cmdSpacesAdd,
  cmdSpacesRemove,
  cmdSpacesFetch,
  cmdSpacesSync,
  cmdSpacesAllowance,
  cmdFind,
  cmdRead,
  cmdDigest,
  cmdInbox,
  cmdMentions,
  cmdStandup,
  cmdStandupTeam,
  cmdStandupCron,
  cmdReleaseStatus,
  cmdReleaseAudit,
  cmdReleaseAuditCron,
  cmdBy,
  cmdReply,
  cmdPost,
  cmdDm,
  cmdDirectory,
  cmdWarm,
  cmdSearch,
  cmdThreads,
  cmdIndex,
  cmdCache,
  cmdMembers,
  cmdMembersRefresh,
  cmdBackup,
  cmdRestore,
  cmdBackupList,
  cmdBackupDelete,
};
