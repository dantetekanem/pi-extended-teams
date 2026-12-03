import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FAVORITE_MODEL_SLOTS, globalSettingsPath } from "../../src/utils/settings.js";
import { SESSION_MODEL_POLICY_ENTRY_TYPE } from "../team/session-model-policy.js";
import { registerSessionModelPolicyTool, registerSessionModelsCommand } from "./session-model-policy-tool.js";

let homeDir: string;

const allowed = [
  { model: "provider/one", thinking: "high" },
  { model: "provider/two", thinking: "xhigh" },
] as const;

function mapping(pair: { model: string; thinking: string } = allowed[0]) {
  return Object.fromEntries(FAVORITE_MODEL_SLOTS.map(slot => [slot, { ...pair }]));
}

function setup(options: { confirm?: boolean; available?: any[]; mode?: string; entries?: any[] } = {}) {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const entries = options.entries ?? [];
  const pi = {
    registerTool: vi.fn((tool: any) => tools.set(tool.name, tool)),
    registerCommand: vi.fn((name: string, command: any) => commands.set(name, command)),
    appendEntry: vi.fn((customType: string, data: any) => entries.push({ type: "custom", customType, data })),
  };
  registerSessionModelPolicyTool(pi);
  registerSessionModelsCommand(pi);
  const ctx = {
    mode: options.mode ?? "tui",
    model: { provider: "lead", id: "model" },
    thinkingLevel: "medium",
    sessionManager: { getEntries: vi.fn(() => entries) },
    modelRegistry: { getAvailable: vi.fn(async () => options.available ?? [
      { provider: "provider", id: "one", reasoning: true },
      { provider: "provider", id: "two", reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } },
    ]) },
    ui: { confirm: vi.fn(async () => options.confirm ?? true), notify: vi.fn() },
  };
  return { pi, tools, commands, ctx, entries };
}

beforeEach(() => {
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pet-session-model-policy-"));
  vi.spyOn(os, "homedir").mockReturnValue(homeDir);
  fs.mkdirSync(path.dirname(globalSettingsPath(homeDir)), { recursive: true });
  fs.writeFileSync(globalSettingsPath(homeDir), JSON.stringify({ allowedModelChoices: allowed }, null, 2));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(homeDir, { recursive: true, force: true });
});

