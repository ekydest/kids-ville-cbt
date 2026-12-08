const $ = (id) => document.getElementById(id);
let token = sessionStorage.getItem("kv_token") || "";
let currentUser = null;
let activeAttempt = null;
let activeQuestions = [];
let activeExam = null;
let timerInterval = null;
let currentQuestionIndex = 0;
let focusWarnings = 0;
let apiBaseUrl = window.location.protocol === "https:" ? window.location.origin : "";
let deploymentError = "";
let deploymentReady = Promise.resolve();
let cloudConnected = false;
let pendingOperationsCount = 0;
let connectionMonitor;
let checkingConnection = false;
let restoringSession = false;
let timerDeadlineMs = 0;
let timerStartedAt = 0;
let submissionSuccessUntil = 0;
let scheduleRefreshInterval;
let refreshingSchedule = false;
let flushPromise = null;
let flushAgain = false;
let flushBlocked = false;
let submissionQueued = false;
let submittingAttempt = false;
let submissionStorageFailed = false;

function setConnectionStatus(status) {
  const indicator = $("connection");
  if (!indicator) return;
  indicator.textContent = status;
  indicator.dataset.state = status.toLowerCase().replace(/\s+/g, "-");
  indicator.title = status;
}

function setSubmissionStatus(status) {
  const indicator = $("syncStatus");
  if (!indicator) return;
  const shownStatus = !status && performance.now() < submissionSuccessUntil
    ? "Submission successful"
    : status;
  indicator.textContent = shownStatus;
  indicator.dataset.state = shownStatus.toLowerCase().replace(/\s+/g, "-");
  indicator.classList.toggle("hidden",!shownStatus);
  indicator.title = pendingOperationsCount && !cloudConnected
    ? `${pendingOperationsCount} response operation(s) are encrypted locally and awaiting the cloud connection.`
    : shownStatus;
}

function setCloudConnected(connected) {
  cloudConnected = connected;
  if (!connected) {
    setConnectionStatus("Connection lost");
  } else if (pendingOperationsCount) {
    setConnectionStatus("Connected");
    setSubmissionStatus("Submission pending");
  } else {
    setConnectionStatus("Connected");
  }
}

if (window.kidsvilleDesktop?.getDeploymentConfig) {
  $("connectionSettingsArea").classList.remove("hidden");
  deploymentReady = window.kidsvilleDesktop.getDeploymentConfig().then(config => {
    if (config?.error) throw new Error(config.error);
    apiBaseUrl = config.serverUrl || "";
    setConnectionStatus(apiBaseUrl ? "Connecting" : "Connection lost");
    $("deploymentServerUrl").value = apiBaseUrl;
    $("deploymentSummary").textContent = apiBaseUrl
      ? `Using cloud API: ${apiBaseUrl}`
      : "Client mode: configure the public HTTPS cloud API address before signing in.";
  }).catch(error => {
    deploymentError = error.message || "Could not load connection settings.";
    setConnectionStatus("Connection lost");
  });
}
window.addEventListener("online",()=>{
  setConnectionStatus("Connecting");
  window.kidsvilleDesktop?.notifyOnline();
  void checkCloudConnection();
});
window.addEventListener("offline",()=>setCloudConnected(false));

async function api(url, options={}) {
  await deploymentReady;
  if (deploymentError) throw new Error(deploymentError);
  if (!apiBaseUrl) throw new Error("Configure the public HTTPS cloud API address before signing in.");
  const headers = { "Content-Type":"application/json", ...(options.headers||{}) };
  if(token) headers.Authorization = `Bearer ${token}`;
  let response;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(),15000);
  try {
    response = await fetch(new URL(url,apiBaseUrl),{
      ...options,
      headers,
      signal:options.signal||controller.signal
    });
  } catch (error) {
    setCloudConnected(false);
    const networkError = new Error(`Cannot reach the cloud API at ${apiBaseUrl}. Check the internet connection and service status.`);
    networkError.networkError = true;
    throw networkError;
  } finally {
    clearTimeout(timeout);
  }
  setCloudConnected(true);
  const data = response.headers.get("content-type")?.includes("application/json") ? await response.json() : await response.text();
  if(!response.ok) {
    const requestError = new Error(data.error || "Request failed.");
    requestError.status = response.status;
    throw requestError;
  }
  return data;
}

async function getExamOutbox() {
  if (!window.kidsvilleDesktop?.getExamOutbox || !currentUser) return [];
  const result = await window.kidsvilleDesktop.getExamOutbox(currentUser.id);
  if (result?.error) throw new Error(result.error);
  return result.operations || [];
}

async function updatePendingOperationCount() {
  try {
    pendingOperationsCount = (await getExamOutbox()).length;
    setConnectionStatus(cloudConnected ? "Connected" : "Connection lost");
    setSubmissionStatus(pendingOperationsCount ? "Submission pending" : "");
  } catch (error) {
    setConnectionStatus("Connection lost");
    toast(error.message);
  }
}

async function enqueueExamOperation(operation) {
  if (!window.kidsvilleDesktop?.enqueueExamOperation || !currentUser) {
    throw new Error("Secure response storage is available only in the installed client application.");
  }
  const result = await window.kidsvilleDesktop.enqueueExamOperation({
    ...operation,
    id: crypto.randomUUID(),
    userId: currentUser.id
  });
  if (result?.error) throw new Error(result.error);
  await updatePendingOperationCount();
  setSubmissionStatus("Submission pending");
  return result.id;
}

async function acknowledgeExamOperation(operationId) {
  const result = await window.kidsvilleDesktop.acknowledgeExamOperation(currentUser.id, operationId);
  if (result?.error) throw new Error(result.error);
  await updatePendingOperationCount();
}

function showSubmissionSuccess(result) {
  if (activeAttempt && Number(activeAttempt) !== Number(result.attempt_id)) return;
  window.kidsvilleDesktop?.setExaminationActive(false, token);
  activeAttempt = null;
  submissionQueued = false;
  submissionStorageFailed = false;
  clearInterval(timerInterval);
  $("logoutBtn").disabled = false;
  $("content").innerHTML = panel("Examination submitted",`
    <h2 class="success">Your examination has been submitted.</h2>
    <p>Your score: <strong>${result.score}</strong></p>
    <p class="muted">Your attempt is now closed. Contact your teacher for further information.</p>`,true);
  if (!pendingOperationsCount) {
    submissionSuccessUntil=performance.now()+4000;
    setSubmissionStatus("Submission successful");
    setTimeout(() => {
      if (!pendingOperationsCount) setSubmissionStatus("");
    },4000);
  }
}

async function sendExamOperation(operation) {
  if (operation.type === "answer") {
    return api(`/api/attempts/${operation.attemptId}/answer`,{
      method:"POST",
      body:JSON.stringify({question_id:operation.questionId,selected_option:operation.selectedOption})
    });
  }
  if (operation.type === "violation") {
    const result = await api(`/api/attempts/${operation.attemptId}/violation`,{
      method:"POST",
      body:JSON.stringify({
        event_type:operation.eventType,
        details:operation.details,
        operation_id:operation.id
      })
    });
    if (result.terminated && result.result) showSubmissionSuccess({ ...result.result, attempt_id:operation.attemptId });
    return result;
  }
  return api(`/api/attempts/${operation.attemptId}/submit`,{method:"POST",body:"{}"});
}


