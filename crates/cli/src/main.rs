mod install;
mod mcp;

use floating_todo_core::default_db_path;
use floating_todo_core::ops::{
    create_category, create_task, delete_task, get_memo, get_task, list_categories, list_tasks,
    reorder_tasks, set_memo, set_task_completed, update_task, CreateTaskInput, ListTasksFilter,
    TaskItem, UpdateTaskInput,
};
use serde_json::json;
use std::path::PathBuf;
use std::process::ExitCode;

const VERSION: &str = env!("CARGO_PKG_VERSION");

fn print_help() {
    println!(
        r#"floating-todo-cli {VERSION} — floating-todo 命令行与 MCP 接入工具

用法:
  floating-todo-cli [全局选项] <子命令> [参数]

全局选项:
  --db <PATH>          指定 todo-v3.sqlite3 路径（默认自动定位或读取 FLOATING_TODO_DB）
  --today <YYYY-MM-DD> 覆盖当前日期（用于测试或脚本）
  --json               以 JSON 格式输出结果
  -V, --version        显示版本号
  -h, --help           显示帮助

子命令:
  list, ls             查询任务 [--day today|tomorrow|dayAfterTomorrow|upcoming|all]
                               [--kind one_off|daily|all] [--status open|completed|all]
                               [--project <名/ID>] [--tag <名/ID>] [--query <关键词>]
  get <ID>             查看单个任务详情
  add <标题>           新建任务 [--detail <备注>] [--kind one_off|daily]
                               [--date today|tomorrow|dayAfterTomorrow|+Nd|YYYY-MM-DD]
                               [--time HH:MM] [--project <名/ID>] [--tag <名/ID>]...
  edit <ID>            编辑任务 [--title <标题>] [--detail <备注>] [--date <日期>]
                               [--time HH:MM|none] [--project <名/ID>|none]
                               [--tag <名/ID>]... [--clear-tags]
  done <ID>            标记完成 [--date YYYY-MM-DD]
  undone <ID>          取消完成 [--date YYYY-MM-DD]
  toggle <ID>          切换完成状态 [--date YYYY-MM-DD]
  rm, delete <ID>      删除任务
  reorder <ID...>      按顺序重排任务
  categories, cat      列出分类，或 `categories add <project|tag> <名称> [--color #rrggbb]`
  memo [get|set <文本>] 读取或更新备忘录
  db-path              打印当前使用的 SQLite 数据库路径
  mcp                  启动 MCP stdio 服务器（供本机 Agent 接入）
  mcp config           打印 MCP 配置 JSON [--client generic|claude-desktop|cursor|claude-code]
                                         [--command <命令路径>]
  mcp install <CLIENT> 写入客户端 MCP 配置（claude-desktop | cursor）[--command <命令路径>]
"#
    );
}

fn take_value(args: &[String], idx: &mut usize, flag: &str) -> Result<String, String> {
    *idx += 1;
    args.get(*idx)
        .cloned()
        .ok_or_else(|| format!("参数 {flag} 缺少值"))
}

fn format_task_line(task: &TaskItem) -> String {
    let mark = if task.completed { "[x]" } else { "[ ]" };
    let kind_tag = if task.kind == "daily" {
        format!("daily(🔥{})", task.streak)
    } else if let Some(ref d) = task.scheduled_date {
        if task.overdue {
            format!("{d}!")
        } else {
            d.clone()
        }
    } else {
        "one_off".to_string()
    };
    let time_part = task
        .time
        .as_deref()
        .map(|t| format!(" @{t}"))
        .unwrap_or_default();
    let proj_part = task
        .project_name
        .as_deref()
        .map(|p| format!(" [{p}]"))
        .unwrap_or_default();
    let tags_part = if task.tag_names.is_empty() {
        String::new()
    } else {
        format!(
            " {}",
            task.tag_names
                .iter()
                .map(|t| format!("#{t}"))
                .collect::<Vec<_>>()
                .join(" ")
        )
    };
    format!(
        "{mark} {}  ({kind_tag}{time_part}){proj_part}{tags_part}  id={}",
        task.title, task.id
    )
}

