import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, realpath, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

export async function checkReplayTemp(directory = tmpdir()) {
  // Peri walks ancestors for .git (including worktree files). The sealed
  // environment is a non-repository, even when the checkout itself is nested.
  const absolute = path.resolve(directory);
  for (const root of new Set([absolute, await realpath(absolute)])) {
    for (let dir = root; ; dir = path.dirname(dir)) {
      if (existsSync(path.join(dir, '.git'))) {
        throw new Error(`Replay TMPDIR ${directory} is inside Git worktree ${dir}. Set TMPDIR outside any checkout before replay.`);
      }
      if (path.dirname(dir) === dir) break;
    }
  }
}

// One parent-generated attempt per Vitest process tree. Labels can be reused
// locally, but an old passing report must never count towards a new attempt.
export async function prepareReplayRun(directory, mode, env = process.env) {
  const attempt = randomUUID();
  const invocation = env.PERI_E2E_REPLAY_INVOCATION || `${new Date().toISOString().replace(/[:.]/g, '-')}-${attempt.slice(0, 8)}`;
  const results = path.resolve(directory, env.PERI_E2E_REPLAY_RESULTS || path.join('results/replay-v2', invocation));
  await mkdir(results, { recursive: true });
  const temporary = path.join(results, `.replay-invocation-${attempt}.tmp`);
  await writeFile(temporary, JSON.stringify({ invocation, attempt, mode }, null, 2), { flag: 'wx' });
  await rename(temporary, path.join(results, 'replay-invocation.json'));
  return {
    PERI_E2E_REPLAY_MODE: mode,
    PERI_E2E_REPLAY_INVOCATION: invocation,
    PERI_E2E_REPLAY_ATTEMPT: attempt,
    PERI_E2E_REPLAY_RESULTS: results,
  };
}
