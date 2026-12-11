import { and, asc, count, desc, eq, gt, inArray, like, lt, ne, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { FEED_CATEGORIES, isFeedCategoryKey } from "@rin/api";
import type { CacheImpl, DB, Variables } from "../core/hono-types";
import { profileAsync } from "../core/server-timing";
import { feeds, moments, visits, visitStats } from "../db/schema";
import { HyperLogLog } from "../utils/hyperloglog";
import { extractImageWithMetadata } from "../utils/image";
import { syncFeedAISummaryQueueState } from "./feed-ai-summary";
import { bindTagToPost } from "./tag";
import { clearFeedCache } from "./clear-feed-cache";
export { clearFeedCache } from "./clear-feed-cache";
import { clearPrerenderSnapshots } from "../utils/prerender-snapshot";

// 清预渲染快照（失败不影响发文流程）
async function clearPrerender(env: Env, paths: (string | null | undefined)[]) {
  try {
    await clearPrerenderSnapshots(env, paths);
  } catch {}
}

// 栏目 key 以「,key1,key2,」形式存储，便于用 LIKE '%,key,%' 精确匹配，避免 ai 命中 domain
function serializeCategories(input: unknown): string {
    const values = Array.isArray(input)
        ? input
        : typeof input === "string"
            ? input.split(",")
            : [];
    const keys = Array.from(new Set(values.map((item) => String(item).trim()).filter(isFeedCategoryKey)));
    return keys.length > 0 ? `,${keys.join(",")},` : "";
}

function parseCategories(raw: string | null | undefined): string[] {
    return (raw || "").split(",").filter(isFeedCategoryKey);
}

// Lazy-loaded modules for WordPress import
let XMLParser: any;
let html2md: any;

async function initWPModules() {
    if (!XMLParser) {
        const fxp = await import("fast-xml-parser");
        XMLParser = fxp.XMLParser;
    }
    if (!html2md) {
        const h2m = await import("html-to-md");
        html2md = h2m.default;
    }
}

// 北京时区日期 key（yyyy-mm-dd），轮换按这个日期切换
export function shanghaiTodayKey(now: Date = new Date()): string {
    return now.toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
}

// 按天在候选列表中轮换：同一天固定同一篇，第二天切到下一篇
export function pickDailyFeatured<T>(items: T[], dayKey: string): T | null {
    if (items.length === 0) return null;
    const dayIndex = Math.floor(Date.parse(`${dayKey}T00:00:00Z`) / 86400000);
    if (!Number.isFinite(dayIndex)) return items[0];
    const index = ((dayIndex % items.length) + items.length) % items.length;
    return items[index];
}

// 查询一页公开/私有文章列表（不缓存），供列表接口与发布后预填复用
async function buildFeedListData(
    db: DB,
    type: string | undefined,
    page_num: number,
    limit_num: number,
    withSensitive: boolean,
) {
    const where = type === 'draft'
        ? eq(feeds.draft, 1)
        : type === 'unlisted'
            ? and(eq(feeds.draft, 0), eq(feeds.listed, 0))
            : type === 'recommend'
                ? and(eq(feeds.draft, 0), eq(feeds.recommended, 1))
                : and(eq(feeds.draft, 0), eq(feeds.listed, 1));

    const size = await db.select({ count: count() }).from(feeds).where(where);

    if (size[0].count === 0) {
        return { size: 0, data: [], hasNext: false };
    }

    const feed_list = (await db.query.feeds.findMany({
        where,
        columns: withSensitive ? undefined : { draft: false, listed: false },
        with: {
            hashtags: {
                columns: {},
                with: {
                    hashtag: { columns: { id: true, name: true } }
                }
            },
            user: { columns: { id: true, username: true, avatar: true } }
        },
        orderBy: type === 'recommend'
            ? [asc(feeds.recommendOrder), desc(feeds.createdAt)]
            : [desc(feeds.top), desc(feeds.createdAt), desc(feeds.updatedAt)],
        offset: page_num * limit_num,
        limit: limit_num + 1,
    })).map(({ content, hashtags, summary, ...other }: any) => {
        const avatar = extractImageWithMetadata(content);
        return {
            summary: summary.length > 0 ? summary : content.length > 100 ? content.slice(0, 100) : content,
            hashtags: hashtags.map(({ hashtag }: any) => hashtag),
            avatar,
            ...other
        };
    });

    let hasNext = false;
    if (feed_list.length === limit_num + 1) {
        feed_list.pop();
        hasNext = true;
    }

    return { size: size[0].count, data: feed_list, hasNext };
}

// 发布/更新/删除/置顶后：重算所有公开分页并写入 KV，保证新内容首个访客也秒开
async function prewarmFeedListCache(db: DB, cache: CacheImpl) {
    const where = and(eq(feeds.draft, 0), eq(feeds.listed, 1));
    const totalSize = await db.select({ count: count() }).from(feeds).where(where);
    const limit = 20;
    const totalPages = Math.max(1, Math.ceil((totalSize[0].count || 0) / limit));

    await Promise.all(Array.from({ length: totalPages }, (_, i) => {
        const page_num = i;
        return buildFeedListData(db, undefined, page_num, limit, false)
            .then((data) => cache.set(`feeds_undefined_${page_num}_${limit}`, data));
    }));
}

export function FeedService(): Hono<{
    Bindings: Env;
    Variables: Variables;
}> {
    const app = new Hono<{
        Bindings: Env;
        Variables: Variables;
    }>();

    // GET /feed - List feeds
    app.get('/', async (c) => {
        const db = c.get('db');
        const cache = c.get('cache');
        const admin = c.get('admin');
        const page = c.req.query('page');
        const limit = c.req.query('limit');
        const type = c.req.query('type');

        if ((type === 'draft' || type === 'unlisted' || type === 'recommend') && !admin) {
            return c.text('Permission denied', 403);
        }

        const page_num = (page ? parseInt(page) > 0 ? parseInt(page) : 1 : 1) - 1;
        const limit_num = limit ? parseInt(limit) > 50 ? 50 : parseInt(limit) : 20;
        const cacheKey = `feeds_${type}_${page_num}_${limit_num}`;

        // draft/unlisted/recommend 仅管理员可见，不缓存；公开列表走 KV 缓存
        const data = type === 'draft' || type === 'unlisted' || type === 'recommend'
            ? await buildFeedListData(db, type, page_num, limit_num, Boolean(admin))
            : await profileAsync(c, 'feed_list_cache_get', () => cache.getOrSet(cacheKey, () => buildFeedListData(db, type, page_num, limit_num, Boolean(admin))));

        // 公开只读列表允许边缘缓存（发布时 clearFeedCache 已清理 feeds_ 前缀）
        if (!admin && type !== 'draft' && type !== 'unlisted' && type !== 'recommend') {
            c.header('Cache-Control', 'public, max-age=600');
            c.header('CDN-Cache-Control', 'public, max-age=600');
        }
        return c.json(data);
    });

    // GET /feed/timeline
    app.get('/timeline', async (c) => {
        const db = c.get('db');
        const where = and(eq(feeds.draft, 0), eq(feeds.listed, 1));

        return c.json(await profileAsync(c, 'feed_timeline_db', () => db.query.feeds.findMany({
            where: where,
            columns: { id: true, title: true, alias: true, createdAt: true },
            orderBy: [desc(feeds.createdAt), desc(feeds.updatedAt)],
        })));
    });

    // GET /feed/recommend - 推荐阅读：不限制数量
    // 手动排序过（recommend_order > 0）的优先按顺序返回，其余推荐随机补齐
    // 按「北京时区日期」缓存 24 小时，一天内固定一批，第二天自动换新
    app.get('/recommend', async (c) => {
        const db = c.get('db');
        const cache = c.get('cache');
        const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
        const cacheKey = `recommend_${today}`;

        const data = await profileAsync(c, 'feed_recommend', () => cache.getOrSet(cacheKey, async () => {
            const ordered = await db.query.feeds.findMany({
                where: and(eq(feeds.draft, 0), eq(feeds.listed, 1), eq(feeds.recommended, 1), gt(feeds.recommendOrder, 0)),
                columns: { id: true, title: true, alias: true },
                orderBy: [asc(feeds.recommendOrder), desc(feeds.createdAt)],
            });
            // 未手动排序的推荐随机补齐，全部展示，不限制条数
            const rest = ordered.length > 0
                ? await db.query.feeds.findMany({
                    where: and(eq(feeds.draft, 0), eq(feeds.listed, 1), eq(feeds.recommended, 1), eq(feeds.recommendOrder, 0)),
                    columns: { id: true, title: true, alias: true },
                    orderBy: sql`RANDOM()`,
                })
                : await db.query.feeds.findMany({
                    where: and(eq(feeds.draft, 0), eq(feeds.listed, 1), eq(feeds.recommended, 1)),
                    columns: { id: true, title: true, alias: true },
                    orderBy: sql`RANDOM()`,
                });
            return [...ordered, ...rest];
        }));

        return c.json(data);
    });

    // GET /feed/featured - 首页第二排固定位
    // 勾选了「首页轮换推荐」的文章进入候选池，按北京日期每天轮换一篇，同一天固定不变
    app.get('/featured', async (c) => {
        const db = c.get('db');
        const cache = c.get('cache');
        const today = shanghaiTodayKey();

        const data = await profileAsync(c, 'feed_featured', () => cache.getOrSet(`featured_${today}`, async () => {
            const rows = await db.query.feeds.findMany({
                where: and(eq(feeds.draft, 0), eq(feeds.listed, 1), eq(feeds.featured, 1)),
                with: {
                    hashtags: {
                        columns: {},
                        with: {
                            hashtag: { columns: { id: true, name: true } }
                        }
                    },
                    user: { columns: { id: true, username: true, avatar: true } }
                },
                orderBy: [asc(feeds.id)],
            });

            const picked = pickDailyFeatured(rows, today) as any;
            if (!picked) return null;

            const { content, hashtags, summary, ...other } = picked;
            return {
                summary: summary.length > 0 ? summary : content.length > 100 ? content.slice(0, 100) : content,
                hashtags: hashtags.map(({ hashtag }: any) => hashtag),
                avatar: extractImageWithMetadata(content),
                ...other
            };
        }));

        // 允许边缘缓存：命中后不再进入 Worker，后台改动最多延迟 10 分钟生效
        c.header('Cache-Control', 'public, max-age=600');
        c.header('CDN-Cache-Control', 'public, max-age=600');
        return c.json(data ?? null);
    });

    // GET /feed/categories - 首页栏目列表（含文章数）
    app.get('/categories', async (c) => {
        const db = c.get('db');
        const rows = await profileAsync(c, 'feed_categories_db', () => db.query.feeds.findMany({
            where: and(eq(feeds.draft, 0), eq(feeds.listed, 1)),
            columns: { categories: true },
        }));
        const counts = new Map<string, number>();
        rows.forEach(({ categories }) => parseCategories(categories).forEach((key) => {
            counts.set(key, (counts.get(key) || 0) + 1);
        }));
        return c.json(FEED_CATEGORIES.map((item) => ({ ...item, count: counts.get(item.key) || 0 })));
    });

    // GET /feed/category/:key - 栏目文章列表（时间轴样式，含播放量）
    app.get('/category/:key', async (c) => {
        const key = c.req.param('key');
        if (!isFeedCategoryKey(key)) {
            return c.text('Not found', 404);
        }
        const db = c.get('db');
        const list = await profileAsync(c, 'feed_category_db', () => db.query.feeds.findMany({
            where: and(eq(feeds.draft, 0), eq(feeds.listed, 1), like(feeds.categories, `%,${key},%`)),
            columns: { id: true, title: true, alias: true, createdAt: true },
            orderBy: [desc(feeds.createdAt), desc(feeds.updatedAt)],
        }));
        const ids = list.map((item) => item.id);
        const stats = ids.length > 0
            ? await profileAsync(c, 'feed_category_stats', () => db.select({ feedId: visitStats.feedId, pv: visitStats.pv }).from(visitStats).where(inArray(visitStats.feedId, ids)))
            : [];
        const pvMap = new Map(stats.map((item) => [item.feedId, item.pv]));
        return c.json(list.map((item) => ({ ...item, pv: pvMap.get(item.id) || 0 })));
    });

    // POST /feed/recommend/order - 批量保存推荐阅读排序
    // 一次请求原子完成，避免逐条更新中途失败导致只保存了一部分
    app.post('/recommend/order', async (c) => {
        const db = c.get('db');
        const cache = c.get('cache');
        const env = c.get('env');
        const admin = c.get('admin');
        if (!admin) {
            return c.text('Permission denied', 403);
        }
        const body = await profileAsync(c, 'feed_recommend_order_parse', () => c.req.json());
        const ids = body?.ids;
        if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100) {
            return c.text('Bad request', 400);
        }
        const idNums = ids.map((v: any) => parseInt(v, 10));
        if (idNums.some((n: any) => !Number.isFinite(n))) {
            return c.text('Bad request', 400);
        }
        const now = new Date();
        await profileAsync(c, 'feed_recommend_order_db', () => db.batch(
            idNums.map((id: number, i: number) =>
                db.update(feeds).set({
                    listed: 1,
                    recommended: 1,
                    recommendOrder: i + 1,
                    updatedAt: now,
                }).where(eq(feeds.id, id)),
            ) as [any, ...any[]],
        ));
        await profileAsync(c, 'feed_recommend_order_cache_invalidate', () => clearFeedCache(cache, 0, null, null));
        await profileAsync(c, 'feed_recommend_order_prerender_invalidate', () => clearPrerender(env, ["/"]));
        return c.text('Updated');
    });
    app.post('/', async (c) => {
        const db = c.get('db');
        const cache = c.get('cache');
        const serverConfig = c.get('serverConfig');
        const env = c.get('env');
        const admin = c.get('admin');
        const uid = c.get('uid');
        const body = await profileAsync(c, 'feed_create_parse', () => c.req.json());
        const { title, alias, listed, content, summary, draft, tags, recommended, ai_visible, featured, createdAt, categories } = body;

        if (!admin) {
            return c.text('Permission denied', 403);
        }

        if (!title) {
            return c.text('Title is required', 400);
        }
        if (!content) {
            return c.text('Content is required', 400);
        }

        const exist = await profileAsync(c, 'feed_create_existing', () => db.query.feeds.findFirst({
            where: or(eq(feeds.title, title), eq(feeds.content, content))
        }));

        if (exist) {
            return c.text('Content already exists', 400);
        }

        const trimmedAlias = typeof alias === "string" ? alias.trim() : undefined;
        const normalizedAlias = trimmedAlias || undefined;

        if (normalizedAlias) {
            const aliasExist = await profileAsync(c, 'feed_create_alias_check', () => db.query.feeds.findFirst({
                where: eq(feeds.alias, normalizedAlias),
                columns: { id: true }
            }));

            if (aliasExist) {
                return c.text('别名已存在，请更换后重试', 400);
            }
        }

        const date = createdAt ? new Date(createdAt) : new Date();

        if (!uid) {
            return c.text('User ID is required', 400);
        }

        const result = await profileAsync(c, 'feed_create_insert', () => db.insert(feeds).values({
            title,
            content,
            summary,
            ai_summary: "",
            ai_summary_status: "idle",
            ai_summary_error: "",
            uid,
            alias: normalizedAlias,
            listed: listed ? 1 : 0,
            draft: draft ? 1 : 0,
            recommended: recommended ? 1 : 0,
            featured: featured ? 1 : 0,
            ai_visible: ai_visible ? 1 : 0,
            categories: serializeCategories(categories),
            createdAt: date,
            updatedAt: date
        }).returning({ insertedId: feeds.id }));

        await profileAsync(c, 'feed_create_tags', () => bindTagToPost(db, result[0].insertedId, tags));
        await profileAsync(c, 'feed_create_ai_queue', () => syncFeedAISummaryQueueState(db, serverConfig, env, result[0].insertedId, {
            draft: Boolean(draft),
            updatedAt: date,
            resetSummary: true,
        }));
        await profileAsync(c, 'feed_create_cache_invalidate', () => cache.deletePrefix('feeds_'));
        // 预填所有公开分页缓存，保证发布后首个访客也秒开
        await profileAsync(c, 'feed_create_cache_prewarm', () => prewarmFeedListCache(db, cache));
        // 清预渲染快照：首页立即回落实时直出，下次部署重爬补全完整版
        await profileAsync(c, 'feed_create_prerender_invalidate', () => clearPrerender(env, ["/"]));

        if (result.length === 0) {
            return c.text('Failed to insert', 500);
        } else {
            return c.json({ insertedId: result[0].insertedId, alias: normalizedAlias || null });
        }
    });

    // GET /feed/:id
    app.get('/:id', async (c) => {
        const db = c.get('db');
        const cache = c.get('cache');
        const clientConfig = c.get('clientConfig');
        const admin = c.get('admin');
        const uid = c.get('uid');
        const id = c.req.param('id');
        const cacheKey = `feed_${id}`;

        // 只有纯数字路径才按 id 匹配，否则按 alias 匹配
        // （避免数字开头的 alias 如 "3xui" 被 parseInt 误解析成 id，命中错误的文章）
        const isPureNumeric = /^\d+$/.test(id);
        const where = isPureNumeric
            ? eq(feeds.id, parseInt(id))
            : eq(feeds.alias, id);

        const feed = await profileAsync(c, 'feed_detail_cache_db', () => cache.getOrSet(cacheKey, () => db.query.feeds.findFirst({
            where: where,
            with: {
                hashtags: {
                    columns: {},
                    with: {
                        hashtag: { columns: { id: true, name: true } }
                    }
                },
                user: { columns: { id: true, username: true, avatar: true } }
            }
        })));

        if (!feed) {
            return c.text('Not found', 404);
        }

        if (feed.draft && feed.uid !== uid && !admin) {
            return c.text('Permission denied', 403);
        }

        const { hashtags, ...other } = feed;
        const hashtags_flatten = hashtags.map((f: any) => f.hashtag);

        // update visits using HyperLogLog for efficient UV estimation
        const enableVisit = await profileAsync(c, 'feed_detail_counter_flag', () => clientConfig.getOrDefault('counter.enabled', true));
        let pv = 0;
        let uv = 0;

        if (enableVisit) {
            const ip = c.req.header('cf-connecting-ip') || c.req.header('x-real-ip') || "UNK";
            const visitorKey = `${ip}`;

            // Get or create visit stats for this feed
            let stats = await profileAsync(c, 'feed_detail_stats_lookup', () => db.query.visitStats.findFirst({
                where: eq(visitStats.feedId, feed.id)
            }));

            if (!stats) {
                // Create new stats record
                await profileAsync(c, 'feed_detail_stats_insert', () => db.insert(visitStats).values({
                    feedId: feed.id,
                    pv: 1,
                    hllData: new HyperLogLog().serialize()
                }));
                pv = 1;
                uv = 1;
            } else {
                // Update existing stats
                const hll = new HyperLogLog(stats.hllData);
                hll.add(visitorKey);
                const newHllData = hll.serialize();
                const newPv = stats.pv + 1;

                await profileAsync(c, 'feed_detail_stats_update', () => db.update(visitStats)
                    .set({
                        pv: newPv,
                        hllData: newHllData,
                        updatedAt: new Date()
                    })
                    .where(eq(visitStats.feedId, feed.id)));

                pv = newPv;
                uv = Math.round(hll.count());
            }

            // Keep recording to visits table for backup/history
            await profileAsync(c, 'feed_detail_visit_insert', () => db.insert(visits).values({ feedId: feed.id, ip: ip }));
        }

        return c.json({ ...other, hashtags: hashtags_flatten, pv, uv });
    });

    // GET /feed/adjacent/:id
    app.get("/adjacent/:id", async (c) => {
        const db = c.get('db');
        const cache = c.get('cache');
        const id = c.req.param('id');
        let id_num: number;

        if (isNaN(parseInt(id))) {
            const aliasRecord = await profileAsync(c, 'feed_adjacent_alias_lookup', () => db.select({ id: feeds.id }).from(feeds).where(eq(feeds.alias, id)));
            if (aliasRecord.length === 0) {
                return c.text("Not found", 404);
            }
            id_num = aliasRecord[0].id;
        } else {
            id_num = parseInt(id);
        }

        const feed = await profileAsync(c, 'feed_adjacent_current', () => db.query.feeds.findFirst({
            where: eq(feeds.id, id_num),
            columns: { createdAt: true },
        }));

        if (!feed) {
            return c.text("Not found", 404);
        }

        const created_at = feed.createdAt;

        function formatAndCacheData(feed: any, feedDirection: "previous_feed" | "next_feed") {
            if (feed) {
                const hashtags_flatten = feed.hashtags.map((f: any) => f.hashtag);
                const summary = feed.summary.length > 0
                    ? feed.summary
                    : feed.content.length > 50
                        ? feed.content.slice(0, 50)
                        : feed.content;
                const cacheKey = `${feed.id}_${feedDirection}_${id_num}`;
                const cacheData = {
                    id: feed.id,
                    title: feed.title,
                    alias: feed.alias,
                    summary: summary,
                    hashtags: hashtags_flatten,
                    createdAt: feed.createdAt,
                    updatedAt: feed.updatedAt,
                };
                cache.set(cacheKey, cacheData);
                return cacheData;
            }
            return null;
        }

        const getPreviousFeed = async () => {
            const previousFeedCached = await profileAsync(c, 'feed_adjacent_prev_cache', () => cache.getBySuffix(`previous_feed_${id_num}`));
            if (previousFeedCached && previousFeedCached.length > 0) {
                return previousFeedCached[0];
            } else {
                const tempPreviousFeed = await profileAsync(c, 'feed_adjacent_prev_db', () => db.query.feeds.findFirst({
                    where: and(and(eq(feeds.draft, 0), eq(feeds.listed, 1)), lt(feeds.createdAt, created_at)),
                    orderBy: [desc(feeds.createdAt)],
                    with: {
                        hashtags: {
                            columns: {},
                            with: { hashtag: { columns: { id: true, name: true } } }
                        },
                        user: { columns: { id: true, username: true, avatar: true } }
                    },
                }));
                return formatAndCacheData(tempPreviousFeed, "previous_feed");
            }
        };

        const getNextFeed = async () => {
            const nextFeedCached = await profileAsync(c, 'feed_adjacent_next_cache', () => cache.getBySuffix(`next_feed_${id_num}`));
            if (nextFeedCached && nextFeedCached.length > 0) {
                return nextFeedCached[0];
            } else {
                const tempNextFeed = await profileAsync(c, 'feed_adjacent_next_db', () => db.query.feeds.findFirst({
                    where: and(and(eq(feeds.draft, 0), eq(feeds.listed, 1)), gt(feeds.createdAt, created_at)),
                    orderBy: [asc(feeds.createdAt)],
                    with: {
                        hashtags: {
                            columns: {},
                            with: { hashtag: { columns: { id: true, name: true } } }
                        },
                        user: { columns: { id: true, username: true, avatar: true } }
                    },
                }));
                return formatAndCacheData(tempNextFeed, "next_feed");
            }
        };

        const [previousFeed, nextFeed] = await Promise.all([getPreviousFeed(), getNextFeed()]);
        return c.json({ previousFeed, nextFeed });
    });

    // POST /feed/:id - Update feed
    app.post('/:id', async (c) => {
        const db = c.get('db');
        const cache = c.get('cache');
        const serverConfig = c.get('serverConfig');
        const env = c.get('env');
        const admin = c.get('admin');
        const uid = c.get('uid');
        const id = c.req.param('id');
        const body = await profileAsync(c, 'feed_update_parse', () => c.req.json());
        const { title, listed, content, summary, alias, draft, top, tags, recommended, recommend_order, ai_visible, featured, createdAt, categories } = body;

        const id_num = parseInt(id);
        const feed = await profileAsync(c, 'feed_update_lookup', () => db.query.feeds.findFirst({ where: eq(feeds.id, id_num) }));

        if (!feed) {
            return c.text('Not found', 404);
        }

        if (feed.uid !== uid && !admin) {
            return c.text('Permission denied', 403);
        }

        const trimmedAlias = typeof alias === "string" ? alias.trim() : undefined;
        const normalizedAlias = trimmedAlias === undefined ? undefined : (trimmedAlias || null);

        if (normalizedAlias) {
            const aliasExist = await profileAsync(c, 'feed_update_alias_check', () => db.query.feeds.findFirst({
                where: and(eq(feeds.alias, normalizedAlias), ne(feeds.id, id_num)),
                columns: { id: true }
            }));

            if (aliasExist) {
                return c.text('别名已存在，请更换后重试', 400);
            }
        }

        const contentChanged = content && content !== feed.content;
        const isDraft = draft !== undefined ? draft : (feed.draft === 1);
        const shouldQueueAISummary = (contentChanged && !isDraft) || (!isDraft && feed.draft === 1 && !feed.ai_summary);
        const updateTime = new Date();

        await profileAsync(c, 'feed_update_db', () => db.update(feeds).set({
            title,
            content,
            summary,
            ai_summary: shouldQueueAISummary ? "" : undefined,
            ai_summary_status: isDraft ? "idle" : undefined,
            ai_summary_error: shouldQueueAISummary || isDraft ? "" : undefined,
            alias: normalizedAlias,
            top,
            listed: listed === undefined ? undefined : listed ? 1 : 0,
            draft: draft === undefined ? undefined : draft ? 1 : 0,
            recommended: recommended === undefined ? undefined : recommended ? 1 : 0,
            featured: featured === undefined ? undefined : featured ? 1 : 0,
            recommendOrder: recommend_order === undefined ? undefined : Math.max(0, Math.floor(recommend_order)),
            ai_visible: ai_visible === undefined ? undefined : ai_visible ? 1 : 0,
            categories: categories === undefined ? undefined : serializeCategories(categories),
            createdAt: createdAt ? new Date(createdAt) : undefined,
            updatedAt: updateTime
        }).where(eq(feeds.id, id_num)));

        if (tags) {
            await profileAsync(c, 'feed_update_tags', () => bindTagToPost(db, id_num, tags));
        }

        if (shouldQueueAISummary || isDraft) {
            await profileAsync(c, 'feed_update_ai_queue', () => syncFeedAISummaryQueueState(db, serverConfig, env, id_num, {
                draft: Boolean(isDraft),
                updatedAt: updateTime,
                resetSummary: shouldQueueAISummary,
            }));
        }

        await profileAsync(c, 'feed_update_cache_invalidate', () => clearFeedCache(cache, id_num, feed.alias, alias || null));
        // 清预渲染快照：首页、旧/新别名文章页回落实时直出
        await profileAsync(c, 'feed_update_prerender_invalidate', () => clearPrerender(env, [
            "/",
            feed.alias ? `/${feed.alias}` : null,
            normalizedAlias ? `/${normalizedAlias}` : null,
        ]));
        await profileAsync(c, 'feed_update_cache_prewarm', () => prewarmFeedListCache(db, cache));
        return c.text('Updated');
    });

    // POST /feed/top/:id
    app.post('/top/:id', async (c) => {
        const db = c.get('db');
        const cache = c.get('cache');
        const env = c.get('env');
        const admin = c.get('admin');
        const uid = c.get('uid');
        const id = c.req.param('id');
        const body = await profileAsync(c, 'feed_top_parse', () => c.req.json());
        const { top } = body;

        const id_num = parseInt(id);
        const feed = await profileAsync(c, 'feed_top_lookup', () => db.query.feeds.findFirst({ where: eq(feeds.id, id_num) }));

        if (!feed) {
            return c.text('Not found', 404);
        }

        if (feed.uid !== uid && !admin) {
            return c.text('Permission denied', 403);
        }

        await profileAsync(c, 'feed_top_db', () => db.update(feeds).set({ top }).where(eq(feeds.id, feed.id)));
        await profileAsync(c, 'feed_top_cache_invalidate', () => clearFeedCache(cache, feed.id, null, null));
        await profileAsync(c, 'feed_top_cache_prewarm', () => prewarmFeedListCache(db, cache));
        // 置顶影响首页列表，清首页快照回落实时直出
        await profileAsync(c, 'feed_top_prerender_invalidate', () => clearPrerender(env, ["/"]));
        return c.text('Updated');
    });

    // DELETE /feed/:id
    app.delete('/:id', async (c) => {
        const db = c.get('db');
        const cache = c.get('cache');
        const env = c.get('env');
        const admin = c.get('admin');
        const uid = c.get('uid');
        const id = c.req.param('id');

        const id_num = parseInt(id);
        const feed = await profileAsync(c, 'feed_delete_lookup', () => db.query.feeds.findFirst({ where: eq(feeds.id, id_num) }));

        if (!feed) {
            return c.text('Not found', 404);
        }

        if (feed.uid !== uid && !admin) {
            return c.text('Permission denied', 403);
        }

        await profileAsync(c, 'feed_delete_db', () => db.delete(feeds).where(eq(feeds.id, id_num)));
        await profileAsync(c, 'feed_delete_cache_invalidate', () => clearFeedCache(cache, id_num, feed.alias, null));
        await profileAsync(c, 'feed_delete_cache_prewarm', () => prewarmFeedListCache(db, cache));
        // 清预渲染快照：首页、文章页回落实时直出
        await profileAsync(c, 'feed_delete_prerender_invalidate', () => clearPrerender(env, [
            "/",
            feed.alias ? `/${feed.alias}` : null,
        ]));
        return c.text('Deleted');
    });
    return app;
}

