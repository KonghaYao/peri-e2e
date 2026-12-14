#!/usr/bin/env node
/**
 * 一次性迁移：把 Peri #774 新增的 builtin `lead` agent 纳入 replay world 的录制快照。
 *
 * `lead.md` 进入 `BUILTIN_AGENTS` 后，真实 Peri 的 system prompt 有两处固定文本变化：
 * 1. 两个 block1 catalog 模板（`block1.main.catalog.txt` / `block1.replay-worker.catalog.txt`）
 *    在 `general-purpose` 与 `plan` 之间多出一行 `- lead [inherit] [writes] | ...`；
 *    它们由 `e2e:replay:world-sync` 渲染进 `sys.block1.*.prefix`；
 * 2. `mcp_read_resource` 的可用资源清单多出 `agent://builtin/lead/agent.md`（插在 `plan`
 *    之前），资源计数 +1（`(23 resources)` → `(24 resources)`；replay-worker 场景含 project
 *    agent，为 24 → 25）。
 *
 * world 中 84 个被引用的 tail + U04 的 t171.suffix 以及 S06 的 Responses 内容寻址 system
 * leaf 是录制快照，不属于源码映射，`world:sync` 不会更新它们。S06 的内容寻址 leaf 还内嵌了
 * coordinator 改动前的 `11_subagent` 段落，因此按当前源码渲染的 prefix 整体替换（与
 * `reanchor-explorer-world.mjs` 的 S06 处理同构）。本脚本按录制字节做**唯一替换**，
 * 重建 world seal，并按新 world 重渲染每个请求 stub 与 cassette seal；响应字节原样复制。
 * 未被任何 cassette 引用的历史快照保持原样（与 `reanchor-explorer-world.mjs` 同口径）。
 *
 * 放行前提（与 `verify --drift-policy=source-anchored` 同一条件）：
 * - 基线 world（`--baseline-ref`，本次为 c4c5fdb）与当前 world 的差异只允许是
 *   `isSyncedWorldLeaf` 列出的源派生 leaf，且当前值与 Peri 源等值（即已运行 world:sync）；
 * - 每个 stub 引用的录制值必须逐字节等于基线 world 渲染值；
 * - 变更只允许是 catalog 行 / 资源清单 / S06 内嵌 prefix 三处替换，stub 引用结构不变。
 *
 * 默认 dry-run；`--apply` 才写入。可重复执行：已迁移（且已锚定）时报告 alreadyAnchored
 * 且不产生写盘。写入先落 staging 并用当前 world 回读校验，再原子替换；失败回滚。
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
const load = (relative) => import(pathToFileURL(path.join(e2eRoot, relative)).href);

const { loadCassette } = await load('llm-replay/cassette.mjs');
const { sha256 } = await load('llm-replay/matcher.mjs');
const {
  CASSETTE_FORMAT_VERSION, canonicalRecordedBody, collectWorldRefs, createWorldBuilder,
  expandTypedTemplateRules, loadWorld, requestCoreSha256, serializeRequestStub,
} = await load('llm-replay/world-store.mjs');
const { isSyncedWorldLeaf } = await load('llm-replay/world-mapping.mjs');
const { loadSourceLeaves } = await load('scripts/replay-world-sources.mjs');
const { assertPeriRoot, resolvePeriRoot } = await load('scripts/peri-root.mjs');
const { replaceWorldDirectory } = await load('scripts/world-sync-swap.mjs');

const DEFAULT_BASELINE_REF = 'c4c5fdb';
const LEAD_LINE = '- lead [inherit] [writes] | description (untrusted metadata): Own a large assignment end to end. Split it across workers, integrate their work, and return evidence to the coordinator.';
// raw/canonical HTTP body 是 JSON 文本：catalog 行的换行是转义后的反斜杠 + n。
const RAW_PLAN_ANCHOR = '\\n- plan [inherit] [writes]';
const RAW_LEAD_ANCHOR = `\\n${LEAD_LINE}\\n- plan [inherit] [writes]`;
const PREFIX_LEAF_IDS = new Set(['sys.block1.main.prefix', 'sys.block1.replay-worker.prefix']);
const URI_PLAN = 'agent://builtin/plan/agent.md';
const URI_NEW = `agent://builtin/lead/agent.md, ${URI_PLAN}`;
const URI_LEAD = 'agent://builtin/lead/agent.md';
const COUNT_PATTERN = /\((\d+) resources\)/gu;
const BLOCK1_ANCHORS = [
  'The environment values in the final environment block were captured at the start of the session;',
  '# Human-in-the-Loop (HITL) Approval Mode',
  '# SubAgent Delegation',
  '# Asking the User (AskUserQuestion)',
];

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
const countOf = (haystack, needle) => haystack.split(needle).length - 1;

/** 资源清单长度随 project agent 数量不同（main/subagent 23，replay-worker 24），统一 +1。 */
function bumpResourceCount(content, label) {
  const matches = [...content.matchAll(COUNT_PATTERN)];
  assert(matches.length === 1, `${label}: mcp_read_resource 资源计数应恰好出现一次，实际 ${matches.length} 次`);
  const oldText = matches[0][0];
  const newText = `(${Number(matches[0][1]) + 1} resources)`;
  return { oldText, newText };
}

