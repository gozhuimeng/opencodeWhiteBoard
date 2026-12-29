# OpenCodeWhiteBoard

面向 OpenCode V2 的服务端插件：把局域网平板（主动笔 / 压感）当作手写与批注输入面。在平板上书写、框选需要的内容并上传，图片进入对应会话的待附队列；当你在电脑端提交该会话的下一条消息时，图片会作为内联附件随消息一起发出，由模型直接多模态理解（不做 OCR 或 LaTeX 转换）。

npm：`@zephyr.m/opencode-whiteboard`

## 功能

- **平板白板页面**：无限画布，主动笔压感线宽，支持手指 / 普通电容笔绘制与掌托防误触切换（检测到主动笔后自动切换为仅笔防误触，也可在工具栏手动开启「手指绘制」）；双指平移缩放、滚轮缩放、适应内容；画笔、橡皮、撤销/重做、显式清空；矩形框选导出；项目 / 会话二级选择（支持「全部项目」跨项目选择会话）；简短备注；本地草稿自动保存；适配手机竖屏（紧凑顶栏与单行可横向滚动工具栏）。
- **服务常驻**：插件加载后白板 HTTP 服务在 OpenCode 进程生命周期内常驻，不随空闲 location 释放而停止；从全局配置安装时随 OpenCode 启动加载，不需要先启动某个会话。
- **框选导出**：默认 1× JPEG（质量 0.92），可选 PNG 无损与 2×/3×（长边上限 1800px）；上传后不清空画布，可修改后重新框选发送。
- **待附队列**：上传只进入目标会话的待附队列，**不会自动触发模型回复**；在 OpenCode 对应会话提交下一条消息时由服务端 `prompt` hook 自动附上。
- **历史可见的附件**：图片以 `data:` 内联数据加入 `event.prompt.files`，消息文本开头生成 `@whiteboard-<时间>-<后缀>.jpg|png` 提及并带 mention 偏移；简短备注以 `[白板备注]` 追加在文字后。发送后在对话历史中与手动粘贴的图片附件一致，可以看到内容。
- **服务端存档**：原图（PNG/JPEG，不压缩）与元数据按会话存放；白板页面“最近上传”支持查看、重新待附、取消待附、删除，待附状态会自动同步。
- **设备性能测试页 `/bench`**：14 项白板相关负载（重绘、导出、2×/3×/4× 上采样、64KB 上传），支持多轮取中位数；可绘制并保存自定义测试画面；提供“平板 / 主机”设备预设、服务端分析结论与历史记录。
- **RPC**：`whiteboard` 命名空间提供 `info`、`pending`、`drop` 方法与 `changed` 事件，可供客户端扩展调用。

## 环境要求

- OpenCode `>=2.0.20 <3.0.0`（已在 `2.6.7` 验证）
- Node.js `>=20`（构建与测试）
- 平板与运行 OpenCode 的主机网络可达（同一局域网或 Tailscale 等隧道）

## 安装

在 OpenCode 配置（全局 `~/.config/opencode/opencode.json(c)` 或项目级 `opencode.json(c)`）的 `plugins` 中加入：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@zephyr.m/opencode-whiteboard@latest"]
}
```

从本地目录加载（开发或测试）：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/path/to/OpenCodeWhiteBoard",
      "options": {}
    }
  ]
}
```

项目级配置只在该项目打开时加载插件；全局配置会在所有项目加载。

### 插件选项

`options` 均为可选，也可用对应环境变量：

| 选项 | 环境变量 | 默认值 | 说明 |
|---|---|---|---|
| `host` | `WHITEBOARD_HOST` | `0.0.0.0` | 白板 HTTP 服务监听地址 |
| `port` | `WHITEBOARD_PORT` | `5188` | 白板 HTTP 服务端口 |
| `dataDir` | `WHITEBOARD_DATA_DIR` | `~/.local/share/opencode/whiteboard` | 数据目录（遵循 `XDG_DATA_HOME`） |
| `token` | `WHITEBOARD_TOKEN` | 首次自动生成并保存到 `config.json` | 访问令牌 |
| `webDir` | `WHITEBOARD_WEB_DIR` | 包内 `dist/web` | 构建后的前端资源目录 |

## 使用

