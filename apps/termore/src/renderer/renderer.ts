import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';

type AgentStatus = { state: string; message: string; run_id: number | null };
type AgentMessage = { role: 'assistant' | 'error'; text: string; run_id: number };
type AgentActivity = {
  id: number;
  method: string;
  state: 'running' | 'completed' | 'failed';
  session_id: string | null;
  summary?: string;
};
type SessionView = {
  id: string;
  label: string;
  host: string | null;
  active: boolean;
  data: string;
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
type SettingsTab = 'api' | 'ssh' | 'ui';

declare global {
  interface Window {
    termore: {
      onData(callback: (data: string) => void): () => void;
      onExit(callback: (code: number) => void): () => void;
      onSession(callback: (session: SessionView) => void): () => void;
      onAgentStatus(callback: (status: AgentStatus) => void): () => void;
      onAgentMessage(callback: (message: AgentMessage) => void): () => void;
      onAgentActivity(callback: (activity: AgentActivity) => void): () => void;
      runAgent(task: string): Promise<{ run_id: number }>;
      stopAgent(): void;
      listSshHosts(): Promise<string[]>;
      listSshConfigs(): Promise<SshHostConfig[]>;
      saveSshConfig(value: SshHostConfig): Promise<SshHostConfig[]>;
      apiKeyStatus(): Promise<ApiKeyStatus>;
      setApiKey(value: string): Promise<ApiKeyStatus>;
      clearApiKey(): Promise<ApiKeyStatus>;
      local(): void;
      ssh(host: string): void;
      write(data: string): void;
      resize(cols: number, rows: number): void;
    };
  }
}

const container = document.querySelector<HTMLDivElement>('#terminal');
const localButton = document.querySelector<HTMLButtonElement>('#local');
const sshRefreshButton = document.querySelector<HTMLButtonElement>('#ssh-refresh');
const hostList = document.querySelector<HTMLDivElement>('#ssh-hosts');
const message = document.querySelector<HTMLDivElement>('#message');
const settingsButton = document.querySelector<HTMLButtonElement>('#settings');
const settingsDialog = document.querySelector<HTMLDialogElement>('#settings-dialog');
const settingsClose = document.querySelector<HTMLButtonElement>('#settings-close');
const apiKeyForm = document.querySelector<HTMLFormElement>('#api-key-form');
const apiKeyInput = document.querySelector<HTMLInputElement>('#api-key');
const apiKeyStatus = document.querySelector<HTMLDivElement>('#api-key-status');
const apiKeyBadge = document.querySelector<HTMLSpanElement>('#api-key-badge');
const apiKeySave = document.querySelector<HTMLButtonElement>('#api-key-save');
const apiKeyClear = document.querySelector<HTMLButtonElement>('#api-key-clear');
const sshConfigForm = document.querySelector<HTMLFormElement>('#ssh-config-form');
const sshConfigSelect = document.querySelector<HTMLSelectElement>('#ssh-config-select');
const sshAlias = document.querySelector<HTMLInputElement>('#ssh-alias');
const sshHostname = document.querySelector<HTMLInputElement>('#ssh-hostname');
const sshUser = document.querySelector<HTMLInputElement>('#ssh-user');
const sshPort = document.querySelector<HTMLInputElement>('#ssh-port');
const sshIdentityFile = document.querySelector<HTMLInputElement>('#ssh-identity-file');
const sshRemoteCommand = document.querySelector<HTMLInputElement>('#ssh-remote-command');
const sshNew = document.querySelector<HTMLButtonElement>('#ssh-new');
const sshConfigSave = document.querySelector<HTMLButtonElement>('#ssh-config-save');
const sshConfigStatus = document.querySelector<HTMLDivElement>('#ssh-config-status');
const uiConfigForm = document.querySelector<HTMLFormElement>('#ui-config-form');
const uiFontSize = document.querySelector<HTMLInputElement>('#ui-font-size');
const uiAgentWidth = document.querySelector<HTMLInputElement>('#ui-agent-width');
const uiConfigStatus = document.querySelector<HTMLDivElement>('#ui-config-status');
const settingsTabButtons = [...document.querySelectorAll<HTMLButtonElement>('[data-settings-tab]')];
const settingsPanels = {
  api: document.querySelector<HTMLElement>('#settings-panel-api'),
  ssh: document.querySelector<HTMLElement>('#settings-panel-ssh'),
  ui: document.querySelector<HTMLElement>('#settings-panel-ui'),
};
const agentPanel = document.querySelector<HTMLElement>('#agent-panel');
const agentResizer = document.querySelector<HTMLDivElement>('#agent-resizer');
const agentStatus = document.querySelector<HTMLElement>('#agent-status');
const agentFeed = document.querySelector<HTMLDivElement>('#agent-feed');
const agentEmpty = document.querySelector<HTMLDivElement>('#agent-empty');
const agentForm = document.querySelector<HTMLFormElement>('#agent-form');
const agentInput = document.querySelector<HTMLTextAreaElement>('#agent-input');
const agentSubmit = document.querySelector<HTMLButtonElement>('#agent-submit');
const agentStop = document.querySelector<HTMLButtonElement>('#agent-stop');
const agentClear = document.querySelector<HTMLButtonElement>('#agent-clear');
if (!container || !agentPanel || !agentResizer) throw new Error('Renderer layout elements not found');
if (!localButton || !sshRefreshButton || !hostList || !message || !settingsButton) throw new Error('Sidebar elements not found');
if (!settingsDialog || !settingsClose || !apiKeyForm || !apiKeyInput || !apiKeyStatus || !apiKeyBadge || !apiKeySave || !apiKeyClear) {
  throw new Error('Settings elements not found');
}
if (!sshConfigForm || !sshConfigSelect || !sshAlias || !sshHostname || !sshUser || !sshPort || !sshIdentityFile || !sshRemoteCommand || !sshNew || !sshConfigSave || !sshConfigStatus) {
  throw new Error('SSH settings elements not found');
}
if (!uiConfigForm || !uiFontSize || !uiAgentWidth || !uiConfigStatus || settingsTabButtons.length === 0 || !settingsPanels.api || !settingsPanels.ssh || !settingsPanels.ui) {
  throw new Error('UI settings elements not found');
}
if (!agentStatus || !agentFeed || !agentEmpty || !agentForm || !agentInput || !agentSubmit || !agentStop || !agentClear) {
  throw new Error('Agent elements not found');
}
const agentPanelElement = agentPanel;
const agentResizerElement = agentResizer;
const hostContainer = hostList;
const agentStatusElement = agentStatus;
const agentFeedElement = agentFeed;
const agentEmptyElement = agentEmpty;
const agentFormElement = agentForm;
const agentInputElement = agentInput;
const agentSubmitElement = agentSubmit;
const agentStopElement = agentStop;
const agentClearElement = agentClear;
const sshRefreshButtonElement = sshRefreshButton;
const messageElement = message;
const settingsDialogElement = settingsDialog;
const settingsCloseElement = settingsClose;
const apiKeyFormElement = apiKeyForm;
const apiKeyInputElement = apiKeyInput;
const apiKeyStatusElement = apiKeyStatus;
const apiKeyBadgeElement = apiKeyBadge;
const apiKeySaveElement = apiKeySave;
const apiKeyClearElement = apiKeyClear;
const sshConfigFormElement = sshConfigForm;
const sshConfigSelectElement = sshConfigSelect;
const sshAliasElement = sshAlias;
const sshHostnameElement = sshHostname;
const sshUserElement = sshUser;
const sshPortElement = sshPort;
const sshIdentityFileElement = sshIdentityFile;
const sshRemoteCommandElement = sshRemoteCommand;
const sshNewElement = sshNew;
const sshConfigSaveElement = sshConfigSave;
const sshConfigStatusElement = sshConfigStatus;
const uiConfigFormElement = uiConfigForm;
const uiFontSizeElement = uiFontSize;
const uiAgentWidthElement = uiAgentWidth;
const uiConfigStatusElement = uiConfigStatus;
const settingsPanelElements = settingsPanels as Record<SettingsTab, HTMLElement>;

const MIN_AGENT_WIDTH = 240;
const MAX_AGENT_WIDTH = 520;

function setAgentWidth(value: number): void {
  const maxWidth = Math.min(MAX_AGENT_WIDTH, Math.max(MIN_AGENT_WIDTH, window.innerWidth - 320));
  const width = Math.round(Math.min(maxWidth, Math.max(MIN_AGENT_WIDTH, value)));
  agentPanelElement.style.flexBasis = `${width}px`;
  agentResizerElement.setAttribute('aria-valuenow', String(width));
}

function setSettingsTab(tab: SettingsTab): void {
  settingsTabButtons.forEach((button) => {
    const selected = button.dataset.settingsTab === tab;
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
  });
  (Object.keys(settingsPanelElements) as SettingsTab[]).forEach((name) => {
    settingsPanelElements[name].hidden = name !== tab;
  });
}

settingsTabButtons.forEach((button) => {
  button.addEventListener('click', () => {
    const tab = button.dataset.settingsTab;
    if (tab === 'api' || tab === 'ssh' || tab === 'ui') setSettingsTab(tab);
  });
});

let resizing = false;
let resizeStartX = 0;
let resizeStartWidth = 0;

agentResizerElement.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return;
  stopResizing();
  resizing = true;
  resizeStartX = event.clientX;
  resizeStartWidth = agentPanelElement.getBoundingClientRect().width;
  agentResizerElement.setPointerCapture(event.pointerId);
  agentResizerElement.classList.add('dragging');
  document.body.style.cursor = 'col-resize';
  document.body.style.userSelect = 'none';
});

