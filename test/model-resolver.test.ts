import { afterEach, describe, expect, it } from "vitest";
import { claudeFamily, describeModel, type ModelRegistry, resolveModel, setModelAsker, substitutionNote } from "../src/model-resolver.js";

// Mock model entries matching typical pi model registry shape
const MODELS = [
  { id: "claude-opus-4-6", name: "Claude Opus 4.6", provider: "anthropic" },
  { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic" },
  { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5", provider: "anthropic" },
  { id: "gpt-4o", name: "GPT-4o", provider: "openai" },
  { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", provider: "google" },
];

function makeRegistry(models = MODELS, available?: typeof MODELS): ModelRegistry {
  return {
    find(provider: string, modelId: string) {
      return models.find(m => m.provider === provider && m.id === modelId);
    },
    getAll() {
      return models;
    },
    getAvailable: available ? () => available : undefined,
  };
}

describe("resolveModel", () => {
  describe("provider boundaries", () => {
    const local = { provider: "acp-codex", id: "default", name: "Default" };
    const paid = { provider: "other", id: "gpt-6.3-astra", name: "Astra" };

    it.each(["acp-codex", "missing"])("refuses %s instead of retrying the id elsewhere", provider => {
      const result = resolveModel(`${provider}/${paid.id}`, makeRegistry([paid, local]), { prefer: paid.provider });
      expect(result).toContain("Model not found");
      expect(result).toContain(provider === local.provider ? "acp-codex/default" : "(none)");
      expect(result).not.toContain("other/");
    });

    it("does not match a provider substring in another account", () => {
      const reg = makeRegistry([{ ...paid, provider: "other-acp-codex" }, local]);
      expect(resolveModel("acp-codex/astra", reg)).toContain("acp-codex/default");
    });

    it("keeps a named Claude login through the exact, asker and family steps", () => {
      const named = { provider: "claude-code@work", id: "opus", name: "Opus" };
      const other = { provider: "claude-code", id: "claude-opus-4-7", name: "Opus" };
      expect(resolveModel("claude-code@work/claude-opus-4-7", makeRegistry([other, named]), { family: true })).toEqual(named);
    });

    it("rejects a models:resolve reply from another login", () => {
      setModelAsker(({ id }) => ({ id, provider: "claude-code" }));
      try {
        expect(resolveModel("acp-codex/claude-sonnet-4-6", makeRegistry([local]), { family: true })).toContain("acp-codex/default");
      } finally {
        setModelAsker(undefined);
      }
    });

    it("does not borrow a family alias from another provider", () => {
      const reg = makeRegistry([local, { provider: "claude-code", id: "opus", name: "Opus" }]);
      expect(resolveModel("acp-codex/claude-opus-4-7", reg, { family: true })).toContain("acp-codex/default");
    });
  });

  describe("exact match (provider/modelId)", () => {
    it("resolves exact provider/modelId", () => {
      const result = resolveModel("anthropic/claude-opus-4-6", makeRegistry());
      expect(result).toEqual(MODELS[0]);
    });

    it("resolves another exact provider/modelId", () => {
      const result = resolveModel("openai/gpt-4o", makeRegistry());
      expect(result).toEqual(MODELS[3]);
    });

    it("falls through to fuzzy when exact provider/modelId not found", () => {
      // "anthropic/haiku" is not an exact match, but fuzzy should find it
      const result = resolveModel("anthropic/haiku", makeRegistry());
      expect(result).toEqual(MODELS[2]); // haiku
    });
  });

  describe("fuzzy match — exact id", () => {
    it("matches exact model id without provider", () => {
      const result = resolveModel("claude-opus-4-6", makeRegistry());
      expect(result).toEqual(MODELS[0]);
    });

    it("is case-insensitive", () => {
      const result = resolveModel("Claude-Opus-4-6", makeRegistry());
      expect(result).toEqual(MODELS[0]);
    });

    it("matches exact id for non-anthropic models", () => {
      const result = resolveModel("gpt-4o", makeRegistry());
      expect(result).toEqual(MODELS[3]);
    });
  });

  describe("fuzzy match — substring", () => {
    it("matches 'haiku' to claude-haiku model", () => {
      const result = resolveModel("haiku", makeRegistry());
      expect(result).toEqual(MODELS[2]);
    });

    it("matches 'sonnet' to claude-sonnet model", () => {
      const result = resolveModel("sonnet", makeRegistry());
      expect(result).toEqual(MODELS[1]);
    });

    it("matches 'opus' to claude-opus model", () => {
      const result = resolveModel("opus", makeRegistry());
      expect(result).toEqual(MODELS[0]);
    });

    it("matches 'gemini' to gemini model", () => {
      const result = resolveModel("gemini", makeRegistry());
      expect(result).toEqual(MODELS[4]);
    });

    it("is case-insensitive for substring", () => {
      const result = resolveModel("HAIKU", makeRegistry());
      expect(result).toEqual(MODELS[2]);
    });
  });

  describe("fuzzy match — separator equivalence (dash vs dot)", () => {
    // id uses dashes and the name carries no version number — the case that
    // failed before separators were normalized (the "4.5" token couldn't be
    // found anywhere, so the dotted query matched nothing).
    const HAIKU = { id: "claude-haiku-4-5", name: "Claude Haiku", provider: "anthropic" };
    const dashReg = makeRegistry([HAIKU]);

    it("matches a dotted query to a dashed id", () => {
      expect(resolveModel("claude-haiku-4.5", dashReg)).toEqual(HAIKU);
    });

    it("matches a dotted provider/id query to a dashed id", () => {
      expect(resolveModel("anthropic/claude-haiku-4.5", dashReg)).toEqual(HAIKU);
    });

    it("matches a dashed query to a dotted id", () => {
      expect(resolveModel("gemini-2-5-pro", makeRegistry())).toEqual(MODELS[4]);
    });
  });

  describe("fuzzy match — trailing date-stamp is optional", () => {
    // A date-pinned config (e.g. an agent's frontmatter, or a shipped default)
    // should still resolve when the registry lists the model without the stamp.
    const HAIKU_DASH = { id: "claude-haiku-4-5", name: "Claude Haiku", provider: "anthropic" };
    const HAIKU_DOT = { id: "claude-haiku-4.5", name: "Claude Haiku", provider: "anthropic" };

    it("matches a dated provider/id config to an undated registry id", () => {
      expect(resolveModel("anthropic/claude-haiku-4-5-20251001", makeRegistry([HAIKU_DASH]))).toEqual(HAIKU_DASH);
    });

    it("matches a dated config to an undated *dotted* registry id (date + separator)", () => {
      expect(resolveModel("anthropic/claude-haiku-4-5-20251001", makeRegistry([HAIKU_DOT]))).toEqual(HAIKU_DOT);
    });

    it("still prefers an exact dated id when the registry has it", () => {
      const dated = { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5", provider: "anthropic" };
      expect(resolveModel("anthropic/claude-haiku-4-5-20251001", makeRegistry([dated]))).toEqual(dated);
    });
  });

  describe("provider fallback (prefer named provider, else any)", () => {
    const gatewayHaiku = { id: "claude-haiku-4-5", name: "Claude Haiku", provider: "openrouter" };
    const anthropicHaiku = { id: "claude-haiku-4-5", name: "Claude Haiku", provider: "anthropic" };

    it("falls back to another provider when the named one lacks the model", () => {
      expect(resolveModel("anthropic/claude-haiku-4-5", makeRegistry([gatewayHaiku]))).toEqual(gatewayHaiku);
    });

    it("prefers the named provider when it has the model", () => {
      expect(resolveModel("anthropic/claude-haiku-4-5", makeRegistry([gatewayHaiku, anthropicHaiku]))).toEqual(anthropicHaiku);
    });

    it("still errors when no provider has the model", () => {
      expect(typeof resolveModel("anthropic/nonexistent-xyz", makeRegistry([gatewayHaiku]))).toBe("string");
    });
  });

  describe("fuzzy match — name contains", () => {
    it("matches 'Opus 4.6' via model name", () => {
      const result = resolveModel("Opus 4.6", makeRegistry());
      expect(result).toEqual(MODELS[0]);
    });

    it("matches 'Haiku 4.5' via model name", () => {
      const result = resolveModel("Haiku 4.5", makeRegistry());
      expect(result).toEqual(MODELS[2]);
    });
  });

  describe("fuzzy match — multi-part", () => {
    it("matches 'anthropic opus' across provider and id", () => {
      const result = resolveModel("anthropic opus", makeRegistry());
      expect(result).toEqual(MODELS[0]);
    });

    it("matches 'google pro' across provider and id", () => {
      const result = resolveModel("google pro", makeRegistry());
      expect(result).toEqual(MODELS[4]);
    });
  });

  describe("fuzzy match — prefers tighter matches", () => {
    it("prefers exact id over substring", () => {
      const result = resolveModel("gpt-4o", makeRegistry());
      expect(result).toEqual(MODELS[3]);
    });

    it("substring match prefers shorter model id (tighter fit)", () => {
      // Both opus and sonnet contain their query as substring, but "opus" is a tighter match
      // for "opus" than "sonnet" is for "sonnet" — each should resolve to itself
      expect(resolveModel("opus", makeRegistry())).toEqual(MODELS[0]);
      expect(resolveModel("sonnet", makeRegistry())).toEqual(MODELS[1]);
    });
  });

  describe("no match", () => {
    it("returns error string for unknown model", () => {
      const result = resolveModel("nonexistent-model", makeRegistry());
      expect(typeof result).toBe("string");
      expect(result).toContain('Model not found: "nonexistent-model"');
      expect(result).toContain("Available models:");
    });

    it("error lists available models", () => {
      const result = resolveModel("xyz", makeRegistry());
      expect(result).toContain("anthropic/claude-opus-4-6");
      expect(result).toContain("openai/gpt-4o");
    });

    it("empty string matches a model (multi-part vacuous truth)", () => {
      // Empty string splits to empty parts; every() on empty array is true
      // This is fine — callers guard against empty input
      const result = resolveModel("", makeRegistry());
      expect(typeof result).toBe("object");
    });
  });

  describe("getAvailable filtering", () => {
    it("uses getAvailable when present (filters to configured models)", () => {
      const available = [MODELS[0], MODELS[2]]; // only opus and haiku
      const result = resolveModel("sonnet", makeRegistry(MODELS, available));
      // sonnet is in getAll but not in getAvailable — should not fuzzy match
      expect(typeof result).toBe("string");
      expect(result).toContain("Model not found");
    });

    it("exact match fails when model is not in getAvailable (no auth)", () => {
      const available = [MODELS[0]]; // only opus available
      const result = resolveModel("anthropic/claude-sonnet-4-6", makeRegistry(MODELS, available));
      expect(typeof result).toBe("string");
      expect(result).toContain("Model not found");
    });

    it("fuzzy matches against available models only", () => {
      const available = [MODELS[2]]; // only haiku available
      const result = resolveModel("haiku", makeRegistry(MODELS, available));
      expect(result).toEqual(MODELS[2]);
    });
  });

  describe("ambiguous matches", () => {
    const SIMILAR_MODELS = [
      { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic" },
      { id: "claude-sonnet-4-5-20241022", name: "Claude Sonnet 4.5", provider: "anthropic" },
      { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5", provider: "anthropic" },
    ];

    it("'sonnet' prefers tighter id match (shorter id)", () => {
      const result = resolveModel("sonnet", makeRegistry(SIMILAR_MODELS));
      // "sonnet" is a larger fraction of "claude-sonnet-4-6" than "claude-sonnet-4-5-20241022"
      expect(result).toEqual(SIMILAR_MODELS[0]);
    });

    it("'sonnet 4.5' resolves to the 4.5 model via name", () => {
      const result = resolveModel("sonnet 4.5", makeRegistry(SIMILAR_MODELS));
      expect(result).toEqual(SIMILAR_MODELS[1]);
    });

    it("'4-6' picks the 4.6 model", () => {
      const result = resolveModel("4-6", makeRegistry(SIMILAR_MODELS));
      expect(result).toEqual(SIMILAR_MODELS[0]);
    });
  });

  describe("empty registry", () => {
    it("returns error with empty available list", () => {
      const result = resolveModel("haiku", makeRegistry([]));
      expect(typeof result).toBe("string");
      expect(result).toContain("Model not found");
    });
  });
});

// A machine signed in to Claude only through Claude Code (the claude-code
// provider, which holds no key and so is always available): an agent type
// pinned to an Anthropic API id still runs on Claude, through that login, and
// the result says so (thenewcomputer/fluide-plugins#1043).
describe("a Claude model with no sign-in of its own, on a Claude Code login", () => {
  const ANTHROPIC = [
    { id: "claude-opus-4-7", name: "Claude Opus 4.7", provider: "anthropic" },
    { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", provider: "anthropic" },
    { id: "claude-opus-4-7", name: "Claude Opus 4.7", provider: "anthropic-vertex" },
  ];
  // Claude Code's aliases, before its own model list was fetched
  const ALIASES = [
    { id: "default", name: "Claude Code default", provider: "claude-code" },
    { id: "opus", name: "Opus", provider: "claude-code" },
    { id: "sonnet", name: "Sonnet", provider: "claude-code" },
    { id: "haiku", name: "Haiku", provider: "claude-code" },
  ];
  const GPT = [{ id: "gpt-5.4", name: "GPT-5.4", provider: "azure-openai-responses" }];
  const registry = (cc: typeof ALIASES) => makeRegistry([...ANTHROPIC, ...cc, ...GPT], [...cc, ...GPT]);

  it("an Anthropic API id runs on the same family through Claude Code, and says so", () => {
    for (const [input, id] of [["anthropic-vertex/claude-opus-4-7", "opus"], ["claude-opus-4-7", "opus"], ["anthropic/claude-haiku-4-5", "haiku"], ["claude-sonnet-4-6", "sonnet"]]) {
      const m = resolveModel(input, registry(ALIASES), { family: true });
      expect(m, input).toMatchObject({ provider: "claude-code", id });
      // only where the caller asks (it says so with substitutionNote): a caller's own model choice still errors
      expect(typeof resolveModel(input, registry(ALIASES)), input).toBe("string");
      expect(substitutionNote(input, m)).toBe(`Note: no model "${input}" is available here, so this ran on claude-code/${id}, the same Claude family (${claudeFamily(input)}).\n\n`);
    }
  });

  it("with Claude Code's own list, the same model by id, without guessing sign-in status", () => {
    const LIST = [
      { id: "opus", name: "Opus 5.5", provider: "claude-code" },
      { id: "claude-opus-4-7", name: "Opus 4.7", provider: "claude-code" },
      { id: "claude-haiku-4-5-20251001", name: "Haiku 4.5", provider: "claude-code" },
    ];
    const m = resolveModel("anthropic/claude-haiku-4-5", registry(LIST));
    expect(m).toMatchObject({ provider: "claude-code", id: "claude-haiku-4-5-20251001" });
    expect(substitutionNote("anthropic/claude-haiku-4-5", m)).toBe('Note: "anthropic" did not list this model, so this ran on claude-code/claude-haiku-4-5-20251001.\n\n');
    expect(resolveModel("claude-opus-4-7", registry(LIST))).toMatchObject({ provider: "claude-code", id: "claude-opus-4-7" });
  });

  it("a model picked as asked carries no note, and a name that is not Claude's gets no family stand-in", () => {
    expect(substitutionNote("sonnet", { provider: "claude-code", id: "sonnet" })).toBeUndefined();
    expect(substitutionNote("anthropic/claude-opus-4-7", { provider: "anthropic", id: "claude-opus-4-7" })).toBeUndefined();
    expect(substitutionNote(undefined, { provider: "claude-code", id: "opus" })).toBeUndefined();
    expect(typeof resolveModel("gemini-2.5-pro", registry(ALIASES), { family: true })).toBe("string");
    // a dated snapshot is the same model; another minor version is not
    expect(substitutionNote("claude-haiku-4-5", { provider: "claude-code", id: "claude-haiku-4-5-20251001" })).toBeUndefined();
    expect(substitutionNote("claude-opus-4", { provider: "claude-code", id: "claude-opus-4-7" })).toMatch(/^Note: no model "claude-opus-4"/);
    expect(claudeFamily("gpt-5.4")).toBeUndefined();
    expect([claudeFamily("claude-3-5-haiku-20241022"), claudeFamily("claude-fable-5-2"), claudeFamily("anthropic/claude-sonnet-4-6")]).toEqual(["haiku", "fable", "sonnet"]);
  });

  it("with no Claude available at all, the family fallback finds nothing either", () => {
    const r = resolveModel("anthropic/claude-opus-4-7", makeRegistry([...ANTHROPIC, ...GPT], GPT), { family: true });
    expect(typeof r).toBe("string");
  });

  describe("any Claude model by its id, through a provider that takes any (Claude Code)", () => {
    afterEach(() => setModelAsker(undefined));
    const LIST = [
      { id: "opus", name: "Opus 5.5", provider: "claude-code" },
      { id: "claude-opus-4-6[1m]", name: "Opus 4.6 (1M context)", provider: "claude-code" },
      { id: "claude-haiku-4-5-20251001", name: "Haiku 4.5", provider: "claude-code" },
    ];

    const gateway = { id: "claude-opus-4-1", name: "Opus 4.1", provider: "openrouter" };

    it("takes an exact OpenRouter id before a fuzzy Claude Code neighbour", () => {
      expect(resolveModel("anthropic/claude-opus-4-1", registry([...LIST, gateway]))).toEqual(gateway);
    });

    it("takes a listed portable version before asking another provider", () => {
      setModelAsker(() => { throw new Error("asked despite a listed exact id"); });
      expect(resolveModel("anthropic/claude-opus-4-1", registry([...LIST, gateway]), { family: true, prefer: "claude-code" })).toEqual(gateway);
    });

    it("breaks an exact portable tie in favour of the caller's provider", () => {
      const local = { ...gateway, provider: "claude-code" };
      const reg = registry([local, gateway]);
      expect(resolveModel("anthropic/claude-opus-4-1", reg, { family: true, prefer: "openrouter" })).toEqual(gateway);
      expect(resolveModel("anthropic/claude-opus-4-1", reg, { family: true, prefer: "claude-code" })).toEqual(local);
    });

    it("asks the providers and runs exactly that id, before any neighbouring version", () => {
      const asked: any[] = [];
      setModelAsker((q) => { asked.push(q); return { provider: "claude-code", id: q.id, name: q.id }; });
      // without the asker the fuzzy step picks a neighbour: claude-opus-4-1 → claude-opus-4-6[1m]
      expect(resolveModel("anthropic/claude-opus-4-1", registry(LIST), { family: true, prefer: "azure-openai-responses" })).toMatchObject({ provider: "claude-code", id: "claude-opus-4-1" });
      expect(asked).toEqual([{ id: "claude-opus-4-1", provider: "anthropic", prefer: "azure-openai-responses" }]);
      expect(resolveModel("claude-3-5-haiku-20241022", registry(LIST), { family: true })).toMatchObject({ id: "claude-3-5-haiku-20241022" });
    });

    it("an id a provider lists (a dated snapshot of it too) is taken without asking", () => {
      setModelAsker(() => { throw new Error("asked"); });
      expect(resolveModel("anthropic/claude-haiku-4-5", registry(LIST), { family: true })).toMatchObject({ provider: "claude-code", id: "claude-haiku-4-5-20251001" });
    });

    it("no answer (no Claude Code login): the steps before this change", () => {
      setModelAsker(() => undefined);
      expect(resolveModel("anthropic/claude-opus-4-1", registry(LIST), { family: true })).toMatchObject({ provider: "claude-code", id: "claude-opus-4-6[1m]" });
    });

    it("only where the caller lets a Claude pin stand in (family), and only for an id with a version", () => {
      setModelAsker(() => { throw new Error("asked"); });
      expect(resolveModel("anthropic/claude-opus-4-1", registry(LIST))).toMatchObject({ id: "claude-opus-4-6[1m]" });
      expect(resolveModel("opus", registry(LIST), { family: true })).toMatchObject({ id: "opus" });
    });
  });

  it("a tie goes to the parent's provider, so a subagent stays on the session's login", () => {
    const SUB = ALIASES.map(m => ({ ...m, provider: "claude-code@subscription" }));
    const reg = makeRegistry([...ANTHROPIC, ...ALIASES, ...SUB], [...ALIASES, ...SUB]);
    expect(resolveModel("claude-opus-4-7", reg, { family: true })).toMatchObject({ provider: "claude-code", id: "opus" });
    expect(resolveModel("claude-opus-4-7", reg, { prefer: "claude-code@subscription", family: true })).toMatchObject({ provider: "claude-code@subscription", id: "opus" });
    expect(resolveModel("sonnet", reg, { prefer: "claude-code@subscription" })).toMatchObject({ provider: "claude-code@subscription", id: "sonnet" });
    // a provider the input names still wins over the preferred one
    expect(resolveModel("claude-code/haiku", reg, { prefer: "claude-code@subscription" })).toMatchObject({ provider: "claude-code", id: "haiku" });
  });
});

describe("describeModel", () => {
  it("gives a short label and a canonical id", () => {
    expect(describeModel({ provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }))
      .toEqual({ modelName: "sonnet 4.6", modelId: "anthropic/claude-sonnet-4-6" });
  });

  it("falls back to the id when the model has no display name", () => {
    expect(describeModel({ provider: "openai-codex", id: "gpt-5.6-sol" }))
      .toEqual({ modelName: "gpt-5.6-sol", modelId: "openai-codex/gpt-5.6-sol" });
  });
});
