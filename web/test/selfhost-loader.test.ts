// Copyright 2026 Stefan Prodan.
// SPDX-License-Identifier: AGPL-3.0

import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSelfHostLoader, loadSelfHostIndex } from "../src/selfhost/loader.ts";
import type { CatalogObjectLoader } from "../src/worker/mcp-core.ts";
import type { Env } from "../src/worker/index.ts";

const env = {} as Env;
const KEY = "kustomize.toolkit.fluxcd.io/kustomization_v1.json";
const FIELDS_KEY = "kustomize.toolkit.fluxcd.io/kustomization_v1.fields.txt";

interface FetchRecord {
  url: string;
  status: number;
  body: string | null;
}

/** Fetch double that records calls and answers from a URL table. */
function recordingFetch(table: Record<string, { status?: number; body?: string; etag?: string }>) {
  const calls: string[] = [];
  const impl = (async (url: string | URL | Request) => {
    const u = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
    calls.push(u);
    const entry = table[u] ?? { status: 404, body: null, etag: undefined };
    const status = entry.status ?? 200;
    if (status === 404) {
      return new Response("not found", { status: 404 });
    }
    return new Response(entry.body ?? null, {
      status,
      headers: entry.etag === undefined ? undefined : { etag: entry.etag },
    });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

async function writeFixtureDir(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "selfhost-catalog-"));
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(dir, rel);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  return dir;
}

describe("createSelfHostLoader", () => {
  test("serves a local R2-mirror object (latest/ prefix) without touching the origin", async () => {
    const dir = await writeFixtureDir({ "latest/kustomize.toolkit.fluxcd.io/kustomization_v1.json": '{"a":1}' });
    const { impl, calls } = recordingFetch({});
    const loader = createSelfHostLoader({ dir, origin: "https://catalog.example/catalog", fetchImpl: impl });
    try {
      const obj = await loader(env, KEY);
      expect(obj).not.toBeNull();
      expect(await (obj as NonNullable<Awaited<ReturnType<CatalogObjectLoader>>>)!.body!.text()).toBe('{"a":1}');
      expect((obj as NonNullable<Awaited<ReturnType<CatalogObjectLoader>>>)!.size).toBe(7);
      expect(calls).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("local file wins over the origin (fork-owned override)", async () => {
    const dir = await writeFixtureDir({ "latest/kustomize.toolkit.fluxcd.io/kustomization_v1.json": '{"local":true}' });
    const table = { "https://catalog.example/catalog/kustomize.toolkit.fluxcd.io/kustomization_v1.json": { body: '{"origin":true}' } };
    const { impl, calls } = recordingFetch(table);
    const loader = createSelfHostLoader({ dir, origin: "https://catalog.example/catalog", fetchImpl: impl });
    try {
      const obj = await loader(env, KEY);
      expect(await (obj as NonNullable<Awaited<ReturnType<CatalogObjectLoader>>>)!.body!.text()).toBe('{"local":true}');
      expect(calls).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("falls back to the origin when the local mirror has no copy", async () => {
    const dir = await writeFixtureDir({ "latest/other/group_x_v1.json": "{}" });
    const { impl, calls } = recordingFetch({
      "https://catalog.example/catalog/kustomize.toolkit.fluxcd.io/kustomization_v1.json": { body: '{"from":"origin"}', etag: '"wxyz"' },
    });
    const loader = createSelfHostLoader({ dir, origin: "https://catalog.example/catalog", fetchImpl: impl });
    try {
      const obj = await loader(env, KEY);
      expect(await (obj as NonNullable<Awaited<ReturnType<CatalogObjectLoader>>>)!.body!.text()).toBe('{"from":"origin"}');
      expect(calls).toEqual(["https://catalog.example/catalog/kustomize.toolkit.fluxcd.io/kustomization_v1.json"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a plain catalog tree (no latest/ prefix) also resolves locally", async () => {
    const dir = await writeFixtureDir({ "kustomize.toolkit.fluxcd.io/kustomization_v1.json": '{"plain":true}' });
    const loader = createSelfHostLoader({ dir });
    try {
      const obj = await loader(env, KEY);
      expect(await (obj as NonNullable<Awaited<ReturnType<CatalogObjectLoader>>>)!.body!.text()).toBe('{"plain":true}');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("origin 404 without a local copy yields null", async () => {
    const { impl } = recordingFetch({});
    const loader = createSelfHostLoader({ origin: "https://catalog.example/catalog", fetchImpl: impl });
    expect(await loader(env, FIELDS_KEY)).toBeNull();
  });

  test("with neither dir nor origin every key yields null", async () => {
    const loader = createSelfHostLoader({});
    expect(await loader(env, KEY)).toBeNull();
  });

  test("rejects non-catalog keys (traversal probes) before any I/O", async () => {
    const calls: string[] = [];
    const loader = createSelfHostLoader({
      origin: "https://catalog.example/catalog",
      fetchImpl: ((async (url: string) => {
        calls.push(url);
        return new Response("nope", { status: 404 });
      }) as unknown) as typeof fetch,
    });
    expect(await loader(env, "../secret.json")).toBeNull();
    expect(await loader(env, "group/../../etc/passwd.json")).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe("loadSelfHostIndex", () => {
  test("resolves CATALOG_DIR/index.json first", async () => {
    const dir = await writeFixtureDir({ "index.json": '{"v":4,"dir":"root"}' });
    const { impl, calls } = recordingFetch({});
    try {
      const index = (await loadSelfHostIndex({ dir, origin: "https://catalog.example/catalog", fetchImpl: impl })) as unknown as { dir?: string };
      expect(index.dir).toBe("root");
      expect(calls).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("resolves CATALOG_DIR/latest/index.json (R2-mirror layout)", async () => {
    const dir = await writeFixtureDir({ "latest/index.json": '{"v":4,"dir":"latest"}' });
    try {
      const index = (await loadSelfHostIndex({ dir })) as unknown as { dir?: string };
      expect(index.dir).toBe("latest");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("falls back to the origin index when no local file exists", async () => {
    const dir = await writeFixtureDir({ "latest/kustomize.toolkit.fluxcd.io/kustomization_v1.json": "{}" });
    const { impl, calls } = recordingFetch({
      "https://catalog.example/catalog/index.json": { body: '{"v":4,"source":"origin"}' },
    });
    try {
      const index = (await loadSelfHostIndex({ dir, origin: "https://catalog.example/catalog", fetchImpl: impl })) as unknown as { source?: string };
      expect(index.source).toBe("origin");
      expect(calls).toEqual(["https://catalog.example/catalog/index.json"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("finds the hosted index at the origin site root when /catalog/index.json 404s", async () => {
    const { impl, calls } = recordingFetch({
      "https://schemas.fluxoperator.dev/index.json": { body: '{"v":4,"source":"site-root"}' },
    });
    const index = (await loadSelfHostIndex({ origin: "https://schemas.fluxoperator.dev/catalog", fetchImpl: impl })) as unknown as { source?: string };
    expect(index.source).toBe("site-root");
    expect(calls).toEqual([
      "https://schemas.fluxoperator.dev/catalog/index.json",
      "https://schemas.fluxoperator.dev/index.json",
    ]);
  });

  test("throws when no source can produce an index", async () => {
    await expect(loadSelfHostIndex({})).rejects.toThrow("catalog index not found");
  });
});
