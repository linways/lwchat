// The four things `lwchat ui` and `lwchat mcp` do with Chat: read the
// @mention inbox, search, read one thread, reply in a thread. Both surfaces
// call these, so the checks on what may reach Chat live in one place. Each
// runs the real command body (see capture.js), so the space allow-list, scopes
// and caches apply exactly as on the command line.

import { capture } from "./capture.js";
import { cmdInbox, cmdPost, cmdRead, cmdSearch } from "./commands.js";

export const DAYS = [1, 3, 7, 14];
// A reply is a message sent as you, so it has a size limit.
export const MAX_REPLY = 4000;

const THREAD = /^spaces\/[A-Za-z0-9_-]+\/threads\/[A-Za-z0-9_-]+$/;

// `spaces/AAA/threads/BBB`, the form lwchat prints. Checked before anything
// built from outside data (a view's row, a model's argument) reaches Chat.
export function isThread(value) {
  return typeof value === "string" && THREAD.test(value);
}

export function pickDays(value) {
  const days = Number(value);
  return DAYS.includes(days) ? days : 3;
}

// Messages that @mention you, awaiting-reply first (lwchat inbox, as parsed JSON).
export async function inbox(days) {
  return capture(() => cmdInbox({ days: pickDays(days) }, true));
}

export async function search(term, limit = 30) {
  const text = String(term ?? "").trim();
  if (!text) throw new Error("type something to search for");
  const max = Math.min(Math.max(Number(limit) || 30, 1), 50);
  return capture(() => cmdSearch(text, { limit: max }, true));
}

// One thread, oldest message first.
export async function thread(name, limit = 40) {
  if (!isThread(name)) throw new Error("that is not a Chat thread");
  const max = Math.min(Math.max(Number(limit) || 40, 1), 100);
  const read = await capture(() => cmdRead(name, { asHint: "thread", limit: max }, true));
  read.messages = [...(read.messages || [])].sort((a, b) => (a.created || "").localeCompare(b.created || ""));
  return read;
}

// The message that would be sent, or an error that says why not.
export function checkReply(name, message) {
  if (!isThread(name)) throw new Error("that thread can't be replied to from here");
  const text = String(message ?? "").trim();
  if (!text) throw new Error("type a message to send");
  if ([...text].length > MAX_REPLY) throw new Error(`a reply is limited to ${MAX_REPLY} characters`);
  return text;
}

// Sends a reply in a thread, as you. The space comes from the thread's own
// name, so a reply can't land in a different space than the thread it names,
// and lwchat's allow-list still decides whether that space may be posted to.
export async function reply(name, message) {
  const text = checkReply(name, message);
  const sent = await capture(() => cmdPost(name.split("/threads/")[0], text, name, undefined, true));
  return {
    sent: true,
    thread: name,
    message_name: sent.message_name,
    resolved_text: sent.resolved_text,
    unresolved_mentions: sent.unresolved_mentions,
  };
}
