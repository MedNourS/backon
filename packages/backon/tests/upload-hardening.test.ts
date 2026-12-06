import { describe, expect, it } from "bun:test";
import { createApp } from "../src/create-app";
import { defineUpload } from "../src/upload";

// Leading bytes of real files: enough for the signature checks, nothing more.
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff, 0xe0];
const GIF = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61];
const WEBP = [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50];

function fileOf(name: string, type: string, head: number[], totalBytes = head.length): File {
  const bytes = new Uint8Array(Math.max(totalBytes, head.length));
  bytes.set(head);
  return new File([bytes], name, { type });
}

function formWith(field: string, file: File): FormData {
  const form = new FormData();
  form.append(field, file);
  return form;
}

async function errorCode(res: Response): Promise<string> {
  return ((await res.json()) as { error: { code: string } }).error.code;
}

describe("defineUpload request size cap", () => {
  it("accepts a file over 1mb by default, since the global JSON limit no longer applies to multipart", async () => {
    const app = createApp();
    app.post("/up", defineUpload({ maxFileSizeBytes: 5 * 1024 * 1024 }, async (c, { files }) => c.json({ size: files.f?.[0]?.size })));

    const res = await app.request("/up", { method: "POST", body: formWith("f", fileOf("big.png", "image/png", PNG, 2 * 1024 * 1024)) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ size: 2 * 1024 * 1024 });
  });

  it("rejects a declared Content-Length over the cap with a 413, before reading the body", async () => {
    let handlerRan = false;
    const app = createApp();
    app.post("/up", defineUpload({ maxBodyBytes: 1000 }, async (c) => ((handlerRan = true), c.text("ok"))));

    const res = await app.request("/up", {
      method: "POST",
      headers: { "content-type": "multipart/form-data; boundary=x", "content-length": "5000" },
      body: "tiny",
    });
    expect(res.status).toBe(413);
    expect(await errorCode(res)).toBe("payload_too_large");
    expect(handlerRan).toBe(false);
  });

  it("cuts off a streamed body with no Content-Length at the cap, instead of buffering all of it", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= 60) return controller.close();
        pulled++;
        controller.enqueue(chunk);
      },
    });

    const app = createApp();
    app.post("/up", defineUpload({ maxBodyBytes: 2 * 1024 * 1024 }, async (c) => c.text("ok")));

    const res = await app.request("/up", {
      method: "POST",
      headers: { "content-type": "multipart/form-data; boundary=x" },
      body,
      duplex: "half",
    } as RequestInit);
    expect(res.status).toBe(413);
    // Stopped a few chunks past the cap, nowhere near the 60 it was offered.
    expect(pulled).toBeLessThan(10);
  });

  it("lets a route raise the cap with maxBodyBytes", async () => {
    const app = createApp();
    app.post("/up", defineUpload({ maxBodyBytes: 20 * 1024 * 1024 }, async (c, { files }) => c.json({ size: files.f?.[0]?.size })));

    const res = await app.request("/up", {
      method: "POST",
      body: formWith("f", new File([new Uint8Array(12 * 1024 * 1024)], "big.bin", { type: "application/octet-stream" })),
    });
    expect(res.status).toBe(200);
  });
});

describe("defineUpload with missing or broken input", () => {
  it("gives a 400 missing_file when a required field has no file, not a crash in the handler", async () => {
    const app = createApp();
    app.post("/avatar", defineUpload({ requiredFields: ["avatar"] }, async (c, { files }) => c.json({ n: files.avatar?.length })));

    const form = new FormData();
    form.append("note", "hello");
    const res = await app.request("/avatar", { method: "POST", body: form });
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("missing_file");
  });

  it("still runs the handler with no files when nothing is required", async () => {
    const app = createApp();
    app.post("/up", defineUpload({}, async (c, { files }) => c.json({ fields: Object.keys(files) })));

    const form = new FormData();
    form.append("note", "hello");
    const res = await app.request("/up", { method: "POST", body: form });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ fields: [] });
  });

  it("treats the empty nameless part a browser sends for an unpicked file input as no file", async () => {
    const app = createApp();
    app.post("/avatar", defineUpload({ requiredFields: ["avatar"] }, async (c) => c.text("ok")));

    const res = await app.request("/avatar", { method: "POST", body: formWith("avatar", new File([], "", { type: "application/octet-stream" })) });
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("missing_file");
  });

  it("gives a 400 for a multipart header with no boundary, not a 500", async () => {
    const app = createApp();
    app.post("/up", defineUpload({}, async (c) => c.text("ok")));

    const res = await app.request("/up", { method: "POST", headers: { "content-type": "multipart/form-data" }, body: "garbage" });
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("invalid_multipart");
  });

  it("gives a 400 for a body that isn't a form at all", async () => {
    const app = createApp();
    app.post("/up", defineUpload({}, async (c) => c.text("ok")));

    const res = await app.request("/up", { method: "POST", headers: { "content-type": "application/json" }, body: '{"a":1}' });
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("invalid_multipart");
  });
});

describe("defineUpload checks image bytes against the declared type", () => {
  const build = () => {
    const app = createApp();
    app.post(
      "/img",
      defineUpload({ allowedMimeTypes: ["image/png", "image/jpeg", "image/gif", "image/webp", "text/plain"] }, async (c) => c.text("ok"))
    );
    return app;
  };

  it("rejects HTML labelled image/png", async () => {
    const html = new File(["<script>alert(1)</script>"], "x.png", { type: "image/png" });
    const res = await build().request("/img", { method: "POST", body: formWith("f", html) });
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("unsupported_file_type");
  });

  it("rejects a real PNG labelled image/jpeg", async () => {
    const res = await build().request("/img", { method: "POST", body: formWith("f", fileOf("a.jpg", "image/jpeg", PNG)) });
    expect(res.status).toBe(400);
  });

  it.each([
    ["image/png", PNG],
    ["image/jpeg", JPEG],
    ["image/gif", GIF],
    ["image/webp", WEBP],
  ])("accepts genuine %s bytes", async (type, head) => {
    // Real browsers always send a filename with an extension; Bun's parser drops the declared type without one.
    const res = await build().request("/img", {
      method: "POST",
      body: formWith("f", fileOf(`a.${type.split("/")[1]}`, type, head as number[])),
    });
    expect(res.status).toBe(200);
  });

  it("leaves types it has no signature for to the declared type", async () => {
    const res = await build().request("/img", { method: "POST", body: formWith("f", new File(["plain"], "a.txt", { type: "text/plain" })) });
    expect(res.status).toBe(200);
  });
});
