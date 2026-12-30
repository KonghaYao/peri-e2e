#!/usr/bin/env node
/**
 * 一次性迁移：把 Peri #870 的 DiscoverMCP 工具描述与 MCP 自助更新提示同步进 replay world 快照。
 *
 * DiscoverMCP 描述位于冻结的 block1 tail 与内容寻址 system leaf；MCP 首轮 connection_summary
 * 的提示段落位于各请求 stub 的原始 body 片段。脚本按录制字节做唯一替换，重命名内容寻址
 * leaf、重建 world seal，并按新 world 重渲染全部请求 stub 与 cassette seal；响应字节原样复制。
 *
 * 这是受控迁移，不是日常同步入口。默认 dry-run，只有 --apply 才写盘。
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
const { isSyncedWorldLeaf } = await load('llm-replay/world-mapping.mjs');

const { values } = parseArgs({
  options: {
    apply: { type: 'boolean', default: false },
  },
});

const OLD_DISCOVER_LINES = [
  '- DiscoverMCP: 只读查询 MCP 域（JSON-RPC 风格，method ∈ search/list/detail）：search 搜索 MCP server/tool/resource/skill/agent，max_results 默认 5、最多 20；list 列出指定服务器四域清单（tools/resources/skills/agents）；detail 查看服务器连接状态/协议版本/capabilities/OAuth。会话目录的 search/list 工具条目包含 execution_name、original_name、server、direct 和保留完整 JSON Schema 的 tool；隐藏工具不会出现。direct 工具按 execution_name 直接调用，deferred 工具经ExecuteExtraTool 调用。未装配目录时返回原始诊断快照，不保证名称可执行。本工具不执行调用；资源读取走 mcp_read_resource，技能加载走 SkillTool。',
  '- DiscoverMCP: 只读查询 MCP 域（JSON-RPC 风格，method ∈ search/list/detail）：search 搜索 MCP server/tool/resource/skill/agent，max_results 默认 5、最多 20；list 列出指定服务器四域清单（tools/resources/skills/agents）；detail 查看服务器连接状态/协议版本/capabilities/OAuth。会话目录的 search/list 工具条目包含 execution_name、original_name、server、direct 和保留完整 JSON Schema 的 tool；隐藏工具不会出现。direct 工具按 execution_name 直接调用，deferred 工具经ToolInvoke 调用。未装配目录时返回原始诊断快照，不保证名称可执行。本工具不执行调用；资源读取走 mcp_read_resource，技能加载走 SkillTool。',
];
const NEW_DISCOVER_LINE = '- DiscoverMCP: MCP 域发现与刷新工具（JSON-RPC 风格，method ∈ search/list/detail/update）：search/list/detail 只读：search 搜索 MCP server/tool/resource/skill/agent，max_results 默认 5、最多 20；list 列出指定服务器四域清单（tools/resources/skills/agents）；detail 查看服务器连接状态/协议版本/capabilities/OAuth。update 只刷新当前会话配置支持的 server（params.server，按最新磁盘配置重启或启动；仅影响当前会话，失败保持失败态、修正后可重试；子会话不可用）。会话目录的 search/list 工具条目包含 execution_name、original_name、server、direct 和保留完整 JSON Schema 的 tool；隐藏工具不会出现。direct 工具按 execution_name 直接调用，deferred 工具经ToolSearch 发现后用 ToolInvoke 调用；本工具自身为 deferred 工具。未装配目录时返回原始诊断快照，不保证名称可执行。search/list/detail 不执行调用；资源读取走 mcp_read_resource，技能加载走 SkillTool。';
const MCP_SELF_UPDATE_INSERT = '\n\nMCP 自助更新：可修改工作区 `.mcp.json` 或全局 `~/.peri/.mcp.json`（工作区覆盖全局），再用 ToolSearch 找到 deferred 工具 DiscoverMCP，调用 {&quot;method&quot;:&quot;update&quot;,&quot;params&quot;:{&quot;server&quot;:&quot;&lt;name&gt;&quot;}} 刷新当前会话的该实例；未运行会直接启动，仅影响当前会话，失败保持失败态，修正后可重试。';
const OLD_HINT_FRAGMENT = '名称格式为 mcp__&lt;server&gt;__&lt;tool&gt;。</system-reminder>';
// stub part 保存的是原始 body 片段，换行按 JSON 字符串规则编码为字面反斜杠 + n。
const NEW_BODY_INSERT = JSON.stringify(MCP_SELF_UPDATE_INSERT).slice(1, -1);
const NEW_HINT_FRAGMENT = `名称格式为 mcp__&lt;server&gt;__&lt;tool&gt;。${NEW_BODY_INSERT}</system-reminder>`;

const EXPECTED_LEAVES_REPLACED = 241;
const EXPECTED_HINT_STUBS = 260;
const EXPECTED_CONTENT_ADDRESSED_RENAMES = 2;
const EXPECTED_UPDATED_STUBS = 261;
const PERI_REV = '9fb7269b73758e53099169c2461da484ee2b7b51';

const assert = (condition, message) => { if (!condition) throw new Error(message); };
const text = (bytes) => bytes.toString('utf8');
const sortedObject = (entries) => Object.fromEntries(entries.sort(([left], [right]) => left.localeCompare(right)));
const countOf = (haystack, needle) => haystack.split(needle).length - 1;
const isJsonLeaf = (id) => id.startsWith('tools.');
const isContentAddressedLeaf = (id) => ['sys.sha256.', 'tools.sha256.'].some((prefix) => id.startsWith(prefix))
  && !isSyncedWorldLeaf(id);
const contentAddressedNewId = (oldId, bytes) => {
  const [family] = oldId.split('.');
  return `${family}.sha256.${sha256(bytes)}`;
};

assert(Buffer.byteLength(NEW_DISCOVER_LINE) === 1049, `新 DiscoverMCP 行长度异常: ${Buffer.byteLength(NEW_DISCOVER_LINE)}`);
assert(Buffer.byteLength(MCP_SELF_UPDATE_INSERT) === 407, `新 MCP hint 段落长度异常: ${Buffer.byteLength(MCP_SELF_UPDATE_INSERT)}`);

// 1) 校验当前 world manifest/seal，并加载旧 world 用于验证录制 stub。
const manifestBytes = await readFile(path.join(worldDir, 'manifest.json'));
const manifest = JSON.parse(text(manifestBytes));
const previousSeal = JSON.parse(await readFile(path.join(worldDir, 'seal.json'), 'utf8'));
assert(manifest.formatVersion === 2 && manifest.kind === 'world', 'world manifest 不是 v2');
assert(previousSeal.manifestSha256 === sha256(manifestBytes), 'world manifest 与 seal 不一致');
assert(previousSeal.formatVersion === 2, 'world seal 不是 v2');
const previousWorld = await loadWorld(worldDir);
assert(previousWorld.leaves.length === Object.keys(manifest.leaves).length, 'leaf 数量异常');

const build = (leafBytes, recipes, generation) => {
  const builder = createWorldBuilder({ generation });
  for (const [id, bytes] of leafBytes) builder.addLeaf(id, bytes);
  for (const [id, parts] of Object.entries(recipes)) builder.addRecipe(id, parts);
  return builder;
};

const newLeafBytes = new Map();
const oldShaToNew = new Map();
const oldLineCounts = new Map(OLD_DISCOVER_LINES.map((line) => [line, 0]));
let replacedLeaves = 0;
let replacedDiscoverLines = 0;
let renamedContentAddressed = 0;

for (const id of previousWorld.leaves) {
  const bytes = previousWorld.leafBytes(id);
  const source = text(bytes);
  let nextSource = source;
  if (isJsonLeaf(id)) {
    // tools leaf 为 JSON；先无损失往返再递归替换字符串，避免破坏序列化格式。
    const parsed = JSON.parse(source);
    const roundTrip = JSON.stringify(parsed) + (source.endsWith('\n') ? '\n' : '');
    assert(roundTrip === source, `${id}: JSON 无法无损往返`);
    const replaceValue = (value, label) => {
      if (typeof value === 'string') {
        let out = value;
        for (const old of OLD_DISCOVER_LINES) {
          const count = countOf(out, old);
          if (count === 0) continue;
          assert(count === 1, `${label}: 旧 DiscoverMCP 行出现 ${count} 次`);
          oldLineCounts.set(old, oldLineCounts.get(old) + count);
          replacedDiscoverLines += count;
          out = out.replace(old, NEW_DISCOVER_LINE);
        }
        return out;
      }
      if (Array.isArray(value)) return value.map((item, index) => replaceValue(item, `${label}[${index}]`));
      if (value && typeof value === 'object') {
        const out = {};
        for (const [key, item] of Object.entries(value)) out[key] = replaceValue(item, `${label}.${key}`);
        return out;
      }
      return value;
    };
    nextSource = JSON.stringify(replaceValue(parsed, id)) + (source.endsWith('\n') ? '\n' : '');
  } else {
    let out = source;
    for (const old of OLD_DISCOVER_LINES) {
      const count = countOf(out, old);
      if (count === 0) continue;
      assert(count === 1, `${id}: 旧 DiscoverMCP 行出现 ${count} 次`);
      oldLineCounts.set(old, oldLineCounts.get(old) + count);
      replacedDiscoverLines += count;
      out = out.replace(old, NEW_DISCOVER_LINE);
    }
    nextSource = out;
  }
  const nextBytes = Buffer.from(nextSource, 'utf8');
  if (nextBytes.equals(bytes)) {
    newLeafBytes.set(id, bytes);
    continue;
  }
  assert(!isSyncedWorldLeaf(id), `${id}: 源映射 leaf 不应由本脚本改写`);
  replacedLeaves += 1;
  if (isContentAddressedLeaf(id)) {
    const newId = contentAddressedNewId(id, nextBytes);
    assert(newId !== id, `${id}: 内容寻址 leaf 内容变化但 id 未变化`);
    assert(!oldShaToNew.has(id), `${id}: 重复处理内容寻址 leaf`);
    assert(!newLeafBytes.has(newId) && !previousWorld.hasLeaf(newId), `${newId}: 新内容寻址 leaf 已存在`);
    oldShaToNew.set(id, newId);
    renamedContentAddressed += 1;
    newLeafBytes.set(newId, nextBytes);
  } else {
    newLeafBytes.set(id, nextBytes);
  }
}

const variantHits = Object.fromEntries(OLD_DISCOVER_LINES.map((line) => [
  line.includes('ExecuteExtraTool') ? 'ExecuteExtraTool' : 'ToolInvoke',
  oldLineCounts.get(line),
]));
assert(replacedLeaves === EXPECTED_LEAVES_REPLACED,
  `应替换 ${EXPECTED_LEAVES_REPLACED} 个 leaf，实际 ${replacedLeaves}`);
assert(replacedDiscoverLines === EXPECTED_LEAVES_REPLACED,
  `应替换 ${EXPECTED_LEAVES_REPLACED} 条旧 DiscoverMCP 行，实际 ${replacedDiscoverLines}`);
assert(variantHits.ExecuteExtraTool > 0 && variantHits.ToolInvoke > 0,
  `两个旧 DiscoverMCP 变体都应命中: ${JSON.stringify(variantHits)}`);
assert(renamedContentAddressed === EXPECTED_CONTENT_ADDRESSED_RENAMES,
  `应重命名 ${EXPECTED_CONTENT_ADDRESSED_RENAMES} 个内容寻址 leaf，实际 ${renamedContentAddressed}`);

// recipes 可能直接引用旧内容寻址 leaf；同步改写并确认无残留引用。
const rewriteLeafRef = (part) => (part && typeof part === 'object' && typeof part.leaf === 'string'
  && oldShaToNew.has(part.leaf) ? { ...part, leaf: oldShaToNew.get(part.leaf) } : part);
let recipeRefRewrites = 0;
const nextRecipes = {};
for (const [recipeId, parts] of Object.entries(manifest.recipes)) {
  assert(Array.isArray(parts), `${recipeId}: recipe parts 不是数组`);
  nextRecipes[recipeId] = parts.map((part) => {
    const next = rewriteLeafRef(part);
    if (next !== part) recipeRefRewrites += 1;
    return next;
  });
}
for (const oldId of oldShaToNew.keys()) {
  assert(!JSON.stringify(nextRecipes).includes(oldId), `recipe 仍引用旧 sha leaf ${oldId}`);
}

const newWorld = build(newLeafBytes, nextRecipes, manifest.generation);

// 2) 逐个 cassette 校验旧 stub 并重渲染。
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

const stagingBase = await mkdtemp(path.join(fixtures, '.reanchor-mcp-update-world-'));
const stagedWorldDir = path.join(stagingBase, 'world');
const stagedById = new Map();
const expectedCanonical = new Map();
const expectedHintStubs = new Map();
let stubCount = 0;
let hintStubs = 0;
let hintReplacements = 0;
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
      assert(sha256(beforeCanonical) === stub.canonicalSha256,
        `${id}/${stubFile}: 旧 world 渲染与录制 canonicalSha256 不符`);
      for (const part of stub.parts) {
        if (typeof part !== 'string') continue;
        for (const old of OLD_DISCOVER_LINES) {
          assert(!part.includes(old), `${id}/${stubFile}: stub 内联含旧 DiscoverMCP 行，需显式处理`);
        }
      }

      let stubHintHits = 0;
      const nextParts = stub.parts.map((part) => {
        if (typeof part === 'string') {
          const count = countOf(part, OLD_HINT_FRAGMENT);
          if (count === 0) return part;
          assert(count === 1, `${id}/${stubFile}: 旧 MCP hint 片段出现 ${count} 次`);
          stubHintHits += count;
          hintReplacements += count;
          return part.replace(OLD_HINT_FRAGMENT, NEW_HINT_FRAGMENT);
        }
        if (part && typeof part === 'object') {
          assert(!JSON.stringify(part).includes(OLD_HINT_FRAGMENT),
            `${id}/${stubFile}: 对象 part 内出现旧 MCP hint 片段，需显式处理`);
        }
        return rewriteLeafRef(part);
      });
      if (stubHintHits > 0) {
        hintStubs += 1;
        expectedHintStubs.set(`${id}/${stubFile}`, true);
      }

      const afterBytes = newWorld.renderParts(nextParts);
      const afterExpanded = expandTypedTemplateRules(entry.requestRules ?? [], afterBytes);
      const afterCanonical = canonicalRecordedBody(afterBytes, afterExpanded.rules, afterExpanded.bindings);
      const affected = !afterBytes.equals(beforeBytes);

      if (affected) {
        updatedStubs += 1;
      } else {
        assert(stubHintHits === 0, `${id}/${stubFile}: 命中 hint 却未改变渲染字节`);
        assert(nextParts.every((part, index) => part === stub.parts[index]),
          `${id}/${stubFile}: 未变 stub 却改写了 part`);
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

  assert(stubCount === 305, `stub 总数应为 305，实际 ${stubCount}`);
  assert(hintStubs === EXPECTED_HINT_STUBS, `应命中 ${EXPECTED_HINT_STUBS} 个 stub 的旧 MCP hint，实际 ${hintStubs}`);
  assert(hintReplacements === EXPECTED_HINT_STUBS, `旧 MCP hint 替换次数应为 ${EXPECTED_HINT_STUBS}，实际 ${hintReplacements}`);
  assert(updatedStubs === EXPECTED_UPDATED_STUBS, `渲染字节变化的 stub 应为 ${EXPECTED_UPDATED_STUBS}，实际 ${updatedStubs}`);
  assert(updatedStubs + unchangedStubs === stubCount, 'stub 更新计数不守恒');

  // 3) staging 全量校验后再原子替换。
  await newWorld.seal(stagedWorldDir);
  const stagedWorld = await loadWorld(stagedWorldDir);
  assert(stagedWorld.leaves.length === newLeafBytes.size,
    `world leaf 数量应为 ${newLeafBytes.size}，实际 ${stagedWorld.leaves.length}`);

  let stagedLeavesWithNewLine = 0;
  for (const leafId of stagedWorld.leaves) {
    const content = text(stagedWorld.leafBytes(leafId));
    for (const old of OLD_DISCOVER_LINES) {
      assert(!content.includes(old), `staging ${leafId}: 仍含旧 DiscoverMCP 行`);
    }
    assert(!content.includes(OLD_HINT_FRAGMENT), `staging ${leafId}: 仍含旧 MCP hint 片段`);
    if (content.includes(NEW_DISCOVER_LINE)) stagedLeavesWithNewLine += 1;
    assert(!oldShaToNew.has(leafId), `staging world 仍保留旧内容寻址 leaf ${leafId}`);
    for (const oldId of oldShaToNew.keys()) {
      assert(!content.includes(oldId), `staging ${leafId}: 仍引用旧内容寻址 id ${oldId}`);
    }
  }
  assert(stagedLeavesWithNewLine === EXPECTED_LEAVES_REPLACED,
    `staging world 含新 DiscoverMCP 行的 leaf 应为 ${EXPECTED_LEAVES_REPLACED}，实际 ${stagedLeavesWithNewLine}`);

  for (const [id, output] of stagedById) {
    const staged = await loadCassette(output, { worldDir: stagedWorldDir });
    assert(staged.report.legacy.length === 0, `${id}: staging 出现 legacy body`);
    assert(staged.report.worldDrift.length === 0, `${id}: staging 出现 world drift`);
    for (const entry of staged.entries.values()) {
      const key = `${id}/${entry.request.stub}`;
      assert(entry.request.canonicalBody === expectedCanonical.get(key),
        `${key}: staging canonical body 与重算值不一致`);
      const bodyText = text(entry.request.expectedBody);
      for (const old of OLD_DISCOVER_LINES) {
        assert(!bodyText.includes(old), `${key}: staging expected body 仍含旧 DiscoverMCP 行`);
      }
      assert(!bodyText.includes(OLD_HINT_FRAGMENT), `${key}: staging expected body 仍含旧 MCP hint 片段`);
      if (expectedHintStubs.get(key)) {
        assert(bodyText.includes(NEW_HINT_FRAGMENT), `${key}: staging expected body 缺少新 MCP hint 片段`);
      }
    }
  }

  // 4) 计算测试摘要与 Peri pin；全部只读校验通过后再写盘。
  const tailHashOf = (world) => sha256(Buffer.concat([
    world.leafBytes('sys.block1.main.t171.head'),
    world.leafBytes('sys.block1.main.t171.prompt'),
    world.leafBytes('sys.block1.main.t171.suffix'),
  ]));
  const matchingPath = path.join(e2eRoot, 'llm-replay/prompt-source-matching.test.mjs');
  const matching = await readFile(matchingPath, 'utf8');
  const oldHashMatch = /const OLD_TAIL_SHA256 = '([0-9a-f]+)';/u.exec(matching);
  assert(oldHashMatch, '未找到 OLD_TAIL_SHA256');
  const oldBaselineTailHash = tailHashOf(previousWorld);
  assert(oldHashMatch[1] === oldBaselineTailHash,
    `OLD_TAIL_SHA256 与 baseline 不一致: ${oldHashMatch[1]} vs ${oldBaselineTailHash}`);
  const newTailHash = tailHashOf(stagedWorld);
  let nextMatching = matching.replace(
    /const OLD_TAIL_SHA256 = '[0-9a-f]+';/u,
    `const OLD_TAIL_SHA256 = '${newTailHash}';`,
  );
  if (!nextMatching.includes('Peri #870')) {
    const anchor = '// Peri #860 清理内置提示词与工具描述后，suffix 同步重锚。\n';
    assert(nextMatching.includes(anchor), '未找到 Peri #860 注释锚点');
    nextMatching = nextMatching.replace(
      anchor,
      `${anchor}// Peri #870 调整 DiscoverMCP 工具描述与 MCP 自助更新提示后，suffix 同步重锚。\n`,
    );
  }
  const revPath = path.join(e2eRoot, '.github/peri-rev');
  const originalRev = await readFile(revPath, 'utf8');
  const nextRev = `${PERI_REV}\n`;

  const summary = {
    command: 'reanchor-mcp-update-world',
    mode: values.apply ? 'apply' : 'dry-run',
    total: {
      leaves: previousWorld.leaves.length,
      cassettes: cassetteIds.length,
      stubs: stubCount,
      responses: responseCount,
    },
    world: {
      generation: stagedWorld.generation,
      leaves: stagedWorld.leaves.length,
      replacedLeaves,
      replacedDiscoverLines,
      discoverLineVariantHits: variantHits,
      renamedContentAddressed,
      renamedContentAddressedIds: Object.fromEntries(oldShaToNew),
      recipeRefRewrites,
    },
    cassettes: cassetteIds.length,
    stubs: stubCount,
    hintStubs,
    hintReplacements,
    updatedStubs,
    unchangedStubs,
    responsesUnchanged: responseCount,
    tailSha256: { old: oldBaselineTailHash, new: newTailHash },
    periRev: PERI_REV,
  };

  if (!values.apply) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    const backups = [];
    let wroteTestRev = false;
    try {
      await writeFile(matchingPath, nextMatching, 'utf8');
      await writeFile(revPath, nextRev, 'utf8');
      wroteTestRev = true;

      for (const [id, output] of stagedById) {
        const target = path.join(fixtures, id, 'cassette');
        const backup = path.join(stagingBase, 'backup', id, 'cassette');
        await mkdir(path.dirname(backup), { recursive: true });
        await rename(target, backup);
        await rename(output, target);
        backups.push({ target, backup });
      }

      const swap = await replaceWorldDirectory(worldDir, stagedWorldDir, {
        validate: async (dir) => {
          const finalWorld = await loadWorld(dir);
          assert(finalWorld.leaves.length === newLeafBytes.size, '最终 world leaf 数量异常');
          for (const id of cassetteIds) {
            const loaded = await loadCassette(path.join(fixtures, id, 'cassette'), { worldDir: dir });
            assert(loaded.report.legacy.length === 0 && loaded.report.worldDrift.length === 0,
              `${id}: 最终 cassette 出现 legacy/world drift`);
            for (const entry of loaded.entries.values()) {
              assert(entry.request.canonicalBody === expectedCanonical.get(`${id}/${entry.request.stub}`),
                `${id}/${entry.request.stub}: 最终 canonical body 不一致`);
            }
          }
        },
      });
      if (!swap.removed) console.error(`world 已替换，但旧目录清理失败：${swap.previous}`);
    } catch (error) {
      if (wroteTestRev) {
        await writeFile(matchingPath, matching, 'utf8').catch(() => {});
        await writeFile(revPath, originalRev, 'utf8').catch(() => {});
      }
      for (const { target, backup } of backups.reverse()) {
        await rm(target, { recursive: true, force: true });
        await rename(backup, target).catch(() => {});
      }
      throw error;
    }
    console.log(JSON.stringify(summary, null, 2));
  }
} finally {
  if (!process.env.PERI_KEEP_REANCHOR) await rm(stagingBase, { recursive: true, force: true });
}
