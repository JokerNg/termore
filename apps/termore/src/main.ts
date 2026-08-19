import { app, BrowserWindow, dialog, ipcMain, safeStorage, type IpcMainEvent } from 'electron';
import { spawn } from 'node:child_process';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { homedir } from 'node:os';
import path from 'node:path';
import { env, platform } from 'node:process';
import { fileURLToPath } from 'node:url';
import * as pty from 'node-pty';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUTPUT_LIMIT = 64 * 1024;
const MAX_RPC_LINE = 1024 * 1024;
const AGENT_TASK_LIMIT = 8 * 1024;
const API_KEY_ENV = 'DEEPSEEK_API_KEY';
const API_KEY_LIMIT = 4096;
const SETTINGS_FILE = 'termore-settings.json';
const sessions = new Map<string, Session>();
let mainWindow: BrowserWindow | undefined;
let activeSessionId: string | undefined;
let bridgeServer: Server | undefined;
let bridgeSocketPath: string | undefined;
let agentProcess: ReturnType<typeof spawn> | undefined;
let nextAgentRunId = 1;
let nextAgentActivityId = 1;
let storedApiKey: string | undefined;

type Session = {
  id: string;
  window: BrowserWindow;
  pty: pty.IPty;
  host?: string;
  output: string;
};

type SshHostConfig = {
  alias: string;
  hostname: string;
  user: string;
  port: number | null;
  identityFile: string;
  remoteCommand: string;
};

type SshConfigBlock = {
  start: number;
  end: number;
  hosts: string[];
  lines: string[];
};

type RpcId = string | number | null;
type RpcRequest = {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
};

class BridgeError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

function safeEnvironment(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

function settingsPath(): string {
  return path.join(app.getPath('userData'), SETTINGS_FILE);
}

async function loadStoredApiKey(): Promise<void> {
  storedApiKey = undefined;
  if (!safeStorage.isEncryptionAvailable()) return;

  try {
    const raw = JSON.parse(await readFile(settingsPath(), 'utf8')) as { deepseekApiKey?: unknown };
    if (typeof raw.deepseekApiKey !== 'string') return;
    const value = safeStorage.decryptString(Buffer.from(raw.deepseekApiKey, 'base64')).trim();
    if (value) storedApiKey = value;
  } catch {
    storedApiKey = undefined;
  }
}

function apiKeyStatus(): {
  configured: boolean;
  source: 'environment' | 'secure-storage' | 'none';
  stored: boolean;
  storage_available: boolean;
} {
  const environmentConfigured = Boolean(env[API_KEY_ENV]?.trim());
  const stored = Boolean(storedApiKey);
  return {
    configured: environmentConfigured || stored,
    source: environmentConfigured ? 'environment' : stored ? 'secure-storage' : 'none',
    stored,
    storage_available: safeStorage.isEncryptionAvailable(),
  };
}

function agentEnvironment(): Record<string, string> {
  const environment = safeEnvironment();
  if (!environment[API_KEY_ENV]?.trim() && storedApiKey) environment[API_KEY_ENV] = storedApiKey;
  return environment;
}

async function saveApiKey(value: string): Promise<void> {
  const apiKey = value.trim();
  if (!apiKey || apiKey.length > API_KEY_LIMIT) {
    throw new Error(`api_key must be a non-empty string of at most ${API_KEY_LIMIT} characters`);
  }
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure credential storage is unavailable');

  const encrypted = safeStorage.encryptString(apiKey).toString('base64');
  const file = settingsPath();
  await writeFile(file, `${JSON.stringify({ deepseekApiKey: encrypted })}\n`, { mode: 0o600 });
  await chmod(file, 0o600);
  storedApiKey = apiKey;
}

async function clearApiKey(): Promise<void> {
  await unlink(settingsPath()).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  storedApiKey = undefined;
}

function validSize(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 500;
}

function validSshHost(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,254}$/.test(value);
}

function send(window: BrowserWindow, channel: string, ...args: unknown[]): void {
  if (!window.isDestroyed()) window.webContents.send(channel, ...args);
}

function broadcast(channel: string, ...args: unknown[]): void {
  if (mainWindow) send(mainWindow, channel, ...args);
}

