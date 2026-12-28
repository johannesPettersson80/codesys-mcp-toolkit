/** The CODESYS actions (ST only), all behind the one model-facing tool. See actions.ts. */
import { HmiService } from "./hmi/service.js";
import { registerHmiActions } from "./hmi/tools.js";
import { registerLangActions, registerRenameAction } from "./codesys/lang.js";
import { registerTraceActions } from "./codesys/trace.js";
import { registerGraphicalActions } from "./codesys/graphical.js";
import { registerDebugActions } from "./codesys/debug.js";
import { registerSimTestAction } from "./codesys/simtest.js";
import { registerDeviceActions } from "./codesys/device-tools.js";
import { condition, listAlarms, registerAlarmActions } from "./codesys/alarm-tools.js";
import { projectReport } from "./codesys/report.js";
import { registerRecipeAction } from "./codesys/recipes.js";
import { describeGraphical } from "./codesys/graphical-read.js";
import { codesysWindowShot } from "./codesys/window-shot.js";
import { compareSources, describeComparison, readSourceDir } from "./codesys/compare.js";
import { screenVariables } from "./hmi/spec.js";
import { reportProgress } from "./progress.js";
import { copyFile, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { registerActionTool, type Action, type BatchSaving, type RegisterAction } from "./actions.js";
import { getUiCapability } from "@modelcontextprotocol/ext-apps/server";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { BridgeError, type CodesysBridge } from "./bridge/bridge.js";
import { buildOutline, ioList, type OutlineTask } from "./codesys/outline.js";
import { describeDevices, deviceSubtree, mappedChannels, parseIoMappingCsv, shortVariable, type DeviceInfo } from "./codesys/devices.js";
import { diffObjects, formatDiff, lineDiff, REVIEW, snapshot, type ChangeStore, type SnapObject } from "./codesys/changes.js";
import { parseDeclaration } from "./codesys/decl.js";
import type { ProjectCache } from "./codesys/cache.js";
import { browseCacheFile, describeBrowse, newestLibrary, readBrowseCache, type BrowseEntry, type InstalledLibrary } from "./codesys/library-browse.js";
import { registerCodesysSim, type CodesysSimState } from "./codesys/simulation.js";
import { heldMessage, type Driver } from "./driver.js";
import { checkDeclaration, kindLabel, normalizeText, type CreateKind, type TreeNode } from "./codesys/st.js";

export interface AppContext {
  bridge: CodesysBridge;
  /** Save the project after every change (default true, like v1). */
  autosave: boolean;
  /** Base folder for relative project paths. */
  workspace: string;
  /** CODESYS Templates folder (holds Standard.project). */
  templatesDir?: string;
  /** Description of the CODESYS in use, for status. */
  codesys?: { exe: string; profile: string; label: string };
  /** How long a tool call waits for CODESYS to finish starting. */
  startWaitMs: number;
  /** A call still running after this long replies "still running" and keeps going (default 50 s, 0 = never). */
  replyAfterMs?: number;
  /** Last project opened through these tools (status never queries CODESYS). */
  project?: ProjectInfo;
  /** CODESYS's own simulation, while it runs. */
  codesysSim?: CodesysSimState;
  /** Checkpoints and change tracking (absent when disabled). */
  changes?: ChangeStore;
  /** What the server knows about the open project, for the workspace panel. */
  cache?: ProjectCache;
  /** Whether the user has paused Claude in the panel. */
  driver?: Driver;
  /** The browser viewer (the panel in a normal browser window). */
  viewer?: { url: string; open(force?: boolean, target?: string): boolean };
  /** HMI screens of the open project. */
  hmi?: HmiService;
  /** Attach mode: adopts the project already open in the user's window (set by registerTools). */
  adoptProject?: () => Promise<void>;
  /** The server log. */
  log?: (message: string) => void;
}

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const text = (t: string, isError = false): ToolResult => ({ content: [{ type: "text", text: t }], ...(isError ? { isError } : {}) });

async function run(ctx: AppContext, fn: () => Promise<string>): Promise<ToolResult> {
  try {
    if (!(await ctx.bridge.waitReady(ctx.startWaitMs))) {
      const h = ctx.bridge.health();
      const secs = h.startedAt ? Math.round((Date.now() - Date.parse(h.startedAt)) / 1000) : 0;
      return text(
        `CODESYS is still starting (${secs}s so far; a cold start takes 1-3 minutes). Call the tool again shortly, or check codesys_status.`,
        true,
      );
    }
    await ctx.adoptProject?.();
    return text(await fn());
  } catch (e) {
    if (e instanceof BridgeError) return text(`${e.code}: ${e.message}`, true);
    return text(`error: ${(e as Error).message}`, true);
  }
}

const pathArg = z.string().describe("Object path relative to the application, e.g. 'PLC_PRG', 'FB_Pump/Start', 'FB_Pump/Speed/Get'. Prefix '/' for a path from the project root.");

function absPath(ctx: AppContext, p: string): string {
  return isAbsolute(p) ? p : resolvePath(ctx.workspace, p);
}

function formatObject(o: TreeNode & { error?: string }): string {
  if (o.error) return `=== ${o.path} ===\nerror: ${o.error}`;
  const parts = [`=== ${o.path} (${kindLabel(o)}) ===`];
  if (o.declaration !== undefined) parts.push("--- declaration ---", normalizeText(o.declaration)!.replace(/\n+$/, ""));
  if (o.implementation !== undefined) parts.push("--- implementation ---", normalizeText(o.implementation)!.replace(/\n+$/, ""));
  else if (o.st === false) parts.push("--- implementation ---", "(graphical body: SFC/CFC/LD/FBD; not editable as ST)");
  return parts.join("\n");
}

const CREATE_TO_NODE: Record<CreateKind, { kind: TreeNode["kind"]; sub?: string }> = {
  program: { kind: "pou", sub: "program" },
  function_block: { kind: "pou", sub: "function_block" },
  function: { kind: "pou", sub: "function" },
  method: { kind: "method" },
  property: { kind: "property" },
  action: { kind: "action" },
  interface: { kind: "interface" },
  dut: { kind: "dut" },
  gvl: { kind: "gvl" },
  persistent_vars: { kind: "gvl" },
  folder: { kind: "folder" },
};

/** What project.open / project.info report about the open project. */
export interface ProjectInfo {
  path: string;
  application?: string;
  reused?: boolean;
  /** The application's compiler defines. */
  defines?: string[];
  /** Project-level defines (Scripting 4.2+). */
  project_defines?: string[];
  /** The project's compiler version (Scripting 4.2+). */
  compiler_version?: string;
}

/** What each optional feature enables, for codesys_status. */
const CAPABILITY_USES: Record<string, string> = {
  visualization: "hmi_export_codesys",
  signatures: "get_signature",
  cross_references: "find_references, rename_symbol",
  debugging: "breakpoints and stepping",
  trace: "trace_setup, trace_record",
  alarms: "CODESYS alarms (export, alarm_status)",
  visu_users: "the HMI's user groups and Login",
  device_repository: "find_device, add_device",
  library_manager: "library search and add_library by title",
  editor_window: "show_in_codesys and editors following the work (--show-window)",
  floating_point_utils: "compiling visualizations",
};

/** "Features: ... Not available: x (what it affects)." */
export function describeCapabilities(c: Record<string, boolean | null>): string {
  const have = Object.keys(c).filter((k) => c[k] === true);
  // The window is a mode (--show-window), not something this CODESYS lacks.
  const missing = Object.keys(c).filter((k) => c[k] === false && k !== "editor_window");
  return `Features: ${have.map((k) => k.replace(/_/g, " ")).join(", ") || "none"}.${missing.length ? ` Not available here: ${missing.map((k) => `${k.replace(/_/g, " ")} (${CAPABILITY_USES[k] ?? "-"})`).join("; ")}.` : ""}`;
}

/** " Compiler 3.5.21.0. Defines: FAST, MODE." plus a note when CODESYS is newer than the project. */
export function describeBuildSettings(r: ProjectInfo, codesysLabel?: string): string {
  const out: string[] = [];
  if (r.compiler_version) {
    const label = codesysLabel?.replace(/^CODESYS\s*/i, "");
    const installed = /(\d+\.\d+\.\d+)\.\d+/.exec(codesysLabel ?? "")?.[1];
    const key = (v: string) => v.split(".").slice(0, 3).map((n) => n.padStart(4, "0")).join(".");
    const compared = installed ? key(r.compiler_version).localeCompare(key(installed)) : 0;
    if (compared > 0) out.push(`Compiler version ${r.compiler_version}, which this CODESYS (${label}) doesn't have: the project won't compile here. Open it in CODESYS ${r.compiler_version.split(".").slice(0, 3).join(".")} or later.`);
    else out.push(`Compiler version ${r.compiler_version}${compared < 0 ? ` (this CODESYS is ${label}; the project keeps its version unless you update it in CODESYS)` : ""}.`);
  }
  if (r.defines?.length) out.push(`Compiler defines: ${r.defines.join(", ")}.`);
  if (r.project_defines?.length) out.push(`Project defines: ${r.project_defines.join(", ")}.`);
  return out.length ? ` ${out.join(" ")}` : "";
}

/** Which CODESYS a session uses, for the panel: "CODESYS 3.5.22.40 · Scripting 4.2.0.0 · compiler 3.5.19.40". */
export function versionLine(codesysLabel?: string, scripting?: string, compiler?: string): string {
  return [codesysLabel, scripting && `Scripting ${scripting}`, compiler && `compiler ${compiler}`].filter(Boolean).join(" · ");
}

/**
 * The useful part of CODESYS's PLCopenXML export of one object: its <pou> (or <dataType>)
 * element, without the vendor <addData> blocks (GUID-coded attributes, layout data).
 */
export function compactPlcOpen(xml: string): string {
  const start = xml.search(/<(pou|dataType)\s/);
  let body = xml;
  if (start >= 0) {
    const tag = /<(pou|dataType)\s/.exec(xml.slice(start))![1]!;
    const end = xml.indexOf(`</${tag}>`, start);
    body = end > start ? xml.slice(start, end + tag.length + 3) : xml.slice(start);
  }
  return body
    .replace(/<addData>[\s\S]*?<\/addData>\s*/g, "")
    .replace(/^\s*\n/gm, "")
    .trim();
}

interface TaskInfo {
  name: string;
  path: string;
  interval?: string;
  interval_unit?: string;
  priority?: string;
  kind?: string;
  event?: string | null;
  core_binding?: number | null;
  watchdog?: { enabled: boolean; time?: string; time_unit?: string; sensitivity?: string } | null;
  pous: string[];
}

/** One line per task, as list_tasks and configure_task show it. */
export function describeTask(t: TaskInfo): string {
  const interval = t.interval ? `, interval ${t.interval}${t.interval_unit && !/[a-z]/i.test(t.interval) ? " " + t.interval_unit : ""}` : "";
  const wd = t.watchdog?.enabled ? `, watchdog ${t.watchdog.time ?? "?"}${t.watchdog.time && /[a-z]/i.test(t.watchdog.time) ? "" : ` ${t.watchdog.time_unit ?? ""}`.trimEnd()} ×${t.watchdog.sensitivity ?? "1"}` : "";
  return (
    `${t.name}: ${t.kind ?? "?"}${interval}${t.priority ? `, priority ${t.priority}` : ""}${t.event ? `, event ${t.event}` : ""}` +
    `${typeof t.core_binding === "number" && t.core_binding >= 0 ? `, core ${t.core_binding}` : ""}${wd}; calls ${t.pous.join(", ") || "nothing"}`
  );
}

interface BuildMessage {
  category: string;
  severity: string;
  text: string;
  prefix?: string | null;
  number?: number | null;
  object?: string | null;
  position?: string | null;
  /** Length of the token the message points at (from CODESYS's message). */
  length?: number | null;
}

export function formatBuild(messages: BuildMessage[]): { text: string; errors: number } {
  const isErr = (m: BuildMessage) => /error/i.test(m.severity);
  const isWarn = (m: BuildMessage) => /warning/i.test(m.severity);
  const errs = messages.filter(isErr);
  const warns = messages.filter(isWarn);
  const line = (m: BuildMessage) => {
    const code = m.prefix ? `${m.prefix}${m.number ?? ""}` : "";
    const where = m.object ? `${m.object}${m.position ? ` (${m.position})` : ""}` : "";
    return `${isErr(m) ? "ERROR" : "WARNING"}${code ? " " + code : ""}${where ? " " + where : ""}: ${m.text}`;
  };
  const out = [`Build: ${errs.length} error(s), ${warns.length} warning(s).`];
  for (const m of [...errs, ...warns]) out.push(line(m));
  if (!errs.length) out.push("Note: CODESYS only compiles POUs reachable from a task; unreferenced POUs are not checked.");
  return { text: out.join("\n"), errors: errs.length };
}

export function registerTools(server: McpServer, ctx: AppContext): void {
  const b = ctx.bridge;
  /** Tools that change the project are held while the user has paused Claude (panel). */
  const HELD = new Set(["write_object", "create_object", "delete_object", "rename_object", "revert_object", "add_library", "remove_library", "pin_library", "configure_task", "create_project", "open_project", "close_project", "codesys_sim_start", "codesys_sim_stop", "codesys_sim_control", "codesys_sim_cycle", "codesys_sim_write", "codesys_sim_force", "codesys_sim_unforce"]);
  const actions = new Map<string, Action>();
  const reg: RegisterAction = (name, config, cb) => {
    actions.set(name, {
      ...config,
      run: async (args) => {
        if (HELD.has(name) && ctx.driver?.held) return text(heldMessage(ctx.driver, name), true);
        ctx.driver?.note(name); // the panel picks its view from what Claude does
        return cb(args as never);
      },
    });
  };
  const cache = ctx.cache;
  /** Export all ST (and keep the workspace cache current). */
  const exportNodes = async (keep = true): Promise<TreeNode[]> => {
    const nodes = (await b.call<{ nodes: TreeNode[] }>("export", {}, { timeoutMs: 120_000 })).nodes;
    if (keep) cache?.setAll(nodes);
    return nodes;
  };
  /** Bring one object in the cache up to date after a change: from the change's own result, or (best effort) by reading it. */
  const refresh = async (path: string, action: "write" | "create" | "revert", node?: TreeNode) => {
    if (!cache) return;
    if (node) cache.upsert(node);
    else try {
      const o = (await b.call<{ objects: (TreeNode & { error?: string })[] }>("objects.read", { paths: [path] })).objects[0];
      if (o && !o.error) cache.upsert(o);
    } catch {
      /* the cache is best effort */
    }
    cache.touch(path, action);
  };
  /**
   * After opening a project: fill the cache with one export, and take the
   * session-start checkpoint from it the first time in this process.
   */
  const sessionStart = async (project: string): Promise<string> => {
    cache?.reset(project);
    // The card is the only live view that opens by itself; its Open workspace button expands it.
    const shown = getUiCapability(server.server.getClientCapabilities()) ? " Call open_sim_panel now so the user can watch the project tree and the code as you write it." : "";
    if (!cache && !ctx.changes) return shown;
    let nodes: TreeNode[];
    try {
      nodes = await exportNodes();
    } catch {
      return shown;
    }
    if (!ctx.changes) return shown;
    const taken = await ctx.changes.sessionStart(project, async () => nodes);
    return (taken ? " Checkpoint 'session-start' saved (get_changes shows what changes from here)." : "") + shown;
  };
  /**
   * In a batch, consecutive edits are saved once, before the first step that isn't an edit or
   * at the end: on SP21 saving took 40% of the time of a batch of edits. `unsaved` holds what
   * is waiting; `restarts` tells whether CODESYS was restarted meanwhile and lost it.
   */
  const batchSave = { on: false, unsaved: 0, restarts: 0 };
  const EDITS = new Set(["write_object", "create_object", "delete_object", "rename_object", "remove_library", "add_library", "pin_library", "configure_task"]);
  const READS = new Set(["read_objects", "get_project_tree", "search_code", "help"]);
  const saving: BatchSaving = {
    async before(name) {
      if (EDITS.has(name)) batchSave.on = ctx.autosave;
      else {
        batchSave.on = false;
        if (!READS.has(name)) return saving.flush();
      }
      return undefined;
    },
    async flush() {
      batchSave.on = false;
      const n = batchSave.unsaved;
      batchSave.unsaved = 0;
      if (!n) return undefined;
      const lost = !b.visible && !b.attachScript && (b.currentState !== "ready" || b.health().restarts !== batchSave.restarts);
      const what = `the ${n} change(s) before this in the batch`;
      if (lost) return { text: `Not saved: CODESYS stopped, so ${what} are lost.`, isError: true };
      try {
        await b.call("project.save", {}, { timeoutMs: 300_000 });
        return { text: "Project saved.", isError: false };
      } catch (e) {
        return { text: `Not saved: ${what} are in the open project but saving failed (${(e as Error).message}). Call save_project.`, isError: true };
      }
    },
  };
  const save = () => ({ save: ctx.autosave && !batchSave.on });
  // In attach mode the project is already open in the user's window: take it over.
  ctx.adoptProject = async () => {
    if (ctx.project || !b.attachScript) return;
    const info = await b.call<ProjectInfo & { open?: boolean }>("project.info", {}, { timeoutMs: 30_000 });
    if (!info.open) return;
    ctx.project = info;
    await sessionStart(info.path);
  };
  const savedNote = (r: { saved?: boolean }) => {
    if (batchSave.on && !r.saved) {
      if (!batchSave.unsaved++) batchSave.restarts = b.health().restarts;
      return "";
    }
    return r.saved ? " Project saved." : ctx.autosave ? "" : " (not saved; call save_project)";
  };
  /**
   * A build. A visualization opened in CODESYS's window while the simulation ran makes every
   * later build fail with "Error while processing the visualization: Sending service failed,
   * status: 404" until the project is opened again (CODESYS V3.5 SP21; a clean build doesn't
   * clear it). That isn't the user's code: save, open the project again and build again.
   */
  const buildWithReopen = async (args: Record<string, unknown>) => {
    const build = () => b.call<{ messages: BuildMessage[]; steps?: string[] }>("build", args, { timeoutMs: 900_000 });
    const r = await build();
    const errors = r.messages.filter((m) => /error/i.test(m.severity));
    if (!errors.length || !errors.every((m) => /Sending service failed, status: 404/.test(m.text)) || !ctx.project?.path || ctx.codesysSim) return r;
    reportProgress("opening the project again (CODESYS's visualization build fails after a visualization was shown online)");
    await b.call("project.save", {}, { timeoutMs: 300_000 });
    await b.call("project.close", { discard_changes: false });
    await b.call("project.open", { path: ctx.project.path }, { timeoutMs: 300_000 });
    return build();
  };

  let caps: { restarts: number; list: Record<string, boolean | null> } | undefined;
  reg(
    "codesys_status",
    {
      description: "Show the CODESYS connection state, installation and open project. Never waits on CODESYS, so it is safe while CODESYS starts or is busy.",
      inputSchema: z.object({}),
    },
    async () => {
      if (!ctx.project && b.attachScript && b.health().verdict === "healthy") await ctx.adoptProject?.().catch(() => undefined);
      const h = b.health();
      const lines = [
        `CODESYS: ${ctx.codesys ? `${ctx.codesys.label} (${ctx.codesys.profile ? `profile "${ctx.codesys.profile}"` : "no profile"})${h.scripting ? `, Scripting ${h.scripting}` : ""}` : "unknown"}`,
        `Bridge: ${h.state} / ${h.verdict}${h.pid ? `, pid ${h.pid}` : ""}${h.readyAfterMs ? `, started in ${Math.round(h.readyAfterMs / 1000)}s` : ""}, ${h.calls} call(s), ${h.restarts} restart(s)${b.visible ? ", window shown (--show-window)" : ""}`,
      ];
      if (h.heartbeat) lines.push(`Watcher: ${h.heartbeat.state}${h.heartbeat.op ? ` (${h.heartbeat.op})` : ""}, heartbeat ${Math.round(h.heartbeat.ageMs / 1000)}s ago`);
      if (h.lastError) lines.push(`Last error: ${h.lastError}`);
      // What this CODESYS offers (asked once per CODESYS session, and only while the watcher is idle).
      if (h.verdict === "healthy" && h.heartbeat?.state === "idle" && caps?.restarts !== h.restarts) {
        const r = await b.call<{ capabilities: Record<string, boolean | null> }>("capabilities", {}, { timeoutMs: 15_000 }).catch(() => undefined);
        if (r) caps = { restarts: h.restarts, list: r.capabilities };
      }
      if (caps) lines.push(describeCapabilities(caps.list));
      lines.push(ctx.project ? `Project (last opened): ${ctx.project.path}, application ${ctx.project.application ?? "none"}.${describeBuildSettings(ctx.project, ctx.codesys?.label)}` : "Project: none opened in this session");
      if (h.sessionDir) lines.push(`Session folder: ${h.sessionDir}`);
      return text(lines.join("\n"));
    },
  );

  reg(
    "open_project",
    {
      description:
        "Open a CODESYS .project file, or a .projectarchive (extracted next to the archive, or to extractTo; an existing project is never overwritten). All other tools work on the open project. Refuses to drop unsaved changes in a different open project unless discardChanges is true. Projects are opened without version upgrades.",
      inputSchema: z.object({
        path: z.string().describe("Path to the .project or .projectarchive file (absolute, or relative to the workspace)"),
        discardChanges: z.boolean().optional(),
        extractTo: z.string().optional().describe("For an archive: the .project file to extract to (default: next to the archive)"),
      }),
    },
    async ({ path, discardChanges, extractTo }) =>
      run(ctx, async () => {
        const r = await b.call<ProjectInfo & { extracted_from?: string }>(
          "project.open",
          { path: absPath(ctx, path), discard_changes: !!discardChanges, ...(extractTo ? { extract_to: absPath(ctx, extractTo) } : {}) },
          { timeoutMs: 300_000 },
        );
        ctx.project = r;
        const cp = await sessionStart(r.path);
        const from = r.extracted_from ? ` (extracted from ${r.extracted_from})` : "";
        return `${r.reused ? "Already open" : "Opened"}: ${r.path}${from}. Active application: ${r.application ?? "none"}.${describeBuildSettings(r, ctx.codesys?.label)}${cp}`;
      }),
  );

  reg(
    "create_project",
    {
      description: "Create a new CODESYS project and open it. template 'standard' copies CODESYS's Standard.project (device + application + PLC_PRG) and brings the new copy up to this CODESYS's device and compiler; 'empty' creates an empty project; any other value is a path to a template .project file, used as it is.",
      inputSchema: z.object({
        path: z.string().describe("New .project file path"),
        template: z.string().optional().describe("'standard' (default), 'empty', or a template file path"),
      }),
    },
    async ({ path, template }) =>
      run(ctx, async () => {
        const target = absPath(ctx, path);
        if (existsSync(target)) throw new Error(`File already exists: ${target}`);
        const t = template ?? "standard";
        // A project in its own new folder (Projects/BatchMixer/BatchMixer.project) is the usual layout.
        await mkdir(dirname(target), { recursive: true });
        if (t === "empty") {
          const r = await b.call<{ path: string; application?: string }>("project.create_empty", { path: target }, { timeoutMs: 120_000 });
          ctx.project = { path: r.path, application: r.application };
          await sessionStart(r.path);
          return `Created empty project ${r.path}.`;
        }
        const src = t === "standard" ? (ctx.templatesDir ? join(ctx.templatesDir, "Standard.project") : "") : absPath(ctx, t);
        if (!src || !existsSync(src)) throw new Error(`Template not found: ${src || "this install has no Templates folder with a Standard.project"}. Pass template as the path of a .project file to copy, or 'empty'.`);
        await copyFile(src, target);
        // CODESYS's own template can be years old; a new project should match this CODESYS.
        const r = await b.call<ProjectInfo & { updated_device?: string }>(t === "standard" ? "project.open_new" : "project.open", { path: target }, { timeoutMs: 300_000 });
        ctx.project = r;
        await sessionStart(r.path);
        return `Created ${r.path} from ${t === "standard" ? "Standard.project" : src}. Active application: ${r.application ?? "none"}.${describeBuildSettings(r, ctx.codesys?.label)}${r.updated_device ? ` Device updated to ${r.updated_device}.` : ""} Run compile to check that its libraries are installed.`;
      }),
  );

  reg(
    "save_project",
    {
      description: "Save the open project. Pass archive to also write a .projectarchive (e.g. a snapshot before a big change); an existing file is never overwritten. While the simulation runs there is nothing new to save (codesys_sim_start saves first and the project is locked), and it says so.",
      inputSchema: z.object({ archive: z.string().optional().describe("Path of a .projectarchive to write as well") }),
    },
    async ({ archive }) =>
      run(ctx, async () => {
        const r = await b.call<{ path: string; archive?: string; unchanged?: boolean }>("project.save", archive ? { archive: absPath(ctx, archive) } : {}, { timeoutMs: 300_000 });
        if (r.unchanged) return `${r.path} is saved: it hasn't changed since the simulation started (the project is locked while it runs). CODESYS's title shows * meanwhile only for the simulation setting, which is never saved.`;
        return `Saved ${r.path}.${r.archive ? ` Archive written: ${r.archive}.` : ""}`;
      }),
  );

  reg(
    "close_project",
    {
      description: "Close the open project. Refuses when there are unsaved changes unless discardChanges is true.",
      inputSchema: z.object({ discardChanges: z.boolean().optional() }),
    },
    async ({ discardChanges }) =>
      run(ctx, async () => {
        const r = await b.call<{ closed: boolean }>("project.close", { discard_changes: !!discardChanges });
        ctx.project = undefined;
        cache?.reset();
        return r.closed ? "Project closed." : "No project was open.";
      }),
  );

  reg(
    "get_project_tree",
    {
      description: "List the objects of the open project's application (or a sub-tree) with their kinds. Objects with graphical bodies (SFC/CFC/LD/FBD) are marked [non-ST]; v2 reads and edits ST only.",
      inputSchema: z.object({
        root: pathArg.optional().describe("Sub-tree to list (default: the active application)"),
        wholeProject: z.boolean().optional().describe("List from the project root (devices, pool) instead of the application"),
        maxDepth: z.number().int().min(0).optional(),
      }),
    },
    async ({ root, wholeProject, maxDepth }) =>
      run(ctx, async () => {
        const r = await b.call<{ nodes: TreeNode[]; application?: string }>("tree", { root, whole_project: !!wholeProject, max_depth: maxDepth ?? null });
        const head = root ? `Tree under ${root}:` : wholeProject ? "Project tree:" : `Application ${r.application ?? "?"} (paths are relative to it):`;
        const lines = r.nodes.map((n) => `${"  ".repeat(n.depth)}${n.name}  [${kindLabel(n)}]${n.st === false ? " [non-ST]" : ""}${n.build?.excluded ? " [excluded from build]" : ""}`);
        return [head, ...(lines.length ? lines : ["(empty)"])].join("\n");
      }),
  );

  reg(
    "read_objects",
    {
      description:
        "Read the declaration and implementation text of ST objects: POUs, methods, property accessors (path 'FB/Prop/Get'), actions, interfaces, DUTs and GVLs. Ladder, FBD and SFC bodies come as the description create_graphical takes (edit it and call create_graphical with replace: true); CFC, and anything that description can't hold, come as PLCopenXML.",
      inputSchema: z.object({ paths: z.array(pathArg).min(1).max(50) }),
    },
    async ({ paths }) =>
      run(ctx, async () => {
        const r = await b.call<{ objects: (TreeNode & { error?: string })[] }>("objects.read", { paths });
        if (cache) {
          for (const o of r.objects) if (!o.error) cache.upsert(o);
          const last = r.objects.filter((o) => !o.error).at(-1);
          if (last) cache.touch(last.path, "read");
        }
        const graphical = r.objects.filter((o) => !o.error && o.st === false).map((o) => o.path);
        const graphicalBodies = new Map<string, string>();
        if (graphical.length) {
          try {
            const x = await b.call<{ objects: { path: string; xml?: string; truncated?: boolean; error?: string }[] }>(
              "objects.xml",
              { paths: graphical },
              { timeoutMs: 180_000 },
            );
            for (const o of x.objects) {
              if (o.xml) {
                const xml = compactPlcOpen(o.xml) + (o.truncated ? "\n(truncated)" : "");
                const d = o.truncated ? undefined : describeGraphical(o.xml);
                if (d) {
                  const label = d.kind === "ladder" ? "ladder (LD)" : d.kind === "fbd" ? "FBD" : d.kind === "cfc" ? (d.spec.pages ? "page-oriented CFC" : "CFC") : "SFC";
                  const how = `To change it: edit this and call create_graphical with name, declaration, ${d.kind}: <this> and replace: true.`;
                  graphicalBodies.set(
                    o.path,
                    `\n--- ${label} body, as create_graphical's description ---\n${JSON.stringify({ [d.kind]: d.spec })}\n${d.notes.length ? `Not in the description: ${d.notes.join("; ")}. The PLCopenXML:\n${xml}` : how}`,
                  );
                } else graphicalBodies.set(o.path, `\n--- graphical body as PLCopenXML (read-only) ---\n${xml}`);
              } else if (o.error) {
                graphicalBodies.set(o.path, `\nPLCopenXML export failed: ${o.error}`);
              }
            }
          } catch (e) {
            const reason = e instanceof Error ? e.message : String(e);
            for (const path of graphical) graphicalBodies.set(path, `\nPLCopenXML export failed: ${reason}`);
          }
        }
        return r.objects.map((o) => {
          const formatted = formatObject(o);
          if (o.error || o.st !== false) return formatted;
          return formatted + (graphicalBodies.get(o.path) ?? "\nPLCopenXML export failed: No XML returned");
        }).join("\n\n");
      }),
  );

  reg(
    "write_object",
    {
      description: "Replace the declaration and/or implementation text of an ST object. The declaration must keep the object's header (e.g. 'FUNCTION_BLOCK FB_Pump', 'METHOD Start : BOOL'); a GVL declaration starts with VAR_GLOBAL; property accessors hold only VAR blocks.",
      inputSchema: z.object({
        path: pathArg,
        declaration: z.string().optional(),
        implementation: z.string().optional(),
        skipHeaderCheck: z.boolean().optional().describe("Skip the header check (only if you know CODESYS accepts the change)"),
      }),
    },
    async ({ path, declaration, implementation, skipHeaderCheck }) =>
      run(ctx, async () => {
        if (declaration === undefined && implementation === undefined) throw new Error("Give declaration and/or implementation.");
        const write = (expected?: Pick<TreeNode, "kind" | "sub" | "name">) =>
          b.call<{ path: string; kind: string; saved?: boolean; node?: TreeNode }>("object.write", { path, declaration, implementation, ...(expected ? { expected } : {}), ...(cache ? { read_back: true } : {}), ...save() });
        let r: Awaited<ReturnType<typeof write>> | undefined;
        if (declaration !== undefined && !skipHeaderCheck) {
          // An object the cache knows needs no read first: the watcher refuses the write if it is another object by now.
          const known = cache?.get(path);
          if (known && !checkDeclaration(known.kind, known.sub, known.name, declaration)) {
            r = await write({ kind: known.kind, sub: known.sub, name: known.name }).catch((e: unknown) => {
              if (e instanceof BridgeError && e.code === "object_changed") return undefined;
              throw e;
            });
          }
          if (!r) {
            const cur = (await b.call<{ objects: (TreeNode & { error?: string })[] }>("objects.read", { paths: [path] })).objects[0];
            if (!cur || cur.error) throw new Error(cur?.error ?? `No object ${path}`);
            const problem = checkDeclaration(cur.kind, cur.sub, cur.name, declaration);
            if (problem) throw new Error(problem);
          }
        }
        r ??= await write();
        await refresh(r.path, "write", r.node);
        return `Updated ${r.path} (${[declaration !== undefined && "declaration", implementation !== undefined && "implementation"].filter(Boolean).join(" + ")}).${savedNote(r)}`;
      }),
  );

  reg(
    "create_object",
    {
      description:
        "Create an ST object. kind: program | function_block | function (needs returnType) | method (under a POU or interface) | property (needs returnType) | action | interface | dut (dutType struct|enum|union|alias) | gvl | folder. Optionally set its declaration/implementation in the same call.",
      inputSchema: z.object({
        parent: pathArg.optional().describe("Parent object path (default: the application). Methods/properties/actions go under their POU."),
        kind: z.enum(["program", "function_block", "function", "method", "property", "action", "interface", "dut", "gvl", "persistent_vars", "folder"]),
        name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "must be an IEC identifier"),
        returnType: z.string().optional(),
        dutType: z.enum(["struct", "enum", "union", "alias"]).optional(),
        baseInterfaces: z.string().optional().describe("Interfaces to extend, comma separated (interfaces only)"),
        declaration: z.string().optional(),
        implementation: z.string().optional(),
      }),
    },
    async (a) =>
      run(ctx, async () => {
        if (a.declaration !== undefined) {
          const n = CREATE_TO_NODE[a.kind];
          const problem = checkDeclaration(n.kind, n.sub, a.name, a.declaration);
          if (problem) throw new Error(problem);
        }
        const r = await b.call<{ path: string; kind: string; saved?: boolean; node?: TreeNode }>("object.create", {
          parent: a.parent,
          kind: a.kind,
          name: a.name,
          return_type: a.returnType,
          dut_type: a.dutType,
          base_interfaces: a.baseInterfaces,
          declaration: a.declaration,
          implementation: a.implementation,
          ...(cache ? { read_back: true } : {}),
          ...save(),
        });
        await refresh(r.path, "create", r.node);
        return `Created ${a.kind} ${r.path}.${savedNote(r)}`;
      }),
  );

  reg(
    "delete_object",
    { description: "Delete an object (and its children). Deleting a program also removes its calls from the tasks.", inputSchema: z.object({ path: pathArg }) },
    async ({ path }) =>
      run(ctx, async () => {
        const r = await b.call<{ path: string; tasks?: string[]; saved?: boolean }>("object.delete", { path, ...save() });
        cache?.remove(r.path);
        cache?.touch(r.path, "delete");
        const tasks = r.tasks?.length ? ` Removed its call from ${r.tasks.join(", ")}.` : "";
        return `Deleted ${r.path}.${tasks}${savedNote(r)}`;
      }),
  );

  reg(
    "rename_object",
    {
      description: "Rename an object. References in other code are NOT updated; search_code for the old name afterwards.",
      inputSchema: z.object({ path: pathArg, newName: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/) }),
    },
    async ({ path, newName }) =>
      run(ctx, async () => {
        const r = await b.call<{ path: string; saved?: boolean }>("object.rename", { path, new_name: newName, ...save() });
        cache?.rename(path.replace(/^\/+/, ""), newName);
        cache?.touch(r.path, "rename");
        return `Renamed to ${r.path}.${savedNote(r)}`;
      }),
  );

  reg(
    "search_code",
    {
      description: "Search all ST text (declarations and implementations) of the application. Returns path, part and line for each hit.",
      inputSchema: z.object({
        pattern: z.string().min(1),
        regex: z.boolean().optional(),
        caseSensitive: z.boolean().optional(),
        maxResults: z.number().int().min(1).max(500).optional(),
      }),
    },
    async ({ pattern, regex, caseSensitive, maxResults }) =>
      run(ctx, async () => {
        const re = new RegExp(regex ? pattern : pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), caseSensitive ? "" : "i");
        const r = { nodes: await exportNodes() };
        const hits: string[] = [];
        const limit = maxResults ?? 50;
        let total = 0;
        for (const n of r.nodes) {
          for (const [part, body] of [["decl", n.declaration], ["impl", n.implementation]] as const) {
            if (!body) continue;
            normalizeText(body)!.split("\n").forEach((l, i) => {
              if (re.test(l)) {
                total++;
                if (hits.length < limit) hits.push(`${n.path} [${part}]:${i + 1}: ${l.trim().slice(0, 200)}`);
              }
            });
          }
        }
        if (!total) return `No matches for ${regex ? "/" + pattern + "/" : JSON.stringify(pattern)}.`;
        return [`${total} match(es)${total > hits.length ? `, showing ${hits.length}` : ""}:`, ...hits].join("\n");
      }),
  );

  reg(
    "compile",
    {
      description: [
        "Build the active application and return errors and warnings with object and line.",
        "A plain build only compiles POUs a task reaches; check_all (default true) also checks every other POU, so new code that nothing calls yet is checked too.",
        "deep: also generate code, which finds errors the build alone doesn't (slower). clean: build from scratch.",
      ].join(" "),
      inputSchema: z.object({
        check_all: z.boolean().optional().describe("Also check POUs no task calls (default true)"),
        deep: z.boolean().optional().describe("Also generate code (default false)"),
        clean: z.boolean().optional().describe("Clean first, for a build from scratch (default false)"),
      }),
    },
    async ({ check_all, deep, clean }) =>
      run(ctx, async () => {
        const r = await buildWithReopen({ check_all: check_all ?? true, deep: !!deep, clean: !!clean });
        const f = formatBuild(r.messages);
        if (cache) {
          const counted = r.messages.filter((m) => /error|warning/i.test(m.severity));
          cache.setCompile({
            at: new Date().toISOString(),
            errors: f.errors,
            warnings: counted.length - f.errors,
            messages: counted.map((m) => ({ severity: /error/i.test(m.severity) ? "error" : "warning", text: m.text, object: m.object, position: m.position, ...(m.length ? { length: m.length } : {}), ...(m.prefix ? { code: `${m.prefix}${m.number ?? ""}` } : {}) })),
          });
        }
        const checked = r.steps?.includes("check_all") ? " Checked every POU, including those no task calls." : "";
        return `${f.text}${checked}${r.steps?.includes("generate_code") ? " Code generated." : ""}`;
      }),
  );

  reg(
    "list_libraries",
    { description: "List the libraries referenced by the application's Library Manager.", inputSchema: z.object({}) },
    async () =>
      run(ctx, async () => {
        const r = await b.call<{ libraries: { name: string; is_placeholder?: boolean; namespace?: string; effective_resolution?: string }[] }>("libraries.list");
        if (!r.libraries.length) return "No libraries referenced.";
        const lines = r.libraries.map(
          (l) => `${l.name}${l.is_placeholder ? " (placeholder)" : ""}${l.namespace ? `, namespace ${l.namespace}` : ""}${l.effective_resolution ? ` -> ${l.effective_resolution}` : ""}${/,\s*\*\s*\(/.test(l.name) ? "  [newest installed: not pinned]" : ""}`,
        );
        const loose = r.libraries.filter((l) => /,\s*\*\s*\(/.test(l.name)).length;
        return [...lines, ...(loose ? [`${loose} reference(s) take the newest installed version, so another machine may build with a different one: pin_library fixes the version.`] : [])].join("\n");
      }),
  );

  reg(
    "remove_library",
    {
      description: "Remove a library reference from the application's Library Manager, by its full name as list_libraries shows it, or by its name alone (e.g. 'Util').",
      inputSchema: z.object({ name: z.string().min(1) }),
    },
    async ({ name }) =>
      run(ctx, async () => {
        const r = await b.call<{ removed: string; saved?: boolean }>("libraries.remove", { name, ...save() });
        return `Removed library ${r.removed}.${savedNote(r)}`;
      }),
  );

  reg(
    "add_library",
    {
      description: "Add a library reference by its title, e.g. 'Util', or its full name, e.g. 'Util, 3.5.17.0 (System)'. A bare title takes the newest installed version unless you pass version. The library must be installed in the CODESYS library repository.",
      inputSchema: z.object({ name: z.string().min(1), version: z.string().optional().describe("With a bare title: a specific version, e.g. '3.5.17.0'") }),
    },
    async ({ name, version }) =>
      run(ctx, async () => {
        const r = await b.call<{ added: string; saved?: boolean }>("libraries.add", { name, ...(version ? { version } : {}), ...save() });
        return `Added library ${r.added}.${savedNote(r)}`;
      }),
  );

  reg(
    "find_library",
    {
      description:
        "Search the libraries installed in CODESYS's library repository by title, company or category (e.g. 'modbus', 'serial', 'recipe', '3S'): every installed version, the default namespace, and whether and how the open project references it. Then add_library to use one, pin_library to fix its version.",
      inputSchema: z.object({ query: z.string().describe("Part of a title, company or category; empty lists all"), limit: z.number().int().min(1).max(200).default(40) }),
    },
    async ({ query, limit }) =>
      run(ctx, async () => {
        type Lib = { title: string; company: string; versions: string[]; namespace?: string; categories?: string[]; reference?: string; resolves_to?: string };
        const r = await b.call<{ libraries: Lib[]; total: number }>("library.search", { query, limit }, { timeoutMs: 180_000 });
        if (!r.libraries.length) return `No installed library matches '${query}'.`;
        const line = (l: Lib) =>
          `${l.title} (${l.company}): ${l.versions.slice(0, 6).join(", ")}${l.versions.length > 6 ? `, ... (${l.versions.length} versions)` : ""}${l.namespace ? `; namespace ${l.namespace}` : ""}${l.categories?.length ? `; ${l.categories.slice(0, 3).join(", ")}` : ""}${l.reference ? `\n    referenced as ${l.reference}${l.resolves_to && l.resolves_to !== l.reference ? ` -> ${l.resolves_to}` : ""}` : ""}`;
        return [`${r.total} installed librar${r.total === 1 ? "y" : "ies"} match${r.total === 1 ? "es" : ""} '${query}'${r.total > r.libraries.length ? ` (first ${r.libraries.length})` : ""}:`, ...r.libraries.map(line)].join("\n");
      }),
  );

  reg(
    "pin_library",
    {
      description:
        "Fix a referenced library to one version, so the project builds the same on every machine: to the version it uses now (default) or to version. A placeholder (#Standard) is pinned with CODESYS's redirection; a reference to the newest version ('*') is replaced by the fixed one, keeping its namespace. unpin: back to the newest installed version (or the placeholder's normal resolution).",
      inputSchema: z.object({ name: z.string().min(1).describe("e.g. 'Util' or '#Standard'"), version: z.string().optional().describe("e.g. '3.5.17.0'"), unpin: z.boolean().optional() }),
    },
    async ({ name, version, unpin }) =>
      run(ctx, async () => {
        const r = await b.call<{ reference: string; was: string; now: string; placeholder?: boolean; unchanged?: boolean; saved?: boolean }>("libraries.pin", { name, ...(version ? { version } : {}), ...(unpin ? { unpin } : {}), ...save() });
        if (r.unchanged) return `${r.reference} is already ${unpin ? "unpinned" : "pinned to that version"}.`;
        const how = unpin ? (r.placeholder ? " (the device's resolution again)" : " (newest installed)") : " (pinned)";
        return `${r.placeholder ? `Placeholder ${r.reference}` : "Library"}: ${r.was} -> ${r.now}${how}.${savedNote(r)} Compile to check.`;
      }),
  );

  reg(
    "list_tasks",
    { description: "List the application's tasks with interval, priority and the POUs each one calls.", inputSchema: z.object({}) },
    async () =>
      run(ctx, async () => {
        const r = await b.call<{ tasks: TaskInfo[] }>("tasks.list");
        if (!r.tasks.length) return "No tasks found. Create one with configure_task.";
        return r.tasks.map(describeTask).join("\n");
      }),
  );

  reg(
    "configure_task",
    {
      description: [
        "Create or change a task in the application's task configuration, and which programs it calls.",
        "A PROGRAM that no task calls never runs, and a plain compile doesn't check it: add it to a task with add_calls.",
        "Settings: kind (cyclic, freewheeling, event, external_event, status), interval with its unit (e.g. 't#10ms'), priority (0 = highest),",
        "event (the BOOL variable that triggers an event task), core_binding, and the watchdog (enabled, time, time_unit, sensitivity).",
        "Only names a program; FBs and functions run from inside programs.",
      ].join(" "),
      inputSchema: z.object({
        name: z.string().min(1).describe("Task name, e.g. 'MainTask'"),
        create: z.boolean().optional().describe("Create the task (and the task configuration) if it doesn't exist"),
        kind: z.enum(["cyclic", "freewheeling", "event", "external_event", "status"]).optional(),
        interval: z.string().optional().describe("Cycle time for a cyclic task, e.g. 't#10ms'"),
        interval_unit: z.string().optional().describe("Unit for the interval field, e.g. 'ms' or 'us'"),
        priority: z.union([z.string(), z.number()]).optional().describe("0 (highest) to 31"),
        event: z.string().optional().describe("Event task: the BOOL variable whose rising edge starts it"),
        core_binding: z.number().int().min(0).optional(),
        watchdog: z
          .object({ enabled: z.boolean().optional(), time: z.string().optional(), time_unit: z.string().optional(), sensitivity: z.union([z.string(), z.number()]).optional() })
          .optional(),
        add_calls: z.array(z.string().min(1)).optional().describe("Programs the task should call (appended in this order)"),
        remove_calls: z
          .array(z.string().min(1))
          .optional()
          .describe("Programs the task should no longer call (CODESYS's scripting can't remove a call, so the task is made again with the same settings and its other calls)"),
      }),
    },
    async (a) =>
      run(ctx, async () => {
        const r = await b.call<TaskInfo & { created: boolean; saved?: boolean }>("task.configure", {
          ...a,
          ...(a.priority !== undefined ? { priority: String(a.priority) } : {}),
          ...(a.watchdog?.sensitivity !== undefined ? { watchdog: { ...a.watchdog, sensitivity: String(a.watchdog.sensitivity) } } : {}),
          ...save(),
        });
        if (r.created) await exportNodes().catch(() => undefined); // the tree has a new task
        cache?.touch(r.path, r.created ? "create" : "write");
        return `${r.created ? "Created" : "Updated"} task ${describeTask(r)}${savedNote(r)}`;
      }),
  );

  reg(
    "get_outline",
    {
      description:
        "Outline of the project without reading every object: tasks and what they run, then each POU with its interface (inputs, outputs, methods, properties, actions), interfaces, DUTs (enum members, struct fields), GVLs and tests. Pass path for one object in detail (all variables with types, initial values, AT addresses and comments; method signatures) or for one folder.",
      inputSchema: z.object({
        path: pathArg.optional().describe("An object (details) or a folder (its overview). Omit for the whole application."),
      }),
    },
    async ({ path }) =>
      run(ctx, async () => {
        const [e, t] = [{ nodes: await exportNodes() }, await b.call<{ tasks: OutlineTask[] }>("tasks.list")];
        return buildOutline(e.nodes, t.tasks, { path });
      }),
  );

  reg(
    "get_io_list",
    {
      description:
        "Variables mapped to I/O (AT %I, %Q, %M addresses, including the %I* / %Q* placeholders that the device tree maps), with type, owner (GVL or POU) and comment. Filter by text in the name, address or comment.",
      inputSchema: z.object({ filter: z.string().optional() }),
    },
    async ({ filter }) =>
      run(ctx, async () => {
        const e = { nodes: await exportNodes() };
        let io = ioList(e.nodes);
        if (filter) {
          const f = filter.toLowerCase();
          io = io.filter((x) => `${x.owner}.${x.name} ${x.at} ${x.comment ?? ""}`.toLowerCase().includes(f));
        }
        const group = (d: string, label: string) => {
          const xs = io.filter((x) => x.direction === d);
          return xs.length ? [`${label} (${xs.length}):`, ...xs.map((x) => `  ${x.at.padEnd(9)} ${x.owner}.${x.name} : ${x.type}${x.comment ? ` // ${x.comment}` : ""}`)] : [];
        };
        // Channels mapped to variables in the device tree (not in the ST).
        const devices = (await b.call<{ devices: DeviceInfo[] }>("devices.list", { io: true }, { timeoutMs: 180_000 }).catch(() => ({ devices: [] }))).devices;
        let mapped = mappedChannels(devices);
        if (filter) {
          const f = filter.toLowerCase();
          mapped = mapped.filter((c) => `${c.variable} ${c.address} ${c.description} ${c.device}`.toLowerCase().includes(f));
        }
        if (!io.length && !mapped.length) return filter ? `No I/O variables match '${filter}'.` : "No variables with AT addresses and no device-tree mappings in the project.";
        const placeholders = io.filter((x) => x.placeholder).length;
        return [
          ...group("input", "Inputs"),
          ...group("output", "Outputs"),
          ...group("memory", "Memory"),
          ...(mapped.length ? [`Mapped in the device tree (${mapped.length}):`, ...mapped.map((c) => `  ${(c.address || "-").padEnd(9)} ${shortVariable(c.variable)}  <- ${c.device} ${c.parameter}${c.description ? ` ${c.description}` : ""}`)] : []),
          ...(placeholders && !mapped.length ? [`${placeholders} placeholder(s) (%I* / %Q*): no device maps them yet.`] : []),
        ].join("\n");
      }),
  );

  reg(
    "get_devices",
    {
      description:
        "The device tree: each device with its identification (type, id, version) and whether it is enabled, and its I/O channels with address, description and the variable mapped to each (from CODESYS's I/O mapping export). A device with more than 64 channels lists its mapped ones and counts the rest; device lists one device and those under it with every channel. Read-only; never goes online.",
      inputSchema: z.object({
        io: z.boolean().optional().describe("Include I/O channels (default true)"),
        device: z.string().optional().describe("Only this device and the devices under it, with all their channels: its path (e.g. '/PLC/EIPS_Scanner/IO_1') or its name"),
      }),
    },
    async ({ io, device }) =>
      run(ctx, async () => {
        const r = await b.call<{ devices: DeviceInfo[] }>("devices.list", { io: io ?? true }, { timeoutMs: 180_000 });
        return device ? describeDevices(deviceSubtree(r.devices, device)) : describeDevices(r.devices, { maxChannels: 64 });
      }),
  );

  reg(
    "project_report",
    {
      description:
        "Write a handover report of the project as Markdown next to it (or at path): summary, tasks, I/O list, device-tree mappings, CODESYS alarms, HMI pages, libraries, devices and program structure, ending with a commissioning checklist built from this project (each I/O point, alarm, HMI page and task to verify on the real machine). Read-only towards CODESYS. Returns the summary and the file path.",
      inputSchema: z.object({ path: z.string().optional().describe("Where to write it (default: <project>.report.md next to the project)") }),
    },
    async ({ path }) =>
      run(ctx, async () => {
        if (!ctx.project) throw new Error("No project is open.");
        reportProgress("reading the project");
        const info = await b.call<ProjectInfo>("project.info", {}, { timeoutMs: 30_000 });
        const nodes = await exportNodes();
        const tasks = (await b.call<{ tasks: (OutlineTask & TaskInfo)[] }>("tasks.list")).tasks;
        reportProgress("reading devices and I/O mappings");
        const devices = (await b.call<{ devices: DeviceInfo[] }>("devices.list", { io: true }, { timeoutMs: 180_000 }).catch(() => ({ devices: [] as DeviceInfo[] }))).devices;
        const libraries = (await b.call<{ libraries: { name: string; effective_resolution?: string }[] }>("libraries.list").catch(() => ({ libraries: [] }))).libraries;
        reportProgress("reading alarms");
        const alarms = await listAlarms(ctx).catch(() => []);
        const screens = ctx.hmi?.screens() ?? [];
        const compile = cache?.compile;
        const md = projectReport({
          project: info.path,
          application: info.application,
          compiler: info.compiler_version,
          generated: new Date().toISOString().slice(0, 16).replace("T", " "),
          nodes,
          outline: buildOutline(nodes, tasks),
          tasks,
          io: ioList(nodes),
          mapped: mappedChannels(devices),
          devices: describeDevices(devices.map((d) => ({ ...d, io_csv: undefined }))),
          libraries: libraries.map((l) => ({ name: l.name, ...(l.effective_resolution ? { resolution: l.effective_resolution } : {}) })),
          alarms,
          hmi: screens.map((s) => ({ name: s.name, title: s.title, widgets: s.widgets.length, variables: screenVariables(s).length })),
          ...(compile ? { compile: { errors: compile.messages.filter((m) => /error/i.test(m.severity)).length, warnings: compile.messages.filter((m) => /warn/i.test(m.severity)).length } } : {}),
        });
        const file = path ? absPath(ctx, path) : info.path.replace(/\.project$/i, "") + ".report.md";
        await writeFile(file, md, "utf8");
        const summary = md.split("\n## ")[1]?.replace(/^Summary\n+/, "") ?? "";
        return `Wrote ${file} (${md.split("\n").length} lines, ${md.split("\n").filter((l) => l.startsWith("- [ ]")).length} checklist items).\n${summary.trim()}`;
      }),
  );

  /** The project as the text files export_sources writes: relative path -> text. */
  const sourceFiles = async (hmi: boolean, keep = true): Promise<{ info: ProjectInfo; files: Map<string, string> }> => {
    const info = await b.call<ProjectInfo>("project.info", {}, { timeoutMs: 30_000 });
    reportProgress("exporting the objects");
    const nodes = await exportNodes(keep);
    const files = new Map<string, string>();
    const safe = (s: string) => s.replace(/[<>:"\\|?*]/g, "_");
    const KINDS = new Set(["pou", "method", "property", "accessor", "action", "dut", "gvl", "interface", "interface_method"]);
    const nl = (s: string) => s.replace(/\r\n/g, "\n").trimEnd();
    for (const n of nodes) {
      if (!KINDS.has(n.kind)) continue;
      const rel = n.path.split("/").map(safe).join("/");
      const text = [n.declaration ? nl(n.declaration) : "", n.implementation && n.st !== false ? nl(n.implementation) : ""].filter(Boolean).join("\n\n");
      if (text) files.set(`${rel}.st`, `${text}\n`);
      // The export stamps the time into the XML header: leave it out, or every export is a change.
      if (n.st === false && n.xml) files.set(`${rel}.xml`, `${nl(n.xml).replace(/\s(?:creationDateTime|modificationDateTime)="[^"]*"/g, "")}\n`);
    }
    reportProgress("tasks, libraries, devices and alarms");
    const tasks = (await b.call<{ tasks: TaskInfo[] }>("tasks.list")).tasks;
    const libraries = (await b.call<{ libraries: { name: string; effective_resolution?: string }[] }>("libraries.list").catch(() => ({ libraries: [] }))).libraries;
    const devices = (await b.call<{ devices: DeviceInfo[] }>("devices.list", { io: false }, { timeoutMs: 180_000 }).catch(() => ({ devices: [] as DeviceInfo[] }))).devices;
    const alarms = await listAlarms(ctx).catch(() => []);
    files.set(
      "project.txt",
      [
        `Project: ${info.path.replace(/\\/g, "/").split("/").pop()}`,
        `Application: ${info.application ?? "?"}${info.compiler_version ? `\nCompiler: ${info.compiler_version}` : ""}`,
        "",
        "[Tasks]",
        ...tasks.map(describeTask),
        "",
        "[Libraries]",
        ...libraries.map((l) => `${l.name}${l.effective_resolution ? ` -> ${l.effective_resolution}` : ""}`),
        "",
        "[Devices]",
        describeDevices(devices),
        "",
        "[Alarms]",
        ...alarms.flatMap((g) => g.alarms.map((a) => `${g.name}/${a.id} [${a.cls}] ${a.text} :: ${condition(a)}`)),
        "",
      ].join("\n"),
    );
    const hmiFile = hmi ? ctx.hmi?.file() : undefined;
    if (hmiFile && existsSync(hmiFile)) files.set("hmi.json", readFileSync(hmiFile, "utf8"));
    return { info, files };
  };

  reg(
    "export_sources",
    {
      description:
        "Export the project as plain text files for version control (git) and review: one .st file per POU, method, property, action, DUT, GVL and interface (declaration, then implementation), in folders like the project tree; ladder, FBD and SFC bodies as PLCopenXML (.xml); project.txt with tasks, libraries, devices and alarms; and the HMI screens. A CODESYS project file is binary, so this is what makes changes diffable. Exporting again updates the folder and removes files of deleted objects (only files an earlier export wrote).",
      inputSchema: z.object({ dir: z.string().optional().describe("Folder to export to (default: <project>_src next to the project)") }),
    },
    async ({ dir }) =>
      run(ctx, async () => {
        if (!ctx.project) throw new Error("No project is open.");
        const { info, files } = await sourceFiles(true);
        const root = dir ? absPath(ctx, dir) : `${info.path.replace(/\.project$/i, "")}_src`;
        // Write, then remove what an earlier export wrote and this one didn't.
        const MANIFEST = ".codesys-export.json";
        const manifestPath = join(root, MANIFEST);
        const before: string[] = existsSync(manifestPath) ? ((JSON.parse(readFileSync(manifestPath, "utf8")) as { files?: string[] }).files ?? []) : [];
        // An object renamed only in case (Fb_A -> FB_A): on Windows the old file is the new one, so
        // rename it to the new spelling instead of writing into it and then deleting it.
        const lower = new Map([...files.keys()].map((f) => [f.toLowerCase(), f] as const));
        for (const f of before) {
          const now = lower.get(f.toLowerCase());
          if (!now || now === f || f.includes("..") || !existsSync(join(root, f))) continue;
          await mkdir(dirname(join(root, now)), { recursive: true });
          await rename(join(root, f), join(root, now));
        }
        let changed = 0;
        for (const [rel, text] of files) {
          const p = join(root, rel);
          await mkdir(dirname(p), { recursive: true });
          if (!existsSync(p) || readFileSync(p, "utf8") !== text) {
            await writeFile(p, text, "utf8");
            changed++;
          }
        }
        const gone = before.filter((f) => !lower.has(f.toLowerCase()) && !f.includes("..") && existsSync(join(root, f)));
        for (const f of gone) await rm(join(root, f));
        await writeFile(manifestPath, `${JSON.stringify({ project: info.path, exported: new Date().toISOString(), files: [...files.keys()].sort() }, null, 2)}\n`, "utf8");
        const st = [...files.keys()].filter((f) => f.endsWith(".st")).length;
        const xml = [...files.keys()].filter((f) => f.endsWith(".xml")).length;
        return `Exported to ${root}: ${st} .st file(s)${xml ? `, ${xml} graphical body(ies) as .xml` : ""}, project.txt${files.has("hmi.json") ? ", hmi.json" : ""}. ${changed} file(s) written or changed${gone.length ? `, ${gone.length} removed (deleted objects)` : ""}; the rest were unchanged. Commit the folder to see each change as a text diff.`;
      }),
  );

  reg(
    "compare_sources",
    {
      description:
        "Compare the open project with another: a folder export_sources wrote (an older export, another branch's checkout) or another .project file (opened read-only for the comparison, then the open project is opened again; save first). Lists the objects only in one of them and the changed ones with a line diff; tasks, libraries, devices and alarms are compared through project.txt. path limits it to one object or folder, e.g. 'PLC_PRG'.",
      inputSchema: z.object({
        with: z.string().describe("Folder from export_sources, or a .project file"),
        path: z.string().optional().describe("Only this object or folder, as the export names it, e.g. 'PLC_PRG' or 'Motors'"),
        max_lines: z.number().int().min(20).max(5000).default(400).describe("Diff lines to show in all"),
      }),
    },
    async (a) =>
      run(ctx, async () => {
        if (!ctx.project) throw new Error("No project is open.");
        const target = absPath(ctx, a.with);
        const isProject = /\.project(archive)?$/i.test(target);
        reportProgress("exporting the open project");
        // A .project has no HMI file next to this server's, so the HMI is compared only with a folder.
        const mine = await sourceFiles(!isProject);
        const here = mine.info.path.replace(/\\/g, "/").split("/").pop()!;
        let other: Map<string, string>;
        let otherName = target.replace(/\\/g, "/").split("/").slice(-2).join("/");
        if (isProject) {
          if (!existsSync(target)) throw new Error(`${target} doesn't exist.`);
          if (ctx.codesysSim) throw new Error("The simulation is running: call codesys_sim_stop before comparing with another project (it is opened for the comparison).");
          if (target.toLowerCase() === mine.info.path.toLowerCase()) throw new Error("That is the open project: compare it with an export or another project file.");
          reportProgress(`opening ${otherName}`);
          await b.call("project.open", { path: target }, { timeoutMs: 300_000 });
          try {
            other = (await sourceFiles(false, false)).files;
          } finally {
            reportProgress(`opening ${here} again`);
            await b.call("project.open", { path: mine.info.path, discard_changes: true }, { timeoutMs: 300_000 });
          }
          otherName = target.replace(/\\/g, "/").split("/").pop()!;
          // project.txt names the project file: the same line differs in every comparison.
          for (const m of [mine.files, other]) {
            const t = m.get("project.txt");
            if (t) m.set("project.txt", t.replace(/^Project: .*\n/, ""));
          }
        } else other = readSourceDir(target);
        const c = compareSources(other, mine.files, a.path);
        return describeComparison(c, otherName, `${here} (open)`, a.max_lines);
      }),
  );

  // ---------------------------------------------------------------- libraries

  type LibApi = { library: string; path: string; title?: string; version?: string; company?: string; compiled?: boolean; nodes: TreeNode[]; browse?: BrowseEntry[] };
  const libCache = new Map<string, LibApi>();
  /** A source library read from CODESYS, or the browse cache of a compiled or unreferenced one. */
  const readLibrary = async (name: string, version?: string): Promise<LibApi> => {
    let lib: LibApi | undefined;
    if (!version) {
      try {
        lib = await b.call<LibApi>("library.api", { name }, { timeoutMs: 180_000 });
      } catch (e) {
        if (!(e instanceof BridgeError && e.code === "not_found")) throw e; // not referenced: look in the repositories below
      }
    }
    if (lib && !lib.compiled) return { ...lib, nodes: lib.nodes.map((n) => ({ ...n, path: n.path.replace(/^\/+/, "") })) };
    const found = await b.call<{ repositories: string[]; matches: InstalledLibrary[] }>("library.find", { name: lib?.title ?? name }, { timeoutMs: 180_000 });
    const candidates = version ? found.matches.filter((m) => m.version === version) : lib ? found.matches.filter((m) => m.version === lib!.version && m.company === lib!.company) : found.matches;
    const match = newestLibrary(candidates);
    const file = match && browseCacheFile(found.repositories, match);
    if (match && file) return { library: lib?.library ?? `${match.title}, ${match.version} (${match.company})`, path: file, ...match, compiled: true, nodes: [], browse: readBrowseCache(file) };
    if (lib) return lib;
    throw new Error(`No installed library '${name}'${version ? ` with version ${version}` : ""}. Installed versions: ${found.matches.map((m) => m.version).join(", ") || "none"}.`);
  };
  reg(
    "get_library_api",
    {
      description:
        "What a library offers. For a source library the project references (.library): the real interface of its function blocks, functions, DUTs and GVLs (inputs, outputs, methods, types). For a compiled library, or one the project doesn't reference yet: its objects with their descriptions from CODESYS's library browser, without parameters. Pass symbol for one object, or to search names and descriptions.",
      inputSchema: z.object({
        name: z.string().describe("Library, e.g. 'Util' or 'Util, * (System)'"),
        symbol: z.string().optional().describe("One object in the library, e.g. 'BLINK', or text to search for"),
        version: z.string().optional().describe("A specific installed version, e.g. '3.5.17.0' (default: the one referenced, else the newest)"),
      }),
    },
    async ({ name, symbol, version }) =>
      run(ctx, async () => {
        const key = `${name}|${version ?? ""}`.toLowerCase();
        let lib = libCache.get(key);
        if (!lib) {
          lib = await readLibrary(name, version);
          libCache.set(key, lib);
        }
        const head = `${lib.library}${lib.title ? ` (${lib.title}${lib.version ? ` ${lib.version}` : ""}${lib.company ? `, ${lib.company}` : ""})` : ""}`;
        if (lib.browse) return describeBrowse(head, lib.browse, symbol);
        if (lib.compiled) return `${head} is a compiled library (${lib.path}). Its declarations can't be read by scripting; check the library's documentation in CODESYS, or test calls with compile.`;
        if (symbol) {
          const hit = lib.nodes.find((n) => n.name.toLowerCase() === symbol.toLowerCase() && ["pou", "dut", "gvl", "interface"].includes(n.kind));
          if (!hit) return `${head} has no object '${symbol}'.`;
          return `${head}\n${buildOutline(lib.nodes, [], { path: hit.path })}`;
        }
        return `${head}\n${buildOutline(lib.nodes, [], { maxLines: 300 })}`;
      }),
  );

  // ---------------------------------------------------------------- changes

  const store = () => {
    if (!ctx.changes) throw new Error("Change tracking is not enabled.");
    if (!ctx.project) throw new Error("No project is open. Call open_project first.");
    return { store: ctx.changes, project: ctx.project.path };
  };
  /** The checkpoints the user and Claude made: not the panel's review baseline, which is saved
   * just after session-start (so listing it made the answers depend on timing). */
  const userCheckpoints = async (s: ChangeStore, project: string) => (await s.list(project)).filter((c) => c.name.toLowerCase() !== REVIEW);

  reg(
    "checkpoint",
    {
      description:
        "Save a named snapshot of all ST in the project, to compare against (get_changes) or go back to (revert_object). A 'session-start' checkpoint is taken automatically when a project is opened. Without a name, lists the checkpoints.",
      inputSchema: z.object({ name: z.string().regex(/^[A-Za-z0-9_.-]+$/, "letters, digits, _ . -").optional() }),
    },
    async ({ name }) =>
      run(ctx, async () => {
        const { store: s, project } = store();
        if (!name) {
          const list = await userCheckpoints(s, project);
          return list.length ? list.map((c) => `${c.name}  ${c.at}  (${c.objects} objects)`).join("\n") : "No checkpoints yet.";
        }
        if (name.toLowerCase() === REVIEW) throw new Error(`'${REVIEW}' is the panel's own review baseline; pick another name.`);
        const cp = await s.save(project, name, await exportNodes());
        return `Checkpoint '${name}' saved (${cp.objects.length} objects).`;
      }),
  );

  reg(
    "get_changes",
    {
      description:
        "What changed in the project's ST since a checkpoint (default 'session-start'): added, removed and modified objects with line counts. Pass path for the line diff of one object (declaration and implementation, with line numbers).",
      inputSchema: z.object({ since: z.string().optional(), path: pathArg.optional() }),
    },
    async ({ since, path }) =>
      run(ctx, async () => {
        const { store: s, project } = store();
        const name = since ?? "session-start";
        const cp = await s.load(project, name);
        if (!cp) {
          const list = await userCheckpoints(s, project);
          return `No checkpoint '${name}'.${list.length ? ` Checkpoints: ${list.map((c) => c.name).join(", ")}.` : ""}`;
        }
        const now = snapshot(await exportNodes());
        if (path) {
          const key = path.replace(/^\/+/, "").toLowerCase();
          const old = cp.objects.find((o) => o.path.toLowerCase() === key);
          const cur = now.find((o) => o.path.toLowerCase() === key);
          if (!old && !cur) return `No object '${path}' now or in '${name}'.`;
          const out = [`${cur?.path ?? old!.path}: ${!old ? "added" : !cur ? "removed" : "compared"} since '${name}' (${cp.at})`];
          for (const [label, a, bb] of [
            ["declaration", old?.declaration, cur?.declaration],
            ["implementation", old?.implementation, cur?.implementation],
          ] as const) {
            const ops = lineDiff(normalizeText(a ?? "")!.replace(/\s+$/, ""), normalizeText(bb ?? "")!.replace(/\s+$/, ""));
            if (ops.every((o) => o.op === " ")) continue;
            out.push(`--- ${label}`, ...formatDiff(ops));
          }
          if (out.length === 1) out.push("No changes.");
          return out.join("\n");
        }
        const changes = diffObjects(cp.objects, now);
        if (!changes.length) return `No changes since '${name}' (${cp.at}).`;
        const counts = (x?: { plus: number; minus: number }) => (x ? `+${x.plus} -${x.minus}` : "");
        return [
          `${changes.length} change(s) since '${name}' (${cp.at}):`,
          ...changes.map((c) => {
            const mark = c.change === "added" ? "A" : c.change === "removed" ? "D" : "M";
            const detail = c.change === "modified" ? ` (${[c.decl && `declaration ${counts(c.decl)}`, c.impl && `implementation ${counts(c.impl)}`].filter(Boolean).join(", ")})` : "";
            return `${mark} ${c.path} [${c.kind}]${detail}`;
          }),
          "Pass path to see one object's diff; revert_object puts it back.",
        ].join("\n");
      }),
  );

  reg(
    "revert_object",
    {
      description:
        "Put an object (and everything under it, e.g. an FB with its methods and properties) back to how it was at a checkpoint (default 'session-start'): modified objects are rewritten, objects added since are deleted, removed ones are recreated.",
      inputSchema: z.object({ path: pathArg, to: z.string().optional() }),
    },
    async ({ path, to }) => run(ctx, () => revertObject(ctx, path, to ?? "session-start")),
  );

  reg(
    "wait",
    {
      description: "Pause, usually inside a batch: the simulation runs at real speed, so a step like codesys_sim_force, wait, codesys_sim_cycle, codesys_sim_read lets a timer elapse.",
      inputSchema: z.object({ ms: z.number().int().min(1).max(60_000).describe("How long, in milliseconds (at most 60000)") }),
    },
    async ({ ms }) => {
      await new Promise((r) => setTimeout(r, ms));
      return text(`Waited ${ms} ms.`);
    },
  );

  reg(
    "show_in_codesys",
    {
      description:
        "With --show-window: open an object in its editor in the CODESYS window (a POU, a visualization such as Visu_Overview, a device, a GVL), so the user sees it there. A visualization is zoomed so the whole page fits the editor. While the simulation runs, the editor shows live values and a visualization runs. Fails without the window.",
      inputSchema: z.object({ path: pathArg.describe("The object, e.g. 'Visu_Overview' or 'PLC_PRG' or '/PLCWinNT/Ethernet'") }),
    },
    async ({ path }) =>
      run(ctx, async () => {
        const r = await b.call<{ path: string; zoom?: number }>("ui.open", { path });
        return `Opened ${r.path} in the CODESYS window${r.zoom ? `, zoomed to ${r.zoom} % so the whole page shows` : ""}.`;
      }),
  );

  reg(
    "codesys_screenshot",
    {
      description:
        "With --show-window: a picture of the CODESYS window as it is now, to see what the user sees there, e.g. a visualization running in the simulation (the native HMI) or an editor with live values. show opens an object first, as show_in_codesys does. Captured even when other windows cover CODESYS.",
      inputSchema: z.object({ show: pathArg.optional().describe("An object to open first, e.g. 'Visu_Overview'") }),
    },
    async ({ show }) => {
      if (!b.visible && !b.attachScript) return text("CODESYS runs without its window. Start the toolkit with --show-window to see it.", true);
      let opened = "";
      if (show) {
        const r = await run(ctx, async () => {
          const o = await b.call<{ path: string; zoom?: number }>("ui.open", { path: show });
          return `Opened ${o.path}${o.zoom ? ` at ${o.zoom} %` : ""}.`;
        });
        if (r.isError) return r;
        opened = r.content.map((c) => (c.type === "text" ? c.text : "")).join("") + " ";
        await new Promise((res) => setTimeout(res, 800));
      }
      const pid = b.health().pid;
      if (!pid) return text("CODESYS isn't running yet. Call the tool again once it has started (codesys_status).", true);
      try {
        const { png, size } = await codesysWindowShot(pid);
        return { content: [{ type: "image", data: png.toString("base64"), mimeType: "image/png" }, { type: "text", text: `${opened}The CODESYS window (${size} pixels).` }] };
      } catch (e) {
        return text((e as Error).message, true);
      }
    },
  );

  reg(
    "open_workspace",
    {
      description: "Open the live CODESYS workspace in the user's browser: the project tree, the code as you write it, compile problems and the changes to review. Call this only when the user asks for it there.",
      inputSchema: z.object({}),
    },
    async () => {
      if (!ctx.viewer) return text("The browser workspace is switched off (--no-viewer).", true);
      ctx.viewer.open(true);
      return text(`The live CODESYS workspace opened in the user's browser: ${ctx.viewer.url} (if they don't see it, give them this link).`);
    },
  );

  registerCodesysSim(ctx, {
    reg,
    run: (fn) => run(ctx, fn),
    compileErrors: async () => {
      const f = formatBuild((await buildWithReopen({})).messages);
      return f.errors ? f.text : undefined;
    },
  });

  registerLangActions(reg, ctx, (fn) => run(ctx, fn));
  registerRenameAction(reg, ctx, (fn) => run(ctx, fn));
  registerTraceActions(reg, ctx, (fn) => run(ctx, fn));
  registerGraphicalActions(reg, ctx, (fn) => run(ctx, fn));
  registerDebugActions(reg, ctx, (fn) => run(ctx, fn));
  registerSimTestAction(reg, ctx, (fn) => run(ctx, fn));
  registerDeviceActions(reg, ctx, (fn) => run(ctx, fn));
  registerAlarmActions(reg, ctx, (fn) => run(ctx, fn));
  registerRecipeAction(reg, ctx, (fn) => run(ctx, fn));
  if (ctx.hmi) registerHmiActions(reg, ctx, ctx.hmi, (fn) => run(ctx, fn));

  registerActionTool(server, actions, { replyAfterMs: ctx.replyAfterMs, saving });
}

/**
 * Put an object (and everything under it) back to how it was at a checkpoint:
 * modified objects are rewritten, objects added since are deleted, removed
 * ones are recreated. Used by revert_object and by the panel's Revert.
 */
export async function revertObject(ctx: AppContext, path: string, name: string): Promise<string> {
  if (!ctx.changes) throw new Error("Change tracking is not enabled.");
  if (!ctx.project) throw new Error("No project is open. Call open_project first.");
  const s = ctx.changes;
  const project = ctx.project.path;
  const b = ctx.bridge;
  const cache = ctx.cache;
  const exportNodes = async () => {
    const nodes = (await b.call<{ nodes: TreeNode[] }>("export", {}, { timeoutMs: 120_000 })).nodes;
    cache?.setAll(nodes);
    return nodes;
  };
  const cp = await s.load(project, name);
  if (!cp) throw new Error(`No checkpoint '${name}'.`);
  const key = path.replace(/^\/+/, "").toLowerCase();
  const inTree = (o: SnapObject) => o.path.toLowerCase() === key || o.path.toLowerCase().startsWith(key + "/");
  const old = cp.objects.filter(inTree);
  const now = snapshot(await exportNodes()).filter(inTree);
  if (!old.length && !now.length) throw new Error(`No object '${path}' now or in '${name}'.`);
  const oldBy = new Map(old.map((o) => [o.path.toLowerCase(), o] as const));
  const nowBy = new Map(now.map((o) => [o.path.toLowerCase(), o] as const));
  const done: string[] = [];
  const same = (a?: string, c?: string) => (normalizeText(a ?? "") ?? "").replace(/\s+$/, "") === (normalizeText(c ?? "") ?? "").replace(/\s+$/, "");
  // 1. delete what was added (top-most only; children go with their parent)
  const added = now.filter((o) => !oldBy.has(o.path.toLowerCase()));
  for (const o of added) {
    if (added.some((p) => o.path.toLowerCase().startsWith(p.path.toLowerCase() + "/"))) continue;
    await b.call("object.delete", { path: o.path, save: false });
    done.push(`deleted ${o.path}`);
  }
  // 2. recreate what was removed (parents first) and rewrite what changed
  const ordered = [...old].sort((x, y) => x.path.split("/").length - y.path.split("/").length);
  const imported: string[] = [];
  const under = (p: string, q: string) => p.toLowerCase().startsWith(q.toLowerCase() + "/");
  for (const o of ordered) {
    if (imported.some((q) => under(o.path, q))) continue; // came back with its graphical parent
    const cur = nowBy.get(o.path.toLowerCase());
    if (!cur && o.st === false) {
      // A graphical body has no text to write: re-import it from the checkpoint's PLCopenXML.
      if (!o.xml) throw new Error(`${o.path} has a graphical body, and checkpoint '${name}' holds no copy of it (taken before graphical objects were saved). Restore it in CODESYS.`);
      const parent = o.path.includes("/") ? o.path.slice(0, o.path.lastIndexOf("/")) : undefined;
      await b.call("object.import_xml", { parent, xml: o.xml, save: false }, { timeoutMs: 120_000 });
      imported.push(o.path);
      done.push(`recreated ${o.path} (graphical, from its PLCopenXML)`);
      continue;
    }
    if (!cur) {
      if (o.kind === "accessor") {
        // created with its property; write its text below
      } else {
        const parent = o.path.includes("/") ? o.path.slice(0, o.path.lastIndexOf("/")) : undefined;
        const header = parseDeclaration(o.declaration).header;
        const kind = o.kind === "pou" ? o.sub : o.kind === "interface_method" ? "method" : o.kind;
        await b.call("object.create", {
          parent,
          kind,
          name: o.name,
          return_type: header.returnType,
          dut_type: o.kind === "dut" ? o.sub : undefined,
          base_interfaces: o.kind === "interface" ? "" : undefined,
          declaration: o.kind === "folder" ? undefined : o.declaration,
          implementation: o.implementation,
          save: false,
        });
        done.push(`recreated ${o.path}`);
        continue;
      }
    }
    if (o.kind === "folder") continue;
    const args: Record<string, unknown> = { path: o.path, save: false };
    if (o.declaration !== undefined && !same(o.declaration, cur?.declaration)) args.declaration = o.declaration;
    if (o.implementation !== undefined && !same(o.implementation, cur?.implementation)) args.implementation = o.implementation;
    if (args.declaration === undefined && args.implementation === undefined) continue;
    await b.call("object.write", args);
    done.push(`restored ${o.path}`);
  }
  if (!done.length) return `${path} is already as it was at '${name}'.`;
  let saved = "";
  if (ctx.autosave) {
    await b.call("project.save");
    saved = " Project saved.";
  }
  if (cache) {
    await exportNodes().catch(() => undefined);
    cache.touch(path.replace(/^\/+/, ""), "revert");
  }
  return `Reverted ${path} to '${name}' (${cp.at}): ${done.join(", ")}.${saved}`;
}
