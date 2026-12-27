/**
 * Model resolution: exact match ("provider/modelId") with fuzzy fallback.
 */

export interface ModelEntry {
  id: string;
  name: string;
  provider: string;
}

export interface ModelRegistry {
  find(provider: string, modelId: string): any;
  getAll(): any[];
  getAvailable?(): any[];
}

/**
 * Both display forms of a model. The short one goes on tight rows (the widget,
 * the Agent tool result), the canonical one where there is room to disambiguate
 * two providers serving a similarly-named model (the conversation viewer).
 *
 * One function, because `index.ts` labels the model it resolved before the run
 * and `agent-manager.ts` relabels it from the live session afterwards — the two
 * must agree or the label would visibly change the moment the session starts.
 */
export function describeModel(
  model: { provider: string; id: string; name?: string },
): { modelName: string; modelId: string } {
  return {
    modelName: (model.name ?? model.id).replace(/^Claude\s+/i, "").toLowerCase(),
    modelId: `${model.provider}/${model.id}`,
  };
}

/**
 * Resolve a model string to a Model instance.
 * A named provider scopes every match, including aliases and provider replies.
 * Returns the Model on success, or an error message string on failure.
 */
export interface ResolveOptions {
  /** A provider to take on a tie: the parent session's, so a subagent of a
   *  session on one login (e.g. `claude-code@subscription`) stays on it when
   *  another provider serves the same model id. */
  prefer?: string;
  /** The Claude steps: a Claude model by its full id is that model, asked of
   *  the providers when none lists it (modelAsker), else the same family's model
   *  ("claude-opus-4-1" → claude-code/opus). For an agent file's pin, which
   *  otherwise falls back to the parent's model (only the Agent tool's result
   *  says what ran), and for a caller's model in the Agent tool. */
  family?: boolean;
}

/**
 * Asks the providers of this Pi for a Claude model by an id their lists may not
 * carry: Claude Code takes any Claude model id, so pi-claude-code answers with
 * that exact id on its provider (`models:resolve` on Pi's event bus). Set by the
 * extension at load; unset, nothing is asked.
 */
export type ModelAsker = (q: { id: string; provider?: string; prefer?: string }) => any | undefined;
let modelAsker: ModelAsker | undefined;
export function setModelAsker(ask: ModelAsker | undefined): void {
  modelAsker = ask;
}

/** The Claude family a model name belongs to ("claude-opus-4-7" → "opus",
 *  "claude-3-5-haiku-20241022" → "haiku"), or undefined for a name that is not
 *  a Claude model's. */
export function claudeFamily(input: string): string | undefined {
  const bare = input.slice(input.indexOf("/") + 1).toLowerCase();
  return /claude[-_.\s\w]*?(opus|sonnet|haiku|fable)(?![a-z])/.exec(bare)?.[1];
}

/**
 * Why `model` was taken for `input` when it is not what the input names: a
 * different provider supplied the requested id (`anthropic/claude-haiku-4-5`
 * running on `claude-code/claude-haiku-4-5-20251001`), or no available model
 * has that id and another of the same Claude family stands in. Undefined when
 * the input picked the model itself. One line, for the start of a tool result.
 */
export function substitutionNote(
  input: string | undefined,
  model: { provider: string; id: string } | undefined,
): string | undefined {
  if (!input || !model) return undefined;
  const slash = input.indexOf("/");
  const asked = (slash === -1 ? input : input.slice(slash + 1)).toLowerCase().replace(/\./g, "-");
  const id = model.id.toLowerCase().replace(/\./g, "-");
  const namedOther = slash !== -1 && input.slice(0, slash).toLowerCase() !== model.provider.toLowerCase();
  // the same model: the same id, or one with a trailing date stamp the other lacks
  const dated = (a: string, b: string) => a.startsWith(`${b}-`) && /^-\d{8}$/.test(a.slice(b.length));
  const sameModel = id === asked || dated(id, asked) || dated(asked, id);
  const family = claudeFamily(input);
  if (!sameModel && family) {
    return `Note: no model "${input}" is available here, so this ran on ${model.provider}/${model.id}, the same Claude family (${family}).\n\n`;
  }
  if (namedOther) {
    return `Note: "${input.slice(0, slash)}" did not list this model, so this ran on ${model.provider}/${model.id}.\n\n`;
  }
  return undefined;
}

