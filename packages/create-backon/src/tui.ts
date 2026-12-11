import { emitKeypressEvents, type Key } from "node:readline";
import type { EndpointSummary } from "./route-methods";
import type { ParsedTable } from "./schema-edit";
import type { AuthScaffoldStatus, DoctorIssue } from "./doctor";
import type { DbStatus } from "./db-status";

export type TuiTab = "endpoints" | "tables" | "doctor" | "project";

export interface TuiSnapshot {
  root: string;
  framework: string;
  language: string;
  dbStatus: DbStatus;
  schemaCapable: boolean;
  authStatus: AuthScaffoldStatus;
  endpoints: EndpointSummary[];
  tables: ParsedTable[];
  issues: DoctorIssue[];
}

export interface TuiState {
  tab: TuiTab;
  selectedIndex: number;
  statusMessage?: string;
}

export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
  hint?: string;
}

export const TUI_CANCEL: unique symbol = Symbol("tui-cancel");

/** Prompt interface implemented by both the in-TUI modal engine and the non-TTY @clack/prompts fallback. */
export interface TuiPromptUI {
  text(opts: {
    message: string;
    placeholder?: string;
    initialValue?: string;
    validate?: (value: string) => string | undefined;
  }): Promise<string | symbol>;
  select<T extends string>(opts: {
    message: string;
    options: SelectOption<T>[];
    initialValue?: T;
    preview?: string;
  }): Promise<T | symbol>;
  confirm(opts: { message: string; initialValue?: boolean }): Promise<boolean | symbol>;
  isCancel(value: unknown): value is symbol;
}

export type TuiModalState =
  | {
      kind: "text";
      message: string;
      placeholder?: string;
      value: string;
      cursor: number;
      error?: string;
    }
  | {
      kind: "select";
      message: string;
      options: SelectOption<string>[];
      selectedIndex: number;
      preview?: string;
    }
  | {
      kind: "confirm";
      message: string;
      value: boolean;
    }
  | {
      kind: "error";
      message: string;
    };

