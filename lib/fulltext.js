/* 全文导出底层：解析（resolve）→ 校验（verify）→ 传输（stream）。
 * 三段各自带超时与结构化错误，前端能知道到底卡在哪一步、能不能换源重试。 */

import { fetchJSON, UA } from "./http.js";
import { normalize, isCJK } from "./query.js";

const enc = encodeURIComponent;
const CORS = { "access-control-allow-origin": "*" };
const MAX_BYTES = 20 * 1024 * 1024;
const HEAD_CHARS = 12000;

export const ALLOWED_HOST =
  /^(?:[a-z0-9-]+\.)*(archive\.org|gutenberg\.org|openlibrary\.org|wikisource\.org|wikipedia\.org)$/i;

/* code: bad_request | bad_url | not_allowed | no_fulltext | unreadable | identity_mismatch
 *       | not_text | too_large | timeout | upstream */
export class FulltextError extends Error {
  constructor(code, stage, message, hint, extra) {
    super(message);
    this.name = "FulltextError";
    this.code = code;
    this.stage = stage;
    this.hint = hint || "";
    if (extra) Object.assign(this, extra);
  }
}

const asArray = (v) => (Array.isArray(v) ? v : v == null || v === "" ? [] : [v]);
const asText = (v) => asArray(v).filter(Boolean).join(" / ");
const stripAuthorNoise = (s) => normalize(s).replace(/佚名|unknown|anonymous/g, "").trim();

function textResponse(text, source, verified) {
  return new Response(text, {
    status: 200,
    headers: Object.assign({}, CORS, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=3600",
      "x-moku-source": source,
      "x-moku-stage": "done",
      "x-moku-verified": verified ? "1" : "0"
    })
  });
}

/* ---------- 正文质量校验 ---------- */

export function inspectHead(head, cjk) {
  const text = String(head || "").replace(/^\uFEFF/, "");
  const len = text.length;
  const boxes = (text.match(/[\u25A1\u25A0\uFFFD]/g) || []).length;
  const han = (text.match(/[\u4e00-\u9fff]/g) || []).length;
  const latin = (text.match(/[A-Za-z]/g) || []).length;
  const markup = (text.match(/<\/?[a-z][^>]{0,120}>/gi) || []).length;
  const stats = { len, boxes, han, latin, markup };

  if (len < 400) {
    return { ok: false, reason: "正文太短，多半是目录页或索引页", hint: "已放弃导出，避免给你一份残缺文本", stats };
  }
  if (markup > 20) {
    return { ok: false, reason: "拿到的是网页而不是正文", hint: "", stats };
  }
  if (boxes > 40 && boxes > han * 2 && boxes > latin * 2) {
    return { ok: false, reason: "扫描件识别失败，正文全是乱码方块", hint: "这本书只有图片扫描本，没有可读文本", stats };
  }

  if (cjk) {
    let run = 0;
    (text.match(/[\u4e00-\u9fff]{2,}/g) || []).forEach((r) => {
      run += r.length;
    });
    const density = han ? run / han : 1;
    if (han >= 150 && density < 0.6) {
      return { ok: false, reason: "扫描件识别质量太差，字间夹着大量噪声", hint: "已放弃导出，避免给你一份读不通的文本", stats };
    }
    if (han < 20 && latin > 200) {
      return { ok: false, reason: "拿到的是英文文本，和中文书名对不上", hint: "", stats };
    }
  } else if (han > len * 0.3 && latin < len * 0.2) {
    return { ok: false, reason: "拿到的是中文文本，和检索的书对不上", hint: "", stats };
  }

  return { ok: true, stats };
}

/* Gutenberg 文本头部带 Title: 行，可以直接核对是不是这本书 */
function verifyHeader(head, expectTitle, source) {
  if (!expectTitle) return;
  const m = /^\s*Title:\s*(.+)$/im.exec(String(head || "").slice(0, 4000));
  if (!m) return;
  const got = normalize(m[1]);
  const want = normalize(expectTitle);
  if (want.length >= 2 && got && !got.includes(want) && !want.includes(got)) {
    throw new FulltextError("identity_mismatch", "verify", "文件头里的书名与所选书名对不上", "已拒绝导出，避免拿到同名杂书", {
      source
    });
  }
}

