# MCP 接入指南

把 Skoob 的仿真、写书、拆书能力接到 Claude Code、Cursor 或支持自定义请求头的 MCP 客户端。第三方 Agent 提交任务，Skoob 官方服务器执行既有创作、拆解与推演流程，并保存任务和成果。

> **官方 MCP 地址：`https://skoob.cc/mcp`。** 核心工具是 `create_novel` 写书、`deconstruct_novel` 拆书、`simulate_novel` 仿真，另有任务管理与辅助查询。

[会员与用量规则](/site/docs/api) · [其他 API 接入准备](/site/docs/api-integration) · [会员套餐](/pricing)

## 先准备三项信息

| 信息 | 应填写什么 |
| --- | --- |
| MCP 地址 | Skoob 官方服务：`https://skoob.cc/mcp`，直接使用此地址 |
| 账号 Token | 已有账号授权流程取得的 access token；通过 `Authorization: Bearer` 传入 |
| 用户 ID | 该 Token 对应的账号用户 ID；通过 `X-Skoob-User` 传入 |

当前复用账号授权 Token，尚无 MCP 专用 Key 创建入口，也未提供 MCP 客户端自动登录授权。网页已经登录，不代表第三方客户端已经获得授权；联调需取得现有账号授权结果中的 Token 和用户 ID。仅在自己信任的客户端配置账号 Token，不放入公开仓库。

模型 API Key 用于模型服务，当前不能代替这里的账号 Token。服务端会校验 Token 的真实主体和用户 ID，再检查付费会员；客户端自报“我是会员”不能通过授权。

## Claude Code：一行添加

已安装 Claude Code 后，只需把 `ACCOUNT_ACCESS_TOKEN` 和 `ACCOUNT_USER_ID` 替换为自己的账号 Token 和用户 ID，在终端执行这一行：

```bash
claude mcp add --transport http --scope user skoob 'https://skoob.cc/mcp' --header 'Authorization: Bearer ACCOUNT_ACCESS_TOKEN' --header 'X-Skoob-User: ACCOUNT_USER_ID'
```

服务地址已填写为 Skoob 官方地址，无需部署服务器或修改域名。`--scope user` 表示添加到你本机的用户配置；命令登记连接资料，服务端鉴权和会员判断仍在每次调用时执行。

在 Claude Code 中运行 `/mcp` 检查连接与工具列表，然后让 Agent：

> 调用 Skoob 的 get_account_access 检查我的会员资格，再用 list_models 查看我的可选模型，然后用 create_novel 提交写书任务，生成意图卡供我确认。

先确认诊断结果中的 `membership.isMember` 和 `membership.stale`。连接成功、能看到工具列表，也不代表已经拥有会员业务权限。需要更新 Token 时，按 Claude Code 的 MCP 配置管理方式修改；不要反复创建同名配置。

