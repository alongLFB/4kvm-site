# 4KVM 多源聚合片库采集与同步手册

`scripts/ingest-ikun-full.mjs` 与 `scripts/check-update.mjs` 已升级为**多上游资源站聚合引擎**，上游配置统一维护在 [`scripts/sources.config.mjs`](./sources.config.mjs)。

核心特性：
- **同片多线路自动合并**：通过 `vod_source_refs` + `douban_id` + 归一化片名/年份/大类，将多个上游的同一部影片自动聚合到同一条记录的 `sources` 数组中，前端播放页原生支持一键切换线路，**不产生重复卡片**。
- **自动提取 M3U8 直链**：自动拆分 `vod_play_from` / `vod_play_url` 中的 `$$$` 多组地址，过滤网页嵌入 share 链接，仅保留 `ArtPlayer` 可直接播放的 `.m3u8` 直链。
- **跨站分类归一化**：按各站中文分类名统一映射到 4KVM 标准分类体系，完全兼容前端筛选与 `GATED_CONFIG` 专区保护。
- **观看历史无损兼容**：`ikun` 优先级为 `1`（始终位于 `sources[0]`），已有用户的观看进度与收藏完全不受影响。

---

## 🌐 已接入上游资源站清单 (共 11 个)

| 优先级 | Key | 前端展示名称 | 分组 | 接口地址 |
| :---: | :--- | :--- | :---: | :--- |
| 1 | `ikun` | ⚡ iKun 国际专线 (1080P原画秒播) | `core` | `https://ikunzyapi.com/api.php/provide/vod/from/ikm3u8/at/json/` |
| 2 | `lzi` | 🚀 量子高清专线 (M3U8) | `core` | `https://cj.lziapi.com/api.php/provide/vod/` |
| 3 | `ffzy` | 🎬 非凡蓝光专线 (M3U8) | `core` | `https://cj.ffzyapi.com/api.php/provide/vod/` |
| 4 | `bfzy` | 🌪️ 暴风极速专线 (M3U8) | `core` | `https://bfzyapi.com/api.php/provide/vod/` |
| 5 | `1080zy` | 💎 1080优质高清专线 | `standard` | `https://api.1080zyku.com/inc/apijson.php` |
| 6 | `hongniu` | 🔥 红牛国内专线 (M3U8) | `standard` | `https://www.hongniuzy2.com/api.php/provide/vod/` |
| 7 | `zy360` | 🛡️ 360高速专线 (M3U8) | `standard` | `https://360zy.com/api.php/provide/vod/` |
| 8 | `guangsu` | ✨ 光速高清专线 (M3U8) | `standard` | `https://api.guangsuapi.com/api.php/provide/vod/` |
| 9 | `jszy` | ⚡ 极速高清专线 (M3U8) | `standard` | `https://jszyapi.com/api.php/provide/vod/` |
| 10 | `wujin` | 🌌 无尽综合专线 (M3U8) | `standard` | `https://api.wujinapi.com/api.php/provide/vod/` |
| 11 | `zuida` | 📦 最大资源专线 (M3U8) | `standard` | `https://api.zuidapi.com/api.php/provide/vod/` |

> 如需临时停用某个上游，可在 `.env` 中配置 `DISABLED_SOURCES=wujin,zuida`（无需改代码）。

---

## 🚀 常用命令速查

### 1. 日常增量追更（推荐，定时任务首选）
默认并发/顺序拉取**全部 11 个上游过去 24 小时**的新片与连载更新，自动合并线路并写入 [`scripts/UPDATE_LOG.md`](./UPDATE_LOG.md)：
```bash
npm run db:sync
# 等价于：
node scripts/ingest-ikun-full.mjs --sync --source all
```

只同步 4 大主力核心源（iKun + 量子 + 非凡 + 暴风，速度更快，GitHub Actions 每 12h 自动执行）：
```bash
npm run db:sync:core
```

周度全源汇总聚合（全部 11 源过去 7 天 / 168 小时，GitHub Actions 每周日凌晨 04:00 自动执行）：
```bash
npm run db:sync:weekly
```

自定义小时范围与指定源（例如拉取量子、非凡、1080 过去 72 小时更新）：
```bash
node scripts/ingest-ikun-full.mjs --hours 72 --source lzi,ffzy,1080zy
```

### 2. 全网 11 源按片名搜片 & 一键聚合补录 (`check-update.mjs`)
想找某部剧（或给已有剧补全多条高清线路），直接按片名搜索全部 11 个上游：
```bash
# 仅查看全网哪些源有收录、各有多少集
node scripts/check-update.mjs 我们的蓝调

# 一键将精确匹配的全部上游 M3U8 线路合并入库
node scripts/check-update.mjs 我们的蓝调 --sync

# 区分同片名翻拍版（按年份或地区筛选）
node scripts/check-update.mjs 我们的蓝调 --year 2026 --area 台湾 --sync

# 只查核心 4 大源并同步
node scripts/check-update.mjs 斗破苍穹年番 --source core --sync
```

### 3. 上游可用性与延迟探测
随时一键检测全部 11 个上游接口是否存活、延迟多少、M3U8 直链是否正常：
```bash
npm run db:probe
# 查看全部已配置源清单
npm run db:sources
```

### 4. 单源定向采集 / 断点续传
```bash
# 仅给现有库里的影片补充量子线路（不新增冷门旧片）
node scripts/ingest-ikun-full.mjs --source lzi --max-pages 50 --merge-only

# 从断点继续采集某个源
node scripts/ingest-ikun-full.mjs --source lzi --resume

# 仅同步 iKun 单个分类（如短剧 45）
node scripts/ingest-ikun-full.mjs --source ikun --type 45
```

---

## 📋 命令行参数一览 (`ingest-ikun-full.mjs`)

| 参数 | 说明 | 示例 |
| :--- | :--- | :--- |
| `--sync` / `--incremental` | 增量模式（默认过去 24 小时、默认 `--source all`） | `node scripts/ingest-ikun-full.mjs --sync` |
| `--source <sel>` | 指定上游：`all` / `core` / 单个或多个 key 逗号分隔 | `--source lzi,ffzy,bfzy` |
| `--hours <N>` | 拉取过去 N 小时内更新的影片 | `--hours 72 --source all` |
| `--merge-only` | 仅给本地已有影片挂载新线路，不新增未收录影片 | `--source lzi --merge-only` |
| `--max-pages <N>` | 限制每个源最多抓取页数（调试/抽样用） | `--source lzi --max-pages 3` |
| `--resume` | 从对应源的 `data/progress_<key>.json` 断点续传 | `--source lzi --resume` |
| `--probe` | 并发探测所有上游可用性、延迟与 M3U8 直链抽检 | `npm run db:probe` |
| `--list-sources` | 打印所有已配置上游源清单 | `npm run db:sources` |
| `--no-log` | 本次同步不写入 `scripts/UPDATE_LOG.md` | `--sync --no-log` |
| `--reset` | 清空数据表与断点并重新初始化（高危慎用） | `--reset --source ikun` |
