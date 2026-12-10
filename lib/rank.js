/* 相关性打分、闸门与合并去重。
 * 核心原则：只放行「查询词在书名或作者里命中」的条目，弱相关单独降级，完全不相关的直接丢弃，
 * 不再用「相关结果不够就拿 0 分条目凑数」的做法。
 * 查询词的繁简变体（维基文库标题多为繁体）同样参与命中判断与合并键。 */

import { normalize } from "./query.js";

const CERTAINTY_RANK = { verified: 3, likely: 2, guess: 1 };
const CERTAINTY_BONUS = { verified: 12, likely: 6, guess: 2 };
const LEVEL_RANK = { exact: 3, strong: 2, weak: 1, none: 0 };

const cleanAuthor = (value) =>
  normalize(value)
    .replace(/佚名|unknown|anonymous/g, "")
    .trim();

export function bestCertainty(list) {
  let best = null;
  for (const f of list || []) {
    const c = f && f.certainty;
    if (!best || (CERTAINTY_RANK[c] || 0) > (CERTAINTY_RANK[best] || 0)) best = c;
  }
  return best;
}

/* 每个查询词对应一组候选写法（原词 + 繁简变体），命中任意一个即算该词命中 */
function tokenGroups(query) {
  const base = (query.tokens && query.tokens.length ? query.tokens : [normalize(query.search)]).filter(Boolean);
  const groups = base.map((t) => [t]);
  const variants = (query.variants || []).filter((v) => v && v !== query.search);

  variants.forEach((v) => {
    const parts = normalize(v).split(" ").filter(Boolean);
    if (parts.length !== base.length) return;
    parts.forEach((p, i) => {
      if (p && !groups[i].includes(p)) groups[i].push(p);
    });
  });

  return groups;
}

/* 标题归一到查询的主写法，保证「三体」与「三體」合并成一条 */
function titleKey(title, query) {
  const n = normalize(title);
  const variants = (query.variants || []).map(normalize).filter(Boolean);
  if (variants.length > 1 && variants.includes(n)) return variants[0];
  return n;
}

export function scoreItem(item, query) {
  const groups = tokenGroups(query);
  const nTitle = normalize(item.title);
  const nAuthor = cleanAuthor(item.author);
  const nTags = normalize((item.tags || []).join(" "));
  const nBlurb = normalize(item.blurb);
  const nq = groups.map((g) => g[0]).join(" ");

  let score = 0;
  let titleHits = 0;
  let authorHits = 0;
  let matched = 0;

  groups.forEach((group) => {
    let bestTitle = 0;
    let bestAuthor = 0;
    let bestMeta = 0;

    group.forEach((t) => {
      let th = 0;
      if (nTitle === t) th = 100;
      else if (nTitle.startsWith(t)) th = 60;
      else if (nTitle.includes(t)) th = 40;
      if (th > bestTitle) bestTitle = th;

      let ah = 0;
      if (nAuthor) {
        if (nAuthor === t || nAuthor.split(" ").includes(t)) ah = 70;
        else if (nAuthor.includes(t)) ah = 30;
      }
      if (ah > bestAuthor) bestAuthor = ah;

      if (!th && !ah) {
        let mh = 0;
        if (nTags.includes(t)) mh = 8;
        else if (nBlurb.includes(t)) mh = 4;
        if (mh > bestMeta) bestMeta = mh;
      }
    });

    if (bestTitle) {
      score += bestTitle;
      titleHits++;
    }
    if (bestAuthor) {
      score += bestAuthor;
      authorHits++;
    }
    if (!bestTitle && !bestAuthor && bestMeta) score += bestMeta;
    if (bestTitle || bestAuthor || bestMeta) matched++;
  });

  const inTitle = (t) => nTitle.includes(t);
  if (groups.length > 1 && groups.every((g) => g.some(inTitle))) score += 45;
  if (nTitle === nq) score += 30;

  /* 查询带「全集 / 合集」之类后缀时，书名反而更短，按命中处理 */
  if (!titleHits && nTitle.length >= 2 && groups.some((g) => g.some((t) => t.includes(nTitle)))) {
    score += 35;
    titleHits++;
    matched = Math.max(matched, 1);
  }

  const exactTitle = nTitle === nq || groups.some((g) => g.some((t) => nTitle === t));
  let level = "none";
  if (matched === groups.length && (titleHits > 0 || authorHits > 0)) {
    level = exactTitle ? "exact" : "strong";
  } else if (matched > 0) {
    level = "weak";
  }

  score += CERTAINTY_BONUS[bestCertainty(item.fulltext)] || 0;
  if (item.rating) score += Math.min(15, item.rating * 1.5);
  if (item.popularity) score += Math.min(8, Math.log10(1 + item.popularity) * 2);
  score *= item.weight || 1;

  return { score, level, matched, titleHits, authorHits, tokens: groups.length };
}

/* same：确定同一作者；script：一方中文一方拉丁，多半是同一人的不同写法；diff：确实不同 */
function authorRelation(a, b) {
  const na = cleanAuthor(a);
  const nb = cleanAuthor(b);
  if (!na || !nb) return "same";
  if (na === nb || na.includes(nb) || nb.includes(na)) return "same";
  const setA = new Set(na.split(" ").filter(Boolean));
  if (nb.split(" ").filter(Boolean).some((t) => setA.has(t))) return "same";
  const cjkA = /[\u4e00-\u9fff]/.test(na);
  const cjkB = /[\u4e00-\u9fff]/.test(nb);
  return cjkA === cjkB ? "diff" : "script";
}

