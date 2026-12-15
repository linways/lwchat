import { test } from "node:test";
import assert from "node:assert/strict";
import { clip, displayName, handle, inboxView, searchView, threadView } from "../lib/kesta-ui.js";

const T1 = "spaces/AAAA1111/threads/BBBB2222";
const T2 = "spaces/AAAA1111/threads/CCCC3333";
const mention = (thread, awaiting) => ({
  issue_id: 4521, space_alias: "exam-controller", thread, mentioned_by: "Asha",
  awaiting_reply: awaiting, last_activity: "2026-11-26T10:05:00Z",
  snippet: "Can you check the hall ticket export?",
});

test("the manifest has one entry that opens a route the tool serves", async () => {
  const { manifest } = await handle("manifest");
  assert.equal(manifest.id, "chat");
  assert.equal(manifest.entries[0].route, "chat");
});

test("the inbox groups what awaits a reply first and offers reply and copy", () => {
  const view = inboxView([mention(T2, false), mention(T1, true)], 7);
  assert.equal(view.sections[0].title, "Awaiting your reply");
  const row = view.sections[0].items[0];
  assert.equal(row.id, T1);
  assert.equal(row.subtitle, "Asha · exam-controller · #4521");
  assert.equal(row.accessories[0].tag, "Awaiting reply");
  assert.equal(view.sections[1].title, "Replied");
  assert.equal(view.filters[0].value, "7");
  assert.equal(view.detail.route, "chat-thread");
  const reply = row.actions[0];
  assert.deepEqual([reply.id, reply.safety, reply.kind], ["reply", "write", "input"]);
  assert.deepEqual(reply.run.params, { thread: T1 });
});

test("rows with a bad thread are dropped and an empty inbox says so", () => {
  const view = inboxView([mention("--evil", true)], 3);
  assert.equal(view.sections[0].items[0].id, "info:none");
});

test("copy gives the whole message, not the shortened title", () => {
  const long = "word ".repeat(60);
  const item = inboxView([{ ...mention(T1, true), snippet: long }], 3).sections[0].items[0];
  assert.ok(item.title.endsWith("…"));
  assert.equal(item.actions[1].text, long);
});

test("search is remote and explains an empty box", () => {
  const hit = { thread: T1, space_alias: "exam-controller", sender_name: "Ravi", created: "2026-11-25T09:00:00Z", snippet: "deploy done" };
  const view = searchView("deploy", [hit]);
  assert.equal(view.search.filtering, "remote");
  assert.equal(view.sections[0].items[0].subtitle, "Ravi · exam-controller");
  assert.equal(searchView("", []).sections[0].items[0].id, "info:type");
  assert.equal(searchView("zzz", []).sections[0].items[0].id, "info:none");
});

test("a thread is plain text, oldest first, and never markup", () => {
  const read = {
    target: { space_alias: "exam-controller" }, message_count: 1, participants: ["users/1", "users/1"],
    messages: [{ sender_name: "Asha", created: "2026-11-26T10:00:00Z", text: "**not markdown** [x](http://e)" }],
  };
  const view = threadView(T1, read);
  const event = view.sections[0].timeline[0];
  assert.equal(event.who, "Asha");
  assert.equal(event.text, "**not markdown** [x](http://e)");
  assert.ok(!("markdown" in event));
  assert.equal(view.fields.find((f) => f.label === "People").value, "Someone");
  assert.equal(view.actions[0].id, "reply");
});

test("names and clips", () => {
  assert.equal(displayName("users/10184929405868390119"), "Someone");
  assert.equal(displayName("Asha Rao"), "Asha Rao");
  assert.equal(clip("a  b\n c", 90), "a b c");
});

test("unknown routes and bad threads are errors, not commands", async () => {
  await assert.rejects(handle("nope"), /unknown screen/);
  await assert.rejects(handle("chat-thread", { id: "--help" }), /not a Chat thread/);
  await assert.rejects(handle("chat-reply", { thread: "--help", message: "hi" }), /can't be replied/);
});
