import { isAbsolute, resolve } from "node:path";
import type { Context } from "@opencode/plugin/promise/plugin";
import { memoryToolDescription, type MemoryRuntime } from "../index.js";
import { log } from "../shared/logger.js";
import { onSkillsChanged, skillsManager } from "../skills/skills-manager.js";
import { getTags } from "../memory/tags.js";
import { eventBelongsToLocation, normalizeHostEvent, toToolResult } from "./mem-host-client.js";

const memoryInput = {
  type: "object",
  properties: {
    mode: {
      type: "string",
      enum: [
        "add",
        "search",
        "profile",
        "list",
        "forget",
        "help",
        "migrate",
        "list-shards",
        "export",
        "import",
      ],
    },
    content: { type: "string" },
    query: { type: "string" },
    tags: { type: "string" },
    type: { type: "string" },
    memoryId: { type: "string" },
    limit: { type: "number" },
    scope: { type: "string", enum: ["project", "all-projects"] },
    fromPath: { type: "string" },
    fromHash: { type: "string" },
    outputPath: { type: "string" },
    inputPath: { type: "string" },
    dryRun: { type: "boolean" },
    allowLinkedSource: { type: "boolean" },
  },
  additionalProperties: false,
} as const;

export async function registerMemoryPlugin(ctx: Context, runtime: MemoryRuntime) {
  if (typeof ctx.session?.hook !== "function") {
    throw new Error(
      "opencode-mem: OpenCode v2 session.hook is required (OpenCode v1 / incomplete host APIs are unsupported)"
    );
  }
  if (typeof ctx.event?.subscribe !== "function") {
    throw new Error(
      "opencode-mem: OpenCode v2 event.subscribe is required (OpenCode v1 / incomplete host APIs are unsupported)"
    );
  }

  const contexts = new Map<string, string>();
  const messageIDs = new Map<string, string>();
  const suppressed = new Set<string>();
  const memoryContext = runtime.memoryContext;
  /** Request-local messages injected by this adapter (weak so never retained). */
  const injectedMemoryMessages = new WeakSet<object>();

  const isInjectedMemoryMessage = (message: unknown): message is object =>
    typeof message === "object" && message !== null && injectedMemoryMessages.has(message);

  function removeInjectedMemoryMessages(messages: unknown[] | undefined): void {
    if (!Array.isArray(messages)) return;
    // Only remove messages owned by this adapter (WeakSet), never by text.
    for (let i = messages.length - 1; i >= 0; i--) {
      if (isInjectedMemoryMessage(messages[i])) messages.splice(i, 1);
    }
  }

  function injectMemoryMessage(
    messages: unknown[] | undefined,
    injected: string,
    anchorMessageID: string | undefined
  ): void {
    if (!Array.isArray(messages)) return;
    // Prior request-local memory messages are cleared by the context hook before
    // this anchoring runs, so our own role=user message cannot be mistaken for
    // the current authored prompt.
    let anchorIndex = -1;
    if (anchorMessageID !== undefined) {
      anchorIndex = messages.findIndex(
        (message) =>
          typeof message === "object" &&
          message !== null &&
          (message as { id?: unknown }).id === anchorMessageID
      );
    }
    if (anchorIndex < 0) {
      for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (
          typeof message === "object" &&
          message !== null &&
          (message as { role?: unknown }).role === "user" &&
          !isInjectedMemoryMessage(message)
        ) {
          anchorIndex = i;
          break;
        }
      }
    }
    const insertionIndex = anchorIndex >= 0 ? anchorIndex + 1 : messages.length;
    // Message content arrays are readonly on the host type, so construct the
    // whole request-local message and never forge a persisted message id.
    const memoryMessage = {
      role: "user",
      content: [{ type: "text", text: injected }],
    };
    injectedMemoryMessages.add(memoryMessage);
    messages.splice(insertionIndex, 0, memoryMessage);
  }
  /** Skill IDs last registered from opencode-mem DB (so we can remove stale ones). */
  const registeredSkillIds = new Set<string>();

  async function registerDbSkills(): Promise<void> {
    if (!ctx.skill?.transform) return;

    const projectTag = getTags(ctx.location.directory).project.tag;
    let skills: Awaited<ReturnType<typeof skillsManager.list>> = [];
    try {
      skills = await skillsManager.list({
        enabledOnly: true,
        containerTag: projectTag,
      });
    } catch (error) {
      log("Failed to load skills for OpenCode registration", { error: String(error) });
      return;
    }

    const nextIds = new Set(skills.map((skill) => skill.id));

    await ctx.skill.transform((editor) => {
      for (const id of registeredSkillIds) {
        if (!nextIds.has(id) && editor.get(id)) {
          editor.remove(id);
        }
      }

      for (const skill of skills) {
        const path = skillsManager.skillPath(skill.id);
        const absolutePath = isAbsolute(path) ? path : resolve(path);
        const payload = {
          id: skill.id,
          name: skill.name,
          description: skill.description || undefined,
          autoinvoke: skill.autoinvoke,
          path: absolutePath,
          content: skill.content,
        } as any;

        if (editor.get(skill.id)) {
          editor.update(skill.id, (entry) => {
            entry.name = payload.name;
            entry.description = payload.description;
            entry.autoinvoke = payload.autoinvoke;
            entry.path = payload.path;
            entry.content = payload.content;
          });
        } else {
          editor.add(payload);
        }
      }
    });

    registeredSkillIds.clear();
    for (const id of nextIds) registeredSkillIds.add(id);
  }

  await ctx.tool.transform((editor) =>
    editor.add({
      name: "memory",
      description: memoryToolDescription(),
      input: memoryInput as any,
      execute: async (args: any, toolContext: any) =>
        toToolResult(
          await runtime.executeMemoryTool(args, {
            sessionID: toolContext.sessionID,
            messageID: toolContext.messageID,
            agent: toolContext.agent,
            directory: ctx.location.directory,
            worktree: ctx.location.project.directory,
            abort: new AbortController().signal,
            metadata() {},
            async ask() {},
          })
        ) as any,
    } as any)
  );

  await registerDbSkills();
  const unsubscribeSkills = onSkillsChanged(() => {
    void (async () => {
      try {
        await registerDbSkills();
        await ctx.skill?.reload?.();
      } catch (error) {
        log("Failed to reload OpenCode skills after DB change", { error: String(error) });
      }
    })();
  });

  await ctx.session.hook("prompt", async (event) => {
    messageIDs.set(event.sessionID, event.messageID);
    const original = { type: "text", text: event.prompt.text };
    const output = { message: { id: event.messageID }, parts: [original] };

    try {
      if (!(await memoryContext.capturePrompt({ sessionID: event.sessionID }, output))) {
        suppressed.add(event.sessionID);
        return;
      }
      suppressed.delete(event.sessionID);
      // System parts exist only for one request, so retain loaded context
      // across user turns unless refreshOnPrompt asks for a new load.
      if (memoryContext.refreshOnPrompt()) contexts.delete(event.sessionID);
      if (!contexts.has(event.sessionID)) {
        contexts.set(event.sessionID, await memoryContext.load(event.sessionID));
      }
    } catch (error) {
      contexts.delete(event.sessionID);
      log("V2 prompt memory context failed", { error: String(error) });
    }
  });

  await ctx.session.hook("context", async (event) => {
    // Always clear a previous request-local injection first so re-entry in
    // disabled, suppressed, empty, or target-switched states cannot leave it
    // behind or produce both system and message injections.
    removeInjectedMemoryMessages(event.messages);
    if (!memoryContext.enabled()) {
      contexts.clear();
    } else if (!suppressed.has(event.sessionID) && !contexts.has(event.sessionID)) {
      try {
        // Rehydrate from the canonical memory store, without replaying the
        // prompt hook or persisting a second plaintext copy in host storage.
        contexts.set(event.sessionID, await memoryContext.load(event.sessionID));
      } catch (error) {
        log("V2 restored memory context failed", { error: String(error) });
      }
    }
    const injected = suppressed.has(event.sessionID) ? undefined : contexts.get(event.sessionID);
    const injectionTarget = memoryContext.injectionTarget?.();
    if (injected && injectionTarget === "message") {
      injectMemoryMessage(event.messages, injected, messageIDs.get(event.sessionID));
    } else if (injected) {
      event.system.push({ type: "text", text: injected });
    }

    // Pass the live SessionContext so thinking-disable (#253) mutates
    // event.options in place when this is the internal structured agent.
    await runtime.handleChatParams(
      {
        message: { id: messageIDs.get(event.sessionID) ?? event.sessionID },
        model: { providerID: event.model.providerID, id: event.model.id },
        agent: event.agent,
      },
      event
    );
  });

  const controller = new AbortController();
  const watcher = (async () => {
    if (!ctx.event?.subscribe) return;
    try {
      for await (const raw of ctx.event.subscribe({ signal: controller.signal })) {
        if (await eventBelongsToLocation(ctx, raw, memoryContext.ownsPendingCaptureSession)) {
          const event = normalizeHostEvent(raw);
          if (event.type === "session.compaction.ended" && event.properties?.sessionID) {
            contexts.delete(event.properties.sessionID);
          }
          await runtime.handleEvent({ event });
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        console.error("opencode-mem event bridge failed", error);
      }
    }
  })();

  return async () => {
    unsubscribeSkills();
    controller.abort();
    await watcher;
    contexts.clear();
    messageIDs.clear();
    suppressed.clear();
    await runtime.dispose();
  };
}
