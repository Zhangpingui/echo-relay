# EchoRelay

[![CI](https://github.com/Zhangpingui/echo-relay/actions/workflows/ci.yml/badge.svg)](https://github.com/Zhangpingui/echo-relay/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/node-24-339933)](https://nodejs.org/)
[![MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

EchoRelay 是一个个人自托管的消息回复工作台。它结合聊天历史、经验规则和已授权的项目资料起草回复。你可以逐条改稿、润色、确认或忽略，也可以只给指定联系人开启低风险自动回复。

**先用模拟器试用。** 默认空库，不需要模型密钥、聊天账号或桌面辅助权限。模拟消息只写入仿真通道。连接真实账号后，联系人默认只拟草稿，内置演示模型不会在真实通道无人值守发送。

## 安装桌面版

桌面包已包含工作台、Node 24 服务和对应系统的企微助手。只使用安装包无需安装 Node、Git、Rust 或 Xcode。使用本地项目的 Git 历史时仍需 Git。

登录 GitHub，进入[桌面构建记录](https://github.com/Zhangpingui/echo-relay/actions/workflows/release-desktop.yml)，确认分支和提交，选择 **全部安装验证通过** 的运行。从 Artifacts 下载对应的 ZIP，解压后用同目录的 `SHA256SUMS` 核对文件。构建产物会过期，见 [GitHub 下载说明](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts)。维护者可以在该工作流选择分支并点击 Run workflow 重新生成。

| 电脑 | 选择的产物 | 安装 |
| --- | --- | --- |
| Mac，Apple 芯片 | `EchoRelay-macOS-arm64` | 打开 DMG，将 EchoRelay 拖到 Applications，推出映像，从应用程序中打开 |
| Mac，Intel 芯片 | `EchoRelay-macOS-x64` | 安装方式同上，两个 Mac 包的编译目标均为 macOS 13.5 及以上 |
| Windows x64 | `EchoRelay-Windows-x64` | 通常双击 `-setup.exe`。由管理员分发时可选 `.msi`，两者只安装一种 |

- Mac 在解压目录运行 `shasum -a 256 -c SHA256SUMS`。Windows 在 PowerShell 运行 `Get-FileHash *.exe,*.msi -Algorithm SHA256`，与 `Get-Content SHA256SUMS` 逐项比较。校验值用于检查文件是否完整。
- 当前工作流生成测试包。Mac 使用临时签名，未经 Apple 公证，Windows 未配置发布者签名。系统可能提示未知发布者或阻止启动。请使用可信来源的构建，遇到限制可使用下方源码启动方式。Windows 缺少 WebView2 时，默认安装程序需要联网获取[运行时](https://v2.tauri.app/distribute/windows-installer/)。
- 首次启动可以先试[模拟来信与审批](#试一次自动回复和审批)。企微权限只影响本机桥。关闭窗口后程序会留在托盘，更新、卸载或备份前请在托盘菜单中彻底退出。Mac 默认数据目录为 `~/Library/Application Support/io.echorelay.desktop/`，Windows 为 `%APPDATA%\io.echorelay.desktop\`。备份整个目录，卸载前保留副本。

## 从源码启动

安装 [Node.js 24](https://nodejs.org/) 和 Git。在 macOS、Windows PowerShell 或 Linux 终端依次执行以下命令。下面的命令拉取包含企微断点补读的候选分支。使用默认分支时去掉 `--branch` 参数及分支名。也可在相应分支的 GitHub 页面选择 **Code → Download ZIP**，解压并进入包含 `package.json` 的目录，从 `npm ci` 开始。

```bash
git clone --branch codex/echo-relay-ready-20261230 https://github.com/Zhangpingui/echo-relay.git
cd echo-relay
npm ci
npm run setup
npm run build
npm start
```

打开 [本机工作台](http://127.0.0.1:3100)。API 的[健康检查](http://127.0.0.1:4100/api/v1/health)应返回 `status: healthy`。保持启动终端运行，用 `Ctrl+C` 停止。再次使用只需 `npm start`。开发调试可以用 `npm run dev`，它会先编译共享依赖。

- `npm run setup` 根据 [.env.example](./.env.example) 生成本机专用的 `.env` 和相互独立的桥接、OneBot 令牌。已有文件会保留。单机演练可省略这一步。
- 想一次验证核心流程，构建后另开终端运行 `npm run smoke`。它使用临时数据库、随机端口和隔离的本地模型及 OneBot 对端，验证完自动清理。不会读取根目录 `.env` 或触碰现有工作台。
- 若 `3100` 或 `4100` 已被占用，修改 `.env` 里的 `WEB_PORT`、`PORT` 后重启。启动器会按实际端口配置浏览器，两个端口须不同。用 `npm run doctor` 检查工作区构建、SQLite 和本机服务状态。

## 试一次自动回复和审批

1. 在收件箱点击 **模拟来信 → 同事打招呼**。默认合并短消息约 3 秒，随后出现李同学的待确认草稿。可尝试“简短”、手动修改和“模拟发送”。
2. 在 **联系人** 找到 **工作仿真通道** 下的李同学，选择 **自动托管**，勾选 **加入白名单** 并保存。回到收件箱，再注入同一个场景。
3. 初始配置下，符合条件的回复会显示 **8 秒倒计时**。点击“撤回”会转人工，可以继续编辑或忽略。再试一次，让倒计时走完，检查聊天记录中带 `【AI助手代回】` 的模拟回复。
4. 注入 **垫付 3000 元打样费**。卡片应显示高危拦截，二次确认前不能发送。点“忽略”不会产生回复。演练结束可在联系人页关闭托管。

**快捷拟稿** 适用于尚未直连的聊天软件。将来信粘贴到工作台，选择临时上下文或已有联系人，生成、修改并复制回复。临时拟稿不创建联系人、待办或发送记录。工作台窗口内可按 `⌘⇧K` 或 `Ctrl+Shift+K`，桌面版也可从托盘打开。启用外部模型后，拟稿时仍会把必要上下文交给该模型。

## 接入真实通道

先在 **设置 → 模型与密钥** 配置模型并测试，再到 **设置 → 消息通道** 核对目标通道绑定的模型与工作域或个人域。可以使用本机 Ollama、OpenAI 兼容服务或页面列出的供应商。模型示例配置不会自动启用。指向 Ollama 的兼容接口可填 `http://127.0.0.1:11434/v1`，模型名要与本机已有模型一致。

**首次接入建议保留草稿模式。** 在受控测试会话收到一条消息，先检查目标、草稿和代回标识，手动确认并在对方客户端核验。随后只给已确认身份的联系人开启自动托管和白名单。状态“在线”仅表明连接存在，发送能力还取决于权限、风险规则、绑定和回执。

| 通道 | 如何接入 | 能力与边界 |
| --- | --- | --- |
| 飞书 / Lark | 企业自建机器人长连接 | 接收消息和发送文字。可指定机主审批飞书本通道的待办 |
| 企业微信自建应用 | 企业应用凭证和加密回调 | 应用身份收消息，向单个授权企业成员发文字。不能代替个人聊天窗口 |
| QQ | 外部 OneBot v11，正向或反向 WebSocket | 支持私聊和群聊，依赖独立协议端提供身份及发送回执 |
| 企业微信桌面客户端 | macOS AX 或 Windows UI Automation | 依赖当前登录会话、系统权限和可读控件。Windows 默认停止且只读，具体客户端兼容性须在目标机验证 |
| 个人微信 | 只读桥接示例、快捷拟稿 | 不附带个人微信采集驱动，不支持应用代发。可手动粘贴和复制 |

### 飞书

在飞书开放平台为应用启用机器人，按实际范围授予收消息、发消息权限，发布到测试成员可用的范围。使用长连接，订阅 `im.message.receive_v1`。在工作台填 App ID 和 App Secret 并连接。也可以在 `.env` 填 `FEISHU_APP_ID` 和 `FEISHU_APP_SECRET` 后重启。

需要移动审批时，填写机主在此应用下的 `FEISHU_OWNER_OPEN_ID`，启用 `card.action.trigger`，核对操作人身份。飞书审批卡片只处理飞书待办，高风险消息回主工作台确认。长连接不需要暴露管理 API。

### 企业微信自建应用

1. 在工作台填企业 ID、应用 AgentID 和应用 Secret。用环境变量时分别填写 `WECOM_CORP_ID`、`WECOM_AGENT_ID`、`WECOM_CORP_SECRET`。按企业后台要求配置可见范围与可信出口。
2. 要接收入站消息，在后台与 EchoRelay 中填同一组 Token 和 43 位 EncodingAESKey，对应 `WECOM_CALLBACK_TOKEN`、`WECOM_ENCODING_AES_KEY`。
3. 将自有 HTTPS 域名的 **`/api/v1/adapters/wecom/events`** 转发到后端的同一路径。保留 GET/POST 方法、查询参数和原始 XML 正文，保持服务器时钟同步。先连接应用，再在企业微信后台保存并验证 URL。仅转发该回调即可，管理路径不需要向平台公开。

服务端验证签名、解密并核对接收企业与 AgentID，来信持久化后再异步拟稿。参考[企业微信回调配置](https://developer.work.weixin.qq.com/document/path/90930)和[加解密说明](https://developer.work.weixin.qq.com/document/path/90968)。

### QQ / OneBot v11

- **正向连接**。在消息通道里填写独立协议端的 `ws://` 或 `wss://` 服务地址和 Access Token。对端须支持 `get_login_info`，身份匹配后才会显示在线。
- **反向连接**。让本地协议端连接 `ws://127.0.0.1:4100/ws/onebot/qq-onebot`，将其 Access Token 设为 `.env` 中的 `ECHORELAY_ONEBOT_TOKEN`，通过 Bearer 请求头传递。提供 `X-Self-ID` 或在事件中携带 `self_id`。协议端需返回对应的 `echo`、成功状态和 `data.message_id`。

飞书、企微应用和 OneBot 正向连接会在重启后恢复已启用的连接。手动断开的通道保持关闭。使用环境变量的飞书或企微通道可以在页面点击“使用环境变量重连”。已有历史的通道更换账号时请切换到独立数据库，旧联系人授权不能直接交给新账号。

### 企业微信本机桥

使用桌面安装包时，直接通过托盘菜单管理内置助手。Mac 上需要辅助功能权限。Windows 上请让企微与 EchoRelay 使用相同权限级别。无需为此提升系统权限。

**只有从源码编译本机桥时**才需要原生构建工具。macOS 需要 Xcode Command Line Tools。Windows 需要 Rust 的 MSVC 工具链、Visual Studio C++ 构建工具与 Windows SDK。单独使用 Web、官方应用或 OneBot 无需安装这些工具。

源码用户在项目根目录生成 `.env` 后保留 `WECOM_BRIDGE_DRY_RUN=true`，先退出其他正在控制该企微窗口的桥。构建成功后使用以下命令联合启动。若已通过 `npm start` 启动服务，请先停止它，或在相同配置下另开终端运行 `npm run bridge:wecom`。

```bash
npm start -- --with-wecom-bridge
```

在 **联系人 → 企业微信 → 从企微列表绑定** 中选择可见会话，先仅绑定。列表不全时可手动将目标会话滚到可见区域并刷新。首次绑定无历史的单聊时，保持企微选中该会话，可选择补入最新一条来信，核对后才会生成待审回复。

如果提示 `AX_WINDOW_MINIMIZED` 或旧版的 `AX_SIDEBAR_UNAVAILABLE`，先还原企微主窗口并切回「消息」页，保持左侧会话列表可见。本机桥恢复观察或返回绑定弹窗时会尝试自动刷新，也可手动点「刷新列表」。读取失败时不能用旧列表新增绑定，已经保存的规则会保留。

如果提示「最新消息未完整显示」，仍可搜索并绑定联系人。请将企微当前会话滚动到底部，必要时放大聊天窗口，让最后一条消息完整显示。桥会保留未读提示，等视口恢复后再核验和补读。期间不会替你滚动、切换会话或发送。恢复后请检查待审批内容，之前的自动发送倒计时不会接着执行。

- **会话身份**保存在本机档案中。出现重名、会话离开列表后重现、企微重启或消息历史不连续时，原编号可能失效。点「重新绑定」核对原档案和当前会话。原规则仅供参考，新会话默认拟草稿。白名单、项目授权、历史样本和旧审批均不自动转移。只按姓名保存的早期记录需独立绑定。
- **最小化后重现的会话**。完全读不到列表时保留断点。如果仍能看到其他会话，原联系人却消失，桥会暂停使用原身份。恢复后即使姓名和部门一致，也要有足够的历史消息和原来信证据才能保留原待审。证据不足时需要重新绑定。
- **名单更新**。即使列表人数没变，只要可核验的会话编号发生变化，联系人页也会刷新，重绑弹窗会撤销旧勾选。请重新核对后再确认。单纯的排序变化、切换选中行或未读数变化不会触发这项重置。
- **授权变更**。开启托管或加入白名单时，服务会重新核对当前企微会话。核对期间如果你在另一处撤销权限，原来的开启请求会失效。保存后立即切页，返回时仍可核对已保存的规则。窗口恢复后若身份无法确认，页面会显示「绑定待核对」。
- **停止代回**。已授权的本机记录即使暂时不可见或待核对，也能点「移出白名单」。只撤销该记录的自动回复权限，保留其他设置。撤销时正在拟稿、倒计时或尚未交给桥的自动回复会转为人工确认。重新授权只对新来信生效。已交给企微的消息请在原会话核对，勿重复发送。
- **后台和最小化**。企微窗口正常、输入框为空且无人操作时，可在受控读取后恢复原会话。只读模式不主动切换。企微最小化时不会拉起窗口、输入或发送。若系统仍提供连续的正文，只读接入原先选中的会话；其他可见会话只记未读变化。完全不可读时保留已有队列。还原后等待重新核对，断点补入的消息只能人工确认。收件箱收到状态变化后会重新核对当前待办并保留改稿，也可手动点「刷新状态」。待核对提示数不等于实际消息条数。
- **恢复读取**。绑定弹窗遇到企微最小化、断连或无法核对窗口时会收起旧候选，保留搜索词。恢复后重新加载列表，重绑前需再次确认。只有预览变化、没有未读记录的后台会话若读取失败，会等你打开会话、预览再次变化或出现新未读，避免反复切换。已记录的未读即使被手机清除，仍会尝试补读。
- **遇到缺口**。在「设置」查看企微状态，打开目标会话并滚至最新来信。若已手动回复，不必再批准旧草稿。无法读全时请在企微核对原文，确认提醒只清除当前已核对的提示，保留待补读队列。不能保证恢复停机期间被其他设备读完、未留下可验证痕迹的消息。
- **命令行启动的桥** 要发送需设置 `WECOM_BRIDGE_DRY_RUN=false`，Windows 还需 `WECOM_WIN_ALLOW_SEND=true`。改完重启。已有 `capture-only` 保护仍有效。
- **Tauri 桌面安装包** 由托盘管理本机桥。macOS 默认自动启动，可以在启动进程前设 `ECHORELAY_AUTO_START_WECOM=false`。Windows 默认手动开启且只读，自动启动需 `ECHORELAY_AUTO_START_WECOM=true`，允许发送需单独设置 `ECHORELAY_WECOM_WIN_ALLOW_SEND=true`。安装包不读取源码目录的 `.env`。
- **Mac 上没有可用的发送按钮**。联系人和设置页会提示当前打开的会话无法核验发送按钮，仍可绑定和拟稿。发送前会重新检查。若确认目标是该会话、按钮不可用且尚未执行写入，人工改稿会保留，自动倒计时转为待人工确认。恢复按钮后需要重新确认，不会自行重发。没有提示也不保证可以发出。
- **Mac 上选择发送方式**。默认用按钮。先在企微设置中确认单按 Return 会发送，才可通过托盘停止本机桥，点击「我已确认企微按 Return 发送，本次允许定向 Return」，再启动本机桥。这一选择适用于本次运行期间本机桥处理的所有企微会话，启用前请核对已有托管白名单。命令行可设 `WECOM_MAC_SEND_ACTION=verified_return`。它不解除只读或白名单限制。发送前会核对窗口、会话、输入焦点及正文，限定目标进程，遇到草稿、输入法状态不明或用户操作就停止。若企微使用组合键发送，请保留默认 `button`。
- **人工确认后**，使用定向 Return 时请保持键鼠静止约两秒。确认点击本身会触发短暂的输入保护。桥只等待这一次点击结束，等待期间若再次操作，会保留审批并要求重新确认。可在「设置 → 消息通道」查看本机使用的发送方式。
- **发到一半接管企微**。如果桥能确认还没写入，工作台会保留改稿，取消自动倒计时。核对原会话和最后一条来信后，在工作台重新确认。窗口缩小导致原来信暂时无法完整核实时，先恢复窗口大小，保持最新消息完整可见。本人直接在企微回复也会停止该条来信的自动回复。
- **工作台和浮窗同时改稿**。两处文字不一致时，先核对并选择「采用新稿」或「保留改稿」，再批准。自行接入审批 API 时，请在润色与确认请求中传入 `expectedUpdatedAt`，取值为用户实际核对的 `action.updatedAt`。企微本机待办一旦更新，缺少版本也会返回 `409 ACTION_STALE`。请重新加载并交给用户确认，勿自动换用最新版本重试。
- **输入框已有内容或结果待核对**。如果桥已尝试写入，请直接检查企微输入框和聊天记录。助手不会清空草稿，也不会换个请求编号再写一次。收到 `SEND_OUTCOME_UNKNOWN` 时，请先在企微确认是否已经发出。
- 已安装独立旧桥的 macOS 用户可先运行 `npm run wecom:unify -- check`，再按[迁移与回退手册](./docs/sdd/phase-8/MIGRATION.md)操作。不要同时启动两套窗口驱动。

## 自动回复的判定

```text
来信 → 通道校验、入库去重 → 同一会话短消息合并 → 检索与拟稿
                                               ├─ L1 白名单 → 缓冲 → 发前复核
                                               ├─ L2 待确认 → 润色、编辑或忽略
                                               └─ L3 高风险 → 主工作台二次核对
发前复核 → 通道发送 → 回执确认 / 明确失败 / 结果待核对
```

- 初始自动放行阈值为 `0.88`。置信度只是条件之一。白名单、联系人模式、免打扰、频控、目标身份、模型降级及风险检查都会影响决策。群聊普通闲聊可静默归档。
- 模型无法直接发送。发送前会再检查最终文本和当前会话。出现新消息、人工接管、撤权或熔断时，旧自动回复可能失效。重启不会补发过期倒计时。发送前可通过工作台或托盘的 **熔断** 暂停自动发送。
- **结果待核对** 表示请求可能已到达对端。请先查原会话，不要直接重发。服务端不会把缺失回执的尝试记为发送成功。渠道受理也不能证明对方已读。
- 原始改稿样本只供同一联系人再次检索。工作项目还要符合当前授权。记忆规则的范围、脱敏和模型可见内容应由使用者定期检查。

## Docker Compose

使用带 Compose v2 的 Docker。容器版提供 Web 和 API，桌面控件驱动需要运行在客户端电脑上。新目录可用以下命令创建独立管理令牌并启动。

```bash
npm run setup -- --docker
docker compose up -d --build
docker compose ps
docker compose logs --tail 50
```

只有 Docker 的 Linux 或 macOS 主机可用下面这条命令替代第一步。

```bash
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/repo" -w /repo node:24-slim node scripts/setup.mjs --docker
```

仅安装 Docker Desktop 的 Windows 用户可在 PowerShell 中运行以下初始化命令，再执行上面的 Compose 命令。

```powershell
docker run --rm -v "${PWD}:/repo" -w /repo node:24-slim node scripts/setup.mjs --docker
```

打开 [工作台](http://127.0.0.1:3100)，核对 API 地址后，输入 `.env` 中的 `ECHORELAY_ADMIN_TOKEN`。令牌只在当前页面内存保留。已有 `.env` 时初始化命令不会覆盖它，需自行设置非空随机管理令牌。可用 `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` 在本机生成。

默认宿主机端口仅绑定回环地址，数据使用命名卷 `echo-relay-data`。停止服务用 `docker compose down`。**升级旧版前先备份**。旧版若使用 `./data`，可在 `.env` 配置 `ECHORELAY_DATA_VOLUME=./data`，确保容器内的 `node` 用户（UID 1000）能读写该目录。新命名卷不会自动导入旧目录。容器内的 `127.0.0.1` 指容器自身，访问宿主机 Ollama 时请填写容器可达的地址。

工作大盘可读取登记项目的本地 Git 元数据。镜像提供 Git，默认只挂载应用数据。需要登记项目时，只将获准的项目目录以只读方式挂载到容器，在界面中填写容器内的绝对路径。登记后，工作台也可能读取顶层 `STATUS.md`、`PROGRESS.md`、`TODO.md` 和 `README.md` 的摘要。

## 配置、隐私和运维

| 配置项 | 用途 |
| --- | --- |
| `HOST`、`WEB_HOST`、`PORT`、`WEB_PORT` | 本机启动的 API 与 Web 监听配置。默认 `127.0.0.1`、`4100`、`3100` |
| `ECHORELAY_ADMIN_TOKEN` | 管理令牌。API 监听非回环地址和 Compose 部署必须配置 |
| `NEXT_PUBLIC_API_BASE_URL` | 浏览器可访问的 API 源，如 `https://api.example.com`，不含路径。`npm start` 可在启动时读取 |
| `ECHORELAY_ALLOWED_ORIGINS` | 额外允许的 Web 来源，多个完整来源用英文逗号分隔 |
| `ECHORELAY_DB_PATH` | SQLite 文件路径。源码版默认 `data/agent_relay.db`，相对路径从项目根目录解析 |
| `ECHORELAY_SEED_DEMO` | 默认 `false`。仅在独立空库试用时才考虑设为 `true` |
| `ECHORELAY_BRIDGE_TOKEN`、`ECHORELAY_ONEBOT_TOKEN` | 桥接器与反向协议端各自使用的令牌，不能用来解锁工作台 |

- 本项目面向受信任的单人环境。不要把管理接口直接暴露到公网。跨机访问请配置 HTTPS、反向代理、精确的浏览器来源和独立令牌。转发 `/api/v1/events/stream` 时关闭响应缓冲，转发 `/ws/` 时启用 WebSocket 升级。
- 聊天、改稿、联系人、工作目录及部分界面填写的凭证保存在 SQLite。**接口掩码不等于磁盘加密**。优先在环境变量中设置密钥，限制 `.env`、数据目录和备份的访问。连接外部模型前确认消息、历史和授权项目资料允许提交给该供应商。
- 一个数据库只运行一个服务。停止服务后备份完整数据目录和单独存放的配置。恢复时先在隔离目录验证副本。请勿提交 `.env`、数据库、聊天截图、运行日志、原生构建目录或签名文件。
- 端口占用会阻止启动。工作台打不开时先查 `/api/v1/health`，再核对浏览器显示的 API 地址和来源配置。通道在线但没有自动回复时依次检查发信权限、白名单、已绑定模型、免打扰和卡片上的风险提示。

## 开发与验收

在项目根目录执行。只跑测试时，安装 Git 并完成 `npm ci` 后可直接运行 `npm test`，脚本会先构建共享依赖。协议测试使用合成数据，真实账号、客户端、收件人回执和签名公证需分别核验。

```bash
npm run build
npm run typecheck
npm test
npm run test:security
npm run eval:replay
npm run smoke
npm run doctor
```

`test:security` 是全量测试中的专项子集。`eval:replay` 使用离线标注样本做阈值回放，不会自动改动线上阈值。

### 自行构建桌面应用

准备 Rust stable、[Tauri 2 系统依赖](https://v2.tauri.app/start/prerequisites/) 和对应平台的企微助手编译工具。在目标操作系统本机打包。

```bash
npm ci
npm run desktop:web
npm run desktop:prepare
cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml
cargo test --locked --manifest-path bridges/wecom-local-bridge/native/wecom-uia/Cargo.toml
npm run desktop:bundle
```

打包脚本通过 npm 获取固定版本的 Tauri CLI，并重映射 Rust 诊断中的构建机路径。桌面包包含静态页面、Node 运行时和本机助手，输出位于 `apps/desktop/src-tauri/target/release/bundle/`。如果之后要用 `npm start` 运行动态 Web 服务，请在根目录再跑 `npm run build`。仓库提供 [CI](./.github/workflows/ci.yml) 和 [桌面构建工作流](./.github/workflows/release-desktop.yml)。生成构建产物与对外签名、公证、发布是独立步骤。

桌面工作流在全新的运行器上分别下载安装包并验证哈希。Mac 复制应用并推出映像，Windows 分别静默安装 EXE、MSI。随后验证内置运行时、企微助手权限查询、工作台与浮窗加载、本地 OneBot 自动回复、人工审批、高风险拦截、重启去重和卸载。详细判定见[桌面安装验收](./docs/sdd/phase-9/TEST-SPEC.md#桌面安装验收)。请勿在已有个人安装的电脑上执行卸载测试脚本。

### 代码和文档

| 目录 | 主要职责 |
| --- | --- |
| [apps/server](./apps/server) | Fastify、SQLite、事件流、通道适配器、审批和发送 |
| [apps/web](./apps/web) | Next.js 收件箱、联系人、设置、记忆、快捷拟稿与小窗 |
| [apps/desktop](./apps/desktop) | Tauri 2 托盘、浮窗、进程管理 |
| [bridges](./bridges) | 企微本机助手和个人微信只读参考实现 |
| [packages](./packages) | 共享协议、Pi Agent 只读检索、模型路由与润色 |

[体系结构](./docs/01-architecture.md) · [消息模型与桥接协议](./docs/02-data-schema-and-bridge-protocol.md) · [交互图谱](./docs/architecture.html) · [阶段规范](./docs/sdd/README.md) · [验收条件](./docs/sdd/phase-9/TEST-SPEC.md) · [实测结果](./docs/sdd/phase-9/COMPLETION-AUDIT.md) · [MIT 许可](./LICENSE)