export function SearchService(): Hono<{
    Bindings: Env;
    Variables: Variables;
}> {
    const app = new Hono<{
        Bindings: Env;
        Variables: Variables;
    }>();

    // GET /search/:keyword
    app.get('/:keyword', async (c) => {
        const db = c.get('db');
        const cache = c.get('cache');
        const admin = c.get('admin');
        const page = c.req.query('page');
        const limit = c.req.query('limit');
        let keyword = c.req.param('keyword');

        keyword = decodeURI(keyword);
        const page_num = (page ? parseInt(page) > 0 ? parseInt(page) : 1 : 1) - 1;
        const limit_num = limit ? parseInt(limit) > 50 ? 50 : parseInt(limit) : 20;

        if (keyword === undefined || keyword.trim().length === 0) {
            return c.json({ size: 0, data: [], hasNext: false });
        }

        const cacheKey = `search_${keyword}`;
        const searchKeyword = `%${keyword}%`;
        const whereClause = or(
            like(feeds.title, searchKeyword),
            like(feeds.content, searchKeyword),
            like(feeds.summary, searchKeyword),
            like(feeds.alias, searchKeyword)
        );

        const feed_list = (await profileAsync(c, 'feed_search_cache_db', () => cache.getOrSet(cacheKey, () => db.query.feeds.findMany({
            where: admin ? whereClause : and(whereClause, eq(feeds.draft, 0)),
            columns: admin ? undefined : { draft: false, listed: false },
            with: {
                hashtags: {
                    columns: {},
                    with: { hashtag: { columns: { id: true, name: true } } }
                },
                user: { columns: { id: true, username: true, avatar: true } }
            },
            orderBy: [desc(feeds.createdAt), desc(feeds.updatedAt)],
        })))).map(({ content, hashtags, summary, ...other }: any) => {
            return {
                type: 'feed',
                summary: summary.length > 0 ? summary : content.length > 100 ? content.slice(0, 100) : content,
                hashtags: hashtags.map(({ hashtag }: any) => hashtag),
                ...other
            };
        });

        // 同时搜索动态（moments）内容：与文章合并展示，动态标记 type='moment'
        const moment_list = (await profileAsync(c, 'moment_search_db', () => db.query.moments.findMany({
            where: like(moments.content, searchKeyword),
            columns: { id: true, content: true, createdAt: true, updatedAt: true },
            with: {
                user: { columns: { id: true, username: true, avatar: true } }
            },
            orderBy: [desc(moments.createdAt), desc(moments.updatedAt)],
        }))).map((moment: any) => ({
            ...moment,
            type: 'moment',
            summary: String(moment.content || "").slice(0, 120),
        }));

        // 文章与动态合并，统一按创建时间倒序
        const merged = [...feed_list, ...moment_list].sort((a, b) => {
            const ta = new Date(a.createdAt).getTime();
            const tb = new Date(b.createdAt).getTime();
            return tb - ta;
        });

        if (merged.length <= page_num * limit_num) {
            return c.json({ size: merged.length, data: [], hasNext: false });
        } else if (merged.length <= page_num * limit_num + limit_num) {
            return c.json({ size: merged.length, data: merged.slice(page_num * limit_num), hasNext: false });
        } else {
            return c.json({
                size: merged.length,
                data: merged.slice(page_num * limit_num, page_num * limit_num + limit_num),
                hasNext: true
            });
        }
    });
    return app;
}


