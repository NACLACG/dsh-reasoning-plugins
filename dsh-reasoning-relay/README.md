# 推理档位中转 · Reasoning effort relay

本插件在本机回环地址上同时处理两条协议，目的不同：

- **Anthropic Messages：按原档位转发。** 某些模型在 DSH 的 pi-ai 适配器中始终发送顶层 `output_config.effort: "low"`，把实际选档写入 `messages` 的空 `system` 标记。如果网关只读取顶层字段，它就会把每个请求都看成 `low`。插件不替你选档：把空 `system` 标记里的真实档位提升到顶层，手动选择和自动选档的结果都按原值转发。
- **OpenAI Responses：透明观察，不改写。** 对 `POST /v1/responses` 只记录 DSH 实际发出的顶层 `reasoning.effort`，然后把原始请求字节、请求头和响应流原样转发。不补默认档位、不改模型、不删字段或 beta。

**网关是否在后端实际按该档位推理、以及后台页面是否显示它，取决于网关的实现；本插件和本机诊断不能替网关作出保证。**

## 安装与接入

1. 在 DSH 的 **插件 → 添加插件** 中安装本目录，或使用 `plugin_manager install_bundle` 并传入本目录的绝对路径。
2. 仓库中的 `upstream` 是占位地址 `https://gateway.example`，**启用前必须改成你自己的受信任 HTTPS 网关基址**（`cordis.patch.yml` 或插件配置）。插件不包含任何真实网关地址、账号、API 密钥或认证头。只有 Anthropic 会自动接入：监听成功后，若 `llm-pi-ai` 的 `anthropic` 原始 `baseURL` 与上游一致，插件通过 DSH 的 ConfigEditor 将它改成本地地址。**它只更新这一个字段，不会自动修改 OpenAI 或其它提供方。** 若刚安装或热加载时已有 HMR 事务，诊断会显示 `awaiting-next-model-call`；插件会在下一次独立模型调用时重试，再继续该调用。
3. 要观察 OpenAI，请在 DSH 的模型提供方设置中把该提供方的 `baseURL` 指向 `http://127.0.0.1:18765/v1`（使用内置 OpenAI Responses 协议时）。同一提供方下的所有模型会共用这个地址，因此它们都需要本地中转在线；这不只影响某一个模型。只做 Anthropic 转发时无需改 OpenAI。
4. 先前的认证无须重新录入。插件不读取凭据库，不记录或写入凭据，只把请求头里的认证带给受信任的 HTTPS 上游。

Anthropic 自动接入时会在配置文件旁备份为 `cordis.patch.yml.bak-reasoning-relay-<UTC 时间戳>-<短 ID>`；若有 DSH home patch，也先备份。启动日志会记录备份路径。手动修改的 OpenAI 地址没有自动备份，改动前请自行备份。不要覆盖仍在使用的整份配置来撤销单一字段变更。

## 行为和诊断

- **仅改写 `POST /v1/messages`**（包含查询串或尾随 `/`）。将匹配 pi-ai 形状的空 `system` 标记移除，最后一个合法档位（`low`/`medium`/`high`/`xhigh`/`max`）升到顶层。保留 `output_config` 的其它字段；带其他数据的系统消息保留。仅在匹配标记后删除 `thinking.block_binding` 及与之相关的两个已知实验 beta，其余字段和 beta 保留。无标记时 JSON 字节不变。`/v1/messages/count_tokens` 及其它路径透传。
- **`POST /v1/responses`**（包含查询串或尾随 `/`）只观察。请求须为未压缩的 `application/json` 对象；插件在内存中解析出白名单摘要后，仍以原始字节和原 `content-length` 转发，不重新序列化，不改请求头或 beta。响应状态、端到端响应头和 SSE 主体直接流式转发。非对象、非法 JSON 或其它不符合条件的请求不会被记录为有效观察，并可能在本地被拒绝。其它 OpenAI 路径透传。
- 上游状态、端到端响应头和 SSE 主体直接流式转发。断开客户端会中止上游；首包超时、流空闲、网络错误不是模型状态，分别在可能时返回本地 `504` 或 `502`。如果 SSE 已开始，只能结束连接。消息与 Responses 请求的 JSON 大小默认限制为 32 MiB；不支持压缩的请求体。
- Windows PowerShell 查询：`Invoke-RestMethod http://127.0.0.1:18765/_dsh/reasoning-relay/status | ConvertTo-Json -Depth 5`。`routing` 只显示 Anthropic 自动接入状态。
- `lastRequest` 和 `lastRewrite` 只记录 Anthropic Messages。`before`/`after` 是改写前后的档位，`removed` 是标记条数。`lastResponsesRequest` 只记录 OpenAI Responses，与 Anthropic 字段互不混用：`before` 和 `after` 都等于实际观察到、未改写的顶层 `reasoning.effort`，`removed` 恒为 `0`，`reasoningPresent` 表示顶层是否存在 `reasoning` 对象（不表示其中的值一定合法）。缺失或不支持的 effort 记录为 `null`。`model` 只记录符合 `gpt…`/`o1…` 白名单形状的值，否则为 `null`。
- 两条路由的摘要都只含时间、白名单模型名、档位、本地状态和上游关联信息。`status` 是上游 HTTP 状态码；`upstreamAt` 是收到上游响应头的时间；`requestId` 只记录上游 `request-id`/`x-request-id`/`anthropic-request-id` 中符合安全字符集的一个值，便于到网关后台核对同一条请求，上游未提供或值不合规时为 `null`。不保存提示词、输入、工具、正文、查询串、认证头、任意其它响应头或完整请求体。
- OpenAI Responses 还包括 `seq`（中转进程内单调递增的观察序号）和顶层 `responsesCount`（最近分配的序号）。`recentResponses` 是最近最多 64 条 Responses 观察的有界内存环形历史，字段与 `lastResponsesRequest` 相同，可用于把一次调用与并发到达的新请求区分开；它只保存在内存中，中转重启或重新载入后清空并重新计数。`lastResponsesRequest` 仍是最近一条，Anthropic 摘要不包含这些字段。

