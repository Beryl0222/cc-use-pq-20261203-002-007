# 席位偏好语义工作台

客服收到自由书写的中文席位留言时，可以先核对旅客、行程和表达的态度，再把带有原文依据的偏好转给订座人员。工作台保存工单与处理记录，所有交接都只是偏好说明。实际席位由订座人员按剩余席位决定。

## 本地使用

使用 Node.js 20 或更新版本。依赖已预装后，可以直接构建、测试和体验完整流程。

```sh
npm run build
npm test
npm run demo
npm start
```

服务默认监听 `127.0.0.1:3000`。可通过 `PORT` 和 `DESK_FILE` 选择本地端口与持久化文件。每份文件由一个服务进程使用。服务面向可信的本地操作员，角色由调用方传入。普通业务请求需包含 `X-Desk-User` 员工编号和 `X-Desk-Role`（`agent`、`editor`、`auditor`）。对写入操作使用 `Idempotency-Key`，原样重试会得到当时的回执。换内容提交应使用新的编号。

例如在工单登记前先预览留言：

```sh
curl -sS http://127.0.0.1:3000/analyze \
  -H 'Content-Type: application/json' -H 'X-Desk-User: desk-01' -H 'X-Desk-Role: agent' \
  -d '{"text":"小林去程请不要静音车厢","context":{"travelers":[{"id":"lin","aliases":["小林"]}],"legs":[{"id":"out","aliases":["去程"]}]}}'
```

分析结果包括候选、按旅客和行程划分的判读、需要复核的原因与相关原文。用于定位的 `start` 和 `end` 是对原文字符串的 UTF-16 半开区间。一个没有单独登记旅客或行程的对象字段用 `*` 表示。登记了多个对象而未点名时，默认覆盖该维度的全部登记项。分号、句号、感叹号、问号或换行会结束前面建立的范围。引号内的转述保留候选出处供浏览，引述本身不形成可交接判读。

## 常用入口

| 操作 | 用法 |
| --- | --- |
| 留言预览 | `POST /analyze` 接收 `text`、可选 `context` 与词表 `version`；试用启用且不显式指定 `version` 时按试用范围合并两版解释，显式给 `version` 仍走单一词表 |
| 整批预览 | `POST /intake/preview` 接收带 `id` 的 `messages` 与可选 `version`，汇总可处理、待澄清、原文待编辑和无明确意向 |
| 登记来件 | `POST /cases` 接收 `id`、`text` 与可选 `context`，保存首版、当时采用的词表及解析模式快照 |
| 修改来件 | `POST /cases/:id/revisions` 接收当前版本号 `expected`、完整 `text` 和可选的更新范围 |
| 复核来件 | `GET /cases/:id/triage` 查看补问，`GET /cases/:id/reviews` 列出待办与已完成处理，`POST` 写入 `expected`、`key`、`action`、`reason`，确认时同时给出 `candidate`、`polarity`、`evidence` |
| 生成交接 | `POST /cases/:id/handoffs` 接收交接 `id` 和工单版本 `expected`。已有交接可通过 `GET /cases/:id/handoffs/:handoffId` 按原版本查阅，每行记录所依据的词表版本 |
| 词表管理 | `GET /policies` 查看版本，维护人员用 `POST /policies` 登记完整词表，再用 `POST /policies/:version/activate` 和 `expected` 指定旧版本后启用 |
| 试用管理 | 维护人员用 `POST /trials` 登记候选词表版本与试用范围（已登记行程 `legs` 与席位主题 `topics`），`POST /trials/scope` 调整、`POST /trials/withdraw` 撤回、`POST /trials/resume` 重新启用；`GET /trials` 查看，`GET /trials/results` 汇总实际试用结果 |
| 判读回查 | `POST /trials/trace` 对一条留言返回每个判读选用了哪一版、分类（试用/范围外/跨范围）、理由及两版原文依据 |
| 撤回沿用 | `GET /cases/:id/carryover` 在撤回或调整范围后，列出未完成复核项在当前词表配置下还能沿用哪条解释 |
| 回归检查 | `POST /compare` 对比同条留言使用两个词表的判读和出处；工单用 `GET /cases/:id/policy-impact?version=...` |
| 试用回归 | `POST /quality/trial-qualification` 接收 `from`、`to`、试用 `scope`、`cohorts` 与退化上限，按试用桶、跨范围桶、旧版桶分别核算 |
| 语料校验 | `POST /quality/annotations` 接收 `documents`，每条含 `id`、`text`、`context` 和按标注人分开的 `ballots`。结论和原文依据均一致的记录可以转成带人工标签的语料 |
| 词表验收 | `POST /quality/score` 接收 `samples`，从人工标注计算覆盖、误判和出处命中。 `POST /quality/qualification` 接收 `from`、`to` 和 `cohorts`，可按强偏好反转、漏判、原文依据丢失和新增人工复核设定退化上限 |
| 用语覆盖 | `POST /quality/coverage` 接收 `messages`，查看未命中短句及未匹配到席位意向的修饰词 |
| 操作记录 | `GET /audit` 可按 `after`、`limit` 和 `subject` 查版本及业务操作 |