describe("set_session_agent_models", () => {
  it("registers a strict complete-mapping schema and rejects partial mappings", async () => {
    const { tools, ctx, pi } = setup();
    const tool = tools.get("set_session_agent_models");
    expect(tool.parameters.properties.mapping.additionalProperties).toBe(false);
    expect(Object.keys(tool.parameters.properties.mapping.properties)).toEqual(FAVORITE_MODEL_SLOTS);
    const partial = mapping();
    delete (partial as any)["write-critical"];
    await expect(tool.execute("set", { mapping: partial }, undefined, undefined, ctx)).rejects.toThrow("all eight canonical tiers");
    expect(pi.appendEntry).not.toHaveBeenCalled();
  });

  it("rejects pairs outside the global approval allowlist", async () => {
    const { tools, ctx, pi } = setup();
    await expect(tools.get("set_session_agent_models").execute("set", { mapping: mapping({ model: "provider/no", thinking: "high" }) }, undefined, undefined, ctx))
      .rejects.toThrow("only allowed");
    expect(pi.appendEntry).not.toHaveBeenCalled();
  });

  it("fails closed for an unavailable approved model", async () => {
    const { tools, ctx, pi } = setup({ available: [] });
    await expect(tools.get("set_session_agent_models").execute("set", { mapping: mapping() }, undefined, undefined, ctx))
      .rejects.toThrow('Model "provider/one" is not available');
    expect(pi.appendEntry).not.toHaveBeenCalled();
  });

  it("fails closed for an approved but unsupported thinking level", async () => {
    const { tools, ctx, pi } = setup({ available: [{ provider: "provider", id: "two", reasoning: true }] });
    await expect(tools.get("set_session_agent_models").execute("set", { mapping: mapping(allowed[1]) }, undefined, undefined, ctx))
      .rejects.toThrow('Thinking level "xhigh" is not available for provider/two');
    expect(pi.appendEntry).not.toHaveBeenCalled();
  });

  it("does not append when confirmation is cancelled", async () => {
    const { tools, ctx, pi } = setup({ confirm: false });
    const result = await tools.get("set_session_agent_models").execute("set", { mapping: mapping() }, undefined, undefined, ctx);
    expect(ctx.ui.confirm).toHaveBeenCalledWith("Apply session agent model policy?", expect.stringContaining("write-critical:"));
    expect(result.details.applied).toBe(false);
    expect(pi.appendEntry).not.toHaveBeenCalled();
  });

  it("shows every tier then appends the versioned set event after confirmation", async () => {
    const { tools, ctx, pi, entries } = setup();
    const selected = mapping(allowed[1]);
    const result = await tools.get("set_session_agent_models").execute("set", { mapping: selected }, undefined, undefined, ctx);
    const confirmation = (ctx.ui.confirm as any).mock.calls[0][1];
    for (const slot of FAVORITE_MODEL_SLOTS) expect(confirmation).toContain(`${slot}:`);
    expect(result.details).toMatchObject({ applied: true, mapping: selected, event: { version: 1, action: "set" } });
    expect(pi.appendEntry).toHaveBeenCalledWith(SESSION_MODEL_POLICY_ENTRY_TYPE, expect.objectContaining({ version: 1, action: "set", mapping: selected }));
    expect(entries).toHaveLength(1);
  });

  it("shows a harness-bound favorite as the tier baseline it replaces", async () => {
    fs.writeFileSync(globalSettingsPath(homeDir), JSON.stringify({ allowedModelChoices: allowed, favoriteModels: { "write-critical": { harness: "claude-review" } } }, null, 2));
    const { tools, ctx } = setup({ confirm: false });
    await tools.get("set_session_agent_models").execute("set", { mapping: mapping() }, undefined, undefined, ctx);
    expect((ctx.ui.confirm as any).mock.calls[0][1]).toContain("- write-critical: harness claude-review → provider/one · high");
  });


  it("rechecks the session lock after confirmation before appending", async () => {
    const { tools, ctx, pi, entries } = setup();
    ctx.ui.confirm.mockImplementation(async () => {
      entries.push({ type: "custom", customType: SESSION_MODEL_POLICY_ENTRY_TYPE, data: { version: 1, action: "set", mapping: mapping() } });
      return true;
    });

    await expect(tools.get("set_session_agent_models").execute("set", { mapping: mapping(allowed[1]) }, undefined, undefined, ctx))
      .rejects.toThrow("locked");
    expect(pi.appendEntry).not.toHaveBeenCalled();
  });

  it("rejects proposals when a reconstructed session policy is locked", async () => {
    const locked = [{ type: "custom", customType: SESSION_MODEL_POLICY_ENTRY_TYPE, data: { version: 1, action: "set", mapping: mapping() } }];
    const { tools, ctx, pi } = setup({ entries: locked });
    await expect(tools.get("set_session_agent_models").execute("set", { mapping: mapping() }, undefined, undefined, ctx))
      .rejects.toThrow("locked");
    expect(pi.appendEntry).not.toHaveBeenCalled();
  });
});

describe("/agents-session-models", () => {
  it("reconstructs and displays the persisted locked mapping, and shows usage for unknown arguments", async () => {
    const entries = [{ type: "custom", customType: SESSION_MODEL_POLICY_ENTRY_TYPE, data: { version: 1, action: "set", mapping: mapping(allowed[1]) } }];
    const { commands, ctx } = setup({ entries });
    await commands.get("agents-session-models").handler("", ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("locked"), "info");
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("provider/two · xhigh"), "info");
    await commands.get("agents-session-models").handler("wat", ctx);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith("Usage: /agents-session-models [clear]", "warning");
  });

  it("keeps a locked mapping when clear is cancelled", async () => {
    const entries = [{ type: "custom", customType: SESSION_MODEL_POLICY_ENTRY_TYPE, data: { version: 1, action: "set", mapping: mapping() } }];
    const { commands, ctx, pi } = setup({ entries, confirm: false });
    await commands.get("agents-session-models").handler("clear", ctx);
    expect(pi.appendEntry).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenLastCalledWith("Kept the locked session agent model policy.", "info");
  });

  it("appends a versioned clear only after confirmation and reports unlocked", async () => {
    const entries = [{ type: "custom", customType: SESSION_MODEL_POLICY_ENTRY_TYPE, data: { version: 1, action: "set", mapping: mapping() } }];
    const { commands, ctx, pi } = setup({ entries });
    await commands.get("agents-session-models").handler("clear", ctx);
    expect(pi.appendEntry).toHaveBeenCalledWith(SESSION_MODEL_POLICY_ENTRY_TYPE, { version: 1, action: "clear" });
    expect(ctx.ui.notify).toHaveBeenLastCalledWith("Cleared the session agent model policy. It is now unlocked.", "info");
  });
});
