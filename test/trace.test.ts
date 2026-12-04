/** Trace data from CODESYS: parsing, the summary the model reads, and the chart. */
import { describe, expect, it } from "vitest";
import { argb, chartPage, parseTrace, summarize, table, traceSetupArgs, traceSetupText } from "../src/codesys/trace.js";
import { lineMap } from "../src/codesys/debug.js";

const SAVED = [
  "CODESYS V3.5 SP22 Patch 4 Trace: Trace_MCP",
  "C:\\PLC\\Projects\\Demo.project",
  "Timestamp(ms) PLC_PRG.rLevel PLC_PRG.xRun ",
  "0 10 0",
  "50 10.5 0",
  "100 11 1",
  "150 12.25 1",
  "200 11.5 0",
].join("\r\n");

describe("trace", () => {
  it("parses CODESYS's saved trace", () => {
    const d = parseTrace(SAVED);
    expect(d.vars).toEqual(["PLC_PRG.rLevel", "PLC_PRG.xRun"]);
    expect(d.t).toEqual([0, 50, 100, 150, 200]);
    expect(d.cols[1]).toEqual([0, 0, 1, 1, 0]);
    expect(() => parseTrace("nothing")).toThrow(/not a CODESYS trace/);
  });

  it("summarizes BOOL edges and numeric extremes with their times", () => {
    const s = summarize(parseTrace(SAVED));
    expect(s).toMatch(/^5 samples over 0\.20 s \(about every 50 ms\)\./);
    expect(s).toMatch(/PLC_PRG\.xRun \(BOOL\): starts FALSE, then TRUE at 100 ms, FALSE at 200 ms\./);
    expect(s).toMatch(/PLC_PRG\.rLevel: first 10, last 11\.5, min 10 at 0 ms, max 12\.25 at 150 ms\./);
  });

  it("thins the table and draws a lane per variable", () => {
    const d = parseTrace(SAVED);
    expect(table(d, 3).split("\n")).toEqual(["t (ms)\tPLC_PRG.rLevel\tPLC_PRG.xRun", "0\t10\t0", "100\t11\t1", "200\t11.5\t0"]);
    const c = chartPage(d, "Trace_MCP");
    expect(c.html.match(/<path /g)).toHaveLength(2);
    expect(c.html).toMatch(/>TRUE<\/text>/);
  });
});

describe("breakpoint positions", () => {
  it("map implementation lines to CODESYS positions (low 32 bits = line + offset)", () => {
    // Positions CODESYS returned for a 12-line FB on SP22 (offset 66), flag bits in the high part.
    const positions = [67, 1125899906842692, 69, 1125899906842694, 72, 73, 1125899906842698, 1125899906842699, 1125899906842701, 281474976710655];
    const impl = ["IF xStop THEN", "    xRunning := FALSE;", "ELSIF xStart THEN", "    xRunning := TRUE;", "END_IF", "tonRun(IN := xRunning, PT := T#24h);", "IF xRunning THEN", "    tRunTime := tRunTime + (tonRun.ET - tPrev);", "    tPrev := tonRun.ET;", "ELSE", "    tPrev := T#0s;", "END_IF"].join("\n");
    const m = lineMap(impl, positions);
    expect([...m.keys()]).toEqual([1, 2, 3, 4, 6, 7, 8, 9, 11]);
    expect(m.get(6)).toBe(72);
    expect(m.get(2)).toBe(1125899906842692);
  });

  it("start from the first statement after comments", () => {
    const m = lineMap(["// header", "(* note *)", "x := 1;", "y := 2;"].join("\n"), [48, 49]);
    expect([...m]).toEqual([[3, 48], [4, 49]]);
  });
});

describe("simulation test expectations", () => {
  it("compare PLC values by value", async () => {
    const { check } = await import("../src/codesys/simtest.js");
    expect(check("TRUE", "TRUE")).toBe(true);
    expect(check("FALSE", "TRUE")).toBe(false);
    expect(check("INT#42", "42")).toBe(true);
    expect(check("REAL#1.5", "1.50")).toBe(true);
    expect(check("TIME#1s200ms", { op: ">=", value: 1000 })).toBe(true);
    expect(check("REAL#9.97", { op: "=", value: 10, tolerance: 0.05 })).toBe(true);
    expect(check("REAL#9.9", { op: "=", value: 10, tolerance: 0.05 })).toBe(false);
    expect(check("TRUE", { op: "=", value: 1 })).toBe(true);
    expect(check(undefined, "TRUE")).toBe(false);
  });

  it("take JSON booleans and numbers, and numbers written as strings", async () => {
    const { testSchema, check } = await import("../src/codesys/simtest.js");
    // The calls DeepSeek made in the batch mixer take: both were refused before.
    const r = testSchema.parse({
      cases: [{ name: "t", steps: [{ expect: { xValveA: true, xPump: false, nBatch: 1, rWeight: { op: "<", value: "1.0" } } }] }],
    });
    const e = r.cases[0]!.steps[0]!.expect!;
    expect(e).toEqual({ xValveA: "TRUE", xPump: "FALSE", nBatch: "1", rWeight: { op: "<", value: 1 } });
    expect(check("TRUE", e.xValveA!)).toBe(true);
    expect(check("REAL#0.4", e.rWeight!)).toBe(true);
    expect(() => testSchema.parse({ cases: [{ name: "t", steps: [{ expect: { r: { op: "<", value: "one" } } }] }] })).toThrow();
  });
});

