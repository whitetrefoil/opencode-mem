import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import type { Context } from "@opencode/plugin/promise/plugin";
import { memoryToolDescription, type MemoryRuntime } from "../index.js";
import { log } from "../shared/logger.js";
import { onSkillsChanged, skillsManager } from "../skills/skills-manager.js";
import { getTags } from "../memory/tags.js";
import {
  eventBelongsToLocation,
  isLiveCompactCompactionEvent,
  normalizeHostEvent,
  toToolResult,
} from "./mem-host-client.js";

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
  /**
   * Experimental message-append overlay records per session. Each record keeps
   * the authored user message id it must stay anchored to (never moved) and
   * the exact memory text appended for that turn.
   */
  const appendedMemoryRecords = new Map<string, Array<{ anchorMessageID: string; text: string }>>();

  const isInjectedMemoryMessage = (message: unknown): message is object =>
    typeof message === "object" && message !== null && injectedMemoryMessages.has(message);

  function removeInjectedMemoryMessages(messages: unknown[] | undefined): void {
    if (!Array.isArray(messages)) return;
    // Only remove messages owned by this adapter (WeakSet), never by text.
    for (let i = messages.length - 1; i >= 0; i--) {
      if (isInjectedMemoryMessage(messages[i])) messages.splice(i, 1);
    }
  }

  function appendMemoryOverlayRecord(
    sessionID: string,
    anchorMessageID: unknown,
    text: string | undefined
  ): void {
    const records = appendedMemoryRecords.get(sessionID) ?? [];
    let cumulativeChars = 0;
    for (const record of records) cumulativeChars += record.text.length;
    const blockCount = records.length;
    const recallText = typeof text === "string" ? text : "";
    const recallChars = recallText.length;
    const recallHash = createHash("sha256").update(recallText).digest("hex");
    const anchor =
      typeof anchorMessageID === "string" && anchorMessageID.length > 0
        ? anchorMessageID
        : undefined;

    if (recallText.trim().length === 0) {
      log("V2 message-append decision", {
        sessionID,
        decision: "skip-empty",
        recallHash,
        recallChars,
        blockCount,
        cumulativeChars,
        ...(anchor ? { anchorMessageID: anchor } : {}),
      });
      return;
    }
    if (!anchor) {
      log("V2 message-append decision", {
        sessionID,
        decision: "skip-missing-messageID",
        recallHash,
        recallChars,
        blockCount,
        cumulativeChars,
      });
      return;
    }

    // Compare the exact full text against every block retained for this
    // session; no semantic/approximate/item-level deduplication.
    const matchIndex = records.findIndex((record) => record.text === recallText);
    if (matchIndex >= 0) {
      const matched = records[matchIndex]!;
      const decision = matchIndex === records.length - 1 ? "skip-same" : "skip-duplicate";
      log("V2 message-append decision", {
        sessionID,
        decision,
        recallHash,
        recallChars,
        blockCount,
        cumulativeChars,
        anchorMessageID: anchor,
        matchedAnchorMessageID: matched.anchorMessageID,
        ...(decision === "skip-duplicate" ? { duplicateOfAnchor: matched.anchorMessageID } : {}),
      });
      return;
    }

    records.push({ anchorMessageID: anchor, text: recallText });
    appendedMemoryRecords.set(sessionID, records);
    log("V2 message-append decision", {
      sessionID,
      decision: "append",
      recallHash,
      recallChars,
      blockCount: blockCount + 1,
      cumulativeChars: cumulativeChars + recallChars,
      anchorMessageID: anchor,
    });
  }

  function injectAppendedMemoryMessages(
    messages: unknown[] | undefined,
    records: Array<{ anchorMessageID: string; text: string }>,
    sessionID: string
  ): void {
    if (!Array.isArray(messages)) {
      log("V2 message-append skipped: context messages unavailable", { sessionID });
      return;
    }
    const recordsByAnchor = new Map<string, string[]>();
    for (const record of records) {
      if (!record.anchorMessageID || !record.text) continue;
      const texts = recordsByAnchor.get(record.anchorMessageID);
      if (texts) texts.push(record.text);
      else recordsByAnchor.set(record.anchorMessageID, [record.text]);
    }
    if (recordsByAnchor.size === 0) return;

    // Rebuild the complete provider sequence from session records: every old
    // block stays immediately after its original authored user message. Missing
    // anchors are skipped (never relocated to another message or the end).
    const insertions = new Map<number, string[]>();
    const foundAnchors = new Set<string>();
    for (let i = 0; i < messages.length; i++) {
      const message = messages[i];
      if (typeof message !== "object" || message === null) continue;
      const id = (message as { id?: unknown }).id;
      if (typeof id !== "string" || foundAnchors.has(id)) continue;
      const texts = recordsByAnchor.get(id);
      if (!texts) continue;
      foundAnchors.add(id);
      insertions.set(i, texts);
    }

    // Apply from the end so earlier indexes stay valid.
    for (let i = messages.length - 1; i >= 0; i--) {
      const texts = insertions.get(i);
      if (!texts) continue;
      const memoryMessages = texts.map((text) => {
        // Message content arrays are readonly on the host type, so construct
        // request-local messages and never forge a persisted message id.
        const memoryMessage = {
          role: "user",
          content: [{ type: "text", text }],
        };
        injectedMemoryMessages.add(memoryMessage);
        return memoryMessage;
      });
      messages.splice(i + 1, 0, ...memoryMessages);
    }

    if (foundAnchors.size < recordsByAnchor.size) {
      log("V2 message-append skipped records with missing authored anchors", {
        sessionID,
        decision: "skip-missing-anchor",
        missingAnchorCount: recordsByAnchor.size - foundAnchors.size,
      });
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
        if (memoryContext.injectionTarget?.() === "message-append") {
          const records = appendedMemoryRecords.get(event.sessionID) ?? [];
          let cumulativeChars = 0;
          for (const record of records) cumulativeChars += record.text.length;
          const anchor =
            typeof event.messageID === "string" && event.messageID.length > 0
              ? event.messageID
              : undefined;
          log("V2 message-append decision", {
            sessionID: event.sessionID,
            decision: "skip-suppressed",
            blockCount: records.length,
            cumulativeChars,
            ...(anchor ? { anchorMessageID: anchor } : {}),
          });
        }
        return;
      }
      suppressed.delete(event.sessionID);
      // System parts exist only for one request, so retain loaded context
      // across user turns unless refreshOnPrompt asks for a new load.
      if (memoryContext.refreshOnPrompt()) contexts.delete(event.sessionID);
      if (!contexts.has(event.sessionID)) {
        contexts.set(event.sessionID, await memoryContext.load(event.sessionID));
      }
      if (memoryContext.injectionTarget?.() === "message-append") {
        appendMemoryOverlayRecord(event.sessionID, event.messageID, contexts.get(event.sessionID));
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
    const injectionTarget = memoryContext.injectionTarget?.() ?? "system";
    if (!memoryContext.enabled()) {
      contexts.clear();
      appendedMemoryRecords.clear();
    } else if (injectionTarget === "message-append") {
      // The append overlay requires records anchored to real authored message
      // ids from the prompt hook. Do not cold-restore unanchored context here:
      // skip injection safely until a prompt hook records a real anchor.
      if (
        !suppressed.has(event.sessionID) &&
        !contexts.has(event.sessionID) &&
        !appendedMemoryRecords.get(event.sessionID)?.length
      ) {
        log("V2 message-append cold start without anchored records; skipping injection", {
          sessionID: event.sessionID,
        });
      }
    } else {
      // Switching away from message-append drops session overlay records so a
      // later switch back cannot resurrect stale anchors.
      appendedMemoryRecords.delete(event.sessionID);
      if (!suppressed.has(event.sessionID) && !contexts.has(event.sessionID)) {
        try {
          // Rehydrate from the canonical memory store, without replaying the
          // prompt hook or persisting a second plaintext copy in host storage.
          contexts.set(event.sessionID, await memoryContext.load(event.sessionID));
        } catch (error) {
          log("V2 restored memory context failed", { error: String(error) });
        }
      }
    }
    const injected = suppressed.has(event.sessionID) ? undefined : contexts.get(event.sessionID);
    if (injectionTarget === "message-append") {
      if (!suppressed.has(event.sessionID)) {
        const records = appendedMemoryRecords.get(event.sessionID);
        if (records && records.length > 0) {
          injectAppendedMemoryMessages(event.messages, records, event.sessionID);
        }
      }
    } else if (injected && injectionTarget === "message") {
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
          if (
            event.type === "session.compaction.ended" &&
            event.properties?.sessionID &&
            !isLiveCompactCompactionEvent(event)
          ) {
            contexts.delete(event.properties.sessionID);
            appendedMemoryRecords.delete(event.properties.sessionID);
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
    appendedMemoryRecords.clear();
    await runtime.dispose();
  };
}
