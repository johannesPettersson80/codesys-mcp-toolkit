/**
 * trace_setup on a real CODESYS: diagrams with colours, graph types and fixed y axes,
 * an in-place edit, and the refusals (unknown graph type, a name that isn't a trace).
 * Run with:
 *   CODESYS_LIVE=1 npx vitest run test/live/trace.live.test.ts
 * Optional: CODESYS_PATH, CODESYS_PROFILE. Works on a fresh project in a temp folder, headless.
 */
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { CodesysBridge } from "../../src/bridge/bridge.js";
import { resolveCodesys } from "../../src/codesys/install.js";
import { createServer } from "../../src/server.js";
import type { AppContext } from "../../src/tools.js";
import { tempDir, viaCodesys, WATCHER } from "../helpers.js";

const LONG = 900_000;
const dir = tempDir("cmcp-trace-live-");
const log: string[] = [];
let client: Client;
let ctx: AppContext;

async function call(name: string, args: Record<string, unknown> = {}) {
  const r = (await client.callTool(viaCodesys(name, args), undefined, { timeout: LONG })) as { content: { type: string; text?: string }[]; isError?: boolean };
  const text = r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  log.push(`> ${name} ${JSON.stringify(args).slice(0, 300)}\n${text.slice(0, 3000)}`);
  return { text, isError: !!r.isError };
}
async function ok(name: string, args: Record<string, unknown> = {}) {
  const r = await call(name, args);
  expect(r.isError, `${name}: ${r.text}`).toBe(false);
  return r;
}

const diagrams = [
  {
    name: "Speed",
    axisLabel: "rpm",
    fixed: { min: 0, max: 3000, tick: 500 },
    variables: [
      { name: "PLC_PRG.rSpeedSet", color: "#1F77B4" },
      { name: "PLC_PRG.rSpeedAct", color: "#80FF7F0E", type: "lines_points" },
    ],
  },
  { name: "State", variables: [{ name: "PLC_PRG.xRunning", color: 0xff2ca02c, type: "STEPS" }] },
];

