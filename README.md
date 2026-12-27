# 逆光 · Reverse Lens

把 [reverse-api-engineer](https://github.com/kalil0321/reverse-api-engineer)（RAE）CLI 封装成 DeepSeek Harness（DSH）原生工具，让 agent 在会话里完成「抓流量 → 逆向接口 → 生成客户端脚本 → 复跑校验」。

- 包名 `dsh-reverse-lens`；插件 id `reverse-lens`；当前版本 `0.4.0`
- 兼容 DSH `>=0.3.0-rc.4 <0.5.0-0`；纯 ESM，零运行时依赖
- `package.json` 的 `dsh.verifiedAgainst` 为 `0.3.0-rc.4`；用户另行确认 `0.3.0-rc.5` 与 `0.4.0-rc.1` 上的工具契约与 rc.4 字节一致
- 通过 `ctx.tools.register` 注册 9 个 `lens_*` 工具，只调用 RAE 的脚本接口（`--json` / `--json-stream`），不驱动交互 REPL

## 安装

DSH CLI（以 `web` profile 为例）：

```sh
dsh plugin --profile web add github:wdfdsyhb/dsh-reverse-lens
```

本地 checkout 用 `dsh plugin --profile web add ./dsh-reverse-lens`。装好后重新启动该 profile（`dsh --profile web`），新会话里出现 `lens_*` 工具。

Desktop：侧栏「插件」页 →「添加插件」→ 输入 `github:wdfdsyhb/dsh-reverse-lens`，或本地目录的绝对路径 →「安装」→ 完成后点「立即启用」（或回到插件页打开对应开关）。安装源和菜单文案以当前 Desktop 版本为准。

## 安装 RAE

插件本身不带 RAE，需要本机有可用的 `reverse-api-engineer` 可执行文件。唯一推荐的安装方式是固定到本项目验证过的 commit `8bbf63a4d7fa24bae0ed2ef6c4643ab63e93b98d`（RAE `0.19.0`，JSON schema 版本 `1`，带 `agent / batch / check / engineer / list / run / show` 七个命令）：

```sh
uv tool install "git+https://github.com/kalil0321/reverse-api-engineer.git@8bbf63a4d7fa24bae0ed2ef6c4643ab63e93b98d"
# 或
pip install "git+https://github.com/kalil0321/reverse-api-engineer.git@8bbf63a4d7fa24bae0ed2ef6c4643ab63e93b98d"
```

安装时不要加 `--no-deps`，否则 RAE 的 Python 依赖会缺失，运行时报错。不要按 PyPI 裸包名安装：PyPI 上的 `reverse-api-engineer==0.19.0` 只有 5 个命令，缺 `batch` 与 `check`；这样装出来的 RAE 会让 `lens_status` 返回 `compatible: false`（`missing_commands` 含 `batch`、`check`），`lens_batch` / `lens_check` 不可用。

上游 README 的 `npx skills add kalil0321/reverse-api-engineer` 只安装给编码 agent 用的操作说明，不提供 CLI；插件只解析并启动本机 RAE 可执行文件，不会通过 npx 调用。

可执行文件解析顺序：非默认的 `raeBin` → 环境变量 `RAE_BIN` → `PATH` → 常见 uv / pipx / venv 目录（`UV_TOOL_BIN_DIR`、`UV_TOOL_DIR`、`PIPX_BIN_DIR`、`RAE_VENV`、`~/.local/bin`、`~/.local/share/uv/tools`、`%APPDATA%/uv/tools`、`%LOCALAPPDATA%/uv/tools`、pipx venvs、`~/.reverse-api/venv`）→ 回退裸命令名 `reverse-api-engineer`。`lens_status` 会返回实际路径、`binary_source`（`config` / `env` / `path` / `auto` / `fallback`）；探针无法启动时附带尝试过的 `searched_dirs`。

Windows 上 `raeBin` 要指向真实可执行文件（`reverse-api-engineer.exe`）。指向 `.cmd` / `.bat` 包装脚本会被拒绝（`error_kind: misuse`，错误码 `RAE_WRAPPER_UNSUPPORTED`）；可改为 `raeBin: "C:/path/to/python.exe"` 加 `raeArgs: ["-m", "reverse_api.cli"]`。

## 插件配置

写入 profile 的 `cordis.patch.yml`（`config` 节点）：

| 键 | 默认值 | 说明 |
|---|---|---|
| `raeBin` | `"reverse-api-engineer"` | 可执行文件名或路径，支持 `~`。保持默认占位符时走自动发现；填其他值则直接当作路径/命令使用。 |
| `raeArgs` | `[]` | 追加在每次 RAE 调用前的参数数组；也可写成按空白拆分的字符串。 |
| `cwd` | `""` | RAE 子进程工作目录；工具入参 `cwd` 优先，未设时用 DSH 宿主进程目录。 |
| `defaultTimeoutMs` | `1800000` | `lens_agent` / `lens_engineer` / `lens_run` / `lens_check` / `lens_batch` 的默认超时；上限 `7140000` ms（`7140` 秒）。 |
| `maxOutputChars` | `20000` | `stdout_tail` / `stderr_tail` 及 `lens_run` 的 `stdout` / `stderr` 保留字符数；下限 `1000`。 |
| `maxResultChars` | `60000` | 实际返回对象按紧凑 `JSON.stringify(value)` 序列化后的长度上限；下限 `1000`。 |
| `graceMs` | `3000` | 普通命令收到优雅终止信号后的宽限等待，到期后进入强制终止；非负数，上限 `10000`。 |
| `batchGraceMs` | `20000` | `lens_batch` 的优雅终止宽限等待；上游 STOP_GRACE 为 15 秒，默认多留 5 秒余量；非负数，上限 `22000`。 |
| `forceWaitMs` | `12000` | 强制终止阶段等待子进程与后代退出、等待终止操作完成的时间上限；正数，上限 `15000`。需大于 Windows 进程快照的 10 秒硬上限。 |

数值字段在插件配置里非法或非正时按代码回退默认值，`maxOutputChars` / `maxResultChars` 低于 `1000` 按 `1000` 处理，`defaultTimeoutMs` 与三个关闭等待值超过各自上限时截到上限。工具入参不做静默裁剪，越界直接返回 `error_kind: misuse`。`lens_status` / `lens_list` / `lens_show` / `lens_config` 使用固定的短超时（探针 12 秒、list/show 20 秒、整体 60 秒），不受 `defaultTimeoutMs` 影响；关闭等待有硬上限，最坏情况下状态探针在 45 秒内收尾（list 探针 20 秒 + grace 10 秒 + forceWait 15 秒 = 45 秒）。

超时预算：工具声明的外层超时为 2 小时（7200000 ms）；内部截止最多 7140000 ms（`timeoutS` 上限 7140 秒），留 60 秒余量。超时后最坏关闭等待为 `batchGraceMs` 上限 22 秒 + `forceWaitMs` 上限 15 秒 = 37 秒，距外层 2 小时超时仍至少剩 23 秒。Windows 快照查询硬上限 10 秒，实测冷启动 `Get-CimInstance` 在这台机器上会到约 6 秒，所以默认 `forceWaitMs` 是 12 秒，不能用 5 秒；调低它会让扫描中的清理被等待上限提前截断，并在诊断里出现 `close_timed_out: true`。

工具级预算与超时参数：

| 参数 | 适用工具 | 规则 |
|---|---|---|
| `timeoutS` | `lens_agent` `lens_engineer` `lens_run` `lens_check` `lens_batch` | 秒，范围 `1..7140`，默认取 `defaultTimeoutMs`。非有限数值或越界报 `misuse`，不截断。工具声明超时为 2 小时，内部截止最多 7140 秒，留 60 秒余量。 |
| `maxCost` | `lens_agent` `lens_engineer` `lens_batch` | 单次运行预算（USD），必须为有限数且 `> 0`；`0`、负数、非数报 `misuse`。 |
| `maxTotalCost` | `lens_batch` | 整批总预算（USD），必须为有限数且 `> 0`。 |
| `parallel` | `lens_batch` | 并发数，整数 `1..16`。 |
| `limit` | `lens_list` | 返回条数，整数 `>= 0`；省略时默认 `20` 并带 `limit_defaulted: true`，`0` 表示不限制。 |

其余工具入参默认值：`lens_agent` / `lens_batch` 的 `headless` 默认 `true`（`lens_batch` 传 `false` 映射为 `--headed`）；`lens_agent` / `lens_engineer` / `lens_run` 的 `stream` 默认 `true`，传 `false` 时改用 `--json`，`lens_agent` / `lens_engineer` 在 `dryRun: true` 时也改用 `--json`；`lens_run` 的 `autoInstall` 默认 `false`；`sandbox` 在 Windows 上游不支持，参数原样透传，由 RAE 报错；`isolated` 上游是单向开关，参数只能打开，不能通过参数关闭。

## lens_config 与只读策略键

`lens_config` 直接读写 RAE 配置文件：默认 `~/.reverse-api/config.json`，设了 `RAE_HOME` 时为 `$RAE_HOME/config.json`。

- `action: "get"`（默认）返回 `config_path`、`home`、`exists`、`config`、`policy_keys_readonly`；文件含重复键（任意层级的嵌套对象都检查）、非法 UTF-8 字节序列或解析失败时带 `error`，重复键另带 `duplicate_keys`。
- `action: "set"` 需要非空 `patch` 对象，只接受白名单键，写入前按上游类型规则校验（字符串、布尔、可空字符串、数组、可空数组、可空数字、可空整数）。未知键、类型不符、空 `patch` 一律返回 `error_kind: misuse`；文件不可读、含重复键或非法 UTF-8 时返回 `error_kind: config_invalid`，不覆盖原文件。
- 隔离策略键 `isolated`、`sandbox`、`allowed_origins`、`isolated_model` 只读：出现在 `patch` 里直接报 `misuse`。要改只能手动编辑 `config.json` 或使用 RAE CLI 参数（例如 `--isolated`）。
- 白名单（36 个）：`sdk`、`agent_provider`、`chrome_browser_url`、`manual_browser`、`agent_browser_notes`、`agent_browser_npx_package`、`claude_code_model`、`claude_setting_sources`、`claude_effort`、`codex_model`、`codex_effort`、`codex_home`、`copilot_model`、`copilot_silence_limit`、`cursor_model`、`cursor_web_search`、`cursor_setting_sources`、`opencode_model`、`opencode_provider`、`opencode_auto_start`、`opencode_base_url`、`opencode_npx_package`、`opencode_silence_limit`、`hermes_model`、`hermes_provider`、`hermes_max_turns`、`agy_model`、`antigravity_model`、`antigravity_thinking_level`、`ollama_auto_start`、`ollama_base_url`、`output_dir`、`output_language`、`real_time_sync`、`generate_cli`、`generate_mcp`。

## 工具

| 工具 | RAE 命令 | 主要入参 | 返回要点 |
|---|---|---|---|
| `lens_status` | `--version` `--json-schema-version` `--help` | `includeRuns?` `cwd?` | `installed`、`binary`、`binary_source`、`version`、`version_matches_expected`、`schema_version`、`commands`、`missing_commands`、`compatible`、`expected_version`、`config_path`、`config_summary`、`config_warnings`；`includeRuns` 时附 `run_count` |
| `lens_agent` | `agent --json-stream` / `--json` | `prompt`（必填）、`url`、`model`、`outputDir`、`cwd`、`headless`、`dryRun`、`maxCost`、`effort`、`sandbox`、`isolated`、`stream`、`timeoutS` | 上游 agent JSON + `command`、`exit_code`、`progress`、`stream_parse_errors`、`stderr_tail`；`dryRun` 返回 `would_run` 与 `checks` |
| `lens_engineer` | `engineer --json-stream` / `--json` | `runId`（必填）、`prompt`、`fresh`、`model`、`outputDir`、`cwd`、`dryRun`、`maxCost`、`effort`、`sandbox`、`isolated`、`stream`、`timeoutS` | 上游 engineer JSON + 同上附加字段；run 没有 HAR 时返回 `error_kind: misuse` |
| `lens_run` | `run --json-stream` / `--json` | `identifier`（必填）、`file`、`args[]`（`--` 后透传）、`listScripts`、`autoInstall`、`stream`、`cwd`、`timeoutS` | `status`、`run_id`、`script_path`、`returncode`、`stdout`、`stderr`、`scripts`、`progress` |
| `lens_check` | `check --json` | `identifier`（必填）、`file`、`args[]`、`accept`、`cwd`、`timeoutS` | `status`（`ok` / `changed` / `blocked` / `unreachable` / `failed`）、`compared_with`、`added`、`removed`、`new_items`、`findings` |
| `lens_list` | `list --json` | `search`、`mode`（`auto` / `manual` / `agent` / `engineer`）、`model`、`limit`、`full`、`cwd` | `runs[]`、`count`、`limit_applied`、`limit_defaulted` |
| `lens_show` | `show --json` | `runId?`（精确 id，省略取最新）、`cwd` | 运行详情 + `har_dir`、`har_entries`、`messages_path`、`script_dir_exists` 等 |
| `lens_batch` | `batch -`（`sites` 走 stdin）或 `batch <file>` | `sites[]` 或 `file`（二选一）、`prompt`、`parallel`、`maxCost`、`maxTotalCost`、`resume`、`model`、`outputDir`、`headless`、`effort`、`sandbox`、`full`、`cwd`、`timeoutS` | `status`、`count`、`results[]`、`summary{total,ok,failed,not_run,skipped,outcomes,total_cost_usd}`、`exit_code` |
| `lens_config` | 直读/直写 `config.json` | `action: get\|set`、`patch` | `config_path`、`config`、`written`、`policy_keys_readonly` |

`lens_batch` 的 `sites` 每项是 URL 字符串或 `{url, prompt?, id?}`；每个站点必须能拿到 prompt（顶层 `prompt` 或站点自己的 `prompt`），顶层 `prompt` 支持 `{url}` 占位。`sites` 与 `file` 同时给或都不给、`sites` 为空、URL 含空白/控制字符、prompt 含 NUL 都会以 `misuse` 拒绝。

### 返回契约

业务和上游失败不抛异常，统一返回对象：`{ status: "error", command, error_kind, error, ... }`。`error_kind` 常见值：`misuse`（参数或用法错误）、`timeout`、`aborted`、`binary_not_found`、`permission_denied`、`spawn_failed`、`stream_incomplete`、`config_invalid`、`batch_failed`、`batch_incomplete`，以及上游透传的 `error_kind`。失败时会尽量保留现场：`progress`、`partial_result`、`stdout_tail`、`stderr_tail`、`termination`、`timeout_ms`、`error_code`；`lens_batch` 超时或取消保留已完成的 `results` 与 `summary`。成功结果平铺上游 JSON（上游 `status` 通常为 `ok`）并加 `command`、`exit_code`；流式命令还带 `progress`（`event_count`、`counts`、最近最多 8 条 `recent_events`，长文本裁到约 400 字符）与 `stream_parse_errors`（最多 5 条）。`lens_run` 的 `stdout` / `stderr` 超过 `maxOutputChars` 时截尾并加 `stdout_truncated` / `stderr_truncated` 与 `stdout_chars` / `stderr_chars`。

最终结果还会经过 `maxResultChars` 上限检查：对象是实际返回给调用方的 `value`，按紧凑 `JSON.stringify(value)`（无缩进）的长度计算；`renderJson` 也直接输出这份紧凑文本。超出时返回截断信封 `{ status, command, result_truncated: true, original_chars, max_result_chars, result_tail, exit_code?, error_kind?, error? }`：`original_chars` 是原对象紧凑序列化的字符数；`result_tail` 保留原序列化文本的尾部（带省略字符数提示，空间不足时为空串）。信封自身也压进同一 `maxResultChars` 预算，`result_tail` 与 `error` 按剩余空间缩短，空间极小时退化为只含 `result_truncated` / `original_chars` 的最小对象。原始 RAE 进程的 stdout/stderr 收集上限为每流 400 万字符，超出时保留前 1/4 与后 3/4，尽量在换行边界拼接，末尾的最终结果不会先被丢掉。

`lens_batch` 默认返回紧凑结果（每站保留 `index`、`url`、`outcome`、`reason`、`status`、`error`、`run_id`、`script_path`、`har_path`、`cost_usd`、`duration_s`、`model`、`warning_count`、`report_summary`、`usage` 等摘要）；`full: true` 返回完整上游结果对象。整批被上游拒绝（例如隔离策略）时扁平化为顶层 `{ status: "error", error_kind, error }`。

## 测试

```sh
npm test                  # 离线 hermetic 测试：test/fake-rae.mjs 模拟 RAE，不需要网络、Python 或真实 RAE
npm run test:integration  # 可选：针对本机真实 RAE 的集成测试；用 RAE_TEST_BIN 指定可执行文件
npm run check             # node --check index.js && node --check lib/rae.js && node --check lib/terminator.js
```

`npm run test:integration` 运行 `test/integration.mjs`，需要本机已安装并可用 RAE；可执行文件路径可用环境变量 `RAE_TEST_BIN` 覆盖。找不到可用 RAE 且未显式指定 `RAE_TEST_BIN` 时打印 `SKIP` 并以退出码 0 结束；显式指定的路径不存在则报错退出。Windows PowerShell 示例：`$env:RAE_TEST_BIN = "C:\path\to\reverse-api-engineer.exe"; npm run test:integration`。

## 安全相关事实

- `lens_config` 拒绝写入策略键与未知键，类型校验在读-改-写之前完成。
- 配置读取按严格 UTF-8 解码，拒绝非法 UTF-8 字节序列；在任意层级（顶层与嵌套对象）扫描重复键，命中即拒绝信任和覆盖（读取返回 `error` / `duplicate_keys`，写入报 `error_kind: config_invalid`）。配置写入先取进程内串行队列和同目录锁文件（`.lock`，等待超时 5 秒，超过 10 秒视为陈旧锁），在锁内重新读取磁盘文件再合并，只改 `patch` 里的键；临时文件写在目标同目录、`fsync` 后 `rename` 覆盖目标，保留已有文件权限与 UTF-8 BOM；符号链接会解析到真实目标写入，不替换链接本身；遇到不可读的配置直接拒绝写入。
- 超时或取消时先发优雅终止信号：POSIX 发给进程组（`SIGINT`），Windows 用 `taskkill /PID <pid> /T`。Windows 在终止开始时对后代 PID 做快照；优雅 `taskkill` 返回非零时立即升级，不等满宽限期。宽限期（`graceMs`，`lens_batch` 用 `batchGraceMs`）结束后进入强制阶段：POSIX 对进程组 `SIGKILL`；Windows 对仍存活的根进程树**立即**执行绝对路径 `taskkill /PID <pid> /T /F`，与仍在进行的快照查询并发，不排在 `Get-CimInstance`（繁忙主机上可达数秒）后面等；随后强制结束快照中仍存活的后代，包括根进程提前退出后脱离的后代。返回前会等根进程强杀、快照查询和后代清扫全部完成，因此取消或超时后根进程很快停止运行，但工具 Promise 仍要等后代清扫结束才拒绝。强制阶段等待终止操作完成受 `forceWaitMs` 上限约束；插件卸载或热重载时终止仍在运行的子进程。
- 子进程继承当前环境变量，但会剔除所有 `DSH_*` 变量（不分大小写）；模型凭据等其他变量保留。启动子进程不使用 shell（`shell: false`），参数以数组传递。
- `lens_status` 的 `config_summary` 只挑出 `sdk`、`agent_provider`、`output_language`、`output_dir`、`generate_cli`、`generate_mcp`、`isolated`、`sandbox` 八个字段，不回传整份配置。

## 许可

MIT。上游 [reverse-api-engineer](https://github.com/kalil0321/reverse-api-engineer) 同为 MIT；本项目仅做 DSH 工具封装，不修改其源码。
