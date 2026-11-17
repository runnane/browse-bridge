// Sandboxed preload: the page gets exactly these calls and nothing else.
const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('bridge', {
  state: invoke('state'),
  log: invoke('log'),
  connect: invoke('connect'),
  disconnect: invoke('disconnect'),
  setup: invoke('setup'),
  pair: invoke('pair'),
  startRelay: invoke('startRelay'),
  relayLog: invoke('relayLog'),
  copy: invoke('copy'),
  openLogFile: invoke('openLogFile'),
  autostart: invoke('autostart'),
  setAutostart: invoke('setAutostart'),
  saveConfig: invoke('saveConfig'),
  onState: (fn) => ipcRenderer.on('state', (_e, s) => fn(s)),
  onLog: (fn) => ipcRenderer.on('log', (_e, entry) => fn(entry)),
});
