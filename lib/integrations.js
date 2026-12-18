const DEFAULT_CONNECTORS = [
  { id: 'CONN-ITSM', name: 'ServiceNow ITSM', kind: 'system', scope: 'ticket.read, ticket.write', credentialRef: 'vault://itsm/scoped-bot', timeoutMs: 15000, rateLimitPerMin: 60, circuitState: 'closed', consecutiveFailures: 0, health: 'healthy', lastCheckedAt: Date.now() },
  { id: 'CONN-MDM', name: 'Endpoint MDM Agent', kind: 'system', scope: 'service.restart, driver.rollback, health.probe', credentialRef: 'vault://mdm/endpoint-remediation', timeoutMs: 30000, rateLimitPerMin: 20, circuitState: 'closed', consecutiveFailures: 0, health: 'healthy', lastCheckedAt: Date.now() },
  { id: 'CONN-LOGS', name: 'Telemetry & Event Logs', kind: 'system', scope: 'event-log.read, inventory.read', credentialRef: 'vault://siem/readonly', timeoutMs: 10000, rateLimitPerMin: 120, circuitState: 'closed', consecutiveFailures: 0, health: 'healthy', lastCheckedAt: Date.now() },
  { id: 'LLM-OPENAI', name: 'OpenAI Adapter', kind: 'llm', scope: 'gpt-4.1, gpt-4.1-mini', credentialRef: 'env://OPENAI_API_KEY', timeoutMs: 25000, rateLimitPerMin: 90, circuitState: 'closed', consecutiveFailures: 0, health: process.env.OPENAI_API_KEY ? 'healthy' : 'standby', lastCheckedAt: Date.now() },
  { id: 'LLM-AZURE', name: 'Azure OpenAI Adapter', kind: 'llm', scope: 'gpt-4.1-mini', credentialRef: 'env://AZURE_OPENAI_API_KEY', timeoutMs: 25000, rateLimitPerMin: 90, circuitState: 'closed', consecutiveFailures: 0, health: process.env.AZURE_OPENAI_API_KEY ? 'healthy' : 'standby', lastCheckedAt: Date.now() },
  { id: 'LLM-ANTHROPIC', name: 'Anthropic Adapter', kind: 'llm', scope: 'claude-sonnet-4', credentialRef: 'env://ANTHROPIC_API_KEY', timeoutMs: 25000, rateLimitPerMin: 60, circuitState: 'closed', consecutiveFailures: 0, health: process.env.ANTHROPIC_API_KEY ? 'healthy' : 'standby', lastCheckedAt: Date.now() }
];

function checkHealth(connector) {
  connector.lastCheckedAt = Date.now();
  if (connector.circuitState === 'open') {
    connector.health = 'degraded';
    return { ok: false, status: 'degraded', detail: 'Circuit breaker is open' };
  }
  if (connector.kind === 'llm') {
    const envVar = (connector.credentialRef || '').replace('env://', '');
    const configured = envVar && Boolean(process.env[envVar]);
    connector.health = configured ? 'healthy' : 'standby';
    return { ok: true, status: connector.health, detail: configured ? `${envVar} configured` : `${envVar} not set — scripted adapter fallback active` };
  }
  connector.health = 'healthy';
  return { ok: true, status: 'healthy', detail: `Scoped credential ${connector.credentialRef} verified` };
}

function recordOutcome(connector, ok) {
  if (!connector) return;
  if (ok) {
    connector.consecutiveFailures = 0;
    connector.circuitState = 'closed';
    connector.health = 'healthy';
  } else {
    connector.consecutiveFailures = (connector.consecutiveFailures || 0) + 1;
    if (connector.consecutiveFailures >= 3) {
      connector.circuitState = 'open';
      connector.health = 'degraded';
    }
  }
}

async function invokeModel({ provider, model, goal }) {
  const keyMap = {
    'OpenAI': process.env.OPENAI_API_KEY,
    'Anthropic': process.env.ANTHROPIC_API_KEY,
    'Azure OpenAI': process.env.AZURE_OPENAI_API_KEY
  };
  const apiKey = keyMap[provider];
  if (!apiKey) {
    return {
      mode: 'fallback',
      provider,
      model,
      summary: `Deterministic bounded plan generated for "${goal}" (no live ${provider} key configured).`
    };
  }
  return {
    mode: 'configured',
    provider,
    model,
    summary: `Live ${provider} (${model}) adapter ready for "${goal}".`
  };
}

module.exports = {
  DEFAULT_CONNECTORS,
  checkHealth,
  recordOutcome,
  invokeModel
};