describe("live CODESYS: trace_setup diagrams and in-place edit", () => {
  beforeAll(async () => {
    const cs = resolveCodesys(process.env.CODESYS_PATH, process.env.CODESYS_PROFILE);
    const bridge = new CodesysBridge({ command: cs.exe, profile: cs.profile, additionalFolder: cs.install.additionalFolder, watcherSource: WATCHER, sessionRoot: join(dir, "sessions"), log: (m) => log.push(m) });
    ctx = { bridge, autosave: true, workspace: dir, templatesDir: cs.install.templatesDir, codesys: { exe: cs.exe, profile: cs.profile, label: cs.install.label }, startWaitMs: LONG };
    const server = createServer(ctx);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    client = new Client({ name: "trace-live", version: "1" });
    await client.connect(b);
    await bridge.start();
    await ok("create_project", { path: "TraceLive.project" });
    await ok("write_object", {
      path: "PLC_PRG",
      declaration: "PROGRAM PLC_PRG\nVAR\n    xRunning : BOOL;\n    rSpeedSet : REAL := 1500;\n    rSpeedAct : REAL;\n    nCount : INT;\nEND_VAR",
      implementation: "nCount := nCount + 1;\nxRunning := (nCount MOD 20) < 10;\nIF xRunning THEN rSpeedAct := rSpeedAct + 0.1 * (rSpeedSet - rSpeedAct); ELSE rSpeedAct := 0.9 * rSpeedAct; END_IF",
    });
  }, LONG);

  afterAll(async () => {
    await call("codesys_sim_stop");
    await client?.close();
    await ctx?.bridge.stop();
    process.stderr.write(`\n---- trace live log (${dir}) ----\n${log.join("\n")}\n`);
  }, 120_000);

  it("builds two diagrams with colours, graph types and a fixed axis; it compiles and records", async () => {
    const r = await ok("trace_setup", { name: "Trace_Pump", diagrams, everyNCycles: 2, bufferSize: 5000 });
    expect(r.text).toMatch(/Trace Trace_Pump records 3 variable\(s\)/);
    expect(r.text).toMatch(/Diagram Speed \(fixed y axis\): PLC_PRG.rSpeedSet, PLC_PRG.rSpeedAct/);
    expect(r.text).toMatch(/Diagram State \(automatic y axis\): PLC_PRG.xRunning/);
    expect(r.text).toMatch(/Buffer size set to 5000 samples/);
    await ok("compile");
    await ok("codesys_sim_start");
    await ok("codesys_sim_control", { action: "run" });
    const rec = await ok("trace_record", { name: "Trace_Pump", seconds: 2 });
    for (const v of ["rSpeedSet", "rSpeedAct", "xRunning"]) expect(rec.text).toContain(v);
    await ok("codesys_sim_stop");
  }, LONG);

  it("inPlace keeps the trace and its every_n_cycles, and replaces the diagrams", async () => {
    const r = await ok("trace_setup", { name: "Trace_Pump", inPlace: true, diagrams: [{ name: "Count", variables: [{ name: "PLC_PRG.nCount", type: "STEPS_POINTS" }] }] });
    expect(r.text).toMatch(/Trace Trace_Pump \(edited in place\) records 1 variable\(s\)/);
    expect(r.text).toMatch(/Kept: every_n_cycles = 2, .*buffer_size = 5000\./);
    expect(r.text).toMatch(/Diagram Count \(automatic y axis\): PLC_PRG.nCount/);
    await ok("codesys_sim_start");
    await ok("codesys_sim_control", { action: "run" });
    const rec = await ok("trace_record", { name: "Trace_Pump", seconds: 2 });
    expect(rec.text).toContain("nCount");
    expect(rec.text).not.toContain("rSpeedSet");
    await ok("codesys_sim_stop");
  }, LONG);

  it("inPlace with plain variables gives one diagram", async () => {
    const r = await ok("trace_setup", { name: "Trace_Pump", inPlace: true, variables: ["PLC_PRG.rSpeedAct", "PLC_PRG.xRunning"] });
    expect(r.text).toMatch(/\(edited in place\) records 2 variable\(s\)/);
  }, LONG);

  it("a plain trace (legacy mode, as trace_setup made them before) takes diagrams in place", async () => {
    const p = await ok("trace_setup", { name: "Trace_Old", variables: ["PLC_PRG.nCount"] });
    expect(p.text).toMatch(/Trace Trace_Old records 1 variable/);
    const r = await ok("trace_setup", { name: "Trace_Old", inPlace: true, diagrams: [{ name: "Speed", fixed: { min: 0, max: 2000 }, variables: [{ name: "PLC_PRG.rSpeedAct", color: "#D62728" }] }] });
    expect(r.text).toMatch(/Trace Trace_Old \(edited in place\) records 1 variable/);
    expect(r.text).toMatch(/buffer_size = 100\./);
    await ok("codesys_sim_start");
    await ok("codesys_sim_control", { action: "run" });
    const rec = await ok("trace_record", { name: "Trace_Old", seconds: 1 });
    expect(rec.text).toContain("rSpeedAct");
    await ok("codesys_sim_stop");
  }, LONG);

  it("refuses an unknown graph type with the names CODESYS accepts", async () => {
    const r = await call("trace_setup", { name: "Trace_Bad", diagrams: [{ name: "X", variables: [{ name: "PLC_PRG.nCount", type: "ZIGZAG" }] }] });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/a graph type is one of LINES, STEPS/);
  }, LONG);

  it("an unknown graph type with inPlace leaves the existing trace as it was", async () => {
    const r = await call("trace_setup", { name: "Trace_Pump", inPlace: true, diagrams: [{ name: "X", variables: [{ name: "PLC_PRG.nCount", type: "ZIGZAG" }] }] });
    expect(r.isError).toBe(true);
    // Still the two variables of the previous test?
    await ok("compile");
    await ok("codesys_sim_start");
    await ok("codesys_sim_control", { action: "run" });
    const rec = await call("trace_record", { name: "Trace_Pump", seconds: 1 });
    await ok("codesys_sim_stop");
    expect(rec.isError, rec.text).toBe(false);
    expect(rec.text).toContain("rSpeedAct");
    expect(rec.text).toContain("xRunning");
  }, LONG);

  it("inPlace refuses a name that isn't a trace", async () => {
    const r = await call("trace_setup", { name: "PLC_PRG", inPlace: true, variables: ["PLC_PRG.nCount"] });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/PLC_PRG is not a trace object/);
  }, LONG);
});
