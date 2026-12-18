import { mock } from "bun:test";

const moduleUrl = (path) => new URL("../../src/" + path + ".js", import.meta.url).href;
const config = {
  chatMessage: {
    enabled: true,
    maxMemories: 3,
    excludeCurrentSession: true,
    filterInjectedPrompts: true,
    recall: "relevant",
    recallScope: "default",
  },
  memory: { defaultScope: "project" },
  similarityThreshold: 0.6,
  compaction: { enabled: false },
  autoCaptureEnabled: false,
  webServerEnabled: false,
  autoUpdate: { enabled: false },
  storagePath: process.argv[2],
  opencodeModel: "inherit",
};
let configured = true;
let memories = [{ summary: "original project knowledge", createdAt: new Date().toISOString() }];
let failLookup = false;
let lookupCount = 0;
let searchCount = 0;
let failSearch = true;
let semanticResults = [];
let latestSavedPromptText = "fixture query";
const captures = [];
const histories = new Map();
const titles = new Map();
mock.module(moduleUrl("config"), () => ({
  CONFIG: config,
  initConfig() {},
  isConfigured: () => configured,
}));
mock.module(moduleUrl("memory/client"), () => ({
  memoryClient: {
    searchMemories: async () => {
      searchCount++;
      return failSearch
        ? { success: false, error: "synthetic semantic outage", results: [], total: 0 }
        : {
            success: true,
            results: semanticResults,
            total: semanticResults.length,
          };
    },
    warmup: async () => {},
    close: async () => {},
    listMemories: async (_tag, limit, _scope, filters = {}) => {
      lookupCount++;
      if (failLookup) throw new Error("fixture lookup failure");
      const eligible = memories.filter(
        (memory) =>
          (filters.excludeSessionId === undefined ||
            memory.metadata?.sessionID !== filters.excludeSessionId) &&
          (filters.createdAfter === undefined ||
            new Date(memory.createdAt).getTime() > filters.createdAfter)
      );
      return { success: true, memories: eligible.slice(0, limit) };
    },
  },
}));
mock.module(moduleUrl("memory/tags"), () => ({
  getTags: () => ({
    project: { tag: "fixture-project" },
    user: { userEmail: "fixture-user" },
  }),
}));
mock.module(moduleUrl("memory/context"), () => ({
  // Mirror production: empty project memories yield "" unless a profile block exists.
  formatContextForPrompt: async (_user, data) => {
    const results = data?.results ?? [];
    for (const memory of results) {
      const validRecent = memory.selection === "recent" && memory.similarity === undefined;
      const validSemantic =
        memory.selection === "semantic" && typeof memory.similarity === "number";
      if (!validRecent && !validSemantic) {
        throw new Error("Shared V1/V2 loader lost the selection metadata");
      }
    }
    if (results.length === 0) return "";
    return "<memory_context>" + results.map((m) => m.memory).join("|") + "</memory_context>";
  },
}));
mock.module(moduleUrl("profile/user-prompt/user-prompt-manager"), () => ({
  userPromptManager: {
    savePrompt: async (...args) => captures.push(args),
    setPromptModel: async () => {},
    getLatestPromptTextForSession: async () => latestSavedPromptText,
  },
}));
mock.module(moduleUrl("shared/logger"), () => ({
  log() {},
  safeLog() {},
  serializeError: (error) => ({ error: error instanceof Error ? error.message : String(error) }),
}));
mock.module(moduleUrl("server/web-server"), () => ({
  startWebServer: async () => null,
  WebServer: class {},
}));
mock.module(moduleUrl("shared/auto-update"), () => ({ startAutoUpdate() {} }));
const { startMemoryRuntime } = await import(moduleUrl("index"));
const { registerMemoryPlugin } = await import(moduleUrl("host/adapter"));
const client = {
  provider: { list: async () => ({ data: { connected: [] } }) },
  session: {
    messages: async ({ path }) => ({ data: histories.get(path.id) ?? [] }),
    get: async ({ path }) => ({ data: { title: titles.get(path.id) ?? "regular task" } }),
  },
};
const runtime = await startMemoryRuntime({ directory: "/fixture-project", client });
async function adapter() {
  const hooks = new Map();
  const cleanup = await registerMemoryPlugin(
    {
      location: {
        directory: "/fixture-project",
        project: { directory: "/fixture-project" },
      },
      tool: { transform: async () => {} },
      session: { hook: async (name, callback) => hooks.set(name, callback) },
      event: {
        async *subscribe({ signal }) {
          await new Promise((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true })
          );
          yield* [];
        },
      },
    },
    { ...runtime, dispose: async () => {} }
  );
  return {
    async prompt(sessionID, text, id) {
      const event = { sessionID, messageID: id, prompt: { text } };
      await hooks.get("prompt")(event);
      const history = histories.get(sessionID) ?? [];
      history.push({
        info: { role: "user", id },
        parts: [{ type: "text", text }],
      });
      histories.set(sessionID, history);
      return event.prompt.text;
    },
    async context(sessionID) {
      const event = {
        sessionID,
        model: { providerID: "fixture", id: "fixture" },
        system: [],
      };
      await hooks.get("context")(event);
      return event.system.map((p) => p.text);
    },
    async contextEvent(sessionID, messages) {
      const event = {
        sessionID,
        model: { providerID: "fixture", id: "fixture" },
        system: [],
        messages,
      };
      await hooks.get("context")(event);
      return event;
    },
    cleanup,
  };
}
const output = {};
let host = await adapter();
output.authored = await host.prompt("first", "authored first prompt", "msg-1");
output.first = await host.context("first");
memories = [{ summary: "new project knowledge", createdAt: new Date().toISOString() }];
await host.prompt("first", "authored second prompt", "msg-2");
output.second = await host.context("first");
output.modelStep = await host.context("first");
output.firstLookups = lookupCount;
await host.cleanup();
host = await adapter();
const capturesBeforeReload = captures.length;
output.resumed = await host.context("first");
output.resumeCaptured = captures.length - capturesBeforeReload;
await host.prompt("first", "authored after reload", "msg-3");
output.afterResume = await host.context("first");
memories = [{ summary: "other session knowledge", createdAt: new Date().toISOString() }];
output.otherSession = await host.context("other");
output.originalSessionAfterOther = await host.context("first");
await host.prompt("always", "first always prompt", "msg-4");
output.alwaysFirst = await host.context("always");
memories = [{ summary: "refreshed project knowledge", createdAt: new Date().toISOString() }];
await host.prompt("always", "second always prompt", "msg-5");
output.alwaysSecond = await host.context("always");
memories = [];
await host.prompt("always", "empty lookup prompt", "msg-6");
output.empty = await host.context("always");
memories = [{ summary: "after empty lookup", createdAt: new Date().toISOString() }];
await host.prompt("always", "recovery prompt", "msg-7");
output.recovered = await host.context("always");
failLookup = true;
await host.prompt("always", "failed lookup prompt", "msg-8");
output.failed = await host.context("always");
failLookup = false;
await host.prompt("always", "retry prompt", "msg-9");
output.retried = await host.context("always");
config.chatMessage.enabled = false;
output.disabled = await host.context("always");
config.chatMessage.enabled = true;
configured = false;
output.unconfigured = await host.context("always");
configured = true;
await host.prompt("first", "# User Profile Analysis", "internal-1");
output.internalPrompt = await host.context("first");
await host.prompt("first", "<system-reminder>injected boilerplate</system-reminder>", "internal-2");
output.injectedOnly = await host.context("first");
await host.prompt("first", "   ", "internal-3");
output.blank = await host.context("first");
await host.prompt("first", "back to real work", "msg-10");
output.realAfterInternal = await host.context("first");
await host.cleanup();
host = await adapter();
const capturesBeforeAlwaysResume = captures.length;
output.alwaysResumed = await host.context("always");
output.alwaysResumeCaptured = captures.length - capturesBeforeAlwaysResume;
memories = [{ summary: "cold prompt knowledge", createdAt: new Date().toISOString() }];
await host.prompt("first", "first prompt after cold reload", "msg-11");
output.coldPrompt = await host.context("first");
config.chatMessage.maxAgeDays = 1;
memories = [
  { summary: "eligible knowledge", createdAt: new Date().toISOString() },
  {
    summary: "excluded current session",
    metadata: { sessionID: "filtered" },
    createdAt: new Date().toISOString(),
  },
  { summary: "expired knowledge", createdAt: new Date(Date.now() - 3 * 86400000).toISOString() },
];
output.filteredResume = await host.context("filtered");
titles.set("internal", "opencode-mem capture");
output.internalResume = await host.context("internal");
output.captures = captures.map(([sessionID, messageID, , text]) => ({
  sessionID,
  messageID,
  text,
}));
// Relevant-mode failure fallback uses the same per-turn cache as semantic recall.
config.chatMessage.recall = "relevant";
const lookupsBeforeFallback = lookupCount;
const searchesBeforeFallback = searchCount;
memories = [
  { id: "fallback-a", summary: "fallback session A", createdAt: new Date().toISOString() },
];
await host.prompt("fallback-a", "first fallback prompt", "msg-fallback-a1");
output.fallbackFirst = await host.context("fallback-a");
output.fallbackModelStep = await host.context("fallback-a");
output.fallbackInitialCounts = {
  search: searchCount - searchesBeforeFallback,
  list: lookupCount - lookupsBeforeFallback,
};
memories = [
  { id: "fallback-b", summary: "fallback session B", createdAt: new Date().toISOString() },
];
await host.prompt("fallback-b", "another session prompt", "msg-fallback-b1");
output.fallbackOtherSession = await host.context("fallback-b");
output.fallbackOriginalSession = await host.context("fallback-a");
memories = [
  { id: "fallback-new", summary: "fresh fallback A", createdAt: new Date().toISOString() },
];
await host.prompt("fallback-a", "next authored prompt retries", "msg-fallback-a2");
output.fallbackNextTurn = await host.context("fallback-a");
output.fallbackNextStep = await host.context("fallback-a");
output.fallbackNextCounts = {
  search: searchCount - searchesBeforeFallback,
  list: lookupCount - lookupsBeforeFallback,
};
failSearch = false;
await host.prompt("fallback-a", "successful empty retrieval", "msg-fallback-a3");
output.fallbackRecoveredEmpty = await host.context("fallback-a");
output.fallbackOtherAfterRecovery = await host.context("fallback-b");
output.fallbackFinalCounts = {
  search: searchCount - searchesBeforeFallback,
  list: lookupCount - lookupsBeforeFallback,
};
// refreshOnPrompt=false reuses the loaded context across authored turns while
// still capturing every authored prompt.
failSearch = true;
config.chatMessage.refreshOnPrompt = false;
const reuseLookupsBefore = lookupCount;
const reuseCapturesBefore = captures.length;
memories = [
  { id: "reuse-a", summary: "sticky reused knowledge", createdAt: new Date().toISOString() },
];
await host.prompt("reuse", "first reuse prompt", "msg-reuse-1");
output.reuseFirst = await host.context("reuse");
output.reuseModelStep = await host.context("reuse");
memories = [
  { id: "reuse-b", summary: "new knowledge not loaded", createdAt: new Date().toISOString() },
];
await host.prompt("reuse", "second reuse prompt", "msg-reuse-2");
output.reuseSecond = await host.context("reuse");
output.reuseLookups = lookupCount - reuseLookupsBefore;
output.reuseCaptures = captures
  .slice(reuseCapturesBefore)
  .map(([sessionID, messageID, , text]) => ({
    sessionID,
    messageID,
    text,
  }));
