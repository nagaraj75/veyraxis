const store = require('./store');
const engine = require('./engine');
const auth = require('./auth');
const integrations = require('./integrations');

let state = store.loadState(engine.seedRuns);

function json(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-cache'
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  if (req.body && typeof req.body === 'object') {
    return Promise.resolve(req.body);
  }
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 1e6) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); }
      catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function findRun(id) {
  return state.runs.find(r => r.id === id);
}

function requirePerm(user, res, perm) {
  if (!auth.hasPermission(user, perm)) {
    json(res, 403, { error: `Forbidden: role "${user.roleLabel}" lacks "${perm}" permission` });
    return false;
  }
  return true;
}

async function handleApi(req, res, urlPath) {
  const user = auth.getUser(req.headers['x-user-id']);
  try {
    if (req.method === 'GET' && urlPath === '/api/state') {
      return json(res, 200, { ...state, users: auth.USERS.map(u => auth.getUser(u.id)), currentUser: user });
    }

    if (req.method === 'POST' && urlPath === '/api/runs') {
      if (!requirePerm(user, res, 'run:execute')) return;
      const body = await readBody(req);
      const run = engine.newRun(state, { goal: body.goal, failMode: !!body.failMode, actor: user.id });
      state.runs.push(run);
      store.saveState(state);
      return json(res, 201, { run, state });
    }

    const stepMatch = urlPath.match(/^\/api\/runs\/([^/]+)\/step$/);
    if (req.method === 'POST' && stepMatch) {
      if (!requirePerm(user, res, 'run:execute')) return;
      const run = findRun(stepMatch[1]);
      if (!run) return json(res, 404, { error: 'Run not found' });
      engine.advance(state, run);
      store.saveState(state);
      return json(res, 200, { run, state });
    }

    const approveMatch = urlPath.match(/^\/api\/runs\/([^/]+)\/approve$/);
    if (req.method === 'POST' && approveMatch) {
      if (!requirePerm(user, res, 'run:approve')) return;
      const run = findRun(approveMatch[1]);
      if (!run) return json(res, 404, { error: 'Run not found' });
      const body = await readBody(req);
      engine.approveRun(state, run, body.decision, user.id, body.rationale, body.selectedTool);
      store.saveState(state);
      return json(res, 200, { run, state });
    }

    const controlMatch = urlPath.match(/^\/api\/runs\/([^/]+)\/control$/);
    if (req.method === 'POST' && controlMatch) {
      if (!requirePerm(user, res, 'run:execute')) return;
      const run = findRun(controlMatch[1]);
      if (!run) return json(res, 404, { error: 'Run not found' });
      const body = await readBody(req);
      const resCtrl = engine.controlRun(state, run, body.action, user.id, body);
      if (!resCtrl.ok) {
        return json(res, resCtrl.needsConfirm ? 409 : 400, resCtrl);
      }
      store.saveState(state);
      return json(res, 200, { run, state });
    }

    if (req.method === 'POST' && urlPath === '/api/notifications/read') {
      (state.notifications || []).forEach(n => { n.read = true; });
      store.saveState(state);
      return json(res, 200, { state });
    }

    if (req.method === 'POST' && urlPath === '/api/tests/run') {
      if (!auth.hasPermission(user, 'workflow:edit') && !auth.hasPermission(user, 'run:execute')) {
        return json(res, 403, { error: `Forbidden: role "${user.roleLabel}" cannot run test suite` });
      }
      const results = engine.runTestSuite(state, user.id);
      store.saveState(state);
      return json(res, 200, { results, state });
    }

    if (req.method === 'POST' && urlPath === '/api/tests') {
      if (!requirePerm(user, res, 'workflow:edit')) return;
      const body = await readBody(req);
      const name = String(body.name || '').trim();
      const goal = String(body.goal || '').trim();
      if (!name || !goal) return json(res, 400, { error: 'Test name and goal are required' });
      const tc = {
        id: 'TC-' + String((state.testCases || []).length + 1).padStart(2, '0'),
        name,
        goal,
        failMode: !!body.failMode,
        decision: body.decision || 'approve',
        expectedStatus: body.expectedStatus || 'done',
        expectedMinBlocks: Number(body.expectedMinBlocks || 0),
        lastResult: null
      };
      state.testCases = state.testCases || [];
      state.testCases.push(tc);
      store.saveState(state);
      return json(res, 201, { testCase: tc, state });
    }

    const auditMatch = urlPath.match(/^\/api\/runs\/([^/]+)\/audit$/);
    if (req.method === 'GET' && auditMatch) {
      const run = findRun(auditMatch[1]);
      if (!run) return json(res, 404, { error: 'Run not found' });
      return json(res, 200, engine.redact({
        exportedAt: new Date().toISOString(),
        exportedBy: user.id,
        runId: run.id,
        correlationId: run.correlationId || run.id,
        workflowId: run.workflowId,
        workflowVersion: run.version,
        status: run.status,
        createdBy: run.createdBy,
        cost: run.cost,
        durationMs: run.durationMs || 0,
        agentSnapshot: run.agentSnapshot || {},
        approved: run.approved,
        verification: run.verification || null,
        evidence: run.evidence,
        events: run.events
      }));
    }

    if (req.method === 'POST' && urlPath === '/api/workflows') {
      if (!requirePerm(user, res, 'workflow:edit')) return;
      const body = await readBody(req);
      const name = String(body.name || '').trim();
      if (!name) return json(res, 400, { error: 'Workflow name is required' });
      const id = 'WF-' + Date.now().toString(36).toUpperCase();
      const base = state.workflow;
      const wf = {
        id,
        name,
        version: 'v0.1.0',
        draft: true,
        goal: String(body.goal || 'Define business objective and permitted context.').trim(),
        criteria: String(body.criteria || 'Measurable completion checks pass with evidence.').trim(),
        riskTier: body.riskTier || 'T2 — Medium',
        prohibited: base.prohibited,
        stop: 'Max retries reached; budget or time ceiling reached.',
        approvalThreshold: 'medium',
        maxRetries: 2,
        budget: 2.50,
        timeLimitSec: 120,
        checks: { schema: true, evidence: true, policy: true, business: true },
        validated: false,
        versions: [],
        stages: [
          { key: 'intake', name: 'Intake', mode: 'fixed', lock: 'fixed', note: 'Authorised requester and required fields.' },
          { key: 'diagnosis', name: 'Diagnosis', mode: 'bounded', note: 'Read-only diagnostics from approved sources.' },
          { key: 'proposal', name: 'Proposal', mode: 'bounded', note: 'Action catalogue and risk classification.' },
          { key: 'policy', name: 'Policy check', mode: 'fixed', lock: 'fixed', note: 'Block prohibited actions; approval above threshold.' },
          { key: 'approval', name: 'Approval', mode: 'human', lock: 'human', note: 'Reviewer decision with evidence and impact.' },
          { key: 'execution', name: 'Execution', mode: 'guided', note: 'Scoped credentials, timeout, action log.' },
          { key: 'validation', name: 'Validation', mode: 'fixed', lock: 'fixed', note: 'Health checks and expected state.' },
          { key: 'closure', name: 'Closure', mode: 'bounded', note: 'Evidence, result, ticket update.' }
        ]
      };
      state.workflows.push(wf);
      state.activeWorkflowId = id;
      store.normalizeState(state);
      store.saveState(state);
      return json(res, 201, { workflow: state.workflow, state });
    }

    const selectWfMatch = urlPath.match(/^\/api\/workflows\/([^/]+)\/select$/);
    if (req.method === 'POST' && selectWfMatch) {
      const target = state.workflows.find(w => w.id === selectWfMatch[1]);
      if (!target) return json(res, 404, { error: 'Workflow not found' });
      state.activeWorkflowId = target.id;
      store.normalizeState(state);
      store.saveState(state);
      return json(res, 200, { workflow: state.workflow, state });
    }

    if (req.method === 'PUT' && urlPath === '/api/workflow') {
      if (!requirePerm(user, res, 'workflow:edit')) return;
      const body = await readBody(req);
      const wf = state.workflow;
      if (body.stage && body.mode) {
        const s = wf.stages.find(x => x.key === body.stage);
        if (!s || s.lock) return json(res, 400, { error: 'Stage locked or not found' });
        s.mode = body.mode;
        wf.draft = true;
      }
      if (body.addStage && body.addStage.name) {
        const key = 'stage_' + Date.now().toString(36);
        wf.stages.splice(Math.max(wf.stages.length - 1, 0), 0, {
          key,
          name: String(body.addStage.name).trim(),
          mode: body.addStage.mode || 'bounded',
          note: String(body.addStage.note || 'Custom adaptive stage').trim()
        });
        wf.draft = true;
      }
      if (body.removeStage) {
        const idx = wf.stages.findIndex(x => x.key === body.removeStage);
        if (idx === -1 || wf.stages[idx].lock) return json(res, 400, { error: 'Cannot remove locked or missing stage' });
        wf.stages.splice(idx, 1);
        wf.draft = true;
      }
      if (body.moveStage && body.moveStage.key) {
        const idx = wf.stages.findIndex(x => x.key === body.moveStage.key);
        const dir = Number(body.moveStage.dir);
        const nextIdx = idx + dir;
        if (idx >= 0 && !wf.stages[idx].lock && nextIdx >= 0 && nextIdx < wf.stages.length && !wf.stages[nextIdx].lock) {
          const [item] = wf.stages.splice(idx, 1);
          wf.stages.splice(nextIdx, 0, item);
          wf.draft = true;
        }
      }
      ['name', 'goal', 'criteria', 'riskTier', 'prohibited', 'stop'].forEach(f => {
        if (typeof body[f] === 'string' && body[f].trim()) {
          wf[f] = body[f].trim();
          wf.draft = true;
        }
      });
      if (body.maxRetries !== undefined) {
        wf.maxRetries = Math.max(0, Math.min(5, Number(body.maxRetries) || 0));
        wf.draft = true;
      }
      if (body.budget !== undefined) {
        wf.budget = Math.max(0.1, Number(body.budget) || 0.5);
        wf.draft = true;
      }
      if (body.timeLimitSec !== undefined) {
        wf.timeLimitSec = Math.max(10, Number(body.timeLimitSec) || 60);
        wf.draft = true;
      }
      if (body.approvalThreshold) {
        wf.approvalThreshold = body.approvalThreshold;
        wf.draft = true;
      }
      if (body.toggleCheck) {
        const k = body.toggleCheck;
        if (Object.prototype.hasOwnProperty.call(wf.checks, k)) {
          wf.checks[k] = !wf.checks[k];
          wf.draft = true;
        }
      }
      store.saveState(state);
      return json(res, 200, { workflow: wf, state });
    }

    if (req.method === 'POST' && urlPath === '/api/workflow/publish') {
      if (!requirePerm(user, res, 'workflow:publish')) return;
      const wf = state.workflow;
      const c = wf.checks;
      if (!(wf.validated && c.schema && c.evidence && c.policy && c.business)) {
        return json(res, 400, { error: 'Publish checklist incomplete' });
      }
      wf.draft = false;
      const parts = wf.version.split('.');
      wf.version = parts[0] + '.' + parts[1] + '.' + (Number(parts[2]) + 1);
      wf.versions = wf.versions || [];
      wf.versions.unshift({
        version: wf.version,
        publishedAt: Date.now(),
        publishedBy: user.id,
        snapshot: store.makeSnapshot(wf)
      });
      store.saveState(state);
      return json(res, 200, { workflow: wf, state });
    }

    if (req.method === 'POST' && urlPath === '/api/workflow/rollback') {
      if (!requirePerm(user, res, 'workflow:publish')) return;
      const body = await readBody(req);
      const wf = state.workflow;
      const entry = (wf.versions || []).find(v => v.version === body.version);
      if (!entry || !entry.snapshot) return json(res, 404, { error: 'Version snapshot not found' });
      Object.assign(wf, JSON.parse(JSON.stringify(entry.snapshot)));
      wf.version = entry.version;
      wf.draft = false;
      store.saveState(state);
      return json(res, 200, { workflow: wf, state });
    }

    if (req.method === 'POST' && urlPath === '/api/policies') {
      if (!requirePerm(user, res, 'policy:manage')) return;
      const body = await readBody(req);
      const id = String(body.id || '').trim().toUpperCase();
      const name = String(body.name || '').trim();
      const rule = String(body.rule || '').trim();
      if (!id || !name || !rule) return json(res, 400, { error: 'Policy id, name, and rule are required' });
      if (state.policies[id]) return json(res, 400, { error: 'Policy ID already exists' });
      state.policies[id] = { name, severity: body.severity || 'high', rule, ver: 'v1.0.0' };
      store.saveState(state);
      return json(res, 201, { policy: state.policies[id], state });
    }

    const policyMatch = urlPath.match(/^\/api\/policies\/([^/]+)$/);
    if (req.method === 'PUT' && policyMatch) {
      if (!requirePerm(user, res, 'policy:manage')) return;
      const p = state.policies[policyMatch[1]];
      if (!p) return json(res, 404, { error: 'Policy not found' });
      const body = await readBody(req);
      if (typeof body.name === 'string' && body.name.trim()) p.name = body.name.trim();
      if (typeof body.rule === 'string' && body.rule.trim()) p.rule = body.rule.trim();
      if (body.severity) p.severity = body.severity;
      const parts = (p.ver || 'v1.0.0').replace(/^v/, '').split('.').map(Number);
      p.ver = 'v' + parts[0] + '.' + parts[1] + '.' + ((parts[2] || 0) + 1);
      store.saveState(state);
      return json(res, 200, { policy: p, state });
    }

    const toolMatch = urlPath.match(/^\/api\/tools\/([^/]+)$/);
    if (req.method === 'PUT' && toolMatch) {
      if (!requirePerm(user, res, 'policy:manage')) return;
      const t = state.tools[toolMatch[1]];
      if (!t) return json(res, 404, { error: 'Tool not found' });
      if (t.policy) return json(res, 403, { error: 'Tool is locked by policy ' + t.policy });
      t.allowed = !t.allowed;
      store.saveState(state);
      return json(res, 200, { tool: t, state });
    }

    if (req.method === 'POST' && urlPath === '/api/agents') {
      if (!requirePerm(user, res, 'agent:manage')) return;
      const body = await readBody(req);
      const name = String(body.name || '').trim();
      const role = String(body.role || '').trim();
      if (!name || !role) return json(res, 400, { error: 'Agent name and role are required' });
      const id = 'AG-CUST-' + String(state.agents.length + 1).padStart(2, '0');
      const agent = {
        id,
        name,
        role,
        capabilities: Array.isArray(body.capabilities) ? body.capabilities : String(body.capabilities || '').split(',').map(s => s.trim()).filter(Boolean),
        provider: String(body.provider || 'OpenAI').trim(),
        model: String(body.model || 'gpt-4.1-mini').trim(),
        prompt: String(body.prompt || '').trim(),
        contextSources: Array.isArray(body.contextSources) ? body.contextSources : String(body.contextSources || '').split(',').map(s => s.trim()).filter(Boolean),
        tools: Array.isArray(body.tools) ? body.tools : String(body.tools || '').split(',').map(s => s.trim()).filter(Boolean),
        contract: String(body.contract || 'CustomRecord v1').trim(),
        evaluation: String(body.evaluation || 'Output schema & evidence verified').trim(),
        ver: 'v1.0.0',
        history: [['v1.0.0', 'Current']]
      };
      state.agents.push(agent);
      store.saveState(state);
      return json(res, 201, { agent, state });
    }

    const agentEditMatch = urlPath.match(/^\/api\/agents\/([^/]+)$/);
    if (req.method === 'PUT' && agentEditMatch) {
      if (!requirePerm(user, res, 'agent:manage')) return;
      const a = state.agents.find(x => x.id === agentEditMatch[1]);
      if (!a) return json(res, 404, { error: 'Agent not found' });
      const body = await readBody(req);
      ['name', 'role', 'provider', 'model', 'prompt', 'contract', 'evaluation'].forEach(k => {
        if (typeof body[k] === 'string') a[k] = body[k].trim();
      });
      ['capabilities', 'contextSources', 'tools'].forEach(k => {
        if (body[k] !== undefined) {
          a[k] = Array.isArray(body[k]) ? body[k] : String(body[k]).split(',').map(s => s.trim()).filter(Boolean);
        }
      });
      const parts = a.ver.replace(/^v/, '').split('.').map(Number);
      const nextVer = 'v' + parts[0] + '.' + parts[1] + '.' + ((parts[2] || 0) + 1);
      a.ver = nextVer;
      a.history = [[nextVer, 'Current'], ...a.history.map(([v]) => [v, 'Prior'])];
      store.saveState(state);
      return json(res, 200, { agent: a, state });
    }

    const rollbackMatch = urlPath.match(/^\/api\/agents\/([^/]+)\/rollback$/);
    if (req.method === 'POST' && rollbackMatch) {
      if (!requirePerm(user, res, 'agent:manage')) return;
      const a = state.agents.find(x => x.id === rollbackMatch[1]);
      if (!a) return json(res, 404, { error: 'Agent not found' });
      const body = await readBody(req);
      if (!body.ver) return json(res, 400, { error: 'Version required' });
      a.ver = body.ver;
      a.history = a.history.map(([v]) => [v, v === body.ver ? 'Current' : 'Prior']);
      store.saveState(state);
      return json(res, 200, { agent: a, state });
    }

    const connHealthMatch = urlPath.match(/^\/api\/connectors\/([^/]+)\/health$/);
    if (req.method === 'POST' && connHealthMatch) {
      const c = (state.connectors || []).find(x => x.id === connHealthMatch[1]);
      if (!c) return json(res, 404, { error: 'Connector not found' });
      const result = integrations.checkHealth(c);
      store.saveState(state);
      return json(res, 200, { result, connector: c, state });
    }

    const connEditMatch = urlPath.match(/^\/api\/connectors\/([^/]+)$/);
    if (req.method === 'PUT' && connEditMatch) {
      if (!requirePerm(user, res, 'policy:manage')) return;
      const c = (state.connectors || []).find(x => x.id === connEditMatch[1]);
      if (!c) return json(res, 404, { error: 'Connector not found' });
      const body = await readBody(req);
      if (body.circuitState === 'open' || body.circuitState === 'closed') {
        c.circuitState = body.circuitState;
        c.health = body.circuitState === 'open' ? 'degraded' : 'healthy';
        if (body.circuitState === 'closed') c.consecutiveFailures = 0;
      }
      if (body.timeoutMs !== undefined) c.timeoutMs = Math.max(1000, Number(body.timeoutMs) || c.timeoutMs);
      if (body.rateLimitPerMin !== undefined) c.rateLimitPerMin = Math.max(1, Number(body.rateLimitPerMin) || c.rateLimitPerMin);
      store.saveState(state);
      return json(res, 200, { connector: c, state });
    }

    if (req.method === 'POST' && urlPath === '/api/reset') {
      if (!requirePerm(user, res, 'workflow:edit')) return;
      state = store.resetState(engine.seedRuns);
      return json(res, 200, { state });
    }

    return json(res, 404, { error: 'API route not found' });
  } catch (err) {
    return json(res, 400, { error: err.message || 'Bad request' });
  }
}

module.exports = { handleApi };
