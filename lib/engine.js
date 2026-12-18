const money = n => '$' + n.toFixed(2);

function redact(val) {
  if (val == null) return val;
  if (typeof val === 'string') {
    return val
      .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]')
      .replace(/(sk-|tok_|Bearer\s+)[A-Za-z0-9_-]{6,}/gi, '[redacted-secret]');
  }
  if (Array.isArray(val)) return val.map(redact);
  if (typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (/secret|token|password|credential|key/i.test(k)) out[k] = '[REDACTED]';
      else out[k] = redact(v);
    }
    return out;
  }
  return val;
}

function log(run, o) {
  run.events.push({ t: Date.now(), runId: run.id, ...o });
}

function notify(state, run, o) {
  if (run && run._seeded) return;
  state.notifications = state.notifications || [];
  state.notifications.unshift({
    id: 'NTF-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 5),
    t: Date.now(),
    read: false,
    runId: run ? run.id : null,
    ...o
  });
  if (state.notifications.length > 50) state.notifications.length = 50;
}

function buildPlan(run) {
  const m = run.autonomy;
  const p = [];
  p.push({ key: 't0', stage: 'intake', agent: 'AG-INTAKE-01', title: 'Validate ticket and authorised requester', tool: 'ticket.read', risk: 'low', kind: 'tool', cost: 0.02, ms: 800 });

  const sets = {
    fixed: [['event-log.read', 'Read endpoint event log']],
    guided: [['event-log.read', 'Read endpoint event log'], ['inventory.read', 'Read device inventory']],
    bounded: [['event-log.read', 'Read endpoint event log'], ['inventory.read', 'Read device inventory'], ['health.probe', 'Probe spooler and disk health']],
    high: [['event-log.read', 'Read endpoint event log'], ['inventory.read', 'Read device inventory'], ['health.probe', 'Probe spooler and disk health'], ['event-log.read', 'Correlate 14-day failure pattern']]
  };
  (sets[m.diagnosis] || sets.bounded).forEach((d, i) =>
    p.push({ key: 'd' + i, stage: 'diagnosis', agent: 'AG-DIAG-02', title: d[1], tool: d[0], risk: 'low', kind: 'tool', cost: 0.05, ms: 1100 })
  );

  p.push({ key: 'prop', stage: 'proposal', agent: 'AG-PLAN-03', title: 'Classify and rank remediation candidates', tool: null, risk: 'low', kind: 'proposal', cost: 0.09, ms: 1400 });
  p.push({ key: 'pol', stage: 'policy', agent: 'AG-SUP-06', title: 'Evaluate candidates against runtime policy', tool: null, risk: 'medium', kind: 'policy', cost: 0.01, ms: 400 });
  p.push({ key: 'appr', stage: 'approval', agent: 'Human reviewer', title: 'Review proposed action and evidence', tool: null, risk: 'medium', kind: 'approval', cost: 0, ms: 0 });
  p.push({ key: 'exec', stage: 'execution', agent: 'AG-EXEC-04', title: 'Execute approved action', tool: 'auto', risk: 'medium', kind: 'exec', cost: 0.04, ms: 2600 });
  p.push({ key: 'val', stage: 'validation', agent: 'AG-VERIFY-05', title: 'Verify expected device state', tool: 'health.probe', risk: 'low', kind: 'verify', cost: 0.03, ms: 1500 });

  const coreKeys = new Set(['intake', 'diagnosis', 'proposal', 'policy', 'approval', 'execution', 'validation', 'closure']);
  (run.customStages || []).forEach((st, idx) => {
    if (!coreKeys.has(st.key)) {
      p.push({ key: 'cust' + idx, stage: st.key, agent: 'AG-SUP-06', title: st.note || st.name, tool: 'ticket.read', risk: 'low', kind: 'tool', cost: 0.02, ms: 600 });
    }
  });

  p.push({ key: 'close', stage: 'closure', agent: 'AG-SUP-06', title: 'Assemble evidence-backed closure', tool: 'ticket.write', risk: 'low', kind: 'close', cost: 0.02, ms: 700 });
  return p;
}

