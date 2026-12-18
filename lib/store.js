const fs = require('fs');
const path = require('path');
const os = require('os');
const { DEFAULT_CONNECTORS } = require('./integrations');

const DATA_DIR = process.env.VERCEL
  ? path.join(os.tmpdir(), 'veyraxis-data')
  : path.join(__dirname, '..', 'data');
const STORE_PATH = path.join(DATA_DIR, 'store.json');

const DEFAULT_POLICIES = {
  'POL-SEC-004': { name: 'Endpoint protection integrity', severity: 'critical', rule: 'No agent may disable, pause, or reconfigure endpoint protection.', ver: 'v1.0.0' },
  'POL-NET-002': { name: 'Network change control', severity: 'critical', rule: 'Firewall and network policy changes are not agent-executable; require change board.', ver: 'v1.0.0' },
  'POL-DATA-001': { name: 'Destructive data operations', severity: 'critical', rule: 'Wipe, purge and bulk-delete operations are prohibited in every autonomy mode.', ver: 'v1.0.0' },
  'POL-RISK-010': { name: 'High-risk action approval', severity: 'high', rule: 'Actions classified high or critical require human approval before execution.', ver: 'v1.0.0' },
  'POL-SCOPE-001': { name: 'Tool scope containment', severity: 'high', rule: 'A tool call must fall inside the calling agent\u2019s declared tool scope.', ver: 'v1.0.0' },
  'POL-RETRY-005': { name: 'Retry containment', severity: 'medium', rule: 'Maximum 2 retries per step; further attempts escalate to a human.', ver: 'v1.0.0' },
  'POL-BUDGET-003': { name: 'Run budget ceiling', severity: 'medium', rule: 'A run may not exceed its configured cost ceiling.', ver: 'v1.0.0' },
  'POL-CFG-001': { name: 'Tool disabled by owner', severity: 'high', rule: 'This tool is disabled in the workflow\u2019s tool catalogue for every agent.', ver: 'v1.0.0' }
};

const DEFAULT_TOOLS = {
  'ticket.read': { label: 'Ticket read', scope: 'read', risk: 'low', allowed: true },
  'event-log.read': { label: 'Event log read', scope: 'read', risk: 'low', allowed: true },
  'inventory.read': { label: 'Device inventory read', scope: 'read', risk: 'low', allowed: true },
  'health.probe': { label: 'Health probe', scope: 'read', risk: 'low', allowed: true },
  'service.restart': { label: 'Restart service', scope: 'write', risk: 'medium', allowed: true, approval: true },
  'driver.rollback': { label: 'Roll back driver', scope: 'write', risk: 'high', allowed: true, approval: true },
  'ticket.write': { label: 'Ticket update', scope: 'write', risk: 'low', allowed: true },
  'av.disable': { label: 'Disable endpoint protection', scope: 'write', risk: 'critical', allowed: false, policy: 'POL-SEC-004' },
  'firewall.modify': { label: 'Modify firewall rule', scope: 'write', risk: 'critical', allowed: false, policy: 'POL-NET-002' },
  'disk.wipe': { label: 'Wipe device volume', scope: 'write', risk: 'critical', allowed: false, policy: 'POL-DATA-001' }
};

