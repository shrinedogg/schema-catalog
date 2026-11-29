// Copyright 2026 Stefan Prodan.
// SPDX-License-Identifier: AGPL-3.0

/**
 * Local end-to-end smoke for the self-hosted MCP server, in the style of
 * scripts/mcp-e2e-test.ts: it starts `src/selfhost/index.ts` against a tiny
 * fixture catalog dir and runs the same raw JSON-RPC checks (legacy lane,
 * tool results, error semantics, SEP-2127 discovery).
 *
 * Usage (from web/):
 *   bun scripts/selfhost-e2e-test.ts          # fixture-only (no network)
 *   SELFHOST_E2E_LIVE=1 bun scripts/selfhost-e2e-test.ts
 *   # adds a second server started against the hosted CATALOG_ORIGIN default,
 *   # proving the origin fetch + site-root index fallback path.
 */
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const webRoot = join(import.meta.dir, "..");
const fixtureDir = join(webRoot, "test", "fixtures", "selfhost-catalog");
const accept = "application/json, text/event-stream";
const clientInfo = { name: "selfhost-e2e", version: "1.0" };

let passed = 0;
let checks = 0;
let requestId = 0;

function ok(cond: unknown, label: string, detail: string): void {
  checks++;
  if (cond) passed++;
  console.log(`${cond ? "pass" : "FAIL"} ${label}: ${detail.replace(/\r/g, "\\r").replace(/\n/g, "\\n")}`);
}

function show(value: unknown): string {
  if (typeof value === "string") return value;
  return JSON.stringify(value) ?? String(value);
}

/** Fetch with a hard timeout so a stalled endpoint cannot hang the script. */
function timedFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
}

async function parseRpc(res: Response, id?: number): Promise<any> {
  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) return res.json();
  const frames = (await res.text()).split(/\r?\n\r?\n/);
  const messages = frames.flatMap((frame) => {
    const data = frame
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("");
    return data ? [JSON.parse(data)] : [];
  });
  return messages.find((message) => id !== undefined && message?.id === id) ?? messages.at(-1);
}

async function rpc(endpoint: string, method: string, params: Record<string, unknown> = {}): Promise<{ res: Response; body: any }> {
  const id = ++requestId;
  const res = await timedFetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return { res, body: await parseRpc(res, id) };
}

