/* 书源适配器：每个源只负责「把查询变成统一结构的条目」，不抛异常、不做相关性判断。
 * 统一条目结构见 item()；正文候选放在 fulltext[] 里，由 lib/fulltext.js 在下载时解析与校验。 */

import { fetchJSON, withTimeout } from "./http.js";
import { normalize } from "./query.js";

const enc = encodeURIComponent;

export const SOURCE_DEFS = [
  { id: "gutenberg", name: "Project Gutenberg", site: "https://www.gutenberg.org", note: "公共领域全文 · 直接给 TXT（含中文古典小说）" },
  { id: "openlibrary", name: "Open Library", site: "https://openlibrary.org", note: "书目元数据 · 评分与页数" },
  { id: "archive", name: "Internet Archive", site: "https://archive.org", note: "扫描本 OCR 全文" },
  { id: "wikisource", name: "中文维基文库", site: "https://zh.wikisource.org", note: "公版中文古籍与名篇" },
  { id: "googlebooks", name: "Google Books", site: "https://books.google.com", note: "书目 · 简介 · 评分（补充源）" },
  { id: "doab", name: "DOAB", site: "https://www.doabooks.org", note: "开放获取学术书 · 全文 PDF" },
  { id: "oapen", name: "OAPEN Library", site: "https://library.oapen.org", note: "开放获取学术书 · 全文 PDF" }
];

const DEF = Object.fromEntries(SOURCE_DEFS.map((d) => [d.id, d]));

/* ---------- 公共工具 ---------- */

const CAT_RULES = [
  ["童书", /juvenile|children|少儿|儿童|童书|picture book/i],
  ["科幻", /science fiction|sci-?fi|科幻|space opera|硬科幻|星际/i],
  ["玄幻", /fantasy|玄幻|仙侠|武侠|修仙/i],
  ["悬疑", /mystery|thriller|detective|crime|悬疑|推理|侦探|惊悚/i],
  ["历史", /history|historical|史料|历史|传记|biography|memoir/i],
  ["社科", /social|sociology|politic|econom|philosoph|psycholog|religion|社科|社会|经济|哲学|心理|宗教|政治|法律/i],
  ["文学", /literature|literary|poetry|fiction|essay|novel|文学|小说|散文|诗歌|随笔|名著/i],
  ["艺术", /\bart\b|music|design|photograph|艺术|音乐|设计|摄影|绘画/i],
  ["科技", /science|technolog|computer|engineering|mathematic|medic|科学|技术|计算|数学|医学|工程/i]
];

function mapCat(raw) {
  const text = String(raw || "");
  for (const [name, re] of CAT_RULES) {
    if (re.test(text)) return name;
  }
  return "其他";
}

