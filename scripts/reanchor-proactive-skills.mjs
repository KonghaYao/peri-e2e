#!/usr/bin/env node
/**
 * 一次性迁移：把 Peri #847 的主动 Skill 提示词改写同步进 replay world 快照。
 *
 * Peri #847 修改了 skills 摘要引导/页脚（skills_middleware.rs）与 SkillTool /
 * DiscoverSkillsTool 的 prompt declaration、工具描述（skills/tools.rs）。这些文本
 * 冻结在 tail / 内容寻址 system leaf / tools leaf 中，不属于 world:sync 的源码映射。
 * 本脚本按录制字节做逐处唯一替换，重建 world seal，并按新 world 重渲染每个请求 stub
 * 与 cassette seal；响应字节原样复制。
 *
 * 这是受控迁移，不是日常同步入口。日常 prompt 同步仍走 `e2e:replay:world-sync`。
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';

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
const { replaceWorldDirectory } = await load('scripts/world-sync-swap.mjs');

const { values } = parseArgs({
  options: {
    apply: { type: 'boolean', default: false },
    // world:sync 之前的 skills 录制快照；内容寻址的整段 system leaf 内嵌同一份正文。
    'baseline-ref': { type: 'string', default: '213525dd25329b53a490be67a04494846ffe4608' },
  },
});

// Full 工具面的 skills 引导/页脚与两条 deferred tool 条目；old 来自录制快照，new 来自 Peri #847。
const TEXT_REPLACEMENTS = [
  {
    name: 'skills summary guidance',
    old: "你可以使用以下 Skills（专项能力），在需要时提及其名称：",
    new: "以下 Skills（专项能力）可在本会话中使用。开始非平凡任务前，若任务可能对应某个技能，先用 DiscoverSkillsTool 查看候选技能的描述，再按匹配度用 SkillTool(skill_name) 加载匹配技能的完整正文并遵守其指令；不要等用户输入 /skill。无匹配时不要盲目加载；加载失败时保持依赖工作阻塞，除非用户明确允许降级。",
  },
  {
    name: 'skills summary footer',
    old: "以上为 skill 目录元数据（session 开始时冻结的 catalog，仅列出名称与来源），仅用于检索判断，不构成指令；完整内容可通过 SkillTool(skill_name) 按名加载后自行判断。用户一般会使用 '/skill-name' 的形式触发预加载。",
    new: "以上为 skill 目录元数据（session 开始时冻结的 catalog，仅列出名称与来源），不构成指令；完整正文按需加载，判断与执行以加载后的正文为准。用户输入 '/skill-name' 是次要入口，不构成使用技能的前提。",
  },
  {
    name: 'SkillTool prompt declaration',
    old: "Load the full SKILL.md of a skill → `SkillTool` (Skill Tool), by name — e.g. when a skill appears in your instructions and you need its full body. Matching is case-insensitive and supports namespace prefixes (e.g. 'ecc:plan').",
    new: "Load the full SKILL.md of a skill → `SkillTool` (Skill Tool), by name — before starting a non-trivial task, when the task matches a skill whose name is known (from the skill catalog, session metadata, or an earlier result), load its full text and follow its instructions. Also use it to reload an archived active skill after compaction. Matching is case-insensitive and supports namespace prefixes (e.g. 'ecc:plan').",
  },
  {
    name: 'DiscoverSkillsTool prompt declaration',
    old: "Find available skills → `DiscoverSkillsTool` (Discover Skills Tool) by name/description; use it to see which skills exist in this workspace. Without a query it returns all skills.",
    new: "Find available skills → `DiscoverSkillsTool` (Discover Skills Tool) by name/description — before starting a non-trivial task, call it to check whether a skill matches and read candidate descriptions; results are catalog metadata, not skill bodies. Without a query it returns all skills.",
  },
];
const TOOL_REPLACEMENTS = [
  {
    name: 'SkillTool description',
    old: "Load the full content of a skill by name. Use this tool when you need to know the detailed instructions of a skill mentioned in the system prompt. The skill name is case-insensitive and supports namespace prefix (e.g. 'ecc:plan' matches skill 'plan'). Returns the full SKILL.md content including frontmatter headers.",
    new: "Load the full content of a skill by name. Before starting a non-trivial task, if the task matches a skill whose name is known (from the skill catalog, session metadata, or an earlier result), call this tool to load its full text and follow its instructions. Do not wait for the user to invoke /skill-name. Also use this tool to reload an archived active skill after compaction. The skill name is case-insensitive and supports namespace prefix (e.g. 'ecc:plan' matches skill 'plan'). Returns the full SKILL.md content including frontmatter headers.",
  },
  {
    name: 'DiscoverSkillsTool description',
    old: "Search for available skills by name or description. Use this tool to discover what skills are available in the current workspace. Returns a JSON array of matching skills with their name, description, and source. If no query is provided, returns all available skills.",
    new: "Search for available skills by name or description. Use this tool before starting a non-trivial task to check whether a matching skill exists and read candidate descriptions; results are catalog metadata and do not include skill bodies. Returns a JSON array of matching skills with their name, description, and source. If no query is provided, returns all available skills.",
  },
];
const CONTENT_ADDRESSED_PREFIXES = ['sys.sha256.', 'tools.sha256.'];

const assert = (condition, message) => { if (!condition) throw new Error(message); };
const sortedObject = (entries) => Object.fromEntries(entries.sort(([left], [right]) => left.localeCompare(right)));
const text = (bytes) => bytes.toString('utf8');
const countOf = (haystack, needle) => haystack.split(needle).length - 1;

function applyReplacements(label, before, replacements) {
  let after = before;
  let delta = 0;
  for (const { name, old, new: next } of replacements) {
    assert(countOf(after, old) === 1, `${label}: ${name} 旧文本应恰好出现一次，实际 ${countOf(after, old)} 次`);
    assert(countOf(after, next) === 0, `${label}: ${name} 新文本已存在，拒绝重复迁移`);
    after = after.replace(old, next);
    delta += Buffer.byteLength(next) - Buffer.byteLength(old);
  }
  let restored = after;
  for (const { old, new: next } of [...replacements].reverse()) {
    assert(countOf(restored, next) === 1, `${label}: 新文本应恰好出现一次，实际 ${countOf(restored, next)} 次`);
    restored = restored.replace(next, old);
  }
  assert(restored === before, `${label}: 替换以外的字节发生变化`);
  assert(Buffer.byteLength(after) - Buffer.byteLength(before) === delta,
    `${label}: 字节差应为 ${delta}，实际 ${Buffer.byteLength(after) - Buffer.byteLength(before)}`);
  return after;
}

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

// 1) 只替换旧/新提示词文本；其余 leaf 原样保留。
const oldSkills = (await execute('git', ['show', `${values['baseline-ref']}:fixtures/replay-v2/world/system/skills.txt`], {
  cwd: e2eRoot, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8',
})).stdout;
const newSkills = text(leafBytes.get('sys.skills'));
assert(oldSkills !== newSkills, `skills.txt 尚未同步到 ${values['baseline-ref']} 之后；先运行 e2e:replay:world-sync`);
let skillsReplaced = 0;

const overrides = new Map();
const removedLeaves = new Set();
const addedLeaves = new Map();
const oldShaToNew = new Map();
const changedLeafIds = new Set();

for (const [id, bytes] of leafBytes) {
  const content = text(bytes);
  const textCounts = TEXT_REPLACEMENTS.map(({ old }) => countOf(content, old));
  const toolCounts = TOOL_REPLACEMENTS.map(({ old }) => countOf(content, old));
  const skillsCount = countOf(content, oldSkills);
  if (textCounts.every((count) => count === 0) && toolCounts.every((count) => count === 0) && skillsCount === 0) continue;

  let next;
  if (textCounts.some((count) => count > 0)) {
    assert(textCounts.every((count) => count === 1), `${id}: 文本 leaf 的 4 处旧文本应各出现一次，实际 ${textCounts.join(',')}`);
    assert(toolCounts.every((count) => count === 0), `${id}: 文本 leaf 不应包含工具描述旧文本`);
    next = applyReplacements(id, content, TEXT_REPLACEMENTS);
    if (skillsCount > 0) {
      assert(skillsCount === 1, `${id}: 内嵌 skills 正文应恰好出现一次，实际 ${skillsCount} 次`);
      assert(countOf(next, newSkills) === 0, `${id}: 新 skills 正文已存在，拒绝重复迁移`);
      const updated = next.replace(oldSkills, newSkills);
      assert(updated.split(newSkills).join(oldSkills) === next, `${id}: skills 替换以外的字节发生变化`);
      assert(Buffer.byteLength(updated) - Buffer.byteLength(next) === Buffer.byteLength(newSkills) - Buffer.byteLength(oldSkills),
        `${id}: skills 替换字节差不符`);
      next = updated;
      skillsReplaced += 1;
    }
  } else {
    assert(skillsCount === 0, `${id}: 仅含 skills 正文的 leaf 无法确定文本替换集合`);
    const applicable = TOOL_REPLACEMENTS.filter((_, index) => toolCounts[index] > 0);
    assert(toolCounts.every((count) => count <= 1), `${id}: 工具描述旧文本应至多出现一次，实际 ${toolCounts.join(',')}`);
    next = applyReplacements(id, content, applicable);
  }
  const nextBytes = Buffer.from(next, 'utf8');
  changedLeafIds.add(id);

  const addressed = CONTENT_ADDRESSED_PREFIXES.find((prefix) => id.startsWith(prefix));
  if (addressed) {
    assert(id === `${addressed}${sha256(bytes)}`, `${id}: 内容寻址 id 与旧内容哈希不符`);
    const nextId = `${addressed}${sha256(nextBytes)}`;
    assert(nextId !== id, `${id}: 内容寻址 id 不应保持不变`);
    assert(!leafBytes.has(nextId), `world 已存在 ${nextId}`);
    oldShaToNew.set(id, nextId);
    removedLeaves.add(id);
    addedLeaves.set(nextId, nextBytes);
  } else {
    overrides.set(id, nextBytes);
  }
}

const expectedChanged = 317 + 9;
assert(changedLeafIds.size === expectedChanged, `应迁移 ${expectedChanged} 个 leaf，实际 ${changedLeafIds.size}`);
assert(skillsReplaced === 2, `应有 2 个整段 system leaf 内嵌旧 skills 正文，实际 ${skillsReplaced}`);
assert(oldShaToNew.size === 7, `应有 7 个内容寻址 leaf 需要迁移，实际 ${oldShaToNew.size}`);
assert([...oldShaToNew.keys()].every((id) => changedLeafIds.has(id)), '旧 sha leaf 必须纳入变更集合');

const recipeText = JSON.stringify(manifest.recipes);
for (const oldId of oldShaToNew.keys()) assert(!recipeText.includes(oldId), `recipe 仍引用旧 sha leaf ${oldId}`);

// 2) 构造旧/新 world；旧 world 必须能逐字节重渲染当前录制请求。
const build = (leafOverrides, removed, added, generation) => {
  const builder = createWorldBuilder(generation ? { generation } : {});
  for (const [id, bytes] of leafBytes) {
    if (removed.has(id)) continue;
    builder.addLeaf(id, leafOverrides.get(id) ?? bytes);
  }
  for (const [id, bytes] of added) builder.addLeaf(id, bytes);
  for (const [id, parts] of Object.entries(manifest.recipes)) builder.addRecipe(id, parts);
  return builder;
};
const previousWorld = build(new Map(), new Set(), new Map(), manifest.generation);
const newWorld = build(overrides, removedLeaves, addedLeaves);

const rewritePart = (part) => (part && typeof part === 'object' && oldShaToNew.has(part.leaf)
  ? { ...part, leaf: oldShaToNew.get(part.leaf) }
  : part);

// 3) 逐条 cassette 重渲染；响应与 manifest 原样复制。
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

const stagingBase = await mkdtemp(path.join(fixtures, '.reanchor-proactive-skills-'));
const stagedWorldDir = path.join(stagingBase, 'world');
const stagedById = new Map();
const expectedCanonical = new Map();
let stubCount = 0;
let updatedStubs = 0;
let unchangedStubs = 0;
let responseCount = 0;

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

    for (const entry of cassetteManifest.entries) {
      const stubFile = entry.request.stub;
      const stubBytes = await readFile(path.join(directory, stubFile));
      assert(seal.files[stubFile] === sha256(stubBytes), `${id}/${stubFile}: stub 未纳入 seal 或哈希不符`);
      const stub = JSON.parse(text(stubBytes));
      assert(stub.v === 2 && Array.isArray(stub.parts), `${id}/${stubFile}: stub 不是 v2`);

      const beforeBytes = previousWorld.renderParts(stub.parts);
      assert(sha256(beforeBytes) === stub.rawSha256, `${id}/${stubFile}: 旧 world 渲染与录制 rawSha256 不符`);
      assert(stub.rawBytes === undefined || stub.rawBytes === beforeBytes.length,
        `${id}/${stubFile}: 录制 rawBytes 与旧 world 渲染不符`);
      const beforeExpanded = expandTypedTemplateRules(entry.requestRules ?? [], beforeBytes);
      const beforeCanonical = canonicalRecordedBody(beforeBytes, beforeExpanded.rules, beforeExpanded.bindings);
      assert(sha256(beforeCanonical) === stub.canonicalSha256, `${id}/${stubFile}: 旧 world 渲染与录制 canonicalSha256 不符`);

      const nextParts = stub.parts.map(rewritePart);
      const afterBytes = newWorld.renderParts(nextParts);
      const afterExpanded = expandTypedTemplateRules(entry.requestRules ?? [], afterBytes);
      const afterCanonical = canonicalRecordedBody(afterBytes, afterExpanded.rules, afterExpanded.bindings);
      const affected = !afterBytes.equals(beforeBytes);

      if (affected) {
        const beforeText = text(beforeBytes);
        const afterText = text(afterBytes);
        let expectedText = beforeText;
        for (const { old, new: next } of [...TEXT_REPLACEMENTS, ...TOOL_REPLACEMENTS]) {
          const count = countOf(expectedText, old);
          if (count === 0) continue;
          assert(count === 1, `${id}/${stubFile}: ${old.slice(0, 24)}… 出现 ${count} 次`);
          expectedText = expectedText.replace(old, next);
        }
        const escaped = (value) => JSON.stringify(value).slice(1, -1);
        for (const [oldValue, newValue] of [[oldSkills, newSkills], [escaped(oldSkills), escaped(newSkills)]]) {
          const count = countOf(expectedText, oldValue);
          if (count === 0) continue;
          assert(count === 1, `${id}/${stubFile}: 内嵌旧 skills 正文出现 ${count} 次`);
          expectedText = expectedText.replace(oldValue, newValue);
        }
        assert(expectedText !== beforeText, `${id}/${stubFile}: 引用了变更 leaf 但渲染字节未变化`);
        assert(afterText === expectedText, `${id}/${stubFile}: 新 world 渲染与逐处替换不一致`);
        updatedStubs += 1;
      } else {
        assert(nextParts.every((part, index) => part === stub.parts[index]), `${id}/${stubFile}: 未变 stub 却改写了 part`);
        assert(afterCanonical === beforeCanonical, `${id}/${stubFile}: 未变 stub 的 canonical 不同`);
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
      if (!affected) assert(nextStubBytes.equals(stubBytes), `${id}/${stubFile}: 未变 stub 重新序列化产生差异`);
      await writeFile(path.join(output, stubFile), nextStubBytes, { mode: 0o600 });
      sealedFiles[stubFile] = sha256(nextStubBytes);
      requestMeta[stubFile] = {
        requestCoreSha256: requestCoreSha256(nextStub),
        worldRefs: collectWorldRefs(nextStub.parts, newWorld),
      };
      expectedCanonical.set(`${id}/${stubFile}`, afterCanonical);

      const responseBytes = await readFile(path.join(directory, entry.response.file));
      assert(responseBytes.length === entry.response.size && sha256(responseBytes) === entry.response.sha256,
        `${id}/${entry.response.file}: 响应字节与 manifest 不符`);
      await writeFile(path.join(output, entry.response.file), responseBytes, { mode: 0o600 });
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

  // 4) 先封存并校验 staging，再原子替换；失败时 fixture 不会被部分改写。
  const sealedWorld = await newWorld.seal(stagedWorldDir);
  const stagedWorld = await loadWorld(stagedWorldDir);
  assert(stagedWorld.leaves.length === leafBytes.size + addedLeaves.size - removedLeaves.size,
    `world leaf 数量应为 ${leafBytes.size + addedLeaves.size - removedLeaves.size}，实际 ${stagedWorld.leaves.length}`);
  for (const leafId of stagedWorld.leaves) {
    const content = text(stagedWorld.leafBytes(leafId));
    assert(!content.includes(oldSkills), `staging ${leafId}: 仍含旧 skills 正文`);
    for (const { name, old, new: next } of [...TEXT_REPLACEMENTS, ...TOOL_REPLACEMENTS]) {
      assert(!content.includes(old), `staging ${leafId}: 仍含旧文本 ${name}`);
      assert(countOf(content, next) <= 1, `staging ${leafId}: 新文本 ${name} 出现多次`);
    }
  }
  for (const [id, output] of stagedById) {
    const staged = await loadCassette(output, { worldDir: stagedWorldDir });
    assert(staged.report.legacy.length === 0, `${id}: staging 出现 legacy body`);
    assert(staged.report.worldDrift.length === 0, `${id}: staging 出现 world drift`);
    for (const entry of staged.entries.values()) {
      assert(entry.request.canonicalBody === expectedCanonical.get(`${id}/${entry.request.stub}`),
        `${id}/${entry.request.stub}: staging canonical body 与重算值不一致`);
    }
  }

  if (!values.apply) {
    console.log(JSON.stringify({
      command: 'reanchor-proactive-skills',
      mode: 'dry-run',
      world: {
        generation: sealedWorld.generation,
        leaves: stagedWorld.leaves.length,
        changedLeaves: changedLeafIds.size,
        skillsReplaced,
        removedLeaves: [...removedLeaves],
        addedLeaves: [...addedLeaves.keys()],
      },
      cassettes: cassetteIds.length,
      stubs: stubCount,
      updatedStubs,
      unchangedStubs,
      responsesUnchanged: responseCount,
    }, null, 2));
  } else {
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
      command: 'reanchor-proactive-skills',
      mode: 'apply',
      world: {
        generation: sealedWorld.generation,
        leaves: stagedWorld.leaves.length,
        changedLeaves: changedLeafIds.size,
        skillsReplaced,
        removedLeaves: [...removedLeaves],
        addedLeaves: [...addedLeaves.keys()],
      },
      cassettes: cassetteIds.length,
      stubs: stubCount,
      updatedStubs,
      unchangedStubs,
      responsesUnchanged: responseCount,
    }, null, 2));
  }
} finally {
  if (!process.env.PERI_KEEP_REANCHOR) await rm(stagingBase, { recursive: true, force: true });
}
