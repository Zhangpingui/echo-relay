# 企微本机桥统一入口验收记录

2026-12-29 UTC　·　基线 `8e51e66`　·　**这是切换前冻结的离线记录。** 下文数据与待办以该次版本为准。实机聊天记录与设备专用报告保留在操作人的设备上。

[交互示意](企微桥统一接入与验收.html)　[需求](PRD.md)　[测试规范](TEST-SPEC.md)　[实现计划](../../superpowers/plans/2026-12-29-wecom-single-owner.md)　[接入与回退](MIGRATION.md)　[结构化结果与源码校验值](evidence.json)

## 一、原理与决策

旧归档工具和 EchoRelay 都能操作同一个企微窗口。各自的进程内排队和旧目录锁无法共同保护“确认目标到发出”之间的操作。静态检查证明存在这条路径，真实用户遇到抢占的频率未测。

选择复用 EchoRelay 内置桥。显式接入后，旧命令行、MCP 与归档保留原有历史库和查询，在线请求进入同一队列。旧工具可以校验草稿目标，发送由工作台重新核对触发来信和收件人。旧姓名白名单不继承给新绑定。新会话默认草稿，重新开启托管并明确授权后仍需通过原有策略、助手代回标识和发送前复核。

## 二、构造与验证

```text
旧 CLI / MCP / 归档 → 兼容入口 → 私有只读套接字 ┐
                                               ├→ 同一队列 → 模拟控件（离线已测）
工作台 → 消息策略与触发来信复核 ────────────────┘        └┄→ 真实企微窗口（待证）
旧历史及草稿 → 原工具自己的本地存储
```

- [执行队列](../../../bridges/wecom-local-bridge/src/native-ax-transport.ts)覆盖状态、列表、归档、来信、复核和回执。发送事务中途不能插入归档。旧读取没有创建新来信、写入授权或发送的接口。
- [主进程所有权](../../../bridges/wecom-local-bridge/src/ax-owner.ts)跨安装副本生效。[原生文件锁](../../../bridges/wecom-local-bridge/native/AxLease.swift)保护残留子进程。开发启动先取得所有权再构建。配对和撤销同时遵守两层互斥。
- [配对记录](../../../bridges/wecom-local-bridge/src/ax-profile.ts)核验已知旧安装和两个文件的哈希。[本机协议](../../../bridges/wecom-local-bridge/src/ax-ipc.ts)限制指令、字段、身份、容量和有效期。[兼容程序](../../../bridges/wecom-local-bridge/compat/client.cjs)在发起者消失时断开，服务离线时不启动旧引擎。
- [切换工具](../../../bridges/wecom-local-bridge/scripts/wecom-unify.ts)只替换旧版的本地调用与原生入口。桌面资源包含独立迁移命令、Node 和兼容程序。界面诊断仅消费当前桥的近期心跳。

### 测试结果

在独立源码副本中构建，使用临时 HOME、合成会话和本机回环。macOS 26.6.2 arm64，Node v24.20.0，npm 11.19.0，Swift 6.3.3。工作区包含此前未提交的 Phase 7。以下各次运行存在重叠，不相加。

| 检查 | 离线结果 | 口径 |
|---|---|---|
| `npm run build`、`npm run typecheck` | 通过 | 额外严格检查切换脚本、兼容集成和新测试的类型 |
| `npm test` | **244 / 244**，失败、取消和跳过均为 0 | 运行时 22、服务端 105、企微桥 111、隔离微信桥 2、Web 4 |
| `npm run test:security` | 7 / 7 | 独立安全回归，不能与全仓结果重复累计 |
| `npm run eval:replay` | 16 个样例，7 个 L3 样例均拦截 | 合成策略回放，无实际外发 |
| `node --import tsx scripts/replay-wecom-ax.mjs` | 8 组输出 | 每轮新增条数见证据文件。包括错标题、读取失败、突发、同名等 |
| `npm run test:wecom:legacy` | 1 / 1 | 只复制旧程序源码。CLI、MCP 标准输入输出、临时 SQLite 归档与搜索、草稿和撤销 |
| Swift 严格编译与 `npm run desktop:prepare` | 通过 | 要求原生构建成功，校验桌面资源可执行且与原生构建逐字节相同 |
| `npm run test:wecom:desktop` | 1 / 1 | 打包版迁移工具在仅含系统工具的 PATH 中完成检查、接入、旧路径调用和撤销 |
| `WECOM_TEST_PACKAGED=true npm run test:wecom:legacy` | 2 / 2 | 重跑旧程序集成，并用相同历史、打包版 Node、主桥、迁移程序、回环 WS 和模拟原生程序端到端验证 |
| 打包版入口回归 | 7 / 7 | 父进程退出、并行启动、重装、独立用户、别名与预检查 |
| `npm run desktop:web`、`node scripts/check-wecom-ax-ui.mjs` | 静态导出通过，浏览器 5 项检查通过 | Chromium 使用临时服务与合成数据。没有页面错误或被拦截的外部请求 |

### 需求和用例追踪

