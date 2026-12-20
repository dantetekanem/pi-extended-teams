import { visibleWidth, wrapTextWithAnsi } from "@mariozechner/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentFollowComponent, formatAgentFollowTranscript } from "./agent-follow-view";
import { formatAnimatedProgress } from "./renderers";
import type { RunningReadAgent } from "../runtime/types";

const ANSI_SGR_SEQUENCE = /\x1b\[[0-9;]*m/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI_SGR_SEQUENCE, "");
}

function makeTheme() {
  const foregroundCodes: Record<string, number> = {
    accent: 213,
    border: 141,
    borderAccent: 141,
    customMessageLabel: 213,
    dim: 247,
    error: 210,
    muted: 247,
    success: 114,
    syntaxFunction: 117,
    syntaxString: 213,
    text: 253,
    thinkingText: 141,
    warning: 222,
  };
  return {
    fg: vi.fn((token: string, text: string) => `\x1b[38;5;${foregroundCodes[token] ?? 253}m${text}\x1b[39m`),
    bg: vi.fn((_token: string, text: string) => `\x1b[48;5;235m${text}\x1b[49m`),
    bold: vi.fn((text: string) => `\x1b[1m${text}\x1b[22m`),
  };
}

function makeAgent(overrides: Partial<RunningReadAgent> = {}): RunningReadAgent {
  return {
    runId: "run-1",
    name: "reader",
    teamName: "team",
    startedAt: Date.now() - 60_000,
    tokensUsed: 42,
    contextUsage: { tokens: 42, contextWindow: 200_000, percent: 0.021 },
    status: "thinking",
    recentEvents: [],
    lastActivityAt: Date.now(),
    role: "read",
    model: "provider/gpt-model",
    thinking: "high",
    modelSlot: "reading-default",
    latestProgress: "Verifying assumptions",
    ...overrides,
  };
}

describe("animated agent progress", () => {
  it("cycles one, two, and three dots without accumulating punctuation", () => {
    expect(formatAnimatedProgress("Checking files...", 0)).toBe("Checking files.");
    expect(formatAnimatedProgress("Checking files...", 1_000)).toBe("Checking files..");
    expect(formatAnimatedProgress("Checking files...", 2_000)).toBe("Checking files...");
    expect(formatAnimatedProgress("Checking files...", 3_000)).toBe("Checking files.");
  });
});

