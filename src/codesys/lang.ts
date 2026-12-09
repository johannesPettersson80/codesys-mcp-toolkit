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
  /** CODESYS's access text, in its UI language ('Declaration', 'Declaración', 'Deklaration'...). */
  access: string;
  /** The access flag, the same in every language: 'Declarative', 'Read', 'Write', 'Call'... (newer watchers). */
  flag?: string;
  /** The reference is in a visualization (its location is an element id, not a line); newer watchers. */
  visual?: boolean;
  pou: string;
  location: string;
  text: string;
}

/** The reference is a declaration: from the access flag when the watcher sends it, else from the English text. */
export function isDeclarationRef(x: { access: string; flag?: string }): boolean {
  return x.flag ? /^declarative$/i.test(x.flag) : /^declaration$/i.test(x.access);
}

/**
 * "Line 3, Column 22 (Impl)" -> where the reference is. A GVL's declaration comes as just
 * "Line 2" (CODESYS SP21): no part means the declaration, a GVL has nothing else.
 * CODESYS translates the words with its UI language ('Línea 3, columna 22 (Impl)',
 * 'Zeile 3, Spalte 22 (Impl)'), so only the numbers and the (Decl)/(Impl) part are read.
 * A visualization element's location ('Element ID 8', 'ID de elemento 8') has no line:
 * `visual` says so when the watcher knows; without it, a location with no (Decl)/(Impl)
 * part is taken as a line only when it is the English 'Line n'.
 */
export function parseLocation(loc: string, visual?: boolean): { line: number; col?: number; part: "declaration" | "implementation" } | undefined {
  if (visual) return undefined;
  const m = /^\s*(?:[^\d\s,()]+\s+)+(\d+)(?:\s*,\s*(?:[^\d\s,()]+\s+)+(\d+))?(?:\s*\((Decl|Impl)\))?\s*$/iu.exec(loc);
  if (!m) return undefined;
  if (!m[3] && visual === undefined && !/^\s*Line\s/i.test(loc)) return undefined;
  return { line: Number(m[1]), ...(m[2] ? { col: Number(m[2]) } : {}), part: m[3] && /^impl/i.test(m[3]) ? "implementation" : "declaration" };
}

const word = (name: string) => new RegExp(`(?<![A-Za-z0-9_])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_])`, "gi");

/** Replaces the identifier at (or after) each location; locations on one line go right to left. */
export function renameAt(text: string, spots: { line: number; col?: number }[], oldName: string, newName: string): { text: string; done: number } {
  const r = renameSpots(text, spots.map((s) => ({ ...s, oldName, newName })));
  return { text: r.text, done: r.done.length };
}

/**
 * Several renames in one text at once, each spot with its own names (a batch). The spots refer to
 * the text as it is: they are applied from the end of each line to its start, so an earlier
 * change never moves a later one; a spot without a column (CODESYS's 'Line 2') goes last on its
 * line and takes the first occurrence of its name. Returns the indexes of the spots applied.
 */
