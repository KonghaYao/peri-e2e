#!/usr/bin/env node
/**
 * 一次性受控重锚：把 Peri #679（feat/goal-continuation）的 goal 模型可见文本
 * 落到 replay-v2 夹具。
 *
 * 变化来源：
 * 1. `peri-middlewares/src/goal/tool/goal_tool.rs` 重写 goal 的 description 与
 *    parameters（新增 retry_after_minutes / resume_hint）。deferred-list 条目按
 *    `tool_search/tool_index.rs::render_deferred_entry` 渲染后由 820 B 变为 1128 B
 *    （+308 B）。该条目冻结在 171 个 block1 main tail、t171.suffix、67 个
 *    replay-worker tail 与 2 个内容寻址 whole-system leaf 中。
 * 2. `mcp-packages/workspace/src/resources/builtin/skills/goal/SKILL.md` 正文由
 *    2099 B 变为 2206 B。T05 的 reason:3 把该正文作为字面量工具结果编码在 stub
 *    parts 里（JSON 转义后 +134 B）。
 *
 * 这些 leaf 不是源码映射，`world:sync` 不能解释它们的变化；按 #23/#541/#596 的
 * 受控迁移流程处理：只做上述唯一替换，重建 world seal，按新 world 重渲染受影响
 * stub 并重算 raw/canonical 哈希与 cassette seal；响应字节与 cassette manifest
 * 原样复制。默认 dry-run，`--write` 才原子替换。
 *
 * 需要 `--peri-root <peri>` 或 `PERI_SOURCE_ROOT`，且必须是 PR #679 head 的
 * checkout：渲染结果与下面固定的摘要不一致时直接失败，避免把猜测写进夹具。
 */
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const here = path.dirname(fileURLToPath(import.meta.url));
const e2eRoot = path.resolve(here, '..');
const load = (relative) => import(pathToFileURL(path.join(e2eRoot, relative)).href);
const { loadCassette } = await load('llm-replay/cassette.mjs');
const { sha256 } = await load('llm-replay/matcher.mjs');
const {
  CASSETTE_FORMAT_VERSION, canonicalRecordedBody, collectWorldRefs, createWorldBuilder,
  expandTypedTemplateRules, loadWorld, requestCoreSha256, serializeRequestStub,
} = await load('llm-replay/world-store.mjs');
const { replaceWorldDirectory } = await load('scripts/world-sync-swap.mjs');
const { assertPeriRoot, resolvePeriRoot } = await load('scripts/peri-root.mjs');

const { values } = parseArgs({
  options: {
    'peri-root': { type: 'string' },
    fixtures: { type: 'string' },
    write: { type: 'boolean', default: false },
  },
});
const fixtures = path.resolve(values.fixtures ?? path.join(e2eRoot, 'fixtures/replay-v2'));
const worldDir = path.join(fixtures, 'world');

const GOAL_TOOL_SOURCE = 'peri-middlewares/src/goal/tool/goal_tool.rs';
const GOAL_SKILL_SOURCE = 'mcp-packages/workspace/src/resources/builtin/skills/goal/SKILL.md';
const SKILL_RESULT_PREFIX = '[text/text/markdown]\n';

/** 录制快照里的旧 deferred 条目（820 B），逐字节固定用于定位与校验。 */
const GOAL_ENTRY_OLD = [
  '- goal: Long-running goal tracking tool. Use the action parameter to select an operation:',
  '- create: Create a goal (objective required). Only one goal per session.',
  '- complete: Declare the goal complete (verified by an auxiliary LLM; returns reason if not met)',
  '- block: Declare a blocker preventing progress (reason required). The session automatically retries the goal every 3 minutes until it completes or is cleared',
  '- clear: Clear the current goal (releases the singleton slot, works on terminal states too; also stops automatic recovery)',
  '- get: Query current goal status',
  '  Parameters:',
  '    - `action` (string): Operation type',
  '    - `objective` (string): Required for create. The goal description — must be specific and verifiable.',
  '    - `reason` (string): Required for block. The reason the goal cannot be completed.',
].join('\n') + '\n';
const GOAL_ENTRY_OLD_SHA256 = '0d980bfb20ae6a95e0f4913809d64ee0e1e28fa7c59d8b7fcc91d26cfd56a6d8';
const GOAL_ENTRY_OLD_BYTES = 820;
const GOAL_ENTRY_NEW_SHA256 = 'e051144a1e4756e76908e9b8fe1f063f82e45209c2b6656d791fdfd00d7bb765';
const GOAL_ENTRY_NEW_BYTES = 1128;
const GOAL_ENTRY_DELTA = GOAL_ENTRY_NEW_BYTES - GOAL_ENTRY_OLD_BYTES;

