import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  UPSTREAM_SOURCES,
  IKUN_CATEGORY_MAP,
  resolveSources,
  buildApiUrl,
  parseM3u8Episodes,
  shouldExcludeItem,
  normalizeCategory,
  normalizeTitle,
  mergePlaySources,
  getMaxEpisodeCount,
  extractEpisodeNumberFromRemarks,
} from "./sources.config.mjs";

// 自动加载 .env 文件（Node 22+ 原生支持，本地开发与生产环境均自动生效）
try {
  process.loadEnvFile();
} catch {}

const DELAY_MS = parseInt(process.env.INGEST_DELAY_MS || "350", 10);

const dbDir = path.join(process.cwd(), "data");
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

const dbPath = path.join(dbDir, "4kvm.db");

// 兼容旧版导出名称（供其他脚本按需引用）
export const CATEGORY_MAP = IKUN_CATEGORY_MAP;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function decodeHtmlEntities(str) {
  if (!str) return "";
  return String(str)
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, code) => {
      const num = parseInt(code, 10);
      return !isNaN(num) ? String.fromCharCode(num) : _;
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, code) => {
      const num = parseInt(code, 16);
      return !isNaN(num) ? String.fromCharCode(num) : _;
    })
    .replace(/&amp;/g, "&");
}

export function cleanText(str) {
  if (!str) return "";
  return decodeHtmlEntities(String(str).replace(/<[^>]+>/g, "")).trim();
}

export function isContentTruncated(content) {
  if (!content) return true;
  const trimmed = content.trim();
  if (trimmed.length < 30) return true;
  if (trimmed.length < 130) {
    if (
      trimmed.endsWith("...") ||
      trimmed.endsWith("…") ||
      trimmed.endsWith("..") ||
      trimmed.endsWith("等")
    ) {
      return true;
    }
  }
  if (trimmed.endsWith("...") || trimmed.endsWith("…")) {
    return true;
  }
  return false;
}

let doubanConsecutiveFailures = 0;

export async function fetchDoubanIntro(doubanId) {
  if (!doubanId || isNaN(Number(doubanId)) || Number(doubanId) <= 0) return null;
  if (doubanConsecutiveFailures >= 5) return null;
  const idStr = String(doubanId).trim();
  const urls = [
    `https://m.douban.com/rexxar/api/v2/movie/${idStr}`,
    `https://m.douban.com/rexxar/api/v2/tv/${idStr}`,
  ];
  const headers = {
    Referer: `https://m.douban.com/movie/subject/${idStr}`,
    "User-Agent":
      "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
  };

  let gotHttpResponse = false;
  for (const url of urls) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 3000);
      const res = await fetch(url, { headers, signal: controller.signal });
      clearTimeout(timeoutId);
      if (res.ok) {
        gotHttpResponse = true;
        doubanConsecutiveFailures = 0;
        const data = await res.json();
        const intro = data.intro || data.summary || "";
        if (intro && intro.trim().length > 10) {
          return cleanText(intro);
        }
      } else if (res.status === 404) {
        gotHttpResponse = true;
        doubanConsecutiveFailures = 0;
      }
    } catch {}
  }
  if (!gotHttpResponse) {
    doubanConsecutiveFailures++;
  }
  return null;
}

export function cleanYear(yearStr) {
  if (!yearStr) return String(new Date().getFullYear());
  const match = String(yearStr).match(/\d{4}/);
  return match ? match[0] : String(new Date().getFullYear());
}

