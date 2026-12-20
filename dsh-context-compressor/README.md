# 压缩工具输出 · Tool output compression

在会话输入框的**模型菜单 → 压缩工具输出**中按会话开启或关闭（默认开启）。

## 做什么

- 通过 DSH 的 `tools/post-execute` 策略钩子，在工具结果进入会话历史与下一次模型请求**之前**拦截它。
- 任一工具结果的文本总量超过 `thresholdChars`（默认 8,000 个 Unicode 码点）时，只保留开头 `headChars`（默认 4,000）与结尾 `tailChars`（默认 1,200），中间替换为省略标记，并在结果末尾追加说明。
- 压缩前的完整原文通过 DSH 的 spill 存储（`ctx.spillStore.saveText`）转存，说明中给出完整文件的 `locator` 与 `retrievalHint`；模型或用户需要被省略的中间内容时，可按提示用 `read` 等工具查看该文件。若 spill 存储不可用或写入失败，只压缩并在说明中如实写明原文不可用。
- 非文本块（如图片等）不裁剪、保持原有顺序。已在内置规则下短于阈值的输出不再改动；已经是内置 `tool-result-pruner` 产出的结果通常也低于阈值，因此不会二次裁剪。
- 该压缩发生在记录 `tool/result` 之前，因此会话日志、后续模型请求和界面展示的都是压缩后的版本；它不修改工具实际执行的副作用，也不改写助手回复。

## 与 DSH 内置压缩的关系

- DSH 标准预设自带 `dsh-compaction-tool-result-pruner`（默认 8,192/4,096/1,024 字符，但**只在上下文压力触发了压缩时**才运行）和 `dsh-compaction-basic`（接近模型上下文窗口阈值时把较早历史摘要化，并在上下文溢出错误后压缩重试），以及 `/compact` 命令用于随时手动摘要较早的对话历史。
- 本插件补的是**始终在线的工具结果压缩**：不必等到上下文压力接近上限，超长工具输出在产生时就被压缩，从而推迟或减少自动/手动上下文压缩的触发与额外摘要调用。
- 对话历史本身的摘要压缩仍由 DSH 内置的自动压缩与 `/compact` 负责；本插件不替代它们，也不调用模型或额外请求。

## 生效范围与限制

- 开关状态只保存在当前 Host 进程的会话对象上（`WeakMap`），重启客户端、会话卸载或新建会话后恢复为配置中的默认值（当前为开启）。
- 压缩不能保证精确的 token 比例：字符预算只是近似，且保留开头/结尾属于确定性截断，不理解内容语义。如果模型需要被省略的中间部分，应按提示读取 spill 文件或重跑更精确、范围更窄的工具调用。
- 当前阈值等参数为插件内置默认值，未做 UI 可调控件；如需修改，可在 `index.js` 的 `DEFAULTS` 或加载配置中调整（`thresholdChars`、`headChars`、`tailChars`、`defaultEnabled`）。
- 受 `tools/post-execute` 路径覆盖的仅是被模型调用的工具结果；其他上下文（系统提示词、工具 schema、用户消息、助手文本）不在压缩范围内。

## 实现

- Host 端注册 `tools/post-execute` 监听器（在 `next()` 之后压缩最终模型可见内容），并用 `ctx.connection.fetch.register` 注册带认证与 owner 校验的 `/api/context-compressor/status`，供客户端开关读写。
- Client 端在 `conversation.input.model.options` slot 注册一个 `role="switch"` 开关，支持英文与简体中文文案，沿用宿主主题 token。
