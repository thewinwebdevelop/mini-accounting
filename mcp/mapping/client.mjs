import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
const [dir, name, query = "", offset = "0"] = process.argv.slice(2);
const client = new Client({ name: "openbot-accounting", version: "1" });
try {
  const input =
    name === "draft"
      ? JSON.parse(readFileSync(0, "utf8"))
      : { query, offset: Number(offset) };
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL("mcp.mjs", import.meta.url)), dir],
    }),
  );
  const r = await client.callTool({
    name: "mapping_" + name,
    arguments: input,
  });
  console.log(r.content[0].text);
  if (r.isError) process.exitCode = 1;
} finally {
  await client.close();
}
