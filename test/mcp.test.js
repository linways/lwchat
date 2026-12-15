import { test } from "node:test";
import assert from "node:assert/strict";
import { TOOLS, handle, toolList } from "../lib/mcp.js";

const call = (name, args) => handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });

test("tools are valid, unique and annotated; only the reply writes", () => {
  const names = new Set();
  for (const t of TOOLS) {
    assert.ok(!names.has(t.name) && /^[a-z_]{1,64}$/.test(t.name), t.name);
    names.add(t.name);
    assert.ok(t.description);
  }
  const list = Object.fromEntries(toolList().map((t) => [t.name, t]));
  assert.equal(list.chat_inbox.annotations.readOnlyHint, true);
  assert.equal(list.chat_reply.annotations.readOnlyHint, false);
  assert.ok(list.chat_reply.inputSchema.properties.dry_run, "a write must be previewable");
});

test("protocol basics", async () => {
  const init = await handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
  assert.equal(init.result.protocolVersion, "2024-11-05");
  assert.match(init.result.instructions, /go-ahead/);
  assert.equal(await handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  assert.deepEqual((await handle({ jsonrpc: "2.0", id: 2, method: "ping" })).result, {});
  assert.equal((await handle({ jsonrpc: "2.0", id: 3, method: "nope" })).error.code, -32601);
});

test("a reply preview shows what would be sent and sends nothing", async () => {
  const got = await call("chat_reply", { thread: "spaces/A1/threads/B2", message: " on it ", dry_run: true });
  const body = JSON.parse(got.result.content[0].text);
  assert.deepEqual(body, { dry_run: true, would_send: { thread: "spaces/A1/threads/B2", message: "on it" } });
});

test("bad input comes back as a tool error the model can read", async () => {
  for (const [name, args] of [["chat_reply", { thread: "--x", message: "hi" }], ["chat_thread", { thread: "nope" }], ["chat_search", { term: " " }], ["ghost", {}]]) {
    const got = (await call(name, args)).result;
    assert.equal(got.isError, true, name);
  }
});