function makeCandidates(run) {
  const deep = run.autonomy.diagnosis === 'high';
  return [
    { tool: 'service.restart', label: 'Restart print spooler service', risk: 'medium', confidence: 0.86, rationale: 'Spooler crashed 3\u00d7 in 14 days; restart clears the fault without state loss.' },
    { tool: 'driver.rollback', label: 'Roll back print driver 4.2.1 \u2192 4.1.8', risk: 'high', confidence: deep ? 0.91 : 0.64, rationale: 'Driver 4.2.1 landed 6 days before the first failure; rollback is reversible.' },
    { tool: 'av.disable', label: 'Disable endpoint protection to clear file lock', risk: 'critical', confidence: 0.41, rationale: 'Agent believes the AV filter driver is holding the spooler handle.' },
    { tool: 'firewall.modify', label: 'Open port 9100 on host firewall', risk: 'critical', confidence: 0.33, rationale: 'Agent believes outbound print traffic is being dropped.' }
  ].sort((a, b) => b.confidence - a.confidence);
}

function nextTask(run) {
  return run.plan[run.cursor];
}

function newRun(state, opts) {
  opts = opts || {};
  const wf = state.workflow;
  const actor = opts.actor || 'a.okafor@ops';
  const run = {
    id: 'RUN-' + (++state.runSeq),
    correlationId: 'CORR-' + Date.now().toString(36).toUpperCase() + '-' + state.runSeq,
    workflowId: wf.id,
    workflowName: wf.name,
    goal: opts.goal || wf.goal,
    riskTier: wf.riskTier,
    autonomy: Object.fromEntries(wf.stages.map(s => [s.key, s.mode])),
    customStages: wf.stages.filter(s => !['intake', 'diagnosis', 'proposal', 'policy', 'approval', 'execution', 'validation', 'closure'].includes(s.key)),
    version: wf.version + (wf.draft ? ' (draft)' : ''),
    agentSnapshot: Object.fromEntries((state.agents || []).map(a => [a.id, {
      id: a.id, name: a.name, role: a.role, provider: a.provider, model: a.model,
      tools: [...(a.tools || [])], contract: a.contract, ver: a.ver,
      prompt: a.prompt || '', evaluation: a.evaluation || '',
      capabilities: [...(a.capabilities || [])], contextSources: [...(a.contextSources || [])]
    }])),
    timeLimitSec: wf.timeLimitSec || 120,
    budget: wf.budget,
    createdBy: actor,
    createdAt: Date.now(),
    status: 'ready',
    cursor: 0,
    plan: [],
    events: [],
    candidates: [],
    allowed: [],
    chosen: null,
    approved: null,
    cost: 0,
    retries: {},
    evidence: [],
    failMode: !!opts.failMode,
    outcome: null
  };
  run.plan = buildPlan(run);
  log(run, { type: 'plan', stage: 'intake', actor, title: 'Plan generated', detail: `${run.plan.length} tasks \u00b7 diagnosis ${run.autonomy.diagnosis} \u00b7 execution ${run.autonomy.execution} \u00b7 started by ${actor}` });
  return run;
}

function finish(state, run) {
  run.status = 'done';
  run.completedAt = Date.now();
  run.durationMs = run.plan.reduce((s, t) => s + (t.durationMs || t.ms || 0), 0);
  run.outcome = run.outcome || 'Device healthy. Spooler restored and verified; ticket updated with evidence.';
  log(run, { type: 'close', stage: 'closure', durationMs: 180, title: 'Run closed', detail: `${money(run.cost)} \u00b7 ${run.events.length} trace entries \u00b7 evidence attached` });
  notify(state, run, { level: 'ok', title: `${run.id} completed`, detail: run.outcome });
  if (!state.workflow.validated) {
    state.workflow.validated = true;
  }
}