window.addEventListener('pointermove', (event) => {
  if (resizing) setAgentWidth(resizeStartWidth - (event.clientX - resizeStartX));
});

function stopResizing(pointerId?: number): void {
  if (!resizing) return;
  resizing = false;
  if (pointerId !== undefined && agentResizerElement.hasPointerCapture(pointerId)) {
    agentResizerElement.releasePointerCapture(pointerId);
  }
  agentResizerElement.classList.remove('dragging');
  document.body.style.cursor = '';
  document.body.style.userSelect = '';
}

window.addEventListener('pointerup', (event) => stopResizing(event.pointerId));
window.addEventListener('pointercancel', (event) => stopResizing(event.pointerId));
window.addEventListener('blur', () => stopResizing());
agentResizerElement.addEventListener('keydown', (event) => {
  const currentWidth = agentPanelElement.getBoundingClientRect().width;
  if (event.key === 'ArrowLeft') {
    event.preventDefault();
    setAgentWidth(currentWidth + 16);
  } else if (event.key === 'ArrowRight') {
    event.preventDefault();
    setAgentWidth(currentWidth - 16);
  } else if (event.key === 'Home') {
    event.preventDefault();
    setAgentWidth(MIN_AGENT_WIDTH);
  } else if (event.key === 'End') {
    event.preventDefault();
    setAgentWidth(MAX_AGENT_WIDTH);
  }
});

