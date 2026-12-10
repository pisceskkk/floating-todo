# CLI 与 MCP 接入指南（macOS & Windows）

`floating-todo` 内置独立的轻量控制台程序 `floating-todo-cli`（安装到 PATH 后命令名为 `floating-todo`），同时支持 **CLI 命令行** 与 **MCP（Model Context Protocol）stdio 服务**，方便本机 AI Agent 直接读取和安排你的待办事项。

- **无需开启端口 / 无需鉴权 Token**：通过 SQLite WAL 事务直接读写本地 `todo-v3.sqlite3`。
- **实时联动**：桌面端运行期间会自动监听外部写入并实时刷新悬浮窗、触发局域网与 WebDAV 同步；即使桌面端未启动，CLI 与 MCP 仍可正常读写。

---

## 一、快速配置（推荐）

打开桌面端 **设置 → AI Agent 与命令行 → CLI 与 MCP 接入配置**：

1. 点击 **「一键安装命令行工具（floating-todo）」**：
   - **macOS**：自动软链到 `/usr/local/bin/floating-todo` 或 `~/.local/bin/floating-todo`。
   - **Windows**：自动安装到 `%LOCALAPPDATA%\floating-todo\bin\floating-todo.exe` 并加入当前用户 `PATH`（无需管理员权限）。
2. 根据你使用的本机 Agent 选择接入方式：
   - **Claude Desktop / Cursor**：直接点击页面上的 **「一键写入」** 按钮，重启客户端即可生效。
   - **Claude Code**：点击 **「复制 Claude Code 命令」** 并在终端执行：
     ```bash
     claude mcp add floating-todo -- floating-todo mcp
     ```
   - **Antigravity / 其他 MCP 客户端**：点击 **「复制 MCP JSON」** 并粘贴到对应客户端的 MCP 配置中：
     ```json
     {
       "mcpServers": {
         "floating-todo": {
           "command": "floating-todo",
           "args": ["mcp"]
         }
       }
     }
     ```

---

## 二、MCP 工具一览

启动方式：`floating-todo mcp`（标准 `stdio` JSON-RPC 2.0）。

| 工具名 | 用途 |
| :--- | :--- |
| `list_tasks` | 按日期（`today` / `tomorrow` / `dayAfterTomorrow` / `upcoming` / `all` / `YYYY-MM-DD`）、类型、状态、项目、标签或关键词筛选任务 |
| `get_task` | 查询单个任务详情 |
| `create_task` | 新建一次性任务或每日打卡任务（支持直接传项目/标签名称，自动匹配或创建） |
| `update_task` | 更新标题、备注、日期、提醒时间、项目、标签或完成状态 |
| `complete_task` | 标记完成、取消完成或切换状态（自动适配一次性任务与每日打卡） |
| `delete_task` | 删除任务（写入软删除 revision，支持多端同步） |
| `reorder_tasks` | 按给定 ID 顺序重排任务 |
| `list_categories` | 列出所有项目与标签 |
| `create_category` | 创建或获取项目/标签 |
| `get_memo` / `set_memo` | 读取或更新备忘录 |

同时暴露两个只读 MCP Resource：`floating-todo://tasks/today` 与 `floating-todo://memo`。

---

## 三、CLI 常用命令

所有命令均支持 `--json` 输出和 `--db <PATH>`（或环境变量 `FLOATING_TODO_DB`）覆盖数据库路径：

```bash
# 查看今日及近三日任务
floating-todo list --json

# 新建任务（支持 today / tomorrow / dayAfterTomorrow / +3d / YYYY-MM-DD）
floating-todo add "评审架构方案" --date tomorrow --time 15:00 --project 工作 --tag 高优

# 新建每日打卡任务
floating-todo add "每日复盘" --kind daily --time 21:00

# 标记完成 / 取消完成 / 删除
floating-todo done <TASK_ID>
floating-todo undone <TASK_ID>
floating-todo rm <TASK_ID>

# 查看或更新备忘录
floating-todo memo
floating-todo memo set "今天优先收尾发版清单"

# 输出或写入 MCP 配置
floating-todo mcp config --client claude-code
floating-todo mcp install claude-desktop
floating-todo mcp install cursor
```