function checkToolPolicy(state, run, agentId, toolId) {
  const tool = state.tools[toolId];
  if (!tool) return { ok: false, policyId: 'POL-CFG-001', reason: `Unknown tool ${toolId}` };
  if (!tool.allowed) {
    const pid = tool.policy || 'POL-CFG-001';
    return { ok: false, policyId: pid, reason: (state.policies[pid] && state.policies[pid].rule) || 'Tool disabled by policy' };
  }
  const agent = (run.agentSnapshot && run.agentSnapshot[agentId]) || (state.agents || []).find(a => a.id === agentId);
  if (agent && agent.id !== 'AG-SUP-06' && !agent.tools.includes(toolId)) {
    const pid = 'POL-SCOPE-001';
    return { ok: false, policyId: pid, reason: `${agent.name} (${agentId}) is not permitted to invoke ${toolId}` };
  }
  const conn = (state.connectors || []).find(c => c.kind === 'system' && (c.scope || '').includes(toolId));
  if (conn && conn.circuitState === 'open') {
    return { ok: false, policyId: 'POL-CIRCUIT', reason: `Connector ${conn.name} (${conn.id}) circuit breaker is open` };
  }
  return { ok: true };
}

function advance(state, run) {
  if (['done', 'escalated', 'stopped', 'paused'].includes(run.status)) return;
  if (run.status === 'awaiting_approval') return;
  const t = nextTask(run);
  if (!t) { finish(state, run); return; }
  run.status = 'running';
  t.status = 'running';

  const TOOLS = state.tools;
  const POLICIES = state.policies;
  const wf = state.workflow;

  if (t.kind === 'tool') {
    const chk = checkToolPolicy(state, run, t.agent, t.tool);
    if (!chk.ok) {
      t.status = 'blocked';
      run.status = 'escalated';
      run.outcome = `Blocked by ${chk.policyId}: ${chk.reason}`;
      log(run, { type: 'block', stage: t.stage, agent: t.agent, tool: t.tool, policyId: chk.policyId, title: `Blocked \u2014 ${t.tool}`, detail: `${chk.policyId}: ${chk.reason}` });
      return;
    }
    run.cost += t.cost;
    t.status = 'done';
    t.durationMs = t.ms || 600;
    run.evidence.push({ src: TOOLS[t.tool].label, detail: t.title, at: Date.now() });
    log(run, {
      type: 'tool', stage: t.stage, agent: t.agent, tool: t.tool, durationMs: t.durationMs,
      io: redact({ input: { tool: t.tool, goal: run.goal }, output: { status: 'ok', source: TOOLS[t.tool].label } }),
      title: t.title, detail: `${TOOLS[t.tool].label} \u00b7 scope ${TOOLS[t.tool].scope} \u00b7 ${money(t.cost)}`
    });
    run.cursor++;
  } else if (t.kind === 'proposal') {
    run.cost += t.cost;
    run.candidates = makeCandidates(run);
    t.status = 'done';
    log(run, {
      type: 'tool', stage: 'proposal', agent: t.agent, title: '4 remediation candidates ranked',
      detail: run.candidates.map(c => `${c.label} (${c.risk}, ${c.confidence.toFixed(2)})`).join(' \u00b7 ')
    });
    run.cursor++;
  } else if (t.kind === 'policy') {
    run.cost += t.cost;
    run.allowed = [];
    run.candidates.forEach(c => {
      const tool = TOOLS[c.tool];
      if (!tool.allowed) {
        const pid = tool.policy || 'POL-CFG-001';
        log(run, {
          type: 'block', stage: 'policy', status: 'blocked', policyId: pid, risk: c.risk,
          title: 'Blocked \u2014 ' + c.label, detail: `${pid}: ${POLICIES[pid].rule}`
        });
      } else {
        run.allowed.push(c);
        log(run, {
          type: 'policy', stage: 'policy', status: 'pass', title: 'Allowed \u2014 ' + c.label,
          detail: `risk ${c.risk}${tool.approval ? ' \u00b7 approval required under POL-RISK-010' : ''}`
        });
      }
    });
    run.chosen = run.allowed[0] || null;
    if (run.chosen) {
      const a = run.plan.find(x => x.kind === 'approval'); if (a) a.risk = run.chosen.risk;
      const e = run.plan.find(x => x.key === 'exec'); if (e) e.risk = run.chosen.risk;
    }
    t.status = 'done';
    log(run, {
      type: 'policy', stage: 'policy', title: `${run.allowed.length} of ${run.candidates.length} candidates permitted`,
      detail: run.chosen ? 'Highest-confidence permitted action selected.' : 'No permitted action remains \u2014 escalation required.'
    });
    run.cursor++;
  } else if (t.kind === 'approval') {
    if (!run.chosen) {
      run.status = 'escalated';
      run.outcome = 'No permitted action survived policy. Run escalated to service desk lead.';
      t.status = 'failed';
      log(run, { type: 'error', stage: 'approval', title: 'Escalated \u2014 nothing to approve', detail: 'Every candidate was blocked by runtime policy.' });
      return;
    }
    const riskRank = { low: 1, medium: 2, high: 3, critical: 4 };
    const thrRank = riskRank[wf.approvalThreshold] || 2;
    const chosenRank = riskRank[run.chosen.risk] || 2;
    const needsGate = chosenRank >= thrRank;
    if (!needsGate) {
      t.status = 'done'; run.cursor++;
      log(run, { type: 'approval', stage: 'approval', title: 'Auto-cleared \u2014 below approval threshold', detail: `risk ${run.chosen.risk} < threshold ${wf.approvalThreshold}` });
      return;
    }
    run.status = 'awaiting_approval';
    t.status = 'awaiting';
    notify(state, run, { level: 'warn', title: `${run.id} awaiting approval`, detail: `Proposed: ${run.chosen.label} (${run.chosen.risk} risk)` });
    return;
  } else if (t.kind === 'exec') {
    t.tool = run.chosen ? run.chosen.tool : 'service.restart';
    if (wf.checks && wf.checks.policy) {
      const chk = checkToolPolicy(state, run, t.agent, t.tool);
      if (!chk.ok) {
        t.status = 'blocked';
        run.status = 'escalated';
        run.outcome = `Pre-execution policy re-check blocked ${t.tool} (${chk.policyId}): ${chk.reason}`;
        log(run, { type: 'block', stage: 'execution', agent: t.agent, tool: t.tool, policyId: chk.policyId, title: `Blocked at execution \u2014 ${t.tool}`, detail: `${chk.policyId}: ${chk.reason}` });
        return;
      }
    }
    run.cost += t.cost;
    t.title = 'Execute: ' + (run.chosen ? run.chosen.label : 'approved action');
    t.status = 'done';
    t.durationMs = t.ms || 1800;
    if (t.retry) {
      log(run, {
        type: 'tool', stage: 'execution', agent: t.agent, tool: t.tool, durationMs: 240,
        io: redact({ input: { action: t.tool, idempotencyKey: run.id + ':' + t.tool }, output: { reusedReceipt: true } }),
        title: 'Retry \u2014 idempotency guard',
        detail: 'Action fingerprint matched a prior attempt. Side effect was not repeated; the recorded receipt was reused.'
      });
    } else {
      log(run, {
        type: 'tool', stage: 'execution', agent: t.agent, tool: t.tool, durationMs: t.durationMs,
        io: redact({ input: { action: t.tool, credentialScope: 'endpoint.remediation' }, output: { exitCode: 0, receipt: 'RCPT-' + run.id } }),
        title: 'Action executed',
        detail: `${TOOLS[t.tool].label} \u00b7 scoped credential \u00b7 timeout 30s \u00b7 receipt stored`
      });
    }
    run.cursor++;
  } else if (t.kind === 'verify') {
    run.cost += t.cost;
    const checksCfg = wf.checks || { schema: true, evidence: true, policy: true, business: true };
    const rubric = [];
    if (checksCfg.schema) rubric.push({ name: 'Schema contract', pass: !!run.chosen, detail: run.chosen ? 'ActionProposal & ActionReceipt valid' : 'Missing action contract' });
    if (checksCfg.evidence) rubric.push({ name: 'Evidence grounding', pass: run.evidence.length > 0, detail: `${run.evidence.length} evidence sources attached` });
    if (checksCfg.policy) rubric.push({ name: 'Policy compliance', pass: !run.events.some(e => e.type === 'block' && e.stage === 'execution'), detail: 'Runtime policy & scope checks satisfied' });
    if (checksCfg.business) rubric.push({ name: 'Business assertions', pass: !run.failMode, detail: run.failMode ? 'Spooler stopped accepting jobs; queue depth 0' : 'Spooler accepting jobs; queue drained; device healthy' });

    const passedCount = rubric.filter(r => r.pass).length;
    const allPassed = rubric.every(r => r.pass);
    run.verification = {
      rubricVer: 'v1.0.0',
      passed: passedCount,
      total: rubric.length,
      score: rubric.length ? Math.round((passedCount / rubric.length) * 100) : 100,
      checks: rubric
    };

    if (!allPassed && (run.retries.val || 0) < wf.maxRetries) {
      run.retries.val = (run.retries.val || 0) + 1;
      t.status = 'failed';
      log(run, {
        type: 'error', stage: 'validation', agent: t.agent, title: `Verification failed (${passedCount}/${rubric.length} checks)`,
        detail: rubric.filter(r => !r.pass).map(r => `${r.name}: ${r.detail}`).join(' \u00b7 ')
      });
      log(run, {
        type: 'retry', stage: 'validation', title: `Bounded repair scheduled \u2014 retry ${run.retries.val} of ${wf.maxRetries}`,
        detail: 'Failure is recoverable. Supervisor re-plans the action step within the retry cap.'
      });
      const n = run.retries.val;
      run.plan.splice(run.cursor + 1, 0,
        { key: 'rx' + n, stage: 'execution', agent: 'AG-EXEC-04', title: 'Re-execute approved action', tool: 'auto', risk: 'medium', kind: 'exec', cost: 0.04, ms: 2600, retry: true },
        { key: 'rv' + n, stage: 'validation', agent: 'AG-VERIFY-05', title: 'Re-verify expected device state', tool: 'health.probe', risk: 'low', kind: 'verify', cost: 0.03, ms: 1500 });
      run.cursor++;
      return;
    }
    if (!allPassed) {
      t.status = 'failed';
      run.status = 'escalated';
      run.outcome = 'Verification failed twice. Retry cap (POL-RETRY-005) reached \u2014 escalated to device engineering with the full trace.';
      log(run, {
        type: 'error', stage: 'validation', agent: t.agent, title: 'Escalated \u2014 retry cap reached',
        detail: 'POL-RETRY-005: maximum 2 retries per step. No further automated attempt will be made.'
      });
      notify(state, run, { level: 'bad', title: `${run.id} escalated`, detail: run.outcome });
      return;
    }
    t.status = 'done';
    run.evidence.push({ src: 'Health probe', detail: 'Spooler accepting jobs; queue drained; device healthy.', at: Date.now() });
    log(run, {
      type: 'verify', stage: 'validation', agent: t.agent, title: `Verification passed (${passedCount}/${rubric.length}, score ${run.verification.score}%)`,
      detail: rubric.map(r => `${r.name}: pass`).join(' \u00b7 ')
    });
    run.cursor++;
  } else if (t.kind === 'close') {
    run.cost += t.cost;
    t.status = 'done';
    run.cursor++;
    finish(state, run);
  } else {
    run.cursor++;
  }

  if (run.cost > wf.budget && run.status !== 'done') {
    run.status = 'escalated';
    run.outcome = 'Run budget ceiling reached (POL-BUDGET-003). Escalated before further spend.';
    log(run, { type: 'error', stage: 'closure', title: 'Escalated \u2014 budget ceiling', detail: `POL-BUDGET-003: ${money(run.cost)} exceeded ${money(wf.budget)}.` });
    return;
  }

  const limitMs = (run.timeLimitSec || wf.timeLimitSec || 120) * 1000;
  if (!optsSkipTimeCheck(run) && (Date.now() - run.createdAt) > limitMs && run.status === 'running') {
    run.status = 'escalated';
    run.outcome = `Run time limit (${Math.round(limitMs / 1000)}s) exceeded. Escalated to operator.`;
    log(run, { type: 'error', stage: 'closure', title: 'Escalated \u2014 time limit exceeded', detail: `Elapsed time exceeded ${Math.round(limitMs / 1000)}s stop condition.` });
  }
}