function sendAgentStatus(state: string, message: string, runId: number | null = null): void {
  broadcast('agent:status', { state, message, run_id: runId });
}

function showWindow(window: BrowserWindow): void {
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function sessionFor(event: IpcMainEvent): Session | undefined {
  const session = activeSessionId ? sessions.get(activeSessionId) : undefined;
  return session?.window.webContents.id === event.sender.id ? session : undefined;
}

function sessionId(host?: string): string {
  return host ? `ssh:${host}` : 'local';
}

function findSession(id: string): Session | undefined {
  return sessions.get(id);
}

function sessionInfo(session: Session): Record<string, unknown> {
  return {
    id: session.id,
    label: session.host ?? 'Local',
    host: session.host ?? null,
    active: activeSessionId === session.id,
  };
}

function sessionView(session: Session): Record<string, unknown> {
  return { ...sessionInfo(session), data: session.output };
}

function rpcParams(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new BridgeError(-32602, 'params must be an object');
  }
  return value as Record<string, unknown>;
}

function requestedSession(params: Record<string, unknown>): Session {
  const requestedId = params.session_id;
  if (requestedId !== undefined && typeof requestedId !== 'string') {
    throw new BridgeError(-32602, 'session_id must be a string');
  }

  const id = requestedId ?? activeSessionId;
  if (!id) throw new BridgeError(-32001, 'No active terminal session');

  const session = findSession(id);
  if (!session) throw new BridgeError(-32004, 'Terminal session not found');
  return session;
}

function selectSession(session: Session): void {
  activeSessionId = session.id;
  session.window.setTitle(session.host ?? 'Local');
  send(session.window, 'terminal:session', sessionView(session));
}

function spawnSession(host?: string): Session {
  if (!mainWindow || mainWindow.isDestroyed()) throw new Error('Termore window is not available');
  const window = mainWindow;

  const id = sessionId(host);
  const existing = sessions.get(id);
  if (existing) {
    selectSession(existing);
    return existing;
  }

  const terminal = pty.spawn(host ? 'ssh' : shellCommand(), host ? [host] : [], {
    name: 'xterm-256color',
    cols: 80,
    rows: 24,
    cwd: homedir(),
    env: safeEnvironment(),
  });
  const session: Session = {
    id,
    window,
    pty: terminal,
    host,
    output: '',
  };
  sessions.set(session.id, session);
  selectSession(session);

  terminal.onData((data) => {
    const current = sessions.get(id);
    if (current?.pty === terminal) current.output = `${current.output}${data}`.slice(-OUTPUT_LIMIT);
    if (activeSessionId === id) send(session.window, 'terminal:data', data);
  });
  terminal.onExit(({ exitCode }) => {
    if (sessions.get(id)?.pty !== terminal) return;
    sessions.delete(id);
    if (activeSessionId !== id) return;

    send(session.window, 'terminal:exit', exitCode);
    const fallback = sessions.get('local') ?? sessions.values().next().value;
    activeSessionId = undefined;
    if (fallback) selectSession(fallback);
  });
  return session;
}

function shellCommand(): string {
  return env.SHELL ?? (platform === 'darwin' ? '/bin/zsh' : '/bin/sh');
}

function createMainWindow(initialHost?: string): BrowserWindow {
  const window = new BrowserWindow({
    title: 'Local',
    width: 1200,
    height: 760,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });
  mainWindow = window;

  window.webContents.once('did-finish-load', () => {
    spawnSession();
    if (initialHost) spawnSession(initialHost);
  });
  void window.loadFile(path.join(app.getAppPath(), 'src/renderer/index.html'));
  window.on('closed', () => {
    for (const session of sessions.values()) session.pty.kill();
    sessions.clear();
    if (mainWindow === window) mainWindow = undefined;
    activeSessionId = undefined;
  });

  return window;
}

function openLocalWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    showWindow(mainWindow);
    spawnSession();
    return;
  }

  createMainWindow();
}

function openSshWindow(host: string): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    showWindow(mainWindow);
    spawnSession(host);
    return;
  }

  createMainWindow(host);
}

