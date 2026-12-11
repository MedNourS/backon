import { describe, expect, it, afterEach } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateProject } from "../src/generate";
import { runDoctor } from "../src/doctor";

const cleanupDirs: string[] = [];

afterEach(async () => {
  while (cleanupDirs.length) {
    const dir = cleanupDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTmpDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "create-backon-doctor-test-"));
  cleanupDirs.push(dir);
  return dir;
}

async function makeVercelProject(): Promise<string> {
  const cwd = await makeTmpDir();
  const { root } = await generateProject(
    {
      projectName: ".",
      framework: "hono",
      language: "typescript",
      db: "none",
      routes: [],
      copyEnv: false,
      deployTarget: "vercel",
    },
    cwd
  );
  return root;
}

describe("runDoctor", () => {
  it("reports no issues for a freshly generated project", async () => {
    const cwd = await makeTmpDir();
    const { root } = await generateProject(
      {
        projectName: ".",
        framework: "hono",
        language: "typescript",
        db: "none",
        routes: ["telemetry", "users"],
        copyEnv: false,
      },
      cwd
    );

    const { issues } = await runDoctor(root);
    expect(issues).toEqual([]);
  });

  it("flags a dangling mount — index.ts mounts a route whose folder doesn't exist", async () => {
    const cwd = await makeTmpDir();
    const { root } = await generateProject(
      { projectName: ".", framework: "hono", language: "typescript", db: "none", routes: [], copyEnv: false },
      cwd
    );
    await writeFile(
      join(root, "src/endpoints/index.ts"),
      `import { Hono } from "@mednours/backon";\nimport { telemetryRoutes } from "./telemetry/telemetry.routes";\n\nexport const endpoints = new Hono();\n\nendpoints.route("/telemetry", telemetryRoutes);\n`
    );

    const { issues } = await runDoctor(root);
    expect(issues).toContainEqual(
      expect.objectContaining({ kind: "dangling-mount", route: "telemetry" })
    );
  });

  it("flags an orphaned folder — a route folder that exists but isn't mounted", async () => {
    const cwd = await makeTmpDir();
    const { root } = await generateProject(
      { projectName: ".", framework: "hono", language: "typescript", db: "none", routes: ["telemetry"], copyEnv: false },
      cwd
    );
    await mkdir(join(root, "src/endpoints/orphan"), { recursive: true });
    await writeFile(join(root, "src/endpoints/orphan/orphan.controller.ts"), "// stub\n");
    await writeFile(join(root, "src/endpoints/orphan/orphan.routes.ts"), "// stub\n");
    await writeFile(join(root, "src/endpoints/orphan/orphan.services.ts"), "// stub\n");

    const { issues } = await runDoctor(root);
    expect(issues).toContainEqual(expect.objectContaining({ kind: "orphaned-folder", route: "orphan" }));
    // The pre-existing, correctly-mounted route stays clean.
    expect(issues.some((issue) => issue.route === "telemetry")).toBe(false);
  });

  it("flags a missing file inside an otherwise-mounted route folder", async () => {
    const cwd = await makeTmpDir();
    const { root } = await generateProject(
      { projectName: ".", framework: "hono", language: "typescript", db: "none", routes: ["telemetry"], copyEnv: false },
      cwd
    );
    await unlink(join(root, "src/endpoints/telemetry/telemetry.services.ts"));

    const { issues } = await runDoctor(root);
    expect(issues).toContainEqual(
      expect.objectContaining({ kind: "missing-file", route: "telemetry" })
    );
  });

  it("reports no deployment issues for a healthy Vercel scaffold", async () => {
    const root = await makeVercelProject();

    const { issues } = await runDoctor(root);
    expect(issues).toEqual([]);
  });

  it("flags a Vercel app entry that does not default-export the app", async () => {
    const root = await makeVercelProject();
    const appPath = join(root, "src/app.ts");
    const app = await readFile(appPath, "utf-8");
    await writeFile(appPath, app.replace("export default app;", ""));

    const { issues } = await runDoctor(root);
    expect(issues).toContainEqual(
      expect.objectContaining({
        kind: "vercel-default-export",
        detail: expect.stringContaining("add `export default app;`"),
      })
    );
  });

  it("flags a Vercel app entry that calls serve()", async () => {
    const root = await makeVercelProject();
    const appPath = join(root, "src/app.ts");
    await writeFile(appPath, `${await readFile(appPath, "utf-8")}\nserve(app);\n`);

    const { issues } = await runDoctor(root);
    expect(issues).toContainEqual(
      expect.objectContaining({
        kind: "vercel-serve",
        detail: expect.stringContaining("remove that call"),
      })
    );
  });

  it("flags a missing vercel.json", async () => {
    const root = await makeVercelProject();
    await unlink(join(root, "vercel.json"));

    const { issues } = await runDoctor(root);
    expect(issues).toContainEqual(
      expect.objectContaining({
        kind: "vercel-config",
        detail: expect.stringContaining("vercel.json is missing"),
      })
    );
  });

  it("flags process.env and requireEnv variables missing from .env.example", async () => {
    const root = await makeVercelProject();
    const appPath = join(root, "src/app.ts");
    const app = await readFile(appPath, "utf-8");
    await writeFile(
      appPath,
      `${app}
const secret = process.env.DOCTOR_MISSING_SECRET;
const env = requireEnv(z.object({ DOCTOR_MISSING_URL: z.string() }));
`
    );

    const { issues } = await runDoctor(root);
    expect(issues.filter((issue) => issue.kind === "vercel-env").map((issue) => issue.detail)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("DOCTOR_MISSING_SECRET"),
        expect.stringContaining("DOCTOR_MISSING_URL"),
      ])
    );
  });

  it("flags unresolved relative and #config imports in Vercel source files", async () => {
    const root = await makeVercelProject();
    const appPath = join(root, "src/app.ts");
    const app = await readFile(appPath, "utf-8");
    await writeFile(
      appPath,
      `${app}
import { missing } from "./missing-module";
import { missingConfig } from "#config/missing-module";
`
    );

    const { issues } = await runDoctor(root);
    expect(issues.filter((issue) => issue.kind === "vercel-import").map((issue) => issue.detail)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('imports "./missing-module"'),
        expect.stringContaining('imports "#config/missing-module"'),
      ])
    );
  });

  it("refuses to run outside a backon project", async () => {
    const cwd = await makeTmpDir();
    await expect(runDoctor(cwd)).rejects.toThrow(/No package\.json found/);
  });
});
