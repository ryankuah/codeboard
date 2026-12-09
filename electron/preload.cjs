// Exposes narrow IPC bridges to the renderer: local agent CLI runner, web links and the board store.
const { contextBridge, ipcRenderer, webUtils } = require('electron')

contextBridge.exposeInMainWorld('agent', {
  call: (op, args) => ipcRenderer.invoke('agent', String(op), args ?? {}),
  onEvent: (cb) => {
    if (typeof cb !== 'function') return () => {}
    const listener = (_event, payload) => cb(payload)
    ipcRenderer.on('agent:event', listener)
    return () => ipcRenderer.removeListener('agent:event', listener)
  },
})

contextBridge.exposeInMainWorld('files', {
  call: (op, args) => ipcRenderer.invoke('files', String(op), args ?? {}),
})

contextBridge.exposeInMainWorld('board', {
  call: (op, args) => ipcRenderer.invoke('board', String(op), args ?? {}),
  mcpReply: (payload) => ipcRenderer.invoke('board:mcp-reply', payload),
  onMcpRequest: (cb) => {
    if (typeof cb !== 'function') return () => {}
    const listener = (_event, payload) => cb(payload)
    ipcRenderer.on('board:mcp-request', listener)
    return () => ipcRenderer.removeListener('board:mcp-request', listener)
  },
  pathForFile: (file) => {
    try {
      return webUtils?.getPathForFile?.(file) || ''
    } catch {
      return ''
    }
  },
})

contextBridge.exposeInMainWorld('browser', {
  call: (op, args) => ipcRenderer.invoke('browser', String(op), args ?? {}),
  onEvent: (cb) => {
    if (typeof cb !== 'function') return () => {}
    const listener = (_event, payload) => cb(payload)
    ipcRenderer.on('browser:event', listener)
    return () => ipcRenderer.removeListener('browser:event', listener)
  },
})

contextBridge.exposeInMainWorld('terminal', {
  call: (op, args) => ipcRenderer.invoke('terminal', String(op), args ?? {}),
  onEvent: (cb) => {
    if (typeof cb !== 'function') return () => {}
    const listener = (_event, payload) => cb(payload)
    ipcRenderer.on('terminal:event', listener)
    return () => ipcRenderer.removeListener('terminal:event', listener)
  },
})

contextBridge.exposeInMainWorld('devices', {
  call: (op, args) => ipcRenderer.invoke('devices', String(op), args ?? {}),
  onEvent: (cb) => {
    if (typeof cb !== 'function') return () => {}
    const listener = (_event, payload) => cb(payload)
    ipcRenderer.on('devices:event', listener)
    return () => ipcRenderer.removeListener('devices:event', listener)
  },
})

contextBridge.exposeInMainWorld('cardfiles', {
  call: (op, args) => ipcRenderer.invoke('cardfiles', String(op), args ?? {}),
  onEvent: (cb) => {
    if (typeof cb !== 'function') return () => {}
    const listener = (_event, payload) => cb(payload)
    ipcRenderer.on('cardfiles:event', listener)
    return () => ipcRenderer.removeListener('cardfiles:event', listener)
  },
})
