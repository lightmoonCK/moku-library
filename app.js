/* 墨库 · 检索与全文导出（前端）
 * 检索走 NDJSON 流：每个书源一落地就重绘一次，慢源不阻塞快源；
 * 下载走分阶段进度，失败时给出具体原因，并支持重试与换书源。 */
(function () {
  "use strict";

  const $ = (sel, root) => (root || document).querySelector(sel);
  const enc = encodeURIComponent;
  const esc = (str) =>
    String(str == null ? "" : str).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const SOURCE_LIST = [
    { id: "gutenberg", name: "Project Gutenberg", site: "https://www.gutenberg.org", note: "公共领域全文 · 直接给 TXT" },
    { id: "openlibrary", name: "Open Library", site: "https://openlibrary.org", note: "书目元数据 · 评分与页数" },
    { id: "archive", name: "Internet Archive", site: "https://archive.org", note: "扫描本 OCR 全文" },
    { id: "wikisource", name: "中文维基文库", site: "https://zh.wikisource.org", note: "公版中文古籍与名篇" },
    { id: "googlebooks", name: "Google Books", site: "https://books.google.com", note: "书目 · 简介 · 评分（补充源）" },
    { id: "doab", name: "DOAB", site: "https://www.doabooks.org", note: "开放获取学术书 · 全文 PDF" },
    { id: "oapen", name: "OAPEN Library", site: "https://library.oapen.org", note: "开放获取学术书 · 全文 PDF" }
  ];

  const HOT = ["三体", "东野圭吾", "狂人日记", "百年孤独", "Pride and Prejudice"];
  const LEVEL_LABEL = { exact: "精确命中", strong: "相关", weak: "弱相关" };
  const LEVEL_RANK = { exact: 3, strong: 2, weak: 1 };
  const STATUS_LABEL = { ok: "正常", timeout: "超时", quota: "配额受限", error: "不可用", skipped: "已跳过", idle: "待检索" };
  const CERT_LABEL = { verified: "已校验", likely: "待校验", guess: "猜测" };

  const els = {
    form: $("#searchForm"),
    input: $("#q"),
    searchRow: $("#searchForm .search-row"),
    progress: $("#progress"),
    results: $("#results"),
    queryText: $("#queryText"),
    summary: $("#summaryText"),
    sourceStatus: $("#sourceStatus"),
    stateFilter: $("#stateFilter"),
    catFilter: $("#catFilter"),
    sortFilter: $("#sortFilter"),
    resultList: $("#resultList"),
    looseBox: $("#looseBox"),
    srcSummary: $("#srcSummary"),
    toast: $("#toast"),
    toastText: $("#toast .toast-text"),
    bookModal: $("#bookModal"),
    modalBody: $("#modalBody"),
    sourcesModal: $("#sourcesModal"),
    sourceGrid: $("#sourceGrid")
  };

  const state = {
    query: "",
    books: [],
    loose: [],
    sources: [],
    dropped: 0,
    took: 0,
    partial: false,
    cached: false,
    streaming: false,
    loading: false,
    error: "",
    filterState: "all",
    filterCat: "全部",
    sort: "relevance",
    current: null
  };

  const rowState = new Map();
  const prevStatus = {};
  let scoreMax = 1;
  let searchCtrl = null;
  let toastTimer = null;
  let loadingTimer = null;
  let loadingStarted = 0;

  /* ---------- 小工具 ---------- */

  function toast(msg, ms) {
    const dur = ms || 3600;
    els.toastText.textContent = msg;
    els.toast.style.setProperty("--toast-ms", dur + "ms");
    els.toast.classList.remove("show");
    void els.toast.offsetWidth;
    els.toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove("show"), dur);
  }

  function setBusy(on) {
    els.form.classList.toggle("is-busy", on);
    els.progress.classList.toggle("is-on", on);
  }

  const findBook = (id) => state.books.find((b) => b.id === id) || state.loose.find((b) => b.id === id) || null;
  const hasFulltext = (book) => (book.fulltext || []).length > 0;
  const matchLevel = (book) => (book.match && book.match.level) || "strong";

  function certaintyOf(book) {
    const list = book.fulltext || [];
    if (!list.length) return null;
    if (list.some((f) => f.certainty === "verified")) return "verified";
    if (list.some((f) => f.certainty === "likely")) return "likely";
    return "guess";
  }

  const isExternal = (cand) => !!(cand && cand.kind === "external");

  function fulltextBadge(book) {
    const list = book.fulltext || [];
    if (list.length && list.every(isExternal)) return '<span class="badge badge-full">开放获取 · PDF</span>';
    const c = certaintyOf(book);
    if (c === "verified") return '<span class="badge badge-full">全文 · 已校验</span>';
    if (c === "likely") return '<span class="badge badge-likely">全文 · 待校验</span>';
    if (c === "guess") return '<span class="badge badge-weak">可能有全文</span>';
    return '<span class="badge">仅书目</span>';
  }

  const sourceShort = (s) => {
    if (!s || s.status === "idle") return "待检索";
    if (s.status === "ok") return `${s.count} 条 · ${s.ms || 0} ms`;
    if (s.status === "skipped") return "已跳过";
    return STATUS_LABEL[s.status] || s.status;
  };

  const sourceLong = (s) => {
    if (!s || s.status === "idle") return "待检索";
    if (s.status === "ok") {
      return `正常 · ${s.count} 条 · ${s.ms || 0} ms` + (s.degraded ? " · 已降权" : "");
    }
    if (s.status === "skipped") return s.note || "已跳过";
    return (STATUS_LABEL[s.status] || s.status) + (s.error ? " · " + s.error : "");
  };

  function coverHTML(book) {
    const img = book.cover
      ? `<img src="${esc(book.cover)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">`
      : "";
    const initial = esc(String(book.title || "书").trim().slice(0, 1) || "书");
    return `<span class="cover">${img}<span class="cover-fallback">${initial}</span></span>`;
  }

  /* ---------- 渲染 ---------- */

  const srcHTML = (s) =>
    `<span class="src" data-id="${esc(s.id)}" data-status="${esc(s.status)}" title="${esc(sourceLong(s))}"><i></i><b>${esc(
      s.name
    )}</b><em>${esc(sourceShort(s))}</em></span>`;

  function renderSourceStrip() {
    const list = state.sources.length
      ? state.sources
      : SOURCE_LIST.map((d) => ({ id: d.id, name: d.name, status: "idle", count: 0, ms: 0 }));

    /* 复用节点：只改状态与文字，状态变了才点一下，不整条重绘 */
    const nodes = Array.from(els.sourceStatus.children);
    const reusable = nodes.length === list.length && list.every((s, i) => nodes[i].dataset.id === s.id);
    if (!reusable) els.sourceStatus.innerHTML = list.map(srcHTML).join("");

    Array.from(els.sourceStatus.children).forEach((node, i) => {
      const s = list[i];
      const changed = prevStatus[s.id] !== undefined && prevStatus[s.id] !== s.status;
      node.dataset.status = s.status;
      node.title = sourceLong(s);
      const name = node.querySelector("b");
      const short = node.querySelector("em");
      if (name) name.textContent = s.name;
      if (short) short.textContent = sourceShort(s);
      if (changed) {
        node.classList.add("is-changed");
        setTimeout(() => node.classList.remove("is-changed"), 520);
      }
      prevStatus[s.id] = s.status;
    });

    const okCount = state.sources.filter((s) => s.status === "ok").length;
    els.srcSummary.textContent = state.sources.length
      ? `${okCount} / ${state.sources.length} 个书源可用`
      : `${SOURCE_LIST.length} 个公开书源`;
  }

  function renderToolbar() {
    const full = state.books.filter(hasFulltext).length;
    const items = [
      { key: "all", label: "全部", count: state.books.length },
      { key: "full", label: "有全文", count: full },
      { key: "meta", label: "仅书目", count: state.books.length - full },
      { key: "weak", label: "弱相关", count: state.loose.length }
    ];

    els.stateFilter.innerHTML = items
      .map(
        (it) =>
          `<button type="button" data-state="${it.key}" class="${state.filterState === it.key ? "is-active" : ""}"${
            it.count ? "" : " disabled"
          }>${it.label}<span class="count">${it.count}</span></button>`
      )
      .join("");

    const pool = state.filterState === "weak" ? state.loose : state.books;
    const cats = ["全部"].concat(Array.from(new Set(pool.map((b) => b.cat).filter(Boolean))));
    if (!cats.includes(state.filterCat)) state.filterCat = "全部";
    els.catFilter.innerHTML = cats
      .map((c) => `<button type="button" data-cat="${esc(c)}" class="${state.filterCat === c ? "is-active" : ""}">${esc(c)}</button>`)
      .join("");

    Array.from(els.sortFilter.querySelectorAll("button")).forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.sort === state.sort);
    });
  }

  function visibleBooks() {
    let list;
    if (state.filterState === "weak") list = state.loose.slice();
    else if (state.filterState === "full") list = state.books.filter(hasFulltext);
    else if (state.filterState === "meta") list = state.books.filter((b) => !hasFulltext(b));
    else list = state.books.slice();

    if (state.filterCat !== "全部") list = list.filter((b) => b.cat === state.filterCat);

    if (state.sort === "rating") {
      list.sort((a, b) => (b.rating == null ? -1 : b.rating) - (a.rating == null ? -1 : a.rating));
    } else if (state.sort === "popularity") {
      list.sort((a, b) => (b.popularity || 0) - (a.popularity || 0));
    } else if (state.sort === "year") {
      list.sort((a, b) => (b.year || 0) - (a.year || 0));
    } else {
      list.sort(
        (a, b) =>
          (LEVEL_RANK[matchLevel(b)] || 0) - (LEVEL_RANK[matchLevel(a)] || 0) ||
          ((b.match && b.match.score) || 0) - ((a.match && a.match.score) || 0)
      );
    }
    return list;
  }

  const STAGE_ORDER = ["resolve", "verify", "stream"];
  const STAGE_LABEL = { resolve: "解析", verify: "校验", stream: "传输" };
  const statusKey = (st) => (!st ? "" : st.phase + ":" + (st.phase === "running" ? st.stage : ""));
  const sizeText = (st) => (st.got ? Math.max(1, Math.round(st.got / 1024)) + " KB" : "");
  const dlLabel = (book, st) => {
    if (st && st.phase === "running") return '<span class="spin" aria-hidden="true"></span>导出中';
    const first = (book.fulltext || [])[0];
    if (isExternal(first)) return "打开全文 ↗";
    return hasFulltext(book) ? "下载 TXT" : "查找全文";
  };

  function statusHTML(book) {
    const st = rowState.get(book.id);
    if (!st) return "";

    if (st.phase === "running") {
      const at = Math.max(0, STAGE_ORDER.indexOf(st.stage));
      const steps = STAGE_ORDER.map((key, i) => {
        const cls = i < at ? "is-done" : i === at ? "is-active" : "";
        const spin = i === at ? '<span class="spin" aria-hidden="true"></span>' : "";
        return `<li class="dl-step ${cls}">${spin}<span>${STAGE_LABEL[key]}</span></li>`;
      }).join("");
      return `<div class="dl">
        <ol class="dl-steps" aria-label="导出进度">${steps}</ol>
        <span class="dl-bar"><i></i></span>
        <span class="dl-size">${sizeText(st)}</span>
        <button type="button" class="dl-cancel" data-cancel="${esc(book.id)}">取消</button>
      </div>`;
    }

    if (st.phase === "done") {
      return `<div class="dl"><span class="dl-done">已导出 ${Math.round(st.bytes / 1000)} 千字${
        st.source ? " · " + esc(st.source) : ""
      }${st.verified ? " · 书名已校验" : " · 书名未校验"}</span></div>`;
    }

    if (st.phase === "error") {
      const err = st.error || {};
      const canNext = st.candIndex != null && (book.fulltext || []).length > st.candIndex + 1;
      return `<div class="dl-error">
        <b>${esc(err.message || "导出失败")}</b>
        ${err.hint ? `<span>${esc(err.hint)}</span>` : ""}
        <span class="dl-actions">
          <button type="button" data-again="${esc(book.id)}">重试</button>
          ${canNext ? `<button type="button" data-next="${esc(book.id)}">换书源</button>` : ""}
          <button type="button" data-clear="${esc(book.id)}">收起</button>
        </span>
      </div>`;
    }

    return "";
  }

  function rowHTML(book, i) {
    const meta = [`<b>${esc(book.author)}</b>`];
    if (book.cat && book.cat !== "其他") meta.push(esc(book.cat));
    if (book.year) meta.push(esc(book.year));
    if (book.pages) meta.push(book.pages + " 页");
    meta.push((book.sources || []).length + " 个书源");

    const rating = book.rating
      ? `<b>${book.rating.toFixed(1)}</b><span>评分</span>`
      : '<b class="score-na">—</b><span>暂无评分</span>';

    const st = rowState.get(book.id);
    const key = statusKey(st);
    const running = !!(st && st.phase === "running");
    const score = (book.match && book.match.score) || 0;
    const width = Math.round(Math.min(1, score / scoreMax) * 100);

    return `<article class="row" data-id="${esc(book.id)}" data-phase="${key}">
      <span class="row-idx">${String(i + 1).padStart(3, "0")}</span>
      ${coverHTML(book)}
      <div class="row-info">
        <h3 class="row-title">${esc(book.title)}</h3>
        <p class="row-meta">${meta.join("<i>·</i>")}</p>
        ${book.blurb ? `<p class="row-blurb">${esc(book.blurb)}</p>` : ""}
      </div>
      <div class="row-state">
        ${fulltextBadge(book)}
        <span class="badge badge-match">${esc(LEVEL_LABEL[matchLevel(book)] || "相关")}</span>
      </div>
      <div class="row-score" title="相关度 ${score}">${rating}<span class="score-bar"><i style="width:${width}%"></i></span></div>
      <div class="row-actions">
        <button type="button" class="btn-dl" data-dl="${esc(book.id)}" data-key="${key}"${running ? " disabled" : ""}>${dlLabel(
      book,
      st
    )}</button>
        <button type="button" class="btn-ghost" data-open="${esc(book.id)}">详情</button>
      </div>
      <div class="row-status" data-key="${key}">${statusHTML(book)}</div>
    </article>`;
  }

  function renderLoose(known, start) {
    if (state.filterState === "weak" || !state.loose.length) {
      els.looseBox.hidden = true;
      els.looseBox.innerHTML = "";
      return;
    }
    els.looseBox.hidden = false;
    els.looseBox.innerHTML = `<div class="loose-head">
        <h3>相关度较低的结果</h3>
        <span>${state.loose.length} 条 · 只在标签或简介里命中查询词</span>
      </div>${state.loose.map((b, i) => rowHTML(b, i)).join("")}`;
    if (known) markRows(els.looseBox, known, start || 0);
  }

  function renderLoading() {
    const sk = `<div class="sk-row"><span class="sk"></span><span class="sk sk-cover"></span><span><span class="sk sk-title"></span><span class="sk sk-meta"></span></span><span class="sk sk-score"></span><span class="sk sk-btn"></span></div>`;
    els.resultList.innerHTML = `<div class="loading">
      <div class="loading-line"><span id="loadingText">正在连接书源…</span><span>${SOURCE_LIST.length} 个书源并行</span></div>
      <div class="loading-bar"><i></i></div>
      ${sk.repeat(4)}
    </div>`;
    els.looseBox.hidden = true;
    els.looseBox.innerHTML = "";
  }

  function renderEmpty() {
    const hasAny = state.books.length || state.loose.length;
    const failed = state.sources.filter((s) => s.status !== "ok" && s.status !== "skipped" && s.status !== "idle");

    let reason;
    if (state.error) reason = "检索接口出错：" + state.error;
    else if (hasAny) reason = "当前筛选条件下没有条目。";
    else if (failed.length) reason = "以下书源本次没有返回结果：" + failed.map((s) => `${s.name}（${sourceShort(s)}）`).join("、");
    else reason = "公开书源里没有书名或作者命中该查询的条目，换个更具体的书名或作者试试。";

    els.resultList.innerHTML = `<div class="empty">
      <h3>${hasAny ? "没有符合筛选的条目" : "没有命中「" + esc(state.query) + "」"}</h3>
      <p>${esc(reason)}</p>
      <div class="empty-actions">
        <button type="button" class="btn-primary" data-retry>重新检索</button>
        ${hasAny ? '<button type="button" class="btn-ghost" data-reset>清除筛选</button>' : ""}
        ${HOT.map((h) => `<button type="button" class="btn-ghost" data-q="${esc(h)}">${esc(h)}</button>`).join("")}
      </div>
    </div>`;
    els.looseBox.hidden = true;
    els.looseBox.innerHTML = "";
  }

  /* 新出现的行做交错入场；已经在场的行保持不动，避免流式刷新时整页闪 */
  function markRows(root, known, start) {
    let n = start || 0;
    root.querySelectorAll(".row").forEach((row) => {
      if (known.has(row.dataset.id)) return;
      row.style.setProperty("--i", String(Math.min(n, 8)));
      row.classList.add("is-new");
      n++;
    });
    return n;
  }

  function reflow() {
    els.resultList.classList.remove("is-reflow");
    void els.resultList.offsetWidth;
    els.resultList.classList.add("is-reflow");
  }

  function updateScoreMax() {
    scoreMax = state.books.concat(state.loose).reduce((m, b) => Math.max(m, (b.match && b.match.score) || 0), 1);
  }

  function renderList(animateNew) {
    if (state.loading && !state.books.length && !state.loose.length) {
      renderLoading();
      return;
    }
    updateScoreMax();
    const view = visibleBooks();
    if (!view.length) {
      renderEmpty();
      return;
    }
    const known =
      animateNew === false
        ? null
        : new Set(
            Array.from(els.resultList.querySelectorAll(".row"))
              .concat(Array.from(els.looseBox.querySelectorAll(".row")))
              .map((r) => r.dataset.id)
          );
    els.resultList.innerHTML = view.map((b, i) => rowHTML(b, i)).join("");
    const next = known ? markRows(els.resultList, known, 0) : 0;
    renderLoose(known, next);
  }

  function renderSummary() {
    if (state.loading && !state.books.length && !state.loose.length) {
      els.summary.textContent = `已等待 ${((Date.now() - loadingStarted) / 1000).toFixed(1)} 秒`;
      return;
    }
    if (state.error) {
      els.summary.textContent = "检索失败：" + state.error;
      return;
    }

    const ok = state.sources.filter((s) => s.status === "ok").length;
    const full = state.books.filter(hasFulltext).length;
    const parts = [
      `${state.books.length} 条结果`,
      `用时 ${state.took} 秒`,
      `${ok} / ${state.sources.length} 个书源可用`
    ];
    if (full) parts.push(`${full} 条有全文`);
    if (state.loose.length) parts.push(`${state.loose.length} 条弱相关`);
    if (state.dropped) parts.push(`丢弃 ${state.dropped} 条无关`);
    if (state.partial) parts.push("部分书源未响应");
    if (state.cached) parts.push("缓存命中");
    els.summary.textContent = parts.join(" · ");
  }

  function renderAll() {
    renderSourceStrip();
    renderToolbar();
    renderSummary();
    renderList();
  }

  /* 只更新某一行的状态区，避免下载进度刷新时整页重绘；
   * 阶段没变就只改体积数字，不重放入场动效 */
  function updateRow(book) {
    const st = rowState.get(book.id);
    const key = statusKey(st);
    const selector = '.row[data-id="' + String(book.id).replace(/["\\]/g, "\\$&") + '"]';
    document.querySelectorAll(selector).forEach((row) => {
      const box = row.querySelector(".row-status");
      if (box) {
        if (box.dataset.key !== key) {
          box.dataset.key = key;
          box.innerHTML = statusHTML(book);
        } else if (st && st.phase === "running") {
          const size = box.querySelector(".dl-size");
          if (size) size.textContent = sizeText(st);
        }
      }
      const btn = row.querySelector("[data-dl]");
      if (btn) {
        btn.disabled = !!(st && st.phase === "running");
        if (btn.dataset.key !== key) {
          btn.dataset.key = key;
          btn.innerHTML = dlLabel(book, st);
        }
      }
      if (row.dataset.phase !== key) {
        row.dataset.phase = key;
        row.classList.remove("is-flash-ok", "is-flash-bad");
        if (st && (st.phase === "done" || st.phase === "error")) {
          void row.offsetWidth;
          row.classList.add(st.phase === "done" ? "is-flash-ok" : "is-flash-bad");
        }
      }
    });
    if (state.current && state.current.id === book.id) {
      const modalStatus = $("#modalStatus");
      if (modalStatus) {
        if (modalStatus.dataset.key !== key) {
          modalStatus.dataset.key = key;
          modalStatus.innerHTML = statusHTML(book);
        } else if (st && st.phase === "running") {
          const size = modalStatus.querySelector(".dl-size");
          if (size) size.textContent = sizeText(st);
        }
      }
    }
  }

  /* ---------- 检索 ---------- */

  function scrollToResults() {
    const top = els.results.getBoundingClientRect().top + window.scrollY - 64;
    window.scrollTo({ top: Math.max(top, 0), behavior: "smooth" });
  }

  function startLoadingTicker() {
    clearInterval(loadingTimer);
    loadingStarted = Date.now();
    loadingTimer = setInterval(() => {
      if (!state.loading) {
        clearInterval(loadingTimer);
        return;
      }
      const el = $("#loadingText");
      if (el) {
        const done = state.sources.filter((s) => s.status !== "idle").length;
        el.textContent = `已等待 ${((Date.now() - loadingStarted) / 1000).toFixed(1)} 秒 · ${done} / ${SOURCE_LIST.length} 个书源已返回`;
      }
      renderSummary();
    }, 200);
  }

  function applyResult(ev) {
    state.books = Array.isArray(ev.books) ? ev.books : [];
    state.loose = Array.isArray(ev.loose) ? ev.loose : [];
    state.sources = Array.isArray(ev.sources) ? ev.sources : [];
    state.dropped = ev.dropped || 0;
    if (ev.took) state.took = ev.took;
    state.partial = !!ev.partial;
    state.cached = !!ev.cached;
    state.streaming = !!ev.streaming;
    state.error = "";
    renderAll();
  }

  function finish(took, partial, cached) {
    state.loading = false;
    state.streaming = false;
    setBusy(false);
    if (took) state.took = took;
    state.partial = !!partial;
    state.cached = !!cached;
    clearInterval(loadingTimer);
    renderAll();

    if (location.protocol.startsWith("http")) {
      history.replaceState(null, "", "?q=" + enc(state.query));
    }
    if (!state.books.length && !state.loose.length && !state.error) {
      toast("没有命中，换个更具体的书名或作者");
    }
  }

  async function readStream(res) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buf = "";

    const handle = (line) => {
      const text = line.trim();
      if (!text) return;
      let ev;
      try {
        ev = JSON.parse(text);
      } catch (e) {
        return;
      }
      if (ev.type === "result") applyResult(ev);
      else if (ev.type === "done") finish(ev.took, ev.partial, ev.cached);
      else if (ev.type === "error") state.error = ev.message || "检索失败";
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        handle(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    }
    buf += decoder.decode();
    handle(buf);

    if (state.loading) finish(state.took, state.partial, state.cached);
  }

  async function runSearch(raw) {
    const q = String(raw || "").trim();
    if (!q) {
      els.input.focus();
      els.searchRow.classList.remove("is-shake");
      void els.searchRow.offsetWidth;
      els.searchRow.classList.add("is-shake");
      toast("请输入书名或作者");
      return;
    }

    if (searchCtrl) searchCtrl.abort();
    const ctrl = new AbortController();
    searchCtrl = ctrl;

    state.query = q;
    state.books = [];
    state.loose = [];
    state.sources = [];
    state.dropped = 0;
    state.took = 0;
    state.partial = false;
    state.cached = false;
    state.streaming = false;
    state.error = "";
    state.loading = true;
    state.filterState = "all";
    state.filterCat = "全部";
    state.sort = "relevance";
    rowState.clear();

    els.input.value = q;
    els.results.hidden = false;
    els.queryText.textContent = q;
    setBusy(true);
    renderAll();
    startLoadingTicker();
    scrollToResults();

    try {
      const res = await fetch("/api/search?q=" + enc(q) + "&stream=1", { signal: ctrl.signal });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        throw new Error((data && data.error && data.error.message) || "HTTP " + res.status);
      }
      const type = res.headers.get("content-type") || "";
      if (/ndjson/i.test(type) && res.body && res.body.getReader) {
        await readStream(res);
      } else {
        const data = await res.json();
        applyResult(data);
        finish(data.took, data.partial, data.cached);
      }
    } catch (err) {
      if (ctrl.signal.aborted) return;
      state.loading = false;
      state.streaming = false;
      setBusy(false);
      state.error = String((err && err.message) || "检索失败");
      clearInterval(loadingTimer);
      renderAll();
    } finally {
      if (searchCtrl === ctrl) searchCtrl = null;
    }
  }

  /* ---------- 导出 ---------- */

  function saveText(text, filename) {
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  }

  function queryFor(book, cand) {
    const qs = new URLSearchParams();
    if (cand) {
      if (cand.url) qs.set("u", cand.url);
      if (cand.kind) qs.set("kind", cand.kind);
      if (cand.identifier) qs.set("id", cand.identifier);
      if (cand.page) qs.set("page", cand.page);
    }
    qs.set("title", book.title || "");
    if (book.author && book.author !== "佚名") qs.set("author", book.author);
    return qs.toString();
  }

  async function readText(res, st, book) {
    if (!res.body || !res.body.getReader) return await res.text();

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let out = "";
    let last = 0;

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      st.got += value.length;
      out += decoder.decode(value, { stream: true });
      const now = Date.now();
      if (now - last > 250) {
        last = now;
        updateRow(book);
      }
    }
    return out + decoder.decode();
  }

  async function startDownload(book, candIndex) {
    if (!book) return;
    const prev = rowState.get(book.id);
    if (prev && prev.phase === "running") return;

    const cands = book.fulltext || [];
    const cand = candIndex == null ? null : cands[candIndex] || null;
    const ctrl = new AbortController();
    const st = {
      phase: "running",
      stage: "resolve",
      got: 0,
      ctrl,
      error: null,
      candIndex: candIndex == null ? null : candIndex,
      source: "",
      verified: false,
      bytes: 0
    };
    rowState.set(book.id, st);
    updateRow(book);

    /* 服务端先解析再校验才回正文，等待期间把阶段往「校验」推进 */
    st.stageTimer = setTimeout(() => {
      if (st.phase === "running" && st.stage === "resolve") {
        st.stage = "verify";
        updateRow(book);
      }
    }, 450);

    try {
      const res = await fetch("/api/txt?" + queryFor(book, cand), { signal: ctrl.signal });
      clearTimeout(st.stageTimer);
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        st.phase = "error";
        st.error = (data && data.error) || {
          code: "upstream",
          stage: "fetch",
          message: "导出失败（HTTP " + res.status + "）"
        };
        updateRow(book);
        return;
      }

      st.source = res.headers.get("x-moku-source") || "";
      st.verified = res.headers.get("x-moku-verified") === "1";
      st.stage = "stream";
      updateRow(book);

      const text = await readText(res, st, book);
      if (!text || !text.trim()) {
        st.phase = "error";
        st.error = { code: "no_fulltext", stage: "verify", message: "拿到的正文是空的", hint: "该书源这次没有返回可用文本" };
        updateRow(book);
        return;
      }

      saveText(text, `《${book.title}》 ${book.author} · 全文.txt`);
      st.phase = "done";
      st.bytes = text.length;
      updateRow(book);
      toast(`《${book.title}》已导出（${Math.round(text.length / 1000)} 千字）`);
    } catch (e) {
      clearTimeout(st.stageTimer);
      st.phase = "error";
      st.error = ctrl.signal.aborted
        ? { code: "aborted", stage: st.stage, message: "已取消导出", hint: "" }
        : {
            code: "upstream",
            stage: "fetch",
            message: String((e && e.message) || "网络错误"),
            hint: "稍后重试，或换一个书源"
          };
      updateRow(book);
    }
  }

  /* ---------- 弹窗 ---------- */

  function openDialog(dlg) {
    dlg.classList.remove("is-closing");
    if (typeof dlg.showModal === "function") {
      if (!dlg.open) dlg.showModal();
    } else {
      dlg.setAttribute("open", "");
    }
  }

  /* 先播退场再真正关闭，Esc、点遮罩、点 × 都走这里 */
  function closeDialog(dlg) {
    if (!dlg || !dlg.open || dlg.classList.contains("is-closing")) return;
    dlg.classList.add("is-closing");
    setTimeout(() => {
      if (!dlg.classList.contains("is-closing")) return; /* 退场途中又被打开了 */
      dlg.classList.remove("is-closing");
      if (dlg.open) dlg.close();
    }, 240);
  }

  function openBook(book) {
    state.current = book;
    const cands = book.fulltext || [];
    const links = book.links || [];

    els.modalBody.innerHTML = `
      <p class="sheet-kicker">${esc(book.cat || "其他")}${book.year ? " · " + esc(book.year) : ""} · ${esc(
        LEVEL_LABEL[matchLevel(book)] || "相关"
      )}</p>
      <h2 id="modalTitle">${esc(book.title)}</h2>
      <p class="sheet-author">${esc(book.author)}${
        book.authorAlt && book.authorAlt.length ? `<span>（也写作 ${esc(book.authorAlt.join(" / "))}）</span>` : ""
      }</p>
      <dl class="facts">
        <div><dt>评分</dt><dd>${book.rating ? book.rating.toFixed(1) : "—"}</dd></div>
        <div><dt>页数</dt><dd>${book.pages ? book.pages : "—"}</dd></div>
        <div><dt>年份</dt><dd>${book.year || "—"}</dd></div>
        <div><dt>书源</dt><dd>${(book.sources || []).length}</dd></div>
      </dl>
      <p class="sheet-blurb">${esc(book.blurb || "该书源未提供简介。")}</p>

      <h3 class="sheet-h">全文候选</h3>
      <ul class="cand-list">
        ${
          cands.length
            ? cands
                .map(
                  (c, i) => `<li>
                    <span class="cand-name">${esc(c.sourceName || c.source || "未知书源")}</span>
                    <span class="badge ${
                      c.certainty === "verified" ? "badge-full" : c.certainty === "likely" ? "badge-likely" : "badge-weak"
                    }">${esc(isExternal(c) ? "开放获取" : CERT_LABEL[c.certainty] || "待校验")}</span>
                    ${
                      isExternal(c)
                        ? `<a class="btn-ghost" href="${esc(c.url)}" target="_blank" rel="noopener">打开 ↗</a>`
                        : `<button type="button" class="btn-ghost" data-cand="${i}">导出</button>`
                    }
                  </li>`
                )
                .join("")
            : '<li class="cand-none">这本书没有可直接导出的正文地址，可以按书名去 Internet Archive 与中文维基文库兜底检索。</li>'
        }
      </ul>
      <div class="sheet-actions">
        <button type="button" class="btn-primary" data-cand-main>${
          cands.length ? (isExternal(cands[0]) ? "打开全文 PDF ↗" : "下载 TXT") : "按书名查找全文"
        }</button>
      </div>
      <div class="sheet-status" id="modalStatus" data-key="${statusKey(rowState.get(book.id))}">${statusHTML(book)}</div>

      <h3 class="sheet-h">书源链接</h3>
      <ul class="link-list">
        ${
          links.length
            ? links
                .map((l) => `<li><a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.name)} ↗</a></li>`)
                .join("")
            : '<li class="cand-none">没有可打开的原书源链接。</li>'
        }
      </ul>`;

    openDialog(els.bookModal);
  }

  function openSources() {
    const byId = {};
    state.sources.forEach((s) => {
      byId[s.id] = s;
    });

    els.sourceGrid.innerHTML = SOURCE_LIST.map((def) => {
      const s = byId[def.id];
      return `<a class="src-row" href="${esc(def.site)}" target="_blank" rel="noopener">
        <span class="src-name">${esc(def.name)}<em>${esc(def.note)}</em></span>
        <span class="src-stat" data-status="${esc(s ? s.status : "idle")}">${esc(sourceLong(s))}</span>
        <span class="src-ms">${s && s.ms ? s.ms + " ms" : "—"}</span>
      </a>`;
    }).join("");

    openDialog(els.sourcesModal);
  }

  /* ---------- 事件 ---------- */

  els.form.addEventListener("submit", (e) => {
    e.preventDefault();
    runSearch(els.input.value);
  });

  document.addEventListener("click", (e) => {
    const closeBtn = e.target.closest(".sheet-close");
    if (closeBtn) {
      e.preventDefault();
      closeDialog(closeBtn.closest("dialog"));
      return;
    }

    const chip = e.target.closest("[data-q]");
    if (chip) {
      runSearch(chip.dataset.q);
      return;
    }

    const stateBtn = e.target.closest("#stateFilter [data-state]");
    if (stateBtn) {
      state.filterState = stateBtn.dataset.state;
      state.filterCat = "全部";
      renderToolbar();
      renderList(false);
      reflow();
      return;
    }

    const catBtn = e.target.closest("#catFilter [data-cat]");
    if (catBtn) {
      state.filterCat = catBtn.dataset.cat;
      renderToolbar();
      renderList(false);
      reflow();
      return;
    }

    const sortBtn = e.target.closest("#sortFilter [data-sort]");
    if (sortBtn) {
      state.sort = sortBtn.dataset.sort;
      renderToolbar();
      renderList(false);
      reflow();
      return;
    }

    const dl = e.target.closest("[data-dl]");
    if (dl) {
      const book = findBook(dl.dataset.dl);
      if (!book) return;
      const first = (book.fulltext || [])[0];
      if (isExternal(first)) {
        window.open(first.url, "_blank", "noopener");
        return;
      }
      startDownload(book, hasFulltext(book) ? 0 : null);
      return;
    }

    const open = e.target.closest("[data-open]");
    if (open) {
      const book = findBook(open.dataset.open);
      if (book) openBook(book);
      return;
    }

    const cancel = e.target.closest("[data-cancel]");
    if (cancel) {
      const st = rowState.get(cancel.dataset.cancel);
      if (st && st.ctrl) st.ctrl.abort();
      return;
    }

    const again = e.target.closest("[data-again]");
    if (again) {
      const book = findBook(again.dataset.again);
      const st = rowState.get(again.dataset.again);
      if (book) startDownload(book, st ? st.candIndex : null);
      return;
    }

    const next = e.target.closest("[data-next]");
    if (next) {
      const book = findBook(next.dataset.next);
      const st = rowState.get(next.dataset.next);
      if (book) startDownload(book, st && st.candIndex != null ? st.candIndex + 1 : 0);
      return;
    }

    const clear = e.target.closest("[data-clear]");
    if (clear) {
      const book = findBook(clear.dataset.clear);
      rowState.delete(clear.dataset.clear);
      if (book) updateRow(book);
      return;
    }

    const retry = e.target.closest("[data-retry]");
    if (retry) {
      runSearch(state.query);
      return;
    }

    const reset = e.target.closest("[data-reset]");
    if (reset) {
      state.filterState = "all";
      state.filterCat = "全部";
      renderToolbar();
      renderList(false);
      reflow();
      return;
    }

    const cand = e.target.closest("[data-cand]");
    if (cand && state.current) {
      startDownload(state.current, Number(cand.dataset.cand));
      return;
    }

    const candMain = e.target.closest("[data-cand-main]");
    if (candMain && state.current) {
      const first = (state.current.fulltext || [])[0];
      if (isExternal(first)) {
        window.open(first.url, "_blank", "noopener");
        return;
      }
      startDownload(state.current, hasFulltext(state.current) ? 0 : null);
    }
  });

  [els.bookModal, els.sourcesModal].forEach((dlg) => {
    dlg.addEventListener("click", (e) => {
      if (e.target === dlg) closeDialog(dlg);
    });
    dlg.addEventListener("cancel", (e) => {
      e.preventDefault();
      closeDialog(dlg);
    });
  });

  $("#openSources").addEventListener("click", openSources);
  $("#footSources").addEventListener("click", openSources);

  document.addEventListener("keydown", (e) => {
    const active = document.activeElement;
    const inField = !!active && /^(INPUT|TEXTAREA)$/.test(active.tagName);
    if (e.key === "/" && !inField && !document.querySelector("dialog[open]")) {
      e.preventDefault();
      els.input.focus();
      els.input.select();
    }
  });

  /* ---------- 滚动与入场 ---------- */

  function initMotion() {
    const top = document.querySelector(".top");
    let ticking = false;
    const onScroll = () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        if (top) top.classList.toggle("is-scrolled", window.scrollY > 8);
        ticking = false;
      });
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();

    const reveals = Array.from(document.querySelectorAll(".reveal"));
    if (!reveals.length) return;
    const showAll = () => reveals.forEach((el) => el.classList.add("is-in"));
    try {
      if (!("IntersectionObserver" in window)) {
        showAll();
        return;
      }
      const io = new IntersectionObserver(
        (entries) => {
          entries.forEach((entry) => {
            if (!entry.isIntersecting) return;
            entry.target.classList.add("is-in");
            io.unobserve(entry.target);
          });
        },
        { rootMargin: "0px 0px -12% 0px", threshold: 0.1 }
      );
      reveals.forEach((el) => io.observe(el));
    } catch (e) {
      showAll();
    }
  }

  initMotion();

  const initialQ = new URLSearchParams(location.search).get("q");
  if (initialQ) {
    els.input.value = initialQ;
    setTimeout(() => runSearch(initialQ), 200);
  }
})();
