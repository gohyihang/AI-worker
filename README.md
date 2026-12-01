# AI 员工总部（真实版）

一栋 6 层的 3D 办公楼，里面的 AI 员工用 **Claude** 真正干活，状态实时同步给所有打开页面的人。

- **领航（6F 总管）**：你交给它的任务，它用 Claude 判断类型、挑选最对口且最空闲的员工，金色光球飞到那个人的楼层。
- **10 名员工（1F–5F）**：各自有角色和擅长方向，用 Claude 完成任务，边做边推送状态：
  - 开工 / 进度 → 坐在工位上打字，屏幕亮起
  - 完成 → 坐电梯上 6F 向领航汇报（开心跳），然后回茶水间
  - 卡住 → 坐在工位上，头顶红色 `!`，可以点“让 TA 再试一次”
  - 需要你拍板 → 坐电梯去 6F 总管办公室等你，头顶金色 `?`；右侧“待你决定”里点选项或写回复，TA 会接着做
  - 空闲 → 在茶水间坐着
- 点任务可以看到完整交付物（Markdown 原文）。

## 架构

```
浏览器 (Vite + Three.js)  ──WebSocket──▶  Cloudflare Worker  ──▶  Durable Object "Office"
                                                                     │  任务、日志存在 DO 存储里
                                                                     │  alarm 驱动：领航派单、员工干活
                                                                     └──▶ Claude API（领航 + 员工）
```

- `worker/office.ts`：Durable Object。保存所有任务，广播快照，用 alarm 调度。每个员工同时只做一件事，全办公室最多同时 `MAX_PARALLEL` 个 Claude 请求。
- `worker/agents.ts`：领航的派单提示词、员工的工作提示词（都用结构化输出），以及没有 API Key 时的演示模式。
- `shared/roster.ts`：员工名单、技能、楼层，前后端共用。改这里就能换人。
- `src/main.js`：3D 场景（来自原型），改成从服务器读状态，加了茶水间、电梯和 6F 汇报座位。

默认模型 `claude-opus-5-5`（在 `wrangler.jsonc` 的 `CLAUDE_MODEL` 里改）。领航用 low effort 派单，员工用 medium effort 干活，并开启了服务端 fallback：如果 Claude 拒绝某个请求，会自动换一个模型接着做。

## 第一次上线（一步一步来，大约 15 分钟）

> 这些步骤都在**你自己的电脑**上做。API Key 和口令只在你自己的终端里输入，不要发到任何聊天里。

**准备（只做一次）**

1. 安装 Node.js：打开 https://nodejs.org ，下载 LTS 版本，一路“下一步”装好。
2. 准备一个 Cloudflare 账号（https://dash.cloudflare.com ，免费的就行）。
3. 准备一个 Claude API Key：打开 https://console.anthropic.com → API Keys → Create Key，先复制好放着。

**下载代码**

4. 打开终端（Mac：按 ⌘+空格 搜“终端”；Windows：开始菜单搜“PowerShell”），一行一行复制粘贴，每行按回车：

```bash
git clone https://github.com/gohyihang/AI-worker
cd AI-worker
npm install
```

> 如果提示没有 `git`：在 GitHub 仓库页面点绿色 **Code → Download ZIP**，解压后在终端里 `cd` 到那个文件夹，再执行 `npm install`。

**登录并设置密钥**

5. 登录 Cloudflare（会弹出浏览器，点“允许”）：

```bash
npx wrangler login
```

6. 设置 Claude API Key。执行后终端会让你粘贴，粘贴进去按回车（看不到字是正常的）：

```bash
npx wrangler secret put ANTHROPIC_API_KEY
```

7. 设置办公室口令（自己随便想一个，打开网页时要输入，防止别人用你的额度）：

```bash
npx wrangler secret put OFFICE_PASSCODE
```

> 第 6、7 步第一次执行时，如果问你要不要新建一个叫 `ai-office` 的 Worker，选 **Y**。

**上线**

8. 发布：

```bash
npm run deploy
```

最后会打印一个网址，像 `https://ai-office.xxxx.workers.dev`。用浏览器打开，输入第 7 步的口令，就能看到办公楼并给员工派活了。

**以后更新代码**：在 `AI-worker` 文件夹里执行 `git pull`，再执行 `npm install` 和 `npm run deploy` 就行，密钥不用重新设。

**不用电脑自动部署**：仓库里有 GitHub 自动部署（`.github/workflows/deploy.yml`）。只要在 GitHub 仓库的 Settings → Secrets and variables → Actions 里加好两个密钥 `CLOUDFLARE_API_TOKEN`（Cloudflare 用 “Edit Cloudflare Workers” 模板生成的 API Token）和 `CLOUDFLARE_ACCOUNT_ID`，以后每次合并到 main 都会自动上线；也可以在 GitHub 的 Actions 页面点 “Run workflow” 手动部署。

**小提示**

- 不设 API Key 也能上线，员工会用**演示模式**假装干活（不花钱），适合先看看效果。
- 一定要设口令，否则知道网址的人都能花你的 Claude 额度。
- 想看日志或设花费上限：可以把 `ANTHROPIC_BASE_URL` 设成 Cloudflare AI Gateway 的地址（进阶，可跳过）。

## 本地开发（写代码时才需要）

```bash
cp .dev.vars.example .dev.vars   # 按需填写；不填 Key 就是演示模式
npm run dev                      # 构建前端并启动 wrangler dev，打开 http://localhost:8787
```

改前端时可以另开一个终端 `npm run dev:ui`（Vite 热更新，`/api` 自动转发到 8787）。

## 让别的 Agent 推送状态

除了内置员工，任何在别处运行的 Agent 都可以用 HTTP 推送状态，让对应的员工在楼里动起来：

```bash
# 开工（返回 task.id）
curl -X POST https://<你的地址>/api/agents/a/status \
  -H "authorization: Bearer $AGENT_TOKEN" -H "content-type: application/json" \
  -d '{"status":"started","title":"修复登录页"}'

# 之后用 taskId 更新：progress / done / stuck / needs_decision
curl -X POST https://<你的地址>/api/agents/a/status \
  -H "authorization: Bearer $AGENT_TOKEN" -H "content-type: application/json" \
  -d '{"taskId":"<id>","status":"needs_decision","question":"用 A 方案还是 B 方案？","options":["A","B"]}'
```

`a` 是员工 id（见 `shared/roster.ts`）。`AGENT_TOKEN` 用 `npx wrangler secret put AGENT_TOKEN` 设置；也可以用 `x-office-key: <口令>`。你的决定可以通过 `GET /api/tasks/<id>` 的 `decisions` 读到。

## 费用提醒

每个任务至少两次 Claude 调用（派单一次、干活一次，拍板后再加一次）。Opus 5.5 的价格是输入 $4 / 输出 $20 每百万 token，按交付物长度估算，一个中等任务大约 0.05–0.3 美元（粗略估计，以控制台账单为准）。想省钱可以把 `CLAUDE_MODEL` 改成 `claude-sonnet-5-5`，或者调小 `MAX_PARALLEL`。

## 素材来源

- 阿码的机器人模型 `public/models/xbot.glb`（含待机、走路、跑步动画）来自 three.js 官方示例 [webgl_animation_skinning_blending](https://threejs.org/examples/#webgl_animation_skinning_blending)，模型原出自 [mixamo.com](https://www.mixamo.com/)。
