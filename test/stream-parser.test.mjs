import test from "node:test";
import assert from "node:assert/strict";
import { StringDecoder } from "node:string_decoder";
import { makeResultParser } from "../src/stream-parser.mjs";

test("recovers a multibyte char split across two chunks", () => {
  const bytes = Buffer.from('{"type":"system"}\n{"type":"result","result":"ação","session_id":"s1"}\n', "utf8");
  const cut = bytes.indexOf(Buffer.from("ç", "utf8")) + 1; // middle of a 2-byte char
  const dec = new StringDecoder("utf8"); // same decoder setEncoding("utf8") uses
  const p = makeResultParser();
  p.push(dec.write(bytes.subarray(0, cut)));
  p.push(dec.write(bytes.subarray(cut)));
  const r = p.end();
  assert.equal(r.result, "ação");
  assert.equal(r.session_id, "s1");
});

test("last line without newline and non-JSON noise", () => {
  const p = makeResultParser();
  p.push('hook warning\n{"type":"result","is_error":true,"num_turns":0,"result":"x"}');
  const r = p.end();
  assert.equal(r.is_error, true);
  assert.equal(r.num_turns, 0);
});

test("no result event returns null", () => {
  const p = makeResultParser();
  p.push('{"type":"assistant"}\n');
  assert.equal(p.end(), null);
});

test("sawAssistant flags that a model turn happened", () => {
  const p = makeResultParser();
  assert.equal(p.sawAssistant, false);
  p.push('{"type":"assistant","message":{}}\n');
  p.end();
  assert.equal(p.sawAssistant, true);
});