async function flushExamOutbox() {
  if (!currentUser || currentUser.role !== "student" || !cloudConnected || flushBlocked) return;

  if (flushPromise) {
    flushAgain = true;
    return flushPromise;
  }

  flushPromise = (async () => {
    while (true) {
      flushAgain = false;

      const operations = await getExamOutbox();
      pendingOperationsCount = operations.length;

      if (!operations.length) {
        if (flushAgain) continue;
        setSubmissionStatus("");
        break;
      }

      setSubmissionStatus("Submission pending");

      const operation = operations[0];
      let result;

      try {
        result = await sendExamOperation(operation);
      } catch (error) {

        // Archive only answers explicitly rejected because exam time expired.
        if (
          operation.type === "answer" &&
          error.status === 403 &&
          error.message === "Examination time has expired."
        ) {
          const archiveResult = await window.kidsvilleDesktop.rejectExamOperation(
            currentUser.id,
            operation.id,
            error.message
          );

          if (archiveResult?.error) {
            throw new Error(archiveResult.error);
          }

          if (!archiveResult?.rejected) {
            throw new Error("The rejected answer could not be safely archived.");
          }

          await updatePendingOperationCount();

          toast("An expired answer was preserved in the encrypted rejection archive. Continuing synchronization.");

          continue;
        }

        if (error.networkError) {
          setCloudConnected(false);
        } else if (error.status === 401) {
          token = "";
          currentUser = null;
          sessionStorage.removeItem("kv_token");
          showLogin();

          $("loginError").textContent =
            "Your cloud session expired. Sign in again to sync the encrypted pending responses.";

          flushBlocked = true;

        } else if (error.status && error.status < 500) {
          flushBlocked = true;

          toast(
            `Response could not be accepted: ${error.message}. It remains encrypted on this computer.`
          );
        }

        setSubmissionStatus("Submission pending");
        break;
      }

      await acknowledgeExamOperation(operation.id);

      if (operation.type === "answer" && !pendingOperationsCount) {
        submissionSuccessUntil = performance.now() + 2500;
        setSubmissionStatus("Submission successful");

        setTimeout(() => {
          if (!pendingOperationsCount) {
            setSubmissionStatus("");
          }
        }, 2500);
      }

      if (operation.type === "submit") {
        showSubmissionSuccess({
          ...result,
          attempt_id: operation.attemptId
        });
      }
    }
  })();

  try {
    await flushPromise;
  } catch (error) {
    setSubmissionStatus("Submission pending");

    toast(
      `Pending response queue could not be processed: ${error.message}`
    );
  } finally {
    flushPromise = null;

    if (flushAgain && cloudConnected) {
      flushAgain = false;
      void flushExamOutbox();
    }
  }
}


async function refreshActiveAttempt() {
  if (!currentUser || currentUser.role !== "student" || !cloudConnected) return;
  const result = await api("/api/attempts/active");
  if (!result.attempt) {
    if (activeAttempt) {
      activeAttempt = null;
      clearInterval(timerInterval);
      $("logoutBtn").disabled = false;
      window.kidsvilleDesktop?.setExaminationActive(false,token);
      await loadDashboard();
    }
    return;
  }
  if (activeAttempt && Number(activeAttempt) === Number(result.attempt.attempt_id)) {
    resetExamTimer(result.attempt.deadline_at,result.attempt.server_now);
  }
}

async function checkCloudConnection() {
  if (checkingConnection) return;
  checkingConnection = true;
  const wasConnected = cloudConnected;
  try {
    await deploymentReady;
    if (!apiBaseUrl || navigator.onLine === false) throw new Error("Cloud API is unavailable.");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(),5000);
    let response;
    try {
      response = await fetch(new URL("/healthz",apiBaseUrl),{cache:"no-store",signal:controller.signal});
    } finally {
      clearTimeout(timeout);
    }
    if (!response.ok) throw new Error("Cloud API health check failed.");
    setCloudConnected(true);
    if (!wasConnected) {
      if (currentUser?.role === "student" && activeAttempt) {
        await refreshActiveAttempt();
      } else if (token && !currentUser) {
        await restoreSession();
      } else if (currentUser && $("dashboardView").classList.contains("hidden") === false) {
        await loadDashboard();
      }
    }
    if(currentUser&&pendingOperationsCount&&!flushBlocked)await flushExamOutbox();
  } catch (_) {
    setCloudConnected(false);
  } finally {
    checkingConnection = false;
  }
}

function startConnectionMonitor() {
  clearInterval(connectionMonitor);
  void checkCloudConnection();
  connectionMonitor = setInterval(checkCloudConnection,10000);
}
function toast(message) {
  $("toast").textContent=message; $("toast").classList.remove("hidden");
  setTimeout(()=>$("toast").classList.add("hidden"),3200);
}
function escapeHtml(value="") {
  return String(value).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}
function showLogin() {
  $("loginView").classList.remove("hidden"); $("dashboardView").classList.add("hidden"); $("logoutBtn").classList.add("hidden"); $("topNav").classList.add("hidden");
}
function showDashboard() {
  $("loginView").classList.add("hidden"); $("dashboardView").classList.remove("hidden"); $("logoutBtn").classList.remove("hidden"); renderTopNavigation();
  $("welcomeTitle").textContent=`Welcome, ${currentUser.full_name}`;
  $("welcomeSubtitle").textContent=currentUser.role==="student"
    ?"View your examinations and results"
    :"Kids-Ville Academy examination management portal";
  $("rolePill").textContent=currentUser.role;
  $("roleLabel").textContent=`${currentUser.role.toUpperCase()} DASHBOARD`;
}
$("loginForm").addEventListener("submit",async e=>{
  e.preventDefault(); $("loginError").textContent="";
  try {
    const credentials=$("loginType").value==="student"
    ?{student_id:$("studentLoginId").value.trim(),password:$("password").value}
      :{username:$("username").value,password:$("password").value};
    const result=await api("/api/auth/login",{method:"POST",body:JSON.stringify(credentials)});
    token=result.token; currentUser=result.user; sessionStorage.setItem("kv_token",token);
    flushBlocked=false;
    await updatePendingOperationCount();
    await flushExamOutbox();
    await loadDashboard();
  } catch(err) { $("loginError").textContent=err.message; }
});
function updateLoginFields() {
  const isStudent=$("loginType").value==="student";
  $("studentLoginFields").classList.toggle("hidden",!isStudent);
  $("staffLoginFields").classList.toggle("hidden",isStudent);
  $("studentLoginId").disabled=!isStudent;
  $("studentLoginId").required=isStudent;
  $("username").disabled=isStudent;
  $("username").required=!isStudent;
  $("password").disabled=false;
  $("password").required=true;
}
$("loginType").addEventListener("change",updateLoginFields);
updateLoginFields();
if (window.kidsvilleDesktop?.getDeploymentConfig) {
  $("showConnectionSettings").addEventListener("click",()=>{
    $("deploymentForm").classList.toggle("hidden");
  });
  $("deploymentServerUrl").required=true;
  $("deploymentForm").addEventListener("submit",async event=>{
    event.preventDefault();
    $("deploymentError").textContent="";
    const result=await window.kidsvilleDesktop.saveDeploymentConfig({
      serverUrl:$("deploymentServerUrl").value.trim()
    });
    if(result?.error) $("deploymentError").textContent=result.error;
  });
}
$("logoutBtn").addEventListener("click",async()=>{
  if(activeAttempt||submissionQueued||pendingOperationsCount){
    toast("Finish the examination and sync all pending responses before logging out.");
    return;
  }
  clearInterval(scheduleRefreshInterval);
  try { await api("/api/auth/logout",{method:"POST",body:"{}"}); }
  catch(err) { toast(err.message); }
  window.kidsvilleDesktop?.setExaminationActive(false,token);
  token="";currentUser=null;sessionStorage.removeItem("kv_token");showLogin();
});
async function loadDashboard() {
  showDashboard();
  $("stats").replaceChildren();
  $("content").replaceChildren();
  if(currentUser.role==="student") {
    const [stats,exams]=await Promise.all([api("/api/dashboard"),api("/api/exams")]);
    $("stats").innerHTML=Object.entries(stats).map(([k,v])=>`<div class="stat-card"><span>${escapeHtml(k.replace(/_/g," "))}</span><strong>${v}</strong></div>`).join("");
    await renderStudent(exams);
    applyNavigationSection("all");
    return;
  }
  const [stats,classes,subjects,exams,sessions]=await Promise.all([
    api("/api/dashboard"),api("/api/classes"),api("/api/subjects"),api("/api/exams"),api("/api/academic-sessions")
  ]);
  $("stats").innerHTML=Object.entries(stats).map(([k,v])=>`<div class="stat-card"><span>${escapeHtml(k.replace(/_/g," "))}</span><strong>${v}</strong></div>`).join("");
  if(currentUser.role==="admin") await renderAdmin(classes,subjects,exams,sessions);
  else if(currentUser.role==="teacher") await renderTeacher(classes,subjects,exams,sessions);
  applyNavigationSection("all");
}