describe("agent follow transcript", () => {
  it("sanitizes hostile control sequences and newlines from tool names", () => {
    const lines = formatAgentFollowTranscript([
      { role: "assistant", content: [
        { type: "toolCall", name: "read\u001b[2J-safe\nnext", arguments: {} },
      ] },
      { role: "toolResult", toolName: "bash\u001b]52;c;payload\u0007-safe\r\nnext", content: "ok" },
    ]);

    expect(stripAnsi(lines[0] || "")).toContain("read-safe next");
    expect(stripAnsi(lines[1] || "")).toContain("bash-safe next");
    expect(lines.join("\n")).not.toContain("\u001b[2J");
    expect(lines.join("\n")).not.toContain("\u001b]52");
  });

  it("renders user, exposed thinking, assistant text, and paired tool activity blocks", () => {
    const lines = formatAgentFollowTranscript([
      { role: "user", content: [{ type: "text", text: "Inspect the project" }] },
      { role: "assistant", content: [
        { type: "thinking", thinking: "I should inspect the files." },
        { type: "text", text: "I will inspect it." },
        { type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } },
      ] },
      { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "Line one\nLine two" }] },
    ], { expandLargeToolResults: true }).join("\n");
    const plain = stripAnsi(lines);

    expect(plain).toContain("Inspect the project");
    expect(plain).toContain("I should inspect the files.");
    expect(plain).toContain("I will inspect it.");
    expect(plain.split("\n")).toContain("read · README.md");
    expect(plain).not.toContain("╭─ read");
    expect(plain).toContain("│ Line one\n│ Line two");
    expect(plain).toContain("╰─ 2 lines");
  });

  it("keeps thinking multiline while removing Markdown bold markers", () => {
    const lines = formatAgentFollowTranscript([
      { role: "assistant", content: [
        { type: "thinking", thinking: "**Planning RNG test isolation**\n\n**Designing deterministic tests**" },
      ] },
    ]).map(stripAnsi);

    expect(lines).toEqual([
      "thinking",
      "Planning RNG test isolation\n\nDesigning deterministic tests",
      "",
    ]);
    expect(lines.join("\n")).not.toContain("**");
  });

  it.each(["write", "ls", "report_progress"])("separates thinking after %s with one blank line", (name) => {
    const messages = [{ role: "assistant", content: [
      { type: "toolCall", name, arguments: { path: "a.ts", status: "Checking" } },
      { type: "thinking", thinking: "Next step" },
      { type: "text", text: "Continuing" },
      { type: "thinking", thinking: "Another step" },
    ] }];
    for (const expandLargeToolResults of [false, true]) {
      const lines = formatAgentFollowTranscript(messages, { expandLargeToolResults }).map(stripAnsi);
      for (const index of [lines.indexOf("thinking"), lines.lastIndexOf("thinking")]) {
        expect(lines[index - 1]).toBe("");
        expect(lines[index - 2]).not.toBe("");
      }
    }
  });

  it("compacts large search results to one row and expands every output line", () => {
    const output = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join("\n");
    const messages = [
      { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "agentic_search", arguments: { query: "TODO" } }] },
      { role: "toolResult", toolCallId: "call-1", toolName: "agentic_search", content: output },
    ];

    expect(formatAgentFollowTranscript(messages).map(stripAnsi)).toEqual(["agentic_search · TODO · ✓"]);

    const expanded = formatAgentFollowTranscript(messages, { expandLargeToolResults: true }).map(stripAnsi);
    expect(expanded.slice(1, -2)).toEqual(output.split("\n").map(line => `│ ${line}`));
  });

  it.each([
    ["read", { path: "src/a.ts" }, "é\nnext\n", "read · src/a.ts · 2 lines · 8 B · ✓"],
    ["read", { path: "empty.ts" }, "", "read · empty.ts · 0 lines · 0 B · ✓"],
    ["bash", { command: "echo one\necho two" }, "one\ntwo", "bash · $ echo one echo two · ✓"],
    ["ls", { path: "src", limit: 10 }, "a.ts\nb.ts", "ls · src · ✓"],
    ["ls", {}, "a.ts", "ls · . · ✓"],
    ["agentic_search", { query: "TODO" }, "one match", "agentic_search · TODO · ✓"],
    ["custom_tool", { value: "test" }, "custom output", 'custom_tool · {"value":"test"} · ✓'],
    ["custom_tool", undefined, "", "custom_tool · ✓"],
  ])("compacts %s results and keeps output available when expanded", (name, args, output, expected) => {
    const messages = [
      { role: "assistant", content: [{ type: "toolCall", id: "compact", name, arguments: args }] },
      { role: "toolResult", toolCallId: "compact", toolName: name, content: output },
    ];
    expect(formatAgentFollowTranscript(messages).map(stripAnsi)).toEqual([expected]);
    const expanded = formatAgentFollowTranscript(messages, { expandLargeToolResults: true }).map(stripAnsi);
    expect(expanded).toContain(`│ ${output.split("\n")[0] || "(no output)"}`);
  });

  it.each(["read", "bash", "ls", "agentic_search", "custom_tool"])("keeps %s pending and failed states on a single bounded row", (name) => {
    const messages = [{ role: "assistant", content: [{ type: "toolCall", id: "state", name, arguments: { path: "a.ts", command: "false" } }] }];
    expect(formatAgentFollowTranscript(messages).map(stripAnsi)[0]).toMatch(/ · working$/);
    const failed = [...messages, { role: "toolResult", toolCallId: "state", toolName: name, content: "Failed", isError: true }];
    expect(formatAgentFollowTranscript(failed).map(stripAnsi)[0]).toMatch(/ · ✗$/);
    for (const input of [messages, failed]) {
      const lines = formatAgentFollowTranscript(input, { width: 12 });
      expect(lines).toHaveLength(1);
      expect(visibleWidth(lines[0])).toBeLessThanOrEqual(12);
    }
    expect(formatAgentFollowTranscript(failed, { expandLargeToolResults: true }).map(stripAnsi)).toContain("│ Failed");
  });

  it("renders report_progress calls as one ordinary neutral field", () => {
    const lines = formatAgentFollowTranscript([
      { role: "assistant", content: [
        { type: "toolCall", id: "progress-1", name: "report_progress", arguments: { status: "Checking the follow renderer" } },
      ] },
      {
        role: "toolResult",
        toolCallId: "progress-1",
        toolName: "report_progress",
        content: [{ type: "text", text: "Progress updated: Checking the follow renderer" }],
        details: { session: "team", status: "Checking the follow renderer", updatedAt: 1 },
        isError: false,
      },
    ], { width: 80 });
    const plain = lines.map(stripAnsi);

    expect(plain[0]).toBe("Checking the follow renderer");
    expect(plain.join("\n")).not.toContain("report_progress");
    expect(lines[0]).not.toContain("\x1b[");
    expect(lines.join("\n")).not.toContain("\x1b[48;2;31;33;47m");
  });

  it("places the spacer after progress and immediately before a compact read", () => {
    const lines = formatAgentFollowTranscript([
      { role: "assistant", content: [
        { type: "thinking", thinking: "**Planning the read**" },
        { type: "toolCall", id: "progress-1", name: "report_progress", arguments: { status: "Reading the requested line" } },
      ] },
      { role: "toolResult", toolCallId: "progress-1", toolName: "report_progress", content: "Progress updated", isError: false },
      { role: "assistant", content: [
        { type: "toolCall", id: "read-1", name: "read", arguments: { path: "README.md" } },
      ] },
      { role: "toolResult", toolCallId: "read-1", toolName: "read", content: "# pi-extended-teams", isError: false },
    ]).map(stripAnsi);
    const progressIndex = lines.indexOf("Reading the requested line");
    const readSummary = "read · README.md · 1 line · 19 B · ✓";
    const readIndex = lines.indexOf(readSummary);

    expect(lines.slice(0, progressIndex)).toEqual(["thinking", "Planning the read", ""]);
    expect(lines.slice(progressIndex, readIndex + 1)).toEqual([
      "Reading the requested line",
      "",
      readSummary,
    ]);
  });

  it("renders successful and failed edits without source or result noise", () => {
    const successful = formatAgentFollowTranscript([
      { role: "assistant", content: [
        {
          type: "toolCall",
          id: "edit-1",
          name: "edit",
          arguments: { path: "src/app.ts", edits: [{ oldText: "private old source", newText: "private new source" }] },
        },
      ] },
      {
        role: "toolResult",
        toolCallId: "edit-1",
        toolName: "edit",
        content: [{ type: "text", text: "Successfully replaced 1 block(s) in src/app.ts." }],
        details: { diff: "  1 context\n- 2 old line\n+ 2 new line\n+12 another line", firstChangedLine: 2 },
        isError: false,
      },
    ], { width: 100 });

    expect(successful.map(stripAnsi)).toEqual(["edit · src/app.ts · +2 −1 · ✓"]);
    expect(successful.join("\n")).not.toContain("private old source");
    expect(successful.join("\n")).not.toContain("Successfully replaced");

    const failed = formatAgentFollowTranscript([
      { role: "assistant", content: [
        { type: "toolCall", id: "edit-2", name: "edit", arguments: { path: "src/missing.ts", edits: [{ oldText: "secret", newText: "replacement" }] } },
      ] },
      {
        role: "toolResult",
        toolCallId: "edit-2",
        toolName: "edit",
        content: [{ type: "text", text: "Could not find the exact text" }],
        isError: true,
      },
    ], { width: 100 });

    expect(failed.map(stripAnsi)).toEqual(["edit · src/missing.ts · ✗"]);
    expect(failed.join("\n")).not.toContain("Could not find");
    expect(failed.join("\n")).not.toContain("secret");
  });

  it("compacts write and final-report tools that otherwise repeat large arguments", () => {
    const lines = formatAgentFollowTranscript([
      { role: "assistant", content: [
        { type: "toolCall", id: "write-1", name: "write", arguments: { path: "src/generated.ts", content: "large generated file contents" } },
        { type: "toolCall", id: "report-1", name: "report_and_exit", arguments: { content: "complete final report body", summary: "Done" } },
      ] },
      { role: "toolResult", toolCallId: "write-1", toolName: "write", content: "Wrote src/generated.ts", isError: false },
      {
        role: "toolResult",
        toolCallId: "report-1",
        toolName: "report_and_exit",
        content: "A final report was already accepted for this run.",
        details: { session: "team", accepted: false },
        isError: false,
      },
    ], { width: 100 });

    expect(lines.map(stripAnsi)).toEqual([
      "write · src/generated.ts · ✓",
      "final report · duplicate",
    ]);
    expect(lines.join("\n")).not.toContain("large generated file contents");
    expect(lines.join("\n")).not.toContain("complete final report body");
  });

  it("uses Pi theme tokens for semantic chrome while leaving prose and raw output neutral", () => {
    const theme = makeTheme();
    const lines = formatAgentFollowTranscript([
      { role: "assistant", content: [
        { type: "thinking", thinking: "Neutral thinking prose" },
        { type: "text", text: "Neutral assistant prose" },
        { type: "toolCall", id: "read-pending", name: "read", arguments: { path: "src/pending.ts" } },
        { type: "toolCall", id: "edit-success", name: "edit", arguments: { path: "src/succeeded.ts", edits: [] } },
        { type: "toolCall", id: "edit-failure", name: "edit", arguments: { path: "src/failed.ts", edits: [] } },
        { type: "toolCall", id: "bash-raw", name: "bash", arguments: { command: "printf output" } },
      ] },
      {
        role: "toolResult",
        toolCallId: "edit-success",
        toolName: "edit",
        content: "Successfully replaced source",
        details: { diff: "- 2 old\n+ 2 new\n+12 added" },
        isError: false,
      },
      { role: "toolResult", toolCallId: "edit-failure", toolName: "edit", content: "Edit failed", isError: true },
      { role: "toolResult", toolCallId: "bash-raw", toolName: "bash", content: "neutral shell output", isError: false },
    ], { width: 80, theme, expandLargeToolResults: true });

    const pendingHeader = lines.find((line) => stripAnsi(line).startsWith("read")) || "";
    const pendingState = lines.find((line) => stripAnsi(line).includes("waiting for result")) || "";
    const successfulEdit = lines.find((line) => stripAnsi(line).includes("src/succeeded.ts")) || "";
    const failedEdit = lines.find((line) => stripAnsi(line).includes("src/failed.ts")) || "";
    const rawOutput = lines.find((line) => stripAnsi(line) === "│ neutral shell output") || "";

    expect(pendingHeader).toContain("\x1b[38;5;117mread\x1b[39m");
    expect(pendingHeader).toContain("\x1b[38;5;213msrc/pending.ts\x1b[39m");
    expect(pendingState).toContain("\x1b[38;5;222mwaiting for result…\x1b[39m");
    expect(successfulEdit).toContain("\x1b[38;5;114m+2\x1b[39m");
    expect(successfulEdit).toContain("\x1b[38;5;210m−1\x1b[39m");
    expect(successfulEdit).toContain("\x1b[38;5;114m✓\x1b[39m");
    expect(failedEdit).toContain("\x1b[38;5;210m✗\x1b[39m");
    expect(rawOutput).toBe("\x1b[38;5;141m│\x1b[39m neutral shell output");
    expect(lines).toContain("Neutral thinking prose");
    expect(lines).toContain("Neutral assistant prose");
    expect(theme.fg).toHaveBeenCalledWith("syntaxFunction", "read");
    expect(theme.fg).toHaveBeenCalledWith("syntaxString", "src/pending.ts");
    expect(theme.fg).toHaveBeenCalledWith("warning", "waiting for result…");
    expect(theme.fg).toHaveBeenCalledWith("success", "+2");
    expect(theme.fg).toHaveBeenCalledWith("error", "−1");
    expect(theme.fg).toHaveBeenCalledWith("borderAccent", "│");
  });

  it("keeps claim and release tools compact and semantically colored", () => {
    const lines = formatAgentFollowTranscript([
      { role: "assistant", content: [
        { type: "toolCall", id: "claim-1", name: "claim_file", arguments: { paths: ["src/a.ts", "src/b.ts"] } },
        { type: "toolCall", id: "release-1", name: "release_file", arguments: { paths: ["src/a.ts"] } },
      ] },
      {
        role: "toolResult",
        toolCallId: "claim-1",
        toolName: "claim_file",
        content: "Claimed 2 file(s)",
        details: { granted: ["src/a.ts", "src/b.ts"], conflicts: [] },
        isError: false,
      },
      {
        role: "toolResult",
        toolCallId: "release-1",
        toolName: "release_file",
        content: "Released 1 file claim(s)",
        details: { released: ["src/a.ts"] },
        isError: false,
      },
    ], { width: 80, theme: makeTheme() });

    expect(lines.map(stripAnsi)).toEqual([
      "claim · src/a.ts, src/b.ts · ✓",
      "release · src/a.ts · ✓",
    ]);
    expect(lines[0]).toContain("\x1b[38;5;117mclaim\x1b[39m");
    expect(lines[0]).toContain("\x1b[38;5;213msrc/a.ts, src/b.ts\x1b[39m");
    expect(lines[1]).toContain("\x1b[38;5;114m✓\x1b[39m");
  });

  it.each([
    ["1,000-character", "x".repeat(1_000)],
    ["roughly 50 KiB", "x".repeat(50 * 1_024)],
  ])("bounds a %s single result line in collapsed and expanded modes", (_label, output) => {
    const width = 42;
    const messages = [
      { role: "assistant", content: [{ type: "toolCall", id: "long-result", name: "bash", arguments: { command: "printf output" } }] },
      { role: "toolResult", toolCallId: "long-result", toolName: "bash", content: output, isError: false },
    ];

    for (const expandLargeToolResults of [false, true]) {
      const lines = formatAgentFollowTranscript(messages, { expandLargeToolResults, width });
      const body = lines.find((line) => stripAnsi(line).startsWith("│ ")) || "";
      const wrapped = lines.flatMap((line) => wrapTextWithAnsi(line, width));

      expect(lines).toHaveLength(expandLargeToolResults ? 4 : 1);
      expect(wrapped).toHaveLength(expandLargeToolResults ? 4 : 1);
      expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
      if (expandLargeToolResults) {
        expect(visibleWidth(body)).toBe(width);
        expect(stripAnsi(body)).toMatch(/^│ x+…$/);
      }
    }
  });

  it("truncates ANSI-colored long result lines without width or control-sequence leakage", () => {
    const width = 31;
    const output = `\x1b[31m${"彩".repeat(1_000)}\x1b[0m`;
    const lines = formatAgentFollowTranscript([
      { role: "assistant", content: [{ type: "toolCall", id: "ansi-result", name: "bash", arguments: { command: "printf color" } }] },
      { role: "toolResult", toolCallId: "ansi-result", toolName: "bash", content: output, isError: false },
    ], { width, expandLargeToolResults: true });
    const body = lines.find((line) => stripAnsi(line).startsWith("│ ")) || "";

    expect(visibleWidth(body)).toBeLessThanOrEqual(width);
    expect(wrapTextWithAnsi(body, width)).toHaveLength(1);
    expect(body).toContain("\x1b[31m");
    expect(body).toMatch(/\x1b\[0m…\x1b\[0m$/);
    expect(stripAnsi(body)).toContain("…");
    expect(stripAnsi(body)).not.toContain("\x1b");
  });
});