const GOAL_SKILL_OLD_SHA256 = 'f0d8b51294924d48ae04df0c2734c6e9af1c7e498cdabfe59a9ab4cecee037db';
const GOAL_SKILL_OLD_BYTES = 2099;
const GOAL_SKILL_NEW_SHA256 = 'd214f289059eebe1bc5ac72d1bf1799a85f0ed73dc809de1104a2b51fedc43d1';
const GOAL_SKILL_NEW_BYTES = 2206;

/** 本夹具状态的一次数（不是可推导量）：用于证明迁移范围完整，fixture 再变时必须重审。 */
const EXPECTED_CHANGED_LEAVES = 241;
const EXPECTED_ADDRESSED_LEAVES = 2;
const EXPECTED_CASSETTES = 62;
const EXPECTED_SKILL_OCCURRENCES = 1;

const assert = (condition, message) => { if (!condition) throw new Error(message); };
const text = (bytes) => bytes.toString('utf8');
const countOf = (haystack, needle) => haystack.split(needle).length - 1;
const sortedObject = (entries) => Object.fromEntries(entries.sort(([left], [right]) => left.localeCompare(right)));
const escaped = (value) => JSON.stringify(value).slice(1, -1);

/** Rust 字符串字面量：只处理本文件用到的 \n、\\、\" 与行尾续行。 */
function decodeRustString(raw) {
  let out = '';
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];
    if (char !== '\\') { out += char; continue; }
    const next = raw[index + 1];
    if (next === 'n') { out += '\n'; index += 1; continue; }
    if (next === '\n') {
      index += 1;
      while (index + 1 < raw.length && /\s/u.test(raw[index + 1]) && raw[index + 1] !== '\n') index += 1;
      continue;
    }
    if (next === '\\' || next === '"') { out += next; index += 1; continue; }
    throw new Error(`goal_tool.rs: 未处理的字符串转义 \\${next}`);
  }
  return out;
}

/** 按源码插入顺序提取 parameters 的 properties（name/type/description）。 */
function parseGoalParameters(source) {
  const parametersAt = source.indexOf('fn parameters(&self)');
  assert(parametersAt !== -1, 'goal_tool.rs: 未找到 fn parameters');
  const jsonAt = source.indexOf('json!({', parametersAt);
  assert(jsonAt !== -1, 'goal_tool.rs: parameters 不是 json! 对象');
  const propertiesAt = source.indexOf('"properties": {', jsonAt);
  assert(propertiesAt !== -1, 'goal_tool.rs: parameters 缺少 properties');
  const blockStart = propertiesAt + '"properties": {'.length;
  let depth = 1;
  let inString = false;
  let cursor = blockStart;
  for (; cursor < source.length; cursor += 1) {
    const char = source[cursor];
    if (inString) {
      if (char === '\\') cursor += 1;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { inString = true; continue; }
    if (char === '{') depth += 1;
    if (char === '}') { depth -= 1; if (depth === 0) break; }
  }
  assert(depth === 0, 'goal_tool.rs: properties 块未闭合');
  const block = source.slice(blockStart, cursor);
  const properties = [];
  let offset = 0;
  while (offset < block.length) {
    while (offset < block.length && /[\s,]/u.test(block[offset])) offset += 1;
    if (offset >= block.length) break;
    const name = /^"([^"]+)":\s*\{/u.exec(block.slice(offset));
    assert(name, `goal_tool.rs: properties 条目无法解析（偏移 ${offset}）`);
    offset += name[0].length;
    const bodyStart = offset;
    let bodyDepth = 1;
    let bodyInString = false;
    for (; offset < block.length; offset += 1) {
      const char = block[offset];
      if (bodyInString) {
        if (char === '\\') offset += 1;
        else if (char === '"') bodyInString = false;
        continue;
      }
      if (char === '"') { bodyInString = true; continue; }
      if (char === '{') bodyDepth += 1;
      if (char === '}') { bodyDepth -= 1; if (bodyDepth === 0) break; }
    }
    assert(bodyDepth === 0, `goal_tool.rs: properties.${name[1]} 未闭合`);
    const body = block.slice(bodyStart, offset);
    offset += 1;
    const type = decodeRustString(/"type":\s*"((?:[^"\\]|\\.)*)"/u.exec(body)?.[1] ?? 'any');
    const description = decodeRustString(/"description":\s*"((?:[^"\\]|\\.)*)"/su.exec(body)?.[1] ?? '');
    properties.push({ name: name[1], type, description });
  }
  return properties;
}

