import { describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { BACKON_VERSION_RANGE, renderPackageJson } from "../src/templates/base";

describe("the backon version scaffolded projects depend on", () => {
  it("matches the backon package in this repo, so templates and runtime ship together", async () => {
    const pkg = JSON.parse(await readFile(resolve(import.meta.dir, "..", "..", "backon", "package.json"), "utf-8")) as { version: string };
    const [major, minor] = pkg.version.split(".");
    expect(BACKON_VERSION_RANGE).toBe(`^${major}.${minor}.0`);
  });

  it("is written into every scaffolded package.json, never 'latest'", () => {
    for (const framework of ["hono", "express"] as const) {
      const json = JSON.parse(renderPackageJson("demo", framework, "typescript", "none"));
      expect(json.dependencies["@mednours/backon"]).toBe(BACKON_VERSION_RANGE);
    }
  });
});
