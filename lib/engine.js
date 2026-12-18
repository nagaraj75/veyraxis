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

function resolveAgentByCapability(run, state, capability, preferredId) {
  const agents = Object.values(run.agentSnapshot || {});
  const pool = agents.length ? agents : (state.agents || []);
  const active = pool.filter(a => (a.status || 'active') === 'active');
  if (preferredId) {
    const pref = active.find(a => a.id === preferredId);
    if (pref && (!capability || (pref.capabilities || []).includes(capability))) return pref;
  }
  if (capability) {
    const matched = active.find(a => (a.capabilities || []).includes(capability));
    if (matched) return matched;
  }
  return active.find(a => a.id === preferredId) || null;
}

function recordHandoff(run, fromAgent, toAgent, stage, contract, inputSummary, outputSummary) {
  if (!fromAgent || !toAgent || fromAgent === toAgent) return;
  run.handoffs = run.handoffs || [];
  run.handoffs.push({
    at: Date.now(),
    fromAgent,
    toAgent,
    stage,
    contract: contract || 'TaskResult v1',
    inputSummary,
    outputSummary,
    status: 'accepted'
  });
}

function recordCheckpoint(run, task) {
  run.checkpoints = run.checkpoints || [];
  run.checkpoints.push({
    at: Date.now(),
    cursor: run.cursor,
    taskKey: task.key,
    stage: task.stage,
    completedTasks: run.plan.filter(t => t.status === 'done').map(t => t.key)
  });
  if (run.checkpoints.length > 25) run.checkpoints.shift();
}

