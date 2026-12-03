# Overload 2.0 决策会 200 页蓝皮书缺口修复与端到端闭环方案

- **日期**：2026-12-03
- **基线分支**：`master`（模块与单测层 ~80%–85% 就绪，生产运行时端到端闭环 ~55%–65%）
- **总体目标**：按 `P0 -> P1 -> P2 -> P3` 四级优先级完成接缝缝合、系统不变量纠偏、未实现项补齐、旧代码清退与全仓测试归零，将生产运行时端到端闭环率提升至 **90%+**，并通过独立对抗式 `@verifier` 验收。

---

## 一、优先级分级与修复路线图

### P0：核心主链路接缝缝合与鉴权安全闭环（立即阻断项）

| 编号 | 缺口定位 | 根因诊断 | 修复动作 | 负责单元 |
| --- | --- | --- | --- | --- |
| **P0-1** | `src/web/static/v2/boot.js` (L267–L273) | 审批按钮与键盘快捷键仅修改前端内存状态，从未发起 `POST /api/v2/focus/decide` 请求 | 在 `api-client.js` 封装 `decideFocusItem` 并接入 `boot.js` 拍板按钮与快捷键链路；支持乐观更新 + 失败回滚与服务端状态重拉 | `@web-plane` |
| **P0-2** | `src/web/v2-api-routes.ts` (L487–L494) | 查询记忆时硬编码传入非法 `resource = "core"`，而 `memory-markdown.ts` 仅允许 6 种法定资源名 | 对齐 `memory-markdown.ts` 法定 6 资源集合；支持 `?resource=<valid>` 精确读取，默认无参时聚合 6 类记忆资源摘要或读取权威默认资源 | `@web-plane` |
| **P0-3** | `src/web/server.ts` (L468–L489) | `/takeover/:handle` WebSocket 升级分支绕过了操作员会话与票据鉴权 | 在 `server.upgrade(req)` 之前强制执行操作员 Cookie 会话或一次性票据验证；未授权一律返回 `401 Unauthorized` 拒绝升级 | `@web-plane` |
| **P0-4** | `src/adapters/service-lifecycle-bridge.ts` (L92–L140) & `feishu.ts` | 回流卡片被 `JSON.stringify` 当纯文本发且深链未调用 `issueExchangeTicket`（生产 0 调用） | `ChannelOutbound` 扩展可选 `card` 结构化载荷；`feishu.ts` 识别 CardKit 2.0 载荷走 `interactive` 卡片发送（守住 28 KB 预算）；深链统一走 `issueExchangeTicket` 签发 HMAC 票据 | `@runtime-core` + `@feishu-plane` |
| **P0-5** | `src/adapters/service.ts` (L133) | 调用 `this.planStaleRecoveries(now)` 后直接丢弃返回值，两极僵死自愈未实际生效 | 消费 `StaleRecoveryPlan` 返回值：执行静默重试、僵死进程组终止（`cancelSessionProcessGroupOp`）、状态降级/升级通知与防抖落库 | `@runtime-core` |

### P1：飞书 M0/M1 卡片闭环、系统不变量纠偏与测试套件修复

| 编号 | 缺口定位 | 根因诊断 | 修复动作 | 负责单元 |
| --- | --- | --- | --- | --- |
| **P1-1** | `feishu-thread-tx.ts` / `cards-v2.ts` / `feishu.ts` | `spawnTopicThreadTx`、`buildSecurityGateCardV2`、`buildMutationReceiptCardV2` 均为 0 生产调用；未接通一键撤回与门禁新回调 | 在话题根消息分流、高危门禁请求、状态变更回执主路径实装上述三项能力；在 `feishu.ts` 卡片回调路由接通 `message-recaller` 撤回与门禁批准/拒绝回调 | `@feishu-plane` |
| **P1-2** | `src/adapters/pi-broker.ts` (L124) | 虽已移除 Shell，但默认挂载了 14 个工具，偏离蓝皮书 6 工具白名单约束 | 将默认暴露工具严格收敛至蓝皮书 6 工具白名单（仅允许显式受控测试参数扩展） | `@runtime-core` |
| **P1-3** | `src/shared/sqlite.ts` (L106) & `src/cli/doctor.ts` (L38) | `sqlite.ts` 部分路径忽略自定义状态目录；`doctor.ts` 遗漏 `app.overload.feishu` 守护检查 | 统一尊重自定义 `stateDir` / 环境变量；在 `doctor.ts` 补齐 `feishu` launchd 守护与配置自检项 | `@runtime-core` |
| **P1-4** | `test/**` 历史套件（58 fail / 2 errors） | 旧 `control_works` 测试夹具列数未同步 12 表 schema；测试内临时 Git 仓库触发宿主身份钩子拦截 | 同步旧测试夹具表结构辅助函数，为临时测试 Git 仓库补充局部 `user.name`/`user.email` 与钩子隔离（严禁删改或弱化业务断言） | `@qa-and-eval` |

### P2：蓝皮书明确未实现能力与实机验收底座补齐

