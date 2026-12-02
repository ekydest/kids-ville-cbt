require("dotenv").config?.();
const express = require("express");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const db = require("./db");

const app = express();
app.use(cors());
app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "..", "public")));

const PORT = process.env.PORT || 4173;
const HOST = process.env.HOST;
const JWT_SECRET = process.env.JWT_SECRET || "CHANGE-THIS-DEVELOPMENT-SECRET-BEFORE-DEPLOYMENT";

function auth(req, res, next) {
  const token = (req.headers.authorization || "").replace(/^Bearer /, "");
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    const user = db.prepare("SELECT id,username,full_name,role,class_id,active FROM users WHERE id=?").get(req.user.id);
    if (!user || !user.active) return res.status(401).json({ error: "Account is inactive." });
    req.user = user;
    next();
  } catch {
    return res.status(401).json({ error: "Please log in again." });
  }
}
function allow(...roles) {
  return (req, res, next) => roles.includes(req.user.role) ? next() : res.status(403).json({ error: "You do not have permission to perform this action." });
}
function logEvent(attemptId, studentId, type, details="") {
  db.prepare("INSERT INTO security_events(attempt_id,student_id,event_type,details) VALUES(?,?,?,?)")
    .run(attemptId || null, studentId || null, type, details);
}
function teacherCanAccessExam(user, exam) {
  if (user.role === "admin") return true;
  return exam.teacher_id === user.id;
}
function studentCanAccessExam(user, exam) {
  return user.role === "student" && user.class_id === exam.class_id;
}

function classIdCode(className) {
  return String(className || "CLASS")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "")
    .replace(/^$/, "CLASS");
}

function currentAcademicSession() {
  let session = db.prepare("SELECT * FROM academic_sessions WHERE active=1 ORDER BY id DESC").get();
  if (!session) {
    const year = new Date().getFullYear();
    const name = `${year}/${year + 1}`;
    const r = db.prepare("INSERT OR IGNORE INTO academic_sessions(name,year,active) VALUES(?,?,1)").run(name, year);
    session = db.prepare("SELECT * FROM academic_sessions WHERE name=?").get(name);
  }
  return session;
}

