// Router mode: `sclaude -p` sends Claude Code through SuperleanAI's
// /anthropic-router profile, where the Tool Debloat router shows the model one
// `tool_router` tool in place of Claude Code's tools and maps its calls back.
// It needs Claude Code started exactly as it was measured: Opus, five built-in
// tools, the router's error MCP server, and tool search off. Anything else
// runs exactly as without router mode. (The proxy also sends any request
// without the error tool, or from another model, straight to Anthropic.)
//
// Called by the shell launcher with the launcher's arguments. Prints shell
// code that the launcher evaluates, or nothing for a plain launch. Any error
// prints nothing, so the launch falls back to plain.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { shellQuote } from './shell-quote.js';

export const routerTools = 'Read,Grep,Bash,Edit,Write';
export const routerErrorTool = 'mcp__debloat__router_error';

// Options a router-mode run may carry, with how many values each takes. Any
// other option (resuming, custom tools or MCP servers, agents, stream-json
// input, structured output, cloud, background, worktrees, ...) runs plain.
// "many" takes its first value whatever it looks like, then every value up to
// the next option, as Claude Code's parser does.
const allowedOptions = new Map([
  ['-p', 0], ['--print', 0], ['--verbose', 0],
  ['--dangerously-skip-permissions', 0], ['--allow-dangerously-skip-permissions', 0],
  ['--include-partial-messages', 0], ['--no-session-persistence', 0],
  ['--exclude-dynamic-system-prompt-sections', 0], ['--disable-slash-commands', 0],
  ['--model', 1], ['--fallback-model', 1], ['--output-format', 1], ['--permission-mode', 1], ['--effort', 1],
  ['--append-system-prompt', 1], ['--append-system-prompt-file', 1],
  ['--system-prompt', 1], ['--system-prompt-file', 1],
  ['--settings', 1], ['--setting-sources', 1],
  ['--max-budget-usd', 1], ['--max-turns', 1],
  ['--debug-file', 1], ['--name', 1], ['-n', 1],
  ['--add-dir', 'many'],
]);

const offValues = new Set(['0', 'false', 'off', 'no', 'n', 'none', 'disable', 'disabled']);
// Plans whose default model is Opus (checked for max and team). On any other
// plan, or when the plan is unknown, router mode needs an Opus model named.
const opusDefaultPlans = new Set(['max', 'team']);

// An Opus model name. opusplan runs Sonnet outside plan mode.
function isOpus(model) {
  return typeof model === 'string' && /opus/i.test(model) && !/opusplan/i.test(model);
}

function option(arg) {
  return arg.length > 1 && arg.startsWith('-');
}

// The arguments' facts if they allow router mode, or null.
function parseArgs(args) {
  let print = false;
  let positional = false;
  const facts = { models: [], settings: [] };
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
    } else if (arity !== 0) {
      if (i + 1 >= args.length) return null;
      values = [args[++i]];
      if (arity === 'many') {
        while (i + 1 < args.length && !option(args[i + 1]) && args[i + 1] !== '--') values.push(args[++i]);
      }
    }
    if (name === '--model' || name === '--fallback-model') facts.models.push(...values[0].split(','));
    if (name === '--settings') facts.settings.push(values[0]);
  }
  return print ? facts : null;
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

function nonEmpty(value) {
  return value !== null && typeof value === 'object' && Object.keys(value).length > 0;
}

function managedDir() {
  if (process.platform === 'darwin') return '/Library/Application Support/ClaudeCode';
  return '/etc/claude-code';
}

// The directories Claude Code treats as this run's projects: cwd and its
// ancestors, and for a git worktree also its main checkout and that one's
// ancestors (local-scope MCP servers are stored under the main checkout).
function projectDirs(cwd) {
  const dirs = [];
  const add = (start) => {
    for (let dir = resolve(start); ; dir = dirname(dir)) {
      if (!dirs.includes(dir)) dirs.push(dir);
      if (dirname(dir) === dir) return;
    }
  };
  add(cwd);
  for (const dir of [...dirs]) {
    let gitFile;
    try {
      gitFile = readFileSync(join(dir, '.git'), 'utf8');
    } catch {
      continue;
    }
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(gitFile);
    if (!match) break;
    const gitdir = isAbsolute(match[1]) ? match[1] : resolve(dir, match[1]);
    const worktrees = gitdir.lastIndexOf(`${join('.git', 'worktrees')}`);
    if (worktrees !== -1) add(dirname(gitdir.slice(0, worktrees + 4)));
    break;
  }
  return dirs;
}