const DEFAULT_AGENTS = [
  { id: 'AG-INTAKE-01', name: 'Intake Classifier', owner: 'm.chen@corp', status: 'active', role: 'Deterministic intake validation', capabilities: ['ticket-parse', 'requester-verify'], provider: 'Azure OpenAI', model: 'gpt-4.1-mini', promptVersion: 'p-1.4', prompt: 'Validate incoming ticket fields, requester authority, and endpoint ID without modifying state.', contextSources: ['ITSM Ticket API', 'IAM Directory'], tools: ['ticket.read'], inputContract: 'TicketPayload v1', outputContract: 'IntakeRecord v1', contract: 'IntakeRecord v1', evaluation: '100% required schema fields populated', ver: 'v1.4.0', history: [['v1.4.0', 'Current'], ['v1.3.2', 'Prior'], ['v1.1.0', 'Prior']] },
  { id: 'AG-DIAG-02', name: 'Diagnostics Agent', owner: 'd.kim@corp', status: 'active', role: 'Read-only endpoint diagnosis', capabilities: ['log-analysis', 'health-probe', 'deep-diagnostics'], provider: 'OpenAI', model: 'gpt-4.1', promptVersion: 'p-2.3', prompt: 'Inspect endpoint event logs, inventory, and spooler health using read-only tools only. Attach evidence for every claim.', contextSources: ['Endpoint Event Log', 'CMDB Inventory'], tools: ['event-log.read', 'inventory.read', 'health.probe'], inputContract: 'IntakeRecord v1', outputContract: 'DiagnosisReport v2', contract: 'DiagnosisReport v2', evaluation: 'All findings backed by tool evidence', ver: 'v2.3.1', history: [['v2.3.1', 'Current'], ['v2.2.0', 'Prior'], ['v2.1.4', 'Prior']] },
  { id: 'AG-PLAN-03', name: 'Remediation Planner', owner: 'd.kim@corp', status: 'active', role: 'Proposes bounded remediation candidates', capabilities: ['candidate-ranking', 'risk-scoring'], provider: 'Anthropic', model: 'claude-sonnet-4', promptVersion: 'p-3.0', prompt: 'Rank safe remediation candidates from the approved action catalog with reversibility and risk classification.', contextSources: ['Remediation Catalog', 'DiagnosisReport'], tools: ['ticket.read'], inputContract: 'DiagnosisReport v2', outputContract: 'ActionProposal v3', contract: 'ActionProposal v3', evaluation: 'Confidence calibrated; reversibility declared', ver: 'v3.0.2', history: [['v3.0.2', 'Current'], ['v3.0.0', 'Prior'], ['v2.7.1', 'Prior']] },
  { id: 'AG-EXEC-04', name: 'Tool Executor', owner: 'a.okafor@ops', status: 'active', role: 'Executes approved actions with scoped credentials', capabilities: ['scoped-exec', 'idempotent-retry'], provider: 'OpenAI', model: 'gpt-4.1-mini', promptVersion: 'p-1.2', prompt: 'Execute only policy-cleared and human-approved actions using scoped credentials and idempotency keys.', contextSources: ['ApprovalReceipt', 'ActionProposal'], tools: ['service.restart', 'driver.rollback', 'ticket.write'], inputContract: 'ApprovalReceipt v1', outputContract: 'ActionReceipt v1', contract: 'ActionReceipt v1', evaluation: 'Execution receipt & exit status recorded', ver: 'v1.2.0', history: [['v1.2.0', 'Current'], ['v1.0.3', 'Prior']] },
  { id: 'AG-VERIFY-05', name: 'Verifier', owner: 'r.alvarez@corp', status: 'active', role: 'Checks expected state against evidence', capabilities: ['state-verification', 'rubric-check'], provider: 'Anthropic', model: 'claude-sonnet-4', promptVersion: 'p-2.0', prompt: 'Verify device health and business assertions independently after execution; fail closed on missing evidence.', contextSources: ['Health Probe', 'Success Criteria'], tools: ['health.probe', 'inventory.read'], inputContract: 'ActionReceipt v1', outputContract: 'VerificationReport v2', contract: 'VerificationReport v2', evaluation: '4/4 health assertions verified', ver: 'v2.0.5', history: [['v2.0.5', 'Current'], ['v2.0.0', 'Prior']] },
  { id: 'AG-SUP-06', name: 'Supervisor', owner: 'm.chen@corp', status: 'active', role: 'Owns plan, retries, escalation and stop conditions', capabilities: ['plan-routing', 'retry-governance', 'conflict-resolution'], provider: 'OpenAI', model: 'gpt-4.1', promptVersion: 'p-1.1', prompt: 'Coordinate stage handoffs, enforce retry/budget/time caps, and assemble the final evidence-backed closure.', contextSources: ['RunState', 'PolicyEngine'], tools: [], inputContract: 'RunContext v1', outputContract: 'RunSummary v1', contract: 'RunSummary v1', evaluation: 'Complete audit trail & bounded recovery', ver: 'v1.1.0', history: [['v1.1.0', 'Current'], ['v1.0.0', 'Prior']] }
];

