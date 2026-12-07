// 多上游影视资源站统一配置与协议适配层 (MacCMS v10 JSON)
// 支持通过环境变量 DISABLED_SOURCES=wujin,zuida 动态禁用指定上游

try {
  process.loadEnvFile();
} catch {}

let rawIkunApiBase =
  process.env.IKUN_API_BASE ||
  "https://ikunzyapi.com/api.php/provide/vod/from/ikm3u8/at/json/";
if (rawIkunApiBase.includes("api.ikunzyapi.com")) {
  rawIkunApiBase = rawIkunApiBase.replace("api.ikunzyapi.com", "ikunzyapi.com");
}

const IKUN_SOURCE_NAME =
  process.env.IKUN_SOURCE_NAME || "⚡ iKun 国际专线 (1080P原画秒播)";

/**
 * 全部上游资源站清单（按画质/稳定性/速度排优先级，priority 越小越靠前）
 * 注意：priority=1 的 ikun 始终排在 sources[0]，确保老用户观看历史中的 sourceIndex 完全兼容。
 */
export const UPSTREAM_SOURCES = [
  {
    key: "ikun",
    name: IKUN_SOURCE_NAME,
    shortName: "iKun资源",
    apiBase: rawIkunApiBase,
    preferredFrom: "ikm3u8",
    priority: 1,
    tier: "core",
    enabled: true,
    note: "原主力底库，1080P原画秒播",
  },
  {
    key: "lzi",
    name: "🚀 量子高清专线 (M3U8)",
    shortName: "量子资源",
    apiBase: "https://cj.lziapi.com/api.php/provide/vod/",
    preferredFrom: "lzm3u8",
    priority: 2,
    tier: "core",
    enabled: true,
    note: "老牌主力源，片库大、更新快、稳定性高",
  },
  {
    key: "ffzy",
    name: "🎬 非凡蓝光专线 (M3U8)",
    shortName: "非凡资源",
    apiBase: "https://cj.ffzyapi.com/api.php/provide/vod/",
    preferredFrom: "ffm3u8",
    priority: 3,
    tier: "core",
    enabled: true,
    note: "电影/电视剧/欧美日韩收录较全，更新及时",
  },
  {
    key: "bfzy",
    name: "🌪️ 暴风极速专线 (M3U8)",
    shortName: "暴风资源",
    apiBase: "https://bfzyapi.com/api.php/provide/vod/",
    preferredFrom: "bfzym3u8",
    priority: 4,
    tier: "core",
    enabled: true,
    note: "片库大、更新频繁，综合影视较强",
  },
  {
    key: "1080zy",
    name: "💎 1080优质高清专线",
    shortName: "1080资源",
    apiBase: "https://api.1080zyku.com/inc/apijson.php",
    preferredFrom: "1080zyk",
    priority: 5,
    tier: "standard",
    enabled: true,
    note: "高清画质源，优先使用 JSON 接口",
  },
  {
    key: "hongniu",
    name: "🔥 红牛国内专线 (M3U8)",
    shortName: "红牛资源",
    apiBase: "https://www.hongniuzy2.com/api.php/provide/vod/",
    preferredFrom: "hnm3u8",
    priority: 6,
    tier: "standard",
    enabled: true,
    note: "更新及时，国内访问速度较好",
  },
  {
    key: "zy360",
    name: "🛡️ 360高速专线 (M3U8)",
    shortName: "360资源",
    apiBase: "https://360zy.com/api.php/provide/vod/",
    preferredFrom: "360zy",
    priority: 7,
    tier: "standard",
    enabled: true,
    note: "国内节点友好",
  },
  {
    key: "guangsu",
    name: "✨ 光速高清专线 (M3U8)",
    shortName: "光速资源",
    apiBase: "https://api.guangsuapi.com/api.php/provide/vod/",
    preferredFrom: "gsm3u8",
    priority: 8,
    tier: "standard",
    enabled: true,
    note: "综合影视，支持 gsm3u8 直链",
  },
  {
    key: "jszy",
    name: "⚡ 极速高清专线 (M3U8)",
    shortName: "极速资源",
    apiBase: "https://jszyapi.com/api.php/provide/vod/",
    preferredFrom: "jsm3u8",
    priority: 9,
    tier: "standard",
    enabled: true,
    note: "更新较快，支持多种格式",
  },
  {
    key: "wujin",
    name: "🌌 无尽综合专线 (M3U8)",
    shortName: "无尽资源",
    apiBase: "https://api.wujinapi.com/api.php/provide/vod/",
    preferredFrom: "wjm3u8",
    priority: 10,
    tier: "standard",
    enabled: true,
    note: "片库较大，社区常用",
  },
  {
    key: "zuida",
    name: "📦 最大资源专线 (M3U8)",
    shortName: "最大资源",
    apiBase: "https://api.zuidapi.com/api.php/provide/vod/",
    preferredFrom: "zuidam3u8",
    priority: 11,
    tier: "standard",
    enabled: true,
    note: "综合资源站，涵盖体育与影视",
  },
];

