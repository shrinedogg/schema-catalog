// Copyright 2026 Stefan Prodan.
// SPDX-License-Identifier: AGPL-3.0

/**
 * Portable catalog MCP server factory. The tool definitions, instructions, and
 * response shaping live here so both the Cloudflare Worker (src/worker/mcp.ts)
 * and the self-hosted Node server (src/selfhost/index.ts) serve the identical
 * tool surface; only the transport and the injected index/object loaders
 * differ.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { CatalogIndex } from "../shared/types.ts";
import { SERVER_INFO } from "./server-card.ts";
import {
  type CatalogObjectLoader,
  findProject,
  getSchemaText,
  grepCatalogText,
  grepSchemaText,
  listProjectsText,
  projectText,
  projectNotFoundMessage,
} from "./mcp-core.ts";
import type { Env } from "./index.ts";

// Catalog content changes only at deploy and is public, so clients can cache
// list results and the discover probe for one hour in shared caches.
export const CACHE_HINT = { ttlMs: 3_600_000, cacheScope: "public" } as const;

/**
 * System instructions sent to MCP clients. They position the catalog as the
 * authoritative source for Kubernetes-ecosystem API definitions, tell agents
 * exactly when to reach for it (any manifest work), and prescribe the cheap
 * `grep_catalog` -> `grep_schema` -> `get_schema` escalation path.
 */
export const INSTRUCTIONS =
  "An LLM-friendly `kubectl explain` for the whole Kubernetes ecosystem, no cluster required: authoritative " +
  "JSON Schemas and field indexes for core Kubernetes, OpenShift, the Flux ecosystem, and a broad set of CNCF " +
  "projects, controllers, and operators. " +
  "Use these tools whenever you generate, edit, review, or validate a Kubernetes manifest or custom resource: " +
  "look up the real kinds, field names, types, constraints, required values, and apiVersions here instead of " +
  "reconstructing them from training data. " +
  "Flow: discover with `grep_catalog`, answer field questions with `grep_schema`, and call `get_schema` " +
  "only when you need the complete JSON Schema.";

export const GrepCatalogInput = z.object({
  query: z.string().min(1),
  limit: z.number().int().min(1).max(500).default(20),
});

export const ListProjectsInput = z.object({});

export const GetProjectInput = z.object({
  project: z.string().min(1),
});

export const GetSchemaInput = z.object({
  apiVersion: z.string().min(1),
  kind: z.string().min(1),
});

export const GrepSchemaInput = z.object({
  apiVersion: z.string().min(1),
  kind: z.string().min(1),
  query: z.string().optional(),
  prefix: z.string().optional(),
  limit: z.number().int().min(1).max(500).default(200),
});

/** Wiring for one catalog MCP server instance: identity, index source, and object loader. */
export interface CatalogMcpDeps {
  /** Binding bag the injected loaders may need (Worker R2 env, self-host config). */
  env: Env;
  /** Loads the generated `index.json` (Worker: index-data loadIndex, self-host: fs/origin). */
  loadIndex: () => Promise<CatalogIndex>;
  /** Loads a catalog object by key (Worker: getCatalogObject, self-host: fs/origin loader). */
  catalogLoader: CatalogObjectLoader;
}

/**
 * Builds the catalog MCP server with the full tool set. Every request in the
 * Worker gets a fresh instance so a surviving isolate picks up binding
 * changes; the self-host server does the same per stateless request.
 */
export function createCatalogMcpServer(deps: CatalogMcpDeps): McpServer {
  const { env, loadIndex, catalogLoader } = deps;
  const server = new McpServer(SERVER_INFO, {
    instructions: INSTRUCTIONS,
    cacheHints: {
      "server/discover": CACHE_HINT,
      "tools/list": CACHE_HINT,
    },
  });

  server.registerTool(
    "grep_catalog",
    {
      title: "Grep catalog",
      description:
        "Grep the catalog of kinds with JavaScript RegExp syntax; returns one line per apiVersion: `<apiVersion> <Kind> (aliases)  # project`, where aliases are kubectl short names and irregular resource names. Start here to resolve what a manifest needs.",
      inputSchema: GrepCatalogInput,
    },
    async (args) =>
      textResultFrom(async () => {
        const index = await loadIndex();
        return grepCatalogText(index, args.query, args.limit);
      }),
  );

  server.registerTool(
    "grep_schema",
    {
      title: "Grep schema",
      description:
        "Grep an apiVersion/kind flattened field index with JavaScript RegExp syntax; matches are case-insensitive and evaluated per field line. Constraints are part of each line, so a query like `\\(required\\)` lists every required field. Prefer it over get_schema for targeted field lookup.",
      inputSchema: GrepSchemaInput,
    },
    async (args) =>
      textResultFrom(async () => {
        const index = await loadIndex();
        return await grepSchemaText(index, env, args, catalogLoader);
      }),
  );

  server.registerTool(
    "list_projects",
    {
      title: "List projects",
      description:
        "Enumerate every project in catalog order as plain-text lines with project name, version, GitHub repo, and kind count. Grouped projects report their source count in place of a version.",
      inputSchema: ListProjectsInput,
    },
    async () =>
      textResultFrom(async () => {
        const index = await loadIndex();
        return listProjectsText(index);
      }),
  );

  server.registerTool(
    "get_project",
    {
      title: "Get project",
      description:
        "Fetch one project's TypeMeta lines by name, alias, or member source name (e.g. ack-s3 resolves to the AWS Controllers for Kubernetes project), including every apiVersion/Kind pair and field-index coverage.",
      inputSchema: GetProjectInput,
    },
    async (args) =>
      textResultFrom(async () => {
        const index = await loadIndex();
        const project = findProject(index, args.project);
        return project === undefined ? projectNotFoundMessage(index, args.project) : projectText(project);
      }),
  );

  server.registerTool(
    "get_schema",
    {
      title: "Get schema",
      description:
        "Fetch the complete JSON Schema for an apiVersion and kind when you need every field; oversized schemas return a direct URL and a pointer to grep_schema.",
      inputSchema: GetSchemaInput,
    },
    async (args) =>
      textResultFrom(async () => {
        const index = await loadIndex();
        return await getSchemaText(index, env, args, catalogLoader);
      }),
  );

  return server;
}

export function textResult(text: string): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text }] };
}

export async function textResultFrom(fn: () => Promise<string>): Promise<{ content: Array<{ type: "text"; text: string }> }> {
  try {
    return textResult(await fn());
  } catch (error) {
    return textResult(error instanceof Error ? `Tool error: ${error.message}` : `Tool error: ${String(error)}`);
  }
}
