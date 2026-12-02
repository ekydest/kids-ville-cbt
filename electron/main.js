const { app, BrowserWindow, globalShortcut, ipcMain, net, safeStorage } = require("electron");
const { autoUpdater } = require("electron-updater");
const path = require("path");
const fs = require("fs");
const { pathToFileURL } = require("url");
const packageMetadata = require("../package.json");
const { normalizeCloudApiUrl } = require("./cloud-api-url");
const { createExamOutbox } = require("./exam-outbox");

let mainWindow;
let activeExamination = false;
const userDataPath = app.getPath("userData");
const settingsPath = path.join(userDataPath, "update-settings.json");
const deploymentPath = path.join(userDataPath, "deployment.json");
const examOutboxPath = path.join(userDataPath, "exam-outbox.enc");
const examOutbox = createExamOutbox({ fs, safeStorage, filePath: examOutboxPath });
const rendererPath = path.resolve(__dirname, "..", "public", "index.html");
const rendererUrl = pathToFileURL(rendererPath).href;
const defaultCloudApiUrl = normalizeCloudApiUrl(
  process.env.CLOUD_API_URL || packageMetadata.cloudApiUrl || ""
);
let deployment = { serverUrl: defaultCloudApiUrl };
try {
  const savedDeployment = JSON.parse(fs.readFileSync(deploymentPath, "utf8"));
  const savedUrl = normalizeCloudApiUrl(savedDeployment.serverUrl);
  if (savedUrl) deployment = { serverUrl: savedUrl };
} catch (_) {}
const serverUrl = deployment.serverUrl;
let updateSettings = { automatic: true };
try {
  if (fs.existsSync(settingsPath)) updateSettings = { ...updateSettings, ...JSON.parse(fs.readFileSync(settingsPath, "utf8")) };
} catch (_) {}

const updateState = {
  currentVersion: app.getVersion(),
  latestVersion: app.getVersion(),
  updateAvailable: false,
  downloaded: false,
  checking: false,
  downloading: false,
  progress: 0,
  status: "idle",
  lastCheck: null,
  lastSuccessfulUpdate: null,
  releaseNotes: "",
  error: "",
  automatic: updateSettings.automatic !== false
};

function saveUpdateSettings() {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify(updateSettings));
}

function sendUpdateState() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("update-state", { ...updateState });
}

function safeCheckForUpdate() {
  if (!app.isPackaged || updateState.checking || updateState.downloading || updateState.downloaded) return;
  updateState.checking = true;
  updateState.status = "checking";
  updateState.error = "";
  sendUpdateState();
  autoUpdater.checkForUpdates().catch((error) => {
    updateState.checking = false;
    updateState.status = "error";
    updateState.error = error.message || "Update check failed.";
    sendUpdateState();
  });
}

async function isAdministratorRequest(event, token) {
  return await getAuthenticatedRole(event, token) === "admin";
}

function isTrustedRenderer(event) {
  return Boolean(
    mainWindow &&
    !mainWindow.isDestroyed() &&
    event.sender === mainWindow.webContents &&
    event.senderFrame?.url === rendererUrl
  );
}

