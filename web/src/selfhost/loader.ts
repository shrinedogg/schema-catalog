// Copyright 2026 Stefan Prodan.
// SPDX-License-Identifier: AGPL-3.0

/**
 * Self-hosted catalog data access. Objects resolve from a mounted R2-mirror
 * directory (CATALOG_DIR, `latest/` + `history/` bucket layout — or a plain
 * `catalog/` tree) with local files winning, then fetch on demand from the
 * public catalog origin (CATALOG_ORIGIN). Mirrors the hosted bucket key
 * shape; the strict key pattern is kept in sync with catalog.ts keyPattern.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { CatalogIndex } from "../shared/types.ts";
import type { CatalogObject, CatalogObjectLoader } from "../worker/mcp-core.ts";
import type { Env } from "../worker/index.ts";

/** Same strict object-key shape as catalog.ts keyPattern (keep in sync). */
const KEY_PATTERN = /^[a-z0-9.-]+\/[a-z0-9.-]+_[a-z0-9]+\.(json|fields\.txt)$/;

/** Catalog data source for the self-hosted server. */
export interface SelfHostCatalogConfig {
  /**
   * Mounted catalog directory: R2-mirror layout (`latest/` + `history/`) or a
   * plain catalog tree. Local files win over the origin, so fork-owned
   * custom schemas can override hosted ones.
   */
  dir?: string;
  /** Public catalog origin fetched on demand (default: the hosted catalog). */
  origin?: string;
  /** Injectable fetch (tests). */
  fetchImpl?: typeof fetch;
}

/**
 * Builds a `CatalogObjectLoader` for the self-hosted server. Keys are
 * catalog-relative (`<group>/<kind>_<version>.json|fields.txt`, exactly as
 * mcp-core calls them); the loader maps them onto the bucket layout
 * (`latest/<key>`) for local files and onto the public origin URL
 * (`<origin>/<key>`) for fetches.
 */
export function createSelfHostLoader(config: SelfHostCatalogConfig): CatalogObjectLoader {
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;

  return async function selfHostCatalogObjectLoader(_env: Env, key: string): Promise<CatalogObject | null> {
    if (!KEY_PATTERN.test(key)) {
      return null;
    }

    const local = config.dir === undefined ? null : await readLocalObject(config.dir, key);
    if (local !== null) {
      return local;
    }

    if (config.origin === undefined) {
      return null;
    }
    const resp = await fetchImpl(`${config.origin.replace(/\/+$/, "")}/${key}`);
    if (!resp.ok || resp.body === null) {
      return null;
    }
    const size = Number(resp.headers.get("Content-Length"));
    return {
      body: resp.body,
      etag: resp.headers.get("ETag") ?? '"origin"',
      size: Number.isSafeInteger(size) && size >= 0 ? size : null,
    };
  };
}

async function readLocalObject(dir: string, key: string): Promise<CatalogObject | null> {
  // R2-mirror layout first (`latest/<key>`), then a plain catalog tree
  // (`<key>`) so mounting the repo's own catalog/ dir also works.
  const candidates = [path.join(dir, "latest", key), path.join(dir, key)];
  for (const candidate of candidates) {
    let bytes: Buffer;
    try {
      bytes = await readFile(candidate);
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error ? (error as { code?: string }).code : undefined;
      if (code === "ENOENT" || code === "ENOTDIR") {
        continue;
      }
      throw error;
    }
    return {
      body: new Response(bytes).body!,
      etag: `"${createHash("sha256").update(bytes).digest("hex")}"`,
      size: bytes.length,
    };
  }
  return null;
}

/**
 * Resolves the generated `index.json` in the self-hosted precedence order:
 * `CATALOG_DIR/index.json`, `CATALOG_DIR/latest/index.json` (local files
 * win), then the origin's own `index.json`, then the origin's site root
 * (the hosted site serves its index at the root, not under `/catalog/`).
 * Throws when no source can produce an index, because the MCP tools cannot
 * run without one.
 */
export async function loadSelfHostIndex(config: SelfHostCatalogConfig): Promise<CatalogIndex> {
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  const attempts: string[] = [];

  if (config.dir !== undefined) {
    const candidates = [path.join(config.dir, "index.json"), path.join(config.dir, "latest", "index.json")];
    for (const candidate of candidates) {
      try {
        return JSON.parse(await readFile(candidate, "utf8")) as CatalogIndex;
      } catch (error) {
        const code = typeof error === "object" && error !== null && "code" in error ? (error as { code?: string }).code : undefined;
        if (code === "ENOENT" || code === "ENOTDIR") {
          attempts.push(candidate);
          continue;
        }
        throw new Error(`catalog index ${candidate} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  if (config.origin !== undefined) {
    const origin = config.origin.replace(/\/+$/, "");
    const urls = [`${origin}/index.json`];
    const siteRoot = siteRootIndexUrl(origin);
    if (siteRoot !== undefined && siteRoot !== urls[0]) {
      urls.push(siteRoot);
    }
    for (const url of urls) {
      try {
        const resp = await fetchImpl(url);
        if (!resp.ok) {
          attempts.push(`${url} (HTTP ${resp.status})`);
          continue;
        }
        return (await resp.json()) as CatalogIndex;
      } catch (error) {
        attempts.push(`${url} (${error instanceof Error ? error.message : String(error)})`);
      }
    }
  }

  throw new Error(
    `catalog index not found${attempts.length > 0 ? `: tried ${attempts.join("; ")}` : " (no CATALOG_DIR or CATALOG_ORIGIN configured)"}`,
  );
}

/** The origin's site root index URL: `<origin>/catalog/index.json` -> `<site>/index.json`. */
function siteRootIndexUrl(origin: string): string | undefined {
  const url = new URL(origin);
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length === 0) {
    return undefined;
  }
  segments.pop();
  url.pathname = segments.length === 0 ? "/" : `/${segments.join("/")}/`;
  url.search = "";
  url.hash = "";
  const root = url.toString();
  return `${root.endsWith("/") ? root : `${root}/`}index.json`;
}