describe("dataSize", () => {
  it("knows the bytes of elementary values", async () => {
    const { dataSize } = await import("../src/codesys/debug.js");
    expect(dataSize("TRUE")).toBe(1);
    expect(dataSize("INT#5")).toBe(2);
    expect(dataSize("REAL#1.5")).toBe(4);
    expect(dataSize("LREAL#1")).toBe(8);
    expect(dataSize("T#1s")).toBe(4);
    expect(dataSize("'text'")).toBeUndefined();
  });
});

describe("trace_setup arguments", () => {
  it("turns #RRGGBB into an opaque ARGB number and keeps numbers", () => {
    expect(argb("#1F77B4")).toBe(0xff1f77b4);
    expect(argb("#801F77B4")).toBe(0x801f77b4);
    expect(argb(0xffff7f0e)).toBe(0xffff7f0e);
  });

  it("sends plain variables as before", () => {
    expect(traceSetupArgs({ variables: ["PLC_PRG.a"], name: "T", everyNCycles: 2 }, true)).toEqual({
      name: "T",
      task: undefined,
      every_n_cycles: 2,
      buffer_size: undefined,
      save: true,
      variables: ["PLC_PRG.a"],
    });
  });

  it("sends diagrams in the watcher's shape", () => {
    const a = traceSetupArgs(
      {
        name: "T",
        bufferSize: 5000,
        variables: ["ignored"],
        diagrams: [{ name: "Speed", axisLabel: "mm/s", fixed: { min: -100, max: 100, tick: 20 }, variables: [{ name: "PLC_PRG.rSpeed", color: "#1F77B4", type: "STEPS" }, { name: "PLC_PRG.rSet" }] }],
      },
      false,
    );
    expect(a.variables).toBeUndefined();
    expect(a.buffer_size).toBe(5000);
    expect(a.diagrams).toEqual([
      {
        name: "Speed",
        axis_label: "mm/s",
        fixed: { min: -100, max: 100, tick: 20 },
        variables: [
          { name: "PLC_PRG.rSpeed", color: 0xff1f77b4, type: "STEPS" },
          { name: "PLC_PRG.rSet", color: undefined, type: undefined },
        ],
      },
    ]);
  });

  it("reports diagrams and whether the buffer size was set", () => {
    const t = traceSetupText({
      name: "T",
      task: "MainTask",
      variables: ["a", "b"],
      diagrams: [{ name: "D1", fixed: true, variables: ["a"] }, { name: "D2", fixed: false, variables: ["b"] }],
      buffer: { set: false, reason: "no buffer size property" },
    });
    expect(t).toContain("Trace T records 2 variable(s) in task MainTask.");
    expect(t).toContain("Diagram D1 (fixed y axis): a");
    expect(t).toContain("Diagram D2 (automatic y axis): b");
    expect(t).toContain("Buffer size not set: no buffer size property");
    expect(traceSetupText({ name: "T", task: "M", variables: ["a"], buffer: { set: true, property: "buffer_size", value: 100 } })).toContain("Buffer size set to 100 samples (buffer_size).");
    const e = traceSetupText({ name: "T", task: "M", variables: ["a"], edited: true, kept: { task_name: "M", trigger_enabled: true, record_condition: "PLC_PRG.xRec" } });
    expect(e).toContain("Trace T (edited in place) records 1 variable(s)");
    expect(e).toContain("Kept: trigger_enabled = true, record_condition = PLC_PRG.xRec; the buffer size is unchanged.");
    expect(traceSetupArgs({ variables: ["a"], name: "T", inPlace: true }, true).in_place).toBe(true);
    expect("in_place" in traceSetupArgs({ variables: ["a"], name: "T" }, true)).toBe(false);
  });
});
