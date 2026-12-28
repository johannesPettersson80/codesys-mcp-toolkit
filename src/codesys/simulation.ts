/**
 * CODESYS's own simulation: runs the active application inside CODESYS, with no
 * controller and nothing extra to install. It uses the real CODESYS compiler
 * and libraries. It can run, read, write, force and take single cycles. It has
 * no breakpoints: CODESYS's scripting offers none, and its breakpoint commands
 * work at an editor cursor, which a session without a window doesn't have.
 */
import * as z from "zod/v4";
import type { RegisterAction } from "../actions.js";
import type { AppContext } from "../tools.js";

interface Status {
  running: boolean;
  state?: string;
  operation?: string;
  forced?: string[];
  cycles?: number;
  /** The watcher's wait per single cycle, from the slowest task. */
  cycle_ms?: number;
  saved?: boolean;
}

export interface CodesysSimState {
  state: string;
  forced: string[];
  cycles: number;
  cycleMs?: number;
  /** The bridge's restart count when this was recorded: a restart ends the simulation. */
  restarts?: number;
}

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

export interface SimToolDeps {
  reg: RegisterAction;
  run: (fn: () => Promise<string>) => Promise<ToolResult>;
  /** Compile; the build report when it has errors, otherwise undefined. */
  compileErrors: () => Promise<string | undefined>;
}

/** The simulation the panel should show; undefined when none runs. */
export function currentCodesysSim(ctx: AppContext): CodesysSimState | undefined {
  const s = ctx.codesysSim;
  return s && s.restarts === ctx.bridge.health().restarts ? s : undefined;
}

/** Time allowed for this many single cycles: a cycle takes about the slowest task's interval. */
export const cyclesTimeout = (ctx: AppContext, count: number) => Math.max(60_000, count * Math.max(1_000, 2 * (ctx.codesysSim?.cycleMs ?? 0)));

export function describeSim(s: Status): string {
  if (!s.running) return "CODESYS simulation: not running.";
  return `CODESYS simulation: application ${s.state}.${s.forced?.length ? ` Forced: ${s.forced.join(", ")}.` : ""}`;
}

/** 'GVL.xStart := TRUE, GVL.rSet := 5' */
const listValues = (v: Record<string, string>) =>
  Object.entries(v)
    .map(([k, x]) => `${k} := ${x}`)
    .join(", ");

const names = z.array(z.string()).min(1).describe("Variables as CODESYS expressions relative to the application, e.g. 'PLC_PRG.nCount' or 'GVL_IO.xValve'");
/** A value as Structured Text; JSON booleans and numbers are taken too (true becomes 'TRUE'). */
export const stValue = z.union([z.string(), z.boolean(), z.number()]).transform((v) => (typeof v === "boolean" ? (v ? "TRUE" : "FALSE") : String(v)));
const values = z.record(z.string(), stValue).describe("Variable to value, as Structured Text or JSON: { 'PLC_PRG.xStart': 'TRUE' (or true), 'PLC_PRG.nSpeed': '5' (or 5) }");
// Taken too: in both batch mixer runs Claude's first read or write said "variables".
const NAME_ALIASES = { variables: "names", vars: "names" };
const VALUE_ALIASES = { variables: "values", vars: "values" };