命令依据 [Claude Code 官方 MCP 文档](https://code.claude.com/docs/en/mcp)。这是 Claude Code 的添加方式，其他客户端采用各自的配置格式。

## Cursor：粘贴配置

在个人全局配置 `~/.cursor/mcp.json` 中合并下面的 `skoob` 项，保留文件中已有的其他服务器。官方地址已填好，只需把 `ACCOUNT_ACCESS_TOKEN` 和 `ACCOUNT_USER_ID` 换成自己的资料，保存后重新连接或重启客户端。

```json
{
  "mcpServers": {
    "skoob": {
      "url": "https://skoob.cc/mcp",
      "headers": {
        "Authorization": "Bearer ACCOUNT_ACCESS_TOKEN",
        "X-Skoob-User": "ACCOUNT_USER_ID"
      }
    }
  }
}
```

配置依据 [Cursor 官方 MCP 文档](https://cursor.com/help/customization/mcp)。当前采用 Streamable HTTP；客户端需要支持为远程 MCP 发送这两个请求头。只支持自动 OAuth 登录、不能配置请求头的客户端暂不适用此接入方式。

## 核心能力与任务工具

| 工具 | 提供什么能力 | 主要参数与行为 |
| --- | --- | --- |
| `create_novel` | 长篇六师创作、完整短篇生成；可选择天衍仿真策略 | `clientRequestId`、`model`、`instruction`、`kind: long / short`；`strategy: fast / simulate`，默认 fast；先生成意图卡，确认后执行 |
| `deconstruct_novel` | 七师拆书、结构/人物/冲突分析、图谱与结构化成果 | `clientRequestId`、`model`、`sourceId`；`mode: start / resume`，默认 start；resume 复用已有断点；可补充 `instruction` |
| `simulate_novel` | 天衍角色、关系与剧情推演 | `clientRequestId`、`model`、`bookId`、`direction`；可选 `rounds` 1–18；需要作品编辑权限、已建立的角色和现有仿真权益 |
| `get_novel_task` | 本人任务状态、待确认卡、最近回复与产物引用 | `sessionId`；账号有效即可；回复与工具摘要有长度上限，`response.truncated` 表示摘要截断 |
| `answer_novel_task` | 回答当前确认卡并继续原任务 | `sessionId`、`runId`、`questionId`、`revision`、`messageId`、`model`、`strategy`、`answer`；选项确认用 `selectedOption: 0` |
| `cancel_novel_task` | 停止本人的任务，保留已有正文、成果和断点 | `runId`；先登记停止请求，再等待执行器退出；账号有效即可 |
| `get_creation_workflow` | 读取已有长篇创作步骤与产出 | `bookId`；必须有作品访问权限；账号有效即可 |
| `pause_creation` | 暂停已有长篇创作，保留断点 | `bookId`、`loopId`；必须有编辑权限；账号有效即可 |
| `resume_creation` | 从已有长篇断点恢复创作 | `bookId`、`loopId`；付费会员并满足既有业务权益；模型、策略沿用原流程 |

提交任务需要有效付费会员；具体业务仍检查既有权益和资产许可。会员资格不会授予他人私有作品或未授权原文的访问权。写书、拆书和仿真在 Skoob 服务器执行；返回 `queued` 或 `accepted_not_completed` 表示已受理，不能据此告诉用户“整本书已完成”。

## 怎样完成一次写书或拆书

1. 调用 `get_account_access` 确认会员，再调用 `list_models`。从返回的 `groups` 中选择 `service` 和模型 `id`，组成 `model: { service, model }`。引用账号已经配置的模型，不在 MCP 参数中传模型 API Key 或临时服务地址。
2. 写书调用 `create_novel`。`kind: long` 使用现有六师长篇流程，`kind: short` 使用完整短篇流程；`strategy: simulate` 需要现有仿真权益，默认 fast。
3. 保存返回的 `sessionId` / `runId`，用 `get_novel_task` 查进度；逐次查询间适当等待，不循环密集轮询。
4. 出现 `question.state: pending` 时，向用户或其授权应用展示完整意图。获得确认后，调用 `answer_novel_task`，使用原 `questionId`、`revision`、`model` 和 `strategy`，选项确认填 `selectedOption: 0`。不能自行改写已确认模型或策略。
5. 确认后继续查询原任务。长篇各步骤沿用现有工作台审阅，返回的工作台链接用于继续审阅；`get_creation_workflow` 可读取步骤。短篇沿用已有完整生成与正文持久化流程。
6. 拆书先通过平台现有上传入口登记本人原文，调用 `list_novel_sources` 取得 `sourceId`，再调用 `deconstruct_novel`。停止后续跑使用新的 `clientRequestId` 和 `mode: resume`，引用同一来源，不重新导入或覆盖原文。
7. 独立仿真调用 `simulate_novel`，提供自己的 `bookId` 与推演方向，使用已有书内角色、关系和世界设定；当前作品仿真关闭或无参演角色时不会伪报成功。

`clientRequestId` 是接入方生成的稳定请求编号。同一提交在网络重试时沿用同一个编号与原参数，既有任务存储会去重；同一编号改写模型或内容会报冲突。新的业务任务使用新编号。确认回答用稳定 `messageId` 去重。取消、失败或暂停不会自动删除已有产物。

## 辅助查询工具

| 工具 | 作用 | 权限和范围 |
| --- | --- | --- |
| `list_models` | 列出本账号已配置服务的可选模型 | 有效付费会员；返回 service/model ID，不返回 Key，不修改模型配置 |
| `list_novel_sources` | 列出本人已登记原文来源和章节数 | 有效付费会员；默认20项、最多50项，使用 after / nextCursor 翻页；返回 sourceId，不返回其他账号的私有来源或原文路径 |
| `get_account_access` | 查询会员资格、授权类型、用量规则和容量保护 | 有效账号即可；会员到期仍可诊断，不返回 Token |
| `list_hotboards` | 列出已有快照的榜单目录 | 有效付费会员；可按分类查询，最多 100 个榜单元数据 |
| `get_hotboard` | 读取一个榜单的已存快照 | 有效付费会员；默认 20 条，最多 50 条 |
| `search_hotboards` | 在已有快照中搜索关键词 | 有效付费会员；关键词最多 100 字符，最多 50 条 |
| `list_brainstorm_cards` | 分页读取已有公开脑洞卡摘要 | 有效付费会员；最多 50 张，使用 after / nextCursor 翻页 |

辅助查询不生成新脑洞、不启动采集，也不调用模型。未列出的管理操作、修改模型凭据、清库和公开发布不在工具目录中。

## 会员、模型 Token 和用量怎样算

- MCP 接入复用现有付费会员套餐和业务权益，不新增 MCP 总调用次数、每周期次数或独立次数账本。
- **账号 Token 是平台授权凭据；模型 Key 是模型服务凭据，两者用途不同。** MCP 里的 `model` 引用账号已保存的 service/model。
- **平台内部继续支持用户自定义模型 Key。** MCP 接入没有改变这个功能，也不会改写用户的模型配置。
- 第三方 Agent 自己思考时使用的模型，和 Skoob 执行写书、拆书、仿真时使用的模型分别结算。外部 Agent 的 Key 不会自动变成 Skoob 任务的模型 Key。
- Skoob 任务按所选模型服务的既有校验和结算执行。选择平台中转站时使用对应 Key / 套餐额度；选择账号已配置的其他服务时遵循该服务原有规则。原有额度耗尽后，停止相应模型请求。
- 换另一把有效、有额度且获授权的模型 Key，可以解决单 Key 额度问题；换 Key 不能重置同一账号、同一套餐的共享用量，也不会自动替你切换模型。
- 查询不消耗模型额度；会员仍有效时，模型额度耗尽不影响已有数据查询。会员到期仍可查看和停止本人的任务，不能继续发起新的会员业务。

诊断接口返回 `usagePolicy.separateMcpCallQuota: false`、`queryToolsInvokeModels: false` 和 `authorization.dedicatedMcpKeyIssued: false`，不会显示虚构的“剩余 MCP 次数”。任务执行沿用已有队列、任务锁和模型用量规则，服务器繁忙不是套餐额度耗尽。

## 连接失败和服务器繁忙

| 状态 | 原因与处理 |
| --- | --- |
| HTTP 401 LOGIN_REQUIRED | 缺少或无效账号凭据，或用户 ID 不匹配；重新取得正确账号授权资料 |
| 工具错误 MEMBERSHIP_REQUIRED | 无有效付费会员或缺少现有业务权益；核对套餐后重试 |
| 工具错误 MEMBERSHIP_UNAVAILABLE | 会员状态无法确认；稍后重试 |
| 工具错误 IDEMPOTENCY_CONFLICT | 同一个请求编号更改了内容或模型；原任务重试保持原参数，新任务用新编号 |
| 工具错误 QUESTION_CHANGED / ACTION_CHANGED | 确认卡版本或模型/策略不一致；重新读取任务与意图卡 |
| HTTP 503 MCP_SERVER_BUSY | 服务器容量满；按 Retry-After 等待后重试，不能解释为套餐额度耗尽 |
| HTTP 413 PAYLOAD_TOO_LARGE | 请求超过 16 KiB；缩小参数，原文使用平台已有上传入口 |
| 工具错误 RESULT_TOO_LARGE | 工具结果超过 64 KiB；减少返回条数或使用现有工作台读取完整成果 |
| HTTP 403 ORIGIN_FORBIDDEN | 带有不受允许的 Origin；联系平台核对客户端来源 |

MCP 工具错误返回 `isError: true`，即使 HTTP 为 200 也应按失败处理。任务受理后的执行错误在任务状态中读取。当前已取消每分钟 60 次和每账号同时 2 次的限制；保留单进程同时 32 个 POST 的容量保护、请求与结果大小上限，JSON-RPC 批量数组不支持。容量保护与会员权益分别处理，多实例容量仍需部署验收。

## 接入后怎样确认

1. 在客户端看到 skoob 连接、三个核心工具和相应任务工具；若仍仅五个查询工具，服务端还未更新此版本。
2. 调用 get_account_access 确认真实会员状态，再调用 list_models 选择自己的模型。
3. 提交一个任务，保存 sessionId/runId，读取真实状态和确认卡；获得用户确认后继续。
4. 验证原请求重试不会新建任务，取消后已有内容保留；检查 isError、任务状态和错误码。

专用 Key 或自动 OAuth 授权开放后，本页会更新对应入口。当前命令使用自己的账号授权资料连接 Skoob 官方服务，不会替你购买会员或生成凭据。