export function renameSpots(text: string, spots: { line: number; col?: number; oldName: string; newName: string }[]): { text: string; done: number[] } {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const done: number[] = [];
  const order = spots.map((s, i) => ({ s, i })).sort((a, b) => b.s.line - a.s.line || (b.s.col ?? 0) - (a.s.col ?? 0));
  const seen = new Set<string>();
  for (const { s, i } of order) {
    const key = `${s.line}:${s.col ?? 0}:${s.oldName.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const l = lines[s.line - 1];
    if (l === undefined) continue;
    const re = word(s.oldName);
    re.lastIndex = Math.max(0, (s.col ?? 1) - 1);
    const m = re.exec(l);
    if (!m) continue;
    lines[s.line - 1] = l.slice(0, m.index) + s.newName + l.slice(m.index + m[0].length);
    done.push(i);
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
  const r = await renameHmiPathsBatch(data, [{ kind, oldName, newName, owns }]);
  return { data: r.data, changed: r.changed, unclear: r.unclear.map((u) => u.path) };
}

/**
 * renameHmiPaths for several renames at once (a batch). Each part of a path is judged on the
 * path as it was, so renaming `fbA` and `FB_A.x` in one batch both apply to 'PLC_PRG.fbA.x'.
 * `changed` and `unclear` name the rename (its index) that changed or couldn't place a part.
 */
export async function renameHmiPathsBatch(
  data: unknown,
  renames: { kind: "variable" | "pou"; oldName: string; newName: string; owns: (prefix: string[]) => Promise<boolean | undefined> }[],
): Promise<{ data: unknown; changed: { from: string; to: string; renames: number[] }[]; unclear: { path: string; rename: number }[] }> {
  const changed: { from: string; to: string; renames: number[] }[] = [];
  const unclear: { path: string; rename: number }[] = [];
  const olds = renames.map((r) => r.oldName.toLowerCase());
  const path = /(?<![A-Za-z0-9_.#])[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?(?:\.[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?)+/g;
  const one = async (p: string): Promise<string> => {
    const segs = [...p.matchAll(/([A-Za-z_][A-Za-z0-9_]*)(\[[^\]]*\])?/g)].map((m) => ({ name: m[1]!, index: m[2] ?? "" }));
    const original = segs.map((s) => s.name);
    const by: number[] = [];
    for (let i = 0; i < segs.length; i++) {
      const maybe: number[] = [];
      for (let k = 0; k < renames.length; k++) {
        if (original[i]!.toLowerCase() !== olds[k]) continue;
        const r = renames[k]!;
        const yes = r.kind === "pou" ? i === 0 : i > 0 ? await r.owns(original.slice(0, i)) : false;
        if (yes) {
          segs[i]!.name = r.newName;
          by.push(k);
          maybe.length = 0;
          break;
        }
        if (yes === undefined) maybe.push(k);
      }
      for (const k of maybe) unclear.push({ path: p, rename: k });
    }
    if (!by.length) return p;
    const to = segs.map((s) => s.name + s.index).join(".");
    changed.push({ from: p, to, renames: by });
    return to;
  };
  const walk = async (v: unknown): Promise<unknown> => {
    if (typeof v === "string") {
      const low = v.toLowerCase();
      if (!olds.some((o) => low.includes(o))) return v;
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

type RenameKind = "variable" | "pou";
interface RenameSpec {
  kind: RenameKind;
  owner: string;
  name?: string;
  newName: string;
}
type Edits = Map<string, { declaration: Spot[]; implementation: Spot[] }>;
/** One rename, worked out on the project as it is, before anything is written. */
interface RenamePlan {
  kind: RenameKind;
  ownerNode: TreeNode;
  ownerName: string;
  oldName: string;
  newName: string;
  /** 'Folder1/FB_A.iFoo' or 'Folder1/FB_A'. */
  label: string;
  edits: Edits;
  /** For a full path (an HMI binding): whether its parts lead to the owner; undefined when that can't be told. */
  owns: (prefix: string[]) => Promise<boolean | undefined>;
  ioRefs: number;
  ioPairs: { from: string; to: string }[];
  ioUnresolved: string[];
  eventRefs: number;
  /** Uses in visualization elements: object -> element ids. */
  noLine: Map<string, string[]>;
  /** Other uses without a line (an LD or FBD network, a CFC box): object -> CODESYS's locations. */
  graphical: Map<string, string[]>;
  skipped: string[];
}
/** What the renames of one call share: the project tree and the texts read so far (as they were). */
interface RenameShared {
  b: AppContext["bridge"];
  tree: { nodes: TreeNode[]; application?: string | null };
  index: ObjectIndex;
  textOf: Map<string, ReadObject>;
}

const renameOne = z.object({
  kind: z.enum(["variable", "pou"]),
  owner: z.string().describe("POU or GVL that declares the variable, or the POU to rename, e.g. 'FB_Pump' or 'Folder1/FB_Pump'"),
  name: z.string().optional().describe("The variable's current name (kind 'variable')"),
  newName: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
});

export function registerRenameAction(reg: RegisterAction, ctx: AppContext, run: (fn: () => Promise<string>) => Promise<ActionResult>): void {
  reg(
    "rename_symbol",
    {
      description:
        "Rename a variable or a POU everywhere it is used, from CODESYS's cross-references: the declaration, every read, write and call, instance declarations of a renamed FB, a constant in array and STRING bounds, the event of an event task, and I/O channels in the device tree mapped to it (also through structs and nested instances). Works for objects in folders. kind 'variable': name is the variable, owner the POU, GVL or DUT that declares it. Only the owner's variable is renamed: its own uses (in its methods, actions and derived FBs too) and uses through an instance of it, a named argument of a call of it, or GVL_X.name; another variable, struct member, library FB parameter, enum literal or global name of the same name is left alone, and a use that can't be told apart stops the rename before anything changes. kind 'pou': owner is the POU to rename. The HMI screens (hmi.json) get the new name too; a page hmi_export_codesys made still binds the old one until you run hmi_export_codesys again. An error when something couldn't be changed. Compile afterwards. Graphical bodies and hand-made visualizations that need changes are reported, not changed. Many renames: pass them as renames: [{kind, owner, name, newName}, ...] in one call (much faster than one call each: one build, one write per object, one save; every rename is checked before anything changes). dry_run: true lists what would change and changes nothing. check: true builds before and after and undoes the whole call if it brought new build errors (not counting errors in pages hmi_export_codesys made, which only need exporting again).",
      inputSchema: z.object({
        kind: z.enum(["variable", "pou"]).optional(),
        owner: z.string().optional().describe("POU or GVL that declares the variable, or the POU to rename, e.g. 'FB_Pump' or 'Folder1/FB_Pump'"),
        name: z.string().optional().describe("The variable's current name (kind 'variable')"),
        newName: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
        renames: z.array(renameOne).min(1).max(1000).optional().describe("Several renames in one call, instead of kind/owner/name/newName"),
        dry_run: z.boolean().optional().describe("List what would change (per object, the I/O channels, task events and HMI bindings) and change nothing"),
        check: z.boolean().optional().describe("Build before and after, and undo everything this call changed if the build has new errors"),
      }),
    },
    async ({ kind, owner, name, newName, renames, dry_run, check }) =>
      run(async () => {
        const specs: RenameSpec[] = renames ?? (kind && owner && newName ? [{ kind, owner, name, newName }] : []);
        if (!specs.length) throw new Error("Give kind, owner, name (for a variable) and newName, or renames: [{kind, owner, name, newName}, ...].");
        if (renames && (kind || owner || name || newName)) throw new Error("Give either renames or kind/owner/name/newName, not both.");
        // Checked before anything changes, for the whole batch.
        const problems: string[] = [];
        const label = (s: RenameSpec) => (s.kind === "variable" ? `${s.owner}.${s.name ?? "?"}` : s.owner);
        for (const s of specs) {
          if (s.kind === "variable" && !s.name) {
            if (specs.length === 1) throw new Error("Give the variable's name.");
            problems.push(`${label(s)}: give the variable's name.`);
          }
          // A reserved name breaks the build, and the next renames need a compiling project.
          if (isReservedName(s.newName)) {
            const why = `${s.newName} can't be used as a name: CODESYS reserves ${s.newName.toUpperCase()} (a keyword, operator or type name).`;
            if (specs.length === 1) throw new Error(`${why} Nothing was changed; choose another name.`);
            problems.push(`${label(s)} -> ${s.newName}: ${why}`);
          }
        }
        if (specs.length > 1) {
          // A new name that another rename of the same scope (the same owner, or the POU names) frees: order would matter.
          const scope = (s: RenameSpec) => (s.kind === "pou" ? "pou:" : `var:${s.owner.toLowerCase()}:`);
          const olds = new Set(specs.map((s) => scope(s) + (s.kind === "pou" ? s.owner.split("/").pop()! : s.name ?? "").toLowerCase()));
          const seen = new Map<string, { label: string; n: number }>();
          for (const s of specs) {
            const k = `${s.kind}:${s.owner.toLowerCase()}:${(s.name ?? "").toLowerCase()}`;
            const e = seen.get(k) ?? { label: label(s), n: 0 };
            e.n++;
            seen.set(k, e);
            if (olds.has(scope(s) + s.newName.toLowerCase())) problems.push(`${label(s)} -> ${s.newName}: another rename of this call renames ${s.newName}; do these in two calls.`);
          }
          for (const e of seen.values()) if (e.n > 1) problems.push(`${e.label} is renamed ${e.n} times.`);
          const targets = new Map<string, string>();
          for (const s of specs) {
            const t = `${s.kind}:${s.kind === "variable" ? s.owner.toLowerCase() : ""}:${s.newName.toLowerCase()}`;
            const before = targets.get(t);
            if (before) problems.push(`${label(s)} and ${before} would both be called ${s.newName}.`);
            else targets.set(t, label(s));
          }
        }
        if (problems.length) throw new Error(`${specs.length > 1 ? "Nothing was changed: these renames can't be done" : "Nothing was changed"}:\n${[...new Set(problems)].map((p) => `- ${p}`).join("\n")}`);

        const b = ctx.bridge;
        const tree = await b.call<{ nodes: TreeNode[]; application?: string | null }>("tree", {});
        const sh: RenameShared = { b, tree, index: new ObjectIndex(tree.nodes), textOf: new Map() };
        // Every rename is worked out on the project as it is: one build (for the cross-references), nothing written yet.
        const plans: RenamePlan[] = [];
        const failed: string[] = [];
        for (const [i, s] of specs.entries()) {
          try {
            plans.push(await planRename(sh, s, i === 0));
          } catch (e) {
            failed.push(specs.length > 1 ? `${label(s)} -> ${s.newName}: ${(e as Error).message}` : (e as Error).message);
          }
        }
        if (failed.length) throw new Error(specs.length > 1 ? `Nothing was changed: these renames can't be done:\n${failed.map((f) => `- ${f.replace(/\n/g, "\n  ")}`).join("\n")}` : failed[0]!);
        return applyRenames(ctx, sh, plans, { dryRun: !!dry_run, check: !!check, batch: specs.length > 1 });
      }),
  );
}

