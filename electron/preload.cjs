// Exposes narrow IPC bridges to the renderer: agent runner, files, board store, browser, terminal, devices and cardfiles.
const { contextBridge, ipcRenderer, webUtils } = require('electron')

const subscribe = (channel) => (cb) => {
  if (typeof cb !== 'function') return () => {}
  const listener = (_event, payload) => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const eventBridge = (channel) => ({
  call: (op, args) => ipcRenderer.invoke(channel, String(op), args ?? {}),
  onEvent: subscribe(`${channel}:event`),
})

contextBridge.exposeInMainWorld('agent', eventBridge('agent'))

contextBridge.exposeInMainWorld('files', {
  call: (op, args) => ipcRenderer.invoke('files', String(op), args ?? {}),
})

contextBridge.exposeInMainWorld('board', {
  call: (op, args) => ipcRenderer.invoke('board', String(op), args ?? {}),
  mcpReply: (payload) => ipcRenderer.invoke('board:mcp-reply', payload),
  onMcpRequest: subscribe('board:mcp-request'),
  pathForFile: (file) => {
    try {
      return webUtils?.getPathForFile?.(file) || ''
    } catch {
      return ''
    }
  },
})

contextBridge.exposeInMainWorld('codeboardWindow', {
  platform: process.platform,
  onFullScreen: subscribe('window:fullscreen'),
})

contextBridge.exposeInMainWorld('browser', eventBridge('browser'))
contextBridge.exposeInMainWorld('terminal', eventBridge('terminal'))
contextBridge.exposeInMainWorld('devices', eventBridge('devices'))
contextBridge.exposeInMainWorld('cardfiles', eventBridge('cardfiles'))
