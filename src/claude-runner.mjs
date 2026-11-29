// Runs one headless Claude Code turn (`claude -p`, stream-json) with idle/total timeouts.
import { spawn } from "node:child_process";
import { makeResultParser } from "./stream-parser.mjs";

const CLAUDE_BIN = process.env.CLAUDE_BIN || "claude";

export function killProcessTree(child) {
  if (!child?.pid) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  } else {
    // child was spawned detached, so it leads its own process group: kill the whole group
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
  }
}

/**
 * @param {object} o
 * @param {string} o.model         sonnet | opus | haiku
 * @param {string} o.systemAppend  appended to Claude Code's system prompt
 * @param {string} o.prompt        user turn, sent through stdin (never through argv)
 * @param {string} o.cwd
 * @param {string|null} [o.resumeId]
 * @param {string[]} [o.extraArgs] e.g. ["--permission-prompt-tool", "mcp__approver__approve"]
 * @param {number} [o.idleMs]
 * @param {number} [o.maxMs]
 */
export function runClaude({ model, systemAppend, prompt, cwd, resumeId = null, extraArgs = [], idleMs = 300_000, maxMs = 720_000, spawnFn = spawn }) {
  return new Promise((resolve) => {
    const args = [
      "-p",
      "--output-format", "stream-json",
      "--verbose",
      "--model", model,
      "--append-system-prompt", systemAppend,
      ...extraArgs,
    ];
    if (resumeId) args.push("--resume", resumeId);

    const env = { ...process.env };
    delete env.CLAUDECODE; // allow running from inside another Claude Code session
    delete env.CLAUDE_CODE_ENTRYPOINT;

    const startedAt = Date.now();
    const child = spawnFn(CLAUDE_BIN, args, { cwd, env, windowsHide: true, detached: process.platform !== "win32" });

    let stderr = "";
    let timedOutReason = null;
    let settled = false;
    let idleTimer = null;
    const resetIdle = () => {
      if (settled) return; // late output must not re-arm a kill aimed at a reused PID
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => { timedOutReason = `idle ${idleMs / 1000}s`; killProcessTree(child); }, idleMs);
    };
    const maxTimer = setTimeout(() => { timedOutReason = `max ${Math.round(maxMs / 60_000)} min`; killProcessTree(child); }, maxMs);
    resetIdle();

    const parser = makeResultParser();
    child.stdout.setEncoding("utf8"); // stateful decoder: never splits a multibyte char between chunks
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { parser.push(d); resetIdle(); });
    child.stderr.on("data", (d) => { stderr += d; resetIdle(); });

    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(idleTimer);
      clearTimeout(maxTimer);
      resolve({ ...r, elapsedSec: (Date.now() - startedAt) / 1000 });
    };
    const settle = (code) => {
      if (settled) return;
      const final = parser.end();
      if (timedOutReason) return finish({ ok: false, timedOut: true, text: `Timeout (${timedOutReason}).` });
      if (final && !final.is_error) {
        return finish({ ok: true, text: String(final.result ?? "").trim() || "(no text)", sessionId: final.session_id });
      }
      const err = String(final?.result || stderr.trim() || `exit code ${code}`).slice(0, 1500);
      // No turn ran = it failed before acting (e.g. stale --resume id), so retrying is safe.
      finish({ ok: false, noWork: final ? final.num_turns === 0 : !parser.sawAssistant, text: `Claude error: ${err}` });
    };
    child.on("close", settle);
    // a grandchild holding the pipes can delay "close" forever: settle 2s after "exit" regardless
    child.on("exit", (code) => setTimeout(() => settle(code), 2000));
    child.on("error", (err) => finish({ ok: false, text: `Failed to start Claude: ${err?.message || err}` }));

    child.stdin.on("error", () => {}); // child may exit before reading the prompt; "close" reports it
    child.stdin.end(prompt, "utf8");
  });
}
