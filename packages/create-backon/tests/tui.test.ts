import { describe, expect, it } from "bun:test";
import { clampSelection, nextTab, renderTuiFrame, type TuiSnapshot } from "../src/tui";

const SNAPSHOT: TuiSnapshot = {
  root: "/tmp/demo-api",
  framework: "hono",
  language: "TypeScript",
  dbStatus: { driver: "neon", envFileExists: true, ready: true, summary: "Neon (drizzle-orm/neon-http)" },
  schemaCapable: true,
  authEnabled: false,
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
    expect(projectFrame).toContain("Vercel CLI");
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