// The settings Claude Code could load for this run: user, managed, each
// project's shared and local settings, and --settings values.
function settingsSources({ env, cwd, home, settings }) {
  const configDir = env.CLAUDE_CONFIG_DIR || join(home, '.claude');
  const sources = [readJson(join(configDir, 'settings.json')), readJson(join(managedDir(), 'managed-settings.json'))];
  for (const dir of projectDirs(cwd)) {
    sources.push(readJson(join(dir, '.claude', 'settings.json')), readJson(join(dir, '.claude', 'settings.local.json')));
  }
  for (const value of settings) {
    sources.push(value.trim().startsWith('{') ? JSON.parse(value) : readJson(resolve(cwd, value)));
  }
  return sources.filter((s) => s !== null && typeof s === 'object');
}

// Whether the run's environment, from the shell or from settings, keeps
// router mode off: another provider or address, or a model that is not Opus.
function envDeclines(env) {
  for (const name of ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) {
    if (env[name] && !offValues.has(String(env[name]).toLowerCase())) return true;
  }
  for (const name of ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL']) {
    if (env[name] && !isOpus(env[name])) return true;
  }
  return false;
}

// Whether the user has MCP servers Claude Code would load for this run.
// Router mode cannot offer their tools, so such runs stay plain.
export function hasMcpServers({ env, cwd, home }) {
  const configDir = env.CLAUDE_CONFIG_DIR;
  const config = readJson(configDir ? join(configDir, '.claude.json') : join(home, '.claude.json'));
  if (config && nonEmpty(config.mcpServers)) return true;
  if (existsSync(join(managedDir(), 'managed-mcp.json'))) return true;
  for (const dir of projectDirs(cwd)) {
    if (config?.projects && nonEmpty(config.projects[dir]?.mcpServers)) return true;
    if (nonEmpty(readJson(join(dir, '.mcp.json'))?.mcpServers)) return true;
  }
  return false;
}

// The MCP configuration for the router's error server, run by this node.
export function mcpConfig({ node, directory }) {
  return JSON.stringify({ mcpServers: { debloat: { type: 'stdio', command: node, args: [join(directory, 'lib', 'router-errors.js')] } } });
}

// Decides whether this launch runs in router mode. Returns null for a plain
// launch, or the arguments and environment variables router mode sets.
// Unreadable configuration counts as declining.
export function routerLaunch({ args, env, directory, cwd = process.cwd(), home = homedir(), node = process.execPath }) {
  if (offValues.has(String(env.SUPERLEAN_ROUTER ?? '').trim().toLowerCase())) return null;
  if (envDeclines(env)) return null;
  let base;
  try {
    base = new URL(env.ANTHROPIC_BASE_URL ?? '');
  } catch {
    return null;
  }
  const path = base.pathname.replace(/\/+$/, '');
  if (!path.endsWith('/anthropic') || base.search || base.hash) return null;
  const facts = parseArgs(args);
  if (!facts) return null;
  if (facts.models.some((model) => !isOpus(model))) return null;
  let named = facts.models.length > 0 || Boolean(env.ANTHROPIC_MODEL);
  try {
    for (const settings of settingsSources({ env, cwd, home, settings: facts.settings })) {
      if (settings.model !== undefined) {
        if (!isOpus(settings.model)) return null;
        named = true;
      }
      if (nonEmpty(settings.env)) {
        if (settings.env.ANTHROPIC_BASE_URL !== undefined || envDeclines(settings.env)) return null;
        named = named || isOpus(settings.env.ANTHROPIC_MODEL);
      }
    }
    if (!named && !opusDefaultPlans.has(String(env.SUPERLEAN_PLAN ?? '').toLowerCase())) return null;
    if (hasMcpServers({ env, cwd, home })) return null;
  } catch {
    return null;
  }
  base.pathname = path + '-router';
  return {
    args: [`--tools=${routerTools}`, `--mcp-config=${mcpConfig({ node, directory })}`, '--strict-mcp-config',
      `--allowedTools=${routerErrorTool}`, ...args],
    env: {
      ANTHROPIC_BASE_URL: base.href.replace(/\/$/, ''),
      ENABLE_TOOL_SEARCH: 'false',
      // For a launcher started inside this run: what to put back.
      SUPERLEAN_ROUTED: '1',
      SUPERLEAN_ETS_BEFORE: env.ENABLE_TOOL_SEARCH ?? 'unset',
    },
  };
}

// Shell code that applies a router launch to the launcher's own arguments and
// environment.
export function shellCode(launch) {
  if (!launch) return '';
  const exports = Object.entries(launch.env).map(([name, value]) => `export ${name}=${shellQuote(value)}\n`).join('');
  return `${exports}set -- ${launch.args.map(shellQuote).join(' ')}\n`;
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  let code = '';
  try {
    code = shellCode(routerLaunch({ args: process.argv.slice(3), env: process.env, directory: process.argv[2] }));
  } catch {
    code = '';
  }
  process.stdout.write(code);
}
