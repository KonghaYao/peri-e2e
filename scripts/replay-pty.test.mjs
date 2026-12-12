import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const bridge = fileURLToPath(new URL('../helpers/llm-replay-pty.py', import.meta.url));
const python = process.env.PERI_E2E_PYTHON ?? 'python3';
const frame = (message) => JSON.stringify(message) + '\n';
const input = (bytes) => frame({ type: 'input', data: Buffer.from(bytes).toString('base64') });

// Keep the child self-limiting even if the bridge regresses and stops reading controls.
async function exercise(script, initial = '', onReady) {
  const child = spawn(python, [bridge], { timeout: 15_000 });
  let stderr = '', output = '', ready = false;
  const controls = [];
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve(code));
  });
  child.stderr.on('data', (data) => { stderr += data; });
  const lines = createInterface({ input: child.stdout });
  child.stdin.write(frame({
    cwd: process.cwd(), env: { PATH: process.env.PATH },
    command: [python, '-c', 'import os,signal,tty\nsignal.alarm(8)\n' + script],
    rows: 24, cols: 80,
  }) + initial);
  for await (const line of lines) {
    const message = JSON.parse(line);
    if (message.type !== 'data') {
      controls.push(message);
      continue;
    }
    output += Buffer.from(message.data, 'base64').toString();
    if (!ready && output.includes('READY')) {
      ready = true;
      onReady?.(child.stdin);
    }
  }
  assert.equal(await closed, 0, stderr);
  return { controls, output };
}

test('config and a control in one pipe write both reach the PTY', async () => {
  const { controls, output } = await exercise(
    'signal.alarm(3)\nprint("read=" + input(), flush=True)', input('one\n'),
  );
  assert.match(output, /read=one/);
  assert.deepEqual(controls.at(-1), { type: 'exit', code: 0 });
});

test('large paste and concurrent output preserve bytes, ordering, and the final frame', async () => {
  const payload = Buffer.alloc(256 * 1024, 0x61);
  const hash = createHash('sha256').update(payload).digest('hex');
  const { controls, output } = await exercise(String.raw`
import hashlib
tty.setraw(0)
os.write(1, b'READY')
os.write(1, b'x' * 131072)
digest = hashlib.sha256()
left = 262144
while left:
    data = os.read(0, min(left, 8192))
    digest.update(data)
    left -= len(data)
os.write(1, digest.hexdigest().encode())
`, '', (pipe) => pipe.write(input(payload.subarray(0, 200000)) + input(payload.subarray(200000))));
  assert.equal(output.length, 5 + 131072 + hash.length);
  assert.equal(output.slice(-hash.length), hash);
  assert.deepEqual(controls.at(-1), { type: 'exit', code: 0 });
});

test('stop preempts backpressure even if the child never reads its input', async () => {
  const { controls } = await exercise(
    'tty.setraw(0)\nos.write(1, b"READY")\nsignal.pause()', '',
    (pipe) => pipe.write(input(Buffer.alloc(256 * 1024, 0x61)) + frame({ type: 'stop' })),
  );
  assert.deepEqual(controls.at(-1), { type: 'exit', code: -15 });
});

test('control EOF terminates and reaps a live child', async () => {
  const { controls } = await exercise('os.write(1, b"READY")\nsignal.pause()', '', (pipe) => pipe.end());
  assert.deepEqual(controls.at(-1), { type: 'exit', code: -15 });
});