function stripBom(chunk) {
  if (chunk.length >= 3 && chunk[0] === 0xef && chunk[1] === 0xbb && chunk[2] === 0xbf) {
    return chunk.subarray(3);
  }
  return chunk;
}

function decodeBuffer(buffer, charset) {
  try {
    return new TextDecoder(charset).decode(buffer);
  } catch (e) {
    return new TextDecoder("utf-8").decode(buffer);
  }
}

async function readAll(stream, limit, controller) {
  if (!stream) throw new FulltextError("upstream", "fetch", "上游没有响应体");
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) throw new FulltextError("too_large", "verify", "文件超过 20 MB 上限");
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  chunks.forEach((c) => {
    out.set(c, offset);
    offset += c.length;
  });
  return out;
}

/* 先缓冲开头一段做质量抽查，通过后把已缓冲部分和后续流一起转发 */
async function streamChecked(stream, { source, cjk, verified, expectTitle }) {
  if (!stream) throw new FulltextError("upstream", "fetch", "上游没有响应体", "", { source });

  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  const buffered = [];
  let head = "";

  try {
    while (head.length < HEAD_CHARS) {
      const { done, value } = await reader.read();
      if (done) break;
      buffered.push(value);
      head += decoder.decode(value, { stream: true });
    }
  } catch (e) {
    throw new FulltextError("upstream", "fetch", "读取正文失败", "", { source });
  }

  try {
    verifyHeader(head, expectTitle, source);
  } catch (e) {
    try {
      await reader.cancel();
    } catch (err) {
      /* 取消失败无所谓 */
    }
    throw e;
  }

  const check = inspectHead(head, cjk);
  if (!check.ok) {
    try {
      await reader.cancel();
    } catch (err) {
      /* 取消失败无所谓 */
    }
    throw new FulltextError("unreadable", "verify", check.reason, check.hint, { source, stats: check.stats });
  }

  let first = true;
  const body = new ReadableStream({
    start(ctrl) {
      buffered.forEach((chunk) => {
        ctrl.enqueue(first ? stripBom(chunk) : chunk);
        first = false;
      });
    },
    async pull(ctrl) {
      const { done, value } = await reader.read();
      if (done) {
        ctrl.close();
        return;
      }
      ctrl.enqueue(first ? stripBom(value) : value);
      first = false;
    },
    cancel(reason) {
      try {
        reader.cancel(reason);
      } catch (err) {
        /* 忽略 */
      }
    }
  });

  return new Response(body, {
    status: 200,
    headers: Object.assign({}, CORS, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=86400",
      "x-moku-source": source,
      "x-moku-stage": "stream",
      "x-moku-verified": verified ? "1" : "0"
    })
  });
}

async function fetchText(url, { source, cjk, verified, gzip, expectTitle }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);

  let res;
  try {
    res = await fetch(url, {
      headers: { "user-agent": UA["user-agent"], accept: "text/plain,*/*;q=0.8" },
      redirect: "follow",
      signal: controller.signal,
      cf: { cacheTtl: 3600, cacheEverything: true }
    });
  } catch (e) {
    clearTimeout(timer);
    throw new FulltextError(
      controller.signal.aborted ? "timeout" : "upstream",
      "fetch",
      controller.signal.aborted ? "上游响应超时" : "上游连接失败",
      "稍后重试，或换一个书源",
      { source }
    );
  }

  if (!res.ok) {
    clearTimeout(timer);
    throw new FulltextError("upstream", "fetch", "上游返回 HTTP " + res.status, "该文件可能已下架或被限流", {
      source,
      status: res.status
    });
  }

  const type = res.headers.get("content-type") || "";
  if (/json|html/i.test(type) && !/text\/plain/i.test(type)) {
    clearTimeout(timer);
    throw new FulltextError("not_text", "verify", "该地址返回的不是纯文本", "", { source });
  }

  const declared = Number(res.headers.get("content-length") || 0);
  if (declared > MAX_BYTES) {
    clearTimeout(timer);
    throw new FulltextError("too_large", "verify", "文件超过 20 MB 上限", "", { source });
  }

  const charset = (/charset=([a-z0-9_-]+)/i.exec(type) || [])[1];
  const needDecode = !!charset && !/^utf-?8$/i.test(charset);

  let stream = res.body;
  if (gzip || /\.gz($|\?)/i.test(url)) {
    if (!stream || typeof DecompressionStream === "undefined") {
      clearTimeout(timer);
      throw new FulltextError("no_fulltext", "resolve", "该条目只有压缩文本，当前环境无法解压", "", { source });
    }
    stream = stream.pipeThrough(new DecompressionStream("gzip"));
  }

  if (needDecode) {
    let buffer;
    try {
      buffer = await readAll(stream, MAX_BYTES, controller);
    } catch (e) {
      clearTimeout(timer);
      if (e instanceof FulltextError) throw e;
      throw new FulltextError(controller.signal.aborted ? "timeout" : "upstream", "fetch", "读取正文失败", "", {
        source
      });
    }
    clearTimeout(timer);
    const text = decodeBuffer(buffer, charset).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    verifyHeader(text.slice(0, 4000), expectTitle, source);
    const check = inspectHead(text.slice(0, HEAD_CHARS), cjk);
    if (!check.ok) {
      throw new FulltextError("unreadable", "verify", check.reason, check.hint, { source, stats: check.stats });
    }
    return textResponse(text, source, verified);
  }

  const response = await streamChecked(stream, { source, cjk, verified, expectTitle });
  /* 头部校验通过后就不再用超时掐断传输，避免大文件传到一半被我们自己掐掉 */
  clearTimeout(timer);
  return response;
}

