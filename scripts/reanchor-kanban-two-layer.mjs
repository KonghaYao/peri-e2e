#!/usr/bin/env node
/**
 * 一次性迁移：把 Peri #775（删除 goal 层）对 11_subagent 段的一行措辞改动同步到 S06 录制侧。
 *
 * `world:sync` 已刷新两个 block1 prefix leaf 与 world seal，`reanchor-source-leaves.mjs`
 * 已重锚映射 leaf 的 cassette 派生字段。S06 Responses 场景把整块 system 文本存成
 * 内容寻址 leaf，不在源码映射内：该 leaf 内嵌旧 main prefix（"goal and task IDs"），
 * 需按同一处措辞替换重算内容寻址 id，并重渲染 S06 的 stub 与 cassette seal。
 * 响应字节原样复制；其余 world leaf 与 cassette 必须逐字节不变。
 *
 * 默认 dry-run；`--apply` 才写盘。写入先落 staging 回读校验，再原子替换，失败回滚。
 */
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const here = path.dirname(fileURLToPath(import.meta.url));
const e2eRoot = path.resolve(here, '..');
const fixtures = path.join(e2eRoot, 'fixtures/replay-v2');
const worldDir = path.join(fixtures, 'world');
const load = (relative) => import(pathToFileURL(path.join(e2eRoot, relative)).href);

const { loadCassette } = await load('llm-replay/cassette.mjs');
const { sha256 } = await load('llm-replay/matcher.mjs');
const {
  CASSETTE_FORMAT_VERSION, canonicalRecordedBody, collectWorldRefs, createWorldBuilder,
  expandTypedTemplateRules, loadWorld, requestCoreSha256, serializeRequestStub,
} = await load('llm-replay/world-store.mjs');
const { replaceWorldDirectory } = await load('scripts/world-sync-swap.mjs');

const OLD_PHRASE = 'with the goal and task IDs';
const NEW_PHRASE = 'with the task IDs';
const PHRASE_DELTA = Buffer.byteLength(NEW_PHRASE) - Buffer.byteLength(OLD_PHRASE);

const { values } = parseArgs({
  options: { apply: { type: 'boolean', default: false }, json: { type: 'boolean', default: true } },
});

const assert = (condition, message) => { if (!condition) throw new Error(message); };
const sortedObject = (entries) => Object.fromEntries(entries.sort(([left], [right]) => left.localeCompare(right)));
const text = (bytes) => bytes.toString('utf8');
const countOf = (haystack, needle) => haystack.split(needle).length - 1;

assert(PHRASE_DELTA === -9, `措辞替换字节差应为 -9，实际 ${PHRASE_DELTA}`);

const manifestBytes = await readFile(path.join(worldDir, 'manifest.json'));
const manifest = JSON.parse(text(manifestBytes));
const previousSeal = JSON.parse(await readFile(path.join(worldDir, 'seal.json'), 'utf8'));
assert(manifest.formatVersion === 2 && manifest.kind === 'world', 'world manifest 不是 v2');
assert(previousSeal.manifestSha256 === sha256(manifestBytes), 'world manifest 与旧 seal 不一致');
assert(previousSeal.formatVersion === 2, 'world seal 不是 v2');

const leafBytes = new Map();
for (const [id, meta] of Object.entries(manifest.leaves)) {
  const file = path.resolve(worldDir, meta.file);
  assert(file.startsWith(`${worldDir}${path.sep}`), `${id}: leaf 路径越出 world 根目录`);
  const bytes = await readFile(file);
  assert(previousSeal.leaves[id] !== undefined, `${id}: 旧 seal 未覆盖该 leaf`);
  assert(sha256(bytes) === previousSeal.leaves[id], `${id}: leaf 与旧 seal 哈希不符`);
  leafBytes.set(id, bytes);
}

const currentPrefix = text(leafBytes.get('sys.block1.main.prefix'));
assert(countOf(currentPrefix, NEW_PHRASE) === 1, '当前 main prefix 应恰好包含一次新措辞');
assert(countOf(currentPrefix, OLD_PHRASE) === 0, '当前 main prefix 不应残留旧措辞');

// 找出被 cassette 引用且内嵌旧措辞的内容寻址 system leaf（S06 Responses）。
const cassetteIds = [];
for (const entry of await readdir(fixtures, { withFileTypes: true })) {
  if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'world') continue;
  try {
    await readFile(path.join(fixtures, entry.name, 'cassette', 'manifest.json'));
    cassetteIds.push(entry.name);
  } catch { /* 非 cassette 目录 */ }
}
cassetteIds.sort();

