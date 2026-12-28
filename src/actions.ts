/**
 * Every CODESYS action behind one MCP tool, `codesys`.
 *
 * Claude Desktop asks for approval per tool, read-only or not, and remembers
 * "Always allow" per tool. With one tool the user presses once. That press
 * also covers writes and deletes, so the tool declares itself destructive.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { reportProgress, withProgress, type ProgressRequest } from "./progress.js";

export const TOOL_NAME = "codesys";

export type ActionContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
export type ActionResult = { content: ActionContent[]; isError?: boolean };

export interface ActionConfig<S extends z.ZodObject = z.ZodObject> {
  description: string;
  inputSchema: S;
  /** Other names an argument is taken under (wrong name -> right name), for names models reach for
   * first: in two runs of the batch mixer the first codesys_sim_write went out with "variables". */
  aliases?: Record<string, string>;
}

export interface Action extends ActionConfig {
  run: (args: unknown) => Promise<ActionResult>;
}

export type RegisterAction = <S extends z.ZodObject>(name: string, config: ActionConfig<S>, run: (args: z.infer<S>) => ActionResult | Promise<ActionResult>) => void;

interface Schema {
  type?: string | string[];
  description?: string;
  enum?: unknown[];
  const?: unknown;
  anyOf?: Schema[];
  items?: Schema;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: Schema | boolean;
}

const fields = (s: Schema): [string, Schema, string][] => {
  const required = new Set(s.required ?? []);
  return Object.entries(s.properties ?? {}).map(([k, p]) => [k, p, `${k}${required.has(k) ? "" : "?"}`]);
};

function typeName(s: Schema): string {
  if (s.enum) return s.enum.map((v) => JSON.stringify(v)).join(" | ");
  if (s.const !== undefined) return JSON.stringify(s.const);
  if (s.anyOf) return s.anyOf.map(typeName).join(" | ");
  if (Array.isArray(s.type)) return s.type.join(" | ");
  if (s.type === "array") return `${s.items ? typeName(s.items) : "any"}[]`;
  if (s.type === "object" && s.properties) return `{ ${fields(s).map(([, p, label]) => `${label}: ${typeName(p)}`).join(", ")} }`;
  if (s.type === "object" && typeof s.additionalProperties === "object") return `{ [name]: ${typeName(s.additionalProperties)} }`;
  return s.type ?? "any";
}

/** One action's description and arguments, as the model reads them. */
export function usage(name: string, a: ActionConfig): string {
  const s = z.toJSONSchema(a.inputSchema, { io: "input" }) as Schema;
  const params = fields(s).map(([, p, label]) => `  ${label}: ${typeName(p)}${p.description ? ` - ${p.description}` : ""}`);
  return [`${name}: ${a.description}`, ...params].join("\n");
}

const HOW_TO_CALL = `Everything this toolkit does in CODESYS V3.5. Call it as {"action": "<name>", "args": {...}}, with the action's arguments in args. Leave args out when the action takes none. Example: {"action": "read_objects", "args": {"paths": ["PLC_PRG"]}}. Use batch to send several actions in one call: it is much faster than separate calls. Some actions change or delete project code. {"action": "help"} returns this list, and {"action": "help", "args": {"action": "write_object"}} one action, for when a client shortens this text. A call still running after about 50 s (an HMI export, a long batch) replies that it is still running, before the client's time limit; {"action": "result"} then waits for it and returns its result.`;

/** Many clients (Claude Desktop) give up on a call after 60 s, progress or not: reply before that. */
export const REPLY_AFTER_MS = 50_000;

interface Running {
  action: string;
  started: number;
  promise: Promise<ActionResult>;
  /** Stops the progress heartbeat once the request has been answered. */
  answered: { done: boolean };
}

const secs = (r: Running) => Math.round((Date.now() - r.started) / 1000);

