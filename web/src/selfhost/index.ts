// Copyright 2026 Stefan Prodan.
// SPDX-License-Identifier: AGPL-3.0

/**
 * Self-hosted Flux Schema Catalog MCP server.
 *
 * Serves the same tools as the hosted https://schemas.fluxoperator.dev/mcp
 * (streamable HTTP, stateless, no auth) without Cloudflare. Catalog data
 * comes from a mounted R2-mirror directory (CATALOG_DIR, local files win)
 * and/or the public catalog origin (CATALOG_ORIGIN, fetched on demand).
 *
 * Environment (env-first, all optional):
 *   PORT              listen port (default 8080)
 *   CATALOG_DIR       R2-mirror dir (latest/ + history/) or plain catalog tree
 *   CATALOG_ORIGIN    catalog origin (default https://schemas.fluxoperator.dev/catalog; "" disables)
 *   CATALOG_BASE_URL  base URL in tool output/error messages (default: the origin)
 *   PUBLIC_BASE_URL   endpoint advertised in the SEP-2127 server card
 *   CATALOG_VERSION   label for logs (default "selfhost")
 */
import http from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CatalogIndex } from "../shared/types.ts";
import { setCatalogBaseUrl } from "../worker/mcp-core.ts";
import type { Env } from "../worker/index.ts";
import { buildMcpCatalog, buildServerCard, DISCOVERY_HEADERS } from "../worker/server-card.ts";
import { createCatalogMcpServer } from "../worker/mcp-server.ts";
import { createSelfHostLoader, loadSelfHostIndex, type SelfHostCatalogConfig } from "./loader.ts";

/** Default origin: the hosted public catalog (R2-mirrored objects at /catalog/*, index at the site root). */
export const DEFAULT_CATALOG_ORIGIN = "https://schemas.fluxoperator.dev/catalog";

export interface SelfHostConfig {
  port: number;
  dir?: string;
  origin?: string;
  baseUrl: string;
  publicBaseUrl?: string;
  catalog: SelfHostCatalogConfig;
}

/** Reads the self-host configuration from the environment (env-first). */
export function readConfig(env: NodeJS.ProcessEnv = process.env): SelfHostConfig {
  const port = Number(env.PORT ?? "8080");
  const dir = env.CATALOG_DIR?.trim() ? env.CATALOG_DIR.trim() : undefined;
  // CATALOG_ORIGIN unset -> hosted default; explicitly empty -> origin disabled.
  const origin = env.CATALOG_ORIGIN === undefined ? DEFAULT_CATALOG_ORIGIN : env.CATALOG_ORIGIN.trim() || undefined;
  const baseUrl = (env.CATALOG_BASE_URL?.trim() || origin || DEFAULT_CATALOG_ORIGIN).replace(/\/+$/, "");
  const publicBaseUrl = env.PUBLIC_BASE_URL?.trim() ? env.PUBLIC_BASE_URL.trim().replace(/\/+$/, "") : undefined;
  return { port, dir, origin, baseUrl, publicBaseUrl, catalog: { dir, origin } };
}

let cachedIndex: CatalogIndex | undefined;

/** Index loader with per-process memoization; a container restart re-resolves. */
function makeIndexLoader(config: SelfHostConfig): () => Promise<CatalogIndex> {
  return async function loadIndex(): Promise<CatalogIndex> {
    if (cachedIndex === undefined) {
      cachedIndex = await loadSelfHostIndex(config.catalog);
    }
    return cachedIndex;
  };
}