/** 与 `tool_search/tool_index.rs::render_deferred_entry` 的格式逐字一致。 */
function renderGoalEntry(source) {
  const descriptionAt = /const DESCRIPTION: &'static str =\s*"((?:[^"\\]|\\.)*)";/su.exec(source);
  assert(descriptionAt, 'goal_tool.rs: 未找到 DESCRIPTION');
  const description = decodeRustString(descriptionAt[1]);
  let entry = `- goal: ${description}\n  Parameters:\n`;
  for (const property of parseGoalParameters(source)) {
    entry += `    - \`${property.name}\` (${property.type}): ${property.description}\n`;
  }
  return entry;
}

/** 解析字面量 parts 中匹配 prefix 的 JSON 字符串，返回 [start, end) 与解码值。 */
function findWrappedResult(partText, prefixEscaped) {
  const found = [];
  let at = partText.indexOf(prefixEscaped);
  while (at !== -1) {
    let cursor = at;
    let inEscape = false;
    for (; cursor < partText.length; cursor += 1) {
      const char = partText[cursor];
      if (inEscape) { inEscape = false; continue; }
      if (char === '\\') { inEscape = true; continue; }
      if (char === '"') break;
    }
    assert(cursor < partText.length, 'T05: 工具结果字符串未闭合');
    const value = JSON.parse(`"${partText.slice(at, cursor)}"`);
    found.push({ start: at, end: cursor, value });
    at = partText.indexOf(prefixEscaped, cursor);
  }
  return found;
}

const periRoot = await assertPeriRoot(resolvePeriRoot(values['peri-root']));
const goalSource = await readFile(path.join(periRoot, GOAL_TOOL_SOURCE), 'utf8');
const goalEntryNew = renderGoalEntry(goalSource);
assert(Buffer.byteLength(goalEntryNew) === GOAL_ENTRY_NEW_BYTES,
  `源码渲染的 goal 条目应为 ${GOAL_ENTRY_NEW_BYTES} B，实际 ${Buffer.byteLength(goalEntryNew)} B`);
assert(sha256(goalEntryNew) === GOAL_ENTRY_NEW_SHA256, '源码渲染的 goal 条目摘要与 #679 head 渲染不一致');
assert(Buffer.byteLength(GOAL_ENTRY_OLD) === GOAL_ENTRY_OLD_BYTES && sha256(GOAL_ENTRY_OLD) === GOAL_ENTRY_OLD_SHA256,
  '旧 goal 条目常量与录制快照不一致');

const goalSkillNew = await readFile(path.join(periRoot, GOAL_SKILL_SOURCE), 'utf8');
assert(Buffer.byteLength(goalSkillNew) === GOAL_SKILL_NEW_BYTES,
  `goal SKILL.md 应为 ${GOAL_SKILL_NEW_BYTES} B，实际 ${Buffer.byteLength(goalSkillNew)} B`);
