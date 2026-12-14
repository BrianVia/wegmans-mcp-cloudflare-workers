import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Hono } from "hono";
import { createMcpServer } from "./mcp.js";
import { env, setEnv, type Env } from "./env.js";
import { WegmansAuth, type SessionCookies } from "./tokens.js";

const app = new Hono<{ Bindings: Env }>();
const same = async (actual: string | undefined, expected: string): Promise<boolean> => {
  if (actual === undefined) return false;
  const encoder = new TextEncoder(), a = encoder.encode(actual), b = encoder.encode(expected);
  const subtle = crypto.subtle as SubtleCrypto & { timingSafeEqual(a: ArrayBufferView, b: ArrayBufferView): boolean };
  return a.byteLength === b.byteLength && subtle.timingSafeEqual(a, b);
};
const bearer = (header: string | undefined) => header?.startsWith("Bearer ") ? header.slice(7) : undefined;

app.get("/", (c) => c.text("wegmans-mcp — MCP endpoint: /mcp"));
app.get("/health", async (c) => {
  setEnv(c.env);
  const history = await env().DATA.get<{ lastSyncedAt?: string }>("purchase-history", "json");
  return c.json({ ok: true, ...await c.env.WEGMANS_AUTH.getByName("owner").status(), lastSyncedAt: history?.lastSyncedAt || null });
});
// The home login job (home/login.mjs) asks here whether a browser login is needed, and uploads the session.
app.use("/session", async (c, next) => {
  if (!await same(bearer(c.req.header("Authorization")), c.env.MCP_BEARER)) return c.json({ error: "Unauthorized" }, 401);
  await next();
});
app.get("/session", async (c) => {
  const auth = c.env.WEGMANS_AUTH.getByName("owner");
  // Renewing here keeps the session in use and finds a dead one before a cart call does.
  const error = await auth.getAccessToken().then(() => null, (err: Error) => err.message);
  return c.json({ ...await auth.status(), error });
});
app.put("/session", async (c) => {
  const { cookies } = await c.req.json<{ cookies?: SessionCookies }>();
  if (!cookies || typeof cookies !== "object" || !Object.values(cookies).every((v) => typeof v === "string")) {
    return c.json({ error: "expected {cookies: {name: value, ...}}" }, 400);
  }
  try {
    await c.env.WEGMANS_AUTH.getByName("owner").setSession(cookies);
  } catch (err) {
    return c.json({ error: `Wegmans did not accept the session from the Worker: ${(err as Error).message}` }, 502);
  }
  return c.json({ ok: true });
});
app.all("/mcp", async (c) => {
  setEnv(c.env);
  if (!await same(bearer(c.req.header("Authorization")), c.env.MCP_BEARER)) return c.json({ error: "Unauthorized" }, 401);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  const server = await createMcpServer();
  await server.connect(transport);
  return transport.handleRequest(c.req.raw);
});

export { WegmansAuth };
export default app;
