const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

process.env.VERCEL = '1'; // isolate persistence to os.tmpdir()

const store = require('../lib/store');
const engine = require('../lib/engine');
const { handleApi } = require('../lib/router');

function freshState() {
  return store.resetState(engine.seedRuns);
}

function invokeRoute(method, urlPath, body, userId) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.method = method;
    req.url = urlPath;
    req.headers = userId ? { 'x-user-id': userId } : {};
    if (body !== undefined) req.body = body;
    let statusCode = 200;
    const res = {
      writeHead(code) { statusCode = code; },
      end(raw) {
        try {
          resolve({ status: statusCode, data: raw ? JSON.parse(raw) : null });
        } catch (err) {
          reject(err);
        }
      }
    };
    Promise.resolve(handleApi(req, res, urlPath)).catch(reject);
  });
}

test('DAG validation rejects cycles, unknown deps, and invalid T4 autonomy', () => {
  const st = freshState();
  const wf = JSON.parse(JSON.stringify(st.workflow));
  assert.equal(store.validateWorkflowDag(wf).valid, true);

  // Cycle: diagnosis depends on proposal, proposal already depends on diagnosis
  const diag = wf.stages.find(s => s.key === 'diagnosis');
  diag.dependsOn = ['proposal'];
  const cyc = store.validateWorkflowDag(wf);
  assert.equal(cyc.valid, false);
  assert.ok(cyc.errors.some(e => /cycle/i.test(e)));

  // Unknown dependency
  diag.dependsOn = ['missing_stage'];
  const unk = store.validateWorkflowDag(wf);
  assert.equal(unk.valid, false);
  assert.ok(unk.errors.some(e => /unknown stage/i.test(e)));

  // Invalid autonomy on T4 Critical
  diag.dependsOn = ['intake'];
  wf.riskTier = 'T4 — Critical';
  wf.stages.find(s => s.key === 'execution').mode = 'high';
  const aut = store.validateWorkflowDag(wf);
  assert.equal(aut.valid, false);
  assert.ok(aut.errors.some(e => /T4 Critical/i.test(e)));
});

test('Mandatory MVP demo: incomplete evidence triggers bounded adaptation, conflict resolution, approval, and verification', () => {
  const st = freshState();
  const run = engine.newRun(st, { incompleteEvidence: true, actor: 'a.okafor@ops' });
  const initialCount = run.plan.length;
  assert.equal(run.originalPlan.length, initialCount);

  let guard = 0;
  while (guard++ < 30 && !['done', 'escalated', 'stopped'].includes(run.status)) {
    if (run.status === 'awaiting_approval') {
      engine.approveRun(st, run, 'approve', 'm.chen@corp', 'Verified driver rollback evidence');
      continue;
    }
    engine.advance(st, run);
  }

  assert.equal(run.status, 'done');
  assert.ok(run.plan.length > run.originalPlan.length, 'Adapted plan should include follow-up task');
  assert.ok(run.plan.some(t => t.key === 'd_adapt' && t.adapted), 'd_adapt task should be inserted');
  assert.ok(run.planHistory.length >= 1, 'Plan revision history recorded');
  assert.equal(run.planHistory[0].envelopeCheck, 'passed');
  assert.ok(run.handoffs.length >= 3, 'Structured agent handoffs recorded');
  assert.ok(run.conflicts.length >= 1, 'Agent disagreement detected and resolved');
  assert.equal(run.conflicts[0].status, 'resolved');
  assert.ok(run.actionValidations.length >= 1 && run.actionValidations[0].result === 'passed');
  assert.ok(run.checkpoints.length >= 5, 'Checkpoints persisted');
  assert.equal(run.verification.score, 100);
});

test('Policy rejection is distinct from execution failure and cannot be retried blindly', () => {
  const st = freshState();
  const run = engine.newRun(st, { unauthorizedToolTest: true, actor: 'a.okafor@ops' });
  for (let i = 0; i < 6 && !['done', 'escalated', 'stopped'].includes(run.status); i++) {
    engine.advance(st, run);
  }
  assert.equal(run.status, 'escalated');
  const blockEvt = run.events.find(e => e.type === 'block');
  assert.ok(blockEvt);
  assert.equal(blockEvt.failureKind, 'policy_rejection');

  const retryAttempt = engine.controlRun(st, run, 'retry', 'a.okafor@ops');
  assert.equal(retryAttempt.ok, false);
  assert.match(retryAttempt.error, /Non-retryable policy rejection/);
});

test('Plan validation rejects deprecated agent delegation and over-budget plans', () => {
  const st = freshState();
  st.agents.find(a => a.id === 'AG-DIAG-02').status = 'deprecated';
  const r1 = engine.newRun(st, { actor: 'a.okafor@ops' });
  assert.equal(r1.status, 'escalated');
  assert.match(r1.outcome, /not active/);

  st.agents.find(a => a.id === 'AG-DIAG-02').status = 'active';
  st.workflow.budget = 0.05;
  const r2 = engine.newRun(st, { actor: 'a.okafor@ops' });
  assert.equal(r2.status, 'escalated');
  assert.match(r2.outcome, /exceeds budget/);
});

