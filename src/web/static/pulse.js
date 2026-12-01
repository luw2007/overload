(() => {
  const pad2 = n => String(n ?? 0).padStart(2, '0');
  const VALID_TABS = new Set(['overview', 'memory', 'topics', 'goals', 'upcoming', 'outcomes', 'settings']);
  const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const GOAL_CATEGORIES = [
    ['productivity', '效率与工程 (productivity)'],
    ['career', '职业与业务 (career)'],
    ['finance', '投研与财务 (finance)'],
    ['interests', '学习与探索 (interests)'],
    ['health', '身心健康 (health)'],
    ['relationships', '关系协作 (relationships)'],
    ['custom', '自定义 (custom)'],
  ];

  function uid(prefix = 'id') {
    const raw = typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
    return `${prefix}-${raw}`;
  }

  function slugId(prefix, title) {
    const base = String(title || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32);
    return `${base || prefix}-${uid('').slice(1, 7)}`;
  }

  function localIsoFromInput(value) {
    const d = value ? new Date(value) : new Date(Date.now() + 3600_000);
    if (!Number.isFinite(d.getTime())) return new Date(Date.now() + 3600_000).toISOString();
    const offMin = -d.getTimezoneOffset();
    const sign = offMin >= 0 ? '+' : '-';
    const abs = Math.abs(offMin);
    const hh = pad2(Math.floor(abs / 60));
    const mm = pad2(abs % 60);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}${sign}${hh}:${mm}`;
  }

  function defaultOnceLocalInput() {
    const d = new Date(Date.now() + 3600_000);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function defaultBrowserTimeZone() {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Singapore';
    } catch {
      return 'Asia/Singapore';
    }
  }

  function statusTone(status) {
    if (['healthy', 'done', 'completed', 'succeeded', 'running', 'active'].includes(status)) return 'green';
    if (['failed', 'error', 'rejected', 'cancelled'].includes(status)) return 'red';
    if (['waiting_approval', 'retry_wait', 'blocked', 'uncertain', 'pending', 'paused'].includes(status)) return 'yellow';
    return 'blue';
  }

  function formatSchedule(schedule) {
    if (!schedule) return '—';
    switch (schedule.kind) {
      case 'once':
        return `单次 · ${String(schedule.at || '').slice(0, 16).replace('T', ' ')}`;
      case 'daily':
        return `每天 ${schedule.time}`;
      case 'weekly':
        return `每周 ${(schedule.days || []).map(d => WEEKDAY_LABELS[d] ?? d).join('、')} ${schedule.time}`;
      case 'monthly':
        return `每月 ${schedule.day} 日 ${schedule.time}`;
      case 'yearly':
        return `每年 ${schedule.month}/${schedule.day} ${schedule.time}`;
      default:
        return schedule.kind;
    }
  }

  const putJson = (ctx, path, body) =>
    ctx.fetchJson(path, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  const patchJson = (ctx, path, body) =>
    ctx.fetchJson(path, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  function renderMetrics(data, e) {
    const r = data.modelRouting || {};
    const pa = data.personalAgent || {};
    const activeTopics = (pa.topics || []).filter(t => !t.archived).length;
    const activeGoals = (pa.goals?.items || []).filter(g => g.status === 'active').length;
    const activeUpcoming = (pa.upcoming?.items || []).filter(i => i.status === 'active').length;
    const unreadEvents = (pa.coordinatorEvents || []).filter(ev => !ev.acknowledged).length;
    const pendingApprovals = (data.approvals || []).filter(a => a.status === 'pending').length;
    const paused = Boolean(data.paused);
    const lastAt = data.lastPulse?.at ? new Date(data.lastPulse.at).toLocaleTimeString('en-GB', { hour12: false }) : '尚未巡检';
    const items = [
      ['调度引擎', paused ? '已暂停' : '运行中', `最近心跳 ${e(lastAt)} · 今日 ${e(data.dailyRuns ?? 0)} 次`],
      ['专题与目标', `${activeTopics} / ${activeGoals}`, `${activeTopics} 个活跃专题 · ${activeGoals} 项推进目标`],
      ['定时与自主任务', String(activeUpcoming), '到点自动拉起 Worker 或提醒'],
      ['主动回流动态', String(unreadEvents), unreadEvents ? '点击「结果回流」审阅' : '全部动态已读'],
      ['高配额度 / Outbox', `${r.highCallsUsed ?? 0}/${r.maxHighCallsPerDay ?? 24}`, pendingApprovals ? `${pendingApprovals} 项待 Decide 拍板` : '无待审外部副作用'],
    ];
    return `<div class="metrics pulse-metrics">${items
      .map(([label, val, detail]) => `<div class="metric"><div class="metric-label">${e(label)}</div><div class="metric-value">${e(val)}</div><div class="metric-detail">${detail}</div></div>`)
      .join('')}</div>`;
  }

  function renderApprovalsSection(approvals, e) {
    const list = approvals || [];
    if (!list.length) return '';
    const pending = list.filter(a => a.status === 'pending');
    const recent = list.filter(a => a.status !== 'pending').slice(0, 6);
    const rows = [...pending, ...recent].map(a => {
      const tone = statusTone(a.status);
      const itemId = a.decisionItemId || `proactive:${a.id}`;
      const actionLink = a.status === 'pending'
        ? `<a class="pulse-link-btn" href="/decide?item=${encodeURIComponent(itemId)}" data-nav-item="${e(itemId)}">前往 Decide 拍板 ↗</a>`
        : `<span class="badge">${e(a.status)}</span>`;
      return `<div class="row pulse-row">
        <div><span class="dot ${tone}"></span></div>
        <div class="pulse-row-main">
          <div class="row-title">
            <strong>${e(a.action?.kind || 'outbox')}</strong>
            <span class="mono muted">digest ${e(String(a.digest || '').slice(0, 14))}… · task ${e(String(a.taskId || '').slice(0, 8))}</span>
          </div>
          <div class="row-note"><code>${e(JSON.stringify(a.action?.payload || {}))}</code></div>
        </div>
        <div class="actions">${actionLink}</div>
      </div>`;
    }).join('');
    return `<section aria-label="Outbox 门禁投影">
      <div class="section-heading">
        <h2>Outbox 外部副作用门禁</h2>
        <small>${pending.length} 项待决 · 统一由 Decide Now 与飞书卡片双向闭环</small>
      </div>
      <div class="list">${rows}</div>
    </section>`;
  }

  function renderTasksSection(tasks, e, empty) {
    const rows = (tasks || []).slice(0, 40).map(t => {
      const tone = statusTone(t.status);
      const routeBadge = t.modelRoute?.difficulty ? `<span class="badge">${e(t.modelRoute.difficulty)}</span>` : '';
      const catBadge = `<span class="badge">${e(t.category || 'general')}</span>`;
      const canRetry = ['failed', 'blocked', 'retry_wait'].includes(t.status);
      const canCancel = ['inbox', 'ready', 'running', 'retry_wait', 'waiting_approval'].includes(t.status);
      return `<div class="row pulse-row" data-proactive-task="${e(t.id)}">
        <div><span class="dot ${tone}"></span></div>
        <div class="pulse-row-main">
          <div class="row-title">
            <button type="button" class="text-button" data-action="pulse-task-detail" data-id="${e(t.id)}">${e(t.title)}</button>
            ${catBadge}
            <span class="badge">${e(t.status)}</span>
            ${routeBadge}
          </div>
          <div class="row-note">${e(String(t.description || '').slice(0, 180))}${t.error ? ` · 错误: ${e(t.error)}` : ''}</div>
        </div>
        <div class="actions">
          <button type="button" data-action="pulse-task-detail" data-id="${e(t.id)}">详情</button>
          ${canRetry ? `<button type="button" data-action="pulse-task-retry" data-id="${e(t.id)}">重试</button>` : ''}
          ${canCancel ? `<button type="button" data-action="pulse-task-cancel" data-id="${e(t.id)}">取消</button>` : ''}
        </div>
      </div>`;
    }).join('');

    return `<section aria-label="主动任务队列">
      <div class="section-heading">
        <h2>主动任务队列 (DAG · Native Pi / Orchestrator)</h2>
        <small>代码工作区任务走原生 pi-broker，仓库 PR 流程自动委派 Orchestrator</small>
      </div>
      <form id="pulse-task-form" class="pulse-create-form">
        <input name="title" placeholder="任务标题（如：核查今日投研阻塞项）" required aria-label="任务标题">
        <input name="description" placeholder="任务指令与边界说明" required aria-label="任务说明">
        <select name="category" aria-label="执行引擎类别">
          <option value="general">研究/分析 (general)</option>
          <option value="code">代码工作区 (pi-broker)</option>
          <option value="orchestrator">仓库变更 (orchestrator)</option>
        </select>
        <select name="difficulty" aria-label="模型路由">
          <option value="">自动路由</option>
          <option value="routine">routine</option>
          <option value="complex">complex</option>
        </select>
        <button type="submit" class="primary">派发任务</button>
      </form>
      <div class="list">${rows || empty('当前暂无主动任务。')}</div>
    </section>`;
  }

  function renderSourcesAndObservations(data, e, empty) {
    const sources = data.sources || [];
    const obs = (data.observations || []).slice(0, 20);
    const sourceRows = sources.length
      ? `<div class="pulse-source-grid">${sources.map(s => `<div class="pulse-source-card">
          <div class="pulse-source-head"><span class="dot ${statusTone(s.status)}"></span><strong>${e(s.source)}</strong><span class="badge">${e(s.status)}</span></div>
          <div class="meta">${e(s.error || s.details || (s.lastSuccessAt ? new Date(s.lastSuccessAt).toLocaleString() : '就绪'))}</div>
        </div>`).join('')}</div>`
      : empty('尚无感知采集记录，可点击上方「立即执行 Pulse」或「仅采集信号」。');

    const obsRows = obs.length
      ? `<div class="list">${obs.map(o => `<div class="row pulse-row">
          <div><span class="dot ${o.metadata?.urgent ? 'yellow' : 'blue'}"></span></div>
          <div class="pulse-row-main">
            <div class="row-title"><span class="badge">${e(o.source)}</span><strong>${e(o.title)}</strong><span class="mono muted">${e(String(o.occurredAt || '').slice(0, 16))}</span></div>
            <div class="row-note">${e(String(o.body || '').slice(0, 200))}${o.url ? ` · <a href="${e(o.url)}" target="_blank" rel="noopener noreferrer">↗ 原文</a>` : ''}</div>
          </div>
          ${o.source === 'messages' ? `<div class="actions">
            <button type="button" data-action="pulse-message-filter-chat" data-id="${e(o.id)}" ${!o.metadata?.chatId || ['p2p', 'dm', 'private', 'direct'].includes(String(o.metadata?.chatType || '').toLowerCase()) ? 'disabled title="缺少群 ID 或为私聊；可用相似内容屏蔽"' : ''}>屏蔽此群</button>
            <button type="button" data-action="pulse-message-filter-similar" data-id="${e(o.id)}">屏蔽相似内容</button>
          </div>` : ''}
        </div>`).join('')}</div>`
      : empty('暂无外部观测记录。');

    return `<section aria-label="数据源健康度">
        <div class="section-heading"><h2>感知源健康度</h2><small>仅采集外部高信噪比增量，不重复推送 Overload 内部 q1/q5 告警</small></div>
        ${sourceRows}
      </section>
      <section aria-label="近期观测记录">
        <div class="section-heading"><h2>近期高信噪比观测</h2><small>最近 ${obs.length} 条记录</small></div>
        ${obsRows}
      </section>`;
  }

  function renderMemoryTab(data, ctx) {
    const { e, empty, formatTime } = ctx;
    const core = data.personalAgent?.coreMemory;
    if (!core) return empty('尚未加载个人记忆文档。');
    const specs = [
      {
        key: 'profile',
        doc: core.profile,
        heading: 'Owner Profile · 个人偏好与沟通契约',
        hint: '每次主动任务与专题推理都会自动注入（如语言偏好、决策颗粒度、关注重点）。飞书指令：/memory profile',
        placeholder: '# Owner Profile\n- 默认使用简体中文，结论先行\n- 非阻塞小事自主闭环，外部副作用走 Decide 门禁',
      },
      {
        key: 'soul',
        doc: core.soul,
        heading: 'SOUL · 超级智能体人格与行事准则',
        hint: '约束 Agent 主动思考风格、风险边界与打扰克制原则。飞书指令：/memory soul',
        placeholder: '# Assistant Persona\n- 保持客观敏锐、少说套话，发现矛盾或过时假设直接指出',
      },
      {
        key: 'memory',
        doc: core.memory,
        heading: 'MEMORY · 跨会话长期事实记忆',
        hint: '沉淀跨项目背景、关键人脉、架构演进结论与经验。飞书指令：/memory memory 或 /memory append memory <内容>',
        placeholder: '# Long-Term Memory\n- 记录需要长期保留的事实与上下文…',
      },
    ];

    return `<section aria-label="个人记忆库">
      <div class="section-heading">
        <h2>CAS 版本受控记忆库 (Profile / Soul / Memory)</h2>
        <small>所有读写均受 expectedRevision 乐观锁与字节上限保护，防止并发覆盖</small>
      </div>
      <div>
        ${specs.map(({ key, doc, heading, hint, placeholder }) => {
          if (!doc) return '';
          const locked = doc.agentWrites === 'disabled';
          return `<article class="pulse-doc-card" data-memory-doc="${e(doc.resource)}/${e(doc.id)}">
            <div class="pulse-doc-head">
              <div>
                <h3>${e(heading)}</h3>
                <div class="meta">${e(hint)}</div>
              </div>
              <div class="actions">
                <span class="badge mono">r${e(doc.revision)} · ${e(doc.bytes)}/${e(doc.maxBytes)}B</span>
                <span class="badge">${locked ? '仅人工只读锁定' : '允许 Agent 沉淀'}</span>
                <button type="button" data-action="pulse-memory-toggle-lock" data-id="${e(`${doc.resource}/${doc.id}`)}" data-revision="${e(doc.revision)}" data-next="${locked ? 'enabled' : 'disabled'}">${locked ? '解除 Agent 写锁' : '锁定仅人工可改'}</button>
              </div>
            </div>
            <form id="pulse-memory-form-${e(key)}" data-resource="${e(doc.resource)}" data-doc-id="${e(doc.id)}" data-revision="${e(doc.revision)}">
              <label class="meta">一句话摘要（可选，最多 240B）
                <input type="text" name="summary" value="${e(doc.summary || '')}" placeholder="简短摘要，便于快速索引">
              </label>
              <textarea name="text" rows="8" placeholder="${e(placeholder)}">${e(doc.text || '')}</textarea>
              <div class="pulse-form-foot">
                <button type="submit" class="primary">保存文档 (CAS r${e(doc.revision)})</button>
                <span class="meta">最后更新：${e(formatTime(doc.updatedAt))}</span>
              </div>
            </form>
          </article>`;
        }).join('')}
      </div>
    </section>`;
  }

  function renderTopicsTab(data, ctx) {
    const { e, empty, formatTime } = ctx;
    const topics = data.personalAgent?.topics || [];
    const active = topics.filter(t => !t.archived);
    const archived = topics.filter(t => t.archived);

    const renderTopicRow = t => {
      const status = t.archived ? 'archived' : (t.currentTaskStatus || 'idle');
      const tone = t.archived ? 'blue' : statusTone(status);
      return `<div class="row pulse-row" data-topic-id="${e(t.id)}">
        <div><span class="dot ${tone}"></span></div>
        <div class="pulse-row-main">
          <div class="row-title">
            <button type="button" class="text-button" data-action="pulse-topic-detail" data-id="${e(t.id)}"><strong>${e(t.title)}</strong></button>
            <span class="badge mono">${e(t.id)}</span>
            <span class="badge mono">r${e(t.revision)}</span>
            <span class="badge">${t.archived ? '已归档' : `任务: ${e(status)}`}</span>
          </div>
          <div class="row-note">${e(t.summary || '点击「详情与笔记」查看专题沉淀文档或继续追问推进')} · 更新于 ${e(formatTime(t.updatedAt))}</div>
        </div>
        <div class="actions">
          <button type="button" data-action="pulse-topic-detail" data-id="${e(t.id)}">详情与笔记</button>
          ${t.currentTaskId ? `<button type="button" data-action="pulse-task-detail" data-id="${e(t.currentTaskId)}">Worker 记录</button>` : ''}
          <button type="button" data-action="pulse-topic-archive" data-id="${e(t.id)}" data-revision="${e(t.revision)}" data-archived="${t.archived ? 'false' : 'true'}">${t.archived ? '恢复归档' : '归档'}</button>
        </div>
      </div>`;
    };

    return `<section aria-label="专题委派">
      <div class="section-heading">
        <h2>专题委派与持续研究 (Topics & Isolated Workers)</h2>
        <small>每个专题拥有独立隔离的 CAS 笔记文档，Worker 完成后通过 Return Path 自动回流 · 飞书指令：/topics</small>
      </div>
      <form id="pulse-topic-form" class="pulse-stack-form">
        <div class="pulse-form-row">
          <label>专题标题（最多 80 字）
            <input type="text" name="title" maxlength="80" placeholder="例如：Q4 港美股算力链深度跟踪" required>
          </label>
          <label>Worker 执行引擎
            <select name="category">
              <option value="general">研究与综合分析 (general)</option>
              <option value="code">代码探索与验证 (pi-broker)</option>
              <option value="orchestrator">仓库级变更 (orchestrator)</option>
            </select>
          </label>
        </div>
        <label>首轮委派指令
          <textarea name="task" rows="3" placeholder="详细描述要调查、对比或产出的内容；Worker 会自动读取个人偏好并将结论沉淀进该专题笔记…" required></textarea>
        </label>
        <div><button type="submit" class="primary">创建专题并委派 Worker</button></div>
      </form>
      <div class="list">${active.map(renderTopicRow).join('') || empty('暂无活跃专题，可在上方创建并派发给后台 Worker。')}</div>
      ${archived.length ? `<details style="margin-top:16px"><summary class="meta">已归档专题 (${archived.length})</summary><div class="list" style="margin-top:10px">${archived.map(renderTopicRow).join('')}</div></details>` : ''}
    </section>`;
  }

  function renderGoalsTab(data, ctx) {
    const { e, empty, formatTime } = ctx;
    const goalsState = data.personalAgent?.goals || { revision: '1', items: [], error: null };
    const goals = goalsState.items || [];

    const errorBanner = goalsState.error
      ? `<div class="error-line" role="alert">GOALS 文档解析异常（已阻止自动覆盖）：${e(goalsState.error)}</div>`
      : '';

    const cards = goals.map(g => {
      const total = (g.steps || []).length;
      const done = (g.steps || []).filter(s => s.done).length;
      const pct = total ? Math.round((done / total) * 100) : (g.status === 'completed' ? 100 : 0);
      const stepsHtml = (g.steps || []).map(s => `<div class="pulse-step-row">
        <button type="button" class="pulse-step-toggle ${s.done ? 'pulse-step-done' : ''}" data-action="pulse-goal-step-toggle" data-id="${e(g.id)}" data-step-id="${e(s.id)}">
          <span class="mono">${s.done ? '[✓]' : '[ ]'}</span>
          <span>${e(s.title)}</span>
        </button>
        <button type="button" class="text-button muted" data-action="pulse-goal-step-del" data-id="${e(g.id)}" data-step-id="${e(s.id)}" aria-label="删除步骤">移除</button>
      </div>`).join('');

      return `<article class="pulse-goal-card" data-goal-id="${e(g.id)}">
        <div class="pulse-doc-head">
          <div>
            <div class="row-title">
              <span class="dot ${statusTone(g.status)}"></span>
              <strong>${e(g.title)}</strong>
              <span class="badge">${e(g.category || 'productivity')}</span>
              <span class="badge">${e(g.status)}</span>
              <span class="badge mono">${done}/${total} 步 (${pct}%)</span>
            </div>
            ${g.description ? `<div class="row-note" style="margin-left:18px">${e(g.description)}</div>` : ''}
          </div>
          <div class="actions">
            ${g.topic_id ? `<button type="button" data-action="pulse-topic-detail" data-id="${e(g.topic_id)}">查看关联专题</button>` : ''}
            <button type="button" data-action="pulse-goal-delegate" data-id="${e(g.id)}">${g.topic_id ? '继续委派推进' : '委派专题推进'}</button>
            ${g.status !== 'completed' ? `<button type="button" data-action="pulse-goal-status" data-id="${e(g.id)}" data-status="completed">标为完成</button>` : ''}
            ${g.status === 'active'
              ? `<button type="button" data-action="pulse-goal-status" data-id="${e(g.id)}" data-status="paused">暂停跟进</button>`
              : `<button type="button" data-action="pulse-goal-status" data-id="${e(g.id)}" data-status="active">恢复活跃</button>`}
            <button type="button" data-action="pulse-goal-delete" data-id="${e(g.id)}">删除</button>
          </div>
        </div>
        <div class="pulse-progress"><span style="width:${pct}%"></span></div>
        <div class="pulse-steps">${stepsHtml || '<span class="meta">暂未拆解执行步骤。</span>'}</div>
        <form id="pulse-goal-step-form-${e(g.id)}" class="pulse-inline-step-form" data-goal-id="${e(g.id)}">
          <input type="text" name="stepTitle" maxlength="160" placeholder="添加下一步具体行动…" required>
          <button type="submit">+ 添加步骤</button>
        </form>
        <div class="meta" style="margin-top:8px">ID: <code>${e(g.id)}</code> · 更新于 ${e(formatTime(g.updated_at))}</div>
      </article>`;
    }).join('');

    return `<section aria-label="目标跟进">
      <div class="section-heading">
        <h2>长期目标与主动跟进 (Goals · r${e(goalsState.revision)})</h2>
        <small>活跃目标超过 7 天无进展将在非免打扰时段温和提醒（全局 3 天冷却防打扰）· 飞书指令：/goals</small>
      </div>
      ${errorBanner}
      <form id="pulse-goal-form" class="pulse-stack-form">
        <div class="pulse-form-row">
          <label>目标标题
            <input type="text" name="title" maxlength="160" placeholder="例如：完成 Overload Personal-Agent 生产化演进" required>
          </label>
          <label>领域分类
            <select name="category">
              ${GOAL_CATEGORIES.map(([val, label]) => `<option value="${e(val)}">${e(label)}</option>`).join('')}
            </select>
          </label>
        </div>
        <label>目标背景与衡量标准（可选）
          <textarea name="description" rows="2" placeholder="成功标准、关键约束或里程碑说明…"></textarea>
        </label>
        <label>初始步骤拆解（可选，每行一步）
          <textarea name="stepsText" rows="3" placeholder="第一步：打通 CAS 记忆与专题隔离\n第二步：接入 Web /pulse 与飞书指令"></textarea>
        </label>
        <div><button type="submit" class="primary">添加个人目标</button></div>
      </form>
      <div>${cards || empty('当前暂无个人目标。')}</div>
    </section>`;
  }

  function renderUpcomingTab(data, ctx) {
    const { e, empty } = ctx;
    const upState = data.personalAgent?.upcoming || { revision: '1', items: [], error: null };
    const items = upState.items || [];
    const tzDefault = defaultBrowserTimeZone();

    const errorBanner = upState.error
      ? `<div class="error-line" role="alert">UPCOMING 文档解析异常（已阻止自动覆盖）：${e(upState.error)}</div>`
      : '';

    const rows = items.map(item => {
      const isTask = item.mode === 'task';
      return `<div class="row pulse-row" data-upcoming-id="${e(item.id)}">
        <div><span class="dot ${statusTone(item.status)}"></span></div>
        <div class="pulse-row-main">
          <div class="row-title">
            <strong>${e(item.title)}</strong>
            <span class="badge">${isTask ? '自主任务 (Worker)' : '主动提醒'}</span>
            <span class="badge">${e(item.status)}</span>
            <span class="badge mono">${e(formatSchedule(item.schedule))} · ${e(item.time_zone)}</span>
          </div>
          <div class="row-note">${e(item.instruction)}</div>
        </div>
        <div class="actions">
          ${item.topic_id ? `<button type="button" data-action="pulse-topic-detail" data-id="${e(item.topic_id)}">关联专题</button>` : ''}
          <button type="button" data-action="pulse-upcoming-run-now" data-id="${e(item.id)}">立即执行</button>
          ${item.status === 'active'
            ? `<button type="button" data-action="pulse-upcoming-status" data-id="${e(item.id)}" data-status="paused">暂停</button>`
            : `<button type="button" data-action="pulse-upcoming-status" data-id="${e(item.id)}" data-status="active">启用</button>`}
          ${item.status !== 'done' ? `<button type="button" data-action="pulse-upcoming-status" data-id="${e(item.id)}" data-status="done">完成</button>` : ''}
          <button type="button" data-action="pulse-upcoming-delete" data-id="${e(item.id)}">删除</button>
        </div>
      </div>`;
    }).join('');

    return `<section aria-label="定时与自主任务">
      <div class="section-heading">
        <h2>定时提醒与自主任务计划 (Upcoming · r${e(upState.revision)})</h2>
        <small>DST 安全墙钟计算 · 36 小时过期防风暴补发 · Claim 幂等去重 · 飞书指令：/upcoming</small>
      </div>
      ${errorBanner}
      <form id="pulse-upcoming-form" class="pulse-stack-form">
        <div class="pulse-form-row">
          <label>任务/提醒标题
            <input type="text" name="title" maxlength="160" placeholder="例如：每日晨间 AI 与市场异动简报" required>
          </label>
          <label>触发动作模式
            <select name="mode">
              <option value="task">自主执行任务（到点自动拉起 Topic Worker）</option>
              <option value="reminder">轻量提醒（仅生成主动通知不跑重任务）</option>
            </select>
          </label>
          <label>周期类型
            <select name="scheduleKind" id="pulse-upcoming-kind">
              <option value="daily">每天 (daily)</option>
              <option value="weekly">每周指定日 (weekly)</option>
              <option value="monthly">每月固定日 (monthly)</option>
              <option value="once">单次定时 (once)</option>
            </select>
          </label>
        </div>
        <div class="pulse-form-row">
          <label data-upcoming-field="time">执行时间 (HH:MM)
            <input type="time" name="time" value="09:00">
          </label>
          <label data-upcoming-field="onceAt" hidden>单次触发时间
            <input type="datetime-local" name="onceAt" value="${e(defaultOnceLocalInput())}">
          </label>
          <label data-upcoming-field="monthlyDay" hidden>每月几号 (1-31)
            <input type="number" name="monthlyDay" min="1" max="31" value="1">
          </label>
          <label>时区 (IANA)
            <input type="text" name="timeZone" value="${e(tzDefault)}" required>
          </label>
        </div>
        <div data-upcoming-field="weeklyDays" hidden>
          <span class="meta">选择每周执行日：</span>
          <div class="pulse-weekdays">
            ${WEEKDAY_LABELS.map((lbl, idx) => `<label><input type="checkbox" name="weekday_${idx}" value="${idx}" ${idx >= 1 && idx <= 5 ? 'checked' : ''}> ${e(lbl)}</label>`).join('')}
          </div>
        </div>
        <label>执行指令 / 提醒内容
          <textarea name="instruction" rows="3" maxlength="2000" placeholder="到点后交给 Topic Worker 执行的具体指令，或提醒正文…" required></textarea>
        </label>
        <div><button type="submit" class="primary">添加定时计划</button></div>
      </form>
      <div class="list">${rows || empty('当前暂无定时提醒或周期性自主任务。')}</div>
    </section>`;
  }

  function renderOutcomesTab(data, ctx) {
    const { e, empty, formatTime } = ctx;
    const events = data.personalAgent?.coordinatorEvents || [];
    const outcomes = data.personalAgent?.outcomes || [];
    const unreadCount = events.filter(ev => !ev.acknowledged).length;

    const eventRows = events.map(ev => `<div class="row pulse-row" data-coordinator-event="${e(ev.id)}">
      <div><span class="dot ${ev.acknowledged ? 'blue' : 'yellow'}"></span></div>
      <div class="pulse-row-main">
        <div class="row-title">
          <strong>${e(ev.title)}</strong>
          <span class="badge">${e(ev.kind)}</span>
          <span class="badge">${ev.acknowledged ? '已读' : '未读'}</span>
          <span class="mono muted">${e(formatTime(ev.createdAt))}</span>
        </div>
        <div class="row-note" style="white-space:pre-wrap">${e(ev.body)}</div>
      </div>
      <div class="actions">
        ${ev.topicId ? `<button type="button" data-action="pulse-topic-detail" data-id="${e(ev.topicId)}">查看专题</button>` : ''}
        ${ev.taskId ? `<button type="button" data-action="pulse-task-detail" data-id="${e(ev.taskId)}">任务详情</button>` : ''}
        ${!ev.acknowledged ? `<button type="button" data-action="pulse-ack-event" data-id="${e(ev.id)}">标为已读</button>` : ''}
      </div>
    </div>`).join('');

    const outcomeRows = outcomes.map(o => `<div class="row pulse-row" data-outcome-task="${e(o.taskId)}">
      <div><span class="dot ${statusTone(o.status)}"></span></div>
      <div class="pulse-row-main">
        <div class="row-title">
          <strong>${e(o.topicTitle)}</strong>
          <span class="badge">${e(o.status)}</span>
          <span class="badge mono">topic: ${e(o.topicId)}</span>
          <span class="mono muted">${e(formatTime(o.deliveredAt))}</span>
        </div>
        <div class="row-note">${e(o.summary)}</div>
      </div>
      <div class="actions">
        <button type="button" data-action="pulse-topic-detail" data-id="${e(o.topicId)}">专题笔记</button>
        <button type="button" data-action="pulse-task-detail" data-id="${e(o.taskId)}">运行记录</button>
      </div>
    </div>`).join('');

    return `<section aria-label="主动动态与通知流">
      <div class="section-heading">
        <h2>Coordinator 主动动态与跟进流 (${unreadCount} 条未读)</h2>
        <div class="actions">
          <button type="button" data-action="pulse-personal-tick">立即执行 Personal Tick</button>
          <button type="button" data-action="pulse-ack-all-events" ${unreadCount ? '' : 'disabled'}>全部标为已读</button>
        </div>
      </div>
      <div class="list">${eventRows || empty('暂无主动回流动态。')}</div>
    </section>
    <section aria-label="Worker 结果回流台账">
      <div class="section-heading">
        <h2>Topic Worker 结果回流台账 (Exactly-Once Return Path)</h2>
        <small>所有已终结专题任务均按幂等键精确投递一次，不丢单、不重复打扰 · 飞书指令：/outcomes</small>
      </div>
      <div class="list">${outcomeRows || empty('暂无已结算的专题 Worker 回流记录。')}</div>
    </section>`;
  }

  function renderMessageFilters(filters, e, empty) {
    return `<section class="review-panel" aria-label="消息屏蔽规则">
      <div class="section-heading"><h2>消息屏蔽规则</h2><small>按群或相似模板持续生效，不是只隐藏单条消息</small></div>
      <p class="meta">在概览的消息记录或飞书提醒卡片中添加。规则同时用于观测、日报和提醒；保留历史，可随时解除。相似内容跨群匹配，但不会自动屏蔽新增紧急风险标记。</p>
      <div class="list">${(filters || []).map(rule => `<div class="row pulse-row">
        <div><span class="dot blue"></span></div>
        <div class="pulse-row-main"><div class="row-title"><span class="badge">${rule.kind === 'chat' ? '按群屏蔽' : '相似内容'}</span><strong>${e(rule.kind === 'chat' ? (rule.chatName || rule.chatId) : String(rule.sample || '').slice(0, 100))}</strong></div>
        <div class="row-note">${rule.kind === 'chat' ? `群 ID：${e(rule.chatId)} · 改名后仍生效（含高优消息）` : `样本：${e(rule.sample)}`}</div></div>
        <div class="actions"><button type="button" data-action="pulse-message-filter-remove" data-id="${e(rule.id)}">解除屏蔽</button></div>
      </div>`).join('') || empty('暂无消息屏蔽规则。')}</div>
    </section>`;
  }

  function renderSettingsTab(cfgPayload, state, e, empty) {
    if (!cfgPayload?.config) return empty('正在加载配置…');
    const c = cfgPayload.config;
    const inv = cfgPayload.investSignals || {};
    const ld = cfgPayload.launchd || {};
    const src = c.sources || {};
    const sourceToggles = [
      ['calendar', '飞书日程 (calendar)'],
      ['messages', '飞书高优消息 (messages)'],
      ['mail', '飞书邮件分拣 (mail)'],
      ['tasks', '飞书待办 (tasks)'],
      ['documents', '近期云文档 (documents)'],
      ['github', 'GitHub 通知 (github)'],
    ];
    return `<form id="pulse-cfg-form" class="pulse-settings-form">
      <section class="review-panel">
        <h2>1. Pulse 巡检周期与免打扰</h2>
        <div class="pulse-fields">
          <label>Pulse 巡检间隔（秒）
            <input id="pulse-pollSeconds" name="pollSeconds" type="number" min="60" max="86400" step="60" value="${e(c.pollSeconds)}" required>
            <span class="pulse-presets">
              <button type="button" data-action="pulse-poll-preset" data-id="300">5m</button>
              <button type="button" data-action="pulse-poll-preset" data-id="900">15m</button>
              <button type="button" data-action="pulse-poll-preset" data-id="1800">30m</button>
              <button type="button" data-action="pulse-poll-preset" data-id="3600">60m</button>
            </span>
          </label>
          <label>每日晨报时间（HH:MM）
            <input name="briefTime" type="time" value="${e(`${pad2(c.briefHour)}:${pad2(c.briefMinute)}`)}" required>
          </label>
          <label>免打扰开始（HH:MM）
            <input name="quietStart" type="time" value="${e(c.quietStart)}" required>
          </label>
          <label>免打扰结束（HH:MM）
            <input name="quietEnd" type="time" value="${e(c.quietEnd)}" required>
          </label>
          <label>每日任务运行上限
            <input name="maxRunsPerDay" type="number" min="1" max="500" value="${e(c.maxRunsPerDay)}" required>
          </label>
          <label>最大并发数（1–4）
            <input name="concurrency" type="number" min="1" max="4" value="${e(c.concurrency)}" required>
          </label>
        </div>
        <label class="pulse-check">
          <input name="applyLaunchd" type="checkbox" checked>
          保存时同步更新本机 <code>app.overload.pulse.plist</code> 周期（当前状态：${ld.pulseInstalled ? '已安装' : '未安装'}${ld.legacyInstalled ? ' · 检测到旧版 watch/brief 待清理' : ''}）
        </label>
      </section>

      <section class="review-panel">
        <h2>2. 外部感知源开关</h2>
        <div class="pulse-checks-grid">
          ${sourceToggles.map(([key, label]) => `<label class="pulse-check"><input type="checkbox" name="src_${key}" ${src[key] !== false ? 'checked' : ''}> ${e(label)}</label>`).join('')}
        </div>
      </section>

      <section class="review-panel">
        <h2>3. 模型路由与推理预算</h2>
        <div class="pulse-fields">
          <label>每日晨报合成模型（留空使用默认）
            <input name="briefModel" type="text" value="${e(c.briefModel || '')}" placeholder="留空 = pi 默认模型">
          </label>
          <label>高配模型每日上限
            <input name="maxHighCallsPerDay" type="number" min="1" max="200" value="${e(c.routing?.maxHighCallsPerDay ?? 24)}" required>
          </label>
          <label>高配验收预留额度
            <input name="highReserve" type="number" min="0" max="200" value="${e(c.routing?.highReserve ?? 6)}" required>
          </label>
        </div>
        <div class="pulse-role-grid">
          ${['routine', 'complex', 'review'].map(role => {
            const entry = c.routing?.[role] || { model: 'group/work', effort: role === 'routine' ? 'medium' : 'xhigh' };
            return `<div class="pulse-role-row">
              <strong>${e(role)}</strong>
              <input name="${role}Model" type="text" value="${e(entry.model)}" required aria-label="${role} model">
              <select name="${role}Effort" aria-label="${role} effort">
                <option value="medium" ${entry.effort === 'medium' ? 'selected' : ''}>medium</option>
                <option value="xhigh" ${entry.effort === 'xhigh' ? 'selected' : ''}>xhigh</option>
              </select>
            </div>`;
          }).join('')}
        </div>
      </section>

      <section class="review-panel">
        <h2>4. A/H 投研信号全局参数（只读规则保留）</h2>
        <div class="pulse-fields">
          <label>信号默认冷却期（小时）
            <input name="investCooldownHours" type="number" min="1" max="168" value="${e(inv.default_cooldown_hours ?? 24)}">
          </label>
          <label>行情新鲜度上限（分钟）
            <input name="investMaxQuoteAgeMinutes" type="number" min="5" max="1440" value="${e(inv.max_quote_age_minutes ?? 30)}">
          </label>
          <label>评估到期提前提醒（天）
            <input name="investAssessmentRemindDays" type="number" min="0" max="30" value="${e(inv.assessment_remind_days ?? 3)}">
          </label>
          <label class="pulse-check">
            <input name="investCheckExpiring" type="checkbox" ${inv.check_expiring_assessments ? 'checked' : ''}>
            开启评估到期提醒
          </label>
        </div>
        <p class="meta">${inv.exists ? `配置文件：${e(inv.path)}（共 ${e(inv.rulesCount)} 条规则，启用 ${e(inv.enabledRulesCount)} 条；仅更新全局阈值）` : '尚未初始化 signals.json，保存不会覆盖规则。'}</p>
      </section>

      <div class="pulse-form-foot">
        <button type="submit" class="primary" ${state.pulseBusy ? 'disabled' : ''}>${state.pulseBusy ? '保存中…' : '保存配置'}</button>
      </div>
    </form>${renderMessageFilters(state.proactive?.messageFilters, e, empty)}`;
  }

  function render(ctx) {
    const { state, e, empty, head } = ctx;
    const data = state.proactive;
    if (!data) return `${head('Pulse', '个人超级智能体工作台 · 记忆、专题、目标、定时与主动门禁')}${empty('Loading…')}`;
    const tab = VALID_TABS.has(state.pulseTab) ? state.pulseTab : 'overview';
    const paused = Boolean(data.paused);
    const pa = data.personalAgent || {};
    const activeTopics = (pa.topics || []).filter(t => !t.archived).length;
    const activeGoals = (pa.goals?.items || []).filter(g => g.status === 'active').length;
    const activeUpcoming = (pa.upcoming?.items || []).filter(i => i.status === 'active').length;
    const unreadEvents = (pa.coordinatorEvents || []).filter(ev => !ev.acknowledged).length;

    const pill = n => (n > 0 ? `<span class="pulse-tab-count">${e(n)}</span>` : '');
    const navTabs = [
      ['overview', '概览', 0],
      ['memory', '记忆库', 0],
      ['topics', '专题委派', activeTopics],
      ['goals', '目标跟进', activeGoals],
      ['upcoming', '定时任务', activeUpcoming],
      ['outcomes', '结果回流', unreadEvents],
      ['settings', '频率与路由', 0],
    ];

    const toolbar = `<div class="tabs pulse-tabs">
      ${navTabs.map(([id, label, count]) => `<button type="button" class="${tab === id ? 'primary' : ''}" data-action="pulse-tab" data-id="${id}">${e(label)}${pill(count)}</button>`).join('')}
      <span class="pulse-spacer"></span>
      <button type="button" data-action="pulse-run" ${state.pulseBusy ? 'disabled' : ''}>${state.pulseBusy === 'pulse' ? '执行中…' : '立即执行 Pulse'}</button>
      <button type="button" data-action="pulse-collect" ${state.pulseBusy ? 'disabled' : ''}>${state.pulseBusy === 'collect' ? '采集中…' : '仅采集信号'}</button>
      <button type="button" data-action="pulse-toggle-pause">${paused ? '恢复调度' : '暂停调度'}</button>
    </div>${state.pulseNotice ? `<div class="pulse-notice" role="status">${e(state.pulseNotice)}</div>` : ''}`;

    let body = '';
    if (tab === 'memory') body = renderMemoryTab(data, ctx);
    else if (tab === 'topics') body = renderTopicsTab(data, ctx);
    else if (tab === 'goals') body = renderGoalsTab(data, ctx);
    else if (tab === 'upcoming') body = renderUpcomingTab(data, ctx);
    else if (tab === 'outcomes') body = renderOutcomesTab(data, ctx);
    else if (tab === 'settings') body = renderSettingsTab(state.proactiveConfig, state, e, empty);
    else body = `${renderMetrics(data, e)}${renderApprovalsSection(data.approvals, e)}${renderTasksSection(data.tasks, e, empty)}${renderSourcesAndObservations(data, e, empty)}`;

    return `${head('Pulse', '统一主动感知、CAS 个人记忆、专题 Worker 委派与 Outbox → Decide 闭环')}${toolbar}${body}`;
  }

  async function openTaskDrawer(taskId, ctx) {
    const { fetchJson, dialog, e, formatTime, json } = ctx;
    const detail = await fetchJson(`/api/proactive/tasks/${encodeURIComponent(taskId)}`);
    const t = detail.task;
    const planHtml = Array.isArray(t.plan) && t.plan.length
      ? `<h3>DAG 计划节点</h3><ul>${t.plan.map(n => `<li><strong>${e(n.title)}</strong> <code>${e(n.kind)}</code> — ${e(n.instructions)}</li>`).join('')}</ul>`
      : '';
    const runsHtml = (detail.runs || []).length
      ? `<h3>运行记录 (${detail.runs.length})</h3>${detail.runs.map(r => `<div class="pulse-drawer-block">
          <p><code>${e(r.id.slice(0, 8))}</code> · <strong>${e(r.runtime)}</strong> · <span class="badge">${e(r.status)}</span> · ${e(formatTime(r.startedAt))}</p>
          ${r.error ? `<p class="meta">错误：${e(r.error)}</p>` : ''}
          ${r.artifact ? `<p><button type="button" data-action="pulse-view-artifact" data-id="${e(r.id)}">查看交付产物 Markdown</button></p><div id="pulse-artifact-${e(r.id)}"></div>` : ''}
        </div>`).join('')}`
      : '<p class="meta">尚无运行记录。</p>';
    const toolsHtml = (detail.tools || []).length
      ? `<details><summary>工具调用记录 (${detail.tools.length})</summary>${json(detail.tools.slice(0, 15))}</details>`
      : '';
    dialog(
      'drawer',
      t.title,
      `<dl><dt>状态</dt><dd><span class="badge">${e(t.status)}</span> · ${e(t.category)} · 路由 ${e(t.modelRoute?.difficulty || 'auto')}</dd><dt>说明</dt><dd>${e(t.description)}</dd><dt>更新时间</dt><dd>${e(formatTime(t.updatedAt))}</dd></dl>${planHtml}${runsHtml}${toolsHtml}`,
    );
  }

  async function openTopicDrawer(topicId, ctx) {
    const { fetchJson, dialog, e, formatTime } = ctx;
    const detail = await fetchJson(`/api/proactive/topics/${encodeURIComponent(topicId)}`);
    const top = detail.topic;
    const doc = detail.document;
    const curTask = detail.currentTask;

    const continueHtml = top.archived
      ? `<p class="meta">该专题已归档（Worker 写入与新任务已冻结）。如需继续追问，请先恢复归档。</p>`
      : `<div class="pulse-drawer-block">
          <h3>继续委派子任务</h3>
          <form id="pulse-topic-continue-form" class="pulse-drawer-form" data-topic-id="${e(top.id)}">
            <textarea name="task" rows="3" style="min-height:86px" placeholder="基于已有专题笔记继续追问、深挖或生成交付物…" required></textarea>
            <div class="pulse-form-foot"><button type="submit" class="primary">派发给该专题 Worker</button></div>
          </form>
        </div>`;

    const notesHtml = `<div class="pulse-drawer-block">
      <h3>专题沉淀笔记 (CAS r${e(doc.revision)} · ${e(doc.bytes)}/${e(doc.maxBytes)}B)</h3>
      <form id="pulse-topic-notes-form" class="pulse-drawer-form" data-topic-id="${e(top.id)}" data-revision="${e(doc.revision)}">
        <label class="meta">摘要
          <input type="text" name="summary" value="${e(doc.summary || '')}" placeholder="专题阶段性结论摘要">
        </label>
        <textarea name="text" rows="10" placeholder="专题持续积累的事实、结论与待核查问题…">${e(doc.text || '')}</textarea>
        <div class="pulse-form-foot">
          <button type="submit" class="primary">保存笔记 (r${e(doc.revision)})</button>
          <button type="button" data-action="pulse-topic-archive" data-id="${e(top.id)}" data-revision="${e(top.revision)}" data-archived="${top.archived ? 'false' : 'true'}">${top.archived ? '恢复归档' : '归档此专题'}</button>
        </div>
      </form>
    </div>`;

    dialog(
      'drawer',
      `专题：${top.title}`,
      `<dl>
        <dt>专题 ID</dt><dd><code>${e(top.id)}</code> · r${e(top.revision)} · ${top.archived ? '已归档' : '活跃'}</dd>
        <dt>当前 Worker</dt><dd>${curTask ? `<span class="badge">${e(curTask.status)}</span> <button type="button" class="text-button" data-action="pulse-task-detail" data-id="${e(curTask.id)}">${e(curTask.title)}</button>` : '空闲'}（历史任务 ${e((top.previousTaskIds || []).length)} 次）</dd>
        <dt>最后更新</dt><dd>${e(formatTime(top.updatedAt))}</dd>
      </dl>${continueHtml}${notesHtml}`,
    );
  }

  async function saveGoalsList(nextGoals, noticeText, ctx) {
    const { state, refresh, render: rerender } = ctx;
    const rev = state.proactive?.personalAgent?.goals?.revision || '1';
    try {
      await putJson(ctx, '/api/proactive/goals', { expectedRevision: rev, goals: nextGoals });
      state.pulseNotice = noticeText;
    } catch (err) {
      if (err.status === 409) {
        state.pulseNotice = `目标版本冲突（最新 r${err.data?.revision || '?'}），已同步最新列表，请重新操作。`;
      } else {
        throw err;
      }
    }
    await refresh();
    rerender();
  }

  async function saveUpcomingList(nextItems, noticeText, ctx) {
    const { state, refresh, render: rerender } = ctx;
    const rev = state.proactive?.personalAgent?.upcoming?.revision || '1';
    try {
      await putJson(ctx, '/api/proactive/upcoming', { expectedRevision: rev, items: nextItems });
      state.pulseNotice = noticeText;
    } catch (err) {
      if (err.status === 409) {
        state.pulseNotice = `定时计划版本冲突（最新 r${err.data?.revision || '?'}），已同步最新列表，请重新操作。`;
      } else {
        throw err;
      }
    }
    await refresh();
    rerender();
  }

  async function handleAction(action, id, target, ctx) {
    const { state, post, refresh, render: rerender } = ctx;
    if (action === 'pulse-tab') {
      state.pulseTab = VALID_TABS.has(id) ? id : 'overview';
      state.pulseNotice = '';
      history.replaceState(null, '', state.pulseTab === 'overview' ? '/pulse' : `/pulse?tab=${encodeURIComponent(state.pulseTab)}`);
      await refresh();
      rerender();
      return true;
    }
    if (action === 'pulse-message-filter-chat' || action === 'pulse-message-filter-similar') {
      const observation = state.proactive?.observations?.find(o => o.id === id);
      if (!observation) return true;
      const kind = action === 'pulse-message-filter-chat' ? 'chat' : 'similar';
      const description = kind === 'chat'
        ? `屏蔽群「${observation.metadata?.chatName || observation.title}」的所有后续消息（含高优消息）？`
        : `屏蔽各群中与以下样本高度相似的后续消息？时间、编号变化仍会匹配，新增紧急风险标记不会被屏蔽。\n\n${String(observation.metadata?.messageText || observation.body).slice(0, 400)}`;
      if (!confirm(`${description}\n\n历史保留，可在「频率与路由 → 消息屏蔽规则」解除。`)) return true;
      await post('/api/proactive/message-filters', { observationId: id, kind });
      state.pulseNotice = kind === 'chat' ? '已屏蔽此群，后续消息不再进入观测、日报与提醒。' : '已添加相似内容屏蔽规则，后续重复模板不再打扰。';
      await refresh();
      rerender();
      return true;
    }
    if (action === 'pulse-message-filter-remove') {
      await ctx.fetchJson(`/api/proactive/message-filters/${encodeURIComponent(id)}`, { method: 'DELETE' });
      state.pulseNotice = '已解除屏蔽，历史记录已恢复展示，后续匹配消息将正常采集。';
      await refresh();
      rerender();
      return true;
    }
    if (action === 'pulse-poll-preset') {
      const input = document.getElementById('pulse-pollSeconds');
      if (input) input.value = id;
      return true;
    }
    if (action === 'pulse-run') {
      state.pulseBusy = 'pulse';
      state.pulseNotice = '正在执行统一 Pulse 巡检、Personal-Agent 引擎与任务推进…';
      rerender();
      try {
        const res = await post('/api/proactive/pulse', {});
        const pa = res.summary?.personalAgent;
        state.pulseNotice = `Pulse 已完成（外部信号 ${res.summary?.watch?.count ?? 0} 条 · 到点任务 ${pa?.upcomingTasksSpawned ?? 0} 个 · 回流 ${pa?.outcomesDelivered ?? 0} 条）`;
      } finally {
        state.pulseBusy = null;
        await refresh();
        rerender();
      }
      return true;
    }
    if (action === 'pulse-personal-tick') {
      state.pulseBusy = 'tick';
      state.pulseNotice = '正在执行 Personal-Agent Tick（检查定时任务、目标跟进与结果回流）…';
      rerender();
      try {
        const res = await post('/api/proactive/personal-tick', { enableCheckins: true, enableGoalFollowUps: true });
        const s = res.summary || {};
        state.pulseNotice = `Personal Tick 完成：触发定时项 ${s.upcomingTriggered ?? 0} 个（拉起 Worker ${s.upcomingTasksSpawned ?? 0} 个），目标跟进 ${s.goalFollowUpTriggered || '无'}，回流投递 ${s.outcomesDelivered ?? 0} 条。`;
      } finally {
        state.pulseBusy = null;
        await refresh();
        rerender();
      }
      return true;
    }
    if (action === 'pulse-collect') {
      state.pulseBusy = 'collect';
      state.pulseNotice = '正在采集外部高信噪比信号…';
      rerender();
      try {
        const res = await post('/api/proactive/collect', {});
        state.pulseNotice = `采集完成：共获取 ${res.count ?? 0} 条信号`;
      } finally {
        state.pulseBusy = null;
        await refresh();
        rerender();
      }
      return true;
    }
    if (action === 'pulse-toggle-pause') {
      const nextPaused = !Boolean(state.proactive?.paused);
      await post('/api/proactive/settings', { paused: nextPaused });
      state.pulseNotice = nextPaused ? '已暂停主动调度' : '已恢复主动调度';
      await refresh();
      rerender();
      return true;
    }
    if (action === 'pulse-memory-toggle-lock') {
      const [resource, docId] = String(id).split('/');
      const expectedRevision = target.dataset.revision || '1';
      const agentWrites = target.dataset.next === 'disabled' ? 'disabled' : 'enabled';
      try {
        await patchJson(ctx, `/api/proactive/memory/${encodeURIComponent(resource)}/${encodeURIComponent(docId)}`, {
          expectedRevision,
          agentWrites,
        });
        state.pulseNotice = `${resource}/${docId} 已设为${agentWrites === 'disabled' ? '仅人工只读锁定' : '允许 Agent 写入'}`;
      } catch (err) {
        if (err.status === 409) state.pulseNotice = '记忆文档版本已变化，已为您刷新。';
        else throw err;
      }
      await refresh();
      rerender();
      return true;
    }
    if (action === 'pulse-topic-detail') {
      await openTopicDrawer(id, ctx);
      return true;
    }
    if (action === 'pulse-topic-archive') {
      const archived = target.dataset.archived === 'true';
      const expectedRevision = target.dataset.revision || '1';
      try {
        await post(`/api/proactive/topics/${encodeURIComponent(id)}/archive`, { archived, expectedRevision });
        state.pulseNotice = archived ? `专题 ${id} 已归档` : `专题 ${id} 已恢复活跃`;
      } catch (err) {
        if (err.status === 409) state.pulseNotice = `专题 ${id} 版本冲突，已同步最新状态。`;
        else throw err;
      }
      await refresh();
      rerender();
      const drawer = document.getElementById('drawer');
      if (drawer?.open) await openTopicDrawer(id, ctx);
      return true;
    }
    if (action === 'pulse-goal-step-toggle') {
      const stepId = target.dataset.stepId;
      const nowIso = new Date().toISOString();
      const goals = (state.proactive?.personalAgent?.goals?.items || []).map(g =>
        g.id === id
          ? {
              ...g,
              steps: (g.steps || []).map(s => (s.id === stepId ? { ...s, done: !s.done } : s)),
              updated_at: nowIso,
            }
          : g,
      );
      await saveGoalsList(goals, '已更新目标步骤进度', ctx);
      return true;
    }
    if (action === 'pulse-goal-step-del') {
      const stepId = target.dataset.stepId;
      const nowIso = new Date().toISOString();
      const goals = (state.proactive?.personalAgent?.goals?.items || []).map(g =>
        g.id === id
          ? { ...g, steps: (g.steps || []).filter(s => s.id !== stepId), updated_at: nowIso }
          : g,
      );
      await saveGoalsList(goals, '已移除步骤', ctx);
      return true;
    }
    if (action === 'pulse-goal-status') {
      const nextStatus = target.dataset.status || 'active';
      const nowIso = new Date().toISOString();
      const goals = (state.proactive?.personalAgent?.goals?.items || []).map(g =>
        g.id === id ? { ...g, status: nextStatus, updated_at: nowIso } : g,
      );
      await saveGoalsList(goals, `目标状态已更新为 ${nextStatus}`, ctx);
      return true;
    }
    if (action === 'pulse-goal-delete') {
      const goals = (state.proactive?.personalAgent?.goals?.items || []).filter(g => g.id !== id);
      await saveGoalsList(goals, '目标已删除', ctx);
      return true;
    }
    if (action === 'pulse-goal-delegate') {
      const goals = state.proactive?.personalAgent?.goals?.items || [];
      const g = goals.find(item => item.id === id);
      if (!g) return true;
      const pendingSteps = (g.steps || []).filter(s => !s.done).map(s => `- ${s.title}`).join('\n');
      const taskPrompt = [
        `推进个人目标：${g.title}`,
        g.description ? `目标说明：${g.description}` : '',
        pendingSteps ? `待完成步骤：\n${pendingSteps}` : '请拆解下一步可执行动作并沉淀方案到专题笔记。',
      ].filter(Boolean).join('\n\n');
      const payload = g.topic_id
        ? { topicId: g.topic_id, task: taskPrompt, invocationId: uid('goal-inv') }
        : { title: `Goal: ${g.title}`.slice(0, 80), task: taskPrompt, invocationId: uid('goal-inv') };
      const started = await post('/api/proactive/topics/start', payload);
      if (!g.topic_id && started.topicId) {
        const nowIso = new Date().toISOString();
        const updatedGoals = goals.map(item => (item.id === id ? { ...item, topic_id: started.topicId, updated_at: nowIso } : item));
        await saveGoalsList(updatedGoals, `已为目标创建关联专题「${started.title}」并派发 Worker`, ctx);
      } else {
        state.pulseNotice = `已在关联专题「${started.title}」派发新一轮推进任务`;
        await refresh();
        rerender();
      }
      return true;
    }
    if (action === 'pulse-upcoming-status') {
      const nextStatus = target.dataset.status || 'active';
      const nowIso = new Date().toISOString();
      const items = (state.proactive?.personalAgent?.upcoming?.items || []).map(i =>
        i.id === id ? { ...i, status: nextStatus, updated_at: nowIso } : i,
      );
      await saveUpcomingList(items, `定时项已设为 ${nextStatus}`, ctx);
      return true;
    }
    if (action === 'pulse-upcoming-delete') {
      const items = (state.proactive?.personalAgent?.upcoming?.items || []).filter(i => i.id !== id);
      await saveUpcomingList(items, '定时项已删除', ctx);
      return true;
    }
    if (action === 'pulse-upcoming-run-now') {
      const items = state.proactive?.personalAgent?.upcoming?.items || [];
      const item = items.find(i => i.id === id);
      if (!item) return true;
      const payload = item.topic_id
        ? { topicId: item.topic_id, task: item.instruction || item.title, invocationId: uid('up-now') }
        : { title: item.title.slice(0, 80), task: item.instruction || item.title, invocationId: uid('up-now') };
      const started = await post('/api/proactive/topics/start', payload);
      if (!item.topic_id && started.topicId) {
        const nowIso = new Date().toISOString();
        const updated = items.map(i => (i.id === id ? { ...i, topic_id: started.topicId, updated_at: nowIso } : i));
        await saveUpcomingList(updated, `已立即拉起专题「${started.title}」执行该任务`, ctx);
      } else {
        state.pulseNotice = `已立即向专题「${started.title}」派发任务 (${started.taskId.slice(0, 8)})`;
        await refresh();
        rerender();
      }
      return true;
    }
    if (action === 'pulse-ack-event') {
      await post('/api/proactive/outcomes/ack', { id });
      state.pulseNotice = '已标记为已读';
      await refresh();
      rerender();
      return true;
    }
    if (action === 'pulse-ack-all-events') {
      const res = await post('/api/proactive/outcomes/ack', { all: true });
      state.pulseNotice = `已将 ${res.count ?? 0} 条主动动态标为已读`;
      await refresh();
      rerender();
      return true;
    }
    if (action === 'pulse-task-detail') {
      await openTaskDrawer(id, ctx);
      return true;
    }
    if (action === 'pulse-task-retry') {
      await post(`/api/proactive/tasks/${encodeURIComponent(id)}/retry`, {});
      state.pulseNotice = '任务已重新加入就绪队列';
      await refresh();
      rerender();
      return true;
    }
    if (action === 'pulse-task-cancel') {
      await post(`/api/proactive/tasks/${encodeURIComponent(id)}/cancel`, {});
      state.pulseNotice = '任务已取消';
      await refresh();
      rerender();
      return true;
    }
    if (action === 'pulse-view-artifact') {
      const res = await fetch(`/api/proactive/artifacts/${encodeURIComponent(id)}`);
      const text = await res.text();
      const holder = document.getElementById(`pulse-artifact-${id}`);
      if (holder) {
        holder.innerHTML = `<pre>${ctx.e(text)}</pre>`;
      }
      return true;
    }
    return false;
  }

  async function handleSubmit(form, ctx) {
    const { state, post, refresh, render: rerender } = ctx;
    if (form.id === 'pulse-task-form') {
      const title = form.elements.title.value.trim();
      const description = form.elements.description.value.trim();
      const category = form.elements.category.value || 'general';
      const difficulty = form.elements.difficulty.value || undefined;
      if (!title || !description) return true;
      await post('/api/proactive/tasks', { title, description, category, difficulty });
      form.reset();
      state.pulseNotice = `已创建任务「${title}」`;
      await refresh();
      rerender();
      return true;
    }
    if (form.id.startsWith('pulse-memory-form-')) {
      const resource = form.dataset.resource;
      const docId = form.dataset.docId;
      const expectedRevision = form.dataset.revision;
      const text = form.elements.text.value;
      const summary = form.elements.summary.value.trim();
      try {
        const saved = await putJson(ctx, `/api/proactive/memory/${encodeURIComponent(resource)}/${encodeURIComponent(docId)}`, {
          text,
          summary,
          expectedRevision,
        });
        state.pulseNotice = `已保存 ${resource}/${docId}（版本升至 r${saved.revision}，${saved.bytes}B）`;
      } catch (err) {
        if (err.status === 409) {
          state.pulseNotice = `保存冲突：${resource}/${docId} 已被并发修改至 r${err.data?.revision || '?'}，已刷新最新内容，请核对后重试。`;
        } else {
          throw err;
        }
      }
      await refresh();
      rerender();
      return true;
    }
    if (form.id === 'pulse-topic-form') {
      const title = form.elements.title.value.trim();
      const task = form.elements.task.value.trim();
      const category = form.elements.category.value || 'general';
      if (!title || !task) return true;
      const started = await post('/api/proactive/topics/start', {
        title,
        task,
        category,
        invocationId: uid('web-topic'),
      });
      form.reset();
      state.pulseNotice = `已创建专题「${started.title}」(${started.topicId}) 并派发任务 (${started.taskId.slice(0, 8)})`;
      await refresh();
      rerender();
      return true;
    }
    if (form.id === 'pulse-topic-continue-form') {
      const topicId = form.dataset.topicId;
      const task = form.elements.task.value.trim();
      if (!topicId || !task) return true;
      const started = await post('/api/proactive/topics/start', {
        topicId,
        task,
        invocationId: uid('web-cont'),
      });
      state.pulseNotice = `已在专题「${started.title}」继续派发任务 (${started.taskId.slice(0, 8)})`;
      await refresh();
      rerender();
      await openTopicDrawer(topicId, ctx);
      return true;
    }
    if (form.id === 'pulse-topic-notes-form') {
      const topicId = form.dataset.topicId;
      const expectedRevision = form.dataset.revision;
      const text = form.elements.text.value;
      const summary = form.elements.summary.value.trim();
      try {
        const saved = await putJson(ctx, `/api/proactive/memory/topics/${encodeURIComponent(topicId)}`, {
          text,
          summary,
          expectedRevision,
        });
        state.pulseNotice = `专题笔记已保存（r${saved.revision}）`;
      } catch (err) {
        if (err.status === 409) {
          state.pulseNotice = `专题笔记版本冲突（最新 r${err.data?.revision || '?'}），已为您刷新抽屉内容。`;
        } else {
          throw err;
        }
      }
      await refresh();
      rerender();
      await openTopicDrawer(topicId, ctx);
      return true;
    }
    if (form.id === 'pulse-goal-form') {
      const title = form.elements.title.value.trim();
      const description = form.elements.description.value.trim();
      const category = form.elements.category.value || 'productivity';
      const stepsRaw = form.elements.stepsText.value
        .split('\n')
        .map(s => s.trim().replace(/^[-*]\s*/, ''))
        .filter(Boolean);
      if (!title) return true;
      const nowIso = new Date().toISOString();
      const newGoal = {
        id: slugId('goal', title),
        title,
        description,
        category,
        status: 'active',
        steps: stepsRaw.slice(0, 40).map((st, idx) => ({ id: `s${idx + 1}-${uid('').slice(1, 5)}`, title: st.slice(0, 160), done: false })),
        created_at: nowIso,
        updated_at: nowIso,
      };
      const existing = state.proactive?.personalAgent?.goals?.items || [];
      await saveGoalsList([...existing, newGoal], `已添加目标「${title}」`, ctx);
      return true;
    }
    if (form.id.startsWith('pulse-goal-step-form-')) {
      const goalId = form.dataset.goalId;
      const stepTitle = form.elements.stepTitle.value.trim();
      if (!goalId || !stepTitle) return true;
      const nowIso = new Date().toISOString();
      const existing = state.proactive?.personalAgent?.goals?.items || [];
      const updated = existing.map(g =>
        g.id === goalId
          ? {
              ...g,
              steps: [...(g.steps || []), { id: `s${(g.steps || []).length + 1}-${uid('').slice(1, 5)}`, title: stepTitle.slice(0, 160), done: false }],
              updated_at: nowIso,
            }
          : g,
      );
      await saveGoalsList(updated, `已添加步骤「${stepTitle}」`, ctx);
      return true;
    }
    if (form.id === 'pulse-upcoming-form') {
      const title = form.elements.title.value.trim();
      const mode = form.elements.mode.value === 'reminder' ? 'reminder' : 'task';
      const kind = form.elements.scheduleKind.value;
      const timeZone = form.elements.timeZone.value.trim() || defaultBrowserTimeZone();
      const instruction = form.elements.instruction.value.trim();
      if (!title || !instruction) return true;

      let schedule;
      if (kind === 'once') {
        schedule = { kind: 'once', at: localIsoFromInput(form.elements.onceAt.value) };
      } else if (kind === 'weekly') {
        const days = [];
        for (let d = 0; d <= 6; d++) {
          if (form.elements[`weekday_${d}`]?.checked) days.push(d);
        }
        if (!days.length) days.push(1);
        schedule = { kind: 'weekly', days, time: form.elements.time.value || '09:00' };
      } else if (kind === 'monthly') {
        const day = Math.max(1, Math.min(31, Number(form.elements.monthlyDay.value) || 1));
        schedule = { kind: 'monthly', day, time: form.elements.time.value || '09:00' };
      } else {
        schedule = { kind: 'daily', time: form.elements.time.value || '09:00' };
      }

      const nowIso = new Date().toISOString();
      const newItem = {
        id: slugId('up', title),
        title,
        instruction,
        schedule,
        time_zone: timeZone,
        status: 'active',
        mode,
        created_at: nowIso,
        updated_at: nowIso,
      };
      const existing = state.proactive?.personalAgent?.upcoming?.items || [];
      await saveUpcomingList([...existing, newItem], `已添加定时计划「${title}」`, ctx);
      return true;
    }
    if (form.id === 'pulse-cfg-form') {
      state.pulseBusy = 'save';
      rerender();
      try {
        const [bh, bm] = String(form.elements.briefTime.value || '09:30').split(':').map(Number);
        const payload = {
          pollSeconds: Number(form.elements.pollSeconds.value),
          briefHour: bh,
          briefMinute: bm,
          quietStart: form.elements.quietStart.value,
          quietEnd: form.elements.quietEnd.value,
          maxRunsPerDay: Number(form.elements.maxRunsPerDay.value),
          concurrency: Number(form.elements.concurrency.value),
          briefModel: form.elements.briefModel.value.trim(),
          applyLaunchd: form.elements.applyLaunchd.checked,
          sources: {
            calendar: form.elements.src_calendar.checked,
            messages: form.elements.src_messages.checked,
            mail: form.elements.src_mail.checked,
            tasks: form.elements.src_tasks.checked,
            documents: form.elements.src_documents.checked,
            github: form.elements.src_github.checked,
          },
          routing: {
            maxHighCallsPerDay: Number(form.elements.maxHighCallsPerDay.value),
            highReserve: Number(form.elements.highReserve.value),
            routine: { model: form.elements.routineModel.value.trim(), effort: form.elements.routineEffort.value },
            complex: { model: form.elements.complexModel.value.trim(), effort: form.elements.complexEffort.value },
            review: { model: form.elements.reviewModel.value.trim(), effort: form.elements.reviewEffort.value },
          },
          investSignals: {
            default_cooldown_hours: Number(form.elements.investCooldownHours.value),
            max_quote_age_minutes: Number(form.elements.investMaxQuoteAgeMinutes.value),
            assessment_remind_days: Number(form.elements.investAssessmentRemindDays.value),
            check_expiring_assessments: form.elements.investCheckExpiring.checked,
          },
        };
        const saved = await post('/api/proactive/config', payload);
        const synced = saved.launchdSynced?.length ? `（已同步 launchd: ${saved.launchdSynced.join(', ')}）` : '';
        state.pulseNotice = `配置已保存${synced}`;
      } finally {
        state.pulseBusy = null;
        await refresh();
        rerender();
      }
      return true;
    }
    return false;
  }

  document.addEventListener('change', event => {
    if (event.target?.id === 'pulse-upcoming-kind') {
      const form = event.target.form;
      if (!form) return;
      const kind = event.target.value;
      const toggle = (field, show) => {
        const el = form.querySelector(`[data-upcoming-field="${field}"]`);
        if (el) el.hidden = !show;
      };
      toggle('time', kind !== 'once');
      toggle('onceAt', kind === 'once');
      toggle('weeklyDays', kind === 'weekly');
      toggle('monthlyDay', kind === 'monthly');
    }
  });

  window.OverloadPulse = { render, handleAction, handleSubmit };
})();
