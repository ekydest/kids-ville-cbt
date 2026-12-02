require("dotenv").config();

const express = require("express");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const path = require("path");
const rateLimit = require("express-rate-limit");
const db = require("./db");

if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
  throw new Error("JWT_SECRET must be set to at least 32 characters.");
}

const app = express();
app.set("trust proxy", 1);
app.use((req, res, next) => {
  req.requestId = crypto.randomUUID();
  res.setHeader("X-Request-Id", req.requestId);
  next();
});
app.use(cors());
app.use(express.json({ limit: "2mb" }));
app.use((req, res, next) => {
  if (
    process.env.NODE_ENV === "production" &&
    !req.secure &&
    !["/health", "/healthz"].includes(req.path)
  ) {
    return res.status(426).json({ error: "Use the secure HTTPS API endpoint." });
  }
  next();
});
app.use(express.static(path.join(__dirname, "..", "public")));

const JWT_SECRET = process.env.JWT_SECRET;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: { error: "Too many sign-in attempts. Try again later." }
});

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function allow(...roles) {
  return (req, res, next) => roles.includes(req.user.role)
    ? next()
    : res.status(403).json({ error: "You do not have permission to perform this action." });
}

const auth = asyncRoute(async (req, res, next) => {
  const token = (req.headers.authorization || "").replace(/^Bearer /, "");
  let claims;
  try {
    claims = jwt.verify(token, JWT_SECRET, {
      issuer: "kids-ville-cbt",
      audience: "kids-ville-cbt"
    });
  } catch (_) {
    return res.status(401).json({ error: "Please log in again." });
  }
  if (!claims.sub || !claims.jti) return res.status(401).json({ error: "Please log in again." });

  const result = await db.query(`
    SELECT u.id,u.username,u.full_name,u.role,u.class_id,u.active
    FROM auth_sessions s JOIN users u ON u.id=s.user_id
    WHERE s.id=$1 AND s.user_id=$2 AND s.revoked_at IS NULL
      AND s.expires_at>CURRENT_TIMESTAMP AND u.active=1
  `, [claims.jti, claims.sub]);
  if (!result.rowCount) return res.status(401).json({ error: "Please log in again." });
  req.user = result.rows[0];
  req.sessionId = claims.jti;
  next();
});

function classIdCode(className) {
  return String(className || "CLASS")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "")
    .replace(/^$/, "CLASS");
}

async function currentAcademicSession(queryable = db.pool) {
  let result = await queryable.query(
    "SELECT * FROM academic_sessions WHERE active=1 ORDER BY id DESC LIMIT 1"
  );
  if (result.rowCount) return result.rows[0];

  const year = new Date().getFullYear();
  const name = `${year}/${year + 1}`;
  await queryable.query("UPDATE academic_sessions SET active=0");
  await queryable.query(`
    INSERT INTO academic_sessions(name,year,active) VALUES($1,$2,1)
    ON CONFLICT(name) DO UPDATE SET active=1
  `, [name, year]);
  result = await queryable.query(
    "SELECT * FROM academic_sessions WHERE name=$1",
    [name]
  );
  return result.rows[0];
}

async function generateNextStudentId(client, studentId, classId, sessionId) {
  const sessionResult = sessionId
    ? await client.query("SELECT * FROM academic_sessions WHERE id=$1", [sessionId])
    : { rows: [await currentAcademicSession(client)] };
  const session = sessionResult.rows[0];
  if (!session) throw new Error("Academic session not found.");

  const classResult = await client.query("SELECT name FROM classes WHERE id=$1", [classId]);
  if (!classResult.rowCount) throw new Error("Class not found.");
  const studentResult = await client.query(
    "SELECT id FROM users WHERE id=$1 AND role='student'",
    [studentId]
  );
  if (!studentResult.rowCount) throw new Error("Student not found.");

  const year = Number(session.year || new Date().getFullYear());
  const sequenceResult = await client.query(`
    INSERT INTO student_id_sequences(class_id,year,last_number) VALUES($1,$2,1)
    ON CONFLICT(class_id,year) DO UPDATE
      SET last_number=student_id_sequences.last_number+1
    RETURNING last_number
  `, [classId, year]);
  const serial = sequenceResult.rows[0].last_number;
  const generatedId = `KVA-${classIdCode(classResult.rows[0].name)}-${year}-${String(serial).padStart(4, "0")}`;

  await client.query(`
    UPDATE users SET username=$1,admission_no=$1,
      student_id_generated_at=CURRENT_TIMESTAMP,student_id_year=$2
    WHERE id=$3
  `, [generatedId, year, studentId]);
  await client.query(`
    INSERT INTO student_id_records(student_id,generated_id,class_id,academic_session_id,year)
    VALUES($1,$2,$3,$4,$5)
  `, [studentId, generatedId, classId, session.id, year]);
  return generatedId;
}

