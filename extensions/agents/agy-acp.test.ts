import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agyBinding, agyPermission, agySandbox, sameAgyConfig } from "./agy-acp";

let dir: string;
let workspace: string;
const once = { kind: "allow_once", optionId: "allow-this" };
const always = { kind: "allow_always", optionId: "allow-everything" };
const denied = { outcome: { outcome: "cancelled" } };
const approved = { outcome: { outcome: "selected", optionId: "allow-this" } };
const request = (path: string, kind = "edit", options = [always, once]) => ({
  sessionId: "current", toolCall: { kind, locations: [{ path }] }, options,
});

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "teams-agy-policy-")));
  workspace = join(dir, "workspace");
  mkdirSync(workspace);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("native Antigravity admission and permission", () => {
  it("accepts an exact model and effort but no fallback, default or extra flags", () => {
    expect(agyBinding(["--model", "gemini-4-neon", "--effort", "xhigh"])).toEqual({ model: "gemini-4-neon", effort: "xhigh" });
    for (const args of [["--model", "default", "--effort", "high"], ["--model", "gemini-4-neon", "--effort", "high", "--dangerously-skip-permissions"], ["--model", "--auto", "--effort", "xhigh"], ["--model", "gemini-4-neon", "--effort", "maximum"]]) {
      expect(() => agyBinding(args)).toThrow(/explicit model and effort/);
    }
  });

  it("does not accept missing, duplicated or changed native config options", () => {
    const configOptions = [{ id: "model", currentValue: "gemini-4-neon" }, { id: "thought_level", currentValue: "xhigh" }, { id: "mode", currentValue: "default" }];
    const wanted = { model: "gemini-4-neon", thought_level: "xhigh", mode: "default" };
    expect(sameAgyConfig({ configOptions }, wanted)).toBe(true);
    expect(sameAgyConfig({ configOptions: configOptions.slice(0, 2) }, wanted)).toBe(false);
    expect(sameAgyConfig({ configOptions: [...configOptions, configOptions[1]] }, wanted)).toBe(false);
    expect(sameAgyConfig({ configOptions }, { ...wanted, mode: "auto" })).toBe(false);
  });

  it("never prompts for read slots, shell, unknown sessions, protected or outside and aliased files", async () => {
    const file = join(workspace, "fixture.txt");
    const outside = join(dir, "outside.txt");
    writeFileSync(outside, "fixture\n");
    const escaped = join(workspace, "escape.txt");
    symlinkSync(outside, escaped);
    const confirm = vi.fn(async () => true);
    const signal = new AbortController().signal;
    const answer = (input: unknown, role: "read" | "write" = "write") => agyPermission(input, "current", role, workspace, confirm, signal);
    for (const [input, role] of [[request(file), "read"], [request(file, "execute"), "write"], [{ ...request(file), sessionId: "old" }, "write"], [request(outside), "write"], [request(escaped), "write"], [request(join(workspace, ".git", "config")), "write"], [request(file, "edit", [always]), "write"]] as const) {
      expect(await answer(input, role)).toEqual(denied);
    }
    expect(confirm).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== "darwin")("enforces the read/write workspace fence and refuses a shell in the actual OS sandbox", () => {
    const scratch = join(dir, "scratch");
    const home = join(dir, "home");
    const file = join(workspace, "in-workspace.txt");
    const outside = join(dir, "outside.txt");
    const git = join(workspace, ".git");
    for (const folder of [scratch, home, git]) mkdirSync(folder);
    const touch = realpathSync("/usr/bin/touch");
    const run = (role: "read" | "write", command: string, ...args: string[]) =>
      spawnSync("/usr/bin/sandbox-exec", ["-p", agySandbox(workspace, scratch, touch, home, role), command, ...args], { cwd: workspace });
    expect(run("read", touch, file).status).not.toBe(0);
    expect(existsSync(file)).toBe(false);
    expect(run("write", touch, file).status).toBe(0);
    expect(existsSync(file)).toBe(true);
    expect(run("write", touch, outside).status).not.toBe(0);
    expect(run("write", touch, join(git, "config")).status).not.toBe(0);
    expect(run("write", "/bin/sh", "-c", "exit 0").status).not.toBe(0);
  });

  it("allows only the native allow-once option after a positive answer and never after cancellation", async () => {
    const controller = new AbortController();
    const input = request(join(workspace, "fixture.txt"));
    const answer = (confirm: () => Promise<boolean>) => agyPermission(input, "current", "write", workspace, confirm, controller.signal);
    expect(await answer(async () => true)).toEqual(approved);
    expect(await answer(async () => false)).toEqual(denied);
    expect(await answer(async () => { controller.abort(); return true; })).toEqual(denied);
  });
});
