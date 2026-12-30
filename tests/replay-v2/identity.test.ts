import { expect, it } from "vitest";
import { ScenarioIdentity, type ReplayCallContext } from "../../helpers/llm-replay-identity.js";

const runModule = new URL("../../llm-replay/run-state.mjs", import.meta.url).href;

async function scenario() {
  const { ReplayRun } = await import(runModule);
  const identity = new ScenarioIdentity([{ live: "a", canonical: "A" }, { live: "b", canonical: "B" }]);
  const run = new ReplayRun("test", "record", new Map(), { resolveContext: identity.resolve });
  const resolve = (owner: string, execution: string, overrides: Partial<ReplayCallContext> = {}) =>
    run.resolveContext({ run: "test", owner, execution, purpose: "reason", call: "reason:1", attempt: 1, ...overrides });
  const begin = async (owner: string) => {
    identity.arm(owner, "start");
    const call = run.reserve(await resolve(owner, "initial"));
    run.start(call);
    return () => run.finish(call, "complete");
  };
  const follow = (owner: string) => identity.follow(owner, "completion", {
    after: "start", anchor: `receipt for ${owner}`, verify: body => body.task === owner,
  });
  const verify = (context: ReplayCallContext, task: string) =>
    identity.verifyRequest({ context, request: { body: Buffer.from(JSON.stringify({ task })) } });
  return { identity, resolve, begin, follow, verify, run };
}

it("scopes overlapping task deliveries to their owners and verifies both bodies independently", async () => {
  const { identity, resolve, begin, follow, verify, run } = await scenario();
  const endA = await begin("a"), endB = await begin("b");
  endB(); follow("b");
  const b = await resolve("b", "wake");
  const requestB = run.reserve(b);
  endA(); follow("a");
  const a = await resolve("a", "wake");
  const requestA = run.reserve(a);
  expect([a.owner, b.owner]).toEqual(["A", "B"]);
  expect([a.execution, b.execution]).toEqual(["completion", "completion"]);
  verify(a, "a"); run.finish(requestA, "complete"); identity.finish("a");
  expect(() => identity.finish("b")).toThrow("missing task delivery");
  verify(b, "b"); run.finish(requestB, "complete");
  await expect(resolve("b", "wake", { call: "reason:2" })).resolves.toMatchObject({ execution: "completion" });
  await expect(resolve("b", "initial")).rejects.toThrow("stale execution");
  identity.finish("b");
});

it("rejects unsolicited wakes, concurrent attempts, retries and competing user inputs", async () => {
  const { identity, resolve, begin, follow } = await scenario();
  const end = await begin("a");
  await expect(resolve("other", "wake")).rejects.toThrow("unknown root owner");
  await expect(resolve("a", "wake")).rejects.toThrow("unbound execution");
  follow("a");
  expect(() => identity.queue("a", "next")).toThrow("compete");
  expect(() => follow("a")).toThrow("cannot arm");
  await expect(resolve("a", "wake")).rejects.toThrow("competing task attempt");
  end();
  await expect(resolve("a", "initial")).rejects.toThrow("competing task attempt");
  await expect(resolve("a", "wake", { attempt: 2 })).rejects.toThrow("competing task attempt");
  await expect(resolve("a", "wake", { call: "reason:2" })).rejects.toThrow("competing task attempt");
  await resolve("a", "wake");
  await expect(resolve("a", "other")).rejects.toThrow("before task delivery verification");
});

it("does not accept another task's result as proof of a declared wake", async () => {
  const { identity, resolve, begin, follow, verify } = await scenario();
  const end = await begin("a");
  end(); follow("a");
  const context = await resolve("a", "wake");
  expect(() => verify(context, "b")).toThrow("missing task delivery evidence");
  expect(() => identity.finish("a")).toThrow("missing task delivery");
});