function parseImportedQuestions(text) {
  const source = String(text || "").replace(/\r/g, "").replace(/\u00a0/g, " ").trim();
  if (!source) return [];
  const blocks = [];
  const startPattern = /^\s*(?:(?:QUESTION|Q)\s*)?(?:\d+)\s*[.)\]:-]\s+/gim;
  const matches = Array.from(source.matchAll(startPattern));
  if (matches.length) {
    for (let i = 0; i < matches.length; i++) {
      const start = matches[i].index;
      const end = i + 1 < matches.length ? matches[i + 1].index : source.length;
      const block = source.slice(start, end)
        .replace(/^\s*(?:(?:QUESTION|Q)\s*)?\d+\s*[.)\]:-]\s+/i, "")
        .trim();
      if (block) blocks.push(block);
    }
  } else {
    blocks.push(...source.split(/\n\s*\n+/).map((item) => item.trim()).filter(Boolean));
  }

  return blocks.map((block, index) => {
    const markerPattern = /(?:^|[\r\n\s])(?:\(([A-Da-d])\)|([A-Da-d])[.)])\s+/g;
    const markers = Array.from(block.matchAll(markerPattern));
    const prompt = markers.length
      ? block.slice(0, markers[0].index).replace(/^[\s:;-]+/, "").trim()
      : block.trim();
    const options = { A: "", B: "", C: "", D: "" };
    markers.forEach((marker, markerIndex) => {
      const letter = (marker[1] || marker[2]).toUpperCase();
      const contentStart = marker.index + marker[0].length;
      const contentEnd = markerIndex + 1 < markers.length ? markers[markerIndex + 1].index : block.length;
      options[letter] = block.slice(contentStart, contentEnd).replace(/^[\s\-]+|[\r\n\s]+$/g, "").trim();
    });
    return {
      number: index + 1,
      prompt,
      option_a: options.A,
      option_b: options.B,
      option_c: options.C,
      option_d: options.D,
      correct_option: "",
      marks: 1
    };
  });
}

async function submitAttemptWithClient(client, attemptId, studentId, status = "submitted") {
  const attemptResult = await client.query(
    "SELECT * FROM attempts WHERE id=$1 AND student_id=$2 FOR UPDATE",
    [attemptId, studentId]
  );
  const attempt = attemptResult.rows[0];
  if (!attempt) return null;
  if (attempt.status !== "in_progress") {
    if (["submitted", "terminated"].includes(attempt.status)) {
      return {
        attempt_id: attempt.id,
        status: attempt.status,
        submitted_at: attempt.submitted_at,
        score: attempt.score,
        already_submitted: true
      };
    }
    return null;
  }

  const scoreResult = await client.query(`
    SELECT COALESCE(SUM(CASE WHEN a.selected_option=q.correct_option THEN q.marks ELSE 0 END),0) AS score
    FROM questions q LEFT JOIN answers a ON a.question_id=q.id AND a.attempt_id=$1
    WHERE q.exam_id=$2
  `, [attempt.id, attempt.exam_id]);
  const update = await client.query(`
    UPDATE attempts SET status=$1,submitted_at=clock_timestamp(),score=$2
    WHERE id=$3 AND status='in_progress'
    RETURNING status,submitted_at,score
  `, [status, scoreResult.rows[0].score, attempt.id]);
  if (!update.rowCount) return null;
  return { attempt_id: attempt.id, ...update.rows[0] };
}

const healthCheck = asyncRoute(async (_req, res) => {
  await db.query("SELECT 1");
  res.json({ status: "ok" });
});
app.get("/health", healthCheck);
app.get("/healthz", healthCheck);

app.get("/api/time", auth, asyncRoute(async (_req, res) => {
  const result = await db.query("SELECT clock_timestamp() AS server_now");
  res.json({ server_now: result.rows[0].server_now });
}));

app.post("/api/auth/login", loginLimiter, asyncRoute(async (req, res) => {
  const { username, password, student_id: studentId } = req.body || {};
  const isStudent = studentId !== undefined;
  const login = String(isStudent ? studentId : username || "").trim();
  if (!login || typeof password !== "string" || password.length === 0) {
    return res.status(400).json({ error: "Enter your login ID and password." });
  }
  const userResult = await db.query(
    `SELECT * FROM users WHERE username=$1 AND ${isStudent ? "role='student'" : "role IN ('admin','teacher')"} LIMIT 1`,
    [login]
  );
  const user = userResult.rows[0];
  if (!user || user.active !== 1 || !(await bcrypt.compare(password, user.password_hash))) {
    return res.status(401).json({ error: "Invalid login ID or password." });
  }

  const sessionId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await db.query(
    "INSERT INTO auth_sessions(id,user_id,expires_at) VALUES($1,$2,$3)",
    [sessionId, user.id, expiresAt]
  );
  const token = jwt.sign({}, JWT_SECRET, {
    subject: String(user.id),
    jwtid: sessionId,
    issuer: "kids-ville-cbt",
    audience: "kids-ville-cbt",
    expiresIn: Math.floor(SESSION_TTL_MS / 1000)
  });
  res.json({
    token,
    user: {
      id: user.id,
      username: user.username,
      full_name: user.full_name,
      role: user.role,
      class_id: user.class_id
    }
  });
}));

app.post("/api/auth/logout", auth, asyncRoute(async (req, res) => {
  await db.query(
    "UPDATE auth_sessions SET revoked_at=CURRENT_TIMESTAMP WHERE id=$1 AND user_id=$2",
    [req.sessionId, req.user.id]
  );
  res.json({ ok: true });
}));

app.get("/api/me", auth, (req, res) => res.json({ user: req.user }));

