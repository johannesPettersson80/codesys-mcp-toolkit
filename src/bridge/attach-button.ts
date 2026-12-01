/**
 * A toolbar button for attach mode (--attach-button): an entry in CODESYS's "Script Commands"
 * config.json that runs start_attach.py, so attaching to the open window is one click.
 * Documented by CODESYS (Scripting > Executing scripts from the toolbar): a JSON array of
 * {Name, Desc, Icon (.ico, 16x16), Path (.py)} in "<install>\CODESYS\Script Commands" or
 * "%LOCALAPPDATA%\CODESYS\Script Commands", at most 16 per file, read when CODESYS starts.
 * Entries of others are kept; only the toolkit's own (by its Name) is replaced.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const ATTACH_BUTTON_NAME = "CODESYS MCP: attach";
export const ATTACH_ICON = "codesys-mcp-attach.ico";
/** CODESYS takes at most 16 commands per config.json. */
export const MAX_COMMANDS = 16;

/** The per-user folder CODESYS reads script commands from. */
export function defaultScriptCommandsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.LOCALAPPDATA ?? tmpdir(), "CODESYS", "Script Commands");
}

interface ScriptCommand {
  Name: string;
  Desc?: string;
  Icon: string;
  Path: string;
  [k: string]: unknown;
}

/**
 * Add (or update) the attach button in `dir`\config.json and write its icon next to it.
 * Throws, writing nothing, when config.json exists but isn't a JSON array, or would get more
 * than 16 commands. Returns what was written.
 */
export function installAttachButton(dir: string, script: string): { config: string; changed: boolean; commands: number } {
  const config = join(dir, "config.json");
  let list: ScriptCommand[] = [];
  if (existsSync(config)) {
    const raw = readFileSync(config, "utf8").replace(/^﻿/, "");
    let parsed: unknown;
    try {
      parsed = raw.trim() ? JSON.parse(raw) : [];
    } catch (e) {
      throw new Error(`${config} isn't valid JSON (${(e as Error).message}); fix or remove it, then start again. Nothing was changed.`);
    }
    if (!Array.isArray(parsed)) throw new Error(`${config} isn't a JSON array of script commands; nothing was changed.`);
    list = parsed as ScriptCommand[];
  }
  const ours: ScriptCommand = { Name: ATTACH_BUTTON_NAME, Desc: "Let the CODESYS MCP Toolkit work in this window (runs start_attach.py)", Icon: ATTACH_ICON, Path: script };
  const others = list.filter((c) => c?.Name !== ATTACH_BUTTON_NAME);
  if (others.length + 1 > MAX_COMMANDS) throw new Error(`${config} already has ${others.length} commands; CODESYS takes at most ${MAX_COMMANDS} per file. Nothing was changed.`);
  const next = [...others, ours];
  const text = `${JSON.stringify(next, null, 4)}\n`;
  mkdirSync(dir, { recursive: true });
  const icon = join(dir, ATTACH_ICON);
  const ico = attachIcon();
  if (!existsSync(icon) || !readFileSync(icon).equals(ico)) writeFileSync(icon, ico);
  const before = existsSync(config) ? readFileSync(config, "utf8") : undefined;
  const changed = before !== text;
  if (changed) writeFileSync(config, text, "utf8");
  return { config, changed, commands: next.length };
}

/** A 16x16 32-bit icon: a white "start" triangle on a blue rounded square. */
export function attachIcon(): Buffer {
  const art = [
    "..bbbbbbbbbbbb..",
    ".bbbbbbbbbbbbbb.",
    "bbbbbbbbbbbbbbbb",
    "bbbbwbbbbbbbbbbb",
    "bbbbwwwbbbbbbbbb",
    "bbbbwwwwwbbbbbbb",
    "bbbbwwwwwwwbbbbb",
    "bbbbwwwwwwwwwbbb",
    "bbbbwwwwwwwwwbbb",
    "bbbbwwwwwwwbbbbb",
    "bbbbwwwwwbbbbbbb",
    "bbbbwwwbbbbbbbbb",
    "bbbbwbbbbbbbbbbb",
    "bbbbbbbbbbbbbbbb",
    ".bbbbbbbbbbbbbb.",
    "..bbbbbbbbbbbb..",
  ];
  const bgra: Record<string, [number, number, number, number]> = { ".": [0, 0, 0, 0], b: [0xc2, 0x6a, 0x1f, 0xff], w: [0xff, 0xff, 0xff, 0xff] };
  const pixels = Buffer.alloc(16 * 16 * 4);
  // Bottom-up rows, as in a BMP.
  art.forEach((row, y) => [...row].forEach((ch, x) => Buffer.from(bgra[ch]!).copy(pixels, ((15 - y) * 16 + x) * 4)));
  const mask = Buffer.alloc(16 * 4); // AND mask, 32-bit aligned rows; alpha decides transparency
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(16, 4);
  header.writeInt32LE(32, 8); // colour + mask
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  header.writeUInt32LE(pixels.length + mask.length, 20);
  const image = Buffer.concat([header, pixels, mask]);
  const dir = Buffer.alloc(6 + 16);
  dir.writeUInt16LE(0, 0);
  dir.writeUInt16LE(1, 2); // icon
  dir.writeUInt16LE(1, 4); // one image
  dir.writeUInt8(16, 6);
  dir.writeUInt8(16, 7);
  dir.writeUInt16LE(1, 10); // planes
  dir.writeUInt16LE(32, 12); // bits per pixel
  dir.writeUInt32LE(image.length, 14);
  dir.writeUInt32LE(22, 18);
  return Buffer.concat([dir, image]);
}
