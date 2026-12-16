import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { H3 } from "h3";
import { serve } from "srvx";
import { afterEach, expect, it, vi } from "vitest";

const testConfig = vi.hoisted(() => ({ value: {} as any }));
vi.mock("#nitro/meta", () => ({ presetsDir: "/tmp/nitro-test-presets" }));
vi.mock("../../src/runtime/internal/runtime-config.ts", () => ({
  useRuntimeConfig: () => testConfig.value,
}));

import swaggerHandler from "../../src/runtime/internal/routes/swagger.ts";
import scalarHandler from "../../src/runtime/internal/routes/scalar.ts";
import { DEV_RELOAD_ROUTE } from "../../src/dev/_reload-signal.ts";
import { NitroDevApp } from "../../src/dev/app.ts";
import { parseStack } from "../../src/runtime/internal/error/_stack.ts";
import { createFunctionDirWithCustomConfig, normalizeRouteDest } from "../../src/presets/vercel/functions.ts";
import zeaburPresets from "../../src/presets/zeabur/preset.ts";

afterEach(() => {
  testConfig.value = {};
});

async function requestHandler(path: string, handler: any) {
  const app = new H3();
  app.get(path, handler);
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  await server.ready();
  try {
    const response = await fetch(new URL(path, server.url));
    return { status: response.status, body: await response.text() };
  } finally {
    await server.close();
  }
}

it("NIT-001: Swagger endpoint config can terminate its inline script", async () => {
  testConfig.value = {
    nitro: { openAPI: { route: '/_openapi.json</script><script>window.NITRO_SWAGGER_XSS=1</script><script>' } },
  };
  const response = await requestHandler("/_swagger", swaggerHandler);
  expect(response.status).toBe(200);
  expect(response.body).toContain("<script>window.NITRO_SWAGGER_XSS=1</script>");
});

it("NIT-002: Swagger and Scalar metadata are inserted into HTML without escaping", async () => {
  testConfig.value = {
    nitro: {
      openAPI: {
        meta: {
          title: '</title><script>window.NITRO_TITLE_XSS=1</script><title>',
          description: '" /><script>window.NITRO_DESCRIPTION_XSS=1</script><meta name="x',
        },
      },
    },
  };
  const swagger = await requestHandler("/_swagger", swaggerHandler);
  const scalar = await requestHandler("/_scalar", scalarHandler);
  expect(swagger.body).toContain("<script>window.NITRO_TITLE_XSS=1</script>");
  expect(swagger.body).toContain("<script>window.NITRO_DESCRIPTION_XSS=1</script>");
  expect(scalar.body).toContain("<script>window.NITRO_TITLE_XSS=1</script>");
  expect(scalar.body).toContain("<script>window.NITRO_DESCRIPTION_XSS=1</script>");
});

it("NIT-006: reload endpoint discloses its instance token and accepts long-poll waiters", async () => {
  const app = new NitroDevApp({
    options: {
      baseURL: "/",
      devHandlers: [],
      devServer: { devtoolsJson: false },
      publicAssets: [],
      compressPublicAssets: false,
      devProxy: {},
    },
    logger: { warn: vi.fn(), error: vi.fn() },
  } as any);
  const signal = app.reloadSignal;
  const server = serve({ fetch: app.fetch, hostname: "0.0.0.0", port: 0 });
  await server.ready();
  try {
    const base = new URL(server.url!);
    const nonLoopbackIPv4 = Object.values(networkInterfaces()).flat().find((item) => item?.family === "IPv4" && !item.internal)?.address;
    expect(nonLoopbackIPv4).toBeTruthy();
    base.hostname = nonLoopbackIPv4!;
    base.pathname = DEV_RELOAD_ROUTE;
    const discovery = await fetch(base);
    expect(discovery.status).toBe(200);
    const { id, v } = await discovery.json() as { id: string; v: number };
    expect(id).toBe(signal.id);

    base.search = new URLSearchParams({ id, v: String(v) }).toString();
    const controller = new AbortController();
    const pending = fetch(base, { signal: controller.signal });
    const state = await Promise.race([
      pending.then(() => "completed"),
      new Promise<string>((resolve) => setTimeout(() => resolve("pending"), 75)),
    ]);
    expect(state).toBe("pending");
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  } finally {
    await server.close();
  }
});

