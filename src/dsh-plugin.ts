import { createConnection, type Socket } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';

const OUTPUT_LIMIT = 64 * 1024;
const MAX_RPC_LINE = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
let nextRequestId = 1;

type JsonRpcResponse = {
  id?: unknown;
  result?: unknown;
  error?: unknown;
};

type ToolContext = {
  tools: {
    register(definition: ToolDefinition): () => void;
  };
};

type ToolExecution = {
  signal: AbortSignal;
};

type ToolDefinition = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: {
    schema: Record<string, unknown>;
    render(args: unknown, value: unknown): Array<{ type: 'text'; text: string }>;
  };
  execute(args: unknown, exec: ToolExecution): Promise<unknown>;
};

export const name = 'termore';
export const inject = ['tools'];

export type Config = {
  socketPath?: string;
  timeoutMs?: number;
};

const SESSION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    label: { type: 'string' },
    host: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    active: { type: 'boolean' },
  },
  required: ['id', 'label', 'host', 'active'],
};

const SESSION_PARAMETERS = {
  type: 'object',
  properties: {
    session_id: { type: 'string', description: 'Termore session id; defaults to the active session.' },
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function argsObject(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('tool arguments must be an object');
  return value;
}

function sessionId(args: Record<string, unknown>): string | undefined {
  const value = args.session_id;
  if (value !== undefined && typeof value !== 'string') throw new Error('session_id must be a string');
  return value;
}

function jsonText(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? String(value);
}

function textResult(value: unknown): Array<{ type: 'text'; text: string }> {
  return [{ type: 'text', text: jsonText(value) }];
}

function readResult(value: unknown): Array<{ type: 'text'; text: string }> {
  return [{ type: 'text', text: isRecord(value) && typeof value.data === 'string' ? value.data : jsonText(value) }];
}

function rpcError(value: unknown): Error {
  if (isRecord(value) && typeof value.message === 'string') return new Error(value.message);
  return new Error('Termore bridge request failed');
}

function bridgeRequest(
  socketPath: string,
  timeoutMs: number,
  method: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const requestId = nextRequestId++;
    const client = createConnection(socketPath);
    let buffer = '';
    let settled = false;
    let timeout: NodeJS.Timeout | undefined;

    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      client.destroy();
      callback();
    };
    const abort = (): void => finish(() => reject(new Error('Termore bridge request aborted')));

    if (signal.aborted) {
      abort();
      return;
    }

    timeout = setTimeout(() => {
      finish(() => reject(new Error('Termore bridge request timed out')));
    }, timeoutMs);
    signal.addEventListener('abort', abort, { once: true });

    client.setEncoding('utf8');
    client.on('connect', () => {
      client.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n');
    });
    client.on('data', (chunk: string | Buffer) => {
      buffer += chunk.toString();
      if (buffer.length > MAX_RPC_LINE && !buffer.includes('\n')) {
        finish(() => reject(new Error('Termore bridge response is too large')));
        return;
      }

      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) {
          let response: JsonRpcResponse;
          try {
            response = JSON.parse(line) as JsonRpcResponse;
          } catch (error) {
            finish(() => reject(error));
            return;
          }
          if (response.id === requestId) {
            if (response.error !== undefined) finish(() => reject(rpcError(response.error)));
            else finish(() => resolve(response.result));
            return;
          }
        }
        newline = buffer.indexOf('\n');
      }
    });
    client.on('error', (error) => finish(() => reject(error)));
    client.on('close', () => finish(() => reject(new Error('Termore bridge closed the connection'))));
  });
}

function registerTerminalTools(ctx: ToolContext, socketPath: string, timeoutMs: number): void {
  ctx.tools.register({
    name: 'termore_terminal_list',
    description: 'List the Local and SSH terminal sessions currently owned by Termore.',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: { type: 'array', items: SESSION_SCHEMA },
      render: (_args, value) => textResult(value),
    },
    execute: (_args, exec) => bridgeRequest(socketPath, timeoutMs, 'terminal.list', {}, exec.signal),
  });

  ctx.tools.register({
    name: 'termore_terminal_active',
    description: 'Return the Termore terminal window that is currently focused.',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: { oneOf: [SESSION_SCHEMA, { type: 'null' }] },
      render: (_args, value) => textResult(value),
    },
    execute: (_args, exec) => bridgeRequest(socketPath, timeoutMs, 'terminal.active', {}, exec.signal),
  });

  ctx.tools.register({
    name: 'termore_terminal_read',
    description: 'Read the latest bounded output from a Termore terminal session.',
    parameters: {
      ...SESSION_PARAMETERS,
      properties: {
        ...SESSION_PARAMETERS.properties,
        limit: { type: 'integer', description: `Maximum characters to return, up to ${OUTPUT_LIMIT}.` },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session_id: { type: 'string' },
          data: { type: 'string' },
        },
        required: ['session_id', 'data'],
      },
      render: (_args, value) => readResult(value),
    },
    execute: (rawArgs, exec) => {
      const args = argsObject(rawArgs);
      const limit = args.limit;
      if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > OUTPUT_LIMIT)) {
        throw new Error(`limit must be an integer between 1 and ${OUTPUT_LIMIT}`);
      }
      return bridgeRequest(socketPath, timeoutMs, 'terminal.read', {
        ...sessionId(args) === undefined ? {} : { session_id: sessionId(args) },
        ...limit === undefined ? {} : { limit },
      }, exec.signal);
    },
  });

  ctx.tools.register({
    name: 'termore_terminal_send',
    description: 'Send input to a Termore terminal after the user approves it in the Electron window.',
    parameters: {
      ...SESSION_PARAMETERS,
      properties: {
        ...SESSION_PARAMETERS.properties,
        data: { type: 'string', description: 'Input text to send to the PTY.' },
      },
      required: ['data'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session_id: { type: 'string' },
          approved: { type: 'boolean' },
        },
        required: ['session_id', 'approved'],
      },
      render: (_args, value) => textResult(value),
    },
    execute: (rawArgs, exec) => {
      const args = argsObject(rawArgs);
      if (typeof args.data !== 'string' || args.data.length > OUTPUT_LIMIT) {
        throw new Error(`data must be a string of at most ${OUTPUT_LIMIT} characters`);
      }
      return bridgeRequest(socketPath, timeoutMs, 'terminal.send', {
        ...sessionId(args) === undefined ? {} : { session_id: sessionId(args) },
        data: args.data,
      }, exec.signal);
    },
  });

  ctx.tools.register({
    name: 'termore_terminal_interrupt',
    description: 'Send Ctrl-C to a Termore terminal after the user approves it in the Electron window.',
    parameters: SESSION_PARAMETERS,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session_id: { type: 'string' },
          approved: { type: 'boolean' },
        },
        required: ['session_id', 'approved'],
      },
      render: (_args, value) => textResult(value),
    },
    execute: (rawArgs, exec) => {
      const args = argsObject(rawArgs);
      return bridgeRequest(socketPath, timeoutMs, 'terminal.interrupt', {
        ...sessionId(args) === undefined ? {} : { session_id: sessionId(args) },
      }, exec.signal);
    },
  });
}

export function apply(ctx: ToolContext, config: Config = {}): void {
  const socketPath = config.socketPath ?? path.join(homedir(), 'Library/Application Support/termore/termore.sock');
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (typeof socketPath !== 'string' || socketPath.length === 0) throw new Error('socketPath must be a non-empty string');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('timeoutMs must be a positive number');
  registerTerminalTools(ctx, socketPath, timeoutMs);
}