function parseSshHosts(config: string): string[] {
  return sshHostConfigs(config).map((entry) => entry.alias);
}

function cleanSshLine(line: string): string {
  return line.replace(/\s+#.*$/, '').trim();
}

function unquoteSshValue(value: string): string {
  if (value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\([\\"])/g, '$1');
  }
  return value;
}

function sshConfigBlocks(config: string): { lines: string[]; blocks: SshConfigBlock[] } {
  const lines = config.split(/\r?\n/);
  const blocks: SshConfigBlock[] = [];
  let start = -1;

  for (let index = 0; index < lines.length; index += 1) {
    const match = /^Host\s+(.+)$/i.exec(cleanSshLine(lines[index]));
    if (!match) continue;

    if (start >= 0) {
      const blockLines = lines.slice(start, index);
      blocks.push({
        start,
        end: index,
        hosts: cleanSshLine(lines[start]).replace(/^Host\s+/i, '').split(/\s+/).filter(Boolean),
        lines: blockLines,
      });
    }
    start = index;
  }

  if (start >= 0) {
    blocks.push({
      start,
      end: lines.length,
      hosts: cleanSshLine(lines[start]).replace(/^Host\s+/i, '').split(/\s+/).filter(Boolean),
      lines: lines.slice(start),
    });
  }

  return { lines, blocks };
}

function sshDirective(lines: string[], name: string): string | undefined {
  const pattern = new RegExp(`^${name}\\s+(.+)$`, 'i');
  for (const rawLine of lines) {
    const line = name.toLowerCase() === 'remotecommand' ? rawLine.trim() : cleanSshLine(rawLine);
    const match = pattern.exec(line);
    if (match) return unquoteSshValue(match[1].trim());
  }
  return undefined;
}

function sshHostConfigs(config: string): SshHostConfig[] {
  const { blocks } = sshConfigBlocks(config);
  const entries: SshHostConfig[] = [];

  for (const block of blocks) {
    const aliases = block.hosts.filter((host) => host && !/[*!?]/.test(host));
    const hostname = sshDirective(block.lines.slice(1), 'HostName') ?? '';
    const user = sshDirective(block.lines.slice(1), 'User') ?? '';
    const rawPort = sshDirective(block.lines.slice(1), 'Port');
    const parsedPort = rawPort ? Number(rawPort) : NaN;
    const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : null;
    const identityFile = sshDirective(block.lines.slice(1), 'IdentityFile') ?? '';
    const remoteCommand = sshDirective(block.lines.slice(1), 'RemoteCommand') ?? '';

    for (const alias of aliases) entries.push({ alias, hostname, user, port, identityFile, remoteCommand });
  }

  return entries.sort((left, right) => left.alias.localeCompare(right.alias));
}

function normalizedSshValue(value: unknown, field: string, maxLength: number, required: boolean): string {
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  const normalized = value.trim();
  if (required && !normalized) throw new Error(`${field} is required`);
  if (normalized.length > maxLength || /[\r\n]/.test(normalized)) throw new Error(`${field} is invalid`);
  return normalized;
}

function normalizeSshHostConfig(value: unknown): SshHostConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('SSH config must be an object');
  const raw = value as Record<string, unknown>;
  const alias = normalizedSshValue(raw.alias, 'alias', 255, true);
  if (!validSshHost(alias)) throw new Error('alias contains unsupported characters');

  const hostname = normalizedSshValue(raw.hostname, 'hostname', 255, true);
  if (/\s|#/.test(hostname)) throw new Error('hostname contains unsupported characters');
  const user = normalizedSshValue(raw.user ?? '', 'user', 128, false);
  if (/\s|#/.test(user)) throw new Error('user contains unsupported characters');
  const identityFile = normalizedSshValue(raw.identityFile ?? '', 'identityFile', 1024, false);
  const remoteCommand = normalizedSshValue(raw.remoteCommand ?? '', 'remoteCommand', 4096, false);

  let port: number | null = null;
  if (raw.port !== null && raw.port !== undefined && raw.port !== '') {
    const parsedPort = typeof raw.port === 'number' ? raw.port : Number(raw.port);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) throw new Error('port must be between 1 and 65535');
    port = parsedPort;
  }

  return { alias, hostname, user, port, identityFile, remoteCommand };
}

function renderSshValue(value: string): string {
  return /^[^\s#"]+$/.test(value) ? value : `"${value.replace(/([\\"])/g, '\\$1')}"`;
}

function renderSshBlock(entry: SshHostConfig, header = `Host ${entry.alias}`): string[] {
  return [
    header,
    `  HostName ${renderSshValue(entry.hostname)}`,
    ...(entry.user ? [`  User ${renderSshValue(entry.user)}`] : []),
    ...(entry.port ? [`  Port ${entry.port}`] : []),
    ...(entry.identityFile ? [`  IdentityFile ${renderSshValue(entry.identityFile)}`] : []),
    ...(entry.remoteCommand ? [`  RemoteCommand ${entry.remoteCommand}`] : []),
  ];
}

function rewriteSshBlock(lines: string[], entry: SshHostConfig, header: string): string[] {
  const preserved = lines.slice(1).filter((line) => !/^\s*(HostName|User|Port|IdentityFile|RemoteCommand)\s+/i.test(cleanSshLine(line)));
  return [...renderSshBlock(entry, header), ...preserved];
}

function updateSshConfig(config: string, entry: SshHostConfig): string {
  const { lines, blocks } = sshConfigBlocks(config);
  const block = blocks.find((candidate) => candidate.hosts.includes(entry.alias));
  if (!block) {
    const prefix = config.length === 0 || config.endsWith('\n') ? config : `${config}\n`;
    return `${prefix}${renderSshBlock(entry).join('\n')}\n`;
  }

  const remainingHosts = block.hosts.filter((host) => host !== entry.alias);
  const replacement = remainingHosts.length === 0
    ? rewriteSshBlock(block.lines, entry, block.lines[0])
    : [
        ...rewriteSshBlock(block.lines, entry, `Host ${entry.alias}`),
        '',
        `${block.lines[0].replace(/^\s*Host\s+.+$/i, `Host ${remainingHosts.join(' ')}`)}`,
        ...block.lines.slice(1),
      ];
  lines.splice(block.start, block.end - block.start, ...replacement);
  return lines.join('\n');
}

async function sshConfigText(): Promise<string> {
  try {
    return await readFile(path.join(homedir(), '.ssh', 'config'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

async function writeSshConfig(config: string): Promise<void> {
  const directory = path.join(homedir(), '.ssh');
  const file = path.join(directory, 'config');
  const temporary = `${file}.termore-${process.pid}-${Date.now()}`;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  try {
    await writeFile(temporary, config, { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, file);
    await chmod(file, 0o600);
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

function createInitialWindow(): void {
  openLocalWindow();
}

function rpcId(value: unknown): RpcId {
  return typeof value === 'string' || typeof value === 'number' || value === null ? value : null;
}

function rpcResponse(socket: Socket, response: Record<string, unknown>): void {
  if (!socket.destroyed) socket.write(`${JSON.stringify(response)}\n`);
}

function inputPreview(data: string): string {
  return data.replace(/\r/g, '\\r').replace(/\n/g, '\\n').slice(0, 200);
}

async function approve(session: Session, action: string, detail: string): Promise<boolean> {
  if (session.window.isDestroyed()) return false;

  const result = await dialog.showMessageBox(session.window, {
    type: 'warning',
    title: 'Termore approval required',
    message: `${action} terminal session "${session.host ?? 'Local'}"?`,
    detail,
    buttons: ['Cancel', 'Allow'],
    defaultId: 0,
    cancelId: 0,
  });
  return result.response === 1;
}

function activitySessionId(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const sessionId = (value as { session_id?: unknown }).session_id;
  return typeof sessionId === 'string' ? sessionId : undefined;
}

function activitySummary(method: string, value: unknown): string {
  if (method === 'terminal.list' && Array.isArray(value)) {
    return `${value.length} session${value.length === 1 ? '' : 's'}`;
  }

  if (method === 'terminal.read' && value && typeof value === 'object' && !Array.isArray(value)) {
    const data = (value as { data?: unknown }).data;
    if (typeof data === 'string') return `Read ${data.length} characters`;
  }

  if ((method === 'terminal.send' || method === 'terminal.interrupt') && value && typeof value === 'object' && !Array.isArray(value)) {
    return (value as { approved?: unknown }).approved === true ? 'Approved' : 'Canceled';
  }

  return 'Completed';
}

function startAgentTask(task: string): { run_id: number } {
  if (agentProcess) throw new Error('An Agent task is already running');

  const runId = nextAgentRunId++;
  const profile = env.TERMORE_DSH_PROFILE ?? 'termore-dev';
  const command = env.TERMORE_DSH_BIN ?? 'pnpm';
  const args = env.TERMORE_DSH_BIN
    ? ['--profile', profile, task]
    : ['dlx', '@deepseek-ai/dsh', '--profile', profile, task];
  const child = spawn(command, args, {
    cwd: app.getAppPath(),
    env: agentEnvironment(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  agentProcess = child;

  let output = '';
  let errorOutput = '';
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    output = `${output}${chunk}`.slice(-OUTPUT_LIMIT);
  });
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    errorOutput = `${errorOutput}${chunk}`.slice(-OUTPUT_LIMIT);
  });
  child.on('error', (error) => {
    errorOutput = `${errorOutput}${error.message}`.slice(-OUTPUT_LIMIT);
  });
  child.on('close', (code, signal) => {
    if (agentProcess !== child) return;
    agentProcess = undefined;

    if (code === 0) {
      if (output.trim()) {
        broadcast('agent:message', { role: 'assistant', text: output.trim(), run_id: runId });
      }
      sendAgentStatus('idle', 'Completed', runId);
      return;
    }

    if (signal) {
      sendAgentStatus('idle', 'Stopped', runId);
      return;
    }

    const message = errorOutput.trim() || `DSH exited with code ${code ?? 'unknown'}`;
    broadcast('agent:message', { role: 'error', text: message, run_id: runId });
    sendAgentStatus('error', 'Failed', runId);
  });

  sendAgentStatus('running', 'Running', runId);
  return { run_id: runId };
}

function stopAgentTask(): void {
  if (!agentProcess) return;
  sendAgentStatus('stopping', 'Stopping');
  agentProcess.kill();
}

async function dispatchRpc(method: string, rawParams: unknown): Promise<unknown> {
  const params = rpcParams(rawParams);

  switch (method) {
    case 'terminal.list':
      return [...sessions.values()].map(sessionInfo);
    case 'terminal.active': {
      const session = activeSessionId ? findSession(activeSessionId) : undefined;
      return session ? sessionInfo(session) : null;
    }
    case 'terminal.read': {
      const session = requestedSession(params);
      const limit = params.limit ?? OUTPUT_LIMIT;
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > OUTPUT_LIMIT) {
        throw new BridgeError(-32602, `limit must be an integer between 1 and ${OUTPUT_LIMIT}`);
      }
      return { session_id: session.id, data: session.output.slice(-limit) };
    }
    case 'terminal.send': {
      const session = requestedSession(params);
      const data = params.data;
      if (typeof data !== 'string' || data.length > OUTPUT_LIMIT) {
        throw new BridgeError(-32602, `data must be a string of at most ${OUTPUT_LIMIT} characters`);
      }
      const allowed = await approve(session, 'Send input to', inputPreview(data));
      if (allowed) session.pty.write(data);
      return { session_id: session.id, approved: allowed };
    }
    case 'terminal.interrupt': {
      const session = requestedSession(params);
      const allowed = await approve(session, 'Interrupt', 'Send Ctrl-C to the PTY.');
      if (allowed) session.pty.write('\u0003');
      return { session_id: session.id, approved: allowed };
    }
    default:
      throw new BridgeError(-32601, 'Method not found');
  }
}

async function handleRpcLine(socket: Socket, line: string): Promise<void> {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    rpcResponse(socket, {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Invalid JSON' },
    });
    return;
  }

  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    rpcResponse(socket, {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    });
    return;
  }

  const request = value as RpcRequest;
  const id = rpcId(request.id);
  if (request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    rpcResponse(socket, {
      jsonrpc: '2.0',
      id,
      error: { code: -32600, message: 'Invalid Request' },
    });
    return;
  }

  const activityId = nextAgentActivityId++;
  broadcast('agent:activity', {
    id: activityId,
    method: request.method,
    state: 'running',
    session_id: activitySessionId(request.params) ?? null,
  });

  try {
    const result = await dispatchRpc(request.method, request.params);
    broadcast('agent:activity', {
      id: activityId,
      method: request.method,
      state: 'completed',
      session_id: activitySessionId(request.params) ?? null,
      summary: activitySummary(request.method, result),
    });
    rpcResponse(socket, { jsonrpc: '2.0', id, result });
  } catch (error) {
    const bridgeError = error instanceof BridgeError ? error : new BridgeError(-32000, 'Internal error');
    broadcast('agent:activity', {
      id: activityId,
      method: request.method,
      state: 'failed',
      session_id: activitySessionId(request.params) ?? null,
      summary: bridgeError.message,
    });
    rpcResponse(socket, {
      jsonrpc: '2.0',
      id,
      error: { code: bridgeError.code, message: bridgeError.message },
    });
  }
}

async function startBridge(): Promise<void> {
  const socketPath = path.join(app.getPath('userData'), 'termore.sock');
  bridgeSocketPath = socketPath;
  await unlink(socketPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });

  const server = createServer((socket) => {
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_RPC_LINE) {
        socket.destroy();
        return;
      }

      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) void handleRpcLine(socket, line);
        newline = buffer.indexOf('\n');
      }
    });
    socket.on('error', () => undefined);
  });
  bridgeServer = server;

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(socketPath);
  });
  await chmod(socketPath, 0o600);
  server.on('error', () => undefined);
}

