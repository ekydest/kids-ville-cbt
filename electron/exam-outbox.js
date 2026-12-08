
const path = require("path");

const MAX_OPERATIONS = 10000;
const MAX_FILE_SIZE = 5 * 1024 * 1024;

function createExamOutbox({ fs, safeStorage, filePath }) {
  function normalizeOperation(value) {
    const operation = value && typeof value === "object" ? value : {};
    const id = String(operation.id || "");
    const userId = Number(operation.userId);
    const attemptId = Number(operation.attemptId);

    if (
      !/^[0-9a-f-]{36}$/i.test(id) ||
      !Number.isSafeInteger(userId) ||
      userId < 1 ||
      !Number.isSafeInteger(attemptId) ||
      attemptId < 1
    ) {
      throw new Error("Invalid examination response queue entry.");
    }

    const normalized = { id, userId, attemptId, type: operation.type };

    if (operation.type === "answer") {
      const questionId = Number(operation.questionId);

      if (
        !Number.isSafeInteger(questionId) ||
        questionId < 1 ||
        !["A", "B", "C", "D", null].includes(operation.selectedOption)
      ) {
        throw new Error("Invalid queued answer.");
      }

      normalized.questionId = questionId;
      normalized.selectedOption = operation.selectedOption;
    } else if (operation.type === "submit") {
      if (operation.eventType || operation.details) {
        throw new Error("Invalid queued submission.");
      }
    } else if (operation.type === "violation") {
      normalized.eventType = String(operation.eventType || "").slice(0, 100);
      normalized.details = String(operation.details || "").slice(0, 1000);

      if (!normalized.eventType) {
        throw new Error("Invalid queued examination event.");
      }
    } else {
      throw new Error("Unsupported examination response queue operation.");
    }

    return normalized;
  }

  function normalizeRejectedOperation(value) {
    if (!value || typeof value !== "object" || !value.operation) {
      throw new Error("Invalid rejected examination operation.");
    }

    const operation = normalizeOperation(value.operation);
    const reason = String(value.reason || "").slice(0, 1000);
    const rejectedAt = String(value.rejectedAt || "");

    if (!reason || !rejectedAt || !Number.isFinite(Date.parse(rejectedAt))) {
      throw new Error("Invalid rejected examination operation.");
    }

    return { operation, reason, rejectedAt };
  }


  function readState() {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error("Secure local response storage is unavailable on this computer.");
    }

    if (!fs.existsSync(filePath)) {
      return { version: 2, pending: [], rejected: [] };
    }

    const encrypted = fs.readFileSync(filePath);

    if (encrypted.length > MAX_FILE_SIZE) {
      throw new Error("The encrypted response queue is too large to read safely.");
    }

    const stored = JSON.parse(safeStorage.decryptString(encrypted));

    // Backward compatibility with the original encrypted array format.
    if (Array.isArray(stored)) {
      if (stored.length > MAX_OPERATIONS) {
        throw new Error("The encrypted response queue has an invalid format.");
      }

      return {
        version: 2,
        pending: stored.map(normalizeOperation),
        rejected: []
      };
    }

    if (
      !stored ||
      stored.version !== 2 ||
      !Array.isArray(stored.pending) ||
      !Array.isArray(stored.rejected) ||
      stored.pending.length + stored.rejected.length > MAX_OPERATIONS
    ) {
      throw new Error("The encrypted response queue has an invalid format.");
    }

    return {
      version: 2,
      pending: stored.pending.map(normalizeOperation),
      rejected: stored.rejected.map(normalizeRejectedOperation)
    };
  }

  function writeState(state) {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error("Secure local response storage is unavailable on this computer.");
    }

    const encrypted = safeStorage.encryptString(JSON.stringify(state));

    if (encrypted.length > MAX_FILE_SIZE) {
      throw new Error("The encrypted response queue has reached its storage limit.");
    }

    fs.mkdirSync(path.dirname(filePath), { recursive: true });

    const temporaryPath = `${filePath}.tmp`;
    fs.writeFileSync(temporaryPath, encrypted);
    fs.renameSync(temporaryPath, filePath);
  }

  function getForUser(userId) {
    const id = Number(userId);

    if (!Number.isSafeInteger(id) || id < 1) {
      throw new Error("Invalid account.");
    }

    return readState().pending.filter((operation) => operation.userId === id);
  }
   function getRejectedForUser(userId) {
    const id = Number(userId);

    if (!Number.isSafeInteger(id) || id < 1) {
      throw new Error("Invalid account.");
    }

    return readState().rejected.filter(
      (entry) => entry.operation.userId === id
    );
  }


  function enqueue(value) {
    const operation = normalizeOperation(value);
    const state = readState();

    const existing = operation.type === "submit" && state.pending.find((item) =>
      item.type === "submit" &&
      item.userId === operation.userId &&
      item.attemptId === operation.attemptId
    );

    if (existing) return existing.id;

    if (state.pending.length + state.rejected.length >= MAX_OPERATIONS) {
      throw new Error("The encrypted response queue has reached its operation limit.");
    }

    state.pending.push(operation);
    writeState(state);

    return operation.id;
  }

  function acknowledge(userId, operationId) {
    const id = Number(userId);

    if (!Number.isSafeInteger(id) || id < 1) {
      throw new Error("Invalid account.");
    }

    const state = readState();

    state.pending = state.pending.filter(
      (operation) => operation.userId !== id || operation.id !== operationId
    );

    writeState(state);
  }


  function reject(userId, operationId, reason) {
    const id = Number(userId);

    if (!Number.isSafeInteger(id) || id < 1) {
      throw new Error("Invalid account.");
    }

    const state = readState();

    const index = state.pending.findIndex(
      (operation) => operation.userId === id && operation.id === operationId
    );

    if (index === -1) {
      return state.rejected.some(
        (entry) =>
          entry.operation.userId === id &&
          entry.operation.id === operationId
      );
    }

    const rejectionReason = String(reason || "").slice(0, 1000);

    if (!rejectionReason) {
      throw new Error("A rejection reason is required.");
    }

    const [operation] = state.pending.splice(index, 1);

    state.rejected.push({
      operation,
      reason: rejectionReason,
      rejectedAt: new Date().toISOString()
    });

    writeState(state);

    return true;
  }


  return {
    getForUser,
    getRejectedForUser,
    enqueue,
    acknowledge,
    reject
  };
}

module.exports = { createExamOutbox };