| 编号 | 缺口定位 | 根因诊断 | 修复动作 | 负责单元 |
| --- | --- | --- | --- | --- |
| **P2-1** | `src/adapters/feishu-config.ts` (L148) & `feishu.ts` | User OAuth 历史消息平面仅存未调用辅助函数，无 10 分钟后台自刷新 | 接入 OAuth token 10 分钟周期检测与静默刷新定时器（支持优雅停机清理），接通受控历史消息读取平面 | `@feishu-plane` |
| **P2-2** | `src/adapters/feishu.ts` (L326–L328) | 业务群非直呼消息直接 `return;`，旁听材料池与 VIP 信号未落库 | 对已授权业务群非 @ 消息执行轻量旁听沉淀与 VIP 信号提取落库（严格服从五道主动打断闸门，不制造群噪音） | `@feishu-plane` |
| **P2-3** | `src/adapters/feishu-router.ts` / `feishu.ts` | 缺少飞书 `/manager` 与 `triage_now` 交互指令闭环 | 在零 Token 意图路由与卡片动作中补齐 `/manager` 管理概览/接管深链与 `triage_now` 立即分诊触发 | `@feishu-plane` |
| **P2-4** | `P.195` 健康度仪表盘（Web V2） | 缺少蓝皮书 `P.195` 定义的系统健康度与治理度量聚合看板 | 在 `v2-api-routes.ts` 暴露实时健康度与治理指标，并在现有 Web V2 9 文件外壳内的治理视图完成渲染（零 `Q1–Q5` 泄露） | `@web-plane` |
| **P2-5** | `eval/e2e-feishu-checklist.ts` | 缺少十场景端到端验收脚本 | 新建 `eval/e2e-feishu-checklist.ts`，覆盖蓝皮书飞书十场景契约自检（`--dry-run`）与真实凭据实机打点（`--live`）双模式 | `@qa-and-eval` |

### P3：历史包袱与裁决旧代码清退

| 编号 | 缺口定位 | 根因诊断 | 修复动作 | 负责单元 |
| --- | --- | --- | --- | --- |
| **P3-1** | `src/web/proactive-routes.ts` 等未挂载旧路由 | `src/web/` 残留未在 `server.ts` 挂载的历史路由代码 | 核查全仓引用后清退孤立未挂载旧路由及其废弃测试，保持 Web 平面纯净 | `@web-plane` |
| **P3-2** | `src/proactive/{evidence-broker,capabilities,actions,collect}.ts` | 仍残留 `lark-cli` 外部二进制子进程调用 | 清退 `lark-cli` 子进程硬依赖，统一迁移至原生 `@larksuiteoapi/node-sdk` / 内部端口适配与受控降级 | `@runtime-core` |

---

## 二、Swarm 并行切分与文件隔离矩阵（零交集契约）

为确保并行开发无合并冲突，采用 **4 个隔离 `@worker` + 1 个独立对抗式 `@verifier`** 拓扑：

1. **`@web-plane`**：独占 `src/web/**`、`test/l3a-*.test.ts`、`test/w3b-web-wiring.test.ts`。
2. **`@feishu-plane`**：独占 `src/adapters/{feishu*,cards-v2,card-budget,card-types,message-recaller,outcome-return}*`、`test/{l1-feishu-primitives,l2a-feishu-tx,l2a-outcome-recall,w3b-feishu-wiring}.test.ts`。
3. **`@runtime-core`**：独占 `src/adapters/{types,service,service-*,pi-broker,daemon}*`、`src/shared/sqlite.ts`、`src/cli/doctor*`、`src/proactive/**`、`test/{l1-storage-config,l2a-coordinator-recovery,l4-system-invariants}.test.ts`。
4. **`@qa-and-eval`**：独占 `eval/**` 及历史非 V2 测试夹具修复（`test/{harness,fixtures,lib,manage-*,ext-*,context-*,audit*,cli-*}`）。
5. **`@verifier`**：所有 Worker 完工后独立介入，审查 `git status` / `git diff` 越界情况、核查测试断言未被删改弱化、复核 5 项 Non-Goals / Web 9 文件外壳 / `GET /` 零 `Set-Cookie` / 28 KB 卡片预算等硬性不变量，并运行全量 `bun test` 与 `bun eval/e2e-feishu-checklist.ts --dry-run`。

### 跨模块接口约定（预先锁定）
- **飞书结构化卡片发送契约**：`@runtime-core` 在 `src/adapters/types.ts` 的 `ChannelOutbound` 增加可选字段 `readonly card?: Record<string, unknown>`，并在 `service-lifecycle-bridge.ts` 同时传入 `card: req.card` 与可读摘要 `text`；`@feishu-plane` 在 `feishu.ts` 的 `send(outbound)` 中优先检测 `(outbound as { card?: Record<string, unknown> }).card`（并兼容解析合法的 CardKit 2.0 JSON 字符串）走 `interactive` 卡片消息发送与 28 KB 预算校验。
- **HMAC 一次性票据深链契约**：`@runtime-core` 在 `service-lifecycle-bridge.ts` 只读导入 `src/web/auth-tickets.ts` 的 `issueExchangeTicket` 生成带票据参数的 Web 跳转深链；`@web-plane` 保持 `issueExchangeTicket` 导出签名向后兼容。