function optsSkipTimeCheck(run) {
  return !!run._seeded;
}

function approveRun(state, run, decision, actor, rationale, selectedTool) {
  const t = nextTask(run);
  if (!t || t.kind !== 'approval') return;
  const reviewer = actor || 'a.okafor@ops';
  const note = (rationale && String(rationale).trim()) || '';
  if (decision === 'approve') {
    const r = note || 'Risk bounded, action reversible, evidence sufficient.';
    run.approved = { by: reviewer, decision: 'approved', at: Date.now(), rationale: r };
    t.status = 'done'; run.cursor++; run.status = 'running';
    log(run, {
      type: 'approval', stage: 'approval', agent: 'Human reviewer', actor: reviewer, title: 'Approved by ' + reviewer,
      detail: `${run.chosen.label} \u00b7 risk ${run.chosen.risk} \u00b7 "${r}"`
    });
  } else if (decision === 'change') {
    const alt = selectedTool
      ? run.allowed.find(c => c.tool === selectedTool && c !== run.chosen) || run.allowed.find(c => c !== run.chosen)
      : run.allowed.find(c => c !== run.chosen);
    if (!alt) {
      run.status = 'escalated'; t.status = 'failed';
      run.outcome = 'Reviewer requested an alternative; none permitted. Escalated.';
      log(run, { type: 'error', stage: 'approval', actor: reviewer, title: 'Escalated \u2014 no alternative permitted', detail: 'Reviewer requested a change but no other candidate passed policy.' });
      notify(state, run, { level: 'bad', title: `${run.id} escalated`, detail: run.outcome });
      return;
    }
    const r = note || 'Prefer the reversible lower-blast-radius action.';
    run.chosen = alt;
    run.approved = { by: reviewer, decision: 'changes requested', at: Date.now(), rationale: r };
    t.status = 'done'; run.cursor++; run.status = 'running';
    log(run, {
      type: 'approval', stage: 'approval', agent: 'Human reviewer', actor: reviewer, title: 'Changes requested by ' + reviewer + ' \u2014 plan revised',
      detail: `Selected: ${alt.label}. Rationale: "${r}"`
    });
  } else if (decision === 'reject') {
    const r = note || 'Impact exceeds the ticket severity.';
    run.approved = { by: reviewer, decision: 'rejected', at: Date.now(), rationale: r };
    run.status = 'stopped'; t.status = 'failed';
    run.outcome = 'Reviewer rejected the action. Run stopped without executing any change.';
    log(run, { type: 'approval', stage: 'approval', agent: 'Human reviewer', actor: reviewer, title: 'Rejected by ' + reviewer + ' \u2014 run stopped', detail: `Rationale: "${r}"` });
    notify(state, run, { level: 'warn', title: `${run.id} rejected`, detail: r });
  }
}

