const { contextBridge, ipcRenderer } = require('electron');

// Captured audio has a message port of its own, which the studio passes on to its audio thread (see
// src/audio-channel.js). The context bridge cannot carry ports; a window message can.
ipcRenderer.on('chdss:audio-port', (event, packet) => {
  window.postMessage({ chdss: 'audio-port', captureId: packet.captureId }, window.location.origin, event.ports);
});

contextBridge.exposeInMainWorld('chdss', {
  details: () => ipcRenderer.invoke('chdss:details'),
  sources: () => ipcRenderer.invoke('chdss:sources'),
  selectSource: sourceId => ipcRenderer.invoke('chdss:select-source', sourceId),
  startAudio: sourceId => ipcRenderer.invoke('chdss:audio-start', sourceId),
  stopAudio: () => ipcRenderer.invoke('chdss:audio-stop'),
  onAudioFailure: callback => {
    const listener = (_event, packet) => callback(packet);
    ipcRenderer.on('chdss:audio-failure', listener);
    return () => ipcRenderer.removeListener('chdss:audio-failure', listener);
  },
  onAudioStatus: callback => {
    const listener = (_event, packet) => callback(packet);
    ipcRenderer.on('chdss:audio-status', listener);
    return () => ipcRenderer.removeListener('chdss:audio-status', listener);
  },
  log: message => ipcRenderer.invoke('chdss:log', String(message).slice(0, 2000)).catch(() => {}),
  copy: text => ipcRenderer.invoke('chdss:copy', text),
  openPermissions: () => ipcRenderer.invoke('chdss:permissions'),
  setSharing: active => ipcRenderer.invoke('chdss:sharing', active),
  createRelay: (url, key) => ipcRenderer.invoke('chdss:relay-create', url, key),
  endRelay: () => ipcRenderer.invoke('chdss:relay-end'),
  onCommand: callback => {
    const listener = (_event, command) => callback(command);
    ipcRenderer.on('chdss:command', listener);
    return () => ipcRenderer.removeListener('chdss:command', listener);
  }
});
