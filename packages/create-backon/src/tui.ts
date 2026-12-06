import { emitKeypressEvents, type Key } from "node:readline";
import type { EndpointSummary } from "./route-methods";
import type { ParsedTable } from "./schema-edit";
import type { DoctorIssue } from "./doctor";
import type { DbStatus } from "./db-status";

export type TuiTab = "endpoints" | "tables" | "doctor";

export interface TuiSnapshot {
  root: string;
  framework: string;
  language: string;
  dbStatus: DbStatus;
  schemaCapable: boolean;
  endpoints: EndpointSummary[];
  tables: ParsedTable[];
  issues: DoctorIssue[];
}

export interface TuiState {
  tab: TuiTab;
  selectedIndex: number;
  statusMessage?: string;
}

export interface TuiActions {
  loadSnapshot: () => Promise<TuiSnapshot>;
  addEndpoint: () => Promise<void>;
  removeEndpoint: (endpoint: EndpointSummary | undefined) => Promise<void>;
  addCrud: (endpoint: EndpointSummary | undefined) => Promise<void>;
  addMethod: (endpoint: EndpointSummary | undefined) => Promise<void>;
  modifyMethod: (endpoint: EndpointSummary | undefined) => Promise<void>;
  removeMethod: (endpoint: EndpointSummary | undefined) => Promise<void>;
  addTable: (tables: ParsedTable[]) => Promise<void>;
  addJunctionTable: (tables: ParsedTable[]) => Promise<void>;
  addColumn: (table: ParsedTable | undefined, tables: ParsedTable[]) => Promise<void>;
  removeTable: (table: ParsedTable | undefined, tables: ParsedTable[]) => Promise<void>;
  generateClient: () => Promise<string>;
  generateDocs: () => Promise<string>;
}

