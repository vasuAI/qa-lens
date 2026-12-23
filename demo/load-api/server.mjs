// Demo API for QA Lens load, contract and security tests: node demo/load-api/server.mjs (port 4010, PORT to change).
// Spec at /openapi.json. Test users: qa1@example.com and qa2@example.com, password Test@123 (tokens tok-a, tok-b). Planted bugs:
// - GET /items slows down as requests pile up and sheds load past 120 in flight (503) / drops sockets past 200
// - GET /items/{id}: id 3 returns price as a string (contract mismatch)
// - GET /stats: needs auth per spec, but never checks it
// - GET /users/{userId}/profile: returns any user's profile to any valid token (other user's record)
// - POST /orders: malformed JSON -> 500; the same order sent twice at once makes two orders (no idempotency)
// - POST /auth/login: no limit on failed logins
// - GET /orders/{orderId} answers 500 for orders created under heavy load (every 50th order)
// DELETE /orders/{orderId} removes an order, so QA Lens can clean up the orders a run creates; GET /orders/count shows how many exist.
import http from "node:http";
const PORT = Number(process.env.PORT || 4010);
const tokens = new Map([["tok-a", "u1"], ["tok-b", "u2"]]);
const users = { "qa1@example.com": { pw: "Test@123", id: "u1", tok: "tok-a" }, "qa2@example.com": { pw: "Test@123", id: "u2", tok: "tok-b" } };
let inflight = 0, served = 0, nextOrder = 1;
const orders = new Map();
const spec = {
  openapi: "3.0.3", info: { title: "Load test API", version: "1" }, servers: [{ url: `http://127.0.0.1:${PORT}` }],
  paths: {
    "/health": { get: { tags: ["Shop"], summary: "Health", responses: { 200: { description: "ok", content: { "application/json": { schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } } } } } } } },
    "/auth/login": { post: { tags: ["Shop"], summary: "Login", requestBody: { content: { "application/json": { example: { email: "qa1@example.com", password: "Test@123" } } } }, responses: { 200: { description: "ok" }, 401: { description: "bad" } } } },
    "/items": { get: { tags: ["Shop"], summary: "List items", parameters: [{ name: "page", in: "query", required: true, schema: { type: "integer", example: 1 } }], responses: { 200: { description: "ok", content: { "application/json": { schema: { type: "object", required: ["data"], properties: { data: { type: "array", items: { $ref: "#/components/schemas/Item" } } } } } } } } } },
    "/items/{id}": { get: { tags: ["Shop"], summary: "One item", parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer", example: 3 } }], responses: { 200: { description: "ok", content: { "application/json": { schema: { type: "object", required: ["data"], properties: { data: { $ref: "#/components/schemas/Item" } } } } } }, 404: { description: "none" } } } },
    "/stats": { get: { tags: ["Shop"], summary: "Sales stats", responses: { 200: { description: "ok" }, 401: { description: "no auth" } } } },
    "/users/{userId}/profile": { get: { tags: ["Shop"], summary: "User profile", parameters: [{ name: "userId", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "ok" }, 403: { description: "not yours" } } } },
    "/orders": { post: { tags: ["Shop"], summary: "Create order", requestBody: { content: { "application/json": { example: { itemId: 1, qty: 1 } } } }, responses: { 201: { description: "created" }, 400: { description: "bad" } } } },
    "/orders/count": { get: { tags: ["Shop"], summary: "How many orders exist", responses: { 200: { description: "ok" } } } },
    "/orders/{orderId}": {
      get: { tags: ["Shop"], summary: "One order", parameters: [{ name: "orderId", in: "path", required: true, schema: { type: "integer", example: 1 } }], responses: { 200: { description: "ok" }, 404: { description: "none" } } },
      delete: { tags: ["Shop"], summary: "Delete order", parameters: [{ name: "orderId", in: "path", required: true, schema: { type: "integer" } }], responses: { 204: { description: "deleted" }, 404: { description: "none" } } },
    },
  },
  components: { schemas: { Item: { type: "object", required: ["id", "name", "price"], properties: { id: { type: "integer" }, name: { type: "string" }, price: { type: "number" } } } } },
};
const send = (res, code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
const auth = (req) => tokens.get((req.headers.authorization || "").replace(/^Bearer\s+/i, ""));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
http.createServer(async (req, res) => {
  inflight++; served++;
  try {
    const url = new URL(req.url, "http://x");
    let raw = ""; for await (const c of req) { raw += c; if (raw.length > 3e6) break; }
    const p = url.pathname;
    if (p === "/openapi.json") return send(res, 200, spec);
    if (p === "/health") return send(res, 200, { ok: true });
    if (p === "/auth/login" && req.method === "POST") {
      let b; try { b = JSON.parse(raw); } catch { return send(res, 400, { error: "bad json" }); }
      const u = users[b.email]; if (!u || u.pw !== b.password) return send(res, 401, { error: "wrong" });
      await wait(30); return send(res, 200, { data: { token: u.tok, userId: u.id } });
    }
    const who = auth(req);
    if (p === "/stats") { await wait(10); return send(res, 200, { sales: 42 }); } // bug: no auth check
    if (!who) return send(res, 401, { error: "auth" });
    if (p === "/items" && req.method === "GET") {
      if (inflight > 200) { req.socket.destroy(); return; }
      if (inflight > 120) return send(res, 503, { error: "busy" });
      await wait(15 + inflight * 4 + served * 0.0005);
      return send(res, 200, { data: [1, 2, 3, 4].map((id) => ({ id, name: `Item ${id}`, price: id * 10 })) });
    }
    const m = p.match(/^\/items\/(\d+)$/);
    if (m) { await wait(10); const id = Number(m[1]); return send(res, 200, { data: { id, name: `Item ${id}`, price: id === 3 ? "30.00" : id * 10 } }); }
    const u = p.match(/^\/users\/(\w+)\/profile$/);
    if (u) { await wait(8); return send(res, 200, { data: { id: u[1], name: `Name of ${u[1]}` } }); } // bug: no owner check
    if (p === "/orders" && req.method === "POST") { const b = JSON.parse(raw); if (raw.length > 1e6) return send(res, 413, { error: "too big" }); const id = nextOrder++; orders.set(id, { id, owner: who, ...b }); return send(res, 201, { data: { id, ...b } }); } // bug: bad JSON -> throws -> 500
    if (p === "/orders/count") return send(res, 200, { data: { count: orders.size } });
    const o = p.match(/^\/orders\/(\d+)$/);
    if (o && req.method === "GET") { await wait(5); const id = Number(o[1]); if (id > 0 && id % 50 === 0) return send(res, 500, { error: `order ${id}: total could not be computed` }); const row = orders.get(id); return row ? send(res, 200, { data: row }) : send(res, 404, { error: "none" }); }
    if (o && req.method === "DELETE") { const gone = orders.delete(Number(o[1])); res.writeHead(gone ? 204 : 404); return res.end(); }
    return send(res, 404, { error: "none" });
  } catch (e) { if (!res.headersSent) send(res, 500, { error: String(e.message) }); }
  finally { inflight--; }
}).listen(PORT, "127.0.0.1", () => console.log(`test api on ${PORT}`));