function escapeMd(text) {
  return String(text || "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}

function formatLocalDateTime(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function writeUpdateLog({
  hours = null,
  syncType = null,
  totalScanned = 0,
  newlyAddedList = [],
  newlyUpdatedList = [],
  mergedSourcesCount = 0,
  finalCount = 0,
  sourceSummary = [],
}) {
  const scriptsDir = path.join(process.cwd(), "scripts");
  if (!fs.existsSync(scriptsDir)) {
    fs.mkdirSync(scriptsDir, { recursive: true });
  }
  const logPath = path.join(scriptsDir, "UPDATE_LOG.md");

  const nowStr = formatLocalDateTime();
  const subTitle = syncType || (hours ? `增量追更: 过去 ${hours} 小时` : "定向/单剧同步");
  const title = `## 📅 同步时间：${nowStr} (${subTitle})`;

  const statLines = [
    `- **本次入库统计**：新增入库 **${newlyAddedList.length}** 部，剧集追更 **${newlyUpdatedList.length}** 部${
      mergedSourcesCount > 0 ? `，多源线路补充/更新 **${mergedSourcesCount}** 次` : ""
    }，扫描处理 **${totalScanned}** 条`,
    `- **片库最新总量**：**${finalCount}** 部`,
  ];

  if (sourceSummary.length > 0) {
    const okSummary = sourceSummary
      .map((s) => `${s.shortName}${s.error ? "❌" : `(${s.scanned}条/+${s.added}新/+${s.merged}线)`}`)
      .join(" · ");
    statLines.push(`- **上游同步明细**：${okSummary}`);
  }

  const statSummary = statLines.join("\n");

  let addedSection = "";
  if (newlyAddedList.length > 0) {
    addedSection = [
      `### 🆕 新增入库影片 (${newlyAddedList.length} 部)`,
      "",
      "| 序号 | 影片名称 | 分类 | 年份/地区 | 最新状态 | 来源 / ID |",
      "| :---: | :--- | :--- | :--- | :--- | :--- |",
      ...newlyAddedList.slice(0, 300).map(
        (item, idx) =>
          `| ${idx + 1} | **${escapeMd(item.name)}** | ${escapeMd(item.parentType)} > ${escapeMd(
            item.subType
          )} | ${escapeMd(item.year)} / ${escapeMd(item.area)} | ${escapeMd(item.remarks)} | \`${
            item.provider ? `${item.provider}:${item.rawId}` : item.rawId
          }\` |`
      ),
    ].join("\n");
    if (newlyAddedList.length > 300) {
      addedSection += `\n\n*（仅展示前 300 条，本次共新增 ${newlyAddedList.length} 部）*`;
    }
  } else {
    addedSection = "### 🆕 新增入库影片\n\n*本次增量未发现新入库的影视作品。*";
  }

  let updatedSection = "";
  if (newlyUpdatedList.length > 0) {
    updatedSection = [
      `### 🔄 剧集连载追更 (${newlyUpdatedList.length} 部)`,
      "",
      "| 序号 | 影片名称 | 分类 | 更新前状态 | 最新状态 | 来源 / ID |",
      "| :---: | :--- | :--- | :--- | :--- | :--- |",
      ...newlyUpdatedList.slice(0, 300).map(
        (item, idx) =>
          `| ${idx + 1} | **${escapeMd(item.name)}** | ${escapeMd(item.parentType)} > ${escapeMd(
            item.subType
          )} | \`${escapeMd(item.oldRemarks)}\` | **${escapeMd(item.newRemarks)}** | \`${
            item.provider ? `${item.provider}:${item.rawId}` : item.rawId
          }\` |`
      ),
    ].join("\n");
    if (newlyUpdatedList.length > 300) {
      updatedSection += `\n\n*（仅展示前 300 条，本次共追更 ${newlyUpdatedList.length} 部）*`;
    }
  } else {
    updatedSection = "### 🔄 剧集连载追更\n\n*本次增量未发现剧集连载更新。*";
  }

  const newEntry = `${title}\n\n${statSummary}\n\n${addedSection}\n\n${updatedSection}\n\n---`;

  const HEADER = `# 4KVM 片库同步与追更日志 (Update Log)\n\n> 本日志由 \`scripts/ingest-ikun-full.mjs --incremental\`（或 \`--hours\`）自动生成与追加维护。\n> 详细记录每次同步入库的新增影视与剧集连载更新情况，**最新记录始终置于最顶部**。\n\n---`;

  let finalContent = "";
  if (!fs.existsSync(logPath)) {
    finalContent = `${HEADER}\n\n${newEntry}\n`;
  } else {
    const existing = fs.readFileSync(logPath, "utf-8");
    const dividerRegex = /\n---\r?\n/;
    const match = existing.match(dividerRegex);
    if (match && match.index !== undefined) {
      const splitPos = match.index + match[0].length;
      const headerPart = existing.slice(0, splitPos);
      const restPart = existing.slice(splitPos);
      finalContent = `${headerPart}\n${newEntry}\n\n${restPart.trimStart()}`;
    } else {
      finalContent = `${HEADER}\n\n${newEntry}\n\n${existing}`;
    }
  }

  fs.writeFileSync(logPath, finalContent, "utf-8");
}

/**
 * 初始化/自动迁移 SQLite 表结构，确保兼容多上游源聚合
 */
export function initDatabase(db, dropExisting = false) {
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA busy_timeout = 5000;");

  if (dropExisting) {
    console.log("🧹 Dropping old tables and recreating fresh schema...");
    db.exec(`
      DROP TABLE IF EXISTS vod_source_refs;
      DROP TABLE IF EXISTS vods_fts;
      DROP TABLE IF EXISTS vods;
    `);
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS vods (
      id TEXT PRIMARY KEY,
      raw_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      sub_name TEXT DEFAULT '',
      type_id INTEGER NOT NULL,
      type_name TEXT NOT NULL,
      sub_type TEXT DEFAULT '',
      pic TEXT DEFAULT '',
      banner TEXT DEFAULT '',
      lang TEXT DEFAULT '',
      area TEXT DEFAULT '',
      year TEXT DEFAULT '',
      remarks TEXT DEFAULT '',
      actor TEXT DEFAULT '',
      director TEXT DEFAULT '',
      rating REAL DEFAULT 0.0,
      hits INTEGER DEFAULT 0,
      tags TEXT DEFAULT '[]',
      content TEXT DEFAULT '',
      sources TEXT DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_vods_type_name ON vods(type_name);
    CREATE INDEX IF NOT EXISTS idx_vods_sub_type ON vods(sub_type);
    CREATE INDEX IF NOT EXISTS idx_vods_area ON vods(area);
    CREATE INDEX IF NOT EXISTS idx_vods_lang ON vods(lang);
    CREATE INDEX IF NOT EXISTS idx_vods_year ON vods(year);
    CREATE INDEX IF NOT EXISTS idx_vods_hits ON vods(hits DESC);
    CREATE INDEX IF NOT EXISTS idx_vods_updated_at ON vods(updated_at DESC);

    CREATE VIRTUAL TABLE IF NOT EXISTS vods_fts USING fts5(
      id UNINDEXED,
      name,
      actor,
      director,
      sub_type,
      tags,
      tokenize = 'trigram'
    );

    CREATE TABLE IF NOT EXISTS vod_source_refs (
      provider TEXT NOT NULL,
      raw_id INTEGER NOT NULL,
      vod_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (provider, raw_id)
    );

    CREATE INDEX IF NOT EXISTS idx_vod_source_refs_vod_id ON vod_source_refs(vod_id);
  `);

  // 无损迁移：为已有数据库补充 norm_name 与 douban_id 字段（用于毫秒级跨源同片聚合）
  const cols = new Set(db.prepare("PRAGMA table_info(vods)").all().map((c) => c.name));
  if (!cols.has("norm_name")) {
    db.exec("ALTER TABLE vods ADD COLUMN norm_name TEXT DEFAULT '';");
  }
  if (!cols.has("douban_id")) {
    db.exec("ALTER TABLE vods ADD COLUMN douban_id INTEGER DEFAULT 0;");
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_vods_norm_match ON vods(norm_name, type_name, year);
    CREATE INDEX IF NOT EXISTS idx_vods_douban_id ON vods(douban_id);
  `);

  // 一次性回填历史数据的 norm_name 与 vod_source_refs（仅首次升级时触发，耗时 < 1 秒）
  const missingNorm = db
    .prepare("SELECT COUNT(*) as cnt FROM vods WHERE norm_name IS NULL OR norm_name = ''")
    .get().cnt;

  if (missingNorm > 0) {
    console.log(`🔧 检测到 ${missingNorm} 条历史影片尚未建立跨源匹配索引，正在一次性回填...`);
    const rows = db
      .prepare("SELECT id, raw_id, name, updated_at FROM vods WHERE norm_name IS NULL OR norm_name = ''")
      .all();
    const stmtSetNorm = db.prepare("UPDATE vods SET norm_name = ? WHERE id = ?");
    const stmtBackfillRef = db.prepare(`
      INSERT OR IGNORE INTO vod_source_refs (provider, raw_id, vod_id, updated_at)
      VALUES (?, ?, ?, ?)
    `);

    db.exec("BEGIN TRANSACTION;");
    for (const r of rows) {
      const norm = normalizeTitle(r.name) || String(r.name || "").trim().toLowerCase();
      stmtSetNorm.run(norm, r.id);
      const prefixMatch = String(r.id).match(/^([a-z0-9]+)_(\d+)$/i);
      if (prefixMatch) {
        stmtBackfillRef.run(prefixMatch[1].toLowerCase(), Number(prefixMatch[2]), r.id, r.updated_at || Date.now());
      }
    }
    db.exec("COMMIT;");
    console.log(`✅ 历史索引回填完成！`);
  }

  console.log("✅ Schema initialized (Multi-Source Aggregation + FTS5 trigram ready)!");
}

/**
 * 预编译多源聚合入库所需的 SQLite 语句
 */
export function createIngestStatements(db) {
  return {
    findByRef: db.prepare(`
      SELECT v.* FROM vod_source_refs r
      JOIN vods v ON v.id = r.vod_id
      WHERE r.provider = ? AND r.raw_id = ?
      LIMIT 1
    `),
    findById: db.prepare("SELECT * FROM vods WHERE id = ? LIMIT 1"),
    findByDouban: db.prepare(
      "SELECT * FROM vods WHERE douban_id = ? AND type_name = ? LIMIT 1"
    ),
    findByNormMatch: db.prepare(
      "SELECT * FROM vods WHERE norm_name = ? AND type_name = ? AND year = ? LIMIT 10"
    ),
    insertVod: db.prepare(`
      INSERT INTO vods (
        id, raw_id, name, sub_name, type_id, type_name, sub_type, pic, banner,
        lang, area, year, remarks, actor, director, rating, hits, tags,
        content, sources, created_at, updated_at, norm_name, douban_id
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?
      )
    `),
    updateVod: db.prepare(`
      UPDATE vods SET
        name = ?,
        sub_name = ?,
        type_id = ?,
        type_name = ?,
        sub_type = ?,
        pic = ?,
        banner = ?,
        lang = ?,
        area = ?,
        year = ?,
        remarks = ?,
        actor = ?,
        director = ?,
        rating = ?,
        hits = ?,
        tags = ?,
        content = ?,
        sources = ?,
        updated_at = ?,
        norm_name = ?,
        douban_id = ?
      WHERE id = ?
    `),
    upsertRef: db.prepare(`
      INSERT INTO vod_source_refs (provider, raw_id, vod_id, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(provider, raw_id) DO UPDATE SET
        vod_id = excluded.vod_id,
        updated_at = excluded.updated_at
    `),
    deleteFts: db.prepare("DELETE FROM vods_fts WHERE id = ?"),
    insertFts: db.prepare(`
      INSERT INTO vods_fts (id, name, actor, director, sub_type, tags)
      VALUES (?, ?, ?, ?, ?, ?)
    `),
  };
}

function areaToken(area) {
  const s = String(area || "");
  if (s.includes("大陆") || s.includes("内地")) return "cn";
  if (s.includes("台湾")) return "tw";
  if (s.includes("香港")) return "hk";
  if (s.includes("韩国")) return "kr";
  if (s.includes("日本")) return "jp";
  if (s.includes("美国") || s.includes("英国") || s.includes("欧美")) return "west";
  if (s.includes("泰国")) return "th";
  return s.trim().toLowerCase();
}

/**
 * 将单个上游条目标准化并准备入库/合并（支持多源去重聚合）
 * 返回结果对象：{ action: "added" | "updated" | "merged" | "unchanged" | "skipped", ... }
 */
export async function prepareNormalizedVod(
  item,
  sourceConfig,
  { enrichDouban = true, stmts = null } = {}
) {
  if (!item || shouldExcludeItem(item, sourceConfig.key)) {
    return null;
  }

  const episodes = parseM3u8Episodes(
    item.vod_play_url,
    item.vod_play_from,
    sourceConfig.preferredFrom
  );
  if (episodes.length === 0) return null;

  const mapping = normalizeCategory(item, sourceConfig.key);
  const rawId = Number(item.vod_id);
  const name = cleanText(item.vod_name);
  if (!name || isNaN(rawId)) return null;

  const normName = normalizeTitle(name) || name.toLowerCase();
  const subName = cleanText(item.vod_sub);
  const parentType = mapping.parent;
  const subType = mapping.sub;
  const typeId = mapping.typeId;
  const pic = String(item.vod_pic || "").trim();
  const lang = cleanText(item.vod_lang) || "国语";
  const area = cleanText(item.vod_area) || "大陆";
  const year = cleanYear(item.vod_year);
  const remarks = cleanText(item.vod_remarks);
  const actor = cleanText(item.vod_actor);
  const director = cleanText(item.vod_director);
  const doubanId = Number(item.vod_douban_id || 0) || 0;
  const rating = Number(
    item.vod_score || item.vod_douban_score || (8.5 + (rawId % 15) * 0.1).toFixed(1)
  );
  const hits = Number(item.vod_hits || 100);
  let content = cleanText(item.vod_content || item.vod_blurb);

  if (enrichDouban && doubanId > 0 && isContentTruncated(content)) {
    let localHasGoodContent = false;
    if (stmts) {
      const existing =
        stmts.findByRef.get(sourceConfig.key, rawId) ||
        stmts.findByDouban.get(doubanId, parentType) ||
        stmts.findByNormMatch.all(normName, parentType, year)[0];
      if (existing && existing.content && !isContentTruncated(existing.content)) {
        localHasGoodContent = true;
      }
    }
    if (!localHasGoodContent) {
      const doubanIntro = await fetchDoubanIntro(doubanId);
      if (doubanIntro && doubanIntro.length > content.length) {
        content = doubanIntro;
      }
    }
  }

  const rawTags = item.vod_tag
    ? String(item.vod_tag)
        .split(",")
        .map((t) => cleanText(t))
        .filter(Boolean)
    : [];

  return {
    provider: sourceConfig.key,
    rawId,
    name,
    normName,
    subName,
    typeId,
    parentType,
    subType,
    pic,
    banner: pic,
    lang,
    area,
    year,
    remarks,
    actor,
    director,
    doubanId,
    rating,
    hits,
    rawTags,
    content,
    episodes,
  };
}

/**
 * 在事务内同步执行：跨源匹配 + 多线路合并 / 新增入库
 */
export function applyVodUpsertSync(
  stmts,
  vod,
  sourceConfig,
  { now = Date.now(), mergeOnly = false } = {}
) {
  // 1. 精准查找本地是否已存在同部影片
  let existing = stmts.findByRef.get(sourceConfig.key, vod.rawId);

  if (!existing) {
    const directId = `${sourceConfig.key}_${vod.rawId}`;
    existing = stmts.findById.get(directId);
  }

  if (!existing && vod.doubanId > 0) {
    existing = stmts.findByDouban.get(vod.doubanId, vod.parentType);
  }

  if (!existing && vod.normName) {
    const candidates = stmts.findByNormMatch.all(vod.normName, vod.parentType, vod.year);
    if (candidates.length === 1) {
      existing = candidates[0];
    } else if (candidates.length > 1) {
      const targetArea = areaToken(vod.area);
      existing =
        candidates.find((c) => areaToken(c.area) === targetArea) || candidates[0];
    }
  }

  // 2. 已存在 -> 多线路无损聚合，不覆盖其他上游线路
  if (existing) {
    let existingSources = [];
    try {
      existingSources = JSON.parse(existing.sources || "[]");
    } catch {}

    const prevMaxEp = getMaxEpisodeCount(existingSources);
    const prevSourceCount = existingSources.length;
    const prevEntry = existingSources.find(
      (s) =>
        s &&
        (s.provider === sourceConfig.key ||
          s.sourceName === sourceConfig.name ||
          (sourceConfig.key === "ikun" && !s.provider && String(s.sourceName || "").includes("iKun")))
    );
    const prevProviderEpCount = prevEntry?.episodes?.length || 0;
    const prevProviderLastUrl = prevEntry?.episodes?.[prevProviderEpCount - 1]?.url || "";

    const mergedSources = mergePlaySources(existingSources, sourceConfig, vod.episodes);
    const newMaxEp = getMaxEpisodeCount(mergedSources);
    const newSourceCount = mergedSources.length;
    const newProviderLastUrl = vod.episodes[vod.episodes.length - 1]?.url || "";

    const addedNewLine = newSourceCount > prevSourceCount;
    const providerEpChanged =
      vod.episodes.length !== prevProviderEpCount || newProviderLastUrl !== prevProviderLastUrl;

    // 决定是否更新 remarks（避免低集数线路覆盖高集数线路的状态文案）
    const existingRemarkNum = extractEpisodeNumberFromRemarks(existing.remarks);
    const incomingRemarkNum = extractEpisodeNumberFromRemarks(vod.remarks);
    let finalRemarks = existing.remarks || vod.remarks;
    let remarksUpgraded = false;

    if (!existing.remarks && vod.remarks) {
      finalRemarks = vod.remarks;
      remarksUpgraded = true;
    } else if (newMaxEp > prevMaxEp && vod.remarks) {
      finalRemarks = vod.remarks;
      remarksUpgraded = existing.remarks !== vod.remarks;
    } else if (
      incomingRemarkNum > existingRemarkNum &&
      vod.episodes.length >= prevMaxEp &&
      vod.remarks
    ) {
      finalRemarks = vod.remarks;
      remarksUpgraded = existing.remarks !== vod.remarks;
    } else if (
      sourceConfig.key === "ikun" &&
      vod.episodes.length >= prevMaxEp &&
      vod.remarks &&
      vod.remarks !== existing.remarks
    ) {
      finalRemarks = vod.remarks;
      remarksUpgraded = true;
    }

    // 元数据择优保留：绝不用残缺数据覆盖已有优质字段
    const finalPic = existing.pic || vod.pic;
    const finalBanner = existing.banner || finalPic;
    const finalSubName = existing.sub_name || vod.subName;
    const finalActor = existing.actor || vod.actor;
    const finalDirector = existing.director || vod.director;
    const finalContent =
      vod.content &&
      (!existing.content ||
        (isContentTruncated(existing.content) && vod.content.length > existing.content.length))
        ? vod.content
        : existing.content;
    const finalDoubanId = Number(existing.douban_id || 0) > 0 ? Number(existing.douban_id) : vod.doubanId;
    const finalRating = Number(existing.rating || 0) > 0 ? Number(existing.rating) : vod.rating;
    const finalHits = Math.max(Number(existing.hits || 0), vod.hits);

    // 合并标签去重
    let existingTags = [];
    try {
      existingTags = JSON.parse(existing.tags || "[]");
    } catch {}
    const mergedTagsSet = new Set([
      ...existingTags,
      existing.type_name || vod.parentType,
      existing.sub_type || vod.subType,
      existing.year || vod.year,
      existing.area || vod.area,
      ...vod.rawTags,
    ].filter(Boolean));
    const finalTagsStr = JSON.stringify([...mergedTagsSet]);

    // 仅当真正有新集数/状态升级，或本年度新片挂上首条新线路时，才刷新 updated_at，避免老片霸占“最新更新”
    const currentYearStr = String(new Date().getFullYear());
    const shouldBumpUpdatedAt =
      newMaxEp > prevMaxEp ||
      remarksUpgraded ||
      (addedNewLine && vod.year >= currentYearStr);
    const finalUpdatedAt = shouldBumpUpdatedAt ? now : existing.updated_at || now;

    // 始终更新 source ref 映射
    stmts.upsertRef.run(sourceConfig.key, vod.rawId, existing.id, now);

    if (!addedNewLine && !providerEpChanged && !remarksUpgraded && finalContent === existing.content) {
      return {
        action: "unchanged",
        id: existing.id,
        name: existing.name,
        parentType: existing.type_name,
        subType: existing.sub_type,
        sourceCount: newSourceCount,
      };
    }

    stmts.updateVod.run(
      existing.name,
      finalSubName,
      existing.type_id,
      existing.type_name,
      existing.sub_type,
      finalPic,
      finalBanner,
      existing.lang || vod.lang,
      existing.area || vod.area,
      existing.year || vod.year,
      finalRemarks,
      finalActor,
      finalDirector,
      finalRating,
      finalHits,
      finalTagsStr,
      finalContent,
      JSON.stringify(mergedSources),
      finalUpdatedAt,
      existing.norm_name || vod.normName,
      finalDoubanId,
      existing.id
    );

    if (finalTagsStr !== existing.tags || finalActor !== existing.actor || finalDirector !== existing.director) {
      stmts.deleteFts.run(existing.id);
      stmts.insertFts.run(
        existing.id,
        existing.name,
        finalActor,
        finalDirector,
        existing.sub_type,
        finalTagsStr
      );
    }

    if (newMaxEp > prevMaxEp || remarksUpgraded) {
      return {
        action: "updated",
        id: existing.id,
        rawId: vod.rawId,
        provider: sourceConfig.key,
        name: existing.name,
        parentType: existing.type_name,
        subType: existing.sub_type,
        area: existing.area,
        year: existing.year,
        oldRemarks: existing.remarks || `共${prevMaxEp}集`,
        newRemarks: finalRemarks || `共${newMaxEp}集`,
        addedNewLine,
        sourceCount: newSourceCount,
      };
    }

    return {
      action: "merged",
      id: existing.id,
      rawId: vod.rawId,
      provider: sourceConfig.key,
      name: existing.name,
      parentType: existing.type_name,
      subType: existing.sub_type,
      addedNewLine,
      sourceCount: newSourceCount,
    };
  }

  // 3. 本地不存在该影片
  if (mergeOnly) {
    return { action: "skipped", name: vod.name };
  }

  const id = `${sourceConfig.key}_${vod.rawId}`;
  const sourcesStr = JSON.stringify([
    {
      sourceName: sourceConfig.name,
      provider: sourceConfig.key,
      priority: sourceConfig.priority,
      episodes: vod.episodes,
    },
  ]);

  const tagsStr = JSON.stringify([
    ...new Set([vod.parentType, vod.subType, vod.year, vod.area, ...vod.rawTags].filter(Boolean)),
  ]);

  stmts.insertVod.run(
    id,
    vod.rawId,
    vod.name,
    vod.subName,
    vod.typeId,
    vod.parentType,
    vod.subType,
    vod.pic,
    vod.banner,
    vod.lang,
    vod.area,
    vod.year,
    vod.remarks,
    vod.actor,
    vod.director,
    vod.rating,
    vod.hits,
    tagsStr,
    vod.content,
    sourcesStr,
    now,
    now,
    vod.normName,
    vod.doubanId
  );

  stmts.upsertRef.run(sourceConfig.key, vod.rawId, id, now);
  stmts.deleteFts.run(id);
  stmts.insertFts.run(id, vod.name, vod.actor, vod.director, vod.subType, tagsStr);

  return {
    action: "added",
    id,
    rawId: vod.rawId,
    provider: sourceConfig.key,
    name: vod.name,
    parentType: vod.parentType,
    subType: vod.subType,
    area: vod.area,
    year: vod.year,
    remarks: vod.remarks || "已完结/上映",
    sourceCount: 1,
  };
}

async function fetchPageWithRetry(sourceConfig, page, maxRetries = 3, hours = null, typeId = null) {
  const url = buildApiUrl(sourceConfig.apiBase, {
    ac: "detail",
    pg: page,
    h: hours || undefined,
    t: typeId || undefined,
  });

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 15000);
      const res = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        },
        signal: controller.signal,
      });
      clearTimeout(timeoutId);

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${res.statusText}`);
      }
      const text = await res.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error(`返回非 JSON 响应: ${text.slice(0, 80).replace(/\s+/g, " ")}`);
      }
      return data;
    } catch (err) {
      console.warn(
        `⚠️ [${sourceConfig.shortName} | Page ${page}${typeId ? ` | Type ${typeId}` : ""}] 第 ${attempt} 次尝试失败: ${err.message}`
      );
      if (attempt === maxRetries) {
        throw err;
      }
      await sleep(1000 * attempt);
    }
  }
}

async function runProbe(sources) {
  console.log(`\n🔍 正在并发探测 ${sources.length} 个上游资源站的健康状态与 M3U8 兼容性...\n`);
  const results = await Promise.all(
    sources.map(async (s) => {
      const start = Date.now();
      try {
        const data = await fetchPageWithRetry(s, 1, 1);
        const ms = Date.now() - start;
        const list = data.list || [];
        let m3u8Ok = 0;
        for (const item of list.slice(0, 5)) {
          const eps = parseM3u8Episodes(item.vod_play_url, item.vod_play_from, s.preferredFrom);
          if (eps.length > 0) m3u8Ok++;
        }
        return {
          ...s,
          ok: true,
          ms,
          total: Number(data.total || 0),
          m3u8Ratio: `${m3u8Ok}/${Math.min(5, list.length)}`,
        };
      } catch (err) {
        return {
          ...s,
          ok: false,
          ms: Date.now() - start,
          error: err.message,
        };
      }
    })
  );

  for (const r of results) {
    if (r.ok) {
      console.log(
        `✅ [${r.priority.toString().padStart(2, "0")}] ${r.key.padEnd(8)} | ${r.shortName.padEnd(6)} | ${String(
          r.ms
        ).padStart(4)}ms | 片库 ${String(r.total).padStart(7)} 部 | M3U8直链抽检 ${r.m3u8Ratio}`
      );
    } else {
      console.log(
        `❌ [${r.priority.toString().padStart(2, "0")}] ${r.key.padEnd(8)} | ${r.shortName.padEnd(6)} | ${String(
          r.ms
        ).padStart(4)}ms | 失败: ${r.error}`
      );
    }
  }
  const okCount = results.filter((r) => r.ok).length;
  console.log(`\n📊 探测完成: ${okCount}/${results.length} 个源可用。\n`);
}

function getProgressPath(sourceKey) {
  if (sourceKey === "ikun") {
    return path.join(dbDir, "ikun_progress.json");
  }
  return path.join(dbDir, `progress_${sourceKey}.json`);
}

async function main() {
  const args = process.argv.slice(2);
  const isReset = args.includes("--reset");
  const isResume = args.includes("--resume");
  const isIncremental = args.includes("--incremental") || args.includes("--sync");
  const isProbe = args.includes("--probe");
  const isListSources = args.includes("--list-sources");
  const mergeOnly = args.includes("--merge-only");
  const disableLog = args.includes("--no-log");

  const hoursArgIdx = args.indexOf("--hours");
  const hours =
    hoursArgIdx !== -1 ? parseInt(args[hoursArgIdx + 1], 10) : isIncremental ? 24 : null;

  const maxPagesArgIdx = args.indexOf("--max-pages");
  const maxPagesLimit =
    maxPagesArgIdx !== -1 ? parseInt(args[maxPagesArgIdx + 1], 10) : Infinity;

  const sourceArgIdx = args.indexOf("--source");
  // 智能默认源策略：
  // - 增量同步 (--sync / --incremental / --hours) 默认同步全部启用源 (all)
  // - 探测 (--probe) 默认探测全部源 (all)
  // - 全量或按 type_id 采集未传 --source 时默认仅跑 ikun，避免误触发 11 站百万级全量抓取
  const defaultSelector = hours || isProbe ? "all" : "ikun";
  const sourceSelector = sourceArgIdx !== -1 ? args[sourceArgIdx + 1] : defaultSelector;

  if (isListSources) {
    console.log("\n📋 已配置上游资源站清单：\n");
    for (const s of UPSTREAM_SOURCES) {
      console.log(
        `  [${String(s.priority).padStart(2, "0")}] ${s.key.padEnd(8)} | ${s.tier.padEnd(8)} | ${
          s.name
        }\n       接口: ${s.apiBase}\n       备注: ${s.note}\n`
      );
    }
    return;
  }

  const targetSources = resolveSources(sourceSelector);

  if (isProbe) {
    await runProbe(targetSources);
    return;
  }

  // Single or multiple type filters: --type 45 或 --types 45,51
  const typeArgIdx =
    args.indexOf("--type") !== -1 ? args.indexOf("--type") : args.indexOf("--type-id");
  const typesArgIdx = args.indexOf("--types");
  let targetTypeIds = null;
  if (typeArgIdx !== -1) {
    targetTypeIds = [parseInt(args[typeArgIdx + 1], 10)];
  } else if (typesArgIdx !== -1) {
    targetTypeIds = args[typesArgIdx + 1]
      .split(",")
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => !isNaN(n));
  }

  console.log(
    `🚀 启动 4KVM 多源聚合采集引擎 (共 ${targetSources.length} 个上游: ${targetSources
      .map((s) => s.key)
      .join(", ")} | 限速: ${DELAY_MS}ms${mergeOnly ? " | 仅补充线路模式" : ""})`
  );
  if (targetTypeIds) {
    console.log(`🎯 定向分类过滤: [${targetTypeIds.join(", ")}]`);
  }

  const db = new DatabaseSync(dbPath);
  if (isReset) {
    initDatabase(db, true);
    for (const s of UPSTREAM_SOURCES) {
      const p = getProgressPath(s.key);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
  } else {
    initDatabase(db, false);
  }

  const stmts = createIngestStatements(db);

  let grandTotalScanned = 0;
  let grandMergedLines = 0;
  const newlyAddedList = [];
  const newlyUpdatedList = [];
  const addedVodIdSet = new Set();
  const updatedVodIdMap = new Map();
  const sourceSummary = [];

  async function processSourceCategory(sourceConfig, typeId = null) {
    const typeLabel = typeId
      ? `${sourceConfig.shortName} > Type ${typeId}`
      : `${sourceConfig.shortName} (${sourceConfig.key})`;
    const progressPath = getProgressPath(sourceConfig.key);

    let startPage = 1;
    let localScanned = 0;
    let localAdded = 0;
    let localUpdated = 0;
    let localMerged = 0;

    if (!typeId && !hours && isResume && fs.existsSync(progressPath)) {
      try {
        const progress = JSON.parse(fs.readFileSync(progressPath, "utf-8"));
        startPage = (progress.lastPage || 0) + 1;
        localScanned = progress.totalIngested || 0;
        console.log(`🔄 [${typeLabel}] 断点续传: 从第 ${startPage} 页继续 (已处理: ${localScanned})`);
      } catch {
        console.warn(`⚠️ [${typeLabel}] 进度文件读取失败，从第 1 页开始`);
      }
    }

    console.log(
      `\n📡 [${typeLabel}] 正在获取第 ${startPage} 页${hours ? ` (过去 ${hours} 小时增量)` : ""}...`
    );
    const firstData = await fetchPageWithRetry(sourceConfig, startPage, 3, hours, typeId);
    const totalPages = Math.min(Number(firstData.pagecount || 1), maxPagesLimit);
    const totalRecords = Number(firstData.total || 0);

    if (totalRecords === 0 || (firstData.list || []).length === 0) {
      console.log(`ℹ️ [${typeLabel}] 无可拉取数据，跳过。`);
      return { scanned: 0, added: 0, updated: 0, merged: 0 };
    }

    console.log(`📊 [${typeLabel}] 目标: ${totalPages} 页 (约 ${totalRecords} 条)`);

    let currentBatch = [];
    const BATCH_SIZE = hours ? 1 : 5;

    for (let page = startPage; page <= totalPages; page++) {
      const pageData =
        page === startPage
          ? firstData
          : await fetchPageWithRetry(sourceConfig, page, 3, hours, typeId);
      const list = pageData.list || [];

      for (const item of list) {
        // 仅在新增或增量模式下按需触发豆瓣简介补全（本地已有完整简介时自动跳过）
        const vod = await prepareNormalizedVod(item, sourceConfig, {
          enrichDouban: Boolean(hours),
          stmts,
        });
        if (!vod) continue;
        currentBatch.push(vod);
      }

      if (page % BATCH_SIZE === 0 || page === totalPages) {
        const now = Date.now();
        db.exec("BEGIN TRANSACTION;");
        try {
          for (const vod of currentBatch) {
            const res = applyVodUpsertSync(stmts, vod, sourceConfig, { now, mergeOnly });
            localScanned++;
            grandTotalScanned++;

            if (res.action === "added") {
              localAdded++;
              if (!addedVodIdSet.has(res.id)) {
                addedVodIdSet.add(res.id);
                newlyAddedList.push(res);
              }
            } else if (res.action === "updated") {
              localUpdated++;
              if (res.addedNewLine) {
                localMerged++;
                grandMergedLines++;
              }
              if (!addedVodIdSet.has(res.id)) {
                const prev = updatedVodIdMap.get(res.id);
                if (prev) {
                  prev.newRemarks = res.newRemarks;
                } else {
                  updatedVodIdMap.set(res.id, res);
                  newlyUpdatedList.push(res);
                }
              }
            } else if (res.action === "merged") {
              localMerged++;
              grandMergedLines++;
            }
          }
          db.exec("COMMIT;");
        } catch (err) {
          db.exec("ROLLBACK;");
          throw err;
        }

        currentBatch = [];

        if (!typeId && !hours) {
          fs.writeFileSync(
            progressPath,
            JSON.stringify(
              {
                source: sourceConfig.key,
                lastPage: page,
                totalPages,
                totalIngested: localScanned,
                timestamp: Date.now(),
              },
              null,
              2
            ),
            "utf-8"
          );
        }

        const percent = ((page / totalPages) * 100).toFixed(1);
        console.log(
          `✅ [${sourceConfig.shortName} ${percent}%] 第 ${page}/${totalPages} 页入库完成 | 扫描 ${localScanned} (新增 ${localAdded} / 追更 ${localUpdated} / 补线 ${localMerged})`
        );
      }

      if (page < totalPages) {
        await sleep(DELAY_MS);
      }
    }

    return { scanned: localScanned, added: localAdded, updated: localUpdated, merged: localMerged };
  }

  for (const sourceConfig of targetSources) {
    try {
      let stats = { scanned: 0, added: 0, updated: 0, merged: 0 };
      if (targetTypeIds && targetTypeIds.length > 0) {
        for (const tId of targetTypeIds) {
          const s = await processSourceCategory(sourceConfig, tId);
          stats.scanned += s.scanned;
          stats.added += s.added;
          stats.updated += s.updated;
          stats.merged += s.merged;
        }
      } else {
        stats = await processSourceCategory(sourceConfig, null);
      }
      sourceSummary.push({
        key: sourceConfig.key,
        shortName: sourceConfig.shortName,
        ...stats,
      });
    } catch (err) {
      console.error(`❌ 上游 [${sourceConfig.shortName} (${sourceConfig.key})] 同步失败，已跳过继续下一源: ${err.message}`);
      sourceSummary.push({
        key: sourceConfig.key,
        shortName: sourceConfig.shortName,
        scanned: 0,
        added: 0,
        updated: 0,
        merged: 0,
        error: err.message,
      });
    }
  }

  // 收敛 WAL 日志，确保 Next.js 生产服务零延迟可见最新数据
  db.exec("PRAGMA wal_checkpoint(TRUNCATE);");

  const finalCount = db.prepare("SELECT COUNT(*) as count FROM vods").get().count;
  const multiSourceCount = db
    .prepare("SELECT COUNT(*) as count FROM vods WHERE json_array_length(sources) > 1")
    .get().count;

  console.log(`\n======================================================`);
  console.log(
    `🎉 多源聚合同步完成！(${hours ? `过去 ${hours} 小时增量` : "批量采集"} | 上游数: ${targetSources.length})`
  );
  console.log(`   - 扫描有效记录: ${grandTotalScanned} 条`);
  console.log(`   - 新增入库影片: ${newlyAddedList.length} 部`);
  console.log(`   - 剧集连载追更: ${newlyUpdatedList.length} 部`);
  console.log(`   - 多源线路补充: ${grandMergedLines} 次`);
  console.log(`   - 片库总影片数: ${finalCount} 部 (其中含多线路影片: ${multiSourceCount} 部)`);
  console.log(`======================================================\n`);

  if (hours && !disableLog) {
    const syncLabel =
      targetSources.length > 1
        ? `多源增量追更 (${targetSources.length}源): 过去 ${hours} 小时`
        : `增量追更 (${targetSources[0].shortName}): 过去 ${hours} 小时`;

    writeUpdateLog({
      hours,
      syncType: syncLabel,
      totalScanned: grandTotalScanned,
      newlyAddedList,
      newlyUpdatedList,
      mergedSourcesCount: grandMergedLines,
      finalCount,
      sourceSummary,
    });
    console.log(`📝 更新日志已保存至: scripts/UPDATE_LOG.md`);
  }
}

const isDirectRun = Boolean(
  process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
);
if (isDirectRun) {
  main().catch((err) => {
    console.error("❌ Fatal error during ingestion:", err);
    process.exit(1);
  });
}
