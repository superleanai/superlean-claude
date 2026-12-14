// Router mode: `sclaude -p` sends Claude Code through SuperleanAI's
// /anthropic-router profile, where the Tool Debloat router shows the model one
// `tool_router` tool in place of Claude Code's tools and maps its calls back.
// It needs Claude Code started exactly as it was measured: five built-in
// tools, the router's error MCP server, and tool search off. Anything else
// runs exactly as without router mode.
//
// Called by the shell launcher with the launcher's arguments. Prints shell
// code that the launcher evaluates, or nothing for a plain launch. Any error
// prints nothing, so the launch falls back to plain.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { shellQuote } from './shell-quote.js';

export const routerTools = 'Read,Grep,Bash,Edit,Write';
export const routerErrorTool = 'mcp__debloat__router_error';
export const mcpConfigName = 'router-mcp.json';

// Options a router-mode run may carry, with how many values each takes. Any
// other option (resuming, custom tools or MCP servers, agents, stream-json
// input, cloud, background, worktrees, ...) runs plain. "many" takes every
// value up to the next option, as Claude Code's parser does.
const allowedOptions = new Map([
  ['-p', 0], ['--print', 0], ['--verbose', 0],
  ['--dangerously-skip-permissions', 0], ['--allow-dangerously-skip-permissions', 0],
  ['--include-partial-messages', 0], ['--no-session-persistence', 0],
  ['--exclude-dynamic-system-prompt-sections', 0], ['--disable-slash-commands', 0],
  ['--model', 1], ['--output-format', 1], ['--permission-mode', 1], ['--effort', 1],
  ['--append-system-prompt', 1], ['--append-system-prompt-file', 1],
  ['--system-prompt', 1], ['--system-prompt-file', 1],
  ['--settings', 1], ['--setting-sources', 1], ['--fallback-model', 1],
  ['--max-budget-usd', 1], ['--max-turns', 1], ['--json-schema', 1],
  ['--debug-file', 1], ['--name', 1], ['-n', 1],
  ['--add-dir', 'many'],
]);

const offValues = new Set(['0', 'false', 'off', 'no']);

function isOpus(model) {
  return /opus/i.test(model);
}

function option(arg) {
  return arg.length > 1 && arg.startsWith('-');
}

// Returns the run's arguments if they allow router mode, or null.
function parseArgs(args) {
  let print = false;
  let positional = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') break;
    if (!option(arg)) {
      // A first word that is a Claude Code command (mcp, auth, ...) is not a
      // prompt. Prompts are rarely one bare lowercase word.
      if (!positional && /^[a-z][a-z-]*$/.test(arg)) return null;
      positional = true;
      continue;
    }
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const arity = allowedOptions.get(name);
    if (arity === undefined) return null;
    if (name === '-p' || name === '--print') {
      if (eq !== -1) return null;
      print = true;
      continue;
    }
    let values = [];
    if (eq !== -1) {
      if (arity === 0) return null;
      values = [arg.slice(eq + 1)];
    } else if (arity === 1) {
      if (i + 1 >= args.length) return null;
      values = [args[++i]];
    } else if (arity === 'many') {
      while (i + 1 < args.length && !option(args[i + 1]) && args[i + 1] !== '--') values.push(args[++i]);
    }
    if (name === '--model' && !isOpus(values[0])) return null;
  }
  return print ? args : null;
}

function nonEmpty(servers) {
  return servers && typeof servers === 'object' && Object.keys(servers).length > 0;
}

// Whether the user has MCP servers Claude Code would load for cwd. Router mode
// cannot offer their tools, so such runs stay plain. Unreadable configuration
// counts as having servers.
export function hasMcpServers({ env, cwd, home }) {
  const configDir = env.CLAUDE_CONFIG_DIR;
  const configPath = configDir ? join(configDir, '.claude.json') : join(home, '.claude.json');
  let config = null;
  try {
    config = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') return true;
  }
  if (config && nonEmpty(config.mcpServers)) return true;
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (config?.projects && nonEmpty(config.projects[dir]?.mcpServers)) return true;
    try {
      if (nonEmpty(JSON.parse(readFileSync(join(dir, '.mcp.json'), 'utf8')).mcpServers)) return true;
    } catch (error) {
      if (error.code !== 'ENOENT') return true;
    }
    if (dirname(dir) === dir) return false;
  }
}

// Decides whether this launch runs in router mode. Returns null for a plain
// launch, or the arguments and environment variables router mode sets.
export function routerLaunch({ args, env, directory, cwd = process.cwd(), home = homedir() }) {
  if (offValues.has(String(env.SUPERLEAN_ROUTER ?? '').trim().toLowerCase())) return null;
  for (const name of ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) {
    if (env[name] && !offValues.has(env[name].toLowerCase())) return null;
  }
  if (env.ANTHROPIC_MODEL && !isOpus(env.ANTHROPIC_MODEL)) return null;
  let base;
  try {
    base = new URL(env.ANTHROPIC_BASE_URL ?? '');
  } catch {
    return null;
  }
  const path = base.pathname.replace(/\/+$/, '');
  if (!path.endsWith('/anthropic') || base.search || base.hash) return null;
  if (!parseArgs(args)) return null;
  if (hasMcpServers({ env, cwd, home })) return null;
  base.pathname = path + '-router';
  return {
    args: [`--tools=${routerTools}`, `--mcp-config=${join(directory, mcpConfigName)}`, '--strict-mcp-config',
      `--allowedTools=${routerErrorTool}`, ...args],
    env: { ANTHROPIC_BASE_URL: base.href.replace(/\/$/, ''), ENABLE_TOOL_SEARCH: 'false' },
  };
}

// Shell code that applies a router launch to the launcher's own arguments and
// environment.
export function shellCode(launch) {
  if (!launch) return '';
  const exports = Object.entries(launch.env).map(([name, value]) => `export ${name}=${shellQuote(value)}\n`).join('');
  return `${exports}set -- ${launch.args.map(shellQuote).join(' ')}\n`;
}

// The MCP configuration for the router's error server, written at install.
export function mcpConfig({ node, directory }) {
  return JSON.stringify({
    mcpServers: { debloat: { type: 'stdio', command: node, args: [join(directory, 'lib', 'router-errors.js')] } },
  }, null, 2) + '\n';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let code = '';
  try {
    code = shellCode(routerLaunch({ args: process.argv.slice(3), env: process.env, directory: process.argv[2] }));
  } catch {
    code = '';
  }
  process.stdout.write(code);
}