function assertResourceListInsertion(label, before, after, count) {
  assert(countOf(after, URI_NEW) === 1, `${label}: 新资源 URI 应恰好出现一次，实际 ${countOf(after, URI_NEW)} 次`);
  assert(countOf(after, URI_LEAD) === 1, `${label}: lead 资源 URI 应恰好出现一次`);
  assert(countOf(after, count.newText) === 1, `${label}: 新资源计数应恰好出现一次`);
  const restored = after.split(URI_NEW).join(URI_PLAN).split(count.newText).join(count.oldText);
  assert(restored === before, `${label}: 与录制字节的差异不止 lead 资源 URI 与计数`);
  assert(Buffer.byteLength(after) - Buffer.byteLength(before) === 31,
    `${label}: 字节差应为 31，实际 ${Buffer.byteLength(after) - Buffer.byteLength(before)}`);
}

/** 把 block1 prefix 按固定段落锚点切成四段（07_runtime / 10_hitl / 11_subagent / 12_ask_user）。 */
function block1Sections(prefix, label) {
  const positions = BLOCK1_ANCHORS.map((anchor) => prefix.indexOf(anchor));
  assert(positions.every((position) => position >= 0), `${label}: block1 prefix 缺少固定段落锚点`);
  assert(positions.every((position, index) => index === 0 || position > positions[index - 1]),
    `${label}: block1 prefix 段落锚点顺序不符`);
  return [0, 1, 2, 3].map((index) => prefix.slice(
    positions[index],
    index === 3 ? prefix.length : positions[index + 1],
  ));
}

const baselineRef = values['baseline-ref'];
const currentWorld = await loadWorld(worldDir);
const currentManifestBytes = await readFile(path.join(worldDir, 'manifest.json'));
const currentManifest = JSON.parse(text(currentManifestBytes));
const currentSeal = JSON.parse(await readFile(path.join(worldDir, 'seal.json'), 'utf8'));
assert(currentManifest.formatVersion === 2 && currentManifest.kind === 'world', 'world manifest 不是 v2');
assert(currentSeal.formatVersion === 2 && currentSeal.manifestSha256 === sha256(currentManifestBytes), 'world seal 或 manifest 校验失败');

// 收集全部 cassette；签名只按 seal.requestMeta 引用的 leaf 计算，未引用快照保持录制原样。
const cassetteIds = [];
for (const entry of await readdir(fixtures, { withFileTypes: true })) {
  if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'world') continue;
  try {
    await readFile(path.join(fixtures, entry.name, 'cassette', 'manifest.json'));
    cassetteIds.push(entry.name);
  } catch { /* 非 cassette 目录 */ }
}
cassetteIds.sort();
assert(cassetteIds.length === 62, `cassette 数量应为 62，实际 ${cassetteIds.length}`);

