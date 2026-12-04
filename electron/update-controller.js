function createUpdateController({
  autoUpdater,
  isPackaged,
  sendState,
  isExaminationActive,
  state,
  schedule = setImmediate
}) {
  function publish() {
    sendState({ ...state });
  }

  function fail() {
    state.checking = false;
    state.downloading = false;
    state.status = "error";
    state.error = "Updates are temporarily unavailable. You can continue using the application and try again later.";
    publish();
  }

  function download() {
    if (!state.updateAvailable || state.downloading || state.downloaded) return Promise.resolve({ ...state });
    state.downloading = true;
    state.status = "downloading";
    state.error = "";
    publish();
    return Promise.resolve()
      .then(() => autoUpdater.downloadUpdate())
      .catch(() => {
        fail();
        return { ...state };
      });
  }

  function install() {
    if (!state.downloaded) return { ok: false, error: "No downloaded update is ready." };
    if (isExaminationActive()) {
      state.installDeferred = true;
      state.status = "install-deferred";
      state.error = "The update will install after the active examination is finished.";
      autoUpdater.autoInstallOnAppQuit = false;
      publish();
      return { ok: true, deferred: true };
    }
    state.installDeferred = false;
    state.status = "installing";
    state.error = "";
    publish();
    schedule(() => autoUpdater.quitAndInstall(false, true));
    return { ok: true };
  }

  autoUpdater.on("checking-for-update", () => {
    state.checking = true;
    state.status = "checking";
    state.lastCheck = new Date().toISOString();
    state.error = "";
    publish();
  });
  autoUpdater.on("update-available", (info) => {
    state.checking = false;
    state.updateAvailable = true;
    state.latestVersion = info.version;
    state.releaseNotes = typeof info.releaseNotes === "string" ? info.releaseNotes : "";
    state.status = "available";
    publish();
    if (state.automatic) void download();
  });
  autoUpdater.on("update-not-available", (info) => {
    state.checking = false;
    state.updateAvailable = false;
    state.latestVersion = info?.version || state.currentVersion;
    state.status = "not-available";
    state.lastCheck = new Date().toISOString();
    state.error = "";
    publish();
  });
  autoUpdater.on("download-progress", (progress) => {
    state.progress = Math.round(progress.percent || 0);
    publish();
  });
  autoUpdater.on("update-downloaded", (info) => {
    state.checking = false;
    state.downloading = false;
    state.downloaded = true;
    state.status = "downloaded";
    state.lastSuccessfulUpdate = new Date().toISOString();
    state.progress = 100;
    state.latestVersion = info.version;
    state.error = "";
    publish();
  });
  autoUpdater.on("error", fail);

  function check() {
    if (!isPackaged) {
      state.status = "development";
      return { ...state };
    }
    if (state.checking || state.downloading || state.downloaded) return { ...state };
    state.checking = true;
    state.status = "checking";
    state.error = "";
    publish();
    Promise.resolve()
      .then(() => autoUpdater.checkForUpdates())
      .catch(fail);
    return { ...state };
  }

  function setExaminationActive(active) {
    autoUpdater.autoInstallOnAppQuit = !active;
    if (!active && state.installDeferred && state.downloaded) return install();
    return { ok: true };
  }

  return { check, download, install, setExaminationActive, state };
}

module.exports = { createUpdateController };
