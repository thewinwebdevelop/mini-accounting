import { mkdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { resolve } from "node:path";

// Dedicated local store. Never inherit cloud credentials or production settings.
const root = resolve(process.argv[2] || "tmp/mcp-local");
mkdirSync(root, { recursive: true, mode: 0o700 });
const backend = spawn(process.execPath, ["local-server.mjs"], {
  cwd: new URL("../", import.meta.url),
  env: { PATH: process.env.PATH, PORT: "0", SWEET_HOUSE_ROOT_DIR: root },
  stdio: ["ignore", "pipe", "inherit"],
});
process.on("exit", () => backend.kill());
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit());
backend.on("exit", code => process.exit(code || 1));
const timer = setTimeout(() => process.exit(1), 15000);
const lines = createInterface({ input: backend.stdout });
lines.on("line", line => {
  const port = line.match(/Expense request local web app: http:\/\/localhost:(\d+)\//)?.[1];
  if (!port) return;
  clearTimeout(timer);
  lines.close();
  backend.stdout.resume();
  process.env.SWEET_HOUSE_API_ORIGIN = "http://127.0.0.1:" + port;
  delete process.env.SWEET_HOUSE_SESSION_FILE;
  import("./server.mjs").then(() => process.stdin.on("end", () => process.exit()));
});