export function resolveModel(
  input: string,
  registry: ModelRegistry,
  options: ResolveOptions = {},
): any | string {
  const available = (registry.getAvailable?.() ?? registry.getAll()) as ModelEntry[];
  const slash = input.indexOf("/");
  const named = slash === -1 ? undefined : input.slice(0, slash);
  const bare = input.slice(slash + 1);
  const own = named === undefined ? available : available.filter(m => m.provider.toLowerCase() === named.toLowerCase());
  const exact = named !== undefined && own.find(m => m.id === bare);
  if (exact) {
    const found = registry.find(exact.provider, exact.id);
    if (found) return found;
  }

  // An Anthropic API pin with no available login is portable to Claude Code.
  // Never treat a specific Claude Code login (or a misspelt provider) as portable.
  const family = claudeFamily(input);
  const portable = !own.length && family && /^(anthropic|anthropic-vertex)$/i.test(named ?? "");
  const claudeCode = (provider: string) => /^claude-code(?:@.+)?$/i.test(provider);
  const candidates = portable ? available.filter(m => claudeCode(m.provider)) : own;
  const query = normalize(bare);

  // Prefer the requested version (including a dated snapshot) to a fuzzy neighbour.
  if (options.family && family && /\d/.test(bare)) {
    const same = candidates.filter(m => {
      const id = normalize(m.id);
      return id === query || (id.startsWith(query) && /^-\d{8}$/.test(id.slice(query.length)));
    });
    const pick = same.find(m => m.provider === options.prefer) ?? same[0];
    const found = pick && registry.find(pick.provider, pick.id);
    if (found) return found;
    const answer = modelAsker?.({ id: bare, provider: named, prefer: options.prefer });
    if (answer && (named === undefined || answer.provider === named || (portable && claudeCode(answer.provider)))) return answer;
  }

  const match = fuzzy(query, candidates, options.prefer, named === undefined);
  if (match) {
    const found = registry.find(match.provider, match.id);
    if (found) return found;
  }
  // The fork also supports an exact Anthropic id listed by OpenRouter.
  if (portable) {
    const gateway = available.find(m => m.provider === "openrouter" && m.id === bare);
    const found = gateway && registry.find(gateway.provider, gateway.id);
    if (found) return found;
  }
  if (options.family && family) {
    const alias = fuzzy(family, candidates, options.prefer, false);
    const found = alias && registry.find(alias.provider, alias.id);
    if (found) return found;
  }

  const modelList = own.map(m => `  ${m.provider}/${m.id}`).sort().join("\n");
  return `Model not found: "${input}".\n\nAvailable models${named === undefined ? "" : ` on ${named}`}:\n${modelList || "  (none)"}`;
}

const normalize = (s: string) => s.toLowerCase().replace(/\./g, "-");

function fuzzy(query: string, all: ModelEntry[], prefer: string | undefined, includeProvider: boolean) {
  if (!query && !includeProvider) return undefined;
  // Score each model: prefer exact id match > id contains > name contains > provider+id contains
  let bestMatch: ModelEntry | undefined;
  let bestScore = 0;

  for (const m of all) {
    const id = normalize(m.id);
    const name = normalize(m.name);
    const full = includeProvider ? normalize(`${m.provider}/${m.id}`) : id;

    let score = 0;
    if (id === query || full === query) {
      score = 100; // exact
    } else if (id.includes(query) || full.includes(query)) {
      score = 60 + (query.length / id.length) * 30; // substring, prefer tighter matches
    } else if (name.includes(query)) {
      score = 40 + (query.length / name.length) * 20;
    } else if (
      // A trailing date-stamp token (e.g. "20251001") is optional, so a
      // date-pinned config like "claude-haiku-4-5-20251001" still matches an
      // undated registry id like "claude-haiku-4-5".
      query
        .split(/[\s\-/]+/)
        .every(part => /^\d{8}$/.test(part) || id.includes(part) || name.includes(part) || (includeProvider && m.provider.toLowerCase().includes(part)))
    ) {
      score = 20; // all parts present somewhere
    }

    // A tie goes to the preferred provider (the parent session's).
    const preferred = prefer && m.provider === prefer && bestMatch?.provider !== prefer;
    if (score > bestScore || (score > 0 && score === bestScore && preferred)) {
      bestScore = score;
      bestMatch = m;
    }
  }

  return bestMatch;
}
