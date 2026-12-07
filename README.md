# 软考高级系统架构设计师备考应用

> 开源版：内置中性的示例课程与公开资料链接，可直接部署体验。真题、讲义、视频等文件本体不包含在本仓库中，部署后由管理员自行上传。

2027 年软考高级「系统架构设计师」备考工具：24 周学习计划与打勾进度、在线课程目录（直播/录播）与讲义管理、历年真题文件库（2009–2026 共 21 场）、学习记录、论文素材、官方公告状态。

同一套代码，两个部署目标：Cloudflare Workers（D1 + R2）与自托管（Bun + SQLite/Docker，或单机直接运行）。

## 架构

| 层 | 实现 |
|---|---|
| 前端 | React 19 + Vite + Tailwind CSS 4；单页应用，全部数据经 `/api/actions` 获取，PDF 预览、文件播放均在站内完成 |
| 接口 | Hono；`POST /api/actions {action, args}` 分发到 `server/src/actions.ts` 的全部动作，服务端用 zod 校验入参 |
| 兼容层 | `server/src/shims/`：垫片层提供动作定义与上下文接口（`defineAction` / `ctx`，含 db、blobs、web_search、inference、executePrivileged），使业务代码不直接依赖部署环境 |
| 数据库 | drizzle ORM + SQLite 协议：自托管用 bun:sqlite，Cloudflare 用 D1；迁移文件两端共用（`drizzle/`），启动时自动应用 |
| 文件 | 存储抽象 `BlobStorage`：自托管落本地磁盘（`data/files/`），Cloudflare 落 R2；页面经 `/api/files/<key>` 取文件（带登录校验） |
| PDF 预览 | pdfjs-dist 自研组件，带超时看门狗、大文件先提示、失败可重试的交互 |
| 登录 | 多用户系统：Better Auth 邮箱注册登录，注册须持**注册码**（哈希存库、后台生成、明文只出现一次），邮箱验证后才能登录，服务端会话 30 天；进度（打勾、日志、素材、真题分数、个人考试日期）按用户隔离，内容全站共享、写操作仅管理员。首个管理员经一次性 `SETUP_TOKEN` 初始化页创建 |
| 邮件 | Resend 免费版（100 封/天、3,000 封/月）：`mail_log` 计数 + 发送前预检，超限的验证/找回邮件进待发队列，每天 08:05（Asia/Shanghai）自动补发。未配置 `RESEND_API_KEY` 时为 Outbox 捕获模式（链接写入 `mail_log`，供本地测试；验证逻辑不跳过） |
| 公告刷新 | 每天约 10:15（Asia/Shanghai）自动刷新 2027 考试安排与浙江报名状态；自托管为进程内定时，Cloudflare 为 Cron Trigger（与 08:05 邮件补发 Cron 并存） |

## 本地运行（Bun）

```bash
bun install
bun run build:client
SETUP_TOKEN=你的初始化口令 bun run start   # http://localhost:8787，打开后按提示创建管理员
bun run smoke                              # 自带起服务的多用户全链路冒烟（临时数据目录）
bun run scripts/test-mail-resend.mjs       # 待发邮件补发任务的进程内测试
bun run typecheck
```

数据目录 `DATA_DIR`（默认 `./data`）：`app.db`（SQLite）、`files/`（文件本体）、`handout-src/`（讲义导入源目录）。

环境变量：

| 变量 | 说明 |
|---|---|
| `BETTER_AUTH_SECRET` | 会话签名密钥（兼容旧名 `JWT_SECRET`）。不设则生成并持久化到 `data/.auth-secret` |
| `SETUP_TOKEN` | 首个管理员初始化口令：用户表为空时打开站点会跳到 `/setup`，用它创建管理员；建好后入口永久关闭，可从环境里移除 |
| `RESEND_API_KEY` | 可选：Resend 发信密钥。不设则 Outbox 捕获模式（验证/找回链接写入 `mail_log` 表，管理后台可见） |
| `MAIL_FROM` | 发件人，默认 `软考备考 <noreply@example.com>`（域名需在 Resend 验证） |
| `APP_BASE_URL` | 站点公开地址，用于邮件里的验证/找回链接；自托管默认 `http://localhost:<PORT>`，线上务必设为正式域名 |
| `PORT` | 默认 8787 |
| `HANDOUT_SRC_DIR` | 讲义 PDF 源目录（数据迁移时用） |
| `OPENAI_BASE_URL` / `OPENAI_API_KEY` / `OPENAI_MODEL` | 可选：公告刷新的推理研判（任意 OpenAI 兼容端点）。不设走规则模式：只认官方域名结果、偏保守、绝不误报「已公布」 |
| `BRAVE_API_KEY` | 可选：公告搜索走 Brave API；不设用 DuckDuckGo HTML |

## Docker 部署（VPS）

```bash
cd deploy
SETUP_TOKEN=你的初始化口令 docker compose up -d --build
```

数据在命名卷 `ruankao-data` 里。前面套一层反向代理（Caddy / Nginx）配好域名与 HTTPS 即可。

## Cloudflare 部署

前置：API Token 需要 **Workers Scripts Edit、D1 Edit、R2 Edit** 权限。

```bash
bun run build:client
bunx wrangler d1 create ruankao-architect-study      # 把返回的 database_id 填进 wrangler.toml
bunx wrangler r2 bucket create ruankao-architect-study
bunx wrangler secret put BETTER_AUTH_SECRET
bunx wrangler secret put SETUP_TOKEN
bunx wrangler secret put RESEND_API_KEY
bunx wrangler secret put APP_BASE_URL   # 如 https://study.example.com，邮件链接用
bunx wrangler deploy
```

数据库迁移会在首次请求时自动应用（`_rk_migrations` 表跟踪）。

Cloudflare 上的差异：讲义「从本地目录导入」与页内「源码备份打包」依赖本地文件系统，在 Workers 上会如实返回不可用（源码备份直接看本仓库即可）；其余功能一致。

## 种子数据说明

新部署首次打开会自动播种学习计划、真题场次与课程目录结构。真题文件、讲义、视频等文件本体不包含在本仓库中，部署者通过管理后台自行上传。

## 部署形态差异

- 「讲义从本地目录导入」与页内「源码备份打包」依赖本地文件系统，仅自托管版可用；Cloudflare 版会如实返回不可用（源码直接看本仓库）。
- 公告刷新：搜索走 Brave API 或 DuckDuckGo，研判可接任意 OpenAI 兼容端点；不配置时走规则模式，只认官方域名结果。

## 致谢

- 感谢 [LINUX DO](https://linux.do) 社区：本项目在社区分享、交流与推广，欢迎佬友试用反馈。