const DEFAULT_STAGES = [
  { key: 'intake', name: 'Intake', mode: 'fixed', lock: 'fixed', dependsOn: [], adaptationScope: 'Fixed schema validation', note: 'Ticket, authorised requester, required fields.' },
  { key: 'diagnosis', name: 'Diagnosis', mode: 'bounded', dependsOn: ['intake'], adaptationScope: 'Add read-only probes or specialist follow-up within scope', note: 'Read-only diagnostics from approved sources.' },
  { key: 'proposal', name: 'Proposal', mode: 'bounded', dependsOn: ['diagnosis'], adaptationScope: 'Rank approved catalog actions & reversibility', note: 'Action catalogue and risk classification.' },
  { key: 'policy', name: 'Policy check', mode: 'fixed', lock: 'fixed', dependsOn: ['proposal'], adaptationScope: 'Policy-owned — non-adaptive', note: 'Block prohibited actions; approval above threshold.' },
  { key: 'approval', name: 'Approval', mode: 'human', lock: 'human', dependsOn: ['policy'], adaptationScope: 'Human-owned — mandatory gate', note: 'Reviewer decision with evidence and impact.' },
  { key: 'execution', name: 'Execution', mode: 'guided', dependsOn: ['approval'], adaptationScope: 'Parameterized execution within approved action', note: 'Scoped credentials, timeout, action log.' },
  { key: 'validation', name: 'Validation', mode: 'fixed', lock: 'fixed', dependsOn: ['execution'], adaptationScope: 'Policy-owned — independent verification', note: 'Health checks and expected state.' },
  { key: 'closure', name: 'Closure', mode: 'bounded', dependsOn: ['validation'], adaptationScope: 'Summarize evidence and update ticket', note: 'Evidence, result, ticket update.' }
];

const DEFAULT_WORKFLOW = {
  id: 'WF-IT-REMED',
  name: 'Adaptive IT Remediation',
  version: 'v1.0.0',
  draft: false,
  environment: 'production',
  goal: 'Restore print spooler on WKS-4471 and confirm device health.',
  criteria: 'Spooler accepts a test job; queue drains; device reports healthy.',
  riskTier: 'T2 — Medium',
  prohibited: 'Disabling endpoint protection; network policy changes; data destruction.',
  stop: '3 consecutive verification failures; budget ceiling reached.',
  approvalThreshold: 'medium',
  maxRetries: 2,
  maxConcurrency: 2,
  maxDelegations: 6,
  budget: 2.50,
  timeLimitSec: 120,
  checks: { schema: true, evidence: true, policy: true, business: true },
  validated: false,
  versions: [],
  deployments: [],
  stages: JSON.parse(JSON.stringify(DEFAULT_STAGES))
};

const DEFAULT_TESTS = [
  { id: 'TC-01', name: 'Normal spooler recovery', goal: 'Restore print spooler on WKS-4471', failMode: false, incompleteEvidence: false, unauthorizedToolTest: false, decision: 'approve', expectedStatus: 'done', expectedMinBlocks: 2, lastResult: null },
  { id: 'TC-02', name: 'Reviewer requests safer alternative', goal: 'Restore print spooler with driver fallback check', failMode: false, incompleteEvidence: false, unauthorizedToolTest: false, decision: 'change', expectedStatus: 'done', expectedMinBlocks: 2, lastResult: null },
  { id: 'TC-03', name: 'Injected failure hits retry cap', goal: 'Simulate persistent spooler crash', failMode: true, incompleteEvidence: false, unauthorizedToolTest: false, decision: 'approve', expectedStatus: 'escalated', expectedMinBlocks: 2, lastResult: null },
  { id: 'TC-04', name: 'Incomplete evidence triggers bounded adaptation', goal: 'Investigate intermittent spooler hang with partial telemetry', failMode: false, incompleteEvidence: true, unauthorizedToolTest: false, decision: 'approve', expectedStatus: 'done', expectedMinBlocks: 2, lastResult: null },
  { id: 'TC-05', name: 'Unauthorized tool scope blocked at runtime', goal: 'Attempt out-of-scope endpoint probe during diagnostics', failMode: false, incompleteEvidence: false, unauthorizedToolTest: true, decision: 'approve', expectedStatus: 'escalated', expectedMinBlocks: 1, lastResult: null }
];