function stripHtml(str) {
  return String(str || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function pickYear(value) {
  const m = String(value || "").match(/(1[0-9]{3}|20[0-9]{2})/);
  return m ? Number(m[1]) : null;
}

const asArray = (v) => (Array.isArray(v) ? v : v == null || v === "" ? [] : [v]);
const httpsify = (url) => (url ? String(url).replace(/^http:/, "https:") : null);
const asText = (v) => asArray(v).filter(Boolean).join(" / ");

function item(sourceId, id, data) {
  return Object.assign(
    {
      id,
      title: "",
      author: "佚名",
      year: null,
      cat: "其他",
      tags: [],
      rating: null,
      pages: null,
      popularity: 0,
      blurb: "",
      cover: null,
      link: null,
      source: DEF[sourceId],
      weight: 1,
      fulltext: []
    },
    data
  );
}

const ok = (items, ms, extra) => Object.assign({ items, status: "ok", ms }, extra || {});

/* ---------- Project Gutenberg ---------- */

function pickGutenbergText(formats) {
  const keys = Object.keys(formats || {});
  const preferred = ["text/plain; charset=utf-8", "text/plain; charset=us-ascii", "text/plain"];
  for (const want of preferred) {
    const hit = keys.find((k) => k.toLowerCase() === want);
    if (hit) return httpsify(formats[hit]);
  }
  const any = keys.find((k) => /^text\/plain/i.test(k));
  return any ? httpsify(formats[any]) : null;
}

async function searchGutenberg({ search, query, variantsReady }) {
  /* Gutenberg 有中文公版书（红楼梦、三国演义等），中文查询按语言过滤后照常检索，
   * 繁简两种写法各查一次；不再整源跳过 */
  const cjk = !!(query && query.cjk);
  const terms = [search];
  if (cjk && variantsReady) {
    const list = await withTimeout(
      Promise.resolve(variantsReady)
        .then((v) => (Array.isArray(v) ? v : []))
        .catch(() => []),
      4000,
      []
    );
    list.forEach((v) => {
      if (v && !terms.includes(v)) terms.push(v);
    });
  }

  const langs = cjk ? "&languages=zh" : "";
  const settled = await Promise.allSettled(
    terms.slice(0, 3).map((t) => fetchJSON("https://gutendex.com/books/?search=" + enc(t) + langs, { timeout: 7000 }))
  );
  const good = settled.filter((s) => s.status === "fulfilled");
  if (!good.length) throw settled[0].reason;

  const byId = new Map();
  let ms = 0;
  good.forEach((s) => {
    ms = Math.max(ms, s.value.ms);
    (s.value.data.results || []).forEach((b) => {
      if (b && b.id != null && !byId.has(b.id)) byId.set(b.id, b);
    });
  });

  const items = Array.from(byId.values())
    .slice(0, 12)
    .map((b) => {
      const formats = b.formats || {};
      const subjects = asArray(b.subjects);
      const txt = pickGutenbergText(formats);
      return item("gutenberg", "gutenberg:" + b.id, {
        title: b.title || "",
        author: asText((b.authors || []).map((a) => a.name)) || "佚名",
        year: null,
        cat: mapCat(subjects.join(" ")),
        tags: subjects.slice(0, 3),
        popularity: Number(b.download_count) || 0,
        blurb: subjects.slice(0, 4).join(" · ") || "Project Gutenberg 收录的公共领域电子书。",
        cover: httpsify(formats["image/jpeg"]),
        link: "https://www.gutenberg.org/ebooks/" + b.id,
        fulltext: txt ? [{ kind: "gutenberg", url: txt, certainty: "verified" }] : []
      });
    });

  return ok(items, ms, cjk ? { note: "已按中文（zh）公版书过滤" } : undefined);
}

/* ---------- Open Library ---------- */

const OL_FIELDS = [
  "key",
  "title",
  "author_name",
  "first_publish_year",
  "cover_i",
  "subject",
  "edition_count",
  "ia",
  "number_of_pages_median",
  "ratings_average",
  "ratings_count",
  "first_sentence"
].join(",");

async function searchOpenLibrary({ search }) {
  const base = "https://openlibrary.org/search.json?limit=12&fields=" + OL_FIELDS;
  /* 先按书名精确查；查不到再退回全文检索（噪声由相关性闸门兜住） */
  const attempts = ["&title=" + enc(search), "&q=" + enc(search)];
  let docs = [];
  let ms = 0;
  let lastError = null;

  for (const qs of attempts) {
    try {
      const r = await fetchJSON(base + qs, { timeout: 6000 });
      ms += r.ms;
      docs = r.data.docs || [];
      if (docs.length) break;
    } catch (e) {
      lastError = e;
      if (e.code === "timeout") break;
    }
  }
  if (!docs.length && lastError) throw lastError;

  const items = docs.map((d) => {
    const subjects = asArray(d.subject);
    const firstSentence = asArray(d.first_sentence)[0];
    const ia = asArray(d.ia)[0];
    return item("openlibrary", "ol:" + String(d.key || "").replace("/works/", ""), {
      title: d.title || "",
      author: asText(d.author_name) || "佚名",
      year: d.first_publish_year || null,
      cat: mapCat(subjects.slice(0, 5).join(" ")),
      tags: subjects.slice(0, 3),
      rating: d.ratings_average ? Math.round(d.ratings_average * 20) / 10 : null,
      pages: d.number_of_pages_median || null,
      popularity: Number(d.ratings_count) || Number(d.edition_count) || 0,
      blurb: String(firstSentence || "").trim() || subjects.slice(0, 4).join(" · ") || "Open Library 收录的书目条目。",
      cover: d.cover_i ? "https://covers.openlibrary.org/b/id/" + d.cover_i + "-M.jpg" : null,
      link: "https://openlibrary.org" + (d.key || ""),
      /* 只记 identifier，真实文件名在下载时用 metadata 解析，不再猜 _djvu.txt */
      fulltext: ia ? [{ kind: "ia", identifier: ia, certainty: "likely" }] : []
    });
  });
  return ok(items, ms);
}

/* ---------- Internet Archive ---------- */

/* CWFAP 等计划在 archive 上灌了几十万条网文，标题常包含你要的书名，会把真书挤掉。
 * collection 必须一起查回来，否则过滤形同虚设。 */
const IA_JUNK = /CWFAP|中文网络小说存档计划|番茄小说|网络小说存档|起点中文|网络小说/i;
const IA_FIELDS = ["identifier", "title", "creator", "year", "downloads", "subject", "collection", "language"];

async function searchArchive({ search }) {
  const fl = IA_FIELDS.map((f) => "fl%5B%5D=" + f).join("&");
  const phrase = search.replace(/"/g, "");
  const build = (field) =>
    "https://archive.org/advancedsearch.php?q=" +
    enc(field + ':("' + phrase + '") AND mediatype:(texts)') +
    "&" +
    fl +
    "&rows=24&page=1&output=json&sort%5B%5D=downloads+desc";

  /* 标题与作者拆成两条简单查询并行跑，比一条 OR 短语查询快得多，也不容易超时 */
  const urls = [build("title")];
  if (search.length <= 12) urls.push(build("creator"));

  const settled = await Promise.allSettled(
    urls.map((u) => fetchJSON(u, { timeout: 8500 }))
  );
  const good = settled.filter((s) => s.status === "fulfilled");
  if (!good.length) throw settled[0].reason;

  const byId = new Map();
  let ms = 0;
  good.forEach((s) => {
    ms = Math.max(ms, s.value.ms);
    const docs = (s.value.data && s.value.data.response && s.value.data.response.docs) || [];
    docs.forEach((d) => {
      if (!d || !d.identifier || byId.has(d.identifier)) return;
      const hay = asArray(d.subject).concat(asArray(d.collection)).join(" ");
      if (IA_JUNK.test(hay)) return;
      byId.set(d.identifier, d);
    });
  });

  const nq = normalize(search);
  const items = Array.from(byId.values())
    .map((d) => {
      const subjects = asArray(d.subject);
      const id = d.identifier;
      return item("archive", "ia:" + id, {
        title: asArray(d.title)[0] || "",
        author: asText(d.creator) || "佚名",
        year: pickYear(asArray(d.year)[0]),
        cat: mapCat(subjects.join(" ")),
        tags: subjects.slice(0, 3),
        popularity: Number(d.downloads) || 0,
        blurb: subjects.slice(0, 4).join(" · ") || "Internet Archive 扫描本，提供 OCR 全文。",
        cover: "https://archive.org/services/img/" + id,
        link: "https://archive.org/details/" + id,
        fulltext: [{ kind: "ia", identifier: id, certainty: "likely" }]
      });
    })
    .sort((a, b) => {
      const ta = normalize(a.title);
      const tb = normalize(b.title);
      const rank = (t) => (t === nq ? 3 : t.startsWith(nq) ? 2 : t.includes(nq) ? 1 : 0);
      const diff = rank(tb) - rank(ta);
      if (diff) return diff;
      if (ta.length !== tb.length) return ta.length - tb.length;
      return (b.popularity || 0) - (a.popularity || 0);
    })
    .slice(0, 12);

  return ok(items, ms);
}

/* ---------- 中文维基文库 ---------- */

const NOT_A_BOOK = /判决书|裁定书|通知书|决定书|公告|条例|实施办法|批复|复函|会议纪要|^(目录|索引|列表|附录)$/;

function wikiItem(title, author, snippet, certainty, extra) {
  const link = "https://zh.wikisource.org/wiki/" + enc(title);
  return item(
    "wikisource",
    "ws:" + title,
    Object.assign(
      {
        title,
        author: author || "佚名",
        cat: mapCat(title + " " + snippet),
        popularity: 0,
        blurb: snippet || "中文维基文库收录的公共领域文献，可直接导出全文。",
        link,
        fulltext: [{ kind: "wiki", page: title, url: link, certainty }]
      },
      extra || {}
    )
  );
}

function splitWikiTitle(raw) {
  const m = /^(.+?)\s*[（(]([^）)]{2,12})[）)]$/.exec(raw);
  if (m && !/\d/.test(m[2])) return { title: m[1].trim(), author: m[2].trim() };
  return { title: raw, author: "佚名" };
}

async function searchWikisource({ search, variantsReady }) {
  const seen = new Set();
  const items = [];
  const push = (rawTitle, snippet, certainty, extra) => {
    const title = String(rawTitle || "").trim();
    if (!title || seen.has(title)) return;
    if (/[\/／]/.test(title) || NOT_A_BOOK.test(title)) return;
    seen.add(title);
    const parts = splitWikiTitle(title);
    items.push(wikiItem(parts.title, parts.author, snippet, certainty, extra));
  };

  let ms = 0;

  /* 繁简变体与精确页查询并行跑，不互相等待 */
  const variantsJob = withTimeout(
    Promise.resolve(variantsReady)
      .then((list) => (Array.isArray(list) && list.length ? list : [search]))
      .catch(() => [search]),
    4500,
    [search]
  );

  /* 1) 精确页：converttitles 同时解决简繁与重定向，命中即书名级页面 */
  try {
    const r = await fetchJSON(
      "https://zh.wikisource.org/w/api.php?action=query&titles=" +
        enc(search) +
        "&converttitles=1&redirects=1&prop=info&format=json&formatversion=2",
      { timeout: 5000 }
    );
    ms += r.ms;
    const pages = (r.data && r.data.query && r.data.query.pages) || [];
    pages.forEach((p) => {
      if (p && p.pageid && !p.missing) push(p.title, "", "verified");
    });
  } catch (e) {
    /* 精确查询失败不致命，继续走标题检索 */
  }

  /* 2) 标题检索：原查询与繁简变体各查一次 */
  const variants = (await variantsJob).slice(0, 3);
  const titleHits = await Promise.allSettled(
    variants.map((v) =>
      fetchJSON(
        "https://zh.wikisource.org/w/api.php?action=query&list=search&srsearch=" +
          enc("intitle:" + v) +
          "&srlimit=8&srnamespace=0&format=json&formatversion=2",
        { timeout: 5500 }
      )
    )
  );
  titleHits.forEach((s) => {
    if (s.status !== "fulfilled") return;
    ms = Math.max(ms, s.value.ms);
    const hits = (s.value.data && s.value.data.query && s.value.data.query.search) || [];
    hits.forEach((h) => push(h.title, stripHtml(h.snippet).replace(/…+/g, "…"), "likely"));
  });

  /* 3) 标题级都没有时退回全文检索，结果一律标成 guess，由闸门降级处理 */
  if (!items.length) {
    try {
      const r = await fetchJSON(
        "https://zh.wikisource.org/w/api.php?action=query&list=search&srsearch=" +
          enc(search) +
          "&srlimit=8&srnamespace=0&format=json&formatversion=2",
        { timeout: 5500 }
      );
      ms += r.ms;
      const hits = (r.data && r.data.query && r.data.query.search) || [];
      hits.forEach((h) =>
        push(h.title, stripHtml(h.snippet).replace(/…+/g, "…"), "guess", { related: true })
      );
    } catch (e) {
      /* 兜底失败就按现有结果返回 */
    }
  }

  return ok(items, ms);
}

/* ---------- Google Books ---------- */

async function searchGoogleBooks({ search, env }) {
  const key = (env && env.GOOGLE_BOOKS_KEY) || "";
  const url =
    "https://www.googleapis.com/books/v1/volumes?q=" +
    enc(search) +
    "&maxResults=10&printType=books" +
    (key ? "&key=" + enc(key) : "");

  const { data, ms } = await fetchJSON(url, { timeout: 6000 });
  const items = (data.items || []).map((raw) => {
    const v = raw.volumeInfo || {};
    const links = v.imageLinks || {};
    const cover = links.thumbnail || links.smallThumbnail || null;
    const categories = asArray(v.categories);
    return item("googlebooks", "gb:" + raw.id, {
      title: v.title || "",
      author: asText(v.authors) || "佚名",
      year: pickYear(v.publishedDate),
      cat: mapCat(categories.join(" ")),
      tags: categories.slice(0, 3),
      rating: v.averageRating ? Math.round(v.averageRating * 20) / 10 : null,
      pages: v.pageCount || null,
      popularity: Number(v.ratingsCount) || 0,
      blurb: stripHtml(v.description) || "Google Books 收录书目。",
      cover: httpsify(cover),
      link: v.infoLink || v.previewLink || null,
      /* 无 key 时配额极低，只当补充元数据：降权、不参与正文 */
      weight: key ? 1 : 0.6,
      fulltext: []
    });
  });

  return ok(items, ms, {
    degraded: !key,
    note: key ? "" : "未配置 API key，仅作补充元数据，已降权"
  });
}

/* ---------- DOAB / OAPEN（DSpace REST，开放获取图书） ---------- */

const DSPACE_HOSTS = {
  doab: "https://directory.doabooks.org",
  oapen: "https://library.oapen.org"
};

function dspaceMeta(list, key) {
  const out = [];
  (Array.isArray(list) ? list : []).forEach((m) => {
    if (m && m.key === key && m.value != null && m.value !== "") out.push(String(m.value));
  });
  return out;
}

function dspacePdf(host, bitstreams) {
  const list = Array.isArray(bitstreams) ? bitstreams : [];
  const pdf = list.find(
    (b) => /pdf/i.test(String((b && b.format) || "")) || /\.pdf$/i.test(String((b && b.name) || ""))
  );
  const pick = pdf || list.find((b) => b && b.retrieveLink);
  if (!pick || !pick.retrieveLink) return null;
  const link = String(pick.retrieveLink);
  return /^https?:/i.test(link) ? link : host + (link.charAt(0) === "/" ? "" : "/") + link;
}

function dspaceItem(sourceId, host, raw) {
  const meta = (raw && raw.metadata) || [];
  const title = dspaceMeta(meta, "dc.title")[0] || String((raw && raw.name) || "").trim();
  if (!title) return null;

  const authors = dspaceMeta(meta, "dc.contributor.author").concat(dspaceMeta(meta, "dc.creator"));
  const subjects = dspaceMeta(meta, "dc.subject");
  const abstract = dspaceMeta(meta, "dc.description.abstract")[0] || dspaceMeta(meta, "dc.description")[0] || "";
  const issued = dspaceMeta(meta, "dc.date.issued")[0] || dspaceMeta(meta, "dc.date.available")[0] || "";
  const publisher = dspaceMeta(meta, "dc.publisher")[0] || "";
  const handle = String((raw && raw.handle) || "").replace(/^\/?/, "");
  const pdf = dspacePdf(host, raw && raw.bitstreams);

  return item(sourceId, sourceId + ":" + ((raw && raw.uuid) || title), {
    title,
    author: asText(authors) || "佚名",
    year: pickYear(issued),
    cat: mapCat(subjects.join(" ")),
    tags: subjects.slice(0, 3),
    blurb:
      stripHtml(abstract).slice(0, 240) ||
      (publisher ? publisher + " · 开放获取图书。" : "开放获取图书，可直接打开全文 PDF。"),
    link: handle ? host + "/handle/" + handle : null,
    /* PDF 不走 TXT 管线，标记为外部全文，前端直接开链接 */
    fulltext: pdf ? [{ kind: "external", url: pdf, certainty: "verified" }] : []
  });
}

function searchDspace(sourceId) {
  const host = DSPACE_HOSTS[sourceId];
  return async ({ search }) => {
    const { data, ms } = await fetchJSON(
      host + "/rest/search?query=" + enc(search) + "&expand=metadata,bitstreams&limit=12",
      { timeout: 8000 }
    );
    let rows = Array.isArray(data) ? data : (data && (data.results || data.items)) || [];

    /* 个别 DSpace 版本的搜索结果不带 metadata，按 uuid 补查条目详情 */
    const needDetail = rows.filter((r) => r && r.uuid && !r.metadata).slice(0, 6);
    if (needDetail.length) {
      const settled = await Promise.allSettled(
        needDetail.map((r) =>
          fetchJSON(host + "/rest/items/" + enc(r.uuid) + "?expand=metadata,bitstreams", { timeout: 6000 })
        )
      );
      const byUuid = new Map();
      settled.forEach((s) => {
        if (s.status === "fulfilled" && s.value.data && s.value.data.uuid) byUuid.set(s.value.data.uuid, s.value.data);
      });
      rows = rows.map((r) => (r && r.uuid && byUuid.has(r.uuid) ? byUuid.get(r.uuid) : r));
    }

    const items = rows.map((r) => dspaceItem(sourceId, host, r)).filter(Boolean).slice(0, 12);
    return ok(items, ms);
  };
}

/* ---------- 导出 ---------- */

const ADAPTERS = {
  gutenberg: searchGutenberg,
  openlibrary: searchOpenLibrary,
  archive: searchArchive,
  wikisource: searchWikisource,
  googlebooks: searchGoogleBooks,
  doab: searchDspace("doab"),
  oapen: searchDspace("oapen")
};

export const SOURCES = SOURCE_DEFS.map((def) => ({
  id: def.id,
  name: def.name,
  site: def.site,
  note: def.note,
  search: ADAPTERS[def.id]
}));