/** Starts the self-hosted MCP server and resolves once it is listening. */
export async function startServer(config: SelfHostConfig = readConfig()): Promise<{ server: http.Server; port: number }> {
  setCatalogBaseUrl(config.baseUrl);
  const loader = createSelfHostLoader(config.catalog);
  const loadIndex = makeIndexLoader(config);
  // The loader and index sources carry their own configuration; the shared
  // tools only pass the env bag through, so a config-shaped shim is enough.
  const env = { CATALOG_VERSION: process.env.CATALOG_VERSION ?? "selfhost" } as unknown as Env;

  const server = http.createServer((req, res) => {
    void route(req, res);
  });

  async function route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const pathname = decodeURIComponent((req.url ?? "/").split("?")[0]!);
    try {
      if (pathname === "/mcp") {
        if (req.method === "POST") {
          return await handleMcpPost(req, res);
        }
        // Stateless transport: no SSE stream to open, no session to terminate.
        if (req.method === "GET" || req.method === "DELETE") {
          return notAllowed(res, "POST");
        }
        return notAllowed(res, "GET, POST, DELETE");
      }

      if (pathname === "/mcp/server-card" || pathname === "/.well-known/mcp/server-card.json") {
        const acceptHeader = req.headers["accept"];
        const accept = Array.isArray(acceptHeader) ? acceptHeader.join(", ") : (acceptHeader ?? "");
        const { body, contentType } = buildServerCard(mcpEndpoint(config, req), accept);
        res.writeHead(200, { ...DISCOVERY_HEADERS, "content-type": contentType });
        return res.end(body);
      }

      if (pathname === "/.well-known/mcp/catalog.json") {
        const { body, contentType } = buildMcpCatalog(`${mcpEndpoint(config, req)}/server-card`);
        res.writeHead(200, { ...DISCOVERY_HEADERS, "content-type": contentType });
        return res.end(body);
      }

      if (pathname === "/healthz") {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        return res.end("ok\n");
      }

      if (pathname === "/") {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        return res.end("flux-schema-mcp\nPOST /mcp\n/mcp/server-card\n/.well-known/mcp/server-card.json\n/.well-known/mcp/catalog.json\n/healthz\n");
      }

      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("not found\n");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      }
      res.end(`internal error: ${message}\n`);
    }
  }

  async function handleMcpPost(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk as Buffer);
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    let parsed: unknown;
    try {
      parsed = raw ? JSON.parse(raw) : undefined;
    } catch {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      return res.end("invalid JSON body\n");
    }

    // One stateless server + transport per request, like the hosted Worker.
    const mcpServer = createCatalogMcpServer({ env, loadIndex, catalogLoader: loader });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await mcpServer.connect(transport);
    try {
      await transport.handleRequest(req as never, res as never, parsed);
    } finally {
      await mcpServer.close();
    }
  }

  function notAllowed(res: http.ServerResponse, allow: string): void {
    res.writeHead(405, { allow, "content-type": "text/plain; charset=utf-8" });
    res.end("method not allowed\n");
  }

  /**
   * The streamable-HTTP endpoint advertised in the server card: the operator's
   * PUBLIC_BASE_URL when set, else the incoming Host header (plain http —
   * in-cluster services are not https; the hosted Worker keeps its own
   * https-forcing requestOrigin logic).
   */
  function mcpEndpoint(config: SelfHostConfig, req: http.IncomingMessage): string {
    const base = config.publicBaseUrl ?? `http://${req.headers.host ?? `127.0.0.1:${config.port}`}`;
    return `${base.replace(/\/+$/, "")}/mcp`;
  }

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    server.listen(config.port, "0.0.0.0", () => {
      server.removeListener("error", onError);
      resolve();
    });
  });
  return { server, port: (server.address() as { port: number }).port };
}

// Entry point: start on load so both `bun src/selfhost/index.ts` and the
// bundled Node build (`node dist/selfhost.mjs`) run the server.
const config = readConfig();
const { server, port } = await startServer(config);
console.log(
  `flux-schema-mcp listening on http://0.0.0.0:${port} ` +
    `(catalog: ${config.dir ?? "no CATALOG_DIR"}${config.origin ? ` + origin ${config.origin}` : " + origin disabled"}, base ${config.baseUrl})`,
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    console.log(`flux-schema-mcp received ${signal}, shutting down`);
    server.close(() => process.exit(0));
    const fallback = setTimeout(() => process.exit(0), 5_000);
    // node's Timeout.unref; keep the CF-typed build compiling (no unref on number).
    if (typeof fallback === "object" && fallback !== null && "unref" in fallback) {
      fallback.unref();
    }
  });
}
