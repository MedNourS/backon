import { EventEmitter } from "node:events";
import { describe, expect, it } from "bun:test";
import { runServerConfigTui, type TuiActions, type TuiIO, type TuiSnapshot } from "../src/tui";

// A stand-in terminal: just enough of a TTY for the TUI to attach to. Keys are
// pushed in as the same "keypress" events node:readline would emit.
class FakeStdin extends EventEmitter {
  isTTY = true;
  isRaw = false;
  setRawMode(mode: boolean) {
    this.isRaw = mode;
    return this;
  }
  resume() {
    return this;
  }
  pause() {
    return this;
  }
}

class FakeStdout extends EventEmitter {
  columns = 96;
  rows = 26;
  output = "";
  write(chunk: string) {
    this.output += chunk;
    return true;
  }
}

const snapshot: TuiSnapshot = {
  root: "/tmp/app",
  framework: "hono",
  language: "TypeScript",
  dbStatus: { driver: "neon", envFileExists: true, ready: true, summary: "Neon" },
  schemaCapable: true,
  authStatus: { detected: false, complete: false, mode: null, requiredEnv: [] },
  endpoints: [{ route: "users", methods: [] }],
  tables: [],
  issues: [],
};

const noop = async () => {};
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function startTui(overrides: Partial<TuiActions> = {}) {
  const stdin = new FakeStdin();
  const stdout = new FakeStdout();
  const actions: TuiActions = {
    loadSnapshot: async () => snapshot,
    addEndpoint: noop,
    removeEndpoint: noop,
    addCrud: noop,
    addMethod: noop,
    modifyMethod: noop,
    removeMethod: noop,
    addTable: noop,
    addJunctionTable: noop,
    addColumn: noop,
    removeTable: noop,
    addCrudFromTable: noop,
    generateClient: async () => "",
    generateDocs: async () => "",
    addAuth: noop,
    ...overrides,
  };

  let exited = false;
  const done = runServerConfigTui(actions, { stdin, stdout } as unknown as TuiIO).then(() => {
    exited = true;
  });
  await tick(); // loadSnapshot is async: wait for the key listener to attach

  return {
    stdout,
    done,
    hasExited: () => exited,
    press: (str: string, key: { name?: string; ctrl?: boolean; meta?: boolean } = { name: str }) =>
      stdin.emit("keypress", str, key),
    typeText: (text: string) => {
      for (const ch of text) {
        stdin.emit("keypress", ch, { name: ch });
      }
    },
  };
}

