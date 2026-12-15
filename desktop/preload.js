// Gives the app's own settings and error pages a few safe calls. The dashboard page gets nothing
// beyond a normal browser.
const { contextBridge, ipcRenderer } = require('electron');

if (location.protocol === 'file:' && location.pathname.endsWith('/login.html')) {
  contextBridge.exposeInMainWorld('desktop', {
    login: credentials => ipcRenderer.invoke('auth:login', credentials),
  });
} else if (location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('desktop', {
    getVersion: () => ipcRenderer.invoke('app:version'),
    getConfig: () => ipcRenderer.invoke('config:get'),
    saveConfig: c => ipcRenderer.invoke('config:save', c),
    retry: () => ipcRenderer.invoke('app:retry'),
    settings: () => ipcRenderer.invoke('app:settings'),
    unlock: passphrase => ipcRenderer.invoke('key:unlock', passphrase),
    copy: text => ipcRenderer.invoke('app:copy', text),
    act: name => ipcRenderer.invoke('toolbar:act', name),
    onStatus: cb => ipcRenderer.on('status', (_e, s) => cb(s)),
    side: (name, data) => ipcRenderer.invoke('side:act', name, data),
    expandOverview: expanded => ipcRenderer.invoke('overview:expand', expanded),
    onPreview: cb => ipcRenderer.on('game:preview', (_e, image) => cb(image)),
    onState: cb => ipcRenderer.on('state', (_e, s) => cb(s)),
    sessionInit: () => ipcRenderer.invoke('session:init'),
    sessionSubmit: d => ipcRenderer.invoke('session:submit', d),
    monitorInit: () => ipcRenderer.invoke('monitor:init'),
    monitorSave: d => ipcRenderer.invoke('monitor:save', d),
    confirmedPage: offset => ipcRenderer.invoke('history:confirmed',offset),
    historyQuery: q => ipcRenderer.invoke('history:query', q),
    strategyReview: () => ipcRenderer.invoke('history:strategy-review'),
    historyCsv: () => ipcRenderer.invoke('history:csv'),
    practice: (name, data) => ipcRenderer.invoke('practice:act', name, data),
    retrain: () => ipcRenderer.invoke('predictions:retrain'),
    exact: known => ipcRenderer.invoke('odds:exact', known),
    input: d => ipcRenderer.invoke('game:input', d),
  });
}
