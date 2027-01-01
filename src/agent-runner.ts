/**
 * agent-runner.ts — Core execution engine: creates sessions, runs agents, collects results.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionContext, LoadExtensionsResult } from "@earendil-works/pi-coding-agent";
import {
  type AgentSession,
  type AgentSessionEvent,
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  type ExtensionAPI,
  getAgentDir,
  type InlineExtension,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { abortable } from "./abortable.js";
import { BUILTIN_TOOL_NAMES, getAgentConfig, getConfig, getMemoryToolNames, getReadOnlyMemoryToolNames, getToolNamesForType } from "./agent-types.js";
import { getCacheRetention, installCacheRetention } from "./cache-retention.js";
import { runInChildSessionContext } from "./child-context.js";
import { buildParentContext, extractText } from "./context.js";
import { deniedToolNames } from "./custom-agents.js";
import { DEFAULT_AGENTS } from "./default-agents.js";
import { detectEnv } from "./env.js";
import { buildMemoryBlock, buildReadOnlyMemoryBlock } from "./memory.js";
import { claudeFamily, resolveModel } from "./model-resolver.js";
import { createNestedSubagentTools, formatChildCompletions, getMaxSubagentDepth, type NestedAgentManager } from "./nested-tools.js";
import { buildAgentPrompt, hideAllSkills, inheritableParentPrompt, type PromptExtras, type PromptToolInfo, stripLackedToolLines } from "./prompts.js";
import { preloadSkills } from "./skill-loader.js";
import { createStructuredCapture, createStructuredOutputTool, structuredRetryPrompt } from "./structured-output.js";
import type { SubagentType, ThinkingLevel } from "./types.js";
import type { LifetimeUsage } from "./usage.js";
import type { CompiledSchema } from "./workflow/json-schema.js";

/**
 * Tool names registered by THIS extension. Single source of truth so the
 * registration sites (index.ts) and the subagent exclusion list below can't
 * drift apart. These are our own tools, not pi built-ins, so they can't be
 * derived from pi — but they only need defining once.
 */
export const SUBAGENT_TOOL_NAMES = {
  AGENT: "Agent",
  WORKFLOW: "SubagentWorkflow",
  GET_RESULT: "get_subagent_result",
  STEER: "steer_subagent",
} as const;

/** Names of tools registered by this extension that subagents must NOT inherit. */
const EXCLUDED_TOOL_NAMES: string[] = Object.values(SUBAGENT_TOOL_NAMES);

/**
 * Canonical name of an extension for `extensions: [...]` allowlist matching.
 * Lowercased — extension names match case-insensitively so `extensions: [Mcp]`
 * resolves the same as `[mcp]`. Tool names within `ext:foo/bar` are not affected.
 * Directory extensions (`foo/index.ts`) resolve to the parent directory name;
 * single-file extensions to the basename minus `.ts`/`.js`.
 */
export function extensionCanonicalName(extPath: string): string {
  const base = basename(extPath);
  const name = base === "index.ts" || base === "index.js"
    ? basename(dirname(extPath))
    : base.replace(/\.(ts|js)$/, "");
  return name.toLowerCase();
}

/**
 * The unscoped, lowercased npm short name of the pi package that DECLARES
 * `extPath` as an extension entry — or undefined if the entry doesn't belong to
 * such a package.
 *
 * Climbs from the entry's directory looking for the package that owns it, and
 * stays strictly within that package's tree by stopping at two structural
 * boundaries — no hardcoded depth:
 *   - the FIRST `package.json` found (the package root); the entry's own
 *     manifest always sits at the root, above the entry, below any node_modules.
 *   - a `node_modules` directory: a package never spans one (it's where OTHER
 *     packages live), so reaching it means we've climbed out of the package —
 *     stop before reading a consumer's or parent package's manifest.
 * The name is then taken only when that root's `pi.extensions` manifest declares
 * this entry, either as the file itself or as a directory containing it (pi
 * expands `"./dist"` to `dist/index.js`). That "declares this entry" check is
 * deliberate: our own test fixtures live under this repo, whose root manifest
 * declares `./src/index.ts` as `@tintinweb/pi-subagents`, so a looser rule would
 * misattribute every co-located file to `pi-subagents`.
 */
function extensionPackageName(extPath: string): string | undefined {
  // `builtin:<name>` names no file; climbing from it would read the process cwd's manifest.
  if (extPath.startsWith("builtin:")) return undefined;
  const entry = resolve(extPath);
  let dir = dirname(extPath);
  for (;;) {
    // Climbing into node_modules means we've left the owning package's tree.
    if (basename(dir) === "node_modules") return undefined;
    let pkg: { name?: unknown; pi?: { extensions?: unknown } };
    try {
      pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
    } catch {
      const parent = dirname(dir);
      if (parent === dir) return undefined; // walked to the filesystem root
      dir = parent;
      continue;
    }
    // First package.json wins — it's the package root; decide here.
    const entries = pkg.pi?.extensions;
    if (
      typeof pkg.name === "string" &&
      Array.isArray(entries) &&
      entries.some((e) => {
        if (typeof e !== "string") return false;
        // A declaration may name a directory (`"./dist"`) that pi resolves to
        // `dist/index.js`, so an entry belongs to this package when it equals the
        // declaration or lives underneath it. The `${sep}` boundary keeps that
        // prefix test platform-correct (`dist-v2` never matches `"./dist"`).
        const declared = resolve(dir, e);
        return declared === entry || entry.startsWith(`${declared}${sep}`);
      })
    ) {
      const short = pkg.name.startsWith("@") ? pkg.name.slice(pkg.name.indexOf("/") + 1) : pkg.name;
      return short.toLowerCase();
    }
    return undefined;
  }
}

/**
 * All names an extension answers to for allowlist matching (lowercased): its
 * path-derived {@link extensionCanonicalName} plus, when a pi package manifest
 * declares this entry, that package's unscoped short name (`@scope/foo` → `foo`).
 * #143: an extension installed via `pi.extensions: ["./src/index.ts"]` would
 * otherwise only ever match as `src` (the source directory), never by its
 * package name. The path-derived name is preserved, so it keeps matching too.
 */
export function extensionCanonicalNames(extPath: string): string[] {
  const canonical = extensionCanonicalName(extPath);
  const pkg = extensionPackageName(extPath);
  return pkg && pkg !== canonical ? [canonical, pkg] : [canonical];
}

/**
 * Classify `extensions: string[]` frontmatter entries for the loader-level filter.
 *
 * An entry is a PATH iff it contains a path separator or starts with `~`; otherwise
 * it is a NAME. `"*"` sets the wildcard flag (keep all default-discovered extensions).
 *
 * Path entries are resolved (`~` expanded, made absolute against `cwd`) into `paths`
 * — and their canonical name is also added to `names`. The loader override matches
 * everything by canonical name, so path-loaded extensions are matched via their name
 * rather than their post-staging `Extension.path`.
 */
export function parseExtensionsSpec(
  entries: string[],
  cwd: string,
): { names: Set<string>; paths: string[]; wildcard: boolean } {
  const names = new Set<string>();
  const paths: string[] = [];
  let wildcard = false;
  for (const entry of entries) {
    if (!entry) continue;
    if (entry === "*") {
      wildcard = true;
      continue;
    }
    const isPathEntry = entry.includes("/") || entry.includes("\\") || entry.startsWith("~");
    if (!isPathEntry) {
      names.add(entry.toLowerCase());
      continue;
    }
    let p = entry;
    if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) {
      p = homedir() + p.slice(1);
    }
    const abs = isAbsolute(p) ? p : resolve(cwd, p);
    paths.push(abs);
    names.add(extensionCanonicalName(abs));
  }
  return { names, paths, wildcard };
}

/**
 * Parse raw `ext:` selector strings (from the `tools:` CSV) into the set of
 * extension names to keep loaded and a per-extension tool-narrowing map.
 *
 * `ext:foo` → `extNames` has `foo`, no narrowing entry (all of foo's tools).
 * `ext:foo/bar` → `extNames` has `foo`, `narrowing.foo` has `bar` (only `bar`).
 * A name lands in `narrowing` only when a `/tool` form is seen, so a bare
 * `ext:foo` alongside `ext:foo/bar` leaves narrowing in effect (narrowing wins).
 * The split is on the first `/`; extension canonical names never contain `/`.
 */
export function parseExtSelectors(entries: string[]): {
  extNames: Set<string>;
  narrowing: Map<string, Set<string>>;
} {
  const extNames = new Set<string>();
  const narrowing = new Map<string, Set<string>>();
  for (const raw of entries) {
    if (!raw) continue;
    const body = raw.slice("ext:".length);
    const slash = body.indexOf("/");
    // Extension name matches case-insensitively (matches the loader-side canonical
    // name). Tool names are case-preserved — they're matched against pi-mono's
    // registered identifiers, which are case-sensitive.
    const name = (slash === -1 ? body : body.slice(0, slash)).trim().toLowerCase();
    if (!name) continue;
    extNames.add(name);
    if (slash === -1) continue;
    const tool = body.slice(slash + 1).trim();
    if (!tool) continue;
    let set = narrowing.get(name);
    if (!set) {
      set = new Set();
      narrowing.set(name, set);
    }
    set.add(tool);
  }
  return { extNames, narrowing };
}

/** pi's MCP resource tools, which it counts as MCP tools alongside `mcp__<server>__<tool>`. */
const MCP_RESOURCE_TOOL_NAMES = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);

/** The tools that reach `codemode`/`deferred` MCP tools: neither is declared to the model. */
const MCP_BRIDGE_TOOL_NAMES = new Set(["codemode", "tool_search"]);

const isMcpToolName = (name: string) => name.startsWith("mcp__") || MCP_RESOURCE_TOOL_NAMES.has(name);