### 核对实际发出的档位

- **Anthropic：** 在 DSH 选中模型，手动切换至 `high` 或 `xhigh` 并发一条短消息；若自动选档开启，测试手动档位时可先关闭该会话的自动选档。刷新诊断，应看到例如 `before: low`、`after: xhigh`、`status: 200`，再用 `upstreamAt`/`requestId` 到网关后台核对同一条请求。
- **OpenAI：** 选中经本地中转的 OpenAI 模型（例如自定义的 `gpt-6.3-astra`）发送消息或启动子代理。刷新诊断，`lastResponsesRequest.reasoningPresent` 应反映请求是否带推理字段，`before`/`after` 应等于你期望 DSH 发出的档位。如果记录为 `null` 且 `reasoningPresent: false`，说明本地请求没有带该字段；如果模型条目缺少 DSH 所需的推理能力元数据，pi-ai 可能完全不发送 `reasoning`，此时网关采用什么默认值不在本机可观测范围内。用 `requestId` 到网关核对。自动推理力度插件会读取 `responsesCount` 和 `recentResponses` 生成每次调用的本机核对结果；并发同模型请求存在歧义时不会猜测归属。
- `status: 200` 只证明上游接受了请求，不证明网关后台读数或思考预算已按预期增加。OpenAI 路由是只读观察，若自动选档未把档位写进 DSH 会话，中转也不会替你修正。
- 上游仍可以因模型、账号限制或不支持某档而拒绝请求。把 Anthropic 档位从历史标记提升到本轮请求顶层不能再现历史档位语义，切档也可能影响提示缓存。

## 改端口、停用与回退

安装的是本地目录时，可以修改本 bundle 的 `cordis.patch.yml` 中 `port` / `upstream` / `autoRoute` 并在插件页重新应用（`plugin_manager set_plugin` 对 `include:reasoning-relay` 设 `enabled: true`）。默认等待上游的超时为 180 秒，可用 `upstreamTimeoutMs` 调整（毫秒）；也可用 `maxBodyBytes` 调整请求体上限。`upstream` 必须是受信任的 HTTPS URL，不能含凭据、查询串或片段；转给新上游前请确认其应获得你的 API 授权头。要防止启动时自动接入 Anthropic 可设 `autoRoute: false`；这不会改回已经手动指向中转的 OpenAI 地址。

**在没有进行中的模型请求时停用插件，再把所有指向中转的提供方 `baseURL` 改回原来的 HTTPS 地址。** 有进行中的请求时停用会断开中转中的 SSE；停用后若不恢复地址，DSH 会继续尝试访问已关闭的旧端口。OpenAI 的 `baseURL` 指向本地时尤其容易忘记，它会影响整个提供方。换端口后先从诊断页确认新端口可用，再将提供方指向新端口。端口冲突会在 Host 日志告警且不会自动接入。修改配置与卸载都无需强制结束 DSH。

## 本地测试

使用 Node.js 22+ 在本目录运行 `node --test`。代理测试使用本机模拟上游和虚假认证值，不向外网发模型请求；覆盖 Anthropic 改写、OpenAI Responses 原字节透传与诊断白名单、以及路由接入。
