/** How many requests and saves the tools cost CODESYS, and how long single cycles wait, on the fake CODESYS. */
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { ProjectCache } from "../src/codesys/cache.js";
import { cyclesTimeout } from "../src/codesys/simulation.js";
import { createServer } from "../src/server.js";
import type { AppContext } from "../src/tools.js";
import { fakeBridge, fakeProjectFile, tempDir, viaCodesys } from "./helpers.js";

let client: Client | undefined;
let ctx: AppContext | undefined;
/** Every operation sent to CODESYS since the last take(). */
let ops: { op: string; args: Record<string, unknown> }[] = [];
const take = () => ops.splice(0).map((o) => o.op);

afterEach(async () => {
  await client?.close();
  await ctx?.bridge.stop();
  client = undefined;
  ctx = undefined;
});

async function open(over: Partial<AppContext> = {}) {
  const workspace = tempDir();
  const bridge = fakeBridge({ staleHeartbeatMs: 30_000, hungGraceMs: 10_000 });
  const send = bridge.call.bind(bridge);
  bridge.call = ((op: string, args: Record<string, unknown> = {}, o?: never) => {
    ops.push({ op, args });
    return send(op, args, o);
  }) as typeof bridge.call;
  ctx = { bridge, autosave: true, workspace, startWaitMs: 20_000, cache: new ProjectCache(), ...over };
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createServer(ctx).connect(a);
  client = new Client({ name: "t", version: "1" });
  await client.connect(b);
  const r = await call("open_project", { path: fakeProjectFile(workspace) });
  expect(r.isError, r.text).toBe(false);
  take();
}

async function call(name: string, args: Record<string, unknown> = {}) {
  const r = (await client!.callTool(viaCodesys(name, args))) as { content: { text: string }[]; isError?: boolean };
  return { text: r.content.map((c) => c.text).join("\n"), isError: !!r.isError };
}

const dirty = async () => (await ctx!.bridge.call<{ dirty: boolean }>("project.info")).dirty;
const DECL = "PROGRAM PLC_PRG\nVAR\n    nCount : INT;\n    xNew : BOOL;\nEND_VAR";
const write = (implementation: string) => ({ action: "write_object", args: { path: "PLC_PRG", implementation } });

