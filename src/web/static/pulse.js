(() => {
  const pad2 = n => String(n ?? 0).padStart(2, '0');

  function statusTone(status) {
    if (['healthy', 'done', 'succeeded', 'running'].includes(status)) return 'green';
    if (['failed', 'error', 'rejected', 'cancelled'].includes(status)) return 'red';
    if (['waiting_approval', 'retry_wait', 'blocked', 'uncertain', 'pending'].includes(status)) return 'yellow';
    return 'blue';
  }

  function renderMetrics(data, e) {
    const r = data.modelRouting || {};
    const sources = data.sources || [];
    const healthyCount = sources.filter(s => s.status === 'healthy').length;
    const pendingApprovals = (data.approvals || []).filter(a => a.status === 'pending').length;
    const paused = Boolean(data.paused);
    const lastAt = data.lastPulse?.at ? new Date(data.lastPulse.at).toLocaleTimeString('en-GB', { hour12: false }) : '尚未巡检';
    const items = [
      ['调度引擎', paused ? '已暂停' : '运行中', `最近心跳 ${e(lastAt)}`],
      ['今日运行', String(data.dailyRuns ?? 0), `${(data.tasks || []).length} 个累计任务`],
      ['高配模型 (日)', `${r.highCallsUsed ?? 0}/${r.maxHighCallsPerDay ?? 24}`, `预留 ${r.highReserve ?? 6} 次验收额度`],
      ['感知源健康', sources.length ? `${healthyCount}/${sources.length}` : '0/0', sources.length ? '外部高信噪比通道' : '点击采集初始化'],
      ['Outbox 门禁', String(pendingApprovals), pendingApprovals ? '已投影至 Decide 队列' : '无待审外部副作用'],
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
      : empty('尚无感知采集记录，可点击上方「立即执行 Pulse」或「采集外部信号」。');

    const obsRows = obs.length
      ? `<div class="list">${obs.map(o => `<div class="row pulse-row">
          <div><span class="dot ${o.metadata?.urgent ? 'yellow' : 'blue'}"></span></div>
          <div class="pulse-row-main">
            <div class="row-title"><span class="badge">${e(o.source)}</span><strong>${e(o.title)}</strong><span class="mono muted">${e(String(o.occurredAt || '').slice(0, 16))}</span></div>
            <div class="row-note">${e(String(o.body || '').slice(0, 200))}${o.url ? ` · <a href="${e(o.url)}" target="_blank" rel="noopener noreferrer">↗ 原文</a>` : ''}</div>
          </div>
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
        ${state.pulseNotice ? `<span class="meta" role="status">${e(state.pulseNotice)}</span>` : ''}
      </div>
    </form>`;
  }

  function render(ctx) {
    const { state, e, empty, head } = ctx;
    const data = state.proactive;
    if (!data) return `${head('Pulse', '主动感知、轻量任务调度与统一门禁投影')}${empty('Loading…')}`;
    const tab = state.pulseTab === 'settings' ? 'settings' : 'overview';
    const paused = Boolean(data.paused);

    const toolbar = `<div class="tabs pulse-tabs">
      <button type="button" class="${tab === 'overview' ? 'primary' : ''}" data-action="pulse-tab" data-id="overview">工作台概览</button>
      <button type="button" class="${tab === 'settings' ? 'primary' : ''}" data-action="pulse-tab" data-id="settings">频率与模型配置</button>
      <span class="pulse-spacer"></span>
      <button type="button" data-action="pulse-run" ${state.pulseBusy ? 'disabled' : ''}>${state.pulseBusy === 'pulse' ? '执行中…' : '立即执行 Pulse'}</button>
      <button type="button" data-action="pulse-collect" ${state.pulseBusy ? 'disabled' : ''}>${state.pulseBusy === 'collect' ? '采集中…' : '仅采集信号'}</button>
      <button type="button" data-action="pulse-toggle-pause">${paused ? '恢复调度' : '暂停调度'}</button>
    </div>${state.pulseNotice && tab === 'overview' ? `<p class="meta" role="status">${e(state.pulseNotice)}</p>` : ''}`;

    const body = tab === 'settings'
      ? renderSettingsTab(state.proactiveConfig, state, e, empty)
      : `${renderMetrics(data, e)}${renderApprovalsSection(data.approvals, e)}${renderTasksSection(data.tasks, e, empty)}${renderSourcesAndObservations(data, e, empty)}`;

    return `${head('Pulse', '统一主动感知、任务编排与 Outbox → Decide 闭环')}${toolbar}${body}`;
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

  async function handleAction(action, id, target, ctx) {
    const { state, post, refresh, render: rerender } = ctx;
    if (action === 'pulse-tab') {
      state.pulseTab = id === 'settings' ? 'settings' : 'overview';
      state.pulseNotice = '';
      history.replaceState(null, '', state.pulseTab === 'settings' ? '/pulse?tab=settings' : '/pulse');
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
      state.pulseNotice = '正在执行统一 Pulse 巡检与任务推进…';
      rerender();
      try {
        const res = await post('/api/proactive/pulse', {});
        state.pulseNotice = `Pulse 已完成（采集提醒 ${res.summary?.watch?.count ?? 0} 条 · 今日运行 ${res.summary?.scheduler?.dailyRuns ?? 0} 次）`;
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

  window.OverloadPulse = { render, handleAction, handleSubmit };
})();
