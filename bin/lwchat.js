#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import {
  cmdAuthLogin,
  cmdAuthStatus,
  cmdDoctor,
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
  cmdDoc,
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
} from "../lib/commands.js";
import { cmdMcp } from "../lib/mcp.js";
import { cmdUi } from "../lib/kesta-ui.js";

const HELP = `
lwchat — Google Chat <-> Redmine thread bridge

USAGE:
    lwchat <command> [options] [args]

COMMANDS:
    auth login [--client-id <id> --client-secret <secret> | --import-gws]
    auth status                         Check authentication status
    doctor                              Runtime health check (config, auth, network)

    me [--refresh]                      Show your identity + spaces (writes me.md)

    spaces                              List the space catalog with allowed flags (allowed = default_spaces)
    spaces sync                         Re-sync the catalog of every space you're in (auto-refreshed daily)
    spaces allow <alias|id|name>        Allow a space (scan + post); logged to ~/.lwchat/space-changes.ndjson
    spaces disallow <alias|id|name>     Disallow a space (stays searchable via the catalog)
    spaces fetch                        Raw list of named spaces from Google Chat
    spaces add <alias> <space_id>       Older form: alias + allow a space by id
    spaces remove <alias>               Remove a space

    find    <issue_id> [--allowed-only] [--scan]
                                        Find the issue's thread(s) via Chat search (each location has allowed: true|false).
                                        complete:false = search only; --scan also scans allowed Redmine spaces (slow) for bot-started threads
    read    <target> [--as kind] [--scan] [--limit N] [--analyze|--download] [--out <dir>]
                      Read an issue/thread/space/DM/person with one uniform JSON shape; attachments are always listed
    digest  <issue_id> [--space <a>] [--scan] Merged brief: Redmine status + chat participants/activity + timeline
    inbox   [--days N] [--space <a>] [--allowed-only]
                                        Messages @mentioning you (server-side search, every space you're in), grouped by thread, flagged awaiting-reply
    mentions [--user <who>] [--spaces a,b] [--allowed-only] [--date D | --from D [--to D]]  Threads where someone was @mentioned, by IST day (--user: server-side search)
    standup [--user <name|email|id>] [--hours N] [--space <a>] [--allowed-only] [--card [--webhook <alias|url>]] [--team]
                                        Standup buckets (last 24h, default = you; --user targets a teammate; --team runs every standup_team member; named spaces only, never DMs); --card posts a clickable card to a Chat webhook
    standup team list|add <who>|remove <who>
                                        Manage standup_team (the members --team / the scheduled run cover)
    standup cron install [--at HH:MM] [--days mon-sat] | status | remove
                                        Schedule the Mon–Sat 10:00 auto-post (standup --team --card); logs to ~/.lwchat/cron/standup.log
    release-status <issue_id> [--scan]  Release state from thread hashtags (#qa_release/#tested/#prod_release/#reopened)
                                        + timeline, Redmine status (lwr) and git merges (config.release_repos); flags mismatches
    release-audit [--days N] [--stale-days N] [--space a | --spaces a,b] [--allowed-only] [--card [--webhook <alias|url>]]
                                        Issues stuck in QA / tested-not-in-prod / reopened (default: tags in last 14d, stuck ≥ 2d)
    release-audit cron install [--at HH:MM] [--days mon-sat] | status | remove
                                        Schedule the release-audit card (release-audit --card); logs to ~/.lwchat/cron/release-audit.log
    reply   <issue_id> <message> [--space <a>] [--scan] [--attach <local-path>]
                                        Reply; --space required when issue spans spaces; --attach uploads + attaches a local file

    post    <space> <message> [--thread <name>] [--attach <local-path>]
                                        Post to a space; --thread replies to a specific thread; --attach uploads + attaches a local file (URLs not supported — Google Chat blocks cards for human OAuth)
    dm      <user> <message> [--attach <local-path>]
                                        DM a user (email/name/users/id); auto-creates DM if needed; --attach uploads + attaches a local file
    directory <query> [--refresh]       Search the org directory (cached 24h)
    doc     <url|file-id>               Read a Google Doc or uploaded .docx as text (your own Drive access)
    doc create <title> [--file f | --text s | --stdin] [--plain]
                                        Create a Google Doc (markdown: # headings, - / 1. lists, **bold**, *italic*); prints its URL
    doc append <url|id> (--file f | --text s | --stdin) [--plain]
                                        Add content at the end of a native Doc
    doc write  <url|id> (--file f | --text s | --stdin) [--plain]
                                        Replace the whole body (version history can restore it)
    doc replace <url|id> --find A --with B [--case-sensitive]
                                        Replace every occurrence of A
    doc batch  <url|id> --requests <file.json | ->
                                        Send raw Docs API batchUpdate requests (tables, links, images…)
                                        All doc writes take --dry-run: show the requests, send nothing
    warm                                Pre-fetch all configured spaces' members + names (cache hot)
    search  <term> [--space <a> | --spaces a,b,c] [--allowed-only] [--limit N] [--case-sensitive]
                                        Search messages with Chat server-side search over every space you're in (no scan: bot posts and muted spaces aren't returned). Each hit has allowed: true|false

    threads [--space <alias>]           List recent threads
    by      <user> [--space <a>] [--allowed-only] [--include-replies] [--limit N]
                                        A person's recent posts via server-side search (top-level by default; --include-replies widens)
    index   [--space <alias>] [--deep]   Pre-build the thread-to-issue cache by scanning allowed spaces (--deep = one-time historical backfill; find works without it)
    cache   [show]                      Show cached threads + freshness (TTL)
    cache   clear                       Clear the thread, member and directory caches

    members [--space <alias>]           List space members (name → user ID)
    members refresh [--space <alias>]   Refresh member cache from API

    backup  [label]                     Backup config, tokens, and cache
    backup  list                        List all backups
    backup  delete <name>               Delete a backup
    restore [name]                      Restore from backup (latest if no name)

    ui <route>                          kesta-ui/1: native screens for the Kesta launcher (request JSON on stdin, reply on stdout)
    mcp                                 MCP server over stdio: inbox, search, thread and reply tools for AI agents

    uninstall                           Remove AI-tool symlinks + npm unlink (preserves ~/.lwchat/)

FLAGS:
    --json          Machine-readable JSON output
    -h, --help      Show this help

SETUP:
    # Sign in (bundled Workspace OAuth client; --client-id/--client-secret for your own,
    # --import-gws to reuse gws credentials)
    lwchat auth login

    # Catalog every space you're in, then allow the ones lwchat may post in / scan
    lwchat spaces sync
    lwchat spaces allow "V4 - EXAM CONTROLLER"

EXAMPLES:
    lwchat find 126270
    lwchat read 126270 --json
    lwchat reply 126270 "Deployed to staging"
    lwchat threads --space exam-controller
`.trim();