it("NIT-008: Zeabur ISR route key resolves outside the configured output directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "nitro-zeabur-path-"));
  try {
    const outputDir = join(root, ".zeabur", "output");
    const serverDir = join(outputDir, "functions", "__nitro.func");
    const escaped = resolve(serverDir, ".." + "/../../payload");
    expect(escaped.startsWith(outputDir + "/")).toBe(false);
    expect(escaped).toBe(join(root, ".zeabur", "payload"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("NIT-009: Vercel route destination preserves dot-dot path segments", async () => {
  const root = await mkdtemp(join(tmpdir(), "nitro-vercel-path-"));
  try {
    const outputDir = join(root, ".vercel", "output");
    const serverDir = join(outputDir, "functions", "__nitro.func");
    const dest = normalizeRouteDest("/../../escape");
    const funcDir = resolve(serverDir, "..", dest + ".func");
    expect(dest).toBe("../../escape");
    expect(funcDir.startsWith(outputDir + "/")).toBe(false);
    expect(funcDir).toBe(join(root, ".vercel", "escape.func"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

vi.mock("#nitro/runtime/task", () => ({
  runCronTasks: vi.fn(),
  runTask: vi.fn(),
}));
import { runCronTasks, runTask } from "#nitro/runtime/task";
import { createCronHandler } from "../../src/presets/vercel/runtime/cron-handler.ts";

it("NIT-005: Vercel cron handler executes client-selected tasks when CRON_SECRET is unset", async () => {
  const previousSecret = process.env.CRON_SECRET;
  delete process.env.CRON_SECRET;
  const app = new H3();
  app.get("/_vercel/cron", createCronHandler({ "maintenance": "tasks/maintenance" }));
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  await server.ready();
  try {
    const url = new URL("/_vercel/cron", server.url);
    const cronResponse = await fetch(url, {
      headers: { "x-vercel-cron-schedule": "* * * * *" },
    });
    expect(cronResponse.status).toBe(200);
    expect(runCronTasks).toHaveBeenCalledWith("* * * * *", expect.any(Object));

    const scheduleResponse = await fetch(url, {
      headers: {
        "ce-type": "com.vercel.schedule.v1beta",
        "ce-vssschedulename": "maintenance",
      },
    });
    expect(scheduleResponse.status).toBe(200);
    expect(runTask).toHaveBeenCalledWith("tasks/maintenance", expect.any(Object));
  } finally {
    await server.close();
    if (previousSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previousSecret;
  }
});

it("NIT-008: Zeabur compiled hook creates ISR artifacts outside .zeabur/output", async () => {
  const root = await mkdtemp(join(tmpdir(), "nitro-zeabur-hook-"));
  const outputDir = join(root, ".zeabur", "output");
  const serverDir = join(outputDir, "functions", "__nitro.func");
  const nitro = {
    options: {
      output: { dir: outputDir, serverDir },
      routeRules: { "/../../payload": { isr: true } },
    },
  };
  try {
    await mkdir(serverDir, { recursive: true });
    const preset = zeaburPresets[0] as any;
    await preset.hooks.compiled(nitro);
    const escapedPrefix = resolve(serverDir, ".." + "/../../payload");
    expect(escapedPrefix.startsWith(outputDir + "/")).toBe(false);
    expect((await lstat(escapedPrefix + ".func")).isSymbolicLink()).toBe(true);
    expect(await readFile(escapedPrefix + ".prerender-config.json", "utf8")).toContain("Prerender");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("NIT-009: Vercel custom function helper copies the bundle to a traversal-derived path", async () => {
  const root = await mkdtemp(join(tmpdir(), "nitro-vercel-copy-"));
  const outputDir = join(root, ".vercel", "output");
  const serverDir = join(outputDir, "functions", "__nitro.func");
  try {
    await mkdir(serverDir, { recursive: true });
    await writeFile(join(serverDir, "bundle-marker.txt"), "NITRO_BUNDLE_MARKER");
    const route = "/../../escape";
    const dest = normalizeRouteDest(route);
    const funcDir = resolve(serverDir, "..", dest + ".func");
    await createFunctionDirWithCustomConfig(
      funcDir,
      serverDir,
      { handler: "index.mjs", launcherType: "Nodejs", shouldAddHelpers: false, supportsResponseStreaming: true } as any,
      {},
      dest,
      { exclude: async () => {}, unmatchedPatterns: () => [] } as any,
    );
    expect(funcDir.startsWith(outputDir + "/")).toBe(false);
    expect(await readFile(join(funcDir, "bundle-marker.txt"), "utf8")).toBe("NITRO_BUNDLE_MARKER");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("NIT-004: a 100 KB malformed stack line does not show catastrophic parser backtracking", () => {
  const stack = "    at " + "(".repeat(100_000) + "x";
  const started = performance.now();
  parseStack(stack);
  const elapsed = performance.now() - started;
  expect(elapsed).toBeLessThan(250);
});
