// Minimal stdio MCP server used as Claude Code's `--permission-prompt-tool`.
// Claude Code consults it whenever a tool call would otherwise need approval
// (calls already allowed by settings or by the permission mode never reach it,
// so pair it with --allowedTools / --disallowedTools). It answers allow/deny from a
// policy given in argv as JSON: { profile, hosts, upload, denyPatterns, stateFile }.
//
//   read:   open/read/scroll/close tabs, only on allowed hosts
//   fill:   read + clicking/typing/forms; uploads only the one file given in `upload`
//   submit: click/read only (no typing, no upload, no navigation)
//
// Best-effort guardrail, not DLP. Known limits: homoglyphs (Cyrillic "а" for "a")
// are not folded, and reordering text inside a field by clicking into it is not
// tracked. Once a deny pattern trips, the session becomes read-only; give it a
// `stateFile` so the trip survives `claude --resume` (one MCP process per run).
import readline from "node:readline";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PREFIX = "mcp__claude-in-chrome__";
export const TRIP_DENY = "action denied by content policy; stop and report status blocked";

const AFTER_TRIP = new Set(["tabs_context_mcp", "get_page_text", "read_page", "find"]);
// No cursor-editing keys (Home/End/arrows/Backspace): they would let the agent
// assemble a forbidden term out of order. No shortcuts: ctrl+v brings unseen text.
const SAFE_KEYS = /^(Enter|Return|Tab|shift\+Tab|Escape|PageUp|PageDown)( (Enter|Return|Tab|shift\+Tab|Escape))*$/;

const PROFILES = {
  read: new Set(["tabs_context_mcp", "tabs_create_mcp", "tabs_close_mcp", "navigate", "read_page", "get_page_text", "find", "computer"]),
  fill: new Set(["tabs_context_mcp", "tabs_create_mcp", "tabs_close_mcp", "navigate", "read_page", "get_page_text", "find", "form_input", "computer", "file_upload", "browser_batch"]),
  submit: new Set(["tabs_context_mcp", "read_page", "get_page_text", "find", "computer"]),
};
const COMPUTER_ACTIONS = {
  read: new Set(["screenshot", "scroll", "scroll_to", "wait", "zoom"]),
  // no drag/right-click/triple-click: dragging page text inserts content the filter never saw
  fill: new Set(["left_click", "type", "key", "screenshot", "scroll", "scroll_to", "wait", "hover", "zoom"]),
  submit: new Set(["left_click", "screenshot", "scroll", "scroll_to", "wait", "hover", "zoom"]),
};

