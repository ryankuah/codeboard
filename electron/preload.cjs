// Exposes narrow IPC bridges to the renderer: local agent CLI runner, file links, board store, and plan store.
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('agent', {
  call: (op, args) => ipcRenderer.invoke('agent', String(op), args ?? {}),
})

contextBridge.exposeInMainWorld('files', {
  call: (op, args) => ipcRenderer.invoke('files', String(op), args ?? {}),
})

contextBridge.exposeInMainWorld('board', {
  call: (op, args) => ipcRenderer.invoke('board', String(op), args ?? {}),
})

contextBridge.exposeInMainWorld('plan', {
  call: (op, args) => ipcRenderer.invoke('plan', String(op), args ?? {}),
  onChanged: (fn) => {
    const listener = (_e, project) => fn(project)
    ipcRenderer.on('plan:changed', listener)
    return () => ipcRenderer.removeListener('plan:changed', listener)
  },
})