/** Works out one rename without changing anything: the spots to edit, I/O pairs, and what can't be changed. */
async function planRename(sh: RenameShared, spec: RenameSpec, build: boolean): Promise<RenamePlan> {
  const { b, tree, index, textOf } = sh;
  const { kind, owner, newName } = spec;
  const ownerNode = index.find(owner);
  if (!ownerNode) throw new Error(`There is no object '${owner}' in the application (get_project_tree lists them).`);
  const ownerKey = index.key(ownerNode);
  const ownerName = ownerNode.name;
  const oldName = kind === "pou" ? ownerName : spec.name!;
  const r = await b.call<{ references: Ref[] }>("lang.xref", { name: oldName, kind: kind === "pou" ? "pou" : "variable", build }, { timeoutMs: 300_000 });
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

  const declKeys = [...new Set(refs.filter(isDeclarationRef).map(keyOfRef))];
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
  const readPaths = async (paths: string[]) => {
    const need = [...new Set(paths)].filter((p) => !textOf.has(p.toLowerCase()));
    if (need.length) for (const o of (await b.call<{ objects: ReadObject[] }>("objects.read", { paths: need })).objects) textOf.set(o.path.toLowerCase(), o);
  };
  await readPaths([...wanted]);
  const objectByKey = (key: string) => {
    const n = index.byKey.get(key)?.[0];
    return n ? textOf.get(n.path.toLowerCase()) : undefined;
  };
  const readKeys = async (keys: string[]) => readPaths(keys.map((k) => index.byKey.get(k)?.[0]?.path).filter((p): p is string => !!p));

  // Keep the owner's uses only, also inside the owner: other variables, struct members,
  // library FB parameters, enum literals and global names can have the same name.
  let owns: (prefix: string[]) => Promise<boolean | undefined> = async () => undefined;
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
    owns = async (prefix) => {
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
      const loc = parseLocation(x.location, x.visual);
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
      if (isDeclarationRef(x) && key !== ownerKey && !use?.chain) continue;
      const yes = !use ? undefined : use.how === "plain" ? await plainIsOwners(key) : use.chain ? await resolve(use.chain, key).then((t) => (t === null ? false : t === undefined ? undefined : ownerOrDerived(t))) : undefined;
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
    const declRef = refs.find((x) => isDeclarationRef(x) && keyOfRef(x) === ownerKey);
    const dl = declRef ? parseLocation(declRef.location, declRef.visual) : undefined;
    const ownerText = textOf.get(ownerNode.path.toLowerCase())?.declaration;
    if (dl && ownerText && isConstantAt(ownerText, dl.line)) {
      const isGvl = ownerNode.kind === "gvl";
      const inside = (p: string) => p === ownerNode.path || p.startsWith(`${ownerNode.path}/`);
      const scope = tree.nodes.filter((n) => (isGvl ? ["pou", "method", "gvl", "dut", "property"].includes(n.kind) : inside(n.path)));
      await readPaths(scope.map((n) => n.path));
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

  const edits: Edits = new Map();
  const skipped: string[] = [];
  const noLine = new Map<string, string[]>();
  const graphical = new Map<string, string[]>();
  for (const x of refs) {
    const loc = parseLocation(x.location, x.visual);
    if (!loc) {
      // A visualization element, by the watcher's flag; an older watcher sends none: 'Visu_X.Update', 'Element ID 8'.
      const visual = x.visual ?? (/\.Update$/i.test(x.pou) || /^Element ID\b/i.test(x.location));
      const obj = visual ? x.pou.replace(/\.Update$/i, "") : x.pou;
      // The element id: the number that ends 'Element ID 8' in any UI language, else the whole location.
      const at = (visual ? (/(\d+)\s*$/.exec(x.location)?.[1] ?? x.location) : x.location).trim();
      const into = visual ? noLine : graphical;
      const seen = into.get(obj) ?? [];
      if (at && !seen.includes(at)) seen.push(at);
      into.set(obj, seen);
      continue;
    }
    const path = pathOf(x);
    if (!path) {
      skipped.push(`${x.pou} (not found in the project tree)`);
      continue;
    }
    const e = edits.get(path) ?? { declaration: [], implementation: [] };
    e[loc.part].push({ line: loc.line, ...(loc.col ? { col: loc.col } : {}) });
    edits.set(path, e);
  }
  if (kind === "pou") {
    const e = edits.get(ownerNode.path) ?? { declaration: [], implementation: [] };
    e.declaration.push({ line: 1 });
    edits.set(ownerNode.path, e);
  }
  for (const [path, spots] of bounds) {
    const e = edits.get(path) ?? { declaration: [], implementation: [] };
    e.declaration.push(...spots);
    edits.set(path, e);
  }
  await readPaths([...edits.keys()]);

  // I/O channels mapped to the renamed variable (or program/GVL): their mapping strings name it.
  const ioPairs: { from: string; to: string }[] = [];
  const ioUnresolved: string[] = [];
  if (ioRefs) {
    const app = tree.application ?? "Application";
    if (kind === "pou") ioPairs.push({ from: `${app}.${oldName}`, to: `${app}.${newName}` });
    else {
      // Each I/O reference names its mapping in full ('GVL_IO.aMeas[0].wConf', 'PLC_PRG.fbA.fbInner.iX'):
      // follow the declarations along it to the type that holds the name, and remap it if that's the owner.
      const declOf = async (name: string) => {
        const n = index.find(name);
        if (!n) return undefined;
        await readPaths([n.path]);
        return textOf.get(n.path.toLowerCase())?.declaration;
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
        if (h === undefined) ioUnresolved.push(full);
        else if (h === ownerName.toLowerCase()) ioPairs.push({ from: `${app}.${full}`, to: `${app}.${full.replace(new RegExp(`${esc(oldName)}(\\s*)$`, "i"), `${newName}$1`)}` });
      }
      // References without the mapped path (not seen on SP21): the owner's own variable, indexes and members kept.
      if (untold && (ownerNode.kind === "gvl" || ownerNode.kind === "pou")) ioPairs.push({ from: `${app}.${ownerName}.${oldName}`, to: `${app}.${ownerName}.${newName}` });
    }
  }
  return {
    kind,
    ownerNode,
    ownerName,
    oldName,
    newName,
    label: kind === "pou" ? ownerNode.path : `${ownerNode.path}.${oldName}`,
    edits,
    owns,
    ioRefs,
    ioPairs,
    ioUnresolved,
    eventRefs,
    noLine,
    graphical,
    skipped,
  };
}

/**
 * I/O pairs that devices.remap applies first-match-wins, longest first: each pair also gets the
 * new names of the shorter pairs that are a prefix of it ('App.PRG_A.fbA.iX -> App.PRG_A.fbA.iY'
 * with 'App.PRG_A.fbA -> App.PRG_A.fbB' becomes 'App.PRG_A.fbA.iX -> App.PRG_A.fbB.iY'), so a
 * channel through two renamed variables gets both.
 */
export function composeIoPairs<T extends { from: string; to: string }>(pairs: T[]): T[] {
  const sorted = [...pairs].sort((x, y) => y.from.length - x.from.length);
  const under = (path: string, prefix: string) => path.length > prefix.length && path.toLowerCase().startsWith(prefix.toLowerCase()) && !/[A-Za-z0-9_]/.test(path[prefix.length]!);
  return sorted.map((p) => {
    let to = p.to;
    // Longest prefix first: each shorter one still finds its old name in front.
    for (const q of sorted) if (q !== p && under(p.from, q.from) && under(to, q.from)) to = q.to + to.slice(q.from.length);
    return { ...p, to };
  });
}

/**
 * Applies the planned renames: one write per object (all renames of the batch in it at once),
 * then POU renames, task events, I/O channels, the HMI spec, and one save. With dryRun only
 * says what would change; with check builds before and after and undoes it all on new errors.
 */
async function applyRenames(ctx: AppContext, sh: RenameShared, plans: RenamePlan[], opts: { dryRun: boolean; check: boolean; batch: boolean }): Promise<string> {
  const { b, textOf } = sh;
  const errorsOf = async () => {
    const r = await b.call<{ messages: { severity: string; text: string; object?: string }[] }>("build", {}, { timeoutMs: 900_000 });
    return r.messages.filter((m) => /error/i.test(m.severity));
  };
  const before = opts.check && !opts.dryRun ? await errorsOf() : [];

  // All edits per object, each spot with its rename; a place two renames would change is refused.
  type Change = { part: "declaration" | "implementation"; line: number; col?: number; plan: number };
  const perObject = new Map<string, Change[]>();
  plans.forEach((p, i) => {
    for (const [path, e] of p.edits)
      for (const part of ["declaration", "implementation"] as const) for (const s of e[part]) perObject.set(path, [...(perObject.get(path) ?? []), { part, ...s, plan: i }]);
  });
  const clash: string[] = [];
  for (const [path, list] of perObject) {
    const at = new Map<string, number>();
    for (const c of list) {
      if (c.col === undefined) continue;
      const k = `${c.part}:${c.line}:${c.col}`;
      const other = at.get(k);
      if (other !== undefined && other !== c.plan) clash.push(`${path} ${c.part} line ${c.line}, column ${c.col}: ${plans[other]!.label} and ${plans[c.plan]!.label}`);
      at.set(k, c.plan);
    }
  }
  if (clash.length) throw new Error(`Nothing was changed: two renames of this call would change the same place:\n${clash.map((c) => `- ${c}`).join("\n")}`);

  const count = plans.map(() => 0);
  const objectsOf = plans.map(() => new Set<string>());
  const skippedOf = plans.map((p) => [...p.skipped]);
  const writes: { path: string; declaration?: string; implementation?: string; before: ReadObject }[] = [];
  const preview: string[] = [];
  for (const [path, list] of perObject) {
    const o = textOf.get(path.toLowerCase());
    if (!o || o.error) {
      for (const pi of new Set(list.map((c) => c.plan))) skippedOf[pi]!.push(`${path}${o?.error ? ` (${o.error})` : ""}`);
      continue;
    }
    const w: (typeof writes)[number] = { path: o.path, before: o };
    const lines: string[] = [];
    for (const part of ["declaration", "implementation"] as const) {
      const cs = list.filter((c) => c.part === part);
      if (!cs.length) continue;
      const text = o[part];
      if (text === undefined) {
        for (const pi of new Set(cs.map((c) => c.plan))) skippedOf[pi]!.push(`${o.path} (graphical body)`);
        continue;
      }
      const r = renameSpots(text, cs.map((c) => ({ line: c.line, ...(c.col ? { col: c.col } : {}), oldName: plans[c.plan]!.oldName, newName: plans[c.plan]!.newName })));
      if (!r.done.length) continue;
      w[part] = r.text;
      for (const i of r.done) {
        count[cs[i]!.plan]!++;
        objectsOf[cs[i]!.plan]!.add(o.path);
      }
      if (opts.dryRun) {
        // Per line, in reading order.
        const byLine = new Map<number, { col: number; what: string }[]>();
        for (const i of r.done) byLine.set(cs[i]!.line, [...(byLine.get(cs[i]!.line) ?? []), { col: cs[i]!.col ?? 0, what: `${plans[cs[i]!.plan]!.oldName} -> ${plans[cs[i]!.plan]!.newName}` }]);
        const said = (l: { col: number; what: string }[]) => [...new Set(l.sort((a, c) => a.col - c.col).map((x) => x.what))].join(", ");
        lines.push(`${part === "declaration" ? "decl" : "impl"} ${[...byLine].sort((a, c) => a[0] - c[0]).map(([l, s]) => `L${l} ${said(s)}`).join("; ")}`);
      }
    }
    if (w.declaration !== undefined || w.implementation !== undefined) {
      writes.push(w);
      if (opts.dryRun) preview.push(`  ${o.path}: ${lines.join(" | ")}`);
    }
  }
  const varFirst = [...plans.keys()].sort((x, y) => Number(plans[x]!.kind === "pou") - Number(plans[y]!.kind === "pou"));

  // Task events, I/O pairs and HMI bindings, worked out before anything is written.
  const tasks = await b.call<{ tasks: { name: string; event?: string | null }[] }>("tasks.list", {}).catch(() => ({ tasks: [] as { name: string; event?: string | null }[] }));
  const eventMoves: { task: string; from: string; to: string }[] = [];
  const eventsOf = plans.map(() => 0);
  for (const task of tasks.tasks) {
    if (!task.event) continue;
    let ev = task.event;
    for (const i of varFirst) {
      const p = plans[i]!;
      const to = renamedEvent(ev, p.kind, p.ownerName, p.oldName, p.newName, p.ownerNode.kind === "gvl");
      if (to) (ev = to), eventsOf[i]!++;
    }
    if (ev !== task.event) eventMoves.push({ task: task.name, from: task.event, to: ev });
  }
  plans.forEach((p, i) => {
    if (p.eventRefs && !eventsOf[i]) skippedOf[i]!.push(`the event of ${p.eventRefs} task(s) (configure_task)`);
    if (p.ioUnresolved.length) skippedOf[i]!.push(`I/O mapping ${p.ioUnresolved.join(", ")} (can't tell whose ${p.oldName} it is)`);
  });

  let hmi = "";
  let hmiBefore: string | undefined;
  let hmiAfter: string | undefined;
  const hmiScreens: string[] = [];
  const hmiFile = ctx.hmi?.file();
  if (hmiFile && existsSync(hmiFile)) {
    try {
      hmiBefore = readFileSync(hmiFile, "utf8");
      const spec = JSON.parse(hmiBefore) as { screens?: { name?: unknown }[] };
      for (const s of spec.screens ?? []) if (typeof s?.name === "string") hmiScreens.push(s.name.toLowerCase());
      const r = await renameHmiPathsBatch(spec.screens ?? [], plans.map((p) => ({ kind: p.kind, oldName: p.oldName, newName: p.newName, owns: p.owns })));
      if (r.changed.length) {
        hmiAfter = `${JSON.stringify({ ...spec, screens: r.data }, null, 2)}\n`;
        const pairs = [...new Set(r.changed.map((c) => `${c.from} -> ${c.to}`))];
        hmi = `HMI: ${r.changed.length} binding(s) ${opts.dryRun ? "would be updated" : "updated"} in ${basename(hmiFile)} (${pairs.slice(0, 6).join("; ")}${pairs.length > 6 ? "; ..." : ""}).`;
      }
      for (const u of r.unclear) skippedOf[u.rename]!.push(`${basename(hmiFile)}: ${u.path} (can't tell whose ${plans[u.rename]!.oldName} it is)`);
    } catch (e) {
      skippedOf[0]!.push(`${basename(hmiFile)} (${(e as Error).message})`);
    }
  }
  // A page hmi_export_codesys makes (Visu_<screen>, Dlg_<screen>_<tag>) is rebuilt from the spec; any other visualization is changed by hand.
  const generated = (obj: string) => hmiScreens.some((s) => obj.toLowerCase() === `visu_${s}` || obj.toLowerCase().startsWith(`dlg_${s}_`));
  const rebuild = new Set<string>();
  plans.forEach((p, i) => {
    for (const [obj, ids] of p.noLine) {
      if (generated(obj)) rebuild.add(obj);
      else skippedOf[i]!.push(`${obj} (${ids.length ? `visualization element${ids.length === 1 ? "" : "s"} ${ids.join(", ")}` : "no location"})`);
    }
    for (const [obj, locs] of p.graphical) skippedOf[i]!.push(`${obj} (${locs.length ? locs.join("; ") : "no location"})`);
  });
  if (rebuild.size) hmi = `${hmi ? `${hmi} ` : ""}Run hmi_export_codesys: ${[...rebuild].join(", ")} still bind${rebuild.size === 1 ? "s" : ""} the old name, and the build fails until the HMI is rebuilt.`;

  // I/O: the variables' exact mappings first, then the prefixes of renamed programs and GVLs.
  // Composed, so a channel through two renamed variables ('PRG_A.fbA.iX': fbA -> fbB, iX -> iY) gets both.
  const varPairs = composeIoPairs(varFirst.filter((i) => plans[i]!.kind === "variable").flatMap((i) => plans[i]!.ioPairs.map((p) => ({ ...p, plan: i }))));
  const pouPairs = varFirst.filter((i) => plans[i]!.kind === "pou").flatMap((i) => plans[i]!.ioPairs.map((p) => ({ ...p, plan: i })));
  const remapped: { device: string; key: string; from: string; to: string }[] = [];
  const remapOf = plans.map(() => 0);
  const remap = async (pairs: { from: string; to: string; plan: number }[]) => {
    if (!pairs.length) return;
    const sorted = [...pairs].sort((x, y) => y.from.length - x.from.length);
    const r = await b.call<{ changed: { device: string; key: string; from: string; to: string }[] }>("devices.remap", { pairs: sorted.map(({ from, to }) => ({ from, to })), save: false, ...(opts.dryRun ? { dry_run: true } : {}) }, { timeoutMs: 300_000 });
    for (const c of r.changed) {
      remapped.push(c);
      // Every rename on the channel's path counts, not only the longest (fbA and its member iX).
      const low = c.from.toLowerCase();
      for (const plan of new Set(sorted.filter((x) => low.startsWith(x.from.toLowerCase()) && !/[A-Za-z0-9_]/.test(c.from[x.from.length] ?? "")).map((x) => x.plan))) remapOf[plan]!++;
    }
  };

  if (opts.dryRun) {
    await remap(varPairs);
    await remap(pouPairs);
  } else {
    for (const w of writes) await b.call("object.write", { path: w.path, ...(w.declaration !== undefined ? { declaration: w.declaration } : {}), ...(w.implementation !== undefined ? { implementation: w.implementation } : {}), save: false });
    for (const p of plans) if (p.kind === "pou") await b.call("object.rename", { path: p.ownerNode.path, new_name: p.newName, save: false });
    for (const m of eventMoves) await b.call("task.configure", { name: m.task, event: m.to, save: false });
    await remap(varPairs);
    await remap(pouPairs);
    if (hmiFile && hmiAfter !== undefined) writeFileSync(hmiFile, hmiAfter, "utf8");
  }
  plans.forEach((p, i) => {
    if (p.ioPairs.length && !remapOf[i]) skippedOf[i]!.push("I/O mapping in the device tree");
  });

  const io = remapped.length
    ? `${opts.dryRun ? "Would remap" : "Remapped"} ${remapped.length} I/O channel(s) on ${new Set(remapped.map((c) => c.device)).size} device(s): ${remapped.slice(0, 8).map((c) => `${c.device} ${c.from} -> ${c.to}`).join("; ")}${remapped.length > 8 ? "; ..." : ""}.`
    : plans.some((p) => p.ioPairs.length)
      ? `The I/O configuration maps ${plans.flatMap((p) => p.ioPairs.map((x) => x.from)).join(", ")}, but no channel mapping matched: check the device tree (get_devices), or the next build fails.`
      : "";
  const events = eventMoves.length ? `Task event ${opts.dryRun ? "would be updated" : "updated"}: ${eventMoves.map((m) => `${m.task} (${m.from} -> ${m.to})`).join(", ")}.` : "";
  const skipped = [...new Set(skippedOf.flat())];
  const nothing = plans.filter((p, i) => p.kind === "variable" && count[i] === 0).map((p) => p.label);
  const head = plans.map((p, i) => {
    const objs = [...objectsOf[i]!];
    return `${opts.dryRun ? "Would rename" : "Renamed"} ${p.label} to ${p.newName}: ${count[i]} occurrence(s) in ${objs.length} object(s) (${objs.join(", ")}).`;
  });

  if (opts.dryRun) {
    return [
      `Dry run, nothing was changed.`,
      ...(opts.batch ? head.map((h) => `- ${h}`) : head),
      ...(preview.length ? ["Changes per object:", ...preview] : []),
      io,
      events,
      hmi,
      skipped.length ? `Would not change (do these by hand): ${skipped.join(", ")}.` : "",
      nothing.length ? `Nothing to rename for ${nothing.join(", ")}.` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  await b.call("project.save", {}).catch(() => undefined);

  let checked = "";
  if (opts.check) {
    const after = await errorsOf();
    const key = (m: { text: string; object?: string }) => `${m.object ?? ""}|${m.text}`;
    const had = new Set(before.map(key));
    // A page hmi_export_codesys made still binds the old name until it is exported again (the answer
    // says so under "Run hmi_export_codesys"): its errors are expected, not the renames' fault.
    const pages = new Set([...rebuild].map((v) => v.toLowerCase()));
    const onPage = (m: { object?: string }) => (m.object ?? "").toLowerCase().split(/[\s/.()[\]]+/).some((part) => pages.has(part));
    const newOnes = after.filter((m) => !had.has(key(m)));
    const fresh = newOnes.filter((m) => !onPage(m));
    const onPages = newOnes.length - fresh.length;
    if (fresh.length) {
      // Undo everything this call changed, newest first.
      if (hmiFile && hmiBefore !== undefined && hmiAfter !== undefined) writeFileSync(hmiFile, hmiBefore, "utf8");
      if (remapped.length) await b.call("devices.remap", { pairs: remapped.map((c) => ({ from: c.to, to: c.from })), save: false }, { timeoutMs: 300_000 });
      for (const m of eventMoves) await b.call("task.configure", { name: m.task, event: m.from, save: false });
      for (const p of plans)
        if (p.kind === "pou") {
          const renamed = [...p.ownerNode.path.split("/").slice(0, -1), p.newName].join("/");
          await b.call("object.rename", { path: renamed, new_name: p.ownerName, save: false });
        }
      for (const w of writes) await b.call("object.write", { path: w.path, ...(w.declaration !== undefined ? { declaration: w.before.declaration } : {}), ...(w.implementation !== undefined ? { implementation: w.before.implementation } : {}), save: false });
      await b.call("project.save", {}).catch(() => undefined);
      throw new Error(
        `The build had ${fresh.length} new error(s) after the rename${plans.length > 1 ? "s" : ""}, so everything was undone:\n${fresh.slice(0, 10).map((m) => `- ${m.object ? `${m.object}: ` : ""}${m.text}`).join("\n")}${skipped.length ? `\nThese couldn't be renamed and are the likely cause: ${skipped.join(", ")}.` : ""}`,
      );
    }
    const old = after.length - newOnes.length;
    checked = `Build checked: no new errors${onPages ? ` apart from ${onPages} in the HMI page(s) to export again` : ""}${old ? ` (${old} error(s) there were before too)` : ""}.`;
  }

  const text = [
    ...(opts.batch ? [`Renamed ${plans.length} symbols.`, ...head.map((h) => `- ${h}`)] : head),
    io,
    events,
    hmi,
    skipped.length ? `Not changed (do these by hand): ${skipped.join(", ")}.` : "",
    checked || "Compile to check.",
  ]
    .filter(Boolean)
    .join("\n");
  // An error when something was left, so a batch of calls stops.
  if (skipped.length || nothing.length) throw new Error(nothing.length && !plans.some((p, i) => count[i]! > 0) ? `Nothing was renamed.\n${text}` : nothing.length ? `Nothing was renamed for ${nothing.join(", ")}.\n${text}` : text);
  return text;
}