assert(sha256(goalSkillNew) === GOAL_SKILL_NEW_SHA256, 'goal SKILL.md 摘要与 #679 head 不一致');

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

// 1) world leaf：每个包含旧 goal 条目的 leaf 只允许这一处替换。
const overrides = new Map();
const removedLeaves = new Set();
const addedLeaves = new Map();
const oldShaToNew = new Map();
const changedLeafIds = new Set();
const categories = { mainTail: 0, mainSuffix: 0, replayWorkerTail: 0, addressed: 0 };

for (const [id, bytes] of leafBytes) {
  const content = text(bytes);
  const occurrences = countOf(content, GOAL_ENTRY_OLD);
  if (!occurrences) continue;
  assert(occurrences === 1, `${id}: 旧 goal 条目应恰好出现一次，实际 ${occurrences} 次`);
  assert(countOf(content, goalEntryNew) === 0, `${id}: 已包含新 goal 条目，拒绝重复迁移`);
  const next = content.replace(GOAL_ENTRY_OLD, goalEntryNew);
  let restored = next.split(goalEntryNew).join(GOAL_ENTRY_OLD);
  assert(restored === content, `${id}: 与录制字节的差异不止 goal 条目一处`);
  assert(Buffer.byteLength(next) - Buffer.byteLength(content) === GOAL_ENTRY_DELTA,
    `${id}: 字节差应为 ${GOAL_ENTRY_DELTA}，实际 ${Buffer.byteLength(next) - Buffer.byteLength(content)}`);

  changedLeafIds.add(id);
  if (/^sys\.block1\.main\..+\.tail$/u.test(id)) categories.mainTail += 1;
  else if (id === 'sys.block1.main.t171.suffix') categories.mainSuffix += 1;
  else if (/^sys\.block1\.replay-worker\..+\.tail$/u.test(id)) categories.replayWorkerTail += 1;
  else if (id.startsWith('sys.sha256.')) categories.addressed += 1;
  else throw new Error(`${id}: 未预期的受影响 leaf`);

  const nextBytes = Buffer.from(next, 'utf8');
  if (id.startsWith('sys.sha256.')) {
    assert(id === `sys.sha256.${sha256(bytes)}`, `${id}: 内容寻址 id 与内容哈希不符`);
    const nextId = `sys.sha256.${sha256(nextBytes)}`;
    assert(nextId !== id, `${id}: 内容寻址 id 不应保持不变`);
    assert(!leafBytes.has(nextId), `world 已存在 ${nextId}`);
    oldShaToNew.set(id, nextId);
    removedLeaves.add(id);
    addedLeaves.set(nextId, nextBytes);
  } else {
    overrides.set(id, nextBytes);
  }
}
assert(changedLeafIds.size === EXPECTED_CHANGED_LEAVES,
  `应迁移 ${EXPECTED_CHANGED_LEAVES} 个 leaf，实际 ${changedLeafIds.size}（${JSON.stringify(categories)}）`);
assert(oldShaToNew.size === EXPECTED_ADDRESSED_LEAVES,
  `应有 ${EXPECTED_ADDRESSED_LEAVES} 个内容寻址 leaf 改名，实际 ${oldShaToNew.size}`);

