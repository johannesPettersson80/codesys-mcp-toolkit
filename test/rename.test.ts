/**
 * rename_symbol on a stub CODESYS that answers with cross-references as CODESYS gives them
 * (POU names without folders, in the declaration's spelling): objects in folders, an error
 * when something is left, variables of the same name in other objects, and I/O mappings
 * (issue #16).
 */
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createServer } from "../src/server.js";
import type { AppContext } from "../src/tools.js";
import { composeIoPairs, declaredType, isDeclarationRef, isReservedName, ObjectIndex, parseLocation, renameHmiPaths, useContext } from "../src/codesys/lang.js";
import { tempDir, viaCodesys } from "./helpers.js";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

interface Obj {
  kind: string;
  declaration?: string;
  implementation?: string;
}
interface Ref {
  access: string;
  flag?: string;
  visual?: boolean;
  pou: string;
  location: string;
  text: string;
}

/** A project of objects (path -> text), cross-references by name, and I/O channels. */
function stub(objects: Record<string, Obj>, xref: Record<string, Ref[]>, channels: { device: string; key: string; variable: string }[] = [], tasks: { name: string; event?: string }[] = [], builds: { severity: string; text: string; object?: string }[][] = []) {
  const writes: { path: string; declaration?: string; implementation?: string }[] = [];
  const taskChanges: { name: string; event: string }[] = [];
  /** The build flag of each cross-reference call, and how often the project was saved. */
  const xrefBuilds: boolean[] = [];
  let saves = 0;
  const renames: { path: string; new_name: string }[] = [];
  const remaps: { from: string; to: string }[][] = [];
  const folders = new Set<string>();
  for (const p of Object.keys(objects)) p.split("/").slice(0, -1).forEach((_, i, a) => folders.add(a.slice(0, i + 1).join("/")));
  const bridge = {
    async call(op: string, args: Record<string, unknown> = {}) {
      switch (op) {
        case "tree":
          return {
            application: "Application",
            nodes: [
              ...[...folders].filter((f) => !(f in objects)).map((f) => ({ path: f, name: f.split("/").pop(), kind: "folder" })),
              ...Object.entries(objects).map(([path, o]) => ({ path, name: path.split("/").pop(), kind: o.kind })),
            ],
          };
        case "lang.xref":
          xrefBuilds.push(args.build !== false);
          return { references: xref[`${args.kind}:${String(args.name).toLowerCase()}`] ?? [] };
        case "build":
          return { messages: builds.shift() ?? [] };
        case "objects.read":
          return {
            objects: (args.paths as string[]).map((p) => {
              const key = Object.keys(objects).find((k) => k.toLowerCase() === p.toLowerCase());
              return key ? { path: key, ...objects[key] } : { path: p, error: `No object '${p}' under Application.` };
            }),
          };
        case "object.write": {
          const a = args as { path: string; declaration?: string; implementation?: string };
          writes.push(a);
          if (a.declaration !== undefined) objects[a.path]!.declaration = a.declaration;
          if (a.implementation !== undefined) objects[a.path]!.implementation = a.implementation;
          return {};
        }
        case "object.rename":
          renames.push(args as { path: string; new_name: string });
          return {};
        case "devices.remap": {
          const pairs = args.pairs as { from: string; to: string }[];
          remaps.push(pairs);
          const changed = [];
          for (const c of channels)
            for (const p of pairs)
              if (c.variable.toLowerCase().startsWith(p.from.toLowerCase()) && !/[A-Za-z0-9_]/.test(c.variable[p.from.length] ?? "")) {
                changed.push({ device: c.device, key: c.key, from: c.variable, to: p.to + c.variable.slice(p.from.length) });
                break;
              }
          return { changed };
        }
        case "project.save":
          saves++;
          return {};
        case "tasks.list":
          return { tasks };
        case "task.configure":
          taskChanges.push(args as { name: string; event: string });
          return {};
        default:
          throw new Error(`stub: no ${op}`);
      }
    },
    health: () => ({}),
    waitReady: async () => true,
    stop: async () => undefined,
  };
  return {
    bridge,
    writes,
    renames,
    remaps,
    objects,
    taskChanges,
    xrefBuilds,
    get saves() {
      return saves;
    },
  };
}

async function rename(s: ReturnType<typeof stub>, args: Record<string, unknown>, project = "X.project") {
  const ctx = { bridge: s.bridge as unknown as AppContext["bridge"], autosave: false, workspace: tempDir(), startWaitMs: 0, project: { path: project } } as AppContext;
  const server = createServer(ctx);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(b);
  const r = (await client.callTool(viaCodesys("rename_symbol", args))) as { content: { text: string }[]; isError?: boolean };
  await client.close();
  return { text: r.content.map((c) => c.text).join("\n"), isError: !!r.isError };
}

/**
 * The cross-references CODESYS gives for every variable called `name` in the objects: each use in
 * their texts, a declaration where a ':' follows (the fixtures have no comments).
 */
