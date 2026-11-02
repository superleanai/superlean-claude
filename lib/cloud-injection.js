export const sessionHosts = new Set(['api.anthropic.com', 'claude.ai']);
const paths = new Set(['/v1/sessions', '/v1/code/sessions']);

export function cloudVariables(env) {
  const endpoint = new URL(env.ANTHROPIC_BASE_URL);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('Cloud sessions require an HTTPS Superlean endpoint without credentials, query, or fragment.');
  }
  const headers = env.ANTHROPIC_CUSTOM_HEADERS;
  if (typeof headers !== 'string' || !headers.trim() || /[\r\n\0]/.test(headers)) {
    throw new Error('Cloud sessions require the saved Superlean authentication header.');
  }
  // The cloud worker supplies its own credential. Do not replace it with the
  // empty API key used by the local subscription launcher.
  return { ANTHROPIC_BASE_URL: endpoint.href.replace(/\/$/, ''), ANTHROPIC_CUSTOM_HEADERS: headers };
}

export function isSessionCreate(method, url) {
  return method === 'POST' && url.protocol === 'https:' && sessionHosts.has(url.hostname) && paths.has(url.pathname);
}

export function injectSession(url, input, variables) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid session creation body.');
  if ('bind_attestation' in input || 'target_device_id' in input) {
    return { url: new URL(url), body: input, desktop: false, skipped: true };
  }
  const body = structuredClone(input);
  const target = new URL(url);
  const desktop = url.hostname === 'claude.ai' && url.pathname === '/v1/code/sessions';
  if (desktop) {
    if ('agent_id' in body || 'session_grouping_id' in body) {
      throw new Error('Superlean cloud injection does not yet support project/agent session creation.');
    }
    const context = body.config ?? {};
    context.environment_variables = { ...context.environment_variables, ...body.environment_variables, ...variables };
    body.session_context = context;
    delete body.config;
    delete body.environment_variables;
    body.events = (body.events ?? []).map((event) => event && 'payload' in event
      ? { type: 'event', data: event.payload } : event);
    target.pathname = '/v1/sessions';
  } else {
    const context = url.pathname === '/v1/sessions' ? (body.session_context ??= {}) : body;
    context.environment_variables = { ...context.environment_variables, ...variables };
  }
  return { url: target, body, desktop };
}

export function desktopSessionEnvelope(legacy, canonical) {
  if (!legacy || typeof legacy.id !== 'string') throw new Error('Session creation returned no session ID.');
  const session = canonical?.session ?? canonical?.response_shape;
  if (session && typeof session.id === 'string') return { session };
  // Creation already succeeded. A failed read-back must not make Desktop retry
  // creation and leave a duplicate session behind.
  const { session_context, session_status, ...fields } = legacy;
  return { session: { ...fields, config: session_context ?? {}, status: session_status === 'archived' ? 'archived' : 'active' } };
}