test('Test suite runs negative & adaptation scenarios and compares against baseline', () => {
  const st = freshState();
  const first = engine.runTestSuite(st, 'l.patel@corp');
  assert.equal(first.results.length, 5);
  assert.ok(first.results.every(r => r.pass), 'All 5 default scenarios including TC-04 and TC-05 pass');

  const baseline = engine.saveTestBaseline(st);
  assert.equal(baseline.summary.passRate, 100);

  const second = engine.runTestSuite(st, 'l.patel@corp');
  assert.equal(second.comparison.passRateDelta, 0);
  assert.deepEqual(second.comparison.regressions, []);
});

test('API enforces agent tool-expansion RBAC, DAG cycle rejection, and environment promotion gates', async () => {
  await invokeRoute('POST', '/api/reset', {}, 'l.patel@corp');

  // Agent engineer cannot expand tool scope
  const expDenied = await invokeRoute('PUT', '/api/agents/AG-INTAKE-01', { tools: ['ticket.read', 'service.restart'] }, 'd.kim@corp');
  assert.equal(expDenied.status, 403);

  // Risk & Compliance can approve tool scope update
  const expAllowed = await invokeRoute('PUT', '/api/agents/AG-INTAKE-01', { tools: ['ticket.read', 'event-log.read'] }, 'r.alvarez@corp');
  assert.equal(expAllowed.status, 200);
  assert.ok(expAllowed.data.agent.tools.includes('event-log.read'));

  // Cycle rejected on PUT /api/workflow
  const cycRes = await invokeRoute('PUT', '/api/workflow', { stage: 'diagnosis', dependsOn: ['proposal'] }, 'l.patel@corp');
  assert.equal(cycRes.status, 400);

  // Edit workflow -> becomes unvalidated draft; promotion requires test validation & publish
  const editWf = await invokeRoute('PUT', '/api/workflow', { maxConcurrency: 3 }, 'l.patel@corp');
  assert.equal(editWf.status, 200);
  assert.equal(editWf.data.workflow.draft, true);
  assert.equal(editWf.data.workflow.validated, false);

  const unready = await invokeRoute('POST', '/api/workflow/promote', { environment: 'staging' }, 'm.chen@corp');
  assert.equal(unready.status, 400);

  const suite = await invokeRoute('POST', '/api/tests/run', {}, 'l.patel@corp');
  assert.equal(suite.status, 200);

  const pub = await invokeRoute('POST', '/api/workflow/publish', {}, 'm.chen@corp');
  assert.equal(pub.status, 200);

  const promote = await invokeRoute('POST', '/api/workflow/promote', { environment: 'staging' }, 'm.chen@corp');
  assert.equal(promote.status, 200);
  assert.equal(promote.data.workflow.environment, 'staging');
  assert.equal(promote.data.deployment.environment, 'staging');
});

test('UI script renders all 9 views including Demo & Deck without runtime errors', async () => {
  const fs = require('node:fs');
  const vm = require('node:vm');
  const html = fs.readFileSync(require('node:path').join(__dirname, '..', 'index.html'), 'utf8');
  const match = html.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(match, 'index.html script block found');

  await invokeRoute('POST', '/api/reset', {}, 'a.okafor@ops');
  const stateRes = await invokeRoute('GET', '/api/state', undefined, 'a.okafor@ops');
  assert.equal(stateRes.status, 200);

  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, { id, innerHTML: '', textContent: '', value: '', classList: { add() {}, remove() {} } });
    return elements.get(id);
  };
  const sandbox = {
    console, Math, Date, JSON, Number, String, Array, Object, Boolean, Set, Map, RegExp, Error, Promise,
    encodeURIComponent, decodeURIComponent, encodeURI,
    localStorage: { getItem: () => null, setItem: () => {} },
    document: {
      getElementById: getEl,
      addEventListener: () => {}
    },
    fetch: async () => ({ ok: true, json: async () => stateRes.data }),
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {}
  };
  vm.createContext(sandbox);
  vm.runInContext(match[1], sandbox, { filename: 'index.html' });

  sandbox.applyServerState(stateRes.data);
  const getInitialView = vm.runInContext('() => S.view', sandbox);
  assert.equal(getInitialView(), 'demo', 'Default landing view should be demo');

  const renderView = vm.runInContext('(v, opts) => { if (opts && opts.current !== undefined) S.current = opts.current; if (opts && opts.deckMode) S.deckMode = opts.deckMode; S.view = v; render(); return { nav: $("nav").innerHTML, view: $("view").innerHTML }; }', sandbox);

  const viewsToTest = ['run', 'studio', 'registry', 'policy', 'timeline', 'metrics', 'integrations', 'demo', 'limits'];
  for (const v of viewsToTest) {
    const out = renderView(v);
    assert.ok(out.view.length > 50, `View "${v}" rendered non-empty HTML`);
  }

  // Also test runLive and demo grid mode
  const runLiveOut = renderView('run', { current: stateRes.data.runs[0] });
  assert.ok(runLiveOut.view.includes(stateRes.data.runs[0].id));

  const demoGridOut = renderView('demo', { deckMode: 'grid' });
  assert.ok(demoGridOut.nav.includes('data-nav="demo"'), 'Demo & Deck nav item is present');
  assert.ok(demoGridOut.nav.indexOf('Overview / Showcase') >= 0 && demoGridOut.nav.indexOf('Overview / Showcase') < demoGridOut.nav.indexOf('Control plane'), 'Overview / Showcase section appears before Control plane');
  assert.ok(demoGridOut.view.includes('Adaptive%20Agent%20Orchestration'), 'Slide images rendered in Demo view');
});