const referencedLeafIds = new Set();
for (const id of cassetteIds) {
  const seal = JSON.parse(await readFile(path.join(fixtures, id, 'cassette', 'seal.json'), 'utf8'));
  for (const meta of Object.values(seal.requestMeta)) {
    for (const ref of meta.worldRefs) referencedLeafIds.add(ref.id);
  }
}

const isResourceLeaf = (id) => {
  const content = text(currentWorld.leafBytes(id));
  return content.includes(URI_PLAN);
};
const pendingReferenced = [...referencedLeafIds].filter((id) => {
  const content = text(currentWorld.leafBytes(id));
  return content.includes(URI_PLAN) && !content.includes(URI_LEAD);
});

async function stubsAnchoredTo(world) {
  for (const id of cassetteIds) {
    const directory = path.join(fixtures, id, 'cassette');
    const manifest = JSON.parse(text(await readFile(path.join(directory, 'manifest.json'))));
    for (const entry of manifest.entries) {
      const stub = JSON.parse(text(await readFile(path.join(directory, entry.request.stub))));
      const bytes = world.renderParts(stub.parts);
      if (sha256(bytes) !== stub.rawSha256) return false;
      const expanded = expandTypedTemplateRules(entry.requestRules ?? [], bytes);
      if (sha256(canonicalRecordedBody(bytes, expanded.rules, expanded.bindings)) !== stub.canonicalSha256) return false;
    }
  }
  return true;
}

if (pendingReferenced.length === 0) {
  assert(await stubsAnchoredTo(currentWorld), 'world 已含 lead 快照，但 cassette stub 哈希与当前 world 不符');
  console.log(JSON.stringify({
    command: 'reanchor-lead-agent', mode: values.apply ? 'apply' : 'dry-run', alreadyAnchored: true,
    referencedLeaves: referencedLeafIds.size,
  }, null, 2));
  process.exit(0);
}

// 1) 基线 world（git）用于证明录制值确实是同步前 world 的渲染结果。
const gitShow = async (relative) => {
  const { stdout } = await execute('git', ['show', `${baselineRef}:${relative}`], {
    cwd: e2eRoot, maxBuffer: 64 * 1024 * 1024, encoding: 'buffer',
  });
  return stdout;
};
const baselineManifestBytes = await gitShow('fixtures/replay-v2/world/manifest.json');
const baselineManifest = JSON.parse(text(baselineManifestBytes));
const baselineLeaves = new Map();
for (const [id, meta] of Object.entries(baselineManifest.leaves)) {
  baselineLeaves.set(id, await gitShow(`fixtures/replay-v2/world/${meta.file}`));
}
const baselineBuilder = createWorldBuilder({ generation: baselineManifest.generation });
for (const [id, bytes] of baselineLeaves) baselineBuilder.addLeaf(id, bytes);
for (const [id, parts] of Object.entries(baselineManifest.recipes)) baselineBuilder.addRecipe(id, parts);
const baselineWorld = baselineBuilder;

// 当前 world 与基线的差异只允许是 world:sync 已完成的源派生 leaf。
assert(JSON.stringify(Object.keys(currentManifest.leaves)) === JSON.stringify(Object.keys(baselineManifest.leaves)),
  'world leaf 集合与基线不同；请先确认 world:sync 未增删 leaf');
assert(JSON.stringify(currentManifest.recipes) === JSON.stringify(baselineManifest.recipes),
  'world recipe 与基线不同；资源清单不应改变 recipe 结构');
const periRoot = await assertPeriRoot(resolvePeriRoot(values['peri-root']));
const sourceUpdates = await loadSourceLeaves(currentWorld, periRoot);
const changedFromBaseline = [...baselineLeaves.keys()]
  .filter((id) => sha256(baselineLeaves.get(id)) !== sha256(currentWorld.leafBytes(id)));