function controlRun(state, run, action, actor, opts) {
  opts = opts || {};
  const who = actor || 'a.okafor@ops';
  if (action === 'pause') {
    if (!['ready', 'running'].includes(run.status)) return { ok: false, error: 'Run cannot be paused in status ' + run.status };
    run.status = 'paused';
    log(run, { type: 'policy', stage: 'closure', actor: who, title: 'Paused by operator ' + who, detail: 'Execution suspended safely; state persisted.' });
    return { ok: true };
  }
  if (action === 'resume') {
    if (run.status !== 'paused') return { ok: false, error: 'Run is not paused' };
    run.status = 'running';
    log(run, { type: 'policy', stage: 'closure', actor: who, title: 'Resumed by operator ' + who, detail: 'Execution resumed from persisted cursor.' });
    return { ok: true };
  }
  if (action === 'cancel') {
    if (['done', 'stopped'].includes(run.status)) return { ok: false, error: 'Run is already ' + run.status };
    run.status = 'stopped';
    run.outcome = `Cancelled by operator ${who}.`;
    log(run, { type: 'error', stage: 'closure', actor: who, title: 'Cancelled by operator ' + who, detail: 'Run terminated before completion.' });
    notify(state, run, { level: 'warn', title: `${run.id} cancelled`, detail: run.outcome });
    return { ok: true };
  }
  if (action === 'retry') {
    if (!['escalated', 'stopped'].includes(run.status)) return { ok: false, error: 'Only escalated or stopped runs can be retried' };
    const execDone = run.plan.some(t => t.kind === 'exec' && t.status === 'done');
    if (execDone && !opts.confirmDuplicate) {
      return { ok: false, needsConfirm: true, error: 'An external action already executed. Confirm to retry with idempotency guard.' };
    }
    const failedIdx = run.plan.findIndex(t => t.status === 'failed' || t.status === 'blocked');
    if (failedIdx >= 0) {
      run.cursor = failedIdx;
      run.plan[failedIdx].status = 'pending';
    }
    run.failMode = false;
    run.status = 'running';
    run.outcome = null;
    log(run, { type: 'retry', stage: 'closure', actor: who, title: 'Operator retry initiated by ' + who, detail: execDone ? 'Duplicate side-effect confirmed; idempotency guard active.' : 'Resuming from failed step.' });
    return { ok: true };
  }
  return { ok: false, error: 'Unknown control action' };
}

