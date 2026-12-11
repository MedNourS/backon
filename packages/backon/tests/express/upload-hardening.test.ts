import { describe, expect, it } from "bun:test";
import { request as httpRequest } from "node:http";
import request from "supertest";
import { createApp, attachErrorHandler } from "../../src/express/create-app";
import { defineUpload } from "../../src/express/upload";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

describe("express defineUpload hardening", () => {
  it("gives a 400 missing_file when a required field has no file", async () => {
    const app = createApp();
    app.post("/avatar", defineUpload({ requiredFields: ["avatar"] }, async (c) => c.json({ ok: true })));
    attachErrorHandler(app);

    const res = await request(app).post("/avatar").field("note", "hello");
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("missing_file");
  });

  it("still runs the handler with no files when nothing is required", async () => {
    const app = createApp();
    app.post("/up", defineUpload({}, async (c, { files }) => c.json({ fields: Object.keys(files) })));
    attachErrorHandler(app);

    const res = await request(app).post("/up").field("note", "hello");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ fields: [] });
  });

  it("rejects HTML labelled image/png, and accepts a real PNG", async () => {
    const app = createApp();
    app.post("/img", defineUpload({ allowedMimeTypes: ["image/png"] }, async (c) => c.json({ ok: true })));
    attachErrorHandler(app);

    const fake = await request(app)
      .post("/img")
      .attach("f", Buffer.from("<script>alert(1)</script>"), { filename: "x.png", contentType: "image/png" });
    expect(fake.status).toBe(400);
    expect(fake.body.error.code).toBe("unsupported_file_type");

    const real = await request(app).post("/img").attach("f", PNG, { filename: "a.png", contentType: "image/png" });
    expect(real.status).toBe(200);
  });

  it("rejects a declared Content-Length over maxBodyBytes with a 413", async () => {
    const app = createApp();
    app.post("/up", defineUpload({ maxBodyBytes: 1024 }, async (c) => c.json({ ok: true })));
    attachErrorHandler(app);

    const res = await request(app).post("/up").attach("f", Buffer.alloc(5 * 1024), "big.bin");
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe("payload_too_large");
  });

  it("rejects a chunked multipart request whose combined files exceed maxBodyBytes", async () => {
    let handlerRan = false;
    const app = createApp();
    app.post("/up", defineUpload({ maxBodyBytes: 250 }, async (c) => ((handlerRan = true), c.json({ ok: true }))));
    attachErrorHandler(app);

    const boundary = "aggregate-size-check";
    const part = (field: string, filename: string) =>
      `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${filename}"\r\nContent-Type: text/plain\r\n\r\n${"x".repeat(70)}\r\n`;
    const body = `${part("first", "first.txt")}${part("second", "second.txt")}--${boundary}--\r\n`;
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Express test server did not bind a TCP port");

    try {
      const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const outgoing = httpRequest(
          {
            host: "127.0.0.1",
            port: address.port,
            path: "/up",
            method: "POST",
            headers: {
              "content-type": `multipart/form-data; boundary=${boundary}`,
              "transfer-encoding": "chunked",
            },
          },
          (incoming) => {
            let responseBody = "";
            incoming.setEncoding("utf8");
            incoming.on("data", (chunk: string) => (responseBody += chunk));
            incoming.on("end", () => resolve({ status: incoming.statusCode ?? 0, body: responseBody }));
          }
        );
        outgoing.once("error", reject);
        outgoing.end(body);
      });

      expect(response.status).toBe(413);
      expect(JSON.parse(response.body).error.code).toBe("payload_too_large");
      expect(handlerRan).toBe(false);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});
