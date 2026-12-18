/**
 * Blue Sierra client portal · backend for bluesierracorp.com/portal
 *
 * A STANDALONE Apps Script project owned only by Jesús. setup() creates its private database sheet
 * ("Blue Sierra Portal · database") and a Drive folder, and saves their IDs in Script Properties.
 * Nobody else should get edit access to this project. Deploy as a Web app (Execute as: Me · Who has access: Anyone).
 *
 * - Login: the person types their email and gets a 6-digit code by email (no passwords, no per-client accounts).
 *   Only emails in the "People" tab can get a code. Sessions are stored hashed.
 * - Every request is a POST with Content-Type text/plain and a JSON body. Tokens never go in URLs.
 * - Photos and invoice PDFs go to a Drive folder per project.
 * - Questions are emailed to clients from Jesús's Gmail. A client's reply by email comes back into the portal
 *   (checkEmailReplies, every 10 minutes) only if Gmail verified the sender (DMARC/DKIM) and the thread
 *   started with the portal's own email.
 * - Clients only see projects they are listed on (never archived ones). Staff see all. Only admins manage roles.
 */

var CONFIG = {
  COMPANY: "Blue Sierra Construction",
  PORTAL_URL: "https://www.bluesierracorp.com/portal",
  NOTIFY_EMAIL: "jtoto@bluesierracorp.com",   // where client messages and answers are announced
  FROM_EMAIL: "info@bluesierracorp.com",      // every portal email goes out from this address once it's a "Send mail as" alias in Gmail
  TZ: "America/Los_Angeles",
  DB_NAME: "Blue Sierra Portal · database",
  ROOT_FOLDER: "Blue Sierra Portal",
  SESSION_DAYS: 180,        // stay logged in for about six months on a device
  PIN_TRIES: 5,             // wrong PINs before a 15-minute lock
  PIN_LOCK_MIN: 15,
  CODE_MINUTES: 15,
  CODES_PER_15MIN: 5,       // login-code emails per address (codes are only for the first time and for a forgotten PIN)
  CODES_PER_6H: 20,
  CODES_PER_DAY: 200,       // across the whole portal
  MAIL_RESERVE: 40,         // stop sending codes/notices when the day's mail quota gets this low
  NOTICES_PER_HOUR: 10,     // client-triggered notices to Jesús, per person
  PHASES: ["Design", "Permits", "Pre-construction", "Construction", "Punch list", "Complete"],
  TAG: "BSP" // subject tag: [BSP-<projectId>-<messageId>]
};

var TABLES = {
  Projects: ["id", "name", "client_name", "address", "city", "phase", "progress", "start_date", "target_date", "summary", "cover_file_id", "folder_id", "status", "created_at", "retainage_pct", "lat", "lon", "billing_aud", "architect_name", "architect_logo", "qb_customer", "contract_file_id", "contract_name", "contract_at", "contract_by"],
  People: ["email", "name", "role", "project_ids", "active", "created_at", "avatar", "pin_hash", "pin_salt", "pin_fails", "pin_lock", "money"],
  Sessions: ["token_hash", "email", "expires_at", "created_at"],
  Timeline: ["id", "project_id", "at", "author", "text", "photo_ids", "emailed", "pinned", "aud", "author_email"],
  Photos: ["id", "project_id", "file_id", "caption", "at", "author", "update_id"],
  Messages: ["id", "project_id", "at", "author", "author_email", "role", "kind", "text", "question_id", "status", "via", "channel", "thread_id", "files", "reactions", "ref", "pinned"],
  Invoices: ["id", "project_id", "number", "title", "amount", "issued", "due", "status", "paid_date", "pdf_file_id", "pay_url", "notes", "retainage", "lines", "created_by", "created_at", "updated_by", "updated_at", "qb_id", "qb_pdf", "qb_made", "qb_pay", "cert_status", "cert_amount", "cert_by", "cert_at", "cert_note"],
  Checklist: ["id", "project_id", "phase", "item", "owner", "due", "done", "done_by", "done_at", "sort", "aud", "assignee", "created_by", "edited_by", "edited_at", "reactions", "pinned", "done_email"],
  EmailImports: ["gmail_id", "project_id", "message_id", "at", "result"],
  Schedule: ["id", "project_id", "kind", "title", "start", "end", "phase", "owner", "status", "notes", "sort", "edited_by", "edited_at", "req_by", "req_at", "req_note"],
  // "Start over": a project's rows are moved here (as JSON) so the admin can bring them back.
  Wipes: ["wipe_id", "project_id", "at", "by", "tbl", "part", "data"],
  // The contract: "base" lines are the schedule of values (they add up to the contract sum); "change" lines are change orders.
  Reads: ["email", "project_id", "channel", "at", "last_id"],
  // Plan sets: one row per uploaded revision. "sheets" is JSON: [{n, sheet, title, img, w, h, status, score, boxes}]
  Plans: ["id", "project_id", "set", "rev", "date", "notes", "visible", "pdf_file_id", "pdf_name", "pages", "sheets", "status", "by", "at", "text_file_id"],      // when each person last looked at each channel (unread counts)
  ContractLines: ["id", "project_id", "kind", "number", "title", "amount", "status", "date", "notes", "sort", "signed_name", "signed_at", "signed_by", "signed_hash", "declined_reason"],
  // Every change the portal made to a QuickBooks charge, with what it was before (for Undo).
  QbLog: ["id", "at", "by", "kind", "txn_type", "txn_id", "before", "after", "undone"],
  // Beta feedback from the support widget: a screenshot (in Drive), a short note and where it happened.
  Feedback: ["id", "at", "email", "name", "role", "project_id", "tab", "text", "file_id", "meta", "status"]
};
var KINDS = ["task", "inspection", "payment", "decision", "meeting", "milestone", "deadline"];
/* Speed: everything a request needs is read from the sheet in one Sheets API call, then kept for the rest of the request. */
var PREFETCH = {
  getProject: ["Projects", "People", "Timeline", "Photos", "Messages", "Reads", "Invoices", "Checklist", "Schedule", "ContractLines", "Plans", "QbLog"],
  listProjects: ["Projects", "People", "Invoices", "Messages", "Timeline", "ContractLines", "Reads", "Checklist", "Schedule", "LsCrews", "LsProps"],
  activity: ["Projects", "People", "Messages", "Reads"], qbMoney: ["Projects", "People", "Invoices", "ContractLines"], qbFinance: ["Projects", "People"], qbSpend: ["Projects", "People"], chatFeed: ["Projects", "People", "Messages", "Reads"], sendMessage: ["Projects", "People", "Messages", "Reads"], react: ["Projects", "People", "Messages"], feedback: ["Projects", "People", "Feedback"], listFeedback: ["People", "Projects", "Feedback"], presence: ["People", "Projects", "Messages", "Reads"], me: ["People", "LsCrews", "LsProps"], markRead: ["People", "Projects", "Reads"], callDecline: ["Projects", "People", "Messages", "Reads"], callInvite: ["Projects", "People", "Messages"]
};
PREFETCH.setPin = ["People"]; PREFETCH.saveProfile = ["People"];
var NO_LOCK = { markRead: 1, presence: 1, startCall: 1, callInvite: 1, qbStatus: 1, qbCustomers: 1, qbInvoices: 1, qbConnectUrl: 1, qbMoney: 1, qbFinance: 1, qbSpend: 1, qbCategories: 1, qbSendInvoice: 1, feedback: 1 };   // startCall locks only for its chat card          // only touch your own row / the cache: no need to queue behind other saves
var READ_ONLY = { contractDoc: 1, chatFeed: 1, listFeedback: 1, me: 1, listProjects: 1, getProject: 1, activity: 1, listTeam: 1, mailStatus: 1, planImage: 1, planText: 1, lsHome: 1, lsProperty: 1, lsEstimate: 1 };
/* Chat channels per project: "client" (client, architect and team), "architect" (architect and team), "team" (team only). */
var CHANNELS = ["client", "architect", "team", "crew"];
/* Permission tags. Everything that can be limited (chat, updates, checklist items, contract & billing) carries #tags:
   #client (client + architect + Blue Sierra), #architect (architect + Blue Sierra), #team (Blue Sierra only), #crew (field crew + Blue Sierra),
   #private (admin and project managers only). No tag = everyone on the project. */
var AUDS = ["client", "architect", "team", "crew", "private"];
var TAG_WORDS = { client: "client", cliente: "client", clients: "client", clientes: "client", architect: "architect", arquitecto: "architect", arch: "architect",
  team: "team", equipo: "team", crew: "crew", cuadrilla: "crew", private: "private", privado: "private", privada: "private" };
var REACTIONS = ["👍", "✅", "❤️", "👀", "🎉", "🙏"];
var AVATARS = ["🦊", "🐻", "🦉", "🐢", "🐙", "🦖", "🐝", "🦄", "🐸", "🐼", "🦁", "🐧", "🌵", "🌲", "🌻", "🍄", "🏗️", "🚜", "🧱", "🔨", "📐", "🛠️", "🏡", "⛰️", "🌊", "🔥", "⭐", "🎸", "🚀", "😎"];
var AVATAR_COLORS = ["#f3e7d3", "#e3efe7", "#e7eef7", "#fdf4dc", "#efecfb", "#fcedf3", "#fdeee7", "#e8f4f4", "#111111"];
var PLAN_ORIGINS = ["https://www.bluesierracorp.com", "https://bluesierracorp.com", "https://planscope.github.io", "http://localhost:8765"];

/* ============================ web app ============================ */

/* GET is only used by QuickBooks, to hand back the authorization after Jesús clicks "Connect QuickBooks". */
function doGet(e) {
  var q = (e && e.parameter) || {};
  if (q.code && q.state && q.realmId) {
    var msg;
    try { qbFinishConnect(q.code, q.state, q.realmId); msg = "QuickBooks is connected to the Blue Sierra portal. You can close this tab."; }
    catch (err) { msg = "QuickBooks couldn't connect: " + String(err.message || err); }
    return HtmlService.createHtmlOutput("<div style='font-family:Arial,sans-serif;padding:40px;font-size:18px'>" + esc(msg) + "</div>");
  }
  return out({ ok: false, error: "Use POST." });
}

function doPost(e) {
  var res, notices = [], rid = ""; QB_MEMO = {}; _CFG = {};
  var moved = cfgProps().getProperty("MOVED_TO"); if (moved) return moveForward(moved, e);           // this server moved: pass the request on
  if (!cfgProps().getProperty("PORTAL_SHEET_ID") && !moveImport()) return out({ ok: false, error: "The portal is busy getting ready. Try again in a moment." });   // a new server waits for its settings, never makes a new sheet
  OUTBOX = [];
  try {
    var b = JSON.parse((e.postData && e.postData.contents) || "{}");
    if (!b.action && b.accion === "datos_bot") b.action = "datos_bot";                    // Hearth's envelope for reading data
    var pub = PUBLIC[b.action], fn;
    MAIL_NOTICES = notices;
    rid = ridOf(b);
    if (rid) { var prev = ridGet(rid); if (prev === "run") return out({ ok: false, running: true, error: "Still working on it…" }); if (prev) return ContentService.createTextOutput(prev).setMimeType(ContentService.MimeType.JSON); ridPut(rid, "run"); }
    if (pub && PIN_GATE[b.action]) pinGate(b);                                              // 16-dic: a wrong PIN is answered here, without waiting in line or holding up anyone's saves
    if (pub) res = PUBLIC_NO_LOCK[b.action] ? pub(b) : withLock(function () { return pub(b); });   // reading who you are never waits in line
    else {
      var me = FAST[b.action] ? authFast(b.token) : null;
      if (!me) { prefetch(["People"].concat(PREFETCH[b.action] || [])); me = auth(b.token); }
      if (b.viewAs) {
        if (me.role !== "admin") throw new Error("Only Jesús can preview the portal.");
        if (!READ_ONLY[b.action]) throw new Error("You're in preview. Exit the preview to change things.");
        me = previewMe(b.viewAs); if (b.viewAsLs) me.preview_ls = String(b.viewAsLs).slice(0, 40);      // maintenance: which property (client) or crew to see it as
      }
      fn = ACTIONS[b.action];
      if (!fn) throw new Error("Unknown action.");
      if (me && !isStaff(me) && me.access === "view" && !READ_ONLY[b.action] && !VIEW_OK[b.action]) throw new Error("You have view-only access to this project.");
      if (READ_ONLY[b.action] || NO_LOCK[b.action]) res = fn(me, b);
      else {
        if (PRELOCK[b.action]) try { PRELOCK[b.action](me, b); } catch (e) {}   // slow lookups (addresses) before getting in line, so others don't wait on them
        res = withLock(function () {
          // Inside the lock, read fresh: someone may have saved while we waited, and row positions must be exact.
          _ROWS = {}; prefetch(["People"].concat(PREFETCH[b.action] || WRITE_TABLES));
          return fn(me, b);
        });
        res = res || {}; res.ver = bumpVersion(b.projectId);   // so the saver's own portal doesn't reload twice
      }
    }
    res = res || {}; res.ok = true;
    if ((!READ_ONLY[b.action] && !NO_LOCK[b.action] || BUMP_TOO[b.action]) && !NO_BUMP[b.action]) dataBump();   // anything saved: cached screens rebuild (reads never do)
    if (me && me.role === "admin" && !b.viewAs && b.action !== "moveNow") warmEnsure();
    if (typeof ttBump === "function" && !READ_ONLY[b.action] && (/^(tt|jc)/.test(b.action) || /^(addPerson|removePerson|setRole|saveProfile)$/.test(b.action)) && !/^(ttMyWeek|ttReview|ttCaseDetail|ttGeoTest|ttSettings|ttSeen|jcProject|jcSummary|jcMatches|jcRates)$/.test(b.action)) ttBump();   // hours changed: the dashboard's cached copy is stale
  } catch (err) { res = { ok: false, error: String(err.message || err) }; }
  flushMail();                                   // emails go out after the lock is released, so nobody waits behind them
  rtFlush();                                     // then the instant doorbell (Firebase)
  if (notices.length && res.ok) res.notice = notices[0];
  if (rid) { if (!res.ok && /busy/i.test(res.error || "")) ridDrop(rid); else ridPut(rid, JSON.stringify(res)); }   // a copy of this request gets the same answer
  return out(res);
}
/* Google sometimes never starts a request (it shows "Failed, 0 s" in Executions) and the browser waits for minutes.
   The portal then sends a copy with the same request id. A save is never done twice: a copy of a save that is still
   running hears "still working", and once it's done every copy gets the same answer (kept 10 minutes). Reads just run again. */
function ridOf(b) { var r = b && b.rid; return typeof r === "string" && /^[A-Za-z0-9_-]{12,40}$/.test(r) && !READ_ONLY[b.action] && !FAST[b.action] && b.action !== "presence" ? r : ""; }
function ridGet(rid) { try { return CacheService.getScriptCache().get("rid:" + rid); } catch (e) { return null; } }
function ridPut(rid, v) { try { if (v.length < 95000) CacheService.getScriptCache().put("rid:" + rid, v, 600); else CacheService.getScriptCache().put("rid:" + rid, JSON.stringify({ ok: false, error: "It was saved. Reload to see it." }), 600); } catch (e) {} }
function ridDrop(rid) { try { CacheService.getScriptCache().remove("rid:" + rid); } catch (e) {} }
/* A number that changes on every save. Cached screens (Today, the clock) are only valid for the version they were built from. */
function dataVer() { try { return CacheService.getScriptCache().get("dver") || "0"; } catch (e) { return "0"; } }
function dataBump() { try { CacheService.getScriptCache().put("dver", String(Date.now()), 21600); } catch (e) {} }
var BUMP_TOO = { oxCityRun: 1, ttPunch: 1, startCall: 1, callInvite: 1, qbSendInvoice: 1, setFeedback: 1 };   // saves that skip the lock
var NO_BUMP = { contractDoc: 1, presence: 1, tick: 1, typing: 1, markRead: 1, feedback: 1, feedbackFeed: 1, checkEmail: 1, checkPhone: 1 };
/* Which projects have plan sets: just that column (the Plans tab is big — every sheet's boxes live in it). */
function planProjectIds() {
  if (_ROWS.Plans) return _ROWS.Plans;
  try { var id = PropertiesService.getScriptProperties().getProperty("PORTAL_SHEET_ID"), c = TABLES.Plans.indexOf("project_id"), L = String.fromCharCode(65 + c);
    var vr = Sheets.Spreadsheets.Values.batchGet(id, { ranges: ["'Plans'!A1:AZ1", "'Plans'!" + L + "2:" + L] }).valueRanges || [];
    if (String((((vr[0] || {}).values || [[]])[0] || [])[c] || "") !== "project_id") return rows("Plans");   // the column isn't where we expect: read it by name
    return ((vr[1] || {}).values || []).map(function (r) { return { project_id: String(r[0] || "") }; }); } catch (e) { return rows("Plans"); }
}
/* The first request of the morning used to wait 5–8 s for Google to start the server. A timer touches it every 5 minutes in work hours. */
/* 17-dic (Jesús: «next time mándame alerta roja que synology esté down»). Every pull from the Synology marks it as seen; keepWarm
   (every 5 min, day and night) emails a red alert when it hasn't been seen for 20 min, and a second email when it's back.
   Runs on Google, so it works even with the Mac off. Never alerts before the Synology has pulled at least once. */
var SYN_ALERT_MIN = 20;
function synSeen() {
  try { var c = CacheService.getScriptCache(); if (c.get("synSeenW")) return; c.put("synSeenW", "1", 120);
    PropertiesService.getScriptProperties().setProperty("SYN_SEEN", String(Date.now())); } catch (e) {}
}
function synWatch(now) {
  try {
    var pr = PropertiesService.getScriptProperties(), seen = Number(pr.getProperty("SYN_SEEN") || 0), alerted = Number(pr.getProperty("SYN_ALERTED") || 0);
    if (!seen) return "never";
    var mins = Math.round((now - seen) / 60000), when = function (t) { return Utilities.formatDate(new Date(t), CONFIG.TZ, "EEE MMM d, h:mm a"); };
    if (mins >= SYN_ALERT_MIN && !alerted) {
      pr.setProperty("SYN_ALERTED", String(now));
      sendMailNow(CONFIG.NOTIFY_EMAIL, "ALERTA ROJA: el Synology del portal está caído",
        "<p style='background:#C62828;color:#fff;padding:14px 16px;border-radius:8px;font-size:18px;font-weight:bold;margin:0 0 14px'>ALERTA ROJA · Synology caído</p>" +
        "<p>El Synology (la copia rápida del portal) no se sincroniza con Google desde el <b>" + when(seen) + "</b> (" + mins + " min).</p>" +
        "<p>El portal sigue funcionando por Google, pero más lento (2–4 s por pantalla).</p>" +
        "<p><b>Qué revisar:</b> que tenga luz de red (LAN) al frente y el cable bien puesto atrás y en el router. Si tiene luz y no vuelve, apágalo con el botón (hasta que pite) y préndelo.</p>" +
        "<p>Cuando vuelva te llega otro correo.</p>");
      return "alerted";
    }
    if (alerted && mins < SYN_ALERT_MIN && seen > alerted) {
      pr.deleteProperty("SYN_ALERTED");
      sendMailNow(CONFIG.NOTIFY_EMAIL, "Synology de vuelta: el portal ya carga rápido",
        "<p>El Synology volvió a sincronizarse a las <b>" + when(seen) + "</b>. Estuvo caído unos " + Math.round((seen - alerted) / 60000 + SYN_ALERT_MIN) + " min.</p>");
      return "back";
    }
    return mins < SYN_ALERT_MIN ? "ok" : "still down";
  } catch (e) { console.warn("synWatch: " + e.message); return "error"; }
}
function keepWarm() {
  var now0 = new Date();
  synWatch(now0.getTime());
  now0 = new Date();
  var h = Number(Utilities.formatDate(now0, CONFIG.TZ, "H")), dow = Utilities.formatDate(now0, CONFIG.TZ, "u");
  if (h < 6 || h >= 19 || dow === "7") return "off";
  var url = ""; try { url = ScriptApp.getService().getUrl(); } catch (e) {} if (!url) return "no url";
  try { UrlFetchApp.fetch(url, { method: "post", contentType: "text/plain;charset=utf-8", payload: JSON.stringify({ action: "me", token: "warm" }), muteHttpExceptions: true, followRedirects: true }); } catch (e) {}
  try { var c0 = CacheService.getScriptCache(); if (typeof ttAutoCloseAll === "function" && !c0.get("autoclose")) { c0.put("autoclose", "1", 3300); ttAutoCloseAll(); } } catch (e) {}   // once an hour: close forgotten shifts
  try { var c1 = CacheService.getScriptCache(); if (!c1.get("remind")) { c1.put("remind", "1", 3300); remindersTick(); } } catch (e) {}   // once an hour: reminders to clients and architects (off until REMINDERS_ON = yes)
  return "warm";
}
function warmEnsure() {
  if (cfgProps().getProperty("WARM_ON") === "1" || cfgProps().getProperty("MOVED_TO")) return;   // a server that moved never warms itself
  try { if (!ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === "keepWarm"; })) ScriptApp.newTrigger("keepWarm").timeBased().everyMinutes(5).create();
    PropertiesService.getScriptProperties().setProperty("WARM_ON", "1"); } catch (e) {}
}
function out(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
/* 16-dic (audit): wrong PINs used to wait in the same line as every save, so a script sending PINs could slow everyone down.
   The PIN is checked here first, read-only; wrong tries are counted in the cache (5 → 15 minutes locked, same rule as before).
   Only a right PIN goes on, in line, to open the session. */
var PIN_GATE = { loginPin: 1, loginPhone: 1 };
function pinGate(b) {
  var who = b.action === "loginPhone" ? (typeof ttByPhone === "function" ? ttByPhone(ttPhone(b.phone)) : null) : findPerson(normEmail(b.email));
  if (!who || !isTrue(who.active) || !who.pin_hash) return;                               // the usual answer comes from the login itself
  var c = CacheService.getScriptCache(), k = "pinf:" + pkey(normEmail(who.email)), lockUntil = Number(c.get(k + ":lock") || 0);
  if (lockUntil > Date.now()) throw new Error("Too many wrong PINs. Try again in " + Math.ceil((lockUntil - Date.now()) / 60000) + " min, or use “Forgot PIN”.");
  if (sha(who.pin_salt + ":" + String(b.pin || "").replace(/\D/g, "")) === who.pin_hash) { c.remove(k); return; }
  var fails = Number(c.get(k) || 0) + 1;
  if (fails >= CONFIG.PIN_TRIES) { c.remove(k); c.put(k + ":lock", String(Date.now() + CONFIG.PIN_LOCK_MIN * 60000), CONFIG.PIN_LOCK_MIN * 60); throw new Error("Too many wrong PINs. It's locked for " + CONFIG.PIN_LOCK_MIN + " minutes, or use “Forgot PIN”."); }
  c.put(k, String(fails), 3600);
  throw new Error("That PIN isn't right. " + (CONFIG.PIN_TRIES - fails) + " tr" + (CONFIG.PIN_TRIES - fails === 1 ? "y" : "ies") + " left.");
}
/* One writer at a time. Locks are held only for sheet work (no email, no waiting on Google services that can be done after). */
function withLock(fn) { var lock = LockService.getScriptLock(); if (!lock.tryLock(25000)) throw new Error("The portal is busy. Try again in a moment."); try { return fn(); } finally { SpreadsheetApp.flush(); lock.releaseLock(); } }
/* Login steps that only read (or only touch the cache) don't queue behind other people's saves. */
var PUBLIC_NO_LOCK = { checkEmail: 1, requestCode: 1, checkPhone: 1 };
/* Work done before a save takes the lock: lookups whose answers are cached, so the save itself is quick. */
var PRELOCK = {};
var WRITE_TABLES = ["Projects", "Messages", "Timeline", "Photos", "Invoices", "Checklist", "Schedule", "ContractLines", "Plans", "Reads", "Sessions"];
/* Every save bumps a version number; open portals see it in their next ping and reload only when something really changed. */
function bumpVersion(pid) { var t = Date.now(); try { CacheService.getScriptCache().put("ver:" + (pid || "*"), String(t), 21600); } catch (e) {} try { if (pid) rtVersion(pid, t); } catch (e) {} return t; }
function versionOf(pid) { try { var g = CacheService.getScriptCache().getAll(["ver:" + pid, "ver:*"]); return Math.max(Number(g["ver:" + pid] || 0), Number(g["ver:*"] || 0)); } catch (e) { return 0; } }

/* ============================ login ============================ */

var NO_ACCESS = "This email doesn't have access to the portal. Ask Blue Sierra to add you: info@bluesierracorp.com";
var PUBLIC = {
  /* Step 1: who is this? People with a PIN type it; new people (or a forgotten PIN) get a code by email. */
  checkEmail: function (b) {
    var email = normEmail(b.email);
    if (!email || email.length > 200 || email.indexOf("@") < 1) throw new Error("That email doesn't look right.");
    var person = findPerson(email);
    if (!person || !isTrue(person.active)) throw new Error(NO_ACCESS);
    return { hasPin: !!person.pin_hash, name: first(person.name) };
  },
  /* Everyday login: email + your 6-digit PIN. Five wrong tries lock it for 15 minutes. */
  loginPin: function (b) {
    var email = normEmail(b.email), person = findPerson(email);
    if (!person || !isTrue(person.active)) throw new Error(NO_ACCESS);
    if (!person.pin_hash) throw new Error("You haven't set a PIN yet. We'll email you a code to set it.");
    var lock = Number(person.pin_lock || 0);
    if (lock > Date.now()) throw new Error("Too many wrong PINs. Try again in " + Math.ceil((lock - Date.now()) / 60000) + " min, or use “Forgot PIN”.");
    if (sha(person.pin_salt + ":" + String(b.pin || "").replace(/\D/g, "")) !== person.pin_hash) {
      var fails = Number(person.pin_fails || 0) + 1, locked = fails >= CONFIG.PIN_TRIES;
      update("People", "email", email, { pin_fails: locked ? "0" : String(fails), pin_lock: locked ? String(Date.now() + CONFIG.PIN_LOCK_MIN * 60000) : "" });
      throw new Error(locked ? "Too many wrong PINs. It's locked for " + CONFIG.PIN_LOCK_MIN + " minutes, or use “Forgot PIN”." : "That PIN isn't right. " + (CONFIG.PIN_TRIES - fails) + " tr" + (CONFIG.PIN_TRIES - fails === 1 ? "y" : "ies") + " left.");
    }
    if (person.pin_fails && person.pin_fails !== "0") update("People", "email", email, { pin_fails: "0", pin_lock: "" });
    return { token: newSession(email), me: publicMe(person) };
  },
  requestCode: function (b) {
    var email = normEmail(b.email);
    if (!email || email.length > 200) throw new Error("That email doesn't look right.");
    var person = findPerson(email);
    if (!person || !isTrue(person.active)) throw new Error(NO_ACCESS);
    var cache = CacheService.getScriptCache(), k15 = "req15:" + email, k6 = "req6:" + email;
    var n15 = Number(cache.get(k15) || 0), n6 = Number(cache.get(k6) || 0);
    if (n15 >= CONFIG.CODES_PER_15MIN || n6 >= CONFIG.CODES_PER_6H) throw new Error("Too many codes requested. Wait 15 minutes and try again.");
    var props = PropertiesService.getScriptProperties(), dayKey = "codes:" + today(), nDay = Number(props.getProperty(dayKey) || 0);
    if (nDay >= CONFIG.CODES_PER_DAY || MailApp.getRemainingDailyQuota() < CONFIG.MAIL_RESERVE) throw new Error("The portal can't send codes right now. Try again later or call Blue Sierra.");
    cache.put(k15, String(n15 + 1), 900); cache.put(k6, String(n6 + 1), 21600); props.setProperty(dayKey, String(nDay + 1));
    var code = String(Math.floor(100000 + Math.random() * 900000)), exp = Date.now() + CONFIG.CODE_MINUTES * 60000;
    cache.put("code:" + email, JSON.stringify({ h: sha(code), n: 0, exp: exp }), CONFIG.CODE_MINUTES * 60);
    sendMail(email, "Your " + CONFIG.COMPANY + " portal code: " + code,
      "<p>Hi " + esc(first(person.name)) + ",</p><p>Your code to open the project portal is:</p>" +
      "<p style='font-size:28px;letter-spacing:6px;font-weight:600'>" + code + "</p>" +
      "<p>It works for " + CONFIG.CODE_MINUTES + " minutes. If you didn't ask for it, you can ignore this email.</p>");
    return { sent: true };
  },
  verifyCode: function (b) {
    var email = normEmail(b.email), cache = CacheService.getScriptCache(), raw = cache.get("code:" + email);
    var bad = new Error("That code isn't right or has expired. Ask for a new one if needed.");
    if (!raw) throw bad;
    var c = JSON.parse(raw), left = Math.floor((Number(c.exp) - Date.now()) / 1000);
    if (left <= 0 || c.n >= 5) { cache.remove("code:" + email); throw bad; }
    if (sha(String(b.code || "").replace(/\D/g, "")) !== c.h) { c.n++; cache.put("code:" + email, JSON.stringify(c), Math.max(1, left)); throw bad; }
    cache.remove("code:" + email);
    var person = findPerson(email);
    if (!person || !isTrue(person.active)) throw bad;
    if (person.pin_lock) update("People", "email", email, { pin_fails: "0", pin_lock: "" });      // the emailed code proves it's you: unlock
    return { token: newSession(email), me: publicMe(person), needPin: !person.pin_hash || !!b.resetPin };
  }
};
function newSession(email) {
  var token = Utilities.getUuid().replace(/-/g, "") + Utilities.getUuid().replace(/-/g, "");
  insert("Sessions", { token_hash: sha(token), email: email, expires_at: new Date(Date.now() + CONFIG.SESSION_DAYS * 864e5).toISOString(), created_at: now() });
  return token;
}

/* Live chat checks every couple of seconds; those checks never touch the spreadsheet. */
var FAST = { tick: 1, typing: 1 };
function authFast(token) {
  if (!token || String(token).length < 40) return null;
  try { var h = sha(token), c = CacheService.getScriptCache(), email = c.get("sess:" + h); if (!email) return null;
    var raw = c.get("who:" + email); if (!raw) return null; var p = JSON.parse(raw); p.projects = splitIds(p.project_ids); p.tokenHash = h; return p; } catch (e) { return null; }
}
function auth(token) {
  if (!token || String(token).length < 40) throw new Error("Please log in again.");
  var h = sha(token), cache = CacheService.getScriptCache(), email = cache.get("sess:" + h);
  if (!email) {
    var s = rows("Sessions").filter(function (r) { return r.token_hash === h; })[0];
    if (!s || new Date(s.expires_at) < new Date()) throw new Error("Please log in again.");
    email = s.email; cache.put("sess:" + h, email, 600);
  }
  var p = findPerson(email);
  if (!p || !isTrue(p.active)) throw new Error("This email doesn't have access anymore.");
  p.projects = splitIds(p.project_ids); p.tokenHash = h;
  try { CacheService.getScriptCache().put("who:" + email, JSON.stringify({ email: p.email, name: p.name, role: p.role, project_ids: p.project_ids, active: p.active, money: p.money, avatar: p.avatar }), 180); } catch (e) {}
  return p;
}
function publicMe(p) { return { viewOnly: !isStaff(p) && p.role !== "crew" && p.access === "view", archPost: p.role === "architect" && p.access !== "view", email: p.email, name: p.name, role: p.role, staff: isStaff(p), admin: p.role === "admin", crew: p.role === "crew", clock: (function () { try { return typeof ttEnabled === "function" ? ttEnabled(p) : null; } catch (e) { return null; } })(), setter: p.role === "setter", money: canMoney(p), key: pkey(p.email), avatar: p.avatar || "", hasPin: !!p.pin_hash, pinTemp: !!(p.pin_hash && p.pin_temp), preview: p.preview || "", rt: (function () { try { return rtClient(p); } catch (e) { return null; } })(), calls: (function () { try { return dailyOn() ? "portal" : "meet"; } catch (e) { return "meet"; } })(), ls: (function () { try { return typeof lsRole === "function" ? lsRole(p) : ""; } catch (e) { return ""; } })() }; }
/* #money: the admin always; a team member only when Jesús turns it on. Clients, architects and crew never. */
function canMoney(p) { return !p.preview && (p.role === "admin" || (p.role === "staff" && isTrue(p.money))); }
/* A make-believe person with one role, on every live project, who owns nothing: what the server sends them is what that role sees. */
function previewMe(role) {
  if (role === "setter") return { email: "preview-setter@preview.invalid", name: "Setter preview", role: "setter", project_ids: "", projects: [], active: "yes", avatar: "", preview: role };
  if (["client", "architect", "crew"].indexOf(role) < 0) throw new Error("Pick #client, #architect or #crew to preview.");
  var ids = rows("Projects").filter(function (p) { return p.status !== "deleted"; }).map(function (p) { return p.id; });
  return { email: "preview-" + role + "@preview.invalid", name: { client: "Client preview", architect: "Architect preview", crew: "Crew preview" }[role], role: role,
    project_ids: ids.join(","), projects: ids, active: "yes", avatar: "", preview: role };
}
/* Roles: admin (Jesús: everything), staff (project managers), crew (field: their projects, #team, plans and schedule, no money), client, architect. */
function isTeam(p) { return isStaff(p) || p.role === "crew"; }
/* The appointment setter: no projects, no chat, no money. Only Outreach → Calls (who to call, what to say, Jesús's free times). */
function isSetter(p) { return !!p && p.role === "setter"; }
function pkey(email) { return sha("bsp:" + normEmail(email)).slice(0, 10); }      // a person id that never reveals the email
function isDm(ch) { return /^dm:[0-9a-f]{10}-[0-9a-f]{10}$/.test(String(ch)); }
function dmOf(a, b) { return "dm:" + [a, b].sort().join("-"); }
/* Can this person read (and post in) this channel? Normal channels by role; private messages only the two people in them. */
/* Invoice and change-order cards live in a chat, but only people who can see Contract & billing see them
   (e.g. billing tagged #client only: the architect reads #client but never sees the amounts). */
function moneyEvent(m) { return m.kind === "event" && /^(invoice|inv|co):/.test(String(m.ref || "")); }
function projIndex() { var l = rows("Projects"); if (!l._idx) { var o = {}; l.forEach(function (p) { o[p.id] = p; }); l._idx = o; } return l._idx; }
function seesMsg(me, m) { if (!canRead(me, chOf(m))) return false; if (isStaff(me) || !moneyEvent(m)) return true; var p = projIndex()[m.project_id]; return !!p && canBill(me, p); }
function canRead(me, ch) { if (isDm(ch)) { me._k = me._k || pkey(me.email); return ch.indexOf(me._k) > -1; } return channelsFor(me).indexOf(ch) > -1; }
function isStaff(p) { return p.role === "admin" || p.role === "staff"; }
function channelsFor(me) { return isStaff(me) ? CHANNELS : me.role === "crew" ? ["crew"] : me.role === "architect" ? ["client", "architect"] : ["client"]; }
function audOf(me) { return isStaff(me) ? AUDS : channelsFor(me); }
function audList(v) { return splitIds(v).filter(function (a) { return AUDS.indexOf(a) > -1; }); }
/* Outside Blue Sierra you only see the tags that include you (a client never learns an item is also #team). */
function audView(me, v) { var l = audList(v); if (isStaff(me)) return l; var mine = audOf(me); return l.filter(function (a) { return mine.indexOf(a) > -1; }); }
function audOk(me, v) { var l = audList(v); if (!l.length) return true; var mine = audOf(me); return l.some(function (a) { return mine.indexOf(a) > -1; }); }
function myAud(me) { return me.role === "crew" ? "crew" : me.role === "architect" ? "architect" : me.role === "client" ? "client" : "team"; }
/* "#team #client" in a text → ["team","client"], and the text without the tags. */
function readTags(text) {
  var aud = [];
  var rest = String(text || "").replace(/(^|\s)#([a-záéíóú]+)\b/gi, function (all, sp, w) { var a = TAG_WORDS[w.toLowerCase()]; if (!a) return all; if (aud.indexOf(a) < 0) aud.push(a); return sp; });
  return { aud: aud, text: rest.replace(/[ \t]{2,}/g, " ").trim() };
}
function cleanAud(v) { return (Array.isArray(v) ? v : splitIds(v)).map(String).filter(function (a, i, l) { return AUDS.indexOf(a) > -1 && l.indexOf(a) === i; }); }
/* Contract & billing, per project. The admin and #money always see it; the rest of #team unless the admin turns #team off ("noteam");
   the crew never sees billing; the client and the architect only when tagged.
   24-nov (Jesús): #pm (crew supervisors on the project) sees the CONTRACT (lines and the signed PDF) but never the billing
   (invoices, billed, paid, balance). Labor never gets into the portal. */
function canContract(me, p) {
  if (canBill(me, p)) return true;
  return me.role === "crew" && billAud(p.billing_aud).indexOf("pm") > -1 && !(typeof ttIsLabor === "function" && ttIsLabor(me));
}
var BILL_AUDS = ["client", "architect", "pm", "noteam"];
function billAud(v) { return (Array.isArray(v) ? v : splitIds(v)).map(String).filter(function (a, i, l) { return BILL_AUDS.indexOf(a) > -1 && l.indexOf(a) === i; }); }
function canBill(me, p) {
  var l = billAud(p.billing_aud);
  if (me.role === "admin" && !me.preview) return true;
  if (isStaff(me)) return canMoney(me) || l.indexOf("noteam") < 0;
  if (me.role === "crew") return false;                                              // Jesús, 24-nov: the crew never sees billing (invoices, billed, paid)
  return l.indexOf(me.role) > -1;
}
function billChannel(p) { return audList(p.billing_aud).indexOf("client") > -1 ? "client" : audList(p.billing_aud).indexOf("architect") > -1 ? "architect" : "team"; }
/* A channel for a list of tags (where the chat card goes). */
function chanFor(aud) { return !aud.length || aud.indexOf("client") > -1 ? "client" : aud.indexOf("architect") > -1 ? "architect" : aud.indexOf("crew") > -1 ? "crew" : "team"; }
function chansFor(aud) { if (!aud.length) return ["client"]; if (aud.indexOf("client") > -1) return ["client"]; return aud.filter(function (a) { return a !== "private"; }); }
function chOf(m) { return m.channel || "client"; }
function isOutside(p) { return p.role === "client" || p.role === "architect"; }   // people outside the team: see only their projects
function needStaff(me) { if (!isStaff(me)) throw new Error("Only the Blue Sierra team can do that."); }
function canSee(me, pid) { if (isStaff(me)) return true; return (me.projects || splitIds(me.project_ids)).indexOf(String(pid)) > -1; }
function needProject(me, pid) {
  var p = rows("Projects").filter(function (r) { return r.id === String(pid); })[0];
  if (!p || !canSee(me, pid) || (!isStaff(me) && p.status === "archived") || (p.status === "deleted" && me.role !== "admin")) throw new Error("Project not found.");
  return p;
}

/* ============================ actions ============================ */

var ACTIONS = {
  me: function (me) { return { me: publicMe(me) }; },
  logout: function (me) { removeWhere("Sessions", function (r) { return r.token_hash === me.tokenHash; }); CacheService.getScriptCache().remove("sess:" + me.tokenHash); return {}; },

  listProjects: function (me) {
    var all = rows("Projects").filter(function (p) { return canSee(me, p.id) && (isStaff(me) || p.status !== "archived") && (p.status !== "deleted" || me.role === "admin"); });
    var inv = rows("Invoices"), msgs = rows("Messages"), tl = rows("Timeline"), lines = rows("ContractLines"), reads = readsAll(me), ck = rows("Checklist"), sc = rows("Schedule");
    var live = all.filter(function (p) { return p.status !== "deleted"; }), names = {}; live.forEach(function (p) { names[p.id] = p.name; });
    return { me: publicMe(me), pins: pinsFor(me, names, msgs, tl, ck), projects: all.map(function (p) { var o = summary(p, inv, msgs, tl, me, lines, reads); o.needs = needsOf(p, ck, sc, inv, me);
      if (!canBill(me, p)) { o.money = {}; o.balance = 0; o.needs.invoices = []; }
      if (me.role === "crew") o.needs.todos = [];
      return o; }) };
  },

  getProject: function (me, b) {
    var p = needProject(me, b.projectId), id = p.id, staff = isStaff(me), team = isTeam(me), crew = me.role === "crew", bill = canBill(me, p), ctr = canContract(me, p);
    var by = function (t) { return rows(t).filter(function (r) { return r.project_id === id; }); };
    var ppl = peopleIndex(), tl = by("Timeline").filter(function (u) { return audOk(me, u.aud); }), hiddenU = {};
    by("Timeline").forEach(function (u) { if (!audOk(me, u.aud)) hiddenU[u.id] = 1; });
    var data = {
      project: projectOut(p), certifier: bill && certifiers(p).length ? first(certifiers(p)[0].name) : "",
      timeline: tl.reverse().map(function (u) { var o = Object.assign({}, u, { aud: audView(me, u.aud), akey: keyOf(u.author_email), avatar: (ppl[u.author_email] || {}).avatar || "" }); delete o.author_email; return o; }),
      photos: by("Photos").filter(function (ph) { return !hiddenU[ph.update_id]; }).reverse().map(photoOut),
      billing: bill, contract_view: ctr,
      // Clients never receive other people's email addresses.
      messages: messagesOut(by("Messages"), me),
      reads: readsFor(me, id), seen: seenFor(me, p),
      members: membersOf(p).map(function (x) { return { name: x.name, role: x.role, key: pkey(x.email), avatar: x.avatar || "" }; }),
      channels: channelsFor(me),
      invoices: !bill ? [] : by("Invoices").filter(function (i) { return staff || (i.status !== "draft" && i.status !== "void"); }).map(function (i) { return invoiceOut(i, staff, ppl); }),
      checklist: by("Checklist").filter(function (c) { return audOk(me, c.aud) || isAssigned(c, me.email); }).sort(function (a, c) { return Number(a.sort || 0) - Number(c.sort || 0); }).map(function (c) { return checkOut(c, me, ppl); }),
      schedule: by("Schedule").sort(function (a, c) { return a.start < c.start ? -1 : a.start > c.start ? 1 : Number(a.sort || 0) - Number(c.sort || 0); })
        .map(function (x) { return schedOut(x, team, ppl); }),
      contract: !ctr ? { retainage_pct: 0, lines: [] } : Object.assign(contractOut(by("ContractLines"), p, staff), { doc: contractDocOut(p) }),
      plans: plansOut(by("Plans"), me),
      phases: CONFIG.PHASES,
      rt: (function () { try { return rtProject(me, p); } catch (e) { return null; } })()
    };
    if (me.role === "admin") data.wipe = lastWipe(id);
    if (staff) data.people = rows("People").filter(function (x) { return isStaff(x) || splitIds(x.project_ids).indexOf(id) > -1; }).map(function (x) { return { email: x.email, name: x.name, role: x.role, money: canMoney(x), active: isTrue(x.active), access: x.access || "", avatar: x.avatar || "" }; });
    return data;
  },

  saveProject: function (me, b) {
    needStaff(me);
    var f = b.project || {}, fields = ["name", "client_name", "address", "city", "phase", "progress", "start_date", "target_date", "summary", "status", "retainage_pct", "lat", "lon", "architect_name"];
    if (!clean(f.name, 200)) throw new Error("The project needs a name.");
    if (f.phase && CONFIG.PHASES.indexOf(f.phase) < 0) throw new Error("Unknown phase.");
    var patch = {}; fields.forEach(function (k) { if (f[k] != null) patch[k] = clean(f[k], 1000); });
    if (patch.progress != null) patch.progress = String(Math.max(0, Math.min(100, Number(patch.progress) || 0)));
    if (patch.status != null && ["active", "archived"].indexOf(patch.status) < 0) patch.status = "active";
    ["start_date", "target_date"].forEach(function (k) { if (patch[k] != null) patch[k] = dateOrEmpty(patch[k]); });
    ["lat", "lon"].forEach(function (k) { if (patch[k] != null) patch[k] = patch[k] === "" ? "" : String(Math.round(num(patch[k]) * 1e6) / 1e6); });   // where the property is, for the header map
    if (f.address != null && f.lat == null) { patch.lat = ""; patch.lon = ""; }                                                                   // a new address: find it again
    if (patch.retainage_pct != null) patch.retainage_pct = String(Math.max(0, Math.min(20, num(patch.retainage_pct))));
    if (f.billing_aud != null) { if (me.role !== "admin") throw new Error("Only Jesús changes who sees Contract & billing."); patch.billing_aud = billAud(f.billing_aud).join(","); }
    if (f.logo && f.logo.data && f.id) { var lp = findBy("Projects", "id", f.id); patch.architect_logo = saveFile(lp, f.logo, "Architect logo", true); }
    if (f.logo === "") patch.architect_logo = "";
    if (f.id) { needProject(me, f.id); update("Projects", "id", f.id, patch); return { project: projectOut(findBy("Projects", "id", f.id)) }; }
    var id = newId("p");
    patch.id = id; patch.folder_id = rootFolder().createFolder(patch.name + " · " + id).getId(); patch.created_at = now(); patch.status = patch.status || "active";
    patch.phase = patch.phase || CONFIG.PHASES[0]; patch.progress = patch.progress || "0";
    if (patch.billing_aud == null) patch.billing_aud = "client";                     // new projects: the client sees Contract & billing (paid / due) unless Jesús turns it off
    insert("Projects", patch);
    return { project: projectOut(findBy("Projects", "id", id)) };
  },

  setCover: function (me, b) {
    needStaff(me); var p = needProject(me, b.projectId);
    var ok = rows("Photos").some(function (ph) { return ph.project_id === p.id && ph.file_id === String(b.fileId); });
    if (!ok) throw new Error("Pick one of this project's photos.");
    update("Projects", "id", p.id, { cover_file_id: String(b.fileId) }); return {};
  },

  addPerson: function (me, b) {
    needStaff(me);
    var email = normEmail(b.email), role = ["staff", "architect", "crew", "setter"].indexOf(b.role) > -1 ? b.role : "client", admin = me.role === "admin";
    if ((role === "staff" || role === "setter") && !admin) throw new Error("Only Jesús can add team members.");
    if (role === "setter" && b.projectId) throw new Error("The setter isn't added to projects. Add them from the Team page.");
    if (!b.projectId && (role === "client" || role === "architect")) throw new Error("Add clients and architects from a project's People tab, so they only see that project.");
    if (!/^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$/.test(email)) throw new Error("That email doesn't look right.");
    var p = b.projectId ? needProject(me, b.projectId) : null;
    purgeOrphans();                                        // clear leftovers first, so a returning email always starts fresh
    var existing = findPerson(email);
    if (existing) {
      if ((isStaff(existing) || isSetter(existing)) && !admin) throw new Error("Only Jesús can change team members.");
      if (!isTrue(existing.active) && !admin) throw new Error("This person's access was turned off. Ask Jesús to turn it back on.");
      var ids = role === "setter" ? [] : splitIds(existing.project_ids); if (p && role !== "staff" && ids.indexOf(p.id) < 0) ids.push(p.id);
      var patch = { project_ids: ids.join(","), active: "yes" };
      if (existing.role !== role && existing.role !== "admin" && (admin || (!isStaff(existing) && role !== "staff"))) patch.role = role;   // only admins touch team roles
      if (b.name && clean(b.name, 120) && (!isStaff(existing) || admin)) patch.name = clean(b.name, 120);     // the name you type now wins
      if (admin && b.money != null) patch.money = (patch.role || existing.role) === "staff" && b.money ? "yes" : "";
      if (role === "architect" && existing.role !== "architect" && !existing.access) patch.access = "view";   // Jesús, 25-nov: an architect only gets the right to see
      update("People", "email", email, patch);
    } else {
      insert("People", { email: email, name: clean(b.name, 120) || email, role: role, project_ids: p && role !== "staff" && role !== "setter" ? p.id : "", active: "yes", created_at: now(), money: admin && role === "staff" && b.money ? "yes" : "", access: role === "architect" ? "view" : "" });
    }
    if (b.invite && !p && (role === "staff" || role === "crew")) safeMail(function () {
      sendMail(email, "You're on the " + CONFIG.COMPANY + " portal team",
        "<p>Hi " + esc(first(b.name || "")) + ",</p><p>Jesús added you to the " + CONFIG.COMPANY + " project portal. You can see every project: schedule, photos, chat, contract and invoices.</p>" +
        button("Open the portal") + "<p>The first time, type this email address and we'll send you a 6-digit code. Then pick a PIN, and from then on you log in with your email and PIN.</p>");
    }, "Added, but the invitation email couldn't be sent.");
    if (b.invite && role === "setter") safeMail(function () {
      sendMail(email, "Your call list at " + CONFIG.COMPANY,
        "<p>Hi " + esc(first(b.name || "")) + ",</p><p>Jesús added you to the " + CONFIG.COMPANY + " portal. You'll see your call list there: the architects and builders to call, their numbers, what to say about their projects, and Jesús's free times so you can book meetings straight onto his calendar.</p>" +
        button("Open the portal") + "<p>The first time, type this email address and we'll send you a 6-digit code. Then pick a PIN, and from then on you log in with your email and PIN.</p>");
    }, "Added, but the invitation email couldn't be sent.");
    if (b.invite && p) safeMail(function () {
      sendMail(email, "Your project portal for " + p.name,
        "<p>Hi " + esc(first(b.name || "")) + ",</p><p>You can follow <b>" + esc(p.name) + "</b> in the " + CONFIG.COMPANY + " portal: photos, updates, questions, invoices and the checklist, all in one place.</p>" +
        button("Open the portal") + "<p>The first time, type this email address and we'll send you a 6-digit code. Then pick a PIN, and from then on you log in with your email and PIN.</p>");
    }, "Added, but the invitation email couldn't be sent.");
    return {};
  },

  /* Change someone's role (#client, #architect, #crew, #team, #admin) and, for the team, #money. */
  setRole: function (me, b) {
    needStaff(me);
    var person = findPerson(b.email), admin = me.role === "admin", role = String(b.role || "");
    if (!person) throw new Error("Person not found.");
    if (["admin", "staff", "crew", "client", "architect", "setter"].indexOf(role) < 0) throw new Error("Pick a role.");
    if ((role === "setter" || isSetter(person)) && !admin) throw new Error("Only Jesús changes team roles.");
    if (person.email === me.email && role !== person.role) throw new Error("You can't change your own role.");
    if (!admin && (isStaff(person) || role === "staff" || role === "admin")) throw new Error("Only Jesús changes team roles.");
    var p = b.projectId ? needProject(me, b.projectId) : null, ids = splitIds(person.project_ids);
    if (p && ["client", "architect", "crew"].indexOf(role) > -1 && ids.indexOf(p.id) < 0) ids.push(p.id);
    if ((role === "client" || role === "architect") && !ids.length) throw new Error("Clients and architects need a project. Change it from that project's People tab.");
    var patch = { role: role, project_ids: role === "setter" ? "" : ids.join(",") };
    if (b.money != null && !admin) throw new Error("Only Jesús decides who sees #money.");
    patch.money = role === "staff" && (b.money != null ? !!b.money : isTrue(person.money)) ? "yes" : "";
    update("People", "email", person.email, patch);
    return {};
  },

  /* Recently deleted → Delete forever: the project's rows go away for good and its Drive folder goes to the Drive trash. */
  purgeProject: function (me, b) {
    if (me.role !== "admin") throw new Error("Only Jesús can erase projects.");
    var p = needProject(me, b.projectId);
    if (p.status !== "deleted") throw new Error("Delete the project first. Then you can erase it from Recently deleted.");
    if (String(b.confirm || "").trim().toLowerCase() !== String(p.name).trim().toLowerCase()) throw new Error("Type the project name exactly to erase it.");
    WIPE_TABLES.concat(["Wipes", "EmailImports"]).forEach(function (t) { removeAll(t, function (r) { return r.project_id === p.id; }); });
    rows("People").forEach(function (x) { var ids = splitIds(x.project_ids); if (ids.indexOf(p.id) > -1) update("People", "email", x.email, { project_ids: ids.filter(function (i) { return i !== p.id; }).join(",") }); });
    removeWhere("Projects", function (r) { return r.id === p.id; });
    var trashed = false; try { if (p.folder_id) { DriveApp.getFolderById(p.folder_id).setTrashed(true); trashed = true; } } catch (e) {}
    purgeOrphans();
    return { trashed: trashed };
  },

  removePerson: function (me, b) {
    needStaff(me);
    var person = findPerson(normEmail(b.email)); if (!person) return {};
    if (person.email === me.email) throw new Error(b.projectId ? "You can't remove yourself." : "You can't turn off your own access.");
    if (person.role === "admin") throw new Error("Jesús can't be removed.");
    if ((isStaff(person) || isSetter(person)) && me.role !== "admin") throw new Error("Only Jesús can remove team members.");
    var ids = splitIds(person.project_ids).filter(function (x) { return x !== String(b.projectId); });
    // Removed from the team page, or from their last project: they leave the portal completely (sessions, PIN, presence),
    // so they disappear from Who's around and adding the email again starts fresh. Their old chat messages stay as history.
    if (!b.projectId || (!ids.length && !isStaff(person))) { purgePerson(person); purgeOrphans(); return { removed: true }; }
    update("People", "email", person.email, { project_ids: ids.join(",") });
    purgeOrphans(); return {};
  },

  postUpdate: function (me, b) {
    // Jesús, 9-dic: an architect who can write (not view-only) posts updates too. The view-only check at the door already stops "view" architects.
    var arch = me.role === "architect" && !isStaff(me);
    if (!arch) needStaff(me); var p = needProject(me, b.projectId);
    // #team, #client, #architect, #crew or #private in the text (or picked as chips) decide who sees it and which chat gets the card.
    var tg = readTags(clean(b.text, 5000)), aud = cleanAud(cleanAud(b.aud).concat(tg.aud)), text = tg.text;
    if (arch) { aud = aud.filter(function (a) { return a === "architect" || a === "client"; }); if (!aud.length) aud = ["architect"]; b.notify = false; }   // the architect's update: them + Blue Sierra, the client only if they pick it; no email to the client
    if (aud.indexOf("private") > -1) aud = ["private"];
    if (!text && !(b.photos || []).length) throw new Error("Write something or add photos.");
    var uid = newId("u"), ids = savePhotos(me, p, b.photos || [], "", uid), toClient = !aud.length || aud.indexOf("client") > -1;
    insert("Timeline", { id: uid, project_id: p.id, at: now(), author: me.name, author_email: me.email, text: text, photo_ids: ids.join(","), emailed: b.notify && toClient ? "yes" : "", aud: aud.join(",") });
    if (aud[0] !== "private") chansFor(aud).forEach(function (ch) {
      postEvent(p, me, "update", "posted a project update" + (ids.length ? " with " + ids.length + " photo" + (ids.length > 1 ? "s" : "") : ""), text.slice(0, 240), "update:" + uid, ch);
    });
    if (arch) safeMail(function () { notifyJesus(me.email, me.name + " posted an update · " + p.name, "<p><b>" + esc(me.name) + "</b> (architect) posted an update on <b>" + esc(p.name) + "</b>" + (aud.indexOf("client") > -1 ? ", visible to the client too" : "") + ":</p><p>" + nl2br(esc(text)) + "</p>" + (ids.length ? "<p>" + ids.length + " photo" + (ids.length > 1 ? "s" : "") + ".</p>" : "") + button("See it in the portal", deep(p.id, "updates"))); }, "");
    if (b.notify && toClient) safeMail(function () { emailClients(p, "Project update: " + p.name, "<p>" + nl2br(esc(text)) + "</p>" + (ids.length ? "<p>" + ids.length + " new photo" + (ids.length > 1 ? "s" : "") + " in the portal.</p>" : "") + button("See the update", deep(p.id, "updates"))); }, "Posted, but the email to the client couldn't be sent.");
    return {};
  },

  uploadPhotos: function (me, b) { needStaff(me); var p = needProject(me, b.projectId); var ids = savePhotos(me, p, b.photos || [], clean(b.caption, 300), ""); return { count: ids.length }; },
  deletePhoto: function (me, b) {
    needStaff(me); var ph = findBy("Photos", "id", b.photoId); if (!ph) return {}; var p = needProject(me, ph.project_id);
    try { DriveApp.getFileById(ph.file_id).setTrashed(true); } catch (e) {}
    removeWhere("Photos", function (r) { return r.id === ph.id; });
    if (p.cover_file_id === ph.file_id) {                    // pick the newest remaining photo as the cover
      var rest = rows("Photos").filter(function (r) { return r.project_id === p.id; });
      update("Projects", "id", p.id, { cover_file_id: rest.length ? rest[rest.length - 1].file_id : "" });
    }
    return {};
  },

  sendMessage: function (me, b) {
    var p = needProject(me, b.projectId), text = clean(b.text, 5000), channel = b.channel || "client";
    if (!canRead(me, channel)) throw new Error("You can't post in that channel.");
    var dmTo = null;
    if (isDm(channel)) {                                  // a private message: the other person must be on this project
      var other = channel.slice(3).split("-").filter(function (k) { return k !== pkey(me.email); })[0];
      dmTo = membersOf(p).filter(function (x) { return pkey(x.email) === other; })[0];
      if (!dmTo) throw new Error("That person isn't on this project.");
      // Private messages: Blue Sierra can write to anyone; clients, architects and the crew only to Blue Sierra (the crew never DMs a client).
      if (!isStaff(me) && !isStaff(dmTo)) throw new Error("Private messages are with Blue Sierra. Write to " + first(dmTo.name) + " in the project chat instead.");
    }
    var root = "";
    if (b.threadId) {
      var parent = findBy("Messages", "id", b.threadId);
      if (!parent || parent.project_id !== p.id || chOf(parent) !== channel) throw new Error("That conversation isn't here anymore.");
      root = parent.thread_id || parent.id;                                  // replies always hang off the first message
    }
    var files = saveAttachments(p, b.files || []);
    if (!text && !files.length) throw new Error("Write a message.");
    var kind = isStaff(me) && b.kind === "question" && channel === "client" && !root ? "question" : "message";
    if (b.kind === "call") throw new Error("Use the call button.");
    var id = newId("m");
    insert("Messages", { id: id, project_id: p.id, at: now(), author: me.name, author_email: me.email, role: me.role, kind: kind, text: text, question_id: "", status: kind === "question" ? "open" : "",
      via: "portal", channel: channel, thread_id: root, files: files.length ? JSON.stringify(files) : "", reactions: "" });
    try { rtMessage(p, findBy("Messages", "id", id)); } catch (e) {}
    var emailed = {};
    var body = "<p>" + nl2br(esc(text)) + "</p>" + (files.length ? "<p style='color:#666'>" + files.length + " attachment" + (files.length > 1 ? "s" : "") + " in the portal.</p>" : "") + "<p style='color:#666'>— " + esc(me.name) + ", " + CONFIG.COMPANY + "</p>";
    var important = !!b.important || kind === "question";
    if (dmTo) {
      emailed[dmTo.email] = 1;
      if (shouldEmail(dmTo.email, p.id, important)) try { if (MailApp.getRemainingDailyQuota() >= CONFIG.MAIL_RESERVE) safeMail(function () { sendMail(dmTo.email, me.name + " sent you a private message · " + p.name, mailHead(p.name, me.name + " sent you a private message") + mailChat(me.name, "", text, "") + "<p style='" + MAIL_FONT + "margin:0 0 16px;font-size:13px;color:#8C877F'>Only the two of you can see it.</p>" + button("Open the conversation", deep(p.id, "messages", channel)) + mailWhere(false)); }, ""); } catch (e) {}
    } else if (isStaff(me) && (channel === "client" || channel === "architect")) {
      // Client channel: the client and the architect. Architect channel: only the architect. Replies by email come back into the same place.
      var who = membersOf(p).filter(function (x) { return isOutside(x) && (channel === "client" || x.role === "architect") && shouldEmail(x.email, p.id, important); });
      var subj = (kind === "question" ? "Question about " : "Message about ") + p.name + " " + tag(p.id, id);
      safeMail(function () { who.forEach(function (x) { emailed[x.email] = 1; sendMail(x.email, subj, mailHead(p.name, kind === "question" ? "Blue Sierra has a question for you" : "New message from Blue Sierra") +
        mailChat(me.name, channel, text, "") + (files.length ? "<p style='margin:0;font-size:13px;color:#7A766F'>" + files.length + " attachment" + (files.length > 1 ? "s" : "") + " in the portal.</p>" : "") +
        button(kind === "question" ? "Answer in the portal" : "Open the chat", deep(p.id, "messages", channel)) + mailWhere(true) + (important || kind === "question" ? "" : "<p style='margin:8px 0 0;color:#8C877F;font-size:12px'>Chat is live in the portal, so we only email when you're away (at most once every few hours per project).</p>")); }); },
        "Saved, but the email couldn't be sent.");
    } else if (!isTeam(me) && shouldEmail(CONFIG.NOTIFY_EMAIL, p.id, important)) notifyJesus(me.email, "New message from " + me.name + " · " + p.name, "<p>" + nl2br(esc(text)) + "</p>" + button("Open the portal", deep(p.id, "messages", channel)));
    if (!dmTo) notifyMentions(p, me, text, channel, emailed, important, id);
    markReadNow(me, p.id, channel, id);
    return { id: id, emailed: Object.keys(emailed).length };
  },

  /* Reactions: one tap adds or removes yours. */
  react: function (me, b) {
    var m = findBy("Messages", "id", b.messageId); if (!m) throw new Error("Message not found.");
    needProject(me, m.project_id); if (!seesMsg(me, m)) throw new Error("Message not found.");
    if (REACTIONS.indexOf(b.emoji) < 0) throw new Error("Pick one of the reactions.");
    var r = parseJson(m.reactions, {}), list = r[b.emoji] || [], i = list.indexOf(me.email);
    if (i > -1) list.splice(i, 1); else list.push(me.email);
    if (list.length) r[b.emoji] = list; else delete r[b.emoji];
    update("Messages", "id", m.id, { reactions: Object.keys(r).length ? JSON.stringify(r) : "" });
    return {};
  },
  /* The author or Jesús can delete a message; deleting the first message of a thread deletes its replies. */
  deleteMessage: function (me, b) {
    var m = findBy("Messages", "id", b.messageId); if (!m) return {};
    needProject(me, m.project_id);
    if (m.author_email !== me.email && me.role !== "admin") throw new Error("Only the person who wrote it can delete it.");
    var gone = rows("Messages").filter(function (x) { return x.id === m.id || (x.thread_id === m.id && !m.thread_id) || (m.kind === "question" && x.question_id === m.id); });
    gone.forEach(function (x) { parseJson(x.files, []).forEach(function (f) { try { DriveApp.getFileById(f.id).setTrashed(true); } catch (e) {} }); });
    var ids = {}; gone.forEach(function (x) { ids[x.id] = 1; });
    removeWhere("Messages", function (r) { return ids[r.id]; });
    return {};
  },
  markRead: function (me, b) {
    var p = needProject(me, b.projectId), ch = b.channel || "client";
    if (!canRead(me, ch)) return {};
    markReadNow(me, p.id, ch, b.last); return {};
  },
  /* Everything new across the projects and channels this person can see, newest first. */
  activity: function (me, b) {
    var seen = {}; rows("Projects").forEach(function (p) { if (canSee(me, p.id) && (isStaff(me) || p.status !== "archived") && p.status !== "deleted") seen[p.id] = p; });
    var reads = readsAll(me), lim = Math.min(Number(b.limit) || 60, 150), av = avatarsByEmail();
    var list = rows("Messages").filter(function (m) { return seen[m.project_id] && seesMsg(me, m); }).reverse().slice(0, lim);
    return { items: list.map(function (m) {
      var o = { id: m.id, project_id: m.project_id, project: seen[m.project_id].name, channel: chOf(m), thread_id: m.thread_id, kind: m.kind, author: m.author, role: m.role,
        at: m.at, text: String(m.text).slice(0, 400), files: parseJson(m.files, []).length, mine: m.author_email === me.email, ref: m.ref || "", status: m.kind === "event" ? m.status : "", avatar: av[m.author_email] || "",
        dm: isDm(chOf(m)), akey: keyOf(m.author_email) };
      o.unread = !o.mine && m.at > (reads[m.project_id + "|" + o.channel] || "");
      o.mention = mentions(m.text, me.name);
      return o;
    }) };
  },
  /* Your PIN: 6 digits, stored only as a salted hash. */
  setPin: function (me, b) {
    var pin = String(b.pin || "").replace(/\D/g, "");
    if (!/^\d{6}$/.test(pin)) throw new Error("The PIN has to be 6 digits.");
    if (/^(\d)\1{5}$/.test(pin) || "0123456789".indexOf(pin) > -1 || "9876543210".indexOf(pin) > -1) throw new Error("That PIN is too easy to guess. Try another one.");
    var salt = Utilities.getUuid().replace(/-/g, "").slice(0, 16);
    update("People", "email", me.email, { pin_salt: salt, pin_hash: sha(salt + ":" + pin), pin_fails: "0", pin_lock: "" });
    return {};
  },
  /* Your own profile picture: a fun character on a color. */
  saveProfile: function (me, b) {
    var av = String(b.avatar || "");
    if (/^sc:[a-z0-9=;]{1,120}$/.test(av) || /^fx:[a-z-]{2,40};t=[0-5];bg=[0-9]$/.test(av) || /^v1:[a-z0-9=;]{1,160}$/.test(av)) { update("People", "email", me.email, { avatar: av }); return { avatar: av }; }   // a drawn character
    var a = av.split("|"), emoji = a[0], color = a[1];
    if (av && (AVATARS.indexOf(emoji) < 0 || AVATAR_COLORS.indexOf(color) < 0)) throw new Error("Pick one of the characters.");
    update("People", "email", me.email, { avatar: av ? emoji + "|" + color : "" });
    return { avatar: av ? emoji + "|" + color : "" };
  },
  /* Who's around: each open portal pings every ~30 s. Kept in the script cache (fast, never written to the sheet).
     You see people who share a project with you; where they are (project and tab) only for projects you can see too. */
  presence: function (me, b) {
    var c = CacheService.getScriptCache(), myKey = pkey(me.email), prevRaw = c.get("pres:" + myKey), prev = prevRaw ? JSON.parse(prevRaw) : {};
    var st = ["available", "busy", "away"].indexOf(b.status) > -1 ? b.status : prev.s || "available";
    var mine = { s: st, at: Date.now(), hidden: !!b.hidden, pid: canSee(me, b.pid) ? String(b.pid || "") : "", tab: String(b.tab || "").slice(0, 20),
      call: b.inCall === true ? Date.now() + 150000 : b.inCall === false ? 0 : Math.min(prev.call || 0, Date.now() + 150000) };   // "In a call" only while the call window is open (it pings every 20-60 s)
    c.put("pres:" + myKey, JSON.stringify(mine), 21600);
    var projects = rows("Projects").filter(function (p) { return canSee(me, p.id) && p.status !== "deleted" && (isStaff(me) || p.status !== "archived"); }), names = {};
    projects.forEach(function (p) { names[p.id] = p.name; });
    var live = liveProjectIds(), people = rows("People").filter(function (x) {
      if (x.email === me.email || !inPortal(x, live)) return false;
      if (isStaff(me)) return true;                                                  // the team sees everyone on the portal
      return isStaff(x) || splitIds(x.project_ids).some(function (id) { return names[id]; });
    });
    var keys = people.map(function (x) { return "pres:" + pkey(x.email); }), got = c.getAll(keys), now = Date.now();
    // Pulse: the newest message someone else wrote where I can read it, plus how many I haven't read.
    var reads = readsAll(me), newest = null, unread = 0;
    rows("Messages").forEach(function (m) {
      if (!names[m.project_id] || m.author_email === me.email || !seesMsg(me, m)) return;
      if (m.at > (reads[m.project_id + "|" + chOf(m)] || "")) unread++;
      newest = m;                                         // sheet order = the order things were written
    });
    var pulse = newest ? { id: newest.id, at: newest.at, author: newest.author, avatar: (rows("People").filter(function (x) { return x.email === newest.author_email; })[0] || {}).avatar || "", akey: keyOf(newest.author_email),
      text: String(newest.text).split("\n")[0].slice(0, 140), kind: newest.kind, status: newest.kind === "event" ? newest.status : "", pid: newest.project_id, project: names[newest.project_id], channel: chOf(newest), thread_id: newest.thread_id || "", dm: isDm(chOf(newest)), unread: unread } : { unread: unread };
    return { me: mine, pulse: pulse, ver: b.pid && names[b.pid] ? versionOf(String(b.pid)) : 0, people: people.map(function (x) {
      var k = pkey(x.email), raw = got["pres:" + k], pr = raw ? JSON.parse(raw) : null, age = pr ? now - pr.at : Infinity;
      var state = !pr || age > 3 * 60000 ? "offline" : pr.call > now ? "busy" : pr.s === "busy" ? "busy" : pr.hidden || pr.s === "away" || age > 90000 ? "away" : "online";
      var shared = isStaff(x) ? projects.map(function (p) { return p.id; }) : splitIds(x.project_ids).filter(function (id) { return names[id]; });
      return { key: k, name: x.name, role: x.role, avatar: x.avatar || "", state: state, last: pr ? pr.at : 0, inCall: !!(pr && pr.call > now),
        pid: pr && state !== "offline" && names[pr.pid] ? pr.pid : "", project: pr && names[pr.pid] ? names[pr.pid] : "", tab: pr && names[pr.pid] ? pr.tab : "", shared: shared.slice(0, 50) };
    }) };
  },
  /* Delete an invoice (team only): its PDF goes to the Drive trash and its chat card disappears. */
  deleteInvoice: function (me, b) {
    needStaff(me); var i = findBy("Invoices", "id", b.invoiceId); if (!i) return {}; needProject(me, i.project_id);
    if (i.pdf_file_id) try { DriveApp.getFileById(i.pdf_file_id).setTrashed(true); } catch (e) {}
    removeWhere("Invoices", function (r) { return r.id === i.id; });
    removeWhere("Messages", function (r) { return r.kind === "event" && r.ref === "invoice:" + i.id; });
    return {};
  },
  /* Delete a project update (team only). Its photos stay in the Photos tab unless you ask to delete them too. */
  deleteUpdate: function (me, b) {
    needStaff(me); var u = findBy("Timeline", "id", b.updateId); if (!u) return {}; needProject(me, u.project_id);
    if (b.withPhotos) {
      var ids = splitIds(u.photo_ids);
      rows("Photos").filter(function (ph) { return ids.indexOf(ph.id) > -1; }).forEach(function (ph) { try { DriveApp.getFileById(ph.file_id).setTrashed(true); } catch (e) {} });
      removeWhere("Photos", function (r) { return ids.indexOf(r.id) > -1; });
    }
    removeWhere("Timeline", function (r) { return r.id === u.id; });
    removeWhere("Messages", function (r) { return r.kind === "event" && r.ref === "update:" + u.id; });
    return {};
  },
  /* Pin or unpin an update or a message (team only); pinned things show at the top for everyone who can see them. */
  togglePin: function (me, b) {
    needStaff(me);
    var t = b.kind === "update" ? "Timeline" : b.kind === "check" ? "Checklist" : "Messages", it = findBy(t, "id", b.id); if (!it) throw new Error("Not found.");
    needProject(me, it.project_id);
    update(t, "id", it.id, { pinned: isTrue(it.pinned) ? "" : "yes" }); return { pinned: !isTrue(it.pinned) };
  },
  /* Jesús only. Deleting hides the project from everyone (photos and files stay in Drive); it can be restored. */
  deleteProject: function (me, b) {
    if (me.role !== "admin") throw new Error("Only Jesús can delete projects.");
    var p = needProject(me, b.projectId);
    if (String(b.confirm || "").trim().toLowerCase() !== String(p.name).trim().toLowerCase()) throw new Error("Type the project name exactly to delete it.");
    update("Projects", "id", p.id, { status: "deleted" }); return {};
  },
  restoreProject: function (me, b) {
    if (me.role !== "admin") throw new Error("Only Jesús can restore projects.");
    var p = needProject(me, b.projectId); update("Projects", "id", p.id, { status: "active" }); return {};
  },
  /* A Google Meet call: you pick who you're calling (people who can see this channel); they get an email with the link and the code,
     they're added as guests on the Calendar event (so Meet lets them straight in), and a "Join" card with the code lands in the channel. */
  startCall: function (me, b) {
    var p = needProject(me, b.projectId), ch = b.channel || "client";
    if (!canRead(me, ch)) throw new Error("You can't start a call there.");
    var c = CacheService.getScriptCache(), k = "calls:" + normEmail(me.email), n = Number(c.get(k) || 0);
    if (n >= 20) throw new Error("That's a lot of calls in an hour. Use the last link.");
    var keys = (b.invite || []).map(String), who = membersOf(p).filter(function (x) { return x.email !== me.email && keys.indexOf(pkey(x.email)) > -1 && canRead(x, ch); });
    if (!who.length) throw new Error("Pick at least one person to call.");
    c.put(k, String(n + 1), 3600);
    if (dailyOn()) return dailyCall(me, p, ch, who);          // video inside the portal
    var start = new Date(), end = new Date(start.getTime() + 60 * 60000), names = who.map(function (x) { return x.name; });
    var ev = Calendar.Events.insert({ summary: "Call · " + p.name + " (" + me.name + ")", description: "Started from the Blue Sierra portal.",
      start: { dateTime: start.toISOString() }, end: { dateTime: end.toISOString() },
      attendees: who.map(function (x) { return { email: x.email }; }).concat(me.email !== Session.getEffectiveUser().getEmail() ? [{ email: me.email }] : []),
      guestsCanModify: false, guestsCanInviteOthers: true,
      conferenceData: { createRequest: { requestId: newId("r"), conferenceSolutionKey: { type: "hangoutsMeet" } } } }, "primary", { conferenceDataVersion: 1, sendUpdates: "none" });
    var linkOf = function (e) { return e.hangoutLink || ((e.conferenceData && e.conferenceData.entryPoints || []).filter(function (x) { return x.entryPointType === "video"; })[0] || {}).uri; };
    var url = linkOf(ev);
    // Google sometimes needs a moment to make the Meet room: wait for it instead of failing.
    for (var tries = 0; !url && tries < 6; tries++) { Utilities.sleep(600 + tries * 300); ev = Calendar.Events.get("primary", ev.id); url = linkOf(ev); }
    if (!/^https:\/\/meet\.google\.com\//.test(url || "")) throw new Error("Google didn't return a Meet link. Try again.");
    var code = url.split("/").pop(), as = function (email) { return url + "?authuser=" + encodeURIComponent(email); };
    who.forEach(function (x) {
      try { if (MailApp.getRemainingDailyQuota() < CONFIG.MAIL_RESERVE) return; } catch (e) {}
      safeMail(function () { sendMail(x.email, "📹 " + me.name + " is calling you · " + p.name, "<p>Hi " + esc(first(x.name)) + ",</p><p><b>" + esc(me.name) + "</b> started a video call about <b>" + esc(p.name) + "</b> and is waiting for you.</p>" +
        "<p><a href='" + as(x.email) + "' style='display:inline-block;background:#1a73e8;color:#fff;padding:10px 18px;border-radius:999px;text-decoration:none'>Join the call</a></p>" +
        "<p style='color:#555'>Or open <b>meet.google.com</b> and enter the code <b>" + esc(code) + "</b>.</p>"); }, "");
    });
    try { var pc = CacheService.getScriptCache(), pkk = "pres:" + pkey(me.email), pv = JSON.parse(pc.get(pkk) || "{}"); pv.call = Date.now() + 150000; pv.at = pv.at || Date.now(); pc.put(pkk, JSON.stringify(pv), 21600); } catch (e) {}
    withLock(function () {                                // only the chat card needs the lock; the Calendar work above didn't
      _ROWS = {}; prefetch(["People", "Projects", "Messages"]);
      postEvent(p, me, "call", "is calling " + (names.length > 3 ? names.slice(0, 3).join(", ") + " and " + (names.length - 3) + " more" : names.join(", ").replace(/, ([^,]*)$/, " and $1")),
        "Tap Join (it opens the Google Meet app on phones), or open meet.google.com and enter this code. The link works for the next hour.", "meet:" + url, ch);
    });
    bumpVersion(p.id);
    // Ring each person we called, wherever they are in the portal (instant, through Firebase).
    try { who.forEach(function (x) { rtQueue("rt/u/" + rtUser(x.email) + "/call", "put", { id: newId("c"), pid: p.id, project: p.name, channel: ch, from: me.name, akey: pkey(me.email), avatar: me.avatar || "", url: as(x.email), code: code, ts: Date.now() }); }); } catch (e) {}
    return { url: as(me.email), code: code };
  },

  /* ---------- The signed contract (PDF): only people who see Contract & billing can open it; the file is never shared by link ---------- */
  contractUpload: function (me, b) {
    if (me.role !== "admin" || me.preview) throw new Error("Only an admin uploads the signed contract.");
    var p = needProject(me, b.projectId), f = b.file || {};
    if (String(f.mime || "") !== "application/pdf") throw new Error("The contract must be a PDF.");
    var bytes = Utilities.base64Decode(String(f.data || "").replace(/^data:[^,]+,/, ""));
    if (!bytes.length || bytes.length > 15 * 1024 * 1024) throw new Error("The PDF must be under 15 MB.");
    var name = clean(b.name, 120) || "Signed contract.pdf"; if (!/\.pdf$/i.test(name)) name += ".pdf";
    var file = projectFolder(p).createFile(Utilities.newBlob(bytes, "application/pdf", name));   // private: no link sharing
    if (p.contract_file_id) try { DriveApp.getFileById(p.contract_file_id).setTrashed(true); } catch (e) {}
    update("Projects", "id", p.id, { contract_file_id: file.getId(), contract_name: name, contract_at: now(), contract_by: me.name });
    return { doc: contractDocOut(findBy("Projects", "id", p.id)) };
  },
  contractDoc: function (me, b) {
    var p = needProject(me, b.projectId);
    if (!canContract(me, p) || !p.contract_file_id) throw new Error("Contract not found.");
    var blob = DriveApp.getFileById(p.contract_file_id).getBlob();
    return { name: p.contract_name || "Contract.pdf", data: "data:application/pdf;base64," + Utilities.base64Encode(blob.getBytes()) };
  },
  contractRemove: function (me, b) {
    if (me.role !== "admin" || me.preview) throw new Error("Only an admin removes the signed contract.");
    var p = needProject(me, b.projectId);
    if (p.contract_file_id) try { DriveApp.getFileById(p.contract_file_id).setTrashed(true); } catch (e) {}
    update("Projects", "id", p.id, { contract_file_id: "", contract_name: "", contract_at: "", contract_by: "" }); return {};
  },

  /* ---------- Plans: revisions of the drawing set, with what changed sheet by sheet ---------- */
  /* Jesús only: hand the browser a PDF or a photo from Blue Sierra's own Drive, so a package already in Drive
     goes into a project's Files through the normal upload (17-dic, 307 N Clark). Read-only; only files the portal's account owns. */
  driveFileForPlan: function (me, b) {
    if (me.role !== "admin") throw new Error("Only Jesús can bring files in from Drive.");
    var f; try { f = DriveApp.getFileById(String(b.fileId || "")); } catch (e) { throw new Error("That Drive file wasn't found."); }
    var owner = f.getOwner(); if (!owner || owner.getEmail() !== Session.getEffectiveUser().getEmail()) throw new Error("Only files in Blue Sierra's own Drive.");
    var mime = f.getMimeType(), blob;
    if (mime === "application/pdf" || /^image\/(jpeg|png)$/.test(mime)) blob = f.getBlob(); else throw new Error("PDFs and photos only.");   // photos go as photos (chat attachments)
    var bytes = blob.getBytes(); if (bytes.length > 30 * 1024 * 1024) throw new Error("That file is over 30 MB.");
    return { name: f.getName(), mime: mime, size: bytes.length, data: Utilities.base64Encode(bytes) };
  },
  planStart: function (me, b) {
    needStaff(me); var p = needProject(me, b.projectId);
    var origin = String(b.origin || ""); if (PLAN_ORIGINS.indexOf(origin) < 0) throw new Error("Uploads only work from the portal page.");
    var size = Number(b.size) || 0; if (size <= 0 || size > 300 * 1024 * 1024) throw new Error("The PDF must be under 300 MB.");
    var set = clean(b.set, 120) || "Plans", rev = clean(b.rev, 40) || "Rev 1", name = clean(b.name, 160) || (set + " " + rev + ".pdf");
    var id = newId("d");
    insert("Plans", { id: id, project_id: p.id, set: set, rev: rev, date: dateOrEmpty(b.date) || today(), notes: clean(b.notes, 2000), visible: ["team", "architect", "all"].indexOf(b.visible) > -1 ? b.visible : "team",
      pdf_file_id: "", pdf_name: name, pages: "0", sheets: "[]", status: "uploading", by: me.name, at: now() });
    // The browser sends the PDF straight to Google Drive (no size limit from this script); we only open the upload.
    var res = UrlFetchApp.fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id", {
      method: "post", contentType: "application/json; charset=UTF-8", muteHttpExceptions: true,
      headers: { Authorization: "Bearer " + ScriptApp.getOAuthToken(), "X-Upload-Content-Type": "application/pdf", "X-Upload-Content-Length": String(size), Origin: origin },
      payload: JSON.stringify({ name: name, mimeType: "application/pdf", parents: [projectFolder(p).getId()] }) });
    var loc = res.getHeaders().Location || res.getHeaders().location;
    if (res.getResponseCode() !== 200 || !loc) { removeWhere("Plans", function (r) { return r.id === id; }); throw new Error("Google Drive didn't open the upload (" + res.getResponseCode() + ")."); }
    return { id: id, uploadUrl: loc };
  },
  planPages: function (me, b) {
    needStaff(me); var d = findBy("Plans", "id", b.id); if (!d) throw new Error("Upload not found."); var p = needProject(me, d.project_id);
    var list = b.pages || []; if (list.length > 4) throw new Error("Up to 4 pages at a time.");
    var sheets = parseJson(d.sheets, []);
    list.forEach(function (pg) {
      var fid = saveFile(p, { mime: "image/jpeg", data: pg.data }, d.set + " " + d.rev + " p" + pg.n + ".jpg", true);
      sheets = sheets.filter(function (x) { return x.n !== Number(pg.n); });
      sheets.push({ n: Number(pg.n), img: fid, w: Number(pg.w) || 0, h: Number(pg.h) || 0, sheet: clean(pg.sheet, 30), title: clean(pg.title, 120) });
    });
    sheets.sort(function (a, c) { return a.n - c.n; });
    update("Plans", "id", d.id, { sheets: JSON.stringify(sheets) }); return { count: sheets.length };
  },
  planFinish: function (me, b) {
    needStaff(me); var d = findBy("Plans", "id", b.id); if (!d) throw new Error("Upload not found."); var p = needProject(me, d.project_id);
    var file; try { file = DriveApp.getFileById(String(b.fileId)); } catch (e) { throw new Error("The PDF didn't reach Drive. Try again."); }
    var inFolder = false, it = file.getParents(), fid = projectFolder(p).getId(); while (it.hasNext()) if (it.next().getId() === fid) inFolder = true;
    if (!inFolder || file.getMimeType() !== "application/pdf") throw new Error("That file isn't this project's plan upload.");
    try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e) {}
    var meta = {}; (b.sheets || []).forEach(function (x) { meta[Number(x.n)] = x; });
    var sheets = parseJson(d.sheets, []).map(function (x) {
      var m = meta[x.n] || {};
      return Object.assign(x, { sheet: clean(m.sheet != null ? m.sheet : x.sheet, 30), title: clean(m.title != null ? m.title : x.title, 120), status: ["new", "changed", "same"].indexOf(m.status) > -1 ? m.status : "new",
        prev: m.prev && m.prev.id ? { id: clean(m.prev.id, 20), n: Number(m.prev.n) || 0, rev: clean(m.prev.rev, 40) } : null,
        score: Math.round((Number(m.score) || 0) * 10000) / 10000, boxes: (m.boxes || []).slice(0, 40).map(function (bx) { return bx.slice(0, 4).map(function (v) { return Math.round(Number(v) * 1000) / 1000; }); }) });
    });
    var removed = (b.removed || []).slice(0, 200).map(function (x) { return clean(x, 30); });
    // The words on each sheet (with positions), so the next revision can spot changed dimensions and notes.
    var textId = "";
    if (b.text && typeof b.text === "object") { var tf = projectFolder(p).createFile(Utilities.newBlob(JSON.stringify(b.text).slice(0, 20 * 1024 * 1024), "application/json", d.set + " " + d.rev + " text.json")); textId = tf.getId(); }
    update("Plans", "id", d.id, { pdf_file_id: file.getId(), pages: String(sheets.length), sheets: JSON.stringify(sheets), status: "ready", text_file_id: textId });
    var ch = sheets.filter(function (x) { return x.status === "changed"; }).length, nw = sheets.filter(function (x) { return x.status === "new"; }).length;
    var isFirst = rows("Plans").filter(function (r) { return r.project_id === p.id && r.set === d.set && r.status === "ready"; }).length === 1;
    var detail = isFirst ? sheets.length + " sheet" + (sheets.length === 1 ? "" : "s") : (ch ? ch + " sheet" + (ch > 1 ? "s" : "") + " changed" : "No sheet changes found") + (nw ? " · " + nw + " new" : "") + (removed.length ? " · " + removed.length + " removed" : "");
    var text = (d.notes ? " · " + d.notes.slice(0, 160) : "");
    postEvent(p, me, "plan", "uploaded " + d.set + " " + d.rev, detail + text, "plan:" + d.id, "team");
    if (d.visible === "architect" || d.visible === "all") postEvent(p, me, "plan", "uploaded " + d.set + " " + d.rev, detail + text, "plan:" + d.id, d.visible === "all" ? "client" : "architect");
    return {};
  },
  planImage: function (me, b) {
    var d = findBy("Plans", "id", b.id); if (!d) throw new Error("Plan not found."); needProject(me, d.project_id);
    if (!planVisible(d, me)) throw new Error("Plan not found.");
    var sh = parseJson(d.sheets, []).filter(function (x) { return x.n === Number(b.n); })[0]; if (!sh) throw new Error("Sheet not found.");
    return { data: "data:image/jpeg;base64," + Utilities.base64Encode(DriveApp.getFileById(sh.img).getBlob().getBytes()) };
  },
  planText: function (me, b) {
    var d = findBy("Plans", "id", b.id); if (!d) throw new Error("Plan not found."); needProject(me, d.project_id); needStaff(me);
    if (!d.text_file_id) return { text: {} };
    return { text: parseJson(DriveApp.getFileById(d.text_file_id).getBlob().getDataAsString(), {}) };
  },
  deletePlan: function (me, b) {
    needStaff(me); var d = findBy("Plans", "id", b.id); if (!d) return {}; needProject(me, d.project_id);
    [d.pdf_file_id, d.text_file_id].concat(parseJson(d.sheets, []).map(function (x) { return x.img; })).forEach(function (f) { if (f) try { DriveApp.getFileById(f).setTrashed(true); } catch (e) {} });
    removeWhere("Plans", function (r) { return r.id === d.id; }); return {};
  },

  /* Jesús only: which address portal emails go out from, and which "Send mail as" aliases Gmail has. */
  mailStatus: function (me) {
    if (me.role !== "admin") throw new Error("Only Jesús can see this.");
    var aliases = []; try { aliases = GmailApp.getAliases(); } catch (e) {}
    CacheService.getScriptCache().remove("from-alias");
    return { account: Session.getEffectiveUser().getEmail(), aliases: aliases, sendingFrom: fromAddress() || Session.getEffectiveUser().getEmail(), wanted: CONFIG.FROM_EMAIL };
  },
  listTeam: function (me) {
    needStaff(me);
    return { team: rows("People").filter(function (x) { return isTeam(x) || isSetter(x); }).map(function (x) { return { email: x.email, name: x.name, role: x.role, money: canMoney(x), active: isTrue(x.active), since: String(x.created_at || "").slice(0, 10), avatar: x.avatar || "", projects: splitIds(x.project_ids).length, phone: x.phone ? String(x.phone).replace(/\D/g, "").slice(-10) : "", level: x.role === "crew" ? (x.crew_level || "supervisor") : "" }; }) };
  },

  answerQuestion: function (me, b) {
    var p = needProject(me, b.projectId), q = findBy("Messages", "id", b.questionId);
    if (!q || q.project_id !== p.id || q.kind !== "question") throw new Error("Question not found.");
    var text = clean(b.text, 5000); if (!text) throw new Error("Write an answer.");
    addAnswer(p, q, me.name, me.email, me.role, text, "portal", now());
    return {};
  },

  closeQuestion: function (me, b) { needStaff(me); var q = findBy("Messages", "id", b.questionId); if (q) { needProject(me, q.project_id); update("Messages", "id", q.id, { status: "answered" }); } return {}; },

  saveInvoice: function (me, b) {
    needStaff(me); var p = needProject(me, b.projectId), f = b.invoice || {};
    var patch = {
      number: clean(f.number, 40), title: clean(f.title, 200), amount: String(Math.round((Number(f.amount) || 0) * 100) / 100),
      issued: dateOrEmpty(f.issued), due: dateOrEmpty(f.due), status: ["draft", "sent", "paid", "void"].indexOf(f.status) > -1 ? f.status : "sent",
      paid_date: f.status === "paid" ? (dateOrEmpty(f.paid_date) || today()) : "", pay_url: /^https:\/\//.test(f.pay_url || "") ? String(f.pay_url).slice(0, 500) : ""
    };
    if (f.notes != null) patch.notes = clean(f.notes, 1000);       // never blank notes the form didn't send
    // Work billed by contract line (AIA G703 style). When it's given, the invoice amount is its total.
    if (f.lines != null) {
      var valid = {}; rows("ContractLines").forEach(function (l) { if (l.project_id === p.id && l.status !== "rejected") valid[l.id] = 1; });
      var lines = {}, sum = 0;
      Object.keys(f.lines || {}).forEach(function (k) { var a = cents(f.lines[k]); if (!a) return; if (!valid[k]) throw new Error("That contract line isn't on this project."); lines[k] = a; sum += a; });
      patch.lines = Object.keys(lines).length ? JSON.stringify(lines) : "";
      if (patch.lines) patch.amount = String(cents(sum));
    }
    if (f.retainage != null) patch.retainage = String(cents(f.retainage));
    if (num(patch.retainage) > num(patch.amount) && num(patch.amount) > 0) throw new Error("Retainage can't be more than the work billed.");
    var id = f.id, old = id ? findBy("Invoices", "id", id) : null;
    if (id && (!old || old.project_id !== p.id)) throw new Error("Invoice not found.");
    if (f.pdf && f.pdf.data) {
      patch.pdf_file_id = saveFile(p, f.pdf, "Invoice " + (patch.number || "") + ".pdf", false);
      if (old && old.pdf_file_id) try { DriveApp.getFileById(old.pdf_file_id).setTrashed(true); } catch (e) {}
    }
    var pdfId = patch.pdf_file_id || (old && old.pdf_file_id);
    if (pdfId) try { DriveApp.getFileById(pdfId).setSharing(patch.status === "void" || patch.status === "draft" ? DriveApp.Access.PRIVATE : DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e) {}
    var wasVisible = old && ["sent", "paid"].indexOf(old.status) > -1, bch = billChannel(p);
    if (patch.status === "sent" && !wasVisible && !(old && old.cert_status) && certifiers(p).length) patch.cert_status = "pending";   // #653: Tom certifies before Mika pays
    patch.updated_by = me.email; patch.updated_at = now();
    if (id) update("Invoices", "id", id, patch);
    else { id = newId("i"); patch.id = id; patch.project_id = p.id; patch.created_by = me.email; patch.created_at = now(); if (patch.notes == null) patch.notes = ""; insert("Invoices", patch); }
    var dueNow = num(patch.amount != null ? patch.amount : old && old.amount) - num(patch.retainage != null ? patch.retainage : old && old.retainage);
    if (patch.status === "sent" && !wasVisible) postEvent(p, me, "invoice", "sent invoice " + patch.number, (patch.title ? patch.title + " · " : "") + "$" + money(dueNow) + " due" + (patch.due ? " by " + patch.due : ""), "invoice:" + id, bch);
    if (patch.status === "paid" && (!old || old.status !== "paid")) postEvent(p, me, "paid", "marked invoice " + patch.number + " as paid", "$" + money(dueNow) + " received. Thank you!", "invoice:" + id, bch);
    var certNow = patch.cert_status === "pending" || (old && old.cert_status === "pending" && patch.status === "sent");
    if (b.notify && patch.status === "sent" && certNow) safeMail(function () { mailCertRequest(p, id); }, "Saved, but the email to the architect couldn't be sent.");
    else if (b.notify && patch.status === "sent" && bch === "client") safeMail(function () {
      emailBillers(p, "Invoice " + patch.number + " · " + p.name,
        "<p>A new invoice is ready in your portal: <b>" + esc(patch.title || patch.number) + "</b>, $" + money(num(patch.amount) - num(patch.retainage != null ? patch.retainage : old && old.retainage)) + (patch.due ? ", due " + esc(patch.due) : "") + ".</p>" + button("See the invoice", deep(p.id, "invoices")));
    }, "Saved, but the email to the client couldn't be sent.");
    return { id: id };
  },

  /* Contract: schedule-of-values lines and change orders. */
  saveContractLine: function (me, b) {
    needStaff(me); var p = needProject(me, b.projectId), f = b.line || {}, kind = f.kind === "change" ? "change" : "base";
    var patch = { kind: kind, number: clean(f.number, 20), title: clean(f.title, 200), amount: String(cents(f.amount)), date: dateOrEmpty(f.date),
      status: kind === "base" ? "approved" : (["draft", "proposed", "approved", "rejected"].indexOf(f.status) > -1 ? f.status : "proposed") };   // draft = only Blue Sierra sees it (Paquete 3)
    if (f.notes != null) patch.notes = clean(f.notes, 1000);
    if (!patch.title) throw new Error("Give the line a name.");
    if (kind === "base" && num(patch.amount) <= 0) throw new Error("A contract line needs an amount above zero.");
    if (f.id) {
      var it = findBy("ContractLines", "id", f.id); if (!it || it.project_id !== p.id) throw new Error("Line not found.");
      if (patch.status === "rejected" && billedOn(p.id, it.id)) throw new Error("Invoices already bill this change order, so it can't be rejected.");
      update("ContractLines", "id", f.id, patch);
      if (kind === "change" && patch.status !== it.status && patch.status !== "rejected" && patch.status !== "draft") coEvent(p, me, patch, f.id, patch.status === "approved" ? "approved" : "proposed");
    } else {
      patch.id = newId("c"); patch.project_id = p.id; patch.sort = String(Date.now()); if (patch.notes == null) patch.notes = ""; insert("ContractLines", patch);
      if (kind === "change" && patch.status !== "rejected" && patch.status !== "draft") coEvent(p, me, patch, patch.id, patch.status === "approved" ? "added an approved" : "proposed a");
    }
    var lid = f.id || patch.id;
    if (b.askSign && kind === "change" && patch.status === "proposed" && billChannel(p) === "client") safeMail(function () {
      emailBillers(p, "Change order to sign · " + p.name, "<p>There is a change order for your review:</p><p><b>" + esc(patch.title) + "</b>" + (patch.number ? " (" + esc(patch.number) + ")" : "") + "<br>" +
        (num(patch.amount) < 0 ? "−$" + money(-num(patch.amount)) : "+$" + money(patch.amount)) + " to your contract</p><p>You can review it and sign it in the portal in a minute.</p>" + button("Review & sign", deep(p.id, "overview") + "&co=" + encodeURIComponent(lid)));
    }, "Saved, but the email to the client couldn't be sent.");
    return {};
  },
  /* The client approves and signs a proposed change order in the portal (typed full name + "I agree"), or declines it with a reason.
     Same pattern as maintenance estimates and Plasco proposals. Approving adds it to the contract total; the office and the client get an email. */
  signChangeOrder: function (me, b) {
    var p = needProject(me, b.projectId);
    if (me.role !== "client" || !canBill(me, p)) throw new Error("Only the client signs change orders.");
    var it = findBy("ContractLines", "id", b.lineId); if (!it || it.project_id !== p.id || it.kind !== "change") throw new Error("Change order not found.");
    if (it.status !== "proposed") throw new Error(it.status === "approved" ? "This change order is already approved." : "This change order is no longer open.");
    if (b.hash && b.hash !== coHash(it)) throw new Error("This change order was just updated. Look it over again before signing.");
    var label = "change order" + (it.number ? " " + it.number : ""), amt = (num(it.amount) < 0 ? "−$" + money(-num(it.amount)) : "+$" + money(it.amount));
    if (b.decision === "decline") {
      var why = clean(b.reason, 500); if (!why) throw new Error("Tell us briefly why, so we can fix it.");
      update("ContractLines", "id", it.id, { status: "rejected", declined_reason: why, signed_by: me.email, signed_at: now() });
      postEvent(p, me, "change", "declined " + label, it.title + " · " + amt, "co:" + it.id, billChannel(p));
      notifyJesus(me.email, "Change order declined · " + p.name, "<p><b>" + esc(me.name) + "</b> declined <b>" + esc(it.title) + "</b> (" + amt + ").</p><p>Reason: " + esc(why) + "</p>" + button("Open the project", "#p=" + p.id + "&t=money"));
      return { status: "rejected" };
    }
    var name = clean(b.name, 120); if (name.length < 3 || !b.agree) throw new Error("Type your full name and check the box to sign.");
    var at = now(), h = coHash(it);
    update("ContractLines", "id", it.id, { status: "approved", signed_name: name, signed_at: at, signed_by: me.email, signed_hash: h, declined_reason: "" });
    var pdfOk = false; try { coSignedPdf(p, it, name, me.email, at, h); pdfOk = true; } catch (e) {}   // a PDF problem never undoes the signature
    postEvent(p, me, "change", "signed and approved " + label, it.title + " · " + amt, "co:" + it.id, billChannel(p));
    var copy = "<p><b>" + esc(it.title) + "</b>" + (it.number ? " (" + esc(it.number) + ")" : "") + "<br>Amount: " + amt + "<br>Project: " + esc(p.name) + "</p>" +
      "<p>Signed by <b>" + esc(name) + "</b> (" + esc(me.email) + ") on " + esc(at) + ". Fingerprint " + h + ".</p>";
    notifyJesus(me.email, "Change order signed · " + p.name, copy + button("Open the project", "#p=" + p.id + "&t=money"));
    sendMail(me.email, "Your signed change order · " + p.name, "<p>Thank you, " + esc(first(me.name || name)) + ". Here is your copy.</p>" + copy + "<p>It is now part of your contract with Blue Sierra." + (pdfOk ? " A signed PDF copy is saved in your portal, under Contract & billing → Documents." : "") + "</p>" + button("See your contract", "#p=" + p.id + "&t=money"));
    return { status: "approved", signed_at: at };
  },
  deleteContractLine: function (me, b) {
    needStaff(me); var it = findBy("ContractLines", "id", b.lineId); if (!it) return {};
    needProject(me, it.project_id);
    if (billedOn(it.project_id, it.id)) throw new Error("Invoices already bill this line. Edit those invoices first.");
    removeWhere("ContractLines", function (r) { return r.id === it.id; }); return {};
  },
  /* Checklist items carry #tags (who sees them) and can be assigned to one person (it lands in their to-dos and alerts). */
  saveChecklistItem: function (me, b) {
    needStaff(me); var p = needProject(me, b.projectId), f = b.item || {};
    var tg = readTags(clean(f.item, 300)), aud = cleanAud(cleanAud(f.aud).concat(tg.aud));
    var keys = (Array.isArray(f.assignees) ? f.assignees : f.assignee ? [f.assignee] : []).map(String).filter(function (k, i, l) { return k && l.indexOf(k) === i; }).slice(0, 12);
    var mem = membersOf(p), who = keys.map(function (k) { var x = mem.filter(function (m) { return pkey(m.email) === k; })[0]; if (!x) throw new Error("Someone you picked isn't on this project."); return x; });
    var assignee = who.map(function (x) { return x.email; }).join(",");
    if (who.length && !aud.length) aud = who.map(myAud).filter(function (a, i, l) { return l.indexOf(a) === i; });
    var patch = { phase: CONFIG.PHASES.indexOf(f.phase) > -1 ? f.phase : CONFIG.PHASES[0], item: tg.text, owner: aud.indexOf("client") > -1 || (!aud.length && f.owner === "client") ? "client" : "blue sierra",
      due: dateOrEmpty(f.due), aud: aud.join(","), assignee: assignee, edited_by: me.email, edited_at: now() };
    if (!patch.item) throw new Error("Write the checklist item.");
    var old = f.id ? findBy("Checklist", "id", f.id) : null, id = f.id, before = old ? splitIds(old.assignee) : [];   // read before saving: the row object changes in place
    if (f.id) { if (!old || old.project_id !== p.id) throw new Error("Item not found."); update("Checklist", "id", f.id, patch); }
    else {
      id = newId("c"); patch.id = id; patch.project_id = p.id; patch.done = ""; patch.sort = String(Date.now()); patch.created_by = me.email; patch.reactions = ""; patch.pinned = ""; insert("Checklist", patch);
      if (patch.owner === "client" && !assignee) postEvent(p, me, "todo", "added a to-do for the client", patch.item + (patch.due ? " · due " + patch.due : ""), "check:" + id, "client");
    }
    var fresh = who.filter(function (x) { return before.indexOf(x.email) < 0 && x.email !== me.email; });
    if (fresh.length) {
      postEvent(p, me, "todo", "assigned a to-do to " + fresh.map(function (x) { return x.name; }).join(", "), patch.item + (patch.due ? " · due " + patch.due : ""), "check:" + id, chanFor(aud));
      fresh.forEach(function (x) {
        // Clients and architects: the email comes from Blue Sierra (not a person, Jesús 9-dic) and at most one every 30 min per project, so loading several to-dos sends one note.
        if (isOutside(x)) { try { var ck = CacheService.getScriptCache(), kk = "asg:" + x.email + ":" + p.id; if (ck.get(kk)) return; ck.put(kk, "1", 1800);
          if (MailApp.getRemainingDailyQuota() >= CONFIG.MAIL_RESERVE) sendMail(x.email, "New to-do for you · " + p.name, "<p>Hi " + esc(first(x.name)) + ",</p><p>Blue Sierra added " + (who.length > 1 ? "a to-do" : "a to-do for you") + " on <b>" + esc(p.name) + "</b>:</p><blockquote style='border-left:3px solid #ddd;margin:0;padding-left:12px;color:#333'>" + esc(patch.item) + (patch.due ? "<br><small>Due " + esc(patch.due) + "</small>" : "") + "</blockquote><p>Everything we need from you is at the top of the project page. Check it off or comment there.</p>" + button("Open the portal", deep(p.id, "overview")), ""); } catch (e) {} return; }
        try { if (MailApp.getRemainingDailyQuota() >= CONFIG.MAIL_RESERVE) sendMail(x.email, me.name + " gave you a to-do · " + p.name, "<p>Hi " + esc(first(x.name)) + ",</p><p><b>" + esc(me.name) + "</b> assigned you a to-do on <b>" + esc(p.name) + "</b>" + (who.length > 1 ? " (with " + esc(who.filter(function (y) { return y.email !== x.email; }).map(function (y) { return first(y.name); }).join(", ")) + ")" : "") + ":</p><blockquote style='border-left:3px solid #ddd;margin:0;padding-left:12px;color:#333'>" + esc(patch.item) + (patch.due ? "<br><small>Due " + esc(patch.due) + "</small>" : "") + "</blockquote>" + button("Open my to-dos", deep(p.id, "checklist")), ""); } catch (e) {}
      });
    }
    return { id: id };
  },
  /* Schedule: Gantt tasks (start + end) and dated events (inspections, payments, decisions, meetings, milestones, deadlines). */
  saveScheduleItem: function (me, b) {
    needStaff(me); var p = needProject(me, b.projectId), f = b.item || {};
    var patch = {
      kind: KINDS.indexOf(f.kind) > -1 ? f.kind : "task", title: clean(f.title, 200), start: dateOrEmpty(f.start),
      end: dateOrEmpty(f.end), phase: CONFIG.PHASES.indexOf(f.phase) > -1 ? f.phase : "", owner: f.owner === "client" ? "client" : "blue sierra",
      status: ["planned", "in progress", "done"].indexOf(f.status) > -1 ? f.status : "planned"
    };
    if (f.notes != null) patch.notes = clean(f.notes, 1000);
    if (!patch.title) throw new Error("Give it a name.");
    if (!patch.start) throw new Error("Pick a date.");
    if (patch.kind !== "task") patch.end = "";
    if (patch.end && patch.end < patch.start) throw new Error("The end date is before the start date.");
    patch.edited_by = me.email; patch.edited_at = now(); patch.req_by = ""; patch.req_at = ""; patch.req_note = "";     // a team edit answers any pending request
    if (f.id) { var it = findBy("Schedule", "id", f.id); if (!it || it.project_id !== p.id) throw new Error("Item not found."); update("Schedule", "id", f.id, patch); }
    else {
      patch.id = newId("s"); patch.project_id = p.id; patch.sort = String(Date.now()); if (patch.notes == null) patch.notes = ""; insert("Schedule", patch);
      if (patch.kind !== "task") postEvent(p, me, "date", "added a date to the schedule", patch.title + " · " + patch.start, "sched:" + patch.id);
    }
    return {};
  },
  deleteScheduleItem: function (me, b) { needStaff(me); var it = findBy("Schedule", "id", b.itemId); if (it) { needProject(me, it.project_id); removeWhere("Schedule", function (r) { return r.id === it.id; }); } return {}; },
  /* One click: the six standard phases spread evenly between the project's start and target dates. */
  addStandardPhases: function (me, b) {
    needStaff(me); var p = needProject(me, b.projectId);
    if (!p.start_date || !p.target_date || p.target_date <= p.start_date) throw new Error("Set the project's start and target dates first (Edit project).");
    if (rows("Schedule").some(function (r) { return r.project_id === p.id && r.kind === "task" && CONFIG.PHASES.indexOf(r.title) > -1; })) throw new Error("The standard phases are already on the schedule.");
    var s0 = new Date(p.start_date + "T12:00:00Z").getTime(), total = new Date(p.target_date + "T12:00:00Z").getTime() - s0;
    var weights = [2, 2, 1, 6, 1, 0.3], sum = weights.reduce(function (a, w) { return a + w; }, 0), acc = 0;
    var d = function (ms) { return Utilities.formatDate(new Date(ms), "UTC", "yyyy-MM-dd"); };
    CONFIG.PHASES.forEach(function (ph, i) {
      var a = s0 + total * acc / sum; acc += weights[i]; var z = s0 + total * acc / sum - (i < CONFIG.PHASES.length - 1 ? 864e5 : 0);
      insert("Schedule", { id: newId("s"), project_id: p.id, kind: "task", title: ph, start: d(a), end: d(Math.max(a, z)), phase: ph, owner: "blue sierra", status: "planned", notes: "", sort: String(Date.now() + i) });
    });
    return {};
  },
  deleteChecklistItem: function (me, b) { needStaff(me); var it = findBy("Checklist", "id", b.itemId); if (it) { needProject(me, it.project_id); removeWhere("Checklist", function (r) { return r.id === it.id; }); if (ckRows().some(function (n) { return n.item_id === it.id; })) removeWhere("CheckNotes", function (n) { return n.item_id === it.id; }); } return {}; },
  toggleChecklist: function (me, b) {
    var it = findBy("Checklist", "id", b.itemId); if (!it) throw new Error("Item not found.");
    var p = needProject(me, it.project_id);
    if (!canCheck(me, it)) throw new Error(it.assignee ? "Only the people it's assigned to (or Blue Sierra) check that one." : it.owner === "client" ? "Only the client checks off that one." : "Blue Sierra checks off that one.");
    var done = !isTrue(it.done);
    update("Checklist", "id", it.id, { done: done ? "yes" : "", done_by: done ? me.name : "", done_email: done ? me.email : "", done_at: done ? now() : "" });
    if (done && !isStaff(me)) notifyJesus(me.email, me.name + " checked off: " + it.item, "<p>" + esc(p.name) + "</p>" + button("Open the portal", deep(p.id, "checklist")));
    if (done && audList(it.aud).indexOf("private") < 0) postEvent(p, me, "done", "checked off a to-do", it.item, "check:" + it.id, chanFor(audList(it.aud)));
    return {};
  },
  /* A like (or any of the reactions) on a checklist item. */
  reactCheck: function (me, b) {
    var it = findBy("Checklist", "id", b.itemId); if (!it) throw new Error("Item not found.");
    needProject(me, it.project_id); if (!audOk(me, it.aud) && !isAssigned(it, me.email)) throw new Error("Item not found.");
    if (REACTIONS.indexOf(b.emoji) < 0) throw new Error("Pick one of the reactions.");
    var r = parseJson(it.reactions, {}), list = r[b.emoji] || [], i = list.indexOf(me.email);
    if (i > -1) list.splice(i, 1); else list.push(me.email);
    if (list.length) r[b.emoji] = list; else delete r[b.emoji];
    update("Checklist", "id", it.id, { reactions: Object.keys(r).length ? JSON.stringify(r) : "" }); return {};
  },
  /* Anyone on the project who can't edit the schedule (client, architect, crew) can ask for a change. */
  requestScheduleChange: function (me, b) {
    var it = findBy("Schedule", "id", b.itemId); if (!it) throw new Error("Item not found.");
    var p = needProject(me, it.project_id), note = clean(b.note, 500);
    if (!note) throw new Error("Say what should change.");
    update("Schedule", "id", it.id, { req_by: me.email, req_at: now(), req_note: note });
    var ch = isStaff(me) ? "team" : channelsFor(me)[me.role === "architect" ? 1 : 0];
    postEvent(p, me, "date", "asked to change “" + it.title + "”", note, "sched:" + it.id, ch);
    if (!isStaff(me)) notifyJesus(me.email, me.name + " asked for a schedule change · " + p.name, "<p><b>" + esc(it.title) + "</b></p><p>" + nl2br(esc(note)) + "</p>" + button("Open the schedule", deep(p.id, "schedule")));
    return {};
  },
  /* Admin: start a project over. Everything in it (chat, updates, photos list, invoices, contract, checklist, schedule, plans,
     and the people added to it) moves to the Wipes tab, so it can be brought back exactly as it was. Drive files are never deleted. */
  wipeProject: function (me, b) {
    if (me.role !== "admin") throw new Error("Only Jesús can start a project over.");
    var p = needProject(me, b.projectId);
    if (String(b.confirm || "").trim().toLowerCase() !== String(p.name).trim().toLowerCase()) throw new Error("Type the project name exactly to start it over.");
    var wid = newId("w"), at = now(), out = [];
    var push = function (tbl, obj) { var js = JSON.stringify(obj); for (var i = 0, part = 0; i < js.length; i += 45000, part++) out.push([wid, p.id, at, me.email, tbl, String(part), js.slice(i, i + 45000)]); };
    WIPE_TABLES.forEach(function (t) { rows(t).filter(function (r) { return r.project_id === p.id; }).forEach(function (r) { push(t, r); }); });
    push("Projects", findBy("Projects", "id", p.id));
    var outsiders = rows("People").filter(function (x) { return !isStaff(x) && splitIds(x.project_ids).indexOf(p.id) > -1; });
    outsiders.forEach(function (x) { push("People", x); });
    if (out.length) { var sh = tableSheet("Wipes"); sh.getRange(sh.getLastRow() + 1, 1, out.length, colKeys("Wipes").length).setNumberFormat("@").setValues(out.map(function (r) { var o = {}; TABLES.Wipes.forEach(function (k, i) { o[k] = r[i]; }); return cellsFor("Wipes", o); })); }
    WIPE_TABLES.forEach(function (t) { removeAll(t, function (r) { return r.project_id === p.id; }); });
    outsiders.forEach(function (x) { var ids = splitIds(x.project_ids).filter(function (i) { return i !== p.id; }); if (!ids.length && x.role !== "crew") purgePerson(x); else update("People", "email", x.email, { project_ids: ids.join(",") }); });
    update("Projects", "id", p.id, { progress: "0", phase: CONFIG.PHASES[0], cover_file_id: "" });
    return { wipe: wid };
  },
  restoreWipe: function (me, b) {
    if (me.role !== "admin") throw new Error("Only Jesús can restore a project.");
    var p = needProject(me, b.projectId), w = lastWipe(p.id); if (!w) throw new Error("There's nothing to restore.");
    var parts = rows("Wipes").filter(function (r) { return r.wipe_id === w.id; });
    // Rebuild each saved row from its parts (they were written in order).
    var objs = [], cur = null;
    parts.forEach(function (r) { if (r.part === "0") { if (cur) objs.push(cur); cur = { tbl: r.tbl, js: "" }; } cur.js += String(r.data).replace(/^'/, ""); }); if (cur) objs.push(cur);
    var add = {};
    objs.forEach(function (o) { var row = JSON.parse(o.js);
      if (o.tbl === "Projects") { var pr = {}; ["progress", "phase", "cover_file_id", "summary"].forEach(function (k) { pr[k] = row[k] || ""; }); update("Projects", "id", p.id, pr); return; }
      if (o.tbl === "People") {
        var ex = findPerson(row.email);
        if (ex) { var ids = splitIds(ex.project_ids); if (ids.indexOf(p.id) < 0) ids.push(p.id); update("People", "email", ex.email, { project_ids: ids.join(","), active: "yes" }); }
        else { row.project_ids = p.id; row.active = "yes"; (add.People = add.People || []).push(row); }
        return;
      }
      (add[o.tbl] = add[o.tbl] || []).push(row);
    });
    Object.keys(add).forEach(function (t) {
      var have = {}; rows(t).forEach(function (r) { if (r.id) have[r.id] = 1; });
      var list = add[t].filter(function (r) { return !r.id || !have[r.id]; }); if (!list.length) return;
      var sh = tableSheet(t);
      sh.getRange(sh.getLastRow() + 1, 1, list.length, colKeys(t).length).setNumberFormat("@").setValues(list.map(function (r) { return cellsFor(t, r); }));
      delete _ROWS[t];
    });
    removeAll("Wipes", function (r) { return r.wipe_id === w.id; });
    return {};
  }
};
/* ============================ QuickBooks Online ============================
   Jesús creates an app at developer.intuit.com, pastes its Client ID and Secret into the portal (stored in Script Properties,
   never shown again), and clicks Connect. The portal can then list a customer's QuickBooks invoices and bring them in,
   PDF included, so the client sees the real QuickBooks invoice. */
var QB = { AUTH: "https://appcenter.intuit.com/connect/oauth2", TOKEN: "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer",
  API: { production: "https://quickbooks.api.intuit.com", sandbox: "https://sandbox-quickbooks.api.intuit.com" }, SCOPE: "com.intuit.quickbooks.accounting", MINOR: "75" };
function qbProps() { return PropertiesService.getScriptProperties(); }
/* Intuit's discovery document lists the current OAuth endpoints; read it once a day instead of hardcoding them. */
function qbDiscovery() {
  var env = qbCfg().env, c = CacheService.getScriptCache(), k = "qbdisc:" + env, hit = c.get(k);
  if (hit) return JSON.parse(hit);
  var d = { authorization_endpoint: QB.AUTH, token_endpoint: QB.TOKEN, revocation_endpoint: "https://developer.api.intuit.com/v2/oauth2/tokens/revoke" };
  try {
    var r = UrlFetchApp.fetch("https://developer.api.intuit.com/.well-known/" + (env === "sandbox" ? "openid_sandbox_configuration" : "openid_configuration"), { muteHttpExceptions: true, headers: { Accept: "application/json" } });
    if (r.getResponseCode() === 200) { var j = JSON.parse(r.getContentText()); ["authorization_endpoint", "token_endpoint", "revocation_endpoint"].forEach(function (f) { if (/^https:\/\//.test(j[f] || "")) d[f] = j[f]; }); c.put(k, JSON.stringify(d), 86400); }
  } catch (e) {}
  return d;
}
/* QuickBooks said the connection is no longer valid (refresh token expired or revoked): forget it, and the portal asks Jesús to connect again. */
function qbDropConnection(why) {
  var pr = qbProps(); ["QB_REFRESH", "QB_REALM", "QB_COMPANY"].forEach(function (k) { pr.deleteProperty(k); });
  pr.setProperty("QB_RECONNECT", why || "QuickBooks ended the connection. Connect it again.");
  CacheService.getScriptCache().remove("qb:access");
}
function qbCfg() { var pr = qbProps(); return { id: pr.getProperty("QB_CLIENT_ID") || "", secret: pr.getProperty("QB_CLIENT_SECRET") || "", redirect: CONFIG.PORTAL_URL,
  env: pr.getProperty("QB_ENV") || "production", realm: pr.getProperty("QB_REALM") || "", refresh: pr.getProperty("QB_REFRESH") || "", company: pr.getProperty("QB_COMPANY") || "" }; }
function qbFinishConnect(code, state, realm) {
  var c = CacheService.getScriptCache(); if (!state || c.get("qbstate:" + state) !== "1") throw new Error("This link expired. Click Connect QuickBooks again.");
  c.remove("qbstate:" + state);
  var cfg = qbCfg(), res = qbTokenCall({ grant_type: "authorization_code", code: code, redirect_uri: cfg.redirect });
  qbProps().setProperties({ QB_REALM: String(realm), QB_REFRESH: res.refresh_token }); qbProps().deleteProperty("QB_RECONNECT");
  c.put("qb:access", res.access_token, Math.max(60, (res.expires_in || 3600) - 120));
  // Read the company name, and refuse a test company connected on the real setting (or the reverse) right away.
  c.remove("qbok:" + realm);
  try { qbCheck(); } catch (e) { if (/TEST company|You're connected to/.test(String(e.message))) { qbDropConnection(e.message); throw e; } }
}
function qbTokenCall(form) {
  var cfg = qbCfg(); if (!cfg.id || !cfg.secret) throw new Error("Add the QuickBooks app keys first.");
  var r = UrlFetchApp.fetch(qbDiscovery().token_endpoint, { method: "post", muteHttpExceptions: true, payload: form, headers: { Accept: "application/json", Authorization: "Basic " + Utilities.base64Encode(cfg.id + ":" + cfg.secret) } });
  var j = {}; try { j = JSON.parse(r.getContentText()); } catch (e) {}
  if (r.getResponseCode() !== 200 || !j.access_token) {
    var tid = qbTid(r); console.error("QuickBooks token error " + r.getResponseCode() + " " + (j.error || "") + " intuit_tid=" + tid);
    if (form.grant_type === "refresh_token" && (j.error === "invalid_grant" || r.getResponseCode() === 400 || r.getResponseCode() === 401)) {
      qbDropConnection("QuickBooks ended the connection (it expires after 100 days without use, or was disconnected in QuickBooks). Connect it again.");
      throw new Error("QuickBooks needs to be connected again. Jesús can do it from Home → Team.");
    }
    throw new Error("QuickBooks said: " + (j.error_description || j.error || r.getResponseCode()) + (tid ? " (ref " + tid + ")" : ""));
  }
  return j;
}
function qbAccess() {
  var c = CacheService.getScriptCache(), t = c.get("qb:access"); if (t) return t;
  var cfg = qbCfg(); if (!cfg.refresh) throw new Error("QuickBooks isn't connected yet.");
  var j = qbTokenCall({ grant_type: "refresh_token", refresh_token: cfg.refresh });
  if (j.refresh_token && j.refresh_token !== cfg.refresh) qbProps().setProperty("QB_REFRESH", j.refresh_token);       // Intuit rotates it
  c.put("qb:access", j.access_token, Math.max(60, (j.expires_in || 3600) - 120)); return j.access_token;
}
function qbFetch(path, accept) {
  var cfg = qbCfg(), url = QB.API[cfg.env] + "/v3/company/" + cfg.realm + path + (path.indexOf("?") > -1 ? "&" : "?") + "minorversion=" + QB.MINOR;
  var r = UrlFetchApp.fetch(url, { muteHttpExceptions: true, headers: { Authorization: "Bearer " + qbAccess(), Accept: accept || "application/json" } });
  if (r.getResponseCode() === 401) { CacheService.getScriptCache().remove("qb:access"); r = UrlFetchApp.fetch(url, { muteHttpExceptions: true, headers: { Authorization: "Bearer " + qbAccess(), Accept: accept || "application/json" } }); }
  if (r.getResponseCode() !== 200) {
    var tid = qbTid(r), body = String(r.getContentText()).slice(0, 300);
    console.error("QuickBooks API error " + r.getResponseCode() + " " + path.split("?")[0] + " intuit_tid=" + tid + " " + body);   // Apps Script logs, for Intuit support
    throw new Error("QuickBooks error " + r.getResponseCode() + (tid ? " (ref " + tid + ")" : "") + ": " + body.slice(0, 160));
  }
  return r;
}
function qbTid(r) { try { var h = r.getAllHeaders() || {}; return h.intuit_tid || h["Intuit_tid"] || h["intuit-tid"] || ""; } catch (e) { return ""; } }
function qbGet(path) { if (QB_MEMO[path]) return QB_MEMO[path]; return JSON.parse(qbFetch(path).getContentText()); }
/* Speed: QuickBooks answers each request in ~0.5–1.5 s. Asking one after another made Finances take 20–30 s.
   qbPrefetch sends a whole list at once (in parallel) and keeps the answers for this request; anything that
   failed is simply asked again the normal way (with its usual error message). */
var QB_MEMO = {};
function qbUrl(path) { var cfg = qbCfg(); return QB.API[cfg.env] + "/v3/company/" + cfg.realm + path + (path.indexOf("?") > -1 ? "&" : "?") + "minorversion=" + QB.MINOR; }
function qbQ(sql) { return "/query?query=" + encodeURIComponent(sql); }
function qbPrefetch(paths) {
  paths = paths.filter(function (p, i, a) { return p && a.indexOf(p) === i && !QB_MEMO[p]; }); if (!paths.length) return;
  var send = function (list) { var tok = qbAccess(); return UrlFetchApp.fetchAll(list.map(function (p) { return { url: qbUrl(p), muteHttpExceptions: true, headers: { Authorization: "Bearer " + tok, Accept: "application/json" } }; })); };
  try {
    var res = send(paths), again = [];
    res.forEach(function (r, i) { if (r.getResponseCode() === 401) again.push(i); });
    if (again.length) { CacheService.getScriptCache().remove("qb:access"); var r2 = send(again.map(function (i) { return paths[i]; })); again.forEach(function (i, k) { res[i] = r2[k]; }); }
    res.forEach(function (r, i) { if (r.getResponseCode() === 200) try { QB_MEMO[paths[i]] = JSON.parse(r.getContentText()); } catch (e) {} });
  } catch (e) {}
}
/* Big answers (Finances) are cached in pieces: one cache entry holds at most ~100 KB. */
function cachePutBig(key, obj, secs) {
  var s = JSON.stringify(obj), parts = {}, n = Math.ceil(s.length / 90000); if (n > 20) return;
  for (var i = 0; i < n; i++) parts[key + "#" + i] = s.slice(i * 90000, (i + 1) * 90000);
  parts[key + "#n"] = String(n); try { CacheService.getScriptCache().putAll(parts, secs); } catch (e) {}
}
function cacheGetBig(key) {
  var c = CacheService.getScriptCache(), n = Number(c.get(key + "#n") || 0); if (!n) return null;
  var keys = []; for (var i = 0; i < n; i++) keys.push(key + "#" + i);
  var got = c.getAll(keys), s = ""; for (var j = 0; j < n; j++) { if (got[keys[j]] == null) return null; s += got[keys[j]]; }
  try { return JSON.parse(s); } catch (e) { return null; }
}
function qbQuery(sql) { return qbGet("/query?query=" + encodeURIComponent(sql)).QueryResponse || {}; }
/* Every row, 1000 at a time (QuickBooks never returns more than 1000 per ask). sql has no maxresults. */
function qbQueryAll(sql, entity) {
  var out = [];
  for (var start = 1; start < 20001; start += 1000) {
    var page = qbQuery(sql + " startposition " + start + " maxresults 1000")[entity] || [];
    out = out.concat(page); if (page.length < 1000) break;
  }
  return out;
}
function qbInvoiceOut(i, imported) {
  return { id: String(i.Id), number: i.DocNumber || "", date: i.TxnDate || "", due: i.DueDate || "", total: num(i.TotalAmt), balance: num(i.Balance), customer: (i.CustomerRef || {}).name || "", imported: imported[String(i.Id)] || "" };
}
ACTIONS.qbStatus = function (me) {
  needStaff(me); var cfg = qbCfg();
  return { hasKeys: !!(cfg.id && cfg.secret), connected: !!cfg.refresh, company: cfg.company, env: cfg.env, redirect: cfg.redirect, admin: me.role === "admin", reconnect: cfg.refresh ? "" : (qbProps().getProperty("QB_RECONNECT") || "") };
};
ACTIONS.qbSaveKeys = function (me, b) {
  if (me.role !== "admin") throw new Error("Only Jesús can connect QuickBooks.");
  var id = String(b.clientId || "").trim(), secret = String(b.clientSecret || "").trim();
  // Intuit's "Copy all" puts both keys in one paste; pull them apart wherever it was pasted.
  var both = id + "\n" + secret, mi = both.match(/client\s*id\W*([A-Za-z0-9]+?)(?=client\s*secret|[^A-Za-z0-9]|$)/i), ms = both.match(/client\s*secret\W*([A-Za-z0-9]+?)(?=client\s*id|[^A-Za-z0-9]|$)/i);
  if (mi) id = mi[1]; if (ms) secret = ms[1];
  if (id && !/^[A-Za-z0-9]{1,100}$/.test(id)) throw new Error("That doesn't look like a Client ID. On Intuit, open Keys and credentials → Production and copy it again.");
  if (secret && !/^[A-Za-z0-9]{1,100}$/.test(secret)) throw new Error("That doesn't look like a Client Secret. On Intuit, open Keys and credentials → Production and copy it again.");
  var set = { QB_ENV: b.env === "sandbox" ? "sandbox" : "production" };
  if (id) set.QB_CLIENT_ID = id; if (secret) set.QB_CLIENT_SECRET = secret;
  var old = qbCfg(), changed = (id && id !== old.id) || set.QB_ENV !== old.env;
  qbProps().setProperties(set);
  if (changed && old.refresh) { ["QB_REFRESH", "QB_REALM", "QB_COMPANY", "QB_RECONNECT"].forEach(function (k) { qbProps().deleteProperty(k); }); CacheService.getScriptCache().remove("qb:access"); }
  if (changed) qbProps().deleteProperty("QB_RECONNECT");   // new keys: the old "connect again" note no longer applies
  return ACTIONS.qbStatus(me);
};
ACTIONS.qbConnectUrl = function (me) {
  if (me.role !== "admin") throw new Error("Only Jesús can connect QuickBooks.");
  var cfg = qbCfg(); if (!cfg.id || !cfg.secret) throw new Error("Add the QuickBooks app keys first.");
  var state = newId("q") + newId("s"); CacheService.getScriptCache().put("qbstate:" + state, "1", 900);
  return { url: qbDiscovery().authorization_endpoint + "?client_id=" + encodeURIComponent(cfg.id) + "&response_type=code&scope=" + encodeURIComponent(QB.SCOPE) + "&redirect_uri=" + encodeURIComponent(cfg.redirect) + "&state=" + state };
};
/* Intuit sent Jesús back to the portal with ?code=&state=&realmId=; the portal hands them here to finish connecting. */
ACTIONS.qbFinish = function (me, b) {
  if (me.role !== "admin") throw new Error("Only Jesús can connect QuickBooks.");
  if (!/^[\w.~-]{1,500}$/.test(String(b.code || "")) || !/^\d{1,20}$/.test(String(b.realmId || ""))) throw new Error("That QuickBooks link looks wrong. Click Connect QuickBooks again.");
  qbFinishConnect(String(b.code), String(b.state || ""), String(b.realmId));
  return ACTIONS.qbStatus(me);
};
ACTIONS.qbDisconnect = function (me) {
  if (me.role !== "admin") throw new Error("Only Jesús can disconnect QuickBooks.");
  var cfg = qbCfg(), pr = qbProps();
  if (cfg.refresh) try { UrlFetchApp.fetch(qbDiscovery().revocation_endpoint, { method: "post", muteHttpExceptions: true, contentType: "application/json", payload: JSON.stringify({ token: cfg.refresh }), headers: { Accept: "application/json", Authorization: "Basic " + Utilities.base64Encode(cfg.id + ":" + cfg.secret) } }); } catch (e) {}
  ["QB_REFRESH", "QB_REALM", "QB_COMPANY", "QB_RECONNECT"].forEach(function (k) { pr.deleteProperty(k); }); CacheService.getScriptCache().remove("qb:access"); return {};
};
ACTIONS.qbCustomers = function (me) {
  needStaff(me);
  return { customers: qbCustomerList() };
};
function qbCustomerList() {
  return (qbQuery("select * from Customer where Active = true maxresults 1000").Customer || []).map(function (c) {
    return { id: String(c.Id), name: c.FullyQualifiedName || c.DisplayName, short: c.DisplayName, parent: c.ParentRef ? String(c.ParentRef.value) : "" };
  }).sort(function (a, b) { return a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1; });
}
/* Totals per top-level P&L group (Income, COGS, Expenses, ...) for every column of a report. */
function qbReportGroups(rep) {
  var cols = (((rep || {}).Columns || {}).Column || []).slice(1), out = { cols: cols.map(function (c) { return c.ColTitle || ""; }),
    keys: cols.map(function (c) { var m = (c.MetaData || []).filter(function (x) { return x.Name === "ColKey"; })[0]; return m ? String(m.Value) : ""; }), g: {} };
  (((rep || {}).Rows || {}).Row || []).forEach(function (r) { if (r.group && r.Summary && r.Summary.ColData) out.g[r.group] = r.Summary.ColData.slice(1).map(function (c) { return num(c.value); }); });
  var at = function (g, i) { return (out.g[g] || [])[i] || 0; };
  out.inc = function (i) { return at("Income", i) + at("OtherIncome", i); };
  out.cost = function (i) { return at("COGS", i) + at("Expenses", i) + at("OtherExpenses", i); };
  return out;
}
/* Every account line with an amount in the last column of a P&L, sub-accounts named "Parent: Child". */
function qbPLAccounts(rep) {
  var accounts = [];
  var walk = function (list, group, parent) {
    (list || []).forEach(function (r) {
      var g = r.group || group, hd = r.Header && r.Header.ColData, own = hd ? (hd[0] || {}).value || "" : "", path = function (n) { return parent ? parent + ": " + n : n; };
      if (r.ColData) { var cd = r.ColData; accounts.push({ group: g, name: path((cd[0] || {}).value || ""), amount: num((cd[cd.length - 1] || {}).value) }); }
      if (hd && hd.length > 1 && num(hd[hd.length - 1].value)) accounts.push({ group: g, name: path(own), amount: num(hd[hd.length - 1].value) });
      if (r.Rows && r.Rows.Row) walk(r.Rows.Row, g, r.group ? "" : path(own));
    });
  };
  walk(((rep || {}).Rows || {}).Row, "", "");
  return accounts.filter(function (a) { return a.amount; });
}
/* Ask QuickBooks for the company's name before reading anything else. If it says no, explain why in plain words
   instead of showing a page of zeros. Also fills in the company name when connecting couldn't. */
function qbCheck() {
  var cfg = qbCfg(), c = CacheService.getScriptCache(), k = "qbok:" + cfg.realm;
  if (c.get(k)) return;
  try {
    var info = qbGet("/companyinfo/" + cfg.realm), name = ((info || {}).CompanyInfo || {}).CompanyName || "";
    if (name && name !== cfg.company) qbProps().setProperty("QB_COMPANY", name);
    c.put(k, "1", 900);
  } catch (e) {
    // A 403 often means the connected company lives on the other side (a test company on the real setting, or the reverse). Ask the other side once.
    if (/error 403/.test(String(e.message))) try {
      var other = cfg.env === "production" ? "sandbox" : "production";
      var r = UrlFetchApp.fetch(QB.API[other] + "/v3/company/" + cfg.realm + "/companyinfo/" + cfg.realm + "?minorversion=" + QB.MINOR, { muteHttpExceptions: true, headers: { Authorization: "Bearer " + qbAccess(), Accept: "application/json" } });
      if (r.getResponseCode() === 200) {
        var nm = ((JSON.parse(r.getContentText()) || {}).CompanyInfo || {}).CompanyName || "a company";
        throw new Error(cfg.env === "production"
          ? "Intuit connected the TEST company \"" + nm + "\", not Blue Sierra's real books. That means the keys saved here are the Development keys (they only open test companies). Fix: on developer.intuit.com → Keys and credentials → Production, click \"Copy all - production keys\", paste it in the Client ID box below, Save keys, then Connect QuickBooks."
          : "You're connected to \"" + nm + "\", a real company, while the portal is on the Sandbox setting. Disconnect, switch to Production, Save keys and Connect again.");
      }
    } catch (e2) { if (/TEST company|You're connected to/.test(String(e2.message))) throw e2; }
    throw new Error(qbExplain(e, cfg));
  }
}
function qbExplain(e, cfg) {
  var m = String(e && e.message || e), where = cfg.env === "sandbox" ? "the Sandbox (test) setting" : "the Production (real company) setting";
  if (/error 403/.test(m)) return "QuickBooks connected but won't share this company's data (error 403). The portal is on " + where +
    ". Usually it means the keys saved in the portal don't match that setting, or the person who clicked Connect isn't the QuickBooks primary or company admin. Fix: Home → Team → Disconnect, paste the Production keys, Save keys, then Connect as the QuickBooks admin. Details: " + m;
  if (/error 401/.test(m)) return "QuickBooks didn't accept the sign-in. Disconnect and connect again from Home → Team. Details: " + m;
  return m;
}
/* The whole company at a glance (Home → Finances): cash, cards, who owes us, what we owe, 12 months of money in/out,
   where this year's money went, and every QuickBooks customer/job with its profit, linked to its portal project. */
function qbCompanyFinance() {
  var t = today(), warn = [], tryIt = function (label, fn, dflt) { try { return fn(); } catch (e) { warn.push(label); return dflt; } };
  var r2 = function (n) { return Math.round(n * 100) / 100; }, d = new Date();
  var start0 = Utilities.formatDate(new Date(d.getFullYear(), d.getMonth() - 11, 1), CONFIG.TZ, "yyyy-MM-dd");
  qbPrefetch([qbQ("select * from Account where Active = true maxresults 1000"), qbQ("select * from Invoice where Balance > '0' startposition 1 maxresults 1000"),
    qbQ("select * from Bill where Balance > '0' startposition 1 maxresults 1000"), qbQ("select * from Customer where Active = true maxresults 1000"),
    "/reports/ProfitAndLoss?start_date=" + start0 + "&end_date=" + t + "&summarize_column_by=Month&accounting_method=Accrual",
    "/reports/ProfitAndLoss?start_date=" + d.getFullYear() + "-01-01&end_date=" + t + "&accounting_method=Accrual",
    "/reports/ProfitAndLoss?start_date=2010-01-01&end_date=" + t + "&summarize_column_by=Customers&accounting_method=Accrual",
    CacheService.getScriptCache().get("qbv2:" + qbCfg().realm) ? "" : qbQ("select * from Vendor startposition 1 maxresults 1000")]);
  var acc = tryIt("accounts", function () { return qbQuery("select * from Account where Active = true maxresults 1000").Account || []; }, []);
  var cash = { total: 0, accounts: [] }, cards = { total: 0, accounts: [] };
  acc.forEach(function (a) {
    if (a.AccountType === "Bank") { cash.total += num(a.CurrentBalance); cash.accounts.push({ name: a.Name, balance: r2(num(a.CurrentBalance)), logo: qbLogo(a.Name, {}) }); }
    if (a.AccountType === "Credit Card") { var owed = -num(a.CurrentBalance); if (!owed) return; cards.total += owed; cards.accounts.push({ name: a.Name, balance: r2(owed), logo: qbLogo(a.Name, {}) }); }   // the API sends what we owe as negative (QuickBooks shows $55,728 owed as -55728); a positive one is a credit
  });
  var ar = { open: 0, overdue: 0, count: 0 };
  tryIt("open invoices", function () { qbQueryAll("select * from Invoice where Balance > '0'", "Invoice").forEach(function (i) { var b = num(i.Balance); ar.open += b; ar.count++; if (i.DueDate && i.DueDate < t) ar.overdue += b; }); });
  var logoBook = { site: {}, guessed: {} }; try { logoBook = qbLogoBook(); } catch (e) {}
  var staleLim = Utilities.formatDate(new Date(Date.now() - 60 * 864e5), CONFIG.TZ, "yyyy-MM-dd"), ap = { open: 0, overdue: 0, count: 0, soon: [], stale: { count: 0, amount: 0 } }, soonLim = Utilities.formatDate(new Date(Date.now() + 14 * 864e5), CONFIG.TZ, "yyyy-MM-dd");
  tryIt("bills", function () { qbQueryAll("select * from Bill where Balance > '0'", "Bill").forEach(function (b) {
    var bal = num(b.Balance), late = !!(b.DueDate && b.DueDate < t); ap.open += bal; ap.count++; if (late) ap.overdue += bal;
    if (late && b.DueDate < staleLim) { ap.stale.count++; ap.stale.amount += bal; return; }
    if (late || (b.DueDate && b.DueDate <= soonLim)) ap.soon.push({ vendor: (b.VendorRef || {}).name || "Vendor", logo: qbLogo((b.VendorRef || {}).name, logoBook), due: b.DueDate || "", amount: r2(bal), late: late });
  }); });
  ap.soon.sort(function (a, b) { return (a.due || "9") < (b.due || "9") ? -1 : 1; });
  // 12 months of money in and out
  var start = Utilities.formatDate(new Date(d.getFullYear(), d.getMonth() - 11, 1), CONFIG.TZ, "yyyy-MM-dd"), months = [];
  tryIt("monthly report", function () {
    var g = qbReportGroups(qbGet("/reports/ProfitAndLoss?start_date=" + start + "&end_date=" + t + "&summarize_column_by=Month&accounting_method=Accrual"));
    g.cols.forEach(function (c, i) { if (/total/i.test(c)) return; months.push({ label: c, income: r2(g.inc(i)), expenses: r2(g.cost(i)) }); });
  });
  // This year: totals and where it went
  var yStart = d.getFullYear() + "-01-01", ytd = { income: 0, expenses: 0, labor: 0, materials: 0, subs: 0, other: 0, top: [] };
  tryIt("this year's report", function () {
    qbPLAccounts(qbGet("/reports/ProfitAndLoss?start_date=" + yStart + "&end_date=" + t + "&accounting_method=Accrual")).forEach(function (a) {
      if (a.group === "Income" || a.group === "OtherIncome") { ytd.income += a.amount; return; }
      if (["COGS", "Expenses", "OtherExpenses"].indexOf(a.group) < 0) return;
      var bk = qbBucket(a.name); ytd[bk] += a.amount; ytd.expenses += a.amount; ytd.top.push({ name: a.name, amount: r2(a.amount), bucket: bk });
    });
  });
  ytd.top = ytd.top.sort(function (a, b) { return b.amount - a.amount; }).slice(0, 8);
  ["income", "expenses", "labor", "materials", "subs", "other"].forEach(function (k) { ytd[k] = r2(ytd[k]); });
  // Every customer/job, all time: billed, cost, profit
  var jobs = [], unassigned = 0;
  tryIt("jobs report", function () {
    var g = qbReportGroups(qbGet("/reports/ProfitAndLoss?start_date=2010-01-01&end_date=" + t + "&summarize_column_by=Customers&accounting_method=Accrual"));
    g.cols.forEach(function (c, i) { if (/^total$/i.test(c) || /^not specified$/i.test(c)) { if (/^not specified$/i.test(c)) unassigned = r2(g.cost(i)); return; } if (!g.keys[i]) return; var inc = g.inc(i), cost = g.cost(i); if (!inc && !cost) return;
      jobs.push({ id: g.keys[i], name: c, income: r2(inc), costs: r2(cost), net: r2(inc - cost) }); });
  });
  jobs.sort(function (a, b) { return b.income - a.income; });
  var customers = tryIt("customers", qbCustomerList, []);
  return { company: qbCfg().company, updated: now(), cash: { total: r2(cash.total), accounts: cash.accounts }, cards: { total: r2(cards.total), accounts: cards.accounts },
    ar: { open: r2(ar.open), overdue: r2(ar.overdue), count: ar.count }, ap: { open: r2(ap.open), overdue: r2(ap.overdue), count: ap.count, soon: ap.soon.slice(0, 12), stale: { count: ap.stale.count, amount: r2(ap.stale.amount) } },
    months: months, ytd: ytd, jobs: jobs.slice(0, 60), unassigned: unassigned, customers: customers, warnings: warn };
}
ACTIONS.qbFinance = function (me, b) {
  if (!canMoney(me)) throw new Error("That's #money. Ask Jesús to tag you #money.");
  var cfg = qbCfg(), projects = rows("Projects").filter(function (p) { return p.status !== "deleted"; }).map(function (p) { return { id: p.id, name: p.name, qb: p.qb_customer || "", status: p.status }; });
  var base = { connected: !!cfg.refresh, env: cfg.env, projects: projects, admin: me.role === "admin" };
  if (!base.connected) return base;
  if (me.role === "admin") qbWarmEnsure();
  var hit = !b.refresh && cacheGetBig("qbf2:" + cfg.realm);
  if (hit) return Object.assign(hit, base, { cached: true });
  return Object.assign(qbFinanceBuild(cfg), base);
};
/* Ask QuickBooks for the whole company picture (in parallel) and keep it 30 minutes. */
function qbFinanceBuild(cfg) {
  qbPrefetch(["/companyinfo/" + cfg.realm]);
  qbCheck(); var data = qbCompanyFinance(); data.company = qbCfg().company;
  if (data.warnings.length < 7) cachePutBig("qbf2:" + cfg.realm, data, 1800);
  return data;
}
/* Keep Finances warm: every 15 minutes from 6am to 10pm (Pacific), rebuild the saved copy before it expires,
   so opening Finances never waits on QuickBooks. Read-only; a failure just leaves the old copy. */
function qbWarm() {
  var h = Number(Utilities.formatDate(new Date(), CONFIG.TZ, "HH")); if (h < 6 || h >= 22) return "night";
  var cfg = qbCfg(); if (!cfg.refresh || !cfg.realm) return "off";
  try { QB_MEMO = {}; _ROWS = {}; qbFinanceBuild(cfg); return "warm"; } catch (e) { console.warn("qbWarm: " + e.message); return "error"; }
}
/* Installs the 15-minute timer once (the script can already run timers; the email-reply check uses one). */
function qbWarmEnsure() {
  var pr = PropertiesService.getScriptProperties(); if (pr.getProperty("QB_WARM") === "2") return;
  try {
    var has = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === "qbWarm"; });
    if (!has) ScriptApp.newTrigger("qbWarm").timeBased().everyMinutes(15).create();
    pr.setProperty("QB_WARM", "2");
  } catch (e) { console.warn("qbWarmEnsure: " + e.message); }
}
/* From Finances: a QuickBooks customer/job with no project yet becomes a new portal project, already linked. */
ACTIONS.qbNewProject = function (me, b) {
  if (me.role !== "admin") throw new Error("Only Jesús creates projects from QuickBooks.");
  if (!/^\d{1,12}$/.test(String(b.customerId || ""))) throw new Error("Pick a QuickBooks customer.");
  var name = clean(b.name, 200); if (!name) throw new Error("The project needs a name.");
  var r = ACTIONS.saveProject(me, { project: { name: name, client_name: clean(b.client, 200) } });
  update("Projects", "id", r.project.id, { qb_customer: String(b.customerId) });
  return { project: projectOut(findBy("Projects", "id", r.project.id)) };
};
ACTIONS.qbLink = function (me, b) {
  needStaff(me); var p = needProject(me, b.projectId); update("Projects", "id", p.id, { qb_customer: /^\d{1,12}$/.test(String(b.customerId || "")) ? String(b.customerId) : "" }); return {};
};
ACTIONS.qbInvoices = function (me, b) {
  needStaff(me); var p = needProject(me, b.projectId); if (!p.qb_customer) return { linked: false, invoices: [] };
  var imported = {}; rows("Invoices").forEach(function (i) { if (i.qb_id && i.project_id === p.id) imported[i.qb_id] = i.id; });
  var list = (qbQuery("select * from Invoice where CustomerRef = '" + p.qb_customer + "' maxresults 1000").Invoice || []).sort(function (x, y) { return String(x.TxnDate) < String(y.TxnDate) ? 1 : -1; }).slice(0, 100);
  return { linked: true, invoices: list.map(function (i) { return qbInvoiceOut(i, imported); }) };
};
/* Bring one QuickBooks invoice into the portal: its number, dates, total and status, plus the real PDF from QuickBooks. */
ACTIONS.qbImport = function (me, b) {
  needStaff(me); var p = needProject(me, b.projectId); if (!p.qb_customer) throw new Error("Link this project to a QuickBooks customer first.");
  var qid = String(b.qbId || ""); if (!/^\d{1,12}$/.test(qid)) throw new Error("Pick an invoice.");
  var inv = qbGet("/invoice/" + qid).Invoice; if (!inv || String((inv.CustomerRef || {}).value) !== String(p.qb_customer)) throw new Error("That invoice isn't for this project's customer.");
  var pdf = qbFetch("/invoice/" + qid + "/pdf", "application/pdf").getBlob().setName("Invoice " + (inv.DocNumber || qid) + ".pdf");
  var file = projectFolder(p).createFile(pdf); try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e) {}
  var paid = num(inv.Balance) === 0 && num(inv.TotalAmt) > 0, existing = rows("Invoices").filter(function (i) { return i.project_id === p.id && i.qb_id === qid; })[0];
  var f = { id: existing ? existing.id : undefined, number: inv.DocNumber || ("QB-" + qid), title: (inv.CustomerMemo && inv.CustomerMemo.value) || "QuickBooks invoice", amount: num(inv.TotalAmt), issued: inv.TxnDate || "", due: inv.DueDate || "",
    status: paid ? "paid" : "sent", paid_date: paid ? today() : "", pay_url: inv.InvoiceLink && /^https:\/\//.test(inv.InvoiceLink) ? inv.InvoiceLink : "",
    // Partly paid in QuickBooks: say so, so nobody chases the full amount.
    notes: !paid && num(inv.Balance) < num(inv.TotalAmt) ? "Partly paid in QuickBooks: $" + money(num(inv.TotalAmt) - num(inv.Balance)) + " received, $" + money(inv.Balance) + " still open." : "" };
  var r = ACTIONS.saveInvoice(me, { projectId: p.id, invoice: f, notify: !!b.notify });
  var old = existing && existing.pdf_file_id;
  update("Invoices", "id", r.id, { qb_id: qid, pdf_file_id: file.getId() });
  if (old && old !== file.getId()) try { DriveApp.getFileById(old).setTrashed(true); } catch (e) {}
  return { id: r.id };
};

/* ---- #money: one job's real numbers from QuickBooks (only the admin and team members Jesús tags #money) ----
   Money in = this customer's QuickBooks invoices. Money out = the job's Profit & Loss (bills, checks, card charges and payroll
   tagged to this customer), sorted into labor, materials, subs and other by account name. Open bills = what we still owe. */
function qbBucket(name) {
  var s = String(name || "").toLowerCase();
  if (/subcontract|sub-contract|\bsubs?\b|contract labou?r|contractors?\b/.test(s)) return "subs";
  if (/payroll|wage|salar|labou?r|worker'?s'? comp|employee|benefit|401k|officer/.test(s)) return "labor";
  if (/material|supplies|supply|lumber|hardware|cost of goods|cogs|concrete|fixture|appliance|tile|paint|plumbing|electrical/.test(s)) return "materials";
  return "other";
}
function qbLinesFor(txn, cust) {
  return (txn.Line || []).filter(function (l) { var d = l.AccountBasedExpenseLineDetail || l.ItemBasedExpenseLineDetail || {}; return d.CustomerRef && String(d.CustomerRef.value) === String(cust); });
}
function qbLineAccount(l) { var d = l.AccountBasedExpenseLineDetail || l.ItemBasedExpenseLineDetail || {}; return ((d.AccountRef || d.ItemRef || {}).name) || ""; }
function qbJobMoney(cust) {
  var since0 = Utilities.formatDate(new Date(Date.now() - 183 * 864e5), CONFIG.TZ, "yyyy-MM-dd"), t0 = today();
  qbPrefetch([qbQ("select * from Invoice where CustomerRef = '" + cust + "' maxresults 1000"), "/reports/ProfitAndLoss?customer=" + cust + "&start_date=2010-01-01&end_date=" + t0 + "&accounting_method=Accrual",
    qbQ("select * from Bill where Balance > '0' startposition 1 maxresults 1000"), qbQ("select * from Purchase where TxnDate >= '" + since0 + "' maxresults 1000"), qbQ("select * from Bill where TxnDate >= '" + since0 + "' maxresults 1000"),
    qbQ("select * from TimeActivity where CustomerRef = '" + cust + "' maxresults 1000"), qbQ("select * from Payment where CustomerRef = '" + cust + "' maxresults 200"), "/customer/" + cust]);
  var t = today(), warn = [], tryIt = function (label, fn, dflt) { try { return fn(); } catch (e) { warn.push(label); return dflt; } };
  var r2 = function (n) { return Math.round(n * 100) / 100; };
  // Money in
  var invs = tryIt("invoices", function () { return qbQuery("select * from Invoice where CustomerRef = '" + cust + "' maxresults 1000").Invoice || []; }, []);
  var inn = { billed: 0, collected: 0, open: 0, overdue: 0, count: invs.length };
  invs.forEach(function (i) { var tot = num(i.TotalAmt), bal = num(i.Balance); inn.billed += tot; inn.open += bal; if (bal > 0 && i.DueDate && i.DueDate < t) inn.overdue += bal; });
  inn.collected = inn.billed - inn.open;
  // Money out: the job's Profit & Loss, every account with an amount
  var out = { total: 0, labor: 0, materials: 0, subs: 0, other: 0 }, accounts = [], income = 0;
  tryIt("profit & loss", function () {
    var rep = qbGet("/reports/ProfitAndLoss?customer=" + cust + "&start_date=2010-01-01&end_date=" + t + "&accounting_method=Accrual");
    // Sub-accounts carry their parent's name ("Payroll Expenses: Taxes"), so they sort with it.
    var walk = function (list, group, parent) {
      (list || []).forEach(function (r) {
        var g = r.group || group, hd = r.Header && r.Header.ColData, own = hd ? (hd[0] || {}).value || "" : "", path = function (n) { return parent ? parent + ": " + n : n; };
        if (r.ColData) { var cd = r.ColData; accounts.push({ group: g, name: path((cd[0] || {}).value || ""), amount: num((cd[cd.length - 1] || {}).value) }); }
        if (hd && hd.length > 1 && num(hd[hd.length - 1].value)) accounts.push({ group: g, name: path(own), amount: num(hd[hd.length - 1].value) });
        if (r.Rows && r.Rows.Row) walk(r.Rows.Row, g, r.group ? "" : path(own));
      });
    };
    walk(((rep || {}).Rows || {}).Row, "", "");
  });
  accounts = accounts.filter(function (a) { return a.amount; });
  accounts.forEach(function (a) {
    if (a.group === "Income" || a.group === "OtherIncome") { income += a.amount; return; }
    if (["COGS", "Expenses", "OtherExpenses"].indexOf(a.group) < 0) return;
    a.bucket = qbBucket(a.name); out[a.bucket] += a.amount; out.total += a.amount;
  });
  var mlogos = { site: {}, guessed: {} }; try { mlogos = qbLogoBook(); } catch (e) {}
  // What we owe: open bills with lines on this job (only this job's share)
  var bills = [], owe = { open: 0, overdue: 0 };
  tryIt("bills", function () {
    qbQueryAll("select * from Bill where Balance > '0'", "Bill").forEach(function (b) {
      var job = qbLinesFor(b, cust).reduce(function (a, l) { return a + num(l.Amount); }, 0); if (!job) return;
      var share = num(b.TotalAmt) ? job / num(b.TotalAmt) : 1, due = r2(num(b.Balance) * share), late = !!(b.DueDate && b.DueDate < t);
      owe.open += due; if (late) owe.overdue += due;
      bills.push({ logo: qbLogo((b.VendorRef || {}).name, mlogos), vendor: (b.VendorRef || {}).name || "Vendor", number: b.DocNumber || "", due: b.DueDate || "", amount: due, late: late, what: qbLineAccount(qbLinesFor(b, cust)[0] || {}) });
    });
  });
  bills.sort(function (a, b) { return (a.due || "9") < (b.due || "9") ? -1 : 1; });
  // Latest spending on this job (last 6 months of checks, card charges and bills)
  var since = Utilities.formatDate(new Date(Date.now() - 183 * 864e5), CONFIG.TZ, "yyyy-MM-dd"), recent = [];
  [["Purchase", "EntityRef"], ["Bill", "VendorRef"]].forEach(function (k) {
    tryIt("recent " + k[0].toLowerCase() + "s", function () {
      (qbQuery("select * from " + k[0] + " where TxnDate >= '" + since + "' maxresults 1000")[k[0]] || []).forEach(function (x) {
        qbLinesFor(x, cust).forEach(function (l) { var acc = qbLineAccount(l); recent.push({ logo: qbLogo((x[k[1]] || {}).name, mlogos), date: x.TxnDate || "", who: (x[k[1]] || {}).name || "", what: l.Description || acc, account: acc, amount: r2(num(l.Amount)), bucket: qbBucket(acc) }); });
      });
    });
  });
  recent.sort(function (a, b) { return a.date < b.date ? 1 : -1; });
  // Crew hours logged to this job (QuickBooks Time / timesheets)
  var hrs = {}, hours = 0;
  tryIt("timesheets", function () {
    (qbQuery("select * from TimeActivity where CustomerRef = '" + cust + "' maxresults 1000").TimeActivity || []).forEach(function (a) {
      var h = num(a.Hours) + num(a.Minutes) / 60, n = ((a.EmployeeRef || a.VendorRef || {}).name) || "Someone"; hours += h; hrs[n] = (hrs[n] || 0) + h;
    });
  });
  var payments = tryIt("payments", function () {
    return (qbQuery("select * from Payment where CustomerRef = '" + cust + "' maxresults 200").Payment || []).map(function (y) {
      return { date: y.TxnDate || "", amount: r2(num(y.TotalAmt)), ref: y.PaymentRefNum || "", method: ((y.PaymentMethodRef || {}).name) || "" };
    }).sort(function (a, b) { return a.date < b.date ? 1 : -1; }).slice(0, 20);
  }, []);
  var name = tryIt("customer", function () { return (qbGet("/customer/" + cust).Customer || {}).DisplayName || ""; }, "");
  Object.keys(out).forEach(function (k) { out[k] = r2(out[k]); }); Object.keys(inn).forEach(function (k) { inn[k] = r2(inn[k]); });
  return { customer: name, company: qbCfg().company, updated: now(), inn: inn, out: out, income: r2(income),
    accounts: accounts.filter(function (a) { return a.bucket; }).sort(function (a, b) { return b.amount - a.amount; }).slice(0, 12).map(function (a) { return { name: a.name, amount: r2(a.amount), bucket: a.bucket }; }),
    owe: { open: r2(owe.open), overdue: r2(owe.overdue) }, bills: bills.slice(0, 25), recent: recent.slice(0, 15), payments: payments,
    hours: { total: Math.round(hours * 10) / 10, people: Object.keys(hrs).map(function (n) { return { name: n, hours: Math.round(hrs[n] * 10) / 10 }; }).sort(function (a, b) { return b.hours - a.hours; }).slice(0, 8) },
    warnings: warn };
}
ACTIONS.qbMoney = function (me, b) {
  if (!canMoney(me)) throw new Error("That's #money. Ask Jesús to tag you #money.");
  var p = needProject(me, b.projectId), mo = moneyOf(p, rows("Invoices").filter(function (i) { return i.project_id === p.id; }), rows("ContractLines").filter(function (l) { return l.project_id === p.id; }));
  var base = { contract: mo.total, connected: !!qbCfg().refresh, linked: !!p.qb_customer };
  if (!base.connected || !base.linked) return base;
  var c = CacheService.getScriptCache(), ck = "qbm:" + qbCfg().realm + ":" + p.id + ":" + p.qb_customer, hit = !b.refresh && c.get(ck);
  if (hit) return Object.assign(JSON.parse(hit), base, { cached: true });
  qbCheck(); var data = qbJobMoney(p.qb_customer);
  try { c.put(ck, JSON.stringify(data), 900); } catch (e) {}
  return Object.assign(data, base);
};

/* ============ Writing to QuickBooks: you work in the portal, QuickBooks stays the books ============
   A project becomes a QuickBooks customer, its invoices become QuickBooks invoices (with the real PDF and pay link),
   "paid" records the payment against the invoice, and any charge, bill or timesheet can be put on a job or recategorized.
   Every change to a charge is logged (QbLog) with what it was before, so it can be undone. Nothing here moves money. */
function qbSend(method, path, body) {
  var cfg = qbCfg(), url = QB.API[cfg.env] + "/v3/company/" + cfg.realm + path + (path.indexOf("?") > -1 ? "&" : "?") + "minorversion=" + QB.MINOR;
  var opts = function () { var o = { method: method, muteHttpExceptions: true, headers: { Authorization: "Bearer " + qbAccess(), Accept: "application/json" } }; if (body != null) { o.contentType = "application/json"; o.payload = JSON.stringify(body); } return o; };
  var r = UrlFetchApp.fetch(url, opts());
  if (r.getResponseCode() === 401) { CacheService.getScriptCache().remove("qb:access"); r = UrlFetchApp.fetch(url, opts()); }
  var j = {}; try { j = JSON.parse(r.getContentText()); } catch (e) {}
  if (r.getResponseCode() !== 200) {
    var tid = qbTid(r), fault = j.Fault || j.fault || {}, f = (fault.Error || fault.error || [])[0] || {};
    console.error("QuickBooks write error " + r.getResponseCode() + " " + path.split("?")[0] + " intuit_tid=" + tid + " " + String(r.getContentText()).slice(0, 300));
    throw new Error("QuickBooks said: " + (f.Detail || f.detail || f.Message || f.message || ("error " + r.getResponseCode())) + (tid ? " (ref " + tid + ")" : ""));
  }
  CacheService.getScriptCache().remove("qbf2:" + cfg.realm + "#n");   // Finances shows the change next time
  return j;
}
function qbNeedWrite(me) {
  if (!canMoney(me)) throw new Error("That's #money. Ask Jesús to tag you #money.");
  if (!qbCfg().refresh) throw new Error("QuickBooks isn't connected. Jesús can connect it from Home → Team.");
}
function qbBustProject(p) { CacheService.getScriptCache().remove("qbm:" + qbCfg().realm + ":" + p.id + ":" + (p.qb_customer || "")); }
function qbEsc(s) { return String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'"); }
function projectClient(p) {
  return rows("People").filter(function (x) { return x.role === "client" && isTrue(x.active) && splitIds(x.project_ids).indexOf(p.id) > -1; })[0] || null;
}
/* Blue Sierra names QuickBooks customers "street/client" (e.g. "455 Pinehill Rd/John Ihn"). */
function qbCustomerName(p) {
  var street = String(p.address || "").split(",")[0].trim(), n = street && p.client_name ? street + "/" + p.client_name : (p.name || p.client_name || "");
  return String(n).replace(/[:\t\r\n"]/g, " ").replace(/\s+/g, " ").trim().slice(0, 100);
}
function qbEnsureCustomer(me, p, wanted) {
  if (p.qb_customer) return p.qb_customer;
  var name = clean(wanted, 100).replace(/[:"]/g, " ").trim() || qbCustomerName(p); if (!name) throw new Error("The project needs a name first.");
  var found = (qbQuery("select * from Customer where DisplayName = '" + qbEsc(name) + "'").Customer || [])[0], id;
  if (found) id = String(found.Id);
  else {
    var c = projectClient(p), body = { DisplayName: name, Notes: "Created from the Blue Sierra Portal · " + p.name };
    if (p.client_name) body.PrintOnCheckName = String(p.client_name).slice(0, 100);
    if (p.address) body.BillAddr = body.ShipAddr = { Line1: String(p.address).slice(0, 500), City: p.city || undefined };
    if (c) body.PrimaryEmailAddr = { Address: c.email };
    id = String(qbSend("post", "/customer", body).Customer.Id);
  }
  update("Projects", "id", p.id, { qb_customer: id }); p.qb_customer = id;
  return id;
}
ACTIONS.qbCreateCustomer = function (me, b) {
  qbNeedWrite(me); var p = needProject(me, b.projectId);
  if (p.qb_customer) return { customerId: p.qb_customer, existed: true };
  var id = qbEnsureCustomer(me, p, b.name);
  return { customerId: id, name: qbCustomerName(p) };
};

/* The QuickBooks product every portal invoice line uses: an existing "Construction…" service, or one made once. */
function qbItem() {
  var pr = qbProps(), k = "QB_ITEM_" + qbCfg().realm, have = pr.getProperty(k); if (have) return JSON.parse(have);
  var items = qbQuery("select * from Item where Type = 'Service' and Active = true maxresults 1000").Item || [];
  var pick = items.filter(function (i) { return /^construction/i.test(i.Name); })[0] || items.filter(function (i) { return /construction|remodel|contract/i.test(i.Name); })[0] || items.filter(function (i) { return /^services?$/i.test(i.Name); })[0];
  if (!pick) {
    var inc = qbQuery("select * from Account where AccountType = 'Income' and Active = true maxresults 1000").Account || [];
    var acc = inc.filter(function (a) { return /construction/i.test(a.Name); })[0] || inc.filter(function (a) { return /service|sales|contract/i.test(a.Name); })[0] || inc[0];
    if (!acc) throw new Error("QuickBooks has no income account for invoices.");
    pick = qbSend("post", "/item", { Name: "Construction", Type: "Service", IncomeAccountRef: { value: String(acc.Id) } }).Item;
  }
  var it = { value: String(pick.Id), name: pick.Name }; pr.setProperty(k, JSON.stringify(it)); return it;
}
function qbInvoiceBody(p, inv, item) {
  var split = parseJson(inv.lines, null), cl = {}, L = [];
  rows("ContractLines").forEach(function (l) { if (l.project_id === p.id) cl[l.id] = l; });
  var add = function (desc, amt) { amt = cents(amt); if (!amt) return; L.push({ DetailType: "SalesItemLineDetail", Amount: amt, Description: String(desc).slice(0, 4000), SalesItemLineDetail: { ItemRef: item, Qty: 1, UnitPrice: amt } }); };
  if (split && Object.keys(split).length) Object.keys(split).forEach(function (k) { var l = cl[k] || {}; add((l.kind === "change" ? "Change order " : "") + (l.number ? l.number + " · " : "") + (l.title || "Contract work"), split[k]); });
  else add(inv.title || "Construction work", inv.amount);
  if (num(inv.retainage)) add(num(inv.retainage) > 0 ? "Less retainage held" : "Retainage released", -num(inv.retainage));
  if (!L.length) throw new Error("This invoice has no amount to put in QuickBooks.");
  var body = { CustomerRef: { value: String(p.qb_customer) }, Line: L, TxnDate: inv.issued || today(), PrivateNote: "Blue Sierra Portal · " + p.name };
  if (inv.due) body.DueDate = inv.due;
  if (inv.number) body.DocNumber = String(inv.number).slice(0, 21);
  if (inv.title) body.CustomerMemo = { value: String(inv.title).slice(0, 1000) };
  var c = projectClient(p); if (c) body.BillEmail = { Address: c.email };
  return body;
}
/* ---- Invoices, both ways. The portal knows what it made in QuickBooks (an invoice or payment whose QuickBooks note starts
   "Blue Sierra Portal"), so it can take it back: un-pay deletes the payment it recorded, back to Draft or Delete removes the
   invoice from QuickBooks. Anything someone made directly in QuickBooks is never deleted from here. Every step is logged. ---- */
function personName(email) { var x = findBy("People", "email", email); return x ? x.name : email || "someone"; }
function qbFootprint(p, inv, me) {
  var made = inv.created_by ? personName(inv.created_by) + " " + String(inv.created_at || "").slice(0, 10) : "", last = personName(me.email) + " " + today();
  return ("Blue Sierra Portal · " + p.name + (made ? " · created by " + made : "") + " · last change by " + last + " · portal invoice " + inv.id).slice(0, 4000);
}
function qbOurs(txn) { return /^(Blue Sierra Portal|Recorded (from|by .* in) the Blue Sierra Portal)/.test(String((txn || {}).PrivateNote || "")); }
function qbIsGone(e) { return /not found|deleted|object not found|\b610\b|\b6240\b/i.test(String(e && e.message || e)); }
function qbGetInvoice(id) { try { return (qbGet("/invoice/" + id) || {}).Invoice || null; } catch (e) { if (qbIsGone(e)) return null; throw e; } }
/* Payments on this QuickBooks invoice: the ones the portal recorded, and the ones it didn't. */
function qbInvoicePayments(cur, inv) {
  var mine = [], theirs = [];
  ((cur && cur.LinkedTxn) || []).forEach(function (l) {
    if (l.TxnType !== "Payment") return;
    var pay = null; try { pay = (qbGet("/payment/" + l.TxnId) || {}).Payment; } catch (e) { if (!qbIsGone(e)) throw e; }
    if (!pay) return;
    if (String(pay.Id) === String(inv.qb_pay || "") || qbOurs(pay)) mine.push(pay); else theirs.push(pay);
  });
  return { mine: mine, theirs: theirs };
}
function qbDeletePayments(list) { list.forEach(function (pay) { qbSend("post", "/payment?operation=delete", { Id: pay.Id, SyncToken: pay.SyncToken }); }); }
function invLog(me, inv, what) { insert("QbLog", { id: newId("q"), at: now(), by: me.email, kind: "invoice", txn_type: "Invoice", txn_id: inv.id, before: "", after: String(what).slice(0, 500), undone: "" }); }
/* Take a portal-made invoice out of QuickBooks (its portal payments first). Refuses if someone paid it inside QuickBooks. */
function qbRemoveInvoice(me, p, inv) {
  var cur = qbGetInvoice(inv.qb_id); if (!cur) return { gone: true };
  if (!(isTrue(inv.qb_made) || qbOurs(cur))) throw new Error("Invoice " + (cur.DocNumber || inv.number) + " was made in QuickBooks, not here, so the portal won't delete it there. Delete or void it in QuickBooks.");
  var pays = qbInvoicePayments(cur, inv);
  if (pays.theirs.length) throw new Error("QuickBooks has a payment on invoice " + (cur.DocNumber || inv.number) + " that wasn't recorded from the portal. Remove that payment in QuickBooks first, or void the invoice instead.");
  qbDeletePayments(pays.mine);
  if (pays.mine.length) cur = qbGetInvoice(inv.qb_id) || cur;                       // new SyncToken after the payments go
  qbSend("post", "/invoice?operation=delete", { Id: cur.Id, SyncToken: cur.SyncToken });
  qbBustProject(p);
  return { deleted: true, number: cur.DocNumber || "", payments: pays.mine.length };
}
/* Make QuickBooks match the portal invoice: create, update, record or take back the payment, void, or remove it (back to Draft). */
function qbPushInvoice(me, p, invId) {
  var inv = findBy("Invoices", "id", invId); if (!inv) return null;
  var cur = inv.qb_id ? qbGetInvoice(inv.qb_id) : null, out = { id: "", number: "" };
  if (inv.qb_id && !cur) {                                                            // deleted in QuickBooks meanwhile
    update("Invoices", "id", inv.id, { qb_id: "", qb_made: "", qb_pay: "" }); invLog(me, inv, "noticed it was deleted in QuickBooks");
    if (inv.status === "draft" || inv.status === "void") return { gone: true };
    inv = findBy("Invoices", "id", invId);
  }
  if (inv.status === "draft") {                                                       // kicked back to draft: take it out of QuickBooks
    if (!cur) return null;
    var rm = qbRemoveInvoice(me, p, inv);
    update("Invoices", "id", inv.id, { qb_id: "", qb_made: "", qb_pay: "", pay_url: /intuit\.com/.test(inv.pay_url || "") ? "" : inv.pay_url });
    invLog(me, inv, "moved back to draft: removed from QuickBooks (#" + (rm.number || inv.number) + ")" + (rm.payments ? " with its payment" : ""));
    return { removed: true, number: rm.number };
  }
  if (inv.status === "void") {
    if (cur && !(num(cur.TotalAmt) === 0 && num(cur.Balance) === 0)) { qbSend("post", "/invoice?operation=void", { Id: cur.Id, SyncToken: cur.SyncToken }); invLog(me, inv, "voided in QuickBooks (#" + (cur.DocNumber || "") + ")"); }
    qbBustProject(p); return cur ? { id: String(cur.Id), number: cur.DocNumber || "", voided: true } : null;
  }
  // Un-paid in the portal: take back the payment the portal recorded
  if (cur && inv.status !== "paid" && num(cur.Balance) < num(cur.TotalAmt) - 0.004) {
    var pays = qbInvoicePayments(cur, inv);
    if (pays.mine.length) { qbDeletePayments(pays.mine); invLog(me, inv, "marked unpaid: payment removed from QuickBooks"); out.unpaid = true; update("Invoices", "id", inv.id, { qb_pay: "" }); cur = qbGetInvoice(inv.qb_id); }
  }
  if (!p.qb_customer) qbEnsureCustomer(me, p);
  var body = qbInvoiceBody(p, inv, qbItem()), res, isNew = !cur;
  body.PrivateNote = qbFootprint(p, inv, me);
  if (cur) { body.Id = cur.Id; body.SyncToken = cur.SyncToken; body.sparse = true; if (!isTrue(inv.qb_made) && qbOurs(cur)) update("Invoices", "id", inv.id, { qb_made: "yes" }); }
  res = qbSend("post", "/invoice", body).Invoice;
  var patch = { qb_id: String(res.Id) }; out.id = patch.qb_id; out.number = res.DocNumber || "";
  if (isNew) { patch.qb_made = "yes"; invLog(me, inv, "created in QuickBooks as #" + (res.DocNumber || res.Id)); } else invLog(me, inv, "updated in QuickBooks (#" + (res.DocNumber || res.Id) + ")");
  if (res.DocNumber && res.DocNumber !== inv.number) patch.number = res.DocNumber;
  if (!inv.pay_url && res.InvoiceLink && /^https:\/\//.test(res.InvoiceLink)) patch.pay_url = res.InvoiceLink;
  // Paid in the portal: record the payment in QuickBooks against this invoice (bookkeeping only, no money moves).
  if (inv.status === "paid" && num(res.Balance) > 0.004) {
    var pay = qbSend("post", "/payment", { CustomerRef: { value: String(p.qb_customer) }, TotalAmt: cents(res.Balance), TxnDate: inv.paid_date || today(),
      PrivateNote: "Recorded by " + personName(me.email) + " in the Blue Sierra Portal · " + p.name, Line: [{ Amount: cents(res.Balance), LinkedTxn: [{ TxnId: String(res.Id), TxnType: "Invoice" }] }] }).Payment;
    out.payment = { id: String(pay.Id), amount: cents(pay.TotalAmt) }; patch.qb_pay = String(pay.Id);
    invLog(me, inv, "payment of $" + money(pay.TotalAmt) + " recorded in QuickBooks");
  } else if (inv.status !== "paid" && !out.unpaid && num(res.TotalAmt) > 0 && num(res.Balance) < 0.005) { patch.status = "paid"; patch.paid_date = today(); out.paidInQb = true; }   // paid inside QuickBooks
  // The real QuickBooks PDF, unless someone attached their own
  if (!inv.pdf_file_id || isTrue(inv.qb_pdf)) try {
    var blob = qbFetch("/invoice/" + res.Id + "/pdf", "application/pdf").getBlob().setName("Invoice " + (res.DocNumber || res.Id) + ".pdf");
    var file = projectFolder(p).createFile(blob); try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e) {}
    if (inv.pdf_file_id) try { DriveApp.getFileById(inv.pdf_file_id).setTrashed(true); } catch (e) {}
    patch.pdf_file_id = file.getId(); patch.qb_pdf = "yes";
  } catch (e) { out.pdfError = e.message; }
  update("Invoices", "id", inv.id, patch); qbBustProject(p);
  return out;
}
var INV_FIELDS = [["number", "number"], ["title", "description"], ["amount", "amount"], ["retainage", "retainage"], ["issued", "issued date"], ["due", "due date"], ["status", "status"]];
var _saveInvoice = ACTIONS.saveInvoice;
ACTIONS.saveInvoice = function (me, b) {
  var f0 = b.invoice || {}, old = f0.id ? findBy("Invoices", "id", f0.id) : null; old = old ? JSON.parse(JSON.stringify(old)) : null;
  var r = _saveInvoice(me, b), inv = b.invoice || {};
  if (inv.pdf && inv.pdf.data) update("Invoices", "id", r.id, { qb_pdf: "" });          // a hand-attached PDF is kept as is
  var row = findBy("Invoices", "id", r.id);
  // Footprint in the portal: who made it, and what each edit changed
  if (!old) invLog(me, row, "created it ($" + money(row.amount) + ", " + row.status + ")");
  else {
    var ch = INV_FIELDS.filter(function (k) { return String(old[k[0]] || "") !== String(row[k[0]] || "") && !(k[0] === "amount" || k[0] === "retainage" ? num(old[k[0]]) === num(row[k[0]]) : false); })
      .map(function (k) { return k[1] + " " + (k[0] === "amount" || k[0] === "retainage" ? "$" + money(old[k[0]]) + " → $" + money(row[k[0]]) : (old[k[0]] || "—") + " → " + (row[k[0]] || "—")); });
    if (inv.pdf && inv.pdf.data) ch.push("new PDF attached");
    invLog(me, row, ch.length ? "edited: " + ch.join(", ") : "saved it (no changes)");
  }
  if ((b.qb || (row && row.qb_id)) && canMoney(me) && qbCfg().refresh && b.qb !== false) {
    try { var q = qbPushInvoice(me, needProject(me, b.projectId), r.id); if (q) r.qb = q; }
    catch (e) { r.qbError = e.message; if (MAIL_NOTICES) MAIL_NOTICES.push("Saved in the portal, but QuickBooks didn't take it. " + e.message); }
  } else if (row && row.qb_id && !canMoney(me) && MAIL_NOTICES) MAIL_NOTICES.push("Saved here. QuickBooks wasn't updated: only Jesús and people tagged #money change QuickBooks.");
  return r;
};
/* Delete in the portal, and (when asked) in QuickBooks too. If QuickBooks says no, nothing is deleted anywhere. */
var _deleteInvoice = ACTIONS.deleteInvoice;
ACTIONS.deleteInvoice = function (me, b) {
  var i = findBy("Invoices", "id", b.invoiceId); if (!i) return {};
  var p = needProject(me, i.project_id), res = {};
  if (b.qb && i.qb_id) {
    qbNeedWrite(me);
    res.qb = qbRemoveInvoice(me, p, i);
    invLog(me, i, res.qb.gone ? "deleted (it was already gone from QuickBooks)" : "deleted here and in QuickBooks (#" + (res.qb.number || i.number) + ")" + (res.qb.payments ? " with its payment" : ""));
  } else invLog(me, i, "deleted here" + (i.qb_id ? " (kept in QuickBooks)" : ""));
  _deleteInvoice(me, b);
  return res;
};
ACTIONS.qbSendInvoice = function (me, b) {
  qbNeedWrite(me); var inv = findBy("Invoices", "id", b.invoiceId); if (!inv) throw new Error("Invoice not found.");
  var p = needProject(me, inv.project_id); if (!inv.qb_id) throw new Error("Put this invoice in QuickBooks first (Edit → Save with “Also in QuickBooks”).");
  var to = clean(b.to, 200) || (projectClient(p) || {}).email || ""; if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) throw new Error("Who should get it? Add the client's email.");
  qbSend("post", "/invoice/" + inv.qb_id + "/send?sendTo=" + encodeURIComponent(to));
  invLog(me, inv, "emailed from QuickBooks to " + to);
  return { to: to };
};

/* ---- Spending: every card charge, check, bill and timesheet, with the store's logo, ready to put on a job ---- */
var QB_BRANDS = [
  // stores & materials
  [/home ?depot|^thd\b/i, "homedepot.com"], [/lowe'?s/i, "lowes.com"], [/menards/i, "menards.com"], [/ace hardware/i, "acehardware.com"], [/true value/i, "truevalue.com"], [/orchard supply/i, "osh.com"],
  [/harbor freight/i, "harborfreight.com"], [/northern tool/i, "northerntool.com"], [/tractor supply/i, "tractorsupply.com"], [/vulcan/i, "vulcanmaterials.com"], [/ferguson/i, "ferguson.com"],
  [/white ?cap/i, "whitecap.com"], [/hd supply/i, "hdsupply.com"], [/grainger/i, "grainger.com"], [/fastenal/i, "fastenal.com"], [/uline/i, "uline.com"], [/mcmaster/i, "mcmaster.com"],
  [/sherwin/i, "sherwin-williams.com"], [/kelly.?moore/i, "kellymoore.com"], [/dunn.?edwards/i, "dunnedwards.com"], [/benjamin moore/i, "benjaminmoore.com"], [/\bppg\b/i, "ppg.com"], [/\bbehr\b/i, "behr.com"],
  [/floor ?(&|and) ?decor/i, "flooranddecor.com"], [/tile shop/i, "tileshop.com"], [/bedrosians/i, "bedrosians.com"], [/daltile/i, "daltile.com"], [/emser/i, "emser.com"], [/\bmsi\b.*(surfaces|stone|tile)|msisurfaces/i, "msisurfaces.com"],
  [/ewing/i, "ewingirrigation.com"], [/site ?one/i, "siteone.com"], [/horizon (distribution|irrigation)/i, "horizononline.com"], [/united rentals/i, "unitedrentals.com"], [/sunbelt/i, "sunbeltrentals.com"],
  [/herc rentals/i, "hercrentals.com"], [/h ?& ?e equipment/i, "he-equipment.com"], [/costco/i, "costco.com"], [/sam'?s club/i, "samsclub.com"], [/smart ?& ?final/i, "smartandfinal.com"],
  [/amazon|amzn/i, "amazon.com"], [/walmart|wal-mart/i, "walmart.com"], [/^target\b/i, "target.com"], [/best buy/i, "bestbuy.com"], [/staples/i, "staples.com"], [/office ?depot|officemax/i, "officedepot.com"],
  [/ikea/i, "ikea.com"], [/wayfair/i, "wayfair.com"], [/^build\.?com/i, "build.com"], [/^ebay/i, "ebay.com"], [/^etsy/i, "etsy.com"], [/^apple\b|apple\.com|itunes/i, "apple.com"],
  // fuel & car
  [/chevron/i, "chevron.com"], [/^shell\b|shell oil|shell service/i, "shell.com"], [/^76\b|\b76 (gas|station|fuel)|union 76/i, "76.com"], [/^arco\b|ampm/i, "arco.com"], [/valero/i, "valero.com"],
  [/exxon/i, "exxon.com"], [/mobil\b/i, "mobil.com"], [/\bbp\b|bp#|british petroleum/i, "bp.com"], [/speedway/i, "speedway.com"], [/circle ?k/i, "circlek.com"], [/7-?eleven/i, "7-eleven.com"],
  [/costco gas/i, "costco.com"], [/o'?reilly/i, "oreillyauto.com"], [/autozone/i, "autozone.com"], [/napa auto/i, "napaonline.com"], [/pep boys/i, "pepboys.com"], [/discount tire/i, "discounttire.com"],
  [/jiffy lube/i, "jiffylube.com"], [/^tesla|tesla (inc|motors|supercharg)/i, "tesla.com"], [/\bford\b/i, "ford.com"], [/chevrolet|^gm\b/i, "chevrolet.com"], [/toyota/i, "toyota.com"],
  [/u-?haul/i, "uhaul.com"], [/^hertz/i, "hertz.com"], [/enterprise rent/i, "enterprise.com"], [/^avis\b/i, "avis.com"], [/^budget rent/i, "budget.com"], [/fastrak/i, "bayareafastrak.org"],
  [/^dmv\b|dept of motor/i, "dmv.ca.gov"], [/caltrans/i, "dot.ca.gov"], [/park ?mobile/i, "parkmobile.io"],
  // phone, internet, utilities
  [/^at ?& ?t|\batt\b|att\*|at&t/i, "att.com"], [/t-?mobile/i, "t-mobile.com"], [/verizon|vzw/i, "verizon.com"], [/sprint/i, "sprint.com"], [/comcast|xfinity/i, "xfinity.com"], [/spectrum|charter comm/i, "spectrum.com"],
  [/sonic\.net|^sonic\b/i, "sonic.com"], [/pg ?& ?e|pacific gas/i, "pge.com"], [/recology/i, "recology.com"], [/republic services/i, "republicservices.com"], [/waste management|^wm\b/i, "wm.com"],
  [/san jose water|sjw/i, "sjwater.com"], [/cal ?water/i, "calwater.com"], [/east bay mud|ebmud/i, "ebmud.com"],
  // software & services
  [/^google|g suite|gsuite|workspace/i, "google.com"], [/microsoft|msft|office 365/i, "microsoft.com"], [/adobe/i, "adobe.com"], [/intuit|quickbooks|qbooks/i, "intuit.com"], [/^zoom/i, "zoom.us"],
  [/slack/i, "slack.com"], [/dropbox/i, "dropbox.com"], [/canva/i, "canva.com"], [/godaddy/i, "godaddy.com"], [/squarespace/i, "squarespace.com"], [/^wix/i, "wix.com"], [/webflow/i, "webflow.com"],
  [/mailchimp/i, "mailchimp.com"], [/hubspot/i, "hubspot.com"], [/docusign/i, "docusign.com"], [/openai|chatgpt/i, "openai.com"], [/anthropic|claude\.ai/i, "anthropic.com"], [/notion/i, "notion.so"],
  [/^angi\b|angie'?s list|homeadvisor/i, "angi.com"], [/thumbtack/i, "thumbtack.com"], [/^yelp/i, "yelp.com"], [/nextdoor/i, "nextdoor.com"], [/facebook|^meta\b|fb ?ads|facebk/i, "facebook.com"],
  [/instagram/i, "instagram.com"], [/linkedin/i, "linkedin.com"], [/tiktok/i, "tiktok.com"], [/houzz/i, "houzz.com"], [/buildertrend/i, "buildertrend.com"], [/procore/i, "procore.com"],
  [/^usps|postal service/i, "usps.com"], [/^ups\b|ups store/i, "ups.com"], [/fedex/i, "fedex.com"], [/^dhl/i, "dhl.com"],
  // food
  [/starbucks/i, "starbucks.com"], [/mcdonald/i, "mcdonalds.com"], [/jack in the box/i, "jackinthebox.com"], [/taco bell/i, "tacobell.com"], [/wendy'?s/i, "wendys.com"], [/burger king/i, "bk.com"],
  [/chick-?fil-?a/i, "chick-fil-a.com"], [/panda express/i, "pandaexpress.com"], [/^subway\b/i, "subway.com"], [/domino'?s/i, "dominos.com"], [/pizza hut/i, "pizzahut.com"], [/in-?n-?out/i, "in-n-out.com"],
  [/chipotle/i, "chipotle.com"], [/dunkin/i, "dunkindonuts.com"], [/peet'?s/i, "peets.com"], [/uber ?eats/i, "ubereats.com"], [/doordash/i, "doordash.com"], [/grubhub/i, "grubhub.com"],
  [/safeway/i, "safeway.com"], [/whole ?foods/i, "wholefoodsmarket.com"], [/trader joe/i, "traderjoes.com"], [/lucky (supermarket|store)/i, "luckysupermarkets.com"], [/^uber\b/i, "uber.com"], [/^lyft/i, "lyft.com"],
  [/airbnb/i, "airbnb.com"], [/marriott/i, "marriott.com"], [/hilton/i, "hilton.com"], [/southwest air/i, "southwest.com"], [/united air/i, "united.com"], [/delta air/i, "delta.com"], [/alaska air/i, "alaskaair.com"],
  // money
  [/capital one/i, "capitalone.com"], [/american express|^amex/i, "americanexpress.com"], [/^chase\b|jpmorgan|chase (ink|checking|card|bank)/i, "chase.com"], [/wells ?fargo/i, "wellsfargo.com"],
  [/bank of america|^boa\b|^bofa/i, "bankofamerica.com"], [/^citi\b|citibank|citicard/i, "citi.com"], [/discover/i, "discover.com"], [/^paypal/i, "paypal.com"], [/venmo/i, "venmo.com"], [/zelle/i, "zellepay.com"],
  [/^square\b|sq \*/i, "squareup.com"], [/stripe/i, "stripe.com"], [/^shopify/i, "shopify.com"], [/^gusto/i, "gusto.com"], [/^adp\b/i, "adp.com"], [/paychex/i, "paychex.com"],
  [/state farm/i, "statefarm.com"], [/geico/i, "geico.com"], [/progressive ins/i, "progressive.com"], [/allstate/i, "allstate.com"], [/farmers ins/i, "farmers.com"], [/nationwide/i, "nationwide.com"],
  [/the hartford|hartford ins/i, "thehartford.com"], [/travelers/i, "travelers.com"], [/liberty mutual/i, "libertymutual.com"], [/next insurance/i, "nextinsurance.com"], [/state fund|scif/i, "statefundca.com"],
  [/franchise tax|^ftb\b/i, "ftb.ca.gov"], [/^irs\b|internal revenue|us treasury|treasury dept/i, "irs.gov"], [/^edd\b|employment development/i, "edd.ca.gov"], [/^cslb\b|contractors state/i, "cslb.ca.gov"]];
var QB_BIZ = /\b(inc|llc|l\.l\.c|co|corp|corporation|company|supply|supplies|lumber|rental|rentals|depot|store|market|services?|electric|plumbing|construction|materials?|nursery|tile|stone|glass|concrete|landscap\w*|irrigation|equipment|tools?|hardware|insurance|bank|systems|solutions|group|center|wholesale|motors?|auto|tire|gas|fuel|energy|water|waste|recycling|studio|design|media|graphics?|print\w*|signs?|software|online|distribution|industries|enterprises|partners|associates|builders|farms?|garden|pool|roofing|steel|iron\w*|metal|welding|trucking|transport|freight|lab|labs|quarry|steam|cleaning|janitorial|painting|paint|flooring|cabinets?|granite|marble|lighting|heating|hvac|mechanical|drywall|framing|demolition|excavation|grading|paving|asphalt|fencing|fence|scaffold\w*|crane|hauling|disposal|towing|lumberyard|mill|millwork|doors?|windows?|appliances?|repair|maintenance|consulting|engineering|surveying|architects?|permits?)\b|\.com\b/i;
function qbVendorSites() {
  var c = CacheService.getScriptCache(), k = "qbv2:" + qbCfg().realm, hit = c.get(k); if (hit) return JSON.parse(hit);
  var m = { site: {}, biz: {}, person: {} };
  try { qbQueryAll("select * from Vendor", "Vendor").forEach(function (v) {
    var n = v.DisplayName, u = v.WebAddr && v.WebAddr.URI;
    if (u) { var d = String(u).replace(/^https?:\/\//i, "").replace(/^www\./i, "").split(/[\/?#]/)[0].toLowerCase(); if (/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)) m.site[n] = d; }
    if (v.CompanyName) m.biz[n] = 1; else if (v.GivenName || v.FamilyName || v.Vendor1099) m.person[n] = 1;
  }); } catch (e) {}
  try { c.put(k, JSON.stringify(m), 21600); } catch (e) {} return m;
}
/* A store's web address from its name: known brands first, then a guess (name.com) that Google's logo service confirms exists. */
function qbLogoKey(name) { return "LG2|" + String(name).toLowerCase().replace(/\s+/g, " ").trim().slice(0, 60); }
function qbLogo(name, sites, isPerson) {
  if (!name) return "";
  for (var i = 0; i < QB_BRANDS.length; i++) if (QB_BRANDS[i][0].test(name)) return QB_BRANDS[i][1];
  if (qbLooksPerson(name)) return "";                                                // people never get a logo, whatever QuickBooks has on file
  if (sites.site && sites.site[name]) return sites.site[name];
  var known = (sites.guessed || {})[qbLogoKey(name)]; return known && known !== "-" ? known : "";
}
/* "Jorge Rendon" or "Jose Luis Ramirez": two to five capitalized words and nothing business-like. Never guess a logo for a person. */
function qbLooksPerson(name) {
  var n = String(name || "").trim(), w = n.split(/\s+/);
  if (w.length < 2 || w.length > 5 || QB_BIZ.test(n) || /[0-9&@#]/.test(n)) return false;
  return w.every(function (x) { return /^[A-ZÁÉÍÓÚÑÜ][a-záéíóúñü'.-]*$/.test(x) || /^(de|del|la|las|los|y|van|von)$/i.test(x); });
}
function qbGuessCandidates(name, sites, isPerson) {
  if (isPerson || (sites.person && sites.person[name]) || qbLooksPerson(name)) return [];
  var raw = String(name).replace(/#\s*\d+.*$/, "").replace(/\(.*?\)/g, " ").replace(/\b\d{3,}\b/g, " ").replace(/['’]s\b/gi, "s");
  var drop = ["the", "inc", "llc", "co", "corp", "corporation", "company", "of", "ltd", "dba"];
  var words = raw.toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(function (w) { return w && w.length > 1 && drop.indexOf(w) < 0; });
  if (!words.length || words.join("").length < 4) return [];
  var looksBiz = (sites.biz && sites.biz[name]) || QB_BIZ.test(name) || words.length === 1;
  if (!looksBiz) return [];
  var generic = /^(wholesale|supply|supplies|services?|company|group|enterprises|associates|and|inc)$/, core = words.filter(function (w) { return !generic.test(w); });
  var out = [words.join("") + ".com"];
  if (/['’]s\b/i.test(name)) out.push(words.map(function (w) { return w.replace(/s$/, ""); }).join("") + ".com");
  if (core.length && core.length < words.length && core.join("").length >= 6) out.push(core.join("") + ".com");
  if (words.length > 1) out.push(words.join("-") + ".com");
  if (core.length > 2 && core.slice(0, 2).join("").length >= 8) out.push(core.slice(0, 2).join("") + ".com");
  return out.filter(function (d, i, a) { return a.indexOf(d) === i && d.length <= 40; }).slice(0, 4);
}
/* Check up to `max` new names in one go (in parallel) and remember the answer, so each store is looked up once. */
function qbLearnLogos(names, sites, max) {
  var pr = PropertiesService.getScriptProperties(), todo = [];
  names.forEach(function (n) {
    if (todo.length >= max || qbLogo(n, sites) || (sites.guessed || {})[qbLogoKey(n)]) return;
    var cands = qbGuessCandidates(n, sites); if (!cands.length) { sites.guessed[qbLogoKey(n)] = "-"; pr.setProperty(qbLogoKey(n), "-"); return; }
    todo.push({ n: n, cands: cands });
  });
  if (!todo.length) return;
  var reqs = [], idx = []; todo.forEach(function (t, i) { t.cands.forEach(function (d) { reqs.push({ url: "https://t1.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=http://" + d + "&size=64", muteHttpExceptions: true, followRedirects: true }); idx.push([i, d]); }); });
  var res = []; try { res = UrlFetchApp.fetchAll(reqs); } catch (e) { return; }
  var found = {}; res.forEach(function (r, j) { var i = idx[j][0]; if (found[i] == null && r.getResponseCode() === 200) found[i] = idx[j][1]; });
  todo.forEach(function (t, i) { var v = found[i] || "-"; sites.guessed[qbLogoKey(t.n)] = v; try { pr.setProperty(qbLogoKey(t.n), v); } catch (e) {} });
}
function qbLogoBook() {
  var sites = qbVendorSites(), all = PropertiesService.getScriptProperties().getProperties(); sites.guessed = {};
  Object.keys(all).forEach(function (k) { if (k.indexOf("LG|") === 0) try { PropertiesService.getScriptProperties().deleteProperty(k); } catch (e) {} });   // old guesses (before people were excluded)
  Object.keys(all).forEach(function (k) { if (k.indexOf("LG2|") === 0 && !qbLooksPerson(k.slice(4).replace(/\b\w/g, function (c) { return c.toUpperCase(); }))) sites.guessed[k] = all[k]; });
  return sites;
}
function qbSpendRows(days) {
  var since = Utilities.formatDate(new Date(Date.now() - days * 864e5), CONFIG.TZ, "yyyy-MM-dd"), out = [];
  qbPrefetch([qbQ("select * from Purchase where TxnDate >= '" + since + "' startposition 1 maxresults 1000"), qbQ("select * from Bill where TxnDate >= '" + since + "' startposition 1 maxresults 1000"),
    qbQ("select * from TimeActivity where TxnDate >= '" + since + "' startposition 1 maxresults 1000"), CacheService.getScriptCache().get("qbv2:" + qbCfg().realm) ? "" : qbQ("select * from Vendor startposition 1 maxresults 1000")]);
  var sites = qbLogoBook(), people = {};
  var push = function (type, x, who, from) {
    (x.Line || []).forEach(function (l) {
      var d = l.AccountBasedExpenseLineDetail || l.ItemBasedExpenseLineDetail; if (!d) return;
      var acc = d.AccountRef || d.ItemRef || {}, sign = x.Credit === true ? -1 : 1;
      out.push({ type: type, id: String(x.Id), line: String(l.Id || ""), date: x.TxnDate || "", who: who || "", logo: people[who] ? "" : qbLogo(who, sites), amount: cents(num(l.Amount) * sign),
        what: l.Description || x.PrivateNote || "", account: acc.name || "", accountId: d.AccountRef ? String(d.AccountRef.value) : "", item: !!l.ItemBasedExpenseLineDetail,
        cust: d.CustomerRef ? String(d.CustomerRef.value) : "", custName: d.CustomerRef ? d.CustomerRef.name || "" : "", from: from || "", bucket: qbBucket(acc.name) });
    });
  };
  var purchases = qbQueryAll("select * from Purchase where TxnDate >= '" + since + "'", "Purchase");
  purchases.forEach(function (x) { if (x.EntityRef && /employee|customer/i.test(x.EntityRef.type || "")) people[x.EntityRef.name] = 1; });
  var learn = {}; purchases.forEach(function (x) { var n = (x.EntityRef || {}).name; if (n && !people[n]) learn[n] = (learn[n] || 0) + 1; });
  qbLearnLogos(Object.keys(learn).sort(function (a, b) { return learn[b] - learn[a]; }).filter(function (n) { return !sites.person[n]; }), sites, 25);
  purchases.forEach(function (x) { push("Purchase", x, (x.EntityRef || {}).name, (x.AccountRef || {}).name); });
  qbQueryAll("select * from Bill where TxnDate >= '" + since + "'", "Bill").forEach(function (x) { push("Bill", x, (x.VendorRef || {}).name, "Bill" + (num(x.Balance) > 0 ? " · open" : " · paid")); });
  try {
    qbQueryAll("select * from TimeActivity where TxnDate >= '" + since + "'", "TimeActivity").forEach(function (a) {
      var h = num(a.Hours) + num(a.Minutes) / 60, who = ((a.EmployeeRef || a.VendorRef || {}).name) || "Crew";
      out.push({ type: "TimeActivity", id: String(a.Id), line: "", date: a.TxnDate || "", who: who, logo: "", hours: Math.round(h * 100) / 100, amount: a.CostRate ? cents(h * num(a.CostRate)) : 0,
        what: a.Description || "Hours", account: "Labor", accountId: "", item: false, cust: a.CustomerRef ? String(a.CustomerRef.value) : "", custName: a.CustomerRef ? a.CustomerRef.name || "" : "", from: "Timesheet", bucket: "labor" });
    });
  } catch (e) {}
  return out.sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : 0; });
}
ACTIONS.qbSpend = function (me, b) {
  qbNeedWrite(me); qbCheck();
  var days = Math.max(7, Math.min(365, Number(b.days) || 60)), list = qbSpendRows(days), q = String(b.q || "").toLowerCase().trim(), proj = {}, byCust = {};
  rows("Projects").forEach(function (p) { if (p.status !== "deleted") { proj[p.id] = p; if (p.qb_customer) byCust[p.qb_customer] = p.id; } });
  var only = b.projectId ? needProject(me, b.projectId) : null;
  if (b.filter === "nojob") list = list.filter(function (r) { return !r.cust; });
  if (only) list = list.filter(function (r) { return only.qb_customer && r.cust === only.qb_customer; });
  if (q) list = list.filter(function (r) { return (r.who + " " + r.what + " " + r.account + " " + r.custName).toLowerCase().indexOf(q) > -1; });
  var total = list.reduce(function (a, r) { return a + (r.amount || 0); }, 0), noJob = 0;
  list.forEach(function (r) { if (!r.cust) noJob += r.amount || 0; r.project = byCust[r.cust] || ""; });
  var off = Math.max(0, Number(b.offset) || 0), lim = Math.max(10, Math.min(200, Number(b.limit) || 60));
  return { days: days, count: list.length, total: cents(total), noJob: cents(noJob), rows: list.slice(off, off + lim), more: list.length > off + lim,
    projects: Object.keys(proj).map(function (id) { return { id: id, name: proj[id].name, qb: proj[id].qb_customer || "" }; }) };
};
ACTIONS.qbCategories = function (me) {
  qbNeedWrite(me);
  var c = CacheService.getScriptCache(), k = "qbcat:" + qbCfg().realm, hit = c.get(k); if (hit) return { categories: JSON.parse(hit) };
  var list = qbQueryAll("select * from Account where Active = true", "Account").filter(function (a) { return ["Expense", "Cost of Goods Sold", "Other Expense"].indexOf(a.AccountType) > -1; })
    .map(function (a) { return { id: String(a.Id), name: a.FullyQualifiedName || a.Name, bucket: qbBucket(a.FullyQualifiedName || a.Name) }; }).sort(function (a, b) { return a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1; });
  try { c.put(k, JSON.stringify(list), 3600); } catch (e) {}
  return { categories: list };
};
var QB_PATH = { Purchase: "purchase", Bill: "bill", TimeActivity: "timeactivity" };
/* Put a charge (or some of its lines) on a job, and/or give it a new category. Writes QuickBooks, logs what it was. */
function qbApply(type, id, lines, cust, accountId) {
  var x = qbGet("/" + QB_PATH[type] + "/" + id)[type], before = {}, after = {}, n = 0;
  if (!x) throw new Error("QuickBooks couldn't find that charge.");
  var setCust = function (holder, key) { if (cust == null) return; if (cust) holder.CustomerRef = { value: String(cust) }; else delete holder.CustomerRef; };
  if (type === "TimeActivity") {
    before.t = { cust: x.CustomerRef ? String(x.CustomerRef.value) : "" }; setCust(x); after.t = { cust: cust == null ? before.t.cust : cust }; n = 1;
  } else (x.Line || []).forEach(function (l) {
    var d = l.AccountBasedExpenseLineDetail || l.ItemBasedExpenseLineDetail; if (!d || (lines && lines.length && lines.indexOf(String(l.Id)) < 0)) return;
    var k = String(l.Id || ""); before[k] = { cust: d.CustomerRef ? String(d.CustomerRef.value) : "", acc: d.AccountRef ? String(d.AccountRef.value) : "" };
    setCust(d); if (accountId && l.AccountBasedExpenseLineDetail) d.AccountRef = { value: String(accountId) };
    after[k] = { cust: d.CustomerRef ? String(d.CustomerRef.value) : "", acc: d.AccountRef ? String(d.AccountRef.value) : "" }; n++;
  });
  if (!n) throw new Error("Nothing on that charge to change.");
  qbSend("post", "/" + QB_PATH[type], x);
  return { before: before, after: after };
}
ACTIONS.qbAssign = function (me, b) {
  qbNeedWrite(me);
  var type = String(b.type || ""), id = String(b.id || ""); if (!QB_PATH[type] || !/^\d{1,15}$/.test(id)) throw new Error("Pick a charge.");
  var cust = null, p = null;
  if (b.projectId) { p = needProject(me, b.projectId); cust = qbEnsureCustomer(me, p); }
  else if (b.customerId === "") cust = "";
  else if (b.customerId != null) { if (!/^\d{1,12}$/.test(String(b.customerId))) throw new Error("Pick a job."); cust = String(b.customerId); }
  var acc = b.accountId ? String(b.accountId) : ""; if (acc && !/^\d{1,12}$/.test(acc)) throw new Error("Pick a category.");
  if (cust == null && !acc) throw new Error("Pick a job or a category.");
  var lines = [].concat(b.lines || (b.line ? [b.line] : [])).map(String).filter(function (s) { return /^\d{1,6}$/.test(s); });
  var ch = qbApply(type, id, lines, cust, acc), logId = newId("q");
  insert("QbLog", { id: logId, at: now(), by: me.email, kind: "assign", txn_type: type, txn_id: id, before: JSON.stringify(ch.before), after: JSON.stringify(ch.after), undone: "" });
  rows("Projects").forEach(function (x) { if (x.qb_customer && (x.qb_customer === cust || JSON.stringify(ch.before).indexOf('"' + x.qb_customer + '"') > -1)) qbBustProject(x); });
  return { logId: logId, project: p ? p.id : "" };
};
ACTIONS.qbUndo = function (me, b) {
  qbNeedWrite(me); var l = findBy("QbLog", "id", b.logId); if (!l) throw new Error("Nothing to undo."); if (l.undone) throw new Error("Already undone.");
  var before = parseJson(l.before, {}), x = qbGet("/" + QB_PATH[l.txn_type] + "/" + l.txn_id)[l.txn_type];
  if (l.txn_type === "TimeActivity") { if (before.t.cust) x.CustomerRef = { value: before.t.cust }; else delete x.CustomerRef; }
  else (x.Line || []).forEach(function (ln) {
    var k = String(ln.Id || ""), d = ln.AccountBasedExpenseLineDetail || ln.ItemBasedExpenseLineDetail; if (!d || !before[k]) return;
    if (before[k].cust) d.CustomerRef = { value: before[k].cust }; else delete d.CustomerRef;
    if (before[k].acc && ln.AccountBasedExpenseLineDetail) d.AccountRef = { value: before[k].acc };
  });
  qbSend("post", "/" + QB_PATH[l.txn_type], x);
  update("QbLog", "id", l.id, { undone: now() });
  rows("Projects").forEach(function (p) { if (p.qb_customer) qbBustProject(p); });
  return {};
};

/* ============ Live: the chat checks every couple of seconds without touching the spreadsheet ============ */
function typingKey(pid, ch) { return "typ:" + pid + ":" + ch; }
ACTIONS.tick = function (me, b) {
  var pids = [].concat(b.pids || []).map(String).filter(function (id, i, a) { return id && a.indexOf(id) === i && canSee(me, id); }).slice(0, 4), vers = {};
  pids.forEach(function (id) { vers[id] = versionOf(id); });
  var typing = [];
  if (b.pid && b.ch && canSee(me, b.pid) && canRead(me, String(b.ch))) try {
    var t = JSON.parse(CacheService.getScriptCache().get(typingKey(b.pid, b.ch)) || "{}"), nowT = Date.now();
    Object.keys(t).forEach(function (k) { if (k !== pkey(me.email) && nowT - t[k].t < 6000) typing.push(t[k].n); });
  } catch (e) {}
  var seen = null;
  if (b.pid && b.ch && canSee(me, b.pid) && canRead(me, String(b.ch))) try {
    var rd = JSON.parse(CacheService.getScriptCache().get("rd:" + b.pid + ":" + b.ch) || "{}"), mk = pkey(me.email);
    seen = Object.keys(rd).filter(function (k) { return k !== mk; }).map(function (k) { return rd[k]; });
  } catch (e) {}
  return { vers: vers, typing: typing, seen: seen, t: Date.now() };
};
ACTIONS.typing = function (me, b) {
  var pid = String(b.pid || ""), ch = String(b.ch || ""); if (!canSee(me, pid) || !canRead(me, ch)) return {};
  var c = CacheService.getScriptCache(), k = typingKey(pid, ch), t = {}; try { t = JSON.parse(c.get(k) || "{}"); } catch (e) {}
  var nowT = Date.now(); Object.keys(t).forEach(function (x) { if (nowT - t[x].t > 8000) delete t[x]; });
  if (b.stop) delete t[pkey(me.email)]; else t[pkey(me.email)] = { n: first(me.name), t: nowT };
  c.put(k, JSON.stringify(t), 30); return {};
};
/* Just the chat of one project: much lighter than reloading the whole project. */
ACTIONS.chatFeed = function (me, b) {
  var p = needProject(me, b.projectId);
  return { pid: p.id, name: p.name, messages: messagesOut(rows("Messages").filter(function (m) { return m.project_id === p.id; }), me), reads: readsFor(me, p.id), seen: seenFor(me, p), channels: channelsFor(me),
    members: membersOf(p).map(function (x) { return { name: x.name, role: x.role, key: pkey(x.email), avatar: x.avatar || "" }; }), ver: versionOf(p.id), rt: (function () { try { return rtProject(me, p); } catch (e) { return null; } })() };
};
/* Chat email rule: no email for every message. People who are in the portal right now get it live; someone who isn't
   gets one short "new messages" email at most every 3 hours per project. "Important" and questions always email. */
function isLive(email) { try { var raw = CacheService.getScriptCache().get("pres:" + pkey(email)); if (!raw) return false; var pr = JSON.parse(raw); return Date.now() - pr.at < 150000 && !pr.hidden; } catch (e) { return false; } }
function nudgeOk(email, pid) { var c = CacheService.getScriptCache(), k = "nudge:" + pkey(email) + ":" + pid; if (c.get(k)) return false; c.put(k, "1", 3 * 3600); return true; }
function shouldEmail(email, pid, important) { if (important) return true; if (isLive(email)) return false; return nudgeOk(email, pid); }

/* ============ Beta feedback: a screenshot + a short note, straight to Jesús ============ */
function feedbackFolder() {
  var pr = PropertiesService.getScriptProperties(), id = pr.getProperty("FEEDBACK_FOLDER_ID");
  try { if (id) { var f = DriveApp.getFolderById(id); if (!f.isTrashed()) return f; } } catch (e) {}
  var nf = rootFolder().createFolder("Portal feedback (beta)"); pr.setProperty("FEEDBACK_FOLDER_ID", nf.getId()); return nf;
}
ACTIONS.feedback = function (me, b) {
  var c = CacheService.getScriptCache(), k = "fb:" + pkey(me.email), n = Number(c.get(k) || 0);
  if (n >= 15) throw new Error("Thanks! That's a lot of reports in an hour. Try again a bit later.");
  var text = clean(b.text, 3000); if (!text && !b.image) throw new Error("Tell us what happened, or add a screenshot.");
  var fileId = "";
  if (b.image) {
    var m = String(b.image).match(/^data:(image\/(png|jpeg|webp));base64,(.+)$/); if (!m) throw new Error("The screenshot must be an image.");
    var bytes = Utilities.base64Decode(m[3]); if (bytes.length > 8 * 1024 * 1024) throw new Error("That screenshot is too big.");
    var file = feedbackFolder().createFile(Utilities.newBlob(bytes, m[1], "Feedback " + now().replace(/[: ]/g, "-") + " " + me.name + "." + (m[2] === "jpeg" ? "jpg" : m[2])));
    fileId = file.getId();
  }
  var meta = b.meta && typeof b.meta === "object" ? b.meta : {}, pid = meta.pid && canSee(me, meta.pid) ? String(meta.pid) : "";
  var row = { id: newId("f"), at: now(), email: me.email, name: me.name, role: me.role, project_id: pid, tab: clean(meta.tab, 30), text: text, file_id: fileId, meta: JSON.stringify(meta).slice(0, 8000), status: "open" };
  withLock(function () { _ROWS = {}; prefetch(["People", "Projects", "Feedback"]); insert("Feedback", row); });
  c.put(k, String(n + 1), 3600);
  var proj = pid ? (findBy("Projects", "id", pid) || {}).name || "" : "";
  safeMail(function () { sendMail(CONFIG.NOTIFY_EMAIL, "🐞 Portal feedback from " + me.name + (proj ? " · " + proj : ""),
    "<p><b>" + esc(me.name) + "</b> (" + esc(me.role) + ") reported:</p><blockquote style='border-left:3px solid #ddd;margin:0;padding-left:12px;color:#333'>" + nl2br(esc(text || "(no note)")) + "</blockquote>" +
    "<p style='color:#666'>Where: " + esc([proj, meta.tab, meta.view].filter(Boolean).join(" · ") || "Home") + " · " + esc(String(meta.screen || "")) + " · " + esc(String(meta.ua || "").slice(0, 120)) + "</p>" +
    (meta.errors && meta.errors.length ? "<p style='color:#a33'>Recent errors: " + esc(meta.errors.slice(-3).join(" | ").slice(0, 600)) + "</p>" : "") +
    (fileId ? "<p><a href='https://drive.google.com/file/d/" + fileId + "/view'>See the screenshot</a></p><img src='" + img(fileId, 900) + "' style='max-width:100%;border:1px solid #ddd;border-radius:8px'>" : "")); }, "");
  return { id: row.id };
};
ACTIONS.listFeedback = function (me) {
  if (me.role !== "admin") throw new Error("Only Jesús sees the feedback.");
  var names = {}; rows("Projects").forEach(function (p) { names[p.id] = p.name; });
  return { items: rows("Feedback").slice(-60).reverse().map(function (f) { return { id: f.id, at: f.at, name: f.name, role: f.role, project: names[f.project_id] || "", tab: f.tab, text: f.text, status: f.status,
    shot: f.file_id ? img(f.file_id, 700) : "", link: f.file_id ? "https://drive.google.com/file/d/" + f.file_id + "/view" : "" }; }) };
};
/* Every new request from the portal reaches Jesús's Mac by itself: the Mac's hourly turn asks for what's new with a key only the Mac
   has (the server keeps just its SHA-256, set once by Jesús). It reads; it never builds anything — Jesús approves each request first. */
ACTIONS.feedKeySet = function (me, b) {
  if (!me || me.role !== "admin" || me.preview) throw new Error("Only Jesús can do that.");
  var h = String(b.hash || "").toLowerCase(); if (!/^[0-9a-f]{64}$/.test(h)) throw new Error("That isn't a key fingerprint.");
  PropertiesService.getScriptProperties().setProperty("FEED_KEY_HASH", h); return { set: true };
};
PUBLIC.feedbackFeed = function (b) {
  var h = PropertiesService.getScriptProperties().getProperty("FEED_KEY_HASH"), k = String(b.key || "");
  if (!h || k.length < 40 || sha(k) !== h) throw new Error("No access.");
  var all = rows("Feedback"), since = String(b.since || ""), from = 0;
  if (since) { for (var i = all.length - 1; i >= 0; i--) if (all[i].id === since) { from = i + 1; break; } }
  var names = {}; rows("Projects").forEach(function (p) { names[p.id] = p.name; });
  var items = all.slice(from, from + 20).map(function (f) {
    var meta = parseJson(f.meta, {}), o = { id: f.id, at: f.at, name: f.name, role: f.role, project: names[f.project_id] || "", tab: f.tab, text: f.text, status: f.status,
      where: [meta.tab, meta.view].filter(Boolean).join(" · "), screen: String(meta.screen || ""), device: String(meta.ua || "").slice(0, 160), errors: (meta.errors || []).slice(-3), link: f.file_id ? "https://drive.google.com/file/d/" + f.file_id + "/view" : "" };
    if (b.shots && f.file_id) { try { var bl = DriveApp.getFileById(f.file_id).getBlob(), by = bl.getBytes(); if (by.length < 3 * 1024 * 1024) { o.shot = Utilities.base64Encode(by); o.shot_type = bl.getContentType(); } } catch (e) {} }
    return o;
  });
  return { items: items, more: all.length > from + 20, last: items.length ? items[items.length - 1].id : since };
};
PUBLIC_NO_LOCK.feedbackFeed = 1;
ACTIONS.setFeedback = function (me, b) {
  if (me.role !== "admin") throw new Error("Only Jesús can do that."); var f = findBy("Feedback", "id", b.id); if (!f) throw new Error("Not found.");
  update("Feedback", "id", f.id, { status: b.status === "done" ? "done" : "open" }); return {};
};

/* ============ Instant (Firebase Realtime Database) ============
   Apps Script stays the source of truth; Firebase is only the doorbell. After each save the server pushes a tiny event
   to each person who may see it, at an unguessable address only they know (/rt/u/<secret>): a new chat message (already
   filtered for them) or "project X changed". Browsers listen with EventSource, so a message lands in well under a second.
   Typing dots go straight between browsers at /rt/t/<channel secret>, an address only people who can read that channel get.
   Nobody can list the database, and only the server can write events (rules below). */
var RT_OUT = null;
function rtCfg() { var pr = PropertiesService.getScriptProperties(); return { url: (pr.getProperty("RT_URL") || "").replace(/\/+$/, ""), secret: pr.getProperty("RT_SECRET") || "", key: pr.getProperty("RT_KEY") || "" }; }
function rtOn() { var c = rtCfg(); return !!(c.url && c.secret && c.key); }
function rtHash(s) { var c = rtCfg(); return Utilities.computeHmacSha256Signature(String(s), c.key).map(function (b) { return ("0" + (b & 255).toString(16)).slice(-2); }).join("").slice(0, 40); }
function rtUser(email) { return rtHash("u|" + normEmail(email)); }
function rtChan(pid, ch) { return rtHash("c|" + pid + "|" + ch); }
function rtClient(me) { return rtOn() && !me.preview ? { url: rtCfg().url, u: rtUser(me.email) } : null; }
/* Typing addresses for the channels this person can read on one project (DMs with each member included). */
function rtProject(me, p) {
  if (!rtOn() || me.preview) return null;
  var out = {}; channelsFor(me).forEach(function (ch) { out[ch] = rtChan(p.id, ch); });
  var k = pkey(me.email); membersOf(p).forEach(function (x) { if (x.email === me.email) return; var dm = "dm:" + [k, pkey(x.email)].sort().join("-"); out[dm] = rtChan(p.id, dm); });
  return out;
}
function rtQueue(path, method, body) { if (!rtOn()) return; (RT_OUT = RT_OUT || []).push({ path: path, method: method, body: body }); }
/* A new chat message: each person who can see it gets it, shaped for them (clients never get team-only fields). */
function rtMessage(p, row) {
  if (!rtOn() || !row) return;
  var ch = chOf(row);
  membersOf(p).forEach(function (x) {
    if (!canRead(x, ch) || !seesMsg(x, row)) return;
    var m = messagesOut([row], x)[0]; if (!m) return;
    m.text = String(m.text || "").slice(0, 4000);
    rtQueue("rt/u/" + rtUser(x.email) + "/m", "put", { pid: p.id, ch: ch, m: m, ts: Date.now() });
  });
}
function rtVersion(pid, v) {
  if (!rtOn() || !pid) return; var p = findBy("Projects", "id", pid); if (!p) return;
  membersOf(p).forEach(function (x) { rtQueue("rt/u/" + rtUser(x.email) + "/v/" + pid, "put", v); });
}
function rtFlush() {
  var list = RT_OUT || []; RT_OUT = null; if (!list.length || !rtOn()) return;
  var c = rtCfg(), seen = {}, reqs = [];
  for (var i = list.length - 1; i >= 0; i--) { var q = list[i], key = q.method + q.path; if (seen[key] && q.path.indexOf("/m") < 0) continue; seen[key] = 1;   // versions: only the latest
    reqs.unshift({ url: c.url + "/" + q.path + ".json?auth=" + encodeURIComponent(c.secret), method: q.method, contentType: "application/json", payload: JSON.stringify(q.body), muteHttpExceptions: true }); }
  try { var res = UrlFetchApp.fetchAll(reqs); res.forEach(function (r) { if (r.getResponseCode() !== 200) console.error("Firebase " + r.getResponseCode() + " " + String(r.getContentText()).slice(0, 200)); }); } catch (e) { console.error("Firebase: " + e.message); }
}
var RT_RULES = { rules: { ".read": false, ".write": false, rt: {
  u: { "$s": { ".read": "$s.length >= 40", ".write": false } },
  t: { "$s": { ".read": "$s.length >= 40", "$k": { ".write": "$k.length <= 40 && $k.length >= 4", ".validate": "newData.hasChildren(['n','t']) && newData.child('n').isString() && newData.child('n').val().length <= 40 && newData.child('t').isNumber()" } } } } } };
ACTIONS.rtStatus = function (me) {
  if (me.role !== "admin") throw new Error("Only Jesús sets this up."); var c = rtCfg();
  return { on: rtOn(), url: c.url, hasSecret: !!c.secret };
};
ACTIONS.rtSave = function (me, b) {
  if (me.role !== "admin") throw new Error("Only Jesús sets this up.");
  var pr = PropertiesService.getScriptProperties(), url = String(b.url || "").trim().replace(/\/+$/, ""), secret = String(b.secret || "").trim();
  if (b.off) { ["RT_URL", "RT_SECRET"].forEach(function (k) { pr.deleteProperty(k); }); return ACTIONS.rtStatus(me); }
  if (!/^https:\/\/[a-z0-9-]+\.(firebaseio\.com|[a-z0-9-]+\.firebasedatabase\.app)$/.test(url)) throw new Error("That doesn't look like a Realtime Database address. It looks like https://your-project-default-rtdb.firebaseio.com");
  if (!secret) secret = pr.getProperty("RT_SECRET") || ""; if (!/^[A-Za-z0-9]{20,80}$/.test(secret)) throw new Error("Paste the Database secret (Project settings → Service accounts → Database secrets).");
  // Lock the database down with our rules; this also proves the address and the secret work.
  var r = UrlFetchApp.fetch(url + "/.settings/rules.json?auth=" + encodeURIComponent(secret), { method: "put", contentType: "application/json", payload: JSON.stringify(RT_RULES), muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) throw new Error("Firebase said no (" + r.getResponseCode() + "): " + String(r.getContentText()).slice(0, 160) + ". Check the address and the secret.");
  pr.setProperties({ RT_URL: url, RT_SECRET: secret }); if (!pr.getProperty("RT_KEY")) pr.setProperty("RT_KEY", Utilities.getUuid() + Utilities.getUuid());
  return ACTIONS.rtStatus(me);
};

/* ============ Video calls inside the portal (Daily.co) ============
   Google Meet can't be embedded in another page, Daily can. Each call is a private room that closes after 2 hours;
   everyone gets their own entry ticket (a meeting token), so the room link alone lets nobody in. */
function dailyKey() { return PropertiesService.getScriptProperties().getProperty("DAILY_KEY") || ""; }
function dailyOn() { return !!dailyKey(); }
function dailyApi(method, path, body, key) {
  var o = { method: method, muteHttpExceptions: true, headers: { Authorization: "Bearer " + (key || dailyKey()) } };
  if (body) { o.contentType = "application/json"; o.payload = JSON.stringify(body); }
  var r = UrlFetchApp.fetch("https://api.daily.co/v1" + path, o), j = {}; try { j = JSON.parse(r.getContentText()); } catch (e) {}
  if (r.getResponseCode() >= 300) throw new Error("Daily said: " + (j.info || j.error || r.getResponseCode()));
  return j;
}
function dailyTicket(room, person, owner, exp) { return dailyApi("post", "/meeting-tokens", { properties: { room_name: room, user_name: person.name, exp: exp, is_owner: !!owner, enable_screenshare: true } }).token; }
function dailyCall(me, p, ch, who) {
  var exp = Math.floor(Date.now() / 1000) + 2 * 3600, names = who.map(function (x) { return x.name; });
  var room = dailyApi("post", "/rooms", { privacy: "private", properties: { exp: exp, eject_at_room_exp: true, enable_chat: true, enable_screenshare: true, enable_prejoin_ui: false, enable_knocking: false, start_video_off: false } });
  var mine = room.url + "?t=" + dailyTicket(room.name, me, true, exp);
  withLock(function () {
    _ROWS = {}; prefetch(["People", "Projects", "Messages"]);
    postEvent(p, me, "call", "is calling " + (names.length > 3 ? names.slice(0, 3).join(", ") + " and " + (names.length - 3) + " more" : names.join(", ").replace(/, ([^,]*)$/, " and $1")),
      "Video call inside the portal. Tap Join; it works for the next 2 hours.", "call:" + room.name, ch);
  });
  who.forEach(function (x) { dailyRing(me, p, ch, room, exp, x); });
  try { var pc = CacheService.getScriptCache(), pkk = "pres:" + pkey(me.email), pv = JSON.parse(pc.get(pkk) || "{}"); pv.call = Date.now() + 150000; pv.at = pv.at || Date.now(); pc.put(pkk, JSON.stringify(pv), 21600); } catch (e) {}
  bumpVersion(p.id);
  return { url: mine, code: room.name, embed: true };
}
function dailyRing(me, p, ch, room, exp, x) {
  var link = room.url + "?t=" + dailyTicket(room.name, x, false, exp);
  try { CacheService.getScriptCache().put("callok:" + room.name + ":" + pkey(x.email), "1", 2 * 3600); } catch (e) {}   // asked in, even from outside that channel
  try { rtQueue("rt/u/" + rtUser(x.email) + "/call", "put", { id: newId("c"), pid: p.id, project: p.name, channel: ch, from: me.name, akey: pkey(me.email), avatar: me.avatar || "", url: link, embed: true, room: room.name, ts: Date.now() }); } catch (e) {}
  if (!isLive(x.email)) safeMail(function () { sendMail(x.email, "📹 " + me.name + " is calling you · " + p.name, "<p>Hi " + esc(first(x.name)) + ",</p><p><b>" + esc(me.name) + "</b> started a video call about <b>" + esc(p.name) + "</b> and is waiting for you.</p>" +
    "<p><a href='" + link + "' style='display:inline-block;background:#1a73e8;color:#fff;padding:10px 18px;border-radius:999px;text-decoration:none'>Join the call</a></p><p style='color:#555'>The link is just for you and works for 2 hours.</p>"); }, "");
}
function callEvent(p, room) { return rows("Messages").filter(function (m) { return m.project_id === p.id && m.kind === "event" && m.ref === "call:" + room; })[0]; }
function callAsked(room, me) { try { return !!CacheService.getScriptCache().get("callok:" + room + ":" + pkey(me.email)); } catch (e) { return false; } }
/* Add people to a call that's already going: each gets a ring and their own ticket to the same room. */
ACTIONS.callInvite = function (me, b) {
  var p = needProject(me, b.projectId), room = String(b.room || ""); if (!/^[A-Za-z0-9_-]{1,80}$/.test(room)) throw new Error("That call isn't here anymore.");
  var ev = callEvent(p, room); if (!ev || !(canRead(me, chOf(ev)) || callAsked(room, me))) throw new Error("That call isn't here anymore.");
  if (!dailyOn()) throw new Error("Calls inside the portal are off.");
  var ch = chOf(ev), keys = [].concat(b.invite || []).map(String);
  var who = membersOf(p).filter(function (x) { return x.email !== me.email && keys.indexOf(pkey(x.email)) > -1 && (isStaff(me) || canRead(x, ch)); });
  if (!who.length) throw new Error("Pick at least one person to add.");
  var c = CacheService.getScriptCache(), k = "calls:" + normEmail(me.email), n = Number(c.get(k) || 0);
  if (n >= 40) throw new Error("That's a lot of calls in an hour. Try again later."); c.put(k, String(n + 1), 3600);
  var info = dailyApi("get", "/rooms/" + room), exp = (info.config && info.config.exp) || Math.floor(Date.now() / 1000) + 3600;
  if (exp * 1000 < Date.now()) throw new Error("That call ended.");
  var names = who.map(function (x) { return x.name; });
  who.forEach(function (x) { dailyRing(me, p, ch, { name: room, url: info.url }, exp, x); });
  withLock(function () { _ROWS = {}; prefetch(["People", "Projects", "Messages"]);
    postEvent(p, me, "call", "added " + names.join(", ").replace(/, ([^,]*)$/, " and $1") + " to the call", "Tap Join to come in too.", "call:" + room, ch); });
  bumpVersion(p.id);
  return { added: names };
};
/* "I can't take it": the caller's call window hears it right away, and a short private note stays in the chat. */
ACTIONS.callDecline = function (me, b) {
  var p = needProject(me, b.projectId), to = membersOf(p).filter(function (x) { return pkey(x.email) === String(b.to || ""); })[0];
  if (!to || to.email === me.email) return {};
  try { rtQueue("rt/u/" + rtUser(to.email) + "/callx", "put", { room: String(b.room || "").slice(0, 80), from: me.name, k: pkey(me.email), ts: Date.now() }); } catch (e) {}
  var dm = "dm:" + [pkey(me.email), pkey(to.email)].sort().join("-");
  try { ACTIONS.sendMessage(me, { projectId: p.id, channel: dm, text: "📵 I can't take the call right now. I'll call you back." }); } catch (e) {}
  return {};
};
/* Join from the chat card: only someone on the project who can read that channel gets a ticket. */
ACTIONS.joinCall = function (me, b) {
  var p = needProject(me, b.projectId), room = String(b.room || ""); if (!/^[A-Za-z0-9_-]{1,80}$/.test(room)) throw new Error("That call isn't here anymore.");
  var ev = callEvent(p, room);
  if (!ev || !(canRead(me, chOf(ev)) || callAsked(room, me))) throw new Error("That call isn't here anymore.");
  if (!dailyOn()) throw new Error("Calls inside the portal are off.");
  var exp = Math.floor(Date.now() / 1000) + 2 * 3600, info = dailyApi("get", "/rooms/" + room);
  if (info.config && info.config.exp && info.config.exp * 1000 < Date.now()) throw new Error("That call ended.");
  return { url: info.url + "?t=" + dailyTicket(room, me, ev.author_email === me.email, Math.min(exp, (info.config && info.config.exp) || exp)), embed: true };
};
ACTIONS.callStatus = function (me) { if (me.role !== "admin") throw new Error("Only Jesús sets this up."); return { on: dailyOn() }; };
ACTIONS.callSave = function (me, b) {
  if (me.role !== "admin") throw new Error("Only Jesús sets this up."); var pr = PropertiesService.getScriptProperties();
  if (b.off) { pr.deleteProperty("DAILY_KEY"); return { on: false }; }
  var key = String(b.key || "").trim(); if (!/^[A-Za-z0-9]{20,100}$/.test(key)) throw new Error("Paste the API key from Daily (Developers → API keys).");
  dailyApi("get", "/rooms?limit=1", null, key);                                     // proves the key works
  pr.setProperty("DAILY_KEY", key); return { on: true };
};

/* ============ Cleaning up the chat ============ */
function dropMessages(p, pick) {
  var gone = rows("Messages").filter(function (x) { return x.project_id === p.id && pick(x); }), ids = {};
  gone.forEach(function (x) { ids[x.id] = 1; });
  rows("Messages").forEach(function (x) { if (x.project_id === p.id && ((x.thread_id && ids[x.thread_id]) || (x.question_id && ids[x.question_id]))) { ids[x.id] = 1; gone.push(x); } });
  gone.forEach(function (x) { parseJson(x.files, []).forEach(function (f) { try { DriveApp.getFileById(f.id).setTrashed(true); } catch (e) {} }); });
  removeWhere("Messages", function (r) { return ids[r.id]; });
  return Object.keys(ids).length;
}
/* Several at once: your own messages (Jesús: any). */
ACTIONS.deleteMessages = function (me, b) {
  var p = needProject(me, b.projectId), want = {}; [].concat(b.ids || []).slice(0, 300).forEach(function (id) { want[String(id)] = 1; });
  var bad = rows("Messages").filter(function (x) { return want[x.id] && x.project_id === p.id && x.author_email !== me.email && me.role !== "admin"; });
  if (bad.length) throw new Error("You can only delete your own messages.");
  return { deleted: dropMessages(p, function (x) { return want[x.id] && seesMsg(me, x); }) };
};
/* Clear a whole conversation: a private chat by either of the two; a project channel only by Jesús. */
ACTIONS.clearChat = function (me, b) {
  var p = needProject(me, b.projectId), ch = String(b.channel || "");
  if (isDm(ch)) { if (!canRead(me, ch)) throw new Error("That isn't your conversation."); }
  else if (me.role !== "admin") throw new Error("Only Jesús can clear a project channel.");
  else if (CHANNELS.indexOf(ch) < 0) throw new Error("Pick a channel.");
  return { deleted: dropMessages(p, function (x) { return chOf(x) === ch; }) };
};

var WIPE_TABLES = ["Messages", "Timeline", "Photos", "Invoices", "Checklist", "Schedule", "ContractLines", "Plans", "Reads"];
function lastWipe(pid) {
  var l = rows("Wipes").filter(function (r) { return r.project_id === pid; }); if (!l.length) return null;
  var last = l[l.length - 1], n = l.filter(function (r) { return r.wipe_id === last.wipe_id && r.part === "0"; }).length;
  return { id: last.wipe_id, at: last.at, items: n };
}
function canCheck(me, it) {
  if (isStaff(me)) return true;
  if (it.assignee) return isAssigned(it, me.email);
  var l = audList(it.aud);
  if (!l.length) return it.owner === "client" && me.role === "client";
  return l.indexOf(myAud(me)) > -1;
}
function isAssigned(c, email) { return !!email && splitIds(c.assignee).indexOf(email) > -1; }
function peopleIndex() { var o = {}; rows("People").forEach(function (x) { o[x.email] = x; }); return o; }
function footOf(email, at, ppl) { if (!email) return null; var x = ppl[email] || {}; return { name: x.name || "Someone", key: keyOf(email), avatar: x.avatar || "", role: x.role || "", at: at || "" }; }
function checkOut(c, me, ppl) {
  var r = parseJson(c.reactions, {}), names = function (l) { return l.map(function (e) { return (ppl[e] || {}).name || "Someone"; }); };
  return { id: c.id, phase: c.phase, item: c.item, owner: c.owner, due: c.due, done: c.done, done_by: c.done_by, done_at: c.done_at, sort: c.sort, aud: audView(me, c.aud), pinned: isTrue(c.pinned),
    assignees: splitIds(c.assignee).map(function (e) { return footOf(e, "", ppl); }), mine: isAssigned(c, me.email), can: canCheck(me, c),
    doneFoot: isTrue(c.done) ? footOf(c.done_email || "", c.done_at, ppl) || { name: c.done_by, at: c.done_at } : null,
    edited: footOf(c.edited_by || c.created_by, c.edited_at, ppl),
    reactions: Object.keys(r).map(function (e) { return { e: e, n: r[e].length, mine: r[e].indexOf(me.email) > -1, who: names(r[e]) }; }),
    notes: typeof ckNotesOut === "function" ? ckNotesOut(me, c.id) : [] };
}
function schedOut(x, team, ppl) {
  var o = { id: x.id, kind: x.kind, title: x.title, start: x.start, end: x.end, phase: x.phase, owner: x.owner, status: x.status, sort: x.sort,
    edited: footOf(x.edited_by, x.edited_at, ppl), req: x.req_by ? Object.assign(footOf(x.req_by, x.req_at, ppl), { note: x.req_note }) : null };
  if (team) o.notes = x.notes;
  return o;
}
/* Pinned things across my projects, for the home dashboard: messages I can read, updates and checklist items tagged for me. */
function pinsFor(me, names, msgs, tl, ck) {
  var out = [], ppl = peopleIndex();
  msgs.forEach(function (m) { if (isTrue(m.pinned) && names[m.project_id] && seesMsg(me, m)) out.push({ kind: "msg", id: m.id, pid: m.project_id, project: names[m.project_id], at: m.at, text: String(m.text).slice(0, 220), author: m.author, akey: keyOf(m.author_email), avatar: (ppl[m.author_email] || {}).avatar || "", channel: chOf(m), dm: isDm(chOf(m)) }); });
  tl.forEach(function (u) { if (isTrue(u.pinned) && names[u.project_id] && audOk(me, u.aud)) out.push({ kind: "update", id: u.id, pid: u.project_id, project: names[u.project_id], at: u.at, text: String(u.text).slice(0, 220), author: u.author, akey: keyOf(u.author_email), avatar: (ppl[u.author_email] || {}).avatar || "", aud: audView(me, u.aud) }); });
  ck.forEach(function (c) { if (isTrue(c.pinned) && names[c.project_id] && (audOk(me, c.aud) || isAssigned(c, me.email))) out.push({ kind: "check", id: c.id, pid: c.project_id, project: names[c.project_id], at: c.edited_at || "", text: c.item, done: isTrue(c.done), aud: audView(me, c.aud), author: (ppl[c.created_by] || {}).name || "", akey: keyOf(c.created_by), avatar: (ppl[c.created_by] || {}).avatar || "" }); });
  return out.sort(function (a, b) { return a.at < b.at ? 1 : -1; }).slice(0, 24);
}
/* Remove many rows at once (rewrites the tab once instead of deleting row by row). */
function removeAll(t, test) {
  var sh = tableSheet(t), all = rows(t), keep = all.filter(function (r) { return !test(r); }), w = colKeys(t).length; delete _ROWS[t];
  if (keep.length === all.length) return;
  if (all.length) sh.getRange(2, 1, all.length, w).clearContent();
  if (keep.length) sh.getRange(2, 1, keep.length, w).setNumberFormat("@").setValues(keep.map(function (r) { return cellsFor(t, r); }));
}
/* ============================ email replies ============================ */

/** Runs every 10 minutes. Imports a client's email reply only when Gmail verified the sender and the thread began with our email. */
function checkEmailReplies() {
  synWatch(Date.now());   // 17-dic: backup for the Synology red alert if the keepWarm trigger isn't installed
  // Look first without holding anything: most runs find nothing new and never block people saving in the portal.
  var seen = {}; rows("EmailImports").forEach(function (r) { seen[r.gmail_id] = 1; });
  var threads = GmailApp.search('subject:"' + CONFIG.TAG + '" newer_than:14d -in:spam -in:trash', 0, 50);
  if (!threads.some(function (th) { return th.getMessages().slice(1).some(function (m) { return !seen[m.getId()]; }); })) return;
  var lock = LockService.getScriptLock(); if (!lock.tryLock(10000)) return;
  OUTBOX = [];
  try {
    _ROWS = {};
    var done = {}; rows("EmailImports").forEach(function (r) { done[r.gmail_id] = 1; });
    var me = normEmail(Session.getEffectiveUser().getEmail()), ours = [me, normEmail(CONFIG.FROM_EMAIL), normEmail(CONFIG.NOTIFY_EMAIL)];
    threads.forEach(function (th) {
      var msgs = th.getMessages(), firstMsg = msgs[0];
      var m = String(firstMsg.getSubject()).match(new RegExp("\\[" + CONFIG.TAG + "-([a-z0-9]+)-([a-z0-9]+)\\]"));
      if (!m || ours.indexOf(senderOf(firstMsg.getFrom())) < 0) return;    // the thread must start with the portal's own email
      var p = findBy("Projects", "id", m[1]), q = findBy("Messages", "id", m[2]);
      if (!p || !q || q.project_id !== p.id || p.status === "archived") return;
      msgs.slice(1).forEach(function (msg) {
        var gid = msg.getId(); if (done[gid]) return;
        var mark = function (result, mid) { insert("EmailImports", { gmail_id: gid, project_id: p.id, message_id: mid || "", at: now(), result: result }); done[gid] = 1; };
        var from = senderOf(msg.getFrom());
        if (!from) return mark("unreadable sender");
        if (ours.indexOf(from) > -1) return mark("ours");
        if (isAutoReply(msg)) return mark("auto-reply");
        if (!verifiedSender(msg, from)) return mark("not verified");
        var person = findPerson(from);
        if (!person || !isTrue(person.active) || !(isTeam(person) || (isOutside(person) && splitIds(person.project_ids).indexOf(p.id) > -1))) return mark("not on this project");   // 17-dic: the team's email replies to a mention land in the chat too
        var text = replyText(msg.getPlainBody()); if (!text) return mark("empty");
        var at = Utilities.formatDate(msg.getDate(), CONFIG.TZ, "yyyy-MM-dd HH:mm");
        // Record the import first, so a failed notice can't make the same reply import again.
        var mid = newId("m"); mark("imported", mid);
        if (q.kind === "question" && q.status === "open") addAnswer(p, q, person.name, from, person.role, text, "email", at, mid);
        else {
          if (!canRead(person, chOf(q))) return mark("not allowed in that channel");   // e.g. a client replying to an architect-only email: never leak it into their channel
          addMessage(p, person, text, "email", at, mid, chOf(q), q.thread_id || q.id);
        }
      });
    });
  } finally { SpreadsheetApp.flush(); lock.releaseLock(); }
  flushMail(); bumpVersion(""); rtFlush();
}

/* "Name <a@b.com>" or "a@b.com" only; anything with extra angle brackets or an @ in the display name is rejected. */
function senderOf(raw) {
  var f = String(raw || "").trim(), mm = f.match(/^(?:"?[^"<>@]*"?\s*)?<([^<>\s@]+@[^<>\s@]+)>$/) || f.match(/^([^<>\s@"]+@[^<>\s@"]+)$/);
  return mm ? normEmail(mm[1]) : "";
}
/* Gmail's own Authentication-Results must show DMARC pass, or DKIM pass signed by the sender's domain. */
function verifiedSender(msg, from) {
  var domain = from.split("@")[1], ar = "";
  try { ar = String(msg.getHeader("Authentication-Results") || ""); } catch (e) {}
  if (!/mx\.google\.com/i.test(ar)) return false;
  var dmarc = new RegExp("dmarc=pass[^;]*header\\.from=" + domain.replace(/\./g, "\\."), "i").test(ar);
  var dkim = new RegExp("dkim=pass[^;]*header\\.(?:i=@|d=)" + domain.replace(/\./g, "\\."), "i").test(ar);
  return dmarc || dkim;
}
function isAutoReply(msg) {
  var h = function (n) { try { return String(msg.getHeader(n) || "").toLowerCase(); } catch (e) { return ""; } };
  var auto = h("Auto-Submitted"), prec = h("Precedence");
  return (auto && auto !== "no") || !!h("X-Autoreply") || !!h("X-Autorespond") || /auto_reply|bulk|junk/.test(prec) ||
    /^(auto(matic)?[ -]?reply|out of (the )?office|autorespuesta|respuesta autom[aá]tica|fuera de la oficina)/i.test(String(msg.getSubject()));
}
function replyText(body) {
  var t = String(body || "").replace(/\r/g, "");
  var cut = t.search(/\n[ \t]*(On [\s\S]{0,300}?wrote:|El [\s\S]{0,300}?escribi[oó]:|-{2,}\s*(Original Message|Mensaje original)|_{8,}|From:\s|De:\s|Sent from my |Enviado desde mi )/i);
  if (cut > -1) t = t.slice(0, cut);
  return t.split("\n").filter(function (l) { return !/^\s*>/.test(l); }).join("\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, 5000);
}

function addAnswer(p, q, name, email, role, text, via, at, id) {
  id = id || newId("m");
  insert("Messages", { id: id, project_id: p.id, at: at || now(), author: name, author_email: email, role: role, kind: "answer", text: text, question_id: q.id, status: "", via: via, channel: "client", thread_id: "", files: "", reactions: "" });
  update("Messages", "id", q.id, { status: "answered" });
  if (role === "client" || role === "architect") notifyJesus(email, name + " answered: " + q.text.slice(0, 60), "<p><b>Question:</b> " + esc(q.text) + "</p><p><b>Answer:</b> " + nl2br(esc(text)) + "</p><p style='color:#666'>" + esc(p.name) + " · via " + via + "</p>" + button("Open the portal", deep(p.id, "messages", "client")));
  return id;
}
function addMessage(p, person, text, via, at, id, channel, threadId) {
  id = id || newId("m");
  insert("Messages", { id: id, project_id: p.id, at: at || now(), author: person.name, author_email: person.email, role: person.role, kind: "message", text: text, question_id: "", status: "", via: via,
    channel: channel || "client", thread_id: threadId || "", files: "", reactions: "" });
  notifyJesus(person.email, "New message from " + person.name + " · " + p.name, "<p>" + nl2br(esc(text)) + "</p>" + button("Open the portal", deep(p.id, "messages", channel || "client")));
  return id;
}

/* ============================ setup ============================ */

/** Run once from the editor. Creates the database sheet, the Drive folder, Jesús as admin and the 10-minute email check. */
function setup() {
  var book = ss();
  if (book.getSpreadsheetTimeZone() !== CONFIG.TZ) book.setSpreadsheetTimeZone(CONFIG.TZ);
  Object.keys(TABLES).forEach(function (t) { tableSheet(t); });
  var blank = book.getSheetByName("Sheet1"); if (blank && book.getSheets().length > 1 && blank.getLastRow() === 0) book.deleteSheet(blank);
  var folder = rootFolder();
  try { DriveApp.getFileById(book.getId()).moveTo(folder); } catch (e) {}
  if (!findPerson(CONFIG.NOTIFY_EMAIL)) insert("People", { email: normEmail(CONFIG.NOTIFY_EMAIL), name: "Jesús Toto", role: "admin", project_ids: "", active: "yes", created_at: now() });
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === "checkEmailReplies") ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger("checkEmailReplies").timeBased().everyMinutes(10).create();
  Logger.log("Ready. Database: " + book.getUrl());
}
/** Add or update a project manager from the editor: addStaff("Name", "email@…") */
function addStaff(name, email) {
  var e = normEmail(email), p = findPerson(e);
  if (p) update("People", "email", e, { name: name || p.name, role: p.role === "admin" ? "admin" : "staff", active: "yes" });
  else insert("People", { email: e, name: name, role: "staff", project_ids: "", active: "yes", created_at: now() });
}

/* ============================ files ============================ */

function savePhotos(me, p, list, caption, updateId) {
  if (list.length > 12) throw new Error("Up to 12 photos at a time.");
  return list.map(function (ph) {
    var fid = saveFile(p, ph, ph.name || "photo.jpg", true), id = newId("f");
    insert("Photos", { id: id, project_id: p.id, file_id: fid, caption: clean(ph.caption || caption, 300), at: now(), author: me.name, update_id: updateId });
    if (!p.cover_file_id) { update("Projects", "id", p.id, { cover_file_id: fid }); p.cover_file_id = fid; }
    return id;
  });
}
function saveFile(p, f, name, image) {
  var mime = String(f.mime || "");
  if (image ? !/^image\/(jpeg|png|webp)$/.test(mime) : mime !== "application/pdf") throw new Error(image ? "Photos must be JPG, PNG or WebP." : "Invoices must be PDF.");
  var bytes = Utilities.base64Decode(String(f.data).replace(/^data:[^,]+,/, ""));
  if (bytes.length > 15 * 1024 * 1024) throw new Error("That file is too big (15 MB max).");
  var file = projectFolder(p).createFile(Utilities.newBlob(bytes, mime, String(name).slice(0, 120)));
  // Viewable by link so the portal can show it; the ID is long and unguessable and only appears inside the portal.
  try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); }
  catch (e) { if (MAIL_NOTICES) MAIL_NOTICES.push("Saved, but Google Workspace blocked link sharing, so it may not show in the portal."); }
  return file.getId();
}
function projectFolder(p) {
  try { if (p.folder_id) { var f = DriveApp.getFolderById(p.folder_id); if (!f.isTrashed()) return f; } } catch (e) {}
  var nf = rootFolder().createFolder(p.name + " · " + p.id);              // the folder was deleted: make a new one
  update("Projects", "id", p.id, { folder_id: nf.getId() }); p.folder_id = nf.getId();
  return nf;
}
/* The root folder is created once and remembered by ID (never looked up by name, which anyone could copy). */
function rootFolder() {
  var props = PropertiesService.getScriptProperties(), id = props.getProperty("ROOT_FOLDER_ID");
  try { if (id) { var f = DriveApp.getFolderById(id); if (!f.isTrashed()) return f; } } catch (e) {}
  var nf = DriveApp.createFolder(CONFIG.ROOT_FOLDER); props.setProperty("ROOT_FOLDER_ID", nf.getId()); return nf;
}

/* ============================ shaping ============================ */

function summary(p, inv, msgs, tl, me, lines, reads) {
  var mine = function (list) { return list.filter(function (r) { return r.project_id === p.id; }); };
  var invs = mine(inv).filter(function (i) { return i.status !== "void" && i.status !== "draft"; });
  var last = mine(tl).slice(-1)[0];
  return Object.assign(projectOut(p), {
    balance: invs.filter(function (i) { return i.status !== "paid"; }).reduce(function (a, i) { return a + num(i.amount) - num(i.retainage); }, 0),
    openQuestions: mine(msgs).filter(function (m) { return m.kind === "question" && m.status === "open"; }).length,
    lastUpdate: last ? last.at : "",
    money: moneyOf(p, mine(inv), mine(lines || [])),
    unread: me ? unreadOf(me, mine(msgs), reads || {}) : 0
  });
}
function contractDocOut(p) { return p.contract_file_id ? { name: p.contract_name || "Contract.pdf", at: p.contract_at || "", by: p.contract_by || "" } : null; }
function projectOut(p) {
  return { id: p.id, name: p.name, client_name: p.client_name, address: p.address, city: p.city, phase: p.phase, progress: Number(p.progress || 0),
    start_date: p.start_date, target_date: p.target_date, summary: p.summary, status: p.status, cover: p.cover_file_id ? img(p.cover_file_id, 1200) : "",
    retainage_pct: num(p.retainage_pct), lat: p.lat ? num(p.lat) : null, lon: p.lon ? num(p.lon) : null,
    billing_aud: billAud(p.billing_aud), architect_name: p.architect_name || "", architect_logo: p.architect_logo ? img(p.architect_logo, 400) : "" };
}
function photoOut(ph) { return { id: ph.id, file_id: ph.file_id, thumb: img(ph.file_id, 600), full: img(ph.file_id, 2000), caption: ph.caption, at: ph.at, author: ph.author, update_id: ph.update_id }; }
function invoiceOut(i, staff, ppl) {
  var st = i.status; if (st === "sent" && i.due && i.due < today()) st = "overdue";
  var lines = {}; try { lines = i.lines ? JSON.parse(String(i.lines).replace(/^'/, "")) : {}; } catch (e) {}
  var o = { id: i.id, number: i.number, title: i.title, amount: num(i.amount), retainage: num(i.retainage), lines: lines, issued: i.issued, due: i.due, status: st, paid_date: i.paid_date,
    pdf: i.pdf_file_id ? "https://drive.google.com/file/d/" + i.pdf_file_id + "/view" : "", pay_url: i.pay_url,
    cert: i.cert_status ? { status: i.cert_status, amount: i.cert_amount === "" || i.cert_amount == null ? null : num(i.cert_amount), by: i.cert_by || "", at: i.cert_at || "", note: i.cert_note || "" } : null };
  if (staff) {                                                           // internal notes and who made it stay with the team
    o.notes = i.notes; ppl = ppl || {};
    o.created_by = (ppl[i.created_by] || {}).name || ""; o.created_at = i.created_at || ""; o.cby_key = i.created_by ? keyOf(i.created_by) : ""; o.cby_avatar = (ppl[i.created_by] || {}).avatar || "";
    o.updated_by = (ppl[i.updated_by] || {}).name || ""; o.updated_at = i.updated_at || ""; o.qb_id = i.qb_id || "";
    o.qb_made = isTrue(i.qb_made);
    o.history = rows("QbLog").filter(function (l) { return l.txn_type === "Invoice" && l.txn_id === i.id; }).slice(-25).reverse()
      .map(function (l) { return { at: l.at, by: (ppl[l.by] || {}).name || l.by, what: l.after }; });
  }
  return o;
}
/* Clients and architects see the base contract and change orders that aren't rejected; team notes stay with the team. */
function contractOut(list, p, staff) {
  return { retainage_pct: num(p.retainage_pct), lines: list.filter(function (l) { return staff || (l.status !== "rejected" && l.status !== "draft"); })
    .sort(function (a, c) { return a.kind !== c.kind ? (a.kind === "base" ? -1 : 1) : Number(a.sort || 0) - Number(c.sort || 0); })
    .map(function (l) { var o = { id: l.id, kind: l.kind, number: l.number, title: l.title, amount: num(l.amount), status: l.status, date: l.date }; if (staff) o.notes = l.notes;
      if (l.signed_name) { o.signed_name = l.signed_name; o.signed_at = l.signed_at; o.signed_ok = l.signed_hash === coHash(l); }      // signed_ok false = edited after it was signed
      if (staff && l.declined_reason) o.declined_reason = l.declined_reason;
      return o; }) };
}
/* What the client signs: number, title and amount. If the office edits any of them later, the signature no longer matches. */
function coHash(l) { return sha([l.number || "", l.title || "", String(cents(l.amount))].join("|")).slice(0, 12);
}
function billedOn(pid, lineId) {
  return rows("Invoices").some(function (i) { if (i.project_id !== pid || i.status === "void" || !i.lines) return false; try { return !!JSON.parse(String(i.lines).replace(/^'/, ""))[lineId]; } catch (e) { return false; } });
}
/* ---- chat ---- */
function messagesOut(list, me) {
  var staff = isStaff(me), names = {}, av = {};
  rows("People").forEach(function (x) { names[x.email] = x.name; av[x.email] = x.avatar || ""; });
  return list.filter(function (m) { return seesMsg(me, m); }).map(function (m) {
    var r = parseJson(m.reactions, {});
    var o = { id: m.id, at: m.at, author: m.author, role: m.role, kind: m.kind, text: m.text, question_id: m.question_id, status: m.status, via: m.via,
      channel: chOf(m), thread_id: m.thread_id || "", ref: m.ref || "", mine: m.author_email === me.email, mention: mentions(m.text, me.name), avatar: av[m.author_email] || "", akey: keyOf(m.author_email), pinned: isTrue(m.pinned),
      files: parseJson(m.files, []).map(function (f) { return { id: f.id, name: f.name, mime: f.mime, thumb: /^image\//.test(f.mime) ? img(f.id, 600) : "", full: /^image\//.test(f.mime) ? img(f.id, 2000) : "", url: "https://drive.google.com/file/d/" + f.id + "/view" }; }),
      reactions: Object.keys(r).map(function (e) { return { e: e, n: r[e].length, mine: r[e].indexOf(me.email) > -1, who: r[e].map(function (x) { return names[x] || "Someone"; }) }; }) };
    if (staff) o.author_email = m.author_email;                                  // clients never receive other people's email addresses
    return o;
  });
}
/* Events: things that happened (an invoice was sent, a to-do was added) show up in #client as colored cards. They never email anyone. */
function postEvent(p, me, type, action, detail, ref, channel) {
  var eid = newId("m");
  insert("Messages", { id: eid, project_id: p.id, at: now(), author: me.name, author_email: me.email, role: me.role, kind: "event", text: (action + (detail ? "\n" + detail : "")).slice(0, 600),
    question_id: "", status: type, via: "portal", channel: channel || "client", thread_id: "", files: "", reactions: "", ref: ref || "" });
  try { rtMessage(p, findBy("Messages", "id", eid)); } catch (e) {}
}
function coEvent(p, me, line, id, verb) {
  postEvent(p, me, "change", verb + " change order" + (line.number ? " " + line.number : ""), line.title + " · " + (num(line.amount) < 0 ? "−$" + money(-num(line.amount)) : "+$" + money(line.amount)), "co:" + id, billChannel(p));
}
function planVisible(d, me) { return isTeam(me) || (d.visible === "all") || (d.visible === "architect" && me.role === "architect"); }
function plansOut(list, me) {
  var cutoff = Utilities.formatDate(new Date(Date.now() - 864e5), CONFIG.TZ, "yyyy-MM-dd HH:mm");
  return list.filter(function (d) { return planVisible(d, me) && (d.status === "ready" || (isStaff(me) && d.at > cutoff)); }).map(function (d) {
    return { id: d.id, set: d.set, rev: d.rev, date: d.date, notes: d.notes, visible: d.visible, status: d.status, by: d.by, at: d.at,
      pdf: d.pdf_file_id ? "https://drive.google.com/file/d/" + d.pdf_file_id + "/view" : "",
      sheets: parseJson(d.sheets, []).map(function (x) { return Object.assign({}, x, { thumb: img(x.img, 600), full: img(x.img, 2400) }); }) };
  });
}
var _KEYS = {};
function keyOf(email) { return email ? (_KEYS[email] = _KEYS[email] || pkey(email)) : ""; }
function avatarsByEmail() { var o = {}; rows("People").forEach(function (x) { o[x.email] = x.avatar || ""; }); return o; }
/* Someone counts as "in the portal" only if their access is on and they're on the team or on a live project. */
function liveProjectIds() { var ids = {}; rows("Projects").forEach(function (p) { if (p.status !== "deleted") ids[p.id] = 1; }); return ids; }
function inPortal(x, live) { return isTrue(x.active) && (isTeam(x) || isSetter(x) || splitIds(x.project_ids).some(function (id) { return live[id]; })); }
function purgePerson(person) {
  var c = CacheService.getScriptCache();
  rows("Sessions").forEach(function (sn) { if (sn.email === person.email) c.remove("sess:" + sn.token_hash); });
  c.remove("pres:" + pkey(person.email));
  removeWhere("Sessions", function (r) { return r.email === person.email; });
  removeWhere("People", function (r) { return r.email === person.email; });
}
/* Leftovers from older versions: people whose access was turned off, or who have no project at all and aren't on the team. */
function purgeOrphans() {
  rows("People").filter(function (x) { return x.role !== "admin" && (!isTrue(x.active) || (!isTeam(x) && !isSetter(x) && !splitIds(x.project_ids).length)); }).forEach(purgePerson);
}
function membersOf(p) { return rows("People").filter(function (x) { return isTrue(x.active) && (isStaff(x) || splitIds(x.project_ids).indexOf(p.id) > -1); }); }
function mentions(text, name) { return !!name && String(text || "").toLowerCase().indexOf("@" + String(name).toLowerCase()) > -1; }
/* "@Full Name" emails that person if they can see the channel (and didn't already get the message by email). */
function notifyMentions(p, me, text, channel, emailed, important, mid) {
  if (String(text).indexOf("@") < 0) return;
  membersOf(p).forEach(function (x) {
    if (x.email === me.email || emailed[x.email] || !mentions(text, x.name) || channelsFor(x).indexOf(channel) < 0) return;
    if (!important && isLive(x.email)) return;                                   // they're in the portal: they see it live
    try { if (MailApp.getRemainingDailyQuota() < CONFIG.MAIL_RESERVE) return; } catch (e) {}
    safeMail(function () { sendMail(x.email, me.name + " mentioned you · " + p.name + " #" + channel + (mid ? " " + tag(p.id, mid) : ""), mailHead(p.name, me.name + " mentioned you in #" + channel) + mailChat(me.name, channel, text, "") + button("Open the chat", deep(p.id, "messages", channel)) + mailWhere(!!mid)); }, "");
  });
}
function saveAttachments(p, list) {
  if (list.length > 5) throw new Error("Up to 5 files at a time.");
  return list.map(function (f) {
    var mime = String(f.mime || "");
    if (!/^image\/(jpeg|png|webp)$/.test(mime) && mime !== "application/pdf") throw new Error("Attach photos (JPG, PNG) or PDFs.");
    var name = clean(f.name, 120) || "file";
    return { id: saveFile(p, f, name, /^image\//.test(mime)), name: name, mime: mime };
  });
}
function readsAll(me) { var o = {}; rows("Reads").forEach(function (r) { if (r.email === me.email) o[r.project_id + "|" + r.channel] = r.at; }); return o; }
function readsFor(me, pid) { var all = readsAll(me), o = {}; Object.keys(all).forEach(function (k) { var i = k.indexOf("|"); if (k.slice(0, i) === pid) o[k.slice(i + 1)] = all[k]; }); return o; }
function markReadNow(me, pid, ch, last) {
  last = /^[A-Za-z0-9_-]{1,40}$/.test(String(last || "")) ? String(last) : "";
  var list = rows("Reads"), at = now(), h, done = false;
  for (var i = 0; i < list.length; i++) if (list[i].email === me.email && list[i].project_id === pid && list[i].channel === ch) {
    var sh = tableSheet("Reads"); h = colKeys("Reads"); sh.getRange(i + 2, h.indexOf("at") + 1).setValue(at); list[i].at = at;
    if (last) { sh.getRange(i + 2, h.indexOf("last_id") + 1).setValue(last); list[i].last_id = last; }
    done = true; break;
  }
  if (!done) insert("Reads", { email: me.email, project_id: pid, channel: ch, at: at, last_id: last });
  readTell(me, pid, ch, at, last);
}
/* Read receipts: the others in that conversation learn how far you've read (live, and from the cache on the next tick). */
function readTell(me, pid, ch, at, last) {
  var mk = pkey(me.email), r = { k: mk, n: first(me.name), at: at, last: last || "" };
  try { var c = CacheService.getScriptCache(), key = "rd:" + pid + ":" + ch, o = JSON.parse(c.get(key) || "{}"); o[mk] = r; c.put(key, JSON.stringify(o), 21600); } catch (e) {}
  try { if (!rtOn()) return; var p = findBy("Projects", "id", pid); if (!p) return;
    membersOf(p).forEach(function (x) { if (x.email !== me.email && canRead(x, ch)) rtQueue("rt/u/" + rtUser(x.email) + "/rd", "put", { pid: pid, ch: ch, r: r, ts: Date.now() }); }); } catch (e) {}
}
/* How far everyone else has read, per conversation you're in (no email addresses: just a key and a first name). */
function seenFor(me, p) {
  var byEmail = {}, out = {}; membersOf(p).forEach(function (x) { byEmail[x.email] = x; });
  rows("Reads").forEach(function (r) {
    if (r.project_id !== p.id || r.email === me.email) return; var x = byEmail[r.email];
    if (!x || !canRead(me, r.channel) || !canRead(x, r.channel)) return;
    (out[r.channel] = out[r.channel] || []).push({ k: pkey(x.email), n: first(x.name), at: r.at, last: r.last_id || "" });
  });
  return out;
}
function unreadOf(me, msgs, reads) {
  return msgs.filter(function (m) { var c = chOf(m); return seesMsg(me, m) && m.author_email !== me.email && m.at > (reads[m.project_id + "|" + c] || ""); }).length;
}
/* What a project needs from the client soon: open to-dos, dates in the next 14 days, invoices due. Feeds the notification bell. */
function needsOf(p, ck, sc, inv, me) {
  var t = today(), lim = Utilities.formatDate(new Date(Date.now() + 14 * 864e5), CONFIG.TZ, "yyyy-MM-dd");
  return {
    // Things assigned to me by name (any role): they show up in my alerts and my to-dos.
    asks: typeof ckAsksFor === "function" ? ckAsksFor(me, p, ck) : [],
    mine: me ? ck.filter(function (c) { return c.project_id === p.id && isAssigned(c, me.email) && !isTrue(c.done); }).map(function (c) { return { id: c.id, item: c.item, due: c.due, aud: audView(me, c.aud), by: c.created_by }; }).slice(0, 12) : [],
    todos: ck.filter(function (c) { return c.project_id === p.id && c.owner === "client" && !isTrue(c.done); }).map(function (c) { return { id: c.id, item: c.item, due: c.due }; }).slice(0, 8),
    dates: sc.filter(function (x) { return x.project_id === p.id && x.kind !== "task" && x.status !== "done" && x.start >= t && x.start <= lim; })
      .sort(function (a, c) { return a.start < c.start ? -1 : 1; }).map(function (x) { return { id: x.id, kind: x.kind, title: x.title, start: x.start, owner: x.owner }; }).slice(0, 6),
    invoices: inv.filter(function (i) { return i.project_id === p.id && i.status === "sent"; }).map(function (i) { return { id: i.id, number: i.number, due: i.due, amount: cents(num(i.amount) - num(i.retainage)), overdue: !!(i.due && i.due < t) }; })
  };
}
/* ---- money: the same math as the Contract & billing tab ---- */
function moneyOf(p, inv, lines) {
  var total = 0; lines.forEach(function (l) { if (l.kind === "base" || l.status === "approved") total += num(l.amount); });
  var billed = 0, held = 0, paid = 0, waiting = 0, overdue = 0, t = today();
  inv.forEach(function (i) {
    if (i.status === "void" || i.status === "draft") return;
    var a = num(i.amount), r = num(i.retainage); billed += a; held += r;
    if (i.status === "paid") paid += a - r; else { waiting += a - r; if (i.due && i.due < t) overdue += a - r; }
  });
  return { total: cents(total), billed: cents(billed), held: cents(held), paid: cents(paid), waiting: cents(waiting), overdue: cents(overdue), left: cents(total - billed) };
}
function parseJson(v, dflt) { if (!v) return dflt; try { return JSON.parse(String(v).replace(/^'/, "")); } catch (e) { return dflt; } }
function img(id, w) { return "https://drive.google.com/thumbnail?id=" + encodeURIComponent(id) + "&sz=w" + w; }

/* ============================ email ============================ */

var MAIL_NOTICES = null, OUTBOX = null;
function flushMail() {
  var box = OUTBOX || []; OUTBOX = null;
  box.forEach(function (m) { try { sendMailNow(m.to, m.subject, m.html); } catch (e) { if (MAIL_NOTICES && m.notice !== "") MAIL_NOTICES.push(m.notice || "Saved, but an email couldn't be sent."); } });
}
/* Data is already saved when mail goes out, so a mail failure becomes a notice, never an error that suggests nothing happened. */
function safeMail(fn, notice) { try { fn(); } catch (e) { if (MAIL_NOTICES && notice) MAIL_NOTICES.push(notice); } }
function notifyJesus(fromEmail, subject, html) {
  var cache = CacheService.getScriptCache(), k = "notice:" + normEmail(fromEmail), n = Number(cache.get(k) || 0);
  if (n >= CONFIG.NOTICES_PER_HOUR) return;                                // still saved in the portal, just no extra email
  try { if (MailApp.getRemainingDailyQuota() < CONFIG.MAIL_RESERVE) return; } catch (e) {}
  cache.put(k, String(n + 1), 3600);
  safeMail(function () { sendMail(CONFIG.NOTIFY_EMAIL, subject, html); }, "");
}
/* ============ Reminders to clients and architects (Jesús, 9-dic) ============
   «maybe the portal reminds him of open items.. or decisions we need automatically to check off or comment».
   Mondays 8 am: one email per person per project with what's open for them (to-dos assigned to them, the client's to-dos, the client's open questions).
   2 days before a to-do's due date: one nudge. Nothing open = no email. Sent as Blue Sierra (info@), never signed by a person.
   Off until the Script Property REMINDERS_ON is "yes" (Jesús sees the email first). */
function remindersOn() { return cfgProps().getProperty("REMINDERS_ON") === "yes"; }
function openForPerson(x, p, list, msgs) {
  var todos = list.filter(function (c) {
    if (c.project_id !== p.id || isTrue(c.done)) return false;
    if (c.assignee) return isAssigned(c, x.email);
    return x.role === "client" && c.owner === "client" && audOk(x, c.aud);
  });
  var qs = x.role === "client" ? msgs.filter(function (m) { return m.project_id === p.id && m.kind === "question" && m.status === "open"; }) : [];
  return { todos: todos, qs: qs };
}
function reminderHtml(x, p, o, nudge) {
  var link = function (lbl) { return "<a href='" + CONFIG.PORTAL_URL + deep(p.id, "overview") + "' style='color:#111'>" + lbl + "</a>"; };
  var li = o.todos.map(function (c) { return "<li style='margin:0 0 10px'><b>" + esc(c.item) + "</b>" + (c.due ? " <span style='color:#888'>· due " + esc(c.due) + "</span>" : "") + "<br><span style='font-size:13px'>" + link("✓ Mark done") + " &nbsp;·&nbsp; " + link("💬 Comment") + "</span></li>"; }).join("") +
    o.qs.map(function (q) { return "<li style='margin:0 0 10px'><b>Question:</b> " + esc(String(q.text || "").slice(0, 300)) + "<br><span style='font-size:13px'>" + link("💬 Answer") + "</span></li>"; }).join("");
  return "<p>Hi " + esc(first(x.name)) + ",</p><p>" + (nudge ? "A quick reminder: this is due in 2 days on <b>" + esc(p.name) + "</b>." : "Here's what Blue Sierra needs from you on <b>" + esc(p.name) + "</b>:") + "</p><ul style='padding-left:18px'>" + li + "</ul>" + button("Open the portal", deep(p.id, "overview"));
}
function remindersTick(force) {
  if (!force && !remindersOn()) return { off: true };
  var tz = CONFIG.TZ, d0 = new Date(), today = Utilities.formatDate(d0, tz, "yyyy-MM-dd"), in2 = Utilities.formatDate(new Date(d0.getTime() + 2 * 864e5), tz, "yyyy-MM-dd");
  var props = PropertiesService.getScriptProperties(), weekly = Utilities.formatDate(d0, tz, "u") === "1" && Number(Utilities.formatDate(d0, tz, "H")) >= 8 && props.getProperty("REM_WEEK") !== today;
  var list = rows("Checklist"), msgs = rows("Messages"), projects = {}, sent = 0;
  rows("Projects").forEach(function (p) { projects[p.id] = p; });
  rows("People").filter(function (x) { return isOutside(x) && isTrue(x.active) && x.email; }).forEach(function (x) {
    splitIds(x.project_ids).forEach(function (pid) {
      var p = projects[pid]; if (!p) return;
      var o = openForPerson(x, p, list, msgs);
      if (weekly && (o.todos.length || o.qs.length)) { safeMail(function () { sendMailNow(x.email, "What we need from you · " + p.name, reminderHtml(x, p, o, false)); sent++; }, ""); }
      o.todos.filter(function (c) { return c.due === in2; }).forEach(function (c) {
        var k = "REM_DUE:" + c.id + ":" + x.email; if (props.getProperty(k)) return;
        safeMail(function () { sendMailNow(x.email, "Due in 2 days · " + p.name, reminderHtml(x, p, { todos: [c], qs: [] }, true)); props.setProperty(k, today); sent++; }, "");
      });
    });
  });
  if (weekly) props.setProperty("REM_WEEK", today);
  return { sent: sent, weekly: weekly };
}
/* 16-dic (audit): invoices and change orders to sign carry amounts; they go only to outside people who can see billing on
   this job (canBill: the client; the architect only when the job's billing includes «architect»). */
function emailBillers(p, subject, html) {
  rows("People").filter(function (x) { return isOutside(x) && isTrue(x.active) && splitIds(x.project_ids).indexOf(p.id) > -1 && canBill(x, p); })
    .forEach(function (x) { sendMail(x.email, subject, "<p>Hi " + esc(first(x.name)) + ",</p>" + html); });
}
function emailClients(p, subject, html) {
  rows("People").filter(function (x) { return isOutside(x) && isTrue(x.active) && splitIds(x.project_ids).indexOf(p.id) > -1; })
    .forEach(function (x) { sendMail(x.email, subject, "<p>Hi " + esc(first(x.name)) + ",</p>" + html); });
}
/* Send from info@ when Gmail lets this account send as it; otherwise from the account itself (nothing breaks). */
function fromAddress() {
  var c = CacheService.getScriptCache(), k = "from-alias", v = c.get(k);
  if (v == null) { try { v = GmailApp.getAliases().map(normEmail).indexOf(normEmail(CONFIG.FROM_EMAIL)) > -1 ? CONFIG.FROM_EMAIL : ""; } catch (e) { v = ""; } c.put(k, v, 3600); }
  return v;
}
function sendMail(to, subject, html, notice) {
  if (OUTBOX) { OUTBOX.push({ to: to, subject: subject, html: html, notice: notice }); return; }   // during a request: send once the lock is free
  sendMailNow(to, subject, html);
}
function sendMailNow(to, subject, html) {
  var from = fromAddress();
  GmailApp.sendEmail(to, subject, html.replace(/<[^>]+>/g, " "), { from: from || undefined, name: CONFIG.COMPANY, htmlBody: mailShell(html) });
}
/* 17-dic (Jesús): every portal email looks like the portal, comes from the portal (info@, "Blue Sierra Construction"), never from Jesús,
   says where to answer, and ends with "Powered by Plasco". Tables and inline styles only, so Gmail, Outlook and iPhone Mail draw it the same. */
var MAIL_FONT = "font-family:-apple-system,BlinkMacSystemFont,Helvetica,Arial,sans-serif;";
var MAIL_IMG = "https://planscope.github.io/bluesierra-academy/email/";   // PNG logos: Gmail and Outlook don't show SVG
function mailShell(html) {
  var F = MAIL_FONT, plas = CONFIG.PORTAL_URL + "#plasco&src=email";
  return "<div style='background:#F7F6F1;padding:28px 12px 32px;" + F + "'>" +
    "<table role='presentation' width='100%' cellpadding='0' cellspacing='0' style='max-width:600px;margin:0 auto;border-collapse:separate;border-spacing:0'>" +
    // Blue Sierra on black, like the top of the portal
    "<tr><td style='background:#10100F;border-radius:18px 18px 0 0;padding:22px 26px 20px'>" +
      "<a href='" + CONFIG.PORTAL_URL + "' style='text-decoration:none'><img src='" + MAIL_IMG + "bs-logo-white.png' width='150' height='19' alt='Blue Sierra' style='display:block;border:0;width:150px;height:19px'></a></td></tr>" +
    "<tr><td style='background:#80DFFF;height:3px;line-height:3px;font-size:0'>&nbsp;</td></tr>" +
    "<tr><td style='background:#FFFFFD;border:1px solid #E8E6DF;border-top:0;border-radius:0 0 18px 18px;padding:28px 26px 26px;" + F + "font-size:15px;line-height:1.55;color:#141413'>" + html + "</td></tr>" +
    // Powered by Plasco, nothing else
    "<tr><td align='center' style='padding:22px 0 0'><a href='" + plas + "' style='text-decoration:none;color:#8C877F'>" +
      "<table role='presentation' cellpadding='0' cellspacing='0' align='center'><tr>" +
      "<td style='" + F + "font-size:11px;letter-spacing:.14em;color:#8C877F;padding-right:8px;vertical-align:middle'>POWERED BY</td>" +
      "<td style='vertical-align:middle'><img src='" + MAIL_IMG + "plasco-logo-dark.png' width='74' height='16' alt='Plasco' style='display:block;border:0;width:74px;height:16px'></td></tr></table></a></td></tr>" +   // #576: every portal email carries it
    "</table></div>";
}
/* The top of each email: project, then what happened in one line. */
function mailHead(project, line) {
  return "<p style='" + MAIL_FONT + "margin:0 0 6px;font-size:12px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:#8C877F'>" + esc(project) + "</p>" +
    "<p style='" + MAIL_FONT + "margin:0;font-size:22px;font-weight:700;line-height:1.25;letter-spacing:-.01em;color:#141413'>" + esc(line) + "</p>";
}
/* One chat message drawn like the portal: initials, name, channel, and @mentions in gold. */
function mailChat(name, channel, text, when) {
  var ini = String(name || "?").split(/\s+/).map(function (w) { return w.charAt(0); }).join("").slice(0, 2).toUpperCase();
  var body = nl2br(esc(text)).replace(/(^|[\s(>])@([A-ZÁÉÍÓÚÑ][\wÁÉÍÓÚÑáéíóúñ.'-]*(?: [A-ZÁÉÍÓÚÑ][\wÁÉÍÓÚÑáéíóúñ.'-]*)?)/g, "$1<span style='background:#F6E7BF;color:#6B4E00;border-radius:4px;padding:0 3px;font-weight:600'>@$2</span>");
  return "<table role='presentation' width='100%' cellpadding='0' cellspacing='0' style='margin:20px 0 22px;background:#F7F6F1;border-radius:14px'><tr>" +
    "<td width='46' valign='top' style='padding:16px 0 16px 16px'><div style='" + MAIL_FONT + "width:34px;height:34px;border-radius:17px;background:#10100F;color:#fff;font-size:12px;font-weight:700;line-height:34px;text-align:center'>" + esc(ini) + "</div></td>" +
    "<td valign='top' style='" + MAIL_FONT + "padding:15px 18px 16px 12px;font-size:15px;line-height:1.55;color:#141413'>" +
      "<div style='font-size:13px;color:#8C877F;margin-bottom:4px'><b style='color:#141413;font-size:14px'>" + esc(name) + "</b>" + (channel ? " &nbsp;<span style='color:#8C877F'>#" + esc(channel) + "</span>" : "") + (when ? " &nbsp;·&nbsp; " + esc(when) : "") + "</div>" +
      body + "</td></tr></table>";
}
/* The line under every button: where to answer, said plainly. */
function mailWhere(byEmail) {
  return "<p style='" + MAIL_FONT + "margin:16px 0 0;font-size:13px;color:#8C877F'>" + (byEmail ? "Or just reply to this email. It goes straight into the chat." : "Answer in the portal so the whole project sees it.") + "</p>";
}
/* Email buttons open the portal right where the thing is: a chat, a private conversation, an invoice, an update. */
function deep(pid, tab, ch) { return "#p=" + encodeURIComponent(pid) + (tab ? "&t=" + tab : "") + (ch ? "&c=" + encodeURIComponent(ch) : ""); }
function button(label, hash) { return "<table role='presentation' cellpadding='0' cellspacing='0' style='margin:4px 0 0'><tr><td style='background:#80DFFF;border-radius:999px'><a href='" + CONFIG.PORTAL_URL + (hash || "") + "' style='" + MAIL_FONT + "display:inline-block;color:#10100F;padding:13px 26px;border-radius:999px;text-decoration:none;font-weight:700;font-size:15px'>" + esc(label) + " &rarr;</a></td></tr></table>"; }
function tag(pid, mid) { return "[" + CONFIG.TAG + "-" + pid + "-" + mid + "]"; }

/* ============================ tiny sheet "database" ============================ */

var _BOOK = null;
function ss() {
  if (_BOOK) return _BOOK;
  var props = PropertiesService.getScriptProperties(), id = props.getProperty("PORTAL_SHEET_ID");
  if (id) { try { return (_BOOK = SpreadsheetApp.openById(id)); } catch (e) { throw new Error("The portal database sheet is missing. Run setup() again."); } }
  _BOOK = SpreadsheetApp.create(CONFIG.DB_NAME); props.setProperty("PORTAL_SHEET_ID", _BOOK.getId());
  return _BOOK;
}
/* Every tab keeps its header row and stores everything as plain text, so Sheets never turns ids, amounts or dates into something else. */
var _ROWS = {}, _SHEETS = {};
/* Settings kept in Script Properties are read once per request (each read is a slow call to Google; the clock used to make hundreds). */
var _CFG = {};
function cfgMemo(k, fn) { return k in _CFG ? _CFG[k] : (_CFG[k] = fn()); }
/* All the settings in one call, for the settings readers above. */
function cfgProps() { var all = cfgMemo("_all", function () { return PropertiesService.getScriptProperties().getProperties() || {}; }); return { getProperty: function (k) { return k in all ? all[k] : null; } }; }
function prefetch(tables) {
  var need = tables.filter(function (t, i) { return !_ROWS[t] && tables.indexOf(t) === i && TABLES[t]; }); if (!need.length) return;
  var id = PropertiesService.getScriptProperties().getProperty("PORTAL_SHEET_ID"); if (!id) return;
  try {
    var res = Sheets.Spreadsheets.Values.batchGet(id, { ranges: need.map(function (t) { return "'" + t + "'!A1:AZ"; }), valueRenderOption: "FORMATTED_VALUE" });
    (res.valueRanges || []).forEach(function (vr, i) {
      var t = need[i], v = vr.values || [], out = [];
      if (!v.length) return;                               // empty tab: let tableSheet() label it on first use
      setCols(t, v[0]);
      for (var r = 1; r < v.length; r++) out.push(rowFromCells(t, v[r]));
      _ROWS[t] = out;
    });
  } catch (e) { /* a tab may not exist yet: the normal one-by-one reads still work */ }
}
/* Every tab is read and written by the NAMES in its own header row, never by position (27-nov: one column added in the
   wrong place shifted every People column and the crew couldn't log in by phone). TABLES[t] says which columns must
   exist; the tab keeps its own order. A blank, repeated or unknown header keeps its cells untouched. */
var _KEYAT = {};
function setCols(t, hdr) {
  var want = TABLES[t] || [], seen = {};
  _KEYAT[t] = (hdr || []).map(function (x) { var n = String(x == null ? "" : x).trim(); if (!n || seen[n] || want.indexOf(n) < 0) return null; seen[n] = 1; return n; });
  return _KEYAT[t];
}
function colKeys(t) { if (!_KEYAT[t] || !_SHEETS[t]) tableSheet(t); return _KEYAT[t]; }
function rowFromCells(t, cells, conv) {
  var keys = _KEYAT[t] || [], o = {}, x = null;
  TABLES[t].forEach(function (k) { o[k] = ""; });
  for (var c = 0; c < keys.length; c++) {
    var v = cells[c], s0 = v == null ? "" : (conv ? conv(v) : String(v));
    if (keys[c]) o[keys[c]] = s0; else if (s0 !== "") { x = x || {}; x[c] = s0; }
  }
  if (x) Object.defineProperty(o, "__x", { value: x, enumerable: false });   // other columns ride along, never shown
  return o;
}
function cellsFor(t, o) { return colKeys(t).map(function (k, c) { var v = k ? o[k] : (o.__x && o.__x[c]); return safe(v == null ? "" : String(v)); }); }
function tableSheet(t) {
  if (_SHEETS[t]) return _SHEETS[t];
  var book = ss(), sh = book.getSheetByName(t);
  if (!sh) { try { sh = book.insertSheet(t, book.getNumSheets()); } catch (e) { SpreadsheetApp.flush(); sh = book.getSheetByName(t); if (!sh) throw e; } }   // two requests creating a new tab at once: use the one that won
  var want = TABLES[t], last = sh.getLastColumn();
  if (last === 0) {
    sh.getRange(1, 1, sh.getMaxRows(), want.length).setNumberFormat("@");
    sh.getRange(1, 1, 1, want.length).setValues([want]); sh.setFrozenRows(1); setCols(t, want);
  } else {
    var hdr = sh.getRange(1, 1, 1, last).getValues()[0], keys = setCols(t, hdr), miss = want.filter(function (k) { return keys.indexOf(k) < 0; });
    if (miss.length) {                                     // a newer version added columns: label them at the end, keep them as text
      sh.getRange(1, last + 1, sh.getMaxRows(), miss.length).setNumberFormat("@");
      sh.getRange(1, last + 1, 1, miss.length).setValues([miss]); setCols(t, hdr.concat(miss));
    }
  }
  _SHEETS[t] = sh;
  return sh;
}
function rows(t) {
  if (_ROWS[t]) return _ROWS[t];
  var sh = tableSheet(t), v = sh.getDataRange().getValues(), outR = [];
  for (var i = 1; i < v.length; i++) outR.push(rowFromCells(t, v[i], cell));
  _ROWS[t] = outR;
  return outR;
}
function insert(t, obj) {
  var sh = tableSheet(t), r = sh.getLastRow() + 1, o = {};
  TABLES[t].forEach(function (k) { o[k] = obj[k] == null ? "" : String(obj[k]); });
  sh.getRange(r, 1, 1, _KEYAT[t].length).setNumberFormat("@").setValues([cellsFor(t, o)]);
  if (_ROWS[t] && _ROWS[t].length === r - 2) _ROWS[t].push(o); else delete _ROWS[t];
}
function update(t, keyCol, keyVal, patch) {
  var sh = tableSheet(t), list = rows(t), h = colKeys(t);
  for (var i = 0; i < list.length; i++) if (list[i][keyCol] === String(keyVal)) {
    Object.keys(patch).forEach(function (k) {
      var c = h.indexOf(k); if (c < 0) return;
      var v = String(patch[k] == null ? "" : patch[k]);
      sh.getRange(i + 2, c + 1).setValue(safe(v)); list[i][k] = v;      // columns are plain text already; keep our copy in step
    });
    return true;
  }
  return false;
}
function removeWhere(t, test) {
  var sh = tableSheet(t), all = rows(t); delete _ROWS[t];
  for (var i = all.length - 1; i >= 0; i--) if (test(all[i])) sh.deleteRow(i + 2);
}
function findBy(t, col, val) { return rows(t).filter(function (r) { return r[col] === String(val); })[0] || null; }
function findPerson(email) { return findBy("People", "email", normEmail(email)); }

/* ============================ helpers ============================ */

function newId(prefix) { return (prefix || "x") + Utilities.getUuid().replace(/-/g, "").slice(0, 11); }   // always starts with a letter
function sha(s) { return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(s)).map(function (b) { return ((b + 256) % 256).toString(16).padStart(2, "0"); }).join(""); }
function now() { return Utilities.formatDate(new Date(), CONFIG.TZ, "yyyy-MM-dd HH:mm"); }
function today() { return Utilities.formatDate(new Date(), CONFIG.TZ, "yyyy-MM-dd"); }
function cell(v) {
  if (!(v instanceof Date)) return String(v);
  var tz = ss().getSpreadsheetTimeZone() || CONFIG.TZ, hm = Utilities.formatDate(v, tz, "HH:mm");
  return Utilities.formatDate(v, tz, "yyyy-MM-dd") + (hm !== "00:00" ? " " + hm : "");
}
function num(v) { var n = Number(String(v == null ? "" : v).replace(/^'/, "").replace(/[$,\s]/g, "")); return isFinite(n) ? n : 0; }   // a stored "-500" can come back as "'-500"
function cents(v) { return Math.round(num(v) * 100) / 100; }
function safe(v) { return typeof v === "string" && /^[=+@\-\t\r]/.test(v) ? "'" + v : v; }
function clean(v, max) { return String(v == null ? "" : v).replace(/\r/g, "").trim().slice(0, max); }
function normEmail(e) { return String(e || "").trim().toLowerCase(); }
function splitIds(s) { return String(s || "").split(",").map(function (x) { return x.trim(); }).filter(Boolean); }
function isTrue(v) { return /^(yes|true|y|1)$/i.test(String(v)); }
function first(n) { return String(n || "").split(/\s+/)[0] || "there"; }
function dateOrEmpty(v) { return /^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : ""; }
function money(n) { var v = Math.round(Math.abs(Number(n) || 0) * 100) / 100, p = v.toFixed(2).split("."); return (Number(n) < 0 && v ? "-" : "") + p[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",") + "." + p[1]; }   // 17-dic: toLocaleString gave "39615.00" in emails
function niceDay(d) { var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(d || "")); if (!m) return String(d || ""); var dt = new Date(+m[1], +m[2] - 1, +m[3]); return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][dt.getDay()] + ", " + ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][dt.getMonth()] + " " + dt.getDate(); }
function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
function nl2br(s) { return String(s).replace(/\n/g, "<br>"); }


/* ====================================== Moving the server to a fresh Apps Script project ======================================
   Nov 2026: Google started dropping about a third of the requests to the old project (a new project with the same code drops none).
   1) Jesús authorizes the new project once (permisos() in its editor).
   2) moveNow (admin, on the OLD server): writes its settings to a private file in Jesús's Drive, asks the new server to load them
      (it does so on its first request: settings + the same timers, then the file goes to the trash), and only if the new one answers
      right, turns off its own timers and from then on passes every request to the new server. Nothing is ever saved by both. */
var MOVE_FILE = "Blue Sierra portal · settings handoff (delete me).json";
var MOVE_TRIGGERS = {
  checkEmailReplies: function (t) { return t.everyMinutes(10); }, qbWarm: function (t) { return t.everyMinutes(15); }, lsWarm: function (t) { return t.everyHours(4); },
  oxCityWeekly: function (t) { return t.onWeekDay(ScriptApp.WeekDay.MONDAY).atHour(7).inTimezone(CONFIG.TZ); }, oxCityMore: function (t) { return t.after(60000); }, keepWarm: function (t) { return t.everyMinutes(5); }
};
function moveForward(url, e) {
  try {
    var r = UrlFetchApp.fetch(url, { method: "post", contentType: "text/plain;charset=utf-8", payload: (e && e.postData && e.postData.contents) || "{}", muteHttpExceptions: true, followRedirects: true });
    var t = r.getContentText(); if (r.getResponseCode() === 200 && /^\s*\{/.test(t)) return ContentService.createTextOutput(t).setMimeType(ContentService.MimeType.JSON);
  } catch (err) {}
  return out({ ok: false, error: "The portal is busy. Try again in a moment." });
}
/* On the NEW server, its first request: load the settings left in Drive, start the timers, trash the file. */
function moveImport() {
  var lock = LockService.getScriptLock(); if (!lock.tryLock(20000)) return false;
  try {
    var pr = PropertiesService.getScriptProperties(); if (pr.getProperty("PORTAL_SHEET_ID")) return true;
    var it = DriveApp.getFilesByName(MOVE_FILE), files = []; while (it.hasNext()) files.push(it.next()); if (!files.length) return false;
    files.sort(function (a, b) { return b.getDateCreated() - a.getDateCreated(); });
    var d = JSON.parse(files[0].getBlob().getDataAsString()), props = d.props || {}; delete props.MOVED_TO;
    if (!props.PORTAL_SHEET_ID) return false;
    pr.setProperties(props, false);
    var have = ScriptApp.getProjectTriggers().map(function (t) { return t.getHandlerFunction(); });
    (d.triggers || []).forEach(function (h) { if (MOVE_TRIGGERS[h] && have.indexOf(h) < 0) { MOVE_TRIGGERS[h](ScriptApp.newTrigger(h).timeBased()).create(); have.push(h); } });
    files.forEach(function (f) { try { f.setTrashed(true); } catch (e) {} });
    _CFG = {};
    return true;
  } finally { lock.releaseLock(); }
}
ACTIONS.moveNow = function (me, b) {
  if (!me || me.role !== "admin" || me.preview) throw new Error("Only Jesús moves the server.");
  if (b.confirm !== "MOVE") throw new Error("Confirm the move.");
  var to = String(b.to || ""); if (!/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]{30,120}\/exec$/.test(to)) throw new Error("That isn't a web app address.");
  var pr = PropertiesService.getScriptProperties(), all = pr.getProperties(); delete all.MOVED_TO;
  var trig = ScriptApp.getProjectTriggers(), names = [];
  trig.forEach(function (t) { var h = t.getHandlerFunction(); if (MOVE_TRIGGERS[h] && names.indexOf(h) < 0) names.push(h); });
  var f = DriveApp.createFile(MOVE_FILE, JSON.stringify({ v: 1, at: now(), props: all, triggers: names }), "application/json");
  // The new server loads the settings on this first request. It must answer like a configured portal ("log in again"), nothing else.
  var ans = "", ok = false;
  try { var r = UrlFetchApp.fetch(to, { method: "post", contentType: "text/plain;charset=utf-8", payload: JSON.stringify({ action: "me", token: "x" }), muteHttpExceptions: true, followRedirects: true });
    ans = r.getContentText().slice(0, 200); ok = r.getResponseCode() === 200 && /log in again/i.test(ans); } catch (e) { ans = String(e.message || e).slice(0, 200); }
  if (!ok) { try { f.setTrashed(true); } catch (e) {} throw new Error("The new server isn't ready, nothing changed: " + ans.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 160)); }
  trig.forEach(function (t) { if (names.indexOf(t.getHandlerFunction()) > -1) ScriptApp.deleteTrigger(t); });
  pr.setProperty("MOVED_TO", to);
  return { keys: Object.keys(all).length, triggers: names, to: to };
};
/* Run this once in the NEW project's editor: Google asks for the portal's permissions (mail, Drive, calendar, the sheet). Nothing else happens. */
function permisos() {
  ScriptApp.getProjectTriggers(); DriveApp.getRootFolder(); GmailApp.getAliases(); CalendarApp.getDefaultCalendar(); UrlFetchApp.fetch("https://www.google.com/generate_204", { muteHttpExceptions: true });
  try { SpreadsheetApp.getActiveSpreadsheet(); } catch (e) {}
  Logger.log("Done: the new server has permission. Go back to Claude.");
}

/* ======================================================================================================
   Paquete 3 · Field note (Jesús, 12-dic-2026: «Si empieza»; the app is English-first, Spanish essential but not the main market).
   The team talks or types what happened on site, in any language. The portal turns it into:
     - a short update in English, ready for the client (the person reviews and posts it; nothing goes out by itself);
     - possible extra work, as change-order DRAFTS that only Blue Sierra sees (price them, then propose them to the client).
   Engine 1: Jesús's private AI (Hearth, same signed bridge as «Pregúntale»), which knows real prices from past bids.
   Engine 2 (always there): Google's translation + simple rules. Read-only: it saves nothing.
   ====================================================================================================== */
var FN_EXTRA = /\b(extra|additional|change order|not (in|on) the (plans?|contract|scope|drawings)|(client|owner|homeowner|customer|architect)s? (asked|wants|requested|would like|added)|requested|upgrade|add(ed|ing)? (a|an|another|more))\b/i;
function fnMoney(s) { var m = String(s).match(/\$\s?([\d,]+(?:\.\d{1,2})?)/) || String(s).match(/\b([\d,]{3,})(?:\.\d{1,2})?\s*(?:dollars|usd|d[oó]lares|dlls)\b/i); var v = m ? Number(m[1].replace(/,/g, "")) : 0; return v > 0 && v < 1e7 ? v : null; }
function fnTidy(t) {
  t = String(t || "").replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").trim();
  t = t.replace(/(^|[.!?]\s+|\n)([a-z])/g, function (m, a, c) { return a + c.toUpperCase(); });
  return t && !/[.!?)]$/.test(t) ? t + "." : t;
}
function fieldNoteBasic(text) {
  var en = text, tr = false;
  try { var t = LanguageApp.translate(text, "", "en"); if (t && t.trim() && t.trim().toLowerCase() !== text.trim().toLowerCase()) { en = t; tr = true; } } catch (e) {}
  en = fnTidy(en);
  var cambios = [], keep = [], MONEY = /,?\s*(?:for\s+|about\s+|around\s+|approx(?:imately|\.)?\s+|like\s+)?\$\s?[\d,]+(?:\.\d{1,2})?|,?\s*(?:about\s+|around\s+)?\b[\d,]{3,}\s*(?:dollars|usd)\b/gi;
  en.split(/\n/).forEach(function (para) {
    var kept = [];
    para.split(/(?<=[.!?])\s+/).forEach(function (sn) {
      sn = sn.trim(); if (!sn) return;
      if (!FN_EXTRA.test(sn) || cambios.length >= 5) { kept.push(sn.replace(MONEY, "").replace(/\s+([.,!?])/g, "$1")); return; }   // prices never go in the client's update
      var title = sn.replace(MONEY, "").replace(/^(also|and|plus|then)\s*,?\s*/i, "").replace(/^(the\s+)?(client|owner|homeowner|customer|architect)s?\s+(asked|wants|requested|would like|added)(\s+us)?(\s+(to|for))?(\s+add)?\s+/i, "").replace(/[.!?]+$/, "").trim();
      title = title.charAt(0).toUpperCase() + title.slice(1);
      cambios.push({ titulo: title.length > 90 ? title.slice(0, 87).replace(/\s+\S*$/, "") + "…" : title, detalle: sn, monto: fnMoney(sn) });
    });
    if (kept.length) keep.push(kept.join(" "));
  });
  return { update: keep.join("\n") || en.replace(MONEY, ""), original: text, translated: tr, cambios: cambios, engine: "basic" };
}
function fieldNoteAI(me, p, text) {
  var pr = PropertiesService.getScriptProperties(), url = pr.getProperty("BOT_URL"), sec = pr.getProperty("BOT_SECRET_ASK"); if (!url || !sec) return null;
  var ask = "Field note from the job site (" + p.name + "). Rewrite it as a short, friendly, professional project update in English for the client: what was done, what's next. " +
    "No prices, no internal notes, no crew names. Then list any extra work that may need a change order, with a price from our past bids if you can. " +
    'Reply ONLY with JSON: {"update":"…","cambios":[{"titulo":"…","detalle":"…","monto":1234}]}. Field note: ' + text;
  var who = findPerson(me.email) || me, conv = newId("c"), t0 = Date.now();
  var body = JSON.stringify({ tarea: "nota_campo", pregunta: ask, texto: text, obra: { id: p.id, nombre: p.name }, usuario: { email: normEmail(me.email), nombre: who.name || "", rol: normEmail(me.email) === "jtoto@bluesierracorp.com" ? "jesus" : "oficina", rol_portal: who.role || "" }, conversacion_id: conv, ts: Date.now() })
    .replace(/[\u007f-\uffff]/g, function (c) { return "\\u" + ("0000" + c.charCodeAt(0).toString(16)).slice(-4); });
  var log = { id: newId("bq"), at: now(), email: normEmail(me.email), name: who.name || "", role: who.role || "", conversacion_id: conv, pregunta: "Field note · " + p.name + ": " + text.slice(0, 1200), respuesta: "", fuentes: "", datos_usados: "", ms: "", status: "" };
  try {
    var r = UrlFetchApp.fetch(url.replace(/\/+$/, "") + "/api/bs-bot", { method: "post", contentType: "application/json; charset=utf-8", payload: body, headers: { "X-BS-Firma": hmacHex(sec, body) }, muteHttpExceptions: true });
    var res = parseJson(r.getContentText(), null), j = res && (res.nota_campo || (function () { var m = String(res.respuesta || "").match(/\{[\s\S]*\}/); return m ? parseJson(m[0], null) : null; })());
    log.ms = String(Date.now() - t0);
    if (r.getResponseCode() !== 200 || !j || typeof j.update !== "string" || !j.update.trim()) { log.status = "nota de campo: sin JSON (" + r.getResponseCode() + ")"; botLog(log); return null; }
    var cambios = (Array.isArray(j.cambios) ? j.cambios : []).slice(0, 5).map(function (c) { var m = Number(c && c.monto); return { titulo: clean(c && c.titulo, 120), detalle: clean(c && c.detalle, 600), monto: m > 0 && m < 1e7 ? Math.round(m * 100) / 100 : null }; }).filter(function (c) { return c.titulo; });
    log.respuesta = String(j.update).slice(0, 4000); log.status = "ok · nota de campo"; botLog(log);
    return { update: clean(j.update, 5000), original: text, translated: true, cambios: cambios, engine: "ai" };
  } catch (e) { log.status = "nota de campo: " + String(e && e.message || e).slice(0, 150); botLog(log); return null; }
}
ACTIONS.fieldNote = function (me, b) {
  needStaff(me); if (me.preview) throw new Error("You're previewing. Exit the preview to use field notes.");
  var p = needProject(me, b.projectId), text = clean(b.text, 5000); if (text.length < 3) throw new Error("Say or type what happened on site first.");
  return (b.engine !== "basic" && fieldNoteAI(me, p, text)) || fieldNoteBasic(text);
};
NO_LOCK.fieldNote = 1; NO_BUMP.fieldNote = 1;                                            // it only drafts; the person posts it with the normal buttons

/* ======================================================================================================
   «Pregúntale» (Jesús, 24-nov-2026): the office asks in plain words and Jesús's private AI (Hearth, on the YERBAPC)
   answers with the portal's real data. The browser never talks to Hearth: this server checks the person is staff,
   signs the question (HMAC-SHA256) and forwards it; Hearth reads data back through datos_bot (its own secret, read only).
   Secrets live only in Script Properties (BOT_URL, BOT_SECRET_ASK, BOT_SECRET_DATA), set from the Mac with its private
   key (botConfig). Phase 1: staff only (admin + office). Every question and answer goes to the "Bot log" tab.
   ====================================================================================================== */
TABLES["Bot log"] = ["id", "at", "email", "name", "role", "conversacion_id", "pregunta", "respuesta", "fuentes", "datos_usados", "ms", "status"];
var BOT_NA = "The assistant isn't available right now.";
function hmacHex(secret, text) { return Utilities.computeHmacSha256Signature(String(text), String(secret)).map(function (b) { return ((b + 256) % 256).toString(16).padStart(2, "0"); }).join(""); }
function eqConst(a, b) { a = String(a); b = String(b); if (a.length !== b.length) return false; var d = 0; for (var i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }
function botLog(row) { try { withLock(function () { insert("Bot log", row); }); } catch (e) { /* the answer still goes back */ } }
function macKeyOk(k) { var h = PropertiesService.getScriptProperties().getProperty("FEED_KEY_HASH"); k = String(k || ""); return !!h && k.length >= 40 && sha(k) === h; }
ACTIONS.preguntar = function (me, b) {
  if (!me || !isStaff(me) || me.preview) throw new Error("Only Blue Sierra staff can use the assistant.");
  var q = clean(b.pregunta, 1500); if (q.length < 2) throw new Error("Type your question.");
  var pr = PropertiesService.getScriptProperties(), url = pr.getProperty("BOT_URL"), sec = pr.getProperty("BOT_SECRET_ASK");
  var conv = /^c[A-Za-z0-9]{6,40}$/.test(String(b.conversacion_id || "")) ? String(b.conversacion_id) : newId("c"), row = findPerson(me.email) || me, t0 = Date.now();
  var log = { id: newId("bq"), at: now(), email: normEmail(me.email), name: row.name || "", role: row.role || "", conversacion_id: conv, pregunta: q, respuesta: "", fuentes: "", datos_usados: "", ms: "", status: "" };
  if (!url || !sec) { log.status = "sin configurar"; botLog(log); return { disponible: false, respuesta: BOT_NA, conversacion_id: conv }; }
  var rolBot = log.email === "jtoto@bluesierracorp.com" ? "jesus" : "oficina";           // Hearth answers only these two (phase 1: staff only)
  // ASCII-only JSON (accents as \u00fa): the bytes Google sends are the bytes we signed, whatever charset UrlFetch uses (25-nov: «Jesús» broke the signature → 401)
  var body = JSON.stringify({ pregunta: q, usuario: { email: log.email, nombre: log.name, rol: rolBot, rol_portal: log.role }, conversacion_id: conv, ts: Date.now() }).replace(/[\u007f-\uffff]/g, function (c) { return "\\u" + ("0000" + c.charCodeAt(0).toString(16)).slice(-4); }), code = 0, txt = "", res = null;
  try {
    var r = UrlFetchApp.fetch(url.replace(/\/+$/, "") + "/api/bs-bot", { method: "post", contentType: "application/json; charset=utf-8", payload: body, headers: { "X-BS-Firma": hmacHex(sec, body) }, muteHttpExceptions: true, followRedirects: true });
    code = r.getResponseCode(); txt = r.getContentText(); res = parseJson(txt, null);
  } catch (e) { txt = String(e && e.message || e); }
  log.ms = String(Date.now() - t0);
  if (code !== 200 || !res || typeof res.respuesta !== "string" || res.error || Date.now() - t0 > 62000) {
    log.status = ("error " + code + " " + String((res && res.error) || txt)).slice(0, 200); botLog(log);
    return { disponible: false, respuesta: BOT_NA, conversacion_id: conv };
  }
  var fuentes = (Array.isArray(res.fuentes) ? res.fuentes : []).slice(0, 12).map(function (f) { return typeof f === "string" ? { titulo: clean(f, 160) } : { titulo: clean(f && f.titulo, 160), detalle: clean(f && f.detalle, 300) }; }).filter(function (f) { return f.titulo; });
  var usados = (Array.isArray(res.datos_usados) ? res.datos_usados : []).slice(0, 12).map(function (x) { return clean(x, 60); }).filter(Boolean), resp = String(res.respuesta).slice(0, 8000);
  log.respuesta = resp; log.fuentes = JSON.stringify(fuentes); log.datos_usados = usados.join(", "); log.status = "ok";
  var propuesta = null;
  if (Array.isArray(res.acciones) && res.acciones.length) propuesta = botPropose(me, res.acciones, conv, q);
  if (propuesta) log.status = "ok · propuesta " + propuesta.id;
  botLog(log);
  return { disponible: true, respuesta: resp, fuentes: fuentes, datos_usados: usados, conversacion_id: conv, propuesta: propuesta };
};
NO_LOCK.preguntar = 1; NO_BUMP.preguntar = 1;                                          // a question changes no portal data (the log row doesn't count)
/* The Mac sets the bot's address and secrets with its own private key (the same one that reads portal requests). Never shown back. */
PUBLIC.botConfig = function (b) {
  if (!macKeyOk(b.key)) throw new Error("No access.");
  var pr = PropertiesService.getScriptProperties();
  if (b.url != null) { var u = String(b.url).trim(); if (u && !/^https:\/\/[a-z0-9.-]+(:\d+)?(\/[A-Za-z0-9._\-\/]*)?$/i.test(u)) throw new Error("Bad URL."); if (u) pr.setProperty("BOT_URL", u); else pr.deleteProperty("BOT_URL"); }
  // Three secrets, all different: ask (Hearth answers), data (Hearth reads), apply (the Plasco app writes, #510). "" for apply turns the app's sending off.
  var KS = [["secreto_pregunta", "BOT_SECRET_ASK"], ["secreto_datos", "BOT_SECRET_DATA"], ["secreto_aplicar", "BOT_SECRET_APPLY"]], next = {};
  KS.forEach(function (x) { next[x[1]] = pr.getProperty(x[1]) || ""; if (b[x[0]] == null) return; var v = String(b[x[0]]);
    if (v === "" && x[1] === "BOT_SECRET_APPLY") { next[x[1]] = ""; return; }
    if (!/^[0-9a-f]{64,128}$/.test(v)) throw new Error("A secret must be 64-128 hex characters."); next[x[1]] = v; });
  var vals = KS.map(function (x) { return next[x[1]]; }).filter(Boolean);
  if (vals.some(function (s, i) { return vals.indexOf(s) !== i; })) throw new Error("The secrets must all be different.");
  KS.forEach(function (x) { if (b[x[0]] == null) return; if (next[x[1]]) pr.setProperty(x[1], next[x[1]]); else pr.deleteProperty(x[1]); });
  return { url: pr.getProperty("BOT_URL") || "", secreto_pregunta: !!pr.getProperty("BOT_SECRET_ASK"), secreto_datos: !!pr.getProperty("BOT_SECRET_DATA"), secreto_aplicar: !!pr.getProperty("BOT_SECRET_APPLY") };
};
PUBLIC_NO_LOCK.botConfig = 1;
/* Hearth reads the portal (read only). payload = JSON text, firma = hex HMAC-SHA256(BOT_SECRET_DATA, payload); ts within 60 s. */
PUBLIC.datos_bot = function (b) {
  var sec = PropertiesService.getScriptProperties().getProperty("BOT_SECRET_DATA"), pl = String(b.datos != null ? b.datos : b.payload || "");
  if (!sec || !pl || !eqConst(hmacHex(sec, pl), String(b.firma || "").toLowerCase())) throw new Error("No access.");
  var q0 = parseJson(pl, null); if (!q0 || typeof q0 !== "object") throw new Error("Bad payload.");
  var q = Object.assign({}, q0.filtros && typeof q0.filtros === "object" ? q0.filtros : {}, q0); q.accion = q0.tipo || q0.accion;   // {tipo, filtros:{desde,hasta,persona,obra}, ts} (also accepts them flat)
  var tsMs = Number(q.ts) < 1e12 ? Number(q.ts) * 1000 : Number(q.ts);                 // seconds or milliseconds
  if (!(Math.abs(Date.now() - tsMs) <= 60000)) throw new Error("Expired.");
  var today0 = ttDayOf(ttNow()), dOk = function (v) { return /^\d{4}-\d\d-\d\d$/.test(String(v || "")); }, given = dOk(q.desde) || dOk(q.hasta);
  var d0 = dOk(q.desde) ? q.desde : ttAddDays(dOk(q.hasta) ? q.hasta : today0, -6), d1 = dOk(q.hasta) ? q.hasta : today0;
  if (d1 < d0) { var sw = d0; d0 = d1; d1 = sw; }
  if (ttAddDays(d0, 186) < d1) throw new Error("Ask for 6 months or less at a time.");
  var per = String(q.persona || "").toLowerCase().trim(), ob = String(q.obra || "").toLowerCase().trim();
  var whoOk = function (email, name) { return !per || String(email).toLowerCase() === per || String(name || "").toLowerCase().indexOf(per) > -1; };
  var pjs = rows("Projects").filter(function (p) { return p.status !== "deleted"; }), pjName = {}; pjs.forEach(function (p) { pjName[p.id] = p.name; });
  var obOk = function (id, name) { return !ob || String(id).toLowerCase() === ob || String(name || pjName[id] || "").toLowerCase().indexOf(ob) > -1; };
  var hrs = function (min) { return Math.round(min / 6) / 10; }, filas = [], accion = String(q.accion || "");
  if (accion === "personas") {
    filas = rows("People").filter(function (p) { return whoOk(p.email, p.name); }).map(function (p) {
      return { nombre: p.name, email: p.email, rol: p.role, activo: isTrue(p.active), nivel: p.role === "crew" ? (ttIsLabor(p) ? "labor" : "supervisor") : "", trabajo: p.role === "crew" ? ttWorkOf(p) : "",
        reloj: typeof ttEnabled === "function" ? ttEnabled(p) : false, supervisor: p.supervisor ? personName(p.supervisor) : "", pago: p.pay_type || "", tarifa: p.pay_rate || "", obras: splitIds(p.project_ids).map(function (id) { return pjName[id]; }).filter(Boolean).join(", ") };
    });
  } else if (accion === "horas") {
    ttTeam().forEach(function (p) {
      var emp = normEmail(p.email); if (!whoOk(emp, p.name)) return;
      var per0 = ttPerDay(ttShifts(ttEvents(emp))), weeks = {};
      Object.keys(per0).sort().forEach(function (d) { if (d < d0 || d > d1 || !per0[d]) return; var m = ttMin(per0[d]); filas.push({ tipo: "dia", persona: p.name || emp, email: emp, fecha: d, minutos: m, horas: hrs(m) }); weeks[ttWeekStart(d)] = 1; });
      Object.keys(weeks).sort().forEach(function (ws) {
        var days = []; for (var i = 0; i < 7; i++) days.push(ttMin(per0[ttAddDays(ws, i)] || 0));
        var c = ttCalcWeek(days, p.pay_type), tot = days.reduce(function (a, x) { return a + x; }, 0);
        filas.push({ tipo: "semana", persona: p.name || emp, email: emp, semana_inicio: ws, minutos: tot, horas: hrs(tot), regulares: hrs(c.reg), extra_1_5: hrs(c.ot), doble: hrs(c.dt), pago: p.pay_type || "" });
      });
    });
  } else if (accion === "checadas") {
    var NAMES = { "in": "entrada", out: "salida", meal_start: "inicio comida", meal_end: "fin comida", rest_start: "inicio descanso", rest_end: "fin descanso", "switch": "cambio de obra", presence: "reintento de ubicación", "void": "turno anulado", restore: "turno restaurado" };
    rows("TtEvents").forEach(function (e) {
      var ms = ttMs(e.at); if (ms == null) return; var d = ttDayOf(ms); if (d < d0 || d > d1) return;
      var nm = personName(e.emp); if (!whoOk(e.emp, nm) || !obOk(e.ref_id, e.ref_name)) return;
      filas.push({ persona: nm, email: e.emp, tipo: NAMES[e.kind] || e.kind, fecha: d, hora: ttLocal(ms, "HH:mm"), obra: e.ref_name || "", gps: e.presence === "verified" ? "verificado" : e.presence === "outside" ? "fuera de la obra" : e.loc_status === "ok" ? "ubicación tomada, por revisar" : e.loc_status === "imprecise" ? "ubicación aproximada" : e.loc_status === "denied" ? "permiso negado" : e.kind === "in" || e.kind === "switch" ? "sin ubicación" : "",
        sin_senal: isTrue(e.offline), origen: e.source === "correction" ? "corrección" : e.source === "supervisor" ? "supervisor" : "teléfono", reemplazado: !!e.supersedes, nota: e.note || "" });
    });
    filas.sort(function (a, b2) { return (a.fecha + a.hora).localeCompare(b2.fecha + b2.hora); });
  } else if (accion === "obras") {
    var inv = rows("Invoices"), lines = rows("ContractLines");
    filas = pjs.filter(function (p) { return obOk(p.id, p.name); }).map(function (p) {
      var mo = moneyOf(p, inv.filter(function (i) { return i.project_id === p.id; }), lines.filter(function (l) { return l.project_id === p.id; }));
      return { id: p.id, nombre: p.name, cliente: p.client_name, direccion: [p.address, p.city].filter(Boolean).join(", "), fase: p.phase, estado: p.status || "active", avance: p.progress, inicio: p.start_date, fin_meta: p.target_date,
        contrato: mo.total, facturado: mo.billed, pagado: mo.paid, por_cobrar: mo.waiting, vencido: mo.overdue, retenido: mo.held, por_facturar: mo.left };
    });
  } else if (accion === "facturas") {
    filas = rows("Invoices").filter(function (i) { var d = String(i.issued || "").slice(0, 10); return obOk(i.project_id) && (!given || (d >= d0 && d <= d1)); }).map(function (i) {
      return { numero: i.number, obra: pjName[i.project_id] || "", titulo: i.title, monto: num(i.amount), retenido: num(i.retainage), estado: i.status, emitida: i.issued, vence: i.due, pagada: i.paid_date };
    });
  } else if (accion === "calendario") {                                                    // to propose date changes (fase 2): the real names and ids
    filas = rows("Schedule").filter(function (x) { return pjName[x.project_id] && obOk(x.project_id); }).map(function (x) {
      return { id: x.id, obra: pjName[x.project_id], tipo: x.kind, titulo: x.title, inicio: x.start, fin: x.end, fase: x.phase, estado: x.status || "planned", de_quien: x.owner || "" };
    }).sort(function (a, c) { return (a.obra + a.inicio).localeCompare(c.obra + c.inicio); });
  } else if (accion === "pendientes") {
    filas = rows("Checklist").filter(function (x) { return pjName[x.project_id] && obOk(x.project_id); }).map(function (x) {
      return { id: x.id, obra: pjName[x.project_id], fase: x.phase, pendiente: x.item, hecho: isTrue(x.done), de_quien: x.owner || "", vence: x.due || "" };
    });
  } else if (accion === "miembros") {                                                       // who is on each job (to send a note to Tom)
    filas = [];
    pjs.filter(function (p) { return obOk(p.id, p.name); }).forEach(function (p) { membersOf(p).forEach(function (m) { if (!whoOk(m.email, m.name)) return; filas.push({ obra: p.name, nombre: m.name, email: m.email, rol: m.role }); }); });
  } else if (accion === "fotos") {                                                          // Plasco voice app (#510, 12-dic): what's on each job, read only. Same Drive links the portal shows (unguessable ids).
    filas = rows("Photos").filter(function (ph) { var d = String(ph.at || "").slice(0, 10); return pjName[ph.project_id] && obOk(ph.project_id) && d >= d0 && d <= d1; }).map(function (ph) {
      return { id: ph.id, obra: pjName[ph.project_id], obra_id: ph.project_id, fecha: ph.at, de: ph.author || "", nota: ph.caption || "", en_update: ph.update_id || "",
        estado: photoHidden(ph) ? "esperando OK" : "visible al cliente", url: img(ph.file_id, 2000), thumb: img(ph.file_id, 600) };
    }).sort(function (a, c) { return String(c.fecha).localeCompare(String(a.fecha)); });
  } else throw new Error("Unknown accion (horas, checadas, obras, personas, facturas, calendario, pendientes, miembros, fotos).");
  var total = filas.length;
  return { accion: accion, desde: d0, hasta: d1, filas: filas.slice(0, 500), total: total, truncado: total > 500 };
};
PUBLIC_NO_LOCK.datos_bot = 1; NO_BUMP.datos_bot = 1; NO_BUMP.botConfig = 1;

/* ---- «Pregúntale» fase 2 (Jesús, 24-nov): "agrégale una nota a Tom…", "pasa la demolición al 30". The AI only PROPOSES; the
   change happens when Jesús or the office taps «Aplicar» (admins only). Allowed: a message to a project's client or one person,
   a project update, a schedule item's dates/status, a checklist item done/undone. Never money, hours, people or deletes.
   Proposals live on the server (the browser only holds an id); before applying, each value is checked again; dates and
   checklist changes can be undone for 7 days. Everything goes to the "Bot cambios" tab. ---- */
TABLES["Bot cambios"] = ["id", "at", "email", "conversacion_id", "pregunta", "acciones", "estado", "decidido_por", "decidido_at", "resultado", "deshacer"];
function botAdmin(me) { return !!me && me.role === "admin" && !me.preview; }
function botFind(list, q, label, nameOf) {
  q = String(q || "").toLowerCase().trim(); if (!q) throw new Error("Missing " + label + ".");
  var hit = list.filter(function (x) { return String(x.id).toLowerCase() === q; }); if (hit.length) return hit[0];
  hit = list.filter(function (x) { return String(nameOf(x) || "").toLowerCase().indexOf(q) > -1; });
  if (hit.length === 1) return hit[0];
  if (!hit.length) throw new Error("Couldn't find " + label + " «" + q + "».");
  throw new Error("More than one match for " + label + " «" + q + "»: " + hit.slice(0, 5).map(nameOf).join(" · ") + ".");
}
function botFmt(d) { if (!d) return "—"; var m = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"], x = String(d).split("-"); return m[Number(x[1]) - 1] + " " + Number(x[2]) + (x[0] !== today().slice(0, 4) ? ", " + x[0] : ""); }
function botResolve(me, a) {
  var op = String(a && a.tipo || ""), pj = botFind(rows("Projects").filter(function (x) { return x.status !== "deleted"; }), a.obra, "the project", function (x) { return x.name; });
  if (op === "mensaje") {
    var texto = clean(a.texto, 2000); if (texto.length < 2) throw new Error("The message text is missing.");
    var paraEmail = "", para = "the client chat";
    if (a.para) { var who = botFind(membersOf(pj).filter(function (x) { return !isStaff(x); }), a.para, "the person", function (x) { return x.name + " " + x.email; }); paraEmail = normEmail(who.email); para = who.name; }
    return { tipo: op, obra: pj.id, obra_nombre: pj.name, para: paraEmail, texto: texto, resumen: pj.name + " · message to " + para + ": «" + texto.slice(0, 160) + (texto.length > 160 ? "…" : "") + "» (they get a portal notice)" };
  }
  if (op === "avance") {
    var tx = clean(a.texto, 3000); if (tx.length < 2) throw new Error("The update text is missing.");
    var cl = a.para_cliente !== false;
    return { tipo: op, obra: pj.id, obra_nombre: pj.name, texto: tx, aud: cl ? ["client"] : ["team"], avisar: cl && a.avisar_correo === true, resumen: pj.name + " · update " + (cl ? "for the client" : "team only") + ": «" + tx.slice(0, 160) + (tx.length > 160 ? "…" : "") + "»" };
  }
  if (op === "fecha") {
    var it = botFind(rows("Schedule").filter(function (x) { return x.project_id === pj.id; }), a.item, "the schedule item", function (x) { return x.title; });
    var ini = a.inicio != null ? dateOrEmpty(a.inicio) : it.start, fin = a.fin != null ? (a.fin === "" ? "" : dateOrEmpty(a.fin)) : it.end, est = a.estado != null ? String(a.estado) : it.status || "planned";
    if (!ini) throw new Error("Invalid start date for «" + it.title + "».");
    if (a.fin && !fin) throw new Error("Invalid end date for «" + it.title + "».");
    if (["planned", "in progress", "done"].indexOf(est) < 0) throw new Error("Invalid status (planned, in progress, done).");
    if (it.kind !== "task") fin = "";
    if (fin && fin < ini) throw new Error("In «" + it.title + "» the end is before the start.");
    var antes = { start: it.start, end: it.end, status: it.status || "planned" }, despues = { start: ini, end: fin, status: est };
    if (JSON.stringify(antes) === JSON.stringify(despues)) return null;
    var EST = { planned: "planned", "in progress": "in progress", done: "done" };
    return { tipo: op, obra: pj.id, obra_nombre: pj.name, item: it.id, antes: antes, despues: despues, resumen: pj.name + " · «" + it.title + "»: " + botFmt(antes.start) + (antes.end ? "–" + botFmt(antes.end) : "") + " (" + EST[antes.status] + ") → " + botFmt(despues.start) + (despues.end ? "–" + botFmt(despues.end) : "") + " (" + EST[despues.status] + ")" };
  }
  if (op === "pendiente") {
    var ck = botFind(rows("Checklist").filter(function (x) { return x.project_id === pj.id; }), a.item, "the checklist item", function (x) { return x.item; });
    var want = a.hecho !== false; if (isTrue(ck.done) === want) return null;
    return { tipo: op, obra: pj.id, obra_nombre: pj.name, item: ck.id, antes: { done: isTrue(ck.done) }, despues: { done: want }, resumen: pj.name + " · to-do «" + ck.item + "»: " + (want ? "mark done" : "reopen") };
  }
  if (op === "recorrer") {
    var pl = schedShiftPlan(pj, { desde: a.desde, dias: a.dias, motivo: a.motivo, reserva: a.reserva });
    if (!pl.cambios.length) return null;
    return { tipo: op, obra: pj.id, obra_nombre: pj.name, cambios: pl.cambios, resumen: pl.resumen };
  }
  throw new Error("I can't do «" + op + "» yet (I can: message, update, date, to-do, shift).");
}
/* ---- Recorrer el calendario (Jesús, 24-nov): «recorre Derynck 2 días por la lluvia», by voice or with the Schedule button.
   Everything not done that starts on/after the date moves N working days (weekends and «No production» days don't count);
   a task already running on that date keeps its start and ends later. Payments and «No production» blocks stay put.
   For weather, the pooled weather reserve absorbs it first (its end stays), so the completion date holds while there is reserve. ---- */
function schedDays(pjId) {
  var blocked = {};
  rows("Schedule").filter(function (x) { return x.project_id === pjId && /^no production/i.test(x.title || "") && x.start; }).forEach(function (x) {
    var d = new Date(x.start + "T12:00:00Z"), e = new Date((x.end || x.start) + "T12:00:00Z"); while (d <= e) { blocked[d.toISOString().slice(0, 10)] = 1; d.setUTCDate(d.getUTCDate() + 1); }
  });
  var isWd = function (s) { var w = new Date(s + "T12:00:00Z").getUTCDay(); return w !== 0 && w !== 6 && !blocked[s]; };
  var step = function (s, k) { var d = new Date(s + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + k); return d.toISOString().slice(0, 10); };
  var add = function (s, n) { var d = s; if (n === 0) { while (!isWd(d)) d = step(d, 1); return d; } var k = n > 0 ? 1 : -1, left = Math.abs(n); while (left > 0) { d = step(d, k); if (isWd(d)) left--; } return d; };
  var count = function (a, b) { if (!a || !b || b < a) return 0; var n = 0, d = a; while (d <= b) { if (isWd(d)) n++; d = step(d, 1); } return n; };
  var calDays = function (a, b) { return Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / 864e5); };
  return { isWd: isWd, add: add, count: count, step: step, calDays: calDays };
}
function schedShiftPlan(pj, o) {
  var n = Math.round(Number(o.dias)); if (!n || Math.abs(n) > 60) throw new Error("Say how many working days to shift (1 to 60, or negative to move earlier).");
  var all = rows("Schedule").filter(function (x) { return x.project_id === pj.id; }), W = schedDays(pj.id);
  var desde = dateOrEmpty(o.desde);
  if (!desde && o.desde) { var anc = botFind(all, o.desde, "the schedule item", function (x) { return x.title; }); desde = anc.start; }
  if (!desde) desde = today();
  var fixed = function (x) { return x.kind === "payment" || /^no production/i.test(x.title || "") || x.status === "done"; };
  var isRes = function (x) { return /weather reserve|reserva/i.test(x.title || ""); };
  var weather = o.reserva !== false, res = weather ? all.filter(function (x) { return isRes(x) && x.status !== "done" && x.end >= desde; })[0] : null;
  var cambios = [], resInfo = null, newEnd = {}, newStart = {};
  var chain = function (x) { return x.kind === "task" && x.end && !fixed(x) && !isRes(x) && !/selections|submittals|purchasing/i.test(x.title || ""); };
  var preds = all.filter(chain);
  // Like a Gantt: each item keeps the gap it had after the task that finished last before it; if that task moved, it follows it.
  all.slice().sort(function (a, b) { return a.start < b.start ? -1 : a.start > b.start ? 1 : String(a.end || "") < String(b.end || "") ? -1 : 1; }).forEach(function (x) {
    if (fixed(x) || !x.start || x === res) return;
    var a = { start: x.start, end: x.end || "", title: x.title }, d = null;
    if (x.start >= desde) {
      var pr = null; preds.forEach(function (q) { if (q !== x && q.end < x.start && newEnd[q.id] && (!pr || q.end > pr.end)) pr = q; });
      var s2;
      if (pr) { var lag = W.count(W.step(pr.end, 1), x.start), cal = /cure|fragu/i.test(x.title || "");          // a cure starts the day after the pour, weekend or not
        s2 = lag > 0 && !cal ? W.add(newEnd[pr.id], lag) : W.step(newEnd[pr.id], W.calDays(pr.end, x.start)); }
      else s2 = W.add(x.start, n);
      var e2 = "";
      if (x.end) e2 = /cure|fragu/i.test(x.title) ? W.step(s2, W.calDays(x.start, x.end)) : W.add(s2, Math.max(0, W.count(x.start, x.end) - 1));
      d = { start: s2, end: e2, title: x.title };
    } else if (x.end && x.end >= desde && chain(x)) d = { start: x.start, end: W.add(x.end, n), title: x.title };   // running on that date: it just ends later
    if (d) { if (chain(x)) newEnd[x.id] = d.end; if (d.start !== a.start || d.end !== a.end) cambios.push({ item: x.id, antes: a, despues: d }); }
  });
  if (res) {
    var have = W.count(res.start, res.end), lastEnd = cambios.reduce(function (m, c) { return c.despues.end > m ? c.despues.end : c.despues.start > m ? c.despues.start : m; }, "");
    var rs = lastEnd ? W.add(lastEnd, 1) : res.start, re = res.end, left = W.count(rs, re);
    if (left < 1) { re = W.add(rs, Math.max(0, have - Math.abs(n)) || 0); left = W.count(rs, re); }
    var t2 = String(res.title).replace(/\(\s*\d+\s*working days?\s*\)/i, "(" + left + " working days)");
    if (rs !== res.start || re !== res.end || t2 !== res.title) cambios.push({ item: res.id, antes: { start: res.start, end: res.end || "", title: res.title }, despues: { start: rs, end: re, title: t2 } });
    resInfo = { antes: have, despues: left, fin: re };
  }
  var hito = all.filter(function (x) { return x.kind === "milestone" && /completion|terminaci/i.test(x.title || ""); }).sort(function (a, b) { return a.start < b.start ? 1 : -1; })[0], hitoD = hito && cambios.filter(function (c) { return c.item === hito.id; })[0];
  var why = clean(o.motivo, 120);
  var resumen = pj.name + " · shift " + cambios.filter(function (c) { return !res || c.item !== res.id; }).length + " items " + Math.abs(n) + " working day" + (Math.abs(n) === 1 ? "" : "s") + (n < 0 ? " earlier" : " later") + " from " + botFmt(desde) + (why ? " (" + why + ")" : "") +
    (hito ? " · completion: " + botFmt(hito.start) + (hitoD ? " → " + botFmt(hitoD.despues.start) : " (same)") : "") + (resInfo ? " · weather reserve: " + resInfo.antes + " → " + resInfo.despues + " days" : "") + " · payments don't move";
  return { desde: desde, dias: n, cambios: cambios, resumen: resumen, reserva: resInfo };
}
function schedShiftRun(me, x, undo) {
  var list = x.cambios || [], want = undo ? "despues" : "antes", set = undo ? "antes" : "despues";
  list.forEach(function (c) { var it = findBy("Schedule", "id", c.item); if (!it) throw new Error("an item no longer exists; nothing was changed");
    if (it.start !== c[want].start || String(it.end || "") !== String(c[want].end || "") || it.title !== c[want].title) throw new Error("«" + it.title + "» changed in the meantime; nothing was changed"); });
  list.forEach(function (c) { update("Schedule", "id", c.item, { start: c[set].start, end: c[set].end, title: c[set].title, edited_by: me.email, edited_at: now() }); });
  return (undo ? "moved back " : "shifted ") + list.length + " items";
}
/* The Schedule button: preview first, then apply (kept in «Bot cambios», so «Deshacer» works the same). */
ACTIONS.schedShift = function (me, b) {
  if (me.role !== "admin" || me.preview) throw new Error("Only an admin shifts the schedule.");
  var pj = needProject(me, b.projectId), plan = schedShiftPlan(pj, { desde: b.desde, dias: b.dias, motivo: b.motivo, reserva: b.reserva });
  var EST = function (c) { return { titulo: c.despues.title, antes: botFmt(c.antes.start) + (c.antes.end ? "–" + botFmt(c.antes.end) : ""), despues: botFmt(c.despues.start) + (c.despues.end ? "–" + botFmt(c.despues.end) : "") }; };
  if (!b.aplicar) return { resumen: plan.resumen, partidas: plan.cambios.map(EST) };
  if (!plan.cambios.length) throw new Error("Nothing to shift from that date.");
  return withLock(function () {                                                           // the preview reads only; applying takes the save lock
  var x = { tipo: "recorrer", obra: pj.id, obra_nombre: pj.name, cambios: plan.cambios, resumen: plan.resumen }, how = schedShiftRun(me, x, false), id = newId("bc");
  insert("Bot cambios", { id: id, at: now(), email: normEmail(me.email), conversacion_id: "", pregunta: "Shift button: " + plan.resumen, acciones: JSON.stringify([x]), estado: "aplicado", decidido_por: normEmail(me.email), decidido_at: now(), resultado: JSON.stringify([{ resumen: plan.resumen, ok: how }]), deshacer: JSON.stringify([Object.assign({}, x, { tipo: "recorrer_deshacer" })]) });
  postEvent(pj, me, "date", "moved the schedule", plan.resumen.replace(pj.name + " · ", ""), "sched:shift", "team");
  if (typeof dataBump === "function") try { dataBump(); } catch (e) {}
  return { id: id, resumen: plan.resumen, partidas: plan.cambios.length };
  });
};
NO_LOCK.schedShift = 1;
function botPropose(me, acciones, conv, pregunta) {
  if (!botAdmin(me)) return { id: "", lineas: [{ error: "Only Jesús, Sareli and Nayeli can request changes." }], aplicables: 0 };
  var lineas = [], ok = [];
  acciones.slice(0, 40).forEach(function (a) { try { var r = botResolve(me, a); if (r) { ok.push(r); lineas.push({ resumen: r.resumen }); } } catch (e) { lineas.push({ error: String(e.message || e) }); } });
  if (!ok.length) return { id: "", lineas: lineas.length ? lineas : [{ error: "Nothing to change: it's already like that." }], aplicables: 0 };
  var id = newId("bc");
  try { withLock(function () { insert("Bot cambios", { id: id, at: now(), email: normEmail(me.email), conversacion_id: conv, pregunta: String(pregunta).slice(0, 1500), acciones: JSON.stringify(ok), estado: "propuesto", decidido_por: "", decidido_at: "", resultado: "", deshacer: "" }); }); }
  catch (e) { return { id: "", lineas: [{ error: "Couldn't save the proposal: " + e.message }], aplicables: 0 }; }
  return { id: id, lineas: lineas, aplicables: ok.length };
}
function botRun(me, x) {
  if (x.tipo === "mensaje") { ACTIONS.sendMessage(me, { projectId: x.obra, text: x.texto, channel: x.para ? dmOf(pkey(me.email), pkey(x.para)) : "client" }); return "enviado"; }   // private: from whoever taps «Aplicar»
  if (x.tipo === "avance") { ACTIONS.postUpdate(me, { projectId: x.obra, text: x.texto, aud: x.aud, notify: !!x.avisar }); return "publicado"; }
  if (x.tipo === "fecha" || x.tipo === "fecha_deshacer") {
    var it = findBy("Schedule", "id", x.item); if (!it) throw new Error("it no longer exists");
    var want = x.tipo === "fecha" ? x.antes : x.despues, set = x.tipo === "fecha" ? x.despues : x.antes;
    if (it.start !== want.start || String(it.end || "") !== String(want.end || "") || (it.status || "planned") !== want.status) throw new Error("someone changed it in the meantime; it wasn't touched");
    ACTIONS.saveScheduleItem(me, { projectId: x.obra, item: { id: it.id, kind: it.kind, title: it.title, start: set.start, end: set.end, phase: it.phase, owner: it.owner === "client" ? "client" : "blue sierra", status: set.status } });
    return "cambiada";
  }
  if (x.tipo === "recorrer" || x.tipo === "recorrer_deshacer") return schedShiftRun(me, x, x.tipo === "recorrer_deshacer");
  if (x.tipo === "pendiente" || x.tipo === "pendiente_deshacer") {
    var ck = findBy("Checklist", "id", x.item); if (!ck) throw new Error("it no longer exists");
    var w = x.tipo === "pendiente" ? x.antes.done : x.despues.done; if (isTrue(ck.done) !== w) throw new Error("someone changed it in the meantime; it wasn't touched");
    ACTIONS.toggleChecklist(me, { itemId: ck.id }); return "cambiado";
  }
  throw new Error("unknown action");
}
function botNeedRow(me, id) {
  if (!botAdmin(me)) throw new Error("Only Jesús, Sareli and Nayeli can apply changes.");
  var r = findBy("Bot cambios", "id", String(id || "")); if (!r) throw new Error("Couldn't find that proposal."); return r;
}
ACTIONS.botAplicar = function (me, b) {
  var r = botNeedRow(me, b.id); if (r.estado !== "propuesto") throw new Error("That proposal is already " + ({ propuesto: "proposed", aplicado: "applied", descartado: "discarded", deshecho: "undone", vencido: "expired" }[r.estado] || r.estado) + ".");
  var t0 = ttMs(String(r.at).replace(" ", "T")) || Date.parse(r.at); if (t0 && Date.now() - t0 > 6 * 36e5) { update("Bot cambios", "id", r.id, { estado: "vencido" }); throw new Error("The proposal is more than 6 hours old; ask for it again."); }
  var acc = parseJson(r.acciones, []), res = [], undo = [];
  acc.forEach(function (x) {
    try { var how = botRun(me, x); res.push({ resumen: x.resumen, ok: how }); if (x.tipo === "fecha" || x.tipo === "pendiente" || x.tipo === "recorrer") undo.push(Object.assign({}, x, { tipo: x.tipo + "_deshacer" })); }
    catch (e) { res.push({ resumen: x.resumen, error: String(e.message || e) }); }
  });
  update("Bot cambios", "id", r.id, { estado: "aplicado", decidido_por: normEmail(me.email), decidido_at: now(), resultado: JSON.stringify(res), deshacer: JSON.stringify(undo) });
  return { resultado: res, deshacer: undo.length > 0 };
};
ACTIONS.botDescartar = function (me, b) { var r = botNeedRow(me, b.id); if (r.estado !== "propuesto") throw new Error("That proposal is already " + ({ propuesto: "proposed", aplicado: "applied", descartado: "discarded", deshecho: "undone", vencido: "expired" }[r.estado] || r.estado) + "."); update("Bot cambios", "id", r.id, { estado: "descartado", decidido_por: normEmail(me.email), decidido_at: now() }); return {}; };
ACTIONS.botDeshacer = function (me, b) {
  var r = botNeedRow(me, b.id); if (r.estado !== "aplicado") throw new Error("Only applied changes can be undone.");
  var t1 = Date.parse(String(r.decidido_at).replace(" ", "T")); if (t1 && Date.now() - t1 > 7 * 864e5) throw new Error("More than 7 days have passed; change it by hand.");
  var res = []; parseJson(r.deshacer, []).forEach(function (x) { try { res.push({ resumen: x.resumen, ok: botRun(me, x) }); } catch (e) { res.push({ resumen: x.resumen, error: String(e.message || e) }); } });
  update("Bot cambios", "id", r.id, { estado: "deshecho", resultado: JSON.stringify(res) });
  return { resultado: res, nota: "Messages and updates already sent aren't deleted." };
};

/* ---- Plasco voice app «Mándalo» (Jesús, #510, 12-dic: «Acepto»). Siri only drafts; Jesús holds «Mándalo» 1 s on his phone and the
   Mac's adapter (the only holder of BOT_SECRET_APPLY, its own secret apart from ask/data) sends ONE draft here, signed.
   It applies exactly what «Aplicar» can (message, update, date, to-do, shift; never money, hours, people or deletes), checked again
   with botResolve, plus photos attached to the draft's update. Acts as Jesús with the name «Blue Sierra» (client sees no «Jesús»).
   Same draft twice = the first result (no double post). Logged in «Bot cambios», so «Deshacer» in the portal works the same.
   payload = JSON text {borrador_id, obra, acciones:[…], fotos:[{nombre, mime, base64}], dispositivo, ts, nonce};
   firma = hex HMAC-SHA256(BOT_SECRET_APPLY, payload); ts within 120 s; each nonce once. ---- */
var APP_OPS = { mensaje: 1, avance: 1, fecha: 1, pendiente: 1, recorrer: 1 };
PUBLIC.aplicar_app = function (b) {
  var sec = PropertiesService.getScriptProperties().getProperty("BOT_SECRET_APPLY"), pl = String(b.payload || "");
  if (!sec) throw new Error("Sending from the app is off.");
  if (!pl || pl.length > 40 * 1024 * 1024 || !eqConst(hmacHex(sec, pl), String(b.firma || "").toLowerCase())) throw new Error("No access.");
  var q = parseJson(pl, null); if (!q || typeof q !== "object") throw new Error("Bad payload.");
  var tsMs = Number(q.ts) < 1e12 ? Number(q.ts) * 1000 : Number(q.ts);
  if (!(Math.abs(Date.now() - tsMs) <= 120000)) throw new Error("Expired.");
  var nonce = String(q.nonce || ""), bid = String(q.borrador_id || "");
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) throw new Error("Bad nonce.");
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(bid)) throw new Error("Bad draft id.");
  var cache = CacheService.getScriptCache(); if (cache.get("apn:" + nonce)) throw new Error("Already used."); cache.put("apn:" + nonce, "1", 21600);
  var conv = "app:" + bid;
  _ROWS = {}; prefetch(["People"].concat(WRITE_TABLES, ["Bot cambios"]));                // inside the save lock: read fresh
  var prev = rows("Bot cambios").filter(function (r) { return r.conversacion_id === conv; })[0];
  if (prev) return { id: prev.id, repetido: true, estado: prev.estado, resultado: parseJson(prev.resultado, []) };
  var jp = findPerson(CONFIG.NOTIFY_EMAIL); if (!jp || jp.role !== "admin" || !isTrue(jp.active)) throw new Error("No access.");
  var me = Object.assign({}, jp, { name: "Blue Sierra" });                                // Jesús's rights; the client sees «Blue Sierra», never «Jesús»
  var acc = Array.isArray(q.acciones) ? q.acciones.slice(0, 11) : [];
  if (!acc.length || acc.length > 10) throw new Error("Send 1 to 10 actions.");
  var fotos = Array.isArray(q.fotos) ? q.fotos : [];
  if (fotos.length > 10) throw new Error("Up to 10 photos.");
  fotos = fotos.map(function (f, i) {
    var mime = String(f && f.mime || ""); if (!/^image\/(jpeg|png|webp)$/.test(mime)) throw new Error("Photo " + (i + 1) + ": JPG, PNG or WebP (turn HEIC into JPG first).");
    var data = String(f.base64 || "").replace(/^data:[^,]+,/, ""); if (!data || data.length > 11 * 1024 * 1024) throw new Error("Photo " + (i + 1) + ": empty or over 8 MB.");
    return { mime: mime, data: data, name: clean(f.nombre, 80) || "photo-" + (i + 1) + ".jpg" };
  });
  var lineas = [], ok = [];
  acc.forEach(function (a) {
    var op = String(a && a.tipo || "");
    if (!APP_OPS[op]) { lineas.push({ error: "Not allowed from the app: «" + op + "»." }); return; }
    if (q.obra && !a.obra) a = Object.assign({}, a, { obra: q.obra });
    try { var r = botResolve(me, a); if (r) ok.push(r); else lineas.push({ resumen: "(already like that)", ok: "nada" }); } catch (e) { lineas.push({ error: String(e.message || e) }); }
  });
  var conUpdate = ok.filter(function (x) { return x.tipo === "avance"; });
  if (fotos.length && conUpdate.length !== 1) throw new Error("Photos go with exactly one update in the draft.");
  if (lineas.some(function (l) { return l.error; })) return { id: "", aplicado: false, resultado: lineas.concat(ok.map(function (x) { return { resumen: x.resumen, ok: "no se aplicó" }; })) };   // all or nothing: fix the draft and send again
  if (!ok.length) return { id: "", aplicado: false, resultado: lineas.length ? lineas : [{ error: "Nothing to change." }] };
  var res = lineas.slice(), undo = [];
  ok.forEach(function (x) {
    try {
      var how;
      if (x.tipo === "avance" && fotos.length) { ACTIONS.postUpdate(me, { projectId: x.obra, text: x.texto, aud: x.aud, notify: !!x.avisar, photos: fotos }); how = "publicado con " + fotos.length + " foto" + (fotos.length > 1 ? "s" : ""); }
      else how = botRun(me, x);
      res.push({ resumen: x.resumen, ok: how });
      if (x.tipo === "fecha" || x.tipo === "pendiente" || x.tipo === "recorrer") undo.push(Object.assign({}, x, { tipo: x.tipo + "_deshacer" }));
    } catch (e) { res.push({ resumen: x.resumen, error: String(e.message || e) }); }
  });
  var id = newId("bc"), dev = clean(q.dispositivo, 60);
  insert("Bot cambios", { id: id, at: now(), email: normEmail(jp.email), conversacion_id: conv, pregunta: ("Plasco app «Mándalo»" + (dev ? " · " + dev : "") + (fotos.length ? " · " + fotos.length + " photos" : "")).slice(0, 1500),
    acciones: JSON.stringify(ok), estado: "aplicado", decidido_por: normEmail(jp.email), decidido_at: now(), resultado: JSON.stringify(res), deshacer: JSON.stringify(undo) });
  return { id: id, aplicado: true, resultado: res, deshacer: undo.length > 0 };
};

/* Jesús, 25-nov: «al arquitecto le des las opciones de ver el proyecto que yo solamente le estoy otorgando derecho a ver».
   People.access = "view": an outsider (architect or client) sees their project(s) but can't change or write anything.
   New architects start that way. Only an admin switches it ("view" ⇄ "" = can also write in the chat, checklist and requests). */
// «access» column is added at the very end (after tt_home, in Time.gs): the sheet keeps columns in the order they were added (27-nov fix).
var VIEW_OK = { markRead: 1, presence: 1, tick: 1, typing: 1, logout: 1, saveProfile: 1, setPin: 1, feedback: 1, feedbackFeed: 1, checkEmail: 1, checkPhone: 1 };
ACTIONS.setAccess = function (me, b) {
  if (me.role !== "admin" || me.preview) throw new Error("Only Jesús changes what an outside person can do.");
  var e = normEmail(b.email), p = findPerson(e); if (!p || isStaff(p) || isTeam(p)) throw new Error("Only clients and architects have view-only access.");
  var v = b.access === "view" ? "view" : "";
  if (String(p.access || "") === v) return { access: v };
  update("People", "email", e, { access: v });
  try { CacheService.getScriptCache().remove("who:" + e); } catch (x) {}
  return { access: v };
};

/* ---------- Contract & billing documents (Jesús, 25-nov): change-order status, payment summary, meeting notes…
   Private Drive files (no link sharing), served through the portal like the signed contract.
   level "contract": whoever sees the contract (incl. #pm crew). level "billing": only who sees billing (never the crew). ---------- */
TABLES.BillDocs = ["id", "project_id", "name", "file_id", "level", "at", "by", "size"];
READ_ONLY.billDoc = 1; NO_BUMP.billDoc = 1; VIEW_OK.billDoc = 1;
function billDocOk(me, p, d) { return d.level === "billing" ? canBill(me, p) : canContract(me, p); }
function billDocsOut(me, p) {
  return rows("BillDocs").filter(function (d) { return d.project_id === p.id && billDocOk(me, p, d); })
    .sort(function (a, c) { return a.at < c.at ? 1 : a.at > c.at ? -1 : 0; })
    .map(function (d) { return { id: d.id, name: d.name, level: d.level === "billing" ? "billing" : "contract", at: d.at, by: d.by, size: num(d.size) }; });
}
function billDocNeedWrite(me) { if (me.preview || !(me.role === "admin" || canMoney(me))) throw new Error("Only Jesús and people tagged #money add billing documents."); }
ACTIONS.billDocUpload = function (me, b) {
  billDocNeedWrite(me); var p = needProject(me, b.projectId), f = b.file || {};
  if (String(f.mime || "") !== "application/pdf") throw new Error("Documents must be PDF.");
  var bytes = Utilities.base64Decode(String(f.data || "").replace(/^data:[^,]+,/, ""));
  if (!bytes.length || bytes.length > 8 * 1024 * 1024) throw new Error("Keep documents under 8 MB (make them lighter first).");
  var name = clean(b.name, 120) || "Document.pdf"; if (!/\.pdf$/i.test(name)) name += ".pdf";
  var level = b.level === "billing" ? "billing" : "contract";
  var old = b.replaceId ? findBy("BillDocs", "id", b.replaceId) : null; if (old && old.project_id !== p.id) old = null;
  var file = projectFolder(p).createFile(Utilities.newBlob(bytes, "application/pdf", name));   // private: no link sharing
  var row = { name: name, file_id: file.getId(), level: level, at: now(), by: me.name, size: String(bytes.length) };
  if (old) { try { DriveApp.getFileById(old.file_id).setTrashed(true); } catch (e) {} update("BillDocs", "id", old.id, row); row.id = old.id; }
  else { row.id = newId("b"); row.project_id = p.id; insert("BillDocs", row); }
  return { docs: billDocsOut(me, p) };
};
/* 17-dic (Jesús): an invoice's PDF opens inside the portal. Same rule as the list: billing people see sent/paid ones, the team sees all. */
ACTIONS.invoicePdf = function (me, b) {
  var p = needProject(me, b.projectId); if (!canBill(me, p)) throw new Error("Invoice not found.");
  var i = findBy("Invoices", "id", b.invoiceId); if (!i || i.project_id !== p.id || !i.pdf_file_id) throw new Error("Invoice not found.");
  if (!isStaff(me) && (i.status === "draft" || i.status === "void")) throw new Error("Invoice not found.");
  return { name: "Invoice " + (i.number || "") + ".pdf", data: "data:application/pdf;base64," + Utilities.base64Encode(DriveApp.getFileById(i.pdf_file_id).getBlob().getBytes()) };
};
/* ---------- #653 (Jesús, 17-dic «Acepto, constrúyelo»): the architect certifies each invoice, then the client pays ----------
   «Tom… va a darle clic al invoice… si apruebo, darle a aprobar y le aparezca a Mika… a Mika también ya le va a aparecer, nada más diciendo
   que está esperando el approval de Tom». Tom can certify less with a reason (A101 §5.1.1: the Owner pays what the Architect certifies). */
function certifiers(p) { if (billAud(p.billing_aud).indexOf("architect") < 0) return []; return rows("People").filter(function (x) { return x.role === "architect" && isTrue(x.active) && x.access !== "view" && splitIds(x.project_ids).indexOf(p.id) > -1; }); }
function billPeople(p, role) { return rows("People").filter(function (x) { return x.role === role && isTrue(x.active) && splitIds(x.project_ids).indexOf(p.id) > -1 && canBill(x, p); }); }
function invLink(p, inv) { return deep(p.id, "invoices") + "&inv=" + encodeURIComponent(inv.id); }
function mailCertRequest(p, invId) {
  var inv = findBy("Invoices", "id", invId); if (!inv) return; var due = cents(num(inv.amount) - num(inv.retainage)), arc = certifiers(p);
  arc.forEach(function (x) { sendMail(x.email, "Invoice " + inv.number + " is ready for your certification · " + p.name,
    "<p>Hi " + esc(first(x.name)) + ",</p><p>Blue Sierra's invoice <b>" + esc(inv.number) + "</b> for " + esc(p.name) + " is ready for you: <b>$" + money(due) + "</b>" + (inv.title ? " · " + esc(inv.title) : "") + ".</p><p>Open it to see every line, approve it, certify a different amount, or ask a question. " + esc(first((billPeople(p, "client")[0] || {}).name || "The owner")) + " pays once you approve.</p>" + button("Review & certify", invLink(p, inv))); });
  billPeople(p, "client").forEach(function (x) { sendMail(x.email, "Invoice " + inv.number + " · " + p.name,
    "<p>Hi " + esc(first(x.name)) + ",</p><p>Invoice <b>" + esc(inv.number) + "</b> is in your portal: $" + money(due) + (inv.due ? ", due " + esc(niceDay(inv.due)) : "") + ".</p><p>" + esc(first((arc[0] || {}).name || "Your architect")) + " reviews it first. We'll email you as soon as it's approved and ready to pay.</p>" + button("See the invoice", invLink(p, inv))); });
}
/* Jesús only: put an invoice that's already out back to «waiting for the architect» (2860 went out before this step existed). Sends nothing unless notify. */
ACTIONS.certReset = function (me, b) {
  if (me.role !== "admin" || me.preview) throw new Error("Only Jesús can do this.");
  var p = needProject(me, b.projectId), inv = findBy("Invoices", "id", b.invoiceId); if (!inv || inv.project_id !== p.id) throw new Error("Invoice not found.");
  if (!certifiers(p).length) throw new Error("This project has no architect who sees billing.");
  update("Invoices", "id", inv.id, { cert_status: "pending", cert_amount: "", cert_by: "", cert_at: "", cert_note: "" });
  if (b.notify) mailCertRequest(p, inv.id);
  return {};
};
ACTIONS.certifyInvoice = function (me, b) {
  var p = needProject(me, b.projectId), inv = findBy("Invoices", "id", b.invoiceId);
  if (!inv || inv.project_id !== p.id) throw new Error("Invoice not found.");
  var arc = me.role === "architect" && !me.preview && me.access !== "view" && canBill(me, p), adm = me.role === "admin" && !me.preview;
  if (!arc && !adm) throw new Error("Only the architect certifies invoices.");
  if (inv.status !== "sent" && inv.status !== "overdue") throw new Error("This invoice isn't waiting for a certificate.");
  var full = cents(num(inv.amount) - num(inv.retainage)), note = clean(b.note, 1000), who = me.name || me.email;
  if (b.decision === "question") {
    if (!note) throw new Error("Write the question.");
    postEvent(p, me, "invoice", "asked about invoice " + inv.number, note, "invoice:" + inv.id, "architect");
    rows("People").filter(function (x) { return x.role === "admin" && isTrue(x.active); }).forEach(function (x) { safeMail(function () { sendMail(x.email, who + " asked about invoice " + inv.number + " · " + p.name, "<p>" + esc(note) + "</p>" + button("Answer in the portal", deep(p.id, "messages", "architect"))); }, ""); });
    return {};
  }
  var amt = b.amount == null || b.amount === "" ? full : cents(num(b.amount));
  if (!(amt >= 0) || amt > full + 0.004) throw new Error("The certified amount can't be more than $" + money(full) + ".");
  if (amt < full - 0.004 && !note) throw new Error("Say why you're certifying less, so Blue Sierra can fix it on the next invoice.");
  update("Invoices", "id", inv.id, { cert_status: "approved", cert_amount: String(amt), cert_by: who + (adm && !arc ? " (recorded by Blue Sierra)" : ""), cert_at: now(), cert_note: note });
  postEvent(p, me, "invoice", "certified invoice " + inv.number, "$" + money(amt) + (amt < full - 0.004 ? " of $" + money(full) + " · " + note : "") + " · ready to pay", "invoice:" + inv.id, billChannel(p));
  billPeople(p, "client").forEach(function (x) { safeMail(function () { sendMail(x.email, "Invoice " + inv.number + " is approved and ready to pay · " + p.name,
    "<p>Hi " + esc(first(x.name)) + ",</p><p>" + esc(first(who)) + " certified invoice <b>" + esc(inv.number) + "</b>: <b>$" + money(amt) + "</b>" + (inv.due ? ", due " + esc(niceDay(inv.due)) : "") + ".</p>" + (amt < full - 0.004 ? "<p>" + esc(note) + "</p>" : "") + button("See it and pay", invLink(p, inv))); }, ""); });
  return {};
};
ACTIONS.billDoc = function (me, b) {
  var d = findBy("BillDocs", "id", b.docId); if (!d) throw new Error("Document not found.");
  var p = needProject(me, d.project_id); if (!billDocOk(me, p, d)) throw new Error("Document not found.");
  return { name: d.name, data: "data:application/pdf;base64," + Utilities.base64Encode(DriveApp.getFileById(d.file_id).getBlob().getBytes()) };
};
ACTIONS.billDocRemove = function (me, b) {
  billDocNeedWrite(me); var d = findBy("BillDocs", "id", b.docId); if (!d) return {};
  var p = needProject(me, d.project_id);
  try { DriveApp.getFileById(d.file_id).setTrashed(true); } catch (e) {}
  removeWhere("BillDocs", function (r) { return r.id === d.id; }); return { docs: billDocsOut(me, p) };
};
var _getProjectDocs = ACTIONS.getProject;
ACTIONS.getProject = function (me, b) {
  var r = _getProjectDocs(me, b);
  try { if (r && r.contract && r.project) { var p = findBy("Projects", "id", r.project.id); if (p) r.contract.docs = billDocsOut(me, p); } } catch (e) {}
  return r;
};

/* ---------- Photos waiting for Jesús's OK (Jesús, 26-nov): «no sale nada que yo no apruebe».
   New photos uploaded in the Photos tab are seen only by the team (office + crew) until an admin approves them;
   then the client and the architect see them. Photos inside a posted update stay as before (the update itself is the OK).
   Old photos (no status) count as approved. ---------- */
if (TABLES.Photos.indexOf("status") < 0) TABLES.Photos.push("status");
function photoHidden(ph) { return String(ph.status || "") === "review"; }
var _uploadPhotosReview = ACTIONS.uploadPhotos;
ACTIONS.uploadPhotos = function (me, b) {
  needStaff(me); var p = needProject(me, b.projectId), coverBefore = p.cover_file_id || "";
  var ids = savePhotos(me, p, b.photos || [], clean(b.caption, 300), "");
  var fids = {}; ids.forEach(function (id) { update("Photos", "id", id, { status: "review" }); var r = findBy("Photos", "id", id); if (r) fids[r.file_id] = 1; });
  var p2 = findBy("Projects", "id", p.id); if (p2 && fids[p2.cover_file_id]) update("Projects", "id", p.id, { cover_file_id: coverBefore });   // a photo waiting for OK never becomes the cover
  return { count: ids.length, review: ids.length };
};
ACTIONS.photoApprove = function (me, b) {
  if (me.role !== "admin" || me.preview) throw new Error("Only Jesús approves photos for the client.");
  var p = needProject(me, b.projectId), want = Array.isArray(b.photoIds) ? b.photoIds.map(String) : null;
  var list = rows("Photos").filter(function (ph) { return ph.project_id === p.id && photoHidden(ph) && (!want || want.indexOf(ph.id) > -1); });
  list.forEach(function (ph) { update("Photos", "id", ph.id, { status: "approved" }); });
  if (list.length && !p.cover_file_id) update("Projects", "id", p.id, { cover_file_id: list[0].file_id });
  if (list.length) postEvent(p, me, "photos", "shared " + list.length + (list.length === 1 ? " new photo" : " new photos"), "", "photos", "client");
  return { approved: list.length };
};
var _setCoverReview = ACTIONS.setCover;
ACTIONS.setCover = function (me, b) {
  var ph = rows("Photos").filter(function (r) { return r.project_id === b.projectId && r.file_id === String(b.fileId); })[0];
  if (ph && photoHidden(ph)) throw new Error("Approve the photo first: the client sees the cover.");
  return _setCoverReview(me, b);
};
var _getProjectPhotos = ACTIONS.getProject;
ACTIONS.getProject = function (me, b) {
  var r = _getProjectPhotos(me, b);
  try {
    if (r && r.photos && r.photos.length) {
      var st = {}; rows("Photos").forEach(function (ph) { if (photoHidden(ph)) st[ph.id] = 1; });
      if (isTeam(me)) r.photos.forEach(function (ph) { if (st[ph.id]) ph.review = true; });
      else r.photos = r.photos.filter(function (ph) { return !st[ph.id]; });
    }
  } catch (e) {}
  return r;
};

/* ---------- Project contacts (Jesús, 26-nov): everyone on the job in one list (permits, inspectors, architects, subs),
   with a tap to call or email. Team only by default; a contact marked «share» is also seen by the client and the architect. ---------- */
TABLES.Contacts = ["id", "project_id", "name", "company", "role", "grp", "email", "phone", "notes", "share", "sort", "at", "by"];
var CONTACT_GROUPS = ["architect", "civil", "structural", "geotech", "design", "gov", "utility", "owner", "client", "trades", "team"];
function contactsOut(me, p) {
  return rows("Contacts").filter(function (c) { return c.project_id === p.id && (isTeam(me) || isTrue(c.share)); })
    .sort(function (a, b) { return CONTACT_GROUPS.indexOf(a.grp) - CONTACT_GROUPS.indexOf(b.grp) || String(a.name).localeCompare(String(b.name)); })
    .map(function (c) { return { id: c.id, name: c.name, company: c.company, role: c.role, grp: CONTACT_GROUPS.indexOf(c.grp) > -1 ? c.grp : "trades", email: c.email, phone: c.phone, notes: isTeam(me) ? c.notes : "", share: isTrue(c.share) }; });
}
ACTIONS.saveContact = function (me, b) {
  needStaff(me); var p = needProject(me, b.projectId), f = b.contact || {};
  var row = { name: clean(f.name, 120), company: clean(f.company, 120), role: clean(f.role, 160), grp: CONTACT_GROUPS.indexOf(f.grp) > -1 ? f.grp : "trades",
    email: f.email ? normEmail(f.email) : "", phone: clean(f.phone, 40).replace(/[^\d+()\-. x]/g, ""), notes: clean(f.notes, 500), share: f.share ? "yes" : "", at: now(), by: me.name };
  if (!row.name) throw new Error("Write the contact's name.");
  if (row.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(row.email)) throw new Error("That email doesn't look right.");
  if (f.id) { var old = findBy("Contacts", "id", f.id); if (!old || old.project_id !== p.id) throw new Error("Contact not found."); update("Contacts", "id", f.id, row); }
  else { row.id = newId("k"); row.project_id = p.id; row.sort = String(Date.now()); insert("Contacts", row); }
  return { contacts: contactsOut(me, p) };
};
ACTIONS.deleteContact = function (me, b) {
  needStaff(me); var c = findBy("Contacts", "id", b.contactId); if (!c) return {};
  var p = needProject(me, c.project_id); removeWhere("Contacts", function (r) { return r.id === c.id; }); return { contacts: contactsOut(me, p) };
};
var _getProjectContacts = ACTIONS.getProject;
ACTIONS.getProject = function (me, b) {
  var r = _getProjectContacts(me, b);
  try { if (r && r.project) { var p = findBy("Projects", "id", r.project.id); if (p) r.contacts = contactsOut(me, p); } } catch (e) {}
  return r;
};

/* ======================================================================================================
   Marks on plans (Jesús, 27-nov: «que las personas puedan en los planos poner marks… y otra parte del equipo lo vea en campo
   como nota… como lo que estamos haciendo con el @»). A mark is a numbered pin on one sheet of a plan revision, with a note,
   replies and Open/Done. The team (office + crew) sees every mark on the plans it can see; the client and the architect see a
   mark only when it's shared with them (or they made it). Labor never sees plans. Notices go to the bell through the chat
   events the portal already has (#crew for the team, #client/#architect only when shared); "@Full Name" emails that person
   when they're not in the portal.
   ====================================================================================================== */
TABLES.PlanMarks = ["id", "project_id", "plan_id", "sheet_n", "x", "y", "num", "text", "aud", "status", "author", "author_email", "at", "done_by", "done_at", "edited_at", "shape", "files"];
TABLES.MarkReplies = ["id", "mark_id", "project_id", "author", "author_email", "at", "text", "files"];
/* Part 2 (Jesús, 27-nov: «sigue con la Parte 2, aún no puedo editar los planos»): a mark can be a drawing — a box, a cloud, an arrow
   or a pen line, in red, blue, green or orange — and carry photos. Open marks also show on the newer revisions of the same set
   (same sheet name), so nothing gets lost when Carl sends a new set. */
var MARK_KINDS = ["pin", "box", "cloud", "arrow", "pen"], MARK_COLORS = ["red", "blue", "green", "orange"];
function markShape(v) {
  var o = typeof v === "string" ? parseJson(v, null) : v; if (!o || typeof o !== "object") return { k: "pin", c: "red", p: [] };
  var k = MARK_KINDS.indexOf(o.k) > -1 ? o.k : "pin", c = MARK_COLORS.indexOf(o.c) > -1 ? o.c : "red";
  var pts = (Array.isArray(o.p) ? o.p : []).slice(0, 400).map(function (q) { return [Math.max(0, Math.min(1, Number(q && q[0]) || 0)), Math.max(0, Math.min(1, Number(q && q[1]) || 0))].map(function (z) { return Math.round(z * 10000) / 10000; }); });
  if (k === "pin") pts = [];
  else if (k === "pen") { if (pts.length < 2) throw new Error("Draw a longer line."); }
  else { pts = pts.slice(0, 2); if (pts.length < 2 || (Math.abs(pts[0][0] - pts[1][0]) < 0.004 && Math.abs(pts[0][1] - pts[1][1]) < 0.004)) throw new Error("Drag a bit more to draw it."); }
  return { k: k, c: c, p: pts };
}
function markFilesIn(p, list) {
  list = [].concat(list || []).filter(Boolean); if (!list.length) return [];
  if (list.length > 4) throw new Error("Up to 4 photos at a time.");
  list.forEach(function (f) { if (!/^image\/(jpeg|png|webp)$/.test(String(f.mime || ""))) throw new Error("Marks take photos (JPG or PNG)."); });
  return saveAttachments(p, list).map(function (f) { return { id: f.id, name: f.name }; });
}
function markFilesOut(v) { return parseJson(v, []).map(function (f) { return { id: f.id, thumb: img(f.id, 600), full: img(f.id, 2000) }; }); }
PREFETCH.getProject = (PREFETCH.getProject || []).concat(["PlanMarks", "MarkReplies", "CheckNotes"]);
["markAdd", "markReply", "markDone", "markShare", "markDelete"].forEach(function (a) { PREFETCH[a] = ["Projects", "People", "Plans", "PlanMarks", "MarkReplies", "Messages"]; });
var MARK_AUDS = ["client", "architect"];
function markAud(v) { return splitIds(v).filter(function (a, i, l) { return MARK_AUDS.indexOf(a) > -1 && l.indexOf(a) === i; }); }
function markLabor(me) { return typeof ttIsLabor === "function" && ttIsLabor(me); }
function markSees(me, m) { if (markLabor(me)) return false; if (isTeam(me)) return true; return (me.role === "client" || me.role === "architect") && markAud(m.aud).indexOf(me.role) > -1; }
function markCanWrite(me) { return !me.preview && !markLabor(me) && (isTeam(me) || me.role === "client" || me.role === "architect"); }
function markCanClose(me, m) { return !me.preview && (isStaff(me) || (me.role === "crew" && !markLabor(me)) || m.author_email === me.email); }
function markNeed(me, id) {
  var m = findBy("PlanMarks", "id", id); if (!m) throw new Error("That mark isn't there anymore.");
  var p = needProject(me, m.project_id), d = findBy("Plans", "id", m.plan_id);
  if (!d || !planVisible(d, me) || !markSees(me, m)) throw new Error("That mark isn't there anymore.");
  return { m: m, p: p, d: d };
}
function markSheetName(d, n) { var s = parseJson(d.sheets, []).filter(function (x) { return Number(x.n) === Number(n); })[0]; return (s && s.sheet) || "page " + n; }
function markOut(me, m, reps) {
  return { id: m.id, plan_id: m.plan_id, n: Number(m.sheet_n), x: num(m.x), y: num(m.y), num: Number(m.num) || 0, text: m.text,
    status: m.status === "done" ? "done" : "open", author: m.author, akey: keyOf(m.author_email), mine: m.author_email === me.email, at: m.at,
    done_by: m.done_by || "", done_at: m.done_at || "", edited_at: m.edited_at || "",
    shared: isTeam(me) ? markAud(m.aud) : [],                                      // an outsider never learns who else sees it
    canClose: markCanClose(me, m), canDelete: !me.preview && (me.role === "admin" || (m.author_email === me.email && !(reps || []).length)),
    shape: markShape(m.shape), files: markFilesOut(m.files), also: [],
    replies: (reps || []).map(function (r) { return { id: r.id, author: r.author, akey: keyOf(r.author_email), at: r.at, text: r.text, mine: r.author_email === me.email, files: markFilesOut(r.files) }; }) };
}
function marksOut(me, p) {
  if (markLabor(me)) return [];
  var plans = {}; rows("Plans").forEach(function (d) { if (d.project_id === p.id && planVisible(d, me)) plans[d.id] = 1; });
  var reps = {}; rows("MarkReplies").forEach(function (r) { if (r.project_id === p.id) (reps[r.mark_id] = reps[r.mark_id] || []).push(r); });
  // the revisions of each set, newest first, to carry open marks forward
  var sets = {}; rows("Plans").forEach(function (d) { if (d.project_id === p.id && plans[d.id] && d.status === "ready") (sets[d.set] = sets[d.set] || []).push(d); });
  Object.keys(sets).forEach(function (k) { sets[k].sort(function (a, b) { return String(b.at) < String(a.at) ? -1 : String(b.at) > String(a.at) ? 1 : 0; }); });
  var planOf = {}; rows("Plans").forEach(function (d) { if (plans[d.id]) planOf[d.id] = d; });
  return rows("PlanMarks").filter(function (m) { return m.project_id === p.id && plans[m.plan_id] && markSees(me, m); })
    .map(function (m) {
      var o = markOut(me, m, reps[m.id]), d0 = planOf[m.plan_id];
      if (o.status === "open" && d0) {
        var label = (parseJson(d0.sheets, []).filter(function (x) { return Number(x.n) === Number(m.sheet_n); })[0] || {}).sheet || "";
        (sets[d0.set] || []).filter(function (d) { return String(d.at) > String(d0.at); }).forEach(function (d) {
          var s2 = parseJson(d.sheets, []).filter(function (x) { return label ? x.sheet === label : Number(x.n) === Number(m.sheet_n); })[0];
          if (s2) o.also.push({ plan_id: d.id, n: Number(s2.n), from: d0.rev });
        });
      }
      return o;
    });
}
/* The bell: one chat event for the team (#crew is read by the office and the crew), one more per outside audience it's shared with. */
function markNotify(p, me, m, d, verb, text) {
  var what = verb + " " + d.set + " · " + markSheetName(d, m.sheet_n) + " (mark " + m.num + ")", ref = "mark:" + m.id + ":" + m.plan_id + ":" + m.sheet_n;
  postEvent(p, me, "mark", what, String(text || "").slice(0, 400), ref, "crew");
  markAud(m.aud).forEach(function (a) { postEvent(p, me, "mark", what, String(text || "").slice(0, 400), ref, a); });
  if (String(text || "").indexOf("@") < 0) return;
  membersOf(p).forEach(function (x) {
    if (x.email === me.email || !mentions(text, x.name) || !markSees(x, m) || isLive(x.email)) return;
    try { if (MailApp.getRemainingDailyQuota() < CONFIG.MAIL_RESERVE) return; } catch (e) {}
    safeMail(function () { sendMail(x.email, me.name + " mentioned you on a plan · " + p.name, "<p>Hi " + esc(first(x.name)) + ",</p><p><b>" + esc(me.name) + "</b> mentioned you on <b>" + esc(d.set + " · " + markSheetName(d, m.sheet_n)) + "</b> (mark " + m.num + ") on " + esc(p.name) + ":</p><blockquote style='border-left:3px solid #ddd;margin:0;padding-left:12px;color:#333'>" + nl2br(esc(text)) + "</blockquote>" + button("Open the plan", deep(p.id, "plans"))); });
  });
}
/* ---------- #680 (Jesús, 17-dic «Acepto, que Academy haga lo de las notas de Nayeli»): notes and questions on each to-do ----------
   Nayeli: «no puedo ponerle notas como feedback ahí, de cómo preguntar? o decir a qué te refieres o dame más detail».
   Notes stay on the to-do (never in Messages). They are the team's: a client or architect reads only the notes marked for them
   (their own notes always are). One email to whoever made the to-do and one to each person on it (plus @mentions), never twice. */
TABLES.CheckNotes = ["id", "item_id", "project_id", "author", "author_email", "at", "text", "files", "kind", "client", "answered_by", "answered_at"];
PREFETCH.listProjects = PREFETCH.listProjects.concat(["CheckNotes"]);
["ckNote", "ckNoteAnswered"].forEach(function (a) { PREFETCH[a] = ["Projects", "People", "Checklist", "CheckNotes"]; });
function ckRows() { try { return rows("CheckNotes"); } catch (e) { return []; } }
function ckSees(me, it) { return audOk(me, it.aud) || isAssigned(it, me.email); }
function ckNoteSees(me, n) { return !isOutside(me) || isTrue(n.client) || n.author_email === me.email; }
function ckOutsideSees(it) { var l = audList(it.aud); return !l.length || l.indexOf("client") > -1 || l.indexOf("architect") > -1; }
function ckNotesOut(me, itemId) {
  return ckRows().filter(function (n) { return n.item_id === itemId && ckNoteSees(me, n); }).map(function (n) {
    return { id: n.id, author: n.author, akey: keyOf(n.author_email), at: n.at, text: n.text, files: markFilesOut(n.files), kind: n.kind === "question" ? "question" : "note",
      client: isTrue(n.client), answered: !!n.answered_at, answered_by: n.answered_by || "", mine: n.author_email === me.email };
  });
}
function ckAsksFor(me, p, ck) {
  if (!me) return [];
  var items = {}; ck.forEach(function (c) { if (c.project_id === p.id && !isTrue(c.done) && (c.created_by === me.email || isAssigned(c, me.email)) && ckSees(me, c)) items[c.id] = c; });
  return ckRows().filter(function (n) { return n.project_id === p.id && items[n.item_id] && n.kind === "question" && !n.answered_at && n.author_email !== me.email && ckNoteSees(me, n); })
    .map(function (n) { return { id: n.item_id, item: items[n.item_id].item, q: String(n.text || "").slice(0, 90), by: n.author }; }).slice(0, 12);
}
function ckNotify(p, me, it, n) {
  var sent = {}; sent[me.email] = 1;
  var to = [it.created_by].concat(splitIds(it.assignee)), ppl = peopleIndex();
  membersOf(p).forEach(function (x) { if (mentions(n.text, x.name)) to.push(x.email); });
  to.forEach(function (email) {
    var x = ppl[email]; if (!email || sent[email] || !x || !isTrue(x.active)) return; sent[email] = 1;
    if (!ckSees(x, it) || !ckNoteSees(x, n)) return;                                   // a team note never reaches the client
    try { if (MailApp.getRemainingDailyQuota() < CONFIG.MAIL_RESERVE) return; } catch (e) {}
    var q = n.kind === "question";
    safeMail(function () { sendMail(x.email, me.name + (q ? " asked about a to-do" : " left a note on a to-do") + " · " + p.name,
      "<p>Hi " + esc(first(x.name)) + ",</p><p><b>" + esc(me.name) + "</b> " + (q ? "asked" : "wrote") + " on <b>" + esc(it.item) + "</b>:</p><blockquote style='border-left:3px solid #ddd;margin:0 0 12px;padding:4px 12px'>" + esc(n.text) + "</blockquote>" +
      button(q ? "Answer it" : "Open the to-do", deep(p.id, "checklist") + "&ck=" + encodeURIComponent(it.id))); }, "");
  });
}
ACTIONS.ckNote = function (me, b) {
  if (me.preview) throw new Error("You're in preview. Nothing is saved.");
  if (typeof markLabor === "function" && markLabor(me)) throw new Error("You can't write here.");
  var it = findBy("Checklist", "id", b.itemId); if (!it) throw new Error("That to-do isn't there anymore.");
  var p = needProject(me, it.project_id); if (!ckSees(me, it)) throw new Error("That to-do isn't there anymore.");
  var cid = /^cn[\w-]{6,30}$/.test(String(b.cid || "")) ? String(b.cid) : "";
  if (cid && ckRows().some(function (n) { return n.id === cid; })) return { notes: ckNotesOut(me, it.id) };   // sent again after a lost connection
  var text = clean(b.text, 2000), files = markFilesIn(p, b.files); if (!text && !files.length) throw new Error("Write the note.");
  if (!text) text = files.length === 1 ? "(photo)" : "(" + files.length + " photos)";
  var n = { id: cid || newId("cn"), item_id: it.id, project_id: p.id, author: me.name, author_email: me.email, at: now(), text: text, files: files.length ? JSON.stringify(files) : "",
    kind: b.kind === "question" ? "question" : "note", client: isOutside(me) || (!!b.client && isStaff(me) && ckOutsideSees(it)) ? "yes" : "", answered_by: "", answered_at: "" };
  insert("CheckNotes", n);
  ckNotify(p, me, it, n);
  return { notes: ckNotesOut(me, it.id) };
};
ACTIONS.ckNoteAnswered = function (me, b) {
  if (me.preview) throw new Error("You're in preview. Nothing is saved.");
  var n = findBy("CheckNotes", "id", b.noteId); if (!n) throw new Error("That note isn't there anymore.");
  var it = findBy("Checklist", "id", n.item_id); if (!it) throw new Error("That to-do isn't there anymore.");
  needProject(me, it.project_id); if (!ckSees(me, it) || !ckNoteSees(me, n)) throw new Error("That note isn't there anymore.");
  if (isOutside(me) && n.author_email !== me.email && it.created_by !== me.email && !isAssigned(it, me.email)) throw new Error("Blue Sierra marks this one.");
  update("CheckNotes", "id", n.id, b.open ? { answered_by: "", answered_at: "" } : { answered_by: me.name, answered_at: now() });
  return { notes: ckNotesOut(me, it.id) };
};
ACTIONS.markAdd = function (me, b) {
  if (!markCanWrite(me)) throw new Error("You can't add marks.");
  var p = needProject(me, b.projectId), d = findBy("Plans", "id", b.planId);
  if (!d || d.project_id !== p.id || !planVisible(d, me) || d.status !== "ready") throw new Error("That plan isn't here anymore.");
  var n = Number(b.n); if (!parseJson(d.sheets, []).some(function (x) { return Number(x.n) === n; })) throw new Error("That sheet isn't in this plan.");
  var x = Number(b.x), y = Number(b.y); if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) throw new Error("Tap on the sheet to place the mark.");
  var text = clean(b.text, 2000); if (!text) throw new Error("Write what the mark is about.");
  var shape = markShape(b.shape), files = markFilesIn(p, b.files);
  var aud = isTeam(me) ? markAud([].concat(b.share || []).join(",")) : [me.role];          // the client's or architect's own mark: they and the team
  var last = 0; rows("PlanMarks").forEach(function (r) { if (r.project_id === p.id) last = Math.max(last, Number(r.num) || 0); });
  var m = { id: newId("k"), project_id: p.id, plan_id: d.id, sheet_n: String(n), x: x.toFixed(4), y: y.toFixed(4), num: String(last + 1), text: text, aud: aud.join(","),
    status: "open", author: me.name, author_email: me.email, at: now(), done_by: "", done_at: "", edited_at: "", shape: shape.k === "pin" ? "" : JSON.stringify(shape), files: files.length ? JSON.stringify(files) : "" };
  insert("PlanMarks", m);
  markNotify(p, me, m, d, "marked", text);
  return { mark: markOut(me, m, []), marks: marksOut(me, p) };
};
ACTIONS.markReply = function (me, b) {
  if (!markCanWrite(me)) throw new Error("You can't reply here.");
  var k = markNeed(me, b.markId), text = clean(b.text, 2000), files = markFilesIn(k.p, b.files); if (!text && !files.length) throw new Error("Write a reply.");
  if (!text) text = files.length === 1 ? "(photo)" : "(" + files.length + " photos)";
  insert("MarkReplies", { id: newId("r"), mark_id: k.m.id, project_id: k.p.id, author: me.name, author_email: me.email, at: now(), text: text, files: files.length ? JSON.stringify(files) : "" });
  markNotify(k.p, me, k.m, k.d, "replied on", text);
  return { marks: marksOut(me, k.p) };
};
ACTIONS.markDone = function (me, b) {
  var k = markNeed(me, b.markId); if (!markCanClose(me, k.m)) throw new Error("Only the team or whoever made the mark can close it.");
  var done = b.done !== false && b.done !== "false";
  update("PlanMarks", "id", k.m.id, done ? { status: "done", done_by: me.name, done_at: now() } : { status: "open", done_by: "", done_at: "" });
  if (done) markNotify(k.p, me, Object.assign({}, k.m, { status: "done" }), k.d, "closed", k.m.text.slice(0, 160));
  return { marks: marksOut(me, k.p) };
};
ACTIONS.markShare = function (me, b) {
  if (!isStaff(me) || me.preview) throw new Error("Only the office shares marks with the client or the architect.");
  var k = markNeed(me, b.markId), aud = markAud([].concat(b.share || []).join(",")), was = markAud(k.m.aud);
  update("PlanMarks", "id", k.m.id, { aud: aud.join(",") });
  var added = aud.filter(function (a) { return was.indexOf(a) < 0; });
  added.forEach(function (a) { postEvent(k.p, me, "mark", "shared " + k.d.set + " · " + markSheetName(k.d, k.m.sheet_n) + " (mark " + k.m.num + ")", k.m.text.slice(0, 400), "mark:" + k.m.id + ":" + k.m.plan_id + ":" + k.m.sheet_n, a); });
  return { marks: marksOut(me, k.p) };
};
ACTIONS.markDelete = function (me, b) {
  var k = markNeed(me, b.markId), hasReplies = rows("MarkReplies").some(function (r) { return r.mark_id === k.m.id; });
  if (me.preview || !(me.role === "admin" || (k.m.author_email === me.email && !hasReplies))) throw new Error("Only Jesús deletes a mark that has replies.");
  removeWhere("MarkReplies", function (r) { return r.mark_id === k.m.id; }); removeWhere("PlanMarks", function (r) { return r.id === k.m.id; });
  return { marks: marksOut(me, k.p) };
};
var _getProjectMarks = ACTIONS.getProject;
ACTIONS.getProject = function (me, b) {
  var r = _getProjectMarks(me, b);
  try { if (r && r.project) { var p = findBy("Projects", "id", r.project.id); if (p) { r.marks = marksOut(me, p); r.canMark = markCanWrite(me); } } } catch (e) {}
  return r;
};

/* ====================================== Opening the portal in one request (28-nov, #157) ======================================
   Jesús: «Sí, ármalo». Opening as admin sent 5 requests at once (list, bell, Today, clock, presence). Google lines them up
   and each one pays ~2–3 s just to start, so the last answer came at ~11 s and the screen was complete at ~13 s.
   Now the page asks once: the project list, the bell, Today (office only) and the clock (office and crew) come back together
   (~3 s). Presence and "what's new" are asked a few seconds later. Each part is the same answer its own request gives,
   so nothing else changes; a part that fails comes back missing and the page asks for it on its own, as before. */
ACTIONS.boot = function (me, b) {
  var out = { list: ACTIONS.listProjects(me, {}) }, lm = out.list.me || {};
  try { out.activity = ACTIONS.activity(me, { limit: 40 }); } catch (e) {}
  if (isStaff(me)) try { out.today = ACTIONS.todayQueue(me, {}); } catch (e) {}
  if ((isStaff(me) || lm.crew) && ACTIONS.ttState) try { out.tt = ACTIONS.ttState(me, {}); } catch (e) {}
  return out;
};
READ_ONLY.boot = 1;
PREFETCH.boot = PREFETCH.listProjects.concat(PREFETCH.activity || []).filter(function (t, i, a) { return a.indexOf(t) === i; });
/* 28-nov, live check after @19: building Today from scratch takes ~10–13 s (the clock ~6 s), so waiting for it would hold the
   whole opening back. "boot" now brings Today and the clock only when they're already built (their short cache); otherwise it
   says so and the page asks for them on its own right after, while the list and the bell are already on screen. */
function bootReady(pfx, parts) {
  try { if (typeof TT_NOW !== "undefined" && TT_NOW) return true; return !!(typeof spdKey === "function" && typeof bigCacheGet === "function" && bigCacheGet(spdKey(pfx, parts))); } catch (e) { return false; }
}
ACTIONS.boot = function (me, b) {
  var out = { list: ACTIONS.listProjects(me, {}) }, lm = out.list.me || {};
  try { out.activity = ACTIONS.activity(me, { limit: 40 }); } catch (e) {}
  if (isStaff(me)) { if (bootReady("tdq:", [normEmail(me.email), 0, me.preview || ""])) { try { out.today = ACTIONS.todayQueue(me, {}); } catch (e) {} } else out.todayLater = true; }
  if ((isStaff(me) || lm.crew) && ACTIONS.ttState) { if (bootReady("tts:", [normEmail(me.email)])) { try { out.tt = ACTIONS.ttState(me, {}); } catch (e) {} } else out.ttLater = true; }
  return out;
};

/* ====================================== Today always ready (28-nov, #226 «Las dos») ======================================
   Building Today from scratch takes ~10–13 s on Google. The 5-minute keepWarm trigger (6 am–7 pm, Mon–Sat) now also builds
   Today (and the office's clock screen) for the office people who opened the portal in the last 6 hours, and keeps each one for
   6 minutes, so "boot" finds it ready and the whole screen comes in one ~3 s answer. Any save still starts a fresh copy
   (dataVer / ttVer are in the key); the next round, at most 5 minutes later, builds it again. */
var TD_KEEP_S = 360;
function tdKeyOf(me) { return spdKey("tdq:", [normEmail(me.email), 0, me.preview || ""]); }
function ttKeyOf(me) { return spdKey("tts:", [normEmail(me.email)]); }
var tdQueue2 = ACTIONS.todayQueue;
ACTIONS.todayQueue = function (me, b) {
  var out = tdQueue2(me, b);
  if (!TT_NOW && out && !out.cached && !(b && b.show_snoozed)) try { bigCachePut(tdKeyOf(me), out, TD_KEEP_S); } catch (e) {}
  return out;
};
var ttState2 = ACTIONS.ttState;
ACTIONS.ttState = function (me, b) {
  var out = ttState2(me, b);
  if (!TT_NOW && out && !out.cached && !(me && me.preview)) try { bigCachePut(ttKeyOf(me), out, TD_KEEP_S); } catch (e) {}
  return out;
};
/* who to keep ready: office people who opened the portal recently (boot writes them down) */
function tdWarmList() { try { return JSON.parse(CacheService.getScriptCache().get("tdwarm") || "{}"); } catch (e) { return {}; } }
function tdWarmNote(me) {
  if (!me || me.preview || !isStaff(me)) return;
  try { var l = tdWarmList(), now = Date.now(); l[normEmail(me.email)] = now; Object.keys(l).forEach(function (k) { if (now - l[k] > 6 * 3600 * 1000) delete l[k]; }); CacheService.getScriptCache().put("tdwarm", JSON.stringify(l), 21600); } catch (e) {}
}
var boot2 = ACTIONS.boot;
ACTIONS.boot = function (me, b) { tdWarmNote(me); return boot2(me, b); };
function warmToday() {
  var l = tdWarmList(), emails = Object.keys(l).slice(0, 8), done = 0;
  if (!emails.length) return 0;
  _ROWS = {};
  emails.forEach(function (email) {
    try {
      var me = findPerson(email); if (!me || !isTrue(me.active) || !isStaff(me)) return;
      me.projects = splitIds(me.project_ids); me.tokenHash = "";
      var c = CacheService.getScriptCache(); c.remove(tdKeyOf(me) + ":n"); c.remove(ttKeyOf(me) + ":n");   // rebuild even if the last copy is still alive: no gap
      ACTIONS.todayQueue(me, {}); if (ACTIONS.ttState) ACTIONS.ttState(me, {}); done++;
    } catch (e) {}
  });
  return done;
}
var keepWarm0 = keepWarm;
keepWarm = function () {
  var r = keepWarm0(); if (r !== "warm") return r;
  try { CacheService.getScriptCache().put("tdwarm:last", new Date().toISOString() + " " + warmToday(), 21600); } catch (e) {}
  return r;
};

/* ====================================== The Synology copy (28-nov, #226 «Las dos», #164 A) ======================================
   The Synology keeps a read-only copy of the portal sheet and answers the reading screens with this same code (~0.1 s instead
   of 2–13 s). Google hands it the copy: the Synology asks every 30 s with its key (only the key's sha256 lives here, the key never
   leaves the Synology). "syncCompare" lets the Synology check, person by person, that its answers are the same as Google's.
   Nothing here saves anything, and neither request makes Today's ready copy go stale. */
var SYNC_KEY_SHA_DEFAULT = "3b46fb5e8d931c3186538b035ea7793dc27eedb545f205fea09a9e50fc6afac8";
var SYNC_READS = { boot: 1, listProjects: 1, activity: 1, todayQueue: 1, ttState: 1, getProject: 1 };
var SYNC_PROPS_OK = /^(TT_[A-Z0-9_]+|LS_DEFAULT_RATE|LS_TARGET|LS_YARD|GR_RATES|WARM_ON|OX_CITY_LAST)$/;
var SYNC_PROPS_NO = /KEY|SECRET|TOKEN|PASS|CREDS|SIG|CLIENT|REALM|URL|HASH/i;
var SYNC_COMPARING = false;
function syncSameText(a, b) { if (a.length !== b.length) return false; var d = 0; for (var i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }
function syncKeyCheck(b) {
  var c = CacheService.getScriptCache(), fails = Number(c.get("syncfail") || 0);
  if (fails >= 20) throw new Error("No.");                                              // many wrong keys: 15 minutes off
  var want = String(cfgProps().getProperty("SYNC_KEY_SHA") || SYNC_KEY_SHA_DEFAULT).toLowerCase(), key = b && b.key;
  var ok = typeof key === "string" && key.length >= 32 && key.length <= 200 && syncSameText(sha(key), want);
  if (!ok) { try { c.put("syncfail", String(fails + 1), 900); } catch (e) {} throw new Error("No."); }
}
function syncVer() { return dataVer() + "|" + (typeof ttVer === "function" ? ttVer() : "0"); }
PUBLIC.syncPull = function (b) {
  syncKeyCheck(b);
  synSeen();
  var ver = syncVer();
  if (b.since && String(b.since) === ver) return { ver: ver, same: true };
  var id = PropertiesService.getScriptProperties().getProperty("PORTAL_SHEET_ID"); if (!id) throw new Error("No sheet.");
  var book = SpreadsheetApp.openById(id), names = Object.keys(TABLES).filter(function (t) { return !!book.getSheetByName(t); }), tabs = {};
  if (names.length) {
    var res = Sheets.Spreadsheets.Values.batchGet(id, { ranges: names.map(function (t) { return "'" + t + "'!A1:AZ"; }), valueRenderOption: "FORMATTED_VALUE" });
    (res.valueRanges || []).forEach(function (vr, i) { tabs[names[i]] = vr.values || []; });
    var ppl = tabs.People; if (ppl && ppl.length) {                                        // 16-dic (audit): PIN hashes and salts never leave the server (the copy only needs to know a PIN exists)
      var hd = ppl[0], ix = function (n) { return hd.indexOf(n); }, ih = ix("pin_hash"), is = ix("pin_salt");
      tabs.People = ppl.map(function (r, j) { if (!j) return r; r = r.slice(); if (ih > -1 && r[ih]) r[ih] = "set"; if (is > -1) r[is] = ""; return r; });
    }
  }
  var props = {}, all = PropertiesService.getScriptProperties().getProperties() || {};
  Object.keys(all).forEach(function (k) { if (SYNC_PROPS_OK.test(k) && !SYNC_PROPS_NO.test(k)) props[k] = all[k]; });
  return { ver: ver, tabs: tabs, props: props };
};
PUBLIC.syncCompare = function (b) {
  syncKeyCheck(b);
  var read = String(b.read || ""); if (!SYNC_READS[read]) throw new Error("Only the reading screens.");
  var me = findPerson(normEmail(b.as)); if (!me || !isTrue(me.active)) throw new Error("No such person.");
  me.projects = splitIds(me.project_ids); me.tokenHash = "";
  prefetch(["People"].concat(PREFETCH[read] || []));
  SYNC_COMPARING = true;
  try { return { as: normEmail(b.as), read: read, answer: ACTIONS[read](me, b.args || {}) }; } finally { SYNC_COMPARING = false; }
};
PUBLIC_NO_LOCK.syncPull = 1; PUBLIC_NO_LOCK.syncCompare = 1;
NO_BUMP.syncPull = 1; NO_BUMP.syncCompare = 1;                                            // reading the copy never makes Today stale
var tdWarmNote0 = tdWarmNote;
tdWarmNote = function (me) { if (!SYNC_COMPARING) tdWarmNote0(me); };                     // comparing someone doesn't keep their Today warm

/* ====================================== New sessions reach the Synology at once (30-nov) ======================================
   After a PIN or a code, the new session used to reach the Synology's copy 5-35 s later, so the first screens came from Google.
   Now Google tells the Synology right away: one signed message per new session (token hash, email, expiry), sent after the save
   lock is released, like the emails. The signing secret is made here once (never typed or copied by anyone) and handed to the
   Synology inside syncPull, which only answers with the Synology's key. If the Synology doesn't answer, logging in is the same as
   before and the pushes pause 5 minutes. */
var SESS_PUSH_URL = "https://synology.tail4d0c6d.ts.net/sesion";
var SESS_PUSH_Q = [];
function sessPushSecret() {
  var p = PropertiesService.getScriptProperties(), s = p.getProperty("SESSION_PUSH_SECRET");
  if (!s) { s = Utilities.getUuid().replace(/-/g, "") + Utilities.getUuid().replace(/-/g, ""); p.setProperty("SESSION_PUSH_SECRET", s); }
  return s;
}
function sessHex(bytes) { return bytes.map(function (b) { var v = (b < 0 ? b + 256 : b).toString(16); return v.length < 2 ? "0" + v : v; }).join(""); }
var newSession0 = newSession;
newSession = function (email) {
  var token = newSession0(email);
  try { SESS_PUSH_Q.push({ th: sha(token), em: email, ex: new Date(Date.now() + CONFIG.SESSION_DAYS * 864e5).toISOString() }); } catch (e) {}
  return token;
};
function sessPushFlush() {
  var list = SESS_PUSH_Q; SESS_PUSH_Q = []; if (!list.length) return;
  var c = CacheService.getScriptCache(); if (c.get("sesspush:off")) return;
  var url = cfgProps().getProperty("SESSION_PUSH_URL") || SESS_PUSH_URL, secret = sessPushSecret();
  var reqs = list.map(function (x) {
    var ts = Date.now(), sig = sessHex(Utilities.computeHmacSha256Signature(ts + "." + x.th + "." + x.em + "." + x.ex, secret));
    return { url: url, method: "post", contentType: "text/plain", payload: JSON.stringify({ th: x.th, em: x.em, ex: x.ex, ts: ts, sig: sig }), muteHttpExceptions: true, followRedirects: false };
  });
  try { var res = UrlFetchApp.fetchAll(reqs); if (res.some(function (r) { return r.getResponseCode() >= 500; })) c.put("sesspush:off", "1", 300); }
  catch (e) { try { c.put("sesspush:off", "1", 300); } catch (e2) {} }
}
var rtFlush1 = rtFlush;
rtFlush = function () { rtFlush1(); try { sessPushFlush(); } catch (e) {} };
var syncPull1 = PUBLIC.syncPull;
PUBLIC.syncPull = function (b) { var r = syncPull1(b); r.push = sessPushSecret(); return r; };   // only reached with the Synology's key

/* 30-nov («maximiza»): more reading screens can be compared against the Synology (Hours review, lunches, team, maintenance,
   outreach, growth, job costs, chat). Comparing only reads; the page uses the Synology for a screen only once it came out equal. */
["ttReview", "ttLunchList", "ttMyWeek", "listTeam", "chatFeed", "lsHome", "oxHome", "grHome", "jcProject", "jcSummary"].forEach(function (a) { if (ACTIONS[a]) SYNC_READS[a] = 1; });
/* Comparing the preview too: an admin seeing the portal as crew / client / architect (viewAs), built the same way doPost builds it. */
PUBLIC.syncCompare = function (b) {
  syncKeyCheck(b);
  var read = String(b.read || ""); if (!SYNC_READS[read]) throw new Error("Only the reading screens.");
  var me = findPerson(normEmail(b.as)); if (!me || !isTrue(me.active)) throw new Error("No such person.");
  me.projects = splitIds(me.project_ids); me.tokenHash = "";
  prefetch(["People"].concat(PREFETCH[read] || []));
  if (b.viewAs) {
    if (me.role !== "admin") throw new Error("Only Jesús can preview the portal.");
    if (!READ_ONLY[read]) throw new Error("You're in preview. Exit the preview to change things.");
    me = previewMe(b.viewAs); if (b.viewAsLs) me.preview_ls = String(b.viewAsLs).slice(0, 40);
  }
  SYNC_COMPARING = true;
  try { return { as: normEmail(b.as), viewAs: b.viewAs || "", read: read, answer: ACTIONS[read](me, b.args || {}) }; } finally { SYNC_COMPARING = false; }
};

/* 30-nov: more reading screens for the Synology comparison (Sareli: Where?, Change place, hours by job, names). */
["ttCaseDetail", "ttPlaceOptions", "ttPlaceHours", "ttRenameInfo", "ttAssignInfo"].forEach(function (a) { if (ACTIONS[a]) SYNC_READS[a] = 1; });

/* ---------- Signed change order as a PDF (Paquete 2, 12-dic): saved in Contract & billing → Documents. ---------- */
function coSignedPdf(p, it, name, email, at, h) {
  var amt = num(it.amount), lines = rows("ContractLines").filter(function (l) { return l.project_id === p.id && l.id !== it.id && (l.kind === "base" || l.status === "approved"); });
  var before = lines.reduce(function (a, l) { return a + num(l.amount); }, 0), sgn = function (v) { return (v < 0 ? "−$" : "+$") + money(Math.abs(v)); };
  var row = function (k, v, big) { return "<tr><td style='padding:9px 0;border-top:1px solid #ddd'>" + k + "</td><td style='padding:9px 0;border-top:1px solid #ddd;text-align:right;" + (big ? "font-size:17px;font-weight:700" : "font-weight:600") + "'>" + v + "</td></tr>"; };
  var html = "<html><body style='font-family:Helvetica,Arial,sans-serif;color:#111;margin:40px'>" +
    "<div style='font-size:20px;font-weight:800;letter-spacing:.14em'>BLUE SIERRA</div><div style='font-size:10px;letter-spacing:.3em;color:#666'>CONSTRUCTION</div>" +
    "<h1 style='font-size:22px;margin:34px 0 4px'>Change order" + (it.number ? " " + esc(it.number) : "") + "</h1><div style='color:#555'>" + esc(p.name) + (p.address ? " · " + esc(p.address) : "") + "</div>" +
    "<p style='font-size:16px;margin:24px 0 8px'><b>" + esc(it.title) + "</b></p>" +
    "<table style='width:100%;border-collapse:collapse;font-size:14px'>" + row("Contract before this change", "$" + money(before)) + row("This change order", sgn(amt)) + row("New contract total", "$" + money(before + amt), true) + "</table>" +
    "<div style='margin-top:36px;padding:16px;border:1px solid #ccc'><div style='color:#555;font-size:12px'>Approved and signed in the Blue Sierra client portal</div>" +
    "<div style='font-family:\"Brush Script MT\",cursive;font-size:30px;margin:10px 0 4px'>" + esc(name) + "</div><div style='font-size:12px;color:#333'>" + esc(name) + " · " + esc(email) + " · " + esc(at) + " (" + esc(CONFIG.TZ) + ")</div>" +
    "<div style='font-size:11px;color:#777;margin-top:8px'>The client typed their full name and checked “I approve this change order”. Fingerprint " + h + " covers the number, title and amount above.</div></div>" +
    "<p style='font-size:11px;color:#777;margin-top:30px'>" + esc(CONFIG.COMPANY) + "</p></body></html>";
  var fname = "Change order " + (it.number ? it.number + " " : "") + "signed · " + String(it.title).slice(0, 60) + ".pdf";
  var blob = Utilities.newBlob(html, "text/html", "co.html").getAs("application/pdf").setName(fname);
  var file = projectFolder(p).createFile(blob);                                         // private: no link sharing, served through the portal
  insert("BillDocs", { id: newId("b"), project_id: p.id, name: fname, file_id: file.getId(), level: "contract", at: now(), by: name, size: String(blob.getBytes().length) });
}

/* ---------- Online payments with Stripe Checkout (Paquete 2, 12-dic).
   The key lives only in Script Properties: STRIPE_SECRET = sk_test_… (test) or sk_live_… (real). Jesús pastes it himself.
   Without a key the portal is in DEMO: Jesús (and "Preview as client") sees the whole flow, nothing is charged and nothing is marked paid,
   and real clients don't see the button yet.
   An invoice is marked paid only after the server asks Stripe itself (with the secret key) — never because a browser says so.
   Pending payments are rechecked when someone opens the project (ACH bank payments take a few days). No webhook needed. ---------- */
TABLES.Payments = ["id", "project_id", "invoice_id", "session_id", "amount", "status", "email", "at", "paid_at", "mode", "method", "fee"];
READ_ONLY.payStart = 1; READ_ONLY.payCheck = 1; READ_ONLY.payWire = 1;   // they take the lock themselves only when they write
/* How the client can pay (Jesús, 12-dic: «I'd prefer wire… if they pay with Stripe, they pay all the charges»):
   - wire: Blue Sierra's bank details, typed by Jesús only in Script Properties (WIRE_INFO, "Label: value; Label: value").
     Never in the code (public repo), never cached in the browser: they're fetched when the client opens Pay.
   - ach: bank account through Stripe. No fee for the client (Stripe charges Blue Sierra 0.8%, max $5).
   - card: through Stripe, plus a card fee the client sees before paying (CARD_FEE_PCT, default 3%). */
function wireInfo() { return String(cfgProps().getProperty("WIRE_INFO") || "").split(/\s*[;\n]\s*/).map(function (x) { return x.trim(); }).filter(Boolean)
  .map(function (x) { var k = x.indexOf(":"); return k > 0 ? { k: x.slice(0, k).trim(), v: x.slice(k + 1).trim() } : { k: "", v: x }; }); }
function cardPct() { var v = cfgProps().getProperty("CARD_FEE_PCT"); v = v === null || v === undefined || v === "" ? 3 : Number(v); return isFinite(v) ? Math.max(0, Math.min(3, v)) : 3; }
function cardFee(amount) { return cents(amount * cardPct() / 100); }
function stripeKey() { return String(cfgProps().getProperty("STRIPE_SECRET") || "").trim(); }
function payMode() { var k = stripeKey(); return /^(sk|rk)_live_/.test(k) ? "live" : /^(sk|rk)_test_/.test(k) ? "test" : "demo"; }
function stripeApi(method, path, form) {
  var o = { method: method, headers: { Authorization: "Bearer " + stripeKey() }, muteHttpExceptions: true }; if (form) o.payload = form;
  var r = UrlFetchApp.fetch("https://api.stripe.com/v1/" + path, o), j = {}; try { j = JSON.parse(r.getContentText()); } catch (e) {}
  if (r.getResponseCode() >= 300) throw new Error("The payment page couldn't open (" + ((j.error && j.error.message) || "Stripe didn't answer") + ").");
  return j;
}
function invDue(inv) { var d = cents(num(inv.amount) - num(inv.retainage)); return inv.cert_status === "approved" && inv.cert_amount !== "" && inv.cert_amount != null ? Math.min(d, cents(num(inv.cert_amount))) : d; }   // the Owner pays what the Architect certifies (A101 §5.1.1)
function payable(inv) { return ["sent", "overdue"].indexOf(inv.status) > -1 && inv.cert_status !== "pending" && invDue(inv) >= 1; }
ACTIONS.payStart = function (me, b) {
  var p = needProject(me, b.projectId), mode = payMode();
  if (!canBill(me, p) && !me.preview) throw new Error("Only people who see billing can pay.");
  var inv = findBy("Invoices", "id", b.invoiceId); if (!inv || inv.project_id !== p.id || !payable(inv)) throw new Error("This invoice can't be paid online.");
  var method = b.method === "card" ? "card" : "ach", fee = method === "card" ? cardFee(invDue(inv)) : 0;
  if (mode === "demo") return { mode: "demo", amount: invDue(inv), number: inv.number, method: method, fee: fee };
  if (me.preview) throw new Error("You're in preview. Exit the preview to pay.");
  var back = CONFIG.PORTAL_URL + deep(p.id, "invoices");
  var form = { mode: "payment", customer_email: me.email, client_reference_id: inv.id, success_url: back + "&pay={CHECKOUT_SESSION_ID}", cancel_url: back,
    "payment_method_types[0]": method === "card" ? "card" : "us_bank_account",
    "line_items[0][quantity]": "1", "line_items[0][price_data][currency]": "usd", "line_items[0][price_data][unit_amount]": String(Math.round(invDue(inv) * 100)),
    "line_items[0][price_data][product_data][name]": "Invoice " + inv.number + " · " + p.name,
    "metadata[invoice_id]": inv.id, "metadata[project_id]": p.id, "payment_intent_data[metadata][invoice_id]": inv.id, "payment_intent_data[description]": "Blue Sierra · " + p.name + " · invoice " + inv.number };
  if (fee > 0) { form["line_items[1][quantity]"] = "1"; form["line_items[1][price_data][currency]"] = "usd"; form["line_items[1][price_data][unit_amount]"] = String(Math.round(fee * 100)); form["line_items[1][price_data][product_data][name]"] = "Card processing fee (" + cardPct() + "%)"; }
  var s = stripeApi("post", "checkout/sessions", form);
  withLock(function () { _ROWS = {}; insert("Payments", { id: newId("pay"), project_id: p.id, invoice_id: inv.id, session_id: s.id, amount: String(invDue(inv)), status: "open", email: me.email, at: now(), paid_at: "", mode: mode, method: method, fee: String(fee) }); });
  return { mode: mode, url: s.url };
};
ACTIONS.payWire = function (me, b) {
  var p = needProject(me, b.projectId); if (!canBill(me, p) && !me.preview) throw new Error("Only people who see billing can pay.");
  var inv = findBy("Invoices", "id", b.invoiceId); if (!inv || inv.project_id !== p.id || !payable(inv)) throw new Error("This invoice can't be paid now.");
  return { lines: wireInfo(), memo: "Invoice " + inv.number + " · " + p.name, amount: invDue(inv) };
};
ACTIONS.wireSent = function (me, b) {
  var p = needProject(me, b.projectId); if (!canBill(me, p)) throw new Error("Only people who see billing can pay.");
  var inv = findBy("Invoices", "id", b.invoiceId); if (!inv || inv.project_id !== p.id || !payable(inv)) throw new Error("This invoice can't be paid now.");
  if (rows("Payments").some(function (x) { return x.invoice_id === inv.id && x.method === "wire" && x.status === "wire_sent"; })) return {};
  insert("Payments", { id: newId("pay"), project_id: p.id, invoice_id: inv.id, session_id: "", amount: String(invDue(inv)), status: "wire_sent", email: me.email, at: now(), paid_at: "", mode: "wire", method: "wire", fee: "0" });
  postEvent(p, me, "invoice", "sent a wire for invoice " + inv.number, "$" + money(invDue(inv)) + " · Blue Sierra marks it Paid when it arrives", "invoice:" + inv.id, billChannel(p));
  notifyJesus(me.email, "Wire on its way · " + p.name, "<p><b>" + esc(me.name) + "</b> says they sent a wire for <b>invoice " + esc(inv.number) + "</b>: $" + money(invDue(inv)) + ".</p><p>When it shows in the bank, mark the invoice Paid in the portal.</p>" + button("Open the project", deep(p.id, "invoices")));
  return {};
};
/* Ask Stripe how a checkout went; mark the invoice paid when the money is in. Safe to call any number of times. */
function paySettle(pay) {
  var s = stripeApi("get", "checkout/sessions/" + encodeURIComponent(pay.session_id));
  var st = s.payment_status === "paid" ? "paid" : s.status === "expired" ? "expired" : s.status === "complete" ? "processing" : "open";
  if (st === pay.status) return st;
  withLock(function () {
    _ROWS = {}; var cur = findBy("Payments", "id", pay.id); if (!cur || cur.status === "paid") return;
    update("Payments", "id", pay.id, { status: st, paid_at: st === "paid" ? now() : "" });
    var inv = findBy("Invoices", "id", pay.invoice_id), p = findBy("Projects", "id", pay.project_id); if (!inv || !p) return;
    var bot = { name: "Online payment", email: pay.email, role: "client" };
    if (st === "processing") postEvent(p, bot, "invoice", "bank payment started for invoice " + inv.number, "$" + money(pay.amount) + " · it clears in a few business days", "invoice:" + inv.id, billChannel(p));
    if (st === "paid" && inv.status !== "paid") {
      update("Invoices", "id", inv.id, { status: "paid", paid_date: today(), updated_by: "stripe", updated_at: now() });
      postEvent(p, bot, "paid", "paid invoice " + inv.number + " online", "$" + money(pay.amount) + " received. Thank you!", "invoice:" + inv.id, billChannel(p));
      notifyJesus(pay.email, "💵 Paid online · " + p.name, "<p><b>Invoice " + esc(inv.number) + "</b> was paid online: $" + money(pay.amount) + " (" + (pay.mode === "live" ? "real money" : "Stripe test mode") + ").</p><p>It's marked Paid in the portal." + (inv.qb_id ? " Record the payment in QuickBooks too." : "") + "</p>" + button("Open the project", deep(p.id, "invoices")));
    }
  });
  return st;
}
ACTIONS.payCheck = function (me, b) {
  var p = needProject(me, b.projectId); if (payMode() === "demo") return { status: "demo" };
  var pay = rows("Payments").filter(function (x) { return x.project_id === p.id && x.session_id === String(b.sessionId || ""); })[0];
  if (!pay) throw new Error("Payment not found.");
  return { status: paySettle(pay) };
};
var _getProjectPay = ACTIONS.getProject;
ACTIONS.getProject = function (me, b) {
  var r = _getProjectPay(me, b);
  try {
    var p = r && r.project && findBy("Projects", "id", r.project.id);
    if (p && (canBill(me, p) || me.preview)) {
      var mode = payMode(); r.pay = { mode: mode, wire: wireInfo().length > 0, cardPct: cardPct() };
      if (mode !== "demo") rows("Payments").filter(function (x) { return x.project_id === p.id && (x.status === "open" || x.status === "processing"); }).slice(0, 3)
        .forEach(function (x) { try { paySettle(x); } catch (e) {} });
      r.pay.pending = rows("Payments").filter(function (x) { return x.project_id === p.id && (x.status === "processing" || x.status === "wire_sent"); }).map(function (x) { return x.invoice_id; });
    }
  } catch (e) {}
  return r;
};

/* ============ Invite = grow (Jesús, 15-dic, #576: «Acepto el #576, hazlo») ============
   1) Subs: the office asks a sub for a price on a scope. The sub gets a link (no login, no account) to send the price, the days
      it takes, notes and photos. The office sees it in the project's Costs tab and accepts or declines it.
   2) Everyone outside the team who sees the portal (its pages, its emails, the sub link) sees «Powered by Plasco · Run your jobs
      like this». It opens a short English sign-up for Plasco's early access; each lead is saved with where it came from (src). */
TABLES.SubBids = ["id", "project_id", "token", "sub_name", "sub_email", "company", "scope", "due", "status", "amount", "days", "notes", "files", "sent", "created_by", "created_at", "submitted_at", "decided_by", "decided_at"];
TABLES.PlascoLeads = ["id", "at", "name", "company", "email", "phone", "trade", "zip", "src", "ref"];
var SUB_ST = ["requested", "submitted", "accepted", "declined", "cancelled"];
function subByToken(t) {
  t = String(t || ""); if (!/^[a-f0-9]{32}$/.test(t)) throw new Error("This link isn't valid. Ask Blue Sierra for a new one.");
  var r = findBy("SubBids", "token", t); if (!r || r.status === "cancelled") throw new Error("This price request was closed. Ask Blue Sierra if you have questions.");
  return r;
}
function subLink(t) { return CONFIG.PORTAL_URL + "#sub=" + t; }
function subOut(r) {
  return { id: r.id, sub_name: r.sub_name, sub_email: r.sub_email, company: r.company, scope: r.scope, due: r.due, status: r.status, amount: r.amount === "" ? null : num(r.amount),
    days: r.days, notes: r.notes, files: parseJson(r.files, []), sent: isTrue(r.sent), created_by: r.created_by, created_at: r.created_at, submitted_at: r.submitted_at,
    decided_by: r.decided_by, decided_at: r.decided_at, link: subLink(r.token) };
}
function subMailHtml(p, r) {
  return "<p>Hi " + esc(first(r.sub_name)) + ",</p><p>" + esc(CONFIG.COMPANY) + " would like your price for this work on <b>" + esc(p.name) + "</b>" + (p.city ? " (" + esc(p.city) + ")" : "") + ":</p>" +
    "<blockquote style='margin:12px 0;padding:10px 14px;border-left:3px solid #111;background:#f6f5f2'>" + nl2br(esc(r.scope)) + "</blockquote>" +
    (r.due ? "<p>We'd like it by <b>" + esc(r.due) + "</b>.</p>" : "") +
    "<p>Send your price, how many days it takes and any photos from this link. No account or password needed.</p>" +
    "<p><a href='" + subLink(r.token) + "' style='display:inline-block;background:#111;color:#fff;padding:10px 18px;border-radius:999px;text-decoration:none'>Send your price</a></p>";
}
ACTIONS.subBids = function (me, b) {
  if (!isStaff(me)) throw new Error("Only the office sees sub prices.");
  var p = needProject(me, b.projectId);
  return { bids: rows("SubBids").filter(function (r) { return r.project_id === p.id; }).reverse().map(subOut) };
};
ACTIONS.subRequest = function (me, b) {
  if (!isStaff(me) || me.preview) throw new Error("Only the office asks subs for prices.");
  var p = needProject(me, b.projectId), email = normEmail(b.email), name = clean(b.name, 120), scope = clean(b.scope, 3000);
  if (!name) throw new Error("Add the sub's name.");
  if (!scope) throw new Error("Describe the work you need priced.");
  if (email && (email.length > 200 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))) throw new Error("That email doesn't look right.");
  if (b.send && !email) throw new Error("Add the sub's email to send the link, or uncheck “Email the link”.");
  var due = /^\d{4}-\d{2}-\d{2}$/.test(String(b.due || "")) ? b.due : "";
  var r = { id: newId("sb"), project_id: p.id, token: Utilities.getUuid().replace(/-/g, ""), sub_name: name, sub_email: email, company: clean(b.company, 120), scope: scope, due: due,
    status: "requested", sent: b.send ? "yes" : "", created_by: me.name, created_at: now() };
  insert("SubBids", r);
  if (b.send) safeMail(function () { sendMail(email, "Price request from " + CONFIG.COMPANY + " · " + p.name, subMailHtml(p, r)); }, "Saved, but the email to " + email + " didn't go out. Copy the link and send it yourself.");
  return { bid: subOut(r) };
};
ACTIONS.subBidSet = function (me, b) {
  if (!isStaff(me) || me.preview) throw new Error("Only the office decides on sub prices.");
  var r = findBy("SubBids", "id", b.id); if (!r) throw new Error("That price request isn't there anymore.");
  needProject(me, r.project_id);
  var st = String(b.status || ""); if (["accepted", "declined", "cancelled", "submitted", "requested"].indexOf(st) < 0) throw new Error("Pick accept or decline.");
  if ((st === "accepted" || st === "declined") && r.status !== "submitted" && r.status !== "accepted" && r.status !== "declined") throw new Error("The sub hasn't sent a price yet.");
  var undo = st === "submitted" || st === "requested";
  update("SubBids", "id", r.id, { status: undo ? (r.amount === "" ? "requested" : "submitted") : st, decided_by: undo ? "" : me.name, decided_at: undo ? "" : now() });
  return { bid: subOut(findBy("SubBids", "id", r.id)) };
};
PUBLIC.subOpen = function (b) {
  var r = subByToken(b.t), p = findBy("Projects", "id", r.project_id) || {};
  return { company: CONFIG.COMPANY, project: p.name || "", city: p.city || "", scope: r.scope, due: r.due, sub_name: r.sub_name, status: r.status,
    mine: r.amount === "" ? null : { amount: num(r.amount), days: r.days, notes: r.notes, photos: parseJson(r.files, []).length, at: r.submitted_at } };
};
PUBLIC.subSubmit = function (b) {
  var r = subByToken(b.t), p = findBy("Projects", "id", r.project_id);
  if (!p) throw new Error("This price request was closed. Ask Blue Sierra if you have questions.");
  if (r.status === "accepted" || r.status === "declined") throw new Error("Blue Sierra already decided on this price. Call the office if something changed.");
  var cache = CacheService.getScriptCache(), ck = "sub:" + r.token, n = Number(cache.get(ck) || 0);
  if (n >= 10) throw new Error("Too many tries. Wait an hour, or call Blue Sierra.");
  cache.put(ck, String(n + 1), 3600);
  var amount = num(b.amount); if (!(amount > 0) || amount > 10000000) throw new Error("Type your price in dollars.");
  var photos = Array.isArray(b.photos) ? b.photos : []; if (photos.length > 8) throw new Error("Up to 8 photos.");
  var files = parseJson(r.files, []);
  photos.forEach(function (ph, i) { files.push(saveFile(p, ph, "Sub price · " + (r.company || r.sub_name) + " · " + (files.length + 1) + ".jpg", true)); });
  update("SubBids", "id", r.id, { amount: String(Math.round(amount * 100) / 100), days: clean(b.days, 40), notes: clean(b.notes, 3000), files: JSON.stringify(files.slice(-24)), status: "submitted", submitted_at: now() });
  notifyJesus(r.sub_email || r.token, "Price from " + (r.company || r.sub_name) + " · " + p.name,
    "<p><b>" + esc(r.company || r.sub_name) + "</b> sent a price on <b>" + esc(p.name) + "</b>: <b>$" + money(amount) + "</b>" + (b.days ? " · " + esc(clean(b.days, 40)) : "") + "</p>" +
    "<p style='color:#555'>" + nl2br(esc(r.scope.slice(0, 600))) + "</p>" + (b.notes ? "<p>" + nl2br(esc(clean(b.notes, 1500))) + "</p>" : "") + button("See it in Costs", deep(p.id, "costs")));
  return { done: true };
};
PUBLIC.plascoLead = function (b) {
  if (b.website) return { done: true };                                                   // a bot filled the hidden field
  var email = normEmail(b.email), name = clean(b.name, 120);
  if (!name) throw new Error("Add your name.");
  if (!email || email.length > 200 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("That email doesn't look right.");
  var cache = CacheService.getScriptCache(), n = Number(cache.get("leads:h") || 0);
  if (n >= 40) throw new Error("Too many sign-ups right now. Try again in an hour.");
  cache.put("leads:h", String(n + 1), 3600);
  if (rows("PlascoLeads").some(function (x) { return x.email === email; })) return { done: true, again: true };
  var lead = { id: newId("pl"), at: now(), name: name, company: clean(b.company, 120), email: email, phone: clean(b.phone, 40), trade: clean(b.trade, 60), zip: clean(b.zip, 10),
    src: clean(b.src, 40).replace(/[^\w-]/g, "") || "portal", ref: clean(b.ref, 60) };
  insert("PlascoLeads", lead);
  notifyJesus(email, "New Plasco sign-up from the portal · " + (lead.company || name),
    "<p><b>" + esc(name) + "</b>" + (lead.company ? " · " + esc(lead.company) : "") + "<br>" + esc(email) + (lead.phone ? " · " + esc(lead.phone) : "") + "<br>" + esc(lead.trade || "trade not given") + (lead.zip ? " · ZIP " + esc(lead.zip) : "") + "</p>" +
    "<p style='color:#555'>Came from: " + esc(lead.src) + ". Saved in the portal sheet, tab PlascoLeads.</p>");
  return { done: true };
};
