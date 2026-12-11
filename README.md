# LLM Deck

Linux 和 Windows 的本地推理控制台。可以启动并托管 llama-swap，也可以用 `--monitor` 只监控已有服务。界面直接使用 OpenTUI Core，数据采集与请求存储不依赖渲染器。

## 开发预览（无需 LLM）

```sh
cd llm-deck
bun run mock
```

首次从源码安装时先运行 `bun install --frozen-lockfile`。已在 Bun 1.4.5 下构建。在支持 UTF-8、Braille 字符与全屏模式的终端里运行，推荐至少 110 列 × 35 行。

`--mock` 不启动推理服务，也不加载模型，可在 macOS 开发机上运行。模拟器以 RTX 4090、62 GiB RAM 和 Qwen4-35B-A3B 为主，预置请求和 24 小时曲线，每 14 秒生成一条新请求。模拟数据使用内存库；只有主动导出 CSV 才会写文件。

## Linux：启动或附着

```sh
bun install --frozen-lockfile
cp examples/linux/config.toml config.toml
# 将 llama_swap.binary、llama_swap.config 指向本机程序和已有的 YAML。
bun run start
```

| 命令 | 行为 |
| --- | --- |
| `bun run src/cli.ts` | 托管 llama-swap，等待 `/v1/models` 就绪，全屏监控 |
| `bun run src/cli.ts --plain` | 相同的托管和持久化，以文本日志替代 TUI |
| `bun run src/cli.ts --attach --listen 127.0.0.1:8080` | 不启停已有服务；API 不可达时仍监控硬件并退避重试 |
| `bun run monitor` | 只附着监控；等同于 `bun run src/cli.ts --monitor` |
| `bun run src/cli.ts --config ./deck.toml --tunnel` | 读取指定配置，服务就绪后再托管 cloudflared |
| `bun run src/cli.ts --help` / `--version` | 帮助 / 版本 |

`--listen` 优先于 `llama_swap.listen`，默认 `127.0.0.1:8080`。旧版 `[server]` 配置继续生效。相对文件路径按 TOML 所在目录解析；未指定 `--config` 时读当前目录的 `config.toml`，没有则用默认值。托管模式传 `-config`、`-listen`，配置 `config_dir` 时加 `-config-dir`。若需从多个目录挑选或重命名片段，可改用 `[llama_swap.fragments]`：键为目标 YAML 文件名，值为源文件路径。每次启动会复制到日志目录下独立的 `run-*/config.d/`；缺少文件会在启动服务前报错。

`llama_swap.cwd` 指定服务工作目录。`[llama_swap.env]` 和 `[workers.env]` 只向 llama-swap 及其启动的 worker 传环境变量，同名时后者优先。`[workers].urls` 可显式指定监控地址。隧道默认关闭，只有托管模式下的 `--tunnel` 或 `tunnel.enabled = true` 才会启动。`tunnel.args` 中的参数按原样传递；其中的 token 文件建议使用绝对路径。

在 Linux 上，启动器为托管服务分别创建进程组。`q`、Ctrl-C、SIGINT、SIGTERM 或 SIGHUP 会触发最后一次串行轮询并写库，随后通知整个进程组退出。退出时还会检查 `/proc`，将托管会话内的其他进程组、子进程另起的 worker 组一并清理；超时再强制结束。附着模式只关闭采集器。

## Windows：启动或附着

```powershell
bun install --frozen-lockfile
Copy-Item examples/windows/config.toml config.toml
# 编辑 config.toml，填写本机的 .exe 和 YAML 路径
.\llm-deck.cmd
# 只监控已有服务（不会启动第二个服务或隧道）：
.\llm-mon.cmd
```

入口只切换当前工作目录，无需修改系统 PATH（Bun 需已可运行）。请填写原生 `.exe`，包括 npm shim 背后的 cloudflared 可执行文件。具名隧道用 `--token-file` 指向仓库外的本机文件。托管服务及后代受 Windows Job Object 管理：正常退出先做最后一次状态采集，再终止 Job 并等待活动进程数归零；启动器异常结束时，系统关闭 Job 句柄并回收进程。全屏模式在控制台临时使用 UTF-8，退出后恢复原代码页。

Windows 启动日志里的 PID 属于 Job 中的启动器；实际监听端口的是它在加入 Job 后创建的 `llama-swap.exe` 子进程。

## 面板与快捷键

| 页面 | 操作 |
| --- | --- |
| `F1` 状态大屏 | `←` / `→` / `r` 切换 15s、1m、5m、15m、1h、6h、24h；`PgUp/PgDn` 在小屏滚动图区；`j/k` 或 `↑/↓` 选择底部固定五行中的请求 |
| `F2` 请求与统计 | `←/→` 切换本次、今日、滚动七天、全部；`m` 轮换该时段内的模型；`[` / `]` 滚动模型统计；`e` 导出当前时段和模型的全部匹配行 |
| 请求表 | `j/k`、`↑/↓` 移动；`PgUp/PgDn` 翻页；`g/G` 首行/末行；`Enter` 打开详情、`Esc` 返回 |
| `F3` 缓存·进程·日志 | `PgUp/PgDn` 滚动缓存与进程榜；空格冻结当前日志快照，再按恢复实时滚动；暂停时 `↑/↓` 回看 |
| 全局 | `Tab` / `Shift+Tab` 切页；`1`–`4` 切功耗档位；`q` 或 Ctrl-C 退出 |