async function restoreSession() {
  if (!token || restoringSession) return;
  restoringSession = true;
  try {
    const me = await api("/api/me");
    currentUser = me.user;
    await updatePendingOperationCount();
    await flushExamOutbox();
    await loadDashboard();
  } catch (error) {
    if (error.status === 401) {
      token = "";
      currentUser = null;
      sessionStorage.removeItem("kv_token");
      showLogin();
      $("loginError").textContent = error.message;
    } else {
      setCloudConnected(false);
      showLogin();
      $("loginError").textContent = "Connection lost. Reconnect to restore your cloud session; pending responses remain encrypted on this computer.";
    }
  } finally {
    restoringSession = false;
  }
}
function panel(title,body,wide=false) {
  const section=panelSection(title);
  return `<section class="panel ${wide?"wide":""}" data-section="${section}"><div class="panel-head"><h2>${title}</h2></div>${body}</section>`;
}

function panelSection(title) {
  const normalized=title.toLowerCase();
  if(normalized.includes("software updates"))return "updates";
  if(normalized.includes("question"))return "questions";
  if(normalized.includes("student id"))return "students";
  if(normalized==="registered users"||normalized.includes("teacher")||normalized.includes("administrator login"))return "users";
  if(normalized.includes("examination"))return "exams";
  if(normalized.includes("result")||normalized.includes("security events"))return "results";
  return "other";
}

function renderTopNavigation() {
  const nav=$("topNav");
  if(!nav||!currentUser)return;
  const items=currentUser.role==="admin"
    ?[["all","Dashboard"],["exams","Examinations"],["questions","Questions"],["students","Students"],["users","Users"],["results","Results"],...(window.kidsvilleDesktop?[["updates","Updates"]]:[])]
    :currentUser.role==="teacher"
      ?[["all","Dashboard"],["exams","Examinations"],["questions","Questions"],["results","Results"]]
      :[["all","Dashboard"],["exams","Examinations"],["results","Results"]];
  nav.innerHTML=items.map(([section,label])=>`<button type="button" class="nav-button" data-nav-section="${section}">${label}</button>`).join("");
  nav.classList.remove("hidden");
  nav.querySelectorAll("[data-nav-section]").forEach(button=>button.addEventListener("click",()=>{
    applyNavigationSection(button.dataset.navSection);
  }));
}

