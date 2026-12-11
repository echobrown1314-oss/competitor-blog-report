import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";

const ROOT = process.cwd();
const DATA_DIR = path.join(ROOT, "data");
const STATE_FILE = path.join(DATA_DIR, "effects-state.json");
const REPORT_FILE = path.join(DATA_DIR, "effects-report-latest.md");
const TIME_ZONE = "Asia/Shanghai";
const MEDIA_IO_EFFECTS = "https://www.media.io/ai/effect/";
const MEDIA_IO_HOME = "https://www.media.io/";
const MEDIA_IO_CHANGELOG = "https://www.media.io/whats-new.html";
const MAKEVIRAL_HOME = "https://www.makeviral.ai/";
const MAKEVIRAL_TEMPLATES = "https://www.makeviral.ai/templates?sort=new";
const MAKEVIRAL_BLOG = "https://www.makeviral.ai/blog";
const KAPWING_CATALOG = "https://www.kapwing.com/kai/explore";
const DREAMINA_SITEMAP = "https://dreamina.capcut.com/sitemap.xml";
const DISCOVERY_SOURCE_KEYS = new Set(["kapwing-templates", "dreamina-templates"]);
const DETAIL_PAGE_LIMIT = 25;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const TEMPLATE_SOURCE_KEYS = new Set(['mediaio-video', 'mediaio-image', 'makeviral-templates', ...DISCOVERY_SOURCE_KEYS]);

