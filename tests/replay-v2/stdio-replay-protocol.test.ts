import { expect, it } from "vitest";
import { cancelParams, initializeReplay, queuedRequest, replayPermissions, starts, stopReasons } from "../../helpers/llm-replay-acp.js";

it("negotiates ACP v2 with event schema 2 and rejects missing capability or schema echo", async () => {
  let response: Record<string, unknown> = { "peri.extensions": true, "peri.userInputQueue": true, "peri.eventSchema": 2 };
  const peer = { async call(method: string, params: any) {
    expect(method).toBe("initialize");
    expect(params).toMatchObject({ protocolVersion: 2, info: { name: "peri-e2e" }, capabilities: {
      _meta: { "peri.extensions": true, "peri.userInputQueue": true, "peri.eventSchema": 2 },
    } });
    return { result: { protocolVersion: 2, capabilities: { _meta: response } } };
  } };
  await initializeReplay(peer);
  for (const cap of ["peri.extensions", "peri.userInputQueue"]) {
    response = { "peri.extensions": true, "peri.userInputQueue": true, "peri.eventSchema": 2, [cap]: false };
    await expect(initializeReplay(peer)).rejects.toThrow("negotiation failed");
  }
  for (const schema of [undefined, 1, "2", null]) {
    response = { "peri.extensions": true, "peri.userInputQueue": true,
      ...(schema === undefined ? {} : { "peri.eventSchema": schema }) };
    await expect(initializeReplay(peer)).rejects.toThrow("negotiation failed");
  }
});

it("matches only live root state updates to a queued request", () => {
  const turn = { generation: "g1", requestId: "req" };
  const { _meta } = cancelParams("root", turn);
  const running = { sessionUpdate: "state_update", state: "running" };
  const queued = { ..._meta, "peri.runKind": "queued" };
  const idle = { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" };
  const update = (update: any, meta: any, sessionId = "root") =>
    ({ method: "session/update", params: { sessionId, update, _meta: meta } });
  const messages = [
    update(running, queued, "another"), update(running, { ...queued, periReplay: true }),
    update(running, queued), update(running, _meta),
    update({ ...idle, _meta: { peri: { sourceAgentId: "child" } } }, _meta),
    update({ ...idle, _meta: { periReplay: true } }, _meta),
    update({ ...idle, stopReason: undefined }, _meta),
    update(idle, { ..._meta, "peri.requestId": "other" }),
  ];
  expect(starts(messages, "root")).toEqual([{ ...turn, kind: "queued" }]);
  expect(queuedRequest(messages, "root", "g2")).toBeUndefined();
  expect(queuedRequest(messages, "root", "g1")).toBe("req");
  expect(stopReasons(messages, "root", "req")).toEqual([]);
  messages.push(update(idle, _meta));
  expect(stopReasons(messages, "root", "req")).toEqual(["end_turn"]);
  messages.push(update(running, { ...queued, "peri.runKind": "continuation" }));
  expect(starts(messages, "root")).toEqual([
    { ...turn, kind: "queued" }, { ...turn, kind: "continuation" },
  ]);
  expect(cancelParams("root", turn)).toEqual({
    sessionId: "root", _meta: { "peri.generation": "g1", "peri.requestId": "req" },
  });
});

it("approves only the declared v2 tool, arguments, session and one-time option once", () => {
  const input = { command: "printf replay", run_in_background: true };
  const declared = { id: "call-1", name: "Bash", input };
  expect(() => replayPermissions("A", [declared, declared])).toThrow("Duplicate");
  const grant = replayPermissions("A", [declared]);
  const toolCall = { toolCallId: declared.id, name: declared.name, rawInput: { ...input } };
  const subject = { type: "tool_call", toolCall };
  const option = { optionId: "allow_once", kind: "allow_once" };
  const params = { sessionId: "A", subject, options: [option] };
  const method = "session/request_permission";
  expect(grant({ method: "other", params })).toBeUndefined();
  for (const wrong of [
    { sessionId: "B" }, { subject: undefined, toolCall }, { subject: { ...subject, type: "other" } },
    { options: [{ ...option, kind: "allow_always" }] }, { options: [option, option] }, { options: [] },
    ...[{ toolCallId: "call-2" }, { name: "Agent" }, { rawInput: { ...input, command: "printf changed" } }]
      .map(change => ({ subject: { ...subject, toolCall: { ...toolCall, ...change } } })),
  ]) expect(grant({ method, params: { ...params, ...wrong } })).toBeUndefined();
  expect(grant({ method, params })).toEqual({ result: { outcome: { outcome: "selected", optionId: "allow_once" } } });
  expect(grant({ method, params })).toBeUndefined();
  expect(replayPermissions("A", [])({ method, params })).toBeUndefined();
});
