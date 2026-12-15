// Runs a command body in-process and returns the JSON it prints under --json.
//
// `lwchat ui` and `lwchat mcp` reuse the real command bodies instead of
// re-implementing them, so write guards, scopes and caches behave exactly as
// they do on the command line. Commands print with console.log and end with
// process.exit on failure, so both are intercepted while one runs. Calls are
// queued: console and process.exit are process-wide.

class Exited extends Error {}

let queue = Promise.resolve();

// `run` is e.g. `() => cmdInbox({ days: 3 }, true)`. Resolves to the parsed
// JSON; throws Error(message) (with `.extra` for hint etc.) when the command
// reports `{ok:false}` or prints nothing usable.
export function capture(run) {
  const job = queue.then(() => runOnce(run));
  queue = job.catch(() => {});
  return job;
}

async function runOnce(run) {
  const printed = [];
  const original = { log: console.log, error: console.error, exit: process.exit };
  console.log = (...parts) => printed.push(parts.join(" "));
  console.error = () => {};
  process.exit = () => {
    throw new Exited();
  };
  let thrown = null;
  try {
    await run();
  } catch (e) {
    if (!(e instanceof Exited)) thrown = e;
  } finally {
    console.log = original.log;
    console.error = original.error;
    process.exit = original.exit;
  }
  // The first thing printed is the command's own JSON; anything after it is a
  // second failure from code that caught the exit signal and tried again.
  let data = null;
  try {
    data = JSON.parse(printed[0] ?? "");
  } catch {
    // fall through to the error below
  }
  if (data?.ok === false) {
    const { ok, error, ...extra } = data;
    throw Object.assign(new Error(String(error)), { extra });
  }
  if (!data || thrown) {
    throw new Error(thrown?.message || "lwchat gave no answer. Run `lwchat doctor` to check it.");
  }
  return data;
}
