/**
 * What CODESYS's compiler knows about names: the interface of any POU or type,
 * including FBs in compiled libraries (TON, MC_MoveAbsolute, SysFileOpen...),
 * and where a name is read, written or called. See watcher/mcp_lang.py.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import * as z from "zod/v4";
import type { ActionResult, RegisterAction } from "../actions.js";
import type { AppContext } from "../tools.js";

interface Var {
  name: string;
  type: string;
  section: "input" | "output" | "other";
  comment?: string;
  hidden?: boolean;
  init?: string;
}
interface Sig {
  name: string;
  kind?: string;
  library?: string;
  comment?: string;
  variables?: Var[];
  members?: string[];
  error?: string;
}

/** A library doc comment without its reStructuredText blocks (examples, ranges, images). */
export function plainComment(c?: string): string {
  return (c ?? "").split(/\s\.\.\s|^\.\.\s/)[0]!.trim();
}

export function formatSignature(s: Sig): string {
  if (s.error) return `${s.name}: ${s.error}`;
  const head = `${s.name} (${s.kind ?? "?"}${s.library ? `, ${s.library}` : ", this project"})${plainComment(s.comment) ? `: ${plainComment(s.comment)}` : ""}`;
  const shown = (s.variables ?? []).filter((v) => !v.hidden);
  const line = (v: Var) => `  ${v.name} : ${v.type}${v.init ? ` := ${v.init}` : ""}${v.comment ? `  // ${v.comment}` : ""}`;
  const parts = [head];
  const ins = shown.filter((v) => v.section === "input");
  const outs = shown.filter((v) => v.section === "output");
  const other = shown.filter((v) => v.section === "other");
  if (ins.length) parts.push("VAR_INPUT", ...ins.map(line));
  if (outs.length) parts.push("VAR_OUTPUT", ...outs.map(line));
  if (other.length) parts.push("Other variables (in/out, locals)", ...other.map(line));
  const hidden = (s.variables ?? []).filter((v) => v.hidden).map((v) => v.name);
  if (hidden.length) parts.push(`Hidden (internal): ${hidden.join(", ")}`);
  if (s.members?.length) parts.push(`Methods, properties and actions: ${s.members.join(", ")}`);
  return parts.join("\n");
}

export function registerLangActions(reg: RegisterAction, ctx: AppContext, run: (fn: () => Promise<string>) => Promise<ActionResult>): void {
  const b = ctx.bridge;
  reg(
    "get_signature",
    {
      description:
        "The real interface of POUs and types as CODESYS's compiler sees them: inputs, outputs, other variables with types, initial values and doc comments, and methods/properties. Works for the project's own code and for FBs in any referenced library, compiled ones included (TON, CTU, R_TRIG, MC_MoveAbsolute, SysFileOpen...). Use it before calling a library FB instead of guessing its parameters. Builds the application first if the names aren't known yet.",
      inputSchema: z.object({ names: z.array(z.string()).min(1).max(20).describe("POU or type names, e.g. ['TON', 'FB_Pump']") }),
    },
    async ({ names }) =>
      run(async () => {
        const r = await b.call<{ signatures: Sig[] }>("lang.signature", { names }, { timeoutMs: 300_000 });
        return r.signatures.map(formatSignature).join("\n\n");
      }),
  );
  reg(
    "find_references",
    {
      description: "Where a variable, POU or type is used in the application: each read, write and call with the POU, line and column, from CODESYS's cross-reference list. Builds first. Use it before renaming or changing an interface.",
      inputSchema: z.object({
        name: z.string().describe("e.g. 'xRunning', 'fbPump', 'FB_Pump'"),
        kind: z.enum(["variable", "pou", "type"]).default("variable"),
      }),
    },
    async ({ name, kind }) =>
      run(async () => {
        const r = await b.call<{ references: { access: string; pou: string; location: string; text: string }[] }>("lang.xref", { name, kind }, { timeoutMs: 300_000 });
        if (!r.references.length) return `No references to ${name} (as a ${kind}).`;
        return [`${r.references.length} reference${r.references.length === 1 ? "" : "s"} to ${name}:`, ...r.references.map((x) => `  ${x.access.padEnd(11)} ${x.pou}  ${x.location}  ${x.text}`)].join("\n");
      }),
  );
}

interface Ref {
  access: string;
  pou: string;
  location: string;
  text: string;
}

/**
 * "Line 3, Column 22 (Impl)" -> where the reference is. A GVL's declaration comes as just
 * "Line 2" (CODESYS SP21): no part means the declaration, a GVL has nothing else.
 */
export function parseLocation(loc: string): { line: number; col?: number; part: "declaration" | "implementation" } | undefined {
  const m = /Line\s+(\d+)(?:,\s*Column\s+(\d+))?(?:\s*\((Decl|Impl)\))?/i.exec(loc);
  if (!m) return undefined;
  return { line: Number(m[1]), ...(m[2] ? { col: Number(m[2]) } : {}), part: m[3] && /^impl/i.test(m[3]) ? "implementation" : "declaration" };
}

const word = (name: string) => new RegExp(`(?<![A-Za-z0-9_])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_])`, "gi");

