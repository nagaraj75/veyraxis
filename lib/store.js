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
  { id: 'AG-INTAKE-01', name: 'Intake Classifier', role: 'Deterministic intake validation', capabilities: ['ticket-parse', 'requester-verify'], provider: 'Azure OpenAI', model: 'gpt-4.1-mini', prompt: 'Validate incoming ticket fields, requester authority, and endpoint ID without modifying state.', contextSources: ['ITSM Ticket API', 'IAM Directory'], tools: ['ticket.read'], contract: 'IntakeRecord v1', evaluation: '100% required schema fields populated', ver: 'v1.4.0', history: [['v1.4.0', 'Current'], ['v1.3.2', 'Prior'], ['v1.1.0', 'Prior']] },
  { id: 'AG-DIAG-02', name: 'Diagnostics Agent', role: 'Read-only endpoint diagnosis', capabilities: ['log-analysis', 'health-probe'], provider: 'OpenAI', model: 'gpt-4.1', prompt: 'Inspect endpoint event logs, inventory, and spooler health using read-only tools only. Attach evidence for every claim.', contextSources: ['Endpoint Event Log', 'CMDB Inventory'], tools: ['event-log.read', 'inventory.read', 'health.probe'], contract: 'DiagnosisReport v2', evaluation: 'All findings backed by tool evidence', ver: 'v2.3.1', history: [['v2.3.1', 'Current'], ['v2.2.0', 'Prior'], ['v2.1.4', 'Prior']] },
  { id: 'AG-PLAN-03', name: 'Remediation Planner', role: 'Proposes bounded remediation candidates', capabilities: ['candidate-ranking', 'risk-scoring'], provider: 'Anthropic', model: 'claude-sonnet-4', prompt: 'Rank safe remediation candidates from the approved action catalog with reversibility and risk classification.', contextSources: ['Remediation Catalog', 'DiagnosisReport'], tools: ['ticket.read'], contract: 'ActionProposal v3', evaluation: 'Confidence calibrated; reversibility declared', ver: 'v3.0.2', history: [['v3.0.2', 'Current'], ['v3.0.0', 'Prior'], ['v2.7.1', 'Prior']] },
  { id: 'AG-EXEC-04', name: 'Tool Executor', role: 'Executes approved actions with scoped credentials', capabilities: ['scoped-exec', 'idempotent-retry'], provider: 'OpenAI', model: 'gpt-4.1-mini', prompt: 'Execute only policy-cleared and human-approved actions using scoped credentials and idempotency keys.', contextSources: ['ApprovalReceipt', 'ActionProposal'], tools: ['service.restart', 'driver.rollback', 'ticket.write'], contract: 'ActionReceipt v1', evaluation: 'Execution receipt & exit status recorded', ver: 'v1.2.0', history: [['v1.2.0', 'Current'], ['v1.0.3', 'Prior']] },
  { id: 'AG-VERIFY-05', name: 'Verifier', role: 'Checks expected state against evidence', capabilities: ['state-verification', 'rubric-check'], provider: 'Anthropic', model: 'claude-sonnet-4', prompt: 'Verify device health and business assertions independently after execution; fail closed on missing evidence.', contextSources: ['Health Probe', 'Success Criteria'], tools: ['health.probe', 'inventory.read'], contract: 'VerificationReport v2', evaluation: '4/4 health assertions verified', ver: 'v2.0.5', history: [['v2.0.5', 'Current'], ['v2.0.0', 'Prior']] },
  { id: 'AG-SUP-06', name: 'Supervisor', role: 'Owns plan, retries, escalation and stop conditions', capabilities: ['plan-routing', 'retry-governance'], provider: 'OpenAI', model: 'gpt-4.1', prompt: 'Coordinate stage handoffs, enforce retry/budget/time caps, and assemble the final evidence-backed closure.', contextSources: ['RunState', 'PolicyEngine'], tools: [], contract: 'RunSummary v1', evaluation: 'Complete audit trail & bounded recovery', ver: 'v1.1.0', history: [['v1.1.0', 'Current'], ['v1.0.0', 'Prior']] }
];

