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
  dbStatus: { driver: "neon", summary: "Neon" } as TuiSnapshot["dbStatus"],
  schemaCapable: true,
  endpoints: [{ route: "users", methods: [] }] as TuiSnapshot["endpoints"],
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
    generateClient: async () => "",
    generateDocs: async () => "",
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
    press: (str: string, key: { name?: string; ctrl?: boolean } = { name: str }) => stdin.emit("keypress", str, key),
    sendData: (text: string) => stdin.emit("data", Buffer.from(text)),
  };
}

// While a prompt is open, @clack/prompts owns the keyboard. The TUI's own key
// listener used to stay live underneath it, so every key typed into a prompt
// was also read as a TUI shortcut.
describe("keys typed while a prompt is open", () => {
  it("do not start a second action on top of the first", async () => {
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
    expect(calls).toBe(1);

    // Typing "aa" into the prompt's text field must not re-trigger "add endpoint".
    tui.press("a");
    tui.press("a");
    await tick();
    expect(calls).toBe(1);

    release();
    await tick();
    tui.press("q");
    await tui.done;
  });

  it("cannot quit the TUI: q, Esc and Ctrl+C belong to the prompt", async () => {
    let release!: () => void;
    const tui = await startTui({
      addEndpoint: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    });

    tui.press("a");
    await tick();
    tui.press("q");
    tui.press("\x1b", { name: "escape" });
    tui.press("\x03", { name: "c", ctrl: true });
    await tick();
    expect(tui.hasExited()).toBe(false);

    // Once the prompt is done, the TUI is back in charge and q quits again.
    release();
    await tick();
    tui.press("q");
    await tui.done;
    expect(tui.hasExited()).toBe(true);
  });

  it("are not drawn over by a resize", async () => {
    let release!: () => void;
    const tui = await startTui({
      addEndpoint: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    });

    tui.press("a");
    await tick();
    const before = tui.stdout.output;
    tui.stdout.emit("resize");
    expect(tui.stdout.output).toBe(before);

    release();
    await tick();
    tui.press("q");
    await tui.done;
  });
});

describe("an action that throws", () => {
  it("shows the error before asking for a key, and that key does not leak into the TUI", async () => {
    const tui = await startTui({
      addEndpoint: async () => {
        throw new Error("boom");
      },
    });

    tui.press("a");
    await tick();
    expect(tui.stdout.output).toContain("Error: boom");
    expect(tui.stdout.output).toContain("Press any key to return");

    // "q" pressed to dismiss the error must not also quit the TUI.
    tui.sendData("q");
    await tick();
    expect(tui.hasExited()).toBe(false);

    tui.press("q");
    await tui.done;
    expect(tui.hasExited()).toBe(true);
  });
});
