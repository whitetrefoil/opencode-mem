import { describe, expect, it } from "bun:test";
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
    async function compact(directory: string) {
      const completed = new Promise<void>((resolve) => {
        handled = resolve;
      });
      nextEvent({
        type: "session.compaction.ended",
        location: { directory },
        data: { sessionID: "ses-1" },
      });
      await completed;
    }
    expect(await context("ses-1")).toEqual(["ses-1-1"]);
    expect(await context("ses-2")).toEqual(["ses-2-1"]);
    revision++;
    await compact("/other/project");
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
});