复核中的 `key` 对应分析输出，例如 `quiet/lin/out`。确认时引用的原文必须覆盖所选候选的席位表述。没有可确认的项可标记为 `dismiss` 并说明原因。工单发生修订后按新版本重新判读，历史复核和交接仍可查。现有用例与演示采用合成留言。

## 词表试用范围

全站只启用一个词表时，所有留言都按同一版解释。试用模式允许维护人员把候选词表先限定在部分客服业务：范围由**已登记的行程（`legs`）和席位主题（`topics`）**决定，与候选词表是否认出某个词无关，因此不会因为新版先认出一个词就把它算作试用范围内。

- 同一条留言会分别用基线词表与候选词表判读，再按判读 slot（主题/旅客/行程）合并。符合试用条件的行程走候选版，其余行程继续走基线版，两段意向互不覆盖。
- 遇到下列跨范围情况，受影响的判读一律置为 `review` 并附定位原文的提示，而不是悄悄选边：
  - `cross_scope_alias`：未点名具体行程的称呼经别名展开后同时覆盖试用内外行程；
  - `term_shadow`：新旧词表在同一原文处切出长短不同的用语，互相遮挡；
  - `scope_disagreement`：同一句中两套词表对所指行程范围得出不同结论；
  - `cross_scope_conflict`：跨范围 slot 上两版态度相反；
  - `trial_term_outside_scope`：只有候选词表能识别的词落在试用范围外，按原词表口径保留人工复核。
- 已确认且确定不涉及试用的要求仍按原词表办理；跨范围但两版意思与原文证据相互支持的要求（显式点名各自行程）允许交接。
- 每个判读带 `trace`：记录两版各自的结论、是否被选用、理由与原文，`POST /trials/trace` 可回查为何选用那一版。
- 试用词义变化在 `POST /quality/trial-qualification` 中单独核算：标注按登记对象分入 `trial`、`cross`、`base` 三个桶，跨范围语料的同一标注只进一个桶，旧版桶的正确结果不会抵消试用桶内的反转。
- 维护人员可凭 `GET /trials/results` 的实际试用结果决定继续或撤回。撤回或调整范围后，已生成的修订与交接冻结在当时的解释上；未完成复核通过 `GET /cases/:id/carryover` 获知当前配置下还能沿用哪条解释。工单已有人工确认后仍可切换或撤回试用范围，统一词表模式（显式 `version` 或无试用）的使用方式保持不变。

## 结构

`src/language` 管理规范化坐标、词表、分句与引述。`src/semantics` 处理修饰范围、旅客与行程、选项冲突、补问以及语料质量；`trial.ts` 实现按登记范围合并两版解释的试用引擎，`trial-regression.ts` 负责试用回归的分桶核算。`src/workbench` 提供本地接口、工单修订、交接、试用管理（`trial-routes.ts`、`resolution.ts`）和操作记录，文件内的业务变更与请求回执一同原子写入。