const activityElements = new Map<number, HTMLDivElement>();

function showAgentFeed(): void {
  agentEmptyElement.hidden = true;
}

function appendAgentMessage(role: 'user' | 'assistant' | 'error', text: string): void {
  showAgentFeed();
  const element = document.createElement('div');
  element.className = `agent-message ${role}`;
  element.textContent = text;
  agentFeedElement.append(element);
  agentFeedElement.parentElement?.scrollTo(0, agentFeedElement.parentElement.scrollHeight);
}

function updateAgentActivity(activity: AgentActivity): void {
  showAgentFeed();
  let element = activityElements.get(activity.id);
  if (!element) {
    element = document.createElement('div');
    element.className = 'agent-activity';
    activityElements.set(activity.id, element);
    agentFeedElement.append(element);
  }

  element.classList.toggle('failed', activity.state === 'failed');
  const toolName = activity.method.replace(/^terminal\./, 'terminal_');
  element.textContent = `${toolName} · ${activity.state}${activity.summary ? ` · ${activity.summary}` : ''}`;
}

function updateAgentStatus(status: AgentStatus): void {
  agentStatusElement.dataset.state = status.state;
  agentStatusElement.textContent = status.message;
  const running = status.state === 'running' || status.state === 'stopping';
  agentInputElement.disabled = running;
  agentSubmitElement.hidden = running;
  agentStopElement.hidden = !running;
  agentClearElement.disabled = running;
}

function clearAgentView(): void {
  agentFeedElement.replaceChildren();
  activityElements.clear();
  agentEmptyElement.hidden = false;
  updateAgentStatus({ state: 'idle', message: 'Idle', run_id: null });
}

agentFormElement.addEventListener('submit', async (event) => {
  event.preventDefault();
  const task = agentInputElement.value.trim();
  if (!task || agentInputElement.disabled) return;

  appendAgentMessage('user', task);
  agentInputElement.value = '';
  updateAgentStatus({ state: 'running', message: 'Starting', run_id: null });
  try {
    await window.termore.runAgent(task);
  } catch (error) {
    appendAgentMessage('error', error instanceof Error ? error.message : 'Could not start the Agent');
    updateAgentStatus({ state: 'error', message: 'Failed', run_id: null });
  }
});

agentInputElement.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    agentFormElement.requestSubmit();
  }
});

agentStopElement.addEventListener('click', () => window.termore.stopAgent());
agentClearElement.addEventListener('click', clearAgentView);
window.termore.onAgentStatus(updateAgentStatus);
window.termore.onAgentMessage((message) => appendAgentMessage(message.role, message.text));
window.termore.onAgentActivity(updateAgentActivity);