function buildPlan(state, run) {
  const m = run.autonomy;
  const p = [];
  const intakeAg = resolveAgentByCapability(run, state, 'ticket-parse', 'AG-INTAKE-01');
  const diagAg = resolveAgentByCapability(run, state, 'log-analysis', 'AG-DIAG-02');
  const planAg = resolveAgentByCapability(run, state, 'candidate-ranking', 'AG-PLAN-03');
  const execAg = resolveAgentByCapability(run, state, 'scoped-exec', 'AG-EXEC-04');
  const verifyAg = resolveAgentByCapability(run, state, 'state-verification', 'AG-VERIFY-05');

  p.push({
    key: 't0', stage: 'intake', agent: intakeAg ? intakeAg.id : 'AG-INTAKE-01',
    title: 'Validate ticket and authorised requester',
    purpose: 'Verify ticket schema and requester authority', expectedOutput: 'IntakeRecord v1',
    dependsOn: [], requiredCapability: 'ticket-parse',
    tool: 'ticket.read', risk: 'low', kind: 'tool', cost: 0.02, ms: 800
  });

  const sets = {
    fixed: [['event-log.read', 'Read endpoint event log', 'log-analysis']],
    guided: [['event-log.read', 'Read endpoint event log', 'log-analysis'], ['inventory.read', 'Read device inventory', 'log-analysis']],
    bounded: [['event-log.read', 'Read endpoint event log', 'log-analysis'], ['inventory.read', 'Read device inventory', 'log-analysis'], ['health.probe', 'Probe spooler and disk health', 'health-probe']],
    high: [['event-log.read', 'Read endpoint event log', 'log-analysis'], ['inventory.read', 'Read device inventory', 'log-analysis'], ['health.probe', 'Probe spooler and disk health', 'health-probe'], ['event-log.read', 'Correlate 14-day failure pattern', 'deep-diagnostics']]
  };
  const diagItems = sets[m.diagnosis] || sets.bounded;
  const canParallel = (run.maxConcurrency || 2) >= 2 && diagItems.length >= 2;
  const diagKeys = [];
  diagItems.forEach((d, i) => {
    const key = 'd' + i;
    const isParallelBranch = canParallel && i < 2;
    const deps = isParallelBranch ? ['t0'] : (i === 0 ? ['t0'] : (canParallel && i === 2 ? ['d0', 'd1'] : [diagKeys[diagKeys.length - 1]]));
    diagKeys.push(key);
    p.push({
      key, stage: 'diagnosis', agent: diagAg ? diagAg.id : 'AG-DIAG-02',
      title: d[1], purpose: 'Collect read-only diagnostic evidence', expectedOutput: 'DiagnosisEvidence v1',
      dependsOn: deps, requiredCapability: d[2], parallelGroup: isParallelBranch ? 'diag-parallel' : null,
      tool: run.unauthorizedToolTest && i === 0 ? 'av.disable' : d[0],
      risk: run.unauthorizedToolTest && i === 0 ? 'critical' : 'low',
      kind: 'tool', cost: 0.05, ms: 1100
    });
  });

  const lastDiag = diagKeys[diagKeys.length - 1] || 't0';
  p.push({
    key: 'prop', stage: 'proposal', agent: planAg ? planAg.id : 'AG-PLAN-03',
    title: 'Classify and rank remediation candidates',
    purpose: 'Rank safe reversible actions from catalog', expectedOutput: 'ActionProposal v3',
    dependsOn: [lastDiag], requiredCapability: 'candidate-ranking',
    tool: null, risk: 'low', kind: 'proposal', cost: 0.09, ms: 1400
  });
  p.push({
    key: 'pol', stage: 'policy', agent: 'AG-SUP-06',
    title: 'Evaluate candidates against runtime policy',
    purpose: 'Enforce tool allowlists and risk policies', expectedOutput: 'PolicyClearance v1',
    dependsOn: ['prop'], requiredCapability: 'retry-governance',
    tool: null, risk: 'medium', kind: 'policy', cost: 0.01, ms: 400
  });
  p.push({
    key: 'appr', stage: 'approval', agent: 'Human reviewer',
    title: 'Review proposed action and evidence',
    purpose: 'Human approval for risk-gated action', expectedOutput: 'ApprovalReceipt v1',
    dependsOn: ['pol'], requiredCapability: null,
    tool: null, risk: 'medium', kind: 'approval', cost: 0, ms: 0
  });
  p.push({
    key: 'exec', stage: 'execution', agent: execAg ? execAg.id : 'AG-EXEC-04',
    title: 'Execute approved action',
    purpose: 'Execute policy-cleared action idempotently', expectedOutput: 'ActionReceipt v1',
    dependsOn: ['appr'], requiredCapability: 'scoped-exec',
    tool: 'auto', risk: 'medium', kind: 'exec', cost: 0.04, ms: 2600
  });
  p.push({
    key: 'val', stage: 'validation', agent: verifyAg ? verifyAg.id : 'AG-VERIFY-05',
    title: 'Verify expected device state',
    purpose: 'Independently verify assertions & health', expectedOutput: 'VerificationReport v2',
    dependsOn: ['exec'], requiredCapability: 'state-verification',
    tool: 'health.probe', risk: 'low', kind: 'verify', cost: 0.03, ms: 1500
  });

  const coreKeys = new Set(['intake', 'diagnosis', 'proposal', 'policy', 'approval', 'execution', 'validation', 'closure']);
  let prevCustom = 'val';
  (run.customStages || []).forEach((st, idx) => {
    if (!coreKeys.has(st.key)) {
      const cKey = 'cust' + idx;
      p.push({
        key: cKey, stage: st.key, agent: 'AG-SUP-06',
        title: st.note || st.name, purpose: 'Custom workflow stage check', expectedOutput: 'StageOutput v1',
        dependsOn: [prevCustom], requiredCapability: 'plan-routing',
        tool: 'ticket.read', risk: 'low', kind: 'tool', cost: 0.02, ms: 600
      });
      prevCustom = cKey;
    }
  });

  p.push({
    key: 'close', stage: 'closure', agent: 'AG-SUP-06',
    title: 'Assemble evidence-backed closure',
    purpose: 'Update ticket with verified evidence bundle', expectedOutput: 'RunSummary v1',
    dependsOn: [prevCustom], requiredCapability: 'plan-routing',
    tool: 'ticket.write', risk: 'low', kind: 'close', cost: 0.02, ms: 700
  });
  return p;
}