const referenced = new Set();
for (const id of cassetteIds) {
  const seal = JSON.parse(await readFile(path.join(fixtures, id, 'cassette', 'seal.json'), 'utf8'));
  for (const meta of Object.values(seal.requestMeta)) {
    for (const ref of meta.worldRefs) referenced.add(ref.id);
  }
}
const oldSystemLeaves = [...referenced].filter((id) => id.startsWith('sys.sha256.')
  && text(leafBytes.get(id)).includes(OLD_PHRASE));
assert(oldSystemLeaves.length === 1, `应恰好有一个被引用的旧 system 快照，实际 ${oldSystemLeaves.join(', ')}`);
const OLD_SYSTEM_LEAF = oldSystemLeaves[0];
const oldSystemContent = text(leafBytes.get(OLD_SYSTEM_LEAF));
assert(countOf(oldSystemContent, OLD_PHRASE) === 1, `${OLD_SYSTEM_LEAF}: 旧措辞应恰好出现一次`);

const block0 = text(leafBytes.get('sys.block0.main'));
const skills = text(leafBytes.get('sys.skills'));
const base = `${block0}\n\n\n`;
assert(oldSystemContent.startsWith(base), `${OLD_SYSTEM_LEAF}: 应以 block0 + 空行开头`);
const skillsAt = oldSystemContent.indexOf(skills, base.length);
assert(skillsAt > base.length, `${OLD_SYSTEM_LEAF}: 未找到 inline skills 段`);
const oldPrefix = oldSystemContent.slice(base.length, skillsAt);
assert(oldPrefix.replaceAll(OLD_PHRASE, NEW_PHRASE) === currentPrefix,
  `${OLD_SYSTEM_LEAF}: 内嵌 prefix 与当前 main prefix 差异不止 11_subagent 措辞`);
assert(oldPrefix !== currentPrefix, `${OLD_SYSTEM_LEAF}: 内嵌 prefix 已与源码等值`);

const tail = oldSystemContent.slice(skillsAt);
const newSystemContent = `${base}${currentPrefix}${tail}`;
assert(newSystemContent === oldSystemContent.split(OLD_PHRASE).join(NEW_PHRASE),
  `${OLD_SYSTEM_LEAF}: 新 system 文本差异不止一处措辞替换`);
assert(Buffer.byteLength(newSystemContent) - Buffer.byteLength(oldSystemContent) === PHRASE_DELTA,
  `${OLD_SYSTEM_LEAF}: system 文本字节差应为 ${PHRASE_DELTA}`);
const NEW_SYSTEM_LEAF = `sys.sha256.${sha256(Buffer.from(newSystemContent, 'utf8'))}`;
assert(NEW_SYSTEM_LEAF !== OLD_SYSTEM_LEAF, `${OLD_SYSTEM_LEAF}: 内容寻址 id 不应保持不变`);
assert(!leafBytes.has(NEW_SYSTEM_LEAF), `world 已存在 ${NEW_SYSTEM_LEAF}`);

// 当前 world（替换前）用于证明录制哈希；新 world 仅替换 S06 内容寻址 leaf。
const buildWorld = (removed, added, generation) => {
  const builder = createWorldBuilder(generation ? { generation } : {});
  for (const [id, bytes] of leafBytes) {
    if (!removed.has(id)) builder.addLeaf(id, bytes);
  }
  for (const [id, bytes] of added) builder.addLeaf(id, bytes);
  for (const [id, parts] of Object.entries(manifest.recipes)) builder.addRecipe(id, parts);
  return builder;
};
const previousWorld = buildWorld(new Set(), new Map(), manifest.generation);
const newWorld = buildWorld(new Set([OLD_SYSTEM_LEAF]), new Map([[NEW_SYSTEM_LEAF, Buffer.from(newSystemContent, 'utf8')]]));
const rewritePart = (part) => (part && typeof part === 'object' && part.leaf === OLD_SYSTEM_LEAF
  ? { ...part, leaf: NEW_SYSTEM_LEAF }
  : part);