export function WordPressService(): Hono<{
    Bindings: Env;
    Variables: Variables;
}> {
    const app = new Hono<{
        Bindings: Env;
        Variables: Variables;
    }>();

    // POST /wp - WordPress import
    app.post('/', async (c) => {
        const db = c.get('db');
        const cache = c.get('cache');
        const admin = c.get('admin');
        const body = await profileAsync(c, 'wp_import_parse', () => c.req.parseBody());
        const data = body.data as File;

        if (!admin) {
            return c.text('Permission denied', 403);
        }

        if (!data) {
            return c.text('Data is required', 400);
        }

        // Initialize WordPress import modules lazily
        await profileAsync(c, 'wp_import_modules', () => initWPModules());

        const xml = await profileAsync(c, 'wp_import_read', () => data.text());
        const parser = new XMLParser();
        const result = await profileAsync(c, 'wp_import_xml_parse', () => parser.parse(xml));
        const items = result.rss.channel.item;

        if (!items) {
            return c.text('No items found', 404);
        }

        const feedItems: FeedItem[] = items?.map((item: any) => {
            const createdAt = new Date(item?.['wp:post_date']);
            const updatedAt = new Date(item?.['wp:post_modified']);
            const draft = item?.['wp:status'] !== 'publish';
            const contentHtml = item?.['content:encoded'];
            const content = html2md(contentHtml);
            const summary = content.length > 100 ? content.slice(0, 100) : content;
            let tags = item?.['category'];

            if (tags && Array.isArray(tags)) {
                tags = tags.map((tag: any) => tag + '');
            } else if (tags && typeof tags === 'string') {
                tags = [tags];
            }

            return {
                title: item.title,
                summary,
                content,
                draft,
                createdAt,
                updatedAt,
                tags
            };
        });

        let success = 0;
        let skipped = 0;
        let skippedList: { title: string, reason: string }[] = [];

        for (const item of feedItems) {
            if (!item.content) {
                skippedList.push({ title: item.title, reason: "no content" });
                skipped++;
                continue;
            }

            const exist = await profileAsync(c, 'wp_import_existing', () => db.query.feeds.findFirst({ where: eq(feeds.content, item.content) }));
            if (exist) {
                skippedList.push({ title: item.title, reason: "content exists" });
                skipped++;
                continue;
            }

            const result = await profileAsync(c, 'wp_import_insert', () => db.insert(feeds).values({
                title: item.title,
                content: item.content,
                summary: item.summary,
                uid: 1,
                listed: 1,
                draft: item.draft ? 1 : 0,
                createdAt: item.createdAt,
                updatedAt: item.updatedAt
            }).returning({ insertedId: feeds.id }));

            if (item.tags) {
                const tags = item.tags;
                await profileAsync(c, 'wp_import_tags', () => bindTagToPost(db, result[0].insertedId, tags));
            }
            success++;
        }

        await profileAsync(c, 'wp_import_cache_invalidate', () => cache.deletePrefix('feeds_'));
        return c.json({ success, skipped, skippedList });
    });
    return app;
}

type FeedItem = {
    title: string;
    summary: string;
    content: string;
    draft: boolean;
    createdAt: Date;
    updatedAt: Date;
    tags?: string[];
}