/** Whether `name` matches one of the `tools:` `mcp__` entries: an exact name or a `*` pattern. */
function matchesToolPattern(name: string, patterns: readonly string[]): boolean {
  return patterns.some((p) =>
    p.includes("*")
      ? new RegExp(`^${p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(name)
      : p === name,
  );
}

/**
 * Keep a subagent's tool scope correct as extensions register tools over time.
 *
 * Extensions may call `registerTool` long after load — pi-mcp from `session_start`,
 * context-mode from `before_agent_start` — so scope has to be re-derived rather than
 * snapshotted. `registerTool` writes into the very `extension.tools` maps this reads,
 * so `inScope()` sees late arrivals on the next call.
 *
 * Two enforcement points, because neither covers the whole picture:
 *
 *   - `turn_end` re-narrows the ACTIVE set. pi emits `turn_end` immediately before
 *     `prepareNextTurn` re-snapshots `agent.state.tools`, and session listeners run
 *     synchronously, so the narrow lands in time for turns 2..N.
 *   - `beforeToolCall` blocks out-of-scope calls. Turn 1 cannot be narrowed at all:
 *     `before_agent_start` fires INSIDE `prompt()` and may widen the tool set, but
 *     `createContextSnapshot()` freezes that turn's tools immediately after — there
 *     is no hook in between. A call-time check is the only correct guard there.
 *
 * Both are installed on the session and deliberately NOT unsubscribed: they must
 * outlive the `runAgent` call so resumed/steered turns stay scoped. pi's `dispose()`
 * clears `_eventListeners`, so they die with the session rather than leaking.
 *
 * Only meaningful when extensions are loaded — under `noExtensions`/`isolated` the
 * static `allowedToolNames` allowlist already gates the registry itself.
 */
export function installExtensionToolScope(
  session: AgentSession,
  ctx: {
    loader: DefaultResourceLoader;
    toolNames: string[];
    disallowedSet: Set<string> | undefined;
    extNames: Set<string>;
    narrowing: Map<string, Set<string>>;
    /** Bare `mcp__` entries from `tools:`; undefined leaves MCP tools to the rules above. */
    mcpToolPatterns: string[] | undefined;
    /**
     * Injected `customTools` to keep active regardless of the built-in list.
     *
     * Two kinds arrive here and they are blocked for different reasons: opt-in
     * nested-delegation tools share EXCLUDED_TOOL_NAMES' names, and
     * StructuredOutput is simply not a built-in, so neither survives a `keep`
     * seeded from `toolNames`.
     */
    readmitToolNames: Set<string>;
    /** Receives the scope check the child's nested-call gate extension applies. */
    nestedCallGate: NestedCallGate;
  },
): void {
  const { loader, toolNames, disallowedSet, extNames, narrowing, mcpToolPatterns, readmitToolNames, nestedCallGate } =
    ctx;

  // The names allowed right now. Mirrors the `ext:` opt-in flip: when any `ext:`
  // selector is present, extension tools become an explicit allowlist — a loaded
  // extension not named by a selector contributes nothing (its handlers still ran),
  // and `ext:foo/bar` narrows `foo` to just `bar`.
  const inScope = (): Set<string> => {
    const keep = new Set(toolNames.filter((t) => !disallowedSet?.has(t)));
    const optInActive = extNames.size > 0;
    for (const extension of loader.getExtensions().extensions) {
      const canons = extensionCanonicalNames(extension.path);
      if (optInActive && !canons.some((c) => extNames.has(c))) continue;
      // First alias that carries a narrowing set — a user won't narrow one
      // extension under two different names, so first-match is correct.
      const narrowed = canons.map((c) => narrowing.get(c)).find(Boolean);
      for (const name of extension.tools.keys()) {
        if (narrowed && !narrowed.has(name)) continue;
        if (disallowedSet?.has(name)) continue;
        keep.add(name);
      }
    }
    // Bare `mcp__` entries, as in pi's `--tools`: only matching MCP tools stay, from
    // whichever extension serves them (pi's MCP or an adapter), even one the `ext:`
    // opt-in left out — and so do the bridges that reach them.
    if (mcpToolPatterns) {
      for (const name of keep) {
        if (isMcpToolName(name) && !matchesToolPattern(name, mcpToolPatterns)) keep.delete(name);
      }
      for (const extension of loader.getExtensions().extensions) {
        for (const name of extension.tools.keys()) {
          if (disallowedSet?.has(name)) continue;
          if (MCP_BRIDGE_TOOL_NAMES.has(name) || matchesToolPattern(name, mcpToolPatterns)) keep.add(name);
        }
      }
    }
    for (const name of EXCLUDED_TOOL_NAMES) keep.delete(name);
    // Injected tools are legitimately active for this agent — re-admit them so
    // the renarrow keeps them in the active set and beforeToolCall doesn't
    // block them. Already vetted against `disallowed_tools` by the caller,
    // which is the only place that knows which kind may be taken back.
    for (const name of readmitToolNames) keep.add(name);
    return keep;
  };

  // Names this agent selects explicitly: its built-ins, injected tools, `ext:foo/bar`
  // narrowings and exact `mcp__` entries. pi activates a named tool even when it is
  // `defaultActive: false`, as `--tools` does.
  const named = new Set([
    ...toolNames,
    ...readmitToolNames,
    ...[...narrowing.values()].flatMap((s) => [...s]),
    ...(mcpToolPatterns ?? []).filter((p) => !p.includes("*")),
  ]);

  // Activate what pi itself would: only tools declared to the model (`direct`/
  // `model-only` exposure), and of those only named ones or ones not opted out
  // with `defaultActive: false`. `codemode`/`deferred` tools (pi's MCP tools by
  // default) stay undeclared until their extension or `tool_search` activates
  // them — so an already-active tool is kept, or turn_end would undo that.
  //
  // A tool is activated once, when renarrow first sees it in scope. One that was
  // active and is not any more was taken out on purpose (an extension that loads
  // a group of tools only on demand hides the rest), so it stays out until that
  // extension puts it back; re-activating it here at every turn_end handed the
  // child every hidden tool after its first tool call.
  const offered = new Set<string>();
  const renarrow = () => {
    const allowed = inScope();
    const current = session.getActiveToolNames();
    const active = new Set(current);
    const next = session
      .getAllTools()
      .filter(({ name, exposure = "direct" }) => {
        if (!allowed.has(name)) return false;
        if (active.has(name)) return true;
        if (offered.has(name)) return false;
        if (exposure !== "direct" && exposure !== "model-only") return false;
        return named.has(name) || session.getToolDefinition(name)?.defaultActive !== false;
      })
      .map((t) => t.name);
    for (const name of next) offered.add(name);
    // setActiveToolsByName unconditionally rebuilds the system prompt, so skip
    // the no-op that steady-state turns would otherwise pay for every turn.
    if (next.length !== current.length || next.some((n, i) => n !== current[i])) {
      session.setActiveToolsByName(next);
    }
  };

  // Activate what registered during session_start (eager MCP servers); pi would
  // otherwise leave only its four default built-ins active at turn 1.
  renarrow();

  session.subscribe((event: AgentSessionEvent) => {
    if (event.type === "turn_end") renarrow();
  });

  nestedCallGate.allows = (name) => inScope().has(name);

  const priorBeforeToolCall = session.agent.beforeToolCall;
  session.agent.beforeToolCall = async (context, signal) => {
    if (!inScope().has(context.toolCall.name)) {
      return {
        block: true,
        reason: `Tool "${context.toolCall.name}" is not available to this subagent.`,
      };
    }
    return priorBeforeToolCall?.(context, signal);
  };
}

/** Set once the child's tool scope is installed; until then the gate admits everything. */
type NestedCallGate = { allows?: (name: string) => boolean };

/**
 * Inline extension that applies the subagent's tool scope to calls a tool makes
 * through `ctx.executeTool()` — codemode scripts calling MCP tools. pi runs those
 * past extensions' `tool_call` handlers only, never `agent.beforeToolCall`, and
 * every registered `codemode`/`deferred` tool is callable there whether or not
 * it is in scope.
 */
const SCOPE_GATE_NAME = "pi-subagents-scope";

function scopeGateExtension(gate: NestedCallGate): InlineExtension {
  return {
    name: SCOPE_GATE_NAME,
    hidden: true,
    factory: (ext) => {
      ext.on("tool_call", (event) =>
        gate.allows?.(event.toolName) === false
          ? { block: true, reason: `Tool "${event.toolName}" is not available to this subagent.` }
          : undefined,
      );
    },
  };
}

/** Default max turns. undefined = unlimited (no turn limit). */
let defaultMaxTurns: number | undefined;

/** Normalize max turns. undefined or 0 = unlimited, otherwise minimum 1. */
export function normalizeMaxTurns(n: number | undefined): number | undefined {
  if (n == null || n === 0) return undefined;
  return Math.max(1, n);
}

/** Get the default max turns value. undefined = unlimited. */
export function getDefaultMaxTurns(): number | undefined { return defaultMaxTurns; }
/** Set the default max turns value. undefined or 0 = unlimited, otherwise minimum 1. */
export function setDefaultMaxTurns(n: number | undefined): void { defaultMaxTurns = normalizeMaxTurns(n); }

/**
 * The turn limit a run of `type` will actually enforce: an explicit value if the
 * caller supplied one, else the agent's own `max_turns`, else the project
 * default. `undefined` = unlimited.
 *
 * Exported because the widget's turn counter (`↻3≤20`) has to predict this
 * before the run starts, and a second copy of the expression would drift from
 * the one below that enforces it.
 */
export function resolveEffectiveMaxTurns(type: string, explicit?: number): number | undefined {
  return normalizeMaxTurns(explicit ?? getAgentConfig(type)?.maxTurns ?? defaultMaxTurns);
}

/**
 * Project default for `persist_session`, from the `rememberAgents` setting.
 * On by default: a persisted session is what lets `@handle` reopen an agent's
 * conversation after its record has been evicted, which is the whole point of
 * addressing an agent by a name that outlives one run. Per-agent frontmatter
 * still overrides it in both directions.
 */
let rememberAgents = true;

/** Whether subagent sessions are persisted by default. */
export function getRememberAgents(): boolean { return rememberAgents; }
/** Set whether subagent sessions are persisted by default. */
export function setRememberAgents(b: boolean): void { rememberAgents = b; }

/** Additional turns allowed after the soft limit steer message. */
let graceTurns = 5;

/** Get the grace turns value. */
export function getGraceTurns(): number { return graceTurns; }
/** Set the grace turns value (minimum 1). */
export function setGraceTurns(n: number): void { graceTurns = Math.max(1, n); }

/**
 * Try to find the right model for an agent type.
 * Priority: explicit option > config.model > parent model.
 */
export function resolveDefaultModel(
  parentModel: Model<any> | undefined,
  registry: { find(provider: string, modelId: string): Model<any> | undefined; getAvailable?(): Model<any>[] },
  configModel?: string,
): Model<any> | undefined {
  if (!configModel) return parentModel;
  const slash = configModel.indexOf("/");
  if (slash === -1 && !claudeFamily(configModel)) return parentModel;

  const available = registry.getAvailable?.();
  if (!available && slash !== -1) {
    const found = registry.find(configModel.slice(0, slash), configModel.slice(slash + 1));
    if (found) return found;
  }
  const resolved = resolveModel(configModel, {
    find: (p, id) => registry.find(p, id),
    getAll: () => available ?? [],
  }, { prefer: parentModel?.provider, family: true });
  if (typeof resolved !== "string") return resolved;
  if (slash !== -1) throw new Error(resolved);
  return parentModel;
}

/** Info about a tool event in the subagent. */
export interface ToolActivity {
  type: "start" | "end";
  toolName: string;
}

export interface RunOptions {
  /** ExtensionAPI instance — used for pi.exec() instead of execSync. */
  pi: ExtensionAPI;
  /** Manager-assigned id; suffixes session name to disambiguate parallel spawns (e.g. `Explore#a1b2c3d4`). */
  agentId?: string;
  model?: Model<any>;
  maxTurns?: number;
  signal?: AbortSignal;
  /** Applies only when the agent file leaves `isolated:` unset — frontmatter is authoritative. */
  isolated?: boolean;
  inheritContext?: boolean;
  thinkingLevel?: ThinkingLevel;
  /**
   * Reopen this pi session file rather than starting an empty conversation.
   * `createAgentSession` seeds itself from whatever its SessionManager holds,
   * so pointing it at an existing file rehydrates that agent's history and the
   * prompt continues it. Everything else — tools, model, system prompt, turn
   * caps — is still resolved from the agent type, so the continuation runs
   * under the type's *current* definition, not the one the original run used.
   */
  resumeSessionFile?: string;
  /**
   * True when another agent spawned this one. Only top-level agents get a
   * handle, so only they can be reopened by name — which is the whole reason
   * `rememberAgents` persists a session at all. A nested run's transcript would
   * be unreachable by anything, so it stays in memory unless its own
   * frontmatter asks otherwise.
   */
  nested?: boolean;
  /**
   * True when a workflow run spawned this agent. Its final text is the value
   * `agent()` resolves to rather than a report a person reads, and the prompt
   * says so — but only when `structuredOutput` is unset, since that child
   * already has a `StructuredOutput` tool to answer through and two competing
   * "this is how you return your answer" instructions is worse than one.
   */
  workflow?: boolean;
  /** Override working directory (e.g. for worktree isolation). */
  cwd?: string;
  /**
   * Directory the worktree copy was created from. Set only when `cwd` points
   * into a worktree — the prompt then tells the agent to stay in the copy
   * instead of following the inherited parent prompt back to the main tree.
   */
  worktreeBase?: string;
  /**
   * Where .pi config is discovered (project extensions, skills, pi settings,
   * agent memory). Default: same as the working directory. The manager sets
   * this to the parent session's cwd when `SpawnOptions.cwd` points the
   * working directory elsewhere — the agent works *there* but carries the
   * parent project's config (the target's `.pi` extensions never execute).
   *
   * WARNING for future callers: if you pass `cwd` pointing at a directory the
   * user didn't open, you almost certainly must pass `configCwd` too —
   * omitting it makes the target's `.pi` extensions execute in this process.
   * (Worktree isolation is the one intentional exception: its copy IS the
   * parent's repo, so config resolving inside it is correct.)
   */
  configCwd?: string;
  /** Called on tool start/end with activity info. */
  onToolActivity?: (activity: ToolActivity) => void;
  /** Called on streaming text deltas from the assistant response. */
  onTextDelta?: (delta: string, fullText: string) => void;
  onSessionCreated?: (session: AgentSession) => void;
  /** Called at the end of each agentic turn with the cumulative count. */
  onTurnEnd?: (turnCount: number) => void;
  /**
   * Called once per assistant message_end with that message's usage delta.
   * Lets callers maintain a lifetime accumulator that survives compaction
   * (which replaces session.state.messages and resets stats-derived sums).
   *
   * `cost` is pi's own `usage.cost.total` for that message — priced from the
   * model's rates, so it is 0 (not missing) for a model pi has no pricing for.
   * We never price anything ourselves; every dollar figure this extension shows
   * or reports traces back to this field.
   */
  onAssistantUsage?: (usage: LifetimeUsage) => void;
  /**
   * Called when the session successfully compacts. `tokensBefore` is upstream's
   * pre-compaction context size estimate. Aborted compactions don't fire.
   */
  onCompaction?: (info: { reason: "manual" | "threshold" | "overflow"; tokensBefore: number }) => void;
  /**
   * Make this child report through a `StructuredOutput` tool built from this
   * schema, and put the validated payload on {@link RunResult.structuredJson}.
   *
   * Already compiled by the caller, so a schema this runtime cannot validate
   * fails at the call that wrote it rather than inside the child.
   */
  structuredOutput?: CompiledSchema;
  /**
   * Tools to deny this one spawn, on top of the agent definition's own
   * `disallowedTools`. Set by the workflow host, for `agent({ disallowedTools })`.
   */
  disallowedTools?: string[];
  /** Runtime bridge for opt-in child-safe nested delegation. */
  nestedRuntime?: {
    manager: NestedAgentManager;
    parentAgentId: string;
    depth: number;
    maxSubagentDepth?: number;
  };
}

export interface RunResult {
  responseText: string;
  session: AgentSession;
  /** True if the agent was hard-aborted (max_turns + grace exceeded). */
  aborted: boolean;
  /** True if the agent was steered to wrap up (hit soft turn limit) but finished in time. */
  steered: boolean;
  /**
   * A failure message for the run's FINAL assistant turn, when that turn failed:
   * a provider error (stopReason "error"), or a "length" stop that produced no
   * text (a silent max-token death). pi resolves an exhausted-retries failure
   * normally instead of rejecting, so without this the manager would report such
   * a run as completed — with an empty result, or worse, an earlier turn's text
   * presented as the answer (#144). Undefined for a clean stop, or a "length"
   * stop that produced text (a legitimate truncated answer).
   */
  failure?: string;
  /**
   * The validated `StructuredOutput` payload as canonical JSON, when the caller
   * asked for a schema and the child produced one.
   *
   * Deliberately not folded into {@link responseText}: `record.result` picks up
   * a worktree branch note on the way out, which would leave the caller with
   * unparseable JSON, and merging the two would make "produced structured
   * output" indistinguishable from "happened to answer in JSON".
   */
  structuredJson?: string;
  /** Whether the extra structured-output prompt had to be sent. */
  structuredRetried?: boolean;
}

/**
 * Subscribe to a session and collect the last assistant message text.
 * Returns an object with a `getText()` getter and an `unsubscribe` function.
 */
function collectResponseText(session: AgentSession) {
  let text = "";
  const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    // message_start also fires for user and toolResult messages — resetting on
    // those would wipe assistant text already collected. Reset only when a new
    // ASSISTANT message begins, so getText() is the last assistant message's text.
    if (event.type === "message_start" && event.message.role === "assistant") {
      text = "";
    }
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      text += event.assistantMessageEvent.delta;
    }
  });
  return { getText: () => text, unsubscribe };
}

