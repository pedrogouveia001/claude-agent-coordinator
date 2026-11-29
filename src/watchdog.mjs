// Keeps the coordinator alive: restarts it a few seconds after any exit.
import { spawn } from "node:child_process";
import path from "node:path";

const TARGET = path.join(import.meta.dirname, "coordinator.mjs");

function start() {
  const child = spawn(process.execPath, [TARGET], { stdio: "inherit", windowsHide: true });
  child.on("close", (code) => { console.log(`coordinator exited (${code}), restarting in 3s`); setTimeout(start, 3000); });
  child.on("error", () => setTimeout(start, 5000));
}

start();
