# 尤里卡模型中转站

把尤里卡（Eureka Desktop）接入的模型在本机重新暴露为 OpenAI 兼容和 Anthropic 兼容端点，供其他客户端使用。包含 Node.js 中转服务、本地网页控制台，以及 Windows 托盘程序源码。

中转站只读桌面端的登录会话，按需获取临时凭据并转发请求；不写桌面端数据文件，默认不记录对话正文。请确认你的使用方式符合所在组织的规定。

## 功能

- OpenAI：模型列表、流式和非流式对话。
- Anthropic：Messages、流式响应、工具调用、图片输入、token 估算。
- 本地 key 鉴权，默认只监听回环地址。
- 控制台：启停中转站、查看状态和模型、修改配置、查看用量。
- 托盘：控制台入口、启停、开机自启选项。
- 守护与恢复：子进程异常退出后有限退避重启；手动停止不会自动复活。
- 用量统计：请求数、输入/输出 token、缓存命中和可选的费用估算。

## 环境要求

- Node.js 22 或更高版本，无第三方运行时依赖。
- Windows：读取桌面端会话、DPAPI 解密和托盘程序需要 Windows。
- 已安装并能正常登录 Eureka Desktop。
- 已获授权访问的平台地址和模型网关地址。

## 首次配置

仓库不包含任何真实服务地址、登录会话、密钥或个人配置。

1. 复制 `config.example.json` 为 `config.json`。
2. 将 `origin` 和 `mopassBaseUrl` 改为你的部署实际使用的 HTTPS 地址；这两个值没有内置默认值。
3. 按需调整模型映射、端口和用量限制。不要提交 `config.json`。

```bash
cp config.example.json config.json
```

Windows 可使用：

```powershell
Copy-Item config.example.json config.json
```

也可以通过 `EUREKA_ORIGIN` 和 `MOPASS_BASE_URL` 环境变量设置这两个地址。优先级为：代码调用时的覆盖值 > 环境变量 > `config.json` > 默认值。

## 启动中转站

```bash
node src/main.mjs
```

首次启动会在当前项目目录生成随机 `.relay-key`，之后复用。终端会打印监听地址、本地 key 和两个端点地址。也可以使用 `RELAY_KEY` 显式设置本地 key。

## 控制台

```bash
node console.mjs
```

Windows 也可以双击 `start-console.cmd`。控制台默认使用 `127.0.0.1:8788`，首次请打开终端打印的带随机令牌链接。网页可以关闭而不中断服务；退出控制台会停止由它启动的中转站。

控制台只管理自己启动的中转站，不接管或重启已有外部进程。`CONSOLE_PORT` 可指定端口，被占用时默认顺延。

## Windows 托盘

托盘 EXE 不随源码仓库提供，请在本机构建：

1. 确认 Windows 自带 .NET Framework C# 编译器可用。
2. 双击 `tray/build.cmd`，在项目根目录生成 `EurekaRelayTray.exe`。
3. 运行该 EXE；右键图标可以打开控制台、启停中转站或设置开机自启。

`tray/Tray.cs` 应保存为 UTF-8 BOM，以避免旧版 C# 编译器误读中文。构建产物被 `.gitignore` 排除。

## API

默认中转站地址为 `http://127.0.0.1:8787`。

| 端点 | 用途 |
|---|---|
| `GET /health` | 轻量健康检查，无需 key |
| `GET /health/auth` | 实际申请临时凭据，不发送推理请求 |
| `GET /health/upstream` | 检查模型网关网络可达，不申请凭据 |
| `GET /v1/models` | 模型列表 |
| `POST /v1/chat/completions` | OpenAI 兼容对话，支持流式 |
| `POST /v1/messages` | Anthropic Messages，支持流式、工具调用和图片 |
| `POST /v1/messages/count_tokens` | token 估算 |

除 `/health` 外，请求需要本地 key，任选一种请求头：

```text
Authorization: Bearer <local-key>
x-api-key: <local-key>
x-goog-api-key: <local-key>
```

## 配置项

| 环境变量 / `config.json` 键 | 默认值 | 说明 |
|---|---|---|
| `EUREKA_ORIGIN` / `origin` | 必填 | 桌面端对应的平台 HTTPS origin |
| `MOPASS_BASE_URL` / `mopassBaseUrl` | 必填 | OpenAI 兼容模型网关 HTTPS 地址，通常含 `/v1` |
| `RELAY_HOST` / `host` | `127.0.0.1` | 监听地址 |
| `RELAY_PORT` / `port` | `8787` | 监听端口 |
| `RELAY_KEY` / `key` | 自动生成 | 本地访问 key |
| `EUREKA_USER_DATA` / `userDataDir` | `%APPDATA%\eureka-buddy` | 桌面端数据目录，只读 |
| `RELAY_DEFAULT_MODEL` / `defaultModel` | 目录默认模型 | OpenAI 默认模型 |
| `RELAY_ANTHROPIC_MODEL` / `anthropicModel` | 同上 | Anthropic 主模型 |
| `RELAY_ANTHROPIC_SMALL_MODEL` / `anthropicSmallModel` | 同上 | `haiku` 别名对应的小模型 |
| `RELAY_ANTHROPIC_THINKING` / `anthropicThinking` | `true` | 是否转换思考内容 |
| `RELAY_LOG_BODIES` / `logBodies` | `false` | 是否记录请求正文；不建议开启 |
| `RELAY_MAX_BODY_BYTES` / `maxBodyBytes` | `33554432` | 请求体大小上限 |
| `RELAY_ALLOW_NON_LOOPBACK` / `allowNonLoopback` | `false` | 是否允许非回环监听 |
| `RELAY_LIMIT_TOKENS` / `limitTokens` | 不限制 | 累计 token 额度 |
| `RELAY_LIMIT_ENFORCE` / `limitEnforce` | `false` | 超额后是否返回 429 |

`RELAY_DIAGNOSTICS=1` 会开启控制台中的限频深度探测。控制台保存其他运行参数时会保留本地文件中的上游地址；由环境变量提供的上游地址不会被写入该文件。真实凭据只应留在本机配置、会话数据或环境变量中，不要提交到仓库。

## 用量与价格

运行数据保存在本地 `usage/usage.jsonl`，日志在 `logs/`；两者都不会被 Git 跟踪。`prices.json` 是估算价格表，可按实际计费方式修改，不代表平台结算价格。

## 验证

离线单元测试使用 mock 和随机本地端口，不读取真实会话，不访问真实网关：

```bash
npm test
```

对已经配置并运行的中转站，可以执行真实冒烟测试。它会发送少量模型请求并产生费用，按实际目录传入模型名：

```bash
RELAY_KEY=<local-key> node scripts/smoke.mjs http://127.0.0.1:8787 <model-name>
```

本次发布副本已运行离线测试；未在脱敏副本中读取真实会话或发起真实模型调用。

## 安全提示

- 保持默认的回环监听。开放到局域网或公网前，需要另行评估鉴权、网络安全和额度风险。
- 不要提交 `.relay-key`、`.console-url`、`config.json`、会话文件、日志、用量数据或真实内部地址。
- `RELAY_LOG_BODIES=true` 会记录对话正文，排查后应及时关闭并妥善处理本地日志。
- 本项目不包含第三方客户端的完整配置示例；接入时按实际客户端文档设置 base URL 和本地 key。

## 未验证与边界

- 真实平台的会话续期行为依赖具体部署；失效时请重新登录桌面端。
- 不同客户端对 token 用量和思考内容的展示可能不同。
- 真实网关的模型目录由账号和部署决定，不写死在仓库中。