ipcMain.handle('ssh:list', async () => {
  return parseSshHosts(await sshConfigText());
});

ipcMain.handle('ssh:config:list', async () => sshHostConfigs(await sshConfigText()));

ipcMain.handle('ssh:config:save', async (_event, value: unknown) => {
  const entry = normalizeSshHostConfig(value);
  const updated = updateSshConfig(await sshConfigText(), entry);
  await writeSshConfig(updated);
  return sshHostConfigs(updated);
});

ipcMain.handle('api-key:status', () => apiKeyStatus());

ipcMain.handle('api-key:set', async (_event, value: unknown) => {
  if (typeof value !== 'string') throw new Error('api_key must be a string');
  await saveApiKey(value);
  return apiKeyStatus();
});

ipcMain.handle('api-key:clear', async () => {
  await clearApiKey();
  return apiKeyStatus();
});

ipcMain.on('terminal:write', (event, data: unknown) => {
  const session = sessionFor(event);
  if (session && typeof data === 'string' && data.length <= 65536) session.pty.write(data);
});

ipcMain.on('terminal:resize', (event, size: unknown) => {
  const session = sessionFor(event);
  if (!session || !size || typeof size !== 'object') return;

  const { cols, rows } = size as { cols?: unknown; rows?: unknown };
  if (validSize(cols) && validSize(rows)) session.pty.resize(cols, rows);
});

ipcMain.on('terminal:local', () => openLocalWindow());

ipcMain.on('terminal:ssh', (_event, host: unknown) => {
  if (validSshHost(host)) openSshWindow(host);
});

ipcMain.handle('agent:run', (_event, rawTask: unknown) => {
  if (typeof rawTask !== 'string' || rawTask.trim().length === 0 || rawTask.length > AGENT_TASK_LIMIT) {
    throw new Error(`task must be a non-empty string of at most ${AGENT_TASK_LIMIT} characters`);
  }
  return startAgentTask(rawTask.trim());
});

ipcMain.on('agent:stop', stopAgentTask);

app.whenReady().then(async () => {
  await loadStoredApiKey();
  await startBridge();
  createInitialWindow();
});
app.on('activate', openLocalWindow);
app.on('before-quit', () => {
  agentProcess?.kill();
  for (const session of sessions.values()) session.pty.kill();
  bridgeServer?.close();
  if (bridgeSocketPath) void unlink(bridgeSocketPath).catch(() => undefined);
});
app.on('window-all-closed', () => {
  if (platform !== 'darwin') app.quit();
});