function applyNavigationSection(section) {
  document.querySelectorAll("#content .panel").forEach(card=>{
    card.classList.toggle("nav-hidden",section==="all"?card.dataset.section==="updates":card.dataset.section!==section);
  });
  document.querySelectorAll("#topNav .nav-button").forEach(item=>{
    item.classList.toggle("active",item.dataset.navSection===section);
  });
}
async function renderAdmin(classes,subjects,exams,sessions) {
  const users=await api("/api/users");
  const teachers=users.filter(u=>u.role==="teacher");
  const students=users.filter(u=>u.role==="student");
  const classOptions=classes.map(c=>`<option value="${c.id}">${escapeHtml(c.name)}</option>`).join("");
  const subjectOptions=subjects.map(s=>`<option value="${s.id}">${escapeHtml(s.name)}</option>`).join("");
  const teacherOptions=teachers.map(t=>`<option value="${t.id}">${escapeHtml(t.full_name)}</option>`).join("");
  $("content").innerHTML=
    panel("Change administrator login",`<form id="adminCredentialsForm" class="form-grid">
      <label class="full-span">Current password<input name="current_password" type="password" autocomplete="current-password" required></label>
      <label>New username<input name="new_username" autocomplete="username" required></label>
      <label>New password<input name="new_password" type="password" autocomplete="new-password" minlength="8" required></label>
      <button class="btn btn-primary full-span">Update administrator login</button></form>`)
    +panel("Create class",`<form id="classForm" class="form-grid"><label class="full-span">Class name<input name="name" placeholder="e.g. Year 7" required></label><button class="btn btn-primary">Add class</button></form>`)
    +panel("Create subject",`<form id="subjectForm" class="form-grid"><label class="full-span">Subject name<input name="name" placeholder="e.g. Mathematics" required></label><button class="btn btn-primary">Add subject</button></form>`)
    +panel("Create teacher or student",`<form id="userForm" class="form-grid">
      <label>Full name<input name="full_name" required></label>
      <label id="newUsernameField">Username<input name="username" autocomplete="off"></label>
      <label id="newPasswordField"><span id="newPasswordLabel">Initial password</span><input name="password" type="password" minlength="8" autocomplete="new-password" required></label>
      <label>Role<select id="newUserRole" name="role"><option value="teacher">Teacher</option><option value="student">Student</option></select></label>
      <p id="studentIdNotice" class="muted full-span hidden">A unique student ID will be generated automatically. Give the student that ID and the initial password to sign in.</p>
      <label>Admission number<input name="admission_no"></label><label>Class<select id="newUserClass" name="class_id"><option value="">Select class</option>${classOptions}</select></label>
      <button class="btn btn-primary full-span">Create account</button></form>`)
    +panel("Assign teacher to class and subject",`<form id="assignForm" class="form-grid">
      <label>Teacher<select name="teacher_id" required>${teacherOptions}</select></label>
      <label>Class<select name="class_id" required>${classOptions}</select></label>
      <label class="full-span">Subject<select name="subject_id" required>${subjectOptions}</select></label>
      <button class="btn btn-primary full-span">Save assignment</button></form>`)
    +bulkQuestionPanel(classes,subjects,exams,sessions)
    +studentIdPanel(classes,sessions)
    +(window.kidsvilleDesktop?updatePanel():"")
    +panel("Registered users",`<div class="table-wrap"><table><thead><tr><th>Name</th><th>Username / student ID</th><th>Role</th><th>Class</th><th>Status</th><th>Account</th></tr></thead><tbody>${users.map(u=>`<tr><td>${escapeHtml(u.full_name)}</td><td>${escapeHtml(u.username)}</td><td>${u.role}</td><td>${escapeHtml(u.class_name||"-")}</td><td>${u.active?"Active":"Inactive"}</td><td>${u.role==="admin"?"—":`<button class="btn btn-outline" data-reset-password="${u.id}" data-user-name="${escapeHtml(u.full_name)}">Set password</button>`}</td></tr>`).join("")}</tbody></table></div>`,true)
    +panel("Examinations",examTable(exams),true)
    +panel("Create examination",examForm(classes,subjects),true)
    +panel("Recent results",await resultTable(),true)
    +panel("Security events",await securityTable(),true);
  bindForm("classForm","/api/classes","Class added.");
  bindForm("subjectForm","/api/subjects","Subject added.");
  bindForm("userForm","/api/users","Account created.");
  bindForm("assignForm","/api/assignments","Teacher assignment saved.");
  bindUserActions();
  bindAdminCredentialsForm();
  bindNewUserRole();
  bindExamForm();
  bindExamActions(exams);
  bindBulkQuestionPanel(exams);
  bindStudentIdPanel();
  bindUpdatePanel();
}
function bindAdminCredentialsForm() {
  const form=$("adminCredentialsForm"); if(!form)return;
  form.addEventListener("submit",async e=>{
    e.preventDefault();
    const data=Object.fromEntries(new FormData(form));
    try {
      await api("/api/admin/credentials",{method:"PATCH",body:JSON.stringify(data)});
      form.reset();
      toast("Administrator login updated.");
    } catch(err) { toast(err.message); }
  });
}
function bindNewUserRole() {
  const role=$("newUserRole");
  const username=$("newUsernameField").querySelector("input");
  const password=$("newPasswordField").querySelector("input");
  const classId=$("newUserClass");
  const syncFields=()=>{
    const isStudent=role.value==="student";
    $("newUsernameField").classList.toggle("hidden",isStudent);
    $("studentIdNotice").classList.toggle("hidden",!isStudent);
    $("newPasswordLabel").textContent=isStudent?"Student initial password":"Teacher initial password";
    username.disabled=isStudent;
    username.required=!isStudent;
    password.disabled=false;
    password.required=true;
    classId.required=isStudent;
  };
  role.addEventListener("change",syncFields);
  syncFields();
}
function bindUserActions() {
  const dialog=$("passwordResetDialog");
  const form=$("passwordResetForm");
  let userId=null;
  document.querySelectorAll("[data-reset-password]").forEach(button=>button.addEventListener("click",()=>{
    userId=button.dataset.resetPassword;
    $("passwordResetUser").textContent=`Set a new password for ${button.dataset.userName}.`;
    $("passwordResetValue").value="";
    $("passwordResetError").textContent="";
    dialog.showModal();
  }));
  $("cancelPasswordReset").addEventListener("click",()=>dialog.close());
  form.addEventListener("submit",async event=>{
    event.preventDefault();
    $("passwordResetError").textContent="";
    try {
      await api(`/api/users/${userId}/password`,{method:"PATCH",body:JSON.stringify({password:$("passwordResetValue").value})});
      dialog.close();
      toast("Account password updated. The user must sign in again.");
    } catch(err) { $("passwordResetError").textContent=err.message; }
  });
}
async function renderTeacher(classes,subjects,exams,sessions) {
  $("content").innerHTML=panel("My examinations",examTable(exams),true)+panel("Create examination",examForm(classes,subjects),true)+bulkQuestionPanel(classes,subjects,exams,sessions)+panel("Recent results",await resultTable(),true)+panel("Security events",await securityTable(),true);
  bindExamForm(); bindExamActions(exams); bindBulkQuestionPanel(exams);
}
let bulkQuestions = [];

function bulkQuestionPanel(classes,subjects,exams,sessions) {
  const sessionOptions=(sessions||[]).map(s=>`<option value="${s.id}" ${s.active?"selected":""}>${escapeHtml(s.name)}</option>`).join("");
  const examOptions=exams.map(e=>`<option value="${e.id}">${escapeHtml(e.title)} - ${escapeHtml(e.class_name)}</option>`).join("");
  return panel("BULK QUESTION IMPORT",`
    <form id="bulkQuestionForm" class="form-grid">
      <label>Class<select id="bulkClass" name="class_id" required>${classes.map(c=>`<option value="${c.id}">${escapeHtml(c.name)}</option>`).join("")}</select></label>
      <label>Subject<select id="bulkSubject" name="subject_id" required>${subjects.map(s=>`<option value="${s.id}">${escapeHtml(s.name)}</option>`).join("")}</select></label>
      <label>Examination<select id="bulkExam" name="exam_id" required>${examOptions}</select></label>
      <label>Academic session<select id="bulkSession" name="academic_session_id" required>${sessionOptions}</select></label>
      <label>Examination duration (minutes)<input id="bulkDuration" type="number" min="1" value="30"></label>
      <label>Total questions<input id="bulkTotal" type="number" min="0" value="0" readonly></label>
      <label class="full-span">Paste questions<textarea id="bulkQuestionText" rows="14" placeholder="1. What is the capital of Nigeria?\nA. Lagos B. Abuja C. Kano D. Enugu"></textarea></label>
      <label class="full-span">Or import TXT/CSV<input id="bulkFile" type="file" accept=".txt,.csv,text/plain,text/csv"></label>
      <div class="actions full-span">
        <button type="button" id="previewBulkQuestions" class="btn btn-outline">Preview questions</button>
        <button type="button" id="clearBulkQuestions" class="btn btn-outline">Clear all</button>
        <button type="button" id="saveBulkQuestions" class="btn btn-primary">Import questions</button>
      </div>
    </form>
    <div id="bulkAnswerProgress" class="muted"></div>
    <div id="bulkQuestionPreview"></div>`,true);
}

function renderBulkPreview() {
  const preview=$("bulkQuestionPreview");
  if(!preview)return;
  if(!bulkQuestions.length){preview.innerHTML='<p class="empty">No questions have been parsed yet.</p>';return;}
  preview.innerHTML=bulkQuestions.map((q,index)=>`
    <div class="question-box ${q.correct_option?"":"missing-answer"}">
      <p class="eyebrow">QUESTION ${index+1}</p>
      <label>Question text<textarea data-bulk-field="prompt" data-index="${index}" rows="2">${escapeHtml(q.prompt)}</textarea></label>
      ${["A","B","C","D"].map(letter=>`<label>Option ${letter}<input data-bulk-field="option_${letter.toLowerCase()}" data-index="${index}" value="${escapeHtml(q["option_"+letter.toLowerCase()]||"")}"></label>`).join("")}
      <label>Correct answer<select data-bulk-field="correct_option" data-index="${index}">
        <option value="">Select answer</option>
        ${["A","B","C","D"].map(letter=>`<option value="${letter}" ${q.correct_option===letter?"selected":""}>${letter}</option>`).join("")}
      </select></label>
      <div class="actions"><button type="button" class="btn btn-outline" data-delete-bulk="${index}">Delete</button></div>
    </div>`).join("");
  const answered=bulkQuestions.filter(q=>["A","B","C","D"].includes(q.correct_option)).length;
  $("bulkAnswerProgress").textContent=`${answered} of ${bulkQuestions.length} questions have correct answers selected.`;
  $("bulkTotal").value=bulkQuestions.length;
  preview.querySelectorAll("[data-bulk-field]").forEach(input=>{
    input.addEventListener("input",()=>{
      const i=Number(input.dataset.index);
      bulkQuestions[i][input.dataset.bulkField]=input.value.toUpperCase?.() && input.dataset.bulkField==="correct_option"?input.value.toUpperCase():input.value;
      if(input.dataset.bulkField==="correct_option")renderBulkPreview();
    });
  });
  preview.querySelectorAll("[data-delete-bulk]").forEach(button=>button.addEventListener("click",()=>{
    bulkQuestions.splice(Number(button.dataset.deleteBulk),1);
    bulkQuestions.forEach((q,i)=>q.number=i+1);
    renderBulkPreview();
  }));
}

