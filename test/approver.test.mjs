import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { decide, TRIP_DENY } from "../src/approver-mcp.mjs";

const P = "mcp__claude-in-chrome__";
const base = { hosts: ["example.com"], denyPatterns: ["secret project", "acme corp"] };
const opts = (o = {}) => ({ ...base, state: { tripped: false, typed: "" }, ...o });

test("tools outside the browser namespace are denied", () => {
  assert.equal(decide("Bash", { command: "rm -rf /" }, opts()).behavior, "deny");
});

test("read profile allows reading on allowed hosts only", () => {
  assert.equal(decide(`${P}navigate`, { url: "https://app.example.com/x" }, opts()).behavior, "allow");
  assert.equal(decide(`${P}navigate`, { url: "https://evil.test/x" }, opts()).behavior, "deny");
  assert.equal(decide(`${P}navigate`, { url: "http://example.com/" }, opts()).behavior, "deny");
  assert.equal(decide(`${P}form_input`, { value: "x" }, opts()).behavior, "deny");
});

test("lookalike host is not accepted as subdomain", () => {
  assert.equal(decide(`${P}navigate`, { url: "https://notexample.com/" }, opts()).behavior, "deny");
});

test("typing a denied term trips the session; later actions become read-only", () => {
  const o = opts({ profile: "fill" });
  assert.equal(decide(`${P}form_input`, { value: "I worked at ACME Corp" }, o).message, TRIP_DENY);
  assert.equal(o.state.tripped, true);
  assert.equal(decide(`${P}computer`, { action: "left_click" }, o).behavior, "deny");
  assert.equal(decide(`${P}get_page_text`, {}, o).behavior, "allow");
});

test("a denied term split across two typing calls is caught", () => {
  const o = opts({ profile: "fill" });
  assert.equal(decide(`${P}computer`, { action: "type", text: "secret pro" }, o).behavior, "allow");
  assert.equal(decide(`${P}computer`, { action: "type", text: "ject" }, o).message, TRIP_DENY);
});

test("accents do not bypass the filter", () => {
  const o = opts({ profile: "fill", denyPatterns: ["projeto sigiloso"] });
  assert.equal(decide(`${P}form_input`, { value: "Projeto Sigilôso" }, o).message, TRIP_DENY);
});

test("denied term in a URL query trips too", () => {
  const o = opts();
  assert.equal(decide(`${P}navigate`, { url: "https://example.com/search?q=acme+corp" }, o).message, TRIP_DENY);
});

test("paste shortcut is blocked; navigation keys pass", () => {
  const o = opts({ profile: "fill" });
  assert.equal(decide(`${P}computer`, { action: "key", text: "ctrl+v" }, o).behavior, "deny");
  assert.equal(decide(`${P}computer`, { action: "key", text: "Tab Tab Enter" }, o).behavior, "allow");
});

test("upload only of the prepared file", () => {
  const o = opts({ profile: "fill", upload: path.resolve("report.pdf") });
  assert.equal(decide(`${P}file_upload`, { paths: [path.resolve("report.pdf")] }, o).behavior, "allow");
  assert.equal(decide(`${P}file_upload`, { paths: [path.resolve("other.pdf")] }, o).behavior, "deny");
});

test("batch is checked item by item and cannot nest", () => {
  const o = opts({ profile: "fill" });
  const ok = { actions: [{ name: "find", input: {} }, { name: "form_input", input: { value: "hello" } }] };
  assert.equal(decide(`${P}browser_batch`, ok, o).behavior, "allow");
  const bad = { actions: [{ name: "navigate", input: { url: "https://evil.test" } }] };
  assert.equal(decide(`${P}browser_batch`, bad, o).behavior, "deny");
  assert.equal(decide(`${P}browser_batch`, { actions: [{ name: "browser_batch", input: {} }] }, o).behavior, "deny");
});

test("malformed % elsewhere in the URL does not hide an encoded term", () => {
  assert.equal(decide(`${P}navigate`, { url: "https://example.com/?q=acme%20corp&z=%ZZ" }, opts()).message, TRIP_DENY);
});

test("full-width, NBSP, double space and zero-width do not bypass", () => {
  for (const v of ["ＡＣＭＥ corp", "acme corp", "acme  corp", "acme​ corp", "ac️me corp", "ac͏me corp", "acㅤme corp"]) {
    assert.equal(decide(`${P}form_input`, { value: v }, opts({ profile: "fill" })).message, TRIP_DENY, JSON.stringify(v));
  }
});