/** The result, or undefined if it isn't there within ms. */
async function within(r: Running, ms: number): Promise<ActionResult | undefined> {
  if (ms <= 0) return r.promise;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((res) => (timer = setTimeout(res, ms, undefined)));
  try {
    return await Promise.race([r.promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

const stillRunning = (r: Running): ActionResult =>
  reply(`${r.action} is still running in CODESYS (${secs(r)} s so far) and carries on. Call {"action": "result"} to wait for its result; until then other calls are not run.`);

const withHeader = (header: string, r: ActionResult): ActionResult => ({ ...r, content: [{ type: "text", text: header }, ...r.content] });

const MAX_BATCH = 50;

const reply = (text: string, isError = false): ActionResult => ({ content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) });

// Strict: nothing else checks the arguments, and a misspelt optional one must not be dropped silently.
const checkArgs = (a: ActionConfig, args: unknown) => a.inputSchema.strict().safeParse(renamed(a, args ?? {}));

/** The arguments with an alias renamed to its argument (when that isn't given as well). */
function renamed(a: ActionConfig, args: unknown): unknown {
  if (!a.aliases || typeof args !== "object" || args === null || Array.isArray(args)) return args;
  const out: Record<string, unknown> = { ...(args as Record<string, unknown>) };
  for (const [from, to] of Object.entries(a.aliases)) {
    if (from in out && !(to in out)) {
      out[to] = out[from];
      delete out[from];
    }
  }
  return out;
}

const batchInput = z.object({
  calls: z.array(z.object({ action: z.string(), args: z.record(z.string(), z.unknown()).optional() })).min(1).max(MAX_BATCH).describe(`The steps, in order, at most ${MAX_BATCH}`),
  continueOnError: z.boolean().optional().describe("Run the remaining steps after one fails (default false)"),
});

/** Saves a batch's consecutive edits once. Both return what to report, or undefined when nothing was waiting. */
export interface BatchSaving {
  /** Before each step: edits wait for one save; anything that isn't an edit or a read gets it first. */
  before(action: string): Promise<{ text: string; isError: boolean } | undefined>;
  flush(): Promise<{ text: string; isError: boolean } | undefined>;
}

/** Most of a session's time is the round trip between calls, not CODESYS: this saves those. */
function batchAction(actions: Map<string, Action>, saving?: BatchSaving): Action {
  return {
    description:
      "Run several actions in one call, in order, and get all their results back. Use this whenever you already know the next steps, for example several create_object or write_object calls and then compile, or a simulation step (codesys_sim_force, wait, codesys_sim_cycle, codesys_sim_read). Every step is checked first, and nothing runs if one is invalid. It stops at the first step that fails, unless continueOnError is true. A batch can't contain another batch.",
    inputSchema: batchInput,
    run: async (raw) => {
      const { calls, continueOnError } = raw as z.infer<typeof batchInput>;
      const steps: { name: string; action: Action; args: unknown }[] = [];
      for (const [i, c] of calls.entries()) {
        if (c.action === "help") {
          // Often sent along with the first steps, to read one action's arguments.
          const wanted = c.args?.action === undefined ? undefined : String(c.args.action);
          const known = wanted === undefined ? undefined : actions.get(wanted);
          const help = wanted === undefined ? reply(`Actions: ${[...actions.keys()].join(", ")}. Call help on its own for their descriptions.`) : known ? reply(usage(wanted, known)) : reply(`Unknown action '${wanted}'. Actions: ${[...actions.keys()].join(", ")}.`, true);
          steps.push({ name: "help", action: { description: "", inputSchema: z.object({}), run: async () => help }, args: {} });
          continue;
        }
        const action = actions.get(c.action);
        if (!action) return reply(`Step ${i + 1}: '${c.action}' can't run in a batch, so nothing was run. Actions: ${[...actions.keys()].join(", ")}.`, true);
        const parsed = checkArgs(action, c.args);
        if (!parsed.success) return reply(`Step ${i + 1} (${c.action}) has invalid arguments, so nothing was run:\n${z.prettifyError(parsed.error)}\n\n${usage(c.action, action)}`, true);
        steps.push({ name: c.action, action, args: parsed.data });
      }
      const out: string[] = [];
      let failed = false;
      const report = (saved: { text: string; isError: boolean } | undefined) => {
        if (saved) out.push(saved.text);
        failed ||= !!saved?.isError;
        return !saved?.isError;
      };
      for (const [i, s] of steps.entries()) {
        if (steps.length > 1) reportProgress(`step ${i + 1}/${steps.length}: ${s.name}`);
        if (!report(await saving?.before(s.name)) && !continueOnError) {
          out.push(`Stopped: the remaining ${steps.length - i} step(s) were not run.`);
          break;
        }
        const r = await s.action.run(s.args).catch(async (e: unknown) => {
          await saving?.flush();
          throw e;
        });
        out.push(`[${i + 1}/${steps.length}] ${s.name}${r.isError ? " FAILED" : ""}:\n${r.content.map((c) => (c.type === "text" ? c.text : "(an image: call this action on its own to see it)")).join("\n")}`);
        failed ||= !!r.isError;
        if (r.isError && !continueOnError) {
          if (i + 1 < steps.length) out.push(`Stopped: the remaining ${steps.length - i - 1} step(s) were not run.`);
          break;
        }
      }
      report(await saving?.flush());
      return reply(out.join("\n\n"), failed);
    },
  };
}

export function registerActionTool(server: McpServer, actions: Map<string, Action>, opts: { replyAfterMs?: number; saving?: BatchSaving } = {}): void {
  const all = new Map<string, Action>([["batch", batchAction(actions, opts.saving)], ...actions]);
  const names = [...all.keys()];
  const replyAfterMs = opts.replyAfterMs ?? REPLY_AFTER_MS;
  /** The call that replied "still running" and hasn't handed over its result yet. */
  let running: Running | undefined;
  /** Waits for the running call: its result with a header, or undefined if it is still running. */
  const collect = async (): Promise<ActionResult | undefined> => {
    const r = running!;
    const out = await within(r, replyAfterMs);
    if (!out) return undefined;
    running = undefined;
    return withHeader(`${r.action} finished after ${secs(r)} s${out.isError ? " and FAILED" : ""}:`, out);
  };
  const catalog = [
    ...names.map((n) => usage(n, all.get(n)!)),
    'result: Wait for a call that replied "still running" (up to about 50 s) and return its result.',
  ].join("\n\n");
  server.registerTool(
    TOOL_NAME,
    {
      description: `${HOW_TO_CALL}\n\nActions:\n\n${catalog}`,
      inputSchema: z.object({
        action: z.enum(["help", "result", ...names]).describe("The action to run"),
        args: z.record(z.string(), z.unknown()).optional().describe("The action's arguments, as listed for it in this tool's description"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async ({ action, args }, ctx) => {
      if (action === "help") {
        if (args?.action === undefined) return reply(catalog);
        const wanted = String(args.action);
        const known = all.get(wanted);
        return known ? reply(usage(wanted, known)) : reply(`Unknown action '${wanted}'. Actions: ${names.join(", ")}.`, true);
      }
      if (action === "result") {
        if (!running) return reply("Nothing is running: every call has returned its result.");
        return (await collect()) ?? stillRunning(running);
      }
      const a = all.get(action)!;
      const parsed = checkArgs(a, args);
      if (!parsed.success) return reply(`Invalid arguments for ${action}:\n${z.prettifyError(parsed.error)}\n\n${usage(action, a)}`, true);
      // CODESYS does one thing at a time: a new call waits for the running one, and brings its result along.
      let earlier: ActionResult | undefined;
      if (running) {
        earlier = await collect();
        if (!earlier) return reply(`Not run: ${running.action} is still running in CODESYS (${secs(running)} s so far). Call {"action": "result"} to wait for it, then send this call again.`, true);
      }
      const answered = { done: false };
      const token = ctx?.mcpReq?._meta?.progressToken as string | number | undefined;
      const req: ProgressRequest | undefined = token === undefined ? undefined : { progressToken: token, notify: (n) => (answered.done ? Promise.resolve() : ctx.mcpReq.notify(n)) };
      const call: Running = { action, started: Date.now(), promise: withProgress(req, action, () => a.run(parsed.data)), answered };
      const out = await within(call, replyAfterMs);
      answered.done = true;
      if (!out) {
        running = call;
        return earlier ? withHeader(earlier.content.map((c) => (c.type === "text" ? c.text : "")).join("\n"), stillRunning(call)) : stillRunning(call);
      }
      if (!earlier) return out;
      return { content: [...earlier.content, { type: "text", text: `\n${action}:` }, ...out.content], ...(out.isError ? { isError: true } : {}) };
    },
  );
}