app.patch("/api/admin/credentials", auth, allow("admin"), asyncRoute(async (req, res) => {
  const { current_password: currentPassword, new_username: newUsername, new_password: newPassword } = req.body || {};
  const adminResult = await db.query(
    "SELECT * FROM users WHERE id=$1 AND role='admin'",
    [req.user.id]
  );
  const admin = adminResult.rows[0];
  if (!admin || !(await bcrypt.compare(String(currentPassword || ""), admin.password_hash))) {
    return res.status(401).json({ error: "Current password is incorrect." });
  }
  const username = String(newUsername || "").trim();
  if (!username || typeof newPassword !== "string") {
    return res.status(400).json({ error: "New username and password are required." });
  }
  if (newPassword.length < 8) {
    return res.status(400).json({ error: "New password must contain at least 8 characters." });
  }
  const hash = await bcrypt.hash(newPassword, 12);
  try {
    await db.transaction(async (client) => {
      await client.query("UPDATE users SET username=$1,password_hash=$2 WHERE id=$3", [username, hash, admin.id]);
      await client.query(
        "UPDATE auth_sessions SET revoked_at=CURRENT_TIMESTAMP WHERE user_id=$1 AND id<>$2 AND revoked_at IS NULL",
        [admin.id, req.sessionId]
      );
    });
    res.json({ ok: true });
  } catch (error) {
    if (error.code === "23505") return res.status(409).json({ error: "That username is already in use." });
    throw error;
  }
}));

app.get("/api/classes", auth, allow("admin", "teacher"), asyncRoute(async (_req, res) => {
  const result = await db.query("SELECT * FROM classes ORDER BY name");
  res.json(result.rows);
}));

app.post("/api/classes", auth, allow("admin"), asyncRoute(async (req, res) => {
  const name = String(req.body?.name || "").trim();
  if (!name) return res.status(400).json({ error: "Class name is required." });
  try {
    const result = await db.query("INSERT INTO classes(name) VALUES($1) RETURNING id,name", [name]);
    res.json(result.rows[0]);
  } catch (error) {
    if (error.code === "23505") return res.status(409).json({ error: "Class already exists." });
    throw error;
  }
}));

app.get("/api/subjects", auth, allow("admin", "teacher"), asyncRoute(async (_req, res) => {
  const result = await db.query("SELECT * FROM subjects ORDER BY name");
  res.json(result.rows);
}));

app.post("/api/subjects", auth, allow("admin"), asyncRoute(async (req, res) => {
  const name = String(req.body?.name || "").trim();
  if (!name) return res.status(400).json({ error: "Subject name is required." });
  try {
    const result = await db.query("INSERT INTO subjects(name) VALUES($1) RETURNING id,name", [name]);
    res.json(result.rows[0]);
  } catch (error) {
    if (error.code === "23505") return res.status(409).json({ error: "Subject already exists." });
    throw error;
  }
}));

app.get("/api/users", auth, allow("admin"), asyncRoute(async (_req, res) => {
  const result = await db.query(`
    SELECT u.id,u.username,u.full_name,u.role,u.admission_no,u.class_id,u.active,
      c.name AS class_name
    FROM users u LEFT JOIN classes c ON c.id=u.class_id
    ORDER BY u.role,u.full_name
  `);
  res.json(result.rows);
}));

app.post("/api/users", auth, allow("admin"), asyncRoute(async (req, res) => {
  const { username, password, full_name: fullName, role, admission_no: admissionNo, class_id: classId, academic_session_id: sessionId } = req.body || {};
  if (!String(fullName || "").trim() || !["teacher", "student"].includes(role)) {
    return res.status(400).json({ error: "Full name and valid role are required." });
  }
  if (role === "teacher" && !String(username || "").trim()) {
    return res.status(400).json({ error: "Teacher username is required." });
  }
  if (role === "student" && !Number(classId)) {
    return res.status(400).json({ error: "Assign a class to the student." });
  }
  if (typeof password !== "string" || password.length < 8) {
    return res.status(400).json({ error: "Set an initial password of at least 8 characters." });
  }
  const loginId = role === "student"
    ? `PENDING-${crypto.randomBytes(8).toString("hex").toUpperCase()}`
    : String(username).trim();
  const hash = await bcrypt.hash(password, 12);
  try {
    const created = await db.transaction(async (client) => {
      const result = await client.query(`
        INSERT INTO users(username,password_hash,full_name,role,admission_no,class_id)
        VALUES($1,$2,$3,$4,$5,$6) RETURNING id,username,full_name,role,class_id
      `, [loginId, hash, String(fullName).trim(), role, admissionNo || null, classId || null]);
      const user = result.rows[0];
      if (role === "student") {
        user.username = await generateNextStudentId(
          client,
          user.id,
          Number(classId),
          sessionId ? Number(sessionId) : null
        );
      }
      return user;
    });
    res.json(created);
  } catch (error) {
    if (error.code === "23505") return res.status(409).json({ error: "Username or admission number already exists." });
    if (error.code === "23503") return res.status(400).json({ error: "Select a valid class and academic session." });
    throw error;
  }
}));

app.patch("/api/users/:id/status", auth, allow("admin"), asyncRoute(async (req, res) => {
  const active = req.body?.active ? 1 : 0;
  const result = await db.transaction(async (client) => {
    const updated = await client.query(
      "UPDATE users SET active=$1 WHERE id=$2 AND role<>'admin' RETURNING id",
      [active, req.params.id]
    );
    if (!updated.rowCount) return false;
    if (!active) {
      await client.query(
        "UPDATE auth_sessions SET revoked_at=CURRENT_TIMESTAMP WHERE user_id=$1 AND revoked_at IS NULL",
        [req.params.id]
      );
    }
    return true;
  });
  if (!result) return res.status(404).json({ error: "Account not found." });
  res.json({ ok: true });
}));

