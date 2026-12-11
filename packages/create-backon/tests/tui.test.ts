import { describe, expect, it } from "bun:test";
import { clampSelection, nextTab, renderTuiFrame, type TuiSnapshot } from "../src/tui";

const SNAPSHOT: TuiSnapshot = {
  root: "/tmp/demo-api",
  framework: "hono",
  language: "TypeScript",
  dbStatus: { driver: "neon", envFileExists: true, ready: true, summary: "Neon (drizzle-orm/neon-http)" },
  schemaCapable: true,
  authStatus: { detected: false, complete: false, mode: null, requiredEnv: [] },
  endpoints: [
    {
      route: "users",
      methods: [
        { verb: "get", path: "/", name: "list" },
        { verb: "post", path: "/", name: "create" },
      ],
    },
  ],
  tables: [
    { identifier: "users", sqlName: "users", columns: [{ key: "id", type: "serial" }] },
    {
      identifier: "usersRoles",
      sqlName: "users_roles",
      isJunction: true,
      columns: [
        { key: "userId", type: "integer", references: "users" },
        { key: "roleId", type: "integer", references: "roles" },
      ],
    },
  ],
  issues: [],
};

describe("server-config TUI", () => {
  it("renders endpoints, junction table badges, and doctor tabs cleanly", () => {
    const epFrame = renderTuiFrame(SNAPSHOT, { tab: "endpoints", selectedIndex: 0 }, 100, 24);
    expect(epFrame).toContain("backon server-config");
    expect(epFrame).toContain("/users");
    expect(epFrame).toContain("list()");

    const tblFrame = renderTuiFrame(SNAPSHOT, { tab: "tables", selectedIndex: 1 }, 100, 24);
    expect(tblFrame).toContain("usersRoles");
    expect(tblFrame).toContain("[M:N]");
    expect(tblFrame).toContain("[junction table]");
    expect(tblFrame).toContain("users.id");

    const docFrame = renderTuiFrame(SNAPSHOT, { tab: "doctor", selectedIndex: 0 }, 100, 24);
    expect(docFrame).toContain("All endpoint & schema checks passed");

    const projectFrame = renderTuiFrame(SNAPSHOT, { tab: "project", selectedIndex: 0 }, 100, 24);
    expect(projectFrame).toContain("Auth: not configured");
    expect(projectFrame).toContain("preview and add cookie or bearer auth");
    expect(projectFrame).toContain("Vercel CLI");
  });

  it("shows auth readiness, required secrets, migration steps, and incomplete checks", () => {
    const snapshot: TuiSnapshot = {
      ...SNAPSHOT,
      authStatus: { detected: true, complete: false, mode: "cookie", requiredEnv: ["JWT_SECRET", "COOKIE_SECRET"] },
      issues: [
        {
          kind: "auth-env",
          route: "auth",
          detail: "COOKIE_SECRET is unset or still a scaffold placeholder in .env.",
        },
      ],
    };

    const frame = renderTuiFrame(snapshot, { tab: "project", selectedIndex: 0 }, 120, 26);
    expect(frame).toContain("Auth: needs attention (cookie)");
    expect(frame).toContain("JWT_SECRET, COOKIE_SECRET");
    expect(frame).toContain("bun run db:generate && bun run db:migrate");
    expect(frame).toContain("COOKIE_SECRET is unset");
  });

  it("explains when auth cannot be scaffolded for the current database", () => {
    const snapshot: TuiSnapshot = {
      ...SNAPSHOT,
      schemaCapable: false,
      dbStatus: { driver: "sqlite", envFileExists: true, ready: true, summary: "SQLite" },
    };
    const frame = renderTuiFrame(snapshot, { tab: "project", selectedIndex: 0 }, 100, 24);

    expect(frame).toContain("Auth scaffolding requires Neon or Postgres.");
    expect(frame).toContain("Current database: sqlite.");
  });

  it("clamps selection and cycles tabs cleanly", () => {
    expect(clampSelection(SNAPSHOT, { tab: "endpoints", selectedIndex: 99 }).selectedIndex).toBe(0);
    expect(clampSelection(SNAPSHOT, { tab: "tables", selectedIndex: -3 }).selectedIndex).toBe(0);
    expect(nextTab("endpoints", 1)).toBe("tables");
    expect(nextTab("tables", 1)).toBe("doctor");
    expect(nextTab("doctor", 1)).toBe("project");
    expect(nextTab("project", 1)).toBe("endpoints");
    expect(nextTab("endpoints", -1)).toBe("project");
  });
});
