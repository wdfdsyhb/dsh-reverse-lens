# 逆光 · Reverse Lens

**把 [kalil0321/reverse-api-engineer](https://github.com/kalil0321/reverse-api-engineer)（RAE）变成 DeepSeek Harness（DSH）里的原生工具。**

逆着黑盒往回照：给一个网页或一组 API，让 agent 走完「分析流量 → 逆向接口 → 生成可调用的客户端脚本 → 复跑校验」的整条链路。纯 ESM、零运行时依赖，通过 `ctx.tools.register` 注册 9 个 `lens_*` 工具，所有调用都走 RAE 的脚本接口（`--json` / `--json-stream` / `--no-interactive`），不碰交互 REPL。

- 包名：`dsh-reverse-lens`
- 插件名：`reverse-lens`
- 兼容：DeepSeek Harness `>=0.3.0-rc.4 <0.4.0-0`
- 许可：MIT

## 前置条件

需要本机有可用的 `reverse-api-engineer` CLI（建议 `0.19.0`，包含 `agent / batch / check / engineer / list / run / show` 七个命令）。

> PyPI 上的 `reverse-api-engineer==0.19.0` 是旧版，只有五个命令、缺 `batch` 与 `check`；完整版请从 GitHub 主分支源码安装：
>
> ```sh
> git clone --depth 1 https://github.com/kalil0321/reverse-api-engineer.git rae-src
> uv venv rae-venv
> uv pip install --python rae-venv/bin/python --no-deps ./rae-src
> ```
>
> Windows 下 `rae-venv/bin/python` 换成 `rae-venv\Scripts\python.exe`。装好后用 `reverse-api-engineer --help` 确认列出七个命令。

插件默认从 `PATH` 查找 `reverse-api-engineer`；也可以改 `raeBin` 配置或用环境变量 `RAE_BIN` 指定可执行文件路径。

## 安装

在 DSH 的插件市场里搜 `dsh-reverse-lens`，或直接：

```sh
dsh plugin add github:wdfdsyhb/dsh-reverse-lens
```

装完重启 DSH，当前会话里会出现九个 `lens_*` 工具。

## 工具

| 工具 | 对应 RAE 命令 | 关键入参 | 返回要点 |
|---|---|---|---|
| `lens_status` | `--version` `--json-schema-version` `--help` | `includeRuns?` | `installed/version/schema_version/commands/missing_commands/compatible/config_summary/run_count` |
| `lens_agent` | `agent --json` | `prompt`（必填）、`url`、`model`、`outputDir`、`headless`（默认 true）、`dryRun`、`maxCost`、`effort`、`sandbox`、`isolated`、`timeoutS` | agent JSON 原样字段 + `exit_code`、`stderr_tail`；`dryRun` 给 `would_run` + `checks` |
| `lens_engineer` | `engineer --json` | `runId`（必填）、`prompt`、`fresh`、`model`、`outputDir`、`dryRun`、`maxCost`、`effort`、`sandbox`、`isolated`、`timeoutS` | engineer JSON + `exit_code`；run 无 HAR 时原样带回 `error_kind: misuse` |
| `lens_run` | `run --json` | `identifier`（必填）、`file`、`args[]`（`--` 后透传）、`listScripts`、`autoInstall`（默认 false）、`timeoutS` | `status/run_id/script_path/returncode/stdout/stderr/scripts`；stdout/stderr 超 `maxOutputChars` 截尾并标 `truncated` |
| `lens_check` | `check --json` | `identifier`（必填）、`file`、`args[]`、`accept`、`timeoutS` | `status: ok\|changed\|blocked\|unreachable\|failed`、`compared_with/count/added/removed/new_items/findings` |
| `lens_list` | `list --json` | `search`、`mode`、`model`、`limit`、`full` | `{runs:[...], count}` |
| `lens_show` | `show --json` | `runId?`（省略取最新） | 详情字段 + `har_dir/har_entries/messages_path/...` |
| `lens_batch` | `batch -`（`sites` 走 stdin）或 `file` 路径 | `sites[]` 或 `file`、`prompt`（`{url}` 占位）、`parallel` 1..16、`maxCost`、`maxTotalCost`、`resume`、`model`、`outputDir`、`headless`、`effort`、`sandbox`、`timeoutS` | `{results:[...], count, summary:{total,ok,failed,not_run,skipped,outcomes,total_cost_usd}, exit_code}` |
| `lens_config` | 直读/直写 `~/.reverse-api/config.json`（受 `RAE_HOME` 覆盖） | `action: get\|set`、`patch`（仅允许已知键） | `config_path/config/written`；未知键直接抛错，不覆盖损坏文件 |

超时：工具定义 `timeoutMs` 上限 2 小时（`lens_agent/engineer/run/check/batch`），每次调用可用 `timeoutS` 收紧，默认取插件配置 `defaultTimeoutMs`（1800000）。`exec.signal` 会终止子进程。`sandbox: true` 在 Windows 上游不支持，原样透传由 RAE 报错。

## 插件配置

`cordis.patch.yml` 默认值：

```yaml
raeBin: "reverse-api-engineer"   # 可执行文件路径或 PATH 中的命令名
defaultTimeoutMs: 1800000         # 1..7200000
maxOutputChars: 20000             # 单次输出保留的尾部字符数
```

解析顺序：插件配置 `raeBin` → 环境变量 `RAE_BIN` → `PATH` 中的 `reverse-api-engineer`。

## 开发与验证

```sh
node --check index.js
node --check lib/rae.js
RAE_TEST_BIN=/path/to/reverse-api-engineer node test/run-tests.mjs
```

12 条集成测试用桩 Cordis `ctx` 加载 `index.js`，真调 RAE CLI，覆盖：注册 9 个工具、`lens_agent --dry-run`、`lens_status`、`lens_list`、`lens_show/lens_run/lens_check/lens_engineer` 缺参结构化报错、`lens_config` 读写白名单、`lens_batch` 入参校验、NDJSON 与单 JSON 解析、可执行文件解析。

## 注意事项

- `lens_agent` 默认带 `--headless`；`lens_batch` 上游默认也是 headless。
- 上游默认 `agent_provider` 是 `chrome-mcp`，不产出 HAR；需要 HAR 时在 RAE 配置里换 provider。
- RAE 只返回 HAR 路径，不回传 cookie/token 正文。
- 批量任务可配 `parallel` 与总预算 `maxTotalCost`，避免费用失控。
- 上游 `isolated` 是单向开关，开了不能通过参数关掉。

## 许可

MIT。上游 [reverse-api-engineer](https://github.com/kalil0321/reverse-api-engineer) 也是 MIT，本项目只做 DSH 工具封装，不修改其源码。