async function getAuthenticatedRole(event, token) {
  if (!isTrustedRenderer(event) || !token) return null;
  try {
    const response = await net.fetch(new URL("/api/me", serverUrl), {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!response.ok) return null;
    const result = await response.json();
    return result.user?.role || null;
  } catch (_) {
    return null;
  }
}

function saveDeploymentConfig(value) {
  if (activeExamination) return { error: "Connection settings cannot change during an examination." };
  const apiUrl = normalizeCloudApiUrl(value?.serverUrl);
  if (!apiUrl) return { error: "Enter the public HTTPS address of the cloud API. Local and private network addresses are not allowed." };
  deployment = { serverUrl: apiUrl };
  fs.mkdirSync(userDataPath, { recursive: true });
  fs.writeFileSync(deploymentPath, JSON.stringify(deployment, null, 2));
  app.relaunch();
  app.exit(0);
  return { ok: true };
}

function createWindow() {
  const kiosk = process.env.KIOSK_MODE === "true";
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.loadFile(rendererPath);
  mainWindow.once("ready-to-show", () => {
    mainWindow.show();
    if (kiosk) mainWindow.setKiosk(true);
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (url !== rendererUrl) event.preventDefault();
  });

  mainWindow.on("close", (event) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    event.preventDefault();
    mainWindow.webContents.send("app-close-requested");
    const forceClose = setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.removeAllListeners("close");
        mainWindow.close();
      }
    }, 2500);
    ipcMain.once("close-handled", () => {
      clearTimeout(forceClose);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.removeAllListeners("close");
        mainWindow.close();
      }
    });
  });

  mainWindow.on("blur", () => mainWindow?.webContents.send("window-focus", false));
  mainWindow.on("focus", () => mainWindow?.webContents.send("window-focus", true));
  if (!app.isPackaged) mainWindow.webContents.openDevTools({ mode: "detach" });
}

