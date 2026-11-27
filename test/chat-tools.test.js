import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_REPLY, checkReply, isThread, pickDays, reply, thread } from "../lib/chat-tools.js";

const T = "spaces/AAAA1111/threads/BBBB2222";

test("only a spaces/…/threads/… name counts as a thread", () => {
  assert.ok(isThread(T));
  for (const bad of ["", "--help", "spaces/x", "spaces/a/threads/", "spaces/a/threads/b/extra", "spaces/a b/threads/c", "-spaces/a/threads/b", undefined, 5]) {
    assert.ok(!isThread(bad), String(bad));
  }
});

test("a reply is checked before anything reaches Chat", async () => {
  assert.equal(checkReply(T, "  on it  "), "on it");
  assert.throws(() => checkReply("nope", "hi"), /can't be replied/);
  assert.throws(() => checkReply(T, "   "), /type a message/);
  assert.throws(() => checkReply(T, "x".repeat(MAX_REPLY + 1)), /limited to/);
  await assert.rejects(reply("nope", "hi"), /can't be replied/);
  await assert.rejects(thread("--help"), /not a Chat thread/);
});

test("an odd number of days falls back to 3", () => {
  assert.equal(pickDays("7"), 7);
  assert.equal(pickDays(99), 3);
  assert.equal(pickDays(undefined), 3);
});