fn run() -> Result<(), String> {
    let raw_args: Vec<String> = std::env::args().skip(1).collect();
    if raw_args.is_empty() {
        print_help();
        return Ok(());
    }

    let mut db_override: Option<PathBuf> = None;
    let mut today_override: Option<String> = None;
    let mut as_json = false;
    let mut rest: Vec<String> = Vec::new();

    let mut i = 0;
    while i < raw_args.len() {
        match raw_args[i].as_str() {
            "--db" => {
                db_override = Some(PathBuf::from(take_value(&raw_args, &mut i, "--db")?));
            }
            "--today" => {
                today_override = Some(take_value(&raw_args, &mut i, "--today")?);
            }
            "--json" => {
                as_json = true;
            }
            "-V" | "--version" if rest.is_empty() => {
                println!("{VERSION}");
                return Ok(());
            }
            "-h" | "--help" if rest.is_empty() => {
                print_help();
                return Ok(());
            }
            _ => rest.push(raw_args[i].clone()),
        }
        i += 1;
    }

    if rest.is_empty() {
        print_help();
        return Ok(());
    }

    let db_path = match db_override {
        Some(p) => p,
        None => default_db_path()?,
    };

    let cmd = rest[0].as_str();
    let sub = &rest[1..];

    match cmd {
        "db-path" => {
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "dbPath": db_path.display().to_string(),
                        "exists": db_path.exists()
                    }))
                    .unwrap()
                );
            } else {
                println!("{}", db_path.display());
            }
            Ok(())
        }
        "list" | "ls" => {
            let mut filter = ListTasksFilter {
                today: today_override,
                ..Default::default()
            };
            let mut j = 0;
            while j < sub.len() {
                match sub[j].as_str() {
                    "--day" => filter.day = Some(take_value(sub, &mut j, "--day")?),
                    "--kind" => filter.kind = Some(take_value(sub, &mut j, "--kind")?),
                    "--status" => filter.status = Some(take_value(sub, &mut j, "--status")?),
                    "--project" => filter.project = Some(take_value(sub, &mut j, "--project")?),
                    "--tag" => filter.tag = Some(take_value(sub, &mut j, "--tag")?),
                    "--query" | "-q" => filter.query = Some(take_value(sub, &mut j, "--query")?),
                    other => return Err(format!("未知参数：{other}")),
                }
                j += 1;
            }
            let res = list_tasks(&db_path, &filter)?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&res).unwrap());
            } else if res.tasks.is_empty() {
                println!("暂无匹配任务（{}）", res.today);
            } else {
                for t in &res.tasks {
                    println!("{}", format_task_line(t));
                }
                println!(
                    "\n共 {} 项（未完成 {}，已完成 {}）",
                    res.total, res.incomplete, res.completed
                );
            }
            Ok(())
        }
        "get" => {
            let id = sub.first().ok_or_else(|| "用法：get <ID>".to_string())?;
            let task = get_task(&db_path, id, today_override.as_deref())?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&task).unwrap());
            } else {
                println!("{}", format_task_line(&task));
                if !task.detail.is_empty() {
                    println!("详情: {}", task.detail);
                }
            }
            Ok(())
        }
        "add" => {
            let mut input = CreateTaskInput {
                today: today_override,
                ..Default::default()
            };
            let mut title_parts: Vec<String> = Vec::new();
            let mut tags: Vec<String> = Vec::new();
            let mut j = 0;
            while j < sub.len() {
                match sub[j].as_str() {
                    "--detail" => input.detail = Some(take_value(sub, &mut j, "--detail")?),
                    "--kind" => input.kind = Some(take_value(sub, &mut j, "--kind")?),
                    "--date" => input.date = Some(take_value(sub, &mut j, "--date")?),
                    "--time" => input.time = Some(take_value(sub, &mut j, "--time")?),
                    "--project" => input.project = Some(take_value(sub, &mut j, "--project")?),
                    "--tag" => tags.push(take_value(sub, &mut j, "--tag")?),
                    other if other.starts_with("--") => return Err(format!("未知参数：{other}")),
                    positional => title_parts.push(positional.to_string()),
                }
                j += 1;
            }
            input.title = title_parts.join(" ");
            if !tags.is_empty() {
                input.tags = Some(tags);
            }
            let task = create_task(&db_path, &input)?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&task).unwrap());
            } else {
                println!("已创建: {}", format_task_line(&task));
            }
            Ok(())
        }
        "edit" => {
            let id = sub
                .first()
                .ok_or_else(|| "用法：edit <ID> [选项]".to_string())?
                .clone();
            let mut input = UpdateTaskInput {
                today: today_override,
                ..Default::default()
            };
            let mut tags: Vec<String> = Vec::new();
            let mut clear_tags = false;
            let mut j = 1;
            while j < sub.len() {
                match sub[j].as_str() {
                    "--title" => input.title = Some(take_value(sub, &mut j, "--title")?),
                    "--detail" => input.detail = Some(take_value(sub, &mut j, "--detail")?),
                    "--date" => input.date = Some(take_value(sub, &mut j, "--date")?),
                    "--time" => {
                        let v = take_value(sub, &mut j, "--time")?;
                        input.time = Some(if v == "none" || v.is_empty() {
                            None
                        } else {
                            Some(v)
                        });
                    }
                    "--project" => {
                        let v = take_value(sub, &mut j, "--project")?;
                        input.project = Some(if v == "none" || v.is_empty() {
                            None
                        } else {
                            Some(v)
                        });
                    }
                    "--tag" => tags.push(take_value(sub, &mut j, "--tag")?),
                    "--clear-tags" => clear_tags = true,
                    "--completed" => {
                        let v = take_value(sub, &mut j, "--completed")?;
                        input.completed = Some(match v.as_str() {
                            "true" | "1" | "yes" => true,
                            "false" | "0" | "no" => false,
                            _ => return Err(format!("--completed 需要 true 或 false：{v}")),
                        });
                    }
                    other => return Err(format!("未知参数：{other}")),
                }
                j += 1;
            }
            if clear_tags {
                input.tags = Some(Vec::new());
            } else if !tags.is_empty() {
                input.tags = Some(tags);
            }
            let task = update_task(&db_path, &id, &input)?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&task).unwrap());
            } else {
                println!("已更新: {}", format_task_line(&task));
            }
            Ok(())
        }
        "done" | "undone" | "toggle" => {
            let id = sub
                .first()
                .ok_or_else(|| format!("用法：{cmd} <ID> [--date YYYY-MM-DD]"))?;
            let mut date = today_override;
            let mut j = 1;
            while j < sub.len() {
                match sub[j].as_str() {
                    "--date" => date = Some(take_value(sub, &mut j, "--date")?),
                    other => return Err(format!("未知参数：{other}")),
                }
                j += 1;
            }
            let state = match cmd {
                "done" => Some(true),
                "undone" => Some(false),
                _ => None,
            };
            let task = set_task_completed(&db_path, id, state, date.as_deref())?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&task).unwrap());
            } else {
                println!("{}", format_task_line(&task));
            }
            Ok(())
        }
        "rm" | "delete" => {
            let id = sub.first().ok_or_else(|| "用法：rm <ID>".to_string())?;
            let gen = delete_task(&db_path, id)?;
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(
                        &json!({ "deleted": true, "id": id, "localGeneration": gen })
                    )
                    .unwrap()
                );
            } else {
                println!("已删除任务: {id}");
            }
            Ok(())
        }
        "reorder" => {
            if sub.is_empty() {
                return Err("用法：reorder <ID1> <ID2> ...".into());
            }
            let gen = reorder_tasks(&db_path, sub)?;
            if as_json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(
                        &json!({ "reordered": sub.len(), "localGeneration": gen })
                    )
                    .unwrap()
                );
            } else {
                println!("已更新 {} 项任务顺序", sub.len());
            }
            Ok(())
        }
        "categories" | "cat" => {
            if sub.first().map(|s| s.as_str()) == Some("add") {
                let kind = sub
                    .get(1)
                    .ok_or_else(|| "用法：categories add <project|tag> <名称> [--color #rrggbb]".to_string())?;
                let name = sub
                    .get(2)
                    .ok_or_else(|| "用法：categories add <project|tag> <名称> [--color #rrggbb]".to_string())?;
                let mut color: Option<String> = None;
                let mut j = 3;
                while j < sub.len() {
                    match sub[j].as_str() {
                        "--color" => color = Some(take_value(sub, &mut j, "--color")?),
                        other => return Err(format!("未知参数：{other}")),
                    }
                    j += 1;
                }
                let cat = create_category(&db_path, kind, name, color.as_deref())?;
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&cat).unwrap());
                } else {
                    println!("已创建分类: {} ({}) id={}", cat.name, cat.color, cat.id);
                }
                return Ok(());
            }
            let cats = list_categories(&db_path)?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&cats).unwrap());
            } else {
                println!("项目 ({}):", cats.projects.len());
                for p in &cats.projects {
                    println!("  - {} ({}) id={}", p.name, p.color, p.id);
                }
                println!("标签 ({}):", cats.tags.len());
                for t in &cats.tags {
                    println!("  - {} ({}) id={}", t.name, t.color, t.id);
                }
            }
            Ok(())
        }
        "memo" => {
            if sub.first().map(|s| s.as_str()) == Some("set") {
                let text = sub[1..].join(" ");
                let res = set_memo(&db_path, &text)?;
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&res).unwrap());
                } else {
                    println!("已更新备忘录");
                }
            } else {
                let res = get_memo(&db_path)?;
                if as_json {
                    println!("{}", serde_json::to_string_pretty(&res).unwrap());
                } else {
                    println!("{}", res.text);
                }
            }
            Ok(())
        }
        "mcp" => match sub.first().map(|s| s.as_str()) {
            None => mcp::run_stdio_server(&db_path),
            Some("config") => {
                let mut client = "generic".to_string();
                let mut command = std::env::current_exe()
                    .ok()
                    .map(|p| p.display().to_string())
                    .unwrap_or_else(|| "floating-todo-cli".to_string());
                let mut j = 1;
                while j < sub.len() {
                    match sub[j].as_str() {
                        "--client" => client = take_value(sub, &mut j, "--client")?,
                        "--command" => command = take_value(sub, &mut j, "--command")?,
                        other => return Err(format!("未知参数：{other}")),
                    }
                    j += 1;
                }
                if client == "claude-code" {
                    println!("{}", install::claude_code_add_command(&command));
                } else {
                    println!("{}", install::mcp_config_json(&command));
                }
                Ok(())
            }
            Some("install") => {
                let client = sub
                    .get(1)
                    .ok_or_else(|| "用法：mcp install <claude-desktop|cursor> [--command <命令>]".to_string())?;
                let mut command = std::env::current_exe()
                    .ok()
                    .map(|p| p.display().to_string())
                    .unwrap_or_else(|| "floating-todo-cli".to_string());
                let mut j = 2;
                while j < sub.len() {
                    match sub[j].as_str() {
                        "--command" => command = take_value(sub, &mut j, "--command")?,
                        other => return Err(format!("未知参数：{other}")),
                    }
                    j += 1;
                }
                let path = install::install_mcp_for_client(client, &command)?;
                if as_json {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&json!({
                            "installed": true,
                            "client": client,
                            "configPath": path.display().to_string(),
                            "command": command
                        }))
                        .unwrap()
                    );
                } else {
                    println!("已写入 {client} MCP 配置：{}", path.display());
                }
                Ok(())
            }
            Some(other) => Err(format!("未知 mcp 子命令：{other}")),
        },
        other => Err(format!("未知子命令：{other}（运行 --help 查看用法）")),
    }
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("错误：{err}");
            ExitCode::FAILURE
        }
    }
}