1. 加载插件后，在 OpenCode 日志中可看到插件输出的 `web UI: http://<主机地址>:5188/`。访问令牌保存在 `<dataDir>/config.json` 的 `token` 字段；也可通过 RPC `whiteboard.info` 获取带 token 的完整 URL。
2. 平板浏览器打开 `http://<主机局域网IP>:5188/?k=<token>`，首次打开后浏览器会记住令牌。页面顶部通过「项目」和「会话」两级下拉选择目标会话：项目可按目录筛选，也可选择「全部项目」跨项目选择会话（列表中每项显示为 `会话标题 / 项目名`）；会话列表每 8 秒自动刷新，也可点“刷新”。如果列表为空，请先在 OpenCode 中创建或打开一个会话。
3. 使用触控笔（或手指 / 普通电容笔，工具栏「手指绘制」可开关）在画布上书写；点“框选”，拖出要发送的区域；可填写“简短备注”；“格式”默认 `JPEG 快速`，“输出”默认 `1×`（可切 `PNG 无损` / `2×` / `3×`）；点“上传选区”。
4. 回到电脑端 OpenCode，在所选会话里正常输入并发送下一条消息。服务端会自动把待附图片作为附件加入该消息，并附加 `@whiteboard-...` 提及与备注。
5. 白板页右上角“最近上传”可查看上传历史与待附状态（已附着的条目会自动变为“已存档”），支持重新待附、取消待附与删除。
6. 右上角“性能测试”进入 `/bench`：选择“平板 / 主机”预设，可选在画布上绘制并“保存到云端”自定义测试画面，然后开始 2/3/5 轮测试，完成后自动上传并显示分析结果与历史记录。

### 接口与存储

- `POST /api/sessions/{sessionID}/uploads`：上传 PNG/JPEG 图片（`imageBase64`、可选 `annotations`、`meta`），进入待附队列。
- `GET /api/sessions/{sessionID}/uploads`、`GET /api/sessions/{sessionID}/uploads/{id}/image`：列出记录 / 读取原图。
- `POST /api/sessions/{sessionID}/uploads/{id}/requeue`、`DELETE /api/sessions/{sessionID}/pending/{id}`、`DELETE /api/sessions/{sessionID}/uploads/{id}`：重新待附 / 取消待附 / 删除。
- `GET|PUT|DELETE /api/benchmark-content`、`GET|POST /api/benchmarks`、`POST /api/benchmarks/ping`：自定义测试画面与基准测试。
- 所有 `/api/*` 请求需要令牌（`X-Whiteboard-Token` 请求头、`?k=` 查询参数或 `wb_token` cookie）。

数据目录布局：

```text
~/.local/share/opencode/whiteboard/
  config.json                    # 访问令牌
  sessions/<sessionID>/
    pending.json                 # 待附上传 id 列表
    uploads/<id>.jpg|png         # 导出原图（不压缩）
    uploads/<id>.json            # 元数据：尺寸、sha256、备注、选区等
  benchmarks/<id>.json           # 性能测试结果（隐私白名单字段）
  benchmark-content.json         # 自定义测试画面
```

性能测试页仅上传：所选设备预设（平板：骁龙8+ gen1 / 8 线程；主机：Ultra 7 265K / 20 线程；平台 Windows、Chrome）、测试耗时与输出体积；服务端会丢弃白名单之外的字段（如完整 UA、IP、账号信息）。

## 本地开发

```bash
npm install
npm test            # 单元测试
npm run typecheck   # 前端类型检查
npm run build       # 构建 dist/web 与 dist/index.js
npm start           # 独立原型服务（默认 5188）
npm run dev:web     # Vite 前端开发服务器（代理 /api 到 5188）
```

独立原型服务可通过 `--opencode-url` / `--opencode-password`（或环境变量 `OPENCODE_URL` / `OPENCODE_PASSWORD`、本机 OpenCode 服务注册文件 `~/.local/state/opencode/service.json`，兼容旧的 `~/.config/opencode/service.json`）读取 OpenCode 会话列表；不配置时使用本地 `local` 会话。

## 许可

MIT License，Copyright (c) 2026 Zephyr.M.

---

本项目由 `deepseek-v4.1-flash 1214` 完成开发。
