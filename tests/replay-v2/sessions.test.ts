import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runReplayScenario } from "../../helpers/llm-replay-suite.js";
import type { ReplayTui } from "../../helpers/llm-replay-tui.js";
import { readFile, writeFile } from "node:fs/promises";
import { waitForTurnReply } from "./turn-evidence.js";

function event(type: string, data: object): string { return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`; }
function prefix(text: string): string {
  return event("message_start", { type: "message_start", message: { id: "session-response", type: "message", role: "assistant", model: "fixture-model", content: [], stop_reason: null, usage: { input_tokens: 30, output_tokens: 0 } } })
    + event("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })
    + event("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
}
function answer(text: string, tail = ""): string {
  return prefix(text) + (tail ? event("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: tail } }) : "")
    + event("content_block_stop", { type: "content_block_stop", index: 0 })
    + event("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12 } })
    + event("message_stop", { type: "message_stop" });
}
async function model(responseFor: (body: any) => { text: string; tail?: string }) {
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const response = responseFor(body);
      if (body.stream === false) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "session-complete", type: "message", role: "assistant", model: "fixture-model", content: [{ type: "text", text: response.text }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 30, output_tokens: 12 } }));
      } else { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(answer(response.text, response.tail)); }
    } catch (error) { res.destroy(error as Error); }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("no fixture address");
  return { url: `http://127.0.0.1:${address.port}`, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}
function key(execution: string, owner = "root") { return { owner, execution, call: "reason:1", attempt: 1, purpose: "reason" }; }
function bodyOf(entry: any): any { return JSON.parse(entry.request.body.toString()); }
// 自动标题是未录制的后台调用：按 seed 回放确定性 JSON，未列出 seed 时返回 null（会话无标题）。
function titleFor(mapping: Record<string, string>) {
  return ({ body }: { body: Buffer }): string | null => {
    const request = body.toString();
    const seed = Object.keys(mapping).find((marker) => request.includes(marker));
    return seed ? JSON.stringify({ title: mapping[seed] }) : null;
  };
}
async function waitForThreadTitle(world: { home: string }, thread: string, title: string) {
  // The title request is independent of the reply and is not counted by the model proxy.
  const db = new DatabaseSync(path.join(world.home, ".peri/threads/threads.db"), { readOnly: true });
  try {
    const query = db.prepare("SELECT title FROM threads WHERE id = ?");
    await expect.poll(() => query.get(thread)?.title, { timeout: 10_000 }).toBe(title);
  } finally { db.close(); }
}
async function chooseThread(tui: ReplayTui, title: string): Promise<void> {
  const rows = (s: string) => s.split("\n").filter((line) => /A_STREAM_IN_BACKGROUND|B_SEED_HISTORY/.test(line) && /\d+ messages?\s*$/.test(line));
  const selected = (line: string) => line.trimStart().startsWith(">");
  // Reopening the picker preserves selection. Navigate from the rendered row, without racing Home.
  const screen = await tui.waitFor((s: string) => s.includes("Threads") && rows(s).length === 2 && rows(s).some(selected), "both titled threads listed");
  const visible = rows(screen);
  const target = visible.findIndex((line) => line.includes(title));
  expect(target).toBeGreaterThanOrEqual(0);
  const current = visible.findIndex(selected);
  if (target !== current) {
    await tui.key(target < current ? "Up" : "Down");
    await tui.waitFor((s: string) => rows(s).some((line) => selected(line) && line.includes(title)), "target thread selected");
  }
  await tui.save(`select-${title}`); await tui.key("Enter");
  await tui.waitFor((s: string) => !s.includes("Enter resume"), "thread picker closes after selecting the target");
}
function persisted(world: { home: string }): any[] {
  const db = new DatabaseSync(path.join(world.home, ".peri", "threads", "threads.db"), { readOnly: true });
  try { return db.prepare("SELECT thread_id, content FROM messages").all(); } finally { db.close(); }
}

describe("replay v2 · sessions and terminal lifecycle", () => {
  it("U01 a new process restores completed history and continues the same session", { timeout: 120_000 }, async () => {
    await runReplayScenario({ id: "U01", title: "进程重启后恢复历史并在原会话续聊", upstream: async () => model((body) => ({ text: JSON.stringify(body.messages).includes("AFTER_PROCESS_RESTART") ? "RESTART_CONTINUATION_DONE" : "BEFORE_RESTART_STORED" })), async run(ctx) {
      ctx.identity.arm(ctx.sessionIds.root!, "before-restart");
      let tui = await ctx.startTui("root", { label: "first-process" }); await tui.prompt("BEFORE_PROCESS_RESTART");
      await waitForTurnReply(tui, ctx.world, ctx.sessionIds.root!, "BEFORE_RESTART_STORED", "first turn persisted");
      await ctx.proxy.waitFor(ctx.runId, (s: any) => s.active === 0 && s.calls.length === 1);
      ctx.identity.finish(ctx.sessionIds.root!); await tui.save("before-exit"); await tui.stop();
      expect(persisted(ctx.world).filter((r) => r.thread_id === ctx.sessionIds.root && r.content.includes("BEFORE_RESTART_STORED"))).toHaveLength(1);
      tui = await ctx.startTui("root", { label: "second-process" });
      await tui.waitFor((s) => s.includes("BEFORE_RESTART_STORED"), "history restored in a fresh process");
      expect(ctx.requests).toHaveLength(1);
      ctx.identity.arm(ctx.sessionIds.root!, "after-restart"); await tui.prompt("AFTER_PROCESS_RESTART");
      await waitForTurnReply(tui, ctx.world, ctx.sessionIds.root!, "RESTART_CONTINUATION_DONE", "continued same session");
      await ctx.proxy.waitFor(ctx.runId, (s: any) => s.active === 0 && s.calls.length === 2);
      expect(JSON.stringify(bodyOf(ctx.requests[1]).messages)).toContain("BEFORE_RESTART_STORED");
      expect(ctx.requests[1].context.owner).toBe(ctx.requests[0].context.owner);
      expect(ctx.requests[1].context.execution).not.toBe(ctx.requests[0].context.execution);
      ctx.identity.finish(ctx.sessionIds.root!); await tui.save("continued");
    } });
  });

  it("U02 switching the real TUI settles the old stream and routes later inputs correctly", { timeout: 180_000 }, async () => {
    await runReplayScenario({ id: "U02", title: "同一 TUI 流式期间切换会话，旧流关闭且返回可续聊", sessionNames: ["A", "B"],
      upstream: async () => model((body) => { const text = JSON.stringify(body.messages);
        if (text.includes("A_CONTINUE_AFTER_SWITCH")) return { text: "A_RETURNED_CONTINUATION" };
        if (text.includes("B_CONTINUE_IN_FOCUS")) return { text: "B_FOCUSED_REPLY" };
        if (text.includes("A_STREAM_IN_BACKGROUND")) return { text: "A_STREAM_PREFIX", tail: " A_STREAM_FINISHED" };
        return { text: "B_HISTORY_ANCHOR" };
      }), runOptions: () => ({ gates: [{ identity: key("active-a", "A"), afterBytes: Buffer.byteLength(prefix("A_STREAM_PREFIX")) }], titleResponse: titleFor({ B_SEED_HISTORY: "B_SEED_HISTORY", A_STREAM_IN_BACKGROUND: "A_STREAM_IN_BACKGROUND" }) }), async run(ctx) {
        ctx.identity.arm(ctx.sessionIds.B!, "seed-b");
        let tui = await ctx.startTui("B", { label: "seed" }); await tui.prompt("B_SEED_HISTORY");
        await waitForTurnReply(tui, ctx.world, ctx.sessionIds.B!, "B_HISTORY_ANCHOR", "B initial history");
        await ctx.proxy.waitFor(ctx.runId, (s: any) => s.active === 0 && s.calls.length === 1);
        await waitForThreadTitle(ctx.world, ctx.sessionIds.B!, "B_SEED_HISTORY");
        ctx.identity.finish(ctx.sessionIds.B!); await tui.stop();
        tui = await ctx.startTui("A", { label: "switching" });
        ctx.identity.arm(ctx.sessionIds.A!, "active-a"); await tui.prompt("A_STREAM_IN_BACKGROUND");
        await ctx.run.waitReached(key("active-a", "A"));
        await tui.waitFor((s) => s.includes("A_STREAM_PREFIX"), "A prefix visible");
        await waitForThreadTitle(ctx.world, ctx.sessionIds.A!, "A_STREAM_IN_BACKGROUND");
        await tui.command("threads"); await chooseThread(tui, "B_SEED_HISTORY");
        await tui.waitFor((s) => s.includes("B_HISTORY_ANCHOR") && !s.includes("A_STREAM_PREFIX"), "focused B history");
        // Peri load_session explicitly closes the old session; switching must cancel its transport.
        await ctx.proxy.waitFor(ctx.runId, (s: any) => s.calls.some((c: any) => c.identity.owner === "A" && c.terminal === "client_abort"));
        ctx.identity.finish(ctx.sessionIds.A!);
        await tui.save("b-focused-after-a-closed");
        ctx.identity.arm(ctx.sessionIds.B!, "focused-b"); await tui.prompt("B_CONTINUE_IN_FOCUS");
        await waitForTurnReply(tui, ctx.world, ctx.sessionIds.B!, "B_FOCUSED_REPLY", "B completes after the route switch");
        ctx.identity.finish(ctx.sessionIds.B!);
        await ctx.proxy.waitFor(ctx.runId, (s: any) => s.active === 0 && s.calls.length === 3);
        expect(await tui.screen()).not.toContain("A_STREAM_FINISHED");
        await tui.command("threads"); await chooseThread(tui, "A_STREAM_IN_BACKGROUND");
        const screen = await tui.waitFor((s) => s.split("\n").some((line) => /│\s+A_STREAM_IN_BACKGROUND\s*$/.test(line)) && !s.includes("B_FOCUSED_REPLY"), "return to A user history after its stream was closed");
        expect(screen).not.toContain("B_FOCUSED_REPLY"); expect(screen).not.toContain("A_STREAM_FINISHED");
        ctx.identity.arm(ctx.sessionIds.A!, "returned-a"); await tui.prompt("A_CONTINUE_AFTER_SWITCH");
        await waitForTurnReply(tui, ctx.world, ctx.sessionIds.A!, "A_RETURNED_CONTINUATION", "new execution in A");
        await ctx.proxy.waitFor(ctx.runId, (s: any) => s.active === 0 && s.calls.length === 4);
        expect(JSON.stringify(bodyOf(ctx.requests[3]).messages)).toContain("A_STREAM_IN_BACKGROUND");
        expect(JSON.stringify(bodyOf(ctx.requests[3]).messages)).not.toContain("A_STREAM_FINISHED");
        expect(JSON.stringify(bodyOf(ctx.requests[3]).messages)).not.toContain("B_FOCUSED_REPLY");
        ctx.identity.finish(ctx.sessionIds.A!); await tui.save("returned-a");
        const a = persisted(ctx.world).filter((r) => r.thread_id === ctx.sessionIds.A).map((r) => r.content).join("\n");
        const b = persisted(ctx.world).filter((r) => r.thread_id === ctx.sessionIds.B).map((r) => r.content).join("\n");
        expect(a).toContain("A_RETURNED_CONTINUATION"); expect(a).not.toContain("A_STREAM_FINISHED"); expect(a).not.toContain("B_FOCUSED_REPLY");
        expect(b).toContain("B_FOCUSED_REPLY"); expect(b).not.toContain("A_STREAM_FINISHED");
      } });
  });

  it("U03 passive Steers wait for explicit dispatch and execute once in user order", { timeout: 120_000 }, async () => {
    await runReplayScenario({ id: "U03", title: "流式期间连续提交输入，按用户顺序各执行一次", upstream: async () => model((body) => {
      const text = JSON.stringify(body.messages);
      return { text: text.includes("QUEUE_THIRD_INPUT") ? "THIRD_QUEUE_REPLY" : text.includes("QUEUE_SECOND_INPUT") ? "SECOND_QUEUE_REPLY" : "FIRST_QUEUE_PREFIX", tail: text.includes("QUEUE_SECOND_INPUT") ? "" : " FIRST_QUEUE_DONE" };
    }), runOptions: () => ({ gates: [{ identity: key("first"), afterBytes: Buffer.byteLength(prefix("FIRST_QUEUE_PREFIX")) }] }), async run(ctx) {
      const root = ctx.sessionIds.root!;
      const tui = await ctx.startTui("root"); ctx.identity.arm(root, "first");
      await tui.prompt("QUEUE_FIRST_INPUT"); await ctx.run.waitReached(key("first"));
      await tui.waitFor((s) => s.includes("FIRST_QUEUE_PREFIX"), "first active stream");
      await tui.prompt("QUEUE_SECOND_INPUT"); await tui.prompt("QUEUE_THIRD_INPUT");
      const markers = ["QUEUE_SECOND_INPUT", "QUEUE_THIRD_INPUT"];
      const sendRow = (screen: string, marker: string) => screen.split("\n").findIndex((line) => line.includes(marker) && line.includes("↑"));
      await tui.waitFor(ctx.checked((s) => s.includes("Pending 2") && markers.every((marker) => sendRow(s, marker) >= 0)), "both Steers can be sent while the first stream is active");
      const db = new DatabaseSync(path.join(ctx.world.home, ".peri/threads/threads.db"), { readOnly: true });
      let screen: string;
      try {
        const pending = db.prepare("SELECT id, original_draft FROM thread_mq WHERE thread_id = ? AND source = 'user_input' ORDER BY enqueued_at, id");
        const inputs = pending.all(root);
        expect(inputs.map((row) => row.original_draft)).toEqual(markers);
        expect(ctx.requests).toHaveLength(1); await tui.save("two-inputs-queued");
        ctx.run.release(key("first"));
        // A text-only turn has no next tool boundary. Check the same pending IDs
        // after it ends and after each click, before arming the next execution.
        for (const [index, action] of ["second", "third"].entries()) {
          const reply = index === 0 ? "FIRST_QUEUE_DONE" : "SECOND_QUEUE_REPLY";
          const idle = await waitForTurnReply(tui, ctx.world, root, reply, "preceding turn settled", {
            predicate: ctx.checked((s) => s.includes("Keep Going") && s.includes(`Pending ${2 - index}`)
              && markers.slice(index).every((marker) => sendRow(s, marker) >= 0)),
          });
          await ctx.waitForCalls((s) => s.active === 0 && s.calls.length === index + 1);
          ctx.identity.finish(root);
          expect(pending.all(root)).toEqual(inputs.slice(index));
          expect(ctx.requests).toHaveLength(index + 1);
          await tui.save(`before-dispatch-${action}`);
          const row = sendRow(idle, markers[index]!);
          ctx.identity.arm(root, action);
          await tui.clickAt(idle.split("\n")[row]!.indexOf("↑") + 1, row + 1);
        }
        screen = await waitForTurnReply(tui, ctx.world, root, "THIRD_QUEUE_REPLY", "queued turns completed", { predicate: ctx.checked(() => true) });
        await ctx.waitForCalls((s) => s.active === 0 && s.calls.length === 3);
        expect(pending.all(root)).toEqual([]);
        const delivered = db.prepare("SELECT message_id FROM messages WHERE thread_id = ? AND role = 'user' ORDER BY rowid").all(root);
        expect(delivered).toHaveLength(3);
        expect(delivered.slice(1).map((row) => row.message_id)).toEqual(inputs.map((row) => row.id));
      } finally { db.close(); }
      const bodies = ctx.requests.map(bodyOf).map((b: any) => JSON.stringify(b.messages));
      expect(bodies[0]).not.toContain("QUEUE_SECOND_INPUT"); expect(bodies[1]).toContain("QUEUE_SECOND_INPUT");
      expect(bodies[1]).not.toContain("QUEUE_THIRD_INPUT"); expect(bodies[2]).toContain("SECOND_QUEUE_REPLY");
      expect(bodies[2]).toContain("QUEUE_THIRD_INPUT");
      expect(screen).toContain("SECOND_QUEUE_REPLY");
      expect(screen.indexOf("SECOND_QUEUE_REPLY")).toBeLessThan(screen.indexOf("THIRD_QUEUE_REPLY"));
      expect(new Set(ctx.requests.map((r: any) => r.context.execution)).size).toBe(3);
      ctx.identity.finish(ctx.sessionIds.root!); await tui.save("queue-completed");
    } });
  });

  it("U04 clear creates a fresh conversation without leaking old messages", { timeout: 120_000 }, async () => {
    let awaitingFresh = false;
    let freshId = "";
    await runReplayScenario({ id: "U04", title: "/clear 创建新会话且不把旧上下文发给模型", upstream: async () => model((body) => ({ text: JSON.stringify(body.messages).includes("AFTER_CLEAR_INPUT") ? "FRESH_SESSION_REPLY" : "PRIVATE_OLD_SESSION_REPLY" })),
      runOptions: (ctx) => ({ resolveContext: async (raw: any, run: any) => {
        if (awaitingFresh && raw.owner !== ctx.sessionIds.root && !freshId) {
          const db = new DatabaseSync(path.join(ctx.world.home, ".peri", "threads", "threads.db"), { readOnly: true });
          let roots: Array<{ id: string }>;
          try { roots = db.prepare("SELECT id FROM threads WHERE id <> ? AND parent_thread_id IS NULL").all(ctx.sessionIds.root) as Array<{ id: string }>; } finally { db.close(); }
          expect(roots).toHaveLength(1); expect(roots[0]!.id).toBe(raw.owner);
          freshId = roots[0]!.id;
          ctx.identity.register(freshId, "fresh", "only new persisted root after explicit /clear and user submission");
          ctx.identity.arm(freshId, "fresh-input");
        }
        await ctx.identity.resolve(raw, run);
      } }), async run(ctx) {
      const tui = await ctx.startTui("root"); ctx.identity.arm(ctx.sessionIds.root!, "old");
      await tui.prompt("BEFORE_CLEAR_INPUT");
      await waitForTurnReply(tui, ctx.world, ctx.sessionIds.root!, "PRIVATE_OLD_SESSION_REPLY", "old session complete");
      await ctx.proxy.waitFor(ctx.runId, (s: any) => s.active === 0 && s.calls.length === 1);
      ctx.identity.finish(ctx.sessionIds.root!); await tui.command("clear");
      await tui.waitFor((s) => !s.includes("PRIVATE_OLD_SESSION_REPLY") && !s.includes("BEFORE_CLEAR_INPUT"), "clear hides previous transcript");
      awaitingFresh = true; await tui.prompt("AFTER_CLEAR_INPUT");
      await waitForTurnReply(tui, ctx.world, () => freshId, "FRESH_SESSION_REPLY", "fresh session completes", { predicate: ctx.checked(() => true) });
      await ctx.proxy.waitFor(ctx.runId, (s: any) => s.active === 0 && s.calls.length === 2);
      expect(freshId).not.toBe(""); expect(freshId).not.toBe(ctx.sessionIds.root);
      const body = JSON.stringify(bodyOf(ctx.requests[1]).messages);
      expect(body).not.toContain("BEFORE_CLEAR_INPUT"); expect(body).not.toContain("PRIVATE_OLD_SESSION_REPLY");
      expect(ctx.requests[1].context.owner).not.toBe(ctx.requests[0].context.owner);
      ctx.identity.finish(freshId); await tui.save("fresh-session");
    } });
  });

  it("U05 resizing long Markdown preserves an unsent draft and conversation", { timeout: 120_000 }, async () => {
    const markdown = "# Layout case\n\n| Name | Value |\n|---|---|\n| Unicode | 中文 🚀 |\n\n```ts\nconst stable = true;\n```\n\n" + Array.from({ length: 35 }, (_, i) => `Line ${i + 1}: preserved history`).join("\n") + "\nLAYOUT_REPLY_END";
    await runReplayScenario({ id: "U05", title: "长 Markdown 窄屏缩放后草稿与上下文保持", upstream: async () => model((body) => ({ text: JSON.stringify(body.messages).includes("DRAFT_SURVIVES_RESIZE") ? "RESIZED_INPUT_CONSUMED" : markdown })), runOptions: () => ({ titleResponse: titleFor({ RENDER_LONG_MARKDOWN: "RENDER_LONG_MARKDOWN" }) }), async run(ctx) {
      const tui = await ctx.startTui("root", { rows: 60 }); ctx.identity.arm(ctx.sessionIds.root!, "layout"); await tui.prompt("RENDER_LONG_MARKDOWN");
      const rendered = await waitForTurnReply(tui, ctx.world, ctx.sessionIds.root!, "LAYOUT_REPLY_END", "long markdown completed");
      expect(rendered).toContain("Name"); expect(rendered).toContain("Value");
      expect(rendered).toContain("中文 🚀"); expect(rendered).toContain("const stable = true;");
      await tui.save("markdown-before-resize");
      await ctx.proxy.waitFor(ctx.runId, (s: any) => s.active === 0 && s.calls.length === 1); ctx.identity.finish(ctx.sessionIds.root!);
      await tui.type("DRAFT_SURVIVES_RESIZE"); await tui.waitFor((s) => s.includes("DRAFT_SURVIVES_RESIZE"), "draft visible");
      await tui.resize(64, 24);
      const narrow = await tui.waitFor((s) => s.includes("DRAFT_SURVIVES_RESIZE") && s.includes("LAYOUT_REPLY_END") && s.split("\n").some((line) => /^\s*─{35,45} RENDER_LONG_MARKDOWN\s*$/.test(line)), "draft and reflowed composer at narrow width");
      expect(narrow.split("\n")).toHaveLength(24);
      expect(ctx.requests).toHaveLength(1); await tui.save("narrow-draft");
      await tui.resize(120, 40); await tui.waitFor((s) => s.includes("DRAFT_SURVIVES_RESIZE"), "draft restored at wide width");
      ctx.identity.arm(ctx.sessionIds.root!, "resized-input"); await tui.key("Enter");
      await waitForTurnReply(tui, ctx.world, ctx.sessionIds.root!, "RESIZED_INPUT_CONSUMED", "draft submits once");
      await ctx.proxy.waitFor(ctx.runId, (s: any) => s.active === 0 && s.calls.length === 2);
      const body = JSON.stringify(bodyOf(ctx.requests[1]).messages); expect(body).toContain("中文 🚀"); expect(body).toContain("const stable = true;");
      expect((body.match(/DRAFT_SURVIVES_RESIZE/g) ?? []).length).toBe(1);
      ctx.identity.finish(ctx.sessionIds.root!); await tui.save("resized-completed");
    } });
  });

  it("U06 async compaction overlaps Reason and its committed summary survives a fresh process", { timeout: 120_000 }, async () => {
    const reason = key("pressure");
    const compact = { ...reason, purpose: "compact", call: "compact:1:0:0" };
    let pressureSubmitted = false;
    await runReplayScenario({
      id: "U06", title: "异步压缩与推理并发，重启后按原位置使用已提交摘要",
      async configure(world) {
        const file = path.join(world.home, ".peri/settings.json");
        const settings = JSON.parse(await readFile(file, "utf8"));
        // Exercise resident pressure underneath the context ceiling. The first
        // reply exceeds the byte budget and remains a single closed replay unit.
        settings.config.compact = {
          auto_compact_enabled: true, auto_compact_threshold: 1,
          max_resident_history_bytes: 32_768, summary_max_tokens: 16_000,
        };
        await writeFile(file, JSON.stringify(settings), { mode: 0o600 });
      },
      upstream: async () => model((body) => {
        const messages = JSON.stringify(body.messages);
        if (body.stream === false || !body.tools?.length) {
          if (!messages.includes("ORIGINAL_LONG_REPLY_731")) throw new Error("unrelated summary input");
          return { text: "<summary>COMPACT_SUMMARY_KEPT: The prior completed task recorded the seed value 731.</summary>" };
        }
        if (messages.includes("CONTINUE_AFTER_COMPACT")) {
          if (!messages.includes("COMPACT_SUMMARY_KEPT")) throw new Error("missing committed summary on restart");
          return { text: "COMPACT_CONTINUATION_DONE" };
        }
        if (messages.includes("KEEP_WORKING_DURING_COMPACT")) return { text: "PARALLEL_REASON_STARTED", tail: " PARALLEL_REASON_DONE" };
        if (!messages.includes("COMPACT_SEED_INPUT_731")) throw new Error("unexpected U06 request");
        // 68k+ characters leave the initial summary target at 8,000 tokens
        // even when Compact caps it by the selected source's token estimate.
        return { text: "ORIGINAL_LONG_REPLY_731\n" + ("history detail ".repeat(5) + "\n").repeat(900) + "COMPACT_SEED_DONE" };
      }),
      runOptions: (ctx) => ({
        // Neither HTTP arrival order nor an additional user action identifies
        // the worker. Both operations belong to the same armed user execution.
        resolveContext: async (raw: any, run: any) => {
          if (pressureSubmitted) {
            expect(raw.owner).toBe(ctx.sessionIds.root);
            const first = raw.purpose === "compact" ? compact : reason;
            expect(raw).toMatchObject({ purpose: first.purpose, call: first.call, attempt: 1 });
            ctx.identity.arm(raw.owner, "pressure", { purpose: first.purpose, call: first.call });
            pressureSubmitted = false;
          }
          await ctx.identity.resolve(raw, run);
        },
        gates: [
          { identity: compact, afterBytes: 0 },
          { identity: reason, afterBytes: Buffer.byteLength(prefix("PARALLEL_REASON_STARTED")) },
        ],
      }),
      async run(ctx) {
        const owner = ctx.sessionIds.root!;
        let tui = await ctx.startTui("root");
        ctx.identity.arm(owner, "seed-history");
        await tui.prompt("COMPACT_SEED_INPUT_731");
        await waitForTurnReply(tui, ctx.world, owner, "COMPACT_SEED_DONE", "long reply committed", { predicate: ctx.checked(() => true) });
        await ctx.waitForCalls(s => s.active === 0 && s.calls.length === 1);
        ctx.identity.finish(owner);

        pressureSubmitted = true;
        await tui.prompt("KEEP_WORKING_DURING_COMPACT");
        await Promise.all([ctx.run.waitReached(compact, { timeout: 30_000 }), ctx.run.waitReached(reason, { timeout: 30_000 })]);
        await tui.waitFor(ctx.checked((s: string) => s.includes("PARALLEL_REASON_STARTED")), "Reason streams while the summary is paused");
        expect(ctx.requests).toHaveLength(3);
        const worker = ctx.requests.find(r => r.context.purpose === "compact")!;
        const current = ctx.requests.find(r => r.context.execution === "pressure" && r.context.purpose === "reason")!;
        expect(worker.context).toMatchObject(compact);
        expect(current.context).toMatchObject(reason);
        const segment = JSON.stringify(bodyOf(worker).messages);
        expect(segment).toContain("ORIGINAL_LONG_REPLY_731");
        expect(segment).not.toContain("COMPACT_SEED_INPUT_731");
        expect(segment).not.toContain("KEEP_WORKING_DURING_COMPACT");
        expect(JSON.stringify(bodyOf(current).messages)).toContain("ORIGINAL_LONG_REPLY_731");
        expect(persisted(ctx.world).some(r => r.content.includes("COMPACT_SUMMARY_KEPT"))).toBe(false);
        await tui.save("reason-with-summary-pending");

        ctx.run.release(compact);
        // The proxy's active count also includes cassette writes and cleanup.
        await ctx.waitForCalls(s => s.calls.some((c: any) => c.identity.purpose === "compact" && c.state === "complete")
          && s.calls.some((c: any) => c.identity.purpose === "reason" && c.state === "streaming"));
        ctx.run.release(reason);
        await waitForTurnReply(tui, ctx.world, owner, "PARALLEL_REASON_DONE", "concurrent reply committed", { predicate: ctx.checked(() => true) });
        await ctx.waitForCalls(s => s.active === 0 && s.calls.length === 3);
        await expect.poll(() => persisted(ctx.world).filter(r => r.thread_id === owner && r.content.includes("COMPACT_SUMMARY_KEPT")).length,
          { timeout: 15_000 }).toBe(1);
        ctx.identity.finish(owner);
        await tui.save("compacted");
        await tui.stop();

        const db = new DatabaseSync(path.join(ctx.world.home, ".peri/threads/threads.db"), { readOnly: true });
        try {
          const source = db.prepare("SELECT message_id, excluded, projection FROM messages WHERE thread_id = ? AND content LIKE '%ORIGINAL_LONG_REPLY_731%'").get(owner)!;
          const summary = db.prepare("SELECT message_id, excluded, projection FROM messages WHERE thread_id = ? AND content LIKE '%COMPACT_SUMMARY_KEPT%'").get(owner)!;
          expect(source.excluded).toBe(1);
          expect(summary.excluded).toBe(0);
          expect(JSON.parse(String(source.projection)).superseded_by).toBe(summary.message_id);
          expect(JSON.parse(String(summary.projection)).compact_range.source).toEqual([source.message_id, source.message_id]);
        } finally { db.close(); }

        tui = await ctx.startTui("root", { label: "after-compact-restart" });
        expect(ctx.requests).toHaveLength(3);
        ctx.identity.arm(owner, "after-compact");
        await tui.prompt("CONTINUE_AFTER_COMPACT");
        await waitForTurnReply(tui, ctx.world, owner, "COMPACT_CONTINUATION_DONE", "continued from committed summary", { predicate: ctx.checked(() => true) });
        await ctx.waitForCalls(s => s.active === 0 && s.calls.length === 4);
        const continuation = ctx.requests[3]!;
        expect(continuation.context).toMatchObject(key("after-compact"));
        const messages = JSON.stringify(bodyOf(continuation).messages);
        expect(messages).toMatch(/COMPACT_SEED_INPUT_731.*COMPACT_SUMMARY_KEPT.*KEEP_WORKING_DURING_COMPACT.*PARALLEL_REASON_DONE.*CONTINUE_AFTER_COMPACT/);
        expect(messages.split("COMPACT_SUMMARY_KEPT")).toHaveLength(2);
        expect(messages).not.toContain("ORIGINAL_LONG_REPLY_731");
        expect(messages).not.toContain("history detail");
        ctx.identity.finish(owner);
        await tui.save("continued-after-compact");
      },
    });
  });
});