export interface TuiActions {
  loadSnapshot: () => Promise<TuiSnapshot>;
  addEndpoint: (ui: TuiPromptUI) => Promise<string | void>;
  removeEndpoint: (endpoint: EndpointSummary | undefined, ui: TuiPromptUI) => Promise<string | void>;
  addCrud: (endpoint: EndpointSummary | undefined, ui: TuiPromptUI) => Promise<string | void>;
  addMethod: (endpoint: EndpointSummary | undefined, ui: TuiPromptUI) => Promise<string | void>;
  modifyMethod: (endpoint: EndpointSummary | undefined, ui: TuiPromptUI) => Promise<string | void>;
  removeMethod: (endpoint: EndpointSummary | undefined, ui: TuiPromptUI) => Promise<string | void>;
  addTable: (tables: ParsedTable[], ui: TuiPromptUI) => Promise<string | void>;
  addJunctionTable: (tables: ParsedTable[], ui: TuiPromptUI) => Promise<string | void>;
  addColumn: (table: ParsedTable | undefined, tables: ParsedTable[], ui: TuiPromptUI) => Promise<string | void>;
  removeTable: (table: ParsedTable | undefined, tables: ParsedTable[], ui: TuiPromptUI) => Promise<string | void>;
  addCrudFromTable: (table: ParsedTable | undefined, tables: ParsedTable[], ui: TuiPromptUI) => Promise<string | void>;
  generateClient: () => Promise<string>;
  generateDocs: () => Promise<string>;
  addAuth: (ui: TuiPromptUI) => Promise<string | void>;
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

function wrapText(text: string, width: number): string[] {
  if (width <= 4) return [text.slice(0, Math.max(1, width))];
  const out: string[] = [];
  for (const rawLine of text.split("\n")) {
    let remaining = rawLine.trim();
    if (!remaining) {
      out.push("");
      continue;
    }
    while (remaining.length > width) {
      let splitAt = remaining.lastIndexOf(" ", width);
      if (splitAt <= 0) splitAt = width;
      out.push(remaining.slice(0, splitAt));
      remaining = remaining.slice(splitAt).trimStart();
    }
    if (remaining) out.push(remaining);
  }
  return out.length > 0 ? out : [""];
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
  if (tab === "doctor") return Math.max(1, snapshot.issues.length);
  return 1;
}

export function clampSelection(snapshot: TuiSnapshot, state: TuiState): TuiState {
  const count = itemCountForTab(snapshot, state.tab);
  const maxIndex = Math.max(0, count - 1);
  const selectedIndex = Math.min(Math.max(0, state.selectedIndex), maxIndex);
  return selectedIndex === state.selectedIndex ? state : { ...state, selectedIndex };
}

const TABS: TuiTab[] = ["endpoints", "tables", "doctor", "project"];

export function nextTab(current: TuiTab, delta: 1 | -1): TuiTab {
  const idx = TABS.indexOf(current);
  return TABS[(idx + delta + TABS.length) % TABS.length]!;
}

function renderModalBox(modal: TuiModalState, maxWidth: number, maxHeight: number): string[] {
  const boxWidth = Math.max(40, Math.min(76, maxWidth));
  const innerWidth = boxWidth - 4;
  const borderColor = modal.kind === "error" ? ANSI_RED : ANSI_CYAN;
  const titleLabel = modal.kind === "error" ? " Error " : " server-config ";
  const topDashes = Math.max(0, boxWidth - 2 - titleLabel.length - 1);
  const topBorder = `${borderColor}┌─${ANSI_BOLD}${titleLabel}${ANSI_RESET}${borderColor}${"─".repeat(topDashes)}┐${ANSI_RESET}`;
  const bottomBorder = `${borderColor}└${"─".repeat(boxWidth - 2)}┘${ANSI_RESET}`;

  const boxRow = (content: string) =>
    `${borderColor}│${ANSI_RESET} ${padOrTruncate(content, innerWidth)} ${borderColor}│${ANSI_RESET}`;

  const contentLines: string[] = [];

  if (modal.kind === "text") {
    for (const line of wrapText(modal.message, innerWidth)) {
      contentLines.push(`${ANSI_BOLD}${line}${ANSI_RESET}`);
    }
    contentLines.push("");
    const shown = modal.value
      ? modal.value.slice(0, modal.cursor) + "█" + modal.value.slice(modal.cursor)
      : `█${ANSI_DIM}${modal.placeholder ?? ""}${ANSI_RESET}`;
    contentLines.push(`${ANSI_CYAN}>${ANSI_RESET} ${shown}`);
    if (modal.error) {
      contentLines.push("");
      for (const errLine of wrapText(modal.error, innerWidth)) {
        contentLines.push(`${ANSI_RED}${errLine}${ANSI_RESET}`);
      }
    }
    contentLines.push("");
    contentLines.push(`${ANSI_DIM}Enter Submit  ·  Esc Cancel${ANSI_RESET}`);
  } else if (modal.kind === "select") {
    for (const line of wrapText(modal.message, innerWidth)) {
      contentLines.push(`${ANSI_BOLD}${line}${ANSI_RESET}`);
    }
    if (modal.preview) {
      contentLines.push("");
      const previewLines = modal.preview.split("\n");
      const maxPreview = Math.max(3, Math.min(7, Math.floor(maxHeight * 0.35)));
      const shownPreview = previewLines.slice(0, maxPreview);
      for (const pLine of shownPreview) {
        contentLines.push(`${ANSI_GREEN}${pLine}${ANSI_RESET}`);
      }
      if (previewLines.length > maxPreview) {
        contentLines.push(`${ANSI_DIM}... (${previewLines.length - maxPreview} more lines)${ANSI_RESET}`);
      }
    }
    contentLines.push("");
    const maxVisible = Math.max(4, maxHeight - contentLines.length - 5);
    const total = modal.options.length;
    const start = Math.max(0, Math.min(modal.selectedIndex - Math.floor(maxVisible / 2), total - maxVisible));
    const end = Math.min(total, start + maxVisible);
    if (start > 0) contentLines.push(`${ANSI_DIM}  ↑ (${start} more)${ANSI_RESET}`);
    for (let i = start; i < end; i++) {
      const opt = modal.options[i]!;
      const active = i === modal.selectedIndex;
      const prefix = active ? `${ANSI_CYAN}▸${ANSI_RESET} ` : "  ";
      const hint = opt.hint ? ` ${ANSI_DIM}(${opt.hint})${ANSI_RESET}` : "";
      const text = `${prefix}${active ? ANSI_BOLD : ""}${opt.label}${ANSI_RESET}${hint}`;
      contentLines.push(text);
    }
    if (end < total) contentLines.push(`${ANSI_DIM}  ↓ (${total - end} more)${ANSI_RESET}`);
    contentLines.push("");
    contentLines.push(`${ANSI_DIM}↑/↓ Move  ·  Enter Select  ·  Esc Cancel${ANSI_RESET}`);
  } else if (modal.kind === "confirm") {
    for (const line of wrapText(modal.message, innerWidth)) {
      contentLines.push(`${ANSI_BOLD}${line}${ANSI_RESET}`);
    }
    contentLines.push("");
    const yesBtn = modal.value ? `${ANSI_INVERSE}${ANSI_BOLD} Yes ${ANSI_RESET}` : `${ANSI_DIM} Yes ${ANSI_RESET}`;
    const noBtn = !modal.value ? `${ANSI_INVERSE}${ANSI_BOLD} No ${ANSI_RESET}` : `${ANSI_DIM} No ${ANSI_RESET}`;
    contentLines.push(`${yesBtn}   ${noBtn}`);
    contentLines.push("");
    contentLines.push(`${ANSI_DIM}←/→/Tab Toggle  ·  y/n  ·  Enter Confirm  ·  Esc Cancel${ANSI_RESET}`);
  } else {
    for (const line of wrapText(modal.message, innerWidth)) {
      contentLines.push(`${ANSI_RED}${line}${ANSI_RESET}`);
    }
    contentLines.push("");
    contentLines.push(`${ANSI_DIM}Press any key to continue...${ANSI_RESET}`);
  }

  return [topBorder, ...contentLines.map(boxRow), bottomBorder];
}

function overlayModal(frameLines: string[], modal: TuiModalState, cols: number, rows: number): string[] {
  const boxLines = renderModalBox(modal, cols - 4, rows - 4);
  const boxWidth = visibleLength(boxLines[0]!);
  const startRow = Math.max(2, Math.floor((rows - boxLines.length) / 2));
  const leftPad = Math.max(0, Math.floor((cols - boxWidth) / 2));
  const result = frameLines.slice();
  for (let i = 0; i < boxLines.length; i++) {
    const targetRow = startRow + i;
    if (targetRow >= 0 && targetRow < result.length) {
      result[targetRow] = `${" ".repeat(leftPad)}${boxLines[i]}`;
    }
  }
  return result;
}

/** Pure renderer producing a complete terminal frame (plus optional in-TUI modal overlay). */
export function renderTuiFrame(
  snapshot: TuiSnapshot,
  rawState: TuiState,
  width = 96,
  height = 26,
  modal?: TuiModalState | null
): string {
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
    tabPill("project", "4 Project"),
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
  } else if (state.tab === "doctor") {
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
  } else {
    const authIssues = snapshot.issues.filter((issue) => issue.kind.startsWith("auth-"));
    leftLines.push(`${ANSI_CYAN}Project settings${ANSI_RESET}`);
    rightLines.push(
      `${ANSI_BOLD}Project${ANSI_RESET}`,
      "",
      `Framework: ${snapshot.framework}`,
      `Language: ${snapshot.language}`,
      `Database: ${snapshot.dbStatus.summary}`,
      `Auth: ${
        !snapshot.authStatus.detected
          ? "not configured"
          : snapshot.authStatus.complete
            ? `ready (${snapshot.authStatus.mode})`
            : `needs attention (${snapshot.authStatus.mode})`
      }`
    );
    if (!snapshot.schemaCapable && !snapshot.authStatus.detected) {
      rightLines.push("", "Auth scaffolding requires Neon or Postgres.", `Current database: ${snapshot.dbStatus.driver}.`);
    } else if (!snapshot.authStatus.detected) {
      rightLines.push(
        "",
        "Press [a] to preview and add cookie or bearer auth.",
        "This creates /auth routes and a users table.",
        "Afterward run db:generate, then db:migrate."
      );
    } else {
      rightLines.push(
        `Required env: ${snapshot.authStatus.requiredEnv.join(", ") || "check the generated scaffold"}`,
        "Set secrets in .env or your deployment environment."
      );
      if (snapshot.schemaCapable) {
        rightLines.push("Database: bun run db:generate && bun run db:migrate");
      } else {
        rightLines.push(`Current database (${snapshot.dbStatus.driver}) does not support schema migration commands.`);
      }
      rightLines.push(
        snapshot.authStatus.mode === "cookie"
          ? "Fronton: create-fronton --auth uses this cookie flow."
          : "Fronton --auth expects cookies; choose cookie mode to pair them."
      );
      for (const issue of authIssues.slice(0, 3)) rightLines.push(`! ${issue.detail}`);
      if (authIssues.length > 3) rightLines.push(`...and ${authIssues.length - 3} more auth issue(s); see Doctor.`);
    }
    rightLines.push("", "Link Vercel and deploy with the Vercel CLI.");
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
      ? "[a] Add  [t] From table  [c] CRUD  [n] Method  [m] Modify  [x] Rm method  [d] Rm"
      : state.tab === "tables"
        ? "[a] Add table  [m] Junction (M:N)  [c] Add column  [g] CRUD route  [d] Rm table"
        : state.tab === "doctor"
          ? "[g] Generate client  [o] Generate docs  [r] Re-run doctor"
          : !snapshot.schemaCapable && !snapshot.authStatus.detected
            ? "Auth scaffold requires Neon or Postgres"
            : !snapshot.authStatus.detected
              ? "[a] Add auth scaffold"
              : "Auth details above  ·  Doctor checks scaffold completeness";

  const statusLine = state.statusMessage
    ? `${ANSI_CYAN}${state.statusMessage}${ANSI_RESET}`
    : `${ANSI_DIM}↑/↓ Move  Tab/1-4 Switch  r Refresh  q Quit${ANSI_RESET}`;

  const frameLines = [
    padOrTruncate(header, cols),
    padOrTruncate(tabBar, cols),
    rule,
    ...body,
    rule,
    padOrTruncate(`${ANSI_DIM}${shortcuts}${ANSI_RESET}`, cols),
    padOrTruncate(statusLine, cols),
  ];

  const finalLines = modal ? overlayModal(frameLines, modal, cols, rows) : frameLines;
  return finalLines.join("\n");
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

/** Runs an interactive full-screen keyboard TUI with all prompts rendered as in-TUI modals. */
export async function runServerConfigTui(
  actions: TuiActions,
  io: TuiIO = { stdin: process.stdin, stdout: process.stdout }
): Promise<void> {
  const { stdin, stdout } = io;
  let snapshot = await actions.loadSnapshot();
  let state: TuiState = { tab: "endpoints", selectedIndex: 0 };

  emitKeypressEvents(stdin);
  enterAltScreen(stdout);

  let activeModal: TuiModalState | null = null;
  let onModalKey: ((str: string, key: Key) => void) | null = null;
  let busy = false;

  const draw = () => {
    const width = stdout.columns || 96;
    const height = stdout.rows || 26;
    stdout.write("\x1b[H\x1b[2J" + renderTuiFrame(snapshot, state, width, height, activeModal));
  };

  const tuiPrompt: TuiPromptUI = {
    isCancel: (value): value is symbol => value === TUI_CANCEL,
    text: (opts) =>
      new Promise<string | symbol>((resolve) => {
        const initial = opts.initialValue ?? "";
        const modal: Extract<TuiModalState, { kind: "text" }> = {
          kind: "text",
          message: opts.message,
          placeholder: opts.placeholder,
          value: initial,
          cursor: initial.length,
        };
        activeModal = modal;
        onModalKey = (str, key) => {
          if (key.name === "escape" || (key.ctrl && key.name === "c")) {
            activeModal = null;
            onModalKey = null;
            resolve(TUI_CANCEL);
            return;
          }
          if (key.name === "return" || key.name === "enter") {
            const err = opts.validate?.(modal.value);
            if (err) {
              modal.error = err;
              draw();
              return;
            }
            activeModal = null;
            onModalKey = null;
            resolve(modal.value);
            return;
          }
          if (key.name === "backspace") {
            if (modal.cursor > 0) {
              modal.value = modal.value.slice(0, modal.cursor - 1) + modal.value.slice(modal.cursor);
              modal.cursor--;
              modal.error = undefined;
            }
          } else if (key.name === "delete") {
            if (modal.cursor < modal.value.length) {
              modal.value = modal.value.slice(0, modal.cursor) + modal.value.slice(modal.cursor + 1);
              modal.error = undefined;
            }
          } else if (key.name === "left") {
            modal.cursor = Math.max(0, modal.cursor - 1);
          } else if (key.name === "right") {
            modal.cursor = Math.min(modal.value.length, modal.cursor + 1);
          } else if (key.name === "home") {
            modal.cursor = 0;
          } else if (key.name === "end") {
            modal.cursor = modal.value.length;
          } else if (str && !key.ctrl && !key.meta && str >= " ") {
            modal.value = modal.value.slice(0, modal.cursor) + str + modal.value.slice(modal.cursor);
            modal.cursor += str.length;
            modal.error = undefined;
          }
          draw();
        };
        draw();
      }),
    select: <T extends string>(opts: { message: string; options: SelectOption<T>[]; initialValue?: T; preview?: string }) =>
      new Promise<T | symbol>((resolve) => {
        if (opts.options.length === 0) {
          resolve(TUI_CANCEL);
          return;
        }
        const initialIdx = opts.initialValue ? Math.max(0, opts.options.findIndex((o) => o.value === opts.initialValue)) : 0;
        const modal: Extract<TuiModalState, { kind: "select" }> = {
          kind: "select",
          message: opts.message,
          options: opts.options,
          selectedIndex: initialIdx,
          preview: opts.preview,
        };
        activeModal = modal;
        onModalKey = (str, key) => {
          if (key.name === "escape" || (key.ctrl && key.name === "c")) {
            activeModal = null;
            onModalKey = null;
            resolve(TUI_CANCEL);
            return;
          }
          if (key.name === "return" || key.name === "enter") {
            const chosen = opts.options[modal.selectedIndex]!;
            activeModal = null;
            onModalKey = null;
            resolve(chosen.value);
            return;
          }
          if (key.name === "up" || str === "k") {
            modal.selectedIndex = (modal.selectedIndex - 1 + opts.options.length) % opts.options.length;
          } else if (key.name === "down" || str === "j") {
            modal.selectedIndex = (modal.selectedIndex + 1) % opts.options.length;
          }
          draw();
        };
        draw();
      }),
    confirm: (opts) =>
      new Promise<boolean | symbol>((resolve) => {
        const modal: Extract<TuiModalState, { kind: "confirm" }> = {
          kind: "confirm",
          message: opts.message,
          value: opts.initialValue ?? false,
        };
        activeModal = modal;
        onModalKey = (str, key) => {
          if (key.name === "escape" || (key.ctrl && key.name === "c")) {
            activeModal = null;
            onModalKey = null;
            resolve(TUI_CANCEL);
            return;
          }
          if (key.name === "return" || key.name === "enter") {
            const val = modal.value;
            activeModal = null;
            onModalKey = null;
            resolve(val);
            return;
          }
          if (str === "y" || str === "Y") {
            activeModal = null;
            onModalKey = null;
            resolve(true);
            return;
          }
          if (str === "n" || str === "N") {
            activeModal = null;
            onModalKey = null;
            resolve(false);
            return;
          }
          if (key.name === "left" || key.name === "right" || key.name === "tab" || str === "h" || str === "l") {
            modal.value = !modal.value;
          }
          draw();
        };
        draw();
      }),
  };

  const showErrorModal = (message: string) =>
    new Promise<void>((resolve) => {
      activeModal = { kind: "error", message };
      onModalKey = () => {
        activeModal = null;
        onModalKey = null;
        resolve();
      };
      draw();
    });

  const runAction = async (fn: (ui: TuiPromptUI) => Promise<string | void>) => {
    if (busy) return;
    busy = true;
    try {
      const msg = await fn(tuiPrompt);
      snapshot = await actions.loadSnapshot();
      state = clampSelection(snapshot, { ...state, statusMessage: msg || undefined });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      state = { ...state, statusMessage: `Error: ${message}` };
      await showErrorModal(`Error: ${message}`);
    } finally {
      activeModal = null;
      onModalKey = null;
      busy = false;
      draw();
    }
  };

  try {
    stdin.setRawMode(true);
    stdin.resume();
    draw();

    await new Promise<void>((resolve) => {
      const onResize = () => draw();
      const cleanup = () => {
        stdin.removeListener("keypress", onKeypress);
        stdout.removeListener("resize", onResize);
      };

      const onKeypress = async (str: string, key: Key) => {
        if (onModalKey) {
          onModalKey(str, key);
          return;
        }
        if (busy) return;

        if ((key.ctrl && key.name === "c") || key.name === "escape" || str === "q") {
          cleanup();
          resolve();
          return;
        }

        if (str === "1") state = clampSelection(snapshot, { tab: "endpoints", selectedIndex: 0 });
        else if (str === "2") state = clampSelection(snapshot, { tab: "tables", selectedIndex: 0 });
        else if (str === "3") state = clampSelection(snapshot, { tab: "doctor", selectedIndex: 0 });
        else if (str === "4") state = clampSelection(snapshot, { tab: "project", selectedIndex: 0 });
        else if (key.name === "tab" || key.name === "right") {
          state = clampSelection(snapshot, { tab: nextTab(state.tab, 1), selectedIndex: 0 });
        } else if (key.name === "left") {
          state = clampSelection(snapshot, { tab: nextTab(state.tab, -1), selectedIndex: 0 });
        } else if (key.name === "up" || str === "k") {
          state = clampSelection(snapshot, { ...state, selectedIndex: state.selectedIndex - 1 });
        } else if (key.name === "down" || str === "j") {
          state = clampSelection(snapshot, { ...state, selectedIndex: state.selectedIndex + 1 });
        } else if (str === "r") {
          await runAction(async () => "Refreshed.");
          return;
        } else if (state.tab === "endpoints") {
          const current = snapshot.endpoints[state.selectedIndex];
          if (str === "a") await runAction((ui) => actions.addEndpoint(ui));
          else if (str === "t") await runAction((ui) => actions.addCrudFromTable(undefined, snapshot.tables, ui));
          else if (str === "d") await runAction((ui) => actions.removeEndpoint(current, ui));
          else if (str === "c") await runAction((ui) => actions.addCrud(current, ui));
          else if (str === "n") await runAction((ui) => actions.addMethod(current, ui));
          else if (str === "m") await runAction((ui) => actions.modifyMethod(current, ui));
          else if (str === "x") await runAction((ui) => actions.removeMethod(current, ui));
          return;
        } else if (state.tab === "tables") {
          const current = snapshot.tables[state.selectedIndex];
          if (str === "a") await runAction((ui) => actions.addTable(snapshot.tables, ui));
          else if (str === "m") await runAction((ui) => actions.addJunctionTable(snapshot.tables, ui));
          else if (str === "c") await runAction((ui) => actions.addColumn(current, snapshot.tables, ui));
          else if (str === "g") await runAction((ui) => actions.addCrudFromTable(current, snapshot.tables, ui));
          else if (str === "d") await runAction((ui) => actions.removeTable(current, snapshot.tables, ui));
          return;
        } else if (state.tab === "doctor") {
          if (str === "g") await runAction(() => actions.generateClient());
          else if (str === "o") await runAction(() => actions.generateDocs());
          return;
        } else if (state.tab === "project") {
          if (str === "a" && !snapshot.authStatus.detected && snapshot.schemaCapable) {
            await runAction((ui) => actions.addAuth(ui));
          }
          return;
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
