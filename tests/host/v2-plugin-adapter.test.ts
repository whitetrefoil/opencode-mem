import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerMemoryPlugin } from "../../src/host/adapter.js";

type Hook = (event: any) => Promise<void>;

function createAdapterHost(hooks: Map<string, Hook>) {
  const ctx = {
    location: { directory: "/workspace/project" },
    tool: { transform: async () => {} },
    session: {
      hook: async (name: string, callback: Hook) => {
        hooks.set(name, callback);
      },
    },
    event: {
      async *subscribe({ signal }: { signal: AbortSignal }) {
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true })
        );
        yield* [];
      },
    },
  } as any;
  return ctx;
}

function createTestRuntime(memoryContext: any, chatCalls: Array<{ input: any; output: any }>) {
  return {
    executeMemoryTool: async () => "{}",
    handleChatParams: async (input: any, output?: any) => {
      chatCalls.push({ input, output });
    },
    handleEvent: async () => {},
    dispose: async () => {},
    memoryContext,
  };
}

function createContextEvent(sessionID: string, messages: any[]) {
  return {
    sessionID,
    model: { providerID: "fixture", id: "fixture" },
    agent: "build",
    options: {},
    system: [] as Array<{ type: string; text: string }>,
    messages,
  };
}

describe("OpenCode v2 plugin adapter", () => {
  it("invalidates the compacted session's cache only for events at this location", async () => {
    const hooks = new Map<string, (event: any) => Promise<void>>();
    let nextEvent!: (event: any) => void;
    let handled!: () => void;
    let revision = 1;
    const ctx = {
      location: { directory: "/workspace/project" },
      tool: { transform: async () => {} },
      session: {
        hook: async (name: string, callback: (event: any) => Promise<void>) => {
          hooks.set(name, callback);
        },
      },
      event: {
        async *subscribe({ signal }: { signal: AbortSignal }) {
          while (!signal.aborted) {
            const event = await new Promise<any>((resolve) => {
              nextEvent = resolve;
              signal.addEventListener("abort", () => resolve(null), { once: true });
            });
            if (event) yield event;
            handled();
          }
        },
      },
    } as any;
    const cleanup = await registerMemoryPlugin(ctx, {
      executeMemoryTool: async () => "{}",
      handleChatParams: async () => {},
      handleEvent: async () => {},
      dispose: async () => {},
      memoryContext: {
        enabled: () => true,
        refreshOnPrompt: () => false,
        capturePrompt: async () => true,
        load: async (sessionID: string) => sessionID + "-" + revision,
      },
    });
    async function context(sessionID: string) {
      const event = { sessionID, model: {}, system: [] as any[] };
      await hooks.get("context")!(event);
      return event.system.map((part) => part.text);
    }
    async function compact(directory: string, metadata?: Record<string, unknown>) {
      const completed = new Promise<void>((resolve) => {
        handled = resolve;
      });
      nextEvent({
        type: "session.compaction.ended",
        location: { directory },
        data: { sessionID: "ses-1" },
        ...(metadata ? { metadata } : {}),
      });
      await completed;
    }
    expect(await context("ses-1")).toEqual(["ses-1-1"]);
    expect(await context("ses-2")).toEqual(["ses-2-1"]);
    revision++;
    await compact("/other/project");
    expect(await context("ses-1")).toEqual(["ses-1-1"]);
    await compact("/workspace/project", { liveCompact: "replacement-v1" });
    expect(await context("ses-1")).toEqual(["ses-1-1"]);
    await compact("/workspace/project");
    expect(await context("ses-1")).toEqual(["ses-1-2"]);
    expect(await context("ses-2")).toEqual(["ses-2-1"]);
    await cleanup();
  });

  it("registers the tool and bridges prompt, context, model, events, and cleanup", async () => {
    const hooks = new Map<string, (event: any) => Promise<void>>();
    let tool: any;
    let modelInput: any;
    let eventInput: any;
    let disposed = false;
    let resolveEvent!: () => void;
    const eventHandled = new Promise<void>((resolve) => {
      resolveEvent = resolve;
    });

    const ctx = {
      location: {
        directory: "/workspace/project",
        project: { id: "project", directory: "/workspace/project", canonical: "project" },
      },
      tool: {
        transform: async (callback: (editor: any) => void) => {
          callback({ add: (definition: any) => (tool = definition) });
        },
      },
      session: {
        hook: async (name: string, callback: (event: any) => Promise<void>) => {
          hooks.set(name, callback);
        },
        get: async () => ({ location: { directory: "/workspace/project" } }),
      },
      event: {
        async *subscribe({ signal }: { signal: AbortSignal }) {
          yield {
            type: "session.execution.succeeded",
            location: { directory: "/workspace/project" },
            data: { sessionID: "ses-1" },
          };
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true })
          );
        },
      },
    } as any;

    const cleanup = await registerMemoryPlugin(ctx, {
      executeMemoryTool: async (args: any) => JSON.stringify({ success: true, args }),
      memoryContext: {
        enabled: () => true,
        refreshOnPrompt: () => false,
        capturePrompt: async () => true,
        load: async () => "remembered context",
      },
      handleChatParams: async (input: any, output?: any) => {
        modelInput = { input, output };
      },
      handleEvent: async (input: any) => {
        eventInput = input;
        resolveEvent();
      },
      dispose: async () => {
        disposed = true;
      },
    });

    expect(tool.name).toBe("memory");
    expect(
      JSON.parse(
        (
          await tool.execute(
            { mode: "help" },
            {
              sessionID: "ses-1",
              messageID: "msg-1",
              agent: "build",
            }
          )
        ).content
      )
    ).toEqual({ success: true, args: { mode: "help" } });

    await hooks.get("prompt")?.({
      sessionID: "ses-1",
      messageID: "msg-1",
      prompt: { text: "Implement V2" },
    });
    const contextEvent = {
      sessionID: "ses-1",
      model: { providerID: "anthropic", id: "claude" },
      agent: "build",
      options: { temperature: 0.2 },
      system: [] as Array<{ type: string; text: string }>,
    };
    await hooks.get("context")?.(contextEvent);

    expect(contextEvent.system).toEqual([{ type: "text", text: "remembered context" }]);
    expect(modelInput).toEqual({
      input: {
        message: { id: "msg-1" },
        model: { providerID: "anthropic", id: "claude" },
        agent: "build",
      },
      output: contextEvent,
    });
    expect(contextEvent.options).toEqual({ temperature: 0.2 });

    await eventHandled;
    expect(eventInput).toEqual({
      event: { type: "session.execution.succeeded", properties: { sessionID: "ses-1" } },
    });

    await cleanup();
    expect(disposed).toBe(true);
  });

  it("fails closed when the host lacks OpenCode v2 session.hook", async () => {
    const ctx = {
      location: { directory: "/workspace/project" },
      tool: { transform: async () => {} },
      session: {},
      event: { subscribe: async function* () {} },
    } as any;

    await expect(
      registerMemoryPlugin(ctx, {
        executeMemoryTool: async () => "{}",
        handleChatParams: async () => {},
        handleEvent: async () => {},
        dispose: async () => {},
        memoryContext: {
          enabled: () => true,
          refreshOnPrompt: () => false,
          capturePrompt: async () => true,
          load: async () => "",
        },
      })
    ).rejects.toThrow(/session\.hook is required/);
  });

  it("injects a request-local user message in message mode without touching system or history", async () => {
    const hooks = new Map<string, Hook>();
    const chatCalls: Array<{ input: any; output: any }> = [];
    const injectedText = "<memory_context>\nmessage mode memory\n</memory_context>";
    const cleanup = await registerMemoryPlugin(
      createAdapterHost(hooks),
      createTestRuntime(
        {
          enabled: () => true,
          refreshOnPrompt: () => false,
          injectionTarget: () => "message",
          capturePrompt: async () => true,
          load: async () => injectedText,
        },
        chatCalls
      )
    );

    const promptEvent = {
      sessionID: "ses-msg",
      messageID: "msg-user",
      prompt: { text: "hello" },
    };
    await hooks.get("prompt")!(promptEvent);
    expect(promptEvent.prompt).toEqual({ text: "hello" });

    const oldUser = { id: "msg-old", role: "user", content: [{ type: "text", text: "old" }] };
    const earlierAssistant = {
      id: "msg-a1",
      role: "assistant",
      content: [{ type: "text", text: "done" }],
    };
    const currentUser = {
      id: "msg-user",
      role: "user",
      content: [{ type: "text", text: "hello" }],
    };
    const messages: any[] = [oldUser, earlierAssistant, currentUser];
    const event = createContextEvent("ses-msg", messages);

    await hooks.get("context")!(event);
    expect(event.system).toEqual([]);
    expect(messages).toHaveLength(4);
    expect(messages[0]).toBe(oldUser);
    expect(messages[1]).toBe(earlierAssistant);
    expect(messages[2]).toBe(currentUser);
    expect(messages[3]).toEqual({
      role: "user",
      content: [{ type: "text", text: injectedText }],
    });
    expect("id" in messages[3]).toBe(false);
    expect(chatCalls.at(-1)?.input).toEqual({
      message: { id: "msg-user" },
      model: { providerID: "fixture", id: "fixture" },
      agent: "build",
    });
    expect(chatCalls.at(-1)?.output).toBe(event);

    // Re-entering the same messages array must not duplicate the injection.
    await hooks.get("context")!(event);
    expect(messages).toHaveLength(4);
    expect(messages.map((message: any) => message.id ?? "memory")).toEqual([
      "msg-old",
      "msg-a1",
      "msg-user",
      "memory",
    ]);

    // Model-loop steps append assistant/tool messages; the anchor stays after
    // the authored user message instead of drifting to the end.
    messages.push(
      { id: "msg-a2", role: "assistant", content: [{ type: "text", text: "continuing" }] },
      { id: "msg-t1", role: "tool", content: [] }
    );
    await hooks.get("context")!(event);
    expect(messages.map((message: any) => message.id ?? "memory")).toEqual([
      "msg-old",
      "msg-a1",
      "msg-user",
      "memory",
      "msg-a2",
      "msg-t1",
    ]);

    // A freshly built tool-loop request (history did not retain the injected
    // message) still anchors after the authored user message.
    const rebuiltMessages = [
      oldUser,
      earlierAssistant,
      currentUser,
      { id: "msg-a2", role: "assistant", content: [{ type: "text", text: "continuing" }] },
      { id: "msg-t1", role: "tool", content: [] },
    ];
    await hooks.get("context")!(createContextEvent("ses-msg", rebuiltMessages));
    expect(rebuiltMessages.map((message: any) => message.id ?? "memory")).toEqual([
      "msg-old",
      "msg-a1",
      "msg-user",
      "memory",
      "msg-a2",
      "msg-t1",
    ]);
    await cleanup();
  });

  it("falls back to the last user message or appends when the message id is unavailable", async () => {
    const hooks = new Map<string, Hook>();
    const chatCalls: Array<{ input: any; output: any }> = [];
    const injectedText = "<memory_context>\nfallback memory\n</memory_context>";
    const cleanup = await registerMemoryPlugin(
      createAdapterHost(hooks),
      createTestRuntime(
        {
          enabled: () => true,
          refreshOnPrompt: () => false,
          injectionTarget: () => "message",
          capturePrompt: async () => true,
          load: async () => injectedText,
        },
        chatCalls
      )
    );

    // No prompt hook ran, so there is no stored message id.
    const fallbackMessages: any[] = [
      { id: "u-old", role: "user", content: [{ type: "text", text: "old" }] },
      { id: "a-1", role: "assistant", content: [{ type: "text", text: "reply" }] },
      { id: "u-last", role: "user", content: [{ type: "text", text: "latest" }] },
      { id: "a-2", role: "assistant", content: [{ type: "text", text: "working" }] },
      { id: "t-1", role: "tool", content: [] },
    ];
    await hooks.get("context")!(createContextEvent("ses-fallback", fallbackMessages));
    expect(fallbackMessages.map((message: any) => message.id ?? "memory")).toEqual([
      "u-old",
      "a-1",
      "u-last",
      "memory",
      "a-2",
      "t-1",
    ]);

    // A stored prompt message id that is absent from the request also falls
    // back to the last role=user message.
    await hooks.get("prompt")!({
      sessionID: "ses-stale",
      messageID: "msg-stale",
      prompt: { text: "stale id" },
    });
    const staleMessages: any[] = [
      { id: "u-old", role: "user", content: [{ type: "text", text: "old" }] },
      { id: "a-1", role: "assistant", content: [{ type: "text", text: "reply" }] },
      { id: "u-last", role: "user", content: [{ type: "text", text: "latest" }] },
    ];
    await hooks.get("context")!(createContextEvent("ses-stale", staleMessages));
    expect(staleMessages.map((message: any) => message.id ?? "memory")).toEqual([
      "u-old",
      "a-1",
      "u-last",
      "memory",
    ]);

    // With no user messages at all, append to the end.
    const noUserMessages: any[] = [
      { id: "a-only", role: "assistant", content: [{ type: "text", text: "reply" }] },
      { id: "t-only", role: "tool", content: [] },
    ];
    const noUserEvent = createContextEvent("ses-no-user", noUserMessages);
    await hooks.get("context")!(noUserEvent);
    expect(noUserMessages.map((message: any) => message.id ?? "memory")).toEqual([
      "a-only",
      "t-only",
      "memory",
    ]);
    expect(noUserEvent.system).toEqual([]);
    await cleanup();
  });

  it("prefers the prompt messageID anchor over the last user message", async () => {
    const hooks = new Map<string, Hook>();
    const chatCalls: Array<{ input: any; output: any }> = [];
    const injectedText = "<memory_context>\nauthored id memory\n</memory_context>";
    const cleanup = await registerMemoryPlugin(
      createAdapterHost(hooks),
      createTestRuntime(
        {
          enabled: () => true,
          refreshOnPrompt: () => false,
          injectionTarget: () => "message",
          capturePrompt: async () => true,
          load: async () => injectedText,
        },
        chatCalls
      )
    );

    await hooks.get("prompt")!({
      sessionID: "ses-authored",
      messageID: "msg-authored",
      prompt: { text: "authored prompt" },
    });
    const messages: any[] = [
      { id: "msg-old", role: "user", content: [{ type: "text", text: "old" }] },
      { id: "msg-authored", role: "user", content: [{ type: "text", text: "authored" }] },
      { id: "msg-later-user", role: "user", content: [{ type: "text", text: "different" }] },
      { id: "msg-assistant", role: "assistant", content: [{ type: "text", text: "reply" }] },
    ];
    const event = createContextEvent("ses-authored", messages);
    await hooks.get("context")!(event);
    expect(event.system).toEqual([]);
    expect(messages.map((message: any) => message.id ?? "memory")).toEqual([
      "msg-old",
      "msg-authored",
      "memory",
      "msg-later-user",
      "msg-assistant",
    ]);
    expect(messages[2]).toEqual({
      role: "user",
      content: [{ type: "text", text: injectedText }],
    });
    await cleanup();
  });

  it("skips message injection when the context is empty, suppressed, or disabled", async () => {
    const hooks = new Map<string, Hook>();
    const chatCalls: Array<{ input: any; output: any }> = [];
    let enabled = true;
    let captured = true;
    let injectedText = "";
    const cleanup = await registerMemoryPlugin(
      createAdapterHost(hooks),
      createTestRuntime(
        {
          enabled: () => enabled,
          refreshOnPrompt: () => false,
          injectionTarget: () => "message",
          capturePrompt: async () => captured,
          load: async () => injectedText,
        },
        chatCalls
      )
    );

    // Empty context injects nothing.
    await hooks.get("prompt")!({
      sessionID: "ses-empty",
      messageID: "m-empty",
      prompt: { text: "empty context" },
    });
    const emptyMessages = [{ id: "m-empty", role: "user", content: [] }];
    const emptyEvent = createContextEvent("ses-empty", emptyMessages);
    await hooks.get("context")!(emptyEvent);
    expect(emptyEvent.system).toEqual([]);
    expect(emptyMessages).toHaveLength(1);
    expect(chatCalls.at(-1)?.output).toBe(emptyEvent);

    // Suppressed turns do not inject, even with a cached session context.
    injectedText = "<memory_context>cached memory</memory_context>";
    await hooks.get("prompt")!({
      sessionID: "ses-suppressed",
      messageID: "m-ok-1",
      prompt: { text: "first" },
    });
    const firstMessages = [{ id: "m-ok-1", role: "user", content: [] }];
    await hooks.get("context")!(createContextEvent("ses-suppressed", firstMessages));
    expect(firstMessages).toHaveLength(2);

    captured = false;
    await hooks.get("prompt")!({
      sessionID: "ses-suppressed",
      messageID: "m-suppressed",
      prompt: { text: "# User Profile Analysis" },
    });
    const suppressedMessages = [{ id: "m-suppressed", role: "user", content: [] }];
    const suppressedEvent = createContextEvent("ses-suppressed", suppressedMessages);
    await hooks.get("context")!(suppressedEvent);
    expect(suppressedEvent.system).toEqual([]);
    expect(suppressedMessages).toHaveLength(1);

    captured = true;
    await hooks.get("prompt")!({
      sessionID: "ses-suppressed",
      messageID: "m-ok-2",
      prompt: { text: "back" },
    });
    const resumedMessages = [{ id: "m-ok-2", role: "user", content: [] }];
    await hooks.get("context")!(createContextEvent("ses-suppressed", resumedMessages));
    expect(resumedMessages).toHaveLength(2);
    expect(resumedMessages[1]).toEqual({
      role: "user",
      content: [{ type: "text", text: injectedText }],
    });

    // Disabled mode clears cached contexts and injects nothing.
    enabled = false;
    const disabledMessages = [{ id: "m-disabled", role: "user", content: [] }];
    const disabledEvent = createContextEvent("ses-suppressed", disabledMessages);
    await hooks.get("context")!(disabledEvent);
    expect(disabledEvent.system).toEqual([]);
    expect(disabledMessages).toHaveLength(1);
    expect(chatCalls.at(-1)?.input.message).toEqual({ id: "m-ok-2" });
    await cleanup();
  });

  it("clears prior injected messages on message-target state transitions", async () => {
    const hooks = new Map<string, Hook>();
    const chatCalls: Array<{ input: any; output: any }> = [];
    let enabled = true;
    let captured = true;
    let refresh = false;
    let injectedText = "<memory_context>cached memory</memory_context>";
    let target: "system" | "message" = "message";
    const cleanup = await registerMemoryPlugin(
      createAdapterHost(hooks),
      createTestRuntime(
        {
          enabled: () => enabled,
          refreshOnPrompt: () => refresh,
          injectionTarget: () => target,
          capturePrompt: async () => captured,
          load: async () => injectedText,
        },
        chatCalls
      )
    );

    async function injectedArray(sessionID: string, messageID: string) {
      await hooks.get("prompt")!({
        sessionID,
        messageID,
        prompt: { text: "prompt " + messageID },
      });
      const messages: any[] = [
        { id: messageID, role: "user", content: [{ type: "text", text: "hello" }] },
      ];
      const event = createContextEvent(sessionID, messages);
      await hooks.get("context")!(event);
      expect(event.system).toEqual([]);
      expect(messages).toHaveLength(2);
      expect(messages[1]).toEqual({
        role: "user",
        content: [{ type: "text", text: injectedText }],
      });
      return { messages, event };
    }

    // message -> disabled
    const disabled = await injectedArray("ses-disabled-2", "m-disabled-1");
    enabled = false;
    await hooks.get("context")!(disabled.event);
    expect(disabled.messages).toHaveLength(1);
    expect(disabled.messages[0].id).toBe("m-disabled-1");
    expect(disabled.event.system).toEqual([]);
    enabled = true;

    // message -> suppressed
    const suppressed = await injectedArray("ses-suppressed-2", "m-suppressed-1");
    captured = false;
    await hooks.get("prompt")!({
      sessionID: "ses-suppressed-2",
      messageID: "m-suppressed-2",
      prompt: { text: "# User Profile Analysis" },
    });
    await hooks.get("context")!(suppressed.event);
    expect(suppressed.messages).toHaveLength(1);
    expect(suppressed.messages[0].id).toBe("m-suppressed-1");
    expect(suppressed.event.system).toEqual([]);
    captured = true;

    // message -> empty
    const empty = await injectedArray("ses-empty-2", "m-empty-1");
    injectedText = "";
    refresh = true;
    await hooks.get("prompt")!({
      sessionID: "ses-empty-2",
      messageID: "m-empty-2",
      prompt: { text: "empty reload" },
    });
    await hooks.get("context")!(empty.event);
    expect(empty.messages).toHaveLength(1);
    expect(empty.messages[0].id).toBe("m-empty-1");
    expect(empty.event.system).toEqual([]);
    refresh = false;
    injectedText = "<memory_context>cached memory</memory_context>";

    // message -> system
    const switched = await injectedArray("ses-switched", "m-switched-1");
    target = "system";
    await hooks.get("context")!(switched.event);
    expect(switched.messages).toHaveLength(1);
    expect(switched.messages[0].id).toBe("m-switched-1");
    expect(switched.event.system).toEqual([{ type: "text", text: injectedText }]);
    target = "message";

    await cleanup();
  });

  it("message-append 按轮次追加且全文相同不新增块", async () => {
    const hooks = new Map<string, Hook>();
    const chatCalls: Array<{ input: any; output: any }> = [];
    const memoryText = (label: string) => `<memory_context>\n${label}\n</memory_context>`;
    let currentText = memoryText("M1");
    const cleanup = await registerMemoryPlugin(
      createAdapterHost(hooks),
      createTestRuntime(
        {
          enabled: () => true,
          refreshOnPrompt: () => true,
          injectionTarget: () => "message-append",
          capturePrompt: async () => true,
          load: async () => currentText,
        },
        chatCalls
      )
    );

    const ids = (messages: any[]) => messages.map((message: any) => message.id ?? "memory");
    const u1 = { id: "u1", role: "user", content: [{ type: "text", text: "one" }] };
    const a1 = { id: "a1", role: "assistant", content: [{ type: "text", text: "reply 1" }] };
    const u2 = { id: "u2", role: "user", content: [{ type: "text", text: "two" }] };
    const a2 = { id: "a2", role: "assistant", content: [{ type: "text", text: "reply 2" }] };
    const u3 = { id: "u3", role: "user", content: [{ type: "text", text: "three" }] };
    const a3 = { id: "a3", role: "assistant", content: [{ type: "text", text: "reply 3" }] };
    const t3 = { id: "t3", role: "tool", content: [] };
    const u4 = { id: "u4", role: "user", content: [{ type: "text", text: "four" }] };
    const a4 = { id: "a4", role: "assistant", content: [{ type: "text", text: "reply 4" }] };
    const u5 = { id: "u5", role: "user", content: [{ type: "text", text: "five" }] };
    const a5 = { id: "a5", role: "assistant", content: [{ type: "text", text: "reply 5" }] };
    const u6 = { id: "u6", role: "user", content: [{ type: "text", text: "six" }] };

    // R1: [U1, M1]
    await hooks.get("prompt")!({
      sessionID: "ses-append",
      messageID: "u1",
      prompt: { text: "one" },
    });
    const r1: any[] = [u1];
    const r1Event = createContextEvent("ses-append", r1);
    await hooks.get("context")!(r1Event);
    expect(r1Event.system).toEqual([]);
    expect(ids(r1)).toEqual(["u1", "memory"]);
    expect(r1[1]).toEqual({
      role: "user",
      content: [{ type: "text", text: memoryText("M1") }],
    });

    // R2 changed: [U1, M1, A1, U2, M2]
    currentText = memoryText("M2");
    await hooks.get("prompt")!({
      sessionID: "ses-append",
      messageID: "u2",
      prompt: { text: "two" },
    });
    const r2: any[] = [u1, a1, u2];
    await hooks.get("context")!(createContextEvent("ses-append", r2));
    expect(ids(r2)).toEqual(["u1", "memory", "a1", "u2", "memory"]);
    expect(r2[1]).toEqual({
      role: "user",
      content: [{ type: "text", text: memoryText("M1") }],
    });
    expect(r2[4]).toEqual({
      role: "user",
      content: [{ type: "text", text: memoryText("M2") }],
    });

    // R3 adjacent same as last block: [U1, M1, A1, U2, M2, A2, U3]
    await hooks.get("prompt")!({
      sessionID: "ses-append",
      messageID: "u3",
      prompt: { text: "three" },
    });
    const r3: any[] = [u1, a1, u2, a2, u3];
    await hooks.get("context")!(createContextEvent("ses-append", r3));
    expect(ids(r3)).toEqual(["u1", "memory", "a1", "u2", "memory", "a2", "u3"]);
    expect(r3[1]).toEqual({
      role: "user",
      content: [{ type: "text", text: memoryText("M1") }],
    });
    expect(r3[4]).toEqual({
      role: "user",
      content: [{ type: "text", text: memoryText("M2") }],
    });

    // Same-authored-turn tool steps and same-array re-entry never duplicate or
    // append records; old blocks keep their original anchors and text.
    r3.push(a3, t3);
    await hooks.get("context")!(createContextEvent("ses-append", r3));
    expect(ids(r3)).toEqual(["u1", "memory", "a1", "u2", "memory", "a2", "u3", "a3", "t3"]);
    const rebuiltStep: any[] = [u1, a1, u2, a2, u3, a3, t3];
    await hooks.get("context")!(createContextEvent("ses-append", rebuiltStep));
    expect(ids(rebuiltStep)).toEqual(ids(r3));
    expect(rebuiltStep[1]).toEqual(r3[1]);
    expect(rebuiltStep[4]).toEqual(r3[4]);

    // A -> B -> A: non-adjacent exact duplicate is skipped, old blocks stay.
    currentText = memoryText("M1");
    await hooks.get("prompt")!({
      sessionID: "ses-append",
      messageID: "u4",
      prompt: { text: "four" },
    });
    const r4: any[] = [u1, a1, u2, a2, u3, a3, t3, u4];
    await hooks.get("context")!(createContextEvent("ses-append", r4));
    expect(ids(r4)).toEqual(["u1", "memory", "a1", "u2", "memory", "a2", "u3", "a3", "t3", "u4"]);
    expect(r4[1]).toEqual({
      role: "user",
      content: [{ type: "text", text: memoryText("M1") }],
    });
    expect(r4[4]).toEqual({
      role: "user",
      content: [{ type: "text", text: memoryText("M2") }],
    });

    // A -> B -> A -> B: still only the first two blocks.
    currentText = memoryText("M2");
    await hooks.get("prompt")!({
      sessionID: "ses-append",
      messageID: "u5",
      prompt: { text: "five" },
    });
    const r5: any[] = [u1, a1, u2, a2, u3, a3, t3, u4, a4, u5];
    await hooks.get("context")!(createContextEvent("ses-append", r5));
    expect(ids(r5)).toEqual([
      "u1",
      "memory",
      "a1",
      "u2",
      "memory",
      "a2",
      "u3",
      "a3",
      "t3",
      "u4",
      "a4",
      "u5",
    ]);
    expect(r5[1]).toEqual(r4[1]);
    expect(r5[4]).toEqual(r4[4]);

    // Any actual text difference, even one character, still appends a new block.
    currentText = memoryText("M2") + "!";
    await hooks.get("prompt")!({
      sessionID: "ses-append",
      messageID: "u6",
      prompt: { text: "six" },
    });
    const r6: any[] = [u1, a1, u2, a2, u3, a3, t3, u4, a4, u5, a5, u6];
    await hooks.get("context")!(createContextEvent("ses-append", r6));
    expect(ids(r6)).toEqual([
      "u1",
      "memory",
      "a1",
      "u2",
      "memory",
      "a2",
      "u3",
      "a3",
      "t3",
      "u4",
      "a4",
      "u5",
      "a5",
      "u6",
      "memory",
    ]);
    expect(r6[1]).toEqual(r4[1]);
    expect(r6[4]).toEqual(r4[4]);
    expect(r6[14]).toEqual({
      role: "user",
      content: [{ type: "text", text: memoryText("M2") + "!" }],
    });

    // Session dedupe is isolated: another session may append M1 independently.
    currentText = memoryText("M1");
    await hooks.get("prompt")!({
      sessionID: "ses-append-other",
      messageID: "o1",
      prompt: { text: "other" },
    });
    const otherMessages: any[] = [
      { id: "o1", role: "user", content: [{ type: "text", text: "other" }] },
    ];
    await hooks.get("context")!(createContextEvent("ses-append-other", otherMessages));
    expect(ids(otherMessages)).toEqual(["o1", "memory"]);
    expect(otherMessages[1]).toEqual({
      role: "user",
      content: [{ type: "text", text: memoryText("M1") }],
    });
    await cleanup();
  });

  it("message-append 记录可区分 skip-same 与 skip-duplicate 且不写正文", async () => {
    const hooks = new Map<string, Hook>();
    const logDir = mkdtempSync(join(tmpdir(), "opencode-mem-append-log-"));
    const logFile = join(logDir, "test.log");
    const previousLogFile = process.env.OPENCODE_MEM_LOG_FILE;
    process.env.OPENCODE_MEM_LOG_FILE = logFile;
    const bodyA = "DO_NOT_LOG_ALPHA_<memory_context>";
    const bodyB = "DO_NOT_LOG_BETA_<memory_context>";
    let currentText = bodyA;
    let captured = true;
    let cleanup: (() => Promise<void>) | undefined;
    try {
      cleanup = await registerMemoryPlugin(
        createAdapterHost(hooks),
        createTestRuntime(
          {
            enabled: () => true,
            refreshOnPrompt: () => true,
            injectionTarget: () => "message-append",
            capturePrompt: async () => captured,
            load: async () => currentText,
          },
          []
        )
      );

      const prompt = (messageID: string, text = messageID) =>
        hooks.get("prompt")!({
          sessionID: "ses-append-log",
          messageID,
          prompt: { text },
        });

      currentText = bodyA;
      await prompt("l-u1");
      await prompt("l-u2");
      currentText = bodyB;
      await prompt("l-u3");
      currentText = bodyA;
      await prompt("l-u4");
      currentText = bodyB;
      await prompt("l-u5");
      currentText = "";
      await prompt("l-empty");

      const marker = "] V2 message-append decision: ";
      const parse = (content: string) =>
        content.split("\n").flatMap((line) => {
          const index = line.indexOf(marker);
          if (index === -1) return [];
          return [JSON.parse(line.slice(index + marker.length))];
        });

      const messages: any[] = [
        { id: "l-u1", role: "user", content: [] },
        { id: "l-u2", role: "user", content: [] },
        { id: "l-u3", role: "user", content: [] },
        { id: "l-u4", role: "user", content: [] },
        { id: "l-u5", role: "user", content: [] },
      ];
      const beforeContext = parse(readFileSync(logFile, "utf8"));
      await hooks.get("context")!(createContextEvent("ses-append-log", messages));
      await hooks.get("context")!(createContextEvent("ses-append-log", messages));
      // Context rebuilds and repeated array entry do not add decision logs.
      expect(parse(readFileSync(logFile, "utf8"))).toEqual(beforeContext);

      captured = false;
      await prompt("l-suppressed");
      captured = true;

      const raw = readFileSync(logFile, "utf8");
      expect(raw).not.toContain(bodyA);
      expect(raw).not.toContain(bodyB);

      const entries = parse(raw);
      const hash = (text: string) => createHash("sha256").update(text).digest("hex");
      const recordDecisions = new Set(["append", "skip-same", "skip-duplicate"]);
      const recordEntries = entries.filter(
        (entry) => entry.sessionID === "ses-append-log" && recordDecisions.has(entry.decision)
      );
      expect(recordEntries.map((entry) => entry.decision)).toEqual([
        "append",
        "skip-same",
        "append",
        "skip-duplicate",
        "skip-same",
      ]);
      expect(recordEntries[0]).toEqual({
        sessionID: "ses-append-log",
        decision: "append",
        recallHash: hash(bodyA),
        recallChars: bodyA.length,
        blockCount: 1,
        cumulativeChars: bodyA.length,
        anchorMessageID: "l-u1",
      });
      expect(recordEntries[1]).toEqual({
        sessionID: "ses-append-log",
        decision: "skip-same",
        recallHash: hash(bodyA),
        recallChars: bodyA.length,
        blockCount: 1,
        cumulativeChars: bodyA.length,
        anchorMessageID: "l-u2",
        matchedAnchorMessageID: "l-u1",
      });
      expect(recordEntries[2]).toEqual({
        sessionID: "ses-append-log",
        decision: "append",
        recallHash: hash(bodyB),
        recallChars: bodyB.length,
        blockCount: 2,
        cumulativeChars: bodyA.length + bodyB.length,
        anchorMessageID: "l-u3",
      });
      expect(recordEntries[3]).toEqual({
        sessionID: "ses-append-log",
        decision: "skip-duplicate",
        recallHash: hash(bodyA),
        recallChars: bodyA.length,
        blockCount: 2,
        cumulativeChars: bodyA.length + bodyB.length,
        anchorMessageID: "l-u4",
        matchedAnchorMessageID: "l-u1",
        duplicateOfAnchor: "l-u1",
      });
      expect(recordEntries[4]).toEqual({
        sessionID: "ses-append-log",
        decision: "skip-same",
        recallHash: hash(bodyB),
        recallChars: bodyB.length,
        blockCount: 2,
        cumulativeChars: bodyA.length + bodyB.length,
        anchorMessageID: "l-u5",
        matchedAnchorMessageID: "l-u3",
      });
      const skipEmpty = entries.find(
        (entry) => entry.sessionID === "ses-append-log" && entry.decision === "skip-empty"
      );
      expect(skipEmpty).toMatchObject({
        recallHash: hash(""),
        recallChars: 0,
        blockCount: 2,
        cumulativeChars: bodyA.length + bodyB.length,
        anchorMessageID: "l-empty",
      });
      const skipSuppressed = entries.find(
        (entry) => entry.sessionID === "ses-append-log" && entry.decision === "skip-suppressed"
      );
      expect(skipSuppressed).toMatchObject({
        blockCount: 2,
        cumulativeChars: bodyA.length + bodyB.length,
        anchorMessageID: "l-suppressed",
      });
      expect(JSON.stringify(entries)).not.toContain(bodyA);
      expect(JSON.stringify(entries)).not.toContain(bodyB);
    } finally {
      await cleanup?.();
      if (previousLogFile === undefined) delete process.env.OPENCODE_MEM_LOG_FILE;
      else process.env.OPENCODE_MEM_LOG_FILE = previousLogFile;
      rmSync(logDir, { recursive: true, force: true });
    }
  });

  it("message-append 在 suppressed、disabled 时清理且不暴露历史块", async () => {
    const hooks = new Map<string, Hook>();
    const chatCalls: Array<{ input: any; output: any }> = [];
    let enabled = true;
    let captured = true;
    const memoryText = "<memory_context>\nsticky memory\n</memory_context>";
    const cleanup = await registerMemoryPlugin(
      createAdapterHost(hooks),
      createTestRuntime(
        {
          enabled: () => enabled,
          refreshOnPrompt: () => true,
          injectionTarget: () => "message-append",
          capturePrompt: async () => captured,
          load: async () => memoryText,
        },
        chatCalls
      )
    );

    const ids = (messages: any[]) => messages.map((message: any) => message.id ?? "memory");
    const u1 = { id: "u1", role: "user", content: [{ type: "text", text: "one" }] };
    const a1 = { id: "a1", role: "assistant", content: [{ type: "text", text: "reply" }] };
    const u2 = { id: "u2", role: "user", content: [{ type: "text", text: "two" }] };
    const a2 = { id: "a2", role: "assistant", content: [{ type: "text", text: "reply 2" }] };
    const u3 = { id: "u3", role: "user", content: [{ type: "text", text: "three" }] };
    const a3 = { id: "a3", role: "assistant", content: [{ type: "text", text: "reply 3" }] };
    const u4 = { id: "u4", role: "user", content: [{ type: "text", text: "four" }] };

    await hooks.get("prompt")!({
      sessionID: "ses-overlay",
      messageID: "u1",
      prompt: { text: "one" },
    });
    const carried: any[] = [u1];
    const firstEvent = createContextEvent("ses-overlay", carried);
    await hooks.get("context")!(firstEvent);
    expect(ids(carried)).toEqual(["u1", "memory"]);

    // Suppressed prompt: no new record and no historical memory exposed, even
    // when re-entering an array that still carries our prior injected message.
    captured = false;
    await hooks.get("prompt")!({
      sessionID: "ses-overlay",
      messageID: "u2",
      prompt: { text: "# User Profile Analysis" },
    });
    carried.push(a1, u2);
    const suppressedEvent = createContextEvent("ses-overlay", carried);
    await hooks.get("context")!(suppressedEvent);
    expect(suppressedEvent.system).toEqual([]);
    expect(ids(carried)).toEqual(["u1", "a1", "u2"]);

    captured = true;
    await hooks.get("prompt")!({
      sessionID: "ses-overlay",
      messageID: "u3",
      prompt: { text: "three" },
    });
    const resumed: any[] = [u1, a1, u2, a2, u3];
    await hooks.get("context")!(createContextEvent("ses-overlay", resumed));
    expect(ids(resumed)).toEqual(["u1", "memory", "a1", "u2", "a2", "u3"]);

    // Disabled clears overlay records and removes existing injected messages.
    enabled = false;
    await hooks.get("context")!(createContextEvent("ses-overlay", resumed));
    expect(ids(resumed)).toEqual(["u1", "a1", "u2", "a2", "u3"]);

    enabled = true;
    const afterReenable: any[] = [u1, a1, u2, a2, u3, a3];
    await hooks.get("context")!(createContextEvent("ses-overlay", afterReenable));
    expect(ids(afterReenable)).toEqual(["u1", "a1", "u2", "a2", "u3", "a3"]);

    await hooks.get("prompt")!({
      sessionID: "ses-overlay",
      messageID: "u4",
      prompt: { text: "four" },
    });
    const freshTurn: any[] = [u1, a1, u2, a2, u3, a3, u4];
    await hooks.get("context")!(createContextEvent("ses-overlay", freshTurn));
    expect(ids(freshTurn)).toEqual(["u1", "a1", "u2", "a2", "u3", "a3", "u4", "memory"]);
    await cleanup();
  });

  it("message-append 在该 session compaction 后清理记录且不影响其他 session", async () => {
    const hooks = new Map<string, Hook>();
    let nextEvent!: (event: any) => void;
    let handled!: () => void;
    const ctx = {
      location: { directory: "/workspace/project" },
      tool: { transform: async () => {} },
      session: {
        hook: async (name: string, callback: Hook) => {
          hooks.set(name, callback);
        },
      },
      event: {
        async *subscribe({ signal }: { signal: AbortSignal }) {
          while (!signal.aborted) {
            const event = await new Promise<any>((resolve) => {
              nextEvent = resolve;
              signal.addEventListener("abort", () => resolve(null), { once: true });
            });
            if (event) yield event;
            handled();
          }
        },
      },
    } as any;
    const memoryText = "<memory_context>\ncompaction memory\n</memory_context>";
    const cleanup = await registerMemoryPlugin(
      ctx,
      createTestRuntime(
        {
          enabled: () => true,
          refreshOnPrompt: () => true,
          injectionTarget: () => "message-append",
          capturePrompt: async () => true,
          load: async () => memoryText,
        },
        []
      )
    );

    const ids = (messages: any[]) => messages.map((message: any) => message.id ?? "memory");
    const u = (id: string) => ({
      id,
      role: "user",
      content: [{ type: "text", text: id }],
    });
    const a = (id: string) => ({ id, role: "assistant", content: [] });

    await hooks.get("prompt")!({
      sessionID: "ses-compact",
      messageID: "c-u1",
      prompt: { text: "compact one" },
    });
    await hooks.get("context")!(createContextEvent("ses-compact", [u("c-u1")]));
    await hooks.get("prompt")!({
      sessionID: "ses-other",
      messageID: "o-u1",
      prompt: { text: "other one" },
    });
    const otherMessages: any[] = [u("o-u1")];
    await hooks.get("context")!(createContextEvent("ses-other", otherMessages));
    expect(ids(otherMessages)).toEqual(["o-u1", "memory"]);

    const completed = new Promise<void>((resolve) => {
      handled = resolve;
    });
    nextEvent({
      type: "session.compaction.ended",
      location: { directory: "/workspace/project" },
      data: { sessionID: "ses-compact" },
    });
    await completed;

    const afterCompact: any[] = [u("c-u1"), a("c-a1"), u("c-u2")];
    await hooks.get("context")!(createContextEvent("ses-compact", afterCompact));
    expect(ids(afterCompact)).toEqual(["c-u1", "c-a1", "c-u2"]);

    await hooks.get("prompt")!({
      sessionID: "ses-compact",
      messageID: "c-u3",
      prompt: { text: "compact three" },
    });
    const freshCompact: any[] = [u("c-u1"), a("c-a1"), u("c-u2"), a("c-a2"), u("c-u3")];
    await hooks.get("context")!(createContextEvent("ses-compact", freshCompact));
    expect(ids(freshCompact)).toEqual(["c-u1", "c-a1", "c-u2", "c-a2", "c-u3", "memory"]);

    const otherAfter: any[] = [u("o-u1"), a("o-a1")];
    await hooks.get("context")!(createContextEvent("ses-other", otherAfter));
    expect(ids(otherAfter)).toEqual(["o-u1", "memory", "o-a1"]);
    await cleanup();
  });

  it("message-append 在 live-compact 压缩结束后保留记录并透传 metadata", async () => {
    const hooks = new Map<string, Hook>();
    let nextEvent!: (event: any) => void;
    let handled!: () => void;
    const ctx = {
      location: { directory: "/workspace/project" },
      tool: { transform: async () => {} },
      session: {
        hook: async (name: string, callback: Hook) => {
          hooks.set(name, callback);
        },
      },
      event: {
        async *subscribe({ signal }: { signal: AbortSignal }) {
          while (!signal.aborted) {
            const event = await new Promise<any>((resolve) => {
              nextEvent = resolve;
              signal.addEventListener("abort", () => resolve(null), { once: true });
            });
            if (event) yield event;
            handled();
          }
        },
      },
    } as any;
    const memoryText = "<memory_context>\nlive compact memory\n</memory_context>";
    const receivedEvents: any[] = [];
    const runtime = createTestRuntime(
      {
        enabled: () => true,
        refreshOnPrompt: () => true,
        injectionTarget: () => "message-append",
        capturePrompt: async () => true,
        load: async () => memoryText,
      },
      []
    );
    runtime.handleEvent = async ({ event }: { event: any }) => {
      receivedEvents.push(event);
    };
    const cleanup = await registerMemoryPlugin(ctx, runtime);
    const ids = (messages: any[]) => messages.map((message: any) => message.id ?? "memory");
    const u = (id: string) => ({
      id,
      role: "user",
      content: [{ type: "text", text: id }],
    });
    const a = (id: string) => ({ id, role: "assistant", content: [] });

    await hooks.get("prompt")!({
      sessionID: "ses-live",
      messageID: "l-u1",
      prompt: { text: "one" },
    });
    const first: any[] = [u("l-u1")];
    await hooks.get("context")!(createContextEvent("ses-live", first));
    expect(ids(first)).toEqual(["l-u1", "memory"]);

    async function emitCompaction(metadata?: Record<string, unknown>) {
      const completed = new Promise<void>((resolve) => {
        handled = resolve;
      });
      nextEvent({
        type: "session.compaction.ended",
        location: { directory: "/workspace/project" },
        data: { sessionID: "ses-live" },
        ...(metadata ? { metadata } : {}),
      });
      await completed;
    }

    await emitCompaction({ liveCompact: "replacement-v1" });
    const afterV1: any[] = [u("l-u1"), a("l-a1")];
    await hooks.get("context")!(createContextEvent("ses-live", afterV1));
    expect(ids(afterV1)).toEqual(["l-u1", "memory", "l-a1"]);

    await emitCompaction({ liveCompact: "replacement-noop" });
    const afterNoop: any[] = [u("l-u1"), a("l-a1"), a("l-a2")];
    await hooks.get("context")!(createContextEvent("ses-live", afterNoop));
    expect(ids(afterNoop)).toEqual(["l-u1", "memory", "l-a1", "l-a2"]);
    expect(receivedEvents.map((event) => event.metadata?.liveCompact)).toEqual([
      "replacement-v1",
      "replacement-noop",
    ]);

    await emitCompaction();
    const afterOrdinary: any[] = [u("l-u1"), a("l-a1"), a("l-a2")];
    await hooks.get("context")!(createContextEvent("ses-live", afterOrdinary));
    expect(ids(afterOrdinary)).toEqual(["l-u1", "l-a1", "l-a2"]);

    await hooks.get("prompt")!({
      sessionID: "ses-live",
      messageID: "l-u2",
      prompt: { text: "two" },
    });
    const fresh: any[] = [u("l-u1"), a("l-a1"), a("l-a2"), u("l-u2")];
    await hooks.get("context")!(createContextEvent("ses-live", fresh));
    expect(ids(fresh)).toEqual(["l-u1", "l-a1", "l-a2", "l-u2", "memory"]);
    expect(receivedEvents.at(-1)?.metadata).toBeUndefined();
    await cleanup();
  });

  it("message-append 缺锚点不移动旧块，缺 messageID 不伪造锚点", async () => {
    const hooks = new Map<string, Hook>();
    const memoryText = (label: string) => `<memory_context>\n${label}\n</memory_context>`;
    let currentText = memoryText("M1");
    const cleanup = await registerMemoryPlugin(
      createAdapterHost(hooks),
      createTestRuntime(
        {
          enabled: () => true,
          refreshOnPrompt: () => true,
          injectionTarget: () => "message-append",
          capturePrompt: async () => true,
          load: async () => currentText,
        },
        []
      )
    );
    const ids = (messages: any[]) => messages.map((message: any) => message.id ?? "memory");
    const u = (id: string) => ({
      id,
      role: "user",
      content: [{ type: "text", text: id }],
    });
    const a = (id: string) => ({ id, role: "assistant", content: [] });

    await hooks.get("prompt")!({
      sessionID: "ses-anchor",
      messageID: "u1",
      prompt: { text: "one" },
    });
    const first: any[] = [u("u1")];
    await hooks.get("context")!(createContextEvent("ses-anchor", first));
    expect(ids(first)).toEqual(["u1", "memory"]);

    currentText = memoryText("M2");
    await hooks.get("prompt")!({
      sessionID: "ses-anchor",
      messageID: "u2",
      prompt: { text: "two" },
    });

    // Missing U1: M1 is skipped rather than moved; M2 stays after U2.
    const missingOld: any[] = [a("a1"), u("u2")];
    await hooks.get("context")!(createContextEvent("ses-anchor", missingOld));
    expect(ids(missingOld)).toEqual(["a1", "u2", "memory"]);
    expect(missingOld[2]).toEqual({
      role: "user",
      content: [{ type: "text", text: memoryText("M2") }],
    });

    // Missing U2: M2 is skipped rather than appended at the end.
    const missingCurrent: any[] = [u("u1"), a("a1"), a("a2")];
    await hooks.get("context")!(createContextEvent("ses-anchor", missingCurrent));
    expect(ids(missingCurrent)).toEqual(["u1", "memory", "a1", "a2"]);
    expect(missingCurrent[1]).toEqual({
      role: "user",
      content: [{ type: "text", text: memoryText("M1") }],
    });

    // No anchors at all: never move blocks to the end.
    const noUser: any[] = [a("a1"), { id: "t1", role: "tool", content: [] }];
    await hooks.get("context")!(createContextEvent("ses-anchor", noUser));
    expect(ids(noUser)).toEqual(["a1", "t1"]);

    // Missing prompt messageID: do not record or forge an anchor.
    await hooks.get("prompt")!({
      sessionID: "ses-no-id",
      messageID: undefined,
      prompt: { text: "no id" },
    });
    const noId: any[] = [u("n1")];
    const noIdEvent = createContextEvent("ses-no-id", noId);
    await hooks.get("context")!(noIdEvent);
    expect(noIdEvent.system).toEqual([]);
    expect(ids(noId)).toEqual(["n1"]);

    await hooks.get("prompt")!({
      sessionID: "ses-no-id",
      messageID: "n2",
      prompt: { text: "with id" },
    });
    const withId: any[] = [u("n1"), a("n-a1"), u("n2")];
    await hooks.get("context")!(createContextEvent("ses-no-id", withId));
    expect(ids(withId)).toEqual(["n1", "n-a1", "n2", "memory"]);
    await cleanup();
  });

  it("message-append 冷启动无锚点跳过注入，新进程 prompt 后可靠追加", async () => {
    const hooks = new Map<string, Hook>();
    const memoryText = "<memory_context>\nfresh process memory\n</memory_context>";
    const cleanup = await registerMemoryPlugin(
      createAdapterHost(hooks),
      createTestRuntime(
        {
          enabled: () => true,
          refreshOnPrompt: () => true,
          injectionTarget: () => "message-append",
          capturePrompt: async () => true,
          load: async () => memoryText,
        },
        []
      )
    );
    const ids = (messages: any[]) => messages.map((message: any) => message.id ?? "memory");
    const coldMessages: any[] = [
      { id: "cold-u1", role: "user", content: [{ type: "text", text: "cold" }] },
      { id: "cold-a1", role: "assistant", content: [] },
    ];
    const coldEvent = createContextEvent("ses-cold-append", coldMessages);
    await hooks.get("context")!(coldEvent);
    expect(coldEvent.system).toEqual([]);
    expect(ids(coldMessages)).toEqual(["cold-u1", "cold-a1"]);

    await hooks.get("prompt")!({
      sessionID: "ses-cold-append",
      messageID: "cold-u2",
      prompt: { text: "new prompt after fresh start" },
    });
    const warmMessages: any[] = [
      ...coldMessages,
      { id: "cold-u2", role: "user", content: [{ type: "text", text: "new" }] },
    ];
    await hooks.get("context")!(createContextEvent("ses-cold-append", warmMessages));
    expect(ids(warmMessages)).toEqual(["cold-u1", "cold-a1", "cold-u2", "memory"]);
    expect(warmMessages[3]).toEqual({
      role: "user",
      content: [{ type: "text", text: memoryText }],
    });
    await cleanup();
  });
});
