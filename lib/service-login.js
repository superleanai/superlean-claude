import { randomBytes, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { configureClaude } from './configure-claude.js';

export async function openBrowser(url) {
  const command = process.platform === 'darwin' ? 'open' : 'xdg-open';
  await new Promise((resolve, reject) => {
    const child = spawn(command, [url], { stdio: 'ignore', detached: true });
    child.unref();
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error('Browser could not open.')));
  });
}

export async function serviceLogin({
  dashboard = 'https://dashboard.superleanai.com', fetchFn = fetch,
  openUrl = openBrowser, wait = delay, output = console.log, signal,
} = {}) {
  const origin = new URL(dashboard);
  if (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname))) {
    throw new Error('Superlean sign-in requires HTTPS, except on localhost.');
  }
  async function post(path, body) {
    const response = await fetchFn(new URL(path, origin), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
    });
    let data;
    try { data = await response.json(); } catch {
      throw new Error('Superlean CLI sign-in is unavailable. The dashboard must include the CLI login endpoints.');
    }
    return { response, data };
  }
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const { response: started, data: flow } = await post('/api/cli/login', { code_challenge: challenge });
  if (started.status !== 201 || !/^[A-Za-z0-9_-]{43}$/.test(flow.flow_id ?? '')
      || typeof flow.verification_uri !== 'string' || !Number.isFinite(flow.expires_in)
      || flow.expires_in <= 0 || flow.expires_in > 600 || !Number.isFinite(flow.interval)
      || flow.interval < 1 || flow.interval > 30) {
    throw new Error('Superlean could not start CLI sign-in. Check that the updated dashboard is deployed.');
  }
  const verificationUrl = new URL(flow.verification_uri, origin);
  if (verificationUrl.origin !== origin.origin || verificationUrl.pathname !== '/cli/authorize'
      || verificationUrl.searchParams.get('flow') !== flow.flow_id) {
    throw new Error('The dashboard returned an invalid sign-in URL.');
  }
  const userCode = `${flow.flow_id.slice(0, 4)}-${flow.flow_id.slice(4, 8)}`;
  const displayCode = process.stdout.isTTY ? `\u001b[1m${userCode}\u001b[22m` : userCode;
  output(`\n\nSign in to Superlean and approve code ${displayCode}:\n\n`);
  output(verificationUrl.href);
  const deadline = Date.now() + flow.expires_in * 1000;
  // A missing browser (for example over SSH) leaves the printed URL usable.
  Promise.resolve().then(() => openUrl(verificationUrl.href)).catch(() => {});
  while (Date.now() < deadline) {
    await wait(Math.min(flow.interval * 1000, Math.max(0, deadline - Date.now())), undefined, { signal });
    if (Date.now() >= deadline) break;
    const { response, data } = await post('/api/cli/login/token', { flow_id: flow.flow_id, code_verifier: verifier });
    if (response.status === 202 && data.error === 'authorization_pending') continue;
    if (response.status === 200 && typeof data.user_key === 'string' && data.user_key.trim()) {
      return data.user_key;
    }
    if (response.status === 402) throw new Error('An active Superlean subscription is required. Visit https://dashboard.superleanai.com/subscription, then retry.');
    if (response.status === 410) throw new Error('Superlean sign-in expired or was already used. Run the launcher again.');
    throw new Error('Superlean could not complete sign-in. Run the launcher again.');
  }
  throw new Error('Superlean sign-in expired. Run the launcher again.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  process.once('SIGTERM', () => controller.abort());
  try {
    const userKey = await serviceLogin({ signal: controller.signal });
    await configureClaude({ directory: process.argv[2], userKey });
    console.log('Superlean connected. Starting Claude Code.');
  } catch (error) {
    console.error(controller.signal.aborted ? 'Superlean sign-in cancelled.' : `Superlean: ${error.message}`);
    process.exitCode = controller.signal.aborted ? 130 : 1;
  }
}
