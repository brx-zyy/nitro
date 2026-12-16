import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { build, createDevServer, createNitro } from "../../src/builder.ts";
import { expect, it } from "vitest";

it("reproduces request-controlled local file disclosure through a built Nitro dev server", async () => {
  const root = await mkdtemp(join(tmpdir(), "nitro-dev-stack-frame-e2e-"));
  const privateDir = await mkdtemp(join(tmpdir(), "nitro-private-file-e2e-"));
  const secret = join(privateDir, "outside-app-private.txt");
  const marker = "NITRO_E2E_PRIVATE_FILE_MARKER";
  await writeFile(secret, `first line\n${marker}\nthird line\n`);
  await mkdir(join(root, "routes"));
  await writeFile(
    join(root, "nitro.config.mjs"),
    `export default { serverDir: "./" };`
  );
  await writeFile(
    join(root, "routes/leak.ts"),
    `export default ({ req }) => {
      const input = new URL(req.url).searchParams.get("input") || "";
      throw new Error("Invalid ID: " + input);
    };`
  );

  let nitro: Awaited<ReturnType<typeof createNitro>> | undefined;
  let server: ReturnType<ReturnType<typeof createDevServer>["listen"]> | undefined;
  try {
    nitro = await createNitro({ rootDir: root, dev: true });
    const devServer = createDevServer(nitro);
    server = devServer.listen({ port: 0 });
    await server.ready();
    const ready = new Promise<void>((resolve) => nitro!.hooks.hookOnce("dev:reload", () => resolve()));
    await build(nitro);
    await ready;

    const nonLoopbackIPv4 = Object.values(networkInterfaces())
      .flat()
      .find((item) => item?.family === "IPv4" && !item.internal)?.address;
    expect(nonLoopbackIPv4).toBeTruthy();
    const url = new URL("/leak", server.url);
    url.hostname = nonLoopbackIPv4!;
    url.searchParams.set("input", `\n    at injected (${secret}:2:1)`);
    const response = await fetch(url, { headers: { accept: "text/html" } });
    const html = await response.text();

    expect(response.status).toBe(500);
    expect(html).toContain(marker);
  } finally {
    await nitro?.close();
    await rm(root, { recursive: true, force: true });
    await rm(privateDir, { recursive: true, force: true });
  }
});

it("exposes the reload long-poll route through the default dev-server listener", async () => {
  const root = await mkdtemp(join(tmpdir(), "nitro-dev-reload-e2e-"));
  let nitro: Awaited<ReturnType<typeof createNitro>> | undefined;
  try {
    nitro = await createNitro({ rootDir: root, dev: true });
    const devServer = createDevServer(nitro);
    const server = devServer.listen({ port: 0 });
    await server.ready();

    const nonLoopbackIPv4 = Object.values(networkInterfaces())
      .flat()
      .find((item) => item?.family === "IPv4" && !item.internal)?.address;
    expect(nonLoopbackIPv4).toBeTruthy();

    const url = new URL(server.url!);
    url.hostname = nonLoopbackIPv4!;
    url.pathname = "/_nitro/dev/reload";
    const discovery = await fetch(url);
    expect(discovery.status).toBe(200);
    const { id, v } = await discovery.json() as { id: string; v: number };

    url.search = new URLSearchParams({ id, v: String(v) }).toString();
    const controller = new AbortController();
    const pending = fetch(url, { signal: controller.signal });
    const state = await Promise.race([
      pending.then(() => "completed"),
      new Promise<string>((resolve) => setTimeout(() => resolve("pending"), 100)),
    ]);
    expect(state).toBe("pending");
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  } finally {
    await nitro?.close();
    await rm(root, { recursive: true, force: true });
  }
});