function bindBulkQuestionPanel(exams) {
  $("bulkFile")?.addEventListener("change",async event=>{
    const file=event.target.files?.[0];if(!file)return;
    $("bulkQuestionText").value=await file.text();
  });
  $("clearBulkQuestions")?.addEventListener("click",()=>{
    bulkQuestions=[];$("bulkQuestionText").value="";$("bulkQuestionPreview").replaceChildren();$("bulkAnswerProgress").textContent="";
  });
  $("previewBulkQuestions")?.addEventListener("click",async()=>{
    try {
      const result=await api("/api/questions/parse",{method:"POST",body:JSON.stringify({text:$("bulkQuestionText").value})});
      bulkQuestions=result.questions||[];
      renderBulkPreview();
    } catch(err){toast(err.message);}
  });
  $("saveBulkQuestions")?.addEventListener("click",async()=>{
    if(!bulkQuestions.length){toast("Preview and validate questions first.");return;}
    const missing=bulkQuestions.filter(q=>!q.prompt||!q.option_a||!q.option_b||!q.option_c||!q.option_d||!["A","B","C","D"].includes(q.correct_option));
    if(missing.length){toast(`${missing.length} question(s) need complete text, four options and an answer key.`);renderBulkPreview();return;}
    const examId=Number($("bulkExam").value);
    const replace=window.confirm("Replace all existing questions for this examination with the imported question set?");
    try{
      await api(`/api/exams/${examId}/questions/bulk`,{method:"POST",body:JSON.stringify({questions:bulkQuestions,replace})});
      toast(`${bulkQuestions.length} questions imported.`);
      await loadDashboard();
    }catch(err){toast(err.message);}
  });
}

function studentIdPanel(classes,sessions) {
  return panel("BULK STUDENT ID GENERATOR",`
    <div class="form-grid">
      <label>Academic session<select id="studentIdSession">${(sessions||[]).map(s=>`<option value="${s.id}" ${s.active?"selected":""}>${escapeHtml(s.name)}</option>`).join("")}</select></label>
      <label>Class<select id="studentIdClass"><option value="">Select class</option>${classes.map(c=>`<option value="${c.id}">${escapeHtml(c.name)}</option>`).join("")}</select></label>
    </div>
    <div id="studentIdStats" class="actions"></div>
    <div class="actions">
      <button id="refreshStudentIds" class="btn btn-outline">Refresh register</button>
      <button id="generateStudentIds" class="btn btn-primary">Generate Student IDs</button>
      <button id="copyStudentIds" class="btn btn-outline">Copy register</button>
      <button id="printStudentIds" class="btn btn-outline">Print register</button>
      <button id="exportStudentIds" class="btn btn-outline">Export CSV</button>
    </div>
    <div id="studentIdRegister"><p class="empty">Select a class to view the student ID register.</p></div>`,true);
}

let studentIdRows=[];
async function refreshStudentIdRegister() {
  const classId=Number($("studentIdClass")?.value);
  if(!classId){studentIdRows=[];$("studentIdStats").replaceChildren();$("studentIdRegister").innerHTML='<p class="empty">Select a class to view the student ID register.</p>';return;}
  const overview=await api(`/api/student-ids/overview?class_id=${classId}`);
  const sessionId=$("studentIdSession")?.value;
  studentIdRows=await api(`/api/student-ids/register?class_id=${classId}${sessionId?`&session_id=${sessionId}`:""}`);
  $("studentIdStats").innerHTML=`<span class="role-pill">Total: ${overview.total}</span><span class="role-pill">Existing: ${overview.existing}</span><span class="role-pill">Missing: ${overview.missing}</span>`;
  $("studentIdRegister").innerHTML=`<div class="table-wrap"><table id="studentIdTable"><thead><tr><th>Student</th><th>Student ID</th><th>Class</th><th>Admission number</th></tr></thead><tbody>${studentIdRows.map(r=>`<tr><td>${escapeHtml(r.full_name)}</td><td>${escapeHtml(r.admission_no||"-")}</td><td>${escapeHtml(r.class_name)}</td><td>${escapeHtml(r.admission_no||"-")}</td></tr>`).join("")}</tbody></table></div>`;
}
function bindStudentIdPanel() {
  $("studentIdClass")?.addEventListener("change",()=>refreshStudentIdRegister().catch(err=>toast(err.message)));
  $("refreshStudentIds")?.addEventListener("click",()=>refreshStudentIdRegister().catch(err=>toast(err.message)));
  $("generateStudentIds")?.addEventListener("click",async()=>{
    const classId=Number($("studentIdClass")?.value);if(!classId){toast("Select a class.");return;}
    try{
      const sessionId=Number($("studentIdSession")?.value)||null;
      const result=await api("/api/student-ids/generate",{method:"POST",body:JSON.stringify({class_id:classId,academic_session_id:sessionId})});
      toast(`${result.generated} student ID(s) generated.`);
      await refreshStudentIdRegister();
      await loadDashboard();
    }catch(err){toast(err.message);}
  });
  $("copyStudentIds")?.addEventListener("click",()=>{
    const text=studentIdRows.map(r=>`${r.full_name}\t${r.admission_no||"-"}\t${r.class_name}`).join("\n");
    navigator.clipboard?.writeText(text);toast("Student ID register copied.");
  });
  $("printStudentIds")?.addEventListener("click",()=>window.print());
  $("exportStudentIds")?.addEventListener("click",()=>{
    const rows=[["Student name","Student ID","Class"],...studentIdRows.map(r=>[r.full_name,r.admission_no||"",r.class_name])];
    const csv=rows.map(row=>row.map(value=>`"${String(value).replace(/"/g,'""')}"`).join(",")).join("\n");
    const url=URL.createObjectURL(new Blob([csv],{type:"text/csv"}));
    const link=document.createElement("a");link.href=url;link.download="kidsville-student-id-register.csv";link.click();URL.revokeObjectURL(url);
  });
}

