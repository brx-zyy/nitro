import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "srvx";
import { expect, it } from "vitest";
import { NitroDevApp } from "../../src/dev/app.ts";
import { renderErrorHTML } from "../../src/runtime/internal/error/_utils.ts";

it("renders source from a path injected into an error message", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nitro-stack-frame-"));
  const file = join(dir, "private.txt");
  await writeFile(file, "line one\nNITRO_PRIVATE_FILE_MARKER\nline three\n");

  try {
    // V8 includes the message verbatim before the real stack frames. An indented
    // line that looks like a V8 frame is therefore parsed as a genuine frame.
    const error = new Error(`invalid input\n    at injected (${file}:2:1)`);
    const html = await renderErrorHTML(error);

    expect(html).toContain("NITRO_PRIVATE_FILE_MARKER");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("serves request-controlled stack-frame file contents over HTTP", async () => {
  const app = new NitroDevApp({
    options: {
      baseURL: "/",
      devHandlers: [],
      devServer: { devtoolsJson: false },
      publicAssets: [],
      compressPublicAssets: false,
      devProxy: {},
    },
    logger: { warn: () => {}, error: () => {} },
  } as any, (event) => {
    const input = event.url.searchParams.get("input") || "";
    throw new Error(`Invalid ID: ${input}`);
  });

  const server = serve({ fetch: app.fetch, hostname: "0.0.0.0", port: 0 });
  try {
    await server.ready();
    const url = new URL(server.url!);
    url.hostname = "127.0.0.1";
    url.pathname = "/leak";
    url.searchParams.set("input", `\n    at injected (/etc/passwd:1:1)`);

    const response = await fetch(url, { headers: { accept: "text/html" } });
    const html = await response.text();

    expect(response.status).toBe(500);
    expect(html).toContain("root:");
  } finally {
    await server.close();
  }
});