app.patch("/api/users/:id/password", auth, allow("admin"), asyncRoute(async (req, res) => {
  const password = req.body?.password;
  if (typeof password !== "string" || password.length < 8) {
    return res.status(400).json({ error: "Password must contain at least 8 characters." });
  }
  const hash = await bcrypt.hash(password, 12);
  const updated = await db.transaction(async (client) => {
    const result = await client.query(
      "UPDATE users SET password_hash=$1 WHERE id=$2 AND role IN ('teacher','student') RETURNING id",
      [hash, req.params.id]
    );
    if (!result.rowCount) return false;
    await client.query(
      "UPDATE auth_sessions SET revoked_at=CURRENT_TIMESTAMP WHERE user_id=$1 AND revoked_at IS NULL",
      [req.params.id]
    );
    return true;
  });
  if (!updated) return res.status(404).json({ error: "Teacher or student account not found." });
  res.json({ ok: true });
}));

app.post("/api/assignments", auth, allow("admin"), asyncRoute(async (req, res) => {
  const { teacher_id: teacherId, class_id: classId, subject_id: subjectId } = req.body || {};
  try {
    await db.query(
      "INSERT INTO assignments(teacher_id,class_id,subject_id) VALUES($1,$2,$3)",
      [teacherId, classId, subjectId]
    );
    res.json({ ok: true });
  } catch (error) {
    if (error.code === "23505" || error.code === "23503") {
      return res.status(400).json({ error: "Assignment invalid or already exists." });
    }
    throw error;
  }
}));

app.get("/api/assignments", auth, allow("admin"), asyncRoute(async (_req, res) => {
  const result = await db.query(`
    SELECT a.*,u.full_name AS teacher_name,c.name AS class_name,s.name AS subject_name
    FROM assignments a JOIN users u ON u.id=a.teacher_id
    JOIN classes c ON c.id=a.class_id JOIN subjects s ON s.id=a.subject_id
  `);
  res.json(result.rows);
}));

app.get("/api/exams", auth, asyncRoute(async (req, res) => {
  const base = `
    SELECT e.*,c.name AS class_name,s.name AS subject_name,u.full_name AS teacher_name
    FROM exams e JOIN classes c ON c.id=e.class_id
    JOIN subjects s ON s.id=e.subject_id JOIN users u ON u.id=e.teacher_id
  `;
  let result;
  if (req.user.role === "admin") {
    result = await db.query(`${base} ORDER BY e.start_at DESC`);
  } else if (req.user.role === "teacher") {
    result = await db.query(`${base} WHERE e.teacher_id=$1 ORDER BY e.start_at DESC`, [req.user.id]);
  } else {
    result = await db.query(
      `${base} WHERE e.class_id=$1 AND e.status<>'draft' ORDER BY e.start_at DESC`,
      [req.user.class_id || -1]
    );
  }
  res.json(result.rows);
}));

app.post("/api/exams", auth, allow("admin", "teacher"), asyncRoute(async (req, res) => {
  const { title, class_id: classId, subject_id: subjectId, start_at: startAt, close_at: closeAt, duration_minutes: duration, total_marks: totalMarks, pass_mark: passMark, academic_session_id: sessionId } = req.body || {};
  if (!title || !classId || !subjectId || !startAt || !closeAt || !duration) {
    return res.status(400).json({ error: "Complete all required examination fields." });
  }
  if (!Number.isFinite(Date.parse(startAt)) || !Number.isFinite(Date.parse(closeAt)) || Date.parse(closeAt) <= Date.parse(startAt)) {
    return res.status(400).json({ error: "Closing time must be after the start time." });
  }
  if (req.user.role === "teacher") {
    const assigned = await db.query(
      "SELECT 1 FROM assignments WHERE teacher_id=$1 AND class_id=$2 AND subject_id=$3",
      [req.user.id, classId, subjectId]
    );
    if (!assigned.rowCount) return res.status(403).json({ error: "You are not assigned to this class and subject." });
  }
  const session = sessionId ? Number(sessionId) : (await currentAcademicSession()).id;
  const result = await db.query(`
    INSERT INTO exams(title,class_id,subject_id,teacher_id,start_at,close_at,duration_minutes,total_marks,pass_mark,status,academic_session_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'scheduled',$10) RETURNING id
  `, [title, classId, subjectId, req.user.id, startAt, closeAt, duration, totalMarks ?? 0, passMark ?? 40, session]);
  res.json({ id: result.rows[0].id });
}));

async function getExamForEditor(id, user, res) {
  const result = await db.query("SELECT * FROM exams WHERE id=$1", [id]);
  const exam = result.rows[0];
  if (!exam) {
    res.status(404).json({ error: "Examination not found." });
    return null;
  }
  if (user.role !== "admin" && exam.teacher_id !== user.id) {
    res.status(403).json({ error: "Not your examination." });
    return null;
  }
  if (new Date(exam.start_at) <= new Date()) {
    res.status(400).json({ error: "Questions cannot be changed after the examination starts." });
    return null;
  }
  return exam;
}

app.post("/api/exams/:id/questions", auth, allow("admin", "teacher"), asyncRoute(async (req, res) => {
  const exam = await getExamForEditor(req.params.id, req.user, res);
  if (!exam) return;
  const q = req.body || {};
  if (!q.prompt || !q.option_a || !q.option_b || !q.option_c || !q.option_d || !["A", "B", "C", "D"].includes(q.correct_option)) {
    return res.status(400).json({ error: "Provide the question, four options and correct answer." });
  }
  const result = await db.transaction(async (client) => {
    await client.query(`
      INSERT INTO questions(exam_id,prompt,option_a,option_b,option_c,option_d,correct_option,marks,explanation)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
    `, [exam.id, q.prompt, q.option_a, q.option_b, q.option_c, q.option_d, q.correct_option, q.marks || 1, q.explanation || ""]);
    const total = await client.query(
      "SELECT COALESCE(SUM(marks),0) AS total FROM questions WHERE exam_id=$1",
      [exam.id]
    );
    await client.query("UPDATE exams SET total_marks=$1 WHERE id=$2", [total.rows[0].total, exam.id]);
    return total.rows[0].total;
  });
  res.json({ ok: true, total_marks: result });
}));