function updatePanel() {
  return panel("SOFTWARE UPDATES",`
    <div id="updateStatus" class="muted">Loading update status...</div>
    <div class="actions">
      <button id="checkUpdates" class="btn btn-outline">Check for Updates</button>
      <button id="downloadUpdate" class="btn btn-outline">Download Update</button>
      <button id="installUpdate" class="btn btn-primary">Restart and Install</button>
      <button id="enableUpdates" class="btn btn-outline">Enable Automatic Updates</button>
      <button id="disableUpdates" class="btn btn-outline">Disable Automatic Updates</button>
    </div>`,true);
}
function bindLoginUpdatePanel() {
  if(!window.kidsvilleDesktop?.getUpdateState)return;
  const area=$("loginUpdateArea");
  const message=$("loginUpdateMessage");
  const version=$("loginUpdateVersion");
  const detail=$("loginUpdateDetail");
  const progress=$("loginUpdateProgress");
  const action=$("loginUpdateAction");
  const retry=$("loginUpdateRetry");
  let latestState={};

  const render=state=>{
    if(!state||state.error&&state.status===undefined)return;
    latestState=state;
    const hasUpdate=Boolean(state.updateAvailable||state.downloaded);
    const visible=["checking","available","downloading","downloaded","install-deferred","installing","error"].includes(state.status);
    area.classList.toggle("hidden",!visible);
    version.textContent=hasUpdate&&state.latestVersion?`v${state.latestVersion}`:"";
    progress.value=Number(state.progress)||0;
    progress.classList.toggle("hidden",state.status!=="downloading");
    action.classList.add("hidden");
    action.disabled=false;
    retry.classList.add("hidden");

    if(state.status==="checking"){
      message.textContent="Checking for software updates...";
      detail.textContent="You can continue to sign in while this check runs.";
    }else if(state.status==="available"){
      message.textContent=`Version ${state.latestVersion} is available.`;
      detail.textContent=state.releaseNotes||"Download the update now or continue to sign in.";
      action.textContent="Update Now";
      action.classList.remove("hidden");
    }else if(state.status==="downloading"){
      message.textContent=`Downloading version ${state.latestVersion}...`;
      detail.textContent=`${Number(state.progress)||0}% downloaded. You can continue to sign in.`;
    }else if(state.status==="downloaded"){
      message.textContent=`Version ${state.latestVersion} is ready to install.`;
      detail.textContent="The application will restart to complete the update.";
      action.textContent="Install and Restart";
      action.classList.remove("hidden");
    }else if(state.status==="install-deferred"){
      message.textContent="The update is ready; installation is waiting for the examination to finish.";
      detail.textContent=state.error||"The active examination will not be interrupted.";
    }else if(state.status==="installing"){
      message.textContent="Restarting to install the update...";
      detail.textContent="The login screen will be available after the update.";
      action.textContent="Installing...";
      action.disabled=true;
      action.classList.remove("hidden");
    }else if(state.status==="error"){
      message.textContent=hasUpdate?"The update could not be completed.":"Update checking is temporarily unavailable.";
      detail.textContent=state.error||"You can continue using the application and try again later.";
      retry.textContent=hasUpdate?"Retry download":"Retry check";
      retry.classList.remove("hidden");
      if(hasUpdate){
        action.textContent="Update Now";
        action.classList.remove("hidden");
      }
    }
  };

  window.kidsvilleDesktop.onUpdateState(render);
  window.kidsvilleDesktop.getUpdateState().then(render).catch(()=>{});
  action.addEventListener("click",async()=>{
    action.disabled=true;
    try{
      if(latestState.downloaded)await window.kidsvilleDesktop.installUpdate();
      else await window.kidsvilleDesktop.downloadUpdate();
    }finally{
      action.disabled=false;
      window.kidsvilleDesktop.getUpdateState().then(render).catch(()=>{});
    }
  });
  retry.addEventListener("click",async()=>{
    retry.disabled=true;
    try{
      if(latestState.updateAvailable)await window.kidsvilleDesktop.downloadUpdate();
      else await window.kidsvilleDesktop.checkForUpdates();
    }finally{
      retry.disabled=false;
      window.kidsvilleDesktop.getUpdateState().then(render).catch(()=>{});
    }
  });
}
function bindUpdatePanel() {
  if(!window.kidsvilleDesktop?.getUpdateState)return;
  const render=state=>{
    $("updateStatus").innerHTML=`
      <p><strong>Current version:</strong> ${escapeHtml(state.currentVersion||"-")} &nbsp;
      <strong>Latest version:</strong> ${escapeHtml(state.latestVersion||"-")}</p>
      <p><strong>Status:</strong> ${escapeHtml(state.status||"idle")} &nbsp;
      <strong>Automatic updates:</strong> ${state.automatic?"Enabled":"Disabled"}</p>
      ${state.progress?`<p><strong>Download:</strong> ${state.progress}%</p>`:""}
      ${state.lastCheck?`<p><strong>Last check:</strong> ${escapeHtml(new Date(state.lastCheck).toLocaleString())}</p>`:""}
      ${state.releaseNotes?`<p><strong>Release notes:</strong> ${escapeHtml(state.releaseNotes)}</p>`:""}
      ${state.error?`<p class="error">${escapeHtml(state.error)}</p>`:""}`;
  };
  window.kidsvilleDesktop.onUpdateState(render);
  window.kidsvilleDesktop.getUpdateState(token).then(render).catch(err=>toast(err.message));
  $("checkUpdates")?.addEventListener("click",async()=>{
    const state=await window.kidsvilleDesktop.checkForUpdates(token);
    if(state?.error)toast(state.error);
  });
  $("downloadUpdate")?.addEventListener("click",async()=>{
    const state=await window.kidsvilleDesktop.downloadUpdate(token);
    if(state?.error)toast(state.error);
  });
  $("installUpdate")?.addEventListener("click",async()=>{
    const result=await window.kidsvilleDesktop.installUpdate(token);
    if(result&&!result.ok)toast(result.error||"Update could not be installed.");
  });
  $("enableUpdates")?.addEventListener("click",async()=>{
    const state=await window.kidsvilleDesktop.setAutomaticUpdates(true,token);
    if(state?.error)toast(state.error);
  });
  $("disableUpdates")?.addEventListener("click",async()=>{
    const state=await window.kidsvilleDesktop.setAutomaticUpdates(false,token);
    if(state?.error)toast(state.error);
  });
}

