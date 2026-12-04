import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createServer } from "../src/server.js";
import { describeCapabilities, type AppContext } from "../src/tools.js";
import { fakeBridge, fakeProjectFile, tempDir, viaCodesys } from "./helpers.js";

let client: Client;
let ctx: AppContext;

/** A trace as the fake project saved it (autosave is on). */
function savedTrace(name: string) {
  type Node = { name: string; children: Node[]; trace?: any };
  const find = (n: Node): Node | undefined => (n.name === name && n.trace ? n : n.children.map(find).find(Boolean));
  const roots = JSON.parse(readFileSync(ctx.project!.path, "utf8")).roots as Node[];
  return roots.map(find).find(Boolean)!.trace;
}

async function call(name: string, args: Record<string, unknown> = {}) {
  const r = (await client.callTool(viaCodesys(name, args))) as { content: { type: string; text: string }[]; isError?: boolean };
  return { text: r.content.map((c) => c.text).join("\n"), isError: !!r.isError };
}

beforeAll(async () => {
  ctx = { bridge: fakeBridge(), autosave: true, workspace: tempDir(), startWaitMs: 20_000 };
  const server = createServer(ctx);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  client = new Client({ name: "test", version: "1" });
  await client.connect(b);
});

afterAll(async () => {
  await client?.close();
  await ctx?.bridge.stop();
});

