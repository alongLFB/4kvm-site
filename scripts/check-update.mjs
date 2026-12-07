import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import fs from "node:fs";
import {
  resolveSources,
  getSourceByKey,
  buildApiUrl,
  parseM3u8Episodes,
  shouldExcludeItem,
  normalizeCategory,
  normalizeTitle,
} from "./sources.config.mjs";
import {
  initDatabase,
  createIngestStatements,
  prepareNormalizedVod,
  applyVodUpsertSync,
  writeUpdateLog,
  cleanText,
  cleanYear,
} from "./ingest-ikun-full.mjs";

// 自动加载 .env
try {
  process.loadEnvFile();
} catch {}

const dbPath = path.join(process.cwd(), "data", "4kvm.db");

function getArgValue(args, names) {
  for (const name of names) {
    const idx = args.indexOf(name);
    if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("--")) {
      return args[idx + 1];
    }
  }
  return null;
}

async function fetchJsonSafe(url, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    return JSON.parse(text);
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

async function searchSourceByName(source, keyword) {
  try {
    const url = buildApiUrl(source.apiBase, { ac: "detail", wd: keyword });
    const data = await fetchJsonSafe(url, 10000);
    const list = Array.isArray(data.list) ? data.list : [];
    const results = [];
    for (const item of list) {
      if (shouldExcludeItem(item, source.key)) continue;
      const episodes = parseM3u8Episodes(item.vod_play_url, item.vod_play_from, source.preferredFrom);
      if (episodes.length === 0) continue;
      results.push({ source, item, episodes });
    }
    return { source, results, error: null };
  } catch (err) {
    return { source, results: [], error: err.message };
  }
}

async function fetchSourceById(source, rawId) {
  try {
    const url = buildApiUrl(source.apiBase, { ac: "detail", ids: rawId });
    const data = await fetchJsonSafe(url, 10000);
    const list = Array.isArray(data.list) ? data.list : [];
    if (list.length === 0) return { source, results: [], error: null };
    const item = list[0];
    const episodes = parseM3u8Episodes(item.vod_play_url, item.vod_play_from, source.preferredFrom);
    if (episodes.length === 0) return { source, results: [], error: null };
    return { source, results: [{ source, item, episodes }], error: null };
  } catch (err) {
    return { source, results: [], error: err.message };
  }
}

function printHelp() {
  console.log(`
👉 多源影视查询与一键聚合补录工具 (check-update.mjs)

用法:
  node scripts/check-update.mjs <片名 或 ID> [选项]

选项:
  --sync              将查询到的多源线路聚合同步入库
  --force             强制刷新并覆盖当前匹配到的上游线路
  --source <val>      指定上游源: all (默认，查询全部11个源) | core (4大主力源) | ikun | lzi,ffzy
  --year <YYYY>       按年份精准筛选（同名不同年代剧集必用，如 --year 2026）
  --area <地区>       按地区精准筛选（如 --area 台湾 / --area 韩国）
  --exact             仅保留与关键词完全同名的影片（过滤衍生/相似片名）

📌 示例:
  node scripts/check-update.mjs 我们的蓝调
  node scripts/check-update.mjs 我们的蓝调 --year 2026 --area 台湾 --sync
  node scripts/check-update.mjs 斗破苍穹年番 --source core --sync
  node scripts/check-update.mjs 15952 --sync            # 按 iKun Raw ID 查询并同步
  node scripts/check-update.mjs lzi_88921 --sync        # 按 provider_rawId 精准同步
`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    printHelp();
    process.exit(0);
  }

  const isForce = args.includes("--force");
  const shouldSync = args.includes("--sync") || isForce;
  const exactOnly = args.includes("--exact");
  const sourceSelector = getArgValue(args, ["--source", "--sources"]);
  const yearFilter = getArgValue(args, ["--year"]);
  const areaFilter = getArgValue(args, ["--area"]);

  // 提取位置参数（跳过选项及其值）
  const valueFlags = new Set(["--source", "--sources", "--year", "--area"]);
  let queryArg = null;
  for (let i = 0; i < args.length; i++) {
    if (valueFlags.has(args[i])) {
      i++;
      continue;
    }
    if (!args[i].startsWith("--")) {
      queryArg = args[i];
      break;
    }
  }

  if (!queryArg) {
    printHelp();
    process.exit(0);
  }

  if (!fs.existsSync(dbPath)) {
    console.error(`❌ 本地数据库文件不存在: ${dbPath}`);
    process.exit(1);
  }

  const db = new DatabaseSync(dbPath);
  initDatabase(db, false);

  const providerIdMatch = queryArg.match(/^([a-z0-9]+)_(\d+)$/i);
  const isNumeric = /^\d+$/.test(queryArg);

  console.log(`\n==================================================================`);
  console.log(`🔍 多源影视查询引擎: [${queryArg}]`);
  if (yearFilter || areaFilter || exactOnly) {
    console.log(
      `🎯 筛选条件: ${[
        yearFilter ? `年份=${yearFilter}` : null,
        areaFilter ? `地区=${areaFilter}` : null,
        exactOnly ? `精确片名` : null,
      ]
        .filter(Boolean)
        .join(" | ")}`
    );
  }
  console.log(`==================================================================\n`);

  // 1. 查询本地数据库现状
  let localRows = [];
  if (providerIdMatch) {
    const prov = providerIdMatch[1].toLowerCase();
    const rid = Number(providerIdMatch[2]);
    const r =
      db.prepare("SELECT * FROM vods WHERE id = ?").get(`${prov}_${rid}`) ||
      db
        .prepare("SELECT v.* FROM vod_source_refs r JOIN vods v ON v.id = r.vod_id WHERE r.provider = ? AND r.raw_id = ?")
        .get(prov, rid);
    if (r) localRows = [r];
  } else if (isNumeric) {
    const rid = Number(queryArg);
    const r =
      db.prepare("SELECT * FROM vods WHERE id = ? OR raw_id = ? LIMIT 1").get(`ikun_${rid}`, rid);
    if (r) localRows = [r];
  } else {
    localRows = db
      .prepare("SELECT * FROM vods WHERE name = ? OR name LIKE ? ORDER BY CASE WHEN name = ? THEN 0 ELSE 1 END, updated_at DESC LIMIT 8")
      .all(queryArg, `%${queryArg}%`, queryArg);
    if (yearFilter) localRows = localRows.filter((r) => String(r.year) === yearFilter);
    if (areaFilter) localRows = localRows.filter((r) => String(r.area || "").includes(areaFilter));
  }

  if (localRows.length > 0) {
    console.log(`📦【本地数据库命中 ${localRows.length} 条记录】`);
    for (const row of localRows) {
      let sources = [];
      try {
        sources = JSON.parse(row.sources || "[]");
      } catch {}
      const lineSummary = sources.map((s) => `${s.sourceName}(${(s.episodes || []).length}集)`).join(" | ");
      console.log(
        `   • [${row.id}] ${row.name} (${row.year} / ${row.area} / ${row.type_name}>${row.sub_type}) | ${row.remarks || "无"}`
      );
      console.log(`     已挂载 ${sources.length} 条线路: ${lineSummary || "无"}`);
    }
    console.log("");
  } else {
    console.log(`⚠️【本地数据库状态】: 暂未收录匹配影片\n`);
  }

  // 2. 并发查询所有目标上游
  let targetSources = [];
  let probeTasks = [];

  if (providerIdMatch) {
    const provKey = providerIdMatch[1].toLowerCase();
    const rawId = Number(providerIdMatch[2]);
    const src = getSourceByKey(provKey);
    if (!src) {
      console.error(`❌ 未知的源前缀: ${provKey}`);
      process.exit(1);
    }
    targetSources = [src];
    console.log(`📡 正在精准查询 [${src.shortName}] ID=${rawId}...`);
    probeTasks = [fetchSourceById(src, rawId)];
  } else if (isNumeric) {
    const rawId = Number(queryArg);
    const src = getSourceByKey(sourceSelector || "ikun");
    if (!src) {
      console.error(`❌ 未知的上游源: ${sourceSelector}`);
      process.exit(1);
    }
    targetSources = [src];
    console.log(`📡 正在查询 [${src.shortName}] Raw ID=${rawId}...`);
    probeTasks = [fetchSourceById(src, rawId)];
  } else {
    targetSources = resolveSources(sourceSelector || "all");
    console.log(
      `📡 正在并发检索 ${targetSources.length} 个上游资源站 (${targetSources.map((s) => s.shortName).join(" / ")})...`
    );
    probeTasks = targetSources.map((src) => searchSourceByName(src, queryArg));
  }

  const probeResults = await Promise.all(probeTasks);

  const failedSources = probeResults.filter((r) => r.error).map((r) => `${r.source.shortName}(${r.error})`);
  if (failedSources.length > 0) {
    console.log(`⚠️ 部分源请求超时/异常: ${failedSources.join(", ")}`);
  }

  // 3. 过滤并按「归一化片名 + 大类 + 年份」聚合结果
  const queryNorm = normalizeTitle(queryArg);
  const allHits = [];
  for (const r of probeResults) {
    for (const hit of r.results) {
      const name = cleanText(hit.item.vod_name);
      const year = cleanYear(hit.item.vod_year);
      const area = cleanText(hit.item.vod_area) || "未知";
      const cat = normalizeCategory(hit.item, hit.source.key);
      const normName = normalizeTitle(name) || name.toLowerCase();

      if (yearFilter && year !== yearFilter) continue;
      if (areaFilter && !area.includes(areaFilter)) continue;
      if (!isNumeric && !providerIdMatch) {
        const subNorm = normalizeTitle(cleanText(hit.item.vod_sub));
        if (exactOnly) {
          if (normName !== queryNorm) continue;
        } else if (queryNorm) {
          // 过滤掉部分上游（如最大资源/暴风）忽略 wd 或按单字过度模糊返回的不相关结果
          const matchedTitle =
            normName.includes(queryNorm) ||
            name.includes(queryArg) ||
            (subNorm && subNorm.includes(queryNorm));
          if (!matchedTitle) continue;
        }
      }

      allHits.push({
        source: hit.source,
        item: hit.item,
        episodes: hit.episodes,
        name,
        normName,
        year,
        area,
        parentType: cat.parent,
        subType: cat.sub,
        remarks: cleanText(hit.item.vod_remarks),
      });
    }
  }

  if (allHits.length === 0) {
    console.log(`\n❌ 在全部 ${targetSources.length} 个上游源中均未找到符合条件的有效 M3U8 片源。\n`);
    return;
  }

  // 按作品分组展示（方便区分同名不同年份/地区作品，如 2022韩剧 vs 2026台剧）
  const groupMap = new Map();
  for (const hit of allHits) {
    const groupKey = `${hit.normName}__${hit.parentType}__${hit.year}`;
    if (!groupMap.has(groupKey)) {
      groupMap.set(groupKey, {
        name: hit.name,
        normName: hit.normName,
        parentType: hit.parentType,
        subType: hit.subType,
        year: hit.year,
        area: hit.area,
        hits: [],
      });
    }
    const g = groupMap.get(groupKey);
    // 每个上游在同一分组里保留集数最多的那一条
    const prevIdx = g.hits.findIndex((h) => h.source.key === hit.source.key);
    if (prevIdx === -1) {
      g.hits.push(hit);
    } else if (hit.episodes.length > g.hits[prevIdx].episodes.length) {
      g.hits[prevIdx] = hit;
    }
  }

  const groups = [...groupMap.values()].sort((a, b) => {
    const aExact = a.normName === queryNorm ? 0 : 1;
    const bExact = b.normName === queryNorm ? 0 : 1;
    if (aExact !== bExact) return aExact - bExact;
    if (b.hits.length !== a.hits.length) return b.hits.length - a.hits.length;
    return Number(b.year || 0) - Number(a.year || 0);
  });

  console.log(`\n🌐【全网聚合检索结果】共发现 ${groups.length} 部匹配作品（来自 ${allHits.length} 条上游线路）：\n`);
  groups.forEach((g, idx) => {
    g.hits.sort((a, b) => a.source.priority - b.source.priority);
    console.log(
      `  [${idx + 1}] 《${g.name}》 (${g.year} / ${g.area} / ${g.parentType} > ${g.subType}) — 命中 ${g.hits.length} 条高清源:`
    );
    for (const h of g.hits) {
      const lastEp = h.episodes[h.episodes.length - 1]?.name || "无";
      console.log(
        `      • ${h.source.shortName.padEnd(6)} [${h.source.key}:${h.item.vod_id}] | ${h.remarks || "无"} | 共 ${h.episodes.length} 集 (最新: ${lastEp})`
      );
    }
  });
  console.log("");

  // 4. 同步聚合入库
  if (!shouldSync) {
    console.log(`💡 提示: 追加 --sync 可将上述多源线路一键聚合写入本地数据库：`);
    console.log(`   node scripts/check-update.mjs "${queryArg}" --sync`);
    if (groups.length > 1) {
      console.log(`   若只想同步其中某一部，可追加 --year <年份> --area <地区> 或 --exact 精准筛选。\n`);
    } else {
      console.log("");
    }
    return;
  }

  // 安全防呆：如果按片名搜到多部不同作品且既没指定 --exact 也没指定 --year，只自动同步完全同名作品（如果有）
  let groupsToSync = groups;
  if (!isNumeric && !providerIdMatch && groups.length > 1 && !yearFilter && !areaFilter && !exactOnly) {
    const exactGroups = groups.filter((g) => g.normName === queryNorm);
    if (exactGroups.length > 0) {
      console.log(`🎯 检测到多个相似片名，自动聚焦同步完全同名的 ${exactGroups.length} 部作品（如需全部同步请按年份分别执行）。\n`);
      groupsToSync = exactGroups;
    }
  }

  console.log(`⚡ 正在将 ${groupsToSync.length} 部作品的多源线路聚合入库...`);
  const stmts = createIngestStatements(db);
  const newlyAddedList = [];
  const newlyUpdatedList = [];
  let mergedLines = 0;
  let totalProcessed = 0;

  for (const g of groupsToSync) {
    const preparedList = [];
    for (const h of g.hits) {
      const vod = await prepareNormalizedVod(h.item, h.source, { enrichDouban: true });
      if (vod) preparedList.push({ vod, source: h.source });
    }

    db.exec("BEGIN TRANSACTION;");
    for (const { vod, source } of preparedList) {
      const res = applyVodUpsertSync(stmts, vod, source, { now: Date.now(), mergeOnly: false });
      totalProcessed++;
      if (res.action === "added") {
        newlyAddedList.push({
          rawId: `${source.key}:${vod.rawId}`,
          name: vod.name,
          parentType: vod.parentType,
          subType: vod.subType,
          area: vod.area,
          year: vod.year,
          remarks: vod.remarks || "已上线",
        });
      } else if (res.action === "updated") {
        newlyUpdatedList.push({
          rawId: `${source.key}:${vod.rawId}`,
          name: vod.name,
          parentType: vod.parentType,
          subType: vod.subType,
          oldRemarks: res.oldRemarks,
          newRemarks: res.newRemarks,
        });
      } else if (res.action === "merged") {
        mergedLines++;
      }
    }
    db.exec("COMMIT;");
  }

  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  const finalCount = db.prepare("SELECT COUNT(*) as count FROM vods").get().count;

  if (newlyAddedList.length > 0 || newlyUpdatedList.length > 0 || mergedLines > 0) {
    writeUpdateLog({
      syncType: `多源单剧聚合: ${queryArg}`,
      totalScanned: totalProcessed,
      newlyAddedList,
      newlyUpdatedList,
      mergedSourcesCount: mergedLines,
      finalCount,
    });
  }

  console.log(`\n🎉 多源聚合同步完成！`);
  console.log(`   - 新增入库影片: ${newlyAddedList.length} 部`);
  console.log(`   - 剧集追更升级: ${newlyUpdatedList.length} 部`);
  console.log(`   - 挂载备用线路: ${mergedLines} 条`);
  console.log(`   - 片库最新总量: ${finalCount} 部`);
  console.log(`   - 日志已更新至: scripts/UPDATE_LOG.md\n`);
}

main().catch((err) => {
  console.error("❌ 查询出错:", err);
  process.exit(1);
});