app.post("/api/questions/parse", auth, allow("admin", "teacher"), (req, res) => {
  res.json({ questions: parseImportedQuestions(req.body?.text) });
});

app.post("/api/exams/:id/questions/bulk", auth, allow("admin", "teacher"), asyncRoute(async (req, res) => {
  const exam = await getExamForEditor(req.params.id, req.user, res);
  if (!exam) return;
  const questions = Array.isArray(req.body?.questions) ? req.body.questions : [];
  if (!questions.length) return res.status(400).json({ error: "No questions were provided." });
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    if (!String(q.prompt || "").trim()) return res.status(400).json({ error: `Question ${i + 1} is empty.` });
    if (!q.option_a || !q.option_b || !q.option_c || !q.option_d) {
      return res.status(400).json({ error: `Question ${i + 1} is missing one or more options.` });
    }
    if (!["A", "B", "C", "D"].includes(String(q.correct_option || "").toUpperCase())) {
      return res.status(400).json({ error: `Question ${i + 1} has no valid answer key.` });
    }
    const marks = Number(q.marks || 1);
    if (!Number.isFinite(marks) || marks <= 0) {
      return res.status(400).json({ error: `Question ${i + 1} must have positive marks.` });
    }
  }
  const replace = req.body?.replace === true;
  const imported = await db.transaction(async (client) => {
    const existing = await client.query("SELECT COUNT(*) AS n FROM questions WHERE exam_id=$1", [exam.id]);
    if (!replace && Number(existing.rows[0].n) > 0) return false;
    if (replace) await client.query("DELETE FROM questions WHERE exam_id=$1", [exam.id]);
    let total = 0;
    for (const q of questions) {
      const marks = Number(q.marks || 1);
      if (!Number.isFinite(marks) || marks <= 0) throw new Error("Question marks must be positive numbers.");
      await client.query(`
        INSERT INTO questions(exam_id,prompt,option_a,option_b,option_c,option_d,correct_option,marks,explanation)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
      `, [exam.id, String(q.prompt).trim(), String(q.option_a).trim(), String(q.option_b).trim(),
        String(q.option_c).trim(), String(q.option_d).trim(), String(q.correct_option).toUpperCase(),
        marks, String(q.explanation || "")]);
      total += marks;
    }
    await client.query("UPDATE exams SET total_marks=$1 WHERE id=$2", [total, exam.id]);
    return true;
  });
  if (!imported) {
    return res.status(409).json({ error: "This examination already has questions. Confirm replacement or add them to an empty examination." });
  }
  res.json({ ok: true, imported: questions.length });
}));

app.get("/api/exams/:id/questions", auth, asyncRoute(async (req, res) => {
  const examResult = await db.query("SELECT * FROM exams WHERE id=$1", [req.params.id]);
  const exam = examResult.rows[0];
  if (!exam) return res.status(404).json({ error: "Examination not found." });
  let attemptId = null;
  if (req.user.role === "student") {
    if (!studentCanAccessExam(req.user, exam)) return res.status(403).json({ error: "Access denied." });
    const attempt = await db.query(
      "SELECT id FROM attempts WHERE exam_id=$1 AND student_id=$2",
      [exam.id, req.user.id]
    );
    if (!attempt.rowCount) return res.status(403).json({ error: "Start the examination first." });
    attemptId = attempt.rows[0].id;
  } else if (req.user.role !== "admin" && exam.teacher_id !== req.user.id) {
    return res.status(403).json({ error: "Access denied." });
  }
  const result = await db.query(`
    SELECT q.id,q.prompt,q.option_a,q.option_b,q.option_c,q.option_d,q.marks,a.selected_option
    FROM questions q
    LEFT JOIN answers a ON a.question_id=q.id AND a.attempt_id=$2
    WHERE q.exam_id=$1 ORDER BY q.id
  `, [exam.id, attemptId]);
  res.json(result.rows);
}));

app.post("/api/exams/:id/start", auth, allow("student"), asyncRoute(async (req, res) => {
  try {
    const result = await db.transaction(async (client) => {
      const examResult = await client.query(
        "SELECT e.* FROM exams e WHERE e.id=$1 FOR SHARE",
        [req.params.id]
      );
      const exam = examResult.rows[0];
      if (!exam || !studentCanAccessExam(req.user, exam)) {
        return { error: "Examination not available for your class.", status: 404 };
      }
      const existing = await client.query(
        "SELECT id,deadline_at,status FROM attempts WHERE exam_id=$1 AND student_id=$2 FOR UPDATE",
        [exam.id, req.user.id]
      );
      const clock = await client.query("SELECT clock_timestamp() AS server_now");
      const serverNowValue = clock.rows[0].server_now;
      if (existing.rowCount) {
        if (existing.rows[0].status === "in_progress") {
          return {
            attempt_id: existing.rows[0].id,
            deadline_at: existing.rows[0].deadline_at,
            server_now: serverNowValue
          };
        }
        return {
          error: "You have already completed this examination. Contact your teacher if you need assistance.",
          status: 409
        };
      }
      const serverNow = new Date(serverNowValue);
      if (serverNow < new Date(exam.start_at)) {
        return { error: "This examination has not started. Please wait until the scheduled time.", status: 403 };
      }
      if (serverNow >= new Date(exam.close_at)) {
        return { error: "The examination closing time has passed.", status: 403 };
      }
      const deadline = new Date(Math.min(
        serverNow.getTime() + exam.duration_minutes * 60000,
        new Date(exam.close_at).getTime()
      ));
      const inserted = await client.query(`
        INSERT INTO attempts(exam_id,student_id,started_at,deadline_at)
        VALUES($1,$2,$3,$4) RETURNING id,deadline_at
      `, [exam.id, req.user.id, serverNow, deadline]);
      return {
        attempt_id: inserted.rows[0].id,
        deadline_at: inserted.rows[0].deadline_at,
        server_now: serverNowValue
      };
    });
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json(result);
  } catch (error) {
    if (error.code === "23505") {
      const existing = await db.query(
        "SELECT id,deadline_at,status,clock_timestamp() AS server_now FROM attempts WHERE exam_id=$1 AND student_id=$2",
        [req.params.id,req.user.id]
      );
      if (existing.rowCount && existing.rows[0].status === "in_progress") {
        return res.json({
          attempt_id: existing.rows[0].id,
          deadline_at: existing.rows[0].deadline_at,
          server_now: existing.rows[0].server_now
        });
      }
      return res.status(409).json({ error: "You have already started or completed this examination. Contact your teacher if you need assistance." });
    }
    throw error;
  }
}));