test("accented pattern matches unaccented text", () => {
  assert.equal(decide(`${P}form_input`, { value: "sigiloso" }, opts({ profile: "fill", denyPatterns: ["sigilôso"] })).message, TRIP_DENY);
});

test("cursor-editing keys are denied, so a term cannot be assembled out of order", () => {
  const o = opts({ profile: "fill" });
  assert.equal(decide(`${P}computer`, { action: "type", text: "corp" }, o).behavior, "allow");
  assert.equal(decide(`${P}computer`, { action: "key", text: "Home" }, o).behavior, "deny");
  assert.equal(decide(`${P}computer`, { action: "key", text: "Backspace" }, o).behavior, "deny");
});

test("drag and right-click are denied while filling", () => {
  for (const action of ["left_click_drag", "right_click", "triple_click"]) {
    assert.equal(decide(`${P}computer`, { action }, opts({ profile: "fill" })).behavior, "deny", action);
  }
});

test("batch with an unexpected shape is denied", () => {
  const o = opts({ profile: "fill" });
  assert.equal(decide(`${P}browser_batch`, { calls: [{ tool: "navigate", args: { url: "https://evil.test" } }] }, o).behavior, "deny");
  assert.equal(decide(`${P}browser_batch`, { actions: [] }, o).behavior, "deny");
});

test("forbidden term trips even on a disallowed host; back/forward are denied", () => {
  const o = opts({ profile: "fill" });
  assert.equal(decide(`${P}navigate`, { url: "https://evil.test/?q=acme+corp" }, o).message, TRIP_DENY);
  assert.equal(decide(`${P}navigate`, { url: "back" }, opts({ profile: "fill" })).behavior, "deny");
});

test("regex metacharacters in patterns are literal and never throw", () => {
  const o = opts({ profile: "fill", denyPatterns: ["c++", "(a+)+$"] });
  assert.equal(decide(`${P}form_input`, { value: "I write C++" }, o).message, TRIP_DENY);
  assert.equal(decide(`${P}form_input`, { value: "aaaaaaaaaaaaaaaaaaaaaaaaaaaa!" }, opts({ profile: "fill", denyPatterns: ["(a+)+$"] })).behavior, "allow");
});

test("trip persists across processes through stateFile", async () => {
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "appr-")), "s.json");
  const call = async (input, tool) => {
    const child = spawn(process.execPath, [path.join(import.meta.dirname, "..", "src", "approver-mcp.mjs"), JSON.stringify({ ...base, profile: "fill", stateFile })]);
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => (out += d));
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { arguments: { tool_name: `${P}${tool}`, input } } }) + "\n");
    await new Promise((r) => { const t = setInterval(() => { if (out.includes("\n")) { clearInterval(t); r(); } }, 20); });
    child.kill();
    return JSON.parse(JSON.parse(out.split("\n")[0]).result.content[0].text);
  };
  assert.equal((await call({ value: "acme corp" }, "form_input")).message, TRIP_DENY);
  assert.equal((await call({ action: "left_click" }, "computer")).behavior, "deny"); // new process, still tripped
});

test("stateFile in a missing directory works (directory is created)", async () => {
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "appr-")), "nested", "dir", "s.json");
  const child = spawn(process.execPath, [path.join(import.meta.dirname, "..", "src", "approver-mcp.mjs"), JSON.stringify({ ...base, stateFile })]);
  let out = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d) => (out += d));
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { arguments: { tool_name: `${P}get_page_text`, input: {} } } }) + "\n");
  await new Promise((r) => { const t = setInterval(() => { if (out.includes("\n")) { clearInterval(t); r(); } }, 20); });
  child.kill();
  assert.equal(JSON.parse(JSON.parse(out.split("\n")[0]).result.content[0].text).behavior, "allow");
  assert.ok(fs.existsSync(stateFile));
});

test("speaks MCP over stdio", async () => {
  const child = spawn(process.execPath, [path.join(import.meta.dirname, "..", "src", "approver-mcp.mjs"), JSON.stringify(base)]);
  const lines = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d) => lines.push(...d.split("\n").filter(Boolean)));
  const send = (m) => child.stdin.write(JSON.stringify(m) + "\n");
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "approve", arguments: { tool_name: `${P}navigate`, input: { url: "https://evil.test" } } } });
  await new Promise((r) => { const t = setInterval(() => { if (lines.length >= 2) { clearInterval(t); r(); } }, 20); });
  child.kill();
  const res = JSON.parse(lines[1]);
  assert.equal(JSON.parse(res.result.content[0].text).behavior, "deny");
});
