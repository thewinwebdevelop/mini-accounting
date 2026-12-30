import { openStore } from "./store.mjs";
import { readFileSync } from "node:fs";
const store = openStore(process.argv[2]);
store.alias.ingest(JSON.parse(readFileSync(process.argv[3], "utf8")));
store.close();