function parseEnv(text) {
  const env = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const separator = trimmed.indexOf("=");
    if (separator < 0) continue;
    const key = trimmed.slice(0, separator).trim();
    const value = trimmed.slice(separator + 1).trim().replace(/^['"]|['"]$/g, "");
    env[key] = value;
  }
  return env;
}

async function loadEnv() {
  try {
    const local = parseEnv(await fs.readFile(path.join(ROOT, ".env"), "utf8"));
    return { ...local, ...process.env };
  } catch {
    return process.env;
  }
}

async function ensureDataDir() {
  await fs.mkdir(DATA_DIR, { recursive: true });
}

async function loadState() {
  try {
    const parsed = JSON.parse(await fs.readFile(STATE_FILE, "utf8"));
    return {
      schemaVersion: 1,
      sources: parsed.sources && typeof parsed.sources === "object" ? parsed.sources : {},
      reported: parsed.reported && typeof parsed.reported === "object" ? parsed.reported : {},
      pending: Array.isArray(parsed.pending) ? parsed.pending : []
    };
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    return { schemaVersion: 1, sources: {}, reported: {}, pending: [] };
  }
}

async function saveState(state) {
  await fs.writeFile(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function normalizeText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function stableHash(value) {
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function dateTimeInBeijing(date) {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).format(date);
}

function beijingDate(date) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function publishedWithinWindow(value, now) {
  if (!value) return { fresh: false, precision: "unknown" };
  const raw = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const today = beijingDate(now);
    const yesterday = beijingDate(new Date(now.getTime() - WINDOW_MS));
    return { fresh: raw === today || raw === yesterday, precision: "day" };
  }

  const timestamp = Date.parse(raw);
  if (!Number.isFinite(timestamp)) return { fresh: false, precision: "unknown" };
  return {
    fresh: timestamp >= now.getTime() - WINDOW_MS && timestamp <= now.getTime() + 5 * 60 * 1000,
    precision: "time"
  };
}

function sourceInfo(sourceKey) {
  return {
    "mediaio-video": { name: "Media.io 视频特效", url: MEDIA_IO_EFFECTS },
    "mediaio-image": { name: "Media.io 图片特效", url: MEDIA_IO_EFFECTS },
    "mediaio-whats-new": { name: "Media.io 官网 What's New", url: MEDIA_IO_HOME },
    "mediaio-changelog": { name: "Media.io 版本更新记录", url: MEDIA_IO_CHANGELOG },
    "makeviral-templates": { name: "MakeViral 趋势模板", url: MAKEVIRAL_TEMPLATES },
    "kapwing-templates": { name: "Kapwing AI 模板", url: KAPWING_CATALOG },
    "dreamina-templates": { name: "Dreamina AI 玩法页", url: DREAMINA_SITEMAP },
    "makeviral-blog": { name: "MakeViral 官方博客", url: MAKEVIRAL_BLOG },
    "makeviral-features": { name: "MakeViral 工具/玩法入口", url: MAKEVIRAL_HOME }
  }[sourceKey] || { name: sourceKey, url: "" };
}

function normalizeEffectItems(items, category) {
  return items.map((item) => {
    const id = normalizeText(item.id);
    const name = normalizeText(item.name);
    const image = item.image ? new URL(item.image, MEDIA_IO_EFFECTS) : null;
    const imagePath = image ? `${image.origin}${image.pathname}` : "";
    const detailUrl = new URL("create", MEDIA_IO_EFFECTS);
    detailUrl.searchParams.set("uni_fun_code", id);
    return {
      id: `${category}:${id}`,
      name: name || id,
      url: detailUrl.toString(),
      category,
      signature: stableHash(`${name}\n${imagePath}`),
      detail: ""
    };
  }).filter((item) => item.id && item.name);
}

async function waitForEffects(page) {
  await page.waitForFunction(
    () => document.querySelectorAll(".effect-item[effect-id]").length > 0,
    null,
    { timeout: 25000 }
  );
}

async function clickMediaIoImageTab(page) {
  const imageTab = page.getByText(/^(?:(?:AI\s+)?Images?(?:\s+Effects?)?|Photos?(?:\s+Effects?)?)$/i).first();
  await imageTab.click({ timeout: 10000 });
}

async function scrapeMediaIo(context) {
  const page = await context.newPage();
  try {
    await page.goto(MEDIA_IO_EFFECTS, { waitUntil: "domcontentloaded", timeout: 30000 });
    await waitForEffects(page);
    const videoRaw = await page.evaluate(() => [...document.querySelectorAll(".effect-item[effect-id]")].map((element) => ({
      id: element.getAttribute("effect-id"),
      name: element.querySelector(".name")?.textContent?.trim() || "",
      image: element.querySelector("img")?.getAttribute("src") || ""
    })));

    await clickMediaIoImageTab(page);
    await waitForEffects(page);
    const imageRaw = await page.evaluate(() => [...document.querySelectorAll(".effect-item[effect-id]")].map((element) => ({
      id: element.getAttribute("effect-id"),
      name: element.querySelector(".name")?.textContent?.trim() || "",
      image: element.querySelector("img")?.getAttribute("src") || ""
    })));

    if (!videoRaw.length || !imageRaw.length) {
      throw new Error(`目录不完整（视频 ${videoRaw.length}，图片 ${imageRaw.length}）`);
    }
    return {
      "mediaio-video": normalizeEffectItems(videoRaw, "video"),
      "mediaio-image": normalizeEffectItems(imageRaw, "image")
    };
  } finally {
    await page.close().catch(() => {});
  }
}

async function scrapeMediaIoWhatsNew(context) {
  const page = await context.newPage();
  try {
    await page.goto(MEDIA_IO_HOME, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(() => document.querySelectorAll("#whats-new-discover a.whats-new-card").length > 0, null, { timeout: 20000 });
    return await page.evaluate(() => {
      const seen = new Set();
      return [...document.querySelectorAll("#whats-new-discover a.whats-new-card")].flatMap((anchor) => {
        const url = new URL(anchor.href, location.origin);
        const title = (anchor.querySelector("h3")?.innerText || "").replace(/\s+/g, " ").trim();
        const summary = (anchor.querySelector("p")?.innerText || "").replace(/\s+/g, " ").trim();
        const id = `${url.pathname}::${title.toLowerCase()}`;
        if (!title || seen.has(id)) return [];
        seen.add(id);
        return [{
          id,
          name: title,
          url: url.toString(),
          category: "homepage-whats-new",
          signatureText: `${title}\n${summary}`
        }];
      });
    }).then((items) => items.map((item) => ({ ...item, signature: stableHash(item.signatureText), detail: item.signatureText.split("\n")[1] || "" })));
  } finally {
    await page.close().catch(() => {});
  }
}

function normalizeMonthDay(monthName, day, year) {
  const month = new Map([
    ["january", "01"], ["february", "02"], ["march", "03"], ["april", "04"],
    ["may", "05"], ["june", "06"], ["july", "07"], ["august", "08"],
    ["september", "09"], ["october", "10"], ["november", "11"], ["december", "12"]
  ]).get(String(monthName).toLowerCase());
  if (!month || !year) return "";
  return `${year}-${month}-${String(day).padStart(2, "0")}`;
}

async function scrapeMediaIoChangelog(context) {
  const page = await context.newPage();
  try {
    await page.goto(MEDIA_IO_CHANGELOG, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(() => document.querySelectorAll(".system-box .row.justify-content-end h2").length > 0, null, { timeout: 20000 });
    const rawItems = await page.evaluate(() => [...document.querySelectorAll(".system-box .row.justify-content-end")].flatMap((row) => {
      const version = row.querySelector("h2")?.innerText?.trim() || "";
      const dateText = row.querySelector("h2")?.parentElement?.children[1]?.innerText?.trim() || "";
      const versionDate = dateText.match(/([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?/i);
      const year = (row.closest(".version-wrapper")?.innerText || "").match(/\b20\d{2}\b/)?.[0] || "";
      if (!version) return [];
      return [{
        id: version.toLowerCase().replace(/\s+/g, "-"),
        name: version,
        url: location.href,
        category: "release-note",
        publishedAt: versionDate && year ? `${versionDate[1]} ${versionDate[2]} ${year}` : "",
        signatureText: (row.innerText || "").replace(/\s+/g, " ").trim()
      }];
    }));
    return rawItems.map((item) => {
      const date = item.publishedAt.match(/^([A-Za-z]+)\s+(\d+)\s+(\d{4})$/);
      const publishedAt = date ? normalizeMonthDay(date[1], date[2], date[3]) : "";
      return {
        ...item,
        publishedAt,
        signature: stableHash(item.signatureText),
        detail: item.signatureText.replace(/^Version\s+\S+\s*/, "").slice(0, 700)
      };
    });
  } finally {
    await page.close().catch(() => {});
  }
}

async function scrapeMakeViralTemplates(context) {
  const page = await context.newPage();
  try {
    await page.goto(MAKEVIRAL_TEMPLATES, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(
      () => document.querySelectorAll("#templates a[href]").length > 0,
      null,
      { timeout: 25000 }
    );
    const items = await page.evaluate(() => {
      const root = document.querySelector("#templates") || document.querySelector("main") || document.body;
      const seen = new Set();
      return [...root.querySelectorAll('a[href*="/templates/"]')].flatMap((anchor) => {
        const url = new URL(anchor.href, location.origin);
        if (!/^\/templates\/[^/]+\/?$/.test(url.pathname) || seen.has(url.pathname)) return [];
        seen.add(url.pathname);
        const lines = (anchor.innerText || anchor.textContent || "")
          .split(/\n+/).map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean);
        const name = lines.find((line) => !/^(video|photo|trending)$/i.test(line) && !/\d+\s+credits?/i.test(line)) || lines[0] || url.pathname;
        const cardText = lines.join(" | ");
        return [{
          id: url.pathname,
          name,
          url: url.toString(),
          category: lines[0] || "template",
          signatureText: cardText
        }];
      });
    });
    if (!items.length) throw new Error("模板目录没有返回可用条目");
    return items.map((item) => ({ ...item, signature: stableHash(item.signatureText), detail: "" }));
  } finally {
    await page.close().catch(() => {});
  }
}


function templateFromUrl(url, title) {
  const id = url.pathname.replace(/\/$/, "");
  return {
    id,
    name: normalizeText(title) || id.split("/").at(-1).replace(/-/g, " "),
    url: new URL(id, url.origin).href,
    category: "template",
    signature: stableHash(id)
  };
}

async function scrapeKapwingTemplates(context) {
  const page = await context.newPage();
  try {
    await page.goto(KAPWING_CATALOG, { waitUntil: "domcontentloaded", timeout: 30000 });
    const selector = 'a[href^="/kai/create/"], a[href^="https://www.kapwing.com/kai/create/"]';
    const cards = page.locator(selector);
    await cards.first().waitFor({ state: "attached", timeout: 25000 });
    let links;
    for (let batch = 0; batch < 10; batch += 1) {
      links = await cards.evaluateAll((anchors) => anchors.map((anchor) => ({
        href: anchor.href,
        title: anchor.querySelector("h2, h3, h4")?.textContent
          || anchor.getAttribute("aria-label") || anchor.textContent
      })));
      if (batch === 9) break;
      await cards.last().scrollIntoViewIfNeeded();
      try {
        await page.waitForFunction(({ selector, count }) =>
          document.querySelectorAll(selector).length > count,
        { selector, count: links.length }, { timeout: 3500 });
      } catch (error) {
        if (error.name !== "TimeoutError") throw error;
        break;
      }
    }
    const entries = new Map();
    for (const { href, title } of links) {
      const url = new URL(href);
      if (url.origin !== new URL(KAPWING_CATALOG).origin || !/^\/kai\/create\/[^/]+\/?$/.test(url.pathname)) continue;
      const item = templateFromUrl(url, title);
      entries.set(item.id, item);
    }
    if (!entries.size) throw new Error("模板目录没有返回可用条目");
    return [...entries.values()];
  } finally {
    await page.close().catch(() => {});
  }
}

async function sitemapLocations(request, url) {
  const response = await request.get(url, { timeout: 30000 });
  try {
    if (!response.ok()) throw new Error("站点地图 HTTP " + response.status() + "：" + url);
    const xml = await response.text();
    if (!/<(?:sitemapindex|urlset)\b/.test(xml)) throw new Error("站点地图格式异常：" + url);
    return [...xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/g)]
      .map((match) => new URL(match[1].replaceAll("&amp;", "&"), url));
  } finally {
    await response.dispose();
  }
}

async function scrapeDreaminaTemplates(context) {
  const origin = new URL(DREAMINA_SITEMAP).origin;
  const index = await sitemapLocations(context.request, DREAMINA_SITEMAP);
  const englishMaps = index.filter((url) => url.origin === origin
    && /^\/sitemap\/new\/[^/]+\/default\/[^/]+\.xml$/.test(url.pathname));
  if (!englishMaps.length) throw new Error("未找到英文站点地图");
  const pages = await mapWithConcurrency(englishMaps, 3,
    (url) => sitemapLocations(context.request, url.href));
  const entries = new Map();
  for (const url of pages.flat()) {
    if (url.origin !== origin || !/^\/ai-(?:image|video)\/[^/]+\/?$/.test(url.pathname)) continue;
    const item = templateFromUrl(url);
    entries.set(item.id, item);
  }
  if (!entries.size) throw new Error("英文站点地图没有返回 AI 图片或视频玩法页");
  return [...entries.values()];
}

async function readTemplateTitle(context, item) {
  const page = await context.newPage();
  try {
    await page.goto(item.url, { waitUntil: "domcontentloaded", timeout: 12000 });
    const heading = await page.locator("h1").first().textContent({ timeout: 4000 });
    return { ...item, name: normalizeText(heading) || item.name };
  } catch {
    return item;
  } finally {
    await page.close().catch(() => {});
  }
}

async function scrapeMakeViralFeatureLinks(context) {
  const page = await context.newPage();
  try {
    await page.goto(MAKEVIRAL_HOME, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(() => document.querySelectorAll("a[href]").length > 0, null, { timeout: 20000 });
    const items = await page.evaluate(() => {
      const allowedExactPaths = new Set(["/tools", "/swap", "/explore", "/create", "/examples", "/try"]);
      const seen = new Set();
      return [...document.querySelectorAll("a[href]")].flatMap((anchor) => {
        const url = new URL(anchor.href, location.origin);
        if (url.origin !== location.origin) return [];
        const isFeaturePath = allowedExactPaths.has(url.pathname) || /^\/tools\/[^/]+\/?$/.test(url.pathname);
        if (!isFeaturePath || seen.has(url.pathname)) return [];
        seen.add(url.pathname);
        const name = (anchor.innerText || anchor.getAttribute("aria-label") || anchor.textContent || "").replace(/\s+/g, " ").trim();
        return [{
          id: url.pathname,
          name: name || url.pathname,
          url: url.toString(),
          category: "feature",
          signatureText: `${url.pathname}
${name}`,
          detail: ""
        }];
      });
    });
    for (const item of items) { item.signature = stableHash(item.signatureText); delete item.signatureText; } if (!items.length) throw new Error("首页没有返回可用的工具/玩法入口");
    return items;
  } finally {
    await page.close().catch(() => {});
  }
}

async function scrapeMakeViralBlog(context) {
  const page = await context.newPage();
  try {
    await page.goto(MAKEVIRAL_BLOG, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForFunction(() => document.querySelectorAll("a.mkt-post-card[href]").length > 0, null, { timeout: 20000 });
    return await page.evaluate(() => [...document.querySelectorAll("a.mkt-post-card[href]")].flatMap((anchor) => {
      const url = new URL(anchor.href, location.origin);
      if (!/^\/blog\/[^/]+\/?$/.test(url.pathname)) return [];
      const title = (anchor.querySelector("h3")?.innerText || "").replace(/\s+/g, " ").trim();
      const summary = (anchor.querySelector("p")?.innerText || "").replace(/\s+/g, " ").trim();
      const publishedAt = (anchor.querySelector(".mkt-post-meta")?.innerText || "").match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0] || "";
      if (!title) return [];
      return [{
        id: url.pathname,
        name: title,
        url: url.toString(),
        category: "blog-post",
        publishedAt,
        signatureText: `${title}\n${summary}`,
        detail: summary
      }];
    })).then((items) => items.map((item) => ({ ...item, signature: stableHash(item.signatureText) })));
  } finally {
    await page.close().catch(() => {});
  }
}

function articlesFromJsonLd(scripts) {
  const articles = [];
  const visit = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!value || typeof value !== "object") return;
    const types = Array.isArray(value["@type"]) ? value["@type"] : [value["@type"]];
    if (types.some((type) => ["Article", "BlogPosting", "Product"].includes(type))) articles.push(value);
    for (const child of Object.values(value)) visit(child);
  };
  for (const script of scripts) {
    try { visit(JSON.parse(script)); } catch { /* Ignore unrelated or malformed JSON-LD. */ }
  }
  return articles;
}

async function scrapeTemplateDetail(context, item) {
  const page = await context.newPage();
  try {
    await page.goto(item.url, { waitUntil: "domcontentloaded", timeout: 25000 });
    await page.locator('script[type="application/ld+json"]').first().waitFor({ state: "attached", timeout: 12000 });
    const meta = await page.evaluate(() => ({
      title: document.title,
      description: document.querySelector('meta[name="description"]')?.getAttribute("content") || "",
      jsonLd: [...document.querySelectorAll('script[type="application/ld+json"]')].map((element) => element.textContent || "")
    }));
    const article = articlesFromJsonLd(meta.jsonLd)[0] || {};
    const description = normalizeText(article.description || meta.description);
    return {
      ...item,
      name: normalizeText(article.headline || meta.title || item.name).replace(/\s*[|:].*$/, "") || item.name,
      publishedAt: article.datePublished || "",
      modifiedAt: article.dateModified || "",
      detail: description.slice(0, 320)
    };
  } catch (error) {
    return { ...item, detailError: error instanceof Error ? error.message : String(error) };
  } finally {
    await page.close().catch(() => {});
  }
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function runWorker() {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => runWorker()));
  return results;
}

function enqueueEvent(state, event) {
  if (state.reported[event.key]) return;
  if (state.pending.some((pending) => pending.key === event.key)) return;
  state.pending.push(event);
}

function sourceScanIsRecent(sourceState, now) {
  if (!sourceState?.lastSuccessfulScanAt) return false;
  const lastScan = Date.parse(sourceState.lastSuccessfulScanAt);
  return Number.isFinite(lastScan) && now.getTime() - lastScan <= WINDOW_MS;
}

function eventForItem(sourceKey, item, kind, generatedAt, reason, precision = "observed") {
  const info = sourceInfo(sourceKey);
  const signature = item.signature || "";
  const dateKey = kind === "published" ? item.publishedAt : signature;
  return {
    key: `${kind}:${sourceKey}:${item.id}:${stableHash(dateKey)}`,
    sourceKey,
    sourceName: info.name,
    kind: kind === "published" ? "新上架" : kind === "updated" ? "页面更新" : "新发现",
    name: item.name,
    url: item.url || info.url,
    detail: item.detail || "",
    publishedAt: item.publishedAt || "",
    date: kind === "published" ? item.publishedAt : item.modifiedAt || dateTimeInBeijing(generatedAt),
    detectedAt: generatedAt.toISOString(),
    reason,
    precision
  };
}

function mergeSnapshot(state, sourceKey, items, generatedAt, errors) {
  const oldSource = state.sources[sourceKey] || { items: {}, lastSuccessfulScanAt: "" };
  const oldItems = oldSource.items && typeof oldSource.items === "object" ? oldSource.items : {};
  const baseline = Object.keys(oldItems).length === 0;
  const recentComparison = sourceScanIsRecent(oldSource, generatedAt);
  if (!TEMPLATE_SOURCE_KEYS.has(sourceKey) && oldSource.lastSuccessfulScanAt && !recentComparison) {
    errors.push(`${sourceInfo(sourceKey).name}：与上次成功快照间隔超过 24 小时，无法确认无日期条目的上新时点`);
  }
  const nextItems = { ...oldItems };
  let changedCount = 0;

  for (const item of items) {
    const previous = oldItems[item.id];
    const record = {
      ...previous,
      id: item.id,
      name: item.name,
      url: item.url,
      category: item.category,
      signature: item.signature,
      detail: item.detail || previous?.detail || "",
      publishedAt: item.publishedAt || previous?.publishedAt || "",
      modifiedAt: item.modifiedAt || previous?.modifiedAt || "",
      firstSeenAt: previous?.firstSeenAt || generatedAt.toISOString(),
      lastSeenAt: generatedAt.toISOString()
    };
    nextItems[item.id] = record;

    if (!previous && TEMPLATE_SOURCE_KEYS.has(sourceKey)) {
      if (!baseline) {
        enqueueEvent(state, eventForItem(sourceKey, record, 'new', generatedAt, '与上次成功快照相比，新模板首次出现在官方目录'));
        changedCount += 1;
      }
    } else if (!previous) {
      const publish = publishedWithinWindow(item.publishedAt, generatedAt);
      if (item.publishedAt && publish.fresh) {
        enqueueEvent(state, eventForItem(sourceKey, record, "published", generatedAt, "官网详情页的 datePublished 落在监测窗口内", publish.precision));
        changedCount += 1;
      } else if (!baseline && recentComparison && !item.publishedAt) {
        enqueueEvent(state, eventForItem(sourceKey, record, "new", generatedAt, "与上次成功快照相比，目录中新出现该条目"));
        changedCount += 1;
      } else if (!baseline && recentComparison && item.publishedAt && publish.precision === "unknown") {
        enqueueEvent(state, eventForItem(sourceKey, record, "new", generatedAt, "目录中新出现该条目；详情页没有可解析的发布日期"));
        changedCount += 1;
      }
    } else if (!TEMPLATE_SOURCE_KEYS.has(sourceKey)) {
      const publish = publishedWithinWindow(item.publishedAt, generatedAt);
      const modified = publishedWithinWindow(item.modifiedAt, generatedAt);
      const modifiedChanged = item.modifiedAt && previous.modifiedAt && item.modifiedAt !== previous.modifiedAt && modified.fresh;
      if (modifiedChanged) {
        enqueueEvent(state, eventForItem(sourceKey, record, "updated", generatedAt, "官网详情页的 dateModified 发生变化", modified.precision));
        changedCount += 1;
      } else if (item.signature !== previous.signature && recentComparison) {
        enqueueEvent(state, eventForItem(sourceKey, record, "updated", generatedAt, "目录卡片的名称、价格或展示信息发生变化"));
        changedCount += 1;
      } else if (item.publishedAt && publish.fresh) {
        enqueueEvent(state, eventForItem(sourceKey, record, "published", generatedAt, "官网详情页的 datePublished 落在监测窗口内", publish.precision));
        changedCount += 1;
      }
    }
  }

  state.sources[sourceKey] = {
    items: nextItems,
    currentCount: items.length,
    lastSuccessfulScanAt: generatedAt.toISOString()
  };

  return changedCount;
}

function cleanOldReported(state, now) {
  const cutoff = now.getTime() - 180 * 24 * 60 * 60 * 1000;
  for (const [key, value] of Object.entries(state.reported)) {
    if (!Number.isFinite(Date.parse(value)) || Date.parse(value) < cutoff) delete state.reported[key];
  }
}

function templateLaunchEvents(state) {
  return state.pending.filter((event) => TEMPLATE_SOURCE_KEYS.has(event.sourceKey)
    && ['新上架', '新发现'].includes(event.kind));
}

function reportEventDate(event) {
  const publishedAt = String(event.publishedAt || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(publishedAt)) return publishedAt;
  if (publishedAt) {
    const publishedTimestamp = Date.parse(publishedAt);
    if (Number.isFinite(publishedTimestamp)) return beijingDate(new Date(publishedTimestamp));
  }

  const detectedTimestamp = Date.parse(event.detectedAt || "");
  return Number.isFinite(detectedTimestamp)
    ? `${beijingDate(new Date(detectedTimestamp))}（监测发现）`
    : "日期未知";
}

function renderReport(state, generatedAt = new Date()) {
  const events = templateLaunchEvents(state);
  const sections = new Map();
  for (const event of events) {
    if (!sections.has(event.sourceName)) sections.set(event.sourceName, []);
    sections.get(event.sourceName).push(event);
  }

  const lines = [
    "竞品模板页监测日报",
    `生成时间：${dateTimeInBeijing(generatedAt)}（上海）`,
    ""
  ];

  if (!events.length) {
    lines.push("无");
    return `${lines.join("\n")}\n`;
  }

  for (const [sourceName, sourceEvents] of sections) {
    lines.push(`${sourceName}：${sourceEvents.length} 个模板页`);
    for (const event of sourceEvents) {
      lines.push(`- ${event.name} | ${reportEventDate(event)}`);
      lines.push(event.url);
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

function dingTalkBatches(events, generatedAt) {
  const batches = [[]];
  for (const event of events) {
    const batch = batches.at(-1);
    const candidate = [...batch, event];
    if (batch.length && Buffer.byteLength(renderReport({ pending: candidate }, generatedAt)) > 1800) {
      batches.push([event]);
    } else {
      batch.push(event);
    }
  }
  return batches;
}

async function sendToDingTalk(text, env) {
  if (env.DRY_RUN_DINGTALK === "1") return { skipped: true };
  if (!env.DINGTALK_WEBHOOK) throw new Error("未配置 DINGTALK_WEBHOOK；变化保留在待发送队列中");

  const url = new URL(env.DINGTALK_WEBHOOK);
  if (env.DINGTALK_SECRET) {
    const timestamp = Date.now();
    const signature = crypto.createHmac("sha256", env.DINGTALK_SECRET)
      .update(`${timestamp}\n${env.DINGTALK_SECRET}`)
      .digest("base64");
    url.searchParams.set("timestamp", String(timestamp));
    url.searchParams.set("sign", signature);
  }

  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ msgtype: "text", text: { content: text } }),
    signal: AbortSignal.timeout(20000)
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`钉钉发送失败 HTTP ${response.status}`);
  let result;
  try { result = JSON.parse(body); } catch { throw new Error("钉钉返回了无法解析的响应"); }
  if (result.errcode && result.errcode !== 0) throw new Error(`钉钉发送失败 errcode=${result.errcode}`);
  return { skipped: false };
}

async function main() {
  await ensureDataDir();
  const env = await loadEnv();
  const state = await loadState();
  const generatedAt = new Date();
  const status = [];
  let successfulSources = 0;
  let failedSources = 0;
  cleanOldReported(state, generatedAt);

  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  const context = await browser.newContext({
    locale: "en-US",
    timezoneId: TIME_ZONE,
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
    extraHTTPHeaders: { "Accept-Language": "en-US,en;q=0.9" }
  });

  try {
    try {
      const mediaSources = await scrapeMediaIo(context);
      successfulSources += Object.keys(mediaSources).length;
      for (const [sourceKey, items] of Object.entries(mediaSources)) {
        const prior = state.sources[sourceKey];
        const count = mergeSnapshot(state, sourceKey, items, generatedAt, status);
        status.push(`${sourceInfo(sourceKey).name}：本次 ${items.length} 项${!prior?.lastSuccessfulScanAt ? "（基线）" : ""}`);
        if (count > 0) console.log(`[${sourceKey}] 新增或变化 ${count} 项`);
      }
    } catch (error) {
      failedSources += 2;
      status.push(`Media.io 采集失败：${error instanceof Error ? error.message : String(error)}`);
      console.log(`[异常] Media.io：${error instanceof Error ? error.message : String(error)}`);
    }

    for (const [sourceKey, scrape] of [
      ["mediaio-whats-new", () => scrapeMediaIoWhatsNew(context)],
      ["mediaio-changelog", () => scrapeMediaIoChangelog(context)]
    ]) {
      try {
        const items = await scrape();
        successfulSources += 1;
        const prior = state.sources[sourceKey];
        const count = mergeSnapshot(state, sourceKey, items, generatedAt, status);
        status.push(`${sourceInfo(sourceKey).name}：本次 ${items.length} 项${!prior?.lastSuccessfulScanAt ? "（基线）" : ""}`);
        if (count > 0) console.log(`[${sourceKey}] 新增或变化 ${count} 项`);
      } catch (error) {
        failedSources += 1;
        status.push(`${sourceInfo(sourceKey).name}采集失败：${error instanceof Error ? error.message : String(error)}`);
        console.log(`[异常] ${sourceKey}：${error instanceof Error ? error.message : String(error)}`);
      }
    }


    for (const [sourceKey, scrape] of [
      ["kapwing-templates", scrapeKapwingTemplates],
      ["dreamina-templates", scrapeDreaminaTemplates]
    ]) {
      try {
        let items = await scrape(context);
        const prior = state.sources[sourceKey];
        const oldItems = prior?.items || {};
        if (sourceKey === "dreamina-templates" && Object.keys(oldItems).length) {
          const candidates = items.filter((item) => !oldItems[item.id]).slice(0, DETAIL_PAGE_LIMIT);
          const details = await mapWithConcurrency(candidates, 3,
            (item) => readTemplateTitle(context, item));
          const byId = new Map(details.map((item) => [item.id, item]));
          items = items.map((item) => byId.get(item.id)
            || (oldItems[item.id] ? { ...item, name: oldItems[item.id].name } : item));
        }
        const count = mergeSnapshot(state, sourceKey, items, generatedAt, status);
        successfulSources += 1;
        console.log("[" + sourceKey + "] 本次 " + items.length + " 项，" + (prior ? "新发现 " + count + " 项" : "已建立基线"));
      } catch (error) {
        failedSources += 1;
        console.log("[异常] " + sourceKey + "：" + (error instanceof Error ? error.message : String(error)));
      }
    }

    let templateItems = [];
    try {
      templateItems = await scrapeMakeViralTemplates(context);
      const oldItems = state.sources["makeviral-templates"]?.items || {};
      const newItems = templateItems.filter((item) => !oldItems[item.id]);
      const detailTargets = [...new Map([
        ...templateItems.slice(0, DETAIL_PAGE_LIMIT),
        ...newItems
      ].map((item) => [item.id, item])).values()].slice(0, DETAIL_PAGE_LIMIT * 2);
      const detailResults = await mapWithConcurrency(detailTargets, 3, (item) => scrapeTemplateDetail(context, item));
      const detailById = new Map(detailResults.map((item) => [item.id, item]));
      templateItems = templateItems.map((item) => ({ ...item, ...(detailById.get(item.id) || {}) }));
      const missingCount = detailResults.filter((item) => item.detailError).length;
      if (missingCount) status.push(`MakeViral 详情页：${missingCount} 个日期/摘要未能读取`);
      const count = mergeSnapshot(state, "makeviral-templates", templateItems, generatedAt, status);
      successfulSources += 1;
      status.push(`MakeViral 趋势模板：本次目录 ${templateItems.length} 项，详情页最多读取 ${detailResults.length} 项`);
      if (count > 0) console.log(`[makeviral-templates] 新增或变化 ${count} 项`);
    } catch (error) {
      failedSources += 1;
      status.push(`MakeViral 模板目录采集失败：${error instanceof Error ? error.message : String(error)}`);
      console.log(`[异常] MakeViral 模板：${error instanceof Error ? error.message : String(error)}`);
    }

    try {
      const featureItems = await scrapeMakeViralFeatureLinks(context);
      successfulSources += 1;
      const prior = state.sources["makeviral-features"]; const count = mergeSnapshot(state, "makeviral-features", featureItems, generatedAt, status);
      status.push(`MakeViral 工具/玩法入口：本次 ${featureItems.length} 项${!prior?.lastSuccessfulScanAt ? "（基线）" : ""}`);
      if (count > 0) console.log(`[makeviral-features] 新增或变化 ${count} 项`);
    } catch (error) {
      failedSources += 1;
      status.push(`MakeViral 工具入口采集失败：${error instanceof Error ? error.message : String(error)}`);
      console.log(`[异常] MakeViral 工具入口：${error instanceof Error ? error.message : String(error)}`);
    }

    try {
      const blogItems = await scrapeMakeViralBlog(context);
      successfulSources += 1;
      const prior = state.sources["makeviral-blog"];
      const count = mergeSnapshot(state, "makeviral-blog", blogItems, generatedAt, status);
      status.push(`MakeViral 官方博客：本次 ${blogItems.length} 篇${!prior?.lastSuccessfulScanAt ? "（基线）" : ""}`);
      if (count > 0) console.log(`[makeviral-blog] 新增或变化 ${count} 篇`);
    } catch (error) {
      failedSources += 1;
      status.push(`MakeViral 官方博客采集失败：${error instanceof Error ? error.message : String(error)}`);
      console.log(`[异常] MakeViral 博客：${error instanceof Error ? error.message : String(error)}`);
    }
  } finally {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }

  const markdown = renderReport(state, generatedAt);
  await fs.writeFile(REPORT_FILE, markdown, "utf8");
  await saveState(state);

  const batches = dingTalkBatches(templateLaunchEvents(state), generatedAt);
  try {
    for (const [index, batch] of batches.entries()) {
      if (index > 0 && env.DRY_RUN_DINGTALK !== "1") {
        await new Promise((resolve) => setTimeout(resolve, 3500));
      }
      const message = renderReport({ pending: batch }, generatedAt).trimEnd();
      const result = await sendToDingTalk(message, env);
      if (result.skipped) continue;
      const sentKeys = new Set(batch.map((event) => event.key));
      for (const key of sentKeys) state.reported[key] = generatedAt.toISOString();
      state.pending = state.pending.filter((event) => !sentKeys.has(event.key));
      await saveState(state);
      console.log("钉钉发送：第 " + (index + 1) + "/" + batches.length + " 批成功，" + batch.length + " 个模板页");
    }
    if (env.DRY_RUN_DINGTALK !== "1") {
      state.pending = templateLaunchEvents(state);
      await saveState(state);
    }
  } catch (error) {
    console.error("[钉钉发送失败]", error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }

  if (failedSources > 0 || successfulSources === 0) process.exitCode = 1;

  console.log(markdown);
  console.log(env.DRY_RUN_DINGTALK === "1" ? "钉钉发送：DRY_RUN_DINGTALK=1，已跳过" : "钉钉发送：成功");
}

await main();
