/** The retired slash command is an ordinary user message. U06 covers automatic compaction. */
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import type { TmuxTester } from "tui-tester";
import { launchReplayTui, makeReplayHome, replayDebug, startReplayModelServer } from "../../helpers/replay-model.js";

it("/compact reaches the primary model as literal text exactly once", { timeout: 120_000 }, async () => {
  const prompt = "/compact U06_LITERAL";
  const answer = "RECEIVED_AS_USER_TEXT";
  const replay = await startReplayModelServer([{ prompt, text: answer }]);
  let home: string | undefined;
  let tester: TmuxTester | undefined;
  try {
    home = await makeReplayHome(replay.port);
    const cwd = path.join(home, "work");
    await mkdir(cwd);
    tester = await launchReplayTui({ home, cwd });
    await tester.paste(prompt);
    await tester.sendKey("Enter");
    await tester.waitForText(answer, { timeout: 30_000, interval: 100 });

    const db = new DatabaseSync(path.join(home, ".peri/threads/threads.db"), { readOnly: true });
    try {
      const matching = db.prepare("SELECT message_id, excluded FROM messages WHERE role = ? AND instr(content, ?) > 0");
      await expect.poll(() => matching.all("assistant", answer).length, { timeout: 10_000 }).toBe(1);
      expect(matching.all("user", prompt)).toEqual([{ message_id: expect.any(String), excluded: 0 }]);
    } finally { db.close(); }

    expect(replay.requests.filter(r => r.isMain), replayDebug(replay)).toHaveLength(1);
    expect(replay.misses(), replayDebug(replay)).toBe(0);
  } finally {
    if (tester?.isRunning()) await tester.stop().catch(() => {});
    await replay.close();
    if (home) await rm(home, { recursive: true, force: true });
  }
});