/* ---------- Internet Archive ---------- */

async function archiveMeta(identifier) {
  const { data } = await fetchJSON("https://archive.org/metadata/" + enc(identifier), { timeout: 7000 });
  if (!data || !data.metadata) return null;
  return { metadata: data.metadata, files: data.files || [] };
}

function pickArchiveText(files) {
  const list = (files || []).filter((f) => {
    const name = String((f && f.name) || "");
    if (!/\.txt(\.gz)?$/i.test(name)) return false;
    const base = name.replace(/\.txt(\.gz)?$/i, "");
    return !/_(meta|files|reviews|ch|scandata|hocr|page|abbyy|djvu\.xml)/i.test(base);
  });
  if (!list.length) return null;

  const score = (f) => (/_djvu\.txt$/i.test(f.name) ? 2 : 0) + (/\.txt$/i.test(f.name) ? 1 : 0);
  list.sort((a, b) => {
    const d = score(b) - score(a);
    if (d) return d;
    return Number(b.size || 0) - Number(a.size || 0);
  });
  return list[0];
}

/* 中英文写法不同（刘慈欣 / Liu Cixin）无法直接比对，此时不拒绝但标记为未校验 */
function verifyIdentity(meta, title, author) {
  const m = (meta && meta.metadata) || {};
  const wantTitle = normalize(title);
  const wantAuthor = stripAuthorNoise(author);
  const gotTitle = normalize(asText(m.title));
  const gotAuthor = stripAuthorNoise(asText(m.creator));

  if (wantTitle && gotTitle) {
    const sameScript = /[\u4e00-\u9fff]/.test(wantTitle) === /[\u4e00-\u9fff]/.test(gotTitle);
    if (sameScript && !gotTitle.includes(wantTitle) && !wantTitle.includes(gotTitle)) {
      return { ok: false, verified: false, reason: "该扫描件的标题与所选书名对不上" };
    }
    if (!sameScript) return { ok: true, verified: false };
  }

  if (wantAuthor && gotAuthor) {
    const sameScript = /[\u4e00-\u9fff]/.test(wantAuthor) === /[\u4e00-\u9fff]/.test(gotAuthor);
    if (sameScript && !gotAuthor.includes(wantAuthor) && !wantAuthor.includes(gotAuthor)) {
      return { ok: false, verified: false, reason: "该扫描件的作者与所选作者对不上" };
    }
    if (!sameScript) return { ok: true, verified: false };
  }

  return { ok: true, verified: true };
}

/* ---------- 维基文库 ---------- */

function stripToText(html) {
  return String(html)
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<table[^>]*class="[^"]*(?:navbox|infobox|metadata)[^"]*"[\s\S]*?<\/table>/gi, "")
    .replace(
      /<[^>]+class="[^"]*(?:ws-noexport|noprint|mw-editsection|reference|reflist)[^"]*"[^>]*>[\s\S]*?<\/(?:div|span|table|ol|ul)>/gi,
      ""
    )
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?(p|div|li|tr|h[1-6]|blockquote|section|dd|dt)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/gi, "&")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function fetchWikiText(page, origin, opts = {}) {
  const api =
    origin +
    "/w/api.php?action=parse&page=" +
    enc(page) +
    "&prop=text&format=json&formatversion=2&redirects=" +
    (opts.redirects === false ? "0" : "1");
  const { data } = await fetchJSON(api, { timeout: 10000 });
  const html = data && data.parse && data.parse.text;
  if (!html) return null;
  return stripToText(html);
}

