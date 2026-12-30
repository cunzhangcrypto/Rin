import { and, desc, eq, or } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { FEED_CATEGORIES, getFeedCategory } from "@rin/api";
import { getApp } from "./app-instance";
import { escapeHtml, markdownToHtml } from "../utils/markdown-html";
import { stripMarkdown, extractFaq } from "../utils/seo-markdown";
import { buildSnapshotKey } from "../utils/prerender-snapshot";
import { getStorageObject } from "../utils/storage";

const ROOT_FEED_PATTERN = /^\/(rss\.xml|atom\.xml|rss\.json|feed\.json|feed\.xml|sitemap-posts\.json)$/;
const APP_PUBLIC_ROUTE_PATTERN = /^\/(favicon)(?:\/|$)/;
const LEGACY_FEED_PATH_PATTERN = /^\/feed\/[^/]+$/;
const LEGACY_ARTICLE_PATH_PATTERN = /^\/article\/[^/]+$/;

// 美观的 404 页面（自包含 HTML，无需前端 JS）
const NOT_FOUND_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>404 - 页面不存在 | Web3村长</title>
<meta name="robots" content="noindex" />
<style>
  body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;background:#fafafa;color:#333;display:flex;align-items:center;justify-content:center;min-height:100vh}
  .box{text-align:center;padding:40px 24px}
  .code{font-size:96px;font-weight:800;color:#4f46e5;line-height:1;margin-bottom:16px}
  h1{font-size:22px;margin:0 0 12px}
  p{color:#888;font-size:15px;margin:0 0 32px}
  a.btn{display:inline-block;background:#4f46e5;color:#fff;text-decoration:none;padding:12px 32px;border-radius:8px;font-size:15px}
  a.btn:hover{background:#4338ca}
</style>
</head>
<body>
<div class="box">
  <div class="code">404</div>
  <h1>页面不存在或已删除</h1>
  <p>你访问的页面可能已被移动或删除，去首页看看吧</p>
  <a class="btn" href="/">返回首页</a>
</div>
</body>
</html>`;

const SKIP_SEO_ROUTES = new Set(["/login", "/callback", "/profile", "/user/github"]);

// 已知的 SPA 前端路由：这些页面真实存在（由前端渲染），未命中文章时返回 200 而非 404
function isKnownSpaRoute(pathname: string): boolean {
  return (
    pathname === "/timeline" ||
    pathname === "/moments" ||
    pathname.startsWith("/moments/") ||
    pathname === "/hashtags" ||
    pathname === "/consult" ||
    pathname.startsWith("/category/") ||
    pathname.startsWith("/hashtag/") ||
    pathname.startsWith("/search/") ||
    pathname.startsWith("/admin/")
  );
}

function isApiRequest(pathname: string) {
  return pathname.startsWith("/api/");
}

function rewriteApiRequest(request: Request) {
  const url = new URL(request.url);
  url.pathname = url.pathname.replace(/^\/api(?=\/|$)/, "") || "/";
  return new Request(url, request);
}

function isRootFeedRequest(pathname: string) {
  return ROOT_FEED_PATTERN.test(pathname);
}

function isAppPublicRoute(pathname: string) {
  return APP_PUBLIC_ROUTE_PATTERN.test(pathname);
}

function isStaticAssetRequest(pathname: string) {
  return /\.\w+$/.test(pathname);
}

async function tryServeAsset(request: Request, env: Env) {
  if (!env.ASSETS) {
    return null;
  }

  try {
    const asset = await env.ASSETS.fetch(request);
    if (asset.status === 200 || (asset.status >= 300 && asset.status < 400)) {
      return asset;
    }
  } catch {}

  return null;
}

async function serveSpaEntry(request: Request, env: Env) {
  if (!env.ASSETS) {
    return null;
  }

  try {
    const url = new URL(request.url);
    const indexRequest = new Request(new URL("/", url.origin), request);
    const indexResponse = await env.ASSETS.fetch(indexRequest);
    if (indexResponse.status === 200 || (indexResponse.status >= 300 && indexResponse.status < 400)) {
      return indexResponse;
    }
  } catch {}

  return null;
}

interface OgMeta {
  url?: string;
  image?: string;
  type?: string;
}

function injectMeta(html: string, title: string, description: string, structuredData?: string, og?: OgMeta) {
  let result = html;

  const escapedTitle = title.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const escapedDesc = description.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  result = result.replace(/<title>.*?<\/title>/, `<title>${escapedTitle}</title>`);

  result = result.replace(
    /<meta name="description" content=".*?"(\s*\/?)>/,
    `<meta name="description" content="${escapedDesc}"$1>`,
  );

  // Open Graph：逐页改写，让微信/Telegram/X 等分享爬虫拿到当前页面的标题/描述
  result = result.replace(/<meta[^>]*property="og:title"[^>]*\/?>/, `<meta property="og:title" content="${escapedTitle}" />`);
  result = result.replace(
    /<meta[^>]*property="og:description"[^>]*\/?>/,
    `<meta property="og:description" content="${escapedDesc}" />`,
  );
  if (og?.url) {
    result = result.replace(/<meta[^>]*property="og:url"[^>]*\/?>/, `<meta property="og:url" content="${escapeHtml(og.url)}" />`);
  }
  if (og?.image) {
    result = result.replace(/<meta[^>]*property="og:image"[^>]*\/?>/, `<meta property="og:image" content="${escapeHtml(og.image)}" />`);
  }
  if (og?.type) {
    result = result.replace(/<meta[^>]*property="og:type"[^>]*\/?>/, `<meta property="og:type" content="${escapeHtml(og.type)}" />`);
  }

  if (structuredData) {
    const tag = `<script type="application/ld+json">${structuredData}</script>`;
    result = result.replace("</head>", `${tag}\n</head>`);
  }

  return result;
}

// 注入 <link rel="canonical">，消除「重复网页」问题：告诉搜索引擎当前页面的规范 URL
function injectCanonical(html: string, canonicalUrl: string): string {
  const withoutExisting = html.replace(/<link[^>]*rel=["']canonical["'][^>]*\/?>/i, "");
  return withoutExisting.replace("</head>", `<link rel="canonical" href="${escapeHtml(canonicalUrl)}" />\n</head>`);
}

// 站点规范域名：workers.dev / apex / 预览域名的 canonical 一律指向 www，
// 避免同一内容在不同 host 上各自 canonical 导致 Google 判为「重复网页」
const CANONICAL_ORIGIN = "https://www.cunzhangblog.com";

// 计算页面的规范 URL：首页归一化（page<=1 或无 page → /，page>1 → /?page=N），其余页面保留 pathname 去参数
function buildCanonicalUrl(pathname: string, url: URL): string {
  if (pathname === "/") {
    const pageNum = parseInt(url.searchParams.get("page") || "", 10);
    if (Number.isFinite(pageNum) && pageNum > 1) {
      return `${CANONICAL_ORIGIN}/?page=${pageNum}`;
    }
    return `${CANONICAL_ORIGIN}/`;
  }
  return `${CANONICAL_ORIGIN}${pathname}`;
}

// 低价值动态页：内容由前端 JS 渲染，服务端返回的是相同空壳，禁止索引避免 Google 判为重复网页
function shouldNoindex(pathname: string): boolean {
  return (
    pathname.startsWith("/hashtag/") ||
    pathname.startsWith("/search/") ||
    pathname === "/hashtags" ||
    pathname === "/timeline" ||
    pathname === "/moments" ||
    pathname.startsWith("/moments/") ||
    pathname.startsWith("/admin/")
  );
}

function injectRobots(html: string, noindex: boolean): string {
  if (!noindex) {
    return html;
  }
  const withoutExisting = html.replace(/<meta[^>]*name=["']robots["'][^>]*\/?>/i, "");
  return withoutExisting.replace("</head>", `<meta name="robots" content="noindex,follow" />\n</head>`);
}

// 预渲染：把文章列表渲染为静态 HTML 卡片（标题+摘要+链接），注入 SPA 壳供 AI 抓取器读取
function renderFeedCards(
  items: { id: number; title: string; summary: string; alias: string | null }[],
): string {
  const cards = items.map((item) => {
    const href = item.alias ? `/${item.alias}` : `/feed/${item.id}`;
    return `<article class="prerender-card"><h2><a href="${escapeHtml(href)}">${escapeHtml(item.title || "")}</a></h2><p>${escapeHtml(item.summary || "")}</p></article>`;
  });
  return `<div class="prerender-list">${cards.join("")}</div>`;
}

// 预渲染：首页热门标签导航（标签名+跳转链接），供 AI/社交爬虫直接读取标签入口
function renderHotCategories(tags: { name: string; feeds: number }[]): string {
  if (tags.length === 0) {
    return "";
  }
  const links = tags
    .map(
      (tag) =>
        `<a class="text-sm font-normal rounded-full px-3 py-1 bg-neutral-100 dark:bg-neutral-800 text-neutral-600 dark:text-neutral-300 hover:bg-theme hover:text-white transition-colors" href="/hashtag/${encodeURIComponent(tag.name)}">${escapeHtml(tag.name)}</a>`,
    )
    .join("");
  return `<div class="wauto flex flex-row flex-wrap items-center gap-2 mt-4"><span class="text-sm text-neutral-500 font-normal shrink-0">热门标签</span>${links}</div>`;
}

// 预渲染：首页栏目导航（栏目名+图标+跳转链接），供 AI/社交爬虫直接读取分类入口
function renderCategoryNav(): string {
  const links = FEED_CATEGORIES.map(
    (category) =>
      `<a class="text-sm font-normal rounded-full px-3 py-1 text-white" style="background-color:${category.color}" href="/category/${category.key}">${escapeHtml(category.name)}</a>`,
  ).join("");
  return `<div class="wauto flex flex-row flex-wrap items-center gap-2 mt-4"><span class="text-sm text-neutral-500 font-normal shrink-0">分类</span>${links}</div>`;
}

// 预渲染：把渲染好的正文/列表 HTML 注入 <div id="root">，React 挂载时会自动替换
function injectBody(html: string, bodyHtml: string): string {
  if (!bodyHtml) {
    return html;
  }
  return html.replace('<div id="root"></div>', `<div id="root">${bodyHtml}</div>`);
}

// 预渲染静态 footer：注入到 #root 供 AI 抓取读取（与浏览器渲染的 Footer 内容一致，React 挂载时会被替换）
const STATIC_FOOTER_HTML = `
<footer class="prerender-footer" style="text-align:center;padding:24px 16px;color:#666;font-size:14px;line-height:1.8">
  <p>Web3村长是一个面向中文互联网用户，分享AI工具、技术实操与变现方法的技术博客</p>
  <p>© 2026 Web3村长 <a href="/privacy" style="color:#4f46e5">隐私政策</a> | <a href="/terms" style="color:#4f46e5">服务条款</a> | <a href="/rss.xml" style="color:#4f46e5">RSS</a> | <a href="mailto:cunzhang@czlab.dev" style="color:#4f46e5">合作：cunzhang@czlab.dev</a></p>
</footer>`;

// 旧版 /feed/:id 与 /article/:slug 链接：若文章有别名，301 重定向到根路径别名，统一用别名 URL
async function tryRedirectLegacyPath(request: Request, env: Env, prefix: string): Promise<Response | null> {
  const url = new URL(request.url);
  if (!env.DB) return null;

  const schema = await import("../db/schema");
  const db = drizzle(env.DB, { schema });
  const id = url.pathname.replace(new RegExp(`^\\/${prefix}\\/`), "");
  const id_num = parseInt(id);

  try {
    const feed = await db.query.feeds.findFirst({
      where: or(eq(schema.feeds.id, id_num), eq(schema.feeds.alias, id)),
      columns: { alias: true },
    });

    if (feed?.alias && `/${feed.alias}` !== url.pathname) {
      return Response.redirect(`${url.origin}/${feed.alias}`, 301);
    }
  } catch {}

  return null;
}

async function serveInjectedSpaEntry(request: Request, env: Env): Promise<Response | null> {
  if (!env.ASSETS || !env.DB) {
    return serveSpaEntry(request, env);
  }

  const url = new URL(request.url);
  const pathname = url.pathname;

  // 首页参数变体归一化：/?type=normal&page=1 等 301 到 /，/?page=N（N>1）归一为 /?page=N（剥离 type 等其他参数）
  if (pathname === "/" && (url.searchParams.has("page") || url.searchParams.has("type"))) {
    const pageNum = parseInt(url.searchParams.get("page") || "", 10);
    const target =
      url.searchParams.has("page") && Number.isFinite(pageNum) && pageNum > 1 ? `/?page=${pageNum}` : "/";
    if (`${url.pathname}${url.search}` !== target) {
      return Response.redirect(`${url.origin}${target}`, 301);
    }
  }

  // 结尾斜杠归一化：/alias/ 301 到 /alias，避免带斜杠的外链命中 404 被 Google 记为坏链
  if (pathname.length > 1 && pathname.endsWith("/")) {
    const normalized = `${url.origin}${pathname.replace(/\/+$/, "")}${url.search}`;
    return Response.redirect(normalized, 301);
  }

  if (SKIP_SEO_ROUTES.has(pathname)) {
    return serveSpaEntry(request, env);
  }

  // 优先返回预渲染快照（seo-render 生成的完整渲染 HTML，与浏览器结果一致）；
  // 未命中则回落实时直出
  const canonicalUrl = buildCanonicalUrl(pathname, url);
  try {
    if (env.R2_BUCKET || env.S3_ENDPOINT) {
      const snapshotKey = buildSnapshotKey(env, url);
      const snapshot = await getStorageObject(env, snapshotKey);
      if (snapshot) {
        // 快照也注入 canonical / noindex，保证规范 URL 与索引策略一致
        const snapshotHtml = await snapshot.text();
        return new Response(injectRobots(injectCanonical(snapshotHtml, canonicalUrl), shouldNoindex(pathname)), {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
    }
  } catch {}

  const indexResponse = await serveSpaEntry(request, env);
  if (!indexResponse) {
    return null;
  }

  const html = await indexResponse.text();
  const alias = pathname.replace(/^\//, "");
  const schema = await import("../db/schema");
  const db = drizzle(env.DB, { schema });
  const siteName = "Web3村长";

  let title = `${siteName} | AI工具、技术实操、网络媒体运营 - 探索技术出海与变现`;
  let description = "面向中文互联网用户，分享AI工具、技术实操与变现方法的技术博客";
  let structuredData: string | undefined;
  let ogUrl: string | undefined;
  let ogImage: string | undefined;
  let ogType: string | undefined;
  let bodyHtml = "";

  // 预渲染首页：当前页的已发布文章卡片（标题+摘要+链接），与客户端默认 pageSize 对齐
  if (pathname === "/") {
    const pageNum = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1);
    if (pageNum > 1) {
      title = `第 ${pageNum} 页 - ${siteName}`;
      description = `Web3村长文章列表第 ${pageNum} 页，分享AI工具、技术实操与变现方法。`;
      ogUrl = `https://www.cunzhangblog.com/?page=${pageNum}`;
      ogType = "website";
    }
    try {
      const list = await db.query.feeds.findMany({
        where: and(eq(schema.feeds.draft, 0), eq(schema.feeds.listed, 1)),
        columns: { id: true, title: true, summary: true, alias: true, content: true },
        orderBy: [desc(schema.feeds.top), desc(schema.feeds.createdAt), desc(schema.feeds.updatedAt)],
        limit: 8,
        offset: (pageNum - 1) * 8,
      });
      bodyHtml = renderFeedCards(list.map((f: any) => ({
        id: f.id,
        title: f.title,
        alias: f.alias,
        summary: f.summary && f.summary.length > 0 ? f.summary : (f.content || "").slice(0, 100),
      })));

      // 预渲染首页栏目导航：6 个固定栏目入口，与客户端首页顺序一致
      bodyHtml += renderCategoryNav();

      // 预渲染首页热门标签导航：取文章关联数最多的 8 个标签，与客户端 client.tag.list() 逻辑保持一致
      const tagList = await db.query.hashtags.findMany({
        with: { feeds: { columns: { feedId: true } } },
      });
      const hotCategories = (tagList as any[])
        .map((tag: any) => ({ name: tag.name, feeds: tag.feeds.length }))
        .filter((tag) => tag.feeds > 0)
        .sort((a, b) => b.feeds - a.feeds)
        .slice(0, 8);
      bodyHtml += renderHotCategories(hotCategories);
    } catch (error) {
      console.error("[prerender-home]", error);
    }
  } else if (pathname === "/consult") {
    title = `付费咨询 - ${siteName}`;
    description = "技术问题搞不定？找村长帮你！VPS / 网络配置、AI 工具使用、网站 / Cloudflare 等问题的一对一付费咨询。";
    ogUrl = `https://www.cunzhangblog.com/consult`;
    ogType = "website";
  } else if (pathname.startsWith("/category/") && pathname.length > "/category/".length) {
    const key = pathname.substring("/category/".length);
    const category = getFeedCategory(key);
    if (category) {
      title = `${category.name} - ${siteName}`;
      description = `${category.name}栏目下的全部文章，按时间轴排列，标题后显示播放量。`;
      ogUrl = `https://www.cunzhangblog.com/category/${key}`;
      ogType = "website";
    }
  } else if (pathname.startsWith("/moments/") && pathname.length > "/moments/".length) {
    // 动态详情页服务端 OG 注入：/moments/:id
    // 微信/QQ/Telegram 等分享爬虫不执行 JS，无法读到客户端 react-helmet 注入的 meta，
    // 必须在服务端把动态内容写回 HTML head，才能渲染出带标题+描述+配图的分享卡片。
    const idStr = pathname.substring("/moments/".length);
    const idNum = parseInt(idStr, 10);
    if (Number.isFinite(idNum) && idNum > 0) {
      try {
        const moment = await db.query.moments.findFirst({
          where: eq(schema.moments.id, idNum),
          columns: { id: true, content: true, createdAt: true },
        });
        if (moment) {
          const momentPreview = String(moment.content || "")
            .replace(/[#>*`\[\]()!]/g, "")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 120);
          title = `${siteName} · 动态 ${moment.id}`;
          if (momentPreview) description = momentPreview;
          ogUrl = `https://www.cunzhangblog.com/moments/${moment.id}`;
          ogType = "article";
          ogImage = "https://www.cunzhangblog.com/og-image-v2.png";
        }
      } catch (error) {
        console.error("[prerender-moment]", error);
      }
    }
  }

  if (alias) {
    let feedFound = false;
    try {
      // 页面型文章（隐私政策 / 服务条款等）即使未列入文章列表（listed=0、ai_visible=0）
      // 也允许被爬虫访问渲染，否则 Google 等抓取 /privacy、/terms 会得到真 404。
      const isPageAlias = alias === "privacy" || alias === "terms";
      const feed = await db.query.feeds.findFirst({
        where: isPageAlias
          ? and(eq(schema.feeds.alias, alias), eq(schema.feeds.draft, 0))
          : and(eq(schema.feeds.alias, alias), eq(schema.feeds.draft, 0), or(eq(schema.feeds.listed, 1), eq(schema.feeds.ai_visible, 1))),
        columns: { id: true, title: true, content: true, summary: true, ai_summary: true, createdAt: true, updatedAt: true },
        with: {
          user: { columns: { username: true } },
          hashtags: { columns: {}, with: { hashtag: { columns: { name: true } } } },
        },
      });

      if (feed) {
        feedFound = true;
        const feedTitle = feed.title || "未命名";
        // 描述优先用人工摘要 / AI 摘要，避免把 markdown 语法（##、|、链接）混入 SEO description
        const summaryText = feed.summary?.trim() || feed.ai_summary?.trim() || "";
        const rawDesc = summaryText || stripMarkdown(feed.content || "").substring(0, 200);
        title = `${feedTitle} - ${siteName}`;
        if (rawDesc) description = rawDesc;
        const tags = feed.hashtags.map((h: any) => h.hashtag.name);
        const firstTag = tags.length > 0 ? tags[0] : "";
        const feedUrl = `https://www.cunzhangblog.com/${alias}`;

        // Extract first image from markdown content
        let feedImage = "";
        const imgMatch = /!\[.*?\]\((\S+?)(?:\s+"[^"]*")?\)/.exec(feed.content || "");
        if (imgMatch) {
          const rawUrl = imgMatch[1].split("#")[0];
          feedImage = rawUrl.startsWith("http") ? rawUrl : `https://www.cunzhangblog.com${rawUrl.startsWith("/") ? "" : "/"}${rawUrl}`;
        }

        // OG 逐页：分享到微信/Telegram/X 等平台的卡片标题、描述、配图取当前文章
        ogUrl = feedUrl;
        ogImage = feedImage || "https://www.cunzhangblog.com/og-image-v2.png";
        ogType = "article";

        const graph: any[] = [
          {
            "@type": "BlogPosting",
            "@id": `${feedUrl}#article`,
            url: feedUrl,
            headline: feedTitle,
            description: rawDesc || description,
            image: [feedImage || "https://www.cunzhangblog.com/logo.png"],
            datePublished: feed.createdAt,
            dateModified: feed.updatedAt,
            author: { "@id": "https://www.cunzhangblog.com/#person" },
            publisher: { "@id": "https://www.cunzhangblog.com/#organization" },
            mainEntityOfPage: {
              "@type": "WebPage",
              "@id": feedUrl,
            },
            articleSection: firstTag,
            wordCount: (feed.content || "").length,
            keywords: tags,
          },
        ];

        // 文章级 FAQPage 结构化数据：解析正文 FAQ 小节，便于 Google/AI 引擎摘录
        try {
          const faqItems = extractFaq(feed.content || "");
          if (faqItems.length > 0) {
            graph.push({
              "@type": "FAQPage",
              mainEntity: faqItems.map(({ q, a }) => ({
                "@type": "Question",
                name: q,
                acceptedAnswer: { "@type": "Answer", text: a },
              })),
            });
          }
        } catch (error) {
          console.error("[prerender-faq]", error);
        }

        structuredData = JSON.stringify({ "@context": "https://schema.org", "@graph": graph });

        // 预渲染文章正文（markdown → HTML）
        // 正文最前面补 H1 标题：不执行 JS 的爬虫（如百度）也能拿到页面主标题
        // React 挂载后会整体替换 #root 内容，不影响前端展示
        let articleBody = "";
        if (feed.content) {
          try {
            articleBody = await markdownToHtml(feed.content);
          } catch (error) {
            console.error("[prerender-article]", error);
          }
        }
        bodyHtml = `<article class="prerender-article"><h1>${escapeHtml(feedTitle)}</h1>${articleBody}</article>`;
      }
    } catch (error) {
      console.error("[prerender-alias]", error);
      feedFound = true; // 查询异常时保守返回 200，避免正常页面误判 404
    }

    // 文章不存在且非已知 SPA 路由 → 真 404（消除软 404，便于搜索引擎清理失效索引）
    if (!feedFound && !isKnownSpaRoute(pathname)) {
      return new Response(NOT_FOUND_HTML, {
        status: 404,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
  }

  const modifiedHtml = injectMeta(html, title, description, structuredData, { url: ogUrl, image: ogImage, type: ogType });
  const finalHtml = injectBody(modifiedHtml, bodyHtml + STATIC_FOOTER_HTML);
  return new Response(injectRobots(injectCanonical(finalHtml, canonicalUrl), shouldNoindex(pathname)), {
    status: indexResponse.status,
    statusText: indexResponse.statusText,
    headers: indexResponse.headers,
  });
}

export async function handleFetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const pathname = url.pathname;

  if (isRootFeedRequest(pathname)) {
    return getApp().fetch(request, env, ctx);
  }

  if (isApiRequest(pathname)) {
    return getApp().fetch(rewriteApiRequest(request), env, ctx);
  }

  if (isAppPublicRoute(pathname)) {
    return getApp().fetch(request, env, ctx);
  }

  if (isStaticAssetRequest(pathname)) {
    const asset = await tryServeAsset(request, env);
    if (asset) {
      return asset;
    }
  }

  // 旧版 /feed/:id（数字或别名）链接：有别名则 301 到根路径别名
  if (LEGACY_FEED_PATH_PATTERN.test(pathname)) {
    const legacyRedirect = await tryRedirectLegacyPath(request, env, "feed");
    if (legacyRedirect) {
      return legacyRedirect;
    }
  }

  // 旧版 /article/:slug 链接：有别名则 301 到根路径别名，避免老外链成为孤儿/死链
  if (LEGACY_ARTICLE_PATH_PATTERN.test(pathname)) {
    const legacyRedirect = await tryRedirectLegacyPath(request, env, "article");
    if (legacyRedirect) {
      return legacyRedirect;
    }
  }

  const indexResponse = await serveInjectedSpaEntry(request, env);
  if (indexResponse) {
    return indexResponse;
  }

  return new Response("Hi", { status: 200 });
}