const unmappedChanged = changedFromBaseline.filter((id) => !isSyncedWorldLeaf(id));
assert(unmappedChanged.length === 0, `当前 world 含未映射变化，不能只按 source-anchored 解释：${unmappedChanged.join(', ')}`);
for (const [id, bytes] of sourceUpdates) {
  assert(currentWorld.leafBytes(id)?.equals(bytes), `${id}: 当前 world 与 Peri 源不等值（请先运行 world:sync）`);
}
const currentPrefix = text(currentWorld.leafBytes('sys.block1.main.prefix'));
assert(countOf(currentPrefix, LEAD_LINE) === 1, 'world:sync 后 main prefix 应恰好包含一行 lead');
assert(countOf(currentPrefix, URI_LEAD) === 0, 'lead catalog 行不应含资源 URI');

// 2) 被引用的录制快照：资源清单 + S06 内嵌 prefix。
const resourceLeafIds = [...referencedLeafIds].filter((id) => id.startsWith('sys.block1.') && isResourceLeaf(id)).sort();
const shaLeafIds = [...referencedLeafIds].filter((id) => id.startsWith('sys.sha256.') && isResourceLeaf(id)).sort();
assert(shaLeafIds.length === 1, `被引用的内容寻址 system leaf 应恰好 1 个，实际 ${shaLeafIds.join(', ')}`);
const [OLD_SHA_LEAF] = shaLeafIds;
assert(resourceLeafIds.length === 85, `被引用的资源清单 tail/suffix 应为 85 个，实际 ${resourceLeafIds.length}`);

const overrides = new Map();
for (const id of resourceLeafIds) {
  const before = text(currentWorld.leafBytes(id));
  assert(countOf(before, URI_PLAN) === 1, `${id}: 旧资源 URI 应恰好出现一次`);
  assert(countOf(before, URI_LEAD) === 0, `${id}: 已包含 lead 资源 URI`);
  const count = bumpResourceCount(before, id);
  const after = before.replace(URI_PLAN, URI_NEW).replace(count.oldText, count.newText);
  assertResourceListInsertion(id, before, after, count);
  overrides.set(id, Buffer.from(after, 'utf8'));
}

const block0 = text(currentWorld.leafBytes('sys.block0.main'));
const skills = text(currentWorld.leafBytes('sys.skills'));
const oldShaContent = text(currentWorld.leafBytes(OLD_SHA_LEAF));
const base = `${block0}\n\n\n`;
assert(oldShaContent.startsWith(base), `${OLD_SHA_LEAF}: 应以 block0 + 空行开头`);
const skillsAt = oldShaContent.indexOf(skills, base.length);
assert(skillsAt > base.length, `${OLD_SHA_LEAF}: 未找到 inline skills 段`);
const oldLeafPrefix = oldShaContent.slice(base.length, skillsAt);
const oldLeafTail = oldShaContent.slice(skillsAt + skills.length);
assert(countOf(oldLeafTail, URI_PLAN) === 1, `${OLD_SHA_LEAF}: 旧资源 URI 应恰好出现一次`);
assert(countOf(oldLeafTail, URI_LEAD) === 0, `${OLD_SHA_LEAF}: 已包含 lead 资源 URI`);
const tailCount = bumpResourceCount(oldLeafTail, OLD_SHA_LEAF);
const newLeafTail = oldLeafTail.replace(URI_PLAN, URI_NEW).replace(tailCount.oldText, tailCount.newText);
assertResourceListInsertion(OLD_SHA_LEAF, oldLeafTail, newLeafTail, tailCount);

