# 自动推理力度 · Automatic reasoning effort

在会话输入框打开**模型菜单 → 自动推理力度**。默认开启，可单独为当前会话（包括子代理会话）关闭；菜单会显示上次选择的档位和原因。开关与诊断状态保留在当前 Host 的会话对象上，重启或会话卸载后会重置。关闭不影响已发出的请求；关闭后也可以用模型菜单手动调档。

- 简短问候、简单转换或事实问答偏向低档；普通请求偏向中档；代码、复杂排查、长请求、结构化多步请求或附件偏向高档。这是本地启发式分类，不会调用另一个模型，也不会把消息文本存进插件状态。
- **子代理也独立调档**：子代理（`subagent`、`agent-team`、工作流等经 DSH 委派的子会话）领取 `agent-message` 任务时，会按该任务自己的内容重新分类并选择档位，而不是只沿用父代理当时的档位。父代理继承来的高档遇到子代理的简单任务会降档，继承来的低档遇到复杂任务会升档。分类前会去掉 DSH 的 `Agent … sent a message:` 前缀和自动交付说明后缀；`subagent-settled` 等运行时通知、工具结果和运行时上下文不会触发调档。通过界面直接发给子代理的用户消息仍按普通用户消息处理。
- 通过 `llm.resolveModelInfo` 获取当前模型实际支持的档位，并按提供方与模型缓存。选择最接近的支持档位，距离相同时选较低档；对于无法比较的定制档位，只采用模型默认档位或唯一档位。没有可靠的能力结果时不改档。
- 模型能力可以在运行中原地更新（例如为自定义模型补充 `reasoningEfforts`），DSH 不一定为此替换适配器或发出模型列表更新。插件全局监听配置的易变更新 `loader/volatile-update`：收到后立即丢弃旧能力缓存，并在配置提交后重新查询当前活动路由。新建子代理在首次选档前等待自己的能力查询完成，因此不会继承过期的“不支持推理”结论；已有会话的下一轮也会使用新能力。该监听依赖当前 DSH 0.3.0-rc.4 的事件语义。
- DSH 0.3.0-rc.4 在模型流开始之前固定配置。插件在 Agent 领取用户消息或委派任务时设置会话档位，不重写流请求；模型刚切换或能力查询失败时可能跳过本次调整。重试、工具内部模型调用及同一任务内没有新输入的各步骤不会重新分类。自动选择和正常选型一样会留下 DSH 会话选型记录。对子代理关闭自动档时，会恢复到它继承/手动设置的基线档位。

In the composer’s model menu, find **Automatic reasoning effort** to view the last choice and its reason, or turn it off for that conversation. When model capability information is unavailable, the existing setting is unchanged.

## 本地调用核对、部署预检和档位探针（0.3.0）

这些能力只观察或测试**经过当前 DSH Host 的调用**，不会登录、读取或修改任何第三方网关后台，也不能把外部服务绕过 DSH 直接发给网关的请求纳入监测。插件提供一个用于接入部署流程的本地 HTTP API；如果某个已有部署服务直接访问模型网关，需要由该服务在部署前调用下面的预检/探针，或把实际会话改为经过 DSH 的 `llm.stream` / `subagents` 运行时。仅安装插件并不会自动发现或改写外部服务的请求。

### 自动核对真实调用

- 插件只读环绕 `llm/stream`：对当前 Host 中已登记会话的主代理和真实子代理调用，记录 DSH 自动选择或手动配置的档位、实际传入 `ctx.llm.stream` 的 `reasoningEffort`，以及流结束/错误的安全摘要。会话标题、压缩及带自定义 `purpose` 的辅助调用不参与比较。包装只转发原始 chunk，不重写冻结的请求或模型输出，也不在模型流结束后同步等待中转查询。
- OpenAI 请求经本机 `dsh-reasoning-relay` 时，插件在调用前记录 `responsesCount`，结束后只在新增区间里查找同模型观察；只有恰好一条时，才把 `probes[].wire.after`（或 `verification.wire.actual`）与 DSH 应该发送的档位比较。`off` 在 OpenAI wire 上对应 `none`。同模型并发多条标记为 `ambiguous`；中转不在线、模型名未被中转白名单记录、请求在到达中转前失败或响应头尚未返回都标为 `unobserved`，不会写成匹配或不匹配。其它提供方目前只有 DSH 派发层证据，不观察其 wire。
- `matched-locally` 表示“选档 = DSH 派发 = 本机观察到的请求”；`dispatch-only` 表示只确认了前两者；`mismatch` 表示有实际证据表明某一层不一致；`inconclusive` 表示流失败或取消未能完成核对。`wire` 里的 `requestId` 来自中转看到的上游响应头，仅用于人工关联后台日志；`status` 是 HTTP 状态。`usage.reasoningTokens` 若被提供，只作旁证，不能证明档位或是否按该档位思考。
- **所有记录都有 `verdict.backend: "not-checked"` 和 `backend.action`。本机匹配不等于服务商后台已经显示或实际应用该档位。** 模型菜单也会显示最近一次核对摘要，并始终提醒到服务商后台核验。
- 插件只在内存中保留最近 64 条全局核对（每会话最多 8 条）。记录包含调用时间、会话 ID、提供方/模型、档位、安全错误码/HTTP 状态、用量 token 计数、`requestId` 与判定；不保存提示词、模型输出、思考正文、工具、认证头或请求体。记录不落盘，重新载入后清空。