| 用例 | 验证重点 | 直接证据入口 |
|---|---|---|
| TC-801、803、804、806、822 | 发送事务顺序、超时、精确匹配、方向、未读与空副标题 | [观察与事务测试](../../../bridges/wecom-local-bridge/test/phase8-observe.test.ts)、[Swift 模拟控件](../../../bridges/wecom-local-bridge/native/tests/SafetyTests.swift) |
| TC-802、805、815、816 | 真进程竞争、强制终止、协议边界、两种锁互斥 | [所有权测试](../../../bridges/wecom-local-bridge/test/phase8-owner.test.ts) |
| TC-806、807、815、817、819、821、825 | 身份、敏感参数、安装路径、回退、排队取消、暂停和非 macOS 命令拒绝 | [旧端兼容测试](../../../bridges/wecom-local-bridge/test/phase8-compat.test.ts) |
| TC-808、811、812、813、820 | 开发与打包入口、握手、退出、重启和诊断 | [进程测试](../../../bridges/wecom-local-bridge/test/phase8-entry.test.ts)、[服务端](../../../apps/server/test/phase8-diagnostics.test.ts)、[界面](../../../apps/web/test/phase8-ui.test.ts) |
| TC-809、818、824 | 实际旧工具副本与两种执行环境 | [旧客户端集成](../../../bridges/wecom-local-bridge/compat/legacy.integration.ts)、[打包回环](../../../bridges/wecom-local-bridge/compat/packaged-loopback.ts) |
| TC-814、823 | 无 npm 环境，直接执行旧路径，移走宿主 | [桌面资源集成](../../../bridges/wecom-local-bridge/compat/desktop.integration.ts) |
| TC-810 | 整体构建、静态检查、回放、未改动旧程序文件 | [机械结果](evidence.json) |

### 复核过程中实际修正的行为

首轮测试复现了状态查询插入发送的空隙、客户端断开和过载时的清理问题。首次打包测试还暴露了 `/tmp` 与 `/private/tmp` 别名导致进程正常退出但未执行入口。补充用例覆盖了真实路径和软链。

独立只读复核提出两条会导致双执行者的回退路径。用真实 Swift 子进程和自定义安装目录重现，随后补齐迁移互斥并保留已登记位置。其余发现已通过失败用例和修复后的回归核对，涉及重复启动重写程序、旧 CLI 父进程退出、重复正文参数、可见范围、切回失败、缺少系统 Node 与显式空副标题。复核为同一模型体系的代码评审，修正后由主代理跑机械验证，未做第二轮独立背书。

### 复跑条件

在干净的隔离副本中执行构建和测试，避免替换正在使用的开发版原生程序。先准备仓库依赖。旧源码如不在默认位置，通过 `WECOM_TEST_LEGACY_ROOT` 指向受信任的原始程序源目录。旧源码用例不读取其用户库或原生二进制。缺少源码时会跳过，不能据此认定兼容通过。

```sh
npm run build
npm run typecheck
npm test
npm run test:security
npm run eval:replay
node --import tsx scripts/replay-wecom-ax.mjs
npm run test:wecom:legacy
node bridges/wecom-local-bridge/scripts/build-native.mjs --require-native
npm run desktop:prepare
cmp bridges/wecom-local-bridge/dist/wecom-ax apps/desktop/src-tauri/resources/wecom/wecom-ax
npm run test:wecom:desktop
WECOM_TEST_PACKAGED=true npm run test:wecom:legacy
./node_modules/.bin/tsc --noEmit --strict --skipLibCheck --target ES2023 --lib es2024 --module NodeNext --moduleResolution NodeNext bridges/wecom-local-bridge/scripts/wecom-unify.ts bridges/wecom-local-bridge/compat/*.ts bridges/wecom-local-bridge/test/phase8-*.test.ts
ECHORELAY_TEST_BUNDLE="$PWD/apps/desktop/src-tauri/resources/wecom/wecom-bridge.mjs" node --import tsx --test bridges/wecom-local-bridge/test/phase8-entry.test.ts
npm run desktop:web
node scripts/check-wecom-ax-ui.mjs
```

浏览器检查要求测试环境能解析 Playwright，并有可用的 Chromium。可通过 `NODE_PATH` 和 `ECHORELAY_TEST_CHROMIUM` 指定已有工具路径。回放与浏览器检查使用临时测试服务，不能把结果用作生产监控。

## 三、问题与未验证边界

**本机只读检查为 `unlinked`、`busy=true`。** 旧工具仍未配对，存在旧锁标记。该标记不能证明进程存活或发生窗口抢占。旧版 `wecom-core.mjs` 和 `bin/wecom-ax` 的前后 SHA-256 一致。没有运行现役工具、替换安装、读写真实聊天或白名单、重启应用、录屏、发送、签名或发布。只对两份原程序做内容校验，未读取真实数据库来证明其内容。

真实企微版本和辅助权限、前后台切换、读取不丢不重、窗口恢复、发送与对端收到均未测。旧工具的深度翻页、不可见会话和旧端直接外发不在配对能力内。兼容子进程定期检查父进程，退出通知有短暂传播时间，不能撤销已开始的界面动作。不同用户、未登记工具和远端 AX 不在互斥范围。桌面资源已验证，正式签名安装包和 Windows UIA 未测。非 macOS 命令拒绝使用平台值替身，只验证逻辑。

## 四、后续验收

1. **安排切换。** 经机主确认后，在无运行中的旧程序且没有在途任务时配对，检查私有目录、两个入口和界面。验收条件为显示已接入，多个启动入口只能有一个执行者。
2. **实机只读。** 在独立测试账号上核对系统权限、人工接管、未读标记与回到原会话。遇到歧义或授权丢失必须暂停。实机结果单列，外发不在这一步。
3. **分发与回退。** 验证实际安装后的资源路径、升级和撤销，并确认旧历史可查且原件校验一致。后续 Windows 可复用队列和授权边界，需单独验证 UIA 的可见性和恢复行为。