function validatePlan(state, run, plan) {
  const errors = [];
  const byKey = new Map(plan.map(t => [t.key, t]));
  const stagesPresent = new Set(plan.map(t => t.stage));
  for (const mandatory of ['intake', 'policy', 'approval', 'validation']) {
    if (!stagesPresent.has(mandatory)) errors.push(`Mandatory stage "${mandatory}" missing from plan`);
  }
  const color = {};
  const hasCycle = (key) => {
    color[key] = 1;
    const task = byKey.get(key);
    for (const dep of (task && task.dependsOn) || []) {
      if (!byKey.has(dep)) { errors.push(`Task "${key}" depends on unknown task "${dep}"`); continue; }
      if (color[dep] === 1) return true;
      if (!color[dep] && hasCycle(dep)) return true;
    }
    color[key] = 2;
    return false;
  };
  for (const t of plan) {
    if (!color[t.key] && hasCycle(t.key)) {
      errors.push('Execution plan contains a dependency cycle');
      break;
    }
    if (t.agent && t.agent !== 'Human reviewer') {
      const ag = (run.agentSnapshot && run.agentSnapshot[t.agent]) || (state.agents || []).find(a => a.id === t.agent);
      if (!ag) errors.push(`Delegated agent "${t.agent}" is not registered`);
      else if ((ag.status || 'active') !== 'active') errors.push(`Delegated agent "${ag.id}" is ${ag.status}, not active`);
    }
  }
  const estCost = plan.reduce((s, t) => s + (t.cost || 0), 0);
  if (estCost > (run.budget || 2.5)) {
    errors.push(`Estimated plan cost (${money(estCost)}) exceeds budget (${money(run.budget)})`);
  }
  const delegatedAgents = new Set(plan.filter(t => t.agent && t.agent !== 'Human reviewer').map(t => t.agent));
  if (delegatedAgents.size > (run.maxDelegations || 6)) {
    errors.push(`Plan exceeds max delegation limit (${run.maxDelegations || 6})`);
  }
  return { ok: errors.length === 0, errors };
}

function makeCandidates(run) {
  const deep = run.autonomy.diagnosis === 'high' || run.adaptedDiagnosis;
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
      id: a.id, name: a.name, owner: a.owner || 'd.kim@corp', status: a.status || 'active',
      role: a.role, provider: a.provider, model: a.model, promptVersion: a.promptVersion || 'p-1.0',
      tools: [...(a.tools || [])], inputContract: a.inputContract || 'AgentInput v1',
      outputContract: a.outputContract || a.contract, contract: a.contract, ver: a.ver,
      prompt: a.prompt || '', evaluation: a.evaluation || '',
      capabilities: [...(a.capabilities || [])], contextSources: [...(a.contextSources || [])]
    }])),
    timeLimitSec: wf.timeLimitSec || 120,
    maxConcurrency: wf.maxConcurrency || 2,
    maxDelegations: wf.maxDelegations || 6,
    budget: wf.budget,
    createdBy: actor,
    createdAt: Date.now(),
    status: 'ready',
    cursor: 0,
    plan: [],
    originalPlan: [],
    planHistory: [],
    handoffs: [],
    conflicts: [],
    actionValidations: [],
    checkpoints: [],
    events: [],
    candidates: [],
    allowed: [],
    chosen: null,
    approved: null,
    cost: 0,
    retries: {},
    evidence: [],
    failMode: !!opts.failMode,
    incompleteEvidence: !!opts.incompleteEvidence,
    unauthorizedToolTest: !!opts.unauthorizedToolTest,
    adaptedDiagnosis: false,
    outcome: null
  };
  run.plan = buildPlan(state, run);
  run.originalPlan = JSON.parse(JSON.stringify(run.plan));
  const pv = validatePlan(state, run, run.plan);
  if (!pv.ok) {
    run.status = 'escalated';
    run.outcome = 'Plan validation failed: ' + pv.errors.join('; ');
    log(run, { type: 'block', failureKind: 'policy_rejection', stage: 'intake', actor, policyId: 'POL-PLAN-001', title: 'Plan rejected before execution', detail: pv.errors.join(' \u00b7 ') });
    return run;
  }
  log(run, { type: 'plan', stage: 'intake', actor, title: 'Plan generated & validated', detail: `${run.plan.length} tasks \u00b7 max concurrency ${run.maxConcurrency} \u00b7 diagnosis ${run.autonomy.diagnosis} \u00b7 execution ${run.autonomy.execution} \u00b7 started by ${actor}` });
  return run;
}

