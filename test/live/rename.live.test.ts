/**
 * rename_symbol on a real CODESYS (issue #16): a POU in a folder (with a method), two FBs
 * with a local variable of the same name, and a GVL variable mapped to a Modbus channel in the
 * device tree. Every rename is followed by a build that must pass.
 * Run with:
 *   CODESYS_LIVE=1 npx vitest run test/live/rename.live.test.ts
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
const dir = tempDir("cmcp-rename-live-");
const log: string[] = [];
let client: Client;
let ctx: AppContext;

async function call(name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
  const r = (await client.callTool(viaCodesys(name, args), undefined, { timeout: LONG })) as { content: { type: string; text?: string }[]; isError?: boolean };
  const text = r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  log.push(`> ${name} ${JSON.stringify(args).slice(0, 300)}\n${text.slice(0, 3000)}`);
  // A long call (hmi_export_codesys on a slow machine) goes on in the background after 50 s: wait for it.
  if (!r.isError && /is still running in CODESYS .* Call \{"action": "result"\}/.test(text)) {
    const res = await call("result");
    return { text: res.text.replace(/^\S+ finished after \d+ s(?: and FAILED)?:\n/, ""), isError: res.isError || /FAILED:/.test(res.text) };
  }
  return { text, isError: !!r.isError };
}
async function ok(name: string, args: Record<string, unknown> = {}) {
  const r = await call(name, args);
  expect(r.isError, `${name}: ${r.text}`).toBe(false);
  return r.text;
}
const builds = async () => expect(await ok("compile")).toMatch(/Build: 0 error\(s\)/);
const text = async (path: string) => ok("read_objects", { paths: [path] });

describe("live CODESYS: rename_symbol in folders, with shared names and I/O mapping", () => {
  beforeAll(async () => {
    const cs = resolveCodesys(process.env.CODESYS_PATH, process.env.CODESYS_PROFILE);
    const bridge = new CodesysBridge({ command: cs.exe, profile: cs.profile, additionalFolder: cs.install.additionalFolder, watcherSource: WATCHER, sessionRoot: join(dir, "sessions"), log: (m) => log.push(m) });
    ctx = { bridge, autosave: true, workspace: dir, templatesDir: cs.install.templatesDir, codesys: { exe: cs.exe, profile: cs.profile, label: cs.install.label }, startWaitMs: LONG };
    const server = createServer(ctx);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    client = new Client({ name: "rename-live", version: "1" });
    await client.connect(b);
    await bridge.start();
    await ok("create_project", { path: "Rename.project" });
    await ok("create_object", { kind: "folder", name: "Folder1" });
    await ok("create_object", {
      kind: "function_block",
      name: "FB_A",
      parent: "Folder1",
      declaration: "FUNCTION_BLOCK FB_A\nVAR_INPUT\n    iCurrentState : INT;\nEND_VAR\nVAR\n    iFoo : DWORD;\nEND_VAR",
      implementation: "iFoo := iFoo + 1;\niCurrentState := iCurrentState + 1;",
    });
    await ok("create_object", { kind: "method", name: "Bump", parent: "Folder1/FB_A", declaration: "METHOD Bump : DWORD\nVAR_INPUT\nEND_VAR", implementation: "iFoo := iFoo + 10;\nBump := iFoo;" });
    await ok("create_object", {
      kind: "function_block",
      name: "FB_B",
      declaration: "FUNCTION_BLOCK FB_B\nVAR\n    iCurrentState : INT;\n    fbInner : FB_A;\nEND_VAR",
      implementation: "iCurrentState := iCurrentState + 2;\nfbInner(iCurrentState := iCurrentState);",
    });
    await ok("create_object", { kind: "gvl", name: "GVL_IO", declaration: "VAR_GLOBAL\n    wReg0 : WORD;\n    wReg1 : WORD;\nEND_VAR" });
    await ok("write_object", {
      path: "PLC_PRG",
      declaration: "PROGRAM PLC_PRG\nVAR\n    fbA : FB_A;\n    fbB : FB_B;\n    i : INT;\n    d : DWORD;\nEND_VAR",
      implementation: "fbA(iCurrentState := 1);\nfbB();\ni := fbA.iCurrentState + fbB.iCurrentState;\nd := fbA.Bump();\nGVL_IO.wReg1 := GVL_IO.wReg0 + 1;",
    });
    // A Modbus TCP server with its first input register mapped to GVL_IO.wReg0.
    const found = await ok("find_device", { text: "ModbusTCP Server Device" });
    const m = /type=(\d+) id='([^']+)' version='([^']+)'/.exec(found);
    expect(m, found).not.toBeNull();
    await call("add_device", { parent: "/PLCWinNT", name: "Ethernet", type: 110, id: "0000 0002", version: (/Ethernet.*version='([^']+)'/.exec(await ok("find_device", { text: "Ethernet" })) ?? [])[1] ?? "4.2.0.0" });
    const eth = /^\s*(\S*Ethernet\S*)/m.exec(await ok("get_devices", { io: false }))?.[1];
    expect(eth).toBeTruthy();
    await ok("add_device", { parent: `/PLCWinNT/${eth}`, name: "MB_Server", type: Number(m![1]), id: m![2], version: m![3] });
    const params = await ok("device_parameters", { device: `/PLCWinNT/${eth}/MB_Server`, channels: true, depth: 1 });
    // The first holding register: an input channel [0]. CODESYS names it in its UI language
    // ('Holding Registers[0]', 'Registros Holding[0]'), so only the index and kind are matched.
    const key = /^\s+(c\d+\/\d+\/\S+)\s+.*\[0\] \[input channel\]/m.exec(params)?.[1];
    expect(key, params).toBeTruthy();
    await ok("configure_device", { device: `/PLCWinNT/${eth}/MB_Server`, mappings: [{ channel: key, variable: "Application.GVL_IO.wReg0" }] });
    await ok("configure_task", { name: "MainTask", add_calls: [] });
    // Issue #16 follow-up: array bounds from constants, an event task, a struct member mapped to I/O.
    await ok("create_object", { kind: "gvl", name: "GVL_X", declaration: "VAR_GLOBAL CONSTANT\n    c_iMax : INT := 4;\nEND_VAR\nVAR_GLOBAL\n    xTrigger : BOOL;\nEND_VAR" });
    await ok("create_object", {
      kind: "function_block",
      name: "FB_C",
      declaration: "FUNCTION_BLOCK FB_C\nVAR CONSTANT\n    c_iLen : INT := 3;\nEND_VAR\nVAR\n    aBuf : ARRAY[0..c_iLen - 1] OF INT;\n    aG : ARRAY[0..GVL_X.c_iMax - 1] OF INT;\nEND_VAR",
      implementation: "aBuf[0] := c_iLen;\naG[0] := GVL_X.c_iMax;",
    });
    await ok("create_object", { kind: "dut", name: "ST_Meas", declaration: "TYPE ST_Meas :\nSTRUCT\n    wConf : WORD;\n    wRaw : WORD;\nEND_STRUCT\nEND_TYPE" });
    await ok("write_object", { path: "GVL_IO", declaration: "VAR_GLOBAL\n    wReg0 : WORD;\n    wReg1 : WORD;\n    aMeas : ARRAY[0..1] OF ST_Meas;\nEND_VAR" });
    await ok("create_object", { kind: "program", name: "PRG_Ev", declaration: "PROGRAM PRG_Ev\nVAR\n    fbC : FB_C;\n    n : INT;\nEND_VAR", implementation: "fbC();\nn := n + 1;\nGVL_IO.aMeas[1].wConf := GVL_IO.aMeas[0].wConf;" });
    await ok("configure_task", { name: "EventTask", create: true, kind: "event", event: "GVL_X.xTrigger", priority: 5, add_calls: ["PRG_Ev"] });
    const p2 = await ok("device_parameters", { device: `/PLCWinNT/${eth}/MB_Server`, channels: true, depth: 1 });
    const key1 = /^\s+(c\d+\/\d+\/\S+)\s+.*\[1\] \[input channel\]/m.exec(p2)?.[1];
    expect(key1, p2).toBeTruthy();
    await ok("configure_device", { device: `/PLCWinNT/${eth}/MB_Server`, mappings: [{ channel: key1, variable: "Application.GVL_IO.aMeas[0].wConf" }] });
    // Issue #16 follow-up (1-5, 9): names that other things in scope have too. TON's PT stands in
    // for MC_Power's Axis, E_Sys.MCS for SMC_COORD_SYSTEM.MCS, GVL_Dev.TrackLeft for a global axis.
    await ok("batch", {
      calls: [
        { action: "create_object", args: { kind: "function_block", name: "FB_Lib", declaration: "FUNCTION_BLOCK FB_Lib\nVAR_INPUT\n    PT : TIME;\nEND_VAR\nVAR\n    fbTon : TON;\nEND_VAR", implementation: "fbTon(IN := TRUE, PT := PT);" } },
        { action: "create_object", args: { kind: "dut", name: "E_Sys", dutType: "enum", declaration: "{attribute 'qualified_only'}\nTYPE E_Sys :\n(\n    ACS := 0,\n    MCS := 1\n);\nEND_TYPE" } },
        { action: "create_object", args: { kind: "dut", name: "ST_Rec", declaration: "TYPE ST_Rec :\nSTRUCT\n    sTime : STRING;\nEND_STRUCT\nEND_TYPE" } },
        { action: "create_object", args: { kind: "gvl", name: "GVL_Dev", declaration: "VAR_GLOBAL\n    TrackLeft : BOOL;\nEND_VAR" } },
        { action: "create_object", args: { kind: "function_block", name: "FB_Other", declaration: "FUNCTION_BLOCK FB_Other\nVAR_INPUT\n    i_uDist : UINT;\nEND_VAR", implementation: "" } },
        { action: "create_object", args: { kind: "function_block", name: "FB_X", declaration: "FUNCTION_BLOCK FB_X\nVAR_INPUT\n    i_y : INT;\nEND_VAR", implementation: "" } },
        {
          action: "create_object",
          args: {
            kind: "function_block",
            name: "FB_Mix",
            declaration: "FUNCTION_BLOCK FB_Mix\nVAR_INPUT\n    TrackLeft : BOOL;\n    i_uDist : UINT;\nEND_VAR\nVAR\n    mcs : INT;\n    eSys : E_Sys;\n    sTime : STRING;\n    arr : ARRAY[0..1] OF ST_Rec;\n    fbLib : FB_Lib;\n    fbOther : FB_Other;\n    _fbX : FB_X;\nEND_VAR",
            implementation: "IF TrackLeft THEN\n    mcs := 1;\nEND_IF\neSys := E_Sys.MCS;\nsTime := 'x';\narr[0].sTime := sTime;\nfbLib(PT := T#1S);\nfbOther(i_uDist := i_uDist);\nM();",
          },
        },
        { action: "create_object", args: { kind: "method", name: "M", parent: "FB_Mix", declaration: "METHOD M : BOOL\nVAR_INPUT\nEND_VAR", implementation: "_fbX.i_y := 1;\n_fbX();" } },
        { action: "create_object", args: { kind: "function_block", name: "FB_Base", declaration: "FUNCTION_BLOCK FB_Base\nVAR_OUTPUT\n    iCount : INT;\nEND_VAR", implementation: "THIS^.iCount := 0;" } },
        { action: "create_object", args: { kind: "function_block", name: "FB_Derived", declaration: "FUNCTION_BLOCK FB_Derived EXTENDS FB_Base\nVAR\nEND_VAR", implementation: "iCount := iCount + 1;" } },
        {
          action: "create_object",
          args: {
            kind: "program",
            name: "PRG_Mix",
            declaration: "PROGRAM PRG_Mix\nVAR\n    fbMix : FB_Mix;\n    fbTon2 : TON;\n    fbD : FB_Derived;\n    e : E_Sys;\n    n : INT;\nEND_VAR",
            implementation: "fbTon2(IN := TRUE, PT := T#2S);\nfbMix(TrackLeft := GVL_Dev.TrackLeft, i_uDist := 3);\nGVL_Dev.TrackLeft := fbTon2.Q;\ne := E_Sys.MCS;\nfbD();\nn := fbD.iCount;",
          },
        },
      ],
    });
    await builds();
  }, LONG);

  it("renames a constant in array bounds, which the cross-references leave out (#16, 6)", async () => {
    await ok("find_references", { name: "c_iMax" }); // in the log: the bounds aren't listed
    await ok("rename_symbol", { kind: "variable", owner: "GVL_X", name: "c_iMax", newName: "c_iMaxItems" });
    await ok("rename_symbol", { kind: "variable", owner: "FB_C", name: "c_iLen", newName: "c_iLength" });
    const fbC = await text("FB_C");
    expect(fbC).toMatch(/aBuf : ARRAY\[0\.\.c_iLength - 1\] OF INT;/);
    expect(fbC).toMatch(/aG : ARRAY\[0\.\.GVL_X\.c_iMaxItems - 1\] OF INT;/);
    await builds();
  }, LONG);

  it("updates the event task triggered by a renamed variable (#16, 7)", async () => {
    const r = await ok("rename_symbol", { kind: "variable", owner: "GVL_X", name: "xTrigger", newName: "xStartEvent" });
    expect(r).toMatch(/Task event updated: EventTask \(GVL_X\.xTrigger -> GVL_X\.xStartEvent\)/);
    expect(await ok("list_tasks")).toMatch(/event GVL_X\.xStartEvent/);
    await builds();
  }, LONG);

  it("remaps a channel mapped to a member of a struct array when the member is renamed (#16, 8)", async () => {
    const r = await ok("rename_symbol", { kind: "variable", owner: "ST_Meas", name: "wConf", newName: "wConfidence" });
    expect(r).toMatch(/Remapped 1 I\/O channel\(s\) on 1 device\(s\): \S+ Application\.GVL_IO\.aMeas\[0\]\.wConf -> Application\.GVL_IO\.aMeas\[0\]\.wConfidence/);
    expect(await text("PRG_Ev")).toMatch(/GVL_IO\.aMeas\[1\]\.wConfidence := GVL_IO\.aMeas\[0\]\.wConfidence;/);
    await builds();
  }, LONG);

  it("leaves a library FB parameter of the same name alone (#16, 1)", async () => {
    await ok("rename_symbol", { kind: "variable", owner: "FB_Lib", name: "PT", newName: "i_tPreset" });
    expect(await text("FB_Lib")).toMatch(/i_tPreset : TIME;[\s\S]*fbTon\(IN := TRUE, PT := i_tPreset\);/);
    expect(await text("FB_Mix")).toMatch(/fbLib\(i_tPreset := T#1S\);/);
    expect(await text("PRG_Mix")).toMatch(/fbTon2\(IN := TRUE, PT := T#2S\);/);
    await builds();
  }, LONG);

  it("leaves an enum literal and a global variable of the same name alone (#16, 2 and 3)", async () => {
    await ok("rename_symbol", { kind: "variable", owner: "FB_Mix", name: "mcs", newName: "_iMcs" });
    await ok("rename_symbol", { kind: "variable", owner: "FB_Mix", name: "TrackLeft", newName: "i_xTrackLeft" });
    const mix = await text("FB_Mix");
    expect(mix).toMatch(/IF i_xTrackLeft THEN\s+_iMcs := 1;/);
    expect(mix).toMatch(/eSys := E_Sys\.MCS;/);
    expect(await text("E_Sys")).toMatch(/MCS := 1/);
    expect(await text("GVL_Dev")).toMatch(/TrackLeft : BOOL;/);
    const prg = await text("PRG_Mix");
    expect(prg).toMatch(/fbMix\(i_xTrackLeft := GVL_Dev\.TrackLeft, i_uDist := 3\);\s*GVL_Dev\.TrackLeft := fbTon2\.Q;\s*e := E_Sys\.MCS;/);
    await builds();
  }, LONG);

  it("leaves a struct member and another FB's argument of the same name alone inside the owner (#16, 4 and 5)", async () => {
    await ok("rename_symbol", { kind: "variable", owner: "FB_Mix", name: "sTime", newName: "_sTime" });
    await ok("rename_symbol", { kind: "variable", owner: "FB_Mix", name: "i_uDist", newName: "i_uDistance" });
    const mix = await text("FB_Mix");
    expect(mix).toMatch(/_sTime := 'x';\s*arr\[0\]\.sTime := _sTime;/);
    expect(mix).toMatch(/fbOther\(i_uDist := i_uDistance\);/);
    expect(await text("ST_Rec")).toMatch(/sTime : STRING;/);
    expect(await text("FB_Other")).toMatch(/i_uDist : UINT;/);
    expect(await text("PRG_Mix")).toMatch(/i_uDistance := 3/);
    await builds();
  }, LONG);

  it("renames through an instance used in the FB's method, and in a derived FB (#16, 9)", async () => {
    await ok("rename_symbol", { kind: "variable", owner: "FB_X", name: "i_y", newName: "i_iY" });
    expect(await text("FB_Mix/M")).toMatch(/_fbX\.i_iY := 1;/);
    await ok("rename_symbol", { kind: "variable", owner: "FB_Base", name: "iCount", newName: "_iCount" });
    expect(await text("FB_Base")).toMatch(/THIS\^\._iCount := 0;/);
    expect(await text("FB_Derived")).toMatch(/_iCount := _iCount \+ 1;/);
    expect(await text("PRG_Mix")).toMatch(/n := fbD\._iCount;/);
    await builds();
  }, LONG);

  it("updates the HMI spec, so a re-export builds the pages with the new names", async () => {
    await ok("batch", {
      calls: [
        { action: "create_object", args: { kind: "gvl", name: "GVL_Hmi", declaration: "VAR_GLOBAL\n    xLamp : BOOL;\n    rSpeed : REAL;\nEND_VAR" } },
        { action: "create_object", args: { kind: "function_block", name: "FB_Hmi", declaration: "FUNCTION_BLOCK FB_Hmi\nVAR_OUTPUT\n    xOn : BOOL;\nEND_VAR", implementation: "xOn := GVL_Hmi.xLamp;" } },
        { action: "create_object", args: { kind: "program", name: "PRG_Hmi", declaration: "PROGRAM PRG_Hmi\nVAR\n    fbH : FB_Hmi;\nEND_VAR", implementation: "fbH();" } },
      ],
    });
    await ok("hmi_save_screen", {
      screen: {
        name: "Main",
        title: "Rename",
        login: false,
        widgets: [
          { type: "status", title: "Lamp", at: [1, 1, 4, 3], items: [{ label: "On", on: "PRG_Hmi.fbH.xOn" }] },
          { type: "buttons", title: "Lamp", at: [5, 1, 4, 3], items: [{ label: "Toggle", variable: "GVL_Hmi.xLamp" }] },
          { type: "value", title: "Speed", at: [9, 1, 4, 3], value: "GVL_Hmi.rSpeed" },
        ],
      },
    });
    expect(await ok("hmi_export_codesys")).toMatch(/Compiles with 0 errors/);
    const r1 = await ok("rename_symbol", { kind: "variable", owner: "FB_Hmi", name: "xOn", newName: "o_xOn" });
    expect(r1).toMatch(/HMI: \d+ binding\(s\) updated in Rename\.hmi\.json \(PRG_Hmi\.fbH\.xOn -> PRG_Hmi\.fbH\.o_xOn\)/);
    expect(r1).toMatch(/Run hmi_export_codesys: Visu_Main still binds the old name/);
    // Visu_Main still binds the old names until it is exported again: check doesn't count its errors.
    const r2 = await ok("rename_symbol", { kind: "variable", owner: "GVL_Hmi", name: "xLamp", newName: "xLampCmd", check: true });
    expect(r2).toMatch(/GVL_Hmi\.xLamp -> GVL_Hmi\.xLampCmd/);
    expect(r2).toMatch(/Build checked: no new errors apart from \d+ in the HMI page\(s\) to export again/);
    await ok("rename_symbol", { kind: "variable", owner: "GVL_Hmi", name: "rSpeed", newName: "rSpeedAct" });
    expect(await ok("hmi_export_codesys")).toMatch(/Compiles with 0 errors/);
    await builds();
  }, LONG);

  afterAll(async () => {
    await client?.close();
    await ctx?.bridge.stop();
    process.stderr.write(`\n---- rename live log (${dir}) ----\n${log.join("\n")}\n`);
  }, 120_000);

  it("renames a variable of an FB in a folder, its method included, by the bare name", async () => {
    const r = await ok("rename_symbol", { kind: "variable", owner: "FB_A", name: "iFoo", newName: "dwFoo" });
    expect(r).toMatch(/Renamed Folder1\/FB_A\.iFoo to dwFoo: \d+ occurrence/);
    expect(r).not.toMatch(/Not changed/);
    expect(await text("Folder1/FB_A")).toMatch(/dwFoo : DWORD;[\s\S]*dwFoo := dwFoo \+ 1;/);
    expect(await text("Folder1/FB_A/Bump")).toMatch(/dwFoo := dwFoo \+ 10;\s*Bump := dwFoo;/);
    await builds();
  }, LONG);

  it("renames only FB_A's iCurrentState when FB_B declares one too", async () => {
    const r = await ok("rename_symbol", { kind: "variable", owner: "FB_A", name: "iCurrentState", newName: "iState" });
    expect(r).toMatch(/Renamed Folder1\/FB_A\.iCurrentState to iState/);
    expect(await text("Folder1/FB_A")).toMatch(/iState : INT;[\s\S]*iState := iState \+ 1;/);
    const fbB = await text("FB_B");
    expect(fbB).toMatch(/iCurrentState : INT;/);
    expect(fbB).toMatch(/iCurrentState := iCurrentState \+ 2;\s*fbInner\(iState := iCurrentState\);/);
    expect(await text("PLC_PRG")).toMatch(/fbA\(iState := 1\);[\s\S]*i := fbA\.iState \+ fbB\.iCurrentState;/);
    await builds();
  }, LONG);

  it("remaps the Modbus channel when the mapped GVL variable is renamed, and the build passes", async () => {
    await ok("find_references", { name: "wReg0" }); // in the log: how CODESYS reports a GVL variable and its I/O use
    const r = await ok("rename_symbol", { kind: "variable", owner: "GVL_IO", name: "wReg0", newName: "wRegister0" });
    expect(r).toMatch(/Remapped 1 I\/O channel\(s\) on 1 device\(s\): \S+ Application\.GVL_IO\.wReg0 -> Application\.GVL_IO\.wRegister0/);
    expect(await ok("get_devices")).toMatch(/GVL_IO\.wRegister0/);
    await builds();
  }, LONG);

  it("renames the FB in the folder itself", async () => {
    const r = await ok("rename_symbol", { kind: "pou", owner: "FB_A", newName: "FB_Alpha" });
    expect(r).toMatch(/Renamed Folder1\/FB_A to FB_Alpha/);
    expect(await ok("get_project_tree")).toMatch(/Folder1 +\[folder\]\s+FB_Alpha +\[function_block\]/);
    expect(await text("PLC_PRG")).toMatch(/fbA : FB_Alpha;/);
    expect(await text("FB_B")).toMatch(/fbInner : FB_Alpha;/);
    await builds();
  }, LONG);

  it("is an error, not a 'Renamed' line, when there is nothing to rename", async () => {
    const r = await call("rename_symbol", { kind: "variable", owner: "FB_Nope", name: "iFoo", newName: "x" });
    expect(r.isError).toBe(true);
    const s = await call("rename_symbol", { kind: "variable", owner: "FB_B", name: "iNope", newName: "x" });
    expect(s.isError).toBe(true);
  }, LONG);

  // #23: many renames in one call, a dry run, and undo when the build gets new errors.
  const BATCH = [
    { kind: "variable", owner: "FB_Batch", name: "i1", newName: "iFirst" },
    { kind: "variable", owner: "FB_Batch", name: "i2", newName: "iSecond" },
    { kind: "variable", owner: "FB_Batch", name: "i3", newName: "iThird" },
    { kind: "variable", owner: "GVL_B", name: "bA", newName: "xA" },
    { kind: "variable", owner: "GVL_B", name: "bB", newName: "xB" },
    { kind: "variable", owner: "GVL_B", name: "bC", newName: "xC" },
    { kind: "pou", owner: "FB_Batch", newName: "FB_Batched" },
  ];

  it("batch: a dry run lists the changes and changes nothing", async () => {
    await ok("batch", {
      calls: [
        { action: "create_object", args: { kind: "gvl", name: "GVL_B", declaration: "VAR_GLOBAL\n    bA : BOOL;\n    bB : BOOL;\n    bC : BOOL;\n    bD : BOOL;\n    bE : BOOL;\nEND_VAR" } },
        { action: "create_object", args: { kind: "function_block", name: "FB_Batch", declaration: "FUNCTION_BLOCK FB_Batch\nVAR_INPUT\n    i1 : INT;\n    i2 : INT;\n    i3 : INT;\nEND_VAR", implementation: "i1 := i2 + i3;" } },
        { action: "create_object", args: { kind: "program", name: "PRG_Batch", declaration: "PROGRAM PRG_Batch\nVAR\n    fbB : FB_Batch;\nEND_VAR", implementation: "fbB(i1 := 1, i2 := 2, i3 := 3);\nGVL_B.bA := GVL_B.bB AND GVL_B.bC AND fbB.i1 > 0;" } },
      ],
    });
    await ok("create_graphical", { name: "LD_Batch", declaration: "PROGRAM LD_Batch\nVAR\nEND_VAR", ladder: { rungs: [{ when: "GVL_B.bD", then: [{ coil: "GVL_B.bE" }] }] } });
    await ok("configure_task", { name: "MainTask", add_calls: ["PRG_Batch", "LD_Batch"] });
    await builds();
    const r = await ok("rename_symbol", { renames: BATCH, dry_run: true });
    expect(r).toMatch(/^Dry run, nothing was changed\./);
    expect(r).toMatch(/PRG_Batch: decl L3 FB_Batch -> FB_Batched \| impl L1 i1 -> iFirst, i2 -> iSecond, i3 -> iThird; L2 bA -> xA, bB -> xB, bC -> xC, i1 -> iFirst/);
    expect(await text("PRG_Batch")).toMatch(/fbB\(i1 := 1, i2 := 2, i3 := 3\);/);
  }, LONG);

  it("batch: seven renames in one call, checked by a build, much faster than one call each", async () => {
    const t0 = Date.now();
    const r = await ok("rename_symbol", { renames: BATCH, check: true });
    const ms = Date.now() - t0;
    log.push(`batch of ${BATCH.length} renames with check: ${ms} ms`);
    expect(r).toMatch(/^Renamed 7 symbols\./);
    expect(r).toMatch(/Build checked: no new errors\./);
    expect(await text("PRG_Batch")).toMatch(/fbB : FB_Batched;[\s\S]*fbB\(iFirst := 1, iSecond := 2, iThird := 3\);\s*GVL_B\.xA := GVL_B\.xB AND GVL_B\.xC AND fbB\.iFirst > 0;/);
    expect(await ok("get_project_tree")).toMatch(/FB_Batched +\[function_block\]/);
    await builds();
    // For comparison: the same kind of rename, one call each.
    const t1 = Date.now();
    for (const [n, to] of [["iFirst", "iOne"], ["iSecond", "iTwo"], ["iThird", "iThree"]]) await ok("rename_symbol", { kind: "variable", owner: "FB_Batched", name: n, newName: to });
    log.push(`3 single renames: ${Date.now() - t1} ms`);
    await builds();
  }, LONG);

  it("batch: check undoes everything when the build gets new errors", async () => {
    // LD_Batch uses GVL_B.bD in a ladder body, which a rename can't change: the build breaks, so it's all undone.
    const r = await call("rename_symbol", { renames: [{ kind: "variable", owner: "GVL_B", name: "bD", newName: "xD" }, { kind: "variable", owner: "GVL_B", name: "bE", newName: "xE" }], check: true });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/new error\(s\) after the renames, so everything was undone/);
    expect(await text("GVL_B")).toMatch(/bD : BOOL;\s*bE : BOOL;/);
    await builds();
  }, LONG);

  it("batch: a channel mapped through two renamed variables gets both new names", async () => {
    await ok("batch", {
      calls: [
        { action: "create_object", args: { kind: "dut", name: "ST_Io2", declaration: "TYPE ST_Io2 :\nSTRUCT\n    wA : WORD;\n    wB : WORD;\nEND_STRUCT\nEND_TYPE" } },
        { action: "create_object", args: { kind: "function_block", name: "FB_Io2", declaration: "FUNCTION_BLOCK FB_Io2\nVAR\n    stRec : ST_Io2;\nEND_VAR", implementation: "stRec.wB := stRec.wA;" } },
        { action: "create_object", args: { kind: "program", name: "PRG_Io2", declaration: "PROGRAM PRG_Io2\nVAR\n    fbIo : FB_Io2;\nEND_VAR", implementation: "fbIo();" } },
      ],
    });
    await ok("configure_task", { name: "MainTask", add_calls: ["PRG_Io2"] });
    const eth = /^\s*(\S*Ethernet\S*)/m.exec(await ok("get_devices", { io: false }))?.[1];
    const params = await ok("device_parameters", { device: `/PLCWinNT/${eth}/MB_Server`, channels: true, depth: 1 });
    const key = /^\s+(c\d+\/\d+\/\S+)\s+.*\[2\] \[input channel\]/m.exec(params)?.[1];
    expect(key, params).toBeTruthy();
    await ok("configure_device", { device: `/PLCWinNT/${eth}/MB_Server`, mappings: [{ channel: key, variable: "Application.PRG_Io2.fbIo.stRec.wA" }] });
    await builds();
    const r = await ok("rename_symbol", {
      renames: [
        { kind: "variable", owner: "PRG_Io2", name: "fbIo", newName: "fbIn" },
        { kind: "variable", owner: "FB_Io2", name: "stRec", newName: "stR" },
      ],
      check: true,
    });
    expect(r).toMatch(/Application\.PRG_Io2\.fbIo\.stRec\.wA -> Application\.PRG_Io2\.fbIn\.stR\.wA/);
    expect(r).toMatch(/Build checked: no new errors\./);
    expect(await ok("get_devices")).toMatch(/PRG_Io2\.fbIn\.stR\.wA/);
    await builds();
  }, LONG);
});