function updateApiKeyStatus(status: ApiKeyStatus, notice?: string): void {
  apiKeyStatusElement.dataset.state = status.configured ? 'configured' : 'missing';
  apiKeyBadgeElement.dataset.state = status.configured ? 'configured' : 'missing';
  apiKeyBadgeElement.textContent = status.configured ? 'Configured' : 'Not set';
  apiKeyStatusElement.textContent = notice ?? (
    status.source === 'environment'
      ? 'Configured — DEEPSEEK_API_KEY is set in the launch environment.'
      : status.source === 'secure-storage'
        ? 'Configured — key is already filled in encrypted local storage.'
        : status.storage_available
          ? 'Not set.'
          : 'Not set. Secure storage is unavailable on this system.'
  );
  apiKeyClearElement.disabled = !status.stored;
  apiKeyInputElement.placeholder = status.stored ? 'Enter a new key to replace the saved key' : 'DeepSeek API key';
}

async function refreshApiKeyStatus(notice?: string): Promise<void> {
  try {
    updateApiKeyStatus(await window.termore.apiKeyStatus(), notice);
  } catch {
    updateApiKeyStatus({ configured: false, source: 'none', stored: false, storage_available: false }, 'Could not read API key status.');
  }
}

let sshConfigs: SshHostConfig[] = [];

function clearSshConfigForm(): void {
  sshConfigSelectElement.value = '';
  sshAliasElement.value = '';
  sshHostnameElement.value = '';
  sshUserElement.value = '';
  sshPortElement.value = '';
  sshIdentityFileElement.value = '';
  sshRemoteCommandElement.value = '';
}

function fillSshConfigForm(config: SshHostConfig): void {
  sshConfigSelectElement.value = config.alias;
  sshAliasElement.value = config.alias;
  sshHostnameElement.value = config.hostname;
  sshUserElement.value = config.user;
  sshPortElement.value = config.port === null ? '' : String(config.port);
  sshIdentityFileElement.value = config.identityFile;
  sshRemoteCommandElement.value = config.remoteCommand;
}

function renderSshConfigOptions(selectedAlias = ''): void {
  sshConfigSelectElement.replaceChildren();
  const newOption = document.createElement('option');
  newOption.value = '';
  newOption.textContent = 'New SSH host';
  sshConfigSelectElement.append(newOption);
  for (const config of sshConfigs) {
    const option = document.createElement('option');
    option.value = config.alias;
    option.textContent = config.alias;
    sshConfigSelectElement.append(option);
  }
  sshConfigSelectElement.value = selectedAlias;
}

async function refreshSshConfigs(): Promise<void> {
  const selectedAlias = sshConfigSelectElement.value;
  try {
    sshConfigs = await window.termore.listSshConfigs();
    renderSshConfigOptions(selectedAlias);
    const selected = sshConfigs.find((config) => config.alias === selectedAlias);
    if (selected) fillSshConfigForm(selected);
    else clearSshConfigForm();
    sshConfigStatusElement.textContent = 'Changes are written to ~/.ssh/config.';
  } catch {
    sshConfigStatusElement.textContent = 'Could not read ~/.ssh/config.';
  }
}

function syncUiConfigForm(): void {
  uiFontSizeElement.value = String(Math.round(terminal.options.fontSize ?? 14));
  uiAgentWidthElement.value = String(Math.round(agentPanelElement.getBoundingClientRect().width));
}

function openSettings(): void {
  if (!settingsDialogElement.open) settingsDialogElement.showModal();
  setSettingsTab('api');
  apiKeyInputElement.value = '';
  syncUiConfigForm();
  void refreshApiKeyStatus();
  void refreshSshConfigs();
}

settingsButton.addEventListener('click', openSettings);
window.addEventListener('keydown', (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key === ',') {
    event.preventDefault();
    openSettings();
  }
}, true);
settingsCloseElement.addEventListener('click', () => settingsDialogElement.close());
apiKeyFormElement.addEventListener('submit', async (event) => {
  event.preventDefault();
  const value = apiKeyInputElement.value.trim();
  if (!value) {
    void refreshApiKeyStatus('Enter an API key first.');
    return;
  }

  apiKeySaveElement.disabled = true;
  apiKeyClearElement.disabled = true;
  try {
    apiKeyInputElement.value = '';
    updateApiKeyStatus(await window.termore.setApiKey(value), 'API key saved securely.');
  } catch (error) {
    updateApiKeyStatus(
      { configured: false, source: 'none', stored: false, storage_available: false },
      error instanceof Error ? error.message : 'Could not save API key.',
    );
  } finally {
    apiKeySaveElement.disabled = false;
    await refreshApiKeyStatus();
  }
});
apiKeyClearElement.addEventListener('click', async () => {
  if (!window.confirm('Remove the saved DeepSeek API key?')) return;
  apiKeyClearElement.disabled = true;
  try {
    updateApiKeyStatus(await window.termore.clearApiKey(), 'Saved API key removed.');
  } catch (error) {
    void refreshApiKeyStatus(error instanceof Error ? error.message : 'Could not remove API key.');
  }
});

