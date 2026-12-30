import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { runReplayScenario, type ReplayScenarioContext } from "../../helpers/llm-replay-suite.js";
import { startBackgroundAcp } from "./async-agent-acp.js";
import {
  AgentIdentities, CONFIG_VERSION, assertCanonicalResultOnce, assertFile, assertMissingFile, assertOsc,
  backgroundProvider, childIdFromResult, completed, configureBackground, contentText, countRootUserInputs, delegate,
  expectResult, healthy, identity, options, persistedTrace, read, requestBody, resultText, rootCall, rootPayloads,
  text, tools, unexpected, waitCall, write,
} from "./async-agent-fixture.js";

async function assertChildWakes(ctx: ReplayScenarioContext, acp: Awaited<ReturnType<typeof startBackgroundAcp>>,
  initial: { generation: string; requestId: string }, wakes: { execution: string; tool: string; report: string }[]) {
  const runs = acp.executions();
  expect(runs.map(run => run.kind)).toEqual(["queued", ...wakes.map(() => "continuation")]);
  expect(runs[0]!.requestId).toBe(initial.requestId);
  expect(new Set(runs.map(run => run.generation))).toEqual(new Set([initial.generation]));
  expect(new Set(runs.map(run => run.requestId)).size).toBe(runs.length);
  await acp.done(runs.at(-1)!.requestId, "end_turn");
  const receipts = requestBody(ctx, rootCall("reason:2"));
  for (const { execution, tool, report } of wakes) {
    const task = resultText(receipts, tool).match(/Background task (bg-[0-9a-f-]{36}) started\./u)?.[1];
    expect(task).toBeDefined();
    // Task projection and model delivery are independent. Match both by receipt, never by their wire order.
    await acp.completedTask(report);
    const events = acp.notifications.filter(message => message.method === "peri/unstable_event"
      && message.params?.sessionId === ctx.sessionIds.root && message.params?.event === "bg-task-completed"
      && message.params?.data?.task_id === task);
    expect(events.map(message => message.params.data)).toEqual([expect.objectContaining({ success: true, output_preview: report })]);
    const body = requestBody(ctx, rootCall("reason:1", execution));
    const reminders = contentText(body.messages).split("<system-reminder ").slice(1)
      .map(part => part.split("</system-reminder>")[0]!).filter(part => part.includes(`\ntask_id: ${task}\n`));
    expect(reminders).toHaveLength(1);
    expect(reminders[0]).toContain(`\nresult:\n${report}\nchild_thread_id: ${childIdFromResult(receipts, tool)} `);
  }
}

