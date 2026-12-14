#!/usr/bin/env node
/**
 * 一次性迁移脚本：把「源派生 leaf 变化后」仍记录旧 world 渲染值的 cassette 重新锚定到当前 world。
 *
 * 背景（PR #774 / Peri 1463c2b6）：world:sync 已更新 sys.block1.main.prefix、
 * sys.block1.replay-worker.prefix、tools.Agent.anthropic、tools.Agent.responses 与 world seal，
 * 但各 cassette seal 的 requestMeta[*].worldRefs 与 stub 的 rawBytes/rawSha256/canonicalSha256
 * 仍是同步前 world 的派生值。录制正文（stub 字面量、响应字节）不变，本脚本只重算这些派生字段。
 *
 * 允许的唯一前提（与 verify --drift-policy=source-anchored 同一放行条件）：
 * 1. 基线 world → 当前 world 只有 isSyncedWorldLeaf 列出的源派生 leaf 变化；
 * 2. 当前 world 的这些 leaf 与该 checkout 的 Peri 源等值（需要 --peri-root 或 PERI_SOURCE_ROOT）；
 * 3. 每个 stub 引用结构（leaf id 序列）不变，且按基线 world 渲染的 raw/canonical 与录制哈希一致。
 * 任一不满足即拒绝，不写盘：未映射 leaf 变化或字面量/引用变化都必须重录，不能用本脚本绕过。
 *
 * 默认 dry-run；--apply 才写入。脚本可重复执行：已锚定的 stub/seal 不再改写，二次运行不产生变更。
 * 写入先落 staging 并用当前 world 回读校验，再逐个 cassette 换入；任一失败回滚到备份。
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { parseArgs } from 'node:util';

const execute = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const e2eRoot = path.resolve(here, '..');
const fixtures = path.join(e2eRoot, 'fixtures/replay-v2');
const worldDir = path.join(fixtures, 'world');
const load = (relative) => import(pathToFileURL(path.join(e2eRoot, relative)));

const { loadCassette } = await load('llm-replay/cassette.mjs');
const { sha256 } = await load('llm-replay/matcher.mjs');
const { isSyncedWorldLeaf } = await load('llm-replay/world-mapping.mjs');
const {
  CASSETTE_FORMAT_VERSION, canonicalRecordedBody, collectWorldRefs, createWorldBuilder,
  expandTypedTemplateRules, loadWorld, requestCoreSha256, serializeRequestStub,
} = await load('llm-replay/world-store.mjs');
const { loadSourceLeaves } = await load('scripts/replay-world-sources.mjs');
const { assertPeriRoot, resolvePeriRoot } = await load('scripts/peri-root.mjs');

// 基线提交：world:sync 之前的最后一份 world（迁移动机与允许变化的 leaf 由它确定）。
const DEFAULT_BASELINE_REF = '2484c478';

const { values } = parseArgs({
  options: {
    apply: { type: 'boolean', default: false },
    'baseline-ref': { type: 'string', default: DEFAULT_BASELINE_REF },
    'peri-root': { type: 'string' },
  },
});

const assert = (condition, message) => { if (!condition) throw new Error(message); };
const sortedObject = (entries) => Object.fromEntries(entries.sort(([left], [right]) => left.localeCompare(right)));
const text = (bytes) => bytes.toString('utf8');

const world = await loadWorld(worldDir);
const manifestBytes = await readFile(path.join(worldDir, 'manifest.json'));
const manifest = JSON.parse(text(manifestBytes));
const currentWorldBytes = (id) => world.leafBytes(id);

// 1. 当前 world 的源派生 leaf 必须与 Peri 源等值：这是唯一的放行条件，不是“忽略变化”。
const periRoot = await assertPeriRoot(resolvePeriRoot(values['peri-root']));
const updates = await loadSourceLeaves(world, periRoot);

// 2. 从 git 基线重建同步前的 world，用它证明录制哈希确实是同步前 world 的渲染结果。
const baselineLeaves = new Map();
for (const [id, meta] of Object.entries(manifest.leaves)) {
  const relative = `fixtures/replay-v2/world/${meta.file}`;
  let bytes;
  try {
    const { stdout } = await execute('git', ['show', `${values['baseline-ref']}:${relative}`], {
      cwd: e2eRoot, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer',
    });
    bytes = stdout;
  } catch (error) {
    throw new Error(`${id}: 无法从 git 基线 ${values['baseline-ref']} 读取 ${relative}（${error.message}）`);
  }
  baselineLeaves.set(id, bytes);
}

function buildWorld(leafBytes) {
  const builder = createWorldBuilder({ generation: manifest.generation });
  for (const [id] of Object.entries(manifest.leaves)) builder.addLeaf(id, leafBytes.get(id));
  for (const [id, parts] of Object.entries(manifest.recipes)) builder.addRecipe(id, parts);
  return builder;
}
const baselineWorld = buildWorld(baselineLeaves);

const changedLeaves = [...baselineLeaves]
  .filter(([id, bytes]) => sha256(bytes) !== sha256(currentWorldBytes(id)))
  .map(([id]) => id)
  .sort();
const unmappedChanged = changedLeaves.filter((id) => !isSyncedWorldLeaf(id));
assert(unmappedChanged.length === 0, `只允许源派生 leaf 变化，实际含未映射 leaf: ${unmappedChanged.join(', ')}`);
const unanchoredChanged = changedLeaves.filter((id) => !updates.get(id)?.equals(currentWorldBytes(id)));
assert(unanchoredChanged.length === 0,
  `当前 world leaf 与 Peri 源不等值，不能按 source-anchored 重锚: ${unanchoredChanged.join(', ')}`);

// 3. 收集 cassette；只处理 v2 且请求引用 world 的 cassette。
const cassetteIds = [];
for (const entry of await readdir(fixtures, { withFileTypes: true })) {
  if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'world') continue;
  try {
    await readFile(path.join(fixtures, entry.name, 'cassette', 'manifest.json'));
    cassetteIds.push(entry.name);
  } catch { /* 非 cassette 目录 */ }
}
cassetteIds.sort();