async function findWikiPage(title) {
  const clean = String(title || "").replace(/["“”]/g, "").trim();
  if (!clean) return null;

  try {
    const { data } = await fetchJSON(
      "https://zh.wikisource.org/w/api.php?action=query&titles=" +
        enc(clean) +
        "&converttitles=1&redirects=1&format=json&formatversion=2",
      { timeout: 6000 }
    );
    const pages = (data && data.query && data.query.pages) || [];
    const hit = pages.find((p) => p && p.pageid && !p.missing && (p.ns === 0 || p.ns == null));
    if (hit && hit.title) return hit.title;
  } catch (e) {
    /* 落入搜索兜底 */
  }

  try {
    const { data } = await fetchJSON(
      "https://zh.wikisource.org/w/api.php?action=query&list=search&srsearch=" +
        enc(clean) +
        "&srnamespace=0&srlimit=8&format=json&formatversion=2",
      { timeout: 6000 }
    );
    const hits = (data && data.query && data.query.search) || [];
    const want = normalize(clean);
    const strong = hits.find((h) => {
      const got = normalize(h.title);
      return got === want || (got.length >= 2 && want.includes(got)) || (want.length >= 2 && got.includes(want));
    });
    return strong && strong.title ? strong.title : null;
  } catch (e) {
    return null;
  }
}

/* ---------- 对外入口 ---------- */

/* raw 可以是正文地址，也可以只给 identifier（Internet Archive）或 page（维基文库） */
export async function directFulltext({ raw, identifier, page, title, author }) {
  let target = null;
  if (raw) {
    try {
      target = new URL(raw);
    } catch (e) {
      throw new FulltextError("bad_url", "resolve", "正文地址无效");
    }
    if (target.protocol !== "https:" || !ALLOWED_HOST.test(target.hostname)) {
      throw new FulltextError("not_allowed", "resolve", "该地址不在允许的书源白名单内");
    }
  } else if (!identifier && !page) {
    throw new FulltextError("bad_request", "resolve", "缺少正文地址或条目标识");
  }

  const host = target ? target.hostname : page ? "zh.wikisource.org" : "archive.org";
  const cjk = isCJK(title);

  const fromWikiPath =
    target && /wikisource\.org|wikipedia\.org/i.test(host)
      ? decodeURIComponent(target.pathname.replace(/^\/wiki\//, ""))
      : "";
  const wikiPage = page || fromWikiPath;

  if (wikiPage) {
    const origin = target ? target.origin : "https://zh.wikisource.org";
    const text = await fetchWikiText(wikiPage, origin, { redirects: true });
    if (!text || text.length < 800) {
      throw new FulltextError("no_fulltext", "verify", "该页面没有可导出的正文", "多半是目录页或集子页");
    }
    const check = inspectHead(text.slice(0, HEAD_CHARS), cjk);
    if (!check.ok) throw new FulltextError("unreadable", "verify", check.reason, check.hint, { source: host });
    return textResponse(text, host, true);
  }

  const fromPath = target ? (/^\/download\/([^/]+)/.exec(target.pathname) || [])[1] : "";
  const iaId = identifier || (fromPath ? decodeURIComponent(fromPath) : "");

  if (iaId && (!target || /archive\.org$/i.test(host))) {
    const meta = await archiveMeta(iaId);
    if (!meta) throw new FulltextError("upstream", "resolve", "Internet Archive 元数据不可用");
    const identity = verifyIdentity(meta, title, author);
    if (!identity.ok) {
      throw new FulltextError("identity_mismatch", "verify", identity.reason, "已拒绝导出，避免拿到同名杂书");
    }
    const file = pickArchiveText(meta.files);
    if (!file) {
      throw new FulltextError("no_fulltext", "resolve", "该条目没有可用的纯文本文件", "只有图片扫描本时无法导出文字");
    }
    return fetchText("https://archive.org/download/" + enc(iaId) + "/" + enc(file.name), {
      source: "archive.org",
      cjk,
      verified: identity.verified,
      gzip: /\.gz$/i.test(file.name)
    });
  }

  if (!target) throw new FulltextError("bad_request", "resolve", "缺少正文地址");

  return fetchText(target.toString(), { source: host, cjk, verified: false, expectTitle: title });
}

/* 没有正文地址时，按书名（可选作者）兜底：archive 优先，维基文库兜底 */
export async function lookupFulltext({ title, author }) {
  const cjk = isCJK(title);
  const tried = [];
  let lastError = null;

  try {
    const phrase = String(title || "").replace(/["“”]/g, "").trim();
    const query = 'title:("' + phrase + '") AND mediatype:(texts)';
    const url =
      "https://archive.org/advancedsearch.php?q=" +
      enc(query) +
      "&fl%5B%5D=identifier&fl%5B%5D=title&fl%5B%5D=creator&rows=8&page=1&output=json";
    const { data } = await fetchJSON(url, { timeout: 8000 });
    const docs = (data && data.response && data.response.docs) || [];
    const wantTitle = normalize(phrase);
    const wantAuthor = stripAuthorNoise(author);

    const candidates = docs
      .map((d) => {
        const gotTitle = normalize(asText(d.title));
        const gotAuthor = stripAuthorNoise(asText(d.creator));
        let s = 0;
        if (gotTitle === wantTitle) s += 100;
        else if (gotTitle.includes(wantTitle) || wantTitle.includes(gotTitle)) s += 50;
        if (wantAuthor && gotAuthor && (gotAuthor.includes(wantAuthor) || wantAuthor.includes(gotAuthor))) s += 30;
        return { id: d.identifier, s };
      })
      .filter((x) => x.id && x.s >= 50)
      .sort((a, b) => b.s - a.s)
      .slice(0, 3);

    tried.push("archive.org");

    for (const cand of candidates) {
      try {
        const meta = await archiveMeta(cand.id);
        if (!meta) continue;
        const identity = verifyIdentity(meta, title, author);
        if (!identity.ok) continue;
        const file = pickArchiveText(meta.files);
        if (!file) continue;
        return await fetchText("https://archive.org/download/" + enc(cand.id) + "/" + enc(file.name), {
          source: "archive.org",
          cjk,
          verified: identity.verified,
          gzip: /\.gz$/i.test(file.name)
        });
      } catch (e) {
        lastError = e;
      }
    }
  } catch (e) {
    lastError = e;
  }

  try {
    const page = await findWikiPage(title);
    tried.push("zh.wikisource.org");
    if (page) {
      const text = await fetchWikiText(page, "https://zh.wikisource.org", { redirects: false });
      if (text && text.length >= 800) {
        const check = inspectHead(text.slice(0, HEAD_CHARS), cjk);
        if (check.ok) return textResponse(text, "zh.wikisource.org", true);
        lastError = new FulltextError("unreadable", "verify", check.reason, check.hint, {
          source: "zh.wikisource.org"
        });
      }
    }
  } catch (e) {
    lastError = e;
  }

  if (lastError instanceof FulltextError && lastError.code !== "no_fulltext") throw lastError;

  throw new FulltextError(
    "no_fulltext",
    "resolve",
    "公开书源里没有这本书的可下载全文",
    "已尝试 " + (tried.join(" 与 ") || "公开书源") + "，只找到书目信息"
  );
}

const STATUS = {
  bad_request: 400,
  bad_url: 400,
  not_allowed: 403,
  no_fulltext: 404,
  not_text: 415,
  unreadable: 422,
  identity_mismatch: 422,
  too_large: 413,
  timeout: 504,
  upstream: 502
};

export function errorResponse(e) {
  let code = (e && e.code) || "upstream";
  if (!(e instanceof FulltextError)) code = code === "timeout" ? "timeout" : "upstream";
  const stage = (e && e.stage) || "fetch";
  const body = {
    error: {
      code,
      stage,
      message: (e && e.message) || "导出失败",
      hint: (e && e.hint) || "",
      source: (e && e.source) || ""
    }
  };
  return new Response(JSON.stringify(body), {
    status: STATUS[code] || 502,
    headers: Object.assign({}, CORS, {
      "content-type": "application/json; charset=utf-8",
      "x-moku-stage": stage,
      "x-moku-error": code
    })
  });
}
