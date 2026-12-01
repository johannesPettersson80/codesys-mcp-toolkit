/**
 * hmi_export_codesys on a real CODESYS: a page without Login (issue #18) and a frame that shows
 * a hand-made visualization the export keeps (issue #19).
 * Run with:
 *   CODESYS_LIVE=1 npx vitest run test/live/hmi-frame.live.test.ts
 * Optional: CODESYS_PATH, CODESYS_PROFILE. Works on a fresh project in a temp folder, headless.
 */
import { writeFileSync } from "node:fs";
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
const dir = tempDir("cmcp-hmiframe-live-");
const log: string[] = [];
let client: Client;
let ctx: AppContext;

async function call(name: string, args: Record<string, unknown> = {}) {
  const r = (await client.callTool(viaCodesys(name, args), undefined, { timeout: LONG })) as { content: { type: string; text?: string; data?: string }[]; isError?: boolean };
  const text = r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  const img = r.content.find((c) => c.type === "image")?.data;
  log.push(`> ${name} ${JSON.stringify(args).slice(0, 300)}\n${text.slice(0, 3000)}`);
  return { text, img, isError: !!r.isError };
}
async function ok(name: string, args: Record<string, unknown> = {}) {
  const r = await call(name, args);
  expect(r.isError, `${name}: ${r.text}`).toBe(false);
  return r;
}

const screen = (login: boolean | "auto") => ({
  name: "Overview",
  title: "Frame test",
  login,
  widgets: [
    { type: "value", title: "Level", at: [1, 1, 4, 3], value: "PLC_PRG.rLevel", unit: "%", access: { min: "Maintenance" } },
    { type: "buttons", title: "Pump", at: [5, 1, 4, 3], items: [{ label: "Start", variable: "PLC_PRG.xStart" }] },
    { type: "frame", title: "Speed trend", at: [1, 4, 8, 5], visu: "Visu_SpeedTrend" },
  ],
});

describe("live CODESYS: HMI export without Login, and a frame to a hand-made visualization", () => {
  beforeAll(async () => {
    const cs = resolveCodesys(process.env.CODESYS_PATH, process.env.CODESYS_PROFILE);
    const bridge = new CodesysBridge({ command: cs.exe, profile: cs.profile, additionalFolder: cs.install.additionalFolder, watcherSource: WATCHER, sessionRoot: join(dir, "sessions"), log: (m) => log.push(m) });
    ctx = { bridge, autosave: true, workspace: dir, templatesDir: cs.install.templatesDir, codesys: { exe: cs.exe, profile: cs.profile, label: cs.install.label }, startWaitMs: LONG };
    const server = createServer(ctx);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    client = new Client({ name: "hmi-frame-live", version: "1" });
    await client.connect(b);
    await bridge.start();
    await ok("create_project", { path: "HmiFrame.project" });
    await ok("write_object", { path: "PLC_PRG", declaration: "PROGRAM PLC_PRG\nVAR\n    xStart : BOOL;\n    rLevel : REAL := 40;\nEND_VAR", implementation: "IF xStart THEN rLevel := rLevel + 0.1; END_IF" });
  }, LONG);

  afterAll(async () => {
    await client?.close();
    await ctx?.bridge.stop();
    process.stderr.write(`\n---- hmi frame live log (${dir}) ----\n${log.join("\n")}\n`);
  }, 120_000);

  it("login: false: no Login, no user management, the frame's visualization created once; it compiles", async () => {
    await ok("hmi_save_screen", { screen: screen(false) });
    const r = await ok("hmi_export_codesys");
    if (r.img) writeFileSync(join(dir, "overview-nologin.png"), Buffer.from(r.img, "base64"));
    expect(r.text).toMatch(/No Login on Overview, so the access settings of its tiles are not applied there/);
    expect(r.text).toMatch(/No Login button and no visualization user management/);
    expect(r.text).not.toMatch(/User groups Operator/);
    expect(r.text).toMatch(/created an empty Visu_SpeedTrend for its frame/);
    expect(r.text).toMatch(/Compiles with 0 errors/);
    expect(r.text).not.toMatch(/frame for Visu_SpeedTrend not added/);
    expect((await ok("get_project_tree")).text).toMatch(/Visu_SpeedTrend/);
  }, LONG);

  it("a second export keeps the hand-made visualization; with Login back the user groups come too", async () => {
    await ok("hmi_save_screen", { screen: screen(true) });
    const r = await ok("hmi_export_codesys");
    if (r.img) writeFileSync(join(dir, "overview-login.png"), Buffer.from(r.img, "base64"));
    expect(r.text).toMatch(/frame shows Visu_SpeedTrend \(yours, left as it is\)/);
    expect(r.text).toMatch(/User groups Operator, Maintenance and Admin/);
    expect(r.text).toMatch(/Compiles with 0 errors/);
  }, LONG);

  it("refuses a frame on a page the export rebuilds", async () => {
    const r = await call("hmi_save_screen", { screen: { ...screen(true), widgets: [{ type: "frame", at: [1, 1, 4, 4], visu: "Visu_Overview" }] } });
    expect(r.text).toMatch(/Visu_Overview is a page the export rebuilds/);
  }, LONG);
});