// 2) 字面量 stub：T05 的 goal SKILL 正文只作为工具结果出现一次。
const wrappedPrefix = escaped(SKILL_RESULT_PREFIX + '---\nname: goal\n');
const skillNewValue = escaped(SKILL_RESULT_PREFIX + goalSkillNew);
const skillPatches = new Map();
for (const entry of await readdir(fixtures, { withFileTypes: true })) {
  if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'world') continue;
  const cassetteDir = path.join(fixtures, entry.name, 'cassette');
  let cassetteManifest;
  try { cassetteManifest = JSON.parse(await readFile(path.join(cassetteDir, 'manifest.json'), 'utf8')); }
  catch { continue; }
  for (const item of cassetteManifest.entries) {
    const stubFile = item.request.stub;
    const stub = JSON.parse(await readFile(path.join(cassetteDir, stubFile), 'utf8'));
    stub.parts.forEach((part, partIndex) => {
      if (typeof part !== 'string') return;
      for (const found of findWrappedResult(part, wrappedPrefix)) {
        const recordedBody = found.value.slice(SKILL_RESULT_PREFIX.length);
        assert(Buffer.byteLength(recordedBody) === GOAL_SKILL_OLD_BYTES && sha256(recordedBody) === GOAL_SKILL_OLD_SHA256,
          `${entry.name}/${stubFile}: goal SKILL 正文与录制快照不一致`);
        const escapedOldValue = part.slice(found.start, found.end);
        assert(countOf(part, escapedOldValue) === 1, `${entry.name}/${stubFile}: 工具结果字符串应恰好出现一次`);
        const key = `${entry.name}/${stubFile}`;
        assert(!skillPatches.has(key), `${key}: 同一 stub 出现多个 goal SKILL 结果`);
        skillPatches.set(key, { partIndex, escapedOldValue, escapedNewValue: skillNewValue });
      }
    });
  }
}
assert(skillPatches.size === EXPECTED_SKILL_OCCURRENCES,
  `goal SKILL 字面量应恰好出现在 ${EXPECTED_SKILL_OCCURRENCES} 个 stub，实际 ${skillPatches.size}`);

// 3) 构造旧/新 world；旧 world 必须能逐字节重渲染录制请求。
const remapPart = (part) => (part && typeof part === 'object' && !Array.isArray(part) && oldShaToNew.has(part.leaf)
  ? { ...part, leaf: oldShaToNew.get(part.leaf) }
  : part);
const remapParts = (parts) => parts.map(remapPart);
const build = (leafOverrides, removed, added, recipes, generation) => {
  const builder = createWorldBuilder(generation ? { generation } : {});
  for (const [id, bytes] of leafBytes) {
    if (removed.has(id)) continue;
    builder.addLeaf(id, leafOverrides.get(id) ?? bytes);
  }
  for (const [id, bytes] of added) builder.addLeaf(id, bytes);
  for (const [id, parts] of Object.entries(recipes)) builder.addRecipe(id, parts);
  return builder;
};
const remappedRecipes = Object.fromEntries(Object.entries(manifest.recipes).map(([id, parts]) => [id, remapParts(parts)]));
const previousWorld = build(new Map(), new Set(), new Map(), manifest.recipes, manifest.generation);
const newWorld = build(overrides, removedLeaves, addedLeaves, remappedRecipes);

// 4) 逐条 cassette 重渲染；响应与 manifest 原样复制。
const cassetteIds = [];
for (const entry of await readdir(fixtures, { withFileTypes: true })) {
  if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'world') continue;
  try { await readFile(path.join(fixtures, entry.name, 'cassette', 'manifest.json')); }
  catch { continue; }
  cassetteIds.push(entry.name);
}
cassetteIds.sort();
assert(cassetteIds.length === EXPECTED_CASSETTES, `cassette 数量应为 ${EXPECTED_CASSETTES}，实际 ${cassetteIds.length}`);

const entryOldEscaped = escaped(GOAL_ENTRY_OLD);
const entryNewEscaped = escaped(goalEntryNew);
// raw/canonical 是 JSON 文本：每行末尾的换行各多一个反斜杠，条目字节差为 +310（leaf 内为 +308）。
const GOAL_ENTRY_ESCAPED_DELTA = Buffer.byteLength(entryNewEscaped) - Buffer.byteLength(entryOldEscaped);
assert(GOAL_ENTRY_ESCAPED_DELTA === 310, `raw/canonical 中的 goal 条目字节差应为 310，实际 ${GOAL_ENTRY_ESCAPED_DELTA}`);
const skillDelta = Buffer.byteLength(skillNewValue)
  - Buffer.byteLength([...skillPatches.values()][0].escapedOldValue);

