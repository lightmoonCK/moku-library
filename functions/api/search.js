/* GET /api/search?q=关键词[&stream=0]
 * 并行跑 5 个书源 → 相关性闸门 → 合并去重。
 * 默认以 NDJSON 流式返回：每个源一落地就推送一次结果，慢源不阻塞快源；
 * stream=0 时返回一次性 JSON。只有「全部书源正常」的结果才进边缘缓存，
 * 残缺结果不缓存，避免一次超时被固化成四分钟的「搜不到」。 */

import { cleanQuery, parseQuery, expandVariants } from "../../lib/query.js";
import { SOURCES } from "../../lib/sources.js";
import { rankAndMerge } from "../../lib/rank.js";
import { sleep, statusOf, errorText } from "../../lib/http.js";

const BUDGET_MS = 11500;
const FULL_TTL = 600;
const CORS = { "access-control-allow-origin": "*" };
const ORDER = SOURCES.map((s) => s.id);

const sortReports = (reports) =>
  reports.slice().sort((a, b) => ORDER.indexOf(a.id) - ORDER.indexOf(b.id));

function jsonResponse(body, status, maxAge) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: Object.assign({}, CORS, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": maxAge ? "public, max-age=" + maxAge : "no-store"
    })
  });
}

async function putCache(cacheKey, payload) {
  try {
    await caches.default.put(cacheKey, jsonResponse(payload, 200, FULL_TTL));
  } catch (e) {
    /* 缓存写不进去不影响结果 */
  }
}

/* 每个源独立跑：成功、超时、限流、报错都转成结构化报告，绝不让整体失败 */
async function collect({ query, env, variantsReady, onUpdate }) {
  const state = { items: [], reports: [] };

  const tasks = SOURCES.map((src) => {
    const started = Date.now();
    return Promise.resolve()
      .then(() => src.search({ search: query.search, query, env, variantsReady }))
      .catch((e) => ({
        items: [],
        status: statusOf(e),
        ms: Date.now() - started,
        error: errorText(e)
      }))
      .then((res) => {
        const items = res.items || [];
        state.items.push(...items);
        state.reports.push({
          id: src.id,
          name: src.name,
          site: src.site,
          status: res.status || "ok",
          count: items.length,
          ms: res.ms != null ? res.ms : Date.now() - started,
          error: res.error || "",
          note: res.note || "",
          degraded: !!res.degraded
        });
        if (onUpdate) onUpdate(state);
      });
  });

  /* 繁简变体到位后同步给排序与合并使用 */
  const variantsJob = Promise.resolve(variantsReady)
    .then((list) => {
      if (Array.isArray(list) && list.length) query.variants = list;
    })
    .catch(() => {});

  await Promise.race([Promise.all(tasks.concat([variantsJob])), sleep(BUDGET_MS)]);

  const pending = SOURCES.filter((src) => !state.reports.some((r) => r.id === src.id)).map((src) => ({
    id: src.id,
    name: src.name,
    site: src.site,
    status: "timeout",
    count: 0,
    ms: BUDGET_MS,
    error: "超出本次检索预算",
    note: "",
    degraded: false
  }));

  return { items: state.items, reports: sortReports(state.reports.concat(pending)) };
}

/* Google Books 没配 key 时必然配额受限，属于已知降级，不该让结果算「残缺」而放弃缓存 */
function isKnownDegraded(report, env) {
  return report.id === "googlebooks" && report.status === "quota" && !(env && env.GOOGLE_BOOKS_KEY);
}

function buildPayload(q, query, collected, started, env) {
  const ranked = rankAndMerge(collected.items, query);
  const partial = collected.reports.some(
    (r) => r.status !== "ok" && r.status !== "skipped" && !isKnownDegraded(r, env)
  );
  return {
    query: q,
    sources: collected.reports,
    total: ranked.books.length,
    books: ranked.books,
    loose: ranked.loose,
    dropped: ranked.dropped,
    partial,
    took: Math.max(0.01, Math.round((Date.now() - started) / 10) / 100)
  };
}

function streamResponse({ q, query, env, cacheKey, cached, variantsReady }) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    async start(ctrl) {
      const send = (obj) => {
        try {
          ctrl.enqueue(encoder.encode(JSON.stringify(obj) + "\n"));
        } catch (e) {
          /* 连接已断开 */
        }
      };

      try {
        if (cached) {
          const data = await cached.json();
          send(Object.assign({ type: "result", cached: true }, data));
          send({ type: "done", took: 0, partial: !!data.partial, cached: true });
          return;
        }

        const started = Date.now();
        send({ type: "query", query: q });

        const collected = await collect({
          query,
          env,
          variantsReady,
          onUpdate: (state) => {
            const ranked = rankAndMerge(state.items, query);
            send({
              type: "result",
              streaming: true,
              query: q,
              sources: sortReports(state.reports),
              total: ranked.books.length,
              books: ranked.books,
              loose: ranked.loose,
              dropped: ranked.dropped,
              partial: true,
              took: Math.round((Date.now() - started) / 10) / 100
            });
          }
        });

        const payload = buildPayload(q, query, collected, started, env);
        send(Object.assign({ type: "result" }, payload));
        send({ type: "done", took: payload.took, partial: payload.partial });
        if (!payload.partial) await putCache(cacheKey, payload);
      } catch (e) {
        send({ type: "error", message: errorText(e) });
      } finally {
        try {
          ctrl.close();
        } catch (err) {
          /* 已关闭 */
        }
      }
    }
  });

  return new Response(body, {
    headers: Object.assign({}, CORS, {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no"
    })
  });
}

export async function onRequestGet(context) {
  const url = new URL(context.request.url);
  const q = cleanQuery(url.searchParams.get("q"));
  if (!q) return jsonResponse({ error: { code: "missing_q", message: "请输入检索词" } }, 400);

  const stream = url.searchParams.get("stream") !== "0";
  const env = context.env || {};
  const cacheKey = new Request(url.origin + url.pathname + "?q=" + encodeURIComponent(q), { method: "GET" });

  let cached = null;
  try {
    cached = await caches.default.match(cacheKey);
  } catch (e) {
    /* 缓存不可用就当没有 */
  }

  const query = parseQuery(q);
  /* 繁简变体与书源并行跑，不拖慢首屏 */
  const variantsReady = expandVariants(query.search).catch(() => [query.search]);

  if (stream) return streamResponse({ q, query, env, cacheKey, cached, variantsReady });

  if (cached) return cached;

  const started = Date.now();
  const collected = await collect({ query, env, variantsReady });
  const payload = buildPayload(q, query, collected, started, env);
  if (!payload.partial) await putCache(cacheKey, payload);
  return jsonResponse(payload, 200, payload.partial ? 0 : FULL_TTL);
}