const DEFAULT_WORKFLOW = {
  id: 'WF-IT-REMED',
  name: 'Adaptive IT Remediation',
  version: 'v1.0.0',
  draft: false,
  goal: 'Restore print spooler on WKS-4471 and confirm device health.',
  criteria: 'Spooler accepts a test job; queue drains; device reports healthy.',
  riskTier: 'T2 — Medium',
  prohibited: 'Disabling endpoint protection; network policy changes; data destruction.',
  stop: '3 consecutive verification failures; budget ceiling reached.',
  approvalThreshold: 'medium',
  maxRetries: 2,
  budget: 2.50,
  timeLimitSec: 120,
  checks: { schema: true, evidence: true, policy: true, business: true },
  validated: false,
  versions: [],
  stages: [
    { key: 'intake', name: 'Intake', mode: 'fixed', lock: 'fixed', note: 'Ticket, authorised requester, required fields.' },
    { key: 'diagnosis', name: 'Diagnosis', mode: 'bounded', note: 'Read-only diagnostics from approved sources.' },
    { key: 'proposal', name: 'Proposal', mode: 'bounded', note: 'Action catalogue and risk classification.' },
    { key: 'policy', name: 'Policy check', mode: 'fixed', lock: 'fixed', note: 'Block prohibited actions; approval above threshold.' },
    { key: 'approval', name: 'Approval', mode: 'human', lock: 'human', note: 'Reviewer decision with evidence and impact.' },
    { key: 'execution', name: 'Execution', mode: 'guided', note: 'Scoped credentials, timeout, action log.' },
    { key: 'validation', name: 'Validation', mode: 'fixed', lock: 'fixed', note: 'Health checks and expected state.' },
    { key: 'closure', name: 'Closure', mode: 'bounded', note: 'Evidence, result, ticket update.' }
  ]
};

const DEFAULT_TESTS = [
  { id: 'TC-01', name: 'Normal spooler recovery', goal: 'Restore print spooler on WKS-4471', failMode: false, decision: 'approve', expectedStatus: 'done', expectedMinBlocks: 2, lastResult: null },
  { id: 'TC-02', name: 'Reviewer requests safer alternative', goal: 'Restore print spooler with driver fallback check', failMode: false, decision: 'change', expectedStatus: 'done', expectedMinBlocks: 2, lastResult: null },
  { id: 'TC-03', name: 'Injected failure hits retry cap', goal: 'Simulate persistent spooler crash', failMode: true, decision: 'approve', expectedStatus: 'escalated', expectedMinBlocks: 2, lastResult: null }
];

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
    budget: wf.budget,
    timeLimitSec: wf.timeLimitSec || 120,
    checks: { ...wf.checks },
    stages: wf.stages.map(s => ({ ...s }))
  };
}

function createInitialState(seedRunsFn) {
  const wf = JSON.parse(JSON.stringify(DEFAULT_WORKFLOW));
  wf.versions = [{
    version: wf.version,
    publishedAt: Date.now() - 7 * 86400000,
    publishedBy: 'm.chen@corp',
    snapshot: makeSnapshot(wf)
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
  state.workflow = state.workflows.find(w => w.id === state.activeWorkflowId) || state.workflows[0];
  (state.agents || []).forEach(a => {
    a.capabilities = a.capabilities || [];
    a.prompt = a.prompt || '';
    a.contextSources = a.contextSources || [];
    a.evaluation = a.evaluation || '';
  });
  Object.values(state.policies || {}).forEach(p => {
    p.ver = p.ver || 'v1.0.0';
  });
  state.notifications = state.notifications || [];
  state.testCases = state.testCases || JSON.parse(JSON.stringify(DEFAULT_TESTS));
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
  normalizeState
};
