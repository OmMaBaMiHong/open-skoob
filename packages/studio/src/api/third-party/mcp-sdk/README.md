# MCP SDK 示例复用记录

`../../mcp-routes.ts` 的按请求创建 server / transport、连接 transport、处理请求、关闭 server 和 GET / DELETE 405 处理，改编自官方 TypeScript SDK 的无状态 HTTP 示例；协议解析与工具注册直接使用 SDK，没有另写协议栈。

- 来源：https://github.com/modelcontextprotocol/typescript-sdk
- 下载分支：`v1.x`
- 下载提交：`fa56d815aceceb089a695e765c98a83b8ce75421`
- 原文件：`src/examples/server/simpleStatelessStreamableHttp.ts`
- 原文件 SHA-256：`af190d882b1d266543ab923f8a4a4168b73cd3e2983cfa0b1b2609b94d007eed`
- 许可：MIT；完整原许可保存在同目录 `LICENSE`。
- 下载日期：2026-10-10。
- 运行依赖：沿用项目已有的 `@modelcontextprotocol/sdk@1.30.0`，新增 Studio 的直接依赖声明。

适配：用同一 SDK 内的 Web Standards transport 替代 Express transport，接入现有 Hono 请求和账号上下文；采用无状态 JSON 响应，每个请求都经过现有账号鉴权，不保存跨用户 MCP 会话。业务工具调用 Skoob 已有 GET 接口，新增会员门禁、输入和输出上限、单进程总容量保护；沿用现有套餐权益，不新增调用次数账本。

同时下载对比了 MIT 社区模板 `ferrants/mcp-streamable-http-typescript-server`，提交 `719131a8ff0f0727b2770bd4bd9d7eb858387efe`。该模板使用 SDK 1.10.1、Express、内存会话与完整请求日志；采用官方模板可减少适配和避免复制这些无关功能。
