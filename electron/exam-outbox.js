const path = require("path");

function createExamOutbox({ fs, safeStorage, filePath }) {
  function normalizeOperation(value) {
    const operation = value && typeof value === "object" ? value : {};
    const id = String(operation.id || "");
    const userId = Number(operation.userId);
    const attemptId = Number(operation.attemptId);
    if (!/^[0-9a-f-]{36}$/i.test(id) || !Number.isSafeInteger(userId) || userId < 1 ||
        !Number.isSafeInteger(attemptId) || attemptId < 1) {
      throw new Error("Invalid examination response queue entry.");
    }
    const normalized = { id, userId, attemptId, type: operation.type };
    if (operation.type === "answer") {
      const questionId = Number(operation.questionId);
      if (!Number.isSafeInteger(questionId) || questionId < 1 ||
          !["A", "B", "C", "D", null].includes(operation.selectedOption)) {
        throw new Error("Invalid queued answer.");
      }
      normalized.questionId = questionId;
      normalized.selectedOption = operation.selectedOption;
    } else if (operation.type === "submit") {
      if (operation.eventType || operation.details) throw new Error("Invalid queued submission.");
    } else if (operation.type === "violation") {
      normalized.eventType = String(operation.eventType || "").slice(0, 100);
      normalized.details = String(operation.details || "").slice(0, 1000);
      if (!normalized.eventType) throw new Error("Invalid queued examination event.");
    } else {
      throw new Error("Unsupported examination response queue operation.");
    }
    return normalized;
  }

  function read() {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error("Secure local response storage is unavailable on this computer.");
    }
    if (!fs.existsSync(filePath)) return [];
    const encrypted = fs.readFileSync(filePath);
    if (encrypted.length > 5 * 1024 * 1024) {
      throw new Error("The encrypted response queue is too large to read safely.");
    }
    const entries = JSON.parse(safeStorage.decryptString(encrypted));
    if (!Array.isArray(entries) || entries.length > 10000) {
      throw new Error("The encrypted response queue has an invalid format.");
    }
    return entries.map(normalizeOperation);
  }

  function write(entries) {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error("Secure local response storage is unavailable on this computer.");
    }
    const encrypted = safeStorage.encryptString(JSON.stringify(entries));
    if (encrypted.length > 5 * 1024 * 1024) {
      throw new Error("The encrypted response queue has reached its storage limit.");
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const temporaryPath = `${filePath}.tmp`;
    fs.writeFileSync(temporaryPath, encrypted);
    fs.renameSync(temporaryPath, filePath);
  }

  function getForUser(userId) {
    const id = Number(userId);
    if (!Number.isSafeInteger(id) || id < 1) throw new Error("Invalid account.");
    return read().filter((operation) => operation.userId === id);
  }

  function enqueue(value) {
    const operation = normalizeOperation(value);
    const entries = read();
    const existing = operation.type === "submit" && entries.find((item) =>
      item.type === "submit" && item.userId === operation.userId && item.attemptId === operation.attemptId
    );
    if (existing) return existing.id;
    if (entries.length >= 10000) {
      throw new Error("The encrypted response queue has reached its operation limit.");
    }
    entries.push(operation);
    write(entries);
    return operation.id;
  }

  function acknowledge(userId, operationId) {
    const id = Number(userId);
    if (!Number.isSafeInteger(id) || id < 1) throw new Error("Invalid account.");
    write(read().filter((operation) => operation.userId !== id || operation.id !== operationId));
  }

  return { getForUser, enqueue, acknowledge };
}

module.exports = { createExamOutbox };
