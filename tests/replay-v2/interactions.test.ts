import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runReplayScenario } from "../../helpers/llm-replay-suite.js";
import { waitForTurnReply } from "./turn-evidence.js";

function event(type: string, data: object): string { return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`; }
function answer(value: string | { id: string; name: string; input: object }): string {
  const tool = typeof value !== "string";
  return event("message_start", { type: "message_start", message: { id: "interaction-response", type: "message", role: "assistant", model: "fixture-model", content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } })
    + event("content_block_start", { type: "content_block_start", index: 0, content_block: tool ? { type: "tool_use", id: value.id, name: value.name, input: {} } : { type: "text", text: "" } })
    + event("content_block_delta", { type: "content_block_delta", index: 0, delta: tool ? { type: "input_json_delta", partial_json: JSON.stringify(value.input) } : { type: "text_delta", text: value } })
    + event("content_block_stop", { type: "content_block_stop", index: 0 })
    + event("message_delta", { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn" }, usage: { output_tokens: 10 } })
    + event("message_stop", { type: "message_stop" });
}
function results(body: any): any[] { return (body.messages ?? []).flatMap((message: any) => Array.isArray(message.content) ? message.content.filter((block: any) => block.type === "tool_result") : []); }
function contentText(content: any): string { return typeof content === "string" ? content : content.map((block: any) => block.text).join("\n"); }
async function model(responseFor: (body: any) => string) {
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "text/event-stream" }); res.end(responseFor(body));
    } catch (error) { res.destroy(error as Error); }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("no fixture address");
  return { url: `http://127.0.0.1:${address.port}`, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}
const question = (header: string, multiSelect = false) => ({ header, question: `Choose ${header}`, multiSelect,
  options: [{ label: "Alpha", description: "First option" }, { label: "Beta", description: "Second option" }, { label: "Gamma", description: "Third option" }] });

// These fixture targets are ASCII. SGR coordinates start at one in the current viewport.
function visibleCell(screen: string, text: string) {
  const lines = screen.split("\n");
  const row = lines.findIndex((line) => line.includes(text));
  if (row < 0) throw new Error(`Missing visible row ${text}\n${screen}`);
  return { row: row + 1, column: lines[row]!.indexOf(text) + 1 };
}

// The action row stays a few lines above the popup's horizontal bottom border,
// even when there is only one line of content.
function expectFooter(screen: string, button: string) {
  const { row, column } = visibleCell(screen, button);
  const between = screen.split("\n").slice(row).findIndex((line) =>
    /^[─━]{4}/u.test(line.slice(column - 1)));
  expect(between, `missing border below ${button}\n${screen}`).toBeGreaterThanOrEqual(0);
  expect(between, `${button} should be near the bottom\n${screen}`).toBeLessThanOrEqual(3);
}

describe("replay v2 · user interaction ownership", () => {
  it("U07 single-choice answer reaches the owning tool and model", { timeout: 120_000 }, async () => {
    await runReplayScenario({ id: "U07", title: "AskUser 单选回答返回原工具与模型", upstream: async () => model((body) => {
      const done = results(body).find((block) => block.tool_use_id === "single-question");
      return done ? answer("SINGLE_CHOICE_CONSUMED") : answer({ id: "single-question", name: "AskUserQuestion", input: { questions: [question("SINGLE_TARGET")] } });
    }), async run(ctx) {
      ctx.identity.arm(ctx.sessionIds.root!, "single");
      const tui = await ctx.startTui("root");
      await tui.prompt("RUN_SINGLE_CHOICE");
      const panel = await tui.waitFor((s) => s.includes("Ask User") && s.includes("SINGLE_TARGET") && s.includes("Alpha"), "single-choice panel");
      expect(panel).not.toContain("SINGLE_CHOICE_CONSUMED");
      await tui.key("Down"); await tui.key("Space");
      await tui.waitFor((s) => s.includes("◉ Beta"), "Beta selected");
      await tui.key("Escape");
      const modal = await tui.waitFor((s) => s.includes("Reject Answer") && /Confirm +Back/u.test(s), "reject confirmation over Ask User");
      expectFooter(modal, "Back");
      const back = visibleCell(modal, "Back");
      await tui.save("reject-confirmation");
      await tui.clickAt(back.column + 1, back.row);
      await tui.waitFor((s) => !s.includes("Reject Answer") && s.includes("Choose SINGLE_TARGET")
        && s.includes("◉ Beta"), "Back preserves the answer without rejecting or clicking through");
      await tui.save("selected"); await tui.key("Enter");
      await waitForTurnReply(tui, ctx.world, ctx.sessionIds.root!, "SINGLE_CHOICE_CONSUMED", "single-choice complete");
      await ctx.proxy.waitFor(ctx.runId, (s: any) => s.active === 0 && s.calls.length === 2);
      const requests = ctx.requests.map((r: any) => JSON.parse(r.request.body.toString()));
      const result = requests.flatMap(results).find((r: any) => r.tool_use_id === "single-question");
      expect(result).toBeDefined(); expect(contentText(result.content)).toBe("[问: SINGLE_TARGET]\n回答: Beta");
      expect(result.is_error ?? false).toBe(false);
      ctx.identity.finish(ctx.sessionIds.root!); await tui.save("completed");
    } });
  });

  it("U08 multiple questions preserve multi-select answers and order", { timeout: 120_000 }, async () => {
    await runReplayScenario({ id: "U08", title: "AskUser 多题多选保持答案顺序", upstream: async () => model((body) => {
      const done = results(body).find((block) => block.tool_use_id === "multi-question");
      return done ? answer("MULTI_CHOICE_CONSUMED") : answer({ id: "multi-question", name: "AskUserQuestion", input: { questions: [question("MULTIPLE_TARGET", true), question("SECOND_TARGET")] } });
    }), async run(ctx) {
      ctx.identity.arm(ctx.sessionIds.root!, "multiple");
      const tui = await ctx.startTui("root"); await tui.prompt("RUN_MULTIPLE_CHOICE");
      await tui.waitFor((s) => s.includes("Ask User") && s.includes("MULTIPLE_TARGET"), "multiple-choice panel");
      // Force a scroll while the recorded tool call is pending, then click the
      // description at its new screen row. Ignoring the offset toggles Alpha.
      await tui.save("before-resize");
      await tui.resize(120, 18);
      await tui.key("Space");
      const before = await tui.waitFor((s) => s.includes("◼ Alpha") && s.includes("◻ Beta")
        && s.includes("Second option"), "Alpha checked in the short panel");
      await tui.save("before-scroll");
      const original = visibleCell(before, "Second option");
      await tui.type(`\x1b[<65;${original.column};${original.row}M`);
      const after = await tui.waitFor((s) => s.includes("Second option")
        && visibleCell(s, "Second option").row < original.row, "wheel moves the description within Ask User");
      await tui.save("after-scroll");
      const target = visibleCell(after, "Second option");
      await tui.clickAt(target.column, target.row);
      await tui.waitFor((s) => s.includes("◼ Alpha") && s.includes("◼ Beta")
        && s.includes("◻ Gamma"), "click selects only Beta and keeps Alpha checked");
      await tui.save("scrolled-selection");
      await tui.clickAt(target.column, target.row);
      await tui.waitFor((s) => s.includes("◼ Alpha") && s.includes("◻ Beta"), "second click unchecks Beta");
      await tui.resize(120, 40);
      // The first redraw can still show the short scrolled panel at the new
      // bottom. Wait for the expanded panel with the tabs and saved answer.
      const compactRows = before.split("\n").length;
      await tui.waitFor((s) => {
        const lines = s.split("\n");
        const top = lines.findIndex((line) => /─+ Ask User ─+/u.test(line));
        const tabs = lines.findIndex((line) => line.includes("MULTIPLE_TARGET") && line.includes("SECOND_TARGET"));
        const question = lines.findIndex((line) => line.includes("Choose MULTIPLE_TARGET"));
        const bottom = lines.findIndex((line, index) => index > question && /^─+\s*$/u.test(line));
        return top >= 0 && tabs > top && question > tabs && bottom - top > compactRows && s.includes("> ◼ Alpha");
      }, "restored multiple-choice panel");
      await tui.key("Down");
      await tui.waitFor((s) => s.includes("> ◻ Beta"), "focus reaches unchecked Beta");
      await tui.key("Space");
      await tui.waitFor((s) => s.includes("◼ Alpha") && s.includes("◼ Beta"), "keyboard reselects Beta after mouse toggle");
      await tui.save("multiple-selected"); await tui.key("Tab");
      await tui.waitFor((s) => s.includes("Choose SECOND_TARGET"), "second question");
      await tui.key("Down");
      await tui.waitFor((s) => s.includes("> ○ Beta"), "focus reaches Beta on the second question");
      await tui.key("Down");
      await tui.waitFor((s) => s.includes("> ○ Gamma"), "focus reaches Gamma on the second question");
      await tui.key("Space");
      await tui.waitFor((s) => s.includes("◉ Gamma"), "Gamma selected");
      await tui.key("Enter");
      await waitForTurnReply(tui, ctx.world, ctx.sessionIds.root!, "MULTI_CHOICE_CONSUMED", "multi-choice complete");
      await ctx.proxy.waitFor(ctx.runId, (s: any) => s.active === 0 && s.calls.length === 2);
      const result = ctx.requests.map((r: any) => JSON.parse(r.request.body.toString())).flatMap(results).find((r: any) => r.tool_use_id === "multi-question");
      expect(result).toBeDefined();
      expect(contentText(result.content)).toBe("[问: MULTIPLE_TARGET]\n回答: Alpha, Beta\n\n[问: SECOND_TARGET]\n回答: Gamma");
      expect(result.is_error ?? false).toBe(false);
      ctx.identity.finish(ctx.sessionIds.root!); await tui.save("completed");
    } });
  });

  it("U09 deny prevents writes and a later explicit approval executes once", { timeout: 240_000 }, async () => {
    const exercise = (input: "keyboard" | "mouse") => runReplayScenario({
      id: "U09", title: "审批拒绝无副作用，下一轮允许只执行一次",
      upstream: async () => model((body) => {
        const messages = JSON.stringify(body.messages);
        const allow = messages.includes("RUN_ALLOW_TOOL");
        const id = allow ? "allowed-shell" : "denied-shell";
        const done = results(body).find((block) => block.tool_use_id === id);
        if (done) return answer(allow ? "APPROVED_ACTION_COMPLETE" : "DENIED_ACTION_COMPLETE");
        return answer({ id, name: "Bash", input: { command: `printf '${allow ? "ALLOW" : "DENY"}\\n' >> approval.txt`, description: "Append isolated approval evidence" } });
      }), async run(ctx) {
        // Keep both sets of evidence. The normal catalog report stays in U09/.
        if (input === "keyboard") {
          ctx.world.evidence = path.join(ctx.world.evidence, "keyboard");
          await mkdir(ctx.world.evidence, { recursive: true });
        }
        const tui = await ctx.startTui("root", { permissionMode: "default" });
        // Keep each run at a stable viewport while the approval is pending.
        if (input === "keyboard") await tui.resize(120, 18);
        const decide = async (button: "Close" | "Confirm") => {
          const ready = (s: string) => s.includes("Approval Required") && s.includes("Tool: Bash")
            && s.includes("Enter: approve") && s.includes("Esc: reject") && /Confirm +Close/u.test(s);
          const screen = await tui.waitFor(ready, `visible approval actions before ${button}`);
          // Both decisions must survive backdrop and body clicks. An implicit
          // grant or rejection would change one of the two tool outcomes below.
          await tui.clickAt(1, 1);
          const body = visibleCell(screen, "Tool: Bash");
          await tui.clickAt(body.column + 1, body.row);
          const modal = await tui.waitFor(ready, "only a button or shortcut may decide");
          expectFooter(modal, "Close");
          await tui.save(button === "Close" ? "deny-prompt" : "allow-prompt");
          if (input === "keyboard") {
            await tui.key(button === "Close" ? "Escape" : "Enter");
          } else {
            const target = visibleCell(modal, button);
            await tui.clickAt(target.column + 1, target.row);
          }
        };
        ctx.identity.arm(ctx.sessionIds.root!, "denied"); await tui.prompt("RUN_DENY_TOOL");
        await decide("Close");
        await waitForTurnReply(tui, ctx.world, ctx.sessionIds.root!, "DENIED_ACTION_COMPLETE", "denied action settled");
        await ctx.proxy.waitFor(ctx.runId, (s: any) => s.active === 0 && s.calls.length === 2);
        await expect(readFile(path.join(ctx.world.work, "approval.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
        ctx.identity.finish(ctx.sessionIds.root!);
        ctx.identity.arm(ctx.sessionIds.root!, "allowed"); await tui.prompt("RUN_ALLOW_TOOL");
        await decide("Confirm");
        await waitForTurnReply(tui, ctx.world, ctx.sessionIds.root!, "APPROVED_ACTION_COMPLETE", "allowed action settled");
        await ctx.proxy.waitFor(ctx.runId, (s: any) => s.active === 0 && s.calls.length === 4);
        expect(await readFile(path.join(ctx.world.work, "approval.txt"), "utf8")).toBe("ALLOW\n");
        const all = ctx.requests.map((r: any) => JSON.parse(r.request.body.toString())).flatMap(results);
        const denied = all.find((r: any) => r.tool_use_id === "denied-shell");
        const allowed = all.find((r: any) => r.tool_use_id === "allowed-shell");
        expect(denied).toBeDefined(); expect(denied.is_error).toBe(true);
        expect(contentText(denied.content)).toContain("Cancelled by user");
        expect(allowed).toBeDefined(); expect(allowed.is_error ?? false).toBe(false);
        ctx.identity.finish(ctx.sessionIds.root!); await tui.save("completed");
      },
    });
    // Record the model exchange once. Both input paths replay it in fresh worlds.
    if (process.env.PERI_E2E_REPLAY_MODE !== "record") await exercise("keyboard");
    await exercise("mouse");
  });
});