app.whenReady().then(() => {
  createWindow();

  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowPrerelease = false;
  autoUpdater.on("checking-for-update", () => {
    updateState.checking = true;
    updateState.status = "checking";
    updateState.lastCheck = new Date().toISOString();
    sendUpdateState();
  });
  autoUpdater.on("update-available", (info) => {
    updateState.checking = false;
    updateState.updateAvailable = true;
    updateState.latestVersion = info.version;
    updateState.releaseNotes = typeof info.releaseNotes === "string" ? info.releaseNotes : "";
    updateState.status = "available";
    sendUpdateState();
    if (updateState.automatic) {
      updateState.downloading = true;
      updateState.status = "downloading";
      sendUpdateState();
      autoUpdater.downloadUpdate().catch((error) => {
        updateState.downloading = false;
        updateState.status = "error";
        updateState.error = error.message || "Update download failed.";
        sendUpdateState();
      });
    }
  });
  autoUpdater.on("update-not-available", (info) => {
    updateState.checking = false;
    updateState.updateAvailable = false;
    updateState.latestVersion = info?.version || updateState.currentVersion;
    updateState.status = "not-available";
    updateState.lastCheck = new Date().toISOString();
    sendUpdateState();
  });
  autoUpdater.on("download-progress", (progress) => {
    updateState.progress = Math.round(progress.percent || 0);
    sendUpdateState();
  });
  autoUpdater.on("update-downloaded", (info) => {
    updateState.downloading = false;
    updateState.downloaded = true;
    updateState.status = "downloaded";
    updateState.lastSuccessfulUpdate = new Date().toISOString();
    updateState.progress = 100;
    updateState.latestVersion = info.version;
    sendUpdateState();
  });
  autoUpdater.on("error", (error) => {
    updateState.checking = false;
    updateState.downloading = false;
    updateState.status = "error";
    updateState.error = error.message || "Update error.";
    sendUpdateState();
  });

  ipcMain.handle("updates:get-state", async (event, token) => {
    if (!await isAdministratorRequest(event, token)) return { error: "Administrator access is required." };
    return { ...updateState };
  });
  ipcMain.handle("updates:check", async (event, token) => {
    if (!await isAdministratorRequest(event, token)) return { error: "Administrator access is required." };
    if (!app.isPackaged) {
      updateState.status = "development";
      updateState.error = "Updates are available only in an installed production build.";
      sendUpdateState();
      return { ...updateState };
    }
    safeCheckForUpdate();
    return { ...updateState };
  });
  ipcMain.handle("updates:download", async (event, token) => {
    if (!await isAdministratorRequest(event, token)) return { error: "Administrator access is required." };
    if (!updateState.updateAvailable) return { ...updateState };
    if (updateState.downloaded || updateState.downloading) return { ...updateState };
    updateState.downloading = true;
    updateState.status = "downloading";
    sendUpdateState();
    try { await autoUpdater.downloadUpdate(); } catch (error) {
      updateState.downloading = false;
      updateState.status = "error";
      updateState.error = error.message || "Update download failed.";
      sendUpdateState();
    }
    return { ...updateState };
  });
  ipcMain.handle("updates:install", async (event, token) => {
    if (!await isAdministratorRequest(event, token)) return { ok: false, error: "Administrator access is required." };
    if (!updateState.downloaded) return { ok: false, error: "No downloaded update is ready." };
    if (activeExamination) return { ok: false, error: "An examination is active. Installation is blocked until it ends." };
    setImmediate(() => autoUpdater.quitAndInstall(false, true));
    return { ok: true };
  });
  ipcMain.handle("updates:set-automatic", async (event, enabled, token) => {
    if (!await isAdministratorRequest(event, token)) return { error: "Administrator access is required." };
    updateState.automatic = enabled;
    updateSettings.automatic = enabled;
    saveUpdateSettings();
    sendUpdateState();
    return { ...updateState };
  });
  ipcMain.handle("deployment:get", (event) => {
    if (!isTrustedRenderer(event)) return { error: "Untrusted application window." };
    return { ...deployment };
  });
  ipcMain.handle("deployment:save", (event, value) => {
    if (!isTrustedRenderer(event)) return { error: "Untrusted application window." };
    return saveDeploymentConfig(value);
  });
  ipcMain.handle("exam-outbox:get", (event, userId) => {
    if (!isTrustedRenderer(event)) return { error: "Untrusted application window." };
    try {
      const id = Number(userId);
      if (!Number.isSafeInteger(id) || id < 1) throw new Error("Invalid account.");
      return { operations: examOutbox.getForUser(id) };
    } catch (error) {
      return { error: error.message };
    }
  });
  ipcMain.handle("exam-outbox:enqueue", (event, value) => {
    if (!isTrustedRenderer(event)) return { error: "Untrusted application window." };
    try {
      return { ok: true, id: examOutbox.enqueue(value) };
    } catch (error) {
      return { error: error.message };
    }
  });
  ipcMain.handle("exam-outbox:acknowledge", (event, userId, operationId) => {
    if (!isTrustedRenderer(event)) return { error: "Untrusted application window." };
    try {
      const id = Number(userId);
      if (!Number.isSafeInteger(id) || id < 1) throw new Error("Invalid account.");
      examOutbox.acknowledge(id, operationId);
      return { ok: true };
    } catch (error) {
      return { error: error.message };
    }
  });
  ipcMain.on("examination-active", async (event, active, token) => {
    if (!isTrustedRenderer(event)) return;
    if (!active) {
      activeExamination = false;
      autoUpdater.autoInstallOnAppQuit = true;
      return;
    }
    activeExamination = true;
    autoUpdater.autoInstallOnAppQuit = false;
    if (await getAuthenticatedRole(event, token) !== "student") return;
    try {
      const response = await net.fetch(new URL("/api/attempts/active", serverUrl), {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (!response.ok) return;
      const result = await response.json();
      activeExamination = Boolean(result.active);
    } catch (_) {
      if (active) activeExamination = true;
    }
    autoUpdater.autoInstallOnAppQuit = !activeExamination;
  });
  ipcMain.on("network-online", () => { if (updateState.automatic) safeCheckForUpdate(); });

  if (app.isPackaged) {
    let wasOnline = net.isOnline();
    setTimeout(safeCheckForUpdate, 8000);
    setInterval(() => { if (updateState.automatic) safeCheckForUpdate(); }, 30 * 60 * 1000);
    setInterval(() => {
      const online = net.isOnline();
      if (online && !wasOnline && updateState.automatic) safeCheckForUpdate();
      wasOnline = online;
    }, 5000);
  }

  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  globalShortcut.register("Alt+F4", () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
  });
});
app.on("will-quit", () => globalShortcut.unregisterAll());
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
