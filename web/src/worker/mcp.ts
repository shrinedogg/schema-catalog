// Copyright 2026 Stefan Prodan.
// SPDX-License-Identifier: AGPL-3.0

/**
 * Stateless MCP endpoint for the modern 2026-07-28 protocol, including the
 * per-request `_meta` envelope, `Mcp-Method`/`Mcp-Name` headers, and
 * `server/discover`. The SDK also provides built-in compatibility for
 * 2025-era stateless clients. Legacy responses are SSE-framed because the
 * fallback has no JSON mode, legacy GET returns 405, and an unknown tool is a
 * -32602 protocol error.
 *
 * Tool definitions live in the portable factory (mcp-server.ts); this module
 * only wires the Cloudflare `createMcpHandler` adapter to it.
 */
import { createMcpHandler } from "agents/mcp/server";
import { summarizeMcpBody } from "./mcp-core.ts";
import { getCatalogObject } from "./catalog.ts";
import type { Env } from "./index.ts";
import { loadIndex } from "./index-data.ts";
import { createCatalogMcpServer } from "./mcp-server.ts";

// Handshake follow-ups and keepalives carry nothing the `initialize` line did not already say;
// pollers repeat them every few seconds, so skipping them cuts log volume
// without losing a client identity.
const UNLOGGED_MCP_METHODS = new Set(["notifications/initialized", "tools/list", "ping"]);

let handler: ReturnType<typeof createMcpHandler> | undefined;

// Read by the server factory on every request instead of closing over the
// first request's env, so a surviving isolate picks up binding changes.
let currentEnv: Env;

/**
 * Handles modern 2026-07-28 stateless requests and the SDK's built-in legacy
 * compatibility lane at `/mcp`. Every request gets a fresh server instance.
 */
export function handleMcp(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  currentEnv = env;
  handler ??= createMcpHandler(
    () => createCatalogMcpServer({ env: currentEnv, loadIndex: () => loadIndex(currentEnv), catalogLoader: getCatalogObject }),
    {
      // The route is an EXACT pathname match, and src/worker/index.ts dispatches
      // only the exact `/mcp` path.
      route: "/mcp",
      // The v2 wrapper validates browser Origin headers against a
      // localhost/workers.dev allowlist by default, which would lock hosted MCP
      // clients out of the custom domain. The content is public, read-only, and
      // unauthenticated with no session to steal, so origins are unrestricted.
      allowedOriginHostnames: "*",
    },
  );
  if (req.method === "POST") ctx.waitUntil(logMcpRequest(req.clone()));
  return handler(req, env, ctx);
}

/**
 * Emits one structured log line per JSON-RPC message so Workers Logs can
 * group MCP traffic by client product (`mcp.client`), method and tool,
 * skipping `UNLOGGED_MCP_METHODS`. The client falls back to the User-Agent when the message carries no identity,
 * so 2025-era clients stay attributable on every request. Runs off the
 * response path on a clone of the request; unparseable bodies are left for
 * the SDK to reject and are not logged.
 */
async function logMcpRequest(req: Request): Promise<void> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return;
  }
  const protocol = req.headers.get("mcp-protocol-version") ?? undefined;
  const ua = req.headers.get("user-agent") ?? undefined;
  const ip = req.headers.get("cf-connecting-ip") ?? undefined;
  for (const message of summarizeMcpBody(body)) {
    if (UNLOGGED_MCP_METHODS.has(message.method)) continue;
    console.log({ mcp: { ...message, client: message.client ?? ua, protocol: message.protocol ?? protocol, ua, ip } });
  }
}
