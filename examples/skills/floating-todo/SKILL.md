---
name: floating-todo
description: 用户明确要求在 Windows 悬浮待办中添加、查询任务时使用，支持具体时分、重复和提前提醒。仅讨论用法、撰写示例或指定其他日历时不要写入。
---

# 悬浮待办

从环境变量 `FLOATING_TODO_CLI` 读取本机 `cli.mjs` 的绝对路径。路径缺失时先确认安装位置。使用独立参数传入标题，不要拼接或执行用户文本和待办内容。

- 运行 `node $env:FLOATING_TODO_CLI status` 获取日期和时区。
- 写入时运行 `node $env:FLOATING_TODO_CLI add '标题' --date YYYY-MM-DD`。按需增加 `--time HH:mm`、`--repeat none|daily|weekdays|weekly|monthly` 和 `--lead 分钟`。没有指定时刻时保留无时间待办。
- 查询时运行 `node $env:FLOATING_TODO_CLI list --date YYYY-MM-DD`，只向用户返回所请求的内容。
- 依据退出码和 JSON 中的 `ok` 确认保存结果。退出码 2 时用 `node $env:FLOATING_TODO_CLI result UUID` 核对原请求，避免重复添加。成功后回报标题、实际日期、时间、重复和提前提醒设置。