app.post("/api/attempts/:id/answer", auth, allow("student"), asyncRoute(async (req, res) => {
  const { question_id: questionId, selected_option: selectedOption } = req.body || {};
  if (!["A", "B", "C", "D", null].includes(selectedOption)) {
    return res.status(400).json({ error: "Invalid answer." });
  }
  const saved = await db.transaction(async (client) => {
    const attemptResult = await client.query(
      "SELECT * FROM attempts WHERE id=$1 AND student_id=$2 FOR UPDATE",
      [req.params.id, req.user.id]
    );
    const attempt = attemptResult.rows[0];
    if (!attempt || attempt.status !== "in_progress") return { error: "Attempt is not active.", status: 403 };
    const question = await client.query(
      "SELECT 1 FROM questions WHERE id=$1 AND exam_id=$2",
      [questionId, attempt.exam_id]
    );
    if (!question.rowCount) return { error: "Question not found.", status: 404 };
    const clock = await client.query("SELECT clock_timestamp() AS server_now");
    if (new Date(clock.rows[0].server_now) >= new Date(attempt.deadline_at)) {
      const saved = await client.query(
        "SELECT selected_option FROM answers WHERE attempt_id=$1 AND question_id=$2",
        [attempt.id, questionId]
      );
      if (saved.rowCount && saved.rows[0].selected_option === selectedOption) return null;
      return { error: "Examination time has expired.", status: 403 };
    }
    await client.query(`
      INSERT INTO answers(attempt_id,question_id,selected_option) VALUES($1,$2,$3)
      ON CONFLICT(attempt_id,question_id) DO UPDATE
        SET selected_option=EXCLUDED.selected_option,updated_at=CURRENT_TIMESTAMP
    `, [attempt.id, questionId, selectedOption]);
    return null;
  });
  if (saved) return res.status(saved.status).json({ error: saved.error });
  res.json({ ok: true });
}));

app.get("/api/attempts/active", auth, allow("student"), asyncRoute(async (req, res) => {
  const result = await db.query(
    `SELECT a.id AS attempt_id,a.exam_id,a.deadline_at,a.status,e.title,
      e.subject_id,s.name AS subject_name,c.name AS class_name,
      clock_timestamp() AS server_now
     FROM attempts a JOIN exams e ON e.id=a.exam_id
     JOIN subjects s ON s.id=e.subject_id JOIN classes c ON c.id=e.class_id
     WHERE a.student_id=$1 AND a.status='in_progress'
     ORDER BY a.started_at DESC LIMIT 1`,
    [req.user.id]
  );
  res.json({ active: Boolean(result.rowCount), attempt: result.rows[0] || null });
}));

app.post("/api/attempts/:id/submit", auth, allow("student"), asyncRoute(async (req, res) => {
  const result = await db.transaction((client) =>
    submitAttemptWithClient(client, req.params.id, req.user.id, "submitted")
  );
  if (!result) return res.status(409).json({ error: "Attempt has already been submitted or is unavailable." });
  res.json(result);
}));

app.post("/api/attempts/:id/violation", auth, allow("student"), asyncRoute(async (req, res) => {
  const eventType = String(req.body?.event_type || "focus_loss").slice(0, 100);
  const details = String(req.body?.details || "").slice(0, 1000);
  const operationId = req.body?.operation_id == null ? null : String(req.body.operation_id);
  if (operationId && !/^[0-9a-f-]{36}$/i.test(operationId)) {
    return res.status(400).json({ error: "Invalid examination event identifier." });
  }
  const result = await db.transaction(async (client) => {
    const attemptResult = await client.query(
      "SELECT * FROM attempts WHERE id=$1 AND student_id=$2 FOR UPDATE",
      [req.params.id, req.user.id]
    );
    const attempt = attemptResult.rows[0];
    if (!attempt) return { error: "Active attempt not found." };
    if (operationId) {
      const previousEvent = await client.query(
        "SELECT 1 FROM security_events WHERE client_operation_id=$1 AND attempt_id=$2 AND student_id=$3",
        [operationId, attempt.id, req.user.id]
      );
      if (previousEvent.rowCount) {
        const submitted = attempt.status === "in_progress"
          ? null
          : await submitAttemptWithClient(client, attempt.id, req.user.id, "terminated");
        return {
          terminated: attempt.status === "terminated",
          violation_count: attempt.violation_count,
          result: submitted
        };
      }
    }
    if (attempt.status !== "in_progress") return { error: "Active attempt not found." };
    const insertedEvent = await client.query(`
      INSERT INTO security_events(attempt_id,student_id,event_type,details,client_operation_id)
      VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(client_operation_id) DO NOTHING
      RETURNING id
    `, [attempt.id, req.user.id, eventType, details, operationId]);
    if (!insertedEvent.rowCount) {
      return { terminated: false, violation_count: attempt.violation_count, result: null };
    }
    const update = await client.query(
      "UPDATE attempts SET violation_count=violation_count+1 WHERE id=$1 RETURNING violation_count",
      [attempt.id]
    );
    const violationCount = update.rows[0].violation_count;
    const submitted = violationCount >= 3
      ? await submitAttemptWithClient(client, attempt.id, req.user.id, "terminated")
      : null;
    return { terminated: Boolean(submitted), violation_count: violationCount, result: submitted };
  });
  if (result.error) return res.status(404).json({ error: result.error });
  res.json(result);
}));

