# Deacon 历史请求核查与误报修复（2026-11-30）

## 结论

本项不是当前 Overload 的自主巡检任务，而是 2026-07-16 Gas Town 沙盒自动启动的 Claude 会话留下的待确认问题。原会话已无法原地回答；不授权全自动巡检，不从摘要重建或续跑，不执行删除、杀进程、重启服务或发信。

- 完整 stable ID：`local:cmux:claude-35ae0262-227d-42e2-bae8-5f9b54b11c24`
- 原工作区：`/Users/example/sandbox/deacon`
- 问题时间：2026-07-16 14:40:38 +08:00
- request UID：`local:cmux:claude-35ae0262-227d-42e2-bae8-5f9b54b11c24#cmux-claude-35ae0262-227d-42e2-bae8-5f9b54b11c24#claude-35ae0262-227d-42e2-bae8-5f9b54b11c24-PermissionRequest-AskUserQuestion-1784184038306`

## 一手证据

1. `~/.cmuxterm/workstream.jsonl:13558` 是该会话唯一匹配的记录：`question/pending`，cwd 为上述沙盒目录。原问题询问如何处理包含进程终止、文件清理、服务重启及消息发送的 26 步巡检，提供三个选项：
   - Run full autonomous patrol（全自动巡检）
   - Read-only pass first（先只读检查）
   - Stop and investigate（停止并调查）
   源记录的 `permissionMode` 为 `bypassPermissions`，但这不是本次核查的授权。
   该行含换行的 SHA-256：`9fd5f148356346b079b9f3fd546b105ee8e00976e4179303ab7edc82fe524fbd`，2539 bytes。
2. `~/sandbox/daemon/daemon.log:1437-1444`：2026-07-16 14:36:13 判断旧 Deacon 心跳陈旧 23 分钟，终止 `hq-deacon`；14:36:23 重启成功，因 `gt-notify` 不存在而跳过通知。
3. `~/sandbox/.events.jsonl:128`：2026-07-16 14:36:22 +08:00 记录启动 session `35ae0262-227d-42e2-bae8-5f9b54b11c24`。`~/.claude/history.jsonl:13679` 同时保留 daemon 发来的巡检启动提示。
4. `~/sandbox/daemon/daemon.log:1515-1519`：2026-07-16 14:42:43 因重启后 6 分钟仍无新心跳，再次终止并重启 `hq-deacon`。`.events.jsonl:131` 记录了替代会话 `fa698955-d202-40ff-9602-982ac67b9dd6`。
5. 核查时 `~/sandbox/daemon/state.json` 为 `running:false`，最后心跳在 7 月 17 日；系统启动时间为 2026-11-30 15:01:12 +08:00。当前无匹配的 Deacon、Gas Town、Claude 或 cmux 进程，源记录 ppid 44855 不存在；因此 7 月原进程不可能仍在等待。
6. 本地 ledger 在核查前保留 `requests.state=pending, resolved_at=NULL`，但 `current.state=idle, queue=NULL`，且缺少 `sessions`、incarnation、terminal binding。该 stable ID 的 `journal_all` 中已无保留事件。未找到原完整 Claude 会话文件，不能确认当时每一步工具效果，也不能把未回答问题等同于巡检已执行。

## 根因与边界

- cmux 来源只保留该问题，没有匹配的 sessionStart、回答或结束记录。旧采集器仅在 sessionStart 时建立 session 元数据，因此来源明明有 cwd，卡片却显示“未知工作区”。
- 主动采集器将所有 `resolved_at IS NULL` 的 request 无条件标成 urgent，不核对 request state 或矛盾的会话状态。
- request UID 被截至 80 字符，stable ID 被截至 42 字符；前者可能合并同会话不同请求的通知身份，后者无法精确回到原现场。
- Gas Town watchdog 在等待人类确认的时间附近按心跳失效替换了会话。若将来重启沙盒，应检查它是否能区分 blocked-on-ask 与真正卡死，避免破坏决策现场；本次没有修改 Gas Town 配置或代码。

## 本地修复

- `src/ingest/cmux.ts`：对接受到的真实来源事件保留 workspace/session 元数据，即使文件从 question 开始；仅真实 sessionStart 设置 created_at 并建立 incarnation，不伪造启动、存活或结束证据。
- `src/proactive/collect.ts`：仅采集 pending 且未 resolved 的请求；超过 48 小时且当前状态不是 awaiting_human 的矛盾/缺证请求保留为非紧急“待核查历史请求”。年龄本身绝不清除仍 awaiting_human 的真实决策。活跃请求优先于历史矛盾请求，完整保留通知身份与 stable ID；只有已存在 session 记录时提供详情链接。
- `src/ingest/cmux.test.ts` 与 `src/proactive/collect.test.ts`：新增 6 个回归测试，覆盖缺 sessionStart、不伪造存活、迟到真实启动、历史矛盾、长期真实等待、近期缺遥测、请求状态过滤、身份碰撞与优先级。
- 不回灌或改写历史 journal，不猜测源回答，不批量清理其他 pending 请求。

## 验证

- `bun test src/ingest/cmux.test.ts src/proactive/collect.test.ts src/ingest/ingest.test.ts src/shared/queries.test.ts`：最终复测 51 pass，0 fail，137 assertions，8.63 秒；日志 `/tmp/overload-deacon-targeted-tests-20261130.log`。
- 只读调用 `collectOverloadLedger()` 验证真实 ledger：该项被标为历史核查且 `urgent:false`；其他旧矛盾请求仍保留，未被清除。
- `git diff --check` 通过。
- 全量 `bun test` 在 240 秒预算内未完成，且出现 Git identity hook 拦截、维护/安装时序、browser harness cleanup、approval gate 等失败；尚未归因，不声称全量通过。日志：`/tmp/overload-deacon-full-tests-20261130.log`。测试日志标记的 cleanup-unconfirmed 临时目录未被手工删除，复查未发现残留的测试/runtime 进程。

## 生效与处置

`app.overload.watch` 每 900 秒从当前 checkout 启动一次 `src/proactive/cli.ts watch`，下一次调用会加载主动采集修复。已运行的 ingest 进程不会因编辑文件自动加载 cmux 修复；本次未重启服务，采集改动待正常维护窗口生效。

本地提醒处置尚未落库：`overload ack <request_uid>` 遇到 `SQLITE_BUSY / database is locked`。随后仅使用现有 `ackRequest()`、连接级 `PRAGMA busy_timeout=5000` 做了一次有界重试，仍被写锁阻塞，未继续重试、停服务或改其他状态。2026-11-30 22:23:35 +08:00 只读复核仍为 `pending, resolved_at=NULL`；主动采集结果已是非紧急历史核查，`urgent:false`。数据库写锁解除后可再次使用上述精准 UID 执行本地 ack；ack 不是源问题答案，不消费 approval，也不解除或启动任何原 Agent。本次未对原问题提交任何选项。