// NFKD folds full-width forms and splits accents; Cf removes zero-width characters;
// \s+ covers NBSP and repeated spaces. Patterns get the same treatment.
export const normalize = (s) =>
  String(s).normalize("NFKD").replace(/[\p{Diacritic}\p{Mn}\p{Me}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "").replace(/\s+/g, " ").toLowerCase();

// Patterns are literal phrases, never regex: no crash on "c++", no ReDoS.
export function compilePatterns(patterns = []) {
  return patterns.map(normalize).map((p) => p.trim()).filter(Boolean);
}
export const matchesDeny = (text, compiled) => {
  const t = normalize(text);
  return compiled.some((p) => t.includes(p));
};

// Decode every valid %XX run; a malformed sequence elsewhere must not hide the rest.
const decodeLoose = (url) =>
  String(url).replace(/\+/g, " ").replace(/(%[0-9a-f]{2})+/gi, (m) => { try { return decodeURIComponent(m); } catch { return m; } });

const hostOk = (url, hosts) => {
  let h;
  try { h = new URL(String(url)).hostname.toLowerCase(); } catch { return false; }
  return hosts.some((d) => { d = String(d).toLowerCase(); return h === d || h.endsWith(`.${d}`); });
};
const samePath = (a, b) => path.resolve(String(a)) === path.resolve(String(b));
const allow = (input) => ({ behavior: "allow", updatedInput: input ?? {} });
const deny = (message) => ({ behavior: "deny", message });

export function decide(toolName, input, opts = {}) {
  const compiled = opts.compiled ?? compilePatterns(opts.denyPatterns);
  const d = decideInner(toolName, input, { ...opts, compiled });
  if (d.trip) {
    if (opts.state) opts.state.tripped = true;
    return deny(TRIP_DENY);
  }
  return d;
}

function decideInner(toolName, input, opts) {
  const { profile = "read", hosts = [], upload = null, compiled, state } = opts;
  const short = String(toolName).startsWith(PREFIX) ? String(toolName).slice(PREFIX.length) : null;
  if (state?.tripped && !AFTER_TRIP.has(short)) return deny(TRIP_DENY);
  const allowed = PROFILES[profile];
  if (!allowed) return deny(`unknown profile: ${profile}`);
  if (!short) return deny(`tool out of scope: ${toolName}`);
  if (!allowed.has(short)) return deny(`${short} not allowed in profile ${profile}`);

  if (short === "navigate") {
    const url = String(input?.url || "");
    // content check first: a forbidden term trips even when the host is also wrong
    if (matchesDeny(decodeLoose(url), compiled)) return { trip: true };
    if (!/^https:\/\//.test(url) || !hostOk(url, hosts)) return deny(`navigation outside allowed hosts: ${url.slice(0, 80)}`);
  }

  if (short === "computer") {
    if (!COMPUTER_ACTIONS[profile].has(input?.action)) return deny(`computer.${input?.action} denied in profile ${profile}`);
    if (input?.action === "key" && !SAFE_KEYS.test(String(input?.text || "").trim())) return deny(`key not allowed: ${input?.text}`);
  }

  const typed = short === "form_input" ? input?.value : short === "computer" && input?.action === "type" ? input?.text : undefined;
  if (typed !== undefined) {
    // also against the session's accumulated input: a term split across two calls is still caught
    const prev = state?.typed || "";
    if ([typed, prev + typed, `${prev} ${typed}`].some((t) => matchesDeny(t, compiled))) return { trip: true };
    if (state) state.typed = (prev + String(typed)).slice(-400);
  }

  if (short === "file_upload") {
    const paths = [input?.paths ?? input?.path].flat().filter(Boolean);
    if (!upload || !paths.length || !paths.every((p) => samePath(p, upload))) return deny("upload only of the file prepared for this task");
  }

  if (short === "browser_batch") {
    const actions = input?.actions;
    if (!Array.isArray(actions) || !actions.length) return deny("batch without actions");
    for (const a of actions) {
      if (a?.name === "browser_batch") return deny("nested batch");
      const d = decideInner(`${PREFIX}${a?.name}`, a?.input, opts);
      if (d.behavior !== "allow") return d;
    }
  }
  return allow(input);
}

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let opts;
  try { opts = JSON.parse(process.argv[2] || "{}"); } catch { opts = { profile: "none" }; } // bad config: deny everything
  opts.compiled = compilePatterns(opts.denyPatterns);
  const loadState = () => {
    if (!opts.stateFile) return { tripped: false, typed: "" };
    try { return JSON.parse(fs.readFileSync(opts.stateFile, "utf8")); } catch (e) { if (e.code === "ENOENT") return { tripped: false, typed: "" }; return { tripped: true, typed: "" }; }
  };
  const saveState = () => {
    if (!opts.stateFile) return true;
    try {
      const tmp = `${opts.stateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(opts.state));
      fs.renameSync(tmp, opts.stateFile);
      return true;
    } catch { return false; }
  };
  if (opts.stateFile) { try { fs.mkdirSync(path.dirname(path.resolve(opts.stateFile)), { recursive: true }); } catch { /* saveState will fail closed */ } }
  opts.state = loadState();
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id === undefined) return; // notification
    if (msg.method === "initialize") {
      return reply(msg.id, { protocolVersion: msg.params?.protocolVersion || "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "approver", version: "1.0.0" } });
    }
    if (msg.method === "tools/list") {
      return reply(msg.id, { tools: [{ name: "approve", description: "Decides tool permissions for a headless agent", inputSchema: { type: "object", properties: { tool_name: { type: "string" }, input: { type: "object" } }, required: ["tool_name"] } }] });
    }
    if (msg.method === "tools/call") {
      const { tool_name, input } = msg.params?.arguments || {};
      let decision = decide(tool_name, input, opts);
      if (!saveState()) decision = deny(TRIP_DENY); // cannot persist the policy state: fail closed
      return reply(msg.id, { content: [{ type: "text", text: JSON.stringify(decision) }] });
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } }) + "\n");
  });
}
