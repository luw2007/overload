(() => {
  const $ = id => document.getElementById(id);
  const escapeHtml = value => String(value ?? '—').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const e = escapeHtml;
  const pages = ['decide','manager','conversations','pulse','ledger','works','tasks','candidates','agents'];
  const LEGACY_ZONE = {now:'decide',inbox:'decide',done:'decide',q1:'decide',proactive:'pulse',hung:'agents',zombie:'agents',archive:'agents',sessions:'agents',health:'agents'};
  const state = {
    page: "decide",
    mgmtWorks: [],
    mgmtHtml: "",
    taskManifests: [],
    taskDrift: null,
    attention: { now: [], inbox: [], done: [], doneTotal: 0, doneCursor: null, automaticToday: 0, followUps: [], followUpsError: null },
    rules: null,
    ledger: null,
    works: [],
    selected: new Set(),
    session: null,
    detail: null,
    q1: [],
    archive: [],
    hung: [],
    zombie: { groups: [], orphaned_requests: [] },
    sessions: [],
    health: null,
    range: "week",
    conversationId: null,
    conversations: [],
    conversationCursor: null,
    conversationListExpanded: false,
    conversationListBusy: false,
    conversationDetail: null,
    conversationHistoryCursor: null,
    conversationDraft: "",
    conversationDrafts: {},
    conversationPosting: false,
    conversationPending: null,
    waits: null,
    waitsError: null,
    waitsOpen: false,
    waitsGate: null,
    managerContext: null,
    managerTurns: [],
    managerDraft: "",
    managerPosting: false,
    attentionItem: null,
    proactive: null,
    proactiveConfig: null,
    pulseTab: "overview",
    pulseBusy: null,
    pulseNotice: "",
  };
  // Refresh slices: each page section loads, applies and renders on its own as its fetch resolves, so one slow
  // endpoint delays only its own section. A slice result is dropped only when a newer refresh already applied that
  // slice or the view it was fetched for (page, range, session) is gone — never merely because a newer refresh started.
  // Polls reuse a slice's still-pending request instead of stacking another one behind a slow endpoint.
  let refreshSeq = 0, renderFrame = 0, routeGeneration = 0, routeRequest = 0;
  const applied = new Map(), failures = new Map(), inflight = new Map(), packages = new Map();
  let packageLoadTail=Promise.resolve();
  const PAGE_SLICES = {pulse:['proactive'],ledger:['ledger'],works:['works'],candidates:['works'],conversations:['conversations'],manager:['managerContext','managerTurns']};
  const formatTime = value => value == null ? '—' : new Date(value).toLocaleString();
  const humanDuration = ms => ms == null ? '—' : ms < 60000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60000)}m`;
  function showError(error) {
    $('error').hidden=false;$('error').textContent=error.message||String(error);
    if(error.status===409){const reload=document.createElement('button');reload.textContent='Reload current decisions';reload.onclick=async()=>{if($('drawer').open)$('drawer').close();editor=null;await refresh();};$('error').append(' No changes were applied. Review the current contract before trying again. ',reload);}
  }
  async function fetchJson(path, options) {const response=await fetch(path,options);const data=await response.json();if(!response.ok){const error=new Error(data.message||data.error||`HTTP ${response.status}`);error.status=response.status;error.data=data;throw error;}return data;}
  const post = (path, body = {}) => fetchJson(path, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const button = (label, action, id = '', extra = '') => `<button data-action="${action}" data-id="${e(id)}" ${extra}>${e(label)}</button>`;
  const empty = text => `<div class="empty">${e(text)}</div>`;
  const head = (title,subtitle) => `<div class="page-head"><div><h1>${e(title)}</h1><p class="subtitle">${e(subtitle)}</p></div></div>`;
  const json = data => `<pre>${e(JSON.stringify(data,null,2))}</pre>`;
  function sourceLink(value) { if (!value) return ''; try { const url = new URL(value,location.origin); if (!['http:','https:'].includes(url.protocol)) return `<code>${e(value)}</code>`; return `<a href="${e(url.href)}" target="_blank" rel="noopener noreferrer">↗ open session</a>`; } catch { return `<code>${e(value)}</code>`; } }
  function dialog(id,title,body,footer='') { const el=$(id); el.innerHTML=`<div class="dialog-head"><h2 id="${id}-title">${e(title)}</h2>${button('×','dismiss',id,'aria-label="Close"')}</div><div class="dialog-body">${body}</div>${footer?`<div class="dialog-foot">${footer}</div>`:''}`; if (!el.open) el.showModal(); }
  const duration = ms => {const hours=Math.max(0,ms||0)/3600000;return hours>=1?`${Number(hours.toFixed(1))}h`:`${Math.round(hours*60)}m`;};
  const stamp = value => value == null?'—':new Date(value).toLocaleTimeString('en-GB',{hour12:false});
  const dot = color => `<span class="dot ${color}"></span>`;
  const expanded = new Set(), receipts = new Map(), decisionDrafts = new Map(), revealed = new Set(), openWorks = new Set();
  function spark(series) {const max=Math.max(1,...series);return `<svg class="sparkline" viewBox="0 0 100 28" aria-hidden="true"><polyline points="${series.map((v,i)=>`${i*100/Math.max(1,series.length-1)},${27-v/max*25}`).join(' ')}"/></svg>`;}
  function metric(label,value,detail,series){return `<div class="metric"><div class="metric-label">${label}</div><div class="metric-value">${value}</div><div class="metric-detail">${detail}</div>${spark(series)}</div>`;}
  function decideTopLine(items,asks,selfResolved) {const expiring=items.filter(x=>x.expires_at!=null),oldest=Math.max(0,...[...items,...asks].map(x=>Date.now()-x.created_at));return `${items.length+asks.length} decisions owed · ${expiring.length?`${expiring.length} expires in ${duration(Math.min(...expiring.map(x=>x.expires_at))-Date.now())}`:'0 expiring'} · oldest waiting ${duration(oldest)} · <button class="text-button" data-done="automatic">agents self-resolved ${selfResolved} today</button> · ${applied.has('today')?`${state.today.rules.hits} answered by rules today`:failures.has('today')?'rules today unavailable':'rules today loading…'}`;}
  // A pending agent ask (Q1) blocks a live agent, so Decide owes it like any attention item. Rows already
  // projected into attention through their approval target render once, as the attention row.
  function agentAsks() {if(!applied.has('q1'))return [];const a=state.attention,bound=new Set([...a.now,...a.inbox,...a.followUps.map(x=>x.item)].filter(x=>x.approval_id).map(x=>`${x.consumer_owner}|${x.approval_id}`));return state.q1.filter(row=>{const gate=typeof row.detail?.gate==='string',id=row.detail?.approval_id??(gate?row.detail.request_id:undefined),owner=row.detail?.consumer_owner??(gate?(row.detail.gate==='action'?'extension':'orchestrator'):undefined);return !(id&&bound.has(`${owner}|${id}`));});}
  function askSection(asks) {if(!applied.has('q1')&&!failures.has('q1'))return '';return `<div class="section-heading"><h2>Agents waiting on you</h2><small>Live agent questions · answering unblocks the agent</small></div><div class="list asks">${sliceView('q1',()=>asks.map(decisionCard).join('')||empty('No agent is waiting on a question.'))}</div>`;}
  function automationReason(item) {if(state.rules.bot_disabled)return 'bot disabled';if(item.decision_mode==='human_only')return 'human-only by contract';const r=state.rules.rules.find(r=>r.state==='observing' && (r.scope.includes(item.work_id)||(item.evidence?.repo && r.scope.includes(item.evidence.repo))));return r?`rule ${r.id} proposed · observing ${r.observed}/5`:'no enabled rule matches';}
  const effectNote={applying:'你已决定 · 执行中',succeeded:'你已决定 · 已生效',failed:'你已决定 · 执行失败',unknown:'你已决定 · 结果未知'};
  // A row without its package cannot be answered, so the note says why and whether refreshing can help.
  // 501/403 are deployment faults (§4.2: the actor is server-injected, never client-supplied) and no
  // amount of refreshing clears them — telling the operator to refresh would hide a broken install.
  function packageNote(failure) {
    if(!failure)return 'Decision context is unavailable. Refresh before answering.';
    if(failure.status===501)return 'Decision context is unavailable: this server has no operator identity configured (OVERLOAD_ACTOR), so it refuses to assemble decision context. Refreshing will not help — configure the web service and restart it.';
    if(failure.status===403)return `Decision context is unavailable: this server's operator identity is not this work's decision owner (${failure.detail}). Refreshing will not help — configure OVERLOAD_ACTOR as the decision owner and restart the web service.`;
    return `Decision context is unavailable: ${failure.detail}. Refresh before answering.`;
  }
  function decisionRow(item) {
    const pkg=item.decision_package;
    if(!pkg)return `<div class="row" data-item-id="${e(item.item_id)}"><div>${dot(pkg===undefined?'yellow':'red')}</div><div><div class="row-title">${e(item.conclusion)}</div><div class="row-note" role="status">${pkg===undefined?'Loading decision context…':e(packageNote(item.decision_package_error))}</div>${waitNote(item)}</div></div>`;
    const expired=pkg.expires_at!=null&&pkg.expires_at<=Date.now();
    const red=item.decision_mode==='human_only'||expired,decided=effectNote[item.effect_state];
    const options=pkg.context_review
      ? button('Review original task','context-review',item.item_id)
      : expired
        ? '<span class="row-note" role="status">Decision expired. Review Details and renew the decision basis before answering.</span>'
        : pkg.options.map(o=>`<button data-action="resolve" data-id="${e(item.item_id)}" data-option="${e(o.id)}" title="${e(o.consequence)}">${e(o.label)}</button>`).join('');
    const draft=decisionDrafts.get(item.item_id);
    return `<div class="row" data-item-id="${e(item.item_id)}"><div>${dot(red?'red':'yellow')}</div><div><div class="row-title"><button class="text-button" data-action="expand" data-id="${e(item.item_id)}" aria-expanded="${expanded.has(item.item_id)}">${e(pkg.conclusion)}</button><span class="mono muted">${e(pkg.owner)} · r${pkg.contract_revision}</span></div><div class="row-note"><b>Trigger</b> ${e(pkg.trigger)} · <b>Evidence</b> ${e(pkg.trigger_evidence.map(x=>x.summary).join('; ')||'none')} · <b>Impact</b> ${e(pkg.impact)} · <b>Recommendation</b> ${e(pkg.recommendation)} · <b>Expires</b> ${e(formatTime(pkg.expires_at))}</div>${decided?`<div class="row-note mono">${e(decided)}${item.effect_detail?` · ${e(item.effect_detail)}`:''} · ${stamp(item.updated_at)}</div>`:''}${draft?`<div role="status">Draft answer retained: ${e(draft)}. Refresh the current package before retrying.</div>`:''}${waitNote(item)}${expanded.has(item.item_id)?`<div class="facts"><b>Conclusion</b><span>${e(pkg.conclusion)}</span><b>Trigger evidence</b>${pkg.trigger_evidence.map(x=>`<span>${e(x.summary)} · <code>${e(x.reference)}</code>${x.stale?' · stale':''}</span>`).join('')||'<span>None</span>'}<b>Impact</b><span>${e(pkg.impact)}</span><b>Recommendation</b><span>${e(pkg.recommendation)}</span><b>Owner / expiry</b><span>${e(pkg.owner)} · ${e(formatTime(pkg.expires_at))}</span><b>Option effects</b><span>${pkg.options.map(o=>`<strong>${e(o.label)}</strong>: ${e(o.effect)} — ${e(o.consequence)}`).join('<br>')}</span>${sourceLink(pkg.source_link)}</div>`:''}</div><div class="actions">${options}${button('Details','attention-evidence',item.item_id)}${waitsSettled()&&state.waits&&item.state==='open'&&!watchingWait(item.item_id)?(waitsDisabled()?'<span class="muted wait-create-disabled" role="note">Condition waits are disabled on this server</span>':button('Wait for condition…','wait-create',item.item_id)):''}</div></div>`;
  }
  function receipt(item) {const verified=item.effect_state==='succeeded',failed=['failed','unknown'].includes(item.effect_state);return `<div class="row receipt"><div>${verified?'✓':failed?'!':'…'}</div><div><div class="row-title">${e(item.conclusion)}</div><span class="mono muted">${e(item.owner)} · ${stamp(item.updated_at)} · ${verified?'effect verified':failed?`effect ${e(item.effect_state)} — not successful`:'answer recorded · applying in Inbox'}</span></div></div>`;}
  function followUpRow(entry) {const item=entry.item,effects=entry.occurred_effects.length?entry.occurred_effects.map(effect=>`${effect.kind}: ${JSON.stringify(effect.evidence)}`).join('; '):'None recorded yet';return `<div class="row follow-up" data-item-id="${e(item.item_id)}"><div>${dot(entry.stage==='failed'||entry.stage==='unknown'?'red':'yellow')}</div><div><div class="row-title">${e(item.conclusion)} <span class="mono muted">${e(entry.stage.replaceAll('_',' '))}</span></div><div class="row-note"><b>Occurred effects</b> ${e(effects)} · <b>Remaining responsibility</b> ${e(entry.remaining_responsibility)} · <b>Next action</b> ${e(entry.next_action)}</div></div></div>`;}
  function renderDecide() {
    if(!applied.has('attention'))return `<h1>Decide</h1>${sliceView('attention')}${waitSection()}`;
    const waitsLoading=!waitsSettled(),nowIds=new Set(state.attention.now.map(x=>x.item_id));
    const items=[...state.attention.now,...state.attention.inbox].filter(x=>nowIds.has(x.item_id)||revealed.has(x.item_id)||!watchingWait(x.item_id));
    const followUps=state.attention.followUps,asks=agentAsks(),automatic=state.attention.automaticToday;
    const group=(title,rows,note)=>rows.length?`<section aria-label="${title}"><div class="section-heading"><h2>${title}</h2><small>${rows.length} decisions · ${note}</small></div><div class="list">${rows.map(x=>receipts.get(x.item_id)||decisionRow(x)).join('')}</div></section>`:'';
    const owed=group('Now',items.filter(x=>nowIds.has(x.item_id)),'needs your attention now')+group('Inbox',items.filter(x=>!nowIds.has(x.item_id)),'can be handled later');
    const recent=[...receipts].filter(([id])=>!items.some(x=>x.item_id===id)&&!followUps.some(x=>x.item.item_id===id)).map(([,html])=>html).join('');
    return `<h1>Decide</h1><div class="summary">${waitsLoading?'Loading decisions owed…':decideTopLine(items,asks,automatic)}</div>${askSection(asks)}${waitsLoading?`<div class="section-heading"><h2>Now / Inbox</h2></div>${empty('Loading…')}`:owed+recent|| (asks.length?'':empty(`Nothing owed. Agents self-resolved ${automatic} decisions today.`))}${state.attention.followUpsError?`<div class="section-heading"><h2>Work</h2></div>${empty(`Follow-ups unavailable: ${state.attention.followUpsError}`)}`:followUps.length?`<div class="section-heading"><h2>Work</h2><small>Answers recorded · effects still applying or awaiting verification</small></div><div class="list">${followUps.map(followUpRow).join('')}</div>`:''}${waitSection()}<div class="section-heading"><h2>Within contract</h2><small>Automatic · no decision required</small></div><div class="list auto">${dot('blue')}<span><strong class="mono">${automatic}</strong> handled without you</span><button class="text-button" data-done="automatic">Inspect Done ↗</button></div><div class="section-heading"><h2>Done <span class="muted mono">${state.attention.doneTotal}</span></h2><button data-done="all">Show receipts</button></div>`;
  }
  // Condition waits (Phase B §10.2). Every state, fact and action comes from the server read model; the page
  // never infers Answer/Resume from runtime strings. Watching is quiet: one row per wait, updated in place.
  const WAIT_STATE = {watching:['Watching','blue'],ready:['Condition met','green'],unavailable:['Source unavailable','red'],expired:['Stopped watching','red'],cancelled:['Cancelled','blue']};
  const watchingWait = itemId => (state.waits||[]).find(m=>m.wait.item_id===itemId&&m.wait.state==='watching');
  const findWait = waitId => (state.waits||[]).find(m=>m.wait.wait_id===waitId);
  // A 501 here is a deployment fault (no server-side actor identity), not "the feature is off" — the
  // server says that with the §14.1 gate instead. Hiding the section would make a broken install look
  // like a configured one, so every failure, 501 included, reaches waitSection as an error.
  async function loadWaits() {try {const data=await fetchJson('/api/waits?limit=200');return {waits:data.items,waitsGate:data.gate||null,waitsError:null};} catch(error) {return {waits:null,waitsGate:null,waitsError:error.status===501?'this server has no operator identity configured (OVERLOAD_ACTOR)':(error.message||String(error))};}}
  // Until the waits slice settles, which Decide items a watching wait hides (and whether wait creation is offered) is
  // unknown: the owed list, its counts and every wait affordance stay in a loading state rather than guess.
  const waitsSettled = () => applied.has('waits')||failures.has('waits');
  // §14.3: only the server's gate (list `gate`, row `observation`) says observation is paused; never guessed client-side.
  const waitsDisabled = () => state.waitsGate?.enabled === false;
  const PAUSED_OUTCOME = 'Observation paused · condition waits are disabled on this server, so the source is not being checked and nothing will change until they are re-enabled';
  function waitOutcome(w, observation) {
    if(observation?.state==='paused')return PAUSED_OUTCOME;
    const returned=w.disposition_state==='redecision_recorded'?` · original decision returned to you ${formatTime(w.disposition_at)}`:w.disposition_state==='pending'?' · returning the original decision to you on the next check':'';
    if(w.state==='watching')return `Watching quietly · no decision owed until the condition is met${w.unchanged_count?` · unchanged for ${w.unchanged_count} check${w.unchanged_count===1?'':'s'}`:''}`;
    if(w.state==='ready')return `Condition met ${formatTime(w.ready_at)}${returned}. Being met grants no new permission.`;
    if(w.state==='unavailable')return `Source can no longer be watched (${w.state_reason||w.last_error_kind||'unavailable'})${returned}`;
    if(w.state==='expired')return `${w.state_reason==='transient_budget_exhausted'?'Source kept failing':'Deadline passed'}; the condition was not confirmed and the work has not failed${returned}`;
    return `Cancelled ${formatTime(w.updated_at)}${w.state_reason?`: ${w.state_reason}`:''}`;
  }
  function waitRecovery(c) {
    if(c.state==='available')return c.action==='answer_live_request'?'The original session is blocked on this question and its answer consumer is live':'Resume is not offered from this page';
    return c.state==='unsupported'?`Not supported here (${c.reason}) — continue in the original session`:`Unknown (${c.reason}) — check the original session before acting`;
  }
  function waitJump(url) {const match=/^\/api\/(jump|jump-session)\/([^/]+)$/.exec(url||'');if(!match)return '';const id=decodeURIComponent(match[2]);return `<button class="btn jump" data-route="${match[1]}" data-id="${e(id)}" data-binding="${e(id)}">Jump to original session</button><span class="jump-status" aria-live="polite"></span>`;}
  function waitRow(model) {
    const w=model.wait,paused=model.observation?.state==='paused',[label,color]=paused?['Observation paused','yellow']:WAIT_STATE[w.state]||[w.state,'blue'],a=model.actions,err=model.error,itemOpen=model.attention&&['open','applying'].includes(model.attention.state);
    const exit=w.state==='ready'?'Re-decide now':w.state==='unavailable'||w.state==='expired'?'Decide without this wait':'';
    const buttons=[a.answer?button('Answer in original decision','wait-review',w.item_id):'',exit&&itemOpen?button(exit,'wait-review',w.item_id):'',waitJump(a.jump_url),a.cancel?button('Cancel wait','wait-cancel',w.wait_id):''].join('');
    return `<div class="row wait" data-wait-id="${e(w.wait_id)}" data-wait-state="${e(w.state)}" data-version="${e(w.version)}"${paused?' data-observation="paused"':''}><div>${dot(color)}</div><div><div class="row-title"><span>${e(model.condition_summary)}</span><span class="badge">${e(label)}</span><span class="mono muted">v${e(w.version)}</span></div><div class="row-note"${paused?' role="status"':''}>${e(waitOutcome(w,model.observation))}</div><dl class="facts">`+
      `<dt>Last confirmed</dt><dd>${e(model.latest_observation.summary)} · ${e(formatTime(model.latest_observation.confirmed_at))}</dd>`+
      `<dt>Next check</dt><dd>${paused?'— paused, no check scheduled while condition waits are disabled':w.state==='watching'?e(formatTime(model.schedule.next_check_at)):'— not watching'}</dd>`+
      `<dt>Deadline</dt><dd>${e(formatTime(model.schedule.deadline_at))}</dd>`+
      `<dt>When met</dt><dd>${w.disposition==='authorized_resume'?'Continue only under the exact pre-authorized scope, re-verified first':'Return the original decision to you to re-decide'}</dd>`+
      `<dt>Source errors</dt><dd>${err?`${e(err.kind)}${err.detail?`: ${e(err.detail)}`:''} · ${e(err.failures)}/${e(err.budget)} consecutive transient failures${err.retry_after_at?` · retry after ${e(formatTime(err.retry_after_at))}`:''}`:'None'}</dd>`+
      `<dt>Recovery</dt><dd>${e(waitRecovery(model.recovery_capability))}</dd>`+
      `<dt>History</dt><dd>created ${e(formatTime(w.created_at))}${w.ready_at?` · met ${e(formatTime(w.ready_at))}`:''}${w.disposition_at?` · returned ${e(formatTime(w.disposition_at))}`:''} · last change ${e(formatTime(w.updated_at))}</dd></dl>${buttons?`<div class="actions">${buttons}</div>`:''}</div></div>`;
  }
  function waitSection() {
    if(!waitsSettled())return '';
    if(state.waits===null)return state.waitsError?`<div class="section-heading"><h2>Waiting on conditions</h2><small role="alert">Unavailable: ${e(state.waitsError)}</small></div>`:'';
    if(!state.waits.length)return '';
    const watching=state.waits.filter(m=>m.wait.state==='watching'),history=state.waits.filter(m=>m.wait.state!=='watching').slice(0,20);
    return `<div class="section-heading"><h2>Waiting on conditions</h2><button class="text-button" data-action="toggle-waits" aria-expanded="${state.waitsOpen}">${watching.length} watching${waitsDisabled()&&watching.length?' (observation paused)':''} · ${history.length} recent · ${state.waitsOpen?'hide':'show'}</button></div>${state.waitsOpen?`<div class="list waits">${watching.map(waitRow).join('')}${history.length?`<div class="row-note">Recent outcomes</div>${history.map(waitRow).join('')}`:''}</div>`:''}`;
  }
  function waitNote(item) {
    const model=(state.waits||[]).find(m=>m.wait.item_id===item.item_id&&m.wait.state!=='cancelled');
    if(!model)return '';
    const w=model.wait;
    return `<div class="row-note wait-note" role="status"><b>Condition wait</b> ${e(WAIT_STATE[w.state]?.[0]||w.state)} — ${e(model.condition_summary)} · ${e(waitOutcome(w,model.observation))}</div>`;
  }
  function workWaits(workId) {const rows=(state.waits||[]).filter(m=>m.wait.work_id===workId);return rows.length?`<h3>Condition waits <small class="muted">${rows.filter(m=>m.wait.state==='watching').length} watching · ${rows.length} total</small></h3><div class="list waits">${rows.map(waitRow).join('')}</div>`:'';}
  function taskBadge(v, fallback='—') { return `<span class="badge">${e(v||fallback)}</span>`; }
  function taskTable(headers, rows) { return `<div class="table-wrap"><table><thead><tr>${headers.map(h=>`<th>${e(h)}</th>`).join('')}</tr></thead><tbody>${rows||`<tr><td colspan="${headers.length}">暂无</td></tr>`}</tbody></table></div>`; }
  function acceptanceBadge(value) {
    return taskBadge(
      {
        draft: "草稿",
        pending: "待验收",
        accepted: "已接受",
        rejected: "已拒绝",
        invalidated: "已失效",
      }[value] || "草稿",
    );
  }
  function submissionBadge(submission) {
    const state = submission?.state || submission,
      label =
        {
          pending: "未提交",
          pushed: "已推送",
          pr_created: "PR 已创建",
          merged: "已合并",
          failed: "提交失败",
          unsupported: "需要人工发布",
        }[state] || "未提交";
    if (state === "pr_created" && submission?.external_ref) {
      const match = submission.external_ref.match(/\/pull\/(\d+)(?:\/)?$/);
      return `<a class="badge" href="${e(submission.external_ref)}" target="_blank" rel="noopener noreferrer">${e(match ? `PR #${match[1]}` : label)}</a>`;
    }
    return taskBadge(label);
  }
  function manifestAcceptance(manifest) {
    return manifest?.acceptance
      ? manifest.acceptance.invalidated_at
        ? "invalidated"
        : manifest.acceptance.verdict
      : "draft";
  }
  function manifestSection(d) {
    const rows = state.taskManifests || [],
      accepted = rows.find(
        (x) =>
          x.acceptance?.verdict === "accepted" &&
          !x.acceptance.invalidated_at &&
          (!x.submission || x.submission.state === "failed"),
      ),
      acceptedAny = rows.find(
        (x) =>
          x.acceptance?.verdict === "accepted" && !x.acceptance.invalidated_at,
      ),
      submitTitle = accepted
        ? "提交已接受的清单"
        : acceptedAny
          ? "该清单已有进行中或完成的提交"
          : "须先有未失效且已接受的清单",
      base =
        d.executions
          ?.map((x) => {
            try {
              return JSON.parse(x.ledger_evidence || "{}").base_ref;
            } catch {
              return null;
            }
          })
          .find(Boolean) || "main";
    return `<section class="card"><h2>交付物清单</h2>${taskTable(["built_at", "entries", "验收", "提交", "manifest_id"], rows.map((x) => `<tr><td>${e(formatTime(x.built_at))}</td><td>${e(x.entries)}</td><td>${acceptanceBadge(manifestAcceptance(x))}</td><td>${submissionBadge(x.submission)}</td><td><code>${e(String(x.manifest_id).slice(0, 8))}</code></td></tr>`).join(""))}<div class="task-manifest-actions"><label>验证证据 JSON<textarea id="manifest-verification" placeholder='[{"kind":"test","at":0}]'></textarea></label><button data-action="task-manifest">生成清单并请求验收</button><label>Base ref <input id="submission-target" value="${e(base)}"></label><button data-action="task-submit"${accepted ? ` data-id="${e(accepted.acceptance.acceptance_id)}"` : " disabled"} title="${e(submitTitle)}">提交为 PR</button><button data-action="task-poll">刷新提交状态</button></div>${state.taskDrift ? `<div class="error"><b>manifest_drift</b>${json(state.taskDrift)}</div>` : ""}</section>`;
  }
  function taskList() { const track=state.taskTrack||'tracking', works=state.mgmtWorks||[]; return `<h1>Tasks</h1><p class="summary">治理工作项</p><div class="tabs">${['tracking','paused','archived'].map(t=>`<a href="/tasks?track=${t}" class="${track===t?'active':''}" data-task-track="${t}">${t==='tracking'?'跟踪中':t==='paused'?'已暂停':'已归档'}</a>`).join('')} <button data-action="task-scan">扫描</button></div>${track==='archived'?'<p class="meta">未作为正式 Work 完成（可升级后走验收）</p>':''}<div class="list">${works.length?works.map(w=>`<a class="card drill" href="/tasks/${encodeURIComponent(w.work_id)}" data-task-id="${e(w.work_id)}"><h2>${e(w.discovered_title||w.title||w.work_id)}</h2>${taskBadge(w.origin_mode==='discovered'?'未契约治理':null,'未契约治理')}${taskBadge(w.track_state==='archived'?'已归档':w.track_state,'tracking')}${taskBadge(w.coverage,'coverage 未知')}<p class="meta">${w.track_state==='archived'?'未作为正式 Work 完成（可升级后走验收）':`${e(w.state||'')} · ${e(w.executions||0)} executions · ${e(formatTime(w.updated_at))}`}</p></a>`).join(''):empty('暂无工作项')}</div>`; }
  function relationSection(d) {
    const active=(d.links||[]).filter(x=>!x.superseded_at), uncertain=active.filter(x=>x.confidence==='uncertain');
    const rows=links=>links.map(x=>`<tr><td>${e(x.subject)}</td><td>${e(x.relation)}</td><td>${e(x.object)}</td><td>${e(x.confidence)}</td><td>${e(x.evidence_ref)}${x.reason?`<br>${e(x.actor)} · ${e(x.reason)}`:''}</td><td>${x.superseded_at?'已纠正':button('纠错','task-correct',x.link_id)}</td></tr>`).join('');
    return `<section class="card"><h2>来源与归属</h2><p>只纠正关联，不改写历史。无写入证据的工作区文件不归属任何执行。</p>${taskTable(['执行/来源','关系','产物','可信度','证据','操作'],rows(active.filter(x=>x.confidence!=='uncertain')))}<details><summary>不确定关联 (${uncertain.length})</summary>${taskTable(['执行/来源','关系','产物','可信度','证据','操作'],rows(uncertain))}</details><details><summary>纠错历史 (${(d.links||[]).filter(x=>x.superseded_at).length})</summary>${taskTable(['执行/来源','关系','产物','可信度','证据','状态'],rows((d.links||[]).filter(x=>x.superseded_at)))}</details></section><section class="card"><h2>相关工作</h2>${d.canonical_work_id!==d.work_id?`<p>此工作已归为别名；<a href="/tasks/${encodeURIComponent(d.canonical_work_id)}">查看主工作</a>。历史保留，不能重新启用跟踪。</p>`:''}${(d.aliases||[]).map(x=>`<p>别名来源：<a href="/tasks/${encodeURIComponent(x.alias_work_id)}">${e(x.title||x.alias_work_id)}</a> · ${e(x.reason)}</p>`).join('')}<details><summary>可能相关 (${(d.hints||[]).length})</summary>${(d.hints||[]).map(x=>`<p><a href="/tasks/${encodeURIComponent(x.other_work_id)}">${e(x.title||x.other_work_id)}</a> · ${e(x.reason)}</p>`).join('')}</details>${d.canonical_work_id===d.work_id?button('设为其他工作的别名','task-alias',d.work_id):''}<p class="meta">别名不可撤销；仅聚合展示，不合并存储。本期不支持 Work 拆分。</p></section>`;
  }
  function taskDetail(d) {
    const input =
      (d.inputs || []).find((x) => x.input_id === d.input_head) ||
      (d.inputs || [])[0] ||
      {};
    const host = (d.executions || [])[0]?.host || "local";
    const artifacts = d.artifacts || [],
      versions = new Map(
        artifacts.map((a) => [
          a.artifact_id,
          artifacts.filter((x) => x.artifact_id === a.artifact_id).length,
        ]),
      ),
      exec = d.executions || [],
      att = (d.attention || []).filter(
        (x) => x.state === "open" || x.status === "open",
      ),
      hs = d.handoffs || [];
    const latestManifest = (state.taskManifests || [])[0];
    return `<div class="task-detail"><p><a href="/tasks">← Tasks</a></p><h1>${e(d.discovered_title || d.title || d.work_id)}</h1><p>${e(d.state || "")} ${taskBadge(d.track_state === "archived" ? "已归档" : d.track_state)} ${taskBadge(d.origin_mode === "discovered" ? "未契约治理" : null, "未契约治理")}</p>${d.track_state === "archived" ? '<p class="meta">未作为正式 Work 完成（可升级后走验收）</p>' : ""}<section class="card"><h2>一句话结论</h2><p>${e(d.summary || d.conclusion || d.title || "待治理工作项")}</p><h3>当前输入头版本摘录</h3><p>${e(String(input.content || input.text || input.body || "").slice(0, 200))}</p></section><section class="card"><h2>产物列表</h2>${taskTable(["path / 来源", "version", "版本数", "验收", "提交", "共享"], artifacts.map((a) => `<tr><td>${e(a.display_path || a.path)}<br><small>来源 ${e(a.work_id)} · ${a.producer==='multiple'?'多个执行触碰':e(a.producer||'unknown')}${a.stale_capture?' · 内容可能已被后续修改':''}</small></td><td><code>${e(String(a.content_sha256 || a.version_id || "").slice(0, 8))}</code></td><td>${e(a.version_count || a.versions || versions.get(a.artifact_id) || 1)}</td><td>${acceptanceBadge(a.acceptance_state || manifestAcceptance(latestManifest))}</td><td>${a.submission_state ? submissionBadge(a.submission_state) : submissionBadge(latestManifest?.submission)}</td><td>${taskBadge(a.shareable === 1 ? "可分享" : null, "不可分享")}</td></tr>`).join(""))}</section><section class="card"><h2>执行列表</h2>${taskTable(["agent", "host", "exec_state", "coverage", "started"], exec.map((x) => `<tr><td>${e(x.agent)}</td><td>${e(x.host||String(x.stable_id||'').split(':')[0])}</td><td>${e(x.exec_state || x.state)}</td><td>${e(x.source_coverage || x.coverage)}</td><td>${e(formatTime(x.started_at || x.started))}${x.stable_id ? `<br><a href="/ledger?session=${encodeURIComponent(x.stable_id)}">返回原现场</a>` : ""}</td></tr>`).join(""))}</section><section class="card"><h2>待决策</h2>${att.map((x) => `<p>${e(x.summary || x.title || x.item_id)}</p>`).join("") || empty("暂无待决策")}</section>${manifestSection(d)}${relationSection(d)}<section class="card"><h2>Agent 接力记录</h2>${taskTable(["id", "target", "host", "state"], hs.map((x) => `<tr><td>${e(x.handoff_id || x.id)}</td><td>${e(x.target_agent)}</td><td>${e(x.target_host)}</td><td>${e(x.state)}</td></tr>`).join(""))}</section><section class="card"><h2>交给另一个 Agent</h2><form id="task-handoff" data-work-id="${e(d.work_id)}"><label>Agent <select name="target_agent"><option>pi</option><option>omp</option><option>claude</option></select></label><label>Host <input name="target_host" value="${e(host)}"></label><label><input type="checkbox" name="isolate"> isolate</label><div id="override-wrap" hidden><p>原执行可能仍在旧目录运行。请确认隔离及争用风险。</p><label>责任人 <input name="override_actor"></label><label>理由 <input name="override_reason"></label></div><button type="button" data-action="task-preconditions">检查前置条件</button><button type="submit" class="primary">生成交接点</button><div id="task-preconditions"></div><div id="task-handoff-error" role="alert"></div></form></section></div>`;
  }
  function renderTasks() { return state.taskDetail ? taskDetail(state.taskDetail) : taskList(); }
  function renderLedger() {const m=state.ledger,pct=m.rework.total?Math.round(m.rework.caused/m.rework.total*100):0;return `<div class="toolbar"><h1>Ledger</h1><select id="period" aria-label="Ledger period"><option value="week" ${state.range==='week'?'selected':''}>This week</option><option value="day" ${state.range==='day'?'selected':''}>Today</option></select><button data-action="export">Export CSV</button></div><p class="summary">${state.range==='week'?'This week':'Today'} you were the bottleneck for ${duration(m.bottleneck.total_ms)} across ${m.bottleneck.work_count} works.${m.coverage<1?` · coverage ${Math.round(m.coverage*100)}%`:''}</p><div class="metrics">${metric('Waiting',duration(m.waiting.total_ms),`median ${duration(m.waiting.median_ms)}`,m.waiting.series)}${metric('Rework you caused',`${m.rework.caused} / ${m.rework.total}`,`${pct}%`,m.rework.series)}${metric('Redirects',`${m.redirects.count} (${m.redirects.unplanned} unplanned)`,`lost ${duration(m.redirects.lost_ms)}`,m.redirects.series)}${metric('Sunk to rules',`${m.rules.hits} ${m.rules.delta>=0?'↑':'↓'}${Math.abs(m.rules.delta)}`,`${m.rules.share.toFixed(0)}% of decisions`,m.rules.series)}${metric('Death delay',duration(m.death.median_ms),`oldest: &quot;${e(m.death.oldest?.title??'—')}&quot;`,m.death.series)}</div><h2>Slowest decisions</h2><p class="muted">Waiting = asked → decided, or now while still owed. Raw rows behind the median.</p><table><thead><tr><th>Work</th><th>Asked</th><th>Decided</th><th>Waited</th><th>Chose</th><th>Effect</th></tr></thead><tbody>${m.slowest.map(r=>`<tr><td>${e(r.title)}</td><td class="mono">${stamp(r.asked_at)}</td><td class="mono">${stamp(r.decided_at)}</td><td class="mono">${duration(r.waited_ms)}</td><td>${e(r.chose??'—')}</td><td>${e(r.effect_state??'—')}</td></tr>`).join('')}</tbody></table>`;}
  function contractFacts(w) {const c=w.contract;return `<div class="facts"><b>Objective</b><span>${e(c?.objective??'—')}</span><b>Acceptance</b><span>${(c?.acceptance||[]).map(x=>e(x.description)).join('<br>')||'—'}</span><b>Scope</b><span class="mono">${e(JSON.stringify(c?.scope??null))}</span><b>Budget</b><span class="mono">${e(JSON.stringify(c?.budget??null))}</span><b>Stop conditions</b><span>${(c?.stop_conditions||[]).map(x=>e(x.description)).join('<br>')||'—'}</span><b>Decision owner</b><span>${e(c?.decision_owner??'—')}</span></div><p class="mono muted">updated ${stamp(w.updated_at)}</p>`;}
  function renderWorks() {return `<h1>Works</h1><p class="muted">Contracts, not agent transcripts.</p>${state.works.filter(w=>w.state!=='candidate').map(w=>`<details class="work" data-work-id="${e(w.work_id)}"${openWorks.has(w.work_id)?' open':''}><summary>${e(w.title)} <span class="mono muted">${e(w.state)} · r${w.revision}</span></summary>${contractFacts(w)}${workWaits(w.work_id)}</details>`).join('')}`;}
  function renderCandidates() {const candidates=state.works.filter(w=>w.state==='candidate');
    // Active operator works created this week are the best available promotion signal; no promoted_at exists.
    const promoted=state.works.filter(w=>w.state==='active'&&w.source==='operator'&&w.created_at>=Date.now()-7*86400000).length;
    return `<h1>Candidates</h1><p class="summary">${candidates.length} candidates · ${promoted} promoted this week · ${candidates.filter(w=>w.created_at<Date.now()-14*86400000).length} older than 14 days</p><form id="capture" class="capture"><input name="idea" id="candidate-title" aria-label="New candidate" placeholder="Capture an idea without interrupting active work…" required><button>Add candidate</button></form><div class="list">${candidates.map(w=>`<div class="row"><span>${dot('blue')}</span><div><div class="row-title">${e(w.title)} <span class="mono muted">${Math.floor((Date.now()-w.created_at)/86400000)}d old</span></div><details><summary>Promote to work</summary><form class="promote" data-id="${e(w.work_id)}"><label>Objective<textarea name="objective" required></textarea></label><label>Acceptance<textarea name="acceptance" required></textarea></label><button disabled>Promote</button></form></details></div><span class="mono muted">candidate</span></div>`).join('')}</div>`;}
  const bindingFor = (row) => row.binding ?? (row.host && row.host !== "local" ? `ssh ${row.host}` : "-");
  const formatDuration = (ms) => {
    const minutes = Math.floor(ms / 60000);
    return minutes < 60 ? `${minutes} 分钟` : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
  };
  const hungLabel = { turn_hung: "无进展", dead_connection: "连接已死" };
  const hungImpact = { turn_hung: "回合已停滞，上下文持续占用", dead_connection: "连接已断，会话无法继续" };
  const ASK_IMPACT = "会话挂起等待回答，此期间无进展";
  const ageText = (ms) => { const seconds = Math.floor(ms / 1000); if (seconds < 60) return `${seconds} 秒`; const minutes = Math.floor(ms / 60000); return minutes < 60 ? `${minutes} 分钟` : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`; };
  const AGE_WARN_MS = 30 * 60 * 1000;
  const zombieHint = { stalled: "事件流已停止，需人工确认会话是否还在运行。", dead_incarnation: "进程已消失，记录保留供核查，无需动作。", telemetry_gap: "遥测出现缺口，可能丢失部分事件。", handoff_blocked: "Agent 已交接但未完成：决定是续跑、改派还是关闭。" };
  const handoffStatus = { partial: "部分完成", blocked: "受阻", complete: "已完成", unknown: "状态不明" };
  // AGENTS.md 决策卡最小载荷：结论、证据、要决定什么。HANDOFF.md 的字段就是那三样，卡上直接摆出来，不让人再去开文件。
  const handoffLine = (handoff) => handoff
    ? `<div class="impact-line">${escapeHtml(handoffStatus[handoff.status] ?? handoff.status)} · 未决 ${escapeHtml(handoff.uncertainties)} 项${handoff.task ? ` · ${escapeHtml(handoff.task)}` : ""}${handoff.next_owner ? ` · 下一责任人 ${escapeHtml(handoff.next_owner)}` : ""} · <code>${escapeHtml(handoff.path)}</code></div>`
    : "";

  const ageChip = value => e(value == null ? '—' : humanDuration(Date.now()-value));
  const keyValueTable = rows => `<dl>${rows.map(([key,value])=>`<dt>${e(key)}</dt><dd>${value}</dd>`).join('')}</dl>`;
  function resumeCapability(row) { const capability=row.resume_capability; if(capability?.resumable) return `<button class="resume" data-id="${e(row.stable_id)}" data-adapter="${e(capability.runtime)}">Resume</button>`; return `<span class="meta">${e(!capability?'Resume unavailable':capability.state==='unknown'?`Resume unknown (${capability.reason}) — check the original session`:`Resume not supported (${capability.reason})`)}</span>`; }
  function rowCheckbox(id) {
    return `<input class="row-select" type="checkbox" data-id="${escapeHtml(id)}" ${state.selected.has(id) ? "checked" : ""} aria-label="选择 ${escapeHtml(id)}">`;
  }

  /** Every stable_id in the product is a door into the session's own history. */
  function sessionLink(id) {
    return `<a href="#" class="drill" data-id="${escapeHtml(id)}">${escapeHtml(id)}</a>`;
  }

  function missingJumpTarget(row) {
    return row.host_probe_error ? `跳转目标探测失败：${escapeHtml(row.host_probe_error)}` : "暂无可跳转目标";
  }

  /** Binding chip + copy/open pair, shared by decision cards and hung cards. */
  function jumpActions(row, idField, route) {
    const chip = `<span class="chip">${escapeHtml(bindingFor(row))}</span>`;
    if (!row.binding) return `${chip}<span>${missingJumpTarget(row)}</span>`;
    const routeAttr = route ? ` data-route="${route}"` : "";
    return `${chip} <button class="btn copy-jump" data-binding="${escapeHtml(row.binding)}">复制</button><button class="btn primary jump" data-id="${escapeHtml(row[idField])}"${routeAttr} data-binding="${escapeHtml(row.binding)}">打开</button><span class="jump-status" aria-live="polite"></span>`;
  }

  function decisionCard(row) {
    const isOrchestratorGate = row.detail && typeof row.detail.gate === "string";
    // A live ask advertises its mailbox target (approval_id + consumer_owner);
    // legacy gate rows fall back to request_id and the gate's owner. Anything
    // without a target stays inert chips — Ack is never an answer.
    const approvalId = row.detail?.approval_id ?? (isOrchestratorGate ? row.detail.request_id : undefined);
    const consumerOwner = row.detail?.consumer_owner ?? (isOrchestratorGate ? (row.detail.gate === "action" ? "extension" : "orchestrator") : undefined);
    const age = Date.now() - row.created_at;
    const options = row.decision_item_id ? `<a href="/decide?item=${encodeURIComponent(row.decision_item_id)}">Review original decision</a>` : Array.isArray(row.options) && row.options.length ? `<div class="option-chips">${row.options.map((option) => approvalId && consumerOwner ? `<button class="btn primary answer" data-approval-id="${escapeHtml(approvalId)}" data-consumer-owner="${escapeHtml(consumerOwner)}" data-answer="${escapeHtml(option)}">${escapeHtml(option)}</button>` : `<span class="option-chip">${escapeHtml(option)}</span>`).join("")}</div>` : "";
    const gate = isOrchestratorGate ? `<div class="meta">门禁：${escapeHtml(row.detail.gate)}${row.detail.class ? ` · 类别：${escapeHtml(row.detail.class)}` : ""}${row.detail.rule ? ` · 规则：${escapeHtml(row.detail.rule)}` : ""}${row.detail.command ? ` · 命令：${escapeHtml(row.detail.command)}` : ""}${row.detail.bot_status ? ` · 决策机器人：${escapeHtml(row.detail.bot_status)}${row.detail.bot_outcome ? ` (${escapeHtml(row.detail.bot_outcome)})` : ""}` : ""}</div>` : "";
    return `<article class="card decision-card">${rowCheckbox(row.request_uid)}<div class="card-main"><div class="headline"><span class="dot red"></span>${escapeHtml(row.summary || row.detail?.question || row.detail?.prompt || `${row.kind} 需要决策`)}</div><div class="meta">${sessionLink(row.stable_id)} · ${escapeHtml(row.host || "未知主机")} · <span class="age-chip${age >= AGE_WARN_MS ? " age-warn" : ""}" title="${escapeHtml(formatTime(row.created_at))}">等待 ${ageText(age)}</span></div>${gate}<div class="impact-line">${ASK_IMPACT}</div>${options}</div><div class="actions"><button class="btn danger ack" data-id="${escapeHtml(row.request_uid)}">确认并归档</button>${jumpActions(row, "request_uid", "jump")}</div></article>`;
  }

  function hungCard(row) {
    const evidence = row.detail?.local ? `${row.detail.local} -> ${row.detail.peer}` : bindingFor(row);
    const resumeBtn = resumeCapability(row);
    return `<article class="decision-card hung">
      <div class="decision-card-head"><strong>${sessionLink(row.stable_id)}</strong><span class="chip">${escapeHtml(hungLabel[row.q5_reason] ?? row.q5_reason)}</span></div>
      <div class="impact-line">${escapeHtml(hungImpact[row.q5_reason] ?? "会话异常，需人工确认")}</div>
      <div class="decision-card-meta">卡住 ${escapeHtml(formatDuration(row.hung_ms))} · 最后进展 ${ageChip(row.since)}</div>
      <div class="decision-card-meta">证据 <code>${escapeHtml(evidence)}</code></div>
      <div class="decision-card-actions">${jumpActions(row, "stable_id", "jump-session")}${resumeBtn}</div>
    </article>`;
  }

  function zombieCard(group) { return `<article class="card"><div class="card-main"><h3>${e(group.q5_reason)}</h3><p>${e(zombieHint[group.q5_reason] || 'Needs review.')}</p>${(group.rows||[]).map(row=>`<div class="inline">${sessionLink(row.stable_id)} · ${e(formatTime(row.last_event_at))}${resumeCapability(row)}${jumpActions(row,'stable_id','jump-session')}${handoffLine(row.handoff)}</div>`).join('')}</div></article>`; }
  function renderDetail() {
    const view = state.detail;
    if (!view) { $("detail").innerHTML = failures.has("detail") ? `<p class='empty'>不可用：${escapeHtml(failures.get("detail"))}</p>` : "<p class='empty'>加载中…</p>"; return; }
    const s = view.session;
    const clocks = `事件 ${formatTime(s.last_event_at)} · 进展 ${formatTime(s.last_progress_at)} · 心跳 ${formatTime(s.last_heartbeat_at)}`;
    const head = keyValueTable([
      ["会话", escapeHtml(s.stable_id)],
      ["状态", `${escapeHtml(s.state)}${s.queue ? ` <span class="chip">${escapeHtml(s.q5_reason ? `${s.queue}/${s.q5_reason}` : s.queue)}</span>` : ""}`],
      ["运行时 / 来源", `${escapeHtml(s.runtime)} / ${escapeHtml(s.origin)}`],
      ["宿主 App", escapeHtml(s.app ?? "-")],
      ["工作区", `${escapeHtml(s.cwd)}${s.branch ? ` (${escapeHtml(s.branch)})` : ""}`],
      ["时钟", escapeHtml(clocks)],
      ["跳转", jumpActions(s,"stable_id","jump-session")],
    ]);
    const replacement = view.latest_surface_session
      ? `<article class="decision-card"><strong>此 surface 已有较新会话</strong><div class="session-meta">${escapeHtml(view.latest_surface_session.state ?? "unknown")} · 最后事件 ${escapeHtml(formatTime(view.latest_surface_session.last_event_at))}</div><div class="session-actions">${sessionLink(view.latest_surface_session.stable_id)}</div></article>`
      : "";
    const incarnations = view.incarnations.length
      ? `<table class="b-table"><thead><tr><th>写入者</th><th>域</th><th>pid</th><th>启动</th><th>最后可见</th></tr></thead><tbody>${view.incarnations.map((row) => `<tr><td>${escapeHtml(row.writer_id)}</td><td>${escapeHtml(row.liveness_domain)}</td><td>${escapeHtml(row.pid)}</td><td>${escapeHtml(formatTime(row.started_at))}</td><td>${escapeHtml(formatTime(row.last_seen_at))}</td></tr>`).join("")}</tbody></table>`
      : "<p class='empty'>没有进程记录</p>";
    const requests = view.pending_requests.length
      ? `<table class="b-table"><tbody>${view.pending_requests.map((row) => `<tr><td>${escapeHtml(row.request_uid)}</td><td>${escapeHtml(row.kind)}</td><td>${escapeHtml(formatTime(row.created_at))}</td><td><code>${escapeHtml(JSON.stringify(row.detail ?? {}))}</code></td></tr>`).join("")}</tbody></table>`
      : "<p class='empty'>没有待决策请求</p>";
    const events = view.events.length
      ? `<table class="b-table"><thead><tr><th>#</th><th>时间</th><th>事件</th><th>详情</th></tr></thead><tbody>${view.events.map((row) => `<tr><td>${escapeHtml(row.ingest_seq)}</td><td>${escapeHtml(formatTime(row.at))}</td><td>${escapeHtml(row.kind)}</td><td><code>${escapeHtml(JSON.stringify(row.detail ?? {}))}</code></td></tr>`).join("")}</tbody></table>`
      : "<p class='empty'>没有事件</p>";
    $("detail").innerHTML = `<p><button class="btn" id="detail-back">← 返回会话列表</button></p>${replacement}${head}${resumeCapability(state.sessions.find(row=>row.stable_id===s.stable_id)||s)}
      <h3>进程</h3>${incarnations}<h3>待决策</h3>${requests}
      <h3>事件（最新在前，已隐藏 heartbeat）</h3>${events}`;

  }

  function conversationValue(value) {
    if (value == null) return '—';
    if (typeof value === 'string') return value;
    try { return JSON.stringify(value); } catch { return String(value); }
  }
  function conversationState(value) {
    const raw = value == null ? 'unknown' : String(value).toLowerCase();
    if (raw === 'submitting') return {label:'submitting',raw};
    if (['queued','pending','accepted','waiting'].includes(raw)) return {label:'queued',raw};
    if (['running','started','executing','in_progress','in-progress'].includes(raw)) return {label:'running',raw};
    if (['completed','complete','done','succeeded','success'].includes(raw)) return {label:'completed',raw};
    if (!value || raw === 'unknown') return {label:'unknown',raw};
    return {label:raw,raw};
  }
  function conversationStatus(value) {
    const stateValue = conversationState(value);
    const className = stateValue.label.replace(/[^a-z0-9_-]/g,'-');
    return `<span class="conversation-status status-${className}" data-state="${e(stateValue.raw)}">${e(stateValue.label)}</span>`;
  }
  function conversationAddress(conversation) {
    const address = conversation.address;
    if (typeof address === 'string') return address;
    if (address && typeof address === 'object') {
      const short = address.chatId;
      if (short != null) return `${address.instanceId} · ${short}${address.threadId ? ' · '+address.threadId : ''}`;
    }
    return conversationValue(address);
  }
  function conversationRelated(conversation) {
    const links = [];
    if (conversation.work_id) links.push(`<a href="/works" data-nav="works">Work ${e(conversation.work_id)}</a>`);
    const reference = conversation.session_reference;
    const sessionId = typeof reference === 'string' ? reference : reference?.sessionId;
    if (sessionId) links.push(`<span>Runtime session <code>${e(sessionId)}</code></span>`);
    const attentionId = conversation.attention_id ?? conversation.attention?.item_id ?? conversation.attention?.id ?? (typeof reference === 'object' ? reference?.attention_id : null);
    if (attentionId) links.push(`<a href="/decide" data-nav="decide">Attention ${e(attentionId)}</a>`);
    return links.length ? `<div class="conversation-related">${links.join('<span aria-hidden="true">·</span>')}</div>` : '';
  }
  function conversationChoice(conversation) {
    const selected = String(conversation.id) === String(state.conversationId);
    const last = Number(conversation.last_sequence ?? 0);
    return `<button type="button" class="conversation-choice${selected ? ' selected' : ''}" data-action="select-conversation" data-id="${e(conversation.id)}" aria-current="${selected ? 'true' : 'false'}"><span class="conversation-choice-title">${e(conversationAddress(conversation))}</span><span class="conversation-choice-meta">${e(conversation.owner_id ?? 'unknown owner')} · ${last ? 'last turn #'+last : 'no turns'} · ${e(formatTime(conversation.created_at))}</span></button>`;
  }
  function conversationTurn(turn) {
    const sequence = turn.sequence == null ? turn.id : `#${turn.sequence}`;
    const output = turn.output == null ? '' : `<div class="conversation-output"><span class="conversation-label">Output</span><pre>${e(conversationValue(turn.output))}</pre></div>`;
    const reason = turn.reason == null ? '' : `<p class="conversation-reason">${e(turn.reason)}</p>`;
    return `<article class="conversation-turn"><header><strong>Turn ${e(sequence)}</strong>${conversationStatus(turn.state)}<time datetime="${e(turn.created_at ?? '')}">${e(formatTime(turn.created_at))}</time></header><div class="conversation-message"><span class="conversation-label">Message</span><p>${e(turn.text ?? '')}</p></div>${output}${reason}</article>`;
  }
  function conversationPendingMarkup() {
    const pending = state.conversationPending;
    if (!pending || String(pending.conversationId) !== String(state.conversationId)) return '';
    return `<article class="conversation-turn conversation-turn-pending"><header><strong>New turn</strong>${conversationStatus(pending.state)}<time>now</time></header><div class="conversation-message"><span class="conversation-label">Message</span><p>${e(pending.text)}</p></div><p class="conversation-reason">No output has been fabricated; waiting for the server turn state.</p></article>`;
  }
  function conversationComposerMarkup() {
    const disabled = state.conversationPosting || !state.conversationId;
    const canSend = !disabled && Boolean(state.conversationDraft.trim());
    return `<form id="conversation-message" class="conversation-composer"><label for="conversation-text">Message</label><textarea id="conversation-text" name="text" rows="4" placeholder="Send a message to this conversation" ${state.conversationPosting ? 'disabled' : ''}>${e(state.conversationDraft)}</textarea><div class="conversation-composer-actions"><span class="conversation-compose-status" aria-live="polite">${state.conversationPosting ? 'submitting…' : 'Messages queue a turn; they do not approve or steer execution.'}</span><button type="submit" class="primary" ${canSend ? '' : 'disabled'}>${state.conversationPosting ? 'Submitting…' : 'Queue message'}</button></div></form>`;
  }
  function renderConversations() {
    const detail=state.conversationDetail,selected=detail?.conversation?.id===state.conversationId?detail.conversation:null;
    const list=(state.conversations.length?state.conversations.map(conversationChoice).join(''):empty('No conversations yet. Receive an authorized channel message first; this page cannot create one.'))
      +(state.conversationCursor?button('Load older conversations','conversations-more',state.conversationCursor,state.conversationListBusy?'disabled':''):'');
    const sidebar=`<section class="conversation-list" aria-label="Conversations"><h2>Choose a conversation</h2>${list}</section>`;
    if (!selected) return `${head('Conversations','Read-only conversation context and explicit queued messages.')}<section class="conversations-page">${sidebar}${state.conversationId?sliceView('conversationDetail',()=>empty('Conversation unavailable.')):'<p class="conversation-empty-hint">Choose a conversation above. New conversations arrive from an authorized channel.</p>'}</section>`;
    const turns=detail.turns,first=turns[0]?.sequence,last=turns.at(-1)?.sequence;
    const older=detail.next_before??(state.conversationHistoryCursor?.after!==undefined&&first>1?first:null);
    const historyActions=(older?button('Older messages','conversation-history',String(older),'data-direction="before"'):'')
      +(last<selected.last_sequence?button('Newer messages','conversation-history',String(last),'data-direction="after"'):'')
      +(state.conversationHistoryCursor?button('Latest messages','conversation-latest'):'');
    const binding = `<dl class="conversation-binding"><dt>Owner</dt><dd>${e(selected.owner_id ?? 'unknown')}</dd><dt>Address</dt><dd>${e(conversationAddress(selected))}</dd><dt>Session reference</dt><dd>${e(conversationValue(selected.session_reference))}</dd><dt>Created</dt><dd>${e(formatTime(selected.created_at))}</dd></dl>`;
    return `${head('Conversations','Read-only conversation context and explicit queued messages.')}<section class="conversations-page">${sidebar}<article class="conversation-panel"><div class="conversation-panel-head"><h2>${e(conversationAddress(selected))}</h2><p class="conversation-id mono">${e(selected.id)}</p></div>${binding}${conversationRelated(selected)}<section class="conversation-turns" aria-label="Conversation messages">${historyActions}${turns.map(conversationTurn).join('')||empty('No turns received yet.')}<div id="conversation-pending">${conversationPendingMarkup()}</div></section>${conversationComposerMarkup()}</article></section>`;
  }
  function mergeConversationSummaries(existing,items) {
    const rows=new Map(existing.map(item=>[item.id,item]));
    for(const item of items)rows.set(item.id,item);
    return [...rows.values()].sort((a,b)=>b.created_at-a.created_at||String(a.id).localeCompare(String(b.id)));
  }
  async function loadConversations() {
    const page=await fetchJson('/api/conversations?limit=50');
    return {conversations:state.conversationListExpanded?mergeConversationSummaries(state.conversations,page.items):page.items,
      conversationCursor:state.conversationListExpanded?state.conversationCursor:page.next_cursor};
  }
  async function loadOlderConversations(cursor) {
    if(state.conversationListBusy||state.conversationCursor!==cursor)return;
    const generation=routeGeneration;
    state.conversationListBusy=true;render();
    try {
      const page=await fetchJson(`/api/conversations?limit=50&cursor=${encodeURIComponent(cursor)}`);
      if(state.page!=='conversations'||generation!==routeGeneration)return;
      state.conversations=mergeConversationSummaries(state.conversations,page.items);
      state.conversationCursor=page.next_cursor;state.conversationListExpanded=true;
    } finally {if(generation===routeGeneration){state.conversationListBusy=false;if(state.page==='conversations')render();}}
  }
  // ── Manager (docs/plans/overload-20260928-manager-chat.md §3): read-only attention steward. ──
  const TRIAGE_GROUPS=[['user_gate','你要拍板'],['user_action','你要动手'],['agent_work','Agent 可继续']];
  const TURN_STATUS={running:'进行中',answered:'已回答',invalid_envelope:'回答格式无效',failed:'未完成',unavailable:'未配置模型'};
  function managerTiles(ctx) {
    const startOfDay=new Date();startOfDay.setHours(0,0,0,0);
    const tiles=[['需要你',ctx.attention.now.length+ctx.attention.inbox.length],['进行中',ctx.attention.follow_up.length+ctx.works.filter(w=>w.state==='active').length],['等待中',ctx.waits.filter(w=>w.state==='watching').length],['今日已完成',ctx.recent_done.filter(x=>x.updated_at>=startOfDay.getTime()).length]];
    return `<div class="metrics manager-brief">${tiles.map(([label,value])=>`<div class="metric"><div class="metric-label">${e(label)}</div><div class="metric-value">${e(value)}</div></div>`).join('')}</div>${ctx.coverage.attention_omitted||ctx.coverage.sessions_omitted?`<p class="meta">快照已截断：${e(ctx.coverage.attention_omitted)} 个事项、${e(ctx.coverage.sessions_omitted)} 个会话未纳入</p>`:''}`;
  }
  function managerTriage(turn,ctx) {
    const triage=turn?.status==='answered'?[...(turn.envelope?.triage||[])].sort((a,b)=>a.order-b.order):[];
    if(!triage.length)return '';
    const title=id=>[...(ctx?.attention.now||[]),...(ctx?.attention.inbox||[]),...(ctx?.attention.follow_up||[])].find(x=>x.item_id===id)?.conclusion||id;
    return TRIAGE_GROUPS.map(([kind,label])=>{const rows=triage.filter(t=>t.kind===kind);return rows.length?`<section class="manager-group" data-triage="${kind}"><h3>${e(label)} <span class="muted mono">${rows.length}</span></h3><div class="list">${rows.map(t=>`<div class="row"><div class="mono">${e(t.order)}</div><div><div class="row-title"><a href="/decide?item=${encodeURIComponent(t.item_id)}">${e(title(t.item_id))}</a> <span class="mono muted">${t.urgency==='stated'?'有期限/风险':'推断紧急度'}${t.dependency_status==='unverified_recorded'?' · 证据未核实，建议 Agent 先核对':''}</span></div><div class="row-note">${e(t.reason)}</div></div></div>`).join('')}</div></section>`:'';}).join('');
  }
  function managerTurn(turn,latest=false) {
    const env=turn.envelope||{},receipts=turn.handoff_receipts||[];
    const extras=[env.protected_action?`<p class="meta"><b>受保护动作（仅为提案，非执行授权）</b> ${e(env.protected_action.kind)} · ${e(env.protected_action.description)}</p>`:'',(env.gaps||[]).length?`<p class="meta"><b>覆盖缺口</b> ${env.gaps.map(e).join('；')}</p>`:'',receipts.length?`<p class="meta"><b>转交</b> ${receipts.map(r=>`${e(r.target_id)}：${r.state==='delivered'?'已送达':'未送达'}${r.reason?`（${e(r.reason)}）`:''}`).join('；')}</p>`:'',turn.status==='invalid_envelope'?`<p class="meta"><b>校验错误</b> ${e(turn.failure_reason)}</p>`:''].join('');
    return `<article class="conversation-turn manager-turn" data-turn-id="${e(turn.turn_id)}"><p class="meta">${e(formatTime(turn.started_at))} · ${e(turn.source)} · ${e(TURN_STATUS[turn.status]||turn.status)}</p><p><b>你</b> ${e(turn.question)}</p>${latest||turn.answer_markdown?`<pre class="manager-answer">${e(turn.answer_markdown||'')}</pre>`:''}${extras}</article>`;
  }
  function renderManager() {
    const ctx=state.managerContext,turns=state.managerTurns||[],latest=turns[0];
    const composer=`<form id="manager-ask" class="conversation-composer"><label for="manager-text">问 Manager</label><textarea id="manager-text" name="question" rows="3" placeholder="例如：现在我该先决什么？" ${state.managerPosting?'disabled':''}>${e(state.managerDraft)}</textarea><div class="conversation-composer-actions"><span class="conversation-compose-status" aria-live="polite">${state.managerPosting?'思考中…':'只读：回答不批准、不执行、不改优先级。'}</span><button type="submit" class="primary" ${state.managerPosting?'disabled':''}>发送</button></div></form>`;
    return `${head('Manager','全局注意力管家：现在该先决什么、为什么、什么可以不管')}${ctx?managerTiles(ctx):''}${composer}${latest?`<h2>最近一轮</h2>${managerTurn(latest,true)}${managerTriage(latest,ctx)}`:empty('还没有提问。')}${turns.length>1?`<h2>历史</h2>${turns.slice(1).map(t=>managerTurn(t)).join('')}`:''}`;
  }
  async function submitManagerQuestion(form) {
    if(state.managerPosting)return;
    const question=(form.elements.question?.value??'').trim();
    if(!question){showError(new Error('问题不能为空。'));return;}
    state.managerDraft=question;state.managerPosting=true;render();
    try {await post('/api/manager/ask',{question,source:'web'});state.managerDraft='';}
    catch(error){showError(error.status===409?new Error('Manager 正在回答上一个问题，请稍后再试。'):error);}
    finally {state.managerPosting=false;await refresh();render();}
  }
  function renderAgents() {
    return head('Agents','Session diagnostics and legacy recovery actions.')+`<div id="agent-summary" class="meta">${sliceView('health',()=>`${e(state.health?.open_incidents?.length||0)} open incidents · ${e(state.health?.coverage_gaps||0)} coverage gaps · ${e(state.health?.telemetry_gaps||0)} telemetry gaps`)}</div><div id="agent-status" role="status"></div><section id="detail"></section><section id="content"><h2>Decision requests</h2>${button('Acknowledge selected','bulk-ack')}${button('Clear selection','clear-selection')}${sliceView('q1',()=>state.q1.map(decisionCard).join('')||empty('No decision requests.'))}<h2>Hung sessions</h2>${sliceView('hung',()=>state.hung.map(hungCard).join('')||empty('No hung sessions.'))}<h2>Zombie / handoff</h2>${sliceView('zombie',()=>state.zombie.groups.map(zombieCard).join('')||empty('No zombie groups.'))}<h3>Orphaned requests</h3>${sliceView('zombie',()=>state.zombie.orphaned_requests.map(r=>`<article class="card">${e(r.summary || r.request_uid)}${button('Acknowledge','orphan-ack',r.request_uid)}</article>`).join('')||empty('No orphaned requests.'))}<h2>Sessions</h2>${sliceView('sessions',()=>`<div class="table-wrap"><table><thead><tr><th>Session</th><th>Agent</th><th>Host</th><th>State / queue</th><th>Last event</th></tr></thead><tbody>${state.sessions.map(r=>`<tr><td>${sessionLink(r.stable_id)} ${resumeCapability(r)} ${jumpActions(r, "stable_id", "jump-session")}</td><td>${e(r.agent)}</td><td>${e(r.host)}</td><td>${e(r.run_state)} · ${e(r.queue)}</td><td>${e(formatTime(r.last_event_at))}</td></tr>`).join('')}</tbody></table></div>`)}<h2>Archive</h2>${sliceView('archive',()=>`<div class="table-wrap"><table><thead><tr><th>Session</th><th>Kind</th><th>Status</th><th>Time</th><th>Summary</th></tr></thead><tbody>${state.archive.map(r=>`<tr><td>${sessionLink(r.stable_id)}</td><td>${e(r.origin)}</td><td>${r.closed_out?'Closed out':'Archived'}</td><td>${e(formatTime(r.last_event_at))}</td><td>${e(r.state || r.run_state)}</td></tr>`).join('')}</tbody></table></div>`)}<h2>Health</h2>${sliceView('health',()=>json(state.health))}</section>`;
  }
  const pulseCtx = () => ({ state, e, empty, head, json, formatTime, fetchJson, post, dialog, refresh, render });
  function renderPulse() { return window.OverloadPulse ? window.OverloadPulse.render(pulseCtx()) : empty('Pulse module unavailable.'); }
  function render() {if(editor)return;document.querySelectorAll('[data-nav]').forEach(a=>a.classList.toggle('active',a.dataset.nav===state.page));const waiting=(PAGE_SLICES[state.page]||[]).find(key=>!applied.has(key));$('main').innerHTML=waiting?sliceView(waiting):({decide:renderDecide,manager:renderManager,conversations:renderConversations,pulse:renderPulse,ledger:renderLedger,works:renderWorks,tasks:renderTasks,candidates:renderCandidates,agents:renderAgents})[state.page]();$('workspace-actions').hidden=state.page==='conversations';if(state.page!=='conversations')$('workspace-actions').innerHTML=`<div>Operator workspace<small>真实数据 · 需要你判断时才介入</small></div><span class="muted">选择工作项，审阅证据与影响</span>`;if(state.page==='agents'&&state.session){$('content').hidden=true;renderDetail();}}
  const sliceView=(key,html)=>applied.has(key)?html():failures.has(key)?empty(`Unavailable: ${failures.get(key)}`):empty('Loading…');
  function scheduleRender() {if(!renderFrame)renderFrame=requestAnimationFrame(flushRender);}
  function flushRender() {
    if(renderFrame)cancelAnimationFrame(renderFrame);renderFrame=0;
    // A refresh never re-renders over a message being composed; the draft is re-captured on the next refresh.
    if(state.page==='conversations'&&(state.conversationPosting||document.activeElement?.id==='conversation-text'))return;
    if(state.page==='manager'&&(state.managerPosting||document.activeElement?.id==='manager-text'))return;
    if(state.page==='pulse'&&(state.pulseBusy||document.activeElement?.closest?.('form[id^="pulse-"]')))return;
    render();
  }
  /** The current view's sections. `scope` names the exact view (page, range, session) a result is fetched for. */
  function slices() {
    const page=state.page,list=[];
    const slice=(key,load,{param='',after}={})=>list.push({key,scope:`${routeGeneration}|${page}|${key}|${param}`,load,after});
    const get=(key,path)=>()=>fetchJson(path).then(value=>({[key]:value}));
    slice('rules',get('rules','/api/rules'));
    if(page==='pulse') {slice('proactive',get('proactive','/api/proactive'));if(state.pulseTab==='settings')slice('proactiveConfig',get('proactiveConfig','/api/proactive/config'));}
    if(page==='decide') {slice('attention',loadAttention,{after:loadPackages});slice('today',()=>fetchJson(`/api/ledger?since=${Date.now()-86400000}`).then(today=>({today})));slice('ledger',()=>fetchJson(`/api/ledger?since=${Date.now()-7*86400000}`).then(ledger=>({ledger})));slice('waits',loadWaits);slice('q1',get('q1','/api/q1'));}
    if(page==='ledger') {const range=state.range,since=range==='all'?0:Date.now()-(range==='week'?7:1)*86400000;slice('ledger',get('ledger',`/api/ledger?since=${since}`),{param:range});}
    if(page==='works') {slice('works',get('works','/api/works'));slice('waits',loadWaits);}
    if(page==='candidates') slice('works',get('works','/api/works'));
    if(page==='manager') {slice('managerContext',get('managerContext','/api/manager/context'));slice('managerTurns',()=>fetchJson('/api/manager/turns?limit=20').then(data=>({managerTurns:data.turns})));}
    if(page==='conversations') {
      slice('conversations',loadConversations);
      if(state.conversationId) {
        const id=state.conversationId,cursor=state.conversationHistoryCursor;
        const suffix=cursor?`&${cursor.before!==undefined?'before='+cursor.before:'after='+cursor.after}`:'';
        slice('conversationDetail',()=>fetchJson(`/api/conversations/${encodeURIComponent(id)}/turns?limit=50${suffix}`).then(detail=>({conversationDetail:detail})),{param:`${id}|${suffix}`,after:settleConversationPending});
      }
    }
    if(page==='agents') {for(const key of ['q1','hung','zombie','sessions','health','archive'])slice(key,get(key,`/api/${key}`));if(state.session)slice('detail',get('detail',`/api/sessions/${encodeURIComponent(state.session)}`),{param:state.session});}
    return list;
  }
  async function loadAttention() {
    // Follow-ups degrade to their own section: a failure (or an older server without the route) must not blank Decide.
    const [now,inbox,done,followUpResult]=await Promise.all(['now','inbox','done'].map(z=>fetchJson(`/api/attention/${z}`)).concat(fetchJson('/api/control/attention?zone=follow_up').then(response=>({items:response.items}),error=>({error:error.message||String(error)}))));
    const followUps=followUpResult.items??[],followUpIds=new Set(followUps.map(entry=>entry.item.item_id));
    return {attention:{now:now.filter(item=>!followUpIds.has(item.item_id)),inbox:inbox.filter(item=>!followUpIds.has(item.item_id)),done:done.items,doneTotal:done.total,doneCursor:done.next_cursor,automaticToday:done.automatic_today,followUps,followUpsError:followUpResult.error??null}};
  }
  // Decision packages stay fresh on every list refresh: context evidence can change without an item revision.
  // Bound the request burst to eight; a superseded refresh never launches its remaining batches.
  const packageKey=item=>`${item.item_id}#${item.revision}`;
  function decoratePackages() {for(const item of [...state.attention.now,...state.attention.inbox]){const entry=packages.get(packageKey(item));item.decision_package=entry?.pkg;item.decision_package_error=entry?.error??null;}}
  function loadPackages(seq) {
    const load=packageLoadTail.then(()=>fetchPackages(seq));
    packageLoadTail=load.catch(()=>{});
    return load;
  }
  async function fetchPackages(seq) {
    if(state.page!=='decide'||applied.get('attention')!==seq)return;
    const active=[...state.attention.now,...state.attention.inbox],shown=new Set(active.map(packageKey));
    for(const key of packages.keys())if(!shown.has(key))packages.delete(key);
    decoratePackages();
    for(let offset=0;offset<active.length;offset+=8) {
      if(state.page!=='decide'||applied.get('attention')!==seq)return;
      await Promise.all(active.slice(offset,offset+8).map(async item=>{
        let pkg=null,error=null;
        try{pkg=await fetchJson(`/api/context/decision-package?item_id=${encodeURIComponent(item.item_id)}&work_id=${encodeURIComponent(item.work_id)}`);}
        catch(failure){error={status:failure.status??0,detail:failure.data?.reason||failure.message||String(failure)};}
        const key=packageKey(item);
        if(state.page!=='decide'||applied.get('attention')!==seq||(packages.get(key)?.seq??0)>seq)return;
        packages.set(key,{seq,pkg,error});decoratePackages();scheduleRender();
      }));
    }
  }
  function settleConversationPending() {if(!state.conversationPending)return;const detail=state.conversationDetail;if(detail?.conversation.id===state.conversationPending.conversationId&&detail.turns.some(turn=>turn.id===state.conversationPending.turnId))state.conversationPending=null;}
  function resetSlices() {routeGeneration++;applied.clear();failures.clear();packages.clear();state.detail=null;state.conversationListBusy=false;}
  async function runSlice(slice,seq,poll) {
    const isCurrent=()=>seq>(applied.get(slice.key)??0)&&slices().find(live=>live.key===slice.key)?.scope===slice.scope;
    try {
      let request=poll?inflight.get(slice.scope):null;
      if(!request){request=slice.load();inflight.set(slice.scope,request);const settle=()=>{if(inflight.get(slice.scope)===request)inflight.delete(slice.scope);};request.then(settle,settle);}
      const data=await request;
      if(!isCurrent())return;
      applied.set(slice.key,seq);failures.delete(slice.key);Object.assign(state,data);
      const followUp=slice.after?.(seq);scheduleRender();await followUp;
    } catch(error) {
      if(!isCurrent())return;
      failures.set(slice.key,error.message||String(error));showError(error);scheduleRender();
    }
  }
  async function refresh({poll=false}={}) {
    const seq=++refreshSeq;
    if(state.page==='conversations'&&!state.conversationPosting){const text=$('conversation-text');if(text){state.conversationDraft=text.value;state.conversationDrafts[state.conversationId]=text.value;}}
    await Promise.all(slices().map(slice=>runSlice(slice,seq,poll)));
    if(renderFrame)flushRender();
  }
  async function submitConversationMessage(form) {
    if(state.conversationPosting) return;
    const text=(form.elements.text?.value ?? '').trim();
    if(!text){showError(new Error('Message cannot be blank.'));return;}
    const conversationId=state.conversationId;
    if(!conversationId){showError(new Error('Choose a conversation before sending a message.'));return;}
    state.conversationDraft=text;state.conversationDrafts[conversationId]=text;state.conversationPosting=true;state.conversationPending={conversationId,text,state:'submitting',turnId:null};render();
    try {
      const result=await post(`/api/conversations/${encodeURIComponent(conversationId)}/messages`,{text});
      const turnId=result?.turn_id;
      if(turnId==null) throw new Error('Message accepted without a turn_id.');
      state.conversationPending={conversationId,text,turnId,state:'queued'};state.conversationDraft='';state.conversationDrafts[conversationId]='';
      state.conversationHistoryCursor=null;
      await refresh();
    } catch(error) { state.conversationPending=null;showError(error);render(); }
    finally { state.conversationPosting=false;render(); }
  }
  async function restoreRoute() {
    const request = ++routeRequest;
    const parts = location.pathname.split("/").filter(Boolean),
      original = parts[0],
      query = new URLSearchParams(location.search);
    state.taskDetail = null;
    state.taskTrack = query.get("track") || "tracking";
    if (original === "tasks") {
      try {
        if (parts[1]) {
          const [detail, manifests] = await Promise.all([
            fetchJson(
              `/api/mgmt/works/${encodeURIComponent(decodeURIComponent(parts[1]))}`,
            ),
            fetchJson(
              `/api/mgmt/works/${encodeURIComponent(decodeURIComponent(parts[1]))}/manifests`,
            ),
          ]);
          if (request !== routeRequest) return;
          state.taskDetail = detail; state.taskManifests = manifests;
        } else {
          const works = await fetchJson(
            `/api/mgmt/works?track=${encodeURIComponent(state.taskTrack)}`,
          );
          if (request !== routeRequest) return;
          state.mgmtWorks = works;
        }
        state.mgmtHtml = renderTasks();
      } catch (error) {
        if (request !== routeRequest) return;
        showError(error);
        state.mgmtHtml = empty(error.message);
      }
    }
    state.page = LEGACY_ZONE[original] || original || "decide";
    if (!pages.includes(state.page)) state.page = "decide";
    if (state.page === "pulse") {
      const pulseTabs = new Set(["overview", "memory", "topics", "goals", "upcoming", "outcomes", "settings"]);
      const rawTab = parts[1] || query.get("tab") || "overview";
      state.pulseTab = pulseTabs.has(rawTab) ? rawTab : "overview";
    }
    state.attentionItem = state.page === "decide" ? query.get("item") : null;
    if (state.attentionItem) { expanded.add(state.attentionItem); revealed.add(state.attentionItem); }
    state.session =
      state.page === "agents" &&
      (original === "sessions" || original === "agents") &&
      parts[1]
        ? decodeURIComponent(parts[1])
        : null;
    state.conversationId =
      state.page === "conversations" && parts[1]
        ? decodeURIComponent(parts[1])
        : null;
    state.conversationDetail=null;state.conversationHistoryCursor=null;
    state.conversationDraft = state.conversationId
      ? state.conversationDrafts[state.conversationId] || ""
      : "";
    if (original !== "tasks")
      history.replaceState(
        null,
        "",
        `/${state.page}${state.page === "conversations" && state.conversationId ? "/" + encodeURIComponent(state.conversationId) : state.session ? "/" + encodeURIComponent(state.session) : ""}${state.attentionItem ? '?item=' + encodeURIComponent(state.attentionItem) : state.page === 'pulse' && state.pulseTab !== 'overview' ? '?tab=' + encodeURIComponent(state.pulseTab) : ''}`,
      );
    resetSlices();
    $("main").innerHTML = empty("Loading…");
    await refresh();
    if (request !== routeRequest) return;
    if (state.attentionItem) {
      const row = [...document.querySelectorAll('[data-item-id]')].find(el => el.dataset.itemId === state.attentionItem);
      if (row) { row.setAttribute('tabindex','-1'); row.scrollIntoView({block:'center'}); row.focus({preventScroll:true}); }
      else showError(new Error('The linked item is not in the current view. It may be deferred or recorded in Done; review current decisions or open Done.'));
    }
    if (original === "done") showDone();
    if (original === "tasks" && query.get("demo") === "confirm")
      showHandoffConfirm(
        {
          handoff_id: "demo",
          target_agent: "pi",
          target_host: state.taskDetail?.executions?.[0]?.host || "local",
          isolate: true,
        },
        true,
      );
  }
  async function navigate(page,session=null) {editor=null;$('drawer').close();$('modal').close();state.selected.clear();history.pushState(null,'',`/${page}${session?'/'+encodeURIComponent(session):''}`);await restoreRoute();}
  function findAttention(id) { return [...state.attention.now,...state.attention.inbox,...state.attention.done].find(x=>x.item_id===id); }
  let doneView=null;
  async function showDone() {
    const view={items:[...state.attention.done],cursor:state.attention.doneCursor,total:state.attention.doneTotal,html:new Map(),busy:false};
    doneView=view;
    dialog('drawer','Done',view.items.length?'<p role="status">Loading recorded decision receipts…</p>':empty('Nothing done yet.'));
    await loadDoneReceipts(view,view.items);
    renderDone(view);
  }
  async function loadDoneReceipts(view,items) {
    // Fetch each loaded receipt once per view; even a large page has at most eight requests in flight.
    for(let offset=0;offset<items.length;offset+=8) {
      if(doneView!==view||!$('drawer').open||$('drawer-title')?.textContent!=='Done')return;
      await Promise.all(items.slice(offset,offset+8).map(async item=>{
        let html;
        try {
          const result=await fetchJson(`/api/context/decision-receipt?item_id=${encodeURIComponent(item.item_id)}`),decision=result.decision,summary=decision.summary;
        const effects=result.effects.map(effect=>{
          let evidence;try{evidence=JSON.parse(effect.evidence);}catch{evidence=null;}
          return `<p><code>${e(effect.tool_call_id)}</code> · ${e(effect.state)} · ${e(formatTime(effect.observed_at))}${evidence?`<br>${e(evidence.summary||evidence.reason||'Recorded effect evidence')}<details><summary>Effect evidence</summary>${json(evidence)}</details>`:'<br>Effect evidence unavailable.'}</p>`;
        }).join('');
        html=`<article class="receipt"><h3>${e(result.conclusion)}</h3><dl><dt>Decision</dt><dd>${e(decision.selected_option||'No selected answer recorded')} · ${e(decision.actor||result.owner)} · ${e(formatTime(decision.decided_at))}</dd>${decision.reason?`<dt>Reason</dt><dd>${e(decision.reason)}</dd>`:''}<dt>Result</dt><dd>${e(result.state)} · ${e(result.effect_state)}${result.effect_detail?` · ${e(result.effect_detail)}`:''}</dd><dt>Last update</dt><dd>${e(formatTime(result.updated_at))}</dd>${summary?`<dt>Decision basis</dt><dd>${e(summary.trigger)}</dd><dt>Impact accepted</dt><dd>${e(summary.impact)}</dd><dt>Contract at decision</dt><dd>r${e(summary.contract_revision)}</dd>`:'<dt>Decision basis</dt><dd>Historical context unavailable; the current contract is not a substitute.</dd>'}${result.receipt?`<dt>Consumption receipt</dt><dd><code>${e(result.receipt.receipt_id)}</code> · ${e(result.receipt.outcome||'awaiting effect')}</dd>`:''}</dl>${effects?`<h4>Observed effects</h4>${effects}`:''}${sourceLink(summary?.source_link||result.source_link)}<details><summary>Recorded evidence</summary>${json(result.evidence)}</details></article>`;
        } catch(error) { html=`<article class="receipt"><h3>${e(item.conclusion)}</h3><p role="status">Receipt unavailable: ${e(error.message)}. No historical context was inferred.</p></article>`; }
        view.html.set(item.item_id,html);
      }));
    }
  }
  function renderDone(view) {
    if(doneView===view&&$('drawer').open&&$('drawer-title')?.textContent==='Done')dialog('drawer','Done',`<p>${view.items.length} of ${view.total} recorded items</p>${view.items.map(item=>view.html.get(item.item_id)||'').join('')||empty('Nothing done yet.')}${view.cursor?button('Load older receipts','done-more',view.cursor,view.busy?'disabled':''):''}`);
  }
  async function loadOlderDone(cursor) {
    const view=doneView;
    if(!view||view.busy||view.cursor!==cursor)return;
    view.busy=true;renderDone(view);
    try {
      const page=await fetchJson(`/api/attention/done?limit=50&cursor=${encodeURIComponent(cursor)}`);
      if(doneView!==view)return;
      const known=new Set(view.items.map(item=>item.item_id)),added=page.items.filter(item=>!known.has(item.item_id));
      await loadDoneReceipts(view,added);
      view.items.push(...added);view.cursor=page.next_cursor;view.total=page.total;
    } finally { view.busy=false;renderDone(view); }
  }
  async function reviewContext(item) {
    const review=await fetchJson(`/api/context/recovery-review?item_id=${encodeURIComponent(item.item_id)}&attention_revision=${item.revision}`);
    const task=review.task,outcome=review.outcome;
    const jump=task.stable_id?button('Return to session','jump',task.stable_id,`data-route="jump-session" data-binding="${e(task.stable_id)}"`):'';
    const facts=`<dl><dt>Task / attempt</dt><dd>${e(task.title)} · <code>${e(task.task_id)}</code> · <code>${e(task.attempt_id)}</code></dd><dt>Runtime state</dt><dd>${e(task.state)} · ${e(task.blocked_reason||task.terminal_reason||'No terminal reason recorded')}</dd><dt>Repository / worktree</dt><dd><code>${e(task.repo)}</code> · <code>${e(task.worktree)}</code></dd><dt>Branch</dt><dd>${e(task.branch)}</dd></dl>`;
    const pkg=outcome.type==='recovery_package'?outcome.package:null;
    const recovery=pkg?`<h3>Checkpoint recovery review</h3><p><code>${e(pkg.checkpoint_reference)}</code></p><p><b>Recommended next step</b> ${e(pkg.recommended_action)}</p><h4>Confirmed effects</h4>${pkg.confirmed_effects.map(x=>`<p>${e(x.description)}</p>`).join('')||'<p>None recorded.</p>'}<h4>Incomplete / unknown</h4>${[...pkg.incomplete_steps,...pkg.unknown_items].map(x=>`<p>${e(x.description)} · ${e(x.reason)}</p>`).join('')||'<p>None recorded.</p>'}<p>Retry budget remaining: ${e(pkg.recovery_budget.retry_budget_remaining)}</p>`:`<p><b>Next step</b> ${e(outcome.reason)}</p>${outcome.type==='reconcile'?'<p>Verify ledger, process incarnation, runtime history and terminal surface. Unknown liveness is not permission to restart.</p>':''}`;
    dialog('drawer',item.conclusion,`${facts}${recovery}<p role="note">Inspection only. No answer was consumed and no process was started. Live sessions must be handled in their original terminal; checkpoint recovery remains subject to the existing owner and termination checks.</p><p>${jump}<span class="jump-status" role="status"></span></p>${button('Inspect work contract','work',item.work_id)}`);
  }
  async function openWork(id) {const w=await fetchJson(`/api/works/${encodeURIComponent(id)}`);dialog('drawer',w.title,`<p class="mono">r${w.revision}</p>${contractFacts(w)}`);}
  let editor=null;
  async function openNarrow(item) {
    const detail=await fetchJson(`/api/works/${encodeURIComponent(item.work_id)}`);
    editor={item,original:detail.contract,revision:detail.revision,draft:JSON.stringify(detail.contract,null,2),reason:'',preview:null,stage:'edit',busy:false};
    renderEditor();
  }
  function renderEditor() {
    const preview=editor.stage==='preview',complete=editor.stage==='complete';
    $('main').innerHTML=`<section class="review-hero"><span class="eyebrow">CONTRACT REVIEW · r${editor.revision}</span><h1>${complete?'决定已回流':preview?'确认这次改变':'审阅范围，再批准改变'}</h1><p>${e(editor.item.conclusion)}</p><div class="review-steps"><span class="${!preview&&!complete?'current':''}">01 编辑契约</span><span class="${preview?'current':''}">02 预览影响</span><span class="${complete?'current':''}">03 批准回执</span></div></section>`;
    if(complete){$('main').innerHTML+=`<section class="review-panel"><h2>契约变更已记录</h2><p>Effect: ${e(editor.result.effect_state)} · ${e(editor.result.state)}</p><p>原工作项与受影响卡片已回流。只有 succeeded 表示效果已核实。</p>${json(editor.result.evidence)}</section>`;reviewActions('决定已提交','真实服务回执',button('返回待决','exit-editor'));return;}
    if(preview){
      const c=editor.preview.replacement,keys=[...new Set([...Object.keys(editor.original),...Object.keys(c)])],cards=editor.preview.result.affected_cards.filter(x=>x.item_id!==editor.item.item_id);
      $('main').innerHTML+=`<section class="review-panel"><h2>新旧契约差异</h2>${keys.filter(k=>JSON.stringify(editor.original[k])!==JSON.stringify(c[k])).map(k=>`<h3>${e(k)}</h3><div class="review-columns"><div><span class="muted">Before</span>${json(editor.original[k])}</div><div class="review-after"><span>After</span>${json(c[k])}</div></div>`).join('')||'<p>契约内容未改变。</p>'}<h3>理由</h3><p>${e(editor.reason)}</p></section><section class="review-panel"><h2>${cards.length} 张其他卡片将失效</h2>${cards.map(x=>`<p>${e(x.conclusion)} <code>${e(x.item_id)} · r${x.revision}</code></p>`).join('')||'<p>没有其他受影响卡片。</p>'}<p class="muted">版本或卡片集合有变化时拒绝应用，不覆盖并发决定。</p><label><input type="checkbox" id="approve-contract">我已核对契约差异与受影响工作项</label></section>`;
      reviewActions('等待你的批准','当前仍未应用任何改变',button('返回编辑','edit-again')+button('批准并应用','apply-editor','','class="primary" disabled'));return;
    }
    $('main').innerHTML+=`<section class="review-panel"><h2>任务现场</h2><dl><dt>触发原因</dt><dd>${e(editor.item.trigger)}</dd><dt>影响</dt><dd>${e(editor.item.impact)}</dd><dt>责任人</dt><dd>${e(editor.item.owner)} · r${editor.revision}</dd></dl><details><summary>查看证据</summary>${json(editor.item.evidence)}</details></section><section class="review-panel"><h2>编辑替换契约</h2><p class="muted">完整保留预算、范围与停止条件。下一步会逐字段比较，不会直接执行。</p><label for="replacement">契约 JSON</label><textarea id="replacement" rows="16">${e(editor.draft)}</textarea><label for="reason">变更理由</label><input id="reason" value="${e(editor.reason)}" placeholder="说明为什么改变边界"><p id="editor-error" role="status"></p></section>`;
    reviewActions('先编辑，再预览批准','不改变原契约，直到最后确认',button('取消','exit-editor')+button('预览改变','preview-editor','','class="primary" disabled'));validateEditor();
  }
  function reviewActions(title,detail,buttons){$('workspace-actions').hidden=false;$('workspace-actions').innerHTML=`<div>${title}<small>${detail}</small></div><div class="review-buttons">${buttons}</div>`;}
  function validateEditor() {
    if(!editor||editor.stage!=='edit')return;
    editor.draft=$('replacement').value;editor.reason=$('reason').value;editor.preview=null;
    const next=document.querySelector('[data-action="preview-editor"]');next.disabled=true;
    try{const c=JSON.parse(editor.draft);if(!c||Array.isArray(c)||typeof c!=='object')throw new Error('契约必须是 JSON 对象');if(!editor.reason.trim())throw new Error('请填写变更理由');$('editor-error').textContent='';next.disabled=false;}catch(error){$('editor-error').textContent=error.message;}
  }
  async function previewEditor(){
    if(editor.busy)return;validateEditor();if(document.querySelector('[data-action="preview-editor"]').disabled)return;
    editor.busy=true;const active=editor;
    try{const replacement=JSON.parse(editor.draft),result=await post(`/api/works/${encodeURIComponent(editor.item.work_id)}/contract-preview`,{expected_revision:editor.revision,contract:replacement});if(editor!==active)return;editor.preview={replacement,result};editor.stage='preview';renderEditor();window.scrollTo(0,0);}finally{active.busy=false;}
  }
  async function applyEditor(){
    if(!editor?.preview||editor.busy||!$('approve-contract')?.checked)return;
    editor.busy=true;document.querySelector('[data-action="apply-editor"]').disabled=true;const active=editor;
    try{const pkg=editor.item.decision_package;const result=await post(`/api/attention/${encodeURIComponent(editor.item.item_id)}/resolve`,{attention_revision:pkg.attention_revision,material_fingerprint:pkg.material_fingerprint,expected_contract_revision:editor.revision,affected_cards:editor.preview.result.affected_cards.map(({item_id,revision})=>({item_id,revision})),selected_option:'narrow',replacement_contract:editor.preview.replacement,reason:editor.reason.trim()});if(editor!==active)return;editor.result=result;editor.stage='complete';renderEditor();window.scrollTo(0,0);}finally{active.busy=false;}
  }
  async function resolveItem(id,option) {
    const item=findAttention(id),pkg=item.decision_package;
    decisionDrafts.set(id,option);
    if(!item.approval_id&&pkg.options.find(x=>x.id===option)?.requires_contract)return openNarrow(item);
    try {
      if(option==='defer'&&!item.approval_id) {
        await post(`/api/attention/${encodeURIComponent(id)}/defer`,{expected_revision:pkg.attention_revision,material_fingerprint:pkg.material_fingerprint,defer_until:Date.now()+3600000});
        receipts.set(id,`<div class="row receipt">defer · you · ${stamp(Date.now())}</div>`);
      } else {
        const basis={attention_revision:pkg.attention_revision,material_fingerprint:pkg.material_fingerprint};
        const result=item.approval_id
          ? await post(`/api/orchestrator/answer/${encodeURIComponent(item.approval_id)}`,{...basis,item_id:id,expected_revision:pkg.attention_revision,answer:option,consumer_owner:item.consumer_owner})
          : await post(`/api/attention/${encodeURIComponent(id)}/resolve`,{...basis,expected_contract_revision:pkg.contract_revision,selected_option:option});
        receipts.set(id,receipt({...item,...result}));
      }
      decisionDrafts.delete(id);render();setTimeout(()=>{receipts.delete(id);refresh();},3000);
    } catch(error) {
      if(error.status===409) {
        const packageUrl=error.data?.decision_package_url||`/api/context/decision-package?item_id=${encodeURIComponent(item.item_id)}&work_id=${encodeURIComponent(item.work_id)}`;
        try{item.decision_package=await fetchJson(packageUrl);render();}catch{}
      }
      throw error;
    }
  }
  async function resume(button) {
    const stableId=button.dataset.id;
    if(button.dataset.adapter==='claude-code') { dialog('modal','Confirm resume',`<p>Claude Code resume creates a new tmux window. Confirm that you want to restart this terminated session.</p>`,`${buttonHtmlResume(stableId)}${windowCancel()}`); return; }
    await performResume(stableId);
  }
  function buttonHtmlResume(id) { return button('Resume','confirm-resume',id,'class="primary"'); }
  function windowCancel() { return button('Cancel','dismiss','modal'); }
  async function performResume(id) { const result=await post(`/api/resume-session/${encodeURIComponent(id)}`); $('modal').close(); await refresh(); const status=$('agent-status'); if(status)status.textContent=`Resume: ${result.resumed ? 'started' : result.reason || 'submitted'}${result.new_binding?' · '+result.new_binding:''}`; }
  function handoffValues(form) { return {target_agent:form.elements.target_agent.value,target_host:form.elements.target_host.value.trim()||'local',isolate:form.elements.isolate.checked,override_actor:form.elements.override_actor.value.trim()||undefined,override_reason:form.elements.override_reason.value.trim()||undefined}; }
  function renderPreconditions(result) { const box=$('task-preconditions'), form=$('task-handoff'); if(!box||!form)return; const allowed=result.allowed||[]; $('override-wrap').hidden=!allowed.includes('isolate_with_confirmation'); box.innerHTML=taskTable(['ok','cause','allowed','evidence'],`<tr><td>${e(result.ok)}</td><td>${e(result.cause||'—')}</td><td>${e(allowed.join(', ')||'—')}</td><td><code>${e(JSON.stringify(result.evidence||{}))}</code></td></tr>`); }
  async function checkTaskPreconditions() { const form=$('task-handoff'); renderPreconditions(await fetchJson(`/api/mgmt/works/${encodeURIComponent(form.dataset.workId)}/handoff/preconditions`)); }
  function showHandoffConfirm(handoff,demo=false) { const id=handoff.handoff_id||handoff.id; state.pendingHandoff=handoff; dialog('modal','确认启动',`<p><b>Agent</b> ${e(handoff.target_agent)} · <b>Host</b> ${e(handoff.target_host)} · <b>isolate</b> ${e(handoff.isolate)}</p><p>将在目标工作区启动新 Agent，不会停止原执行。file_only 无法确认原执行已退出；隔离仅避免同目录写入。</p><p>责任人：${e(handoff.override_actor||'—')} · 理由：${e(handoff.override_reason||'—')}</p><pre>${e(JSON.stringify(handoff.preconditions||handoff.packet?.workspace||{},null,2))}</pre>`,`${demo?'<button class="primary" disabled>确认启动</button>':button('确认启动','task-launch',id,'class="primary"')}${windowCancel()}`); }
  async function submitTaskHandoff(form) { const error=$('task-handoff-error'); error.textContent=''; try { const values=handoffValues(form), handoff=await post(`/api/mgmt/works/${encodeURIComponent(form.dataset.workId)}/handoffs`,values); showHandoffConfirm({...handoff,...values}); } catch(ex) { error.textContent=`${ex.message}${ex.data?.allowed?` · allowed: ${ex.data.allowed.join(', ')}`:''}`; } }
  async function launchTaskHandoff(id) { const result=await post(`/api/mgmt/handoffs/${encodeURIComponent(id)}/launch`,{confirmed:true}); $('modal').close(); await refreshTaskDetail(); const raw=result.attempt_state||result.state||'unknown', attempt=raw==='launching'?'started':raw; const box=$('task-handoff-error'); if(box)box.innerHTML=`启动结果：${e(attempt)}${attempt==='unknown'?` <a href="/ledger?session=${encodeURIComponent(result.stable_id||'')}">jump</a> ${button('attach','task-attach',id)} ${button('abandon','task-abandon',id)}`:''}`; }
  async function refreshTaskDetail() {
    if (!state.taskDetail) return;
    const id = state.taskDetail.work_id;
    [state.taskDetail, state.taskManifests] = await Promise.all([
      fetchJson(`/api/mgmt/works/${encodeURIComponent(id)}`),
      fetchJson(`/api/mgmt/works/${encodeURIComponent(id)}/manifests`),
    ]);
    state.mgmtHtml = renderTasks();
    render();
  }
  async function jump(target) {
    const status=target.parentElement.querySelector('.jump-status');
    try { const result=await post(`/api/${target.dataset.route || 'jump'}/${encodeURIComponent(target.dataset.id)}`); if(result.opened) {if(status)status.textContent='已打开并聚焦目标终端';return;} if(result.error)showError(new Error(result.error)); }
    catch(error) {showError(error);}
    try {await navigator.clipboard.writeText(target.dataset.binding);if(status)status.textContent='打开失败，已复制跳转标识';} catch(error) {showError(error);if(status)status.textContent='打开失败，复制跳转标识失败';}
  }
  async function handleAction(target) {
    const action = target.dataset.action,
      id = target.dataset.id;
    if (action === "dismiss") return $(id).close();
    if(action==='task-alias')return dialog('modal','设为别名（不可撤销）',`<p>原工作及历史保留，仅在主工作聚合展示。不支持撤销、链式别名或拆分。</p><label>主工作 ID<input id="alias-canonical"></label><label>责任人<input id="relation-actor"></label><label>原因<textarea id="relation-reason"></textarea></label>`,button('确认设为别名','task-alias-save',id));
    if(action==='task-alias-save'){
      await post(`/api/mgmt/works/${encodeURIComponent(id)}/alias`,{canonical_work_id:$('alias-canonical').value,actor:$('relation-actor').value,reason:$('relation-reason').value});$('modal').close();return refreshTaskDetail();
    }
    if(action==='task-correct'){
      const link=(state.taskDetail?.links||[]).find(x=>x.link_id===id);if(!link)return;
      return dialog('modal','纠正产物关联',`<p>保留旧证据；重扫不会恢复被纠正的关系。</p><label>关系<select id="relation-kind">${['modified','created','read','attempted_modify','present_in_workspace'].map(x=>`<option${x===link.relation?' selected':''}>${x}</option>`).join('')}</select></label><label>执行 ID（留空保留）<input id="relation-execution"></label><label>责任人<input id="relation-actor"></label><label>原因<textarea id="relation-reason"></textarea></label>`,button('确认纠错','task-correct-save',id));
    }
    if(action==='task-correct-save'){
      await post(`/api/mgmt/links/${encodeURIComponent(id)}/correct`,{relation:$('relation-kind').value,execution_id:$('relation-execution').value||undefined,actor:$('relation-actor').value,reason:$('relation-reason').value});$('modal').close();return refreshTaskDetail();
    }
    if (action === "task-scan") {
      await post("/api/mgmt/scan");
      state.mgmtWorks = await fetchJson(
        `/api/mgmt/works?track=${encodeURIComponent(state.taskTrack)}`,
      );
      state.mgmtHtml = renderTasks();
      return render();
    }
    if (action === "task-manifest") {
      let verification = [];
      try {
        verification = JSON.parse($("manifest-verification").value || "[]");
      } catch {
        return showError(new Error("验证证据必须为 JSON"));
      }
      await post(
        `/api/mgmt/works/${encodeURIComponent(state.taskDetail.work_id)}/manifests`,
        { verification },
      );
      return refreshTaskDetail();
    }
    if (action === "task-submit") {
      if (
        !confirm(
          `提交为 PR？\n目标：${$("submission-target").value}\n将推送并创建外部 PR。`,
        )
      )
        return;
      state.taskDrift = null;
      try {
        await post(`/api/mgmt/acceptances/${encodeURIComponent(id)}/submit`, {
          target_kind: "github_pr",
          target: $("submission-target").value || "main",
        });
      } catch (error) {
        if (error.status === 409 && error.data?.error === "manifest_drift") {
          state.taskDrift = error.data.diff || [];
          return render();
        }
        throw error;
      }
      return refreshTaskDetail();
    }
    if (action === "task-poll") {
      await post("/api/mgmt/submissions/poll");
      return refreshTaskDetail();
    }
    if (action === "task-preconditions") return checkTaskPreconditions();
    if (action === "task-launch") return launchTaskHandoff(id);
    if (action === "task-abandon") {
      await post(`/api/mgmt/handoffs/${encodeURIComponent(id)}/abandon`, {
        reason: "operator abandoned unknown launch",
      });
      return refreshTaskDetail();
    }
    if (action === "task-attach")
      return showError(new Error("attach 需在原现场绑定现有 Agent"));
    if (action === "done" || target.dataset.done) return showDone();
    if (action === "expand") {
      if (expanded.has(id)) expanded.delete(id);
      else expanded.add(id);
      render();
      return;
    }
    if (action === "export") return exportCsv();
    if (action === "select-conversation") {
      state.conversationDraft = state.conversationDrafts[id] || "";
      return navigate("conversations", id);
    }
    if(action==='conversations-more')return loadOlderConversations(id);
    if(action==='conversation-history'){state.conversationHistoryCursor={[target.dataset.direction]:Number(id)};resetSlices();return refresh();}
    if(action==='conversation-latest'){state.conversationHistoryCursor=null;resetSlices();return refresh();}
    if (action === "refresh-conversations") return refresh();
    if (action === "conversation-message")
      return submitConversationMessage(target);
    if (action === "clear-selection") {
      state.selected.clear();
      render();
      return;
    }
    if (action === "range") {
      state.range = id;
      return refresh();
    }
    if (action === "resolve") return resolveItem(id, target.dataset.option);
    if (action === "done-more") return loadOlderDone(id);
    if (action === "context-review") return reviewContext(findAttention(id));
    if (action === "attention-evidence") {
      const item = findAttention(id), pkg=item.decision_package;
      if(!pkg)return showError(new Error('Decision context is unavailable. Refresh the current package.'));
      const semantic = Array.isArray(pkg.semantic_assessments) && pkg.semantic_assessments.length
        ? `<h3>Advisory semantic assessment</h3>${pkg.semantic_assessments.map(x=>`<p><strong>${e(x.verdict||x.state)}</strong>${x.confidence===null||x.confidence===undefined?'':` · ${e(Math.round(x.confidence*100))}%`}<br>${e(x.rationale||x.error||'No result available.')}<br><small>Advisory only — it cannot decide, approve, or resume work.</small></p>`).join('')}`
        : '';
      return dialog("drawer",pkg.conclusion,`<dl><dt>Trigger</dt><dd>${e(pkg.trigger)}</dd><dt>Impact</dt><dd>${e(pkg.impact)}</dd><dt>Recommendation</dt><dd>${e(pkg.recommendation)}</dd><dt>Owner</dt><dd>${e(pkg.owner)}</dd><dt>Expires</dt><dd>${e(formatTime(pkg.expires_at))}</dd></dl><h3>Decisive evidence</h3>${pkg.trigger_evidence.map(x=>`<p>${e(x.summary)} · <code>${e(x.reference)}</code></p>`).join('')||'<p>None</p>'}${semantic}<h3>Options</h3>${pkg.options.map(x=>`<p><strong>${e(x.label)}</strong> — ${e(x.effect)}<br>${e(x.consequence)}</p>`).join('')}${sourceLink(pkg.source_link)}`);
    }
    if (action === "work") return openWork(id);
    if (action === "toggle-waits") {
      state.waitsOpen = !state.waitsOpen;
      return render();
    }
    if (action === "wait-review") {
      // Named human exit: bring the original decision (and its real answer consumer) into view; never a new path.
      revealed.add(id);
      expanded.add(id);
      if (state.page === "decide") render();
      else await navigate("decide");
      document.querySelector(`.row[data-item-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "center" });
      return;
    }
    if (action === "wait-cancel") {
      const model = findWait(id);
      if (!model) return;
      return dialog("modal", "Cancel condition wait", `<p>Stops watching <strong>${e(model.condition_summary)}</strong>. The original decision stays with you; effects that already happened are not undone.</p><label>Reason<input id="wait-cancel-reason" required></label>`, `<button data-action="wait-cancel-save" data-id="${e(id)}" data-version="${e(model.wait.version)}">Cancel wait</button>`);
    }
    if (action === "wait-cancel-save") {
      const reason = $("wait-cancel-reason").value.trim();
      if (!reason) throw new Error("Reason is required.");
      try {
        await post(`/api/waits/${encodeURIComponent(id)}/cancel`, { expected_version: Number(target.dataset.version), reason });
      } catch (error) {
        if (error.status !== 409 || !error.data?.current) throw error;
        // Show the server's current row; never pretend the cancellation happened.
        const current = error.data.current;
        state.waits = (state.waits || []).map((m) => (m.wait.wait_id === id ? current : m));
        $("modal").close();
        render();
        const stale = new Error(`This wait changed before it could be cancelled: it is now ${WAIT_STATE[current.wait.state]?.[0] || current.wait.state} (v${current.wait.version}). Nothing was cancelled.`);
        stale.status = 409;
        throw stale;
      }
      $("modal").close();
      return refresh();
    }
    if (action === "wait-create") {
      const item = findAttention(id);
      if (!item) return;
      const deadline = item.expires_at && item.expires_at > Date.now() ? new Date(item.expires_at - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : "";
      return dialog(
        "modal",
        "Wait for a condition",
        `<p>Stop owing this decision until an exact condition is met. When it is, the decision returns to you to re-decide; nothing runs automatically.</p><label>Condition<select id="wait-kind"><option value="github_pr_merged">GitHub pull request is merged</option><option value="work_completed">Prerequisite Work completes</option><option value="check_new_result">New check result is recorded</option></select></label><fieldset data-wait-kind="github_pr_merged"><label>Host<input id="wait-host" value="github.com"></label><label>Owner<input id="wait-owner"></label><label>Repository<input id="wait-repo"></label><label>Pull request number<input id="wait-number" type="number" min="1" step="1"></label></fieldset><fieldset data-wait-kind="work_completed" hidden><label>Prerequisite Work ID<input id="wait-prerequisite"></label><label>Dependency revision<input id="wait-dependency-revision" type="number" min="1" step="1" value="1"></label></fieldset><fieldset data-wait-kind="check_new_result" hidden><label>Work ID<input id="wait-check-work" value="${e(item.work_id)}"></label><label>Task ID<input id="wait-check-task"></label><label>Attempt ID<input id="wait-check-attempt"></label><label>Check ID<input id="wait-check-id"></label><label>Check definition version<input id="wait-check-def"></label></fieldset><label>Stop watching at<input id="wait-deadline" type="datetime-local" required value="${deadline}"></label>`,
        button("Start watching", "wait-create-save", id),
      );
    }
    if (action === "wait-create-save") {
      const item = findAttention(id), kind = $("wait-kind").value, field = (name) => $(name).value.trim();
      const source =
        kind === "github_pr_merged" ? { provider: "github", host: field("wait-host"), owner: field("wait-owner"), repo: field("wait-repo"), number: Number(field("wait-number")) }
        : kind === "work_completed" ? { prerequisite_work_id: field("wait-prerequisite"), dependency_revision: Number(field("wait-dependency-revision")) }
        : { orchestrator_db: "local", work_id: field("wait-check-work"), task_id: field("wait-check-task"), attempt_id: field("wait-check-attempt"), check_id: field("wait-check-id"), check_def_version: field("wait-check-def") };
      const deadline = new Date($("wait-deadline").value).getTime();
      if (!Number.isFinite(deadline)) throw new Error("Choose when to stop watching.");
      await post("/api/waits", { work_id: item.work_id, item_id: item.item_id, condition: { kind, source }, deadline_at: deadline });
      $("modal").close();
      return refresh();
    }
    if (action === "preview-editor") return previewEditor();
    if (action === "apply-editor") return applyEditor();
    if (action === "exit-editor") {
      editor = null;
      return refresh();
    }
    if (action === "edit-again") {
      editor.stage = "edit";
      editor.preview = null;
      renderEditor();
      return;
    }
    if (action === "propose-rule") {
      const item = findAttention(id);
      dialog(
        "modal",
        "Propose rule",
        `<p>The server derives exact scope from this approval. This does not answer or resolve the decision.</p><label>Suggested answer<select id="rule-answer">${item.options.map((o) => `<option value="${e(o)}">${e(o)}</option>`).join("")}</select></label>`,
        button("Create candidate", "submit-rule", id),
      );
      return;
    }
    if (action === "submit-rule") {
      await post(`/api/attention/${encodeURIComponent(id)}/propose-rule`, {
        answer: $("rule-answer").value,
      });
      $("modal").close();
      return refresh();
    }
    if (action === "disable-rule") {
      dialog(
        "modal",
        "Disable rule",
        `<p>Pending proposals from this rule will no longer authorize an answer. Already consumed decisions are not undone.</p><label>Reason<input id="disable-reason" required></label>`,
        button("Disable rule", "confirm-disable-rule", id),
      );
      return;
    }
    if (action === "confirm-disable-rule") {
      const reason = $("disable-reason").value.trim();
      if (!reason) throw new Error("Reason is required.");
      await post(`/api/rules/${encodeURIComponent(id)}/disable`, { reason });
      $("modal").close();
      return refresh();
    }
    if (action === "approve-rule") {
      await post(`/api/rules/${encodeURIComponent(id)}/approve`);
      return refresh();
    }
    if (action === "enable-rule") {
      await post(`/api/rules/${encodeURIComponent(id)}/enable`, {});
      return refresh();
    }
    if (
      action === "bulk-ack" ||
      action === "orphan-ack"
    ) {
      const ids =
        action === "orphan-ack"
          ? [id]
          : [...state.selected].filter((uid) =>
              state.q1.some((r) => r.request_uid === uid),
            );
      for (const uid of ids) {
        await post(`/api/ack/${encodeURIComponent(uid)}`);
        state.selected.delete(uid);
      }
      return refresh();
    }
    if (action === "confirm-resume") return performResume(id);
    if (target.classList.contains("drill")) return navigate("agents", id);
    if (target.classList.contains("resume")) return resume(target);
    if (target.classList.contains("jump")) return jump(target);
    if (target.classList.contains("copy-jump")) {
      await navigator.clipboard.writeText(target.dataset.binding);
      target.textContent = "已复制";
      return;
    }
    if (target.classList.contains("ack")) {
      await post(`/api/ack/${encodeURIComponent(id)}`);
      state.selected.delete(id);
      return refresh();
    }
    if (target.classList.contains("answer")) {
      await post(
        `/api/orchestrator/answer/${encodeURIComponent(target.dataset.approvalId)}`,
        {
          answer: target.dataset.answer,
          consumer_owner: target.dataset.consumerOwner,
        },
      );
      return refresh();
    }
    if (action?.startsWith('pulse-') && window.OverloadPulse) return window.OverloadPulse.handleAction(action, id, target, pulseCtx());
    if (target.id === "detail-back") return navigate("agents");
  }
  function exportCsv() {const rows=[['Work','Asked','Decided','Waited','Chose','Effect'],...state.ledger.slowest.map(r=>[r.title,r.asked_at,r.decided_at??'—',r.waited_ms,r.chose??'—',r.effect_state??'—'])];const csv=rows.map(row=>row.map(v=>'"'+String(v).replace(/"/g,'""')+'"').join(',')).join('\r\n');const url=URL.createObjectURL(new Blob([csv],{type:'text/csv'}));const a=document.createElement('a');a.href=url;a.download='overload-ledger.csv';a.click();URL.revokeObjectURL(url);}
  document.addEventListener('submit',event=>{if(event.target.id==='manager-ask'){event.preventDefault();void submitManagerQuestion(event.target);}if(event.target.id==='conversation-message'){event.preventDefault();void submitConversationMessage(event.target);}if(event.target.id==='task-handoff'){event.preventDefault();void submitTaskHandoff(event.target);}if(event.target.id?.startsWith('pulse-')&&window.OverloadPulse){event.preventDefault();window.OverloadPulse.handleSubmit(event.target,pulseCtx()).catch(showError);}});
  document.addEventListener('input',event=>{if(event.target.id==='conversation-text'){state.conversationDraft=event.target.value;state.conversationDrafts[state.conversationId]=event.target.value;event.target.form.querySelector('button[type="submit"]').disabled=state.conversationPosting||!event.target.value.trim();}});
  document.addEventListener('input',event=>{if(event.target.id==='manager-text')state.managerDraft=event.target.value;});
  document.addEventListener('submit',async event=>{const form=event.target;if(form.id!=='capture'&&!form.matches('form.promote'))return;event.preventDefault();const submit=form.querySelector('button');submit.disabled=true;try {if(form.id==='capture')await post('/api/works',{title:form.elements.idea.value.trim(),source:'operator',candidate:true});else {const work=state.works.find(w=>w.work_id===form.dataset.id);await post(`/api/works/${encodeURIComponent(work.work_id)}/promote`,{expected_revision:work.revision,reason:'promoted from candidates',contract:{objective:form.elements.objective.value.trim(),acceptance:[{id:'a1',kind:'human',description:form.elements.acceptance.value.trim()}],non_goals:[],scope:{cwd:'.'},budget:{},stop_conditions:[{id:'s1',kind:'judgment',description:'operator review'}],decision_owner:'operator'}});}await refresh();}catch(error){showError(error);}finally{submit.disabled=false;}});
  document.addEventListener('click',async event=>{const target=event.target.closest('button,a[data-nav],a[data-nav-item],a.drill,[data-task-track]');if(!target)return;if(target.closest('form')&&target.dataset.action!=='task-preconditions'&&!target.dataset.action?.startsWith('pulse-'))return;event.preventDefault();if(target.dataset.nav)return navigate(target.dataset.nav);if(target.dataset.navItem){editor=null;$('drawer').close();$('modal').close();history.pushState(null,'',`/decide?item=${encodeURIComponent(target.dataset.navItem)}`);return restoreRoute();}if(target.dataset.taskTrack){history.pushState(null,'',`/tasks?track=${target.dataset.taskTrack}`);return restoreRoute();}if(target.dataset.taskId){history.pushState(null,'',`/tasks/${encodeURIComponent(target.dataset.taskId)}`);return restoreRoute();}target.disabled=true;try {await handleAction(target);}catch(error){showError(error);}finally{target.disabled=false;if(target.dataset.action==='apply-editor')validateEditor();}});
  document.addEventListener('input',event=>{if(['replacement','reason'].includes(event.target.id)&&editor)validateEditor();if(event.target.id==='approve-contract'){const b=document.querySelector('[data-action="apply-editor"]');b.disabled=!event.target.checked;}const form=event.target.closest('form.promote');if(form)form.querySelector('button').disabled=!(form.elements.objective.value.trim()&&form.elements.acceptance.value.trim());});
  document.addEventListener('toggle',event=>{const details=event.target;if(details.matches?.('details.work')){if(details.open)openWorks.add(details.dataset.workId);else openWorks.delete(details.dataset.workId);}},true);
  document.addEventListener('change',event=>{if(event.target.id==='wait-kind')document.querySelectorAll('[data-wait-kind]').forEach(set=>{set.hidden=set.dataset.waitKind!==event.target.value;});if(event.target.id==='period'){state.range=event.target.value;refresh();}if(event.target.matches('.row-select')) {if(event.target.checked)state.selected.add(event.target.dataset.id);else state.selected.delete(event.target.dataset.id);}});
  window.addEventListener('popstate',()=>{editor=null;restoreRoute();});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden)refresh({poll:true});});
  document.addEventListener('keydown',event=>{if((event.metaKey||event.ctrlKey)&&event.key.toLowerCase()==='k'){event.preventDefault();dialog('modal','Navigate',pages.map(page=>`<a class="command-link" href="/${page}" data-nav="${page}">${e(page[0].toUpperCase()+page.slice(1))}</a>`).join(''));}});
  setInterval(()=>{if(!document.hidden)refresh({poll:true});},15000);
  restoreRoute();
})();