/**
 * Get the last non-empty assistant text produced during THIS invocation.
 * `startIndex` is the message count captured before the prompt, so the walk-back
 * never crosses into a previous turn: on a resume whose new turn failed empty,
 * this returns "" instead of the prior turn's answer (#144). Defaults to 0 (a
 * fresh spawn, where the whole history belongs to this run).
 */
function getLastAssistantText(session: AgentSession, startIndex = 0): string {
  for (let i = session.messages.length - 1; i >= startIndex; i--) {
    const msg = session.messages[i];
    if (msg.role !== "assistant") continue;
    const text = extractText(msg.content).trim();
    if (text) return text;
  }
  return "";
}

/**
 * Error message of THIS invocation's final assistant message, when that turn
 * failed. Two failure shapes, both keyed off how the final turn STOPPED:
 *   - stopReason "error": a provider failure pi resolved instead of rejecting
 *     (any text; partial output is surfaced separately).
 *   - stopReason "length" with NO text: a silent max-token death — the run hit
 *     the output-token ceiling before writing anything, which would otherwise
 *     land as a "completed" run with an empty result (the #144 symptom).
 * Everything else completes: a clean "stop"/"toolUse" final, and — crucially — a
 * "length" stop that DID produce text (a legitimate truncated-but-useful answer).
 * "aborted" is handled by the manager's abort flag / "stopped" guard, not here.
 * Bounded by `startIndex` (like the text fallback) so a resume that produced no
 * assistant message of its own never inherits a PRIOR turn's stop reason.
 */
function finalTurnError(session: AgentSession, startIndex = 0): string | undefined {
  for (let i = session.messages.length - 1; i >= startIndex; i--) {
    const msg = session.messages[i];
    if (msg.role !== "assistant") continue;
    if (msg.stopReason === "error") {
      return (msg as { errorMessage?: string }).errorMessage?.trim() || "provider error with no output";
    }
    if (msg.stopReason === "length" && !extractText(msg.content).trim()) {
      return "run hit the output token limit before producing any text";
    }
    return undefined;
  }
  return undefined;
}

/** The agent whose own nested children a run drains, and the manager that holds them. */
export interface ChildDrain {
  manager: NestedAgentManager;
  parentAgentId: string;
}

/**
 * Keep an agent's run open while background children it started are still
 * running, and hand it each batch of their results as a further turn — the
 * main session's headless drain, one level down. Without it the run ends
 * first, the manager stops the children, and their work is lost while the
 * agent's answer calls them "running".
 *
 * Results the agent already read (`get_subagent_result`, an inline resume)
 * are marked consumed and not sent again; neither are children started before
 * `since` — a resume's earlier, cut-short run owned those, and the agent can
 * still fetch them by id. Ends when nothing is pending, the
 * run is aborted (signal or turn limit), or its last turn failed; the manager's
 * `abortOwnedChildren` then stops whatever is left, as before.
 */
async function drainChildren(
  session: AgentSession,
  drain: ChildDrain | undefined,
  run: { aborted: boolean },
  signal: AbortSignal | undefined,
  startIndex: number,
  since: number,
): Promise<void> {
  if (!drain) return;
  while (!run.aborted && signal?.aborted !== true && finalTurnError(session, startIndex) === undefined) {
    const unread = drain.manager.settledChildren(drain.parentAgentId)
      .filter(r => !r.resultConsumed && r.startedAt >= since);
    if (unread.length > 0) {
      for (const r of unread) r.resultConsumed = true;
      await session.prompt(formatChildCompletions(unread));
      continue;
    }
    // No prompt is active while it waits, so pi only queues a steer (the
    // record still says "running", so steering is accepted). Run it as the next
    // turn rather than leave it until a child finishes. Already expanded when
    // it was queued, hence no second expansion.
    if (session.getSteeringMessages().length > 0) {
      await session.prompt(session.clearQueue().steering.join("\n\n"), { expandPromptTemplates: false });
      continue;
    }
    let unsubscribe = () => {};
    const steered = new Promise<void>(resolve => {
      unsubscribe = session.subscribe(event => {
        if (event.type === "queue_update" && event.steering.length > 0) resolve();
      });
    });
    try {
      const childPending = drain.manager.waitForChild(drain.parentAgentId);
      if (!(await abortable(Promise.race([childPending, steered.then(() => true)]), signal))) return;
    } catch {
      return; // stopped while waiting: the settle path stops the children
    } finally {
      unsubscribe();
    }
  }
}