// Suppressed prompts still block injection even when a cached context exists.
await host.prompt("reuse", "# User Profile Analysis", "internal-reuse");
output.reuseSuppressed = await host.context("reuse");
memories = [
  { id: "reuse-c", summary: "third knowledge ignored", createdAt: new Date().toISOString() },
];
await host.prompt("reuse", "third reuse prompt", "msg-reuse-3");
output.reuseAfterSuppressed = await host.context("reuse");
// Cold start restores a conversation context even when refreshOnPrompt=false.
await host.cleanup();
host = await adapter();
memories = [
  { id: "reuse-d", summary: "cold reload knowledge", createdAt: new Date().toISOString() },
];
output.reuseCold = await host.context("reuse");
// Disabling clears the cache; re-enabling loads fresh context.
config.chatMessage.enabled = false;
output.reuseDisabled = await host.context("reuse");
config.chatMessage.enabled = true;
memories = [
  { id: "reuse-e", summary: "after re-enable knowledge", createdAt: new Date().toISOString() },
];
output.reuseAfterEnable = await host.context("reuse");
config.chatMessage.refreshOnPrompt = true;
failSearch = false;
// Relevant-mode semantic matches inject project memories even when DB prompt read returns null.
latestSavedPromptText = null;
semanticResults = [
  {
    id: "sem-1",
    memory: "semantic project memory match",
    similarity: 0.62,
    createdAt: Date.now(),
  },
];
await host.prompt("semantic-sess", "目前mem 跳过捕获的原因是否正常", "msg-sem-1");
output.semanticInjected = await host.context("semantic-sess");
// injectionTarget="message" keeps system untouched and injects a request-local
// user message anchored after the authored user message.
failSearch = true;
config.chatMessage.injectionTarget = "message";
config.chatMessage.refreshOnPrompt = true;
memories = [
  { id: "message-mode", summary: "message mode knowledge", createdAt: new Date().toISOString() },
];
await host.prompt("message-session", "message mode prompt", "msg-message-1");
const messageRequest = [
  {
    id: "msg-message-1",
    role: "user",
    content: [{ type: "text", text: "message mode prompt" }],
  },
];
const snapshotMessageEvent = (event) => ({
  system: event.system.map((p) => p.text),
  messages: event.messages.map((m) => ({ id: m.id, role: m.role, content: m.content })),
});
const firstMessageEvent = await host.contextEvent("message-session", messageRequest);
output.messageFirst = snapshotMessageEvent(firstMessageEvent);
messageRequest.push(
  {
    id: "msg-message-assistant",
    role: "assistant",
    content: [{ type: "text", text: "working" }],
  },
  { id: "msg-message-tool", role: "tool", content: [] }
);
const followupMessageEvent = await host.contextEvent("message-session", messageRequest);
output.messageFollowup = snapshotMessageEvent(followupMessageEvent);
// Experimental injectionTarget="message-append" builds an append-only history
// overlay through the real runtime config resolution in a fresh process.
config.chatMessage.injectionTarget = "message-append";
config.chatMessage.refreshOnPrompt = true;
memories = [
  { id: "append-1", summary: "append first knowledge", createdAt: new Date().toISOString() },
];
await host.prompt("append-session", "append prompt one", "msg-append-1");
const appendFirstRequest = [
  {
    id: "msg-append-1",
    role: "user",
    content: [{ type: "text", text: "append prompt one" }],
  },
];
output.appendFirst = snapshotMessageEvent(
  await host.contextEvent("append-session", appendFirstRequest)
);
memories = [
  { id: "append-2", summary: "append second knowledge", createdAt: new Date().toISOString() },
];
await host.prompt("append-session", "append prompt two", "msg-append-2");
const appendSecondRequest = [
  {
    id: "msg-append-1",
    role: "user",
    content: [{ type: "text", text: "append prompt one" }],
  },
  {
    id: "msg-append-a1",
    role: "assistant",
    content: [{ type: "text", text: "reply one" }],
  },
  {
    id: "msg-append-2",
    role: "user",
    content: [{ type: "text", text: "append prompt two" }],
  },
];
output.appendSecond = snapshotMessageEvent(
  await host.contextEvent("append-session", appendSecondRequest)
);
await host.prompt("append-session", "append prompt three", "msg-append-3");
const appendUnchangedRequest = [
  {
    id: "msg-append-1",
    role: "user",
    content: [{ type: "text", text: "append prompt one" }],
  },
  {
    id: "msg-append-a1",
    role: "assistant",
    content: [{ type: "text", text: "reply one" }],
  },
  {
    id: "msg-append-2",
    role: "user",
    content: [{ type: "text", text: "append prompt two" }],
  },
  {
    id: "msg-append-a2",
    role: "assistant",
    content: [{ type: "text", text: "reply two" }],
  },
  {
    id: "msg-append-3",
    role: "user",
    content: [{ type: "text", text: "append prompt three" }],
  },
];
output.appendUnchanged = snapshotMessageEvent(
  await host.contextEvent("append-session", appendUnchangedRequest)
);
memories = [
  { id: "append-1", summary: "append first knowledge", createdAt: new Date().toISOString() },
];
await host.prompt("append-session", "append prompt four", "msg-append-4");
const appendDuplicateRequest = [
  {
    id: "msg-append-1",
    role: "user",
    content: [{ type: "text", text: "append prompt one" }],
  },
  {
    id: "msg-append-a1",
    role: "assistant",
    content: [{ type: "text", text: "reply one" }],
  },
  {
    id: "msg-append-2",
    role: "user",
    content: [{ type: "text", text: "append prompt two" }],
  },
  {
    id: "msg-append-a2",
    role: "assistant",
    content: [{ type: "text", text: "reply two" }],
  },
  {
    id: "msg-append-3",
    role: "user",
    content: [{ type: "text", text: "append prompt three" }],
  },
  {
    id: "msg-append-a3",
    role: "assistant",
    content: [{ type: "text", text: "reply three" }],
  },
  {
    id: "msg-append-4",
    role: "user",
    content: [{ type: "text", text: "append prompt four" }],
  },
];
output.appendDuplicate = snapshotMessageEvent(
  await host.contextEvent("append-session", appendDuplicateRequest)
);
config.chatMessage.injectionTarget = "system";
failSearch = false;
await host.cleanup();
await runtime.dispose();
console.log(JSON.stringify(output));