export function registerCodesysSim(ctx: AppContext, deps: SimToolDeps): void {
  const b = ctx.bridge;
  const { reg, run } = deps;
  const NOTE = "CODESYS's own simulation: no controller is involved.";

  const status = async (op: string, args: Record<string, unknown> = {}, timeoutMs = 60_000, seen?: (s: Status) => void): Promise<string> => {
    const s = await b.call<Status>(op, args, { timeoutMs });
    seen?.(s);
    ctx.codesysSim = s.running ? { state: s.state ?? "unknown", forced: s.forced ?? [], cycles: s.cycles ?? 0, cycleMs: s.cycle_ms, restarts: b.health().restarts } : undefined;
    return describeSim(s);
  };

  reg(
    "codesys_sim_start",
    {
      description: `Compile, then load the active application into ${NOTE} Uses the real CODESYS compiler and libraries, and needs nothing installed beyond CODESYS. The application is loaded and stopped unless run is true. While the simulation runs the project is locked: compile, write_object and the other changing tools are refused until codesys_sim_stop. It has no breakpoints, and time runs at real speed.`,
      inputSchema: z.object({ run: z.boolean().optional().describe("Start the application straight away (default false)") }),
    },
    async ({ run: start }: { run?: boolean }) =>
      run(async () => {
        const errors = await deps.compileErrors();
        if (errors) throw new Error(`Fix the compile errors before simulating.\n${errors}`);
        let saved = false;
        const text = await status("sim.start", { run: !!start, save: ctx.autosave }, 300_000, (s) => (saved = !!s.saved));
        return `${text}${saved ? " Saved the project first." : ""} The project is locked until codesys_sim_stop.`;
      }),
  );

  reg(
    "codesys_sim_stop",
    { description: "Stop CODESYS's own simulation, release all forced values and unlock the project.", inputSchema: z.object({}) },
    async () => run(() => status("sim.stop", {}, 120_000)),
  );

  reg(
    "codesys_sim_status",
    { description: "Whether CODESYS's own simulation is running, the application's state and the forced variables.", inputSchema: z.object({}) },
    async () => run(() => status("sim.status")),
  );

  reg(
    "codesys_sim_control",
    {
      description: "Run, stop or reset the application in CODESYS's own simulation. A reset also releases forced values.",
      inputSchema: z.object({ action: z.enum(["run", "stop", "reset_warm", "reset_cold"]) }),
    },
    async ({ action }: { action: string }) => run(() => status("sim.control", { action })),
  );

  reg(
    "codesys_sim_cycle",
    {
      description: "Run exactly this many task cycles in CODESYS's own simulation, then stay stopped. Stops the application first if it is running. Each cycle takes about the slowest task's interval, at least 0.05 s. Timers follow the clock, not the cycle count: to let a TON elapse, wait, then run another cycle.",
      inputSchema: z.object({ count: z.number().int().min(1).max(1000).optional().describe("Cycles to run (default 1)") }),
    },
    async ({ count }: { count?: number }) => run(() => status("sim.cycle", { count: count ?? 1 }, cyclesTimeout(ctx, count ?? 1))),
  );

  reg(
    "codesys_sim_read",
    { description: "Read current values from CODESYS's own simulation. The first read of a variable, and a read after a write or force, takes about 0.4 s, others 0.2 s: read everything you need in one call.", inputSchema: z.object({ names }), aliases: NAME_ALIASES },
    async ({ names: list }: { names: string[] }) =>
      run(async () => {
        const r = await b.call<{ values: Record<string, string>; errors: Record<string, string> }>("sim.read", { names: list });
        return list.map((n) => (n in r.values ? `${n} = ${r.values[n]}` : `${n}: ${r.errors[n] ?? "no value"}`)).join("\n");
      }),
  );

  reg(
    "codesys_sim_write",
    { description: "Write values once in CODESYS's own simulation. If the program assigns the variable, the next cycle overwrites it; use codesys_sim_force to hold a value.", inputSchema: z.object({ values }), aliases: VALUE_ALIASES },
    async ({ values: v }: { values: Record<string, string> }) => run(async () => `Wrote ${listValues(v)}. ${await status("sim.write", { values: v })}`),
  );

  reg(
    "codesys_sim_force",
    { description: "Force values in CODESYS's own simulation, until codesys_sim_unforce or codesys_sim_stop. Right for inputs. CODESYS re-applies a force between scans, so if the program assigns the variable, code before that assignment sees the forced value and code after it, in the same scan, sees the program's own value.", inputSchema: z.object({ values }), aliases: VALUE_ALIASES },
    async ({ values: v }: { values: Record<string, string> }) => run(async () => `Forced ${listValues(v)}. ${await status("sim.force", { values: v })}`),
  );

  reg(
    "codesys_sim_unforce",
    { description: "Release forced values in CODESYS's own simulation: the named ones, or all of them.", inputSchema: z.object({ names: names.optional() }), aliases: NAME_ALIASES },
    async ({ names: list }: { names?: string[] }) => run(() => status("sim.unforce", list ? { names: list } : {})),
  );
}
