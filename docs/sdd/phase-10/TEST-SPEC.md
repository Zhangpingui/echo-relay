# Phase 10 · 验收方法

## 回归矩阵

| 用例 | 需求 | 可观察的通过条件 | 测试入口 |
| --- | --- | --- | --- |
| TC-1001 | FR-10.1、SEC-10.2 | 相同身份重启保留档案。新进程、同名、不同部门、并发重绑、已有独立授权或未决发送不得悄悄获得旧权限。 | 服务端 `wecom-rebind.test.ts`、网页 `wecom-continuity.test.ts` |
| TC-1002 | FR-10.3 | 同一选中会话最小化后可被动记录，输入框和选择均不变。其他会话只记提示，无法核对时等还原。 | 桥 `minimized-intake.test.ts`、`phase10-native.test.ts`，原生安全测试 |
| TC-1003 | FR-10.4 | 手机清除未读、重启、断连、旧页重绘、短暂重名、红点延迟和多轮中断均不能产生重复自动发送。已确认缺口不能被旧检查点反复重建。 | 桥 `continuity.test.ts`、`continuity-conflicts.test.ts` |
| TC-1004 | FR-10.4、SEC-10.5 | 新绑定的单聊仅允许主动补入一次。旧页面、失效命令和过时提醒均被拒绝。中断与主动补入的来信必须留待人工。 | 服务端 `wecom-review.test.ts`、`wecom-recovered-replay.test.ts` |
| TC-1005 | SEC-10.5 | 模型运行、缓冲、审批、发送交接时重新核对。暂停不消耗待办。草稿、人工抢先回复、新来信和结果未知阻断重复动作。 | 服务端 `wecom-continuity.test.ts`，桥 `phase7-*.test.ts`、`selected-only.test.ts`，网页 `workbench-flow.test.ts` |
| TC-1006 | FR-10.6 | 安装后两个 WebView 正常加载。随包服务和桥通过本地 WebSocket 完成模拟控件的补读、批准、自动回复与重绑。重启后无重复出站。 | `scripts/test-installed-desktop.mjs`、`scripts/test-installed-wecom.mjs` |
| TC-1007 | SEC-10.5 | 仅 Mac 人工确认且已启用定向 Return 时，前台应用的一次确认可等待输入保护结束。新增操作、切换前台或缺失证据时保留待办，不预留外发。自动回复不得等待用户停手后继续。 | `VerifiedReturnTests.swift`、`wecom-continuity.test.ts`、`selected-only.test.ts` |

## 复验

在干净目录按根目录 README 安装 Node.js 24 和所需原生工具后运行以下命令。

```sh
npm ci
npm run build
npm run typecheck
npm test
npm run test:security
npm run smoke
cargo test --locked --manifest-path bridges/wecom-local-bridge/native/wecom-uia/Cargo.toml
```

桌面端另运行 `npm run desktop:web`、`npm run desktop:prepare` 和 `cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml`。在 GitHub Actions 的桌面工作流选同一提交，核对两个 Mac 架构的 DMG 以及 Windows x64 的 NSIS、MSI 各自的安装、启动、双窗口载入、重启与隔离卸载日志。常规 CI 与桌面工作流均应检查实际提交号。

## 真机与隔离验收的区别

- 安装测试使用临时数据库、独立令牌和回环模型。企微测试替换原生窗口控件，其余使用包内模块。OneBot 有独立本地对端。通过这些测试不能声称任何真实联系人已收到消息。
- 真机先确认窗口、权限、进程、目标唯一性和收件范围。最小化前后检查选中行、窗口状态、是否被唤醒、是否拿到正文或仅拿到提示。测试样本与未核对缺口分别统计。
- 真实收发仅在获准的测试会话执行。人工批准和白名单自动各验证一次，记录触发原因、发送前条件、外发预留、对应气泡、重复扫描和人工接管。未等到指定来信就标记未测。未核实对端时只能写本机回显。
- 发现窗口不可读、重名、人工操作或结果未知时立即停止外发。禁止用重发、替换联系人、伪造新来信或静默降低权限要求补齐验收记录。

## TC-1008 · 还原后的状态刷新

让白名单会话在最小化时收到一条可被动核验的消息。保持收件箱可见，编辑待确认草稿。还原后应在桥报告状态变化时重新核验当前待办，保留编辑内容，不等待下一次定时刷新。重复的同状态心跳不触发新通知。切到后台的页面等重新可见时再查。失败的选人弹窗在恢复观察或窗口重新获得焦点后重读列表，保留筛选条件。通知只包含观察阶段，不能用作发送授权。

选人弹窗加载成功后，勾选重绑确认，再模拟最小化、断连或失去可核对的窗口。旧候选和复选框应立即失效，迟到的列表响应不能恢复旧确认。还原后即使其他会话仍待补读，也应重新加载当前列表。后台页恢复可见后再刷新，连续的恢复通知不能重复请求。

## TC-1009 · 失败任务与后台切换

在桥的 `continuity.test.ts` 中让多条只有预览变化的后台会话读取失败。重启后连续轮询超过两次最大退避周期，旧任务仍保留且不触发切换。新未读和当前会话应能在首轮读取。新预览可触发一次重读，手动选中即使先经过联系人刷新也应立即按当前会话核验。滚出后同名重现不能继承空任务。已记录的正数未读在手机清掉角标后仍须补读，成功时只入库一次且须人工确认。

## TC-1010 · 区分数字预览、未读数和红点

Mac 和 Windows 的原生用例分别检查窄数字预览、独立角标和无标题红点。第二行的「1」不能创建未读。上行缺失时，第二行文本、重复预览、仅含数字或姓名留空的行描述都不能作为绑定依据。头像、缺失坐标或混合描述不能推断为未读数，无法排除未读时禁止归档切换。

在有桌面会话的 Windows 环境中，可另外运行以下验收。它会打开并最小化一个自建 WPF 窗口，按子进程和窗口句柄限定 UI Automation 的操作范围。先检查列表、选中行、未读提示、消息方向和草稿保护。测试窗口清空自己的示例草稿后，用真实的 ValuePattern 和 InvokePattern 完成一次本地写入与点击。按钮只在本窗口添加一个气泡，发前复核和回读走原生助手的 guarded_send。重放原请求应被拒绝，最小化后不得唤醒窗口或暴露预览。该用例用子窗口归属检查隔离测试环境，不登录企业微信，不验证真实企微进程发现、系统权限或特定版本的控件兼容性。

在窗口最小化时由测试窗口自己添加一条入站消息。观察阶段不得拉起窗口或写入内容。随后由测试程序模拟用户还原此窗口，确认连续两次读到相同的新气泡，旧发送凭据仍被拒绝。

```powershell
cargo test --locked --manifest-path bridges/wecom-local-bridge/native/wecom-uia/Cargo.toml wpf_window_smoke -- --ignored --show-output --test-threads=1
```
