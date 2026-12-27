# 逆光 · Reverse Lens

**把 [kalil0321/reverse-api-engineer](https://github.com/kalil0321/reverse-api-engineer)（RAE）变成 DeepSeek Harness（DSH）里的原生工具。**

逆着黑盒往回照：给一个网页或一组 API，让 agent 走完「分析流量 → 逆向接口 → 生成可调用的客户端脚本 → 复跑校验」的整条链路。纯 ESM、零运行时依赖，通过 `ctx.tools.register` 注册 9 个 `lens_*` 工具，所有调用都走 RAE 的脚本接口（`--json` / `--json-stream` / `--no-interactive`），不碰交互 REPL。

- 包名：`dsh-reverse-lens`
- 插件名：`reverse-lens`
- 版本：`0.3.1`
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

插件按 `raeBin` 配置 → 环境变量 `RAE_BIN` → `PATH` → 常见 uv / pipx / venv 目录的顺序自动解析可执行文件。默认值 `reverse-api-engineer` 只是占位符，不会挡住 `RAE_BIN` 或自动发现；`lens_status` 会报告实际路径、`binary_source`（`config` / `env` / `path` / `auto` / `fallback`）以及版本是否符合预期。

## 安装

在 DSH 的插件市场里搜 `dsh-reverse-lens`，或直接：

```sh
dsh plugin add github:wdfdsyhb/dsh-reverse-lens
```

装完重启 DSH，当前会话里会出现九个 `lens_*` 工具。

## 工具

| 工具 | 对应 RAE 命令 | 关键入参 | 返回要点 |
|---|---|---|---|
| `lens_status` | `--version` `--json-schema-version` `--help` | `includeRuns?` | `installed/binary/binary_source/version/version_matches_expected/schema_version/commands/missing_commands/compatible/config_summary/config_warnings/run_count`；未安装时带 `searched_dirs` |
| `lens_agent` | `agent --json-stream`（`dryRun` 或 `stream: false` 时 `--json`） | `prompt`（必填）、`url`、`model`、`outputDir`、`headless`（默认 true）、`dryRun`、`maxCost`、`effort`、`sandbox`、`isolated`、`stream`（默认 true）、`timeoutS` | agent JSON 原样字段 + `exit_code`、`progress`、`stream_parse_errors`、`stderr_tail`；`dryRun` 给 `would_run` + `checks` |
| `lens_engineer` | `engineer --json-stream`（`dryRun` 或 `stream: false` 时 `--json`） | `runId`（必填）、`prompt`、`fresh`、`model`、`outputDir`、`dryRun`、`maxCost`、`effort`、`sandbox`、`isolated`、`stream`（默认 true）、`timeoutS` | engineer JSON + `exit_code`、`progress`、`stream_parse_errors`；run 无 HAR 时原样带回 `error_kind: misuse` |
| `lens_run` | `run --json-stream`（`stream: false` 时 `--json`） | `identifier`（必填）、`file`、`args[]`（`--` 后透传）、`listScripts`、`autoInstall`（默认 false）、`stream`（默认 true）、`timeoutS` | `status/run_id/script_path/returncode/stdout/stderr/scripts`、`progress`；stdout/stderr 超 `maxOutputChars` 截尾并标 `truncated` |
| `lens_check` | `check --json` | `identifier`（必填）、`file`、`args[]`、`accept`、`timeoutS` | `status: ok\|changed\|blocked\|unreachable\|failed`、`compared_with/count/added/removed/new_items/findings` |
| `lens_list` | `list --json` | `search`、`mode`、`model`、`limit`、`full` | `{runs:[...], count}`；失败时返回结构化错误对象 |
| `lens_show` | `show --json` | `runId?`（省略取最新） | 详情字段 + `har_dir/har_entries/messages_path/...`；失败时返回结构化错误对象 |
| `lens_batch` | `batch -`（`sites` 走 stdin）或 `file` 路径 | `sites[]` 或 `file`、`prompt`（`{url}` 占位）、`parallel` 1..16、`maxCost`、`maxTotalCost`、`resume`、`model`、`outputDir`、`headless`、`effort`、`sandbox`、`timeoutS` | `{results:[...], count, summary:{total,ok,failed,not_run,skipped,outcomes,total_cost_usd}, exit_code}`；超时/取消时保留已完成的 `results` 与 `summary` |
| `lens_config` | 直读/直写 `~/.reverse-api/config.json`（受 `RAE_HOME` 覆盖） | `action: get\|set`、`patch`（仅允许已知键，值按上游类型校验） | `config_path/config/written`；未知键或类型不符直接抛错，不覆盖损坏文件 |

超时：工具定义 `timeoutMs` 上限 2 小时（`lens_agent/engineer/run/check/batch`），每次调用可用 `timeoutS` 收紧，默认取插件配置 `defaultTimeoutMs`（1800000）。`exec.signal` 会终止子进程；Windows 下用 `taskkill /T /F` 结束整棵进程树。失败时不再向外抛异常，而是返回结构化对象：`error_kind` 为 `timeout` / `aborted` / `binary_not_found` / `permission_denied` / `spawn_failed`，已收到的流式进度放进 `progress`，批处理保留已完成的 `results`。`sandbox: true` 在 Windows 上游不支持，原样透传由 RAE 报错。

流式进度：`lens_agent` / `lens_engineer` / `lens_run` 默认加 `--json-stream`，解析 RAE 的 NDJSON 事件（`header`、`run_started`、`progress`、`tool_start`、`tool_end`、`thinking` 等），最终结果照常平铺返回，另附 `progress`：`event_count`、`counts`（按事件类型计数）、`recent_events`（最近至多 8 条，长文本截到约 400 字符）。无法解析的行记入 `stream_parse_errors`；进程退出但没写出最终 `result` 时返回 `status: error`、`error_kind: stream_incomplete` 并保留 `progress` 与 `stdout_tail`。`dryRun` 时 RAE 只输出单个普通 JSON 对象，因此自动改用 `--json`，`finalizeStream` 也兼容这种形状。

长输出保护：`runProcess` 内置 4M 字符上限，超过时保留前 1/4 与后 3/4，并尽量在换行边界拼接，避免截断后的 NDJSON 出现半行；长流式任务末尾的最终 `result` 因此不会丢。子进程 stdout/stderr 按流式 UTF-8 解码，跨 chunk 的多字节字符不会被切坏。工具层再用插件配置的 `maxOutputChars` 裁剪返回给模型的 stdout/stderr 尾部，并在结果里标记 `stdout_truncated` / `*_truncated`。

配置校验：`lens_config action="set"` 在写入前按上游 RAE 的 JSON 类型规则检查每个 patch 值（字符串、布尔、可空字符串、数组、可空数字、可空整数），类型不符直接报错，不会写进一个会被上游静默忽略的值。`lens_status` 读取已有配置时会列出 `config_warnings`（键名与期望类型），方便排查手改坏的 `config.json`。

## 插件配置

`cordis.patch.yml` 默认值：

```yaml
raeBin: "reverse-api-engineer"   # 占位符：自动发现；填绝对路径可强制指定
defaultTimeoutMs: 1800000         # 单次超时默认值，上限 7200000
maxOutputChars: 20000             # 返回给模型前，stdout/stderr 尾部保留上限
```

解析顺序：显式配置 `raeBin`（非默认占位符） → 环境变量 `RAE_BIN` → `PATH` → 自动发现常见安装目录（`UV_TOOL_BIN_DIR`、`PIPX_BIN_DIR`、`RAE_VENV`、`UV_TOOL_DIR`、`~/.local/bin`、`~/.local/share/uv/tools`、`%APPDATA%/uv/tools`、`%LOCALAPPDATA%/uv/tools`、pipx venvs、`~/.reverse-api/venv`）→ 回退到裸命令名 `reverse-api-engineer`。

本机 web profile 已在 `D:/apps/appdata/dsh/profiles/web/cordis.patch.yml` 里用绝对路径固定 `raeBin`，避免 `PATH` 没配时找不到：

```yaml
- id: reverse-lens
  name: dsh-reverse-lens
  config:
    raeBin: "D:/Users/ASUS/Documents/deepseek-harness/external-tools/rae-venv/Scripts/reverse-api-engineer.exe"
```

## 开发与验证

```sh
node --check index.js
node --check lib/rae.js
RAE_TEST_BIN=/path/to/reverse-api-engineer node test/run-tests.mjs
```

25 条测试：用桩 Cordis `ctx` 加载 `index.js`，覆盖注册 9 个工具、`lens_agent --dry-run`、`lens_status`、`lens_list`、`lens_show/lens_run/lens_check/lens_engineer` 缺参结构化报错、`lens_config` 白名单读写与类型校验、`lens_status` 配置警告、`lens_batch` 入参校验；另有 NDJSON / 单 JSON / 流式解析、可执行文件解析优先级与自动发现、`runProcess` stdin / 输出截断保留头尾 / 多字节 UTF-8 / 超时杀进程 / 取消、`runRae` 缺失二进制提示、`finalizeSingle` / `finalizeStream` / `errorPayload`、工具层结构化 `binary_not_found`。

## 注意事项

- `lens_agent` 默认带 `--headless`；`lens_batch` 上游默认也是 headless。
- 上游默认 `agent_provider` 是 `chrome-mcp`，不产出 HAR；需要 HAR 时在 RAE 配置里换 provider。
- RAE 只返回 HAR 路径，不回传 cookie/token 正文。
- 批量任务可配 `parallel` 与总预算 `maxTotalCost`，避免费用失控。
- 上游 `isolated` 是单向开关，开了不能通过参数关掉。
- 想只看最终结果、不要流式进度时，给 `lens_agent` / `lens_engineer` / `lens_run` 传 `stream: false`。
- 插件配置里的 `maxOutputChars` 管返回裁剪；`runProcess` 的 4M 字符保护管进程输出收集，两者独立。

## 许可

MIT。上游 [reverse-api-engineer](https://github.com/kalil0321/reverse-api-engineer) 也是 MIT，本项目只做 DSH 工具封装，不修改其源码。
