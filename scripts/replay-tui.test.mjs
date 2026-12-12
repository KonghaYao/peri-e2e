import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import 'tsx/esm';

// Use an isolated, real PTY process. Each node:test file gets its own environment.
const root = await mkdtemp(path.join(tmpdir(), 'peri-pty-client-'));
after(() => rm(root, { recursive: true, force: true }));
process.env.PERI_BINARY = path.join(root, 'editor');
await writeFile(process.env.PERI_BINARY, String.raw`#!/usr/bin/env python3
import os, signal, tty
signal.alarm(20)
tty.setraw(0)
def redraw(*args):
    os.write(1, ("size=%d " % os.get_terminal_size(0).columns).encode())
signal.signal(signal.SIGWINCH, redraw)
os.write(1, b"READY old-prompt")
while True:
    key = os.read(0, 1)
    if key == b'q':
        os.write(1, b'LAST-FRAME')
        break
    if key == b'e':
        os._exit(7)
    if key == b'p':
        os.write(1, b'PING')
`, { mode: 0o700 });
const { ReplayTui } = await import('../helpers/llm-replay-tui.ts');

async function start(t) {
  const tui = await ReplayTui.start({ root, home: root, work: root, evidence: root }, {
    label: 'fixture', sessionId: 's', run: 'r', proxy: 'local', ready: (s) => s.includes('READY'),
    cols: 80, rows: 24,
  });
  t.after(() => tui.stop());
  return tui;
}

test('resizing to the current size needs no SIGWINCH, a real resize still waits for redraw', async (t) => {
  const tui = await start(t);
  await tui.resize(80, 24);
  await tui.resize(90, 24);
  assert.match(await tui.screen(), /size=90/);
});

test('last PTY bytes are parsed before an exit is reported', async (t) => {
  const tui = await start(t);
  await tui.type('q');
  await tui.waitFor((s) => s.includes('LAST-FRAME'), 'last bytes', 3000);
  await assert.rejects(tui.waitFor(() => false, 'never', 3000), /Peri exited \(0\)/);
  await assert.rejects(tui.resize(80, 24), /exited/);
});

test('a pending wait fails on exit and does not wait out its full timeout', async (t) => {
  const tui = await start(t);
  const wait = tui.waitFor(() => false, 'need more output', 3000);
  await tui.type('e');
  await assert.rejects(wait, /Peri exited \(7\)/);
});

test('concurrent stops finish together and interrupt waits without losing the last screen', async (t) => {
  const tui = await start(t);
  await tui.type('p');
  await tui.waitFor((s) => s.includes('PING'), 'ping');
  const wait = assert.rejects(tui.waitFor(() => false, 'another frame', 3000), /stopped/);
  const first = tui.stop(), second = tui.stop();
  await Promise.all([first, second, wait]);
  assert.match(await tui.screen(), /PING/);
  await assert.rejects(tui.key('Enter'), /stopped/);
});

test('external proxy predicates still run while the terminal is idle', async (t) => {
  const tui = await start(t);
  let probes = 0;
  await tui.waitFor(() => ++probes >= 2, 'external check', 1000);
  await assert.rejects(tui.waitFor(() => false, 'intentional', 5), /intentional: timed out.*5ms[\s\S]*READY/);
});


// Feed complete xterm snapshots in the same order as a split Tasks redraw.
// The old input line can survive one frame after the popup disappears.
async function replaySelection(name, frames) {
  const keys = [];
  const tui = Object.assign(Object.create(ReplayTui.prototype), {
    receivedOutput: 0, parsedOutput: 0,
    async key(value) { keys.push(value); },
    input(text) { assert.equal(text, `/${name}`); },
    async waitFor(predicate, description) {
      while (frames.length) {
        const screen = frames.shift();
        this.parsedOutput = ++this.receivedOutput;
        if (predicate(screen)) return screen;
      }
      assert.fail(description);
    },
  });
  await tui.command(name);
  return { keys, frames };
}

test('a partial panel repaint must never send Enter to the selected background task', async () => {
  const { keys, frames } = await replaySelection('tasks', [
    '──── /tasks', '─ Tasks ─\n❯  /tasks', '─ Tasks ─\n[running] job\nEnter::cancel  Esc::close',
  ]);
  assert.deepEqual(keys, ['C-u', 'Enter']);
  assert.deepEqual(frames, []);
});

test('a core slash command still submits once after completion fills the editor', async () => {
  const { keys, frames } = await replaySelection('clear', ['──── /clear', '❯  /clear ', '❯  ']);
  assert.deepEqual(keys, ['C-u', 'Enter', 'Enter']);
  assert.deepEqual(frames, []);
});

test('group expansion recomputes click coordinates after the first row shifts its siblings', async () => {
  const { expandCollapsedGroups } = await import('../tests/replay-v2/transcript-groups.ts');
  const first = '  ▸  Reminder\n  ▸  Agent';
  const partial = '  ▾  Reminder\n  ▸  Agent';
  const shifted = '  ▾  Reminder\n  ▸  System reminder · Task · Info\n  ▸  Agent';
  const complete = shifted.replace('▸  Agent', '▾  Agent') + '\n  ✓  Agent replay-worker';
  let screen = first;
  const clicks = [];
  const terminal = {
    async screen() { return screen; },
    async clickAt(col, row) {
      clicks.push([col, row]);
      if (screen === first) screen = partial;
      else if (row === 3) screen = complete;
    },
    async waitFor(predicate, label) {
      assert.ok(predicate(screen), label);
      const visible = screen;
      if (screen === partial) screen = shifted;
      return visible;
    },
  };
  assert.equal(await expandCollapsedGroups(terminal), complete);
  assert.deepEqual(clicks, [[3, 1], [3, 3]]);
});