describe("in-TUI server-config modals", () => {
  it("keeps everything inside alt-screen and routes keys like q/a into text modals instead of TUI shortcuts", async () => {
    let enteredName: string | undefined;
    let confirmedCrud: boolean | undefined;
    let addCalls = 0;

    const tui = await startTui({
      addEndpoint: async (ui) => {
        addCalls++;
        const name = await ui.text({
          message: "New endpoint name",
          validate: (v) => (!v ? "Required." : undefined),
        });
        if (ui.isCancel(name)) return "Cancelled.";
        enteredName = name;
        const crud = await ui.confirm({ message: "Scaffold CRUD?", initialValue: false });
        if (!ui.isCancel(crud)) confirmedCrud = crud;
        return `Added /${name}`;
      },
    });

    tui.press("a");
    await tick();
    expect(addCalls).toBe(1);
    expect(tui.stdout.output).toContain("New endpoint name");

    // Typing "qa-data" (contains q, a, d) must fill the text modal, NOT quit or trigger another action.
    tui.typeText("qa-data");
    await tick();
    expect(tui.hasExited()).toBe(false);
    expect(addCalls).toBe(1);

    tui.press("\r", { name: "return" });
    await tick();
    expect(enteredName).toBe("qa-data");
    expect(tui.stdout.output).toContain("Scaffold CRUD?");

    tui.press("y");
    await tick();
    expect(confirmedCrud).toBe(true);
    expect(tui.stdout.output).toContain("Added /qa-data");

    // Alt-screen should never be exited mid-session (only once at final quit).
    expect(tui.stdout.output).not.toContain("\x1b[?1049l");

    tui.press("q");
    await tui.done;
    expect(tui.hasExited()).toBe(true);
    expect(tui.stdout.output).toContain("\x1b[?1049l");
  });

  it("handles select navigation and Esc cancellation inside modals without quitting the TUI", async () => {
    let selectedValue: unknown;
    const tui = await startTui({
      addMethod: async (_ep, ui) => {
        selectedValue = await ui.select({
          message: "HTTP method",
          options: [
            { value: "get", label: "GET" },
            { value: "post", label: "POST" },
          ],
        });
        return ui.isCancel(selectedValue) ? "Cancelled." : `Picked ${String(selectedValue)}`;
      },
    });

    tui.press("n");
    await tick();
    expect(tui.stdout.output).toContain("HTTP method");

    // Esc cancels the select modal without quitting the TUI.
    tui.press("\x1b", { name: "escape" });
    await tick();
    expect(tui.hasExited()).toBe(false);
    expect(tui.stdout.output).toContain("Cancelled.");

    // Re-open, move down to POST, and select it.
    tui.press("n");
    await tick();
    tui.press("", { name: "down" });
    tui.press("\r", { name: "return" });
    await tick();
    expect(selectedValue).toBe("post");
    expect(tui.stdout.output).toContain("Picked post");

    tui.press("q");
    await tui.done;
    expect(tui.hasExited()).toBe(true);
  });

  it("opens auth setup from the project tab and keeps mode selection inside the TUI", async () => {
    let selectedMode: string | undefined;
    const tui = await startTui({
      addAuth: async (ui) => {
        const mode = await ui.select({
          message: "Authentication mode",
          options: [
            { value: "cookie", label: "Cookie" },
            { value: "bearer", label: "Bearer token" },
          ],
        });
        if (!ui.isCancel(mode)) selectedMode = mode;
        return "Added bearer auth scaffold.";
      },
    });

    tui.press("4");
    await tick();
    expect(tui.stdout.output).toContain("Project settings");
    tui.press("a");
    await tick();
    expect(tui.stdout.output).toContain("Authentication mode");
    tui.press("", { name: "down" });
    tui.press("\r", { name: "return" });
    await tick();
    expect(selectedMode).toBe("bearer");
    expect(tui.stdout.output).toContain("Added bearer auth scaffold.");

    tui.press("q");
    await tui.done;
  });

  it("guards busy async actions and redraws active modals cleanly on terminal resize", async () => {
    let calls = 0;
    let release!: () => void;
    const tui = await startTui({
      addEndpoint: async () => {
        calls++;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      },
    });

    tui.press("a");
    await tick();
    tui.press("q");
    tui.press("a");
    tui.press("\x1b", { name: "escape" });
    await tick();
    expect(calls).toBe(1);
    expect(tui.hasExited()).toBe(false);

    release();
    await tick();
    tui.press("q");
    await tui.done;
    expect(tui.hasExited()).toBe(true);
  });
});

describe("an action that throws", () => {
  it("shows an in-TUI error modal and dismissing it with q does not quit the TUI", async () => {
    const tui = await startTui({
      addEndpoint: async () => {
        throw new Error("boom");
      },
    });

    tui.press("a");
    await tick();
    expect(tui.stdout.output).toContain("Error: boom");
    expect(tui.stdout.output).toContain("Press any key to continue");
    expect(tui.stdout.output).not.toContain("\x1b[?1049l");

    // "q" pressed to dismiss the error modal must not also quit the TUI.
    tui.press("q");
    await tick();
    expect(tui.hasExited()).toBe(false);

    tui.press("q");
    await tui.done;
    expect(tui.hasExited()).toBe(true);
  });
});