// 内嵌 prefix 是 coordinator 改动前的 11_subagent 文本：除 11_subagent 外三段必须与基线一致。
const baselinePrefix = text(baselineLeaves.get('sys.block1.main.prefix'));
const [oldRuntime, oldHitl, oldSubagent, oldAsk] = block1Sections(oldLeafPrefix, `${OLD_SHA_LEAF} (leaf)`);
const [baseRuntime, baseHitl, , baseAsk] = block1Sections(baselinePrefix, 'baseline main prefix');
const [curRuntime, curHitl, curSubagent, curAsk] = block1Sections(currentPrefix, 'current main prefix');
assert(oldRuntime === baseRuntime && oldHitl === baseHitl && oldAsk === baseAsk,
  `${OLD_SHA_LEAF}: 内嵌 prefix 除 11_subagent 外与基线不一致，拒绝迁移`);
assert(curRuntime === baseRuntime && curHitl === baseHitl && curAsk === baseAsk,
  'current main prefix 除 11_subagent 外与基线不一致，拒绝迁移');
assert(oldSubagent !== curSubagent, `${OLD_SHA_LEAF}: 11_subagent 与当前源码等值，无需替换内嵌 prefix`);

const newShaContent = `${base}${currentPrefix}${skills}${newLeafTail}`;
assert(countOf(newShaContent, LEAD_LINE) === 1, `${OLD_SHA_LEAF}: 新 system 文本应恰好包含一行 lead`);
const newShaCounts = [...newShaContent.matchAll(COUNT_PATTERN)];
assert(newShaCounts.length === 1, `${OLD_SHA_LEAF}: 新 system 文本应恰好包含一次资源计数`);
const restoredSha = newShaContent
  .replace(currentPrefix, oldLeafPrefix).split(URI_NEW).join(URI_PLAN)
  .split(tailCount.newText).join(tailCount.oldText);
assert(restoredSha === oldShaContent, `${OLD_SHA_LEAF}: 新旧 system 文本差异不止 prefix / lead URI / 计数`);
const NEW_SHA_LEAF = `sys.sha256.${sha256(Buffer.from(newShaContent, 'utf8'))}`;
assert(NEW_SHA_LEAF !== OLD_SHA_LEAF, `${OLD_SHA_LEAF}: 内容寻址 id 不应保持不变`);
assert(!currentWorld.hasLeaf(NEW_SHA_LEAF), `world 已存在 ${NEW_SHA_LEAF}`);

const shaReplace = { oldEnc: JSON.stringify(oldShaContent), newEnc: JSON.stringify(newShaContent) };
const changedLeafIds = new Set([...resourceLeafIds, OLD_SHA_LEAF, NEW_SHA_LEAF]);
const rewritePart = (part) => (part && typeof part === 'object' && part.leaf === OLD_SHA_LEAF
  ? { ...part, leaf: NEW_SHA_LEAF }
  : part);

// 3) 构造目标 world：仅替换被引用的录制快照并重挂 S06 的内容寻址 leaf。
const targetBuilder = createWorldBuilder();
for (const id of currentWorld.leafIds()) {
  if (id === OLD_SHA_LEAF) continue;
  targetBuilder.addLeaf(id, overrides.get(id) ?? currentWorld.leafBytes(id));
}
targetBuilder.addLeaf(NEW_SHA_LEAF, Buffer.from(newShaContent, 'utf8'));
for (const id of currentWorld.recipeIds()) {
  const parts = currentWorld.recipeParts(id).map(rewritePart);
  assert(!JSON.stringify(parts).includes(OLD_SHA_LEAF), `${id}: recipe 引用了被替换的 system leaf`);
  targetBuilder.addRecipe(id, parts);
}
const targetWorld = targetBuilder;