app.get("/api/results", auth, asyncRoute(async (req, res) => {
  const base = `
    SELECT a.id AS attempt_id,a.status,a.score,a.started_at,a.submitted_at,a.violation_count,
      u.full_name AS student_name,u.admission_no,c.name AS class_name,e.title AS exam_title,
      s.name AS subject_name,e.total_marks,e.pass_mark
    FROM attempts a JOIN users u ON u.id=a.student_id JOIN exams e ON e.id=a.exam_id
    JOIN classes c ON c.id=e.class_id JOIN subjects s ON s.id=e.subject_id
  `;
  let result;
  if (req.user.role === "student") {
    result = await db.query(`${base} WHERE a.student_id=$1 ORDER BY a.started_at DESC`, [req.user.id]);
  } else if (req.user.role === "teacher") {
    result = await db.query(`${base} WHERE e.teacher_id=$1 ORDER BY a.started_at DESC`, [req.user.id]);
  } else {
    result = await db.query(`${base} ORDER BY a.started_at DESC`);
  }
  res.json(result.rows);
}));

app.get("/api/security-events", auth, allow("admin", "teacher"), asyncRoute(async (req, res) => {
  const query = req.user.role === "admin"
    ? `SELECT se.*,u.full_name AS student_name FROM security_events se
       LEFT JOIN users u ON u.id=se.student_id ORDER BY se.created_at DESC`
    : `SELECT se.*,u.full_name AS student_name FROM security_events se
       LEFT JOIN users u ON u.id=se.student_id JOIN attempts a ON a.id=se.attempt_id
       JOIN exams e ON e.id=a.exam_id WHERE e.teacher_id=$1 ORDER BY se.created_at DESC`;
  const result = req.user.role === "admin"
    ? await db.query(query)
    : await db.query(query, [req.user.id]);
  res.json(result.rows);
}));

app.get("/api/results.csv", auth, allow("admin", "teacher"), asyncRoute(async (req, res) => {
  const columns = `u.full_name,u.admission_no,c.name AS class_name,s.name AS subject,
    e.title,a.score,e.total_marks,a.status,a.started_at,a.submitted_at`;
  const from = `FROM attempts a JOIN users u ON u.id=a.student_id JOIN exams e ON e.id=a.exam_id
    JOIN classes c ON c.id=e.class_id JOIN subjects s ON s.id=e.subject_id`;
  const result = req.user.role === "admin"
    ? await db.query(`SELECT ${columns} ${from} ORDER BY a.started_at DESC`)
    : await db.query(`SELECT ${columns} ${from} WHERE e.teacher_id=$1 ORDER BY a.started_at DESC`, [req.user.id]);
  const rows = result.rows;
  const headers = Object.keys(rows[0] || { student: "No results" });
  const csv = [
    headers.join(","),
    ...rows.map((row) => headers.map((header) => `"${String(row[header] ?? "").replace(/"/g, '""')}"`).join(","))
  ].join("\n");
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="kidsville-exam-results.csv"');
  res.send(csv);
}));

app.get("/api/academic-sessions", auth, allow("admin", "teacher"), asyncRoute(async (_req, res) => {
  const result = await db.query("SELECT * FROM academic_sessions ORDER BY active DESC,year DESC,id DESC");
  res.json(result.rows);
}));

app.post("/api/academic-sessions", auth, allow("admin"), asyncRoute(async (req, res) => {
  const name = String(req.body?.name || "").trim();
  const year = Number(req.body?.year || new Date().getFullYear());
  if (!name) return res.status(400).json({ error: "Academic session name is required." });
  if (!Number.isInteger(year) || year < 1900 || year > 9999) {
    return res.status(400).json({ error: "Academic session year is invalid." });
  }
  try {
    const result = await db.transaction(async (client) => {
      if (req.body?.active) await client.query("UPDATE academic_sessions SET active=0");
      const inserted = await client.query(
        "INSERT INTO academic_sessions(name,year,active) VALUES($1,$2,$3) RETURNING id,name,year,active",
        [name, year, req.body?.active ? 1 : 0]
      );
      return inserted.rows[0];
    });
    res.json(result);
  } catch (error) {
    if (error.code === "23505") return res.status(409).json({ error: "Academic session already exists." });
    throw error;
  }
}));

