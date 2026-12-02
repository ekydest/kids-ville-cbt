const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("kidsvilleDesktop", {
  onCloseRequested: (callback) => ipcRenderer.on("app-close-requested", callback),
  onWindowFocus: (callback) => ipcRenderer.on("window-focus", (_event, focused) => callback(focused)),
  confirmCloseHandled: () => ipcRenderer.send("close-handled"),
  getDeploymentConfig: () => ipcRenderer.invoke("deployment:get"),
  saveDeploymentConfig: (config) => ipcRenderer.invoke("deployment:save", config),
  getExamOutbox: (userId) => ipcRenderer.invoke("exam-outbox:get", userId),
  enqueueExamOperation: (operation) => ipcRenderer.invoke("exam-outbox:enqueue", operation),
  acknowledgeExamOperation: (userId, operationId) => ipcRenderer.invoke("exam-outbox:acknowledge", userId, operationId),
  setExaminationActive: (active, token) => ipcRenderer.send("examination-active", Boolean(active), token),
  getUpdateState: (token) => ipcRenderer.invoke("updates:get-state", token),
  checkForUpdates: (token) => ipcRenderer.invoke("updates:check", token),
  downloadUpdate: (token) => ipcRenderer.invoke("updates:download", token),
  installUpdate: (token) => ipcRenderer.invoke("updates:install", token),
  setAutomaticUpdates: (enabled, token) => ipcRenderer.invoke("updates:set-automatic", Boolean(enabled), token),
  onUpdateState: (callback) => ipcRenderer.on("update-state", (_event, state) => callback(state)),
  notifyOnline: () => ipcRenderer.send("network-online"),
  isDesktop: true
});