sshConfigSelectElement.addEventListener('change', () => {
  const selected = sshConfigs.find((config) => config.alias === sshConfigSelectElement.value);
  if (selected) fillSshConfigForm(selected);
  else clearSshConfigForm();
});
sshNewElement.addEventListener('click', clearSshConfigForm);
sshConfigFormElement.addEventListener('submit', async (event) => {
  event.preventDefault();
  sshConfigSaveElement.disabled = true;
  sshNewElement.disabled = true;
  try {
    sshConfigs = await window.termore.saveSshConfig({
      alias: sshAliasElement.value,
      hostname: sshHostnameElement.value,
      user: sshUserElement.value,
      port: sshPortElement.value.trim() ? Number(sshPortElement.value) : null,
      identityFile: sshIdentityFileElement.value,
      remoteCommand: sshRemoteCommandElement.value,
    });
    renderSshConfigOptions(sshAliasElement.value.trim());
    const saved = sshConfigs.find((config) => config.alias === sshAliasElement.value.trim());
    if (saved) fillSshConfigForm(saved);
    sshConfigStatusElement.textContent = 'SSH config saved to ~/.ssh/config.';
    await loadSshHosts();
  } catch (error) {
    sshConfigStatusElement.textContent = error instanceof Error ? error.message : 'Could not save ~/.ssh/config.';
  } finally {
    sshConfigSaveElement.disabled = false;
    sshNewElement.disabled = false;
  }
});

uiConfigFormElement.addEventListener('submit', (event) => {
  event.preventDefault();
  const fontSize = Number(uiFontSizeElement.value);
  const agentWidth = Number(uiAgentWidthElement.value);
  if (!Number.isInteger(fontSize) || fontSize < 10 || fontSize > 24 || !Number.isInteger(agentWidth) || agentWidth < MIN_AGENT_WIDTH || agentWidth > MAX_AGENT_WIDTH) {
    uiConfigStatusElement.textContent = 'Font size must be 10-24 and Agent width must be 240-520.';
    return;
  }

  terminal.options.fontSize = fontSize;
  setAgentWidth(agentWidth);
  resize();
  uiConfigStatusElement.textContent = 'UI configuration applied for this session.';
});

const terminal = new Terminal({
  cursorBlink: true,
  scrollback: 2000,
  fontFamily: 'JetBrains Mono NL, Menlo, monospace',
  theme: {
    background: '#111318',
  },
});
const fitAddon = new FitAddon();

terminal.loadAddon(fitAddon);
terminal.open(container);
terminal.focus();

window.termore.onData((data) => terminal.write(data));
window.termore.onExit((code) => terminal.write(`\r\n[terminal exited: ${code}]\r\n`));
window.termore.onSession((session) => {
  document.querySelectorAll<HTMLButtonElement>('#sidebar button').forEach((button) => {
    button.classList.toggle('active', button.dataset.host === session.label);
  });
  terminal.reset();
  terminal.write(session.data);
  resize();
  terminal.focus();
});
terminal.onData((data) => window.termore.write(data));

localButton.dataset.host = 'Local';
localButton.addEventListener('click', () => window.termore.local());

function addHostButton(host: string): void {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = host;
  button.dataset.host = host;
  button.addEventListener('click', () => window.termore.ssh(host));
  hostContainer.append(button);
}

async function loadSshHosts(): Promise<void> {
  hostContainer.replaceChildren();
  messageElement.textContent = 'Loading ~/.ssh/config...';
  sshRefreshButtonElement.disabled = true;
  try {
    const hosts = await window.termore.listSshHosts();
    hosts.forEach(addHostButton);
    messageElement.textContent = hosts.length === 0 ? 'No Host entries found in ~/.ssh/config' : `${hosts.length} SSH host${hosts.length === 1 ? '' : 's'}`;
  } catch {
    messageElement.textContent = 'Could not read ~/.ssh/config';
  } finally {
    sshRefreshButtonElement.disabled = false;
  }
}

sshRefreshButtonElement.addEventListener('click', () => void loadSshHosts());
void loadSshHosts();

function resize(): void {
  fitAddon.fit();
  window.termore.resize(terminal.cols, terminal.rows);
}

window.addEventListener('resize', resize);
resize();