describe("MCP tools over the real watcher", () => {
  it("lists the v2 actions", async () => {
    const { tools } = await client.listTools();
    const actions = (tools.find((t) => t.name === "codesys")!.inputSchema.properties!.action as { enum: string[] }).enum;
    expect([...actions].sort()).toEqual(
      [
        "add_device",
        "add_library",
        "alarm_acknowledge",
        "alarm_history",
        "alarm_list",
        "alarm_status",
        "batch",
        "breakpoint_clear",
        "breakpoint_on_change",
        "breakpoint_set",
        "checkpoint",
        "close_project",
        "codesys_sim_control",
        "codesys_sim_cycle",
        "codesys_sim_force",
        "codesys_sim_read",
        "codesys_sim_start",
        "codesys_sim_status",
        "codesys_sim_stop",
        "codesys_sim_test",
        "codesys_sim_unforce",
        "codesys_screenshot",
        "codesys_sim_write",
        "codesys_status",
        "compare_sources",
        "compile",
        "configure_device",
        "configure_task",
        "create_alarm_history",
        "create_graphical",
        "create_object",
        "create_project",
        "create_recipes",
        "debug_continue",
        "debug_status",
        "debug_step",
        "delete_object",
        "device_parameters",
        "export_sources",
        "find_device",
        "find_library",
        "find_references",
        "get_changes",
        "get_devices",
        "get_io_list",
        "get_library_api",
        "get_outline",
        "get_project_tree",
        "get_signature",
        "help",
        "hmi_delete_screen",
        "hmi_delete_symbol",
        "hmi_export_codesys",
        "hmi_list",
        "hmi_pid",
        "hmi_save_screen",
        "hmi_save_symbol",
        "hmi_screenshot",
        "hmi_symbols",
        "hmi_template",
        "hmi_translate",
        "list_libraries",
        "list_tasks",
        "open_hmi",
        "open_project",
        "open_workspace",
        "pin_library",
        "project_report",
        "read_objects",
        "remove_library",
        "rename_object",
        "result",
        "rename_symbol",
        "revert_object",
        "save_project",
        "search_code",
        "show_in_codesys",
        "trace_record",
        "trace_setup",
        "wait",
        "watch",
        "write_object",
      ].sort(),
    );
  });

  it("opens a project", async () => {
    const r = await call("open_project", { path: fakeProjectFile() });
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/Opened: .*Sample\.project\. Active application: Application/);
  });

  it("sets up a trace with plain variables as before", async () => {
    const r = await call("trace_setup", { variables: ["PLC_PRG.nCount", "GVL_IO.rLevel"], name: "Trace_Plain" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("Trace Trace_Plain records 2 variable(s) in task MainTask.");
    const t = savedTrace("Trace_Plain");
    expect(t.variables.map((v: { name: string }) => v.name)).toEqual(["PLC_PRG.nCount", "GVL_IO.rLevel"]);
    // Left as trace.create makes it (legacy mode, no diagrams), as before diagrams existed.
    expect(t).toMatchObject({ legacy: true, diagrams: [], buffer_entries: 100 });
  });

  it("builds trace diagrams with fixed axes, colours and graph types", async () => {
    const r = await call("trace_setup", {
      name: "Trace_Diagrams",
      bufferSize: 4000,
      diagrams: [
        { name: "Level", axisLabel: "mm", fixed: { min: 0, max: 1000, tick: 100 }, variables: [{ name: "GVL_IO.rLevel", color: "#1F77B4" }] },
        { name: "Count", variables: [{ name: "PLC_PRG.nCount", color: 0xffff7f0e, type: "steps" }] },
      ],
    });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("Diagram Level (fixed y axis): GVL_IO.rLevel");
    expect(r.text).toContain("Diagram Count (automatic y axis): PLC_PRG.nCount");
    expect(r.text).toContain("Buffer size set to 4000 samples.");
    const t = savedTrace("Trace_Diagrams");
    // Switched out of legacy mode first: the fake, like CODESYS, refuses diagrams there.
    expect(t).toMatchObject({ legacy: false, buffer_entries: 4000 });
    expect(t.variables).toEqual([
      { name: "GVL_IO.rLevel", color: 0xff1f77b4, type: "LINES", enabled: true },
      { name: "PLC_PRG.nCount", color: 0xffff7f0e, type: "STEPS", enabled: true },
    ]);
    expect(t.diagrams.map((d: { name: string; variables: string[] }) => [d.name, d.variables])).toEqual([
      ["Level", ["GVL_IO.rLevel"]],
      ["Count", ["PLC_PRG.nCount"]],
    ]);
    expect(t.diagrams[0].axis).toMatchObject({ mode: "Fixed", min_val: 0, max_val: 1000, tickmark_fixed_spacing: true, tickmark_fixed_distance: 100, description: "mm", draw_description: true });
    expect(t.diagrams[1].axis.mode).toBe("Auto");
  });

  it("edits a trace in place, keeping the object and its task", async () => {
    const before = savedTrace("Trace_Diagrams");
    const r = await call("trace_setup", {
      name: "Trace_Diagrams",
      inPlace: true,
      diagrams: [{ name: "Only", fixed: { min: -1, max: 1 }, variables: [{ name: "PLC_PRG.nCount", type: "STEPS" }] }],
    });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("Trace Trace_Diagrams (edited in place) records 1 variable(s) in task MainTask.");
    expect(r.text).toContain("Kept: every_n_cycles = 1, trigger_enabled = false, record_condition = (none), buffer_size = 4000.");
    const t = savedTrace("Trace_Diagrams");
    expect(t.buffer_entries).toBe(4000);
    expect(t.guid).toBe(before.guid);
    expect(t.variables.map((v: { name: string }) => v.name)).toEqual(["PLC_PRG.nCount"]);
    expect(t.diagrams.map((d: { name: string }) => d.name)).toEqual(["Only"]);
    expect(t.diagrams[0].axis).toMatchObject({ mode: "Fixed", min_val: -1, max_val: 1, tickmark_fixed_spacing: false });

    // Plain variables in place: one diagram holds them all (the old diagrams are gone).
    await call("trace_setup", { name: "Trace_Diagrams", inPlace: true, variables: ["GVL_IO.rLevel", "PLC_PRG.nCount"] });
    const p = savedTrace("Trace_Diagrams");
    expect(p.guid).toBe(before.guid);
    expect(p.diagrams).toEqual([expect.objectContaining({ name: "Diagram", variables: ["GVL_IO.rLevel", "PLC_PRG.nCount"] })]);

    // What this call sets isn't reported as kept.
    const s = await call("trace_setup", { name: "Trace_Diagrams", inPlace: true, everyNCycles: 5, bufferSize: 800, variables: ["PLC_PRG.nCount"] });
    expect(s.text).toContain("Kept: trigger_enabled = false, record_condition = (none).");
    expect(s.text).toContain("Buffer size set to 800 samples.");
    expect(savedTrace("Trace_Diagrams")).toMatchObject({ every_n_cycles: 5, buffer_entries: 800 });

    // A trace in legacy mode (made by trace_setup before diagrams) is switched, then edited.
    const l = await call("trace_setup", { name: "Trace_Plain", inPlace: true, diagrams: [{ name: "Level", variables: [{ name: "GVL_IO.rLevel" }] }] });
    expect(l.isError, l.text).toBe(false);
    expect(savedTrace("Trace_Plain")).toMatchObject({ legacy: false, variables: [expect.objectContaining({ name: "GVL_IO.rLevel" })] });

    // An unknown graph type is refused before the trace is touched.
    const bad = await call("trace_setup", { name: "Trace_Plain", inPlace: true, diagrams: [{ name: "X", variables: [{ name: "PLC_PRG.nCount", type: "zigzag" }] }] });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("a graph type is one of LINES, STEPS");
    expect(savedTrace("Trace_Plain").diagrams.map((d: { name: string }) => d.name)).toEqual(["Level"]);

    // No trace of that name yet: inPlace creates it.
    const n = await call("trace_setup", { name: "Trace_New", inPlace: true, variables: ["PLC_PRG.nCount"] });
    expect(n.text).toContain("Trace Trace_New records 1 variable(s) in task MainTask.");
    expect(n.text).not.toContain("edited in place");
    // A name that isn't a trace is refused, not overwritten.
    expect((await call("trace_setup", { name: "PLC_PRG", inPlace: true, variables: ["PLC_PRG.nCount"] })).text).toContain("PLC_PRG is not a trace object");
  });

  it("checks trace_setup arguments", async () => {
    expect((await call("trace_setup", { name: "T" })).text).toContain("Give variables or diagrams");
    const badAxis = await call("trace_setup", { diagrams: [{ name: "D", fixed: { min: 5, max: 1 }, variables: [{ name: "a" }] }] });
    expect(badAxis.isError).toBe(true);
    expect(badAxis.text).toContain("fixed.max must be above fixed.min");
    expect((await call("trace_setup", { diagrams: [{ name: "D", variables: [{ name: "a", color: "blue" }] }] })).isError).toBe(true);
    const many = Array.from({ length: 30 }, (_, i) => `PLC_PRG.v${i}`);
    expect((await call("trace_setup", { variables: many, name: "Trace_Many" })).text).toContain("records 30 variable(s)");
  });

  it("shows the tree with kinds and marks non-ST objects", async () => {
    const r = await call("get_project_tree");
    expect(r.text).toContain("FB_Pump  [function_block]");
    expect(r.text).toContain("Speed  [property]");
    expect(r.text).toContain("SEQ_Fill  [program] [non-ST]");
    expect(r.text).toContain("E_Mode  [dut:enum]");
    expect(r.text).toContain("Taskkonfiguration  [task_config]");
  });

  it("reads POUs, accessors and graphical objects", async () => {
    const r = await call("read_objects", { paths: ["FB_Pump/Speed/Get", "Application/PLC_PRG", "SEQ_Fill", "Nope"] });
    expect(r.text).toContain("=== FB_Pump/Speed/Get (accessor) ===");
    expect(r.text).toContain("Speed := _rSpeed;");
    expect(r.text).toContain("=== PLC_PRG (program) ===");
    expect(r.text).toContain("not editable as ST");
    expect(r.text).toMatch(/No object 'Nope' under Application\. Children there: .*FB_Pump/);
  });

  it("rejects a declaration without its header (issue #5)", async () => {
    const r = await call("write_object", { path: "PLC_PRG", declaration: "VAR\n    bStart : BOOL;\nEND_VAR" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/must start with 'PROGRAM PLC_PRG'/);
  });

  it("writes declaration + implementation and saves", async () => {
    const r = await call("write_object", {
      path: "PLC_PRG",
      declaration: "PROGRAM PLC_PRG\nVAR\n    nCount : INT;\n    sText : STRING := 'Nivå';\nEND_VAR",
      implementation: "nCount := nCount + 1;",
    });
    expect(r.isError).toBe(false);
    expect(r.text).toBe("Updated PLC_PRG (declaration + implementation). Project saved.");
  });

  it("refuses to write ST into a graphical body", async () => {
    const r = await call("write_object", { path: "SEQ_Fill", implementation: "x := 1;" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/not_st/);
  });

  it("requires returnType for functions (PR #8)", async () => {
    const r = await call("create_object", { kind: "function", name: "F_Add" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/needs returnType/);
    const ok = await call("create_object", {
      kind: "function",
      name: "F_Add",
      returnType: "INT",
      declaration: "FUNCTION F_Add : INT\nVAR_INPUT\n    a, b : INT;\nEND_VAR",
      implementation: "F_Add := a + b;",
    });
    expect(ok.text).toBe("Created function F_Add. Project saved.");
  });

  it("creates methods, properties and interfaces without IQueryInterface", async () => {
    expect((await call("create_object", { parent: "FB_Pump", kind: "method", name: "Stop", returnType: "BOOL" })).isError).toBe(false);
    expect((await call("create_object", { parent: "FB_Pump", kind: "property", name: "Running", returnType: "BOOL" })).isError).toBe(false);
    expect((await call("create_object", { kind: "interface", name: "I_Pump" })).isError).toBe(false);
    const r = await call("read_objects", { paths: ["I_Pump", "FB_Pump/Running/Set"] });
    expect(r.text).not.toContain("IQueryInterface");
    expect(r.text).toContain("=== FB_Pump/Running/Set (accessor) ===");
  });

  it("compiles and reports errors with object and position", async () => {
    await call("write_object", { path: "F_Add", implementation: "F_Add := ERROR_HERE;" });
    const r = await call("compile");
    expect(r.text).toContain("Build: 1 error(s), 0 warning(s).");
    expect(r.text).toContain("ERROR C46 F_Add (Line 1, Column 1 (Impl)): Unknown identifier 'ERROR_HERE'");
    expect(r.text).toContain("Checked every POU, including those no task calls.");
  });

  it("compiles only what tasks reach, or deeper, when asked", async () => {
    const plain = await call("compile", { check_all: false });
    expect(plain.text).not.toContain("Checked every POU");
    const deep = await call("compile", { deep: true, clean: true });
    expect(deep.text).toContain("Code generated.");
  });

  it("searches code", async () => {
    const r = await call("search_code", { pattern: "nCount" });
    expect(r.text).toMatch(/^\d+ match\(es\)/);
    expect(r.text).toContain("PLC_PRG [impl]:1: nCount := nCount + 1;");
    expect((await call("search_code", { pattern: "zzz_none" })).text).toMatch(/No matches/);
  });

  it("lists and adds libraries", async () => {
    expect((await call("list_libraries")).text).toContain("Standard, * (System)");
    expect((await call("add_library", { name: "CAA Types, * (CAA Technology Group)" })).isError).toBe(false);
    const bad = await call("add_library", { name: "NoSuchLib" });
    expect(bad.isError).toBe(true);
    expect((await call("remove_library", { name: "CAA Types" })).text).toContain("Removed library CAA Types, * (CAA Technology Group).");
    expect((await call("list_libraries")).text).not.toContain("CAA Types");
    const missing = await call("remove_library", { name: "NoSuchLib" });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("NoSuchLib is not referenced");
  });

  it("reads an SFC as create_graphical's description, ready to edit", async () => {
    const r = (await call("read_objects", { paths: ["SEQ_Fill"] })).text;
    expect(r).toContain("--- SFC body, as create_graphical's description ---");
    expect(r).toMatch(/\{"sfc":\{"steps":\[\{"name":"Init","initial":true/);
    expect(r).toContain("create_graphical with name, declaration, sfc: <this> and replace: true");
    expect(r).not.toContain("<?xml");
  });

  it.each([
    { source: "object", reason: "The object could not be exported" },
    { source: "bridge", reason: "The export request timed out" },
    { source: "missing", reason: "No XML returned" },
  ])("reports a graphical export failure from $source and keeps the ST result", async ({ source, reason }) => {
    const originalCall = ctx.bridge.call.bind(ctx.bridge);
    const bridgeCall = vi.spyOn(ctx.bridge, "call").mockImplementation(async (operation, args, options) => {
      if (operation !== "objects.xml") return originalCall(operation, args, options);
      if (source === "bridge") throw new Error(reason);
      return { objects: source === "object" ? [{ path: "SEQ_Fill", error: reason }] : [] };
    });
    try {
      const r = await call("read_objects", { paths: ["PLC_PRG", "SEQ_Fill"] });
      const [st, graphical] = r.text.split("\n\n=== SEQ_Fill (program) ===\n");
      expect(r.isError).toBe(false);
      expect(st).toContain("nCount := nCount + 1;");
      expect(st).not.toContain("PLCopenXML export failed");
      expect(graphical).toContain(`PLCopenXML export failed: ${reason}`);
    } finally {
      bridgeCall.mockRestore();
    }
  });

  it("lists devices and their I/O mapping", async () => {
    const d = (await call("get_devices")).text;
    expect(d).toContain("Device (type 4096, id 0000 0001, version 3.5.21.0): 2 channel(s), 1 mapped");
    expect(d).toContain("%ID0       Input@1 Level [m] -> GVL_IO.rLevel");
    expect(d).toContain("-> (not mapped)");
    expect((await call("get_io_list")).text).toContain("Mapped in the device tree (1):");
  });

  it("lists tasks", async () => {
    expect((await call("list_tasks")).text).toContain("MainTask: Cyclic, interval t#20ms, priority 1; calls PLC_PRG");
  });

  it("creates and configures tasks and their program calls", async () => {
    const r = await call("configure_task", { name: "FastTask", create: true, kind: "cyclic", interval: "t#2ms", priority: 0, watchdog: { enabled: true, time: "t#6ms", sensitivity: 2 }, add_calls: ["PLC_PRG"] });
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/^Created task FastTask: Cyclic, interval t#2ms, priority 0, watchdog t#6ms ×2; calls PLC_PRG/);
    expect((await call("configure_task", { name: "FastTask", add_calls: ["SEQ_Fill"], remove_calls: ["PLC_PRG"] })).text).toContain("calls SEQ_Fill");
    const fb = await call("configure_task", { name: "FastTask", add_calls: ["FB_Pump"] });
    expect(fb.isError).toBe(true);
    expect(fb.text).toContain("FB_Pump is not a PROGRAM");
    const missing = await call("configure_task", { name: "NoSuchTask", interval: "t#5ms" });
    expect(missing.text).toContain("No task NoSuchTask (tasks: MainTask, FastTask). Pass create to make it.");
    const tasks = (await call("list_tasks")).text;
    expect(tasks).toContain("MainTask: Cyclic, interval t#20ms, priority 1; calls PLC_PRG");
    expect(tasks).toContain("FastTask: Cyclic, interval t#2ms, priority 0, watchdog t#6ms ×2; calls SEQ_Fill");
  });

  it("takes a deleted program out of the tasks that call it", async () => {
    await call("create_object", { kind: "program", name: "PRG_Tmp" });
    expect((await call("configure_task", { name: "MainTask", add_calls: ["PRG_Tmp"] })).text).toContain("calls PLC_PRG, PRG_Tmp");
    expect((await call("delete_object", { path: "PRG_Tmp" })).text).toBe("Deleted PRG_Tmp. Removed its call from MainTask. Project saved.");
    expect((await call("list_tasks")).text).toMatch(/^MainTask: Cyclic, interval t#20ms, priority 1; calls PLC_PRG$/m);
  });

  it("renames and deletes objects", async () => {
    expect((await call("rename_object", { path: "F_Add", newName: "F_Sum" })).text).toBe("Renamed to F_Sum. Project saved.");
    expect((await call("delete_object", { path: "F_Sum" })).text).toBe("Deleted F_Sum. Project saved.");
  });

  it("reports status without touching CODESYS", async () => {
    const r = await call("codesys_status");
    expect(r.text).toMatch(/Bridge: ready \/ healthy/);
    expect(r.text).toMatch(/Project \(last opened\): .*Sample\.project/);
    // The watcher's capability check (the fake engine has few of CODESYS's optional services).
    expect(r.text).toMatch(/Features: .*\. Not available here: .*visualization \(hmi_export_codesys\)/);
  });

  it("describes what a missing feature affects", () => {
    expect(describeCapabilities({ visualization: true, trace: false, floating_point_utils: null })).toBe("Features: visualization. Not available here: trace (trace_setup, trace_record).");
    expect(describeCapabilities({ signatures: true })).toBe("Features: signatures.");
  });

  it("persists saved changes across close + reopen", async () => {
    const path = ctx.project!.path;
    expect((await call("close_project")).text).toBe("Project closed.");
    expect((await call("read_objects", { paths: ["PLC_PRG"] })).text).toMatch(/no_project/);
    expect((await call("open_project", { path })).isError).toBe(false);
    const r = await call("read_objects", { paths: ["PLC_PRG", "FB_Pump/Running"] });
    expect(r.text).toContain("sText : STRING := 'Nivå';");
    expect(r.text).toContain("=== FB_Pump/Running (property) ===");
  });
});

describe("watch list and data breakpoints", () => {
  it("reads the watch list, marks changes and samples min/max", async () => {
    ctx.codesysSim = { state: "run", forced: [], cycles: 0, restarts: ctx.bridge.health().restarts };
    let n = 0;
    const spy = vi.spyOn(ctx.bridge, "call").mockImplementation(async (op: string) => {
      if (op !== "sim.read") throw new Error("unexpected " + op);
      n++;
      return { values: { "PLC_PRG.n": `INT#${n * 10}`, "PLC_PRG.x": "TRUE" } } as never;
    });
    try {
      expect((await call("watch", {})).text).toContain("The watch list is empty");
      const first = await call("watch", { add: ["PLC_PRG.n", "PLC_PRG.x"] });
      expect(first.text).toContain("Watch (2):\n  PLC_PRG.n = INT#10\n  PLC_PRG.x = TRUE");
      const sampled = await call("watch", { samples: 3, every: 20 });
      expect(sampled.text).toContain("PLC_PRG.n = INT#40  [min 20, max 40, 2 change(s) in 3 reads]  (was INT#10)");
      expect(sampled.text).toContain("PLC_PRG.x = TRUE  [0 change(s) in 3 reads]");
      expect((await call("watch", { remove: ["PLC_PRG.x"] })).text).toContain("Watch (1):");
      expect((await call("watch", { clear: true })).text).toContain("The watch list is empty");
    } finally {
      spy.mockRestore();
      ctx.codesysSim = undefined;
    }
  });

  it("sets a data breakpoint with the variable's size", async () => {
    ctx.codesysSim = { state: "run", forced: [], cycles: 0, restarts: ctx.bridge.health().restarts };
    const sent: Record<string, unknown>[] = [];
    const spy = vi.spyOn(ctx.bridge, "call").mockImplementation(async (op: string, args?: Record<string, unknown>) => {
      if (op === "sim.read") return { values: { "PLC_PRG.r": "REAL#50", "PLC_PRG.s": "'abc'" } } as never;
      if (op === "debug.set_data") return sent.push(args!), { id: "data", enabled: true } as never;
      throw new Error("unexpected " + op);
    });
    try {
      const r = await call("breakpoint_on_change", { variable: "PLC_PRG.r", condition: "PLC_PRG.r > 55" });
      expect(r.isError).toBe(false);
      expect(sent[0]).toEqual({ expression: "PLC_PRG.r", size: 4, condition: "PLC_PRG.r > 55" });
      const s = await call("breakpoint_on_change", { variable: "PLC_PRG.s" });
      expect(s.isError).toBe(true);
      expect(s.text).toContain("Can't tell the size of PLC_PRG.s");
    } finally {
      spy.mockRestore();
      ctx.codesysSim = undefined;
    }
  });
});

describe("library finder and pinning", () => {
  it("marks references that take the newest version, and reports a pin", async () => {
    const spy = vi.spyOn(ctx.bridge, "call").mockImplementation(async (op: string, args?: Record<string, unknown>) => {
      if (op === "libraries.list") return { libraries: [{ name: "Util, * (System)", namespace: "Util" }, { name: "#IoStandard", is_placeholder: true, effective_resolution: "IoStandard, 3.5.22.0 (System)" }] } as never;
      if (op === "libraries.pin") return { reference: "#IoStandard", was: "IoStandard, 3.5.22.0 (System)", now: args?.unpin ? "IoStandard, 3.5.22.0 (System)" : "IoStandard, 3.5.4.0 (System)", placeholder: true } as never;
      if (op === "library.search") return { total: 1, libraries: [{ title: "Util", company: "System", versions: ["3.5.22.0", "3.5.17.0"], categories: ["Common"], reference: "Util, * (System)" }] } as never;
      throw new Error("unexpected " + op);
    });
    try {
      const list = (await call("list_libraries")).text;
      expect(list).toContain("Util, * (System), namespace Util  [newest installed: not pinned]");
      expect(list).toContain("1 reference(s) take the newest installed version");
      expect((await call("pin_library", { name: "#IoStandard", version: "3.5.4.0" })).text).toContain("IoStandard, 3.5.22.0 (System) -> IoStandard, 3.5.4.0 (System) (pinned)");
      expect((await call("pin_library", { name: "IoStandard", unpin: true })).text).toContain("(the device's resolution again)");
      const found = (await call("find_library", { query: "util" })).text;
      expect(found).toContain("Util (System): 3.5.22.0, 3.5.17.0; Common\n    referenced as Util, * (System)");
    } finally {
      spy.mockRestore();
    }
  });
});