describe("an edit is one request", () => {
  it("writes a declaration without reading the object first, and the cache gets the new text", async () => {
    await open();
    const r = await call("write_object", { path: "PLC_PRG", declaration: DECL });
    expect(r.text).toMatch(/^Updated PLC_PRG \(declaration\)\. Project saved\./);
    expect(take()).toEqual(["object.write"]);
    expect(ctx!.cache!.get("PLC_PRG")!.declaration).toBe(DECL);
  });

  it("creates an object in one request, and the cache has it", async () => {
    await open();
    await call("create_object", { kind: "gvl", name: "GVL_New", declaration: "VAR_GLOBAL\n    xA : BOOL;\nEND_VAR" });
    expect(take()).toEqual(["object.create"]);
    expect(ctx!.cache!.get("GVL_New")).toMatchObject({ kind: "gvl", name: "GVL_New" });
  });

  it("still refuses a declaration that changes the object, and writes nothing", async () => {
    await open();
    const r = await call("write_object", { path: "PLC_PRG", declaration: "FUNCTION_BLOCK PLC_PRG\nVAR\nEND_VAR" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/must start with 'PROGRAM PLC_PRG'/);
    expect(take()).not.toContain("object.write");
  });

  it("notices when the object became another one in CODESYS since the cache was filled", async () => {
    await open();
    // The cache believes FB_Pump is a program: the write must not go through on that.
    ctx!.cache!.upsert({ ...ctx!.cache!.get("FB_Pump")!, sub: "program" });
    const r = await call("write_object", { path: "FB_Pump", declaration: "PROGRAM FB_Pump\nVAR\nEND_VAR" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/must start with 'FUNCTION_BLOCK FB_Pump'/);
    expect(take()).toEqual(["object.write", "objects.read"]);
    const now = await ctx!.bridge.call<{ objects: { declaration: string }[] }>("objects.read", { paths: ["FB_Pump"] });
    expect(now.objects[0]!.declaration).toMatch(/FUNCTION_BLOCK/);
  });

  it("works without a cache as before", async () => {
    await open({ cache: undefined });
    expect((await call("write_object", { path: "PLC_PRG", declaration: DECL })).isError).toBe(false);
    expect(take()).toEqual(["objects.read", "object.write"]);
  });
});

describe("a batch saves its edits once", () => {
  it("at the end, also across reads", async () => {
    await open();
    const r = await call("batch", { calls: [write("a := 1;"), { action: "read_objects", args: { paths: ["PLC_PRG"] } }, write("a := 2;")] });
    expect(r.isError, r.text).toBe(false);
    expect(ops.filter((o) => o.args.save === true)).toEqual([]);
    expect(take()).toEqual(["object.write", "objects.read", "object.write", "project.save"]);
    expect(r.text.match(/Project saved\./g)).toHaveLength(1);
    expect(r.text).toMatch(/\n\nProject saved\.$/);
    expect(await dirty()).toBe(false);
  });

  it("before a step that isn't an edit", async () => {
    await open();
    await call("batch", { calls: [write("a := 1;"), { action: "compile" }, write("a := 2;")] });
    expect(take().filter((o) => o !== "export")).toEqual(["object.write", "project.save", "build", "object.write", "project.save"]);
  });

  it("when a step fails, what was changed before it is saved", async () => {
    await open();
    const r = await call("batch", { calls: [write("a := 3;"), { action: "delete_object", args: { path: "Nope" } }, write("a := 4;")] });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Stopped: the remaining 1 step\(s\) were not run\.\n\nProject saved\.$/);
    expect(await dirty()).toBe(false);
  });

  it("says so when CODESYS stopped and the edits are lost", async () => {
    await open();
    const send = ctx!.bridge.call;
    let n = 0;
    ctx!.bridge.call = (async (op: string, ...rest: never[]) => {
      if (op === "object.write" && ++n === 2) await ctx!.bridge.stop();
      if (n === 2 && op === "object.write") throw new Error("CODESYS stopped");
      return (send as (...a: unknown[]) => Promise<unknown>)(op, ...rest);
    }) as typeof ctx.bridge.call;
    const r = await call("batch", { calls: [write("a := 5;"), write("a := 6;")] });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/Not saved: CODESYS stopped, so the 1 change\(s\) before this in the batch are lost\.$/);
    expect(take()).not.toContain("project.save");
  });

  it("not at all with --no-autosave, and a single edit still saves itself", async () => {
    await open({ autosave: false });
    const r = await call("batch", { calls: [write("a := 1;")] });
    expect(r.text).toMatch(/not saved; call save_project/);
    expect(take()).toEqual(["object.write"]);
    await client!.close();
    await ctx!.bridge.stop();
    await open();
    await call("batch", { calls: [write("a := 1;")] });
    take();
    expect((await call("write_object", { path: "PLC_PRG", implementation: "a := 9;" })).text).toMatch(/Project saved\./);
    expect(take()).toEqual(["object.write"]);
  });
});

describe("a single cycle waits for the slowest task", () => {
  const pause = async (interval?: string, kind?: string) => {
    if (interval || kind) await ctx!.bridge.call("task.configure", { name: "MainTask", ...(interval ? { interval } : {}), ...(kind ? { kind, event: "GVL_IO.xStart" } : {}) });
    const s = await ctx!.bridge.call<{ cycle_ms: number }>("sim.start", {});
    await ctx!.bridge.call("sim.stop", {});
    return s.cycle_ms;
  };

  it("follows the interval, and falls back to 100 ms without one", async () => {
    await open();
    expect(await pause()).toBe(30); // t#20ms
    expect(await pause("t#1ms")).toBe(30);
    expect(await pause("T#500ms")).toBe(510);
    expect(await pause("t#1s500ms")).toBe(1510);
    expect(await pause("t#2500us")).toBe(30);
    expect(await pause("GVL_IO.tCycle")).toBe(100);
    expect(await pause(undefined, "event")).toBe(100);
  }, 30_000);

  it("gives a long run of slow cycles enough time", async () => {
    await open();
    await ctx!.bridge.call("task.configure", { name: "MainTask", interval: "t#2s" });
    await call("codesys_sim_start");
    expect(cyclesTimeout(ctx!, 1)).toBe(60_000);
    expect(cyclesTimeout(ctx!, 100)).toBe(402_000);
    await call("codesys_sim_stop");
  }, 30_000);
});