// 4) 逐条 cassette 重渲染；响应与 manifest 原样复制。
const stagingBase = await mkdtemp(path.join(fixtures, '.reanchor-lead-'));
const stagedWorldDir = path.join(stagingBase, 'world');
const stagedById = new Map();
const expectedCanonical = new Map();
const summary = { cassettes: cassetteIds.length, stubs: 0, updatedStubs: 0, unchangedStubs: 0, responses: 0, changedCassettes: [] };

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

      // 录制证据：录制哈希必须逐字节等于基线 world 渲染值。
      const beforeBytes = baselineWorld.renderParts(stub.parts);
      assert(sha256(beforeBytes) === stub.rawSha256, `${id}/${stubFile}: 逆推旧 world 渲染与录制 rawSha256 不符`);
      const beforeExpanded = expandTypedTemplateRules(entry.requestRules ?? [], beforeBytes);
      const beforeCanonical = canonicalRecordedBody(beforeBytes, beforeExpanded.rules, beforeExpanded.bindings);
      assert(sha256(beforeCanonical) === stub.canonicalSha256, `${id}/${stubFile}: 逆推旧 canonicalSha256 不符`);

      const refs = collectWorldRefs(stub.parts, baselineWorld);
      // 字面量 part 里的资源清单（T05 工具搜索结果）与 world leaf 一样需要按同一规则重写。
      const nextParts = stub.parts.map((part) => {
        const rewritten = rewritePart(part);
        if (typeof rewritten !== 'string' || !rewritten.includes(URI_PLAN)) return rewritten;
        assert(countOf(rewritten, URI_PLAN) === 1, `${id}/${stubFile}: 单个 part 内多次出现旧资源 URI`);
        assert([...rewritten.matchAll(COUNT_PATTERN)].length === 1,
          `${id}/${stubFile}: 单个 part 内资源计数应恰好出现一次`);
        return rewritten.split(URI_PLAN).join(URI_NEW)
          .replace(COUNT_PATTERN, (_, value) => `(${Number(value) + 1} resources)`);
      });
      const changedRefs = refs.filter((ref) => changedLeafIds.has(ref.id));
      const shaRefs = changedRefs.filter((ref) => ref.id === OLD_SHA_LEAF);
      assert(shaRefs.length <= 1, `${id}/${stubFile}: 一个请求引用多次 ${OLD_SHA_LEAF}`);
      const tailSites = changedRefs.filter((ref) => ref.id !== OLD_SHA_LEAF).length;
      const prefixSites = refs.filter((ref) => PREFIX_LEAF_IDS.has(ref.id)).length;
      const literalSites = stub.parts.filter((part) => typeof part === 'string' && part.includes(URI_PLAN)).length;
      const affected = changedRefs.length > 0 || literalSites > 0 || prefixSites > 0;

      const afterBytes = targetWorld.renderParts(nextParts);
      const afterExpanded = expandTypedTemplateRules(entry.requestRules ?? [], afterBytes);
      const afterCanonical = canonicalRecordedBody(afterBytes, afterExpanded.rules, afterExpanded.bindings);

      const SHA_PLACEHOLDER = '\u0000LEAD-SHA-PLACEHOLDER\u0000';
      const expectedAfter = (before) => {
        let next = before;
        const sites = tailSites + literalSites;
        assert(!next.includes(SHA_PLACEHOLDER), `${id}/${stubFile}: 请求体含保留占位符`);
        if (shaRefs.length === 1) {
          assert(countOf(next, shaReplace.oldEnc) === 1, `${id}/${stubFile}: 未定位旧 system leaf 字符串`);
          next = next.replace(shaReplace.oldEnc, SHA_PLACEHOLDER);
        }
        if (prefixSites > 0) {
          assert(countOf(next, RAW_PLAN_ANCHOR) === prefixSites,
            `${id}/${stubFile}: 旧 catalog 行出现次数与 prefix 引用不一致（期望 ${prefixSites}）`);
          next = next.split(RAW_PLAN_ANCHOR).join(RAW_LEAD_ANCHOR);
        } else {
          assert(countOf(next, RAW_PLAN_ANCHOR) === 0, `${id}/${stubFile}: 未引用 prefix 却含 catalog 行`);
        }
        assert(countOf(next, URI_PLAN) === sites,
          `${id}/${stubFile}: 旧资源 URI 出现次数与引用不一致（期望 ${sites}）`);
        assert([...next.matchAll(COUNT_PATTERN)].length === sites,
          `${id}/${stubFile}: 资源计数出现次数与引用不一致（期望 ${sites}）`);
        next = next.split(URI_PLAN).join(URI_NEW)
          .replace(COUNT_PATTERN, (_, value) => `(${Number(value) + 1} resources)`);
        return shaRefs.length === 1 ? next.replace(SHA_PLACEHOLDER, shaReplace.newEnc) : next;
      };

      if (affected) {
        assert(expectedAfter(text(beforeBytes)) === text(afterBytes),
          `${id}/${stubFile}: raw body 差异不止 lead catalog / 资源清单 / S06 prefix`);
        assert(expectedAfter(beforeCanonical) === afterCanonical,
          `${id}/${stubFile}: canonical body 差异不止 lead catalog / 资源清单 / S06 prefix`);
        summary.updatedStubs += 1;
        cassetteChanged = true;
      } else {
        assert(nextParts.every((part, index) => part === stub.parts[index]), `${id}/${stubFile}: 未命中却改写 part`);
        assert(afterBytes.equals(beforeBytes), `${id}/${stubFile}: 未命中却渲染出不同字节`);
        assert(afterCanonical === beforeCanonical, `${id}/${stubFile}: 未命中却改写 canonical`);
        summary.unchangedStubs += 1;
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
      await writeFile(path.join(output, stubFile), nextStubBytes, { mode: 0o600 });
      sealedFiles[stubFile] = sha256(nextStubBytes);
      requestMeta[stubFile] = {
        requestCoreSha256: requestCoreSha256(nextStub),
        worldRefs: collectWorldRefs(nextStub.parts, targetWorld),
      };
      expectedCanonical.set(`${id}/${stubFile}`, afterCanonical);
      summary.stubs += 1;

      const responseBytes = await readFile(path.join(directory, entry.response.file));
      assert(responseBytes.length === entry.response.size && sha256(responseBytes) === entry.response.sha256,
        `${id}/${entry.response.file}: 响应字节与 manifest 不符`);
      await writeFile(path.join(output, entry.response.file), responseBytes, { mode: 0o600 });
      summary.responses += 1;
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

  const changedLeafReport = Object.fromEntries([
    ...[...resourceLeafIds].map((id) => [id, { kind: 'resource-list', bytes: 31 }]),
    [OLD_SHA_LEAF, { kind: 'system-snapshot', replacedBy: NEW_SHA_LEAF }],
  ]);
  const report = {
    command: 'reanchor-lead-agent',
    mode: values.apply ? 'apply' : 'dry-run',
    baselineRef,
    changedLeaves: changedLeafReport,
    ...summary,
  };

  if (!values.apply) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    // 5) 封存并校验 staging，再原子替换 world 与 cassette；任一步失败回滚。
    const sealedWorld = await targetWorld.seal(stagedWorldDir);
    const stagedWorld = await loadWorld(stagedWorldDir);
    assert(stagedWorld.leaves.length === currentWorld.leaves.length,
      `world leaf 数量应保持不变，实际 ${stagedWorld.leaves.length}，期望 ${currentWorld.leaves.length}`);
    for (const [id, output] of stagedById) {
      const staged = await loadCassette(output, { worldDir: stagedWorldDir });
      assert(staged.report.legacy.length === 0 && staged.report.worldDrift.length === 0,
        `${id}: staging 出现 legacy/world drift`);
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
      world: { generation: sealedWorld.generation, leaves: stagedWorld.leaves.length, recipes: stagedWorld.recipes.length },
      written: summary.changedCassettes.length,
    }, null, 2));
  }
} finally {
  if (!process.env.PERI_KEEP_REANCHOR) await rm(stagingBase, { recursive: true, force: true });
}