app.get("/api/student-ids/register", auth, allow("admin"), asyncRoute(async (req, res) => {
  const conditions = ["u.role='student'"];
  const values = [];
  if (req.query.class_id) {
    const classId = Number(req.query.class_id);
    if (!Number.isInteger(classId) || classId <= 0) return res.status(400).json({ error: "Select a valid class." });
    values.push(classId);
    conditions.push(`u.class_id=$${values.length}`);
  }
  if (req.query.session_id) {
    const sessionId = Number(req.query.session_id);
    if (!Number.isInteger(sessionId) || sessionId <= 0) return res.status(400).json({ error: "Select a valid academic session." });
    values.push(sessionId);
    conditions.push(`EXISTS (
      SELECT 1 FROM student_id_records r
      WHERE r.student_id=u.id AND r.academic_session_id=$${values.length}
    )`);
  }
  const result = await db.query(`
    SELECT u.id,u.full_name,u.username,u.admission_no,u.class_id,u.created_at,c.name AS class_name
    FROM users u JOIN classes c ON c.id=u.class_id
    WHERE ${conditions.join(" AND ")} ORDER BY c.name,u.full_name
  `, values);
  res.json(result.rows);
}));

app.get("/api/student-ids/overview", auth, allow("admin"), asyncRoute(async (req, res) => {
  const classId = Number(req.query.class_id);
  if (!Number.isInteger(classId) || classId <= 0) return res.status(400).json({ error: "Select a class." });
  const result = await db.query(`
    SELECT id,full_name,username,admission_no
    FROM users WHERE role='student' AND class_id=$1 ORDER BY full_name
  `, [classId]);
  const existing = result.rows.filter((student) => String(student.admission_no || "").trim()).length;
  res.json({
    total: result.rows.length,
    existing,
    missing: result.rows.length - existing,
    students: result.rows.map((student) => ({ ...student, student_id: String(student.admission_no || "").trim() }))
  });
}));

app.post("/api/student-ids/generate", auth, allow("admin"), asyncRoute(async (req, res) => {
  const classId = Number(req.body?.class_id);
  const sessionId = req.body?.academic_session_id ? Number(req.body.academic_session_id) : null;
  if (!Number.isInteger(classId) || classId <= 0) return res.status(400).json({ error: "Select a class." });
  try {
    const generated = await db.transaction(async (client) => {
      const students = await client.query(`
        SELECT id,admission_no FROM users
        WHERE role='student' AND class_id=$1 ORDER BY id FOR UPDATE
      `, [classId]);
      const ids = [];
      for (const student of students.rows) {
        if (String(student.admission_no || "").trim()) continue;
        ids.push(await generateNextStudentId(client, student.id, classId, sessionId));
      }
      return ids;
    });
    res.json({ ok: true, generated: generated.length, student_ids: generated });
  } catch (error) {
    if (error.code === "23503") return res.status(400).json({ error: "Select a valid class and academic session." });
    throw error;
  }
}));

app.get("/api/dashboard", auth, asyncRoute(async (req, res) => {
  if (req.user.role === "student") {
    const result = await db.query("SELECT COUNT(*) AS n FROM attempts WHERE student_id=$1", [req.user.id]);
    return res.json({ attempts: Number(result.rows[0].n) });
  }
  if (req.user.role === "teacher") {
    const [exams, students] = await Promise.all([
      db.query("SELECT COUNT(*) AS n FROM exams WHERE teacher_id=$1", [req.user.id]),
      db.query(`
        SELECT COUNT(DISTINCT u.id) AS n FROM users u
        JOIN assignments a ON a.class_id=u.class_id
        WHERE a.teacher_id=$1 AND u.role='student'
      `, [req.user.id])
    ]);
    return res.json({ exams: Number(exams.rows[0].n), students: Number(students.rows[0].n) });
  }
  const queries = [
    ["students", "SELECT COUNT(*) AS n FROM users WHERE role='student'"],
    ["teachers", "SELECT COUNT(*) AS n FROM users WHERE role='teacher'"],
    ["classes", "SELECT COUNT(*) AS n FROM classes"],
    ["subjects", "SELECT COUNT(*) AS n FROM subjects"],
    ["exams", "SELECT COUNT(*) AS n FROM exams"],
    ["attempts", "SELECT COUNT(*) AS n FROM attempts"]
  ];
  const counts = await Promise.all(queries.map(([, sql]) => db.query(sql)));
  res.json(Object.fromEntries(queries.map(([name], index) => [name, Number(counts[index].rows[0].n)])));
}));

app.get("*", (req, res, next) => {
  if (req.path.startsWith("/api/") || ["/health", "/healthz"].includes(req.path)) {
    return res.status(404).json({ error: "Not found." });
  }
  res.sendFile(path.join(__dirname, "..", "public", "index.html"), (error) => {
    if (error) next(error);
  });
});

app.use((error, req, res, next) => {
  console.error(JSON.stringify({
    level: "error",
    event: "api_request_failed",
    requestId: req.requestId,
    method: req.method,
    path: req.path,
    errorName: error.name,
    code: error.code || undefined
  }));
  if (res.headersSent) return next(error);
  res.status(500).json({
    error: "An unexpected server error occurred.",
    request_id: req.requestId
  });
});

const PORT = Number(process.env.PORT || 4173);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error("PORT must be a valid TCP port.");
}
const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(JSON.stringify({
    level: "info",
    event: "api_started",
    port: PORT,
    host: "0.0.0.0",
    environment: process.env.NODE_ENV || "development"
  }));
});

server.requestTimeout = 30000;
server.headersTimeout = 35000;

function shutdown() {
  server.close(() => {
    db.pool.end()
      .then(() => process.exit(0))
      .catch((error) => {
        console.error("Could not close the PostgreSQL pool cleanly:", error.message);
        process.exit(1);
      });
  });
}

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

module.exports = { app, server, parseImportedQuestions };
