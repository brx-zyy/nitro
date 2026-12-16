import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { H3 } from "h3";
import { expect, it } from "vitest";
import devErrorHandler from "../../src/runtime/internal/error/dev.ts";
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

it("exposes an injected local-file frame through a remotely reachable dev error route", async () => {
  const app = new H3({ debug: true, onError: devErrorHandler });
  app.get("/leak", (event) => {
    const input = event.url.searchParams.get("input") || "";
    throw new Error(`Invalid ID: ${input}`);
  });

  const payload = `\n    at injected (/etc/passwd:1:1)`;
  const response = await app.fetch(
    new Request(`http://127.0.0.1/leak?input=${encodeURIComponent(payload)}`, {
      headers: { accept: "text/html" },
    })
  );
  const html = await response.text();

  expect(response.status).toBe(500);
  expect(html).toContain("root:");
});
