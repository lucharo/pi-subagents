import { afterEach, describe, expect, it, vi } from "vitest";
import { inChildSessionContext, runInChildSessionContext } from "../src/child-context.js";
import subagentsExtension from "../src/index.js";
import { ctx, flush, makePi } from "./helpers/boot-extension.js";

describe("child session async context", () => {
  it("is scoped to the child async branch", async () => {
    expect(inChildSessionContext()).toBe(false);
    await runInChildSessionContext(async () => {
      expect(inChildSessionContext()).toBe(true);
      await Promise.resolve();
      expect(inChildSessionContext()).toBe(true);
    });
    expect(inChildSessionContext()).toBe(false);
  });

  it("prevents a child resource load from creating another extension manager", async () => {
    const pi = new Proxy({}, {
      get: vi.fn(() => {
        throw new Error("child extension factory must be a no-op");
      }),
    });

    await runInChildSessionContext(async () => {
      expect(() => subagentsExtension(pi as any)).not.toThrow();
    });
  });
});

describe("after the child's load ends (fluide-plugins#6139)", () => {
  afterEach(async () => {
    await flush();
    delete (globalThis as any)[Symbol.for("pi-subagents:manager")];
  });

  it("a timer armed during a child's load is not in a child's context when it fires", async () => {
    let fired: () => void = () => {};
    const later = new Promise<boolean>((resolve) => { fired = () => resolve(inChildSessionContext()); });
    await runInChildSessionContext(async () => {
      setTimeout(() => fired(), 0);
    });
    expect(await later).toBe(false);
  });

  it("a parent session loaded from such a callback (a reload) still registers Agent", async () => {
    const booted = makePi();
    let load: () => void = () => {};
    const later = new Promise<void>((resolve) => { load = () => { subagentsExtension(booted.pi); resolve(); }; });
    await runInChildSessionContext(async () => {
      setTimeout(() => load(), 0);
    });
    await later;
    expect(booted.tools.has("Agent")).toBe(true);
  });

  it("a call on a retired activation says how to get Agent back", async () => {
    const booted = makePi();
    subagentsExtension(booted.pi);
    const stale = "This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.reload().";
    const retired = ctx();
    Object.defineProperty(retired, "ui", { get: () => { throw new Error(stale); } });
    const agent = booted.pi.registerTool.mock.calls.map((c: any[]) => c[0]).find((t: any) => t.name === "Agent");
    await expect(agent.execute("tc-stale", { prompt: "hi", description: "d", subagent_type: "general-purpose" }, undefined, undefined, retired))
      .rejects.toThrow(/Reload the session again \(\/reload\) or reopen it/);
  });
});