const stagingBase = await mkdtemp(path.join(fixtures, '.reanchor-'));
const stagedById = new Map();
const expectedCanonical = new Map();
const summary = { cassettes: cassetteIds.length, stubs: 0, updatedStubs: 0, unchangedStubs: 0, changedCassettes: [], responses: 0 };

try {
  for (const id of cassetteIds) {
    const directory = path.join(fixtures, id, 'cassette');
    const cassetteManifestBytes = await readFile(path.join(directory, 'manifest.json'));
    const cassetteManifest = JSON.parse(text(cassetteManifestBytes));
    const sealBytes = await readFile(path.join(directory, 'seal.json'));
    const seal = JSON.parse(text(sealBytes));
    assert(cassetteManifest.formatVersion === CASSETTE_FORMAT_VERSION, `${id}: cassette 不是 v2`);
    assert(seal.formatVersion === CASSETTE_FORMAT_VERSION && seal.manifestSha256 === sha256(cassetteManifestBytes),
      `${id}: cassette seal 或 manifest 校验失败`);
    assert(seal.requestMeta && seal.files && typeof seal.requestMeta === 'object' && typeof seal.files === 'object',
      `${id}: seal 缺少元数据`);

    const stubFiles = cassetteManifest.entries.map((entry) => entry.request.stub);
    const metaFiles = Object.keys(seal.requestMeta);
    assert(new Set(stubFiles).size === stubFiles.length, `${id}: manifest 中 stub 路径重复`);
    assert(metaFiles.length === stubFiles.length && stubFiles.every((file) => Object.hasOwn(seal.requestMeta, file)),
      `${id}: seal.requestMeta 未精确覆盖 manifest 的全部 stub`);

    const output = path.join(stagingBase, 'cassettes', id, 'cassette');
    await mkdir(path.join(output, 'requests'), { recursive: true, mode: 0o700 });
    await mkdir(path.join(output, 'responses'), { recursive: true, mode: 0o700 });
    const sealedFiles = {};
    const requestMeta = {};
    let cassetteChanged = false;

    for (const entry of cassetteManifest.entries) {
      const stubFile = entry.request.stub;
      const stubBytes = await readFile(path.join(directory, stubFile));
      assert(seal.files[stubFile] === sha256(stubBytes), `${id}/${stubFile}: stub 未纳入 seal 或哈希不符`);
      const stub = JSON.parse(text(stubBytes));
      assert(stub.v === 2 && Array.isArray(stub.parts), `${id}/${stubFile}: stub 不是 v2`);

      const currentBytes = world.renderParts(stub.parts);
      const currentExpanded = expandTypedTemplateRules(entry.requestRules ?? [], currentBytes);
      const currentCanonical = canonicalRecordedBody(currentBytes, currentExpanded.rules, currentExpanded.bindings);
      const baselineRefs = collectWorldRefs(stub.parts, baselineWorld).map((ref) => ref.id);
      const currentRefs = collectWorldRefs(stub.parts, world).map((ref) => ref.id);
      assert(baselineRefs.length === currentRefs.length && baselineRefs.every((leaf, index) => leaf === currentRefs[index]),
        `${id}/${stubFile}: 重锚会改变 world 引用结构（leaf id 序列）`);

      // 已锚定（二次运行）或录制值仍对应当前 world：只校验，不改写。
      const alreadyAnchored = stub.rawSha256 === sha256(currentBytes);
      if (alreadyAnchored) {
        assert(stub.canonicalSha256 === sha256(currentCanonical),
          `${id}/${stubFile}: 已锚定 stub 的 canonicalSha256 与当前 world 不符`);
        summary.unchangedStubs += 1;
      } else {
        // 录制证据：stub 的 raw/canonical 必须逐字节等于基线 world 的渲染值。
        const baselineBytes = baselineWorld.renderParts(stub.parts);
        assert(sha256(baselineBytes) === stub.rawSha256,
          `${id}/${stubFile}: 录制 rawSha256 既不对应当前 world，也不对应基线 ${values['baseline-ref']}`);
        const baselineExpanded = expandTypedTemplateRules(entry.requestRules ?? [], baselineBytes);
        const baselineCanonical = canonicalRecordedBody(baselineBytes, baselineExpanded.rules, baselineExpanded.bindings);
        assert(sha256(baselineCanonical) === stub.canonicalSha256,
          `${id}/${stubFile}: 录制 canonicalSha256 不对应基线 ${values['baseline-ref']}`);
        assert(stub.rawBytes === undefined || stub.rawBytes === baselineBytes.length,
          `${id}/${stubFile}: 录制 rawBytes 与基线渲染不符`);
        summary.updatedStubs += 1;
        cassetteChanged = true;
      }

      const nextStub = {
        ...stub,
        rawBytes: currentBytes.length,
        rawSha256: sha256(currentBytes),
        canonicalSha256: sha256(currentCanonical),
      };
      const nextStubBytes = serializeRequestStub(nextStub);
      if (alreadyAnchored) {
        assert(nextStubBytes.equals(stubBytes), `${id}/${stubFile}: 已锚定 stub 重新序列化产生差异`);
      }
      await writeFile(path.join(output, stubFile), nextStubBytes, { mode: 0o600 });
      sealedFiles[stubFile] = sha256(nextStubBytes);
      requestMeta[stubFile] = {
        requestCoreSha256: requestCoreSha256(nextStub),
        worldRefs: collectWorldRefs(nextStub.parts, world),
      };
      expectedCanonical.set(`${id}/${stubFile}`, currentCanonical);

      const responseBytes = await readFile(path.join(directory, entry.response.file));
      assert(responseBytes.length === entry.response.size && sha256(responseBytes) === entry.response.sha256,
        `${id}/${entry.response.file}: 响应字节与 manifest 不符`);
      await writeFile(path.join(output, entry.response.file), responseBytes, { mode: 0o600 });
      summary.responses += 1;
      summary.stubs += 1;
    }

    await writeFile(path.join(output, 'manifest.json'), cassetteManifestBytes, { mode: 0o600 });
    const nextSeal = {
      formatVersion: CASSETTE_FORMAT_VERSION,
      manifestSha256: sha256(cassetteManifestBytes),
      files: sortedObject(Object.entries(sealedFiles)),
      requestMeta: sortedObject(Object.entries(requestMeta)),
    };
    const nextSealBytes = Buffer.from(`${JSON.stringify(nextSeal)}\n`);
    if (!nextSealBytes.equals(sealBytes)) cassetteChanged = true;
    await writeFile(path.join(output, 'seal.json'), nextSealBytes, { mode: 0o600 });
    if (cassetteChanged) summary.changedCassettes.push(id);
    stagedById.set(id, output);
  }

  // 4. staging 回读：用当前 world 校验重锚后的 cassette 不再有 drift/legacy，且 canonical 与重算值一致。
  for (const [id, output] of stagedById) {
    const staged = await loadCassette(output, { worldDir });
    assert(staged.report.legacy.length === 0 && staged.report.worldDrift.length === 0,
      `${id}: staging 出现 legacy/world drift`);
    assert(staged.entries.size === staged.manifest.entries.length, `${id}: staging entry 数量变化`);
    for (const entry of staged.entries.values()) {
      assert(entry.request.canonicalBody === expectedCanonical.get(`${id}/${entry.request.stub}`),
        `${id}/${entry.request.stub}: staging canonical body 与重算值不一致`);
    }
  }

  const changedLeafReport = Object.fromEntries(changedLeaves.map((id) => [id, {
    baselineSha256: sha256(baselineLeaves.get(id)),
    currentSha256: sha256(currentWorldBytes(id)),
    matchesSource: true,
  }]));
  if (!values.apply) {
    console.log(JSON.stringify({
      command: 'reanchor-source-leaves',
      mode: 'dry-run',
      baselineRef: values['baseline-ref'],
      changedLeaves: changedLeafReport,
      ...summary,
    }, null, 2));
  } else {
    // 5. 逐个 cassette 换入；失败时回滚已换入的目录。
    const backups = [];
    try {
      for (const [id, output] of stagedById) {
        const target = path.join(fixtures, id, 'cassette');
        const backup = path.join(stagingBase, 'backup', id, 'cassette');
        await mkdir(path.dirname(backup), { recursive: true });
        await rename(target, backup);
        await rename(output, target);
        backups.push({ target, backup });
      }
    } catch (error) {
      for (const { target, backup } of backups.reverse()) {
        await rm(target, { recursive: true, force: true });
        await rename(backup, target).catch(() => {});
      }
      throw error;
    }

    for (const id of cassetteIds) {
      const loaded = await loadCassette(path.join(fixtures, id, 'cassette'));
      assert(loaded.report.legacy.length === 0 && loaded.report.worldDrift.length === 0,
        `${id}: 最终 cassette 出现 legacy/world drift`);
    }

    console.log(JSON.stringify({
      command: 'reanchor-source-leaves',
      mode: 'apply',
      baselineRef: values['baseline-ref'],
      changedLeaves: changedLeafReport,
      ...summary,
      written: summary.changedCassettes.length,
    }, null, 2));
  }
} finally {
  if (!process.env.PERI_KEEP_REANCHOR) await rm(stagingBase, { recursive: true, force: true });
}
