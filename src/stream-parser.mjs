// Incremental parser for `claude -p --output-format stream-json`.
// Receives already-decoded text chunks and keeps the last "result" event.
export function makeResultParser() {
  let buf = "";
  let final = null;
  let sawAssistant = false; // at least one model turn started (it may have acted)

  const parseLine = (line) => {
    if (!line.trim()) return;
    try {
      const ev = JSON.parse(line);
      if (ev.type === "result") final = ev;
      if (ev.type === "assistant") sawAssistant = true;
    } catch {
      // non-JSON line (hook output, warnings): not part of the protocol
    }
  };

  return {
    push(text) {
      buf += text;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      lines.forEach(parseLine);
    },
    end() {
      parseLine(buf);
      buf = "";
      return final;
    },
    get sawAssistant() {
      return sawAssistant;
    },
  };
}