const SOURCE_BY_KEY = new Map(UPSTREAM_SOURCES.map((s) => [s.key, s]));
const SOURCE_BY_NAME = new Map(UPSTREAM_SOURCES.map((s) => [s.name, s]));

export function getSourceByKey(key) {
  return SOURCE_BY_KEY.get(String(key || "").toLowerCase()) || null;
}

export function getSourcePriority(sourceObj) {
  if (!sourceObj) return 999;
  if (typeof sourceObj.priority === "number") return sourceObj.priority;
  if (sourceObj.provider && SOURCE_BY_KEY.has(sourceObj.provider)) {
    return SOURCE_BY_KEY.get(sourceObj.provider).priority;
  }
  if (sourceObj.sourceName && SOURCE_BY_NAME.has(sourceObj.sourceName)) {
    return SOURCE_BY_NAME.get(sourceObj.sourceName).priority;
  }
  if (String(sourceObj.sourceName || "").includes("iKun")) return 1;
  return 500;
}

/**
 * 解析需要启用的上游源列表
 * @param {string|null} selector - "all" | "core" | "ikun" | "lzi,ffzy,bfzy"
 */
export function resolveSources(selector = "all") {
  const envDisabled = new Set(
    String(process.env.DISABLED_SOURCES || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );

  const enabledAll = UPSTREAM_SOURCES.filter(
    (s) => s.enabled && !envDisabled.has(s.key)
  );

  const sel = String(selector || "all").trim().toLowerCase();
  if (!sel || sel === "all") {
    return enabledAll;
  }
  if (sel === "core") {
    return enabledAll.filter((s) => s.tier === "core");
  }

  const keys = sel
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);

  const matched = [];
  for (const k of keys) {
    const found = SOURCE_BY_KEY.get(k);
    if (!found) {
      throw new Error(
        `未知上游源 key: "${k}"。可用值: all, core, ${UPSTREAM_SOURCES.map((s) => s.key).join(", ")}`
      );
    }
    matched.push(found);
  }
  return matched;
}

/**
 * 拼接标准 MacCMS API 请求 URL
 */
export function buildApiUrl(apiBase, params = {}) {
  const sep = apiBase.includes("?") ? "&" : "?";
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") {
      qs.set(k, String(v));
    }
  }
  return `${apiBase}${sep}${qs.toString()}`;
}

/**
 * 解析单组剧集字符串 ("第01集$https://...#第02集$https://...")
 */
