import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';

type DataListener = (data: string) => void;
type ExitListener = (code: number) => void;
type SessionListener = (session: {
  id: string;
  label: string;
  host: string | null;
  active: boolean;
  data: string;
}) => void;
type AgentStatus = { state: string; message: string; run_id: number | null };
type AgentMessage = { role: 'assistant' | 'error'; text: string; run_id: number };
type AgentActivity = {
  id: number;
  method: string;
  state: 'running' | 'completed' | 'failed';
  session_id: string | null;
  summary?: string;
};
type ApiKeyStatus = {
  configured: boolean;
  source: 'environment' | 'secure-storage' | 'none';
  stored: boolean;
  storage_available: boolean;
};
type SshHostConfig = {
  alias: string;
  hostname: string;
  user: string;
  port: number | null;
  identityFile: string;
  remoteCommand: string;
};

function subscribe<T>(channel: string, callback: (value: T) => void): () => void {
  const listener = (_event: IpcRendererEvent, value: T) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('termore', {
  onData: (callback: DataListener) => subscribe<string>('terminal:data', callback),
  onExit: (callback: ExitListener) => subscribe<number>('terminal:exit', callback),
  onSession: (callback: SessionListener) => subscribe<Parameters<SessionListener>[0]>('terminal:session', callback),
  onAgentStatus: (callback: (status: AgentStatus) => void) => subscribe<AgentStatus>('agent:status', callback),
  onAgentMessage: (callback: (message: AgentMessage) => void) => subscribe<AgentMessage>('agent:message', callback),
  onAgentActivity: (callback: (activity: AgentActivity) => void) => subscribe<AgentActivity>('agent:activity', callback),
  runAgent: (task: string): Promise<{ run_id: number }> => ipcRenderer.invoke('agent:run', task),
  stopAgent: () => ipcRenderer.send('agent:stop'),
  listSshHosts: (): Promise<string[]> => ipcRenderer.invoke('ssh:list'),
  listSshConfigs: (): Promise<SshHostConfig[]> => ipcRenderer.invoke('ssh:config:list'),
  saveSshConfig: (value: SshHostConfig): Promise<SshHostConfig[]> => ipcRenderer.invoke('ssh:config:save', value),
  apiKeyStatus: (): Promise<ApiKeyStatus> => ipcRenderer.invoke('api-key:status'),
  setApiKey: (value: string): Promise<ApiKeyStatus> => ipcRenderer.invoke('api-key:set', value),
  clearApiKey: (): Promise<ApiKeyStatus> => ipcRenderer.invoke('api-key:clear'),
  local: () => ipcRenderer.send('terminal:local'),
  ssh: (host: string) => ipcRenderer.send('terminal:ssh', host),
  write: (data: string) => ipcRenderer.send('terminal:write', data),
  resize: (cols: number, rows: number) => ipcRenderer.send('terminal:resize', { cols, rows }),
});
