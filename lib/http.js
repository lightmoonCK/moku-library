/* 统一出网封装：超时、错误分类、耗时统计（Cloudflare Workers 运行时） */

export const UA = {
  "user-agent": "MokuLibrary/2.0 (+https://moku-library.pages.dev)",
  accept: "application/json,text/plain;q=0.9,*/*;q=0.8"
};

/* code: timeout | quota | http | network | parse */
export class SourceError extends Error {
  constructor(code, message, extra) {
    super(message);
    this.name = "SourceError";
    this.code = code;
    if (extra) Object.assign(this, extra);
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function withTimeout(promise, ms, fallback) {
  let timer;
  const guard = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

export function errorText(e) {
  if (!e) return "未知错误";
  switch (e.code) {
    case "timeout":
      return "请求超时";
    case "quota":
      return "配额受限";
    case "network":
      return "网络错误";
    case "parse":
      return "响应格式异常";
    case "http":
      return "HTTP " + (e.status || "?");
    default:
      return String(e.message || "未知错误");
  }
}

export function statusOf(e) {
  if (!e) return "error";
  if (e.code === "timeout") return "timeout";
  if (e.code === "quota") return "quota";
  return "error";
}

/* 返回带超时与耗时统计的响应句柄；读 body 同样受同一个超时保护 */
export async function fetchRaw(url, opts = {}) {
  const timeout = opts.timeout || 8000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const started = Date.now();
  const fail = (code, message, extra) => {
    throw new SourceError(code, message, Object.assign({ ms: Date.now() - started }, extra));
  };

  let res;
  try {
    res = await fetch(url, {
      headers: Object.assign({}, UA, opts.headers || {}),
      signal: controller.signal,
      redirect: opts.redirect || "follow",
      cf: opts.cf || { cacheTtl: 600, cacheEverything: true }
    });
  } catch (e) {
    clearTimeout(timer);
    if (controller.signal.aborted) fail("timeout", "请求超时");
    fail("network", String((e && e.message) || "网络错误"));
  }

  return {
    res,
    ok: res.ok,
    status: res.status,
    ms: Date.now() - started,
    async json() {
      let data;
      try {
        data = await res.json();
      } catch (e) {
        if (controller.signal.aborted) fail("timeout", "读取响应超时");
        if (!res.ok) fail(res.status === 429 ? "quota" : "http", "HTTP " + res.status, { status: res.status });
        fail("parse", "响应不是合法 JSON");
      } finally {
        clearTimeout(timer);
      }
      return data;
    },
    done() {
      clearTimeout(timer);
    }
  };
}

export async function fetchJSON(url, opts) {
  const r = await fetchRaw(url, opts);
  if (!r.ok) {
    r.done();
    throw new SourceError(r.status === 429 ? "quota" : "http", "HTTP " + r.status, {
      status: r.status,
      ms: r.ms
    });
  }
  const data = await r.json();
  return { data, ms: r.ms };
}
