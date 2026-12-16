import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build, createDevServer, createNitro } from "../../src/builder.ts";
import { expect, it } from "vitest";

it("reproduces request-controlled local file disclosure through a built Nitro dev server", async () => {
  const root = await mkdtemp(join(tmpdir(), "nitro-dev-stack-frame-e2e-"));
  const secret = join(root, "outside-app-private.txt");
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
    server = devServer.listen({ port: 0, hostname: "127.0.0.1" });
    await server.ready();
    const ready = new Promise<void>((resolve) => nitro!.hooks.hookOnce("dev:reload", () => resolve()));
    await build(nitro);
    await ready;

    const url = new URL("/leak", server.url);
    url.searchParams.set("input", `\n    at injected (${secret}:2:1)`);
    const response = await fetch(url, { headers: { accept: "text/html" } });
    const html = await response.text();

    expect(response.status).toBe(500);
    expect(html).toContain(marker);
  } finally {
    await nitro?.close();
    await rm(root, { recursive: true, force: true });
  }
});