export function parseEpisodeGroup(groupStr) {
  if (!groupStr) return [];
  const episodes = [];
  const items = String(groupStr).split("#");
  for (const rawItem of items) {
    const item = rawItem.trim();
    if (!item) continue;
    const dollarIdx = item.indexOf("$");
    let name = "";
    let url = "";
    if (dollarIdx !== -1) {
      name = item.slice(0, dollarIdx).trim();
      url = item.slice(dollarIdx + 1).trim();
    } else if (/^https?:\/\//i.test(item)) {
      name = `第${episodes.length + 1}集`;
      url = item;
    }
    if (!url || !/^https?:\/\//i.test(url)) continue;
    episodes.push({
      name: name || `第${episodes.length + 1}集`,
      url,
    });
  }
  return episodes;
}

/**
 * 智能从多组 vod_play_from / vod_play_url (以 $$$ 分隔) 中提取最适合 ArtPlayer 播放的 M3U8 直链组。
 * 自动过滤掉网页 share 播放器地址（如 liangzi / feifan / hnyun / gsyun / jsyun）。
 */
export function parseM3u8Episodes(playUrlStr, playFromStr = "", preferredFrom = "") {
  if (!playUrlStr) return [];

  const urlGroups = String(playUrlStr).split("$$$");
  const fromGroups = String(playFromStr || "").split("$$$");
  const prefLower = String(preferredFrom || "").toLowerCase();

  let bestEpisodes = [];
  let bestScore = -1;

  for (let i = 0; i < urlGroups.length; i++) {
    const episodes = parseEpisodeGroup(urlGroups[i]);
    if (episodes.length === 0) continue;

    const fromTag = String(fromGroups[i] || "").trim().toLowerCase();

    // 抽样检查播放地址类型（避免把网页 share 链接入库导致无法播放）
    const sample = episodes.slice(0, 5);
    const m3u8Hits = sample.filter((ep) => /\.m3u8(\?|$)/i.test(ep.url) || ep.url.toLowerCase().includes("m3u8")).length;
    const mp4Hits = sample.filter((ep) => /\.mp4(\?|$)/i.test(ep.url)).length;
    const isDirectStream = m3u8Hits > 0 || mp4Hits > 0;

    // 非直链（例如 /share/xxxx 网页嵌入播放器）直接跳过
    if (!isDirectStream) continue;

    let score = 0;
    if (m3u8Hits > 0) score += 100;
    else if (mp4Hits > 0) score += 60;

    if (prefLower && fromTag === prefLower) score += 35;
    else if (prefLower && fromTag.includes(prefLower)) score += 25;

    if (fromTag.includes("m3u8")) score += 15;
    // 优先选择集数更全的组（微小权重）
    score += Math.min(episodes.length, 500) * 0.01;

    if (score > bestScore) {
      bestScore = score;
      bestEpisodes = episodes;
    }
  }

  return bestEpisodes;
}

// ============================================================================
// 跨源统一分类映射（全部归一化到 4KVM 标准 type_id / parent / sub 体系）
// 这样前端分类筛选与 .env 中的 NEXT_PUBLIC_GATED_LOCKED_TYPE_IDS 完全无需修改
// ============================================================================

export const IKUN_CATEGORY_MAP = {
  // 1: 电影
  1: { typeId: 1, parent: "电影", sub: "电影" },
  5: { typeId: 5, parent: "伦理片", sub: "伦理片" },
  6: { typeId: 6, parent: "电影", sub: "动作片" },
  7: { typeId: 7, parent: "电影", sub: "喜剧片" },
  8: { typeId: 8, parent: "电影", sub: "爱情片" },
  9: { typeId: 9, parent: "电影", sub: "科幻片" },
  10: { typeId: 10, parent: "电影", sub: "恐怖片" },
  11: { typeId: 11, parent: "电影", sub: "剧情片" },
  12: { typeId: 12, parent: "电影", sub: "战争片" },
  13: { typeId: 13, parent: "电影", sub: "惊悚片" },
  14: { typeId: 14, parent: "电影", sub: "家庭片" },
  15: { typeId: 15, parent: "电影", sub: "古装片" },
  16: { typeId: 16, parent: "电影", sub: "历史片" },
  17: { typeId: 17, parent: "电影", sub: "悬疑片" },
  18: { typeId: 18, parent: "电影", sub: "犯罪片" },
  19: { typeId: 19, parent: "电影", sub: "灾难片" },
  20: { typeId: 20, parent: "电影", sub: "纪录片" },
  21: { typeId: 21, parent: "电影", sub: "短片" },
  22: { typeId: 22, parent: "电影", sub: "动画片" },

  // 2: 电视剧
  2: { typeId: 2, parent: "电视剧", sub: "电视剧" },
  23: { typeId: 23, parent: "电视剧", sub: "国产剧" },
  24: { typeId: 24, parent: "电视剧", sub: "香港剧" },
  25: { typeId: 25, parent: "电视剧", sub: "韩国剧" },
  26: { typeId: 26, parent: "电视剧", sub: "欧美剧" },
  27: { typeId: 27, parent: "电视剧", sub: "台湾剧" },
  28: { typeId: 28, parent: "电视剧", sub: "日本剧" },
  29: { typeId: 29, parent: "电视剧", sub: "海外剧" },
  30: { typeId: 30, parent: "电视剧", sub: "泰国剧" },
  45: { typeId: 45, parent: "电视剧", sub: "爽文短剧" },

  // 3: 综艺
  3: { typeId: 3, parent: "综艺", sub: "综艺" },
  31: { typeId: 31, parent: "综艺", sub: "大陆综艺" },
  32: { typeId: 32, parent: "综艺", sub: "港台综艺" },
  33: { typeId: 33, parent: "综艺", sub: "日韩综艺" },
  34: { typeId: 34, parent: "综艺", sub: "欧美综艺" },

  // 4: 动漫
  4: { typeId: 4, parent: "动漫", sub: "动漫" },
  35: { typeId: 35, parent: "动漫", sub: "国产动漫" },
  36: { typeId: 36, parent: "动漫", sub: "欧美动漫" },
  37: { typeId: 37, parent: "动漫", sub: "日本动漫" },

  // 40: 体育
  40: { typeId: 40, parent: "体育", sub: "体育" },
  41: { typeId: 41, parent: "体育", sub: "足球" },
  46: { typeId: 46, parent: "体育", sub: "德甲" },
  47: { typeId: 47, parent: "体育", sub: "意甲" },
  48: { typeId: 48, parent: "体育", sub: "英超" },
  49: { typeId: 49, parent: "体育", sub: "西甲" },
  50: { typeId: 50, parent: "体育", sub: "法甲" },
  51: { typeId: 51, parent: "体育", sub: "NBA" },
  52: { typeId: 52, parent: "体育", sub: "CBA" },
  53: { typeId: 53, parent: "体育", sub: "LPL" },
  54: { typeId: 54, parent: "体育", sub: "WCBA" },
  55: { typeId: 55, parent: "体育", sub: "篮球" },
};

// 按名称强制排除的敏感/成人/低质噪音分类
const EXCLUDED_TYPE_NAME_KEYWORDS = [
  "里番",
  "福利",
  "写真",
  "成人",
  "情色",
  "午夜",
  "三级",
  "禁片",
  "AV",
  "女优",
  "主播",
  "韩国美女",
  "电影解说",
  "影视解说",
  "预告片",
  "有声",
];

// 各资源站常见分类中文名 -> 4KVM 标准分类映射规则（按匹配优先级排序）
const TYPE_NAME_RULES = [
  // 体育赛事（必须在通用规则之前，确保命中 GATED 专区保护）
  { test: (t) => t === "足球" || t.includes("足球"), mapped: { typeId: 41, parent: "体育", sub: "足球" } },
  { test: (t) => t.includes("德甲"), mapped: { typeId: 46, parent: "体育", sub: "德甲" } },
  { test: (t) => t.includes("意甲"), mapped: { typeId: 47, parent: "体育", sub: "意甲" } },
  { test: (t) => t.includes("英超"), mapped: { typeId: 48, parent: "体育", sub: "英超" } },
  { test: (t) => t.includes("西甲"), mapped: { typeId: 49, parent: "体育", sub: "西甲" } },
  { test: (t) => t.includes("法甲"), mapped: { typeId: 50, parent: "体育", sub: "法甲" } },
  { test: (t) => t.toUpperCase().includes("WCBA"), mapped: { typeId: 54, parent: "体育", sub: "WCBA" } },
  { test: (t) => t.toUpperCase().includes("NBA"), mapped: { typeId: 51, parent: "体育", sub: "NBA" } },
  { test: (t) => t.toUpperCase().includes("CBA"), mapped: { typeId: 52, parent: "体育", sub: "CBA" } },
  { test: (t) => t.toUpperCase().includes("LPL") || t.includes("电竞"), mapped: { typeId: 53, parent: "体育", sub: "LPL" } },
  { test: (t) => t.includes("篮球"), mapped: { typeId: 55, parent: "体育", sub: "篮球" } },
  { test: (t) => t.includes("体育") || t.includes("网球") || t.includes("斯诺克") || t.includes("赛车") || t.includes("搏击"), mapped: { typeId: 40, parent: "体育", sub: "体育" } },

  // 伦理片（兼容原库）
  { test: (t) => t.includes("伦理") || t.includes("理论"), mapped: { typeId: 5, parent: "伦理片", sub: "伦理片" } },

  // 动漫
  { test: (t) => (t.includes("国产") || t.includes("大陆") || t.includes("内地")) && t.includes("动漫"), mapped: { typeId: 35, parent: "动漫", sub: "国产动漫" } },
  { test: (t) => t.includes("欧美") && t.includes("动漫"), mapped: { typeId: 36, parent: "动漫", sub: "欧美动漫" } },
  { test: (t) => (t.includes("日本") || t.includes("日韩") || t.includes("日漫")) && t.includes("动漫"), mapped: { typeId: 37, parent: "动漫", sub: "日本动漫" } },
  { test: (t) => t.includes("动漫电影") || t.includes("动画片") || t.includes("动画电影"), mapped: { typeId: 22, parent: "电影", sub: "动画片" } },
  { test: (t) => t.includes("动漫") || t.includes("番剧") || t.includes("海外动漫") || t.includes("港台动漫"), mapped: { typeId: 37, parent: "动漫", sub: "日本动漫" } },

  // 综艺
  { test: (t) => (t.includes("大陆") || t.includes("国产") || t.includes("内地")) && t.includes("综艺"), mapped: { typeId: 31, parent: "综艺", sub: "大陆综艺" } },
  { test: (t) => (t.includes("港台") || t.includes("香港") || t.includes("台湾")) && t.includes("综艺"), mapped: { typeId: 32, parent: "综艺", sub: "港台综艺" } },
  { test: (t) => (t.includes("日韩") || t.includes("韩国") || t.includes("日本")) && t.includes("综艺"), mapped: { typeId: 33, parent: "综艺", sub: "日韩综艺" } },
  { test: (t) => (t.includes("欧美") || t.includes("海外")) && t.includes("综艺"), mapped: { typeId: 34, parent: "综艺", sub: "欧美综艺" } },
  { test: (t) => t.includes("综艺") || t.includes("晚会") || t.includes("演唱会"), mapped: { typeId: 31, parent: "综艺", sub: "大陆综艺" } },

  // 短剧 / 微短剧（兼容无尽/极速/量子等站细分短剧分类）
  {
    test: (t) =>
      t.includes("短剧") ||
      t.includes("爽剧") ||
      t.includes("漫剧") ||
      t.includes("女频") ||
      t.includes("男频") ||
      t.includes("反转") ||
      t.includes("现代都市") ||
      t.includes("古装仙侠") ||
      t.includes("脑洞悬疑") ||
      t.includes("年代穿越") ||
      t.includes("有声动漫") ||
      t.includes("重生民国"),
    mapped: { typeId: 45, parent: "电视剧", sub: "爽文短剧" },
  },

  // 电视剧地区细分
  { test: (t) => t.includes("国产剧") || t.includes("大陆剧") || t.includes("内地剧") || t === "陆剧", mapped: { typeId: 23, parent: "电视剧", sub: "国产剧" } },
  { test: (t) => t.includes("香港剧") || t.includes("港剧"), mapped: { typeId: 24, parent: "电视剧", sub: "香港剧" } },
  { test: (t) => t.includes("韩国剧") || t.includes("韩剧"), mapped: { typeId: 25, parent: "电视剧", sub: "韩国剧" } },
  { test: (t) => t.includes("欧美剧") || t.includes("美剧") || t.includes("英剧"), mapped: { typeId: 26, parent: "电视剧", sub: "欧美剧" } },
  { test: (t) => t.includes("台湾剧") || t.includes("台剧"), mapped: { typeId: 27, parent: "电视剧", sub: "台湾剧" } },
  { test: (t) => t.includes("日本剧") || t.includes("日剧"), mapped: { typeId: 28, parent: "电视剧", sub: "日本剧" } },
  { test: (t) => t.includes("泰国剧") || t.includes("泰剧"), mapped: { typeId: 30, parent: "电视剧", sub: "泰国剧" } },
  { test: (t) => t.includes("海外剧") || t.includes("新马剧") || t.includes("连续剧") || t === "电视剧", mapped: { typeId: 29, parent: "电视剧", sub: "海外剧" } },

  // 电影细分
  { test: (t) => t.includes("动作"), mapped: { typeId: 6, parent: "电影", sub: "动作片" } },
  { test: (t) => t.includes("喜剧"), mapped: { typeId: 7, parent: "电影", sub: "喜剧片" } },
  { test: (t) => t.includes("爱情"), mapped: { typeId: 8, parent: "电影", sub: "爱情片" } },
  { test: (t) => t.includes("科幻"), mapped: { typeId: 9, parent: "电影", sub: "科幻片" } },
  { test: (t) => t.includes("恐怖"), mapped: { typeId: 10, parent: "电影", sub: "恐怖片" } },
  { test: (t) => t.includes("剧情"), mapped: { typeId: 11, parent: "电影", sub: "剧情片" } },
  { test: (t) => t.includes("战争"), mapped: { typeId: 12, parent: "电影", sub: "战争片" } },
  { test: (t) => t.includes("惊悚"), mapped: { typeId: 13, parent: "电影", sub: "惊悚片" } },
  { test: (t) => t.includes("家庭"), mapped: { typeId: 14, parent: "电影", sub: "家庭片" } },
  { test: (t) => t.includes("古装"), mapped: { typeId: 15, parent: "电影", sub: "古装片" } },
  { test: (t) => t.includes("历史"), mapped: { typeId: 16, parent: "电影", sub: "历史片" } },
  { test: (t) => t.includes("悬疑"), mapped: { typeId: 17, parent: "电影", sub: "悬疑片" } },
  { test: (t) => t.includes("犯罪"), mapped: { typeId: 18, parent: "电影", sub: "犯罪片" } },
  { test: (t) => t.includes("灾难"), mapped: { typeId: 19, parent: "电影", sub: "灾难片" } },
  { test: (t) => t.includes("纪录") || t.includes("记录"), mapped: { typeId: 20, parent: "电影", sub: "纪录片" } },
  { test: (t) => t.includes("短片") || t.includes("微电影"), mapped: { typeId: 21, parent: "电影", sub: "短片" } },
  { test: (t) => t.includes("电影") || t.includes("奇幻") || t.includes("武侠") || t.includes("冒险") || t.includes("歌舞"), mapped: { typeId: 1, parent: "电影", sub: "电影" } },
];

/**
 * 判断某上游条目是否应被排除（成人/敏感/解说噪音）
 */
export function shouldExcludeItem(item, providerKey = "ikun") {
  const typeId = Number(item.type_id || 0);
  if (providerKey === "ikun" && typeId === 56) {
    return true;
  }
  const typeName = String(item.type_name || "").trim();
  if (typeName) {
    const upper = typeName.toUpperCase();
    for (const kw of EXCLUDED_TYPE_NAME_KEYWORDS) {
      if (upper.includes(kw.toUpperCase())) return true;
    }
  }
  return false;
}

/**
 * 将任意上游的 (type_id, type_id_1, type_name) 归一化为 4KVM 统一分类
 */
export function normalizeCategory(item, providerKey = "ikun") {
  const rawTypeId = Number(item.type_id || 0);
  const typeName = String(item.type_name || "").trim();

  // iKun 走精确 ID 映射（100% 兼容历史数据）
  if (providerKey === "ikun" && IKUN_CATEGORY_MAP[rawTypeId]) {
    return IKUN_CATEGORY_MAP[rawTypeId];
  }

  // 非 iKun 上游按中文分类名规则映射，彻底屏蔽不同站 type_id 混乱问题
  if (typeName) {
    for (const rule of TYPE_NAME_RULES) {
      if (rule.test(typeName)) {
        return rule.mapped;
      }
    }
  }

  // 兜底：按 type_id_1 大类回退
  const pid = Number(item.type_id_1 || 0);
  if (pid === 1) return { typeId: 1, parent: "电影", sub: typeName || "电影" };
  if (pid === 2) return { typeId: 2, parent: "电视剧", sub: typeName || "电视剧" };
  if (pid === 3) return { typeId: 3, parent: "综艺", sub: typeName || "综艺" };
  if (pid === 4) return { typeId: 4, parent: "动漫", sub: typeName || "动漫" };

  return { typeId: 2, parent: "电视剧", sub: typeName || "电视剧" };
}

/**
 * 归一化片名，用于跨源精准匹配同一部影片（同时保留季数/数字，避免把第一季和第二季误合并）
 */
export function normalizeTitle(name) {
  if (!name) return "";
  let s = String(name).trim().toLowerCase();

  // 去除首尾常见的画质/语种标签括号（保留正常片名）
  const tagPattern =
    /[\[\【(（]\s*(国语|粤语|双语|中字|中英双字|蓝光|超清|高清|原画|抢先版|未删减|修复版|导演剪辑版|tc|ts|hd|bd|4k|1080p|720p)\s*[\]\】)）]/gi;
  s = s.replace(tagPattern, "");

  // 去除末尾孤立画质词
  s = s.replace(/\s*(hd中字|bd中字|tc抢先版|高清修复版|未删减版|国语中字|粤语中字)$/i, "");

  // 去除标点、空白符，保留中英文和数字（保留季数如 "2", "第二季"）
  s = s.replace(/[\s\-_·:：,，.。!！?？'"‘’“”《》<>()（）\[\]【】/\\~～—]+/g, "");
  return s;
}

/**
 * 合并并按优先级排序多线路 sources 数组
 * 保留已有其他上游线路，仅更新/追加当前上游线路
 */
export function mergePlaySources(existingSources, sourceConfig, newEpisodes) {
  const list = Array.isArray(existingSources) ? [...existingSources] : [];
  const nextEntry = {
    sourceName: sourceConfig.name,
    provider: sourceConfig.key,
    priority: sourceConfig.priority,
    episodes: newEpisodes,
  };

  const matchIdx = list.findIndex((s) => {
    if (!s) return false;
    if (s.provider && s.provider === sourceConfig.key) return true;
    if (s.sourceName === sourceConfig.name) return true;
    // 兼容历史未带 provider 字段的 iKun 线路
    if (sourceConfig.key === "ikun" && !s.provider && String(s.sourceName || "").includes("iKun")) {
      return true;
    }
    return false;
  });

  if (matchIdx !== -1) {
    list[matchIdx] = nextEntry;
  } else {
    list.push(nextEntry);
  }

  list.sort((a, b) => getSourcePriority(a) - getSourcePriority(b));
  return list;
}

/**
 * 从 remarks 字符串提取最大集数/期数，用于避免低集数源覆盖高集数源的状态提示
 */
export function extractEpisodeNumberFromRemarks(remarks) {
  if (!remarks) return 0;
  const str = String(remarks);
  const m = str.match(/(\d{1,4})\s*[集期话]/);
  if (m) return parseInt(m[1], 10);
  return 0;
}

/**
 * 计算多条线路中的最大集数
 */
export function getMaxEpisodeCount(sources) {
  if (!Array.isArray(sources) || sources.length === 0) return 0;
  return sources.reduce((max, s) => Math.max(max, Array.isArray(s?.episodes) ? s.episodes.length : 0), 0);
}
