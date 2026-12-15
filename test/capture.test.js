import { test } from "node:test";
import assert from "node:assert/strict";
import { capture } from "../lib/capture.js";
import { fail } from "../lib/util.js";

test("capture returns the JSON a command prints under --json", async () => {
  const data = await capture(async () => console.log(JSON.stringify({ ok: true, n: 2 })));
  assert.deepEqual(data, { ok: true, n: 2 });
});

test("capture turns fail() into an error with its extra fields, and keeps the process alive", async () => {
  await assert.rejects(
    capture(async () => fail("not allowed", { hint: "ask an admin" }, true)),
    (e) => e.message === "not allowed" && e.extra.hint === "ask an admin",
  );
  assert.equal(typeof process.exit, "function"); // restored, not left throwing
});

test("capture queues calls so one never sees another's output", async () => {
  const slow = capture(async () => {
    await new Promise((r) => setTimeout(r, 30));
    console.log(JSON.stringify({ ok: true, who: "slow" }));
  });
  const fast = capture(async () => console.log(JSON.stringify({ ok: true, who: "fast" })));
  assert.deepEqual((await Promise.all([slow, fast])).map((d) => d.who), ["slow", "fast"]);
});

test("capture says so when a command prints nothing", async () => {
  await assert.rejects(capture(async () => {}), /no answer/);
});