function generateNextStudentId(studentId, classId, sessionId) {
  const session = sessionId
    ? db.prepare("SELECT * FROM academic_sessions WHERE id=?").get(sessionId)
    : currentAcademicSession();
  if (!session) throw new Error("Academic session not found.");
  const klass = db.prepare("SELECT * FROM classes WHERE id=?").get(classId);
  const student = db.prepare("SELECT * FROM users WHERE id=? AND role='student'").get(studentId);
  if (!klass || !student) throw new Error("Student or class not found.");

  const year = Number(session.year || new Date().getFullYear());
  const transaction = db.transaction(() => {
    let sequence = db.prepare("SELECT * FROM student_id_sequences WHERE class_id=? AND year=?").get(classId, year);
    const next = sequence ? sequence.last_number + 1 : 1;
    db.prepare(`
      INSERT INTO student_id_sequences(class_id,year,last_number) VALUES(?,?,?)
      ON CONFLICT(class_id,year) DO UPDATE SET last_number=excluded.last_number
    `).run(classId, year, next);
    const generatedId = `KVA-${classIdCode(klass.name)}-${year}-${String(next).padStart(4, "0")}`;
    db.prepare("UPDATE users SET username=?,admission_no=?,student_id_generated_at=CURRENT_TIMESTAMP,student_id_year=? WHERE id=?")
      .run(generatedId, generatedId, year, studentId);
    db.prepare(`
      INSERT INTO student_id_records(student_id,generated_id,class_id,academic_session_id,year)
      VALUES(?,?,?,?,?)
    `).run(studentId, generatedId, classId, session.id, year);
    return generatedId;
  });
  return transaction();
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
      let block = source.slice(start, end).replace(/^\s*(?:(?:QUESTION|Q)\s*)?\d+\s*[.)\]:-]\s+/i, "").trim();
      if (block) blocks.push(block);
    }
  } else {
    blocks.push(...source.split(/\n\s*\n+/).map((item) => item.trim()).filter(Boolean));
  }

  return blocks.map((block, index) => {
    const markerPattern = /(?:^|[\r\n\s])(?:\(([A-Da-d])\)|([A-Da-d])[.)])\s+/g;
    const markers = Array.from(block.matchAll(markerPattern));
    const prompt = markers.length ? block.slice(0, markers[0].index).replace(/^[\s:;-]+/, "").trim() : block.trim();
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

app.post("/api/auth/login", (req, res) => {
  const { username, password, student_id } = req.body || {};
  let user;
  if (student_id !== undefined) {
    user = db.prepare("SELECT * FROM users WHERE username=? AND role='student'").get(String(student_id).trim());
    if (!user || !user.active) return res.status(401).json({ error: "Invalid student ID." });
  } else {
    user = db.prepare("SELECT * FROM users WHERE username=? AND role IN ('admin','teacher')").get(String(username || "").trim());
    if (!user || !user.active || !bcrypt.compareSync(String(password || ""), user.password_hash)) {
      return res.status(401).json({ error: "Invalid username or password." });
    }
  }
  const token = jwt.sign({ id: user.id }, JWT_SECRET, { expiresIn: "12h" });
  res.json({ token, user: { id:user.id, username:user.username, full_name:user.full_name, role:user.role, class_id:user.class_id } });
});
app.get("/api/me", auth, (req,res)=>res.json({user:req.user}));
app.patch("/api/admin/credentials", auth, allow("admin"), (req,res)=>{
  const {current_password,new_username,new_password}=req.body||{};
  const admin=db.prepare("SELECT * FROM users WHERE id=? AND role='admin'").get(req.user.id);
  if(!admin || !bcrypt.compareSync(String(current_password||""),admin.password_hash)) {
    return res.status(401).json({error:"Current password is incorrect."});
  }
  const username=String(new_username||"").trim();
  if(!username || !new_password) return res.status(400).json({error:"New username and password are required."});
  if(String(new_password).length<8) return res.status(400).json({error:"New password must contain at least 8 characters."});
  const existing=db.prepare("SELECT 1 FROM users WHERE username=? AND id!=?").get(username,admin.id);
  if(existing) return res.status(409).json({error:"That username is already in use."});
  db.prepare("UPDATE users SET username=?,password_hash=? WHERE id=?")
    .run(username,bcrypt.hashSync(String(new_password),12),admin.id);
  res.json({ok:true});
});

app.get("/api/classes", auth, allow("admin","teacher"), (req,res)=>res.json(db.prepare("SELECT * FROM classes ORDER BY name").all()));
app.post("/api/classes", auth, allow("admin"), (req,res)=>{
  const name=String(req.body.name||"").trim();
  if(!name) return res.status(400).json({error:"Class name is required."});
  try { const r=db.prepare("INSERT INTO classes(name) VALUES(?)").run(name); res.json({id:r.lastInsertRowid,name}); }
  catch { res.status(409).json({error:"Class already exists."}); }
});
app.get("/api/subjects", auth, allow("admin","teacher"), (req,res)=>res.json(db.prepare("SELECT * FROM subjects ORDER BY name").all()));
app.post("/api/subjects", auth, allow("admin"), (req,res)=>{
  const name=String(req.body.name||"").trim();
  if(!name) return res.status(400).json({error:"Subject name is required."});
  try { const r=db.prepare("INSERT INTO subjects(name) VALUES(?)").run(name); res.json({id:r.lastInsertRowid,name}); }
  catch { res.status(409).json({error:"Subject already exists."}); }
});

app.get("/api/users", auth, allow("admin"), (req,res)=>{
  res.json(db.prepare(`SELECT u.id,u.username,u.full_name,u.role,u.admission_no,u.class_id,u.active,c.name AS class_name
    FROM users u LEFT JOIN classes c ON c.id=u.class_id ORDER BY u.role,u.full_name`).all());
});
app.post("/api/users", auth, allow("admin"), (req,res)=>{
  const {username,password,full_name,role,admission_no,class_id,academic_session_id}=req.body||{};
  if(!full_name||!["teacher","student"].includes(role)) return res.status(400).json({error:"Full name and valid role are required."});
  if(role==="teacher" && (!username||!password)) return res.status(400).json({error:"Teacher username and password are required."});
  if(role==="teacher" && String(password).length<8) return res.status(400).json({error:"Password must contain at least 8 characters."});
  if(role==="student" && !class_id) return res.status(400).json({error:"Assign a class to the student."});
  try {
    let loginId;
    if(role==="student") loginId=null;
    else loginId=String(username).trim();
    const generatedPassword=role==="student"?crypto.randomBytes(32).toString("hex"):String(password);
    const hash=bcrypt.hashSync(generatedPassword,12);
    const createAndGenerate = db.transaction(() => {
      if(role==="student") {
        loginId=`PENDING-${crypto.randomBytes(8).toString("hex").toUpperCase()}`;
      }
      const r=db.prepare("INSERT INTO users(username,password_hash,full_name,role,admission_no,class_id) VALUES(?,?,?,?,?,?)")
        .run(loginId,hash,String(full_name).trim(),role,admission_no||null,class_id||null);
      const studentId=r.lastInsertRowid;
      if(role==="student") {
        loginId=generateNextStudentId(studentId,Number(class_id),academic_session_id?Number(academic_session_id):null);
      }
      return {id:studentId,username:loginId,full_name,role};
    });
    const created=createAndGenerate();
    res.json(created);
  } catch { res.status(409).json({error:"Username already exists."}); }
});
app.patch("/api/users/:id/status", auth, allow("admin"), (req,res)=>{
  db.prepare("UPDATE users SET active=? WHERE id=? AND role!='admin'").run(req.body.active?1:0,req.params.id);
  res.json({ok:true});
});
app.post("/api/assignments", auth, allow("admin"), (req,res)=>{
  const {teacher_id,class_id,subject_id}=req.body||{};
  try {
    db.prepare("INSERT INTO assignments(teacher_id,class_id,subject_id) VALUES(?,?,?)").run(teacher_id,class_id,subject_id);
    res.json({ok:true});
  } catch { res.status(400).json({error:"Assignment invalid or already exists."}); }
});
app.get("/api/assignments", auth, allow("admin"), (req,res)=>{
  res.json(db.prepare(`SELECT a.*,u.full_name AS teacher_name,c.name AS class_name,s.name AS subject_name
    FROM assignments a JOIN users u ON u.id=a.teacher_id JOIN classes c ON c.id=a.class_id JOIN subjects s ON s.id=a.subject_id`).all());
});

app.get("/api/exams", auth, (req,res)=>{
  let rows;
  if(req.user.role==="admin") rows=db.prepare(`SELECT e.*,c.name AS class_name,s.name AS subject_name,u.full_name AS teacher_name
    FROM exams e JOIN classes c ON c.id=e.class_id JOIN subjects s ON s.id=e.subject_id JOIN users u ON u.id=e.teacher_id ORDER BY e.start_at DESC`).all();
  else if(req.user.role==="teacher") rows=db.prepare(`SELECT e.*,c.name AS class_name,s.name AS subject_name,u.full_name AS teacher_name
    FROM exams e JOIN classes c ON c.id=e.class_id JOIN subjects s ON s.id=e.subject_id JOIN users u ON u.id=e.teacher_id WHERE e.teacher_id=? ORDER BY e.start_at DESC`).all(req.user.id);
  else rows=db.prepare(`SELECT e.*,c.name AS class_name,s.name AS subject_name,u.full_name AS teacher_name
    FROM exams e JOIN classes c ON c.id=e.class_id JOIN subjects s ON s.id=e.subject_id JOIN users u ON u.id=e.teacher_id
    WHERE e.class_id=? AND e.status!='draft' ORDER BY e.start_at DESC`).all(req.user.class_id || -1);
  res.json(rows);
});
app.post("/api/exams", auth, allow("admin","teacher"), (req,res)=>{
  const {title,class_id,subject_id,start_at,close_at,duration_minutes,total_marks,pass_mark,academic_session_id}=req.body||{};
  if(!title||!class_id||!subject_id||!start_at||!close_at||!duration_minutes) return res.status(400).json({error:"Complete all required examination fields."});
  if(new Date(close_at)<=new Date(start_at)) return res.status(400).json({error:"Closing time must be after start time."});
  if(req.user.role==="teacher") {
    const assigned=db.prepare("SELECT 1 FROM assignments WHERE teacher_id=? AND class_id=? AND subject_id=?").get(req.user.id,class_id,subject_id);
    if(!assigned) return res.status(403).json({error:"You are not assigned to this class and subject."});
  }
  const sessionId=academic_session_id?Number(academic_session_id):currentAcademicSession()?.id||null;
  const r=db.prepare(`INSERT INTO exams(title,class_id,subject_id,teacher_id,start_at,close_at,duration_minutes,total_marks,pass_mark,status,academic_session_id)
    VALUES(?,?,?,?,?,?,?,?,?, 'scheduled',?)`).run(title,class_id,subject_id,req.user.id,start_at,close_at,duration_minutes,total_marks||0,pass_mark||40,sessionId);
  res.json({id:r.lastInsertRowid});
});
app.post("/api/exams/:id/questions", auth, allow("admin","teacher"), (req,res)=>{
  const exam=db.prepare("SELECT * FROM exams WHERE id=?").get(req.params.id);
  if(!exam) return res.status(404).json({error:"Examination not found."});
  if(!teacherCanAccessExam(req.user,exam)) return res.status(403).json({error:"Not your examination."});
  if(new Date(exam.start_at)<=new Date()) return res.status(400).json({error:"Questions cannot be changed after the examination starts."});
  const q=req.body||{};
  if(!q.prompt||!q.option_a||!q.option_b||!q.option_c||!q.option_d||!["A","B","C","D"].includes(q.correct_option)) return res.status(400).json({error:"Provide the question, four options and correct answer."});
  db.prepare(`INSERT INTO questions(exam_id,prompt,option_a,option_b,option_c,option_d,correct_option,marks,explanation)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(exam.id,q.prompt,q.option_a,q.option_b,q.option_c,q.option_d,q.correct_option,q.marks||1,q.explanation||"");
  const total=db.prepare("SELECT COALESCE(SUM(marks),0) AS total FROM questions WHERE exam_id=?").get(exam.id).total;
  db.prepare("UPDATE exams SET total_marks=? WHERE id=?").run(total,exam.id);
  res.json({ok:true,total_marks:total});
});
app.post("/api/questions/parse", auth, allow("admin","teacher"), (req,res)=>{
  const questions=parseImportedQuestions(req.body?.text);
  res.json({questions});
});
app.post("/api/exams/:id/questions/bulk", auth, allow("admin","teacher"), (req,res)=>{
  const exam=db.prepare("SELECT * FROM exams WHERE id=?").get(req.params.id);
  if(!exam) return res.status(404).json({error:"Examination not found."});
  if(!teacherCanAccessExam(req.user,exam)) return res.status(403).json({error:"Not your examination."});
  if(new Date(exam.start_at)<=new Date()) return res.status(400).json({error:"Questions cannot be changed after the examination starts."});
  const questions=Array.isArray(req.body?.questions)?req.body.questions:[];
  if(!questions.length) return res.status(400).json({error:"No questions were provided."});
  for(let i=0;i<questions.length;i++) {
    const q=questions[i];
    if(!String(q.prompt||"").trim()) return res.status(400).json({error:`Question ${i+1} is empty.`});
    if(!q.option_a||!q.option_b||!q.option_c||!q.option_d) return res.status(400).json({error:`Question ${i+1} is missing one or more options.`});
    if(!["A","B","C","D"].includes(String(q.correct_option||"").toUpperCase())) return res.status(400).json({error:`Question ${i+1} has no valid answer key.`});
  }
  const replace=req.body?.replace===true;
  if(!replace) {
    const existing=db.prepare("SELECT COUNT(*) AS n FROM questions WHERE exam_id=?").get(exam.id).n;
    if(existing>0) return res.status(409).json({error:"This examination already has questions. Confirm replacement or add them to an empty examination."});
  }
  const importQuestions=db.transaction(()=>{
    if(replace) db.prepare("DELETE FROM questions WHERE exam_id=?").run(exam.id);
    const insert=db.prepare(`INSERT INTO questions(exam_id,prompt,option_a,option_b,option_c,option_d,correct_option,marks,explanation)
      VALUES(?,?,?,?,?,?,?,?,?)`);
    for(const q of questions) {
      insert.run(exam.id,String(q.prompt).trim(),String(q.option_a).trim(),String(q.option_b).trim(),String(q.option_c).trim(),String(q.option_d).trim(),
        String(q.correct_option).toUpperCase(),Number(q.marks||1),String(q.explanation||""));
    }
    const total=db.prepare("SELECT COALESCE(SUM(marks),0) AS total FROM questions WHERE exam_id=?").get(exam.id).total;
    db.prepare("UPDATE exams SET total_marks=? WHERE id=?").run(total,exam.id);
  });
  importQuestions();
  res.json({ok:true,imported:questions.length});
});
app.get("/api/exams/:id/questions", auth, (req,res)=>{
  const exam=db.prepare("SELECT * FROM exams WHERE id=?").get(req.params.id);
  if(!exam) return res.status(404).json({error:"Examination not found."});
  if(req.user.role==="student") {
    const attempt=db.prepare("SELECT * FROM attempts WHERE exam_id=? AND student_id=?").get(exam.id,req.user.id);
    if(!attempt) return res.status(403).json({error:"Start the examination first."});
  } else if(!teacherCanAccessExam(req.user,exam)) return res.status(403).json({error:"Access denied."});
  const questions=db.prepare("SELECT id,prompt,option_a,option_b,option_c,option_d,marks FROM questions WHERE exam_id=? ORDER BY id").all(exam.id);
  res.json(questions);
});
app.post("/api/exams/:id/start", auth, allow("student"), (req,res)=>{
  const exam=db.prepare("SELECT * FROM exams WHERE id=?").get(req.params.id);
  if(!exam||!studentCanAccessExam(req.user,exam)) return res.status(404).json({error:"Examination not available for your class."});
  const now=new Date();
  const start=new Date(exam.start_at), close=new Date(exam.close_at);
  if(now<start) return res.status(403).json({error:"This examination has not started. Please wait until the scheduled time."});
  if(now>=close) return res.status(403).json({error:"The examination closing time has passed."});
  const existing=db.prepare("SELECT * FROM attempts WHERE exam_id=? AND student_id=?").get(exam.id,req.user.id);
  if(existing) return res.status(409).json({error:"You have already started or completed this examination. Contact your teacher if you need assistance."});
  const deadline=new Date(Math.min(now.getTime()+exam.duration_minutes*60000,close.getTime())).toISOString();
  const r=db.prepare("INSERT INTO attempts(exam_id,student_id,started_at,deadline_at) VALUES(?,?,?,?)").run(exam.id,req.user.id,now.toISOString(),deadline);
  res.json({attempt_id:r.lastInsertRowid,deadline_at:deadline});
});
app.post("/api/attempts/:id/answer", auth, allow("student"), (req,res)=>{
  const attempt=db.prepare("SELECT * FROM attempts WHERE id=? AND student_id=?").get(req.params.id,req.user.id);
  if(!attempt||attempt.status!=="in_progress") return res.status(403).json({error:"Attempt is not active."});
  if(new Date()>=new Date(attempt.deadline_at)) return res.status(403).json({error:"Examination time has expired."});
  const {question_id,selected_option}=req.body||{};
  if(!["A","B","C","D",null].includes(selected_option)) return res.status(400).json({error:"Invalid answer."});
  const question=db.prepare("SELECT id FROM questions WHERE id=? AND exam_id=?").get(question_id,attempt.exam_id);
  if(!question) return res.status(404).json({error:"Question not found."});
  db.prepare(`INSERT INTO answers(attempt_id,question_id,selected_option) VALUES(?,?,?)
    ON CONFLICT(attempt_id,question_id) DO UPDATE SET selected_option=excluded.selected_option,updated_at=CURRENT_TIMESTAMP`)
    .run(attempt.id,question_id,selected_option);
  res.json({ok:true});
});
app.get("/api/attempts/active", auth, allow("student"), (req,res)=>{
  const active=db.prepare("SELECT 1 FROM attempts WHERE student_id=? AND status='in_progress' LIMIT 1").get(req.user.id);
  res.json({active:Boolean(active)});
});
function submitAttempt(attemptId, studentId, status="submitted") {
  const attempt=db.prepare("SELECT * FROM attempts WHERE id=? AND student_id=?").get(attemptId,studentId);
  if(!attempt||attempt.status!=="in_progress") return null;
  const score=db.prepare(`SELECT COALESCE(SUM(CASE WHEN a.selected_option=q.correct_option THEN q.marks ELSE 0 END),0) AS score
    FROM questions q LEFT JOIN answers a ON a.question_id=q.id AND a.attempt_id=? WHERE q.exam_id=?`).get(attempt.id,attempt.exam_id).score;
  const now=new Date().toISOString();
  db.prepare("UPDATE attempts SET status=?,submitted_at=?,score=? WHERE id=?").run(status,now,score,attempt.id);
  return {score,submitted_at:now,status};
}
app.post("/api/attempts/:id/submit", auth, allow("student"), (req,res)=>{
  const result=submitAttempt(req.params.id,req.user.id,"submitted");
  if(!result) return res.status(409).json({error:"Attempt has already been submitted or is unavailable."});
  res.json(result);
});
app.post("/api/attempts/:id/violation", auth, allow("student"), (req,res)=>{
  const attempt=db.prepare("SELECT * FROM attempts WHERE id=? AND student_id=?").get(req.params.id,req.user.id);
  if(!attempt||attempt.status!=="in_progress") return res.status(404).json({error:"Active attempt not found."});
  db.prepare("UPDATE attempts SET violation_count=violation_count+1 WHERE id=?").run(attempt.id);
  logEvent(attempt.id,req.user.id,String(req.body.event_type||"focus_loss"),String(req.body.details||""));
  const updated=db.prepare("SELECT violation_count FROM attempts WHERE id=?").get(attempt.id);
  if(updated.violation_count>=3) {
    const result=submitAttempt(attempt.id,req.user.id,"terminated");
    return res.json({terminated:true,violation_count:updated.violation_count,result});
  }
  res.json({terminated:false,violation_count:updated.violation_count});
});
app.get("/api/results", auth, (req,res)=>{
  let rows;
  const base=`SELECT a.id AS attempt_id,a.status,a.score,a.started_at,a.submitted_at,a.violation_count,
    u.full_name AS student_name,u.admission_no,c.name AS class_name,e.title AS exam_title,s.name AS subject_name,e.total_marks,e.pass_mark
    FROM attempts a JOIN users u ON u.id=a.student_id JOIN exams e ON e.id=a.exam_id
    JOIN classes c ON c.id=e.class_id JOIN subjects s ON s.id=e.subject_id`;
  if(req.user.role==="student") rows=db.prepare(base+" WHERE a.student_id=? ORDER BY a.started_at DESC").all(req.user.id);
  else if(req.user.role==="teacher") rows=db.prepare(base+" WHERE e.teacher_id=? ORDER BY a.started_at DESC").all(req.user.id);
  else rows=db.prepare(base+" ORDER BY a.started_at DESC").all();
  res.json(rows);
});
app.get("/api/security-events", auth, allow("admin","teacher"), (req,res)=>{
  const rows=req.user.role==="admin"
    ? db.prepare(`SELECT se.*,u.full_name AS student_name FROM security_events se LEFT JOIN users u ON u.id=se.student_id ORDER BY se.created_at DESC`).all()
    : db.prepare(`SELECT se.*,u.full_name AS student_name FROM security_events se LEFT JOIN users u ON u.id=se.student_id JOIN attempts a ON a.id=se.attempt_id JOIN exams e ON e.id=a.exam_id WHERE e.teacher_id=? ORDER BY se.created_at DESC`).all(req.user.id);
  res.json(rows);
});
app.get("/api/results.csv", auth, allow("admin","teacher"), (req,res)=>{
  const rows=req.user.role==="admin"
    ? db.prepare(`SELECT u.full_name,u.admission_no,c.name AS class_name,s.name AS subject,e.title,a.score,e.total_marks,a.status,a.started_at,a.submitted_at
      FROM attempts a JOIN users u ON u.id=a.student_id JOIN exams e ON e.id=a.exam_id JOIN classes c ON c.id=e.class_id JOIN subjects s ON s.id=e.subject_id ORDER BY a.started_at DESC`).all()
    : db.prepare(`SELECT u.full_name,u.admission_no,c.name AS class_name,s.name AS subject,e.title,a.score,e.total_marks,a.status,a.started_at,a.submitted_at
      FROM attempts a JOIN users u ON u.id=a.student_id JOIN exams e ON e.id=a.exam_id JOIN classes c ON c.id=e.class_id JOIN subjects s ON s.id=e.subject_id WHERE e.teacher_id=? ORDER BY a.started_at DESC`).all(req.user.id);
  const headers=Object.keys(rows[0]||{student:"No results"});
  const csv=[headers.join(","),...rows.map(r=>headers.map(h=>'"'+String(r[h]??"").replace(/"/g,'""')+'"').join(","))].join("\n");
  res.setHeader("Content-Type","text/csv");
  res.setHeader("Content-Disposition",'attachment; filename="kidsville-exam-results.csv"');
  res.send(csv);
});

app.get("/api/academic-sessions", auth, allow("admin","teacher"), (req,res)=>{
  res.json(db.prepare("SELECT * FROM academic_sessions ORDER BY active DESC,year DESC,id DESC").all());
});
app.post("/api/academic-sessions", auth, allow("admin"), (req,res)=>{
  const name=String(req.body?.name||"").trim();
  const year=Number(req.body?.year||new Date().getFullYear());
  if(!name) return res.status(400).json({error:"Academic session name is required."});
  try {
    if(req.body?.active) db.prepare("UPDATE academic_sessions SET active=0").run();
    const r=db.prepare("INSERT INTO academic_sessions(name,year,active) VALUES(?,?,?)").run(name,year,req.body?.active?1:0);
    res.json({id:r.lastInsertRowid,name,year,active:req.body?.active?1:0});
  } catch(_) {
    res.status(409).json({error:"Academic session already exists."});
  }
});
app.get("/api/student-ids/register", auth, allow("admin"), (req,res)=>{
  const sessionId=req.query.session_id?Number(req.query.session_id):null;
  const classId=req.query.class_id?Number(req.query.class_id):null;
  let sql=`SELECT u.id,u.full_name,u.username,u.admission_no,u.class_id,u.created_at,c.name AS class_name
    FROM users u JOIN classes c ON c.id=u.class_id WHERE u.role='student'`;
  const params=[];
  if(classId){sql+=" AND u.class_id=?";params.push(classId);}
  if(sessionId){sql+=" AND EXISTS (SELECT 1 FROM student_id_records r WHERE r.student_id=u.id AND r.academic_session_id=?)";params.push(sessionId);}
  sql+=" ORDER BY c.name,u.full_name";
  res.json(db.prepare(sql).all(...params));
});
app.get("/api/student-ids/overview", auth, allow("admin"), (req,res)=>{
  const classId=Number(req.query.class_id);
  if(!classId) return res.status(400).json({error:"Select a class."});
  const students=db.prepare("SELECT id,full_name,username,admission_no FROM users WHERE role='student' AND class_id=? ORDER BY full_name").all(classId);
  const existing=students.filter(s=>String(s.admission_no||"").trim()).length;
  res.json({
    total:students.length,
    existing,
    missing:students.length-existing,
    students:students.map(s=>({...s,student_id:String(s.admission_no||"").trim()}))
  });
});
app.post("/api/student-ids/generate", auth, allow("admin"), (req,res)=>{
  const classId=Number(req.body?.class_id);
  const sessionId=req.body?.academic_session_id?Number(req.body.academic_session_id):null;
  if(!classId) return res.status(400).json({error:"Select a class."});
  const students=db.prepare("SELECT id,admission_no,username FROM users WHERE role='student' AND class_id=?").all(classId);
  const generate=db.transaction(()=>{
    const ids=[];
    for(const student of students) {
      if(String(student.admission_no||"").trim()) continue;
      ids.push(generateNextStudentId(student.id,classId,sessionId));
    }
    return ids;
  });
  try {
    const generated=generate();
    res.json({ok:true,generated:generated.length,student_ids:generated});
  } catch(err) {
    res.status(400).json({error:err.message||"Could not generate student IDs."});
  }
});

app.get("/api/dashboard", auth, (req,res)=>{
  if(req.user.role==="student") {
    const attempts=db.prepare("SELECT COUNT(*) AS n FROM attempts WHERE student_id=?").get(req.user.id).n;
    return res.json({attempts});
  }
  if(req.user.role==="teacher") {
    const exams=db.prepare("SELECT COUNT(*) AS n FROM exams WHERE teacher_id=?").get(req.user.id).n;
    const students=db.prepare(`SELECT COUNT(DISTINCT u.id) AS n FROM users u JOIN assignments a ON a.class_id=u.class_id WHERE a.teacher_id=? AND u.role='student'`).get(req.user.id).n;
    return res.json({exams,students});
  }
  res.json({
    students:db.prepare("SELECT COUNT(*) AS n FROM users WHERE role='student'").get().n,
    teachers:db.prepare("SELECT COUNT(*) AS n FROM users WHERE role='teacher'").get().n,
    classes:db.prepare("SELECT COUNT(*) AS n FROM classes").get().n,
    subjects:db.prepare("SELECT COUNT(*) AS n FROM subjects").get().n,
    exams:db.prepare("SELECT COUNT(*) AS n FROM exams").get().n,
    attempts:db.prepare("SELECT COUNT(*) AS n FROM attempts").get().n
  });
});

app.get("*",(req,res)=>res.sendFile(path.join(__dirname,"..","public","index.html")));
const server=HOST
  ?app.listen(PORT,HOST,()=>console.log(`Kids-Ville CBT server running at http://${HOST}:${PORT}`))
  :app.listen(PORT,()=>console.log(`Kids-Ville CBT server running at http://localhost:${PORT}`));
module.exports={app,server};
