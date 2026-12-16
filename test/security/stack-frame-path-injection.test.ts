import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { renderErrorHTML } from "../../src/runtime/internal/error/_utils.ts";

it("does not render source from a path injected into an error message", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nitro-stack-frame-"));
  const file = join(dir, "private.txt");
  await writeFile(file, "line one\nNITRO_PRIVATE_FILE_MARKER\nline three\n");

  try {
    // V8 includes the message verbatim before the real stack frames. An indented
    // line that looks like a V8 frame is therefore parsed as a genuine frame.
    const error = new Error(`invalid input\n    at injected (${file}:2:1)`);
    const html = await renderErrorHTML(error);

    expect(html).not.toContain("NITRO_PRIVATE_FILE_MARKER");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