现有 `POST /api/auto-reasoning-effort/status` 保持兼容，请求体仍为 `{"sessionId":"…","enabled":true|false}`（`enabled` 可省略）。响应继续有 `enabled` 和 `last`，核对后可另有最近一次 `verification` 及该会话最多 8 条的 `audits`。这些路由沿用 DSH `connection.fetch` 的精确路径、鉴权与会话归属边界，插件不另开网络端口。

### 新 API 1：无费用预检

`POST /api/auto-reasoning-effort/check`，`Content-Type: application/json`：

```json
{"kind":"subagent","provider":"openai","model":"gpt-6.3-astra","task":"排查并发写入失败并设计迁移方案"}
```

`kind` 可省略（`model`）或为 `subagent`。`effort` 与 `task` 最多提供一个：指定 `effort` 时验证当前模型是否支持；对 `subagent` 给 `task` 时按自动选档同一套规则预测该任务的 `planned.effort`、分类及原因。`task` 只用于本次分类，不保存。响应示例字段：`ready`、`capabilities`（支持的档位/默认档位）、`classification`、`planned: {effort, source}`、不满足时的 `reason` 与安全 `error`。不支持、无可比较档位、能力查询失败或 `resolveCallConfig` 拒绝时 `ready:false`。`kind:"model"` 且未给 effort/task 时返回当前能力和默认计划，不代表模型一定支持推理。

此接口不调用模型、不发送测试消息，不创建或修改任何代理、子代理或设置。它是供部署服务在创建前检查的合同；真实部署仍由调用方使用自己的服务接口。

### 新 API 2：显式发送档位测试

`POST /api/auto-reasoning-effort/probe`：

```json
{"provider":"openai","model":"gpt-6.3-astra","efforts":["low","medium","high"]}
```

也接受单个 `effort`。每次最多 7 个（重复值合并），必须全部是当前模型 `resolveModelInfo` 返回的精确档位 ID；任何值不受支持时整批不发送。预检不读凭据、不打印或返回模型正文/思考正文。

**这是真实付费/配额请求，不会自动触发，也不会随部署预检隐式发送。** 调用即明确授权本批测试：每个档位顺序发送一次固定、无用户数据的小提示，`maxTokens:512`、`purpose:"auto-reasoning-effort-probe"`、无工具/系统提示/会话 ID，经 DSH 自己的 `ctx.llm.stream` 和已配置的适配器，因此会出现在上游后台用量与日志里。每次调用有 120 秒超时并响应调用方的取消信号；取消后不会开始剩余档位，已经发出的请求仍需到后台核对。`ok:true` 仅表示每个档位在本机完成且为 `matched-locally`，仍不是后台验证；`overall` 可为 `matched-locally`、`partial`、`mismatch`、`inconclusive`。响应包含 `notice`、`backend`、实际 `sent` 数与每条 `probes` 记录。

推荐部署与核验流程：

1. 部署服务在提供模型/子代理前调用 `check`；不支持预期档位就不部署或明确降级，不要静默把不支持值写入配置。
2. 若愿意承担测试费用，再调用 `probe`，检查每条 `probes[].selection`、`wire.status/expected/actual/requestId/httpStatus`。若出现 `mismatch`，先核对 DSH 模型配置、自动选择以及中转是否真的转发到上游；不要把它归因于后端显示。
3. 到服务商后台按每次测试的时间和 `requestId` 查验实际请求/显示档位及用量。插件不接触该后台，无法替你完成这一步；只有你人工看到后台证据后，才能说后台已按预期。之后真实会话/子代理的调用会由本机自动核对继续记录。

`status` 返回字段（摘要）：

- `selection`: 期望与实际 DSH 派发比较；`matched`、`mismatch`（如 `effort-omitted` / `different-dispatch-effort`）或 `not-checked`。
- `wire`: `matched`、`mismatch`、`unobserved`、`ambiguous` 或 `not-comparable`，附 `expected`、可观察时的 `actual`、`requestId`、`httpStatus`、`seq` 与安全原因。
- `verdict.overall`、`verdict.backend`；`finish.kind`（`stop`/`tool-calls`/`max-tokens`/`error`/`aborted`）；可选的 `usage.reasoningTokens` 与安全 `error.code/status`。

可选 bundle 配置：`relayStatusUrl` 默认 `http://127.0.0.1:18765/_dsh/reasoning-relay/status`，可设 `false` 关闭 wire 旁证；`wireProvider` 默认 `openai`。它们不改变模型或网关配置。

## 本地测试

`test/policy.test.js` 保留原选档与恢复回归；`test/audit.test.js` 用本机模拟适配器和中转验证核对判定、并发歧义、隐私白名单、预检不改档、探针固定请求与上限、错误脱敏和取消。全部模拟测试不访问外网、不消耗模型额度。真实模型测试只由授权调用探针显式触发。