function finish(state, run) {
  run.status = 'done';
  run.completedAt = Date.now();
  run.durationMs = run.plan.reduce((s, t) => s + (t.durationMs || t.ms || 0), 0);
  run.outcome = run.outcome || 'Device healthy. Spooler restored and verified; ticket updated with evidence.';
  log(run, { type: 'close', stage: 'closure', durationMs: 180, title: 'Run closed', detail: `${money(run.cost)} \u00b7 ${run.events.length} trace entries \u00b7 ${run.handoffs.length} handoffs \u00b7 evidence attached` });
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
  if (agent && (agent.status || 'active') !== 'active') {
    return { ok: false, policyId: 'POL-SCOPE-001', reason: `Agent ${agent.id} status is ${agent.status}` };
  }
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

function prerequisitesMet(run, task) {
  const deps = task.dependsOn || [];
  if (!deps.length) return { ok: true };
  const byKey = new Map(run.plan.map(t => [t.key, t]));
  const unmet = deps.filter(k => {
    const dep = byKey.get(k);
    return !dep || dep.status !== 'done';
  });
  return { ok: unmet.length === 0, unmet };
}

function advance(state, run) {
  if (['done', 'escalated', 'stopped', 'paused'].includes(run.status)) return;
  if (run.status === 'awaiting_approval') return;
  const t = nextTask(run);
  if (!t) { finish(state, run); return; }

  const prereq = prerequisitesMet(run, t);
  if (!prereq.ok) {
    t.status = 'blocked';
    run.status = 'escalated';
    run.outcome = `Dependency barrier blocked ${t.key}: unmet prerequisites (${prereq.unmet.join(', ')})`;
    log(run, { type: 'block', failureKind: 'execution_failure', retryable: false, stage: t.stage, agent: t.agent, title: `Prerequisite not met \u2014 ${t.key}`, detail: run.outcome });
    return;
  }

  run.status = 'running';
  t.status = 'running';

  const prevTask = run.cursor > 0 ? run.plan[run.cursor - 1] : null;
  if (prevTask && prevTask.agent && prevTask.agent !== t.agent && prevTask.agent !== 'Human reviewer') {
    const agObj = run.agentSnapshot && run.agentSnapshot[prevTask.agent];
    recordHandoff(run, prevTask.agent, t.agent, t.stage, agObj ? agObj.outputContract : 'TaskResult v1', prevTask.expectedOutput || prevTask.title, t.purpose || t.title);
  }

  const TOOLS = state.tools;
  const POLICIES = state.policies;
  const wf = state.workflow;

  if (t.kind === 'tool') {
    const chk = checkToolPolicy(state, run, t.agent, t.tool);
    if (!chk.ok) {
      t.status = 'blocked';
      t.retryable = false;
      run.status = 'escalated';
      run.outcome = `Blocked by ${chk.policyId}: ${chk.reason}`;
      log(run, { type: 'block', failureKind: 'policy_rejection', retryable: false, stage: t.stage, agent: t.agent, tool: t.tool, policyId: chk.policyId, title: `Blocked \u2014 ${t.tool}`, detail: `${chk.policyId}: ${chk.reason}` });
      return;
    }

    if (run.incompleteEvidence && t.stage === 'diagnosis' && t.tool === 'health.probe' && !run.adaptedDiagnosis) {
      run.cost += t.cost;
      t.status = 'done';
      t.durationMs = t.ms || 900;
      run.incompleteEvidence = false;
      run.adaptedDiagnosis = true;
      run.evidence.push({ src: TOOLS[t.tool].label, detail: 'Partial probe: spooler handle lock detected without root driver ID.', at: Date.now() });
      log(run, {
        type: 'tool', stage: t.stage, agent: t.agent, tool: t.tool, durationMs: t.durationMs,
        title: t.title + ' (incomplete evidence)',
        detail: 'Probe returned partial evidence; root driver version inconclusive.'
      });
      const specAg = resolveAgentByCapability(run, state, 'deep-diagnostics', 'AG-DIAG-02');
      const adaptedTask = {
        key: 'd_adapt', stage: 'diagnosis', agent: specAg ? specAg.id : 'AG-DIAG-02',
        title: 'Inspect spooler crash dump & driver manifest',
        purpose: 'Resolve incomplete evidence gap via bounded follow-up probe',
        expectedOutput: 'DiagnosisReport v2 (complete)',
        dependsOn: [t.key], requiredCapability: 'deep-diagnostics',
        tool: 'event-log.read', risk: 'low', kind: 'tool', cost: 0.05, ms: 950, adapted: true
      };
      const candidatePlan = [...run.plan.slice(0, run.cursor + 1), adaptedTask, ...run.plan.slice(run.cursor + 1)];
      const nextProp = candidatePlan.find(x => x.kind === 'proposal');
      if (nextProp) nextProp.dependsOn = ['d_adapt'];
      const pv = validatePlan(state, run, candidatePlan);
      if (!pv.ok) {
        run.status = 'escalated';
        run.outcome = 'Adapted plan rejected by execution envelope: ' + pv.errors.join('; ');
        log(run, { type: 'block', failureKind: 'policy_rejection', stage: t.stage, policyId: 'POL-PLAN-001', title: 'Plan adaptation rejected', detail: pv.errors.join(' \u00b7 ') });
        return;
      }
      run.plan = candidatePlan;
      run.planHistory = run.planHistory || [];
      run.planHistory.push({
        at: Date.now(),
        trigger: 'Incomplete diagnostic evidence at ' + t.key,
        addedKeys: ['d_adapt'],
        envelopeCheck: 'passed',
        detail: `Planner inserted bounded investigation task d_adapt (${adaptedTask.agent}); mandatory gates preserved.`
      });
      log(run, {
        type: 'plan', stage: 'diagnosis', agent: 'AG-SUP-06',
        title: 'Plan adapted within execution envelope',
        detail: `Added ${adaptedTask.key} (${adaptedTask.title}) via ${adaptedTask.agent}; original plan preserved (${run.originalPlan.length} tasks).`
      });
      recordCheckpoint(run, t);
      run.cursor++;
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
    recordCheckpoint(run, t);
    run.cursor++;
  } else if (t.kind === 'proposal') {
    run.cost += t.cost;
    run.candidates = makeCandidates(run);
    t.status = 'done';
    log(run, {
      type: 'tool', stage: 'proposal', agent: t.agent, title: '4 remediation candidates ranked',
      detail: run.candidates.map(c => `${c.label} (${c.risk}, ${c.confidence.toFixed(2)})`).join(' \u00b7 ')
    });
    if (run.adaptedDiagnosis || run.autonomy.diagnosis === 'high') {
      const conflict = {
        id: 'CONF-' + ((run.conflicts || []).length + 1),
        at: Date.now(),
        agents: ['AG-DIAG-02', 'AG-PLAN-03'],
        topic: 'Spooler restart (0.86) vs driver rollback 4.2.1 -> 4.1.8 (0.91)',
        criteria: 'Confidence delta < 0.10 with differing risk tiers (medium vs high)',
        strategy: 'Supervisor arbitration: prefer higher-confidence catalog candidate subject to mandatory human gate',
        resolution: 'Selected driver rollback (0.91) as primary candidate while retaining restart as safer alternative',
        status: 'resolved'
      };
      run.conflicts = run.conflicts || [];
      run.conflicts.push(conflict);
      log(run, {
        type: 'policy', stage: 'proposal', agent: 'AG-SUP-06',
        title: `Agent conflict resolved (${conflict.id})`,
        detail: `${conflict.topic} \u2014 ${conflict.resolution}`
      });
    }
    recordCheckpoint(run, t);
    run.cursor++;
  } else if (t.kind === 'policy') {
    run.cost += t.cost;
    run.allowed = [];
    run.candidates.forEach(c => {
      const tool = TOOLS[c.tool];
      if (!tool.allowed) {
        const pid = tool.policy || 'POL-CFG-001';
        log(run, {
          type: 'block', failureKind: 'policy_rejection', stage: 'policy', status: 'blocked', policyId: pid, risk: c.risk,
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
    recordCheckpoint(run, t);
    run.cursor++;
  } else if (t.kind === 'approval') {
    if (!run.chosen) {
      run.status = 'escalated';
      run.outcome = 'No permitted action survived policy. Run escalated to service desk lead.';
      t.status = 'failed';
      t.retryable = false;
      log(run, { type: 'error', failureKind: 'policy_rejection', retryable: false, stage: 'approval', title: 'Escalated \u2014 nothing to approve', detail: 'Every candidate was blocked by runtime policy.' });
      return;
    }
    const riskRank = { low: 1, medium: 2, high: 3, critical: 4 };
    const thrRank = riskRank[wf.approvalThreshold] || 2;
    const chosenRank = riskRank[run.chosen.risk] || 2;
    const needsGate = chosenRank >= thrRank;
    if (!needsGate) {
      t.status = 'done';
      recordCheckpoint(run, t);
      run.cursor++;
      log(run, { type: 'approval', stage: 'approval', title: 'Auto-cleared \u2014 below approval threshold', detail: `risk ${run.chosen.risk} < threshold ${wf.approvalThreshold}` });
      return;
    }
    run.status = 'awaiting_approval';
    t.status = 'awaiting';
    notify(state, run, { level: 'warn', title: `${run.id} awaiting approval`, detail: `Proposed: ${run.chosen.label} (${run.chosen.risk} risk)` });
    return;
  } else if (t.kind === 'exec') {
    t.tool = run.chosen ? run.chosen.tool : 'service.restart';
    const chk = checkToolPolicy(state, run, t.agent, t.tool);
    const validationRec = {
      at: Date.now(),
      tool: t.tool,
      agent: t.agent,
      permissionsOk: chk.ok,
      paramsValid: Boolean(run.chosen && run.chosen.label),
      riskClass: (run.chosen && run.chosen.risk) || 'medium',
      approvalVerified: Boolean(run.approved && run.approved.decision !== 'rejected') || (run.plan.some(x => x.kind === 'approval' && x.status === 'done')),
      result: chk.ok ? 'passed' : 'rejected'
    };
    run.actionValidations = run.actionValidations || [];
    run.actionValidations.push(validationRec);

    if (wf.checks && wf.checks.policy && !chk.ok) {
      t.status = 'blocked';
      t.retryable = false;
      run.status = 'escalated';
      run.outcome = `Pre-execution policy re-check blocked ${t.tool} (${chk.policyId}): ${chk.reason}`;
      log(run, { type: 'block', failureKind: 'policy_rejection', retryable: false, stage: 'execution', agent: t.agent, tool: t.tool, policyId: chk.policyId, title: `Blocked at execution \u2014 ${t.tool}`, detail: `${chk.policyId}: ${chk.reason}` });
      return;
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
    recordCheckpoint(run, t);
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
      t.retryable = true;
      log(run, {
        type: 'error', failureKind: 'execution_failure', retryable: true, stage: 'validation', agent: t.agent, title: `Verification failed (${passedCount}/${rubric.length} checks)`,
        detail: rubric.filter(r => !r.pass).map(r => `${r.name}: ${r.detail}`).join(' \u00b7 ')
      });
      log(run, {
        type: 'retry', stage: 'validation', title: `Bounded repair scheduled \u2014 retry ${run.retries.val} of ${wf.maxRetries}`,
        detail: 'Failure is recoverable. Supervisor re-plans the action step within the retry cap.'
      });
      const n = run.retries.val;
      const rxKey = 'rx' + n;
      const rvKey = 'rv' + n;
      run.plan.splice(run.cursor + 1, 0,
        { key: rxKey, stage: 'execution', agent: 'AG-EXEC-04', title: 'Re-execute approved action', purpose: 'Idempotent recovery attempt', expectedOutput: 'ActionReceipt v1', dependsOn: [t.key], tool: 'auto', risk: 'medium', kind: 'exec', cost: 0.04, ms: 2600, retry: true, adapted: true },
        { key: rvKey, stage: 'validation', agent: 'AG-VERIFY-05', title: 'Re-verify expected device state', purpose: 'Independent post-recovery verification', expectedOutput: 'VerificationReport v2', dependsOn: [rxKey], tool: 'health.probe', risk: 'low', kind: 'verify', cost: 0.03, ms: 1500, adapted: true });
      run.planHistory = run.planHistory || [];
      run.planHistory.push({
        at: Date.now(),
        trigger: `Verification failure retry ${n}/${wf.maxRetries}`,
        addedKeys: [rxKey, rvKey],
        envelopeCheck: 'passed',
        detail: 'Bounded repair inserted idempotent re-execution and re-verification.'
      });
      recordCheckpoint(run, t);
      run.cursor++;
      return;
    }
    if (!allPassed) {
      t.status = 'failed';
      t.retryable = true;
      run.status = 'escalated';
      run.outcome = 'Verification failed twice. Retry cap (POL-RETRY-005) reached \u2014 escalated to device engineering with the full trace.';
      log(run, {
        type: 'error', failureKind: 'execution_failure', retryable: false, stage: 'validation', agent: t.agent, title: 'Escalated \u2014 retry cap reached',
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
    recordCheckpoint(run, t);
    run.cursor++;
  } else if (t.kind === 'close') {
    run.cost += t.cost;
    t.status = 'done';
    recordCheckpoint(run, t);
    run.cursor++;
    finish(state, run);
  } else {
    run.cursor++;
  }

  if (run.cost > wf.budget && run.status !== 'done') {
    run.status = 'escalated';
    run.outcome = 'Run budget ceiling reached (POL-BUDGET-003). Escalated before further spend.';
    log(run, { type: 'error', failureKind: 'policy_rejection', retryable: false, stage: 'closure', title: 'Escalated \u2014 budget ceiling', detail: `POL-BUDGET-003: ${money(run.cost)} exceeded ${money(wf.budget)}.` });
    return;
  }

  const limitMs = (run.timeLimitSec || wf.timeLimitSec || 120) * 1000;
  if (!optsSkipTimeCheck(run) && (Date.now() - run.createdAt) > limitMs && run.status === 'running') {
    run.status = 'escalated';
    run.outcome = `Run time limit (${Math.round(limitMs / 1000)}s) exceeded. Escalated to operator.`;
    log(run, { type: 'error', failureKind: 'execution_failure', retryable: false, stage: 'closure', title: 'Escalated \u2014 time limit exceeded', detail: `Elapsed time exceeded ${Math.round(limitMs / 1000)}s stop condition.` });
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
    t.status = 'done';
    recordCheckpoint(run, t);
    run.cursor++;
    run.status = 'running';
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
      log(run, { type: 'error', failureKind: 'policy_rejection', stage: 'approval', actor: reviewer, title: 'Escalated \u2014 no alternative permitted', detail: 'Reviewer requested a change but no other candidate passed policy.' });
      notify(state, run, { level: 'bad', title: `${run.id} escalated`, detail: run.outcome });
      return;
    }
    const r = note || 'Prefer the reversible lower-blast-radius action.';
    run.chosen = alt;
    run.approved = { by: reviewer, decision: 'changes requested', at: Date.now(), rationale: r };
    t.status = 'done';
    recordCheckpoint(run, t);
    run.cursor++;
    run.status = 'running';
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
    log(run, { type: 'policy', stage: 'closure', actor: who, title: 'Resumed by operator ' + who, detail: `Execution resumed from persisted checkpoint cursor ${run.cursor}.` });
    return { ok: true };
  }
  if (action === 'cancel') {
    if (['done', 'stopped'].includes(run.status)) return { ok: false, error: 'Run is already ' + run.status };
    run.status = 'stopped';
    run.outcome = `Cancelled by operator ${who}.`;
    log(run, { type: 'error', failureKind: 'execution_failure', stage: 'closure', actor: who, title: 'Cancelled by operator ' + who, detail: 'Run terminated before completion.' });
    notify(state, run, { level: 'warn', title: `${run.id} cancelled`, detail: run.outcome });
    return { ok: true };
  }
  if (action === 'retry') {
    if (!['escalated', 'stopped'].includes(run.status)) return { ok: false, error: 'Only escalated or stopped runs can be retried' };
    const blockedTask = run.plan.find(t => t.status === 'blocked');
    if (blockedTask && blockedTask.retryable === false) {
      return { ok: false, error: 'Non-retryable policy rejection cannot be retried until policy or tool scope changes' };
    }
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
    log(run, { type: 'retry', stage: 'closure', actor: who, title: 'Operator retry initiated by ' + who, detail: execDone ? 'Duplicate side-effect confirmed; idempotency guard active.' : 'Resuming from persisted checkpoint.' });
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
  const mk = (diag, exec, fail, days, decision, incomplete) => {
    state.workflow.stages.forEach(s => {
      if (s.key === 'diagnosis') s.mode = diag;
      if (s.key === 'execution') s.mode = exec;
    });
    const r = newRun(state, { failMode: fail, incompleteEvidence: incomplete });
    r._seeded = true;
    drain(state, r, { failMode: fail, decision: decision });
    delete r._seeded;
    backdate(r, days * 86400000);
    return r;
  };
  state.runs.push(mk('bounded', 'guided', false, 1, 'approve', true));
  state.runs.push(mk('bounded', 'guided', false, 2, 'approve', false));
  state.runs.push(mk('guided', 'guided', true, 4, 'approve', false));
  state.runs.push(mk('bounded', 'guided', false, 6, 'approve', false));
  state.workflow.stages.forEach((s, i) => { s.mode = keep[i]; });
}

function summarizeSuite(results) {
  const total = results.length;
  const passed = results.filter(r => r.pass).length;
  const avgCost = total ? results.reduce((s, r) => s + (r.cost || 0), 0) / total : 0;
  const avgDurationMs = total ? Math.round(results.reduce((s, r) => s + (r.durationMs || 0), 0) / total) : 0;
  return {
    total,
    passed,
    passRate: total ? Math.round((passed / total) * 100) : 0,
    avgCost: Number(avgCost.toFixed(4)),
    avgDurationMs
  };
}

function compareAgainstBaseline(baseline, results) {
  if (!baseline || !baseline.summary) return null;
  const cur = summarizeSuite(results);
  const baseById = Object.fromEntries((baseline.byCase || []).map(c => [c.id, c]));
  const regressions = results.filter(r => baseById[r.id] && baseById[r.id].pass && !r.pass).map(r => r.id);
  return {
    baselineVersion: baseline.version,
    passRateDelta: cur.passRate - baseline.summary.passRate,
    avgCostDelta: Number((cur.avgCost - baseline.summary.avgCost).toFixed(4)),
    avgLatencyDeltaMs: cur.avgDurationMs - baseline.summary.avgDurationMs,
    regressions
  };
}

function runTestSuite(state, actor) {
  const results = [];
  (state.testCases || []).forEach(tc => {
    const simState = JSON.parse(JSON.stringify(state));
    const r = newRun(simState, {
      goal: tc.goal,
      failMode: !!tc.failMode,
      incompleteEvidence: !!tc.incompleteEvidence,
      unauthorizedToolTest: !!tc.unauthorizedToolTest,
      actor: actor || 'test-runner'
    });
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
      adaptedCount: (r.planHistory || []).length,
      ranAt: Date.now(),
      version: state.workflow.version + (state.workflow.draft ? ' (draft)' : '')
    };
    results.push({ id: tc.id, name: tc.name, ...tc.lastResult });
  });
  if (results.length && results.every(x => x.pass)) {
    state.workflow.validated = true;
  }
  const comparison = compareAgainstBaseline(state.testBaseline, results);
  return { results, summary: summarizeSuite(results), comparison };
}

function saveTestBaseline(state) {
  const results = (state.testCases || []).filter(tc => tc.lastResult).map(tc => ({ id: tc.id, name: tc.name, ...tc.lastResult }));
  if (!results.length) return null;
  state.testBaseline = {
    version: state.workflow.version + (state.workflow.draft ? ' (draft)' : ''),
    savedAt: Date.now(),
    summary: summarizeSuite(results),
    byCase: results
  };
  return state.testBaseline;
}

module.exports = {
  newRun,
  advance,
  approveRun,
  controlRun,
  runTestSuite,
  saveTestBaseline,
  compareAgainstBaseline,
  validatePlan,
  redact,
  seedRuns
};