/** The per-run callbacks a spawn and a resume share, plus the resolved turn limit. */
type RunObserverOptions = Pick<RunOptions, "onTurnEnd" | "onTextDelta" | "onToolActivity" | "onAssistantUsage" | "onCompaction"> & {
  /** Already resolved: undefined = unlimited. */
  maxTurns?: number;
};

/**
 * Observe one prompt of a session — a spawn's or a resume's — and enforce its
 * turn limit: steer once at `maxTurns`, hard-abort after the grace turns.
 * `steered` / `aborted` are live fields, read while the prompt is still in
 * flight (the structured-output retry) and after it settles (the result).
 * Shared by `runAgent` and `resumeAgent` so a resumed run is bounded exactly
 * like the first one (#368).
 */
function observeRun(session: AgentSession, options: RunObserverOptions) {
  let turnCount = 0;
  let currentMessageText = "";
  const run = {
    steered: false,
    aborted: false,
    unsubscribe: () => {},
  };
  run.unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    if (event.type === "turn_end") {
      turnCount++;
      options.onTurnEnd?.(turnCount);
      if (options.maxTurns != null) {
        if (!run.steered && turnCount >= options.maxTurns) {
          run.steered = true;
          session.steer("You have reached your turn limit. Wrap up immediately — provide your final answer now.");
        } else if (run.steered && turnCount >= options.maxTurns + graceTurns) {
          run.aborted = true;
          session.abort();
        }
      }
    }
    if (event.type === "message_start") {
      currentMessageText = "";
    }
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      currentMessageText += event.assistantMessageEvent.delta;
      options.onTextDelta?.(event.assistantMessageEvent.delta, currentMessageText);
    }
    if (event.type === "tool_execution_start") {
      options.onToolActivity?.({ type: "start", toolName: event.toolName });
    }
    if (event.type === "tool_execution_end") {
      options.onToolActivity?.({ type: "end", toolName: event.toolName });
    }
    if (event.type === "message_end" && event.message.role === "assistant") {
      const u = (event.message as any).usage;
      if (u) options.onAssistantUsage?.({
        input: u.input ?? 0,
        output: u.output ?? 0,
        cacheWrite: u.cacheWrite ?? 0,
        cacheRead: u.cacheRead ?? 0,
        cost: u.cost?.total ?? 0,
      });
    }
    if (event.type === "compaction_end" && !event.aborted && event.result) {
      options.onCompaction?.({ reason: event.reason, tokensBefore: event.result.tokensBefore });
    }
  });
  return run;
}

/**
 * Wire an AbortSignal to abort a session.
 * Returns a cleanup function to remove the listener.
 */
function forwardAbortSignal(session: AgentSession, signal?: AbortSignal): () => void {
  if (!signal) return () => {};
  const onAbort = () => session.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  // A stop that lands while prompt() is still in its preflight (a slow
  // before_agent_start handler) finds no run to abort; the run that starts
  // afterwards is aborted the moment it starts.
  let unsub: (() => void) | undefined;
  try {
    unsub = session.subscribe?.((event: AgentSessionEvent) => {
      if ((event.type === "agent_start" || event.type === "turn_start") && signal.aborted) session.abort();
    });
  } catch { /* a stubbed session: the listener above still covers later stops */ }
  return () => {
    signal.removeEventListener("abort", onAbort);
    unsub?.();
  };
}

function resolveConfiguredSessionDir(sessionDir: string | undefined, cwd: string): string | undefined {
  if (!sessionDir) return undefined;
  if (sessionDir === "~" || sessionDir.startsWith("~/")) return resolve(homedir(), sessionDir.slice(2));
  if (isAbsolute(sessionDir)) return sessionDir;
  return resolve(cwd, sessionDir);
}

/** Event other extensions listen on to trim what a child loads and reads. */
export const CHILD_RESOURCES_EVENT = "subagents:child-resources";

/**
 * Payload of {@link CHILD_RESOURCES_EVENT}. Listeners mutate it in place:
 * - `excludeExtensions`: extension names, matched as `exclude_extensions:` entries are;
 * - `excludeTools`: tool names dropped from the child, as `disallowed_tools:` entries are;
 * - `skillsCatalog`: set `false` to leave the skills catalog out of the child's prompt (skills still load by name);
 * - `promptNote`: one line appended to the child's prompt.
 *
 * `keepsTool(name)` is read-only: whether the child can have that tool given its agent file and this spawn
 * (a `disallowed_tools:` entry, a built-in it lacks, an `ext:` allowlist that does not name it, or extensions it
 * does not inherit in full all say no). The parent's own tools say nothing about that, so a listener that leaves
 * the catalog out because a tool can stand in for it asks here first.
 *
 * `parentSessionId` is read-only: the session id of the context that starts this child (the parent subagent's for a
 * nested child, whose request still goes to the top session's `pi.events`). The child starts later in the same async
 * call as the emit, so a value a listener enters in an AsyncLocalStorage here reaches the child's `session_start`.
 */
export interface ChildResourcesRequest {
  type: string;
  excludeExtensions: string[];
  excludeTools: string[];
  skillsCatalog: boolean;
  promptNote?: string;
  keepsTool: (name: string) => boolean;
  parentSessionId?: string;
}

/** What {@link askChildResources} applies, after the agent file's own settings won. */
export interface ChildResources {
  excludeExtensions?: string[];
  excludeTools?: string[];
  skillsCatalog?: false;
  promptNote?: string;
}

const PROMPT_NOTE_MAX = 500;
const names = (v: unknown): string[] =>
  Array.isArray(v) ? [...new Set(v.filter((n): n is string => typeof n === "string" && n.length > 0))] : [];

/**
 * Ask listeners on the parent's `pi.events` what a child of `type` should leave
 * out. `emit` runs listeners synchronously, so the payload holds their answer
 * when it returns. Not asked for an isolated child.
 *
 * The agent file wins over a listener, field by field: `excludeExtensions` applies
 * only when the agent inherits every extension (`extensions: true`, no
 * `exclude_extensions:`); `skillsCatalog: false` only when it inherits every skill
 * (`skills: true`); `excludeTools` never drops a tool the agent file names itself
 * (`tools:` built-ins, `ext:ext/tool`). Returns undefined when no listener changed
 * anything, so the child resolves exactly as before.
 */
