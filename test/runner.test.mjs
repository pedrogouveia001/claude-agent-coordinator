import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { runClaude } from "../src/claude-runner.mjs";

// Fake child process: stdout/stderr streams, stdin sink, emits exit/close on demand.
function fakeSpawn(script) {
  return () => {
    const child = new EventEmitter();
    child.pid = undefined; // killProcessTree becomes a no-op
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    setImmediate(() => script(child));
    return child;
  };
}
const base = { model: "sonnet", systemAppend: "", prompt: "hi", cwd: "." };

test("result with empty text and is_error=false is ok", async () => {
  const r = await runClaude({ ...base, spawnFn: fakeSpawn((c) => {
    c.stdout.end('{"type":"result","is_error":false,"result":"","session_id":"s1","num_turns":2}\n');
    c.emit("exit", 0); c.emit("close", 0);
  }) });
  assert.equal(r.ok, true);
  assert.equal(r.sessionId, "s1");
});

test("settles after exit even if close never arrives (grandchild holding the pipe)", async () => {
  const r = await runClaude({ ...base, spawnFn: fakeSpawn((c) => {
    c.stdout.write('{"type":"result","is_error":false,"result":"done","session_id":"s2"}\n');
    c.emit("exit", 0); // no close
  }) });
  assert.equal(r.ok, true);
  assert.equal(r.text, "done");
});

test("error before any turn is flagged noWork (safe to retry)", async () => {
  const r = await runClaude({ ...base, spawnFn: fakeSpawn((c) => {
    c.stdout.end('{"type":"result","is_error":true,"result":"no session","num_turns":0}\n');
    c.emit("exit", 1); c.emit("close", 1);
  }) });
  assert.equal(r.ok, false);
  assert.equal(r.noWork, true);
});

test("missing num_turns is not treated as noWork", async () => {
  const r = await runClaude({ ...base, spawnFn: fakeSpawn((c) => {
    c.stdout.end('{"type":"result","is_error":true,"result":"boom"}\n');
    c.emit("exit", 1); c.emit("close", 1);
  }) });
  assert.equal(r.noWork, false);
});