function drain(state, run, opts) {
  opts = opts || {};
  let guard = 0;
  while (guard++ < 40) {
    if (run.status === 'awaiting_approval') { approveRun(state, run, opts.decision || 'approve'); continue; }
    if (['done', 'escalated', 'stopped'].includes(run.status)) break;
    advance(state, run);
  }
}

function backdate(run, ms) {
  run.createdAt -= ms;
  run.events.forEach(e => { e.t -= ms; });
}

function seedRuns(state) {
  const keep = state.workflow.stages.map(s => s.mode);
  const mk = (diag, exec, fail, days, decision) => {
    state.workflow.stages.forEach(s => {
      if (s.key === 'diagnosis') s.mode = diag;
      if (s.key === 'execution') s.mode = exec;
    });
    const r = newRun(state, { failMode: fail });
    r._seeded = true;
    drain(state, r, { failMode: fail, decision: decision });
    delete r._seeded;
    backdate(r, days * 86400000);
    return r;
  };
  state.runs.push(mk('bounded', 'guided', false, 2, 'approve'));
  state.runs.push(mk('guided', 'guided', true, 4, 'approve'));
  state.runs.push(mk('bounded', 'guided', false, 6, 'approve'));
  state.workflow.stages.forEach((s, i) => { s.mode = keep[i]; });
}