function examForm(classes,subjects) {
  return `<form id="examForm" class="form-grid">
    <label>Examination title<input name="title" placeholder="First Term Mathematics" required></label>
    <label>Class<select name="class_id" required>${classes.map(c=>`<option value="${c.id}">${escapeHtml(c.name)}</option>`).join("")}</select></label>
    <label>Subject<select name="subject_id" required>${subjects.map(s=>`<option value="${s.id}">${escapeHtml(s.name)}</option>`).join("")}</select></label>
    <label>Duration (minutes)<input name="duration_minutes" type="number" min="1" value="30" required></label>
    <label>Start date and time<input name="start_at" type="datetime-local" required></label>
    <label>Closing date and time<input name="close_at" type="datetime-local" required></label>
    <label>Total marks<input name="total_marks" type="number" min="1" value="0"></label>
    <label>Pass mark<input name="pass_mark" type="number" min="0" value="40"></label>
    <button class="btn btn-primary full-span">Create examination</button></form>`;
}
function examTable(exams) {
  if(!exams.length)return `<p class="empty">No examinations have been created.</p>`;
  return `<div class="table-wrap"><table><thead><tr><th>Title</th><th>Class</th><th>Subject</th><th>Start</th><th>Duration</th><th>Status</th><th>Action</th></tr></thead><tbody>${exams.map(e=>`<tr><td>${escapeHtml(e.title)}</td><td>${escapeHtml(e.class_name)}</td><td>${escapeHtml(e.subject_name)}</td><td>${new Date(e.start_at).toLocaleString()}</td><td>${e.duration_minutes} min</td><td>${e.status}</td><td><button class="btn btn-outline" data-add-question="${e.id}">Add question</button></td></tr>`).join("")}</tbody></table></div>`;
}
function bindExamForm() {
  const form=$("examForm"); if(!form)return;
  form.addEventListener("submit",async e=>{
    e.preventDefault(); const data=Object.fromEntries(new FormData(form));
    data.class_id=Number(data.class_id);data.subject_id=Number(data.subject_id);data.duration_minutes=Number(data.duration_minutes);data.total_marks=Number(data.total_marks);data.pass_mark=Number(data.pass_mark);
    data.start_at=new Date(data.start_at).toISOString();data.close_at=new Date(data.close_at).toISOString();
    try{await api("/api/exams",{method:"POST",body:JSON.stringify(data)});toast("Examination created.");await loadDashboard();}catch(err){toast(err.message);}
  });
}
function bindExamActions(exams) {
  document.querySelectorAll("[data-add-question]").forEach(btn=>btn.addEventListener("click",()=>{
    const id=btn.dataset.addQuestion;
    const title=exams.find(e=>e.id==id)?.title||"Examination";
    const promptText=prompt(`Add a question to ${title}\nEnter question text:`); if(!promptText)return;
    const a=prompt("Option A:");const b=prompt("Option B:");const c=prompt("Option C:");const d=prompt("Option D:");
    const correct=(prompt("Correct option (A, B, C or D):")||"").toUpperCase();
    api(`/api/exams/${id}/questions`,{method:"POST",body:JSON.stringify({prompt:promptText,option_a:a,option_b:b,option_c:c,option_d:d,correct_option:correct,marks:1})})
      .then(()=>toast("Question added.")).catch(err=>toast(err.message));
  }));
}
function bindForm(formId,url,message) {
  const form=$(formId);if(!form)return;
  form.addEventListener("submit",async e=>{
    e.preventDefault();const data=Object.fromEntries(new FormData(form));
    if(data.class_id)data.class_id=Number(data.class_id);
    if(data.teacher_id)data.teacher_id=Number(data.teacher_id);
    if(data.subject_id)data.subject_id=Number(data.subject_id);
    try{
      const result=await api(url,{method:"POST",body:JSON.stringify(data)});
      toast(url==="/api/users"?`Account created. Login ID: ${result.username}`:message);
      await loadDashboard();
    }catch(err){toast(err.message);}
  });
}
async function renderStudent(exams) {
  clearInterval(scheduleRefreshInterval);
  const active = await api("/api/attempts/active");
  if (active.attempt) {
    await resumeAttempt(active.attempt);
    return;
  }
  const clock = await api("/api/time");
  const serverNow = new Date(clock.server_now);
  const cards=exams.map(e=>{
    const start=new Date(e.start_at),close=new Date(e.close_at),now=serverNow;
    let label=now<start?"Upcoming":now>=close?"Closed":"Available";
    return `<div class="exam-card"><h3>${escapeHtml(e.title)}</h3><div class="exam-meta">${escapeHtml(e.subject_name)} • ${escapeHtml(e.class_name)}<br>Starts: ${start.toLocaleString()}<br>Duration: ${e.duration_minutes} minutes<br><span data-exam-status="${e.id}">Status: ${label}</span></div><div class="actions"><button class="btn btn-primary" data-start-exam="${e.id}" data-start-at="${escapeHtml(e.start_at)}" data-close-at="${escapeHtml(e.close_at)}" ${label!=="Available"?"disabled":""}>Start examination</button></div></div>`;
  }).join("");
  $("content").innerHTML=panel("My examinations",cards||'<p class="empty">No examinations are currently assigned to your class.</p>',true)+panel("My results",await resultTable(),true);
  document.querySelectorAll("[data-start-exam]").forEach(btn=>btn.addEventListener("click",()=>startExam(btn.dataset.startExam)));
  scheduleRefreshInterval=setInterval(refreshStudentExamAvailability,15000);
}
async function refreshStudentExamAvailability() {
  if(refreshingSchedule||activeAttempt||!currentUser||currentUser.role!=="student")return;
  refreshingSchedule=true;
  try {
    const clock=await api("/api/time");
    const serverNow=new Date(clock.server_now);
    document.querySelectorAll("[data-start-exam]").forEach(button=>{
      const start=new Date(button.dataset.startAt);
      const close=new Date(button.dataset.closeAt);
      const label=serverNow<start?"Upcoming":serverNow>=close?"Closed":"Available";
      button.disabled=label!=="Available";
      const status=document.querySelector(`[data-exam-status="${button.dataset.startExam}"]`);
      if(status)status.textContent=`Status: ${label}`;
    });
  } catch(_) {
    // The global connection indicator reports availability; the exam remains server-validated.
  } finally {
    refreshingSchedule=false;
  }
}
async function startExam(examId) {
  try {
    clearInterval(scheduleRefreshInterval);
    await getExamOutbox();
    submissionQueued=false;
    submissionStorageFailed=false;
    activeExam=(await api("/api/exams")).find(e=>e.id==examId);
    if(!activeExam)throw new Error("Examination is no longer available.");
    const requestStartedAt=performance.now();
    const start=await api(`/api/exams/${examId}/start`,{method:"POST",body:"{}"});
    activeAttempt=start.attempt_id;
    activeQuestions=await api(`/api/exams/${examId}/questions`);
    if(!activeQuestions.length)throw new Error("This examination has no questions. Contact your teacher.");
    currentQuestionIndex=0;focusWarnings=0;
    showExamScreen(start.deadline_at,start.server_now,performance.now()-requestStartedAt);
  } catch(err){toast(err.message);}
}
async function resumeAttempt(attempt) {
  const requestStartedAt=performance.now();
  activeAttempt=attempt.attempt_id;
  activeExam=attempt;
  const pending = await getExamOutbox();
  submissionQueued=pending.some(operation =>
    Number(operation.attemptId)===Number(activeAttempt)&&operation.type==="submit"
  );
  submissionStorageFailed=false;
  activeQuestions=await api(`/api/exams/${attempt.exam_id}/questions`);
  pending.filter(operation=>Number(operation.attemptId)===Number(activeAttempt)&&operation.type==="answer")
    .forEach(operation=>{
      const question=activeQuestions.find(item=>Number(item.id)===Number(operation.questionId));
      if(question)question.selected_option=operation.selectedOption;
    });
  if(!activeQuestions.length)throw new Error("This examination has no questions. Contact your teacher.");
  currentQuestionIndex=0;
  focusWarnings=0;
  showExamScreen(attempt.deadline_at,attempt.server_now,performance.now()-requestStartedAt);
  await updatePendingOperationCount();
  await flushExamOutbox();
}
function resetExamTimer(deadline,serverNow,elapsedSinceServer=0) {
  timerDeadlineMs=Math.max(0,new Date(deadline).getTime()-new Date(serverNow).getTime()-elapsedSinceServer);
  timerStartedAt=performance.now();
}
function showExamScreen(deadline,serverNow,elapsedSinceServer=0) {
  resetExamTimer(deadline,serverNow,elapsedSinceServer);
  $("logoutBtn").disabled=true;
  window.kidsvilleDesktop?.setExaminationActive(true,token);
  $("content").innerHTML=`<section class="panel wide"><div class="exam-top"><div><p class="eyebrow">SECURE EXAMINATION</p><h2>${escapeHtml(activeExam.title)}</h2><p class="muted">${escapeHtml(activeExam.subject_name)} • ${escapeHtml(currentUser.full_name)}</p></div><div><div class="eyebrow">TIME REMAINING</div><div id="timer" class="timer">--:--</div></div></div><div id="questionArea"></div><div class="actions"><button id="prevQuestion" class="btn btn-outline">Previous</button><button id="nextQuestion" class="btn btn-primary">Next</button><button id="submitExam" class="btn btn-danger">Submit examination</button></div></section>`;
  renderQuestion();
  $("prevQuestion").onclick=()=>{currentQuestionIndex=Math.max(0,currentQuestionIndex-1);renderQuestion();};
  $("nextQuestion").onclick=()=>{currentQuestionIndex=Math.min(activeQuestions.length-1,currentQuestionIndex+1);renderQuestion();};
  $("submitExam").onclick=()=>submitExam();
  if(submissionQueued){
    document.querySelectorAll("#prevQuestion,#nextQuestion,#submitExam").forEach(control=>{control.disabled=true;});
    $("submitExam").textContent="Submission pending";
  }
  timerInterval=setInterval(()=>{
    const left=Math.max(0,timerDeadlineMs-(performance.now()-timerStartedAt));
    $("timer").textContent=`${String(Math.floor(left/60000)).padStart(2,"0")}:${String(Math.floor((left%60000)/1000)).padStart(2,"0")}`;
    if(left<=0)void submitExam(true);
  },500);
}
async function renderQuestion() {
  const q=activeQuestions[currentQuestionIndex];
  $("questionArea").innerHTML=`<div class="question-box"><p class="eyebrow">QUESTION ${currentQuestionIndex+1} OF ${activeQuestions.length}</p><h3>${escapeHtml(q.prompt)}</h3>${["A","B","C","D"].map(letter=>`<label class="option"><input type="radio" name="answer" value="${letter}" ${q.selected_option===letter?"checked":""} ${submissionQueued?"disabled":""}> <strong>${letter}.</strong> ${escapeHtml(q["option_"+letter.toLowerCase()])}</label>`).join("")}</div>`;
  $("questionArea").querySelectorAll("input").forEach(input=>input.addEventListener("change",async()=>{
    if(submissionQueued)return;
    q.selected_option=input.value;
    try {
      await enqueueExamOperation({
        type:"answer",
        attemptId:Number(activeAttempt),
        questionId:Number(q.id),
        selectedOption:input.value
      });
      void flushExamOutbox();
    } catch(err) {
      toast(`Could not securely queue this answer: ${err.message}`);
    }
  }));
}
async function submitExam(automatic=false) {
  if(!activeAttempt||submissionQueued||submittingAttempt)return;
  if(automatic&&submissionStorageFailed)return;
  if(!automatic)submissionStorageFailed=false;
  submittingAttempt=true;
  try {
    await enqueueExamOperation({type:"submit",attemptId:Number(activeAttempt)});
    submissionQueued=true;
    clearInterval(timerInterval);
    document.querySelectorAll("#questionArea input,#prevQuestion,#nextQuestion").forEach(control=>{control.disabled=true;});
    $("submitExam").disabled=true;
    $("submitExam").textContent="Submission pending";
    setSubmissionStatus("Submission pending");
    await flushExamOutbox();
  } catch(err) {
    submissionStorageFailed=true;
    toast(`Submission could not be safely queued: ${err.message}`);
  } finally {
    submittingAttempt=false;
  }
}
async function resultTable() {
  try {
    const rows=await api("/api/results");
    if(!rows.length)return '<p class="empty">No examination results available yet.</p>';
    return `<div class="table-wrap"><table><thead><tr><th>Student</th><th>Class</th><th>Examination</th><th>Subject</th><th>Score</th><th>Status</th><th>Started</th></tr></thead><tbody>${rows.map(r=>`<tr><td>${escapeHtml(r.student_name)}</td><td>${escapeHtml(r.class_name)}</td><td>${escapeHtml(r.exam_title)}</td><td>${escapeHtml(r.subject_name)}</td><td>${r.score}/${r.total_marks}</td><td>${r.status}</td><td>${new Date(r.started_at).toLocaleString()}</td></tr>`).join("")}</tbody></table></div><div class="actions"><button id="exportResults" class="btn btn-outline">Export CSV results</button></div>`;
  }catch{return '<p class="empty">Results unavailable.</p>';}
}
async function securityTable() {
  try {
    const rows=await api("/api/security-events");
    return rows.length?`<div class="table-wrap"><table><thead><tr><th>Student</th><th>Event</th><th>Details</th><th>Date</th></tr></thead><tbody>${rows.map(r=>`<tr><td>${escapeHtml(r.student_name||"")}</td><td>${escapeHtml(r.event_type)}</td><td>${escapeHtml(r.details||"")}</td><td>${new Date(r.created_at).toLocaleString()}</td></tr>`).join("")}</tbody></table></div>`:'<p class="empty">No security events recorded.</p>';
  }catch{return '<p class="empty">Security events unavailable.</p>';}
}
document.addEventListener("click",async e=>{
  if(e.target.id==="exportResults") {
    try {
      const response=await fetch(new URL("/api/results.csv",apiBaseUrl),{headers:{Authorization:`Bearer ${token}`}});
      if(!response.ok) throw new Error("Could not export results.");
      const blob=await response.blob();
      const url=URL.createObjectURL(blob);
      const link=document.createElement("a");
      link.href=url;link.download="kidsville-exam-results.csv";link.click();
      URL.revokeObjectURL(url);
    } catch(err) { toast(err.message); }
  }
});
function recordViolation(type,details) {
  if(!activeAttempt)return;
  focusWarnings++;
  api(`/api/attempts/${activeAttempt}/violation`,{method:"POST",body:JSON.stringify({event_type:type,details})})
    .then(r=>{toast(r.terminated?"Examination terminated because the violation limit was reached.":`Security warning ${r.violation_count} of 3.`);if(r.terminated){activeAttempt=null;clearInterval(timerInterval);$("logoutBtn").disabled=false;window.kidsvilleDesktop?.setExaminationActive(false,token);loadDashboard();}})
    .catch(()=>{});
}
document.addEventListener("contextmenu",e=>{if(activeAttempt)e.preventDefault();});
document.addEventListener("keydown",e=>{
  if(!activeAttempt)return;
  const key=e.key.toLowerCase();
  if((e.ctrlKey&&["c","v","x","a","p","s"].includes(key))||e.key==="F12"||e.altKey&&e.key==="Tab"){
    e.preventDefault();recordViolation("restricted_key","Restricted keyboard shortcut attempted: "+e.key);
  }
});
window.addEventListener("blur",()=>{if(activeAttempt)recordViolation("focus_loss","Examination window lost focus.");});
if(window.kidsvilleDesktop){
  window.kidsvilleDesktop.onWindowFocus(focused=>{if(!focused&&activeAttempt)recordViolation("window_blur","Electron examination window lost focus.");});
  window.kidsvilleDesktop.onCloseRequested(async()=>{
    if(activeAttempt){
      try {
        if(!submissionQueued){
          await enqueueExamOperation({
            type:"violation",
            attemptId:Number(activeAttempt),
            eventType:"window_close",
            details:"Application close requested during an examination."
          });
        }
        await enqueueExamOperation({type:"submit",attemptId:Number(activeAttempt)});
        submissionQueued=true;
        void flushExamOutbox();
      } catch(error) {
        toast(`Could not securely queue the examination before closing: ${error.message}`);
      }
    }
    window.kidsvilleDesktop.setExaminationActive(false,token);
    window.kidsvilleDesktop.confirmCloseHandled();
  });
}
(async()=>{
  bindLoginUpdatePanel();
  startConnectionMonitor();
  if(token) await restoreSession();
  else showLogin();
})();