function pickAuthor(items) {
  const list = items.map((it) => cleanAuthor(it.author)).filter(Boolean);
  if (!list.length) return "佚名";
  const cjk = list.find((a) => /[\u4e00-\u9fff]/.test(a));
  if (cjk) return cjk;
  return list.slice().sort((a, b) => b.length - a.length)[0];
}

function buildBook(list) {
  const items = list.map((s) => s.item);
  const best = list.reduce((a, b) => (b.score > a.score ? b : a));
  const author = pickAuthor(items);
  const authorAlt = [];

  const sources = [];
  const links = [];
  const fulltext = [];
  const seenSource = new Set();
  const seenLink = new Set();
  const seenFulltext = new Set();

  items.forEach((it) => {
    const src = it.source || {};
    if (src.id && !seenSource.has(src.id)) {
      seenSource.add(src.id);
      sources.push({ id: src.id, name: src.name, site: src.site });
    }
    if (it.link && !seenLink.has(it.link)) {
      seenLink.add(it.link);
      links.push({ source: src.id, name: src.name, url: it.link });
    }
    (it.fulltext || []).forEach((f) => {
      const key = f.url || f.identifier || f.page;
      if (!key || seenFulltext.has(key)) return;
      seenFulltext.add(key);
      fulltext.push(Object.assign({}, f, { source: src.id, sourceName: src.name }));
    });
    const alt = cleanAuthor(it.author);
    if (alt && alt !== cleanAuthor(author) && !authorAlt.includes(alt)) authorAlt.push(alt);
  });

  fulltext.sort((a, b) => (CERTAINTY_RANK[b.certainty] || 0) - (CERTAINTY_RANK[a.certainty] || 0));

  const first = (fn) => {
    for (const it of items) {
      const v = fn(it);
      if (v != null && v !== "") return v;
    }
    return null;
  };
  const maxOf = (fn) => {
    let best = null;
    items.forEach((it) => {
      const v = fn(it);
      if (v != null && v !== "" && (best == null || v > best)) best = v;
    });
    return best;
  };
  const longest = (fn) =>
    items.reduce((acc, it) => {
      const v = fn(it) || "";
      return v.length > acc.length ? v : acc;
    }, "");

  const coverItem =
    items.find((it) => it.cover && it.source && it.source.id === "openlibrary") ||
    items.find((it) => it.cover && it.source && it.source.id === "googlebooks") ||
    items.find((it) => it.cover);

  return {
    id: items[0].id,
    title: first((it) => it.title) || items[0].title,
    author,
    authorAlt,
    year: first((it) => it.year),
    cat: first((it) => (it.cat && it.cat !== "其他" ? it.cat : null)) || "其他",
    tags: Array.from(new Set(items.flatMap((it) => it.tags || []).filter(Boolean))).slice(0, 5),
    rating: maxOf((it) => it.rating),
    pages: maxOf((it) => it.pages),
    popularity: maxOf((it) => it.popularity) || 0,
    blurb: longest((it) => it.blurb),
    cover: coverItem ? coverItem.cover : null,
    links,
    sources,
    fulltext,
    related: items.some((it) => it.related),
    match: {
      level: best.level,
      score: Math.round(best.score),
      matched: best.matched,
      tokens: best.tokens
    }
  };
}

function mergeItems(scored, query) {
  const byTitle = new Map();
  scored.forEach((s) => {
    const key = titleKey(s.item.title, query);
    if (!key) return;
    if (!byTitle.has(key)) byTitle.set(key, []);
    byTitle.get(key).push(s);
  });

  const books = [];
  byTitle.forEach((group) => {
    const clusters = [];
    group.forEach((s) => {
      const target = clusters.find((c) => authorRelation(c.author, s.item.author) !== "diff");
      if (target) {
        target.items.push(s);
        if (s.item.source && s.item.source.id) target.sources.add(s.item.source.id);
      } else {
        clusters.push({
          author: s.item.author,
          items: [s],
          sources: new Set(s.item.source && s.item.source.id ? [s.item.source.id] : [])
        });
      }
    });

    /* 同一书名、作者写法不同（简繁或拼音）但来自互不重叠的书源时，视为同一本书；
     * 同一书源自己列出两个作者，才是真的两本书。 */
    const merged = [];
    clusters.forEach((c) => {
      const target = merged.find((m) => !Array.from(c.sources).some((id) => m.sources.has(id)));
      if (target) {
        c.items.forEach((s) => target.items.push(s));
        c.sources.forEach((id) => target.sources.add(id));
      } else {
        merged.push({ items: c.items.slice(), sources: new Set(c.sources) });
      }
    });

    merged.forEach((c) => books.push(buildBook(c.items)));
  });
  return books;
}

export function rankAndMerge(items, query) {
  const scored = [];
  (items || []).forEach((it) => {
    if (!it || !it.title) return;
    const s = scoreItem(it, query);
    if (s.level === "none") return;
    scored.push({ item: it, score: s.score, level: s.level, matched: s.matched, tokens: s.tokens });
  });

  const books = mergeItems(scored, query);
  const strong = [];
  const loose = [];
  books.forEach((b) => (b.match.level === "weak" ? loose : strong).push(b));

  const byScore = (a, b) => {
    const lv = (LEVEL_RANK[b.match.level] || 0) - (LEVEL_RANK[a.match.level] || 0);
    if (lv) return lv;
    return b.match.score - a.match.score;
  };
  strong.sort(byScore);
  loose.sort(byScore);

  return {
    books: strong.slice(0, 40),
    loose: loose.slice(0, 12),
    dropped: (items || []).length - scored.length
  };
}
