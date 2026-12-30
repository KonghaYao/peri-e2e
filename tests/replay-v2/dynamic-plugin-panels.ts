import { expect } from "vitest";
import type { ReplayScenarioContext } from "../../helpers/llm-replay-suite.js";
import type { ReplayTui } from "../../helpers/llm-replay-tui.js";
import { P01_PLUGIN_NAME } from "./dynamic-plugin-fixture.js";

/** 复用已完成两轮对话的终端。只编辑草稿，不提交搜索、添加来源或访问在线市场。 */
export async function checkDynamicPluginPanels(ctx: ReplayScenarioContext, tui: ReplayTui) {
  const wait = (predicate: (screen: string) => boolean, description: string) =>
    tui.waitFor(ctx.checked(predicate), description);

  await tui.command("plugin");
  await wait((s) => s.includes(`${P01_PLUGIN_NAME} v1.0.0`), "installed plugin is still present");
  await tui.key("Tab");
  await wait((s) => s.includes("Type to search..."), "Discover search field");
  await tui.type("测x");
  await wait((s) => s.includes("测x"), "Discover accepts wide text");
  await tui.key("Left");
  await tui.type("试");
  await wait((s) => s.includes("测试x"), "Discover inserts at the cursor");
  await tui.key("Delete");
  await wait((s) => s.includes("测试") && !s.includes("测试x"), "Delete removes the next character");
  await tui.save("plugin-discover-edit");
  await tui.key("Escape");
  await wait((s) => s.includes("Type to search...") && !s.includes("测试"), "Escape clears the query");

  await tui.key("Tab");
  const marketplaceList = (s: string) => s.includes("+ Add marketplace...") && !s.includes("Enter URL");
  await wait(marketplaceList, "Marketplaces add row");
  await tui.key("Enter");
  await wait((s) => s.includes("Enter URL"), "marketplace URL draft");
  await tui.type("/tmp/ab");
  await wait((s) => s.includes("/tmp/ab"), "draft path");
  await tui.key("Left");
  await tui.type("-");
  await wait((s) => s.includes("/tmp/a-b"), "edit in the middle of the URL draft");
  await tui.save("plugin-marketplace-draft");
  await tui.key("Escape");
  await wait(marketplaceList, "Escape cancels the URL draft and keeps Marketplaces open");
  await tui.save("plugin-marketplace-cancel");
  await tui.key("Enter");
  const reopened = await wait((s) => s.includes("Enter URL"), "reopen marketplace URL draft");
  expect(reopened).not.toContain("/tmp/a-b");
  await tui.key("Escape");
  await wait(marketplaceList, "return to Marketplaces");
  await tui.key("Escape");
  await wait((s) => !s.includes("+ Add marketplace..."), "close plugin panel");

  // Installed 来自本地会话快照。按实际表格行点击，覆盖表头和边框对命中的影响。
  await tui.command("mcp");
  const installed = (s: string) => s.includes("MCP Pool:") && /name.*transport.*tools.*skills.*version.*status/u.test(s);
  const screen = await wait(installed, "MCP Installed server grid");
  const lines = screen.split("\n");
  const row = lines.findIndex((line) => /\bperi\b.*\bbuiltin\b/u.test(line));
  expect(row, screen).toBeGreaterThanOrEqual(0);
  await tui.save("mcp-installed");
  await tui.clickAt(lines[row]!.indexOf("peri") + 1, row + 1);
  await wait((s) => /\bperi\b.*\bconnected\b/u.test(s) && s.includes("Protocol:") && s.includes("Cache:"),
    "click the built-in peri row to see its details");
  await tui.save("mcp-installed-detail");
  await tui.key("Escape");
  await wait(installed, "Escape returns to the server grid");
  await tui.key("Escape");
  await wait((s) => !s.includes("MCP Pool:"), "close MCP panel");
}