function scan(objects: Record<string, Obj>, name: string): Ref[] {
  const out: Ref[] = [];
  for (const [path, o] of Object.entries(objects))
    for (const [part, text] of [["Decl", o.declaration], ["Impl", o.implementation]] as const)
      (text ?? "").split("\n").forEach((l, i) => {
        if (part === "Decl" && i === 0) return; // the header
        for (const m of l.matchAll(new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`, "gi"))) {
          const rest = l.slice(m.index + m[0].length);
          // A variable (a : INT) or an enum value (MCS := 1): CODESYS gives both as a declaration.
          const decl = part === "Decl" && (/^\s*(,|:(?!=))/.test(rest) || (o.kind === "dut" && /^\s*(:=|$)/.test(rest)));
          out.push(ref(path.replace(/\//g, "."), i + 1, m.index + 1, part, decl ? "Declaration" : "Read"));
        }
      });
  return out;
}
async function renameIn(objects: Record<string, Obj>, owner: string, name: string, newName: string) {
  const s = stub(objects, { [`variable:${name.toLowerCase()}`]: scan(objects, name) });
  return { s, r: await rename(s, { kind: "variable", owner, name, newName }) };
}

const ref = (pou: string, line: number, col: number, part: "Decl" | "Impl", access = part === "Decl" ? "Declaration" : "Read", text = ""): Ref => ({ access, pou, location: `Line ${line}, Column ${col} (${part})`, text });

describe("the object index", () => {
  it("finds objects in folders by the names cross-references use, in any case", () => {
    const idx = new ObjectIndex([
      { path: "Folder1", name: "Folder1", kind: "folder" },
      { path: "Folder1/Sub", name: "Sub", kind: "folder" },
      { path: "Folder1/Sub/FB_A", name: "FB_A", kind: "pou" },
      { path: "Folder1/Sub/FB_A/Start", name: "Start", kind: "method" },
      { path: "GVL_IO", name: "GVL_IO", kind: "gvl" },
    ]);
    expect(idx.find("Fb_A")?.path).toBe("Folder1/Sub/FB_A");
    expect(idx.find("FB_A.Start")?.path).toBe("Folder1/Sub/FB_A/Start");
    expect(idx.find("folder1/sub/fb_a")?.path).toBe("Folder1/Sub/FB_A");
    expect(idx.find("Folder1/FB_A")?.path).toBe("Folder1/Sub/FB_A");
    expect(idx.find("gvl_io")?.path).toBe("GVL_IO");
    expect(idx.find("FB_Nope")).toBeUndefined();
  });

  it("reads what stands in front of a use, and a declared type", () => {
    expect(useContext("x := iFoo + 1;", 1, 6, "iFoo")).toEqual({ how: "plain" });
    expect(useContext("y := fbA.iFoo;", 1, 10, "iFoo")).toEqual({ how: "member", chain: "fbA" });
    expect(useContext("y := GVL_IO.fbA.iFoo;", 1, 17, "iFoo")).toEqual({ how: "member", chain: "GVL_IO.fbA" });
    expect(useContext("fbA(xGo := TRUE,\n    iFoo := 3);", 2, 5, "iFoo")).toEqual({ how: "argument", chain: "fbA" });
    expect(useContext("iFoo := 3;", 1, 1, "iFoo")).toEqual({ how: "plain" });
    expect(useContext("y := afb[2].iFoo;", 1, 13, "iFoo")).toEqual({ how: "member", chain: "afb" });
    expect(useContext("y := GVL.aSt[i + 1].fbX.iFoo;", 1, 25, "iFoo")).toEqual({ how: "member", chain: "GVL.aSt.fbX" });
    expect(useContext("THIS^.iFoo := 1;", 1, 7, "iFoo")).toEqual({ how: "member", chain: "THIS" });
    expect(useContext("y := GetFb().iFoo;", 1, 14, "iFoo")).toEqual({ how: "member" });
    expect(useContext("afb[i](iFoo := 1);", 1, 8, "iFoo")).toEqual({ how: "argument", chain: "afb" });
    expect(useContext("VAR\n    fbA : FB_A := (iFoo := 1);\nEND_VAR", 2, 20, "iFoo")).toEqual({ how: "argument", chain: "FB_A" });
    expect(useContext("a : ARRAY[0..iFoo] OF INT;", 1, 14, "iFoo")).toEqual({ how: "plain" });
    expect(useContext("x := 1; (* fbA.iFoo *) iFoo := 2;", 1, 24, "iFoo")).toEqual({ how: "plain" });
    expect(declaredType("VAR\n    a, fbA : Lib.FB_A; // the pump\nEND_VAR", "fbA")).toBe("fb_a");
    expect(declaredType("VAR\n    fbAlt : FB_B;\nEND_VAR", "fbA")).toBeUndefined();
  });
});

describe("rename_symbol", () => {
  const folder = () =>
    stub(
      {
        "Folder1/FB_A": { kind: "pou", declaration: "FUNCTION_BLOCK FB_A\nVAR\n    iFoo : DWORD;\nEND_VAR", implementation: "iFoo := iFoo + 1;" },
        "Folder1/PRG_Main": { kind: "pou", declaration: "PROGRAM PRG_Main\nVAR\n    fbA : FB_A;\n    d : DWORD;\nEND_VAR", implementation: "fbA();\nd := fbA.iFoo;" },
      },
      { "variable:ifoo": [ref("Fb_A", 3, 5, "Decl"), ref("Fb_A", 1, 1, "Impl", "Write"), ref("Fb_A", 1, 9, "Impl"), ref("PRG_Main", 2, 10, "Impl")] },
    );

  it("renames a variable of a POU in a folder, given the bare name or the path", async () => {
    for (const owner of ["FB_A", "Folder1/FB_A", "fb_a"]) {
      const s = folder();
      const r = await rename(s, { kind: "variable", owner, name: "iFoo", newName: "dwFoo" });
      expect(r.isError, r.text).toBe(false);
      expect(r.text).toMatch(/Renamed Folder1\/FB_A\.iFoo to dwFoo: 4 occurrence\(s\) in 2 object\(s\)/);
      expect(s.objects["Folder1/FB_A"]!.implementation).toBe("dwFoo := dwFoo + 1;");
      expect(s.objects["Folder1/PRG_Main"]!.implementation).toBe("fbA();\nd := fbA.dwFoo;");
    }
  });

  it("is an error, so a batch stops, when it changes nothing or skips an object", async () => {
    const none = await rename(folder(), { kind: "variable", owner: "FB_Nope", name: "iFoo", newName: "dwFoo" });
    expect(none.isError).toBe(true);
    expect(none.text).toMatch(/There is no object 'FB_Nope'/);
    const s = folder();
    const graphical = stub(
      { ...s.objects, "Folder1/CFC_Use": { kind: "pou", declaration: "PROGRAM CFC_Use\nVAR\n    fbA : FB_A;\nEND_VAR" } },
      { "variable:ifoo": [ref("Fb_A", 3, 5, "Decl"), ref("CFC_Use", 1, 1, "Impl")] },
    );
    const r = await rename(graphical, { kind: "variable", owner: "FB_A", name: "iFoo", newName: "dwFoo" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Not changed \(do these by hand\): Folder1\/CFC_Use \(graphical body\)/);
    expect(r.text).toMatch(/Renamed Folder1\/FB_A\.iFoo to dwFoo: 1 occurrence/);
  });

  const sharedObjects = () => ({
    FB_A: { kind: "pou", declaration: "FUNCTION_BLOCK FB_A\nVAR_INPUT\n    iCurrentState : INT;\nEND_VAR", implementation: "iCurrentState := iCurrentState + 1;" },
    FB_B: { kind: "pou", declaration: "FUNCTION_BLOCK FB_B\nVAR\n    iCurrentState : INT;\n    fbInner : FB_A;\nEND_VAR", implementation: "iCurrentState := 2;\nfbInner(iCurrentState := iCurrentState);" },
    PLC_PRG: {
      kind: "pou",
      declaration: "PROGRAM PLC_PRG\nVAR\n    fbA : FB_A;\n    fbB : FB_B;\n    i : INT;\nEND_VAR",
      implementation: "fbA(iCurrentState := 1);\nfbB();\ni := fbA.iCurrentState + fbB.iCurrentState;",
    },
  });
  const sharedRefs = () => [
    ref("FB_A", 3, 5, "Decl"),
    ref("FB_A", 1, 1, "Impl", "Write"),
    ref("FB_A", 1, 18, "Impl"),
    ref("FB_B", 3, 5, "Decl"),
    ref("FB_B", 1, 1, "Impl", "Write"),
    ref("FB_B", 2, 9, "Impl", "Write"), // fbInner(iCurrentState := ...): FB_A's input
    ref("FB_B", 2, 26, "Impl"), // ... := iCurrentState: FB_B's own
    ref("PLC_PRG", 1, 5, "Impl", "Write"), // fbA(iCurrentState := 1)
    ref("PLC_PRG", 3, 10, "Impl"), // fbA.iCurrentState
    ref("PLC_PRG", 3, 30, "Impl"), // fbB.iCurrentState
  ];

  it("renames only the owner's variable when another FB declares one of the same name", async () => {
    const s = stub(sharedObjects(), { "variable:icurrentstate": sharedRefs() });
    const r = await rename(s, { kind: "variable", owner: "FB_A", name: "iCurrentState", newName: "iState" });
    expect(r.isError, r.text).toBe(false);
    expect(s.objects.FB_A!.declaration).toContain("iState : INT;");
    expect(s.objects.FB_A!.implementation).toBe("iState := iState + 1;");
    // FB_B keeps its own, but the input of its FB_A instance is renamed
    expect(s.objects.FB_B!.declaration).toContain("iCurrentState : INT;");
    expect(s.objects.FB_B!.implementation).toBe("iCurrentState := 2;\nfbInner(iState := iCurrentState);");
    expect(s.objects.PLC_PRG!.implementation).toBe("fbA(iState := 1);\nfbB();\ni := fbA.iState + fbB.iCurrentState;");
    expect(r.text).toMatch(/6 occurrence\(s\) in 3 object\(s\)/);
  });

  it("follows an array element, and refuses, changing nothing, when a use can't be told apart", async () => {
    const o = sharedObjects();
    o.PLC_PRG.declaration = "PROGRAM PLC_PRG\nVAR\n    afb : ARRAY[1..2] OF FB_A;\n    i : INT;\nEND_VAR";
    o.PLC_PRG.implementation = "i := afb[1].iCurrentState;";
    const s = stub(o, { "variable:icurrentstate": [ref("FB_A", 3, 5, "Decl"), ref("FB_B", 3, 5, "Decl"), ref("PLC_PRG", 1, 13, "Impl")] });
    const r = await rename(s, { kind: "variable", owner: "FB_A", name: "iCurrentState", newName: "iState" });
    expect(r.isError, r.text).toBe(false);
    expect(s.objects.PLC_PRG!.implementation).toBe("i := afb[1].iState;");
    const p = sharedObjects();
    p.PLC_PRG.implementation = "i := GetA().iCurrentState;";
    const t = stub(p, { "variable:icurrentstate": [ref("FB_A", 3, 5, "Decl"), ref("FB_A", 1, 1, "Impl", "Write"), ref("PLC_PRG", 1, 13, "Impl")] });
    const rt = await rename(t, { kind: "variable", owner: "FB_A", name: "iCurrentState", newName: "iState" });
    expect(rt.isError).toBe(true);
    expect(rt.text).toMatch(/can't be told apart from FB_A\.iCurrentState \(nothing was changed\):\n- PLC_PRG Line 1, Column 13/);
    expect(t.writes).toEqual([]);
  });

  it("remaps the I/O channels mapped to a renamed GVL variable, keeping the index", async () => {
    const s = stub(
      { GVL_IO: { kind: "gvl", declaration: "VAR_GLOBAL\n    wFoo : ARRAY[0..3] OF WORD;\nEND_VAR" }, PLC_PRG: { kind: "pou", declaration: "PROGRAM PLC_PRG\nVAR\nEND_VAR", implementation: "GVL_IO.wFoo[0] := 1;" } },
      { "variable:wfoo": [{ access: "Declaration", pou: "GVL_IO", location: "Line 2", text: "wFoo (Declaration)" }, ref("PLC_PRG", 1, 8, "Impl", "Write"), { access: "Read", pou: "IoConfig__ErrorPou", location: "", text: "" }] },
      [
        { device: "PLC/Ethernet/MB", key: "Registers[0]", variable: "Application.GVL_IO.wFoo[3]" },
        { device: "PLC/Ethernet/MB", key: "Registers[1]", variable: "Application.GVL_IO.wFoobar" },
      ],
    );
    const r = await rename(s, { kind: "variable", owner: "GVL_IO", name: "wFoo", newName: "wBar" });
    expect(r.isError, r.text).toBe(false);
    // CODESYS gives a GVL declaration's location as just "Line 2"
    expect(s.objects.GVL_IO!.declaration).toContain("wBar : ARRAY[0..3] OF WORD;")
    expect(s.objects.PLC_PRG!.implementation).toBe("GVL_IO.wBar[0] := 1;")
    expect(s.remaps[0]).toContainEqual({ from: "Application.GVL_IO.wFoo", to: "Application.GVL_IO.wBar" });
    expect(r.text).toMatch(/Remapped 1 I\/O channel\(s\) on 1 device\(s\): PLC\/Ethernet\/MB Application\.GVL_IO\.wFoo\[3\] -> Application\.GVL_IO\.wBar\[3\]/);
  });

  it("says so, as an error, when the I/O configuration uses the name but no mapping matched", async () => {
    const s = stub(
      { GVL_IO: { kind: "gvl", declaration: "VAR_GLOBAL\n    wFoo : WORD;\nEND_VAR" } },
      { "variable:wfoo": [ref("GVL_IO", 2, 5, "Decl"), { access: "Read", pou: "IoConfig__ErrorPou", location: "", text: "" }] },
    );
    const r = await rename(s, { kind: "variable", owner: "GVL_IO", name: "wFoo", newName: "wBar" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/no channel mapping matched/);
  });

  // Issue #16 follow-up (6, 7, 8): what CODESYS's cross-references leave out or report without a location.
  it("renames a constant in array and STRING bounds, which the cross-references leave out", async () => {
    const s = stub(
      {
        GVL_X: { kind: "gvl", declaration: "VAR_GLOBAL CONSTANT\n    c_iMax : INT := 4;\nEND_VAR" },
        FB_C: { kind: "pou", declaration: "FUNCTION_BLOCK FB_C\nVAR CONSTANT\n    c_iLen : INT := 3;\nEND_VAR\nVAR\n    aBuf : ARRAY[0..c_iLen - 1] OF INT;\n    aG : ARRAY[0..GVL_X.c_iMax - 1] OF INT; // c_iMax\n    s : STRING(GVL_X.c_iMax);\nEND_VAR", implementation: "aG[0] := GVL_X.c_iMax;" },
        FB_D: { kind: "pou", declaration: "FUNCTION_BLOCK FB_D\nVAR\n    c_iMax : INT;\n    a : ARRAY[0..c_iMax] OF INT;\nEND_VAR", implementation: "" },
      },
      { "variable:c_imax": [{ access: "Declaration", pou: "GVL_X", location: "Line 2", text: "c_iMax (Declaration)" }, ref("FB_C", 1, 16, "Impl")] },
    );
    const r = await rename(s, { kind: "variable", owner: "GVL_X", name: "c_iMax", newName: "c_iMaxItems" });
    expect(r.isError, r.text).toBe(false);
    expect(s.objects.FB_C!.declaration).toContain("aG : ARRAY[0..GVL_X.c_iMaxItems - 1] OF INT; // c_iMax");
    expect(s.objects.FB_C!.declaration).toContain("s : STRING(GVL_X.c_iMaxItems);");
    expect(s.objects.FB_C!.implementation).toBe("aG[0] := GVL_X.c_iMaxItems;");
    // FB_D's own c_iMax is another variable.
    expect(s.objects.FB_D!.declaration).toContain("a : ARRAY[0..c_iMax] OF INT;");
    const t = stub(
      { FB_C: { kind: "pou", declaration: "FUNCTION_BLOCK FB_C\nVAR CONSTANT\n    c_iLen : INT := 3;\nEND_VAR\nVAR\n    aBuf : ARRAY[0..c_iLen - 1] OF INT;\nEND_VAR", implementation: "aBuf[0] := c_iLen;" } },
      { "variable:c_ilen": [ref("FB_C", 3, 5, "Decl"), ref("FB_C", 1, 12, "Impl")] },
    );
    expect((await rename(t, { kind: "variable", owner: "FB_C", name: "c_iLen", newName: "c_iLength" })).isError).toBe(false);
    expect(t.objects.FB_C!.declaration).toContain("aBuf : ARRAY[0..c_iLength - 1] OF INT;");
  });

  it("updates an event task triggered by the renamed variable", async () => {
    const s = stub(
      { GVL_X: { kind: "gvl", declaration: "VAR_GLOBAL\n    xTrigger : BOOL;\nEND_VAR" } },
      { "variable:xtrigger": [{ access: "Declaration", pou: "GVL_X", location: "Line 2", text: "xTrigger (Declaration)" }, { access: "Read", pou: "__Event__Function__EventTask", location: "", text: "GVL_X.xTrigger (Read)" }] },
      [],
      [{ name: "MainTask" }, { name: "EventTask", event: "GVL_X.xTrigger" }, { name: "Other", event: "GVL_Y.xTrigger" }],
    );
    const r = await rename(s, { kind: "variable", owner: "GVL_X", name: "xTrigger", newName: "xStartEvent" });
    expect(r.isError, r.text).toBe(false);
    expect(s.taskChanges).toEqual([{ name: "EventTask", event: "GVL_X.xStartEvent", save: false }]);
    expect(r.text).toMatch(/Task event updated: EventTask \(GVL_X\.xTrigger -> GVL_X\.xStartEvent\)/);
  });

  it("remaps a renamed struct member and a member of a nested FB instance from the mapped paths", async () => {
    const io = (text: string): Ref => ({ access: "Read", pou: "IoConfig__ErrorPou", location: "", text: `${text} (Read)` });
    const s = stub(
      {
        ST_Meas: { kind: "dut", declaration: "TYPE ST_Meas :\nSTRUCT\n    wConf : WORD;\nEND_STRUCT\nEND_TYPE" },
        ST_Other: { kind: "dut", declaration: "TYPE ST_Other :\nSTRUCT\n    wConf : WORD;\nEND_STRUCT\nEND_TYPE" },
        GVL_IO: { kind: "gvl", declaration: "VAR_GLOBAL\n    aMeas : ARRAY[0..1] OF ST_Meas;\n    stO : ST_Other;\nEND_VAR" },
      },
      { "variable:wconf": [ref("ST_Meas", 3, 5, "Decl"), ref("ST_Other", 3, 5, "Decl"), io("GVL_IO.aMeas[0].wConf"), io("GVL_IO.stO.wConf")] },
      [
        { device: "PLC/MB", key: "Registers[1]", variable: "Application.GVL_IO.aMeas[0].wConf" },
        { device: "PLC/MB", key: "Registers[2]", variable: "Application.GVL_IO.stO.wConf" },
      ],
    );
    const r = await rename(s, { kind: "variable", owner: "ST_Meas", name: "wConf", newName: "wConfidence" });
    expect(r.isError, r.text).toBe(false);
    expect(s.remaps[0]).toEqual([{ from: "Application.GVL_IO.aMeas[0].wConf", to: "Application.GVL_IO.aMeas[0].wConfidence" }]);
    expect(r.text).toMatch(/Remapped 1 I\/O channel/);
    const n = stub(
      {
        FB_Inner: { kind: "pou", declaration: "FUNCTION_BLOCK FB_Inner\nVAR_OUTPUT\n    iX : INT;\nEND_VAR", implementation: "" },
        FB_A: { kind: "pou", declaration: "FUNCTION_BLOCK FB_A\nVAR\n    fbInner : FB_Inner;\nEND_VAR", implementation: "fbInner();" },
        PLC_PRG: { kind: "pou", declaration: "PROGRAM PLC_PRG\nVAR\n    fbA : FB_A;\nEND_VAR", implementation: "fbA();" },
      },
      { "variable:ix": [ref("FB_Inner", 3, 5, "Decl"), io("PLC_PRG.fbA.fbInner.iX")] },
      [{ device: "PLC/MB", key: "Registers[0]", variable: "Application.PLC_PRG.fbA.fbInner.iX" }],
    );
    const rn = await rename(n, { kind: "variable", owner: "FB_Inner", name: "iX", newName: "iCount" });
    expect(rn.isError, rn.text).toBe(false);
    expect(n.remaps[0]).toEqual([{ from: "Application.PLC_PRG.fbA.fbInner.iX", to: "Application.PLC_PRG.fbA.fbInner.iCount" }]);
  });

  it("refuses a name CODESYS reserves, in any case, before anything changes (#16, 10)", async () => {
    for (const newName of ["sT", "ST", "r", "Max", "end_var", "WORD"]) {
      const s = folder();
      const r = await rename(s, { kind: "variable", owner: "FB_A", name: "iFoo", newName });
      expect(r.isError, newName).toBe(true);
      expect(r.text).toMatch(new RegExp(`CODESYS reserves ${newName.toUpperCase()} \\(a keyword, operator or type name\\)\\. Nothing was changed`));
      expect(s.writes).toEqual([]);
    }
    expect(isReservedName("sTime")).toBe(false);
    expect(isReservedName("JMP")).toBe(false); // CODESYS accepts it
    expect((await rename(folder(), { kind: "variable", owner: "FB_A", name: "iFoo", newName: "sT1" })).isError).toBe(false);
  });

  // Issue #16 follow-up (1-5, 9): the owner's uses only, also when no other object declares the name, and inside the owner.
  it("leaves a library FB parameter of the same name alone", async () => {
    const { s, r } = await renameIn(
      {
        FB_A: { kind: "pou", declaration: "FUNCTION_BLOCK FB_A\nVAR_IN_OUT\n    Axis : AXIS_REF_SM3;\nEND_VAR\nVAR\n    fbPower : MC_Power;\nEND_VAR", implementation: "fbPower(Axis := Axis, Enable := TRUE);" },
        PLC_PRG: { kind: "pou", declaration: "PROGRAM PLC_PRG\nVAR\n    fbPow : MC_Power;\n    afbStop : ARRAY[0..1] OF MC_Stop;\n    fbA : FB_A;\nEND_VAR", implementation: "fbPow(Axis := Drive1);\nafbStop[0](Axis := Drive1);\nfbA(Axis := Drive1);" },
      },
      "FB_A",
      "Axis",
      "io_Axis",
    );
    expect(r.isError, r.text).toBe(false);
    expect(s.objects.FB_A!.declaration).toContain("io_Axis : AXIS_REF_SM3;");
    expect(s.objects.FB_A!.implementation).toBe("fbPower(Axis := io_Axis, Enable := TRUE);");
    expect(s.objects.PLC_PRG!.implementation).toBe("fbPow(Axis := Drive1);\nafbStop[0](Axis := Drive1);\nfbA(io_Axis := Drive1);");
  });

  it("leaves an enum literal and a global name of the same name alone", async () => {
    const e = await renameIn(
      {
        FB_A: { kind: "pou", declaration: "FUNCTION_BLOCK FB_A\nVAR\n    mcs : INT;\n    eSys : SMC_COORD_SYSTEM;\nEND_VAR", implementation: "mcs := 1;\neSys := SMC_COORD_SYSTEM.MCS;" },
        E_Sys: { kind: "dut", declaration: "TYPE E_Sys :\n(\n    ACS := 0,\n    MCS := 1\n);\nEND_TYPE" },
        PLC_PRG: { kind: "pou", declaration: "PROGRAM PLC_PRG\nVAR\n    e : SMC_COORD_SYSTEM;\n    e2 : E_Sys;\nEND_VAR", implementation: "e := SMC_COORD_SYSTEM.MCS;\ne2 := E_Sys.MCS;" },
      },
      "FB_A",
      "mcs",
      "_iMcs",
    );
    expect(e.r.isError, e.r.text).toBe(false);
    expect(e.s.objects.FB_A!.implementation).toBe("_iMcs := 1;\neSys := SMC_COORD_SYSTEM.MCS;");
    expect(e.s.objects.PLC_PRG!.implementation).toBe("e := SMC_COORD_SYSTEM.MCS;\ne2 := E_Sys.MCS;");
    expect(e.s.objects.E_Sys!.declaration).toContain("MCS := 1");
    // TrackLeft is also a global axis in the device tree: not in any declaration of the project.
    const g = await renameIn(
      {
        FB_Track: { kind: "pou", declaration: "FUNCTION_BLOCK FB_Track\nVAR_INPUT\n    TrackLeft : BOOL;\nEND_VAR", implementation: "IF TrackLeft THEN\nEND_IF" },
        PLC_PRG: {
          kind: "pou",
          declaration: "PROGRAM PLC_PRG\nVAR\n    fbT : FB_Track;\n    fbPow : MC_Power;\n    r : LREAL;\nEND_VAR",
          implementation: "fbT(TrackLeft := TrackLeft.bRegulatorOn);\nfbPow(Axis := TrackLeft);\nr := TrackLeft.fActPosition;",
        },
      },
      "FB_Track",
      "TrackLeft",
      "i_xTrackLeft",
    );
    expect(g.r.isError, g.r.text).toBe(false);
    expect(g.s.objects.FB_Track!.implementation).toBe("IF i_xTrackLeft THEN\nEND_IF");
    expect(g.s.objects.PLC_PRG!.implementation).toBe("fbT(i_xTrackLeft := TrackLeft.bRegulatorOn);\nfbPow(Axis := TrackLeft);\nr := TrackLeft.fActPosition;");
  });

  it("leaves a struct member and another FB's argument of the same name alone inside the owner", async () => {
    const m = await renameIn(
      {
        ST_Rec: { kind: "dut", declaration: "TYPE ST_Rec :\nSTRUCT\n    sTime : STRING;\nEND_STRUCT\nEND_TYPE" },
        FB_A: { kind: "pou", declaration: "FUNCTION_BLOCK FB_A\nVAR\n    sTime : STRING;\n    arr : ARRAY[0..1] OF ST_Rec;\n    i : INT;\nEND_VAR", implementation: "sTime := 'x';\narr[i].sTime := sTime;" },
      },
      "FB_A",
      "sTime",
      "_sTime",
    );
    expect(m.r.isError, m.r.text).toBe(false);
    expect(m.s.objects.FB_A!.implementation).toBe("_sTime := 'x';\narr[i].sTime := _sTime;");
    expect(m.s.objects.ST_Rec!.declaration).toContain("    sTime : STRING;");
    const a = await renameIn(
      {
        FB_Other: { kind: "pou", declaration: "FUNCTION_BLOCK FB_Other\nVAR_INPUT\n    i_uDistanceLeft : UINT;\nEND_VAR", implementation: "" },
        FB_A: { kind: "pou", declaration: "FUNCTION_BLOCK FB_A\nVAR_INPUT\n    i_uDistanceLeft : UINT;\nEND_VAR\nVAR\n    fbOther : FB_Other;\nEND_VAR", implementation: "fbOther(i_uDistanceLeft := i_uDistanceLeft);" },
      },
      "FB_A",
      "i_uDistanceLeft",
      "i_uDistLeft",
    );
    expect(a.r.isError, a.r.text).toBe(false);
    expect(a.s.objects.FB_A!.implementation).toBe("fbOther(i_uDistanceLeft := i_uDistLeft);");
    expect(a.s.objects.FB_Other!.declaration).toContain("i_uDistanceLeft : UINT;");
  });

  it("renames through an instance the FB declares, used in its method, and in derived FBs", async () => {
    const i = await renameIn(
      {
        FB_X: { kind: "pou", declaration: "FUNCTION_BLOCK FB_X\nVAR_INPUT\n    i_y : INT;\nEND_VAR", implementation: "" },
        FB_A: { kind: "pou", declaration: "FUNCTION_BLOCK FB_A\nVAR\n    _fbX : FB_X;\nEND_VAR", implementation: "_Method();" },
        "FB_A/_Method": { kind: "method", declaration: "METHOD _Method : BOOL\nVAR_INPUT\nEND_VAR", implementation: "_fbX.i_y := 1;\n_fbX(i_y := 2);" },
      },
      "FB_X",
      "i_y",
      "i_iY",
    );
    expect(i.r.isError, i.r.text).toBe(false);
    expect(i.s.objects["FB_A/_Method"]!.implementation).toBe("_fbX.i_iY := 1;\n_fbX(i_iY := 2);");
    const d = await renameIn(
      {
        FB_Base: { kind: "pou", declaration: "FUNCTION_BLOCK FB_Base\nVAR_OUTPUT\n    iCount : INT;\nEND_VAR", implementation: "THIS^.iCount := 0;" },
        FB_Derived: { kind: "pou", declaration: "FUNCTION_BLOCK FB_Derived EXTENDS FB_Base\nVAR\nEND_VAR", implementation: "iCount := iCount + 1;" },
        PLC_PRG: { kind: "pou", declaration: "PROGRAM PLC_PRG\nVAR\n    fbD : FB_Derived;\n    iCount : INT;\nEND_VAR", implementation: "iCount := fbD.iCount;" },
      },
      "FB_Base",
      "iCount",
      "_iCount",
    );
    expect(d.r.isError, d.r.text).toBe(false);
    expect(d.s.objects.FB_Base!.implementation).toBe("THIS^._iCount := 0;");
    expect(d.s.objects.FB_Derived!.implementation).toBe("_iCount := _iCount + 1;");
    expect(d.s.objects.PLC_PRG!.implementation).toBe("iCount := fbD._iCount;");
  });

  it("says, as an error, which visualization elements still bind the old name, and leaves another type's member alone", async () => {
    // As CODESYS SP21 reports them: the visualization's Update, an element id, the bound path.
    const visu = (id: number, path: string): Ref => ({ access: "Read", pou: "Visu_Overview.Update", location: `Element ID ${id}`, text: `${path} (Read)` });
    const s = stub(sharedObjects(), { "variable:icurrentstate": [...sharedRefs(), visu(8, "PLC_PRG.fbA.iCurrentState"), visu(11, "PLC_PRG.fbA.iCurrentState"), visu(11, "PLC_PRG.fbA.iCurrentState"), visu(12, "PLC_PRG.fbB.iCurrentState")] });
    const r = await rename(s, { kind: "variable", owner: "FB_A", name: "iCurrentState", newName: "iState" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Renamed FB_A\.iCurrentState to iState: 6 occurrence\(s\)/);
    expect(r.text).toMatch(/Not changed \(do these by hand\): Visu_Overview \(visualization elements 8, 11\)\./);
    expect(r.text).not.toMatch(/\b12\b/);
  });

  it("rewrites the owner's paths in the HMI spec, in any string, and leaves other types' members alone", async () => {
    const owns = async (prefix: string[]) => (prefix.join(".") === "PLC_PRG.fbA" ? true : prefix.join(".") === "PLC_PRG.fbB" ? false : undefined);
    const r = await renameHmiPaths(
      [{ name: "Main", title: "PLC_PRG.fbA.iState shown", widgets: [{ type: "value", value: "PLC_PRG.fbA.iState" }, { type: "value", value: "PLC_PRG.fbB.iState" }, { type: "buttons", items: [{ label: "Ack", variable: "@ack:PLC_PRG.fbA.iState" }] }, { type: "value", value: "GetIt.iState" }, { type: "frame", params: { v: "PLC_PRG.fbA.iState[2]" } }] }],
      "variable",
      "iState",
      "iMode",
      owns,
    );
    expect(r.data).toEqual([{ name: "Main", title: "PLC_PRG.fbA.iMode shown", widgets: [{ type: "value", value: "PLC_PRG.fbA.iMode" }, { type: "value", value: "PLC_PRG.fbB.iState" }, { type: "buttons", items: [{ label: "Ack", variable: "@ack:PLC_PRG.fbA.iMode" }] }, { type: "value", value: "GetIt.iState" }, { type: "frame", params: { v: "PLC_PRG.fbA.iMode[2]" } }] }]);
    expect(r.unclear).toEqual(["GetIt.iState"]);
    const pou = await renameHmiPaths({ value: "PLC_PRG.x", other: "PRG_B.PLC_PRG.x", label: "PLC_PRG" }, "pou", "PLC_PRG", "PRG_Main", owns);
    expect(pou.data).toEqual({ value: "PRG_Main.x", other: "PRG_B.PLC_PRG.x", label: "PLC_PRG" });
  });

  it("updates hmi.json on a rename; a generated page that still binds the old name is a note, a hand-made one an error", async () => {
    const dir = tempDir();
    const hmiFile = join(dir, "X.hmi.json");
    const visu = (pou: string, id: number, path: string): Ref => ({ access: "Read", pou: `${pou}.Update`, location: `Element ID ${id}`, text: `${path} (Read)` });
    const spec = { version: 1, screens: [{ name: "Overview", widgets: [{ type: "buttons", items: [{ label: "Go", variable: "PLC_PRG.fbA.iCurrentState" }] }, { type: "value", value: "PLC_PRG.fbB.iCurrentState" }] }], translations: { de: { Go: "Los" } } };
    writeFileSync(hmiFile, JSON.stringify(spec));
    const s = stub(sharedObjects(), { "variable:icurrentstate": [...sharedRefs(), visu("Visu_Overview", 8, "PLC_PRG.fbA.iCurrentState")] });
    const r = await rename(s, { kind: "variable", owner: "FB_A", name: "iCurrentState", newName: "iState" }, join(dir, "X.project"));
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toMatch(/HMI: 1 binding\(s\) updated in X\.hmi\.json \(PLC_PRG\.fbA\.iCurrentState -> PLC_PRG\.fbA\.iState\)\. Run hmi_export_codesys: Visu_Overview still binds the old name/);
    const after = JSON.parse(readFileSync(hmiFile, "utf8"));
    expect(after.screens[0].widgets[0].items[0].variable).toBe("PLC_PRG.fbA.iState");
    expect(after.screens[0].widgets[1].value).toBe("PLC_PRG.fbB.iCurrentState");
    expect(after.translations).toEqual({ de: { Go: "Los" } });
    // A visualization that isn't one of the spec's pages is changed by hand: still an error.
    writeFileSync(hmiFile, JSON.stringify(spec));
    const t = stub(sharedObjects(), { "variable:icurrentstate": [...sharedRefs(), visu("Visu_Hand", 5, "PLC_PRG.fbA.iCurrentState")] });
    const rt = await rename(t, { kind: "variable", owner: "FB_A", name: "iCurrentState", newName: "iState" }, join(dir, "X.project"));
    expect(rt.isError).toBe(true);
    expect(rt.text).toMatch(/Not changed \(do these by hand\): Visu_Hand \(visualization element 5\)\./);
  });

  it("renames a POU in a folder", async () => {
    const s = stub(
      { "Lib/FB_Pump": { kind: "pou", declaration: "FUNCTION_BLOCK FB_Pump\nVAR\nEND_VAR", implementation: "" }, PLC_PRG: { kind: "pou", declaration: "PROGRAM PLC_PRG\nVAR\n    fbP : FB_Pump;\nEND_VAR", implementation: "fbP();" } },
      { "pou:fb_pump": [ref("PLC_PRG", 3, 11, "Decl", "Declaration", "FB_Pump")] },
    );
    const r = await rename(s, { kind: "pou", owner: "FB_Pump", newName: "FB_Motor" });
    expect(r.isError, r.text).toBe(false);
    expect(s.objects["Lib/FB_Pump"]!.declaration).toMatch(/^FUNCTION_BLOCK FB_Motor/);
    expect(s.objects.PLC_PRG!.declaration).toContain("fbP : FB_Motor;");
    expect(s.renames).toMatchObject([{ path: "Lib/FB_Pump", new_name: "FB_Motor" }]);
  });
});

describe("rename_symbol in a batch (#23)", () => {
  const project = () => ({
    FB_A: { kind: "pou", declaration: "FUNCTION_BLOCK FB_A\nVAR_INPUT\n    x : INT;\n    y : INT;\nEND_VAR", implementation: "x := y + 1;" },
    PLC_PRG: { kind: "pou", declaration: "PROGRAM PLC_PRG\nVAR\n    fbA : FB_A;\nEND_VAR", implementation: "fbA(x := 1, y := 2);\nfbA.x := fbA.y;" },
  });
  const batch = (objects: Record<string, Obj>, builds: { severity: string; text: string; object?: string }[][] = []) =>
    stub(objects, { "variable:x": scan(objects, "x"), "variable:y": scan(objects, "y"), "pou:fb_a": [ref("PLC_PRG", 3, 11, "Decl", "Declaration", "FB_A")] }, [], [], builds);
  const RENAMES = [
    { kind: "variable", owner: "FB_A", name: "x", newName: "xIn" },
    { kind: "variable", owner: "FB_A", name: "y", newName: "yIn" },
    { kind: "pou", owner: "FB_A", newName: "FB_Alpha" },
  ];

  it("renames everything in one pass: one write per object, one build for the cross-references, one save", async () => {
    const s = batch(project());
    const r = await rename(s, { renames: RENAMES });
    expect(r.isError, r.text).toBe(false);
    expect(s.objects.FB_A!.declaration).toBe("FUNCTION_BLOCK FB_Alpha\nVAR_INPUT\n    xIn : INT;\n    yIn : INT;\nEND_VAR");
    expect(s.objects.FB_A!.implementation).toBe("xIn := yIn + 1;");
    expect(s.objects.PLC_PRG!.declaration).toContain("fbA : FB_Alpha;");
    expect(s.objects.PLC_PRG!.implementation).toBe("fbA(xIn := 1, yIn := 2);\nfbA.xIn := fbA.yIn;");
    expect(s.writes.map((w) => w.path).sort()).toEqual(["FB_A", "PLC_PRG"]);
    expect(s.renames).toMatchObject([{ path: "FB_A", new_name: "FB_Alpha" }]);
    expect(s.xrefBuilds).toEqual([true, false, false]);
    expect(s.saves).toBe(1);
    expect(r.text).toMatch(/^Renamed 3 symbols\.\n- Renamed FB_A\.x to xIn: 4 occurrence\(s\) in 2 object\(s\)/);
  });

  it("checks every rename before anything changes", async () => {
    const s = batch(project());
    const r = await rename(s, { renames: [RENAMES[0], { kind: "variable", owner: "FB_Nope", name: "z", newName: "zz" }, { kind: "variable", owner: "FB_A", name: "y", newName: "ST" }] });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Nothing was changed: these renames can't be done:\n- FB_A\.y -> ST: ST can't be used as a name/);
    expect(s.writes).toEqual([]);
    const t = batch(project());
    const u = await rename(t, { renames: [RENAMES[0], { kind: "variable", owner: "FB_Nope", name: "z", newName: "zz" }] });
    expect(u.text).toMatch(/- FB_Nope\.z -> zz: There is no object 'FB_Nope'/);
    expect(t.writes).toEqual([]);
  });

  it("refuses renames whose order would matter, the same name twice, or two names becoming one", async () => {
    const chain = await rename(batch(project()), { renames: [{ kind: "variable", owner: "FB_A", name: "x", newName: "y" }, { kind: "variable", owner: "FB_A", name: "y", newName: "z" }] });
    expect(chain.text).toMatch(/FB_A\.x -> y: another rename of this call renames y; do these in two calls/);
    const twice = await rename(batch(project()), { renames: [RENAMES[0], { ...RENAMES[0], newName: "xOther" }] });
    expect(twice.text).toMatch(/FB_A\.x is renamed 2 times/);
    const same = await rename(batch(project()), { renames: [RENAMES[0], { ...RENAMES[1], newName: "xIn" }] });
    expect(same.text).toMatch(/FB_A\.y and FB_A\.x would both be called xIn/);
    expect([chain, twice, same].every((r) => r.isError)).toBe(true);
  });

  it("dry_run lists the changes per object and changes nothing", async () => {
    const s = batch(project());
    const r = await rename(s, { renames: RENAMES, dry_run: true });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toMatch(/^Dry run, nothing was changed\./);
    expect(r.text).toMatch(/- Would rename FB_A\.y to yIn: 4 occurrence\(s\)/);
    expect(r.text).toMatch(/ {2}PLC_PRG: decl L3 FB_A -> FB_Alpha \| impl L1 x -> xIn, y -> yIn; L2 x -> xIn, y -> yIn/);
    expect(s.writes).toEqual([]);
    expect(s.renames).toEqual([]);
    expect(s.saves).toBe(0);
    expect(s.objects.FB_A!.implementation).toBe("x := y + 1;");
  });

  it("check: undoes everything when the build has new errors", async () => {
    const s = batch(project(), [[{ severity: "Error", text: "old error", object: "PRG_Old" }], [{ severity: "Error", text: "old error", object: "PRG_Old" }, { severity: "Error", text: "Unknown type: 'FB_A'", object: "PRG_Other" }]]);
    const r = await rename(s, { renames: RENAMES, check: true });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/The build had 1 new error\(s\) after the renames, so everything was undone:\n- PRG_Other: Unknown type: 'FB_A'/);
    expect(s.objects).toEqual(project());
    expect(s.renames).toMatchObject([{ path: "FB_A", new_name: "FB_Alpha" }, { path: "FB_Alpha", new_name: "FB_A" }]);
  });

  it("check: keeps the renames when the build has no new errors", async () => {
    const s = batch(project(), [[], []]);
    const r = await rename(s, { renames: RENAMES, check: true });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toMatch(/Build checked: no new errors\.$/);
    expect(s.objects.FB_A!.implementation).toBe("xIn := yIn + 1;");
  });

  it("check: errors in a page hmi_export_codesys made don't count, errors anywhere else still undo", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "X.hmi.json"), JSON.stringify({ version: 1, screens: [{ name: "Main", widgets: [{ type: "value", value: "GVL_X.xA" }] }] }));
    const make = (after: { severity: string; text: string; object?: string }[]) =>
      stub(
        { GVL_X: { kind: "gvl", declaration: "VAR_GLOBAL\n    xA : BOOL;\nEND_VAR" } },
        { "variable:xa": [{ access: "Declaration", pou: "GVL_X", location: "Line 2", text: "xA (Declaration)" }, { access: "Read", pou: "Visu_Main.Update", location: "Element ID 3", text: "GVL_X.xA (Read)" }] },
        [],
        [],
        [[], after],
      );
    const pageError = { severity: "Error", text: "C0046: Identifier 'xA' not defined", object: "Visu_Main" };
    const s = make([pageError]);
    const r = await rename(s, { kind: "variable", owner: "GVL_X", name: "xA", newName: "xB", check: true }, join(dir, "X.project"));
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toMatch(/Run hmi_export_codesys: Visu_Main still binds the old name/);
    expect(r.text).toMatch(/Build checked: no new errors apart from 1 in the HMI page\(s\) to export again\./);
    expect(s.objects.GVL_X!.declaration).toContain("xB : BOOL;");
    // Another object's new error still undoes the rename, the page's error aside.
    const t = make([pageError, { severity: "Error", text: "C0046: Identifier 'xA' not defined", object: "PRG_Hand" }]);
    const rt = await rename(t, { kind: "variable", owner: "GVL_X", name: "xA", newName: "xB", check: true }, join(dir, "X.project"));
    expect(rt.isError).toBe(true);
    expect(rt.text).toMatch(/The build had 1 new error\(s\) after the rename, so everything was undone:\n- PRG_Hand: /);
    expect(t.objects.GVL_X!.declaration).toContain("xA : BOOL;");
  });
  it("remaps a channel through two renamed variables with both new names", async () => {
    const make = (): Record<string, Obj> => ({
      ST_Data: { kind: "dut", declaration: "TYPE ST_Data :\nSTRUCT\n    rX : REAL;\nEND_STRUCT\nEND_TYPE" },
      FB_A: { kind: "pou", declaration: "FUNCTION_BLOCK FB_A\nVAR\n    astData : ARRAY[0..1] OF ST_Data;\nEND_VAR", implementation: "astData[0].rX := 1.0;" },
      PRG_A: { kind: "pou", declaration: "PROGRAM PRG_A\nVAR\n    fbA : FB_A;\nEND_VAR", implementation: "fbA();" },
    });
    const io = (text: string): Ref => ({ access: "Read", pou: "IoConfig__ErrorPou", location: "", text: `${text} (Read)` });
    const shared = { device: "PLC/EtherCAT/Slave", key: "In 1", variable: "Application.PRG_A.fbA.astData[0].rX" };
    const run = (channels: { device: string; key: string; variable: string }[]) => {
      const objects = make();
      const s = stub(objects, { "variable:astdata": [...scan(objects, "astData"), io("PRG_A.fbA.astData")], "variable:fba": [...scan(objects, "fbA"), io("PRG_A.fbA")] }, channels);
      return rename(s, {
        renames: [
          { kind: "variable", owner: "FB_A", name: "astData", newName: "astSample" },
          { kind: "variable", owner: "PRG_A", name: "fbA", newName: "fbAcq" },
        ],
      });
    };
    const r = await run([shared, { device: "PLC/EtherCAT/Slave", key: "In 2", variable: "Application.PRG_A.fbA.astOther[0].rX" }]);
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain("Application.PRG_A.fbA.astData[0].rX -> Application.PRG_A.fbAcq.astSample[0].rX");
    expect(r.text).toContain("Application.PRG_A.fbA.astOther[0].rX -> Application.PRG_A.fbAcq.astOther[0].rX");
    // Only the shared channel: it counts for both renames, so neither is reported as left to do by hand.
    const one = await run([shared]);
    expect(one.isError, one.text).toBe(false);
    expect(one.text).not.toMatch(/Not changed/);
  });

  it("composes I/O pairs: each gets the new names of the shorter pairs in front of it, longest first", () => {
    expect(
      composeIoPairs([
        { from: "App.PRG_A", to: "App.PRG_Main" },
        { from: "App.PRG_A.fbA", to: "App.PRG_A.fbB" },
        { from: "App.PRG_A.fbA.iX", to: "App.PRG_A.fbA.iY" },
        { from: "App.PRG_A.fbAx", to: "App.PRG_A.fbAy" },
      ]),
    ).toEqual([
      { from: "App.PRG_A.fbA.iX", to: "App.PRG_Main.fbB.iY" },
      { from: "App.PRG_A.fbAx", to: "App.PRG_Main.fbAy" },
      { from: "App.PRG_A.fbA", to: "App.PRG_Main.fbB" },
      { from: "App.PRG_A", to: "App.PRG_Main" },
    ]);
  });
});

describe("cross-references in CODESYS's UI language", () => {
  // As CODESYS V3.5 SP21 gives them with its UI in Spanish (probed with a real project):
  // AccessText and Location are translated, the access flag and the (Decl)/(Impl) part are not.
  const es = (pou: string, location: string, access: string, flag: string, text = "", visual = false): Ref => ({ access, flag, visual, pou, location, text });

  it("reads a location in any language, and never takes a visualization element for a line", () => {
    expect(parseLocation("Line 3, Column 22 (Impl)")).toEqual({ line: 3, col: 22, part: "implementation" });
    expect(parseLocation("Line 2")).toEqual({ line: 2, part: "declaration" });
    expect(parseLocation("Línea 6, columna 5 (Impl)", false)).toEqual({ line: 6, col: 5, part: "implementation" });
    expect(parseLocation("Línea 23 (Decl)", false)).toEqual({ line: 23, part: "declaration" });
    expect(parseLocation("Línea 2", false)).toEqual({ line: 2, part: "declaration" });
    expect(parseLocation("Zeile 12, Spalte 3 (Impl)", false)).toEqual({ line: 12, col: 3, part: "implementation" });
    expect(parseLocation("ID de elemento 27", true)).toBeUndefined();
    expect(parseLocation("Entrada de ID de elemento 7", true)).toBeUndefined();
    // An older watcher sends no `visual`: a location without (Decl)/(Impl) is a line only in English.
    expect(parseLocation("Element ID 8")).toBeUndefined();
    expect(parseLocation("ID de elemento 27")).toBeUndefined();
    expect(parseLocation("Línea 6, columna 5 (Impl)")).toEqual({ line: 6, col: 5, part: "implementation" });
    expect(parseLocation("")).toBeUndefined();
  });

  it("tells a declaration by the access flag, and by the English text without one", () => {
    expect(isDeclarationRef({ access: "Declaración", flag: "Declarative" })).toBe(true);
    expect(isDeclarationRef({ access: "Escribir", flag: "Write" })).toBe(false);
    expect(isDeclarationRef({ access: "Declaration" })).toBe(true);
    expect(isDeclarationRef({ access: "Declaración" })).toBe(false);
  });

  it("renames a variable with the references in Spanish", async () => {
    const s = stub(
      {
        "STD/PRG_Parameters": { kind: "pou", declaration: "PROGRAM PRG_Parameters\nVAR\n    registrationOk : BOOL;\nEND_VAR", implementation: "registrationOk := TRUE;" },
      },
      { "variable:registrationok": [es("PRG_Parameters", "Línea 3 (Decl)", "Declaración", "Declarative"), es("PRG_Parameters", "Línea 1, columna 1 (Impl)", "Escribir", "Write")] },
    );
    const r = await rename(s, { kind: "variable", owner: "PRG_Parameters", name: "registrationOk", newName: "xRegistrationOk" });
    expect(r.isError, r.text).toBe(false);
    expect(s.objects["STD/PRG_Parameters"]!.declaration).toContain("xRegistrationOk : BOOL;");
    expect(s.objects["STD/PRG_Parameters"]!.implementation).toBe("xRegistrationOk := TRUE;");
  });

  it("renames a function and its calls with the references in Spanish, and lists a visualization element by its id", async () => {
    const s = stub(
      {
        "POUs/FUN_FormatReal": { kind: "pou", declaration: "FUNCTION FUN_FormatReal : STRING\nVAR_INPUT\n    v : LREAL;\nEND_VAR", implementation: "FUN_FormatReal := LREAL_TO_STRING(v);" },
        "POUs/FB_Reg": { kind: "pou", declaration: "FUNCTION_BLOCK FB_Reg\nVAR\n    s : STRING;\nEND_VAR", implementation: "s := FUN_FormatReal(1.5);" },
      },
      {
        "pou:fun_formatreal": [
          es("FUN_FormatReal", "Línea 1 (Decl)", "Declaración", "Declarative", "FUN_FormatReal (Declaración)"),
          es("FUN_FormatReal", "Línea 1, columna 1 (Impl)", "Escribir", "Write", "FUN_FormatReal (Escribir)"),
          es("FB_Reg", "Línea 1, columna 6 (Impl)", "Llamada", "Call", "FUN_FormatReal (Llamada )"),
        ],
      },
    );
    const r = await rename(s, { kind: "pou", owner: "FUN_FormatReal", newName: "FUN_FormatLReal" });
    expect(r.isError, r.text).toBe(false);
    expect(s.objects["POUs/FB_Reg"]!.implementation).toBe("s := FUN_FormatLReal(1.5);");
    expect(s.objects["POUs/FUN_FormatReal"]!.implementation).toBe("FUN_FormatLReal := LREAL_TO_STRING(v);");
    expect(r.text).not.toMatch(/visualization element/);

    const v = stub(
      { GVL_Hmi: { kind: "gvl", declaration: "VAR_GLOBAL\n    SelectedRow : UINT;\nEND_VAR" } },
      { "variable:selectedrow": [es("GVL_Hmi", "Línea 2", "Declaración", "Declarative"), es("VISU_Param.Update", "Entrada de ID de elemento 31", "Escribir", "Write", "GVL_Hmi.SelectedRow (Escribir)", true)] },
    );
    const rv = await rename(v, { kind: "variable", owner: "GVL_Hmi", name: "SelectedRow", newName: "nSelectedRow" });
    expect(rv.isError).toBe(true);
    expect(v.objects.GVL_Hmi!.declaration).toContain("nSelectedRow : UINT;");
    expect(rv.text).toMatch(/Not changed \(do these by hand\): VISU_Param \(visualization element 31\)\./);
  });

  it("lists a use in an LD network by its location, not as a visualization element", async () => {
    const ld = (location: string, visual?: boolean): Ref => ({ access: "Read", flag: "Read", ...(visual === undefined ? {} : { visual }), pou: "LD_Batch", location, text: "GVL_B.bD (Read)" });
    for (const visual of [false, undefined]) {
      const s = stub(
        { GVL_B: { kind: "gvl", declaration: "VAR_GLOBAL\n    bD : BOOL;\nEND_VAR" }, LD_Batch: { kind: "pou", declaration: "PROGRAM LD_Batch" } },
        { "variable:bd": [{ access: "Declaration", flag: "Declarative", pou: "GVL_B", location: "Line 2", text: "" }, ld("Network 1 / Contact 'GVL_B.bD' (Impl)", visual)] },
      );
      const r = await rename(s, { kind: "variable", owner: "GVL_B", name: "bD", newName: "xD" });
      expect(r.text).toMatch(/Not changed \(do these by hand\): LD_Batch \(Network 1 \/ Contact 'GVL_B\.bD' \(Impl\)\)\./);
      expect(r.text).not.toMatch(/visualization element/);
    }
  });
});