async function main() {
  const args = process.argv.slice(2);

  if (args.length === 0 || args.includes("-h") || args.includes("--help")) {
    console.log(HELP);
    process.exit(0);
  }

  // Strip known global boolean flags so they never leak into positional args
  // (e.g. `reply <id> "msg" --json` must not append "--json" to the message).
  // Value-flags like --space / --client-id are NOT global; their command
  // handlers consume them positionally, so they stay in cleanArgs.
  const readRequested = args[0] === "read";
  const GLOBAL_FLAGS = new Set(["--json", "--verbose", "--case-sensitive", "--include-replies", "--deep", "--card", "--team", "--allowed-only", "--scan"]);
  const COMMAND_FLAGS = new Set([
    ...(readRequested ? ["--force", "--analyze", "--download"] : []),
  ]);
  const json = args.includes("--json");
  const caseSensitive = args.includes("--case-sensitive");
  const allowedOnly = args.includes("--allowed-only");
  const scan = args.includes("--scan"); // find/read/digest/reply: also scan allowed Redmine spaces
  const includeReplies = args.includes("--include-replies");
  const deep = args.includes("--deep");
  const card = args.includes("--card");
  const team = args.includes("--team");
  const readForce = readRequested && args.includes("--force");
  const analyze = readRequested && args.includes("--analyze");
  const download = readRequested && args.includes("--download");
  let cleanArgs = args.filter((a) => !GLOBAL_FLAGS.has(a) && !COMMAND_FLAGS.has(a));

  // Pull a value-flag (e.g. --space exam-controller) out of the args and
  // return its value plus the args with the flag+value removed. Used so the
  // flag never leaks into positional args like the reply message.
  const popFlag = (name) => {
    const i = cleanArgs.indexOf(name);
    if (i === -1) return undefined;
    const value = cleanArgs[i + 1];
    cleanArgs = cleanArgs.slice(0, i).concat(cleanArgs.slice(i + 2));
    return value;
  };
  const spaceFlag = popFlag("--space");
  const threadFlag = popFlag("--thread");
  const spacesFlag = popFlag("--spaces"); // comma-separated list
  const limitFlag = popFlag("--limit");
  const daysFlag = popFlag("--days"); // recency window — for `inbox` / `release-audit`
  const staleDaysFlag = popFlag("--stale-days"); // release-audit: stuck threshold
  const hoursFlag = popFlag("--hours"); // recency window in hours — for `standup`
  const userFlag = popFlag("--user");   // standup: target user (name/email/id)
  const dateFlag = popFlag("--date");
  const fromFlag = popFlag("--from");
  const toFlag = popFlag("--to");
  const atFlag = popFlag("--at");        // standup cron: time HH:MM
  const webhookFlag = popFlag("--webhook"); // alias or url — for `standup --card`
  const attachFlag = popFlag("--attach"); // local file path — for `post` / `reply` / `dm`
  const asFlag = readRequested ? popFlag("--as") : undefined; // read target hint: issue/thread/space/dm/person
  const outFlag = readRequested ? popFlag("--out") : undefined; // local output directory — for read attachment downloads

  // Dangling-flag detection: `lwchat post sp "msg" --attach` (no value
  // after) leaves popFlag returning undefined, and the message would
  // otherwise post WITHOUT the attachment the user clearly intended.
  // Disambiguate "flag absent" from "flag present but valueless" by
  // checking the original args. Match the rest of the CLI's error
  // shape — emit JSON when --json is set, plain stderr otherwise.
  if (attachFlag === undefined && args.includes("--attach")) {
    const msg = "--attach needs a value (local file path). Got nothing after --attach.";
    if (json) console.log(JSON.stringify({ ok: false, error: msg }));
    else console.error(`error: ${msg}`);
    process.exit(1);
  }
  for (const [flag, val] of [["--date", dateFlag], ["--from", fromFlag], ["--to", toFlag]]) {
    if (val === undefined && args.includes(flag)) {
      const msg = `${flag} needs a value (YYYY-MM-DD). Got nothing after ${flag}.`;
      if (json) console.log(JSON.stringify({ ok: false, error: msg }));
      else console.error(`error: ${msg}`);
      process.exit(1);
    }
  }
  if (readRequested && outFlag === undefined && args.includes("--out")) {
    const msg = "--out needs a value (local directory path). Got nothing after --out.";
    if (json) console.log(JSON.stringify({ ok: false, error: msg }));
    else console.error(`error: ${msg}`);
    process.exit(1);
  }
  if (readRequested && asFlag === undefined && args.includes("--as")) {
    const msg = "--as needs a value (issue, thread, space, dm, or person). Got nothing after --as.";
    if (json) console.log(JSON.stringify({ ok: false, error: msg }));
    else console.error(`error: ${msg}`);
    process.exit(1);
  }

  const cmd = cleanArgs[0];
  const sub = cleanArgs[1];

  try {
    switch (cmd) {
      case "auth":
        if (sub === "login") {
          await cmdAuthLogin(cleanArgs.slice(2));
        } else if (sub === "status") {
          await cmdAuthStatus(json);
        } else {
          console.error("Usage: lwchat auth [login|status]");
          process.exit(1);
        }
        break;

      case "doctor":
        await cmdDoctor(json);
        break;

      case "me":
        await cmdMe(cleanArgs.slice(1), json);
        break;

      case "spaces":
        if (sub === "add") {
          const alias = cleanArgs[2];
          const spaceId = cleanArgs[3];
          if (!alias || !spaceId) {
            console.error("Usage: lwchat spaces add <alias> <space_id>");
            process.exit(1);
          }
          await cmdSpacesAdd(alias, spaceId, json);
        } else if (sub === "remove") {
          const alias = cleanArgs[2];
          if (!alias) {
            console.error("Usage: lwchat spaces remove <alias>");
            process.exit(1);
          }
          await cmdSpacesRemove(alias, json);
        } else if (sub === "fetch") {
          await cmdSpacesFetch(json);
        } else if (sub === "sync") {
          await cmdSpacesSync(json);
        } else if (sub === "allow" || sub === "disallow") {
          const query = cleanArgs.slice(2).join(" ");
          if (!query) {
            console.error(`Usage: lwchat spaces ${sub} <alias|spaces/id|name-substring>`);
            process.exit(1);
          }
          await cmdSpacesAllowance(query, sub, json);
        } else {
          await cmdSpaces(json);
        }
        break;

      case "find": {
        const issueId = cleanArgs[1];
        if (!issueId) {
          console.error("Usage: lwchat find <issue_id>");
          process.exit(1);
        }
        await cmdFind(issueId, json, { allowedOnly, scan });
        break;
      }

      case "read": {
        const target = cleanArgs[1];
        if (!target) {
          console.error("Usage: lwchat read <target> [--as issue|thread|space|dm|person] [--limit N] [--analyze|--download] [--out <dir>]");
          process.exit(1);
        }
        const limit = limitFlag ? parseInt(limitFlag, 10) : 30;
        await cmdRead(target, { spaceAlias: spaceFlag, asHint: asFlag, limit, analyze, download, outDir: outFlag, force: readForce, scan }, json);
        break;
      }

      case "digest": {
        const issueId = cleanArgs[1];
        if (!issueId) {
          console.error("Usage: lwchat digest <issue_id> [--space <alias>]");
          process.exit(1);
        }
        await cmdDigest(issueId, spaceFlag, json, { scan });
        break;
      }

      case "inbox": {
        const days = daysFlag ? parseInt(daysFlag, 10) : 14;
        await cmdInbox({ days, spaceAlias: spaceFlag, allowedOnly }, json);
        break;
      }

      case "mentions": {
        const spaceAliases = spacesFlag ? spacesFlag.split(",").map((s) => s.trim()).filter(Boolean) : spaceFlag ? [spaceFlag] : null;
        await cmdMentions({ userArg: userFlag, spaceAliases, date: dateFlag, from: fromFlag, to: toFlag, allowedOnly }, json);
        break;
      }

      case "standup": {
        const subc = cleanArgs[1];
        if (subc === "team") { await cmdStandupTeam(cleanArgs[2], cleanArgs[3], json); break; }
        if (subc === "cron") { await cmdStandupCron(cleanArgs[2], { at: atFlag, days: daysFlag }, json); break; }
        const hours = hoursFlag ? parseInt(hoursFlag, 10) : 24;
        await cmdStandup({ hours, spaceAlias: spaceFlag, card, webhook: webhookFlag, user: userFlag, team, allowedOnly }, json);
        break;
      }

      case "release-status": {
        const issueId = cleanArgs[1];
        if (!issueId) {
          console.error("Usage: lwchat release-status <issue_id> [--scan] [--json]");
          process.exit(1);
        }
        await cmdReleaseStatus(issueId, json, { scan });
        break;
      }

      case "release-audit": {
        if (cleanArgs[1] === "cron") { await cmdReleaseAuditCron(cleanArgs[2], { at: atFlag, days: daysFlag }, json); break; }
        const spaceList = spacesFlag ? spacesFlag.split(",").map((s) => s.trim()).filter(Boolean) : (spaceFlag ? [spaceFlag] : null);
        await cmdReleaseAudit({
          days: daysFlag ? parseInt(daysFlag, 10) : 14,
          staleDays: staleDaysFlag ? Number(staleDaysFlag) : 2,
          spaceList, allowedOnly, card, webhook: webhookFlag,
        }, json);
        break;
      }

      case "by": {
        const user = cleanArgs[1];
        if (!user) {
          console.error("Usage: lwchat by <email|name|users/id> [--space <alias>] [--include-replies] [--limit N]");
          process.exit(1);
        }
        const limit = limitFlag ? parseInt(limitFlag, 10) : 10;
        await cmdBy(user, { spaceAlias: spaceFlag, includeReplies, limit, allowedOnly }, json);
        break;
      }

      case "reply": {
        const issueId = cleanArgs[1];
        const message = cleanArgs.slice(2).join(" ");
        if (!issueId || !message) {
          console.error('Usage: lwchat reply <issue_id> "message" [--space <alias>] [--attach <local-path>]');
          process.exit(1);
        }
        await cmdReply(issueId, message, spaceFlag, attachFlag, json, { scan });
        break;
      }

      case "post": {
        const space = cleanArgs[1];
        const message = cleanArgs.slice(2).join(" ");
        if (!space || !message) {
          console.error('Usage: lwchat post <space_alias|spaces/id> "message" [--thread <thread_name>] [--attach <local-path>]');
          process.exit(1);
        }
        await cmdPost(space, message, threadFlag, attachFlag, json);
        break;
      }

      case "dm": {
        const user = cleanArgs[1];
        const message = cleanArgs.slice(2).join(" ");
        if (!user || !message) {
          console.error('Usage: lwchat dm <email|name|users/id> "message" [--attach <local-path>]');
          process.exit(1);
        }
        await cmdDm(user, message, attachFlag, json);
        break;
      }

      case "warm":
        await cmdWarm(json);
        break;

      case "directory": {
        const refresh = cleanArgs.includes("--refresh");
        const queryParts = cleanArgs.slice(1).filter((a) => a !== "--refresh");
        const query = queryParts.join(" ");
        if (!query) {
          console.error("Usage: lwchat directory <name or email> [--refresh]");
          process.exit(1);
        }
        await cmdDirectory(query, refresh, json);
        break;
      }

      case "doc": {
        await cmdDoc(cleanArgs.slice(1), json, caseSensitive);
        break;
      }

      case "search": {
        const term = cleanArgs.slice(1).join(" ");
        if (!term) {
          console.error('Usage: lwchat search <term> [--space <alias> | --spaces a,b,c] [--allowed-only] [--limit N] [--case-sensitive]');
          process.exit(1);
        }
        const spaceList = spacesFlag ? spacesFlag.split(",").map((s) => s.trim()).filter(Boolean) : null;
        const limit = limitFlag ? parseInt(limitFlag, 10) : 30;
        await cmdSearch(term, { spaceAlias: spaceFlag, spaceList, limit, caseSensitive, allowedOnly }, json);
        break;
      }

      case "threads": {
        await cmdThreads(spaceFlag, json);
        break;
      }

      case "index": {
        await cmdIndex(spaceFlag, json, { deep });
        break;
      }

      case "cache":
        await cmdCache(sub, json);
        break;

      case "members": {
        if (sub === "refresh") {
          await cmdMembersRefresh(spaceFlag, json);
        } else {
          await cmdMembers(spaceFlag, json);
        }
        break;
      }

      case "backup":
        if (sub === "list") {
          await cmdBackupList(json);
        } else if (sub === "delete") {
          const name = cleanArgs[2];
          if (!name) {
            console.error("Usage: lwchat backup delete <name>");
            process.exit(1);
          }
          await cmdBackupDelete(name, json);
        } else {
          await cmdBackup(sub || undefined, json);
        }
        break;

      case "restore": {
        const name = cleanArgs[1];
        await cmdRestore(name, json);
        break;
      }

      case "ui": {
        // Replies as a kesta-ui/1 envelope itself, even on failure.
        if (!sub) {
          console.error("Usage: lwchat ui <route>   (request JSON on stdin; try `lwchat ui manifest`)");
          process.exit(1);
        }
        await cmdUi(sub);
        break;
      }

      case "mcp":
        await cmdMcp();
        break;

      case "uninstall": {
        // Shortcut for `node install.mjs uninstall` so users don't need to
        // remember the repo path. install.mjs lives at the repo root; this
        // binary lives at <repo>/bin/lwchat.js — one level up.
        const installScript = resolve(dirname(fileURLToPath(import.meta.url)), "..", "install.mjs");
        execFileSync("node", [installScript, "uninstall"], { stdio: "inherit" });
        break;
      }

      default:
        console.error(`Unknown command: ${cmd}`);
        console.log(HELP);
        process.exit(1);
    }
  } catch (e) {
    if (json) {
      console.log(JSON.stringify({ ok: false, error: e.message }));
    } else {
      console.error(`error: ${e.message}`);
    }
    process.exit(1);
  }
}

main();
