/* 查询理解：清洗、去噪、归一化、分词、简繁变体 */

import { fetchJSON, withTimeout } from "./http.js";

const BOOK_MARKS = /[《》〈〉「」『』【】〔〕]/g;
const PUNCT = /[_\-—–·•:：;；,，.。!！?？'"“”‘’"''()（）\[\]\/\\|~～]/g;
/* 用户常带的下载意图词，不参与检索 */
const NOISE = /\b(txt|epub|pdf|mobi|azw3|kindle)\b|下载|电子书|在线阅读|免费阅读|在线看|全文版/gi;

export function cleanQuery(raw) {
  return String(raw || "")
    .replace(BOOK_MARKS, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 64);
}

/* 保留空格作为 token 分隔符，避免「东野圭吾 三体」被压成一整串后永远匹配不上 */
export function normalize(value) {
  return String(value || "")
    .toLowerCase()
    .replace(BOOK_MARKS, " ")
    .replace(PUNCT, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export const isCJK = (value) => /[\u4e00-\u9fff]/.test(String(value || ""));

export function parseQuery(raw) {
  const display = cleanQuery(raw);
  const stripped = display.replace(NOISE, " ").replace(/\s+/g, " ").trim();
  const search = stripped || display;
  const tokens = normalize(search).split(" ").filter(Boolean);
  return {
    raw: String(raw || ""),
    display,
    search,
    tokens: tokens.length ? tokens : [normalize(display)].filter(Boolean),
    cjk: isCJK(search),
    variants: [search]
  };
}

/* 维基文库页面标题多为繁体，简体查询直接 intitle: 检索会落空。
 * 这里用 MediaWiki 语言转换器取繁/简两种写法，失败就只用原查询，不影响主流程。 */
export async function expandVariants(search) {
  const q = String(search || "");
  const out = new Set([q]);
  if (!isCJK(q) || q.length < 2 || q.length > 20 || q.includes(" ")) return Array.from(out);

  const base =
    "https://zh.wikisource.org/w/api.php?action=parse&contentmodel=wikitext&prop=text" +
    "&format=json&formatversion=2&variant=";
  const jobs = ["zh-hant", "zh-hans"].map(async (variant) => {
    const { data } = await fetchJSON(base + variant + "&text=" + encodeURIComponent(q), { timeout: 3500 });
    const html = (data && data.parse && data.parse.text) || "";
    const text = html
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (text && text !== q) out.add(text);
  });

  await withTimeout(Promise.allSettled(jobs), 4500, null);
  return Array.from(out);
}
