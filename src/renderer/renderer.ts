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
      local(): void;
      ssh(host: string): void;
      write(data: string): void;
      resize(cols: number, rows: number): void;
    };
  }
}

const container = document.querySelector<HTMLDivElement>('#terminal');
const localButton = document.querySelector<HTMLButtonElement>('#local');
const hostList = document.querySelector<HTMLDivElement>('#ssh-hosts');
const message = document.querySelector<HTMLDivElement>('#message');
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
if (!localButton || !hostList || !message) throw new Error('Sidebar elements not found');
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

const MIN_AGENT_WIDTH = 240;
const MAX_AGENT_WIDTH = 520;

function setAgentWidth(value: number): void {
  const maxWidth = Math.min(MAX_AGENT_WIDTH, Math.max(MIN_AGENT_WIDTH, window.innerWidth - 320));
  const width = Math.round(Math.min(maxWidth, Math.max(MIN_AGENT_WIDTH, value)));
  agentPanelElement.style.flexBasis = `${width}px`;
  agentResizerElement.setAttribute('aria-valuenow', String(width));
}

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

void window.termore.listSshHosts().then((hosts) => {
  hosts.forEach(addHostButton);
  if (hosts.length === 0) message.textContent = 'No Host entries found';
}).catch(() => {
  message.textContent = 'Could not read ~/.ssh/config';
});

function resize(): void {
  fitAddon.fit();
  window.termore.resize(terminal.cols, terminal.rows);
}

window.addEventListener('resize', resize);
resize();
