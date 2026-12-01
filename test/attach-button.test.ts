/** The attach-mode toolbar button: CODESYS's Script Commands config.json (issue #17). */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ATTACH_BUTTON_NAME, ATTACH_ICON, ATTACH_LAUNCHER, attachIcon, defaultScriptCommandsDir, installAttachButton } from "../src/bridge/attach-button.js";
import { tempDir } from "./helpers.js";

const SCRIPT = "C:\\PLC\\attach\\scripts\\start_attach.py";
const read = (dir: string) => JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as { Name: string; Icon: string; Path: string }[];

describe("attach toolbar button (Script Commands)", () => {
  it("uses CODESYS's per-user folder by default", () => {
    expect(defaultScriptCommandsDir({ LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" })).toBe(join("C:\\Users\\u\\AppData\\Local", "CODESYS", "Script Commands"));
  });

  it("creates config.json with one command and its icon next to it", () => {
    const dir = join(tempDir("cmcp-btn-"), "Script Commands");
    const r = installAttachButton(dir, SCRIPT);
    expect(r).toMatchObject({ changed: true, commands: 1 });
    // CODESYS refuses an absolute Path: the command runs a launcher next to config.json.
    expect(read(dir)).toEqual([{ Name: ATTACH_BUTTON_NAME, Desc: expect.any(String), Icon: ATTACH_ICON, Path: ATTACH_LAUNCHER }]);
    expect(existsSync(join(dir, ATTACH_ICON))).toBe(true);
    const launcher = readFileSync(join(dir, ATTACH_LAUNCHER), "utf8");
    expect(launcher).toContain(`_p = r"${SCRIPT}"`);
    expect(launcher).toMatch(/exec\(compile\(_src, _p, "exec"\)/);
    expect(/^[\x00-\x7f]*$/.test(launcher)).toBe(true);
  });

  it("keeps the user's own commands and replaces only its own, once", () => {
    const dir = tempDir("cmcp-btn-");
    const mine = { Name: "Export", Desc: "mine", Icon: "export.ico", Path: "export.py" };
    writeFileSync(join(dir, "config.json"), `\uFEFF${JSON.stringify([mine, { Name: ATTACH_BUTTON_NAME, Icon: "x.ico", Path: "old.py" }])}`);
    installAttachButton(dir, SCRIPT);
    expect(read(dir)).toEqual([mine, expect.objectContaining({ Name: ATTACH_BUTTON_NAME, Path: ATTACH_LAUNCHER })]);
    expect(installAttachButton(dir, SCRIPT).changed).toBe(false);
  });

  it("leaves a config.json it can't read, or one that is full, untouched", () => {
    const bad = tempDir("cmcp-btn-");
    writeFileSync(join(bad, "config.json"), "[{ broken");
    expect(() => installAttachButton(bad, SCRIPT)).toThrow(/isn't valid JSON.*Nothing was changed/);
    expect(readFileSync(join(bad, "config.json"), "utf8")).toBe("[{ broken");
    const full = tempDir("cmcp-btn-");
    const sixteen = Array.from({ length: 16 }, (_, i) => ({ Name: `C${i}`, Icon: "a.ico", Path: "a.py" }));
    writeFileSync(join(full, "config.json"), JSON.stringify(sixteen));
    expect(() => installAttachButton(full, SCRIPT)).toThrow(/at most 16/);
    expect(read(full)).toHaveLength(16);
  });

  it("writes a valid 16x16 32-bit .ico", () => {
    const ico = attachIcon();
    expect(ico.readUInt16LE(2)).toBe(1); // icon
    expect(ico.readUInt16LE(4)).toBe(1); // one image
    expect([ico[6], ico[7], ico.readUInt16LE(12)]).toEqual([16, 16, 32]);
    expect(ico.readUInt32LE(14) + 22).toBe(ico.length);
  });
});