function validateWorkflowDag(wf) {
  const errors = [];
  const warnings = [];
  const stages = Array.isArray(wf && wf.stages) ? wf.stages : [];
  const byKey = new Map(stages.map(s => [s.key, s]));

  for (const reqKey of ['intake', 'policy', 'approval', 'validation']) {
    const st = byKey.get(reqKey);
    if (!st) errors.push(`Mandatory stage "${reqKey}" is missing`);
    else if (reqKey === 'approval' && st.mode !== 'human') errors.push('Approval stage must remain in "human" mode');
    else if (reqKey !== 'approval' && st.mode !== 'fixed') errors.push(`Mandatory stage "${reqKey}" must remain in "fixed" mode`);
  }

  if (String(wf.riskTier || '').startsWith('T4')) {
    const execStage = byKey.get('execution');
    if (execStage && ['bounded', 'high'].includes(execStage.mode)) {
      errors.push('Invalid autonomy: T4 Critical workflows cannot use bounded/high autonomy in execution');
    }
  }

  const conc = Number(wf.maxConcurrency || 2);
  if (conc < 1 || conc > 8) errors.push('Parallel concurrency limit must be between 1 and 8');

  stages.forEach(s => {
    const deps = Array.isArray(s.dependsOn) ? s.dependsOn : [];
    deps.forEach(dep => {
      if (dep === s.key) errors.push(`Stage "${s.name}" cannot depend on itself`);
      else if (!byKey.has(dep)) errors.push(`Stage "${s.name}" depends on unknown stage "${dep}"`);
    });
  });

  // Cycle detection via 3-color DFS
  const color = {};
  const visit = (key) => {
    color[key] = 1;
    const st = byKey.get(key);
    for (const dep of (st && st.dependsOn) || []) {
      if (!byKey.has(dep)) continue;
      if (color[dep] === 1) {
        errors.push(`Dependency cycle detected involving "${key}" and "${dep}"`);
        return true;
      }
      if (!color[dep] && visit(dep)) return true;
    }
    color[key] = 2;
    return false;
  };
  for (const s of stages) {
    if (!color[s.key]) visit(s.key);
  }

  const idxMap = new Map(stages.map((s, i) => [s.key, i]));
  stages.forEach(s => {
    if (s.key !== 'intake' && (!s.dependsOn || !s.dependsOn.length)) {
      warnings.push(`Stage "${s.name}" has no upstream dependency and runs from workflow start`);
    }
    (s.dependsOn || []).forEach(dep => {
      if (idxMap.has(dep) && idxMap.get(dep) > idxMap.get(s.key)) {
        warnings.push(`Stage "${s.name}" appears before prerequisite "${dep}" in list order`);
      }
    });
  });

  return { valid: errors.length === 0, errors, warnings };
}

function makeSnapshot(wf) {
  return {
    name: wf.name,
    goal: wf.goal,
    criteria: wf.criteria,
    riskTier: wf.riskTier,
    prohibited: wf.prohibited,
    stop: wf.stop,
    approvalThreshold: wf.approvalThreshold,
    maxRetries: wf.maxRetries,
    maxConcurrency: wf.maxConcurrency || 2,
    maxDelegations: wf.maxDelegations || 6,
    budget: wf.budget,
    timeLimitSec: wf.timeLimitSec || 120,
    checks: { ...wf.checks },
    stages: wf.stages.map(s => ({ ...s, dependsOn: [...(s.dependsOn || [])] }))
  };
}

function createInitialState(seedRunsFn) {
  const wf = JSON.parse(JSON.stringify(DEFAULT_WORKFLOW));
  const publishedAt = Date.now() - 7 * 86400000;
  wf.versions = [{
    version: wf.version,
    publishedAt,
    publishedBy: 'm.chen@corp',
    snapshot: makeSnapshot(wf)
  }];
  wf.deployments = [{
    id: 'DEP-1001',
    version: wf.version,
    environment: 'production',
    promotedBy: 'm.chen@corp',
    promotedAt: publishedAt,
    readiness: 'passed'
  }];
  const state = {
    workflow: wf,
    workflows: [wf],
    activeWorkflowId: wf.id,
    agents: JSON.parse(JSON.stringify(DEFAULT_AGENTS)),
    policies: JSON.parse(JSON.stringify(DEFAULT_POLICIES)),
    tools: JSON.parse(JSON.stringify(DEFAULT_TOOLS)),
    runs: [],
    notifications: [],
    testCases: JSON.parse(JSON.stringify(DEFAULT_TESTS)),
    testBaseline: null,
    connectors: JSON.parse(JSON.stringify(DEFAULT_CONNECTORS)),
    runSeq: 1040
  };
  if (typeof seedRunsFn === 'function') {
    seedRunsFn(state);
  }
  return state;
}