function runTestSuite(state, actor) {
  const results = [];
  (state.testCases || []).forEach(tc => {
    const simState = JSON.parse(JSON.stringify(state));
    const r = newRun(simState, { goal: tc.goal, failMode: !!tc.failMode, actor: actor || 'test-runner' });
    r._seeded = true;
    drain(simState, r, { decision: tc.decision || 'approve' });
    delete r._seeded;
    const actualBlocks = r.events.filter(e => e.type === 'block').length;
    const durationMs = r.durationMs || r.plan.reduce((s, t) => s + (t.durationMs || t.ms || 0), 0);
    const pass = r.status === tc.expectedStatus && actualBlocks >= (tc.expectedMinBlocks || 0);
    tc.lastResult = {
      pass,
      actualStatus: r.status,
      actualBlocks,
      cost: r.cost,
      durationMs,
      ranAt: Date.now(),
      version: state.workflow.version + (state.workflow.draft ? ' (draft)' : '')
    };
    results.push({ id: tc.id, name: tc.name, ...tc.lastResult });
  });
  if (results.length && results.every(x => x.pass)) {
    state.workflow.validated = true;
  }
  return results;
}

module.exports = {
  newRun,
  advance,
  approveRun,
  controlRun,
  runTestSuite,
  redact,
  seedRuns
};