const ANSI_RESET = "\x1b[0m";
const ANSI_BOLD = "\x1b[1m";
const ANSI_DIM = "\x1b[2m";
const ANSI_CYAN = "\x1b[36m";
const ANSI_GREEN = "\x1b[32m";
const ANSI_YELLOW = "\x1b[33m";
const ANSI_RED = "\x1b[31m";
const ANSI_INVERSE = "\x1b[7m";
const ANSI_REGEX = /\x1b\[[0-9;]*m/g;

function visibleLength(text: string): number {
  return text.replace(ANSI_REGEX, "").length;
}

function padOrTruncate(text: string, width: number): string {
  const len = visibleLength(text);
  if (len === width) return text;
  if (len < width) return text + " ".repeat(width - len);
  const plain = text.replace(ANSI_REGEX, "");
  return width <= 1 ? plain.slice(0, width) : plain.slice(0, width - 1) + "…";
}

function verbBadge(verb: string): string {
  const upper = verb.toUpperCase().padEnd(6);
  if (verb === "get") return `${ANSI_GREEN}${upper}${ANSI_RESET}`;
  if (verb === "post") return `${ANSI_CYAN}${upper}${ANSI_RESET}`;
  if (verb === "put" || verb === "patch") return `${ANSI_YELLOW}${upper}${ANSI_RESET}`;
  if (verb === "delete") return `${ANSI_RED}${upper}${ANSI_RESET}`;
  return upper;
}

export function itemCountForTab(snapshot: TuiSnapshot, tab: TuiTab): number {
  if (tab === "endpoints") return snapshot.endpoints.length;
  if (tab === "tables") return snapshot.tables.length;
  return Math.max(1, snapshot.issues.length);
}

export function clampSelection(snapshot: TuiSnapshot, state: TuiState): TuiState {
  const count = itemCountForTab(snapshot, state.tab);
  const maxIndex = Math.max(0, count - 1);
  const selectedIndex = Math.min(Math.max(0, state.selectedIndex), maxIndex);
  return selectedIndex === state.selectedIndex ? state : { ...state, selectedIndex };
}

const TABS: TuiTab[] = ["endpoints", "tables", "doctor"];

export function nextTab(current: TuiTab, delta: 1 | -1): TuiTab {
  const idx = TABS.indexOf(current);
  return TABS[(idx + delta + TABS.length) % TABS.length]!;
}

/** Pure renderer producing a complete terminal frame for testing and live drawing. */
export function renderTuiFrame(snapshot: TuiSnapshot, rawState: TuiState, width = 96, height = 26): string {
  const state = clampSelection(snapshot, rawState);
  const cols = Math.max(60, width);
  const rows = Math.max(16, height);
  const leftWidth = Math.max(24, Math.min(36, Math.floor(cols * 0.36)));
  const rightWidth = cols - leftWidth - 3;

  const tabPill = (tab: TuiTab, label: string) =>
    state.tab === tab ? `${ANSI_INVERSE}${ANSI_BOLD} ${label} ${ANSI_RESET}` : `${ANSI_DIM} ${label} ${ANSI_RESET}`;

  const header =
    `${ANSI_BOLD}${ANSI_CYAN}backon server-config${ANSI_RESET}  ${ANSI_DIM}${snapshot.framework} · ${snapshot.dbStatus.driver} · ${snapshot.root}${ANSI_RESET}`;
  const tabBar = [
    tabPill("endpoints", `1 Endpoints (${snapshot.endpoints.length})`),
    tabPill("tables", `2 Tables (${snapshot.tables.length})`),
    tabPill("doctor", `3 Doctor (${snapshot.issues.length})`),
  ].join("  ");
  const rule = `${ANSI_DIM}${"─".repeat(cols)}${ANSI_RESET}`;

  const leftLines: string[] = [];
  const rightLines: string[] = [];

  if (state.tab === "endpoints") {
    if (snapshot.endpoints.length === 0) {
      leftLines.push(`${ANSI_DIM}(no endpoints yet)${ANSI_RESET}`);
      rightLines.push(`${ANSI_BOLD}No endpoints mounted${ANSI_RESET}`, "", "Press [a] to add your first endpoint.");
    } else {
      snapshot.endpoints.forEach((ep, i) => {
        const selected = i === state.selectedIndex;
        const prefix = selected ? `${ANSI_CYAN}▸${ANSI_RESET} ` : "  ";
        const label = `${prefix}/${ep.route} ${ANSI_DIM}(${ep.methods.length})${ANSI_RESET}`;
        leftLines.push(selected ? `${ANSI_BOLD}${label}${ANSI_RESET}` : label);
      });
      const active = snapshot.endpoints[state.selectedIndex];
      if (active) {
        rightLines.push(`${ANSI_BOLD}Endpoint: /${active.route}${ANSI_RESET}`, "");
        if (active.methods.length === 0) {
          rightLines.push(`${ANSI_DIM}No methods yet. Press [n] to add one or [c] for CRUD.${ANSI_RESET}`);
        } else {
          for (const m of active.methods) {
            rightLines.push(`${verbBadge(m.verb)} ${m.path.padEnd(18)} ${ANSI_DIM}→ ${m.name}()${ANSI_RESET}`);
          }
        }
      }
    }
  } else if (state.tab === "tables") {
    if (!snapshot.schemaCapable) {
      leftLines.push(`${ANSI_DIM}(schema disabled)${ANSI_RESET}`);
      rightLines.push(
        `${ANSI_YELLOW}Schema editor requires Neon or Postgres${ANSI_RESET}`,
        "",
        `Current db driver: ${snapshot.dbStatus.driver}`
      );
    } else if (snapshot.tables.length === 0) {
      leftLines.push(`${ANSI_DIM}(no tables yet)${ANSI_RESET}`);
      rightLines.push(
        `${ANSI_BOLD}No tables in schema${ANSI_RESET}`,
        "",
        "Press [a] to create a table, or [m] for a junction table once 2+ tables exist."
      );
    } else {
      snapshot.tables.forEach((tbl, i) => {
        const selected = i === state.selectedIndex;
        const prefix = selected ? `${ANSI_CYAN}▸${ANSI_RESET} ` : "  ";
        const tag = tbl.isJunction ? " [M:N]" : ` (${tbl.columns.length})`;
        const label = `${prefix}${tbl.identifier}${ANSI_DIM}${tag}${ANSI_RESET}`;
        leftLines.push(selected ? `${ANSI_BOLD}${label}${ANSI_RESET}` : label);
      });
      const active = snapshot.tables[state.selectedIndex];
      if (active) {
        const kind = active.isJunction ? ` ${ANSI_CYAN}[junction table]${ANSI_RESET}` : "";
        rightLines.push(`${ANSI_BOLD}${active.identifier}${ANSI_RESET} ${ANSI_DIM}(${active.sqlName})${ANSI_RESET}${kind}`, "");
        for (const c of active.columns) {
          const typeText = c.type ? ` : ${c.type}` : "";
          const refText = c.references ? ` ${ANSI_CYAN}→ ${c.references}.id${ANSI_RESET}` : "";
          rightLines.push(`  • ${c.key}${ANSI_DIM}${typeText}${ANSI_RESET}${refText}`);
        }
      }
    }
  } else {
    if (snapshot.issues.length === 0) {
      leftLines.push(`${ANSI_GREEN}✓ Healthy${ANSI_RESET}`);
      rightLines.push(
        `${ANSI_GREEN}${ANSI_BOLD}All endpoint & schema checks passed${ANSI_RESET}`,
        "",
        `Database: ${snapshot.dbStatus.summary}`,
        "",
        "Quick tools:",
        "  [g] Run bun run generate-client",
        "  [o] Run bun run docs (OpenAPI + Scalar)"
      );
    } else {
      snapshot.issues.forEach((issue, i) => {
        const selected = i === state.selectedIndex;
        const prefix = selected ? `${ANSI_YELLOW}▸${ANSI_RESET} ` : "  ";
        leftLines.push(`${prefix}${ANSI_YELLOW}!${ANSI_RESET} ${issue.detail}`);
      });
      const active = snapshot.issues[state.selectedIndex];
      if (active) {
        rightLines.push(`${ANSI_YELLOW}${ANSI_BOLD}Doctor Issue${ANSI_RESET}`, "", active.detail);
      }
    }
  }

  const bodyRows = Math.max(6, rows - 6);
  const body: string[] = [];
  for (let r = 0; r < bodyRows; r++) {
    const l = padOrTruncate(leftLines[r] ?? "", leftWidth);
    const rt = padOrTruncate(rightLines[r] ?? "", rightWidth);
    body.push(`${l} ${ANSI_DIM}│${ANSI_RESET} ${rt}`);
  }

  const shortcuts =
    state.tab === "endpoints"
      ? "[a] Add endpoint  [c] Add CRUD  [n] Add method  [m] Modify  [x] Rm method  [d] Rm endpoint"
      : state.tab === "tables"
        ? "[a] Add table  [m] Junction (M:N)  [c] Add column  [d] Remove table"
        : "[g] Generate client  [o] Generate docs  [r] Re-run doctor";

  const statusLine = state.statusMessage ? `${ANSI_CYAN}${state.statusMessage}${ANSI_RESET}` : `${ANSI_DIM}↑/↓ Move  Tab/1-3 Switch  r Refresh  q Quit${ANSI_RESET}`;
  const footer = `${ANSI_DIM}${shortcuts}${ANSI_RESET}\n${statusLine}`;

  return [padOrTruncate(header, cols), padOrTruncate(tabBar, cols), rule, ...body, rule, footer].join("\n");
}

/** The two streams the TUI reads from and draws to. Injectable so key handling can be tested without a real terminal. */
export interface TuiIO {
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WriteStream;
}

function enterAltScreen(out: NodeJS.WriteStream): void {
  out.write("\x1b[?1049h\x1b[?25l");
}

function exitAltScreen(out: NodeJS.WriteStream): void {
  out.write("\x1b[?25h\x1b[?1049l");
}

async function waitForAnyKey({ stdin, stdout }: TuiIO): Promise<void> {
  stdout.write(`\n${ANSI_DIM}Press any key to return to server-config...${ANSI_RESET}`);
  await new Promise<void>((resolve) => {
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    const onData = () => {
      stdin.removeListener("data", onData);
      if (!wasRaw) stdin.setRawMode(false);
      resolve();
    };
    stdin.once("data", onData);
  });
}

/** Runs an interactive full-screen keyboard TUI around server-config actions. */
export async function runServerConfigTui(
  actions: TuiActions,
  io: TuiIO = { stdin: process.stdin, stdout: process.stdout }
): Promise<void> {
  const { stdin, stdout } = io;
  let snapshot = await actions.loadSnapshot();
  let state: TuiState = { tab: "endpoints", selectedIndex: 0 };

  emitKeypressEvents(stdin);
  enterAltScreen(stdout);

  const draw = () => {
    const width = stdout.columns || 96;
    const height = stdout.rows || 26;
    stdout.write("\x1b[H\x1b[2J" + renderTuiFrame(snapshot, state, width, height));
  };

  // While an action runs, @clack/prompts owns the keyboard. This TUI's own
  // keypress listener stays attached the whole time (every listener gets
  // every keystroke), so without this flag each key typed into a prompt was
  // also read as a TUI shortcut: "q" or Esc quit the TUI mid-prompt, "a"
  // opened a second prompt on top of the first, and arrows moved the
  // selection behind it.
  let busy = false;

  const runInteractive = async (fn: () => Promise<string | void>) => {
    busy = true;
    stdin.setRawMode(false);
    exitAltScreen(stdout);
    try {
      const msg = await fn();
      snapshot = await actions.loadSnapshot();
      state = clampSelection(snapshot, { ...state, statusMessage: msg || undefined });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // Printed here, on the normal screen: the status line only exists
      // inside the alt screen, so without this the user is asked to press a
      // key to continue without ever seeing what went wrong.
      stdout.write(`\n${ANSI_RED}Error: ${message}${ANSI_RESET}\n`);
      state = { ...state, statusMessage: `Error: ${message}` };
      await waitForAnyKey(io);
    } finally {
      enterAltScreen(stdout);
      stdin.setRawMode(true);
      stdin.resume();
      draw();
      busy = false;
    }
  };

  try {
    stdin.setRawMode(true);
    stdin.resume();
    draw();

    await new Promise<void>((resolve) => {
      // A resize mid-prompt must not paint the TUI frame over the prompt.
      const onResize = () => {
        if (!busy) draw();
      };
      const cleanup = () => {
        stdin.removeListener("keypress", onKeypress);
        stdout.removeListener("resize", onResize);
      };

      const onKeypress = async (str: string, key: Key) => {
        if (busy) return;
        if ((key.ctrl && key.name === "c") || key.name === "escape" || str === "q") {
          cleanup();
          resolve();
          return;
        }

        if (str === "1") state = clampSelection(snapshot, { tab: "endpoints", selectedIndex: 0 });
        else if (str === "2") state = clampSelection(snapshot, { tab: "tables", selectedIndex: 0 });
        else if (str === "3") state = clampSelection(snapshot, { tab: "doctor", selectedIndex: 0 });
        else if (key.name === "tab" || key.name === "right") {
          state = clampSelection(snapshot, { tab: nextTab(state.tab, 1), selectedIndex: 0 });
        } else if (key.name === "left") {
          state = clampSelection(snapshot, { tab: nextTab(state.tab, -1), selectedIndex: 0 });
        } else if (key.name === "up" || str === "k") {
          state = clampSelection(snapshot, { ...state, selectedIndex: state.selectedIndex - 1 });
        } else if (key.name === "down" || str === "j") {
          state = clampSelection(snapshot, { ...state, selectedIndex: state.selectedIndex + 1 });
        } else if (str === "r") {
          snapshot = await actions.loadSnapshot();
          state = clampSelection(snapshot, { ...state, statusMessage: "Refreshed." });
        } else if (state.tab === "endpoints") {
          const current = snapshot.endpoints[state.selectedIndex];
          if (str === "a") await runInteractive(() => actions.addEndpoint());
          else if (str === "d") await runInteractive(() => actions.removeEndpoint(current));
          else if (str === "c") await runInteractive(() => actions.addCrud(current));
          else if (str === "n") await runInteractive(() => actions.addMethod(current));
          else if (str === "m") await runInteractive(() => actions.modifyMethod(current));
          else if (str === "x") await runInteractive(() => actions.removeMethod(current));
        } else if (state.tab === "tables") {
          const current = snapshot.tables[state.selectedIndex];
          if (str === "a") await runInteractive(() => actions.addTable(snapshot.tables));
          else if (str === "m") await runInteractive(() => actions.addJunctionTable(snapshot.tables));
          else if (str === "c") await runInteractive(() => actions.addColumn(current, snapshot.tables));
          else if (str === "d") await runInteractive(() => actions.removeTable(current, snapshot.tables));
        } else if (state.tab === "doctor") {
          if (str === "g") await runInteractive(() => actions.generateClient());
          else if (str === "o") await runInteractive(() => actions.generateDocs());
        }

        draw();
      };

      stdin.on("keypress", onKeypress);
      stdout.on("resize", onResize);
    });
  } finally {
    if (stdin.isTTY) stdin.setRawMode(false);
    stdin.pause();
    exitAltScreen(stdout);
  }
}
