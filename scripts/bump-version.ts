import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type VersionIncrement = "patch" | "minor" | "major";

export function incrementVersion(version: string, increment: VersionIncrement): string {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  if (!match) throw new Error(`Cannot bump non-stable semantic version "${version}".`);

  let major = Number(match[1]);
  let minor = Number(match[2]);
  let patch = Number(match[3]);
  if (increment === "major") {
    major++;
    minor = 0;
    patch = 0;
  } else if (increment === "minor") {
    minor++;
    patch = 0;
  } else {
    patch++;
  }
  return `${major}.${minor}.${patch}`;
}

if (import.meta.main) {
  const [packageName, increment] = Bun.argv.slice(2);
  if (!["backon", "create-backon"].includes(packageName ?? "") || !["patch", "minor", "major"].includes(increment ?? "")) {
    console.error("Usage: bun scripts/bump-version.ts <backon|create-backon> <patch|minor|major>");
    process.exit(1);
  }

  const root = join(import.meta.dir, "..");
  const packagePath = join(root, "packages", packageName!, "package.json");
  const manifest = JSON.parse(await readFile(packagePath, "utf-8")) as { version: string };
  const previous = manifest.version;
  manifest.version = incrementVersion(previous, increment as VersionIncrement);
  await writeFile(packagePath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`${packageName}: ${previous} -> ${manifest.version}`);
}