function resultText(body: any): string {
  return (
    body?.result?.content
      ?.filter((item: any) => item.type === "text")
      .map((item: any) => item.text)
      .join("\n") ?? ""
  );
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

interface ServerHandle {
  child: Bun.Subprocess;
  baseUrl: string;
  label: string;
}

/** Starts the self-host server with the given env and returns once it logs its listening line. */
async function startSelfHost(label: string, env: Record<string, string>): Promise<ServerHandle> {
  const child = Bun.spawn(["bun", "src/selfhost/index.ts"], {
    cwd: webRoot,
    env: { ...process.env, PORT: "0", ...env },
    stdout: "pipe",
    stderr: "inherit",
  });

  const decoder = new TextDecoder();
  const reader = child.stdout.getReader();
  let buffer = "";
  let baseUrl: string | undefined;
  const deadline = Date.now() + 20_000;
  while (baseUrl === undefined) {
    if (Date.now() > deadline) {
      child.kill();
      throw new Error(`${label}: timed out waiting for the server to listen`);
    }
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const line = buffer.match(/flux-schema-mcp listening on http:\/\/[^:\s]+:(\d+)/);
    if (line !== null) {
      baseUrl = `http://127.0.0.1:${line[1]}`;
    }
  }
  if (baseUrl === undefined) {
    child.kill();
    throw new Error(`${label}: server exited before listening`);
  }
  return { child, baseUrl, label };
}

function stopSelfHost(handle: ServerHandle): void {
  handle.child.kill();
}

/** Runs the mcp-e2e check pattern against one base URL. */
async function runChecks(baseUrl: string, label: string, liveOrigin: boolean): Promise<void> {
  const endpoint = `${baseUrl}/mcp`;
  console.log(`\n${label} (${baseUrl})`);

  const toolsList = await rpc(endpoint, "tools/list");
  const expectedTools = ["get_project", "get_schema", "grep_catalog", "grep_schema", "list_projects"];
  const actualTools = (toolsList.body?.result?.tools ?? []).map((tool: any) => tool.name).sort();
  ok(
    actualTools.length === expectedTools.length && actualTools.every((name: string, index: number) => name === expectedTools[index]),
    "tools/list returns the exact tool set",
    show(actualTools),
  );

  const initialize = await rpc(endpoint, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo,
  });
  ok(
    initialize.res.status === 200 &&
      typeof initialize.body?.result?.protocolVersion === "string" &&
      initialize.body.result.protocolVersion.length > 0,
    "initialize negotiates a protocol",
    `status=${initialize.res.status}, protocolVersion=${show(initialize.body?.result?.protocolVersion)}`,
  );

  const grepCatalog = await rpc(endpoint, "tools/call", {
    name: "grep_catalog",
    arguments: { query: "Kustomization" },
  });
  const grepCatalogText = resultText(grepCatalog.body);
  ok(
    grepCatalogText.includes("kustomize.toolkit.fluxcd.io/v1 Kustomization") && grepCatalogText.includes("# matched "),
    "grep_catalog returns matches and footer",
    show(grepCatalogText),
  );

  const grepSchema = await rpc(endpoint, "tools/call", {
    name: "grep_schema",
    arguments: { apiVersion: "kustomize.toolkit.fluxcd.io/v1", kind: "Kustomization", query: "spec.prune" },
  });
  const grepSchemaText = resultText(grepSchema.body);
  ok(
    grepSchemaText.startsWith("# kustomize.toolkit.fluxcd.io/v1 Kustomization from ") && grepSchemaText.includes("spec.prune"),
    "grep_schema returns the requested field",
    show(grepSchemaText),
  );

  const listProjects = await rpc(endpoint, "tools/call", { name: "list_projects", arguments: {} });
  const listProjectsFooter = resultText(listProjects.body).split("\n").at(-1) ?? "";
  ok(/^# \d+ projects$/.test(listProjectsFooter), "list_projects returns a project count", listProjectsFooter);

  const getSchema = await rpc(endpoint, "tools/call", {
    name: "get_schema",
    arguments: { apiVersion: "kustomize.toolkit.fluxcd.io/v1", kind: "Kustomization" },
  });
  const getSchemaText = resultText(getSchema.body);
  const parsedSchema = tryParseJson(getSchemaText);
  const schemaIsObject =
    typeof parsedSchema === "object" && parsedSchema !== null && "properties" in parsedSchema;
  const getSchemaLabel = liveOrigin
    ? "get_schema resolves via the origin (JSON Schema or inline limit)"
    : "get_schema returns a JSON Schema object (local fixture)";
  ok(
    schemaIsObject || getSchemaText.includes("inline response limit"),
    getSchemaLabel,
    schemaIsObject ? "schema object with properties" : show(getSchemaText),
  );

  if (liveOrigin) {
    const getProject = await rpc(endpoint, "tools/call", { name: "get_project", arguments: { project: "Flux" } });
    const getProjectText = resultText(getProject.body);
    ok(
      getProjectText.includes("github.com/fluxcd/flux2"),
      "get_project resolves the Flux project from the hosted index",
      show(getProjectText.slice(0, 120)),
    );
  }

  const unknownMethod = await rpc(endpoint, "no/such");
  ok(
    unknownMethod.body?.error?.code === -32601,
    "unknown method returns -32601",
    show(unknownMethod.body),
  );

  const unknownTool = await rpc(endpoint, "tools/call", { name: "no_such_tool", arguments: {} });
  ok(unknownTool.body?.error?.code === -32602, "unknown tool returns -32602", show(unknownTool.body));

  const invalidArguments = await rpc(endpoint, "tools/call", { name: "grep_catalog", arguments: {} });
  ok(
    invalidArguments.body?.result?.isError === true,
    "invalid arguments return a tool-result error",
    show(invalidArguments.body),
  );

  const getResponse = await timedFetch(endpoint, { headers: { accept: "application/json" } });
  ok(getResponse.status === 405, "GET is method not allowed", `status=${getResponse.status}`);

  const serverCardRes = await timedFetch(`${baseUrl}/mcp/server-card`);
  const serverCard: any = await serverCardRes.json();
  ok(
    Array.isArray(serverCard?.remotes) && serverCard.remotes[0]?.supportedProtocolVersions?.length > 0,
    "server card advertises protocol versions",
    show(serverCard?.remotes?.[0]?.supportedProtocolVersions),
  );
  ok(
    serverCard?.serverInfo?.name === "flux-schema-catalog" &&
      typeof serverCard?.serverInfo?.version === "string" &&
      serverCard.serverInfo.version === serverCard.version,
    "server card identity and version agree",
    `serverInfo=${show(serverCard?.serverInfo)}, version=${show(serverCard?.version)}`,
  );

  const catalogRes = await timedFetch(`${baseUrl}/.well-known/mcp/catalog.json`);
  const catalog: any = await catalogRes.json();
  ok(
    Array.isArray(catalog?.entries) && catalog.entries.length > 0,
    "MCP catalog contains entries",
    show(catalog?.entries),
  );

  const healthRes = await timedFetch(`${baseUrl}/healthz`);
  ok(healthRes.status === 200, "health endpoint answers", `status=${healthRes.status}`);
}

// Strip inherited CATALOG_* so each phase's env is explicit and deterministic.
const cleanEnv: Record<string, string | undefined> = Object.fromEntries(
  Object.entries(process.env).filter(([key, value]) => !key.startsWith("CATALOG_") && value !== undefined),
);

// Phase 1: fixture-only server — local files must satisfy every tool, no network.
console.log("MCP self-host end-to-end checks (fixture catalog)");
const fixtureServer = await startSelfHost("fixture", {
  ...cleanEnv,
  PORT: "0",
  CATALOG_DIR: fixtureDir,
  CATALOG_ORIGIN: "",
});
let fixtureFailed = false;
try {
  await runChecks(fixtureServer.baseUrl, "fixture catalog, origin disabled", false);
} catch (error) {
  fixtureFailed = true;
  console.log(`FAIL fixture phase: ${error instanceof Error ? error.message : String(error)}`);
}
stopSelfHost(fixtureServer);

// Phase 2 (optional, live): hosted origin fetch + site-root index fallback.
if (process.env.SELFHOST_E2E_LIVE === "1") {
  const originServer = await startSelfHost("origin", {
    ...cleanEnv,
    PORT: "0",
    // No CATALOG_* keys: the server falls back to its hosted default origin.
  });
  let originFailed = false;
  try {
    await runChecks(originServer.baseUrl, "hosted origin (default CATALOG_ORIGIN)", true);
  } catch (error) {
    originFailed = true;
    console.log(`FAIL origin phase: ${error instanceof Error ? error.message : String(error)}`);
  }
  stopSelfHost(originServer);
}

await delay(100); // let killed children drain
console.log(`\n${passed}/${checks} checks passed${fixtureFailed || passed !== checks ? " (with failures)" : ""}`);
if (fixtureFailed || passed !== checks) process.exit(1);