const stagingBase = await mkdtemp(path.join(fixtures, '.reanchor-kanban-two-'));
const stagedWorldDir = path.join(stagingBase, 'world');
const stagedById = new Map();
const expectedCanonical = new Map();
const affectedCassettes = [];
let updatedStubs = 0;
let unchangedStubs = 0;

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

    const stubFiles = cassetteManifest.entries.map((entry) => entry.request.stub);
    assert(new Set(stubFiles).size === stubFiles.length, `${id}: manifest 中 stub 路径重复`);
    assert(Object.keys(seal.requestMeta).length === stubFiles.length
      && stubFiles.every((file) => Object.hasOwn(seal.requestMeta, file)), `${id}: seal.requestMeta 未精确覆盖 manifest 的全部 stub`);

    const output = path.join(stagingBase, 'cassettes', id, 'cassette');
    const sealedFiles = {};
    const requestMeta = {};
    let cassetteChanged = false;

    for (const entry of cassetteManifest.entries) {
      const stubFile = entry.request.stub;
      const stubBytes = await readFile(path.join(directory, stubFile));
      assert(seal.files[stubFile] === sha256(stubBytes), `${id}/${stubFile}: stub 未纳入 seal 或哈希不符`);
      const stub = JSON.parse(text(stubBytes));
      assert(stub.v === 2 && Array.isArray(stub.parts), `${id}/${stubFile}: stub 不是 v2`);

      const beforeBytes = previousWorld.renderParts(stub.parts);
      assert(sha256(beforeBytes) === stub.rawSha256, `${id}/${stubFile}: 逆推旧 world 渲染与录制 rawSha256 不符`);
      const beforeExpanded = expandTypedTemplateRules(entry.requestRules ?? [], beforeBytes);
      const beforeCanonical = canonicalRecordedBody(beforeBytes, beforeExpanded.rules, beforeExpanded.bindings);
      assert(sha256(beforeCanonical) === stub.canonicalSha256, `${id}/${stubFile}: 逆推旧 canonicalSha256 不符`);

      const refs = collectWorldRefs(stub.parts, previousWorld);
      const affected = refs.some((ref) => ref.id === OLD_SYSTEM_LEAF);
      const nextParts = stub.parts.map(rewritePart);
      const afterBytes = newWorld.renderParts(nextParts);
      const afterExpanded = expandTypedTemplateRules(entry.requestRules ?? [], afterBytes);
      const afterCanonical = canonicalRecordedBody(afterBytes, afterExpanded.rules, afterExpanded.bindings);

      if (affected) {
        assert(text(afterBytes) === text(beforeBytes).split(OLD_PHRASE).join(NEW_PHRASE),
          `${id}/${stubFile}: raw body 差异不止 11_subagent 措辞`);
        assert(afterCanonical === beforeCanonical.split(OLD_PHRASE).join(NEW_PHRASE),
          `${id}/${stubFile}: canonical body 差异不止 11_subagent 措辞`);
        updatedStubs += 1;
        cassetteChanged = true;
      } else {
        assert(!nextParts.some((part) => part?.leaf === NEW_SYSTEM_LEAF), `${id}/${stubFile}: 未引用旧 system leaf 却改写了 id`);
        assert(afterBytes.equals(beforeBytes), `${id}/${stubFile}: 未引用目标 leaf 却渲染出不同字节`);
        assert(afterCanonical === beforeCanonical, `${id}/${stubFile}: 未引用目标 leaf 却 canonical 不同`);
        unchangedStubs += 1;
      }

      const nextStub = {
        ...stub,
        parts: nextParts,
        rawBytes: afterBytes.length,
        rawSha256: sha256(afterBytes),
        canonicalSha256: sha256(afterCanonical),
      };
      const nextStubBytes = serializeRequestStub(nextStub);
      if (!affected) assert(nextStubBytes.equals(stubBytes), `${id}/${stubFile}: 未变化 stub 重新序列化产生差异`);
      if (cassetteChanged || affected) {
        await mkdir(path.dirname(path.join(output, stubFile)), { recursive: true, mode: 0o700 });
        await writeFile(path.join(output, stubFile), nextStubBytes, { mode: 0o600 });
        const responseBytes = await readFile(path.join(directory, entry.response.file));
        assert(responseBytes.length === entry.response.size && sha256(responseBytes) === entry.response.sha256,
          `${id}/${entry.response.file}: 响应字节与 manifest 不符`);
        const responseOutput = path.join(output, entry.response.file);
        await mkdir(path.dirname(responseOutput), { recursive: true, mode: 0o700 });
        await writeFile(responseOutput, responseBytes, { mode: 0o600 });
      }
      sealedFiles[stubFile] = sha256(nextStubBytes);
      requestMeta[stubFile] = {
        requestCoreSha256: requestCoreSha256(nextStub),
        worldRefs: collectWorldRefs(nextStub.parts, newWorld),
      };
      expectedCanonical.set(`${id}/${stubFile}`, afterCanonical);
    }

    const nextSeal = {
      formatVersion: CASSETTE_FORMAT_VERSION,
      manifestSha256: sha256(cassetteManifestBytes),
      files: sortedObject(Object.entries(sealedFiles)),
      requestMeta: sortedObject(Object.entries(requestMeta)),
    };
    const nextSealBytes = Buffer.from(`${JSON.stringify(nextSeal)}\n`);
    if (!cassetteChanged) {
      assert(nextSealBytes.equals(sealBytes), `${id}: 未变化 cassette 重新封存产生差异`);
      continue;
    }
    await writeFile(path.join(output, 'manifest.json'), cassetteManifestBytes, { mode: 0o600 });
    await writeFile(path.join(output, 'seal.json'), nextSealBytes, { mode: 0o600 });
    stagedById.set(id, output);
    affectedCassettes.push(id);
  }
  assert(affectedCassettes.length === 1 && affectedCassettes[0] === 'S06',
    `仅应改动 S06 一个 cassette，实际 ${affectedCassettes.join(', ')}`);

  const changedLeafIds = new Set([OLD_SYSTEM_LEAF, NEW_SYSTEM_LEAF]);
  const report = {
    command: 'reanchor-kanban-two-layer',
    mode: values.apply ? 'apply' : 'dry-run',
    phraseDelta: PHRASE_DELTA,
    removedLeaf: OLD_SYSTEM_LEAF,
    addedLeaf: NEW_SYSTEM_LEAF,
    cassettes: cassetteIds.length,
    affectedCassettes,
    updatedStubs,
    unchangedStubs,
  };

  if (!values.apply) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const sealedWorld = await newWorld.seal(stagedWorldDir);
    const stagedManifestBytes = await readFile(path.join(stagedWorldDir, 'manifest.json'));
    const stagedManifest = JSON.parse(text(stagedManifestBytes));
    const stagedWorld = await loadWorld(stagedWorldDir);
    const expectedLeafIds = new Set(leafBytes.keys());
    expectedLeafIds.delete(OLD_SYSTEM_LEAF);
    expectedLeafIds.add(NEW_SYSTEM_LEAF);
    assert(stagedWorld.leaves.length === expectedLeafIds.size,
      `staging world leaf 数量应为 ${expectedLeafIds.size}，实际 ${stagedWorld.leaves.length}`);
    assert([...expectedLeafIds].every((id) => stagedManifest.leaves[id]), 'staging world 缺少预期 leaf');
    assert(stagedWorld.seal.manifestSha256 === sha256(stagedManifestBytes), 'staging world seal 与 manifest 不符');
    assert(sealedWorld.generation !== manifest.generation, '内容寻址 leaf 替换必须产生新的 world generation');
    assert(JSON.stringify(stagedManifest.recipes) === JSON.stringify(manifest.recipes), 'world recipe 结构必须保持不变');
    for (const [id, bytes] of leafBytes) {
      if (changedLeafIds.has(id)) continue;
      assert(stagedWorld.leafBytes(id).equals(bytes), `${id}: 非目标 world leaf 被意外改写`);
    }
    assert(stagedWorld.leafBytes(NEW_SYSTEM_LEAF).equals(Buffer.from(newSystemContent, 'utf8')),
      `${NEW_SYSTEM_LEAF}: 新 system leaf 与重算内容不符`);
    assert(!stagedWorld.hasLeaf(OLD_SYSTEM_LEAF), `${OLD_SYSTEM_LEAF}: 旧 system leaf 必须被替换`);

    for (const [id, output] of stagedById) {
      const staged = await loadCassette(output, { worldDir: stagedWorldDir });
      assert(staged.report.legacy.length === 0 && staged.report.worldDrift.length === 0,
        `${id}: staging 出现 legacy/world drift`);
      assert(staged.entries.size === staged.manifest.entries.length, `${id}: staging entry 数量变化`);
      for (const entry of staged.entries.values()) {
        assert(entry.request.canonicalBody === expectedCanonical.get(`${id}/${entry.request.stub}`),
          `${id}/${entry.request.stub}: staging canonical body 与重算值不一致`);
      }
    }

    const swap = await replaceWorldDirectory(worldDir, stagedWorldDir, { validate: (dir) => loadWorld(dir) });
    if (!swap.removed) console.error(`world 已替换，但旧目录清理失败：${swap.previous}`);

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
      ...report,
      world: {
        generation: sealedWorld.generation,
        previousGeneration: manifest.generation,
        leaves: stagedWorld.leaves.length,
        recipes: stagedWorld.recipes.length,
      },
      written: affectedCassettes.length,
    }, null, 2));
  }
} finally {
  if (!process.env.PERI_KEEP_REANCHOR) await rm(stagingBase, { recursive: true, force: true });
}
