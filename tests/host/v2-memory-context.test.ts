import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "opencode-mem-v2-context-"));
let result: any;

afterAll(() => rmSync(directory, { recursive: true, force: true }));

beforeAll(() => {
  // Isolate module mocks from the suite. Drive the real shared plugin and
  // adapter with no database, provider calls, or actual host sessions.
  const child = Bun.spawnSync([
    process.execPath,
    fileURLToPath(new URL("../fixtures/v2-memory-context.mjs", import.meta.url)),
    directory,
  ]);
  const stderr = child.stderr.toString();
  expect(stderr, stderr).toBe("");
  expect(child.exitCode, stderr || child.stdout.toString()).toBe(0);
  result = JSON.parse(child.stdout.toString().trim());
});

const context = (text: string) => ["<memory_context>" + text + "</memory_context>"];

describe("v2 memory context lifecycle", () => {
  it("refreshes context on each authored turn and reuses it for model steps", () => {
    expect(result.first).toEqual(context("original project knowledge"));
    // relevant/both always refresh; second authored turn picks up new memories.
    expect(result.second).toEqual(context("new project knowledge"));
    expect(result.modelStep).toEqual(result.second);
    expect(result.firstLookups).toBe(2);
  });

  it("rebuilds cold context after reload without capturing a synthetic user prompt", () => {
    expect(result.resumed).toEqual(context("new project knowledge"));
    expect(result.afterResume).toEqual(result.resumed);
    expect(result.resumeCaptured).toBe(0);
    expect(result.alwaysResumed).toEqual(context("after empty lookup"));
    expect(result.alwaysResumeCaptured).toBe(0);
    expect(result.coldPrompt).toEqual(context("cold prompt knowledge"));
  });

  it("keeps session caches separate", () => {
    expect(result.otherSession).toEqual(context("other session knowledge"));
    expect(result.originalSessionAfterOther).toEqual(result.resumed);
  });

  it("applies current-session and age filters when restoring cold context", () => {
    expect(result.filteredResume).toEqual(context("eligible knowledge"));
  });

  it("refreshes one context block on each always-mode user turn", () => {
    expect(result.alwaysFirst).toEqual(context("other session knowledge"));
    expect(result.alwaysSecond).toEqual(context("refreshed project knowledge"));
  });

  it("removes stale context after empty or failed refreshes and allows recovery", () => {
    expect(result.empty).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(result.recovered).toEqual(context("after empty lookup"));
    expect(result.retried).toEqual(result.recovered);
  });

  it("honors disabled and unconfigured injection", () => {
    expect(result.disabled).toEqual([]);
    expect(result.unconfigured).toEqual([]);
  });

  it("suppresses internal, injected-only, and blank prompts without capturing them", () => {
    expect(result.internalPrompt).toEqual([]);
    expect(result.injectedOnly).toEqual([]);
    expect(result.blank).toEqual([]);
    expect(result.internalResume).toEqual([]);
    expect(result.realAfterInternal).toEqual(context("after empty lookup"));
    expect(result.captures).toHaveLength(11);
    expect(result.captures.every((capture: any) => capture.messageID.startsWith("msg-"))).toBe(
      true
    );
    expect(result.authored).toBe("authored first prompt");
  });

  it("injects semantic project memories in V2 relevant mode using in-memory authored prompt fallback", () => {
    expect(result.semanticInjected).toEqual(context("semantic project memory match"));
  });

  it("caches failed-semantic recent fallback for model steps and retries on authored turns", () => {
    expect(result.fallbackFirst).toEqual(context("fallback session A"));
    expect(result.fallbackModelStep).toEqual(result.fallbackFirst);
    expect(result.fallbackInitialCounts).toEqual({ search: 1, list: 1 });
    expect(result.fallbackOtherSession).toEqual(context("fallback session B"));
    expect(result.fallbackOriginalSession).toEqual(result.fallbackFirst);
    expect(result.fallbackNextTurn).toEqual(context("fresh fallback A"));
    expect(result.fallbackNextStep).toEqual(result.fallbackNextTurn);
    expect(result.fallbackNextCounts).toEqual({ search: 3, list: 3 });
    expect(result.fallbackRecoveredEmpty).toEqual([]);
    expect(result.fallbackOtherAfterRecovery).toEqual(result.fallbackOtherSession);
    expect(result.fallbackFinalCounts).toEqual({ search: 4, list: 3 });
  });

  it("reuses the loaded context across authored turns when refreshOnPrompt is false while capturing prompts", () => {
    expect(result.reuseFirst).toEqual(context("sticky reused knowledge"));
    expect(result.reuseModelStep).toEqual(result.reuseFirst);
    expect(result.reuseSecond).toEqual(result.reuseFirst);
    expect(result.reuseLookups).toBe(1);
    expect(result.reuseCaptures).toEqual([
      { sessionID: "reuse", messageID: "msg-reuse-1", text: "first reuse prompt" },
      { sessionID: "reuse", messageID: "msg-reuse-2", text: "second reuse prompt" },
    ]);
  });

  it("keeps suppressed, cold-start, and disabled semantics coherent with refreshOnPrompt false", () => {
    expect(result.reuseSuppressed).toEqual([]);
    expect(result.reuseAfterSuppressed).toEqual(context("sticky reused knowledge"));
    expect(result.reuseCold).toEqual(context("cold reload knowledge"));
    expect(result.reuseDisabled).toEqual([]);
    expect(result.reuseAfterEnable).toEqual(context("after re-enable knowledge"));
  });

  it("injects a request-local user message instead of polluting system in message mode", () => {
    const memoryText = context("message mode knowledge")[0];
    expect(result.messageFirst.system).toEqual([]);
    expect(result.messageFirst.messages).toEqual([
      {
        id: "msg-message-1",
        role: "user",
        content: [{ type: "text", text: "message mode prompt" }],
      },
      {
        role: "user",
        content: [{ type: "text", text: memoryText }],
      },
    ]);
    expect(result.messageFollowup.system).toEqual([]);
    expect(result.messageFollowup.messages.map((message: any) => message.id ?? "memory")).toEqual([
      "msg-message-1",
      "memory",
      "msg-message-assistant",
      "msg-message-tool",
    ]);
    expect(result.messageFollowup.messages[1]).toEqual(result.messageFirst.messages[1]);
  });

  it("在实验性 message-append 模式下以新鲜进程重建追加式历史 overlay", () => {
    const memory = (text: string) => context(text)[0];
    expect(result.appendFirst.system).toEqual([]);
    expect(result.appendFirst.messages).toEqual([
      {
        id: "msg-append-1",
        role: "user",
        content: [{ type: "text", text: "append prompt one" }],
      },
      {
        role: "user",
        content: [{ type: "text", text: memory("append first knowledge") }],
      },
    ]);
    expect(result.appendSecond.system).toEqual([]);
    expect(result.appendSecond.messages.map((message: any) => message.id ?? "memory")).toEqual([
      "msg-append-1",
      "memory",
      "msg-append-a1",
      "msg-append-2",
      "memory",
    ]);
    expect(result.appendSecond.messages[1]).toEqual(result.appendFirst.messages[1]);
    expect(result.appendSecond.messages[4]).toEqual({
      role: "user",
      content: [{ type: "text", text: memory("append second knowledge") }],
    });
    expect(result.appendUnchanged.system).toEqual([]);
    expect(result.appendUnchanged.messages.map((message: any) => message.id ?? "memory")).toEqual([
      "msg-append-1",
      "memory",
      "msg-append-a1",
      "msg-append-2",
      "memory",
      "msg-append-a2",
      "msg-append-3",
    ]);
    expect(result.appendUnchanged.messages[1]).toEqual(result.appendFirst.messages[1]);
    expect(result.appendUnchanged.messages[4]).toEqual(result.appendSecond.messages[4]);
    expect(result.appendDuplicate.system).toEqual([]);
    expect(result.appendDuplicate.messages.map((message: any) => message.id ?? "memory")).toEqual([
      "msg-append-1",
      "memory",
      "msg-append-a1",
      "msg-append-2",
      "memory",
      "msg-append-a2",
      "msg-append-3",
      "msg-append-a3",
      "msg-append-4",
    ]);
    expect(result.appendDuplicate.messages[1]).toEqual(result.appendFirst.messages[1]);
    expect(result.appendDuplicate.messages[4]).toEqual(result.appendSecond.messages[4]);
  });
});
