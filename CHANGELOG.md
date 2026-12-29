# Changelog

本项目使用 Keep a Changelog 风格记录公开版本变更，版本号遵循 SemVer。

## [0.1.0] - 2026-12-29

首个公开版本。

### 新增

- **OpenCode V2 服务端插件**（`opencode-whiteboard`）：在 OpenCode 进程内启动白板 HTTP 服务（默认 `0.0.0.0:5188`），支持多个 location 共享单个监听端口、稳定访问令牌与插件 options / 环境变量配置。
- **白板页面**：无限画布，支持主动笔压感线宽，以及手指 / 普通电容笔绘制（首次无主动笔记录时默认开启；检测到主动笔后自动切换为仅笔掌托防误触，可在工具栏手动开关）；双指平移缩放、滚轮缩放与适应内容；画笔、按笔迹擦除、撤销/重做、确认清空；矩形框选导出；会话选择（定时刷新与手动刷新）；简短备注；IndexedDB 本地草稿持久化；最近上传列表（待附状态、重新待附、取消待附、删除）；上传后不清空画布。
- **导出设置**：默认 JPEG（质量 0.92、1×），可选 PNG 无损；倍率 1× / 2× / 3×（长边上限 1800px）；上传提示显示输出尺寸及绘制/编码/传输耗时。
- **`prompt` hook 自动附附件**：提交消息时原子取出当前 `sessionID` 的待附队列，将图片以内联附件（`data:` URL）加入 `event.prompt.files`，在消息开头生成 `@whiteboard-<时间>-<后缀>.jpg|png` 提及（含 mention 偏移），并将简短备注以 `[白板备注]` 追加到消息文本；无待附时不修改消息，图片上传本身不会自动触发回复。
- **服务端存档**：按 `sessionID` 保存原图（PNG/JPEG，不压缩）与 sidecar JSON，`pending.json` 管理待附队列；支持按会话列出、查看原图、重新待附、取消待附与删除。
- **RPC `whiteboard`**：`info`、`pending`、`drop` 方法与 `changed` 事件。
- **设备性能测试页面 `/bench`**：14 项测试（典型/密集笔迹重绘、675×403 与 1120×770 的 JPEG/PNG 导出、2×/3×/4× 上采样导出、64KB 上传），支持 2/3/5 轮统计；自定义云端测试画布（`benchmark-content.json`）；“平板 / 主机”设备预设；服务端隐私白名单、分析结论（PNG/JPEG 开销、多倍采样开销、长尾卡顿、同 SoC 历史对比）与历史记录。
- **独立原型服务**：`npm start` / `npm run dev:server` 直接启动白板服务；可从本地 OpenCode API 读取会话，失败时回退到 `local` 会话。
- **性能与稳定性处理**：Path2D 按压力分档聚合绘制、子像素采样点抽稀、`canvas.toBlob()` 等待期间保持轻量 UI 活动以规避 Chromium 异步编码挂起、白板待附状态定时静默同步。

### 验证

- `npm test`（27 项）通过；`npm run typecheck`、`npm run build` 通过。
- 在 OpenCode 2.6.7 环境验证插件加载、真实会话列表、RPC 与 `prompt` hook 附表/备注；无头 Chromium 验证白板上传与 `/bench` 完整流程。
