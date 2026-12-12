# 墨库 MOKU · 公开书源电子书检索

一次检索，并行聚合 7 个公开书源，只放行书名或作者命中查询的结果；命中公开全文的书可直接导出 UTF-8 TXT。

## 站点地址

线上：<https://moku-library.pages.dev>

## 书源

| 书源 | 用途 | 全文 |
| --- | --- | --- |
| Project Gutenberg（Gutendex） | 公共领域全文，含中文古典小说 | 直接给 TXT 地址 |
| Open Library | 书目元数据、封面、评分 | 记 Internet Archive 标识，导出时解析真实文件 |
| Internet Archive | 扫描本 OCR 全文 | 导出时用 metadata 解析真实文本文件 |
| 中文维基文库 | 公版中文古籍与名篇 | 走 MediaWiki API 取正文 |
| Google Books | 书目、简介、评分 | 无正文，仅作补充元数据（无 key 时降权） |
| DOAB | 开放获取学术书 | 给出全文 PDF 链接，直接打开 |
| OAPEN Library | 开放获取学术书 | 给出全文 PDF 链接，直接打开 |

## 工作方式

1. **并行检索**：7 个书源同时发起，单源超时或限流转成状态报告，不影响其他书源。
2. **相关性闸门**：按书名与作者命中打分，分「精确命中 / 相关 / 弱相关」三级；弱相关折叠展示，完全无关的直接丢弃。
3. **校验后导出**：解析真实正文地址 → 校验书名与作者身份 → 校验正文可读性（编码、OCR 乱码、汉字密度）→ 通过才流式导出。

## 文件结构

```
index.html              页面结构
styles.css              样式
app.js                  流式渲染、筛选排序、分阶段下载与重试
lib/http.js             出网封装：超时、错误分类、耗时统计
lib/query.js            查询理解：清洗、去噪、分词、繁简变体
lib/sources.js          7 个书源适配器
lib/rank.js             相关性打分、闸门、合并去重
lib/fulltext.js         正文解析、校验、流式传输
functions/api/search.js GET /api/search?q=
functions/api/txt.js    GET /api/txt
```

## 接口

### GET /api/search?q=关键词[&stream=0]

默认返回 `application/x-ndjson`，每行一个事件：

- `{"type":"query","query":"三体"}`
- `{"type":"result", ...}`：每落地一个书源推送一次，含 `books` / `loose` / `sources` / `dropped` / `partial`
- `{"type":"done","took":1.23,"partial":false}`

`stream=0` 返回一次性 JSON，字段同上。全部书源正常的结果进边缘缓存 10 分钟；残缺结果不缓存，避免一次超时被固化成「搜不到」。

### GET /api/txt

- `?u=<正文地址>&kind=<gutenberg|ia|wiki>&id=<archive 标识>&page=<维基页面名>&title=&author=`
- `?title=<书名>&author=<作者>`：没有正文地址时按书名兜底检索

成功返回 `text/plain; charset=utf-8`，响应头带 `x-moku-source`、`x-moku-verified`。
失败返回 JSON `{ "error": { "code", "stage", "message", "hint", "source" } }`，
`code` 取值：`no_fulltext` / `unreadable` / `identity_mismatch` / `not_text` / `too_large` / `not_allowed` / `timeout` / `upstream`。

## 本地预览

`/api/*` 是 Cloudflare Pages Functions，纯静态打开只能看到界面，检索会提示接口不可用。完整体验需：

```bash
npx wrangler pages dev .
```

## 部署

- 通过 **Cloudflare Pages** 部署，仓库与项目关联，`git push` 到 `main` 自动重新部署
- Pages 会自动识别根目录下的 `functions/` 目录并部署 Functions，`lib/` 由 Functions 打包引用

## 说明

墨库本身不存储任何书籍文件，书目与正文均来自公开书源，版权归原作者与书源所有。