默认档位为 `1` 无限制（恢复默认上限）、`2` 均衡（360 W / 5400 MHz）、`3` 低能耗（250 W / 4200 MHz）、`4` 静音（180 W / 3200 MHz）。各档可通过配置中的 `[power_presets.2]` 等表覆盖，参见两份示例配置。实机切换需要 Linux root 或 `sudo -n` 授权，Windows 则可能要求管理员权限。启动时只采集；本次施加过限制时，退出会恢复默认上限。

底层页面在详情弹窗打开时整页隐藏。宽屏并排展示三张状态卡和四张双曲线图；窄屏改为纵向滚动，最近五条请求独立固定于下方。

请求详情使用本地 24 小时制时间；内容超出窗口时可用 `↑/↓` 或 `PgUp/PgDn` 滚动。历史库只保存 MTP 接受率；缺少逐请求草稿计数、检查点大小或逐进程 GPU 利用率时，对应字段显示 `—`，不会用当前任务或整卡数据代填。启动前设置环境变量 `LLM_DECK_REDUCED_MOTION=1`，可让仪表和曲线直接显示最新值，省去过渡动画。

## 数据来源和统计口径

- **GPU**：设备 0 的 `nvidia-smi` 常驻流每 500 ms 读取一次，进程榜独立低频查询。显存带宽指标是 `utilization.memory` 的忙碌百分比，不是 GB/s。功耗按相邻两次采样用梯形法累计为 Wh；撞墙占比按可用限频掩码样本计。
- **主机**：Linux 从 `/proc/stat` 差分计算 CPU 利用率，`/proc/meminfo` 提供内存与 Swap，频率读取 `/proc/cpuinfo` 或 cpufreq，封装功耗差分读取 RAPL。Windows 通过 `bun:ffi` 复用一个 PDH 查询，读取 CPU 利用率、实际频率与封装功耗；`GlobalMemoryStatusEx` 提供物理内存信息，`K32EnumPageFilesW` 汇总所有页面文件的分配页与已用页。封装功耗从 mW 换算为 W 并累计 Wh，不叠加 DRAM、核心或总和计数器。没有采集来源的指标显示 `—`。
- **推理接口**：读取 llama-swap 的 `/v1/models`、`/running`、`/api/metrics/activity`，从 `/running` 或 `server.workers` 定位本机 worker，读取 Strata `/metrics?requests=all`、Flyx `/v1/telemetry`。缺少 worker 数据时仍保存可用 HTTP 记录；无可靠匹配时保留未知字段。
- **请求库**：默认 `var/data/requests.sqlite`，使用 SQLite WAL 和 `synchronous=NORMAL`。按模型、完成时间（默认相差不超过 5 秒）和双方已知的 token 数匹配；候选不唯一时不认领。晚到的引擎记录可以补齐既有请求，单条记录只认领一次。Done、Error、Stopped、Trunc 分开计数；缓存率为同有缓存和输入计数的请求 `Σcached / Σinput`。缺测不算零。今日按本地零点划分。
- **会话与模型统计**：首页按整个会话，Tab 2 按所选时段、模型，逐请求计算 Prefill 耗时 P50/P95（秒）、Decode 速度均值/P50（tok/s）。两页请求表使用相同列，两个阶段均列出「耗时 / 速度」。优先显示引擎实测耗时；`≈` 表示用未缓存输入或输出 token 数除以对应吞吐推算，条件不足显示 `—`。缓存命中率按 token 加权。
- **图表**：145 列起四图并排，中屏使用 2×2。百分比轴固定 0–100%，内存和显存按设备容量、功耗按功率上限绘制；温度一般为 20–95°C，Decode 以零为起点。短窗显示 500 ms 原始点，较早的历史使用固定容量的分桶均值。左轴为琥珀色、右轴为青色；同一字符格内出现两条曲线时用亮色标出。曲线只保存在本次运行的内存中。
- **文件**：每次非模拟运行独立写入 `var/log/`；Tab 3 保留最近 240 行本次运行日志。附着时无法读取其他进程的 stdout/stderr，显示本面板的采集日志。CSV 导出到 `var/data/exports/`，模拟导出带 `mock-` 前缀。

## 代码与验证

```text
src/cli.ts                       单入口、模式选择、退出顺序
src/config.ts · types.ts          TOML 和采集快照类型
src/supervisor/                  子进程、就绪检查和日志
src/platform/{linux,windows}/    主机采集、进程树与平台相关资源
src/platform/index.ts · types.ts 平台选择与契约
src/fragments.ts                 本次运行的配置片段快照
src/collectors/                  NVIDIA、主机采集入口、HTTP、模拟器
src/store/                       请求 SQLite、指标匹配、环形时间序列
src/ui/app.ts · theme.ts          常驻栏、导航、主题
src/ui/components/ · views/       Braille 图表、模态视图和三个页面
tests/                           解析、持久化、匹配、渲染与进程测试
```

```sh
bun run typecheck
bun test
bun run src/cli.ts --help
python3 tests/smoke-pty.py
```

伪终端冒烟使用 Python 标准库，无需 GPU、服务二进制或外部 API；检查宽窄屏、页签、详情、窗口缩放以及 `q` / SIGINT 恢复终端和退出。