const stagingBase = await mkdtemp(path.join(fixtures, '.reanchor-goal-continuation-'));
const stagedWorldDir = path.join(stagingBase, 'world');
const stagedById = new Map();
const expectedCanonical = new Map();
let stubCount = 0;
let updatedStubs = 0;
let unchangedStubs = 0;
let responseCount = 0;
let referencedAddressedLeaves = 0;

try {
  for (const id of cassetteIds) {
    const directory = path.join(fixtures, id, 'cassette');
    const cassetteManifestBytes = await readFile(path.join(directory, 'manifest.json'));
    const cassetteManifest = JSON.parse(text(cassetteManifestBytes));
    const seal = JSON.parse(await readFile(path.join(directory, 'seal.json'), 'utf8'));
    assert(cassetteManifest.formatVersion === CASSETTE_FORMAT_VERSION, `${id}: cassette 不是 v2`);
    assert(seal.formatVersion === CASSETTE_FORMAT_VERSION && seal.manifestSha256 === sha256(cassetteManifestBytes),
      `${id}: cassette seal 或 manifest 校验失败`);
    assert(seal.requestMeta && seal.files && typeof seal.requestMeta === 'object' && typeof seal.files === 'object',
      `${id}: seal 缺少元数据`);

    const stubFiles = cassetteManifest.entries.map((item) => item.request.stub);
    const metaFiles = Object.keys(seal.requestMeta);
    assert(new Set(stubFiles).size === stubFiles.length, `${id}: manifest 中 stub 路径重复`);
    assert(metaFiles.length === stubFiles.length && stubFiles.every((file) => Object.hasOwn(seal.requestMeta, file)),
      `${id}: seal.requestMeta 未精确覆盖 manifest 的全部 stub`);

    const output = path.join(stagingBase, 'cassettes', id, 'cassette');
    await mkdir(path.join(output, 'requests'), { recursive: true, mode: 0o700 });
    await mkdir(path.join(output, 'responses'), { recursive: true, mode: 0o700 });
    const sealedFiles = {};
    const requestMeta = {};

    for (const item of cassetteManifest.entries) {
      const stubFile = item.request.stub;
      const stubBytes = await readFile(path.join(directory, stubFile));
      assert(seal.files[stubFile] === sha256(stubBytes), `${id}/${stubFile}: stub 未纳入 seal 或哈希不符`);
      const stub = JSON.parse(text(stubBytes));
      assert(stub.v === 2 && Array.isArray(stub.parts), `${id}/${stubFile}: stub 不是 v2`);

      const beforeBytes = previousWorld.renderParts(stub.parts);
      assert(sha256(beforeBytes) === stub.rawSha256, `${id}/${stubFile}: 逆推旧 world 渲染与录制 rawSha256 不符`);
      const beforeExpanded = expandTypedTemplateRules(item.requestRules ?? [], beforeBytes);
      const beforeCanonical = canonicalRecordedBody(beforeBytes, beforeExpanded.rules, beforeExpanded.bindings);
      assert(sha256(beforeCanonical) === stub.canonicalSha256, `${id}/${stubFile}: 逆推旧 canonicalSha256 不符`);

      const refs = collectWorldRefs(stub.parts, previousWorld);
      const affectedRefs = refs.filter((ref) => changedLeafIds.has(ref.id));
      assert(affectedRefs.length <= 1, `${id}/${stubFile}: 一个请求引用了多个变更 leaf`);
      if (affectedRefs.some((ref) => oldShaToNew.has(ref.id))) referencedAddressedLeaves += 1;
      const skillPatch = skillPatches.get(`${id}/${stubFile}`);
      const affected = affectedRefs.length === 1 || skillPatch !== undefined;

      let nextStub = stub;
      let nextStubBytes = stubBytes;
      let afterCanonical = beforeCanonical;
      if (affected) {
        const nextParts = stub.parts.map((part, partIndex) => {
          if (skillPatch && partIndex === skillPatch.partIndex) {
            assert(typeof part === 'string' && countOf(part, skillPatch.escapedOldValue) === 1,
              `${id}/${stubFile}: goal SKILL 字面量位置发生变化`);
            return part.replace(skillPatch.escapedOldValue, skillPatch.escapedNewValue);
          }
          return remapPart(part);
        });
        const afterBytes = newWorld.renderParts(nextParts);
        const afterExpanded = expandTypedTemplateRules(item.requestRules ?? [], afterBytes);
        afterCanonical = canonicalRecordedBody(afterBytes, afterExpanded.rules, afterExpanded.bindings);

        let expectedRaw = text(beforeBytes);
        let expectedCanonicalText = beforeCanonical;
        let expectedDelta = 0;
        if (affectedRefs.length === 1) {
          assert(countOf(expectedRaw, entryOldEscaped) === 1, `${id}/${stubFile}: raw 中旧 goal 条目应恰好出现一次`);
          assert(countOf(expectedCanonicalText, entryOldEscaped) === 1, `${id}/${stubFile}: canonical 中旧 goal 条目应恰好出现一次`);
          expectedRaw = expectedRaw.split(entryOldEscaped).join(entryNewEscaped);
          expectedCanonicalText = expectedCanonicalText.split(entryOldEscaped).join(entryNewEscaped);
          expectedDelta += GOAL_ENTRY_ESCAPED_DELTA;
        }
        if (skillPatch) {
          const escapedSkillDelta = Buffer.byteLength(skillPatch.escapedNewValue) - Buffer.byteLength(skillPatch.escapedOldValue);
          assert(countOf(expectedRaw, skillPatch.escapedOldValue) === 1, `${id}/${stubFile}: raw 中 goal SKILL 应恰好出现一次`);
          assert(countOf(expectedCanonicalText, skillPatch.escapedOldValue) === 1, `${id}/${stubFile}: canonical 中 goal SKILL 应恰好出现一次`);
          expectedRaw = expectedRaw.split(skillPatch.escapedOldValue).join(skillPatch.escapedNewValue);
          expectedCanonicalText = expectedCanonicalText.split(skillPatch.escapedOldValue).join(skillPatch.escapedNewValue);
          expectedDelta += escapedSkillDelta;
        }
        assert(text(afterBytes) === expectedRaw, `${id}/${stubFile}: 新 world 渲染与预期替换不一致`);
        assert(afterCanonical === expectedCanonicalText, `${id}/${stubFile}: canonical 与预期替换不一致`);
        assert(afterBytes.length - beforeBytes.length === expectedDelta,
          `${id}/${stubFile}: raw 字节差应为 ${expectedDelta}，实际 ${afterBytes.length - beforeBytes.length}`);
        assert(Buffer.byteLength(afterCanonical) - Buffer.byteLength(beforeCanonical) === expectedDelta,
          `${id}/${stubFile}: canonical 字节差与 raw 不一致`);

        nextStub = {
          ...stub,
          parts: nextParts,
          rawBytes: afterBytes.length,
          rawSha256: sha256(afterBytes),
          canonicalSha256: sha256(afterCanonical),
        };
        nextStubBytes = serializeRequestStub(nextStub);
        updatedStubs += 1;
      } else {
        assert(stub.parts.every((part, index) => part === nextStub.parts[index]), `${id}/${stubFile}: 未引用目标 leaf 却改写了 part`);
        unchangedStubs += 1;
      }

      await writeFile(path.join(output, stubFile), nextStubBytes, { mode: 0o600 });
      sealedFiles[stubFile] = sha256(nextStubBytes);
      requestMeta[stubFile] = {
        requestCoreSha256: requestCoreSha256(nextStub),
        worldRefs: collectWorldRefs(nextStub.parts, newWorld),
      };
      expectedCanonical.set(`${id}/${stubFile}`, afterCanonical);

      const responseBytes = await readFile(path.join(directory, item.response.file));
      assert(responseBytes.length === item.response.size && sha256(responseBytes) === item.response.sha256,
        `${id}/${item.response.file}: 响应字节与 manifest 不符`);
      await writeFile(path.join(output, item.response.file), responseBytes, { mode: 0o600 });
      responseCount += 1;
      stubCount += 1;
    }

    await writeFile(path.join(output, 'manifest.json'), cassetteManifestBytes, { mode: 0o600 });
    const nextSeal = {
      formatVersion: CASSETTE_FORMAT_VERSION,
      manifestSha256: sha256(cassetteManifestBytes),
      files: sortedObject(Object.entries(sealedFiles)),
      requestMeta: sortedObject(Object.entries(requestMeta)),
    };
    await writeFile(path.join(output, 'seal.json'), `${JSON.stringify(nextSeal)}\n`, { mode: 0o600 });
    stagedById.set(id, output);
  }

  // 5) 先封存并校验 staging，再原子替换；失败时 fixture 不会被部分改写。
  const sealedWorld = await newWorld.seal(stagedWorldDir);
  const stagedWorld = await loadWorld(stagedWorldDir);
  assert(stagedWorld.leaves.length === leafBytes.size,
    `world leaf 数量应保持不变，实际 ${stagedWorld.leaves.length}，期望 ${leafBytes.size}`);
  const expectedLeaves = new Map();
  for (const [id, bytes] of leafBytes) {
    const nextId = oldShaToNew.get(id) ?? id;
    expectedLeaves.set(nextId, overrides.get(id) ?? addedLeaves.get(nextId) ?? bytes);
  }
  for (const [id, bytes] of expectedLeaves) {
    assert(stagedWorld.hasLeaf(id), `staged world 缺少 leaf ${id}`);
    assert(stagedWorld.leafBytes(id).equals(bytes), `staged world leaf ${id} 内容不符`);
  }
  for (const [id, parts] of Object.entries(manifest.recipes)) {
    assert(stagedWorld.recipes.includes(id), `staged world 缺少 recipe ${id}`);
    assert(JSON.stringify(stagedWorld.recipeParts(id)) === JSON.stringify(remapParts(parts)),
      `staged world recipe ${id} 与预期不一致`);
  }
  for (const [id, output] of stagedById) {
    const staged = await loadCassette(output, { worldDir: stagedWorldDir });
    assert(staged.report.legacy.length === 0, `${id}: staging 出现 legacy body`);
    assert(staged.report.worldDrift.length === 0, `${id}: staging 出现 world drift`);
    for (const item of staged.entries.values()) {
      assert(item.request.canonicalBody === expectedCanonical.get(`${id}/${item.request.stub}`),
        `${id}/${item.request.stub}: staging canonical body 与重算值不一致`);
    }
  }

  if (values.write) {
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
  }

  console.log(JSON.stringify({
    command: 'reanchor-goal-continuation',
    oneTimeMigration: 'Peri #679 goal deferred entry and goal SKILL body',
    write: values.write,
    world: {
      generation: sealedWorld.generation,
      previousGeneration: manifest.generation,
      leaves: stagedWorld.leaves.length,
      recipes: stagedWorld.recipes.length,
      changedLeaves: changedLeafIds.size,
      categories,
      removedLeaves: [...removedLeaves].sort(),
      addedLeaves: [...addedLeaves.keys()].sort(),
      referencedAddressedLeaves,
    },
    cassettes: cassetteIds.length,
    stubs: stubCount,
    updatedStubs,
    unchangedStubs,
    skillLiteralStubs: [...skillPatches.keys()].sort(),
    responsesUnchanged: responseCount,
    deltas: { leafEntry: GOAL_ENTRY_DELTA, rawEntry: GOAL_ENTRY_ESCAPED_DELTA, skillEscaped: skillDelta },
  }, null, 2));
} finally {
  if (!process.env.PERI_KEEP_REANCHOR) await rm(stagingBase, { recursive: true, force: true });
}
