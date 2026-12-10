/* GET /api/txt
 *   ?u=<正文地址>&id=<archive 标识>&page=<维基页面名>&title=&author=
 *   ?title=<书名>&author=<作者>   没有正文地址时按书名兜底检索
 * 成功返回 text/plain；失败返回结构化 JSON：{ error: { code, stage, message, hint, source } }，
 * 前端据此判断是「没有全文」「扫描件不可读」「身份对不上」还是「可以换源重试」。 */

import { directFulltext, lookupFulltext, errorResponse, FulltextError } from "../../lib/fulltext.js";

export async function onRequestGet(context) {
  const params = new URL(context.request.url).searchParams;
  const raw = (params.get("u") || "").trim();
  const title = (params.get("title") || "").trim();
  const author = (params.get("author") || "").trim();
  const identifier = (params.get("id") || "").trim();
  const page = (params.get("page") || "").trim();

  try {
    if (raw || identifier || page) return await directFulltext({ raw, identifier, page, title, author });
    if (title) return await lookupFulltext({ title, author });
    throw new FulltextError("bad_request", "resolve", "缺少正文地址或书名", "请从检索结果里点下载");
  } catch (e) {
    return errorResponse(e);
  }
}