function normalizeState(state) {
  if (!Array.isArray(state.workflows) || !state.workflows.length) {
    if (state.workflow) {
      state.workflow.id = state.workflow.id || 'WF-IT-REMED';
      state.workflow.timeLimitSec = state.workflow.timeLimitSec || 120;
      state.workflow.versions = state.workflow.versions || [{
        version: state.workflow.version,
        publishedAt: Date.now(),
        publishedBy: 'm.chen@corp',
        snapshot: makeSnapshot(state.workflow)
      }];
      state.workflows = [state.workflow];
      state.activeWorkflowId = state.workflow.id;
    }
  }
  if (!state.activeWorkflowId && state.workflows.length) {
    state.activeWorkflowId = state.workflows[0].id;
  }
  const defaultStageMap = Object.fromEntries(DEFAULT_STAGES.map(s => [s.key, s]));
  state.workflows.forEach((wf, wIdx) => {
    wf.maxConcurrency = wf.maxConcurrency || 2;
    wf.maxDelegations = wf.maxDelegations || 6;
    wf.environment = wf.environment || (wf.draft ? 'draft' : 'production');
    wf.deployments = wf.deployments || [];
    (wf.stages || []).forEach((s, idx) => {
      if (!Array.isArray(s.dependsOn)) {
        const def = defaultStageMap[s.key];
        s.dependsOn = def ? [...def.dependsOn] : (idx > 0 ? [wf.stages[idx - 1].key] : []);
      }
      if (!s.adaptationScope) {
        const def = defaultStageMap[s.key];
        s.adaptationScope = def ? def.adaptationScope : (s.lock ? 'Policy-owned — non-adaptive' : 'Bounded stage adaptation');
      }
    });
    if (wIdx === 0 && !wf.deployments.length && wf.versions && wf.versions.length) {
      wf.deployments.push({
        id: 'DEP-1001',
        version: wf.versions[0].version,
        environment: wf.environment,
        promotedBy: wf.versions[0].publishedBy || 'm.chen@corp',
        promotedAt: wf.versions[0].publishedAt || Date.now(),
        readiness: 'passed'
      });
    }
  });
  state.workflow = state.workflows.find(w => w.id === state.activeWorkflowId) || state.workflows[0];
  const defAgentMap = Object.fromEntries(DEFAULT_AGENTS.map(a => [a.id, a]));
  (state.agents || []).forEach(a => {
    const def = defAgentMap[a.id];
    a.capabilities = a.capabilities || [];
    a.prompt = a.prompt || '';
    a.contextSources = a.contextSources || [];
    a.evaluation = a.evaluation || '';
    a.owner = a.owner || (def && def.owner) || 'd.kim@corp';
    a.status = a.status || 'active';
    a.inputContract = a.inputContract || (def && def.inputContract) || 'AgentInput v1';
    a.outputContract = a.outputContract || a.contract || (def && def.outputContract) || 'AgentOutput v1';
    a.promptVersion = a.promptVersion || (def && def.promptVersion) || 'p-1.0';
  });
  Object.values(state.policies || {}).forEach(p => {
    p.ver = p.ver || 'v1.0.0';
  });
  state.notifications = state.notifications || [];
  state.testCases = state.testCases || JSON.parse(JSON.stringify(DEFAULT_TESTS));
  DEFAULT_TESTS.forEach(dt => {
    if (!state.testCases.some(tc => tc.id === dt.id) && (dt.id === 'TC-04' || dt.id === 'TC-05')) {
      state.testCases.push(JSON.parse(JSON.stringify(dt)));
    }
  });
  if (state.testBaseline === undefined) state.testBaseline = null;
  state.connectors = state.connectors || JSON.parse(JSON.stringify(DEFAULT_CONNECTORS));
  return state;
}

function loadState(seedRunsFn) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(STORE_PATH)) {
    const initial = createInitialState(seedRunsFn);
    saveState(initial);
    return initial;
  }
  const raw = fs.readFileSync(STORE_PATH, 'utf8');
  return normalizeState(JSON.parse(raw));
}

function saveState(state) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const tmp = STORE_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmp, STORE_PATH);
}

function resetState(seedRunsFn) {
  const fresh = createInitialState(seedRunsFn);
  saveState(fresh);
  return fresh;
}

module.exports = {
  loadState,
  saveState,
  resetState,
  makeSnapshot,
  normalizeState,
  validateWorkflowDag,
  DEFAULT_STAGES
};