describe("agent follow component", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("toggles built-in and custom tool output with l", () => {
    const names = ["read", "bash", "agentic_search", "custom_tool"];
    const messages = names.flatMap(name => [
      { role: "assistant", content: [{ type: "toolCall", id: name, name, arguments: name === "read" ? { path: "a.ts" } : { command: "echo result" } }] },
      { role: "toolResult", toolCallId: name, toolName: name, content: `${name} result` },
    ]);
    const component = createAgentFollowComponent({ terminal: { rows: 40 }, requestRender: vi.fn() }, vi.fn(), {
      getAgents: () => [makeAgent({ session: { messages } as any })],
    });
    try {
      const collapsed = stripAnsi(component.render(100).join("\n"));
      for (const name of names) {
        expect(collapsed).toMatch(new RegExp(`${name} · .* · ✓`));
      }

      component.handleInput("l");
      const expanded = stripAnsi(component.render(100).join("\n"));
      for (const name of names) {
        expect(expanded).toContain(`│ ${name} result`);
      }

      component.handleInput("l");
      expect(stripAnsi(component.render(100).join("\n"))).toBe(collapsed);
    } finally {
      component.dispose();
    }
  });

  it("refreshes tier shades and context warnings without changing navigation or clipping", () => {
    const agent = makeAgent({ modelSlot: "write-patch", contextUsage: { tokens: 150_000, contextWindow: 200_000, percent: 75 } });
    const component = createAgentFollowComponent({ terminal: { rows: 24 }, requestRender: vi.fn() }, vi.fn(), {
      getAgents: () => [agent],
    }, makeTheme());
    try {
      const initial = component.render(180).join("\n");
      expect(initial).toContain("\x1b[38;2;255;214;235mwrite-patch\x1b[39m");
      expect(initial).toContain("\x1b[38;2;255;215;0m(75%)\x1b[39m");
      agent.modelSlot = "read-critical";
      agent.contextUsage = { tokens: 180_000, contextWindow: 200_000, percent: 90 };
      const updated = component.render(180).join("\n");
      expect(updated).toContain("\x1b[38;2;255;146;200mread-critical\x1b[39m");
      expect(updated).toContain("\x1b[38;2;255;85;85m(90%)\x1b[39m");
      expect(stripAnsi(updated)).toContain("-> reader");
      expect(component.render(60).every(line => visibleWidth(line) <= 60)).toBe(true);
    } finally {
      component.dispose();
    }
  });

  it("shows the admitted preset and its escalation in the live headline", () => {
    const agent = makeAgent({ modelSlot: "write-patch" });
    const component = createAgentFollowComponent({ terminal: { rows: 24 }, requestRender: vi.fn() }, vi.fn(), {
      getAgents: () => [agent],
    }, makeTheme());
    try {
      expect(stripAnsi(component.render(180).join("\n"))).not.toContain("balanced");
      Object.assign(agent, { preset: "critical", presetSource: "auto", initialPreset: "balanced", escalationReason: "security" });
      const escalated = stripAnsi(component.render(180).join("\n"));
      expect(escalated).toContain("write-patch · balanced→critical · ");
      Object.assign(agent, { preset: "economy", presetSource: "manual", initialPreset: undefined });
      expect(stripAnsi(component.render(180).join("\n"))).toContain("write-patch · economy (pinned) · ");
    } finally {
      component.dispose();
    }
  });

  it("makes Herdr forward page keys while a regular-mode follow view is open", () => {
    vi.stubEnv("HERDR_ENV", "1");
    const terminal = { rows: 18, write: vi.fn() };
    const tui = { mode: "regular", terminal, requestRender: vi.fn() };
    const messages = Array.from({ length: 20 }, (_, index) => ({
      role: "assistant",
      content: [{ type: "text", text: `transcript entry ${index + 1}` }],
    }));
    const component = createAgentFollowComponent(tui, vi.fn(), {
      getAgents: () => [makeAgent({ session: { messages } as any })],
    });

    expect(terminal.write).toHaveBeenCalledWith("\x1b[?1000h");
    expect(stripAnsi(component.render(80).join("\n"))).toContain("transcript entry 20");
    component.handleInput("\x1b[5~");
    expect(stripAnsi(component.render(80).join("\n"))).not.toContain("transcript entry 20");

    component.dispose();
    expect(terminal.write).toHaveBeenLastCalledWith("\x1b[?1000l");
  });

  it.each([
    ["legacy", "\x1b[M`!!", "\x1b[Ma!!"],
    ["SGR", "\x1b[<64;1;1M", "\x1b[<65;1;1M"],
    ["modified SGR", "\x1b[<68;1;1M", "\x1b[<69;1;1M"],
  ])("scrolls %s wheel input within the transcript and returns to following", (_protocol, up, down) => {
    vi.stubEnv("HERDR_ENV", "1");
    const tui = { mode: "regular", terminal: { rows: 18, write: vi.fn() }, requestRender: vi.fn() };
    const messages = Array.from({ length: 20 }, (_, index) => ({ role: "assistant", content: [{ type: "text", text: `entry-${index + 1}-text` }] }));
    const agent = makeAgent({ session: { messages } as any });
    const component = createAgentFollowComponent(tui, vi.fn(), { getAgents: () => [agent] });
    const render = () => stripAnsi(component.render(80).join("\n"));
    expect(render()).toContain("entry-20-text");
    component.handleInput(up);
    expect(render()).not.toContain("entry-20-text");
    for (let i = 0; i < 30; i++) component.handleInput(up);
    expect(render()).toContain("entry-1-text");
    for (let i = 0; i < 30; i++) component.handleInput(down);
    expect(render()).toContain("entry-20-text");
    messages.push({ role: "assistant", content: [{ type: "text", text: "entry-21-text" }] });
    expect(render()).toContain("entry-21-text");
    component.dispose();
  });

  it("handles normalized fullscreen wheels without taking over terminal mouse mode", () => {
    vi.stubEnv("HERDR_ENV", "1");
    const tui = { mode: "fullscreen", terminal: { rows: 18, write: vi.fn() }, requestRender: vi.fn() };
    const messages = Array.from({ length: 20 }, (_, index) => ({ role: "assistant", content: [{ type: "text", text: `entry-${index + 1}-text` }] }));
    const component = createAgentFollowComponent(tui, vi.fn(), { getAgents: () => [makeAgent({ session: { messages } as any })] });
    component.render(80);
    expect(component.handleMouse({ type: "wheel", wheelDelta: -3 })).toEqual({ handled: true });
    expect(stripAnsi(component.render(80).join("\n"))).not.toContain("entry-20-text");
    expect(component.handleMouse({ type: "wheel", wheelDelta: 3 })).toEqual({ handled: true });
    expect(stripAnsi(component.render(80).join("\n"))).toContain("entry-20-text");
    component.dispose();
    expect(tui.terminal.write).not.toHaveBeenCalled();
  });

  it("does not insert mouse sequences into a message or change agent selection", async () => {
    const sendMessage = vi.fn();
    const agents = [makeAgent({ name: "a" }), makeAgent({ name: "b" })];
    const component = createAgentFollowComponent({ terminal: { rows: 24 }, requestRender: vi.fn() }, vi.fn(), {
      getAgents: () => agents, sendMessage,
    });
    component.render(80);
    component.handleInput("m");
    component.handleInput("hello");
    component.handleInput("\x1b[<64;1;1M");
    component.handleInput("\x1b[<0;1;1M");
    component.handleInput("\x1b[<64;1;1m");
    component.handleInput("\r");
    await Promise.resolve();
    expect(sendMessage).toHaveBeenCalledWith("a", "hello");
    component.dispose();
  });

  it("starts at zero instead of showing the pre-response message estimate", () => {
    const tui = { terminal: { rows: 24 }, requestRender: vi.fn() };
    const agent = makeAgent({
      contextUsage: undefined,
      session: {
        messages: [{ role: "user", content: [{ type: "text", text: "A substantial agent mission" }] }],
        getSessionStats: () => ({
          tokens: { total: 0 },
          contextUsage: { tokens: 597, contextWindow: 200_000, percent: 0.2985 },
        }),
      } as any,
    });
    const component = createAgentFollowComponent(tui, vi.fn(), { getAgents: () => [agent] });

    const rendered = stripAnsi(component.render(120).join("\n"));
    expect(rendered).toContain("0 tok (0%)");
    expect(rendered).not.toContain("597 tok");
    component.dispose();
  });

  it("renders current context usage instead of cumulative billed tokens", () => {
    let billedTokens = 502_000;
    let contextTokens = 46_000;
    let contextPercent = 23;
    const done = vi.fn();
    const tui = { terminal: { rows: 30 }, requestRender: vi.fn() };
    const theme = makeTheme();
    const agent = makeAgent({
      session: {
        messages: [{ role: "assistant", content: [{ type: "text", text: "Working now" }] }],
        getSessionStats: () => ({
          tokens: { total: billedTokens },
          contextUsage: { tokens: contextTokens, contextWindow: 200_000, percent: contextPercent },
        }),
      } as any,
    });
    const component = createAgentFollowComponent(tui, done, { getAgents: () => [agent] }, theme);

    const first = component.render(140).join("\n");
    expect(stripAnsi(first)).toMatch(/\(reader\) gpt-model\/high · reading-default · 1m00s · 46k tok \(23%\) · Verifying assumptions\.{1,3}/);
    expect(first).not.toContain("502k tok");
    expect(first).toContain("Working now");
    expect(stripAnsi(first)).not.toContain("progress:");
    expect(theme.bg).toHaveBeenCalledWith("toolPendingBg", expect.any(String));
    expect(theme.fg).toHaveBeenCalledWith("borderAccent", expect.any(String));
    expect(first).toContain("\x1b[48;5;235m");
    expect(first).not.toContain("\x1b[48;2;22;23;32m");

    billedTokens = 2_300_000;
    contextTokens = 80_000;
    contextPercent = 40;
    agent.latestProgress = "Writing final report";
    const updated = component.render(140).join("\n");
    expect(stripAnsi(updated)).toMatch(/80k tok \(40%\) · Writing final report\.{1,3}/);
    expect(updated).not.toContain("2.3M tok");
    expect(stripAnsi(updated)).not.toContain("progress:");

    component.handleInput("\x1b[A");
    expect(done).toHaveBeenCalledOnce();
    component.dispose();
  });

  it("rebuilds cached themed content when Pi invalidates the component", () => {
    const tui = { terminal: { rows: 20 }, requestRender: vi.fn() };
    let color = 31;
    const theme = {
      fg: vi.fn((_token: string, text: string) => `\x1b[${color}m${text}\x1b[39m`),
      bg: vi.fn((_token: string, text: string) => text),
      bold: vi.fn((text: string) => text),
    };
    const agent = makeAgent({
      session: {
        messages: [{ role: "assistant", content: [{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "README.md" } }] }],
      } as any,
    });
    const component = createAgentFollowComponent(tui, vi.fn(), { getAgents: () => [agent] }, theme);

    expect(component.render(100).join("\n")).toContain("\x1b[31mread");
    color = 32;
    component.invalidate();
    const rerendered = component.render(100).join("\n");

    expect(rerendered).toContain("\x1b[32mread");
    expect(rerendered).not.toContain("\x1b[31mread");
    component.dispose();
  });

  it("uses the ordinary agent status when no stored progress is present", () => {
    const tui = { terminal: { rows: 20 }, requestRender: vi.fn() };
    const agent = makeAgent({ latestProgress: undefined, status: "working" });
    const component = createAgentFollowComponent(tui, vi.fn(), { getAgents: () => [agent] });

    const rendered = stripAnsi(component.render(80).join("\n"));
    expect(rendered).toContain("42 tok (0%) · working");
    expect(rendered).not.toContain("progress:");
    component.dispose();
  });

  it("shows context usage as unknown immediately after compaction", () => {
    const tui = { terminal: { rows: 20 }, requestRender: vi.fn() };
    const agent = makeAgent({
      contextUsage: { tokens: null, contextWindow: 200_000, percent: null },
      latestProgress: undefined,
      status: "thinking",
    });
    const component = createAgentFollowComponent(tui, vi.fn(), { getAgents: () => [agent] });

    expect(stripAnsi(component.render(100).join("\n"))).toContain("? tok (?%) · thinking");
    component.dispose();
  });

  it("stops the selected agent with x and keeps the live view open", () => {
    const tui = { terminal: { rows: 24 }, requestRender: vi.fn() };
    const agents = [makeAgent({ name: "alpha" }), makeAgent({ name: "beta" })];
    const stopAgent = vi.fn((name: string) => {
      const index = agents.findIndex(agent => agent.name === name);
      if (index >= 0) agents.splice(index, 1);
    });
    const component = createAgentFollowComponent(tui, vi.fn(), {
      getAgents: () => agents,
      initialAgentName: "beta",
      stopAgent,
    });

    expect(component.render(120).join("\n")).toContain("(beta)");
    component.handleInput("x");

    expect(stopAgent).toHaveBeenCalledWith("beta");
    expect(component.render(120).join("\n")).toContain("(alpha)");
    component.dispose();
  });

  it("interrupts the selected agent with i once while preserving the view and message input", async () => {
    const done = vi.fn();
    const tui = { terminal: { rows: 24 }, requestRender: vi.fn() };
    const agents = [makeAgent({ name: "alpha" }), makeAgent({ name: "beta" })];
    let finishInterrupt!: () => void;
    const interruptAgent = vi.fn(() => new Promise<void>((resolve) => { finishInterrupt = resolve; }));
    const stopAgent = vi.fn();
    const sendMessage = vi.fn(async () => {});
    const component = createAgentFollowComponent(tui, done, {
      getAgents: () => agents,
      initialAgentName: "beta",
      interruptAgent,
      stopAgent,
      sendMessage,
    });

    expect(stripAnsi(component.render(120).join("\n"))).toContain("i interrupt");
    component.handleInput("i");
    component.handleInput("I");
    await vi.advanceTimersByTimeAsync(0);
    expect(interruptAgent).toHaveBeenCalledOnce();
    expect(interruptAgent).toHaveBeenCalledWith("beta");
    expect(stopAgent).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();
    expect(agents.map(agent => agent.name)).toEqual(["alpha", "beta"]);
    expect(stripAnsi(component.render(120).join("\n"))).toContain("interrupting");

    finishInterrupt();
    await vi.advanceTimersByTimeAsync(0);
    component.focused = true;
    component.handleInput("m");
    component.handleInput("i");
    component.handleInput("\r");
    await vi.advanceTimersByTimeAsync(0);
    expect(sendMessage).toHaveBeenCalledWith("beta", "i");
    expect(interruptAgent).toHaveBeenCalledOnce();
    expect(component.render(120).join("\n")).toContain("(beta)");
    component.dispose();
  });

  it.each(["1", undefined])("moves only the selected agent with h inside Herdr (%s)", async (herdr) => {
    vi.stubEnv("HERDR_ENV", herdr);
    const done = vi.fn();
    const alpha = Object.assign(makeAgent({ name: "alpha" }), { moveToHerdr: vi.fn() });
    const beta = Object.assign(makeAgent({ name: "beta" }), { moveToHerdr: vi.fn(async () => {}) });
    const component = createAgentFollowComponent({ terminal: { rows: 24, write: vi.fn() }, requestRender: vi.fn() }, done, {
      getAgents: () => [alpha, beta], initialAgentName: "beta",
    });
    try {
      component.handleInput("h");
      await vi.advanceTimersByTimeAsync(0);
      expect(beta.moveToHerdr).toHaveBeenCalledTimes(herdr ? 1 : 0);
      expect(alpha.moveToHerdr).not.toHaveBeenCalled();
      expect(done).toHaveBeenCalledTimes(herdr ? 1 : 0);
    } finally {
      component.dispose();
      vi.unstubAllEnvs();
    }
  });

  it("shows a direct-message input and sends to the selected agent", async () => {
    const tui = { terminal: { rows: 30 }, requestRender: vi.fn() };
    const sendMessage = vi.fn(async () => {});
    const component = createAgentFollowComponent(tui, vi.fn(), {
      getAgents: () => [makeAgent()],
      sendMessage,
    });

    expect(component.render(120).join("\n")).toContain("message reader");
    expect(component.render(120).join("\n")).toContain("Press m to start typing");

    component.focused = true;
    component.handleInput("m");
    expect(component.render(120).join("\n")).toContain("enter send · esc cancel");
    component.handleInput("Please inspect the failing test");
    component.handleInput("\r");
    await vi.advanceTimersByTimeAsync(1);

    expect(sendMessage).toHaveBeenCalledWith("reader", "Please inspect the failing test");
    expect(component.render(120).join("\n")).toContain("Message sent to reader.");
    expect(component.render(120).join("\n")).toContain("Press m to start typing");
    component.dispose();
  });

  it.each([true, false])("clears a pending send and restores the draft only on failure (%s)", async (succeeds) => {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const sendMessage = vi.fn(() => new Promise<void>((yes, no) => { resolve = yes; reject = no; }));
    const component = createAgentFollowComponent({ terminal: { rows: 30 }, requestRender: vi.fn() }, vi.fn(), {
      getAgents: () => [makeAgent()], sendMessage,
    });
    try {
      component.handleInput("m");
      component.handleInput("Please inspect the test");
      component.handleInput("\r");
      await vi.advanceTimersByTimeAsync(0);
      expect(sendMessage).toHaveBeenCalledWith("reader", "Please inspect the test");
      expect(component.render(120).join("\n")).not.toContain("Please inspect the test");
      component.handleInput("extra text");
      component.handleInput("\r");
      expect(sendMessage).toHaveBeenCalledOnce();
      if (succeeds) resolve();
      else reject(new Error("Delivery failed"));
      await vi.advanceTimersByTimeAsync(0);
      if (succeeds) {
        component.handleInput("m");
        component.handleInput("Next message");
        component.handleInput("\r");
        await vi.advanceTimersByTimeAsync(0);
        expect(sendMessage).toHaveBeenLastCalledWith("reader", "Next message");
        resolve();
        await vi.advanceTimersByTimeAsync(0);
      } else {
        expect(stripAnsi(component.render(120).join("\n"))).toContain("Please inspect the test");
      }
    } finally {
      component.dispose();
    }
  });

  it("keeps the message draft open when delivery fails", async () => {
    const tui = { terminal: { rows: 30 }, requestRender: vi.fn() };
    const component = createAgentFollowComponent(tui, vi.fn(), {
      getAgents: () => [makeAgent()],
      sendMessage: async () => { throw new Error("Cannot send message to reader: agent is not running."); },
    });

    component.handleInput("m");
    component.handleInput("Are you still there?");
    component.handleInput("\r");
    await vi.advanceTimersByTimeAsync(1);

    const rendered = component.render(120).join("\n");
    expect(rendered).toContain("Cannot send message to reader: agent is not running.");
    expect(stripAnsi(rendered)).toContain("Are you still there?");
    component.dispose();
  });

  it("navigates up to the previous agent before returning to main", () => {
    const done = vi.fn();
    const tui = { terminal: { rows: 24 }, requestRender: vi.fn() };
    const first = makeAgent({ name: "alpha" });
    const second = makeAgent({ name: "beta", modelSlot: "reading-hard" });
    const component = createAgentFollowComponent(tui, done, { getAgents: () => [first, second], initialAgentName: "alpha" });

    const initial = component.render(120).join("\n");
    expect(initial).toContain("↑  main agent");
    expect(initial).toContain("->");
    expect(initial).toContain("alpha");
    expect(initial).not.toContain("you are here");

    component.handleInput("\x1b[B");
    const next = component.render(120).join("\n");
    expect(next).toContain("->");
    expect(next).toContain("beta");
    expect(next).toContain("(beta)");

    component.handleInput("\x1b[A");
    expect(component.render(120).join("\n")).toContain("(alpha)");
    expect(done).not.toHaveBeenCalled();

    component.handleInput("\x1b[A");
    expect(done).toHaveBeenCalledOnce();

    vi.advanceTimersByTime(250);
    expect(tui.requestRender).toHaveBeenCalled();
    component.dispose();
  });
});