describe("B10–B12 actual TurnDone, continuation cancellation and process restart boundaries", () => {
  it("B10 parent reaches TurnDone before the child is released, then a new execution receives the result", { timeout: 100_000 }, async () => {
    let actors: AgentIdentities;
    const child = identity("worker", "reason:1");
    const spawns = [delegate("B10-spawn", "B10_WAIT_BEYOND_PARENT_TURN", true)];
    await runReplayScenario({ id: "B10", title: "父回合先退出，child 回调独立唤醒并只投递一次", configVersion: CONFIG_VERSION,
      configure: configureBackground,
      upstream: async () => backgroundProvider((call, body) => {
        if (call.owner === "root" && call.execution === "turn-1" && call.call === "reason:1") return tools(...spawns);
        if (call.owner === "root" && call.execution === "turn-1" && call.call === "reason:2") return text("B10_PARENT_WAITING_FOR_HANDOFF");
        if (call.owner === "worker" && call.call === "reason:1") return tools(write("B10-write", "b10-after-turn.txt", "B10_AFTER_TURN_DONE\n"));
        if (call.owner === "worker" && call.call === "reason:2") return text("B10_CHILD_FINISHED_AFTER_TURN_DONE");
        if (call.owner === "root" && call.execution === "continuation" && call.call === "reason:1") {
          expect(JSON.stringify(body.messages)).toContain("B10_CHILD_FINISHED_AFTER_TURN_DONE"); return tools(read("B10-read", "b10-after-turn.txt"));
        }
        if (call.owner === "root" && call.execution === "continuation" && call.call === "reason:2") { expectResult(body, "B10-read", "B10_AFTER_TURN_DONE"); return text("B10_LATE_RESULT_AUTO_PROCESSED"); }
        return unexpected(call);
      }),
      runOptions(ctx) { const built = options(ctx, [{ tool: "B10-spawn", alias: "worker", background: true }], [child]); actors = built.actors; return built.proxy; },
      async run(ctx) {
        const acp = await startBackgroundAcp(ctx, actors, spawns);
        let primaryFailure: unknown;
        try {
          const first = await acp.enqueue("turn-1", "Execute B10 without any second user prompt.", "00000000-0000-0000-0000-000000001001");
          await ctx.run.waitReached(child, { timeout: 30_000 }); await waitCall(ctx, rootCall("reason:2"));
          const waitingAt = performance.now();
          // The child response is still gated. Only an actual ACP terminal proves the parent returned.
          await acp.done(first.requestId, "end_turn", 30_000);
          const turnCompletionMs = performance.now() - waitingAt;
          expect(turnCompletionMs).toBeLessThan(30_000); await acp.idle();
          expect(acp.executions()).toHaveLength(1);
          expect(rootPayloads(ctx).filter((payload) => payload.type !== "message" && JSON.stringify(payload).includes("pending_handoff"))).toHaveLength(0);
          await assertMissingFile(ctx, "b10-after-turn.txt");
          expect(ctx.proxy.snapshot(ctx.runId).calls.find((call: any) => call.identity.owner === "worker")?.terminal).toBeNull();
          actors.arm("continuation"); ctx.run.release(child);
          await waitCall(ctx, rootCall("reason:2", "continuation"));
          await expect.poll(() => { acp.healthy(); return JSON.stringify(persistedTrace(ctx).messages); }, { timeout: 30_000 }).toContain("B10_LATE_RESULT_AUTO_PROCESSED");
          await acp.idle(); await assertFile(ctx, "b10-after-turn.txt", "B10_AFTER_TURN_DONE\n");
          await assertChildWakes(ctx, acp, first, [
            { execution: "continuation", tool: "B10-spawn", report: "B10_CHILD_FINISHED_AFTER_TURN_DONE" },
          ]);
          expectResult(requestBody(ctx, rootCall("reason:2", "continuation")), "B10-read", "B10_AFTER_TURN_DONE");
          assertCanonicalResultOnce(ctx, "B10_CHILD_FINISHED_AFTER_TURN_DONE"); expect(countRootUserInputs(ctx)).toBe(1);
          expect(new Set(actors.seen.filter((call) => call.owner === ctx.sessionIds.root).map((call) => call.execution)).size).toBe(2);
          ctx.observe("actual-turn-done-before-child", { turnCompletionMs, originalRequestId: first.requestId, userInputs: 1, rootExecutions: 2 });
        } catch (error) { primaryFailure = error; throw error; }
        finally { try { await acp.close(); } catch (error) { if (!primaryFailure) throw error; ctx.observe("acp-cleanup-error", String(error)); } }
        const tui = await ctx.startTui("root", { rows: 65 });
        await tui.waitFor(healthy(ctx, (screen) => screen.includes("B10_LATE_RESULT_AUTO_PROCESSED")), "ACP late result restored in real TUI history");
        await assertOsc(tui, "idle", "historical-completion-is-not-live"); await tui.save("late-result-history");
      },
    });
  });

  it("B11 Stop retires only this execution, a fresh child result can still wake the parent", async () => {
    let actors: AgentIdentities;
    const first = identity("first", "reason:1"), second = identity("second", "reason:1"), parent = rootCall("reason:2"), continuation = rootCall("reason:1", "continuation");
    const spawns = [delegate("B11-first", "B11_FIRST_WORK", true), delegate("B11-second", "B11_SECOND_WORK", true)];
    await runReplayScenario({ id: "B11", title: "停止当前执行后不补跑，下一份 child 结果独立唤醒", configVersion: CONFIG_VERSION,
      configure: configureBackground,
      upstream: async () => backgroundProvider((call, body) => {
        if (call.owner === "root" && call.execution === "turn-1" && call.call === "reason:1") return tools(...spawns);
        if (call.owner === "root" && call.execution === "turn-1" && call.call === "reason:2") return text("B11_FORBIDDEN_CANCELLED_PARENT_TAIL");
        if (["first", "second"].includes(call.owner) && call.call === "reason:1") return tools(write(`B11-write-${call.owner}`, `b11-${call.owner}.txt`, `B11_${call.owner}_FILE\n`));
        if (["first", "second"].includes(call.owner) && call.call === "reason:2") return text(`B11_${call.owner}_REPORT`);
        if (call.owner === "root" && call.execution === "continuation" && call.call === "reason:1") { expect(JSON.stringify(body.messages)).toContain("B11_first_REPORT"); return text("B11_FORBIDDEN_CANCELLED_CONTINUATION_TAIL"); }
        if (call.owner === "root" && call.execution === "second-result" && call.call === "reason:1") {
          expect(JSON.stringify(body.messages)).toContain("B11_second_REPORT"); return tools(read("B11-read-first", "b11-first.txt"), read("B11-read-second", "b11-second.txt"));
        }
        if (call.owner === "root" && call.execution === "second-result" && call.call === "reason:2") {
          expectResult(body, "B11-read-first", "B11_first_FILE"); expectResult(body, "B11-read-second", "B11_second_FILE"); return text("B11_NEW_RESULT_WOKE_PARENT");
        }
        return unexpected(call);
      }),
      runOptions(ctx) { const built = options(ctx, [{ tool: "B11-first", alias: "first", background: true }, { tool: "B11-second", alias: "second", background: true }],
        [first, second, parent, continuation]); actors = built.actors; return built.proxy; },
      async run(ctx) {
        const acp = await startBackgroundAcp(ctx, actors, spawns);
        let primaryFailure: unknown;
        try {
          const initial = await acp.enqueue("turn-1", "Execute B11 first turn.", "00000000-0000-0000-0000-000000001101");
          for (const gate of [first, second, parent]) await ctx.run.waitReached(gate, { timeout: 30_000 });
          await acp.cancel(initial.requestId); await waitCall(ctx, parent, "client_abort");
          actors.arm("continuation"); ctx.run.release(first); await ctx.run.waitReached(continuation, { timeout: 30_000 });
          await acp.cancel(); await waitCall(ctx, continuation, "client_abort");
          // The stopped continuation cannot use the already delivered first result to restart.
          await acp.idle();
          for (let barrier = 0; barrier < 3; barrier++) {
            expect((await acp.snapshot()).activeRequestId).toBeUndefined();
            expect(acp.activeExecutions()).toEqual([]);
            expect(acp.executions()).toHaveLength(2);
          }
          expect(new Set(ctx.requests.filter((request) => request.context.owner === "root").map((request) => request.context.execution))).toEqual(new Set(["turn-1", "continuation"]));
          expect(JSON.stringify(acp.notifications)).not.toContain("B11_FORBIDDEN_CANCELLED_CONTINUATION_TAIL");
          actors.arm("second-result");
          ctx.run.release(second);
          await waitCall(ctx, rootCall("reason:2", "second-result"));
          await acp.idle();
          await assertChildWakes(ctx, acp, initial, [
            { execution: "continuation", tool: "B11-first", report: "B11_first_REPORT" },
            { execution: "second-result", tool: "B11-second", report: "B11_second_REPORT" },
          ]);
          expect(contentText(requestBody(ctx, continuation).messages)).not.toContain("B11_second_REPORT");
          for (const alias of ["first", "second"]) { await assertFile(ctx, `b11-${alias}.txt`, `B11_${alias}_FILE\n`); assertCanonicalResultOnce(ctx, `B11_${alias}_REPORT`); }
          expect(countRootUserInputs(ctx)).toBe(1);
          expect(new Set(ctx.requests.filter((request) => request.context.owner === "root").map((request) => request.context.execution))).toEqual(new Set(["turn-1", "continuation", "second-result"]));
          ctx.observe("stop-does-not-consume-new-results", { freshResultWakes: 1, rootExecutions: 3, userInputs: 1, orderedHostBarriers: 3 });
        } catch (error) { primaryFailure = error; throw error; }
        finally { try { await acp.close(); } catch (error) { if (!primaryFailure) throw error; ctx.observe("acp-cleanup-error", String(error)); } }
        const tui = await ctx.startTui("root", { rows: 65 });
        await tui.waitFor(healthy(ctx, (screen) => screen.includes("B11_NEW_RESULT_WOKE_PARENT")), "automatically delivered result persisted in real TUI");
        expect(await tui.screen()).not.toContain("B11_FORBIDDEN_CANCELLED_CONTINUATION_TAIL");
        expect(JSON.stringify(rootPayloads(ctx))).not.toContain("B11_FORBIDDEN_CANCELLED_CONTINUATION_TAIL");
        expect(JSON.stringify(rootPayloads(ctx))).not.toContain("B11_FORBIDDEN_CANCELLED_PARENT_TAIL");
        await assertOsc(tui, "idle", "restart-after-fresh-result");
      },
    });
  });

  it("B12 restarting the process restores completed child history without resurrecting execution or replaying tools", async () => {
    let actors: AgentIdentities;
    const child = identity("worker", "reason:1");
    await runReplayScenario({ id: "B12", title: "进程重启恢复 child 历史，不恢复旧执行、工具副作用或 working 状态", configVersion: CONFIG_VERSION,
      configure: configureBackground,
      upstream: async () => backgroundProvider((call, body) => {
        if (call.owner === "root" && call.execution === "turn-1" && call.call === "reason:1") return tools(delegate("B12-spawn", "B12_COMPLETED_CHILD_HISTORY", true));
        if (call.owner === "root" && call.execution === "turn-1" && call.call === "reason:2") return text("B12_PARENT_WAITING");
        if (call.owner === "worker" && call.call === "reason:1") return tools(write("B12-write", "b12-once.txt", "B12_CHILD_WROTE_ONCE\n"));
        if (call.owner === "worker" && call.call === "reason:2") return text("B12_CHILD_HISTORY_REPORT");
        if (call.owner === "root" && call.execution === "continuation" && call.call === "reason:1") { expect(JSON.stringify(body.messages)).toContain("B12_CHILD_HISTORY_REPORT"); return text("B12_FIRST_PROCESS_COMPLETE"); }
        if (call.owner === "root" && call.execution === "turn-2" && call.call === "reason:1") { expect(JSON.stringify(body.messages)).toContain("B12_FIRST_PROCESS_COMPLETE"); return tools(read("B12-after-restart-read", "b12-once.txt")); }
        if (call.owner === "root" && call.execution === "turn-2" && call.call === "reason:2") { expectResult(body, "B12-after-restart-read", "B12_CHILD_WROTE_ONCE"); return text("B12_RESTART_HISTORY_VERIFIED"); }
        return unexpected(call);
      }),
      runOptions(ctx) { const built = options(ctx, [{ tool: "B12-spawn", alias: "worker", background: true }], [child]); actors = built.actors; return built.proxy; },
      async run(ctx) {
        const first = await ctx.startTui("root", { rows: 60 }); actors.arm("turn-1"); await first.prompt("Execute B12 first process.");
        await ctx.run.waitReached(child, { timeout: 30_000 }); await completed(ctx, first, "B12_PARENT_WAITING");
        actors.arm("continuation"); ctx.run.release(child); await completed(ctx, first, "B12_FIRST_PROCESS_COMPLETE"); await assertOsc(first, "done", "first-process-done"); await first.stop();
        const before = ctx.requests.length, second = await ctx.startTui("root", { rows: 65 });
        await second.waitFor(healthy(ctx, (screen) => screen.includes("B12_FIRST_PROCESS_COMPLETE")), "completed parent and child history in restarted PTY");
        await assertOsc(second, "idle", "historical-child-is-not-working"); await second.command("tasks");
        await second.waitFor(healthy(ctx, (screen) => screen.includes("Total:")), "restarted Tasks panel is loaded");
        expect(await second.screen()).not.toContain("[running]"); expect(await second.screen()).not.toContain("[reconnecting]");
        await second.save("no-resurrected-background-task"); await second.key("Escape");
        await second.waitFor(healthy(ctx, (screen) => !screen.includes("─ Tasks ─")), "Tasks panel is actually closed before further input", 10_000);
        expect(ctx.requests.length).toBe(before); await assertFile(ctx, "b12-once.txt", "B12_CHILD_WROTE_ONCE\n");
        actors.arm("turn-2"); await second.prompt("Execute B12 verify stored history."); await completed(ctx, second, "B12_RESTART_HISTORY_VERIFIED");
        await assertOsc(second, "done", "new-explicit-turn-done"); expect(persistedTrace(ctx).children).toHaveLength(1);
        const childWrites = persistedTrace(ctx).messages.filter((entry) => entry.thread === actors.children.get("worker"))
          .flatMap((entry) => entry.message.tool_calls ?? []).filter((call: any) => call.name === "Write");
        expect(childWrites).toHaveLength(1); expect(ctx.requests.filter((request) => request.context.owner === "worker")).toHaveLength(2);
        assertCanonicalResultOnce(ctx, "B12_CHILD_HISTORY_REPORT"); expect(countRootUserInputs(ctx)).toBe(2);
        ctx.observe("history-is-not-live-execution", { processes: 2, childExecutions: 1, childWrites: 1, startupModelCalls: 0 });
      },
    });
  });
});
