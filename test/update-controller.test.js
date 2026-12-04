const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
const test = require("node:test");
const { createUpdateController } = require("../electron/update-controller");

class FakeUpdater extends EventEmitter {
  checkCalls = 0;
  downloadCalls = 0;
  installCalls = 0;
  autoDownload = false;
  autoInstallOnAppQuit = true;
  checkResult = Promise.resolve();
  downloadResult = Promise.resolve();

  checkForUpdates() {
    this.checkCalls += 1;
    return this.checkResult;
  }

  downloadUpdate() {
    this.downloadCalls += 1;
    return this.downloadResult;
  }

  quitAndInstall(...args) {
    this.installCalls += 1;
    this.installArgs = args;
  }
}

function setup({ automatic = true, isPackaged = true, examinationActive = false } = {}) {
  const updater = new FakeUpdater();
  const sentStates = [];
  const scheduled = [];
  const state = {
    currentVersion: "2.0.0",
    latestVersion: "2.0.0",
    updateAvailable: false,
    downloaded: false,
    checking: false,
    downloading: false,
    progress: 0,
    status: "idle",
    error: "",
    automatic,
    installDeferred: false
  };
  const controller = createUpdateController({
    autoUpdater: updater,
    isPackaged,
    sendState: (nextState) => sentStates.push(nextState),
    isExaminationActive: () => examinationActive,
    state,
    schedule: (callback) => scheduled.push(callback)
  });
  return { controller, updater, state, sentStates, scheduled, setExaminationActive(value) {
    examinationActive = value;
    return controller.setExaminationActive(value);
  } };
}

test("packaged startup check begins once and suppresses concurrent checks", async () => {
  const { controller, updater, state } = setup();
  controller.check();
  controller.check();
  await Promise.resolve();

  assert.equal(updater.checkCalls, 1);
  assert.equal(state.status, "checking");
  assert.equal(state.checking, true);
});

test("development builds do not contact the release feed", () => {
  const { controller, updater, state } = setup({ isPackaged: false });
  controller.check();

  assert.equal(updater.checkCalls, 0);
  assert.equal(state.status, "development");
});

test("no published update leaves the current version available", () => {
  const { updater, state } = setup();
  updater.emit("checking-for-update");
  updater.emit("update-not-available", { version: "2.0.0" });

  assert.equal(state.status, "not-available");
  assert.equal(state.updateAvailable, false);
  assert.equal(state.latestVersion, "2.0.0");
});

test("available update exposes its version and starts automatic download", async () => {
  const { updater, state } = setup();
  updater.emit("update-available", { version: "2.0.1", releaseNotes: "Improvements" });
  await Promise.resolve();

  assert.equal(state.status, "downloading");
  assert.equal(state.updateAvailable, true);
  assert.equal(state.latestVersion, "2.0.1");
  assert.equal(updater.downloadCalls, 1);
});

test("manual update downloads and reports progress without authentication state", async () => {
  const { controller, updater, state } = setup({ automatic: false });
  updater.emit("update-available", { version: "2.0.1" });
  await controller.download();
  updater.emit("download-progress", { percent: 43.4 });
  updater.emit("update-downloaded", { version: "2.0.1" });

  assert.equal(updater.downloadCalls, 1);
  assert.equal(state.progress, 100);
  assert.equal(state.downloaded, true);
  assert.equal(state.status, "downloaded");
});

test("offline update check fails gracefully without blocking application use", async () => {
  const { controller, updater, state } = setup();
  updater.checkResult = Promise.reject(new Error("synthetic network outage"));
  controller.check();
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(state.status, "error");
  assert.match(state.error, /continue using the application/);
  assert.equal(state.error.includes("synthetic network outage"), false);
});

test("downloaded update can be installed from the login flow", () => {
  const { controller, updater, state, scheduled } = setup();
  updater.emit("update-downloaded", { version: "2.0.1" });
  const result = controller.install();

  assert.deepEqual(result, { ok: true });
  assert.equal(state.status, "installing");
  assert.equal(scheduled.length, 1);
  scheduled[0]();
  assert.equal(updater.installCalls, 1);
  assert.deepEqual(updater.installArgs, [false, true]);
});

test("installation is deferred during an active examination and resumes afterward", () => {
  const context = setup({ examinationActive: true });
  context.updater.emit("update-downloaded", { version: "2.0.1" });
  const result = context.controller.install();

  assert.deepEqual(result, { ok: true, deferred: true });
  assert.equal(context.state.installDeferred, true);
  assert.equal(context.state.status, "install-deferred");
  assert.equal(context.updater.installCalls, 0);
  assert.equal(context.updater.autoInstallOnAppQuit, false);

  context.setExaminationActive(false);
  assert.equal(context.state.status, "installing");
  assert.equal(context.scheduled.length, 1);
  context.scheduled[0]();
  assert.equal(context.updater.installCalls, 1);
});
