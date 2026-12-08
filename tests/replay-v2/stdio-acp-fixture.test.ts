import { EventEmitter, once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { startStdioAcpFixture } from "../../helpers/stdio-acp-fixture.js";

let home: string;
let peer: Awaited<ReturnType<typeof startStdioAcpFixture>> | undefined;

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "peri-stdio-close-"));
  // Node runs the fixture's normal "acp --cwd ..." arguments as a local script.
  await writeFile(path.join(home, "acp"), `
    const lines = require("node:readline").createInterface({ input: process.stdin });
    lines.on("line", (line) => {
      const request = JSON.parse(line);
      if (request.method !== "unanswered") {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: {} }));
      }
    });
    lines.on("close", () => {
      for (const frame of JSON.parse(process.env.TAIL_FRAMES)) console.log(frame);
      process.exitCode = Number(process.env.EXIT_CODE);
    });
  `);
});

afterEach(async () => {
  await peer?.close().catch(() => {});
  peer = undefined;
  await rm(home, { recursive: true, force: true });
});

async function openPeer(frames: string[] = [], onNotification = () => {}, exitCode = 0) {
  peer = await startStdioAcpFixture({
    binary: process.execPath, cwd: home, home,
    env: { HOME: home, TAIL_FRAMES: JSON.stringify(frames), EXIT_CODE: String(exitCode) },
    onNotification, onServerRequest() {}, handleServerRequest() { return { result: {} }; },
  });
  await peer.call("initialize", {});
  return peer;
}

it.each([0, 7])("returns the actual exit code %i after draining valid output", async (code) => {
  const client = await openPeer([], undefined, code);
  const closed = client.close();
  expect(client.close()).toBe(closed);
  await expect(closed).resolves.toBe(code);
  expect(JSON.parse(await client.diagnostics()).peers[0].failure).toBeUndefined();
});

const unknownReply = JSON.stringify({ jsonrpc: "2.0", id: "unrequested", result: {} });

it("preserves the first malformed tail frame error across repeated close calls", async () => {
  const client = await openPeer(["{invalid", unknownReply]);
  const closed = client.close();
  await expect(closed).rejects.toBeInstanceOf(SyntaxError);
  expect(client.close()).toBe(closed);
});

it("rejects a late response with an unknown request id", async () => {
  const client = await openPeer([unknownReply]);
  await expect(client.close()).rejects.toThrow("no original outstanding request: unrequested");
});

it("propagates the original error from a final asynchronous notification", async () => {
  const failure = new Error("invalid notification");
  const gate = new EventEmitter();
  const handling = once(gate, "handling");
  const client = await openPeer([JSON.stringify({ method: "tail" })], async () => {
    const release = once(gate, "release");
    gate.emit("handling");
    await release;
    throw failure;
  });
  const result = client.close().catch((error) => error);
  await handling;
  try {
    await expect.poll(async () => JSON.parse(await client.diagnostics()).peers[0].exitCode).toBe(0);
  } finally {
    gate.emit("release");
  }
  expect(await result).toBe(failure);
});

it("rejects the outstanding request and close when EOF arrives before the response", async () => {
  const client = await openPeer();
  const pending = expect(client.call("unanswered", {})).rejects.toThrow("closed (0)");
  const closed = expect(client.close()).rejects.toThrow("closed (0)");
  await Promise.all([pending, closed]);
});
