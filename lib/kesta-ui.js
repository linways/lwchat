// `lwchat ui <route>` — the kesta-ui/1 protocol, so the Kesta launcher can draw
// Chat natively: request JSON on stdin, `{schema, ok, data}` on stdout. lwchat
// keeps the sign-in, the network and every rule about what may be posted; this
// file only describes what to show. Message text is other people's data: it is
// shown as plain text (never `markdown`) and never reaches a command except
// through chat-tools.js, which checks it.
//
// Routes are global in `kesta open <route>`, so they carry the tool's name.

import { DAYS, inbox, isThread, pickDays, reply, search, thread } from "./chat-tools.js";

const SCHEMA = "kesta-ui/1";
const MAX_REQUEST = 1 << 20;
const SNIPPET = 90;

function clip(text, max) {
  const flat = String(text ?? "").split(/\s+/).filter(Boolean).join(" ");
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : flat;
}

// A name for display; lwchat sometimes only has a numeric Chat id.
function displayName(name) {
  const last = String(name ?? "").split("/").pop();
  return !last || /^\d+$/.test(last) ? "Someone" : last;
}

function manifest() {
  return {
    manifest: {
      id: "chat",
      title: "Chat",
      entries: [{
        route: "chat",
        title: "Chat",
        subtitle: "Google Chat mentions, search and replies (lwchat)",
        keywords: ["chat", "lwchat", "google chat", "mentions", "messages", "inbox"],
      }],
    },
  };
}

const tabs = () => [
  { route: "chat", title: "Inbox", badge_route: "chat-count" },
  { route: "chat-search", title: "Search" },
];

const replyAction = (threadName) => ({
  id: "reply", title: "Reply", shortcut: "r", safety: "write", kind: "input",
  input: { placeholder: "Reply in this thread…", multiline: false },
  run: { route: "chat-reply", params: { thread: threadName }, input_param: "message" },
});

const copyAction = (text) => ({ id: "copy", title: "Copy text", shortcut: "c", kind: "copy", text });

function threadItem({ thread: id, title, text, subtitle, accessories, keywords = [] }) {
  return {
    id, title, subtitle, icon: "bell", accessories, keywords,
    actions: [replyAction(id), copyAction(text)],
  };
}

function inboxView(items, days) {
  const row = (m) => {
    const snippet = m.snippet || "(no text)";
    const issue = m.issue_id ? ` · #${m.issue_id}` : "";
    const from = m.mentioned_by || "someone";
    const accessories = [];
    if (m.awaiting_reply) accessories.push({ tag: "Awaiting reply", tone: "warning" });
    if (m.last_activity) accessories.push({ date: m.last_activity });
    return threadItem({
      thread: m.thread,
      title: clip(snippet, SNIPPET),
      text: snippet,
      subtitle: `${from} · ${m.space_alias || ""}${issue}`,
      accessories,
      keywords: [from, m.space_alias || "", issue.replace(" · ", "")],
    });
  };
  const rows = items.filter((m) => isThread(m.thread));
  const sections = [];
  const waiting = rows.filter((m) => m.awaiting_reply);
  const done = rows.filter((m) => !m.awaiting_reply);
  if (waiting.length) sections.push({ title: "Awaiting your reply", items: waiting.map(row) });
  if (done.length) sections.push({ title: "Replied", items: done.map(row) });
  if (!sections.length) {
    sections.push({ items: [{ id: "info:none", title: "No mentions in this time", subtitle: "Try a longer period, or search" }] });
  }
  return {
    type: "list", title: "Chat", tabs: tabs(),
    search: { placeholder: "Filter mentions…", filtering: "local" },
    filters: [{
      id: "days", title: "Last", value: String(days),
      options: DAYS.map((d) => ({ value: String(d), title: d === 1 ? "1 day" : `${d} days` })),
    }],
    detail: { route: "chat-thread", param: "id", debounce_ms: 150 },
    sections,
  };
}

function searchView(term, results) {
  const items = results
    .filter((m) => isThread(m.thread))
    .map((m) => {
      const snippet = m.snippet || "(no text)";
      return threadItem({
        thread: m.thread,
        title: clip(snippet, SNIPPET),
        text: snippet,
        subtitle: `${m.sender_name || "someone"} · ${m.space_alias || ""}`,
        accessories: m.created ? [{ date: m.created }] : [],
      });
    });
  if (!items.length) {
    items.push(term.trim()
      ? { id: "info:none", title: "Nothing found", subtitle: "Chat's own search found no message like that" }
      : { id: "info:type", title: "Type to search every space you're in", subtitle: "Results appear as you type" });
  }
  return {
    type: "list", title: "Chat", tabs: tabs(),
    search: { placeholder: "Search Google Chat…", filtering: "remote" },
    detail: { route: "chat-thread", param: "id", debounce_ms: 150 },
    sections: [{ items }],
  };
}

function threadView(id, read) {
  const messages = read.messages || [];
  const space = read.target?.space_alias || "";
  const timeline = messages.map((m) => ({
    at: m.created || "",
    who: displayName(m.sender_name || m.sender),
    text: m.text || "",
  }));
  const people = [...new Set((read.participants || []).map(displayName))].join(", ");
  const fields = [{ label: "Space", value: space }];
  if (people) fields.push({ label: "People", value: people });
  return {
    type: "detail",
    title: `${space} · ${read.message_count ?? messages.length} messages`,
    fields,
    sections: [{ title: "Conversation", timeline }],
    actions: [replyAction(id), copyAction(messages.at(-1)?.text || "")],
  };
}

// Answers one route: `{view}`, `{result}` or `{manifest}`.
export async function handle(route, params = {}, query = "") {
  switch (route) {
    case "manifest":
      return manifest();
    case "chat": {
      const days = pickDays(params.days);
      const out = await inbox(days);
      return { view: inboxView(out.items || [], days) };
    }
    case "chat-count": {
      const out = await inbox(3);
      const waiting = (out.items || []).filter((m) => m.awaiting_reply).length;
      return { result: { badge: waiting ? String(waiting) : "" } };
    }
    case "chat-search": {
      const out = String(query).trim() ? await search(query, 30) : { results: [] };
      return { view: searchView(String(query), out.results || []) };
    }
    case "chat-thread":
      return { view: threadView(params.id, await thread(params.id, 40)) };
    case "chat-reply":
      await reply(params.thread, params.message);
      return { result: { toast: "Sent", refresh: true } };
    default:
      throw Object.assign(new Error(`unknown screen ${JSON.stringify(route)}`), { code: "UNKNOWN_ROUTE" });
  }
}

async function readStdin() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_REQUEST) break;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// `lwchat ui <route>`: one request on stdin, one reply on stdout.
export async function cmdUi(route) {
  let request = {};
  try {
    request = JSON.parse((await readStdin()) || "{}");
  } catch {
    // an empty or unreadable request is treated as no params
  }
  const params = request.params && typeof request.params === "object" ? request.params : {};
  let envelope;
  try {
    envelope = { schema: SCHEMA, ok: true, data: await handle(route, params, request.query ?? "") };
  } catch (e) {
    envelope = {
      schema: SCHEMA,
      ok: false,
      error: { code: e.code || "CHAT", message: e.message, ...(e.extra?.hint ? { hint: e.extra.hint } : {}) },
    };
  }
  process.stdout.write(`${JSON.stringify(envelope)}\n`);
}

export { clip, displayName, inboxView, searchView, threadView };
