import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { incrementVersion } from "./bump-version";

describe("release version increments", () => {
  it("increments patch, minor, and major versions", () => {
    expect(incrementVersion("0.16.0", "patch")).toBe("0.16.1");
    expect(incrementVersion("0.16.4", "minor")).toBe("0.17.0");
    expect(incrementVersion("0.16.4", "major")).toBe("1.0.0");
  });

  it("rejects versions the release helper cannot safely bump", () => {
    expect(() => incrementVersion("1.0.0-beta.1", "patch")).toThrow(/non-stable semantic version/);
  });

  it("prints release usage without starting a publish", () => {
    const result = Bun.spawnSync(["bash", join(import.meta.dir, "release.sh"), "--help"]);
    expect(result.exitCode).toBe(0);
    expect(new TextDecoder().decode(result.stdout)).toContain("Usage: bun run release");
  });

  it("rejects an unknown package before changing a version", () => {
    const result = Bun.spawnSync(["bash", join(import.meta.dir, "release.sh"), "unknown", "patch"]);
    expect(result.exitCode).toBe(2);
    expect(new TextDecoder().decode(result.stderr)).toContain("Unknown package");
  });
});
