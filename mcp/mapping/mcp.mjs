import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { openStore, batch } from "./store.mjs";
const store = openStore(process.argv[2]);
const server = new McpServer({
  name: "mini-accounting-mapping",
  version: "1.0.0",
});
const result = (x) => ({
  content: [{ type: "text", text: JSON.stringify(x) }],
});
server.registerTool(
  "mapping_lookup",
  {
    description:
      "Read reviewed mappings, drafts and component catalog. Search by parent, component SKU or option. No stock quantities.",
    inputSchema: {
      query: z.string().default(""),
      offset: z.number().int().nonnegative().default(0),
    },
    annotations: { readOnlyHint: true },
  },
  ({ query, offset }) => {
    const { approved, drafts, revision } = store.state(),
      catalog = store.catalog();
    const match = (r) =>
      JSON.stringify(r).toUpperCase().includes(query.toUpperCase());
    const rows = [
      ...drafts.map((r) => ({ ...r, status: "draft" })),
      ...approved.map((r) => ({ ...r, status: "reviewed" })),
      ...catalog.items.map((r) => ({ ...r, status: "catalog" })),
    ].filter(match);
    return result({
      revision,
      asOf: catalog.asOf,
      total: rows.length,
      rows: rows.slice(offset, offset + 40),
    });
  },
);
server.registerTool(
  "mapping_draft",
  {
    description:
      "Propose one or more complete Shopee variants for owner review. Read current revision first. Same shop + parent + option replaces the previous draft only. No stock changes.",
    inputSchema: batch.shape,
  },
  (input) => {
    const { revision } = store.save(input, "draft", "OpenBot");
    return result({ revision, draftsSaved: input.items.length });
  },
);
server.registerTool(
  "mapping_alias",
  {
    description:
      "Search historical and current Shopee SKU links. Only confirmed links were reviewed. Never use suggestions to post transactions.",
    inputSchema: {
      query: z.string().default(""),
      offset: z.number().int().nonnegative().default(0),
    },
    annotations: { readOnlyHint: true },
  },
  ({ query, offset }) => {
    const { rows, source } = store.alias.snapshot();
    const found = rows
      .filter(({ candidates, ref, ...r }) =>
        JSON.stringify(r).toUpperCase().includes(query.toUpperCase()),
      )
      .map(({ ref, candidates, history, ...r }) => ({
        ...r,
        previous: history
          .slice(0, -1)
          .map((h) => h.target?.sku)
          .filter(Boolean),
      }));
    return result({
      source,
      total: found.length,
      rows: found.slice(offset, offset + 40),
    });
  },
);
await server.connect(new StdioServerTransport());
