import http from "node:http";
import { readFileSync } from "node:fs";
import { openStore } from "./store.mjs";
const store = openStore(process.argv[2]);
const port = Number(process.argv[3] ?? 8796);
const html = readFileSync(new URL("./index.html", import.meta.url));
const server = http.createServer(async (req, res) => {
  const host = "127.0.0.1:" + server.address().port;
  function reply(code, data) {
    res.writeHead(code, {
      "Content-Type":
        data === html ? "text/html; charset=utf-8" : "application/json",
      "Cache-Control": "no-store",
      "Content-Security-Policy":
        "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    });
    res.end(data === html ? html : JSON.stringify(data));
  }
  if (req.headers.host !== host) return reply(403, {});
  if (req.method === "GET" && ["/", "/sku-mapping"].includes(req.url))
    return reply(200, html);
  if (req.method === "GET" && req.url === "/state")
    return reply(200, { ...store.state(), catalog: store.catalog() });
  if (
    req.method !== "POST" ||
    !["/draft", "/review", "/discard"].includes(req.url)
  )
    return reply(404, {});
  if (
    req.headers.origin !== "http://" + host ||
    req.headers["content-type"] !== "application/json"
  )
    return reply(403, {});
  try {
    let body = "";
    req.setEncoding("utf8");
    for await (const part of req) {
      body += part;
      if (body.length > 1000000) throw Error("ข้อมูลมากเกินไป");
    }
    reply(200, store.save(JSON.parse(body), req.url.slice(1), "web"));
  } catch (e) {
    reply(400, { error: e.message });
  }
});
server.listen(port, "127.0.0.1", () =>
  console.log("http://127.0.0.1:" + server.address().port),
);
