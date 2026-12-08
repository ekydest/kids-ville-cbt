const test = require("node:test");
const assert = require("node:assert/strict");
const { createExamOutbox } = require("../electron/exam-outbox");

function createMemoryOutbox() {
  const files = new Map();
  const filePath = "C:\\user-data\\exam-outbox.enc";
  const fs = {
    existsSync: (filename) => files.has(filename),
    readFileSync: (filename) => files.get(filename),
    mkdirSync: () => {},
    writeFileSync: (filename, contents) => files.set(filename, Buffer.from(contents)),
    renameSync: (from, to) => {
      files.set(to, files.get(from));
      files.delete(from);
    }
  };
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(value).toString("base64"),
    decryptString: (value) => Buffer.from(value.toString(), "base64").toString("utf8")
  };
  return {
    outbox: createExamOutbox({ fs, safeStorage, filePath }),
    files,
    filePath
  };
}

test("uses the platform encryption adapter and preserves response order per account", () => {
  const { outbox, files, filePath } = createMemoryOutbox();
  const first = {
    id: "00000000-0000-4000-8000-000000000001",
    userId: 7,
    attemptId: 19,
    questionId: 3,
    selectedOption: "B",
    type: "answer"
  };
  const second = { ...first, id: "00000000-0000-4000-8000-000000000002", selectedOption: "D" };

  outbox.enqueue(first);
  outbox.enqueue(second);

  assert.deepEqual(outbox.getForUser(7).map((operation) => operation.selectedOption), ["B", "D"]);
  assert.deepEqual(outbox.getForUser(8), []);
  assert.equal(files.get(filePath).toString().includes('"selectedOption"'), false);
});

test("deduplicates queued submissions and acknowledges only the requested operation", () => {
  const { outbox } = createMemoryOutbox();
  const answer = {
    id: "00000000-0000-4000-8000-000000000003",
    userId: 7,
    attemptId: 19,
    questionId: 3,
    selectedOption: "A",
    type: "answer"
  };
  const submission = {
    id: "00000000-0000-4000-8000-000000000004",
    userId: 7,
    attemptId: 19,
    type: "submit"
  };
  outbox.enqueue(answer);
  outbox.enqueue(submission);

  assert.equal(outbox.enqueue({ ...submission, id: "00000000-0000-4000-8000-000000000005" }), submission.id);
  outbox.acknowledge(7, answer.id);
  assert.deepEqual(outbox.getForUser(7).map((operation) => operation.type), ["submit"]);
});

test("rejects malformed or unsupported operations", () => {
  const { outbox } = createMemoryOutbox();
  assert.throws(() => outbox.enqueue({
    id: "00000000-0000-4000-8000-000000000006",
    userId: 7,
    attemptId: 19,
    questionId: 3,
    selectedOption: "E",
    type: "answer"
  }), /Invalid queued answer/);
});

test("moves rejected operations into the archive without losing them", () => {
  const { outbox } = createMemoryOutbox();

  const answer = {
    id: "00000000-0000-4000-8000-000000000007",
    userId: 7,
    attemptId: 19,
    questionId: 5,
    selectedOption: "C",
    type: "answer"
  };

  outbox.enqueue(answer);

  assert.equal(
    outbox.reject(7, answer.id, "Examination time has expired."),
    true
  );

  assert.deepEqual(outbox.getForUser(7), []);

  const rejected = outbox.getRejectedForUser(7);

  assert.equal(rejected.length, 1);
  assert.deepEqual(rejected[0].operation, answer);
  assert.equal(rejected[0].reason, "Examination time has expired.");
  assert.ok(rejected[0].rejectedAt);
});

test("reads existing legacy encrypted queues without losing operations", () => {
  const { outbox, files, filePath } = createMemoryOutbox();

  const answer = {
    id: "00000000-0000-4000-8000-000000000008",
    userId: 7,
    attemptId: 19,
    questionId: 6,
    selectedOption: "B",
    type: "answer"
  };

  // Simulate the original encrypted array format.
  const legacyJson = JSON.stringify([answer]);
  const encrypted = Buffer.from(legacyJson).toString("base64");

  files.set(filePath, Buffer.from(encrypted));

  assert.deepEqual(outbox.getForUser(7), [answer]);
  assert.deepEqual(outbox.getRejectedForUser(7), []);
});