export function askChildResources(
  pi: { events?: { emit(channel: string, data: unknown): void } } | undefined,
  type: string,
  config: { extensions: true | string[] | false; excludeExtensions?: string[]; skills: true | string[] | false },
  named: Iterable<string> = [],
  keepsTool: (name: string) => boolean = () => false,
  parentSessionId?: string,
): ChildResources | undefined {
  if (!pi?.events) return undefined;
  const request: ChildResourcesRequest = {
    type,
    excludeExtensions: [],
    excludeTools: [],
    skillsCatalog: true,
    keepsTool: (name) => {
      try { return typeof name === "string" && keepsTool(name); } catch { return false; }
    },
    ...(parentSessionId ? { parentSessionId } : {}),
  };
  try {
    pi.events.emit(CHILD_RESOURCES_EVENT, request);
  } catch {
    return undefined; // a throwing listener must not stop the spawn
  }
  const out: ChildResources = {};
  const inheritsExtensions = config.extensions === true && !config.excludeExtensions?.length;
  const excludeExtensions = inheritsExtensions ? names(request.excludeExtensions) : [];
  if (excludeExtensions.length) out.excludeExtensions = excludeExtensions;
  const own = new Set(named);
  const excludeTools = names(request.excludeTools).filter((n) => !own.has(n));
  if (excludeTools.length) out.excludeTools = excludeTools;
  if (request.skillsCatalog === false && config.skills === true) out.skillsCatalog = false;
  if (typeof request.promptNote === "string") {
    const note = request.promptNote.replace(/\s+/g, " ").trim().slice(0, PROMPT_NOTE_MAX);
    if (note) out.promptNote = note;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Event other extensions listen on to name an extension a child must not start without. */
export const CHILD_NEEDS_EVENT = "subagents:child-needs";

/** An extension a child must have loaded, and why it does not start without it. */
export interface ChildNeed {
  /** The extension's name, matched as `extensions:` entries are. */
  extension: string;
  /**
   * Asked only when the child lacks it: the reason the spawn is refused with, or undefined to let the child start.
   * What can fail belongs in here, where a throw refuses the child: pi's event bus catches what the listener itself throws.
   */
  otherwise: () => string | undefined | Promise<string | undefined>;
}

/**
 * Payload of {@link CHILD_NEEDS_EVENT}, asked before every child, isolated ones too: listeners add to `needs`.
 * `type` and `parentSessionId` are read-only, as in {@link ChildResourcesRequest}.
 */
export interface ChildNeedsRequest {
  type: string;
  needs: ChildNeed[];
  parentSessionId?: string;
}

/** Ask listeners on the parent's `pi.events` what a child must not start without. */
function askChildNeeds(
  pi: { events?: { emit(channel: string, data: unknown): void } } | undefined,
  type: string,
  parentSessionId?: string,
): ChildNeed[] {
  const request: ChildNeedsRequest = { type, needs: [], ...(parentSessionId ? { parentSessionId } : {}) };
  pi?.events?.emit(CHILD_NEEDS_EVENT, request);
  return request.needs;
}

/** Refuse a child that lacks an extension a listener said it needs. An `otherwise` that throws refuses it too. */
async function refuseLacking(type: string, needs: ChildNeed[], loaded: Set<string>): Promise<void> {
  for (const need of needs) {
    if (loaded.has(need.extension.toLowerCase())) continue;
    const reason = await need.otherwise();
    if (reason) throw new Error(`Agent '${type}' was not started: ${reason}`);
  }
}

// The `promptNote` appended to each child's prompt, by the child's session id. A nested child inherits its parent's
// prompt, which ends that parent's own text with the parent's note ("switch the app tool group on…"); that note may not
// hold for the child, which gets its own, so `withoutOwnNote` takes it out first. On globalThis, so a child that
// imports this module afresh (a worktree subagent) still knows its parent's note.
const NOTES_KEY = Symbol.for("pi-subagents:prompt-notes");
const registry = globalThis as Record<symbol, unknown>;
if (!(registry[NOTES_KEY] instanceof Map)) registry[NOTES_KEY] = new Map<string, string>();
const notesBySession = registry[NOTES_KEY] as Map<string, string>;

/** `prompt` without the last paragraph that is exactly `note`: the one appended to it. Identical text earlier in the
 * prompt (the parent's own instructions) stays. */
export function withoutOwnNote(prompt: string, note: string | undefined): string {
  if (!note) return prompt;
  const para = `\n\n${note}`;
  for (let at = prompt.lastIndexOf(para); at >= 0; at = at > 0 ? prompt.lastIndexOf(para, at - 1) : -1) {
    const after = at + para.length;
    if (after === prompt.length || prompt[after] === "\n") return prompt.slice(0, at) + prompt.slice(after);
  }
  return prompt;
}

// The prompt options of each parent's current run, as its before_agent_start handlers left them. Other extensions add
// rule bullets for a tool there, per run (pi-x-session-messaging's spawn_session tip), which `getAllTools()` never shows.
// Pi hands every handler the same options object for a run, so the reference kept here sees their later changes too.
const runPromptOptions = new WeakMap<object, { toolGuidelines?: Record<string, unknown> }>();

/** Remember each run's prompt options on `pi`, so a child spawned during the run can attribute its rule bullets. */
export function trackRunPromptOptions(pi: Pick<ExtensionAPI, "on">): void {
  pi.on("before_agent_start", (e) => {
    const o = e?.systemPromptOptions;
    if (o && typeof o === "object") runPromptOptions.set(pi, o);
  });
}

/** Forget `pi`'s run options once its run settles or its session shuts down: a settled run's overrides are gone (Pi
 * goes back to its base prompt), so a spawn between runs (an RPC, a schedule) uses each tool's own bullets. Snapshots
 * children already took keep theirs. Called from the extension's own agent_settled and session_shutdown handlers. */
export function forgetRunPromptOptions(pi: object): void {
  runPromptOptions.delete(pi);
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((g): g is string => typeof g === "string") : []);

/** A copy of the current run's per-tool rule bullets on `pi`, taken when a child is spawned, so a later run of the
 * parent cannot change what the child's inherited prompt is judged against; undefined before any run. */
export function snapshotRunGuidelines(pi: unknown): Record<string, string[]> | undefined {
  const run = (pi && typeof pi === "object" ? runPromptOptions.get(pi) : undefined)?.toolGuidelines;
  if (!run || typeof run !== "object") return undefined;
  return Object.fromEntries(Object.entries(run).map(([name, list]) => [name, strings(list)]));
}

/** The parent's tools with their rule bullets. A tool the run's prompt options name takes exactly those bullets (Pi
 * renders from them, including a bullet another extension added or an empty list it left); a tool they do not name
 * takes its own `promptGuidelines` from `pi.getAllTools()`. [] when unavailable. */
export function readParentTools(pi: unknown, run: Record<string, string[]> | undefined = snapshotRunGuidelines(pi)): PromptToolInfo[] {
  try {
    const all = (pi as { getAllTools?: () => Array<{ name?: unknown; promptGuidelines?: unknown }> } | undefined)?.getAllTools?.();
    if (!Array.isArray(all)) return [];
    return all.flatMap((t) =>
      typeof t?.name === "string"
        ? [{ name: t.name, promptGuidelines: run && Object.hasOwn(run, t.name) ? [...run[t.name]] : strings(t.promptGuidelines) }]
        : [],
    );
  } catch {
    return [];
  }
}

/**
 * A view of `loader` whose `getSystemPrompt()` drops the lines of parent tools the tracked session
 * lacks (see {@link stripLackedToolLines}). Until a session is tracked it returns the prompt unchanged.
 * Everything else reads straight through to the loader.
 */
export function lackedToolLinesView<L extends { getSystemPrompt(): string | undefined }>(loader: L, parentTools: PromptToolInfo[]) {
  let session: { getActiveToolNames(): string[] } | undefined;
  const view = new Proxy(loader, {
    get(target, prop) {
      if (prop === "getSystemPrompt") {
        return () => {
          const prompt = target.getSystemPrompt();
          return prompt && session ? stripLackedToolLines(prompt, parentTools, session.getActiveToolNames()) : prompt;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { loader: view, track: (s: { getActiveToolNames(): string[] }) => { session = s; } };
}

/**
 * Open an agent's saved session to continue it — or a copy of it, when the
 * session belongs to another parent.
 *
 * pi's `/fork` and `/clone` copy the parent's entries, saved agent records
 * included, so two parent sessions can each resume the same agent. Appending
 * both continuations to one file would interleave two histories in it. The
 * child's header names the parent that spawned it; a resume from any other
 * parent forks the child alongside, exactly as pi forked the parent, and the
 * copy is that parent's from then on. A header with no parent (a child
 * spawned from a context without a session file) gives nothing to compare,
 * so it opens in place as before.
 */
function reopenSession(file: string, parentSessionFile: string | undefined, sessionDir: string | undefined): SessionManager {
  const opened = SessionManager.open(file, sessionDir);
  const owner = opened.getHeader()?.parentSession;
  if (owner === undefined || owner === parentSessionFile) return opened;
  return SessionManager.forkFrom(file, opened.getCwd(), sessionDir, { parentSession: parentSessionFile });
}

export async function runAgent(
  ctx: ExtensionContext,
  type: SubagentType,
  prompt: string,
  options: RunOptions,
): Promise<RunResult> {
  const config = getConfig(type);
  const agentConfig = getAgentConfig(type);

  // Resolve working directory: worktree override > parent cwd
  const effectiveCwd = options.cwd ?? ctx.cwd;
  // Filesystem work happens in effectiveCwd; config discovery in configCwd.
  // They differ only for SpawnOptions.cwd spawns (config stays with the parent).
  const configCwd = options.configCwd ?? effectiveCwd;

  // Get parent system prompt for append-mode agents, without the sections the
  // child session renders itself (skills, cwd, extension sections), and the run's
  // per-tool rule bullets it was rendered from: both before the first await, so a
  // later parent run cannot change either while the child starts. No run in
  // progress: {} (each tool's own bullets).
  let parentNote: string | undefined;
  try { parentNote = notesBySession.get(ctx.sessionManager?.getSessionId?.() ?? ""); } catch { parentNote = undefined; }
  const parentSystemPrompt = withoutOwnNote(inheritableParentPrompt(ctx.getSystemPrompt(), ctx.cwd), parentNote);
  const parentRunGuidelines = snapshotRunGuidelines(options.pi) ?? {};

  const env = await detectEnv(options.pi, effectiveCwd);

  // Build prompt extras (memory, skill preloading)
  const extras: PromptExtras = {};
  if (options.worktreeBase) extras.worktreeBase = options.worktreeBase;
  if (options.workflow && !options.structuredOutput) extras.workflowChild = true;

  // Resolved here, not by each caller: mention and RPC spawns pass no `isolated`,
  // and the agent file's value must hold on every path.
  const isolated = agentConfig?.isolated ?? options.isolated;
  // Other extensions may trim what a child loads and reads (see askChildResources).
  // Tools the agent file names itself are never taken away by a listener.
  const ownToolNames = [
    ...(agentConfig?.namedToolNames ?? []),
    ...[...parseExtSelectors(agentConfig?.extSelectors ?? []).narrowing.values()].flatMap((set) => [...set]),
  ];
  let toolNames = getToolNamesForType(type);
  // Whether the child can have a tool, as far as its agent file and this spawn decide (see ChildResourcesRequest).
  // Extensions it does not inherit in full, or an `ext:` allowlist, keep only what is named: which extension
  // serves a tool is not known here.
  const fileDenied = new Set([...(agentConfig?.disallowedTools ?? []), ...(deniedToolNames(options.disallowedTools) ?? [])]);
  const extAllowlist = parseExtSelectors(agentConfig?.extSelectors ?? []).extNames.size > 0;
  const childKeepsTool = (name: string): boolean => {
    if (fileDenied.has(name) || EXCLUDED_TOOL_NAMES.includes(name)) return false;
    if (BUILTIN_TOOL_NAMES.includes(name)) return toolNames.includes(name);
    if (config.extensions !== true || config.excludeExtensions?.length) return false;
    // bare `mcp__` entries, as the live scope reads them: only matching MCP tools, and the bridges that reach them,
    // whatever an `ext:` allowlist says
    const mcpPatterns = agentConfig?.mcpToolPatterns;
    if (mcpPatterns && isMcpToolName(name)) return matchesToolPattern(name, mcpPatterns);
    if (mcpPatterns && MCP_BRIDGE_TOOL_NAMES.has(name)) return true;
    return !extAllowlist || ownToolNames.includes(name);
  };
  let parentSessionId: string | undefined;
  try { parentSessionId = ctx.sessionManager?.getSessionId?.() || undefined; } catch { parentSessionId = undefined; }
  const hooked = isolated ? undefined : askChildResources(options.pi, type, config, ownToolNames, childKeepsTool, parentSessionId);
  const needs = askChildNeeds(options.pi, type, parentSessionId);
  // Resolve extensions/skills: isolated overrides to false
  const extensions = isolated ? false : config.extensions;
  // Nulling excludes under isolated also suppresses the orphaned-exclude warning —
  // isolation is an intentional override, not a misconfiguration.
  const excludeExtensions = isolated ? undefined : (hooked?.excludeExtensions ?? config.excludeExtensions);
  const skills = isolated ? false : config.skills;
  // A listener's `skillsCatalog: false` (applied only when the agent inherits every skill): no catalog
  // in the child's prompt, neither the inherited copy nor its own; skills still load by name.
  const noCatalog = hooked?.skillsCatalog === false;

  // Skill preloading: when skills is string[], preload their content into prompt
  if (Array.isArray(skills)) {
    const loaded = preloadSkills(skills, configCwd);
    if (loaded.length > 0) {
      extras.skillBlocks = loaded;
    }
  }

  // When skills is string[], we've already preloaded them into the prompt.
  // Still pass noSkills: true since we don't need the skill loader to load them again.
  const noSkills = skills === false || Array.isArray(skills);
  const appendMode = (agentConfig?.promptMode ?? "append") === "append";

  // The definition's deny list plus this spawn's. Built once: the memory check
  // below and the tool scoping after it must agree on what is denied.
  // A `subagents:child-resources` listener's `excludeTools` join them.
  const deniedNames = [
    ...(agentConfig?.disallowedTools ?? []),
    ...(deniedToolNames(options.disallowedTools) ?? []),
    ...(hooked?.excludeTools ?? []),
  ];
  const disallowedSet = deniedNames.length > 0 ? new Set(deniedNames) : undefined;

  // Persistent memory: detect write capability and branch accordingly.
  // Account for disallowedTools — a tool in the base set but on the denylist is not truly available.
  if (agentConfig?.memory) {
    const existingNames = new Set(toolNames);
    const effectivelyHas = (name: string) => existingNames.has(name) && !disallowedSet?.has(name);
    const hasWriteTools = effectivelyHas("write") || effectivelyHas("edit");

    if (hasWriteTools) {
      // Read-write memory: add any missing memory tool names (read/write/edit)
      const extraNames = getMemoryToolNames(existingNames);
      if (extraNames.length > 0) toolNames = [...toolNames, ...extraNames];
      extras.memoryBlock = buildMemoryBlock(agentConfig.name, agentConfig.memory, configCwd);
    } else {
      // Read-only memory: only add read tool name, use read-only prompt
      const extraNames = getReadOnlyMemoryToolNames(existingNames);
      if (extraNames.length > 0) toolNames = [...toolNames, ...extraNames];
      extras.memoryBlock = buildReadOnlyMemoryBlock(agentConfig.name, agentConfig.memory, configCwd);
    }
  }

  // Nested delegation tools (opt-in, ownership-scoped). Empty unless the agent
  // set `allowed_subagents` and a nestedRuntime was provided — and never when
  // isolated. Their names collide with EXCLUDED_TOOL_NAMES by design, so the
  // scoping below re-admits them explicitly (registry deny + active-set narrow).
  // Decided before the prompt is built, which says so when the agent delegates.
  const effectiveMaxDepth = options.nestedRuntime?.maxSubagentDepth ?? getMaxSubagentDepth();
  // At (or past) the cap this agent can never spawn, so it can never own a child
  // to fetch from or steer either — inject nothing rather than three tools whose
  // every call is an error. This is also what makes `maxSubagentDepth` 0/1 mean
  // "nesting off" instead of "nesting always fails".
  const nestedRuntime = options.nestedRuntime && options.nestedRuntime.depth < effectiveMaxDepth
    ? options.nestedRuntime
    : undefined;
  // A workflow agent running the built-in general-purpose (what an untyped
  // agent() gets) does not delegate: Claude Code's `workflow-subagent` drops the
  // Agent tool, and the workflow script is what fans out. A custom agent's own
  // `allowed_subagents` still applies.
  const builtinInWorkflow = options.workflow === true && agentConfig?.isDefault === true;
  const nestedTools = agentConfig?.allowedSubagents && nestedRuntime && !isolated && !builtinInWorkflow
    ? createNestedSubagentTools({
        manager: nestedRuntime.manager,
        pi: options.pi,
        parentAgentId: nestedRuntime.parentAgentId,
        depth: nestedRuntime.depth,
        maxSubagentDepth: effectiveMaxDepth,
        allowedSubagents: agentConfig.allowedSubagents,
        configCwd,
      })
    : [];
  const nestedToolNames = new Set(nestedTools.map(tool => tool.name));
  // Only where the built-in general-purpose can actually spawn — not in a
  // workflow, at the depth cap, isolated, or with `Agent` disallowed.
  if (agentConfig?.isDefault && nestedToolNames.has("Agent") && !disallowedSet?.has("Agent")) {
    extras.delegationGuideline = true;
  }

  // Build system prompt from agent config
  let systemPrompt: string;
  if (agentConfig) {
    systemPrompt = buildAgentPrompt(agentConfig, effectiveCwd, env, parentSystemPrompt, extras);
  } else {
    // Unknown type fallback: spread the canonical general-purpose config (defensive —
    // unreachable in practice since index.ts resolves unknown types before calling runAgent).
    const fallback = DEFAULT_AGENTS.get("general-purpose");
    if (!fallback) throw new Error(`No fallback config available for unknown type "${type}"`);
    systemPrompt = buildAgentPrompt({ ...fallback, name: type }, effectiveCwd, env, parentSystemPrompt, extras);
  }
  if (hooked?.promptNote) systemPrompt += `\n\n${hooked.promptNote}`;

  const agentDir = getAgentDir();

  // Extension loading:
  // - true  → all default-discovered extensions
  // - false → none (noExtensions)
  // - string[] → loader-level allowlist. Bare names keep the matching
  //   default-discovered extension; path entries load that extension fresh;
  //   "*" keeps all default-discovered extensions. Excluded extensions never
  //   bind handlers or register tools (their factory still runs once).
  //
  // Suppress AGENTS.md/CLAUDE.md and APPEND_SYSTEM.md — upstream's
  // buildSystemPrompt() re-appends both AFTER systemPromptOverride, which
  // would defeat prompt_mode: replace and isolated: true. Parent context, if
  // wanted, reaches the subagent via prompt_mode: append (parentSystemPrompt
  // is embedded in systemPromptOverride) or inherit_context (conversation).
  // `ext:` selectors from the `tools:` CSV narrow which extension tools surface to
  // the LLM. They do NOT control loading — `extensions:` is the sole authority for
  // which extensions load. `ext:foo` against an extension that `extensions:` excluded
  // is an orphan and warns after reload. `isolated` means no extension tools at all.
  const { extNames, narrowing } = parseExtSelectors(
    isolated ? [] : (agentConfig?.extSelectors ?? []),
  );
  const noExtensions = extensions === false;

  const extensionsSpec = Array.isArray(extensions)
    ? parseExtensionsSpec(extensions, configCwd)
    : undefined;
  const keepNames = extensionsSpec?.names ?? new Set<string>();
  // `exclude_extensions:` is a denylist applied AFTER the include set — exclude wins.
  // Plain canonical names only (case-insensitive). Note: excluded extensions'
  // factories still run once during reload() (see comment above) — exclusion
  // suppresses handler binding and tool registration; it is not a sandbox.
  const excludeNames = new Set((excludeExtensions ?? []).map((n) => n.toLowerCase()));
  const hasExcludes = excludeNames.size > 0;
  // The override filters loaded extensions down to `keepNames` minus `excludeNames`.
  // It's only needed when we're neither loading everything without excludes
  // (`extensions: true` or a `"*"` wildcard) nor nothing (`noExtensions`).
  const loadAll = extensions === true || extensionsSpec?.wildcard === true;
  const additionalExtensionPaths = extensionsSpec?.paths.length ? extensionsSpec.paths : undefined;
  // Pre-filter discovered set, captured by the override — the exclude-typo warning
  // must compare against this, not the surviving set (absence from survivors is
  // an exclude *succeeding*).
  let discoveredNames: Set<string> | undefined;
  const extensionsOverride: ((base: LoadExtensionsResult) => LoadExtensionsResult) | undefined =
    noExtensions || (loadAll && !hasExcludes)
      ? undefined
      : (base) => {
          discoveredNames = new Set(base.extensions.flatMap((e) => extensionCanonicalNames(e.path)));
          return {
            ...base,
            extensions: base.extensions.filter((e) => {
              if (e.path === `<inline:${SCOPE_GATE_NAME}>`) return true; // ours, not the agent's
              const canons = extensionCanonicalNames(e.path);
              if (canons.some((n) => excludeNames.has(n))) return false; // exclude wins
              return loadAll || canons.some((n) => keepNames.has(n));
            }),
          };
        };

  // The child inherits the parent's project-trust decision. pi's SettingsManager
  // defaults to trusted, so without this a subagent in a project the user declined
  // to trust would load its `.pi` extensions and settings, and pi's built-in MCP
  // would start the stdio servers in its `.pi/mcp.json`.
  const projectTrusted = ctx.isProjectTrusted();
  const settingsManager = SettingsManager.create(configCwd, agentDir, { projectTrusted });
  // That trust covers the parent's project (`configCwd`), not a directory a spawn
  // was sent into. The session answers `ctx.isProjectTrusted()` for its own cwd,
  // which pi's MCP uses to read `<cwd>/.pi/mcp.json` — so a cross-directory session
  // keeps the parent project's settings but reports its cwd as untrusted. The
  // loader keeps the trusted manager: it loads the parent project's extensions.
  const sessionSettingsManager =
    resolve(effectiveCwd) === resolve(configCwd)
      ? settingsManager
      : Object.assign(SettingsManager.create(configCwd, agentDir, { projectTrusted }), {
          isProjectTrusted: () => false,
        });
  const nestedCallGate: NestedCallGate = {};

  const loader = new DefaultResourceLoader({
    settingsManager,
    // pi's CLI hands its built-in extensions to the loader it builds; this one starts
    // with none. Forwarded as `builtin:` resources they load as in the main session —
    // default-on, disabled by `-builtin:<name>` in settings — and the per-agent
    // allowlist filters them like any other extension. pi's `llama.cpp` built-in is
    // CLI-only (not exported). Fresh factories per spawn: MCP state lives in the closure.
    extensionFactories: [
      { name: "codemode", factory: createCodemodeExtension(), builtin: true, replaceable: true },
      { name: "tool-search", factory: createToolSearchExtension(), builtin: true, replaceable: true },
      { name: "mcp", factory: createMcpExtension(), builtin: true, replaceable: true },
      // Under `noExtensions` the static allowlist gates the registry itself.
      ...(noExtensions ? [] : [scopeGateExtension(nestedCallGate)]),
    ],
    // Mirrors pi's CLI: `--no-mcp` keeps MCP out of subagents too, and `--no-extensions`
    // keeps all the built-ins out. Discovered extensions still follow `extensions:`.
    disabledBuiltinExtensions: process.argv.some((a) => a === "--no-extensions" || a === "-ne")
      ? ["codemode", "tool-search", "mcp"]
      : process.argv.includes("--no-mcp")
        ? ["mcp"]
        : undefined,
    cwd: configCwd,
    agentDir,
    noExtensions,
    additionalExtensionPaths,
    extensionsOverride,
    noSkills,
    skillsOverride: noCatalog ? hideAllSkills() : undefined,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPromptOverride: () => systemPrompt,
    appendSystemPromptOverride: () => [],
  });
  await runInChildSessionContext(() => loader.reload());

  // Append mode inherits the parent's prompt with its tool list and each parent tool's rule bullets.
  // The child's own session reads its prompt through this view, which drops the lines of parent tools
  // the child does not have, judged against the child's active tools on every rebuild (pi rebuilds the
  // prompt whenever the active set changes, including late registrations).
  const parentTools: PromptToolInfo[] = appendMode ? readParentTools(options.pi, parentRunGuidelines) : [];
  const promptView = parentTools.length ? lackedToolLinesView(loader, parentTools) : undefined;

  // Plain entries in `tools:` are expected to be built-in names (extension tools
  // go through `ext:`), so an unknown name there is unambiguously a typo. Previously
  // this produced a silently broken agent (#75) — pi-mono accepted the bogus name
  // into the allowlist, then dropped it at registration with no signal back.
  if (agentConfig?.builtinToolNames?.length) {
    const knownBuiltins = new Set(BUILTIN_TOOL_NAMES);
    for (const name of agentConfig.builtinToolNames) {
      if (!knownBuiltins.has(name)) {
        options.onToolActivity?.({
          type: "end",
          toolName: `tools-error:tool "${name}" requested by agent "${type}" is not a known built-in`,
        });
      }
    }
  }
  // MCP tools come from extensions, so with none loaded these entries cannot match.
  if (agentConfig?.mcpToolPatterns && noExtensions) {
    options.onToolActivity?.({
      type: "end",
      toolName: `tools-error:${agentConfig.mcpToolPatterns.join(", ")} requested by agent "${type}" need extensions, but it loads none`,
    });
  }

  // A subagent spawns mid-task, so a bad `extensions:`/`ext:` entry warns rather
  // than aborts. Two distinct misconfigurations to catch:
  //   - `extensions: [foo]` but no extension named foo was discovered (typo or
  //     path that failed to load — path entries fold their canonical name into
  //     `keepNames`, so this covers them too).
  //   - `tools: ext:foo` but foo isn't in the loaded set (because `extensions:`
  //     didn't include it). Since v0.9, `ext:` no longer pulls extensions in;
  //     loading is `extensions:`-authoritative.
  // An exclude_extensions: alongside extensions: false is contradictory — nothing
  // loads, so there is nothing to exclude.
  if (hasExcludes && noExtensions) {
    options.onToolActivity?.({
      type: "end",
      toolName: `extension-error:exclude_extensions has no effect for agent "${type}" — extensions: false loads nothing`,
    });
  }
  // Exclude typo check: compares against the PRE-filter discovered set (an excluded
  // name absent from the surviving set is the exclude working as intended). Also
  // flags path-like and "*" entries — excludes are plain names only.
  // A listener's names cover extensions that may not be installed here; only the
  // agent file's own excludes are typos worth flagging.
  if (hasExcludes && discoveredNames && !hooked?.excludeExtensions) {
    for (const name of excludeNames) {
      if (!discoveredNames.has(name)) {
        options.onToolActivity?.({
          type: "end",
          toolName: `extension-error:exclude_extensions: "${name}" for agent "${type}" did not match any discovered extension`,
        });
      }
    }
  }
  if (keepNames.size > 0 || extNames.size > 0) {
    const survivingNames = new Set(
      loader.getExtensions().extensions.flatMap((e) => extensionCanonicalNames(e.path)),
    );
    for (const name of keepNames) {
      if (!survivingNames.has(name)) {
        options.onToolActivity?.({
          type: "end",
          toolName: excludeNames.has(name)
            ? `extension-error:extension "${name}" is in both extensions: and exclude_extensions: for agent "${type}" — exclude wins`
            : `extension-error:extension "${name}" requested by agent "${type}" was not loaded`,
        });
      }
    }
    for (const name of extNames) {
      if (!survivingNames.has(name)) {
        options.onToolActivity?.({
          type: "end",
          toolName: `extension-error:ext:${name} referenced by agent "${type}" but extension "${name}" is not loaded (check extensions:/exclude_extensions:)`,
        });
      }
    }
  }

  // A reopened conversation carries the model and thinking level it ran with,
  // and createAgentSession restores both when none is passed — so a reopen keeps
  // them, as a live resume keeps its session's (#462). Only an explicit option
  // outranks them; the agent file and the parent do not.
  const reopening = options.resumeSessionFile !== undefined;

  // Resolve model: explicit option > (reopen: the session's own) > config.model > parent model
  const model = options.model ?? (reopening ? undefined : resolveDefaultModel(
    ctx.model, ctx.modelRegistry, agentConfig?.model,
  ));

  // Resolve thinking level: explicit option > (reopen: the session's own) > agent config > parent session level.
  // Without the parent step, an unset level falls through to pi's
  // defaultThinkingLevel (e.g. "max") instead of matching the spawning session.
  // Same idiom as mention-clone.ts.
  const thinkingLevel = options.thinkingLevel ?? (reopening ? undefined : agentConfig?.thinking ?? ctx.thinkingLevel);

  // The `agent({ schema })` contract: this child reports its answer by calling
  // StructuredOutput, and `structuredJson` below is what the caller reads. The
  // schema was already compiled by whoever asked for it, so a bad one failed
  // before any of this ran.
  const structuredCapture = options.structuredOutput ? createStructuredCapture() : undefined;
  const structuredTools = options.structuredOutput && structuredCapture
    ? [createStructuredOutputTool(options.structuredOutput, structuredCapture)]
    : [];
  const structuredToolNames = new Set(structuredTools.map(tool => tool.name));
  // Re-admitted together at every gate below. Kept as one set so a new injected
  // tool cannot be added to some of the three gates and forgotten at the rest.
  //
  // `disallowed_tools` is applied HERE rather than at the gates, because the two
  // kinds answer to it differently: a nested delegation tool is an opt-in the
  // agent's own frontmatter can take back, while StructuredOutput exists only
  // because this call asked for a schema — removing it would make the request
  // unsatisfiable by construction rather than merely restricted.
  const readmitToolNames = new Set([
    ...[...nestedToolNames].filter(name => !disallowedSet?.has(name)),
    ...structuredToolNames,
  ]);

  // As in Claude Code, refuse an agent whose `tools:` list resolved to nothing: with
  // no tool it can only narrate calls it cannot make. Extension tools register after
  // spawn (MCP once its servers connect), so they count as possible whenever an
  // extension they could come from loaded, or any `mcp__` entry can reach a bridge.
  const loadedNames = new Set(
    loader
      .getExtensions()
      .extensions.filter((e) => e.path !== `<inline:${SCOPE_GATE_NAME}>`)
      .flatMap((e) => extensionCanonicalNames(e.path)),
  );
  await refuseLacking(type, needs, loadedNames);
  const unrecognized = agentConfig?.builtinToolNames?.filter((n) => !BUILTIN_TOOL_NAMES.includes(n)) ?? [];
  const unmatched = [...extNames].filter((n) => !loadedNames.has(n));
  // `extensions: false` and `isolated` load nothing, so `loadedNames` is empty then.
  const extensionToolsPossible =
    loadedNames.size > 0 &&
    (extNames.size === 0 || unmatched.length < extNames.size || !!agentConfig?.mcpToolPatterns);
  if (
    (unrecognized.length > 0 || unmatched.length > 0) &&
    toolNames.every((n) => !BUILTIN_TOOL_NAMES.includes(n) || disallowedSet?.has(n)) &&
    readmitToolNames.size === 0 &&
    !extensionToolsPossible
  ) {
    const reasons = [
      unrecognized.length > 0 ? `unrecognized [${unrecognized.join(", ")}]` : "",
      unmatched.length > 0
        ? `recognized but matched no tools in this session [${unmatched.map((n) => `ext:${n}`).join(", ")}]`
        : "",
    ].filter(Boolean);
    throw new Error(
      `Agent '${type}' would be spawned with zero tools — refusing. Its tools list resolved to nothing: ` +
        `${reasons.join("; ")}. Fix the agent's tools frontmatter or pass a different subagent_type.`,
    );
  }

  // ─── Tool scoping ───────────────────────────────────────────────────────
  //
  // Some extensions register their tools ASYNCHRONOUSLY, long after the
  // `loader.reload()` above: pi-mcp calls registerTool from `session_start`
  // (once its MCP servers connect), context-mode from `before_agent_start`.
  // That is deliberate on their part — eagerly spawning an MCP bridge during
  // extension discovery orphans child processes on pi's non-agent code paths
  // (--help, config, trust probing).
  //
  // So the tool set cannot be snapshotted here. pi's `allowedToolNames` gates
  // tool *registration* (`_refreshToolRegistry`'s `isAllowedTool`), not merely
  // the active set, and is frozen at construction — a name absent from the
  // snapshot is dropped forever, even once the tool actually registers (#125).
  //
  // Whenever extensions are in play we therefore:
  //   - leave `allowedToolNames` unset, so pi's live gate admits tools whenever
  //     they register;
  //   - express the name-stable, permanent part of the scope (our own
  //     orchestration tools, built-ins the agent didn't ask for, and
  //     `disallowedTools`) as `excludeTools`, which pi re-applies on every
  //     registry refresh;
  //   - enforce `ext:` narrowing on the ACTIVE set via the live `inScope()`
  //     predicate installed after bind — the active set is what the LLM sees,
  //     so a registry tool that is never activated is invisible and uncallable.
  //
  // `noExtensions`/`isolated` keeps the historical static allowlist: nothing
  // async can appear there, and a hard registry gate is the correct boundary.
  const builtinToolNameSet = new Set(toolNames);

  let sessionTools: string[] | undefined;
  let sessionExcludeTools: string[] | undefined;
  if (noExtensions) {
    // Strict allowlist: built-ins the agent asked for, plus any opt-in nested
    // tools (whose names would otherwise be dropped as EXCLUDED_TOOL_NAMES).
    sessionTools = [
      ...toolNames.filter(
        (t) => !EXCLUDED_TOOL_NAMES.includes(t) && !disallowedSet?.has(t),
      ),
      ...[...nestedToolNames].filter((t) => !disallowedSet?.has(t)),
      // Not filtered through `disallowedSet`, unlike the nested tools above:
      // the caller asked for a schema, and removing the only tool that can
      // satisfy it would make the request unsatisfiable by construction rather
      // than merely restricted.
      ...structuredToolNames,
    ];
  } else {
    // Deny the orchestration tools EXCEPT the nested ones this agent opted into —
    // those are injected as customTools and must survive the registry gate.
    const denyTools = new Set<string>(
      EXCLUDED_TOOL_NAMES.filter((t) => !nestedToolNames.has(t)),
    );
    // Keep only the built-ins the agent asked for — deny the rest.
    for (const name of BUILTIN_TOOL_NAMES) {
      if (!builtinToolNameSet.has(name)) denyTools.add(name);
    }
    if (disallowedSet) {
      // disallowed_tools wins even over an opt-in nested tool of the same name.
      // Not over StructuredOutput, though — see the allowlist branch above.
      for (const name of disallowedSet) {
        if (!structuredToolNames.has(name)) denyTools.add(name);
      }
    }
    sessionExcludeTools = [...denyTools];
  }

  const configuredSessionDir = resolveConfiguredSessionDir(agentConfig?.sessionDir, effectiveCwd);
  const defaultSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR ?? settingsManager.getSessionDir?.();
  // Frontmatter wins when it says anything; otherwise the project default,
  // which `rememberAgents` supplies for top-level agents only. Same precedence
  // as `outputTranscript`.
  const persistSession = agentConfig?.persistSession ?? (options.nested ? false : rememberAgents);
  const parentSessionFile = ctx.sessionManager?.getSessionFile?.();
  const sessionManager = options.resumeSessionFile
    // Reopening an existing conversation: the file already carries its own
    // header (cwd, parent) and history, so none of the create-time options
    // apply. `sessionDir` still matters for a later /new or /branch off it.
    ? reopenSession(options.resumeSessionFile, parentSessionFile, configuredSessionDir ?? defaultSessionDir)
    : persistSession
      ? SessionManager.create(effectiveCwd, configuredSessionDir ?? defaultSessionDir, {
          // Optional metadata — it only nests the subagent under its spawner in
          // `/resume`. Until `rememberAgents` this ran solely for the rare
          // `persist_session: true` agent; now it runs for every spawn, so a
          // context without a session manager (a bare programmatic ctx) must
          // still persist rather than take the whole spawn down.
          parentSession: parentSessionFile,
        })
      : SessionManager.inMemory(effectiveCwd);
  if (hooked?.promptNote) {
    try { notesBySession.set(sessionManager.getSessionId(), hooked.promptNote); } catch { /* no id: its children keep the note */ }
  }

  // Pi 0.80.8 replaced createAgentSession's modelRegistry option with
  // modelRuntime, but ExtensionContext still exposes only the registry facade.
  // Pass both so the full supported Pi range retains the parent's providers.
  const parentModelRuntime = (ctx.modelRegistry as unknown as { runtime?: unknown }).runtime;
  const sessionOpts: Parameters<typeof createAgentSession>[0] & {
    modelRegistry: ExtensionContext["modelRegistry"];
    modelRuntime?: unknown;
  } = {
    cwd: effectiveCwd,
    agentDir,
    sessionManager,
    settingsManager: sessionSettingsManager,
    modelRegistry: ctx.modelRegistry,
    // `as never` is what keeps this assignable across the supported Pi range:
    // pre-0.80.8 the field exists only via the `modelRuntime?: unknown` shim
    // above, while newer Pi types it as `ModelRuntime` — a shape an opaque
    // `unknown` read off the private facade field can never satisfy.
    ...(parentModelRuntime !== undefined && { modelRuntime: parentModelRuntime as never }),
    model,
    tools: sessionTools,
    customTools: [...nestedTools, ...structuredTools],
    resourceLoader: promptView?.loader ?? loader,
  };
  if (sessionExcludeTools) {
    sessionOpts.excludeTools = sessionExcludeTools;
  }
  if (thinkingLevel) {
    sessionOpts.thinkingLevel = thinkingLevel;
  }

  const { session, modelFallbackMessage } = await runInChildSessionContext(() => createAgentSession(sessionOpts));
  // Pi could not use the model the reopened conversation recorded and fell back
  // to its default. Warned the way pi warns at its own session start, and the
  // way an out-of-scope model is warned: to the user, not the model.
  if (modelFallbackMessage) ctx.ui.notify(modelFallbackMessage, "warning");
  // Before bindExtensions, so session_start handlers already see the wrapper.
  installCacheRetention(session, agentConfig?.cacheRetention ?? getCacheRetention());

  const baseSessionName = agentConfig?.name ?? type;
  session.setSessionName(
    options.agentId ? `${baseSessionName}#${options.agentId.slice(0, 8)}` : baseSessionName,
  );

  // Bind extensions so that session_start fires and extensions can initialize
  // (e.g. loading credentials, setting up state). Tool gating already happened
  // at session construction via the `tools:` allowlist above — no separate
  // post-bind filter is needed. All ExtensionBindings fields are optional.
  await session.bindExtensions({
    onError: (err) => {
      options.onToolActivity?.({
        type: "end",
        toolName: `extension-error:${err.extensionPath}`,
      });
    },
  });

  // With `allowedToolNames` unset, the registry is scoped by `excludeTools` but
  // the ACTIVE set still needs managing: pi activates only its four default
  // built-ins at turn 1, and `ext:` narrowing has no registry-level expression
  // (we can't deny the name of a tool that hasn't registered yet). Both are
  // handled below by re-deriving scope from the loader's live extension maps —
  // `registerTool` writes into those same maps, so late arrivals are judged too.
  if (!noExtensions) {
    installExtensionToolScope(session, {
      loader,
      toolNames,
      disallowedSet,
      extNames,
      narrowing,
      mcpToolPatterns: isolated ? undefined : agentConfig?.mcpToolPatterns,
      readmitToolNames,
      nestedCallGate,
    });
  }

  // From here the child's tool set is settled enough to judge: rebuild once with the view on.
  if (promptView) {
    promptView.track(session);
    session.setActiveToolsByName(session.getActiveToolNames());
  }

  options.onSessionCreated?.(session);

  const run = observeRun(session, { ...options, maxTurns: resolveEffectiveMaxTurns(type, options.maxTurns) });

  const collector = collectResponseText(session);
  const cleanupAbort = forwardAbortSignal(session, options.signal);

  // Build the effective prompt: optionally prepend parent context. Only for a
  // fresh conversation — a reopened one already holds its history, and a live
  // resume never re-sends the parent's either.
  let effectivePrompt = prompt;
  if (options.inheritContext && !options.resumeSessionFile) {
    const parentContext = buildParentContext(ctx);
    if (parentContext) {
      effectivePrompt = parentContext + prompt;
    }
  }

  // Boundary for the history fallback: only assistant text produced from here
  // on counts as this run's output (a fresh session, so usually 0).
  const startLen = session.messages.length;
  let structuredRetried = false;
  try {
    // A signal that fired before this point never calls the listener above, and
    // pi's `session.abort()` is a no-op until a run is active — so a child whose
    // parent is already gone is not prompted at all.
    if (options.signal?.aborted !== true) await session.prompt(effectivePrompt);

    // Background children this agent started report before it does — and
    // before the structured retry, so a structured agent still ends on its
    // capture. Only an agent with nested tools can own any.
    await drainChildren(
      session,
      nestedTools && nestedRuntime ? { manager: nestedRuntime.manager, parentAgentId: nestedRuntime.parentAgentId } : undefined,
      run, options.signal, startLen, 0, // a fresh agent: every child is this run's
    );

    // One more prompt when a schema was asked for and nothing usable came back
    // — the model answered in prose, or only ever called the tool invalidly.
    // Inside this `try`, so the turn tracking, the text collector and above all
    // the abort forwarding are still live: torn down first, a retry would be
    // unkillable.
    if (structuredCapture !== undefined && structuredCapture.json === undefined
      && !run.aborted && options.signal?.aborted !== true) {
      structuredRetried = true;
      await session.prompt(structuredRetryPrompt(structuredCapture));
    }
  } finally {
    run.unsubscribe();
    collector.unsubscribe();
    cleanupAbort();
  }

  const responseText = collector.getText().trim() || getLastAssistantText(session, startLen);
  // A child asked for structured output that never gave any has failed, however
  // articulate its prose was. Reported through `failure` so it travels the same
  // path as a provider error rather than arriving as a successful empty answer.
  const structuredFailure = structuredCapture !== undefined && structuredCapture.json === undefined
    ? structuredCapture.lastError !== undefined
      ? `The agent's StructuredOutput call did not match the required schema: ${structuredCapture.lastError}`
      : "The agent did not report its answer through StructuredOutput."
    : undefined;
  return {
    responseText,
    session,
    aborted: run.aborted,
    steered: run.steered,
    failure: finalTurnError(session, startLen) ?? structuredFailure,
    ...(structuredCapture?.json !== undefined ? { structuredJson: structuredCapture.json } : {}),
    ...(structuredRetried ? { structuredRetried } : {}),
  };
}

/**
 * Send a new prompt to an existing session (resume). A fresh run of the same
 * agent: the turn limit is resolved as `runAgent` resolves it — an explicit
 * `maxTurns`, else the agent type's own `max_turns`, else the project default
 * — and counted from this prompt (#368).
 */
export async function resumeAgent(
  session: AgentSession,
  prompt: string,
  options: Pick<RunOptions, "maxTurns" | "onTurnEnd" | "onToolActivity" | "onAssistantUsage" | "onCompaction" | "signal"> & {
    /** The agent's type, for its own `max_turns`. */
    type: SubagentType;
    /** Drain the children this resumed turn starts, as `runAgent` does. */
    children?: ChildDrain;
  },
): Promise<{ text: string; failure?: string } & Pick<RunResult, "aborted" | "steered">> {
  // Boundary for the history fallback: the session already holds prior turns,
  // so only assistant text produced by THIS resume prompt counts as its output
  // — a failed resume must not surface the previous turn's answer (#144).
  const startLen = session.messages.length;
  const startedAt = Date.now();
  const collector = collectResponseText(session);
  const cleanupAbort = forwardAbortSignal(session, options.signal);
  const run = observeRun(session, { ...options, maxTurns: resolveEffectiveMaxTurns(options.type, options.maxTurns) });

  try {
    // Already aborted: not prompted, as in `runAgent`.
    if (options.signal?.aborted !== true) await session.prompt(prompt);
    await drainChildren(session, options.children, run, options.signal, startLen, startedAt);
  } finally {
    collector.unsubscribe();
    run.unsubscribe();
    cleanupAbort();
  }

  return {
    text: collector.getText().trim() || getLastAssistantText(session, startLen),
    failure: finalTurnError(session, startLen),
    aborted: run.aborted,
    steered: run.steered,
  };
}

/**
 * Send a steering message to a running subagent.
 * The message will interrupt the agent after its current tool execution.
 */
export async function steerAgent(
  session: AgentSession,
  message: string,
): Promise<void> {
  await session.steer(message);
}

/**
 * Get the subagent's conversation messages as formatted text.
 */
export function getAgentConversation(session: AgentSession): string {
  const parts: string[] = [];

  for (const msg of session.messages) {
    if (msg.role === "user") {
      const text = typeof msg.content === "string"
        ? msg.content
        : extractText(msg.content);
      if (text.trim()) parts.push(`[User]: ${text.trim()}`);
    } else if (msg.role === "assistant") {
      const textParts: string[] = [];
      const toolCalls: string[] = [];
      for (const c of msg.content) {
        if (c.type === "text" && c.text) textParts.push(c.text);
        else if (c.type === "toolCall") toolCalls.push(`  Tool: ${(c as any).name ?? (c as any).toolName ?? "unknown"}`);
      }
      if (textParts.length > 0) parts.push(`[Assistant]: ${textParts.join("\n")}`);
      if (toolCalls.length > 0) parts.push(`[Tool Calls]:\n${toolCalls.join("\n")}`);
    } else if (msg.role === "toolResult") {
      const text = extractText(msg.content);
      const truncated = text.length > 200 ? text.slice(0, 200) + "..." : text;
      parts.push(`[Tool Result (${msg.toolName})]: ${truncated}`);
    }
  }

  return parts.join("\n\n");
}
