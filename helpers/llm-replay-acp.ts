import { isDeepStrictEqual } from "node:util";
import type { startStdioAcpFixture } from "./stdio-acp-fixture.js";

type Peer = Awaited<ReturnType<typeof startStdioAcpFixture>>;
type Notification = { method?: string; params?: any };

const EVENT_SCHEMA_KEY = "peri.eventSchema";
const EVENT_SCHEMA = 2;

export async function initializeReplay(peer: Pick<Peer, "call">, meta: Record<string, unknown> = {}) {
  const requested = {
    ...meta, "peri.extensions": true, "peri.userInputQueue": true,
    [EVENT_SCHEMA_KEY]: EVENT_SCHEMA,
  };
  const reply = await peer.call("initialize", {
    protocolVersion: 2, info: { name: "peri-e2e", version: "2" },
    capabilities: { _meta: requested },
  });
  const agreed = reply.result?.capabilities?._meta;
  const echoed = Object.entries(requested).every(([key]) =>
    key === EVENT_SCHEMA_KEY ? agreed?.[key] === EVENT_SCHEMA : agreed?.[key] === true);
  if (reply.error || reply.result?.protocolVersion !== 2 || !echoed) {
    throw new Error(`ACP v2 replay negotiation failed: ${JSON.stringify(reply)}`);
  }
}

// A replay, nested agent or resumed interaction cannot take over the root's request.
function live(message: Notification, sessionId: string, state: "running" | "idle") {
  const p = message.params;
  if (message.method !== "session/update" || p?.sessionId !== sessionId ||
      p.update?.sessionUpdate !== "state_update" || p.update.state !== state) return;
  for (const meta of [p._meta, p.update._meta]) {
    if (meta?.periReplay || meta?.peri?.sourceAgentId) return;
  }
  const requestId = p._meta?.["peri.requestId"];
  if (typeof requestId === "string" && requestId) return { requestId, params: p };
}

export function starts(messages: Notification[], sessionId: string) {
  return messages.flatMap(message => {
    const run = live(message, sessionId, "running");
    const kind = run?.params._meta["peri.runKind"];
    const generation = run?.params._meta["peri.generation"];
    return run && (kind === "queued" || kind === "execution" || kind === "continuation") && typeof generation === "string" && generation
      ? [{ requestId: run.requestId, generation, kind }] : [];
  });
}

export function queuedRequest(messages: Notification[], sessionId: string, generation: string) {
  const runs = starts(messages, sessionId).filter(run => run.kind === "queued" && run.generation === generation);
  if (runs.length > 1) throw new Error(`Multiple queued starts for ${sessionId} in ${generation}`);
  return runs[0]?.requestId;
}

export function completions(messages: Notification[]) {
  return messages.flatMap(message => {
    const sessionId = message.params?.sessionId;
    if (typeof sessionId !== "string") return [];
    const end = live(message, sessionId, "idle");
    const stopReason = end?.params.update.stopReason;
    return end && typeof stopReason === "string" && stopReason
      ? [{ sessionId, requestId: end.requestId, stopReason }] : [];
  });
}

export function stopReasons(messages: Notification[], sessionId: string, requestId?: string) {
  return completions(messages)
    .filter(end => end.sessionId === sessionId && (!requestId || end.requestId === requestId))
    .map(end => end.stopReason);
}

export function cancelParams(sessionId: string, turn: { generation: string; requestId: string }) {
  return { sessionId, _meta: { "peri.generation": turn.generation, "peri.requestId": turn.requestId } };
}

export type ReplayTool = { id: string; name: string; input: Record<string, unknown> };

// A replay client may approve exactly one use of each declared call on its
// own connection. A matching label without the original arguments is not enough.
export function replayPermissions(sessionId: string, tools: readonly ReplayTool[]) {
  const pending = new Map(tools.map(tool => [tool.id, tool]));
  if (pending.size !== tools.length) throw new Error("Duplicate replay tool identity");
  return ({ method, params }: Notification) => {
    if (method !== "session/request_permission" || params?.sessionId !== sessionId ||
        params.subject?.type !== "tool_call" || !Array.isArray(params.options)) return;
    const actual = params.subject.toolCall;
    const tool = pending.get(actual?.toolCallId);
    if (!tool || actual.name !== tool.name || !isDeepStrictEqual(actual.rawInput, tool.input)) return;
    const choices = params.options.filter((option: any) => option?.optionId === "allow_once");
    if (choices.length !== 1 || choices[0].kind !== "allow_once") return;
    pending.delete(tool.id);
    return { result: { outcome: { outcome: "selected", optionId: "allow_once" } } };
  };
}