/** Replaces the identifier at (or after) each location; locations on one line go right to left. */
export function renameAt(text: string, spots: { line: number; col?: number }[], oldName: string, newName: string): { text: string; done: number } {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  let done = 0;
  const sorted = [...spots].sort((a, b) => b.line - a.line || (b.col ?? 0) - (a.col ?? 0));
  const seen = new Set<string>();
  for (const s of sorted) {
    const key = `${s.line}:${s.col ?? 0}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const l = lines[s.line - 1];
    if (l === undefined) continue;
    const re = word(oldName);
    re.lastIndex = Math.max(0, (s.col ?? 1) - 1);
    const m = re.exec(l);
    if (!m) continue;
    lines[s.line - 1] = l.slice(0, m.index) + newName + l.slice(m.index + m[0].length);
    done++;
  }
  return { text: lines.join(eol), done };
}

interface TreeNode {
  path: string;
  name: string;
  kind: string;
}

/**
 * How CODESYS's cross-references name objects (`FB_A`, `FB_A.Method`, `GVL_IO`: no folders, the
 * declaration's spelling) -> the object's path in the project tree. Keys are lower case.
 */
export class ObjectIndex {
  readonly byKey = new Map<string, TreeNode[]>();
  readonly keyOf = new Map<string, string>();
  constructor(readonly nodes: TreeNode[]) {
    const folders = new Set(nodes.filter((n) => n.kind === "folder").map((n) => n.path.toLowerCase()));
    for (const n of nodes) {
      if (n.kind === "folder") continue;
      const segs = n.path.split("/");
      const key = segs
        .filter((_, i) => i === segs.length - 1 || !folders.has(segs.slice(0, i + 1).join("/").toLowerCase()))
        .join(".")
        .toLowerCase();
      this.byKey.set(key, [...(this.byKey.get(key) ?? []), n]);
      this.keyOf.set(n.path.toLowerCase(), key);
    }
  }
  /** A cross-reference's POU name, or a name the user gave ('FB_A', 'folder1/fb_a', 'FB_A.Method'). */
  find(name: string): TreeNode | undefined {
    const exact = this.nodes.find((n) => n.path.toLowerCase() === name.toLowerCase());
    if (exact) return exact;
    return this.byKey.get(name.replace(/\//g, ".").toLowerCase())?.[0] ?? this.byKey.get(name.split("/").pop()!.toLowerCase())?.[0];
  }
  key(n: TreeNode): string {
    return this.keyOf.get(n.path.toLowerCase())!;
  }
}

const IDENT = "[A-Za-z_][A-Za-z0-9_]*";

/**
 * The names chained in front of offset `end` of `s` (`GVL_IO.fbA`, `aSt[i].fbX`, `THIS^`), joined
 * with dots, without indexes and `^`. Undefined when the chain goes through a call result
 * (`GetFb().x`) or there is no name.
 */
function chainBefore(s: string, end: number): string | undefined {
  const parts: string[] = [];
  let i = end;
  const ws = () => {
    while (i > 0 && /\s/.test(s[i - 1]!)) i--;
  };
  for (;;) {
    ws();
    while (i > 0 && s[i - 1] === "^") i--, ws();
    while (i > 0 && s[i - 1] === "]") {
      let depth = 1;
      i--;
      while (i > 0 && depth) {
        i--;
        if (s[i] === "]") depth++;
        else if (s[i] === "[") depth--;
      }
      if (depth) return undefined;
      ws();
    }
    if (s[i - 1] === ")") return undefined;
    const m = /[A-Za-z_][A-Za-z0-9_]*$/.exec(s.slice(0, i));
    if (!m) return undefined;
    parts.unshift(m[0]);
    i -= m[0].length;
    ws();
    if (s[i - 1] === "." && s[i - 2] !== ".") {
      i--;
      continue;
    }
    return parts.join(".");
  }
}

/**
 * What stands in front of a use of `name` in an ST text: nothing (`iX`), an instance or object
 * (`fbA.iX`, `GVL_IO.fbA.iX`, `aFb[i].iX`, `THIS^.iX`: `chain` is what comes before the name,
 * indexes and `^` left out), or a call it is a named argument of (`fbA(iX := 1)`, possibly over
 * several lines: `chain` is the callee; in an initial value `fbA : FB_A := (iX := 1)` the type).
 * A member or argument without `chain` goes through something that can't be read here
 * (`GetFb().iX`).
 */
export function useContext(text: string, line: number, col: number | undefined, name: string): { how: "plain" | "member" | "argument"; chain?: string } | undefined {
  const lines = blankComments(text).split(/\r?\n/);
  const l = lines[line - 1];
  if (l === undefined) return undefined;
  const re = word(name);
  re.lastIndex = Math.max(0, (col ?? 1) - 1);
  const m = re.exec(l);
  if (!m) return undefined;
  const flat = lines.join("\n");
  const offset = lines.slice(0, line - 1).reduce((s, x) => s + x.length + 1, 0) + m.index;
  let i = offset;
  while (i > 0 && /\s/.test(flat[i - 1]!)) i--;
  // One dot in front: a member ('..' is a range, ARRAY[0..c_iMax]).
  if (flat[i - 1] === "." && flat[i - 2] !== ".") {
    const chain = chainBefore(flat, i - 1);
    return { how: "member", ...(chain ? { chain } : {}) };
  }
  if (/^\s*(:=|=>)/.test(flat.slice(offset + m[0].length))) {
    // Inside a call? Walk back to the unmatched '(' (a ';' first means it's a statement).
    let depth = 0;
    for (let k = offset - 1; k >= 0; k--) {
      const ch = flat[k];
      if (ch === ")") depth++;
      else if (ch === "(") {
        if (depth === 0) {
          const head = flat.slice(0, k);
          const init = new RegExp(`:\\s*(${IDENT}(?:\\s*\\.\\s*${IDENT})*)\\s*:=\\s*$`).exec(head);
          if (init) return { how: "argument", chain: init[1]!.replace(/\s+/g, "") };
          const callee = chainBefore(flat, k);
          return { how: "argument", ...(callee ? { chain: callee } : {}) };
        }
        depth--;
      } else if (ch === ";" && depth === 0) break;
    }
  }
  return { how: "plain" };
}

/** The type a declaration text gives a variable ('fbA : FB_A;', 'a, fbA : Lib.FB_A := ...', 'afb : ARRAY[0..2] OF FB_A'), its last name part, lower case. */
export function declaredType(declaration: string, variable: string): string | undefined {
  const re = new RegExp(`(?<![A-Za-z0-9_.])${variable}\\s*(?:,\\s*${IDENT}\\s*)*:\\s*(?:ARRAY\\s*\\[[^\\]]*\\]\\s*OF\\s+)?(?:(?:POINTER|REFERENCE)\\s+TO\\s+)?(${IDENT}(?:\\.${IDENT})*)`, "i");
  const m = re.exec(declaration.replace(/\(\*[\s\S]*?\*\)|\/\/[^\n]*/g, " "));
  return m ? m[1]!.split(".").pop()!.toLowerCase() : undefined;
}

/** The text with comments blanked out (same length and line breaks), so offsets stay valid. */
function blankComments(text: string): string {
  return text.replace(/\(\*[\s\S]*?\*\)|\/\/[^\r\n]*/g, (c) => c.replace(/[^\r\n]/g, " "));
}

/** Whether the variable declared on `line` (1-based) of a declaration is in a CONSTANT section. */
export function isConstantAt(declaration: string, line: number): boolean {
  const lines = blankComments(declaration).split(/\r?\n/).slice(0, line);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = /^\s*(VAR\w*)\b(.*)$/i.exec(lines[i]!);
    if (m && !/^END_VAR$/i.test(m[1]!)) return /\bCONSTANT\b/i.test(m[2]!);
  }
  return false;
}

/**
 * Uses of a constant in the bounds of a declaration's types (`ARRAY[0..c_iMax - 1]`,
 * `STRING(c_iLen)`), which CODESYS's cross-references leave out. `qualifier` (a GVL's name)
 * matches `GVL_X.c_iMax`; `bare` also matches `c_iMax` alone. Spots point at the name itself.
 */
export function boundUses(declaration: string, name: string, opts: { qualifier?: string; bare: boolean }): { line: number; col: number }[] {
  const text = blankComments(declaration);
  const out: { line: number; col: number }[] = [];
  const at = (offset: number) => {
    const before = text.slice(0, offset);
    const line = before.split(/\r?\n/).length;
    return { line, col: offset - (before.lastIndexOf("\n") + 1) + 1 };
  };
  const spans = /ARRAY\s*\[([^\]]*)\]|W?STRING\s*[([]([^)\]]*)[)\]]/gi;
  for (let s = spans.exec(text); s; s = spans.exec(text)) {
    const inner = s[1] ?? s[2] ?? "";
    const start = s.index + s[0].indexOf(inner);
    const re = word(name);
    for (let m = re.exec(inner); m; m = re.exec(inner)) {
      const lead = inner.slice(0, m.index);
      const q = /([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*$/.exec(lead);
      // A single dot before it is a member access (arr[i].x); '..' is the range.
      if (q ? !!opts.qualifier && q[1]!.toLowerCase() === opts.qualifier.toLowerCase() : opts.bare && !/(^|[^.])\.\s*$/.test(lead)) out.push(at(start + m.index));
    }
  }
  return out;
}

/** 'GVL_IO.aMeas[0].wConf' -> ['GVL_IO', 'aMeas', 'wConf'] (indexes dropped). */
export function memberChain(text: string): string[] {
  return text.replace(/\[[^\]]*\]/g, "").split(".").map((s) => s.trim()).filter(Boolean);
}

/**
 * Every dotted variable path in the strings of an HMI spec ('PLC_PRG.fbA.iX', 'GVL_IO.aMeas[0].wConf',
 * also inside a longer string) with the renamed name in it, rewritten: for a POU or GVL its first
 * part; for a variable a later part when `owns` says the parts before it lead to the owner
 * (undefined: can't tell, listed in `unclear` and left as it is). Returns a changed copy.
 */
export async function renameHmiPaths(
  data: unknown,
  kind: "variable" | "pou",
  oldName: string,
  newName: string,
  owns: (prefix: string[]) => Promise<boolean | undefined>,
): Promise<{ data: unknown; changed: { from: string; to: string }[]; unclear: string[] }> {
  const changed: { from: string; to: string }[] = [];
  const unclear: string[] = [];
  const old = oldName.toLowerCase();
  const path = /(?<![A-Za-z0-9_.#])[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?(?:\.[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?)+/g;
  const one = async (p: string): Promise<string> => {
    const segs = [...p.matchAll(/([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?/g)].map((m) => ({ name: m[1]!, index: m[2] ?? "" }));
    let hit = false;
    for (let i = 0; i < segs.length; i++) {
      if (segs[i]!.name.toLowerCase() !== old) continue;
      const yes = kind === "pou" ? i === 0 : i > 0 ? await owns(segs.slice(0, i).map((s) => s.name)) : false;
      if (yes === undefined) unclear.push(p);
      else if (yes) (segs[i]!.name = newName), (hit = true);
    }
    if (!hit) return p;
    const to = segs.map((s) => s.name + s.index).join(".");
    changed.push({ from: p, to });
    return to;
  };
  const walk = async (v: unknown): Promise<unknown> => {
    if (typeof v === "string") {
      if (!v.toLowerCase().includes(old)) return v;
      let out = "";
      let last = 0;
      for (const m of v.matchAll(path)) {
        out += v.slice(last, m.index) + (await one(m[0]));
        last = m.index + m[0].length;
      }
      return out + v.slice(last);
    }
    if (Array.isArray(v)) return Promise.all(v.map(walk));
    if (v && typeof v === "object") {
      const o: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) o[k] = await walk(x);
      return o;
    }
    return v;
  };
  return { data: await walk(data), changed, unclear };
}

/** A task's event with a renamed variable (`GVL_X.xTrigger`) or a renamed GVL/program (`GVL_X.`); undefined when it doesn't name it. */
export function renamedEvent(event: string, kind: "variable" | "pou", owner: string, oldName: string, newName: string, bare: boolean): string | undefined {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (kind === "pou") {
    const m = new RegExp(`^(\\s*)${esc(oldName)}(\\s*\\.)`, "i").exec(event);
    return m ? event.replace(m[0], `${m[1]}${newName}${m[2]}`) : undefined;
  }
  const q = new RegExp(`^(\\s*${esc(owner)}\\s*\\.\\s*)${esc(oldName)}(\\s*)$`, "i").exec(event);
  if (q) return `${q[1]}${newName}${q[2]}`;
  if (bare && new RegExp(`^\\s*${esc(oldName)}\\s*$`, "i").test(event)) return event.replace(new RegExp(esc(oldName), "i"), newName);
  return undefined;
}

/**
 * Names CODESYS doesn't accept as a variable name: ST keywords, IL and other operators, elementary
 * types. The list is what CODESYS V3.5 SP21 rejected when each name was declared and used in an FB,
 * so names it accepts (JMP, METHOD, REF, N, P, INT_TO_REAL...) aren't in it.
 */
const RESERVED = new Set(
  `ABS ABSTRACT ACOS ACTION ADD ADR AND ANDN AND_THEN ANY ANY_INT ANY_NUM ANY_REAL ARRAY ASIN AT ATAN BIT BITADR
  BOOL BOOL_TO_INT BY BYTE CAL CALC CALCN CASE CHAR CONSTANT CONTINUE COS DATE DATE_AND_TIME DINT DIV DO DT
  DWORD ELSE ELSIF END_ACTION END_CASE END_FOR END_FUNCTION END_FUNCTION_BLOCK END_IF END_INTERFACE END_METHOD
  END_PROGRAM END_PROPERTY END_REPEAT END_STRUCT END_TYPE END_UNION END_VAR END_WHILE EQ EXIT EXP EXPT EXTENDS
  FALSE FINAL FOR FROM FUNCTION FUNCTION_BLOCK GE GT IF IMPLEMENTS INDEXOF INI INT INTERFACE JMPCN LD LDATE LDN
  LDT LE LIMIT LINT LN LOG LREAL LT LTIME LTOD LWORD MAX MIN MOD MOVE MUL MUX NE NOT OF OR ORN OR_ELSE
  PERSISTENT POINTER PRIVATE PROGRAM PROPERTY PROTECTED PUBLIC R READ_ONLY READ_WRITE REAL REAL_TO_INT
  REFERENCE REPEAT RET RETAIN RETC RETCN RETURN ROL ROR S SEL SHL SHR SIN SINT SIZEOF SQRT ST STN STRING STRUCT
  SUB SUPER TAN THEN THIS TIME TIME_OF_DAY TO TOD TO_INT TRUE TRUNC TRUNC_INT TYPE UDINT UINT ULINT UNION UNTIL
  USING USINT VAR VAR_ACCESS VAR_CONFIG VAR_EXTERNAL VAR_GLOBAL VAR_INPUT VAR_INST VAR_IN_OUT VAR_OUTPUT
  VAR_STAT VAR_TEMP WCHAR WHILE WORD WSTRING XOR XORN XSIZEOF __CATCH __COMPARE_AND_SWAP __DELETE __ENDTRY
  __FINALLY __ISVALIDREF __NEW __POSITION __POUNAME __QUERYINTERFACE __QUERYPOINTER __SYSTEM __TESTANDSET __TRY
  __UXINT __VARINFO __XADD __XINT __XWORD`.split(/\s+/),
);

/** Whether CODESYS reserves a name (in any case: `sT` is `ST`, the IL store operator). */
export function isReservedName(name: string): boolean {
  return RESERVED.has(name.toUpperCase());
}

interface Spot {
  line: number;
  col?: number;
}
interface ReadObject {
  path: string;
  declaration?: string;
  implementation?: string;
  error?: string;
}

export function registerRenameAction(reg: RegisterAction, ctx: AppContext, run: (fn: () => Promise<string>) => Promise<ActionResult>): void {
  reg(
    "rename_symbol",
    {
      description:
        "Rename a variable or a POU everywhere it is used, from CODESYS's cross-references: the declaration, every read, write and call, instance declarations of a renamed FB, a constant in array and STRING bounds, the event of an event task, and I/O channels in the device tree mapped to it (also through structs and nested instances). Works for objects in folders. kind 'variable': name is the variable, owner the POU, GVL or DUT that declares it. Only the owner's variable is renamed: its own uses (in its methods, actions and derived FBs too) and uses through an instance of it, a named argument of a call of it, or GVL_X.name; another variable, struct member, library FB parameter, enum literal or global name of the same name is left alone, and a use that can't be told apart stops the rename before anything changes. kind 'pou': owner is the POU to rename. The HMI screens (hmi.json) get the new name too; a page hmi_export_codesys made still binds the old one until you run hmi_export_codesys again. An error when something couldn't be changed. Compile afterwards. Graphical bodies and hand-made visualizations that need changes are reported, not changed.",
      inputSchema: z.object({
        kind: z.enum(["variable", "pou"]),
        owner: z.string().describe("POU or GVL that declares the variable, or the POU to rename, e.g. 'FB_Pump' or 'Folder1/FB_Pump'"),
        name: z.string().optional().describe("The variable's current name (kind 'variable')"),
        newName: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
      }),
    },
    async ({ kind, owner, name, newName }) =>
      run(async () => {
        if (kind === "variable" && !name) throw new Error("Give the variable's name.");
        // Checked before anything changes: a reserved name breaks the build, and the next renames need a compiling project.
        if (isReservedName(newName)) throw new Error(`${newName} can't be used as a name: CODESYS reserves ${newName.toUpperCase()} (a keyword, operator or type name). Nothing was changed; choose another name.`);
        const b = ctx.bridge;
        const tree = await b.call<{ nodes: TreeNode[]; application?: string | null }>("tree", {});
        const index = new ObjectIndex(tree.nodes);
        const ownerNode = index.find(owner);
        if (!ownerNode) throw new Error(`There is no object '${owner}' in the application (get_project_tree lists them).`);
        const ownerKey = index.key(ownerNode);
        const ownerName = ownerNode.name;
        const oldName = kind === "pou" ? ownerName : name!;
        const r = await b.call<{ references: Ref[] }>("lang.xref", { name: oldName, kind: kind === "pou" ? "pou" : "variable" }, { timeoutMs: 300_000 });
        let refs = r.references;
        if (!refs.length) throw new Error(`No references to ${oldName}${kind === "variable" ? ` (declared in ${owner}?)` : ""}: check the name, and that the application compiles.`);
        const isIo = (x: Ref) => /^IoConfig/i.test(x.pou);
        // An event task's trigger is reported as '__Event__Function__<task>', without a location.
        const isEvent = (x: Ref) => /^__Event__Function__/i.test(x.pou);
        const ioList = refs.filter(isIo);
        const ioRefs = ioList.length;
        const eventRefs = refs.filter(isEvent).length;
        refs = refs.filter((x) => !isIo(x) && !isEvent(x));
        const keyOfRef = (x: Ref) => {
          const n = index.find(x.pou);
          return n ? index.key(n) : x.pou.toLowerCase();
        };

        const declKeys = [...new Set(refs.filter((x) => /^declaration$/i.test(x.access)).map(keyOfRef))];
        if (kind === "variable") {
          if (!declKeys.includes(ownerKey)) throw new Error(`${oldName} is not declared in ${owner}${declKeys.length ? ` (it is in ${declKeys.join(", ")})` : ""}.`);
        } else {
          // Only the type name's own uses: declarations of instances (Type) and calls of functions or programs.
          refs = refs.filter((x) => x.text.toLowerCase().startsWith(oldName.toLowerCase()));
        }

        // The objects to read: where the references are, and for a variable the objects those are part of (the FB of a method).
        const pathOf = (x: Ref) => index.find(x.pou)?.path;
        const parentKey = (key: string) => key.split(".").slice(0, -1).join(".");
        const wanted = new Set<string>([ownerNode.path]);
        for (const x of refs) {
          const p = pathOf(x);
          if (p) wanted.add(p);
          if (kind === "variable")
            for (let k = parentKey(keyOfRef(x)); k; k = parentKey(k)) {
              const n = index.byKey.get(k)?.[0];
              if (n) wanted.add(n.path);
            }
        }
        const objs = (await b.call<{ objects: ReadObject[] }>("objects.read", { paths: [...wanted] })).objects;
        const textOf = new Map(objs.map((o) => [o.path.toLowerCase(), o] as const));
        const objectByKey = (key: string) => {
          const n = index.byKey.get(key)?.[0];
          return n ? textOf.get(n.path.toLowerCase()) : undefined;
        };
        const readKeys = async (keys: string[]) => {
          const need = [...new Set(keys.map((k) => index.byKey.get(k)?.[0]?.path).filter((p): p is string => !!p && !textOf.has(p.toLowerCase())))];
          if (need.length) for (const o of (await b.call<{ objects: ReadObject[] }>("objects.read", { paths: need })).objects) textOf.set(o.path.toLowerCase(), o);
        };

        // Keep the owner's uses only, also inside the owner: other variables, struct members,
        // library FB parameters, enum literals and global names can have the same name.
        /** For a full path (an HMI binding): whether its parts lead to the owner; undefined when that can't be told. */
        let ownsPath: (prefix: string[]) => Promise<boolean | undefined> = async () => undefined;
        if (kind === "variable") {
          const declOf = async (key: string) => {
            await readKeys([key]);
            return objectByKey(key)?.declaration;
          };
          /** A type name -> its object key; null for a type outside the project (a library's, elementary). */
          const typeKey = (t: string) => (index.byKey.has(t) ? t : null);
          /** The project type a type extends (FB_B EXTENDS FB_A, ST_B EXTENDS ST_A), undefined when none. */
          const baseOf = async (key: string): Promise<string | undefined> => {
            const d = await declOf(key);
            if (!d) return undefined;
            const text = blankComments(d);
            const body = /^\s*(?:VAR\w*|STRUCT|UNION)\b/im.exec(text);
            const m = new RegExp(`\\bEXTENDS\\s+(${IDENT}(?:\\s*\\.\\s*${IDENT})*)`, "i").exec(body ? text.slice(0, body.index) : text);
            return m ? (typeKey(m[1]!.split(".").pop()!.trim().toLowerCase()) ?? undefined) : undefined;
          };
          const ownerOrDerived = async (key: string) => {
            for (let k: string | undefined = key, n = 0; k && n < 16; k = await baseOf(k), n++) if (k === ownerKey) return true;
            return false;
          };
          /** The type of a member of a project type (or of its bases): a variable's type, or the member itself for a method or action. */
          const memberOf = async (key: string, member: string): Promise<string | null | undefined> => {
            for (let k: string | undefined = key, n = 0; k && n < 16; k = await baseOf(k), n++) {
              const d = await declOf(k);
              const t = d ? declaredType(d, member) : undefined;
              if (t) return typeKey(t);
              if (index.byKey.has(`${k}.${member.toLowerCase()}`)) return `${k}.${member.toLowerCase()}`;
            }
            return undefined;
          };
          const gvlKeys = tree.nodes.filter((n) => n.kind === "gvl").map((n) => index.key(n));
          /**
           * The type a chain in front of the name leads to, seen from object `at`: a project
           * object's key, null for something outside the project (a library type or enum, a
           * device, a library FB instance), undefined when that can't be told.
           */
          const resolve = async (chain: string, at: string): Promise<string | null | undefined> => {
            const [first, ...rest] = chain.split(".");
            const f = first!.toLowerCase();
            const root = at.split(".")[0]!;
            let t: string | null | undefined;
            if (f === "this") t = index.byKey.has(root) ? root : undefined;
            else if (f === "super") t = await baseOf(root);
            else {
              let found = false;
              // A variable of the object, of the objects it is part of, of their bases, of a GVL.
              for (let k = at; k && !found; k = parentKey(k)) {
                const d = await declOf(k);
                const dt = d ? declaredType(d, first!) : undefined;
                if (dt) (t = typeKey(dt)), (found = true);
              }
              const base = found ? undefined : await baseOf(root);
              if (base) {
                const mt = await memberOf(base, first!);
                if (mt !== undefined) (t = mt), (found = true);
              }
              if (!found) {
                await readKeys(gvlKeys);
                for (const g of gvlKeys) {
                  const d = objectByKey(g)?.declaration;
                  const dt = d ? declaredType(d, first!) : undefined;
                  if (dt) {
                    (t = typeKey(dt)), (found = true);
                    break;
                  }
                }
              }
              // Else an object of the project (GVL_IO.x, PRG_A.x, E_Mode.x, a function), or a name from outside it (SMC_COORD_SYSTEM.MCS, a device).
              if (!found) t = index.byKey.has(f) ? f : null;
            }
            for (const p of rest) {
              if (!t) return t;
              t = await memberOf(t, p);
            }
            return t;
          };
          ownsPath = async (prefix) => {
            const t = await resolve(prefix.join("."), "");
            return t === null ? false : t === undefined ? undefined : ownerOrDerived(t);
          };
          const declarers = new Set(declKeys);
          /** Whose variable an unqualified use in object `key` is: the closest declaration, through the objects it is part of and their bases. */
          const plainIsOwners = async (key: string) => {
            for (let k = key; k; k = parentKey(k)) {
              if (k === ownerKey) return true;
              if (declarers.has(k)) return false;
            }
            for (let k = await baseOf(key.split(".")[0]!), n = 0; k && n < 16; k = await baseOf(k), n++) {
              if (k === ownerKey) return true;
              if (declarers.has(k)) return false;
            }
            return ownerNode.kind === "gvl";
          };
          const unclear: string[] = [];
          const kept: Ref[] = [];
          for (const x of refs) {
            const key = keyOfRef(x);
            const loc = parseLocation(x.location);
            const o = objectByKey(key);
            const text = loc && o ? (loc.part === "declaration" ? o.declaration : o.implementation) : undefined;
            if (!loc) {
              // A visualization element ('Visu_Main.Update', 'Element ID 8') names the full path it binds ('PLC_PRG.fbA.iX'):
              // reported below as not changed, unless the path leads to another type's member.
              const parts = memberChain(x.text.replace(/\s*\([^()]*\)\s*$/, ""));
              if (parts.length > 1 && parts[parts.length - 1]!.toLowerCase() === oldName.toLowerCase()) {
                const t = await resolve(parts.slice(0, -1).join("."), "");
                if (typeof t === "string" && !(await ownerOrDerived(t))) continue;
              }
              kept.push(x);
              continue;
            }
            if (text === undefined) {
              // No ST text to look at (a graphical body, an object not in the tree): reported below, unless it is clearly another variable.
              let other = false;
              for (let k = key; k && k !== ownerKey && !other; k = parentKey(k)) other = declarers.has(k);
              if (!other) kept.push(x);
              continue;
            }
            const use = useContext(text, loc.line, loc.col, oldName);
            // Another object's declaration of the name (a variable, struct member, enum value 'MCS := 1') is its own.
            if (/^declaration$/i.test(x.access) && key !== ownerKey && !use?.chain) continue;
            const yes =!use ? undefined : use.how === "plain" ? await plainIsOwners(key) : use.chain ? await resolve(use.chain, key).then((t) => (t === null ? false : t === undefined ? undefined : ownerOrDerived(t))) : undefined;
            if (yes === undefined) unclear.push(`${x.pou} ${x.location}: ${x.text}`.replace(/:\s*$/, ""));
            else if (yes) kept.push(x);
          }
          if (unclear.length)
            throw new Error(
              `These uses of ${oldName} can't be told apart from ${owner}.${oldName} (nothing was changed):\n${unclear.map((u) => `- ${u}`).join("\n")}\nRename them by hand with write_object, or rename what they go through first.`,
            );
          refs = kept;
        }

        // A constant used in type bounds (ARRAY[0..c_iMax - 1], STRING(c_iLen)): CODESYS's
        // cross-references leave these out, so the declarations in its scope are searched.
        const bounds = new Map<string, Spot[]>();
        if (kind === "variable") {
          const declRef = refs.find((x) => /^declaration$/i.test(x.access) && keyOfRef(x) === ownerKey);
          const dl = declRef ? parseLocation(declRef.location) : undefined;
          const ownerText = textOf.get(ownerNode.path.toLowerCase())?.declaration;
          if (dl && ownerText && isConstantAt(ownerText, dl.line)) {
            const isGvl = ownerNode.kind === "gvl";
            const inside = (p: string) => p === ownerNode.path || p.startsWith(`${ownerNode.path}/`);
            const scope = tree.nodes.filter((n) => (isGvl ? ["pou", "method", "gvl", "dut", "property"].includes(n.kind) : inside(n.path)));
            const need = scope.map((n) => n.path).filter((p) => !textOf.has(p.toLowerCase()));
            if (need.length) for (const o of (await b.call<{ objects: ReadObject[] }>("objects.read", { paths: need })).objects) textOf.set(o.path.toLowerCase(), o);
            for (const n of scope) {
              const o = textOf.get(n.path.toLowerCase());
              if (!o?.declaration) continue;
              const own = n.path === ownerNode.path;
              // Bare names in another object are the owner's only if that object doesn't declare its own.
              const bare = own || (declaredType(o.declaration, oldName) === undefined && (isGvl || inside(n.path)));
              const spots = boundUses(o.declaration, oldName, { qualifier: isGvl ? ownerName : undefined, bare });
              if (spots.length) bounds.set(n.path, spots);
            }
          }
        }

        const byObj = new Map<string, { declaration: Spot[]; implementation: Spot[] }>();
        const skipped: string[] = [];
        // Uses without a line (visualization elements): this rename can't change them, and the build fails until they are.
        const noLine = new Map<string, string[]>();
        for (const x of refs) {
          const loc = parseLocation(x.location);
          if (!loc) {
            const obj = x.pou.replace(/\.Update$/i, "");
            const at = x.location.replace(/^Element ID\s*/i, "").trim();
            const seen = noLine.get(obj) ?? [];
            if (at && !seen.includes(at)) seen.push(at);
            noLine.set(obj, seen);
            continue;
          }
          const path = pathOf(x);
          if (!path) {
            skipped.push(`${x.pou} (not found in the project tree)`);
            continue;
          }
          const e = byObj.get(path) ?? { declaration: [], implementation: [] };
          e[loc.part].push({ line: loc.line, ...(loc.col ? { col: loc.col } : {}) });
          byObj.set(path, e);
        }
        // The HMI spec (<project>.hmi.json) binds variables by their full path: the owner's are
        // rewritten, so hmi_export_codesys builds its pages with the new name.
        let hmi = "";
        const hmiScreens: string[] = [];
        const hmiFile = ctx.hmi?.file();
        if (hmiFile && existsSync(hmiFile)) {
          try {
            const spec = JSON.parse(readFileSync(hmiFile, "utf8")) as { screens?: { name?: unknown }[] };
            for (const s of spec.screens ?? []) if (typeof s?.name === "string") hmiScreens.push(s.name.toLowerCase());
            const r = await renameHmiPaths(spec.screens ?? [], kind, oldName, newName, ownsPath);
            if (r.changed.length) {
              writeFileSync(hmiFile, `${JSON.stringify({ ...spec, screens: r.data }, null, 2)}\n`, "utf8");
              const pairs = [...new Set(r.changed.map((c) => `${c.from} -> ${c.to}`))];
              hmi = `HMI: ${r.changed.length} binding(s) updated in ${basename(hmiFile)} (${pairs.slice(0, 6).join("; ")}${pairs.length > 6 ? "; ..." : ""}).`;
            }
            if (r.unclear.length) skipped.push(`${basename(hmiFile)}: ${[...new Set(r.unclear)].join(", ")} (can't tell whose ${oldName} it is)`);
          } catch (e) {
            skipped.push(`${basename(hmiFile)} (${(e as Error).message})`);
          }
        }
        // A page hmi_export_codesys makes (Visu_<screen>, Dlg_<screen>_<tag>) is rebuilt from the spec; any other visualization is changed by hand.
        const generated = (obj: string) => hmiScreens.some((s) => obj.toLowerCase() === `visu_${s}` || obj.toLowerCase().startsWith(`dlg_${s}_`));
        const rebuild: string[] = [];
        for (const [obj, ids] of noLine) {
          const where = `${obj} (${ids.length ? `visualization element${ids.length === 1 ? "" : "s"} ${ids.join(", ")}` : "no location"})`;
          if (generated(obj)) rebuild.push(obj);
          else skipped.push(where);
        }
        if (rebuild.length) hmi = `${hmi ? `${hmi} ` : ""}Run hmi_export_codesys: ${rebuild.join(", ")} still bind${rebuild.length === 1 ? "s" : ""} the old name, and the build fails until the HMI is rebuilt.`;
        if (kind === "pou") {
          const e = byObj.get(ownerNode.path) ?? { declaration: [], implementation: [] };
          e.declaration.push({ line: 1 });
          byObj.set(ownerNode.path, e);
        }
        for (const [path, spots] of bounds) {
          const e = byObj.get(path) ?? { declaration: [], implementation: [] };
          e.declaration.push(...spots);
          byObj.set(path, e);
        }
        const missing = [...byObj.keys()].filter((p) => !textOf.has(p.toLowerCase()));
        if (missing.length) for (const o of (await b.call<{ objects: ReadObject[] }>("objects.read", { paths: missing })).objects) textOf.set(o.path.toLowerCase(), o);

        const changed: string[] = [];
        let count = 0;
        for (const [path, spots] of byObj) {
          const o = textOf.get(path.toLowerCase());
          if (!o || o.error) {
            skipped.push(`${path}${o?.error ? ` (${o.error})` : ""}`);
            continue;
          }
          const args: Record<string, string> = { path: o.path };
          if (spots.declaration.length && o.declaration !== undefined) {
            const d = renameAt(o.declaration, spots.declaration, oldName, newName);
            if (d.done) (args.declaration = d.text), (count += d.done);
          }
          if (spots.implementation.length) {
            if (o.implementation === undefined) skipped.push(`${o.path} (graphical body)`);
            else {
              const im = renameAt(o.implementation, spots.implementation, oldName, newName);
              if (im.done) (args.implementation = im.text), (count += im.done);
            }
          }
          if (args.declaration || args.implementation) {
            await b.call("object.write", { ...args, save: false });
            changed.push(o.path);
          }
        }
        if (kind === "pou") await b.call("object.rename", { path: ownerNode.path, new_name: newName, save: false });

        // An event task triggered by the renamed variable (or by a variable of the renamed GVL/program).
        let events = "";
        {
          const t = await b.call<{ tasks: { name: string; event?: string | null }[] }>("tasks.list", {}).catch(() => ({ tasks: [] as { name: string; event?: string | null }[] }));
          const moved: string[] = [];
          for (const task of t.tasks) {
            const to = task.event ? renamedEvent(task.event, kind, ownerName, oldName, newName, ownerNode.kind === "gvl") : undefined;
            if (!to) continue;
            await b.call("task.configure", { name: task.name, event: to, save: false });
            moved.push(`${task.name} (${task.event} -> ${to})`);
          }
          if (moved.length) events = `Task event updated: ${moved.join(", ")}.`;
          else if (eventRefs) skipped.push(`the event of ${eventRefs} task(s) (configure_task)`);
        }

        // I/O channels mapped to the renamed variable (or program/GVL): their mapping strings name it.
        let io = "";
        if (ioRefs) {
          const app = tree.application ?? "Application";
          const pairs: { from: string; to: string }[] = [];
          const unresolved: string[] = [];
          if (kind === "pou") pairs.push({ from: `${app}.${oldName}`, to: `${app}.${newName}` });
          else {
            // Each I/O reference names its mapping in full ('GVL_IO.aMeas[0].wConf', 'PLC_PRG.fbA.fbInner.iX'):
            // follow the declarations along it to the type that holds the name, and remap it if that's the owner.
            const declOf = async (name: string) => {
              const n = index.find(name);
              if (!n) return undefined;
              let o = textOf.get(n.path.toLowerCase());
              if (!o) {
                o = (await b.call<{ objects: ReadObject[] }>("objects.read", { paths: [n.path] })).objects[0];
                if (o) textOf.set(n.path.toLowerCase(), o);
              }
              return o?.declaration;
            };
            const holder = async (parts: string[]): Promise<string | undefined> => {
              if (!parts.length) return undefined;
              if (parts.length === 1) return parts[0]!.toLowerCase(); // GVL_IO.x, PLC_PRG.x
              let type: string | undefined = parts[0]!;
              for (const p of parts.slice(1)) {
                const d: string | undefined = type ? await declOf(type) : undefined;
                type = d ? declaredType(d, p) : undefined;
                if (!type) return undefined;
              }
              return type;
            };
            const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            let untold = 0;
            for (const x of ioList) {
              // The text is 'GVL_IO.aMeas[0].wConf (Read)'.
              const full = x.text.replace(/\s*\([^()]*\)\s*$/, "").trim().replace(new RegExp(`^${esc(app)}\\s*\\.\\s*`, "i"), "");
              if (!full) {
                untold++;
                continue;
              }
              const parts = memberChain(full);
              if (parts[parts.length - 1]?.toLowerCase() !== oldName.toLowerCase()) continue;
              const h = await holder(parts.slice(0, -1));
              if (h === undefined) unresolved.push(full);
              else if (h === ownerName.toLowerCase()) pairs.push({ from: `${app}.${full}`, to: `${app}.${full.replace(new RegExp(`${esc(oldName)}(\\s*)$`, "i"), `${newName}$1`)}` });
            }
            // References without the mapped path (not seen on SP21): the owner's own variable, indexes and members kept.
            if (untold && (ownerNode.kind === "gvl" || ownerNode.kind === "pou")) pairs.push({ from: `${app}.${ownerName}.${oldName}`, to: `${app}.${ownerName}.${newName}` });
          }
          const re = pairs.length ? await b.call<{ changed: { device: string; key: string; from: string; to: string }[] }>("devices.remap", { pairs, save: false }, { timeoutMs: 300_000 }) : { changed: [] };
          const devices = new Set(re.changed.map((c) => c.device));
          if (re.changed.length) io = `Remapped ${re.changed.length} I/O channel(s) on ${devices.size} device(s): ${re.changed.slice(0, 8).map((c) => `${c.device} ${c.from} -> ${c.to}`).join("; ")}${re.changed.length > 8 ? "; ..." : ""}.`;
          else if (pairs.length) {
            io = `The I/O configuration maps ${pairs.map((p) => p.from).join(", ")}, but no channel mapping matched: check the device tree (get_devices), or the next build fails.`;
            skipped.push("I/O mapping in the device tree");
          }
          if (unresolved.length) skipped.push(`I/O mapping ${unresolved.join(", ")} (can't tell whose ${oldName} it is)`);
        }
        await b.call("project.save", {}).catch(() => undefined);
        const text = [
          `Renamed ${kind === "pou" ? ownerNode.path : `${ownerNode.path}.${oldName}`} to ${newName}: ${count} occurrence(s) in ${changed.length} object(s) (${changed.join(", ")}).`,
          io,
          events,
          hmi,
          skipped.length ? `Not changed (do these by hand): ${skipped.join(", ")}.` : "",
          "Compile to check.",
        ]
          .filter(Boolean)
          .join("\n");
        // An error when something was left, so a batch stops.
        if (skipped.length || (count === 0 && kind === "variable")) throw new Error(count === 0 ? `Nothing was renamed.\n${text}` : text);
        return text;
      }),
  );
}

