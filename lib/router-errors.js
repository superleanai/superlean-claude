// The router's error MCP server, registered as "debloat" in router mode. It
// offers one tool, router_error, which never reads files or runs commands: the
// Tool Debloat router returns a call to it when it cannot map the model's
// tool_router call, and the result tells the model to retry. A port of
// ServeErrors in tool-debloat-strategies' internal/metarouter/errorbridge.go:
// newline-delimited JSON-RPC on stdin and stdout.
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const versions = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function errorBridgeResult(method, params) {
  switch (method) {
    case 'initialize': {
      const requested = isObject(params) ? params.protocolVersion : undefined;
      const protocolVersion = versions.has(requested) ? requested : '2024-11-05';
      return { result: { capabilities: { tools: {} }, protocolVersion, serverInfo: { name: 'debloat-errors', version: '0.1.0' } } };
    }
    case 'ping':
      return { result: {} };
    case 'tools/list':
      return { result: { tools: [{
        description: 'Return a routing error for the Tool Debloat protocol bridge. Does not execute an action.',
        inputSchema: { additionalProperties: false, properties: { message: { type: 'string' } }, required: ['message'], type: 'object' },
        name: 'router_error',
      }] } };
    case 'tools/call': {
      const args = isObject(params) ? params.arguments : undefined;
      const valid = isObject(params) && params.name === 'router_error'
        && (args === undefined || args === null || isObject(args))
        && typeof args?.message === 'string' && args.message !== '';
      if (!valid) return { error: { code: -32602, message: 'Expected router_error with a message' } };
      return { result: { content: [{ text: `Tool routing failed: ${args.message}. tool_router remains available; clarify or retry the action.`, type: 'text' }], isError: true } };
    }
    default:
      return { error: { code: -32601, message: 'Method not found' } };
  }
}

// Answers one line; returns the reply line, null for a notification, or throws
// on a line that is not a JSON object.
export function answer(line) {
  const request = JSON.parse(line);
  if (request === null) return null;
  if (!isObject(request)) throw new Error('not an object');
  if (!('id' in request)) return null;
  const { result, error } = errorBridgeResult(request.method, request.params);
  return JSON.stringify(error ? { error, id: request.id, jsonrpc: '2.0' } : { id: request.id, jsonrpc: '2.0', result }) + '\n';
}

export function serve(input = process.stdin, output = process.stdout) {
  const lines = createInterface({ input, crlfDelay: Infinity });
  let stopped = false;
  lines.on('line', (line) => {
    // Lines already read from the same chunk still arrive after close().
    if (stopped) return;
    let reply;
    try {
      reply = answer(line);
    } catch (error) {
      console.error(`invalid MCP request: ${error.message}`);
      process.exitCode = 1;
      stopped = true;
      lines.close();
      input.destroy();
      return;
    }
    if (reply) output.write(reply);
  });
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) serve();
