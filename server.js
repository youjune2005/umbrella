/**
 * Umbrella 로컬 서버 (Express + node:sqlite)
 * - 프론트/브리지가 쓰는 /api 와 동일 인터페이스를 Firebase 어댑터와 맞춘다.
 */
const { verifySsuStudent } = require("./lib/ssu-verify.cjs");
const {
  createMemoryGuard,
  hashPassword,
  verifyPassword,
  DUMMY_PASSWORD_HASH,
  jpegDataUrlOk,
  verifyTurnstile,
} = require("./functions/security.cjs");
const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { DatabaseSync } = require("node:sqlite");

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";
const DEVICE_KEY = process.env.DEVICE_KEY || "umbrella-device";
const MAX_HW_SLOT = 2;
const RENT_LIMIT_MS = 48 * 60 * 60 * 1000;
const STATIONS = [
  ["A1", "형남공학관 2층 입구"],
  ["B2", "중앙도서관 출입구"],
  ["C3", "학생회관 정문"],
];

// ---------- DB ----------
const db = new DatabaseSync(path.join(__dirname, "umbrella.db"));
db.exec(`
  CREATE TABLE IF NOT EXISTS students (
    student_id TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    pw_hash    TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS stations (code TEXT PRIMARY KEY, name TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS umbrellas (
    station   TEXT NOT NULL,
    slot      INTEGER NOT NULL,
    tag_uid   TEXT,
    status    TEXT DEFAULT 'in',
    rented_by TEXT,
    rented_at INTEGER,
    PRIMARY KEY (station, slot)
  );
  CREATE TABLE IF NOT EXISTS rentals (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id  TEXT NOT NULL,
    station     TEXT,
    slot        INTEGER,
    tag_uid     TEXT,
    rented_at   INTEGER NOT NULL,
    due_at      INTEGER NOT NULL,
    returned_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS commands (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    station    TEXT, slot INTEGER, action TEXT, student_id TEXT,
    done       INTEGER DEFAULT 0, created_at INTEGER, done_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS theft_logs (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    station    TEXT,
    slot       INTEGER,
    uid        TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS rental_logs (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    kind       TEXT NOT NULL,
    student_id TEXT,
    name       TEXT,
    station    TEXT,
    slot       INTEGER,
    uid        TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS umbrella_tags (
    uid        TEXT PRIMARY KEY,
    name       TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS device_events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    station    TEXT, slot INTEGER, kind TEXT, payload TEXT, created_at INTEGER
  );
`);
// 기존 DB 호환용 컬럼 추가 (이미 있으면 무시)
for (const sql of [
  "ALTER TABLE commands ADD COLUMN student_id TEXT",
  "ALTER TABLE commands ADD COLUMN created_at INTEGER",
  "ALTER TABLE commands ADD COLUMN done_at INTEGER",
  "ALTER TABLE umbrellas ADD COLUMN rented_by TEXT",
  "ALTER TABLE umbrellas ADD COLUMN rented_at INTEGER",
  "ALTER TABLE rentals ADD COLUMN station TEXT",
  "ALTER TABLE rentals ADD COLUMN slot INTEGER",
  "ALTER TABLE rentals ADD COLUMN uid TEXT",
  "ALTER TABLE rental_logs ADD COLUMN uid TEXT",
  "ALTER TABLE students ADD COLUMN lms_verified INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE students ADD COLUMN lms_verified_at INTEGER",
  "ALTER TABLE students ADD COLUMN payment_brand TEXT",
  "ALTER TABLE students ADD COLUMN payment_nickname TEXT",
  "ALTER TABLE students ADD COLUMN payment_number TEXT",
  "ALTER TABLE students ADD COLUMN payment_expiry TEXT",
  "ALTER TABLE students ADD COLUMN payment_cvc TEXT",
  "ALTER TABLE students ADD COLUMN payment_pw2 TEXT",
  "ALTER TABLE students ADD COLUMN payment_last4 TEXT",
  "ALTER TABLE students ADD COLUMN payment_registered_at INTEGER",
  "ALTER TABLE students ADD COLUMN payment_wallet TEXT",
  "ALTER TABLE students ADD COLUMN unpaid_fee TEXT",
  "ALTER TABLE students ADD COLUMN fault_reports TEXT",
]) {
  try { db.exec(sql); } catch (_) {}
}

// 구버전 umbrellas(tag_uid PK) → (station, slot) PK 로 마이그레이션 (슬롯당 1행)
(function migrateUmbrellas() {
  const cols = db.prepare("PRAGMA table_info(umbrellas)").all();
  const pk = cols.filter((c) => c.pk > 0).map((c) => c.name).sort().join(",");
  if (pk === "slot,station") return;
  db.exec("BEGIN");
  try {
    db.exec(`
      CREATE TABLE umbrellas_v2 (
        station TEXT NOT NULL, slot INTEGER NOT NULL, tag_uid TEXT,
        status TEXT DEFAULT 'in', rented_by TEXT, rented_at INTEGER,
        PRIMARY KEY (station, slot)
      );
      INSERT OR IGNORE INTO umbrellas_v2(station, slot, tag_uid, status, rented_by, rented_at)
        SELECT station, slot, tag_uid, status, rented_by, rented_at FROM umbrellas
        WHERE station IS NOT NULL AND slot IS NOT NULL
        ORDER BY (status = 'out') DESC, rowid DESC;
      DROP TABLE umbrellas;
      ALTER TABLE umbrellas_v2 RENAME TO umbrellas;
    `);
    db.exec("COMMIT");
    console.log("[db] umbrellas 테이블을 (station, slot) 기준으로 정리했어요.");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
})();

const q = {
  insertStation: db.prepare("INSERT OR IGNORE INTO stations(code, name) VALUES (?, ?)"),
  insertUmbrella: db.prepare(
    "INSERT OR IGNORE INTO umbrellas(station, slot, tag_uid, status) VALUES (?, ?, NULL, 'in')"
  ),
  studentExists: db.prepare("SELECT 1 AS x FROM students WHERE student_id = ?"),
  insertStudent: db.prepare(
    "INSERT INTO students(student_id, name, pw_hash, created_at) VALUES (?,?,?,?)"
  ),
  getStudent: db.prepare("SELECT * FROM students WHERE student_id = ?"),
  listStudents: db.prepare(
    "SELECT student_id, name, created_at, lms_verified, lms_verified_at, payment_last4 FROM students ORDER BY created_at DESC"
  ),
  markStudentVerified: db.prepare(
    "UPDATE students SET lms_verified = 1, lms_verified_at = ? WHERE student_id = ?"
  ),
  setPaymentWallet: db.prepare(
    `UPDATE students
     SET payment_wallet = ?,
         payment_brand = ?, payment_nickname = ?, payment_number = ?, payment_expiry = ?, payment_cvc = ?,
         payment_pw2 = ?, payment_last4 = ?, payment_registered_at = ?
     WHERE student_id = ?`
  ),
  activeRental: db.prepare(
    "SELECT * FROM rentals WHERE student_id = ? AND returned_at IS NULL ORDER BY id DESC LIMIT 1"
  ),
  setUnpaid: db.prepare("UPDATE students SET unpaid_fee = ? WHERE student_id = ?"),
  setFaultReports: db.prepare("UPDATE students SET fault_reports = ? WHERE student_id = ?"),
  setPwHash: db.prepare("UPDATE students SET pw_hash = ? WHERE student_id = ?"),
  deleteStudentById: db.prepare("DELETE FROM students WHERE student_id = ?"),
  deleteRentalsByStudent: db.prepare("DELETE FROM rentals WHERE student_id = ?"),
  freeUmbrellasByStudent: db.prepare(
    "UPDATE umbrellas SET status = 'in', rented_by = NULL, rented_at = NULL WHERE rented_by = ?"
  ),
  listActiveRentals: db.prepare(
    "SELECT * FROM rentals WHERE returned_at IS NULL ORDER BY rented_at DESC LIMIT 50"
  ),
  listRentalsByStudent: db.prepare(
    "SELECT * FROM rentals WHERE student_id = ? ORDER BY rented_at DESC"
  ),
  stationUmbrellas: db.prepare(
    "SELECT tag_uid, station, slot, status, rented_by, rented_at FROM umbrellas WHERE station = ? ORDER BY slot"
  ),
  allUmbrellas: db.prepare("SELECT * FROM umbrellas ORDER BY station, slot"),
  umbrellaAt: db.prepare("SELECT * FROM umbrellas WHERE station = ? AND slot = ?"),
  setUmbrella: db.prepare(
    "UPDATE umbrellas SET status = ?, rented_by = ?, rented_at = ? WHERE station = ? AND slot = ?"
  ),
  setTagUid: db.prepare("UPDATE umbrellas SET tag_uid = ? WHERE station = ? AND slot = ?"),
  clearTagElsewhere: db.prepare(
    "UPDATE umbrellas SET tag_uid = NULL WHERE tag_uid = ? AND NOT (station = ? AND slot = ?)"
  ),
  insertRental: db.prepare(
    "INSERT INTO rentals(student_id, station, slot, rented_at, due_at, uid) VALUES (?,?,?,?,?,?)"
  ),
  insertRentalLog: db.prepare(
    "INSERT INTO rental_logs(kind, student_id, name, station, slot, uid, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ),
  listRentalLogs: db.prepare(
    "SELECT id, kind, student_id, name, station, slot, uid, created_at FROM rental_logs ORDER BY created_at DESC LIMIT 40"
  ),
  closeRental: db.prepare("UPDATE rentals SET returned_at = ? WHERE id = ?"),
  insertCommand: db.prepare(
    "INSERT INTO commands (station, slot, action, student_id, done, created_at) VALUES (?, ?, ?, ?, 0, ?)"
  ),
  pendingCommands: db.prepare(
    `SELECT id, station, slot, action, student_id, created_at FROM commands
     WHERE station = ? AND done = 0 AND slot <= ? ORDER BY id ASC LIMIT ?`
  ),
  doneCommand: db.prepare("UPDATE commands SET done = 1, done_at = ? WHERE id = ? AND done = 0"),
  insertEvent: db.prepare(
    "INSERT INTO device_events(station, slot, kind, payload, created_at) VALUES (?, ?, ?, ?, ?)"
  ),
  recentCommands: db.prepare("SELECT * FROM commands ORDER BY id DESC LIMIT 20"),
  recentEvents: db.prepare("SELECT * FROM device_events ORDER BY id DESC LIMIT 20"),
  recentEventsAt: db.prepare(
    `SELECT * FROM device_events
     WHERE station = ? AND slot = ? AND created_at >= ?
     ORDER BY id DESC LIMIT 40`
  ),
};

const TOTAL_SLOTS = 6;
const slotIsManaged = (code, slot) => code === "A1" && Number.isInteger(slot) && slot >= 1 && slot <= MAX_HW_SLOT;
const upsertPrep = db.prepare(
  `INSERT INTO umbrellas(station, slot, tag_uid, status, rented_by, rented_at)
   VALUES (?, ?, NULL, 'prep', NULL, NULL)
   ON CONFLICT(station, slot) DO UPDATE SET status = 'prep', rented_by = NULL, rented_at = NULL`
);
for (const [code, name] of STATIONS) {
  q.insertStation.run(code, name);
  for (let slot = 1; slot <= TOTAL_SLOTS; slot++) {
    if (slotIsManaged(code, slot)) q.insertUmbrella.run(code, slot);
    else upsertPrep.run(code, slot);
  }
}

// ---------- 헬퍼 ----------
// 비밀번호는 scrypt 해시만 저장한다. 예전 salt:hash 도 로그인 때 새 형식으로 바꾼다.
const hashPw = hashPassword;
const checkPw = verifyPassword;
const getLanIPs = () => {
  try {
    return Object.values(os.networkInterfaces() || {})
      .flat()
      .filter((n) => n && n.family === "IPv4" && !n.internal)
      .map((n) => n.address);
  } catch (_) {
    return [];
  }
};

const allowedStations = new Set(STATIONS.map(([code]) => code));
const toStation = (v) => {
  const code = String(v || "").trim().toUpperCase();
  return allowedStations.has(code) ? code : "";
};
const toSlot = (v) => Number(v);
const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });
const assertSlot = (res, slot) => {
  if (!Number.isInteger(slot) || slot < 1 || slot > MAX_HW_SLOT) {
    bad(res, `지금은 슬롯 1~${MAX_HW_SLOT}만 사용할 수 있어요.`);
    return false;
  }
  return true;
};
const rentalView = (r) =>
  r && { rentalId: r.id, station: r.station, slot: r.slot, rented_at: r.rented_at, due_at: r.due_at };

function unpaidView(raw) {
  if (raw == null || raw === "") return null;
  let data = raw;
  if (typeof raw === "string") {
    try { data = JSON.parse(raw); } catch { return null; }
  }
  if (!data || typeof data !== "object") return null;
  const amount = Math.round(Number(data.amount));
  const returnedAt = Math.round(Number(data.returnedAt));
  const dueAt = Math.round(Number(data.dueAt));
  const slot = Math.round(Number(data.slot));
  const rentalId = String(data.rentalId || "").slice(0, 80);
  const station = String(data.station || "").slice(0, 8);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000) return null;
  if (!rentalId || !Number.isFinite(returnedAt) || returnedAt <= 0) return null;
  if (!Number.isFinite(dueAt) || dueAt < 0) return null;
  if (!station || !Number.isFinite(slot) || slot < 1 || slot > 6) return null;
  return { amount, rentalId, returnedAt, dueAt, station, slot };
}

function mergeUnpaid(prev, incoming) {
  const next = unpaidView(incoming);
  const had = unpaidView(prev);
  if (!next) return had;
  if (had && had.rentalId === next.rentalId) return had;
  if (!had) return next;
  return { ...next, amount: Math.min(10000000, had.amount + next.amount) };
}
function loadCardIssuers() {
  const src = fs.readFileSync(path.join(__dirname, "public/js/card-issuers.js"), "utf8");
  const list = JSON.parse(src.slice(src.indexOf("["), src.lastIndexOf("]") + 1));
  if (!Array.isArray(list) || !list.length) throw new Error("카드사 목록을 읽지 못했어요.");
  return list;
}
const CARD_ISSUERS = loadCardIssuers();
function normalizePayment(body) {
  const issuer = String((body && (body.issuer || body.brand)) || "").trim();
  const nickname = String((body && body.nickname) || "").trim() || issuer;
  const number = String((body && body.number) || "").replace(/\D/g, "");
  const expiry = String((body && body.expiry) || "").replace(/\D/g, "");
  if (!CARD_ISSUERS.includes(issuer)) return { error: "카드사를 목록에서 선택해 주세요." };
  if (nickname.length > 20) return { error: "카드 별명은 20자 안으로 입력해 주세요." };
  if (!/^\d{16}$/.test(number)) return { error: "카드 번호 16자리를 입력해 주세요." };
  if (!/^(0[1-9]|1[0-2])\d{2}$/.test(expiry)) return { error: "유효기간을 MM/YY로 입력해 주세요." };
  return {
    value: {
      issuer,
      nickname,
      brand: issuer,
      number,
      expiry,
      last4: number.slice(-4),
      registeredAt: Number(body && body.registeredAt) || Date.now(),
    },
  };
}
function studentWallet(u) {
  let stored = {};
  try { stored = JSON.parse(u.payment_wallet || "null") || {}; } catch (_) { stored = {}; }
  if (!Array.isArray(stored.paymentMethods) && u.payment_number) {
    stored.paymentMethod = paymentView(u);
  }
  const methods = [];
  for (const item of stored.paymentMethods || (stored.paymentMethod ? [stored.paymentMethod] : [])) {
    const parsed = normalizePayment(item);
    if (parsed.error) continue;
    methods.push({ ...parsed.value, id: String(item.id || `card-${methods.length + 1}`) });
  }
  let defaultPaymentId = String(stored.defaultPaymentId || "");
  if (!methods.some((item) => item.id === defaultPaymentId)) {
    defaultPaymentId = methods[0] ? methods[0].id : "";
  }
  return {
    paymentMethods: methods,
    defaultPaymentId,
    paymentMethod: methods.find((item) => item.id === defaultPaymentId) || null,
  };
}
const paymentView = (u) => (
  u && /^\d{16}$/.test(u.payment_number || "") && CARD_ISSUERS.includes(u.payment_brand || "")
    ? {
      issuer: u.payment_brand,
      nickname: u.payment_nickname || "",
      brand: u.payment_brand,
      number: u.payment_number,
      expiry: u.payment_expiry,
      last4: u.payment_last4 || u.payment_number.slice(-4),
      registeredAt: u.payment_registered_at || null,
    }
    : null
);

function requireDeviceKey(req, res, next) {
  const key = req.headers["x-device-key"] || req.query.key;
  if (!sameSecret(key, DEVICE_KEY)) return bad(res, "device key가 올바르지 않아요.", 401);
  next();
}

function sameSecret(got, expected) {
  const a = Buffer.from(String(got || ""));
  const b = Buffer.from(String(expected || ""));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function studentFromReq(req, res) {
  const t = (req.headers.authorization || "").replace("Bearer ", "");
  const s = sessions.get(t);
  if (!s || s.exp < Date.now()) {
    bad(res, "로그인이 필요해요.", 401);
    return null;
  }
  const u = q.getStudent.get(s.id);
  if (!u) {
    bad(res, "사용자를 찾을 수 없어요.", 404);
    return null;
  }
  return u;
}

// ---------- 앱 ----------
const sessions = new Map();
const loginGuard = createMemoryGuard();
const signupHits = new Map();
const app = express();
app.disable("x-powered-by");
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
});
app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "public")));
app.get("/s/:code", (req, res, next) => {
  if (!/^[A-Za-z0-9]{2,12}$/.test(req.params.code || "")) return next();
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

function studentIdOk(value) {
  return /^\d{6,10}$/.test(String(value || "").trim());
}

function loginPassword(value) {
  const password = String(value || "");
  if (password.length < 6 || password.length > 16) return "";
  return password;
}

function tooManySignups(ip) {
  const now = Date.now();
  const prev = (signupHits.get(ip) || []).filter((t) => now - t < 15 * 60 * 1000);
  if (prev.length >= 8) {
    signupHits.set(ip, prev);
    return true;
  }
  prev.push(now);
  signupHits.set(ip, prev);
  return false;
}

app.post("/api/auth/challenge", (req, res) => {
  const studentId = String((req.body && req.body.studentId) || "").trim();
  if (!studentIdOk(studentId)) return bad(res, "학번은 숫자 6~10자리로 입력해 주세요.");
  const state = loginGuard.status(studentId);
  res.setHeader("Cache-Control", "no-store");
  if (state.locked) return bad(res, "시도가 너무 많아요. 15분 뒤에 다시 해 주세요.", 429);
  if (!state.challengeRequired) return res.json({ challengeRequired: false });
  res.json({ challengeRequired: true, turnstile: true });
});

app.post("/api/signup", (req, res) => {
  const { studentId, name, password } = req.body || {};
  const sid = String(studentId || "").trim();
  if (tooManySignups(req.ip || "local")) return bad(res, "가입 시도가 너무 많아요. 잠시 뒤에 다시 해 주세요.", 429);
  if (!studentIdOk(sid)) return bad(res, "학번은 숫자 6~10자리로 입력해 주세요.");
  if (!name || !String(name).trim() || String(name).trim().length > 20) return bad(res, "이름을 입력해 주세요.");
  if (!password || String(password).length < 6 || String(password).length > 16) {
    return bad(res, "비밀번호는 6~16자리로 입력해 주세요.");
  }
  if (q.studentExists.get(sid)) return bad(res, "이미 가입된 학번이에요.", 409);
  q.insertStudent.run(sid, String(name).trim(), hashPw(password), Date.now());
  res.status(201).json({ ok: true });
});

const resetHits = new Map();
function tooManyResets(studentId) {
  const now = Date.now();
  const prev = (resetHits.get(studentId) || []).filter((t) => now - t < 15 * 60 * 1000);
  if (prev.length >= 8) {
    resetHits.set(studentId, prev);
    return true;
  }
  prev.push(now);
  resetHits.set(studentId, prev);
  return false;
}
app.post("/api/password-reset", async (req, res) => {
  const studentId = String((req.body && req.body.studentId) || "").trim();
  const schoolPassword = String((req.body && req.body.schoolPassword) || "");
  const password = String((req.body && req.body.password) || "");
  res.setHeader("Cache-Control", "no-store");
  if (!studentIdOk(studentId)) return bad(res, "학번은 숫자 6~10자리로 입력해 주세요.");
  if (!schoolPassword.trim() || schoolPassword.length > 64) {
    return bad(res, "유세인트 비밀번호를 입력해 주세요.");
  }
  if (password.length < 6 || password.length > 16) {
    return bad(res, "비밀번호는 6~16자리로 입력해 주세요.");
  }
  if (tooManyResets(studentId)) return bad(res, "시도가 너무 많아요. 15분 뒤에 다시 해 주세요.", 429);
  const row = q.getStudent.get(studentId);
  if (!row) return bad(res, "가입된 학번이 아니에요.", 404);
  try {
    const result = await verifySsuStudent({ studentId, password: schoolPassword });
    if (!result.ok) return bad(res, result.error || "학번 또는 유세인트 비밀번호가 맞지 않아요.", 401);
  } catch (_) {
    return bad(res, "재학생 인증 중 오류가 발생했어요.", 500);
  }
  q.setPwHash.run(hashPw(password), studentId);
  q.markStudentVerified.run(Date.now(), studentId);
  resetHits.delete(studentId);
  res.json({ ok: true });
});

const verifyAttempts = new Map();
app.post("/api/verify-student", async (req, res) => {
  const studentId = String((req.body && req.body.studentId) || "").trim();
  const password = String((req.body && req.body.password) || "");
  const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const session = sessions.get(token);
  if (!session || session.exp < Date.now()) return bad(res, "로그인이 필요해요.", 401);
  if (session.id !== studentId) return bad(res, "로그인한 학번으로만 인증할 수 있어요.", 403);
  const now = Date.now();
  const prev = verifyAttempts.get(studentId) || [];
  const recent = prev.filter((t) => now - t < 10 * 60 * 1000);
  if (recent.length >= 5) {
    return bad(res, "시도가 너무 많아요. 10분 뒤에 다시 해 주세요.", 429);
  }
  recent.push(now);
  verifyAttempts.set(studentId, recent);
  try {
    const result = await verifySsuStudent({ studentId, password });
    if (!result.ok) return bad(res, result.error, 401);
    const verifiedAt = Date.now();
    if (q.getStudent.get(result.studentId)) q.markStudentVerified.run(verifiedAt, result.studentId);
    res.json({
      ok: true,
      studentId: result.studentId,
      verifiedAt,
      lmsVerified: true,
    });
  } catch (_) {
    bad(res, "재학생 인증 중 오류가 발생했어요.", 500);
  }
});

app.post("/api/login", async (req, res) => {
  const studentId = String((req.body && req.body.studentId) || "").trim();
  const password = loginPassword(req.body && req.body.password);
  const turnstileToken = String((req.body && req.body.turnstileToken) || "");
  res.setHeader("Cache-Control", "no-store");
  if (!studentIdOk(studentId)) return bad(res, "학번은 숫자 6~10자리로 입력해 주세요.");
  const state = loginGuard.status(studentId);
  if (state.locked) return bad(res, "시도가 너무 많아요. 15분 뒤에 다시 해 주세요.", 429);
  if (state.challengeRequired) {
    if (!turnstileToken) {
      return res.status(401).json({
        error: "보안 확인을 완료해 주세요.",
        challengeRequired: true,
        turnstile: true,
      });
    }
    let passed = false;
    try { passed = await verifyTurnstile(turnstileToken, req.ip); } catch (_) { passed = false; }
    if (!passed) {
      const next = loginGuard.captchaFail(studentId);
      if (next.locked) return bad(res, "시도가 너무 많아요. 15분 뒤에 다시 해 주세요.", 429);
      return res.status(401).json({
        error: "보안 확인에 실패했어요. 다시 체크해 주세요.",
        challengeRequired: true,
        turnstile: true,
      });
    }
  }
  const u = q.getStudent.get(studentId);
  const stored = u ? u.pw_hash : DUMMY_PASSWORD_HASH;
  const matches = checkPw(password, stored);
  if (!u || !password || !matches) {
    const next = loginGuard.fail(studentId);
    if (next.locked) return bad(res, "시도가 너무 많아요. 15분 뒤에 다시 해 주세요.", 429);
    const body = { error: "학번 또는 비밀번호가 맞지 않아요." };
    if (next.challengeRequired) {
      body.challengeRequired = true;
      body.turnstile = true;
    }
    return res.status(401).json(body);
  }
  if (!String(u.pw_hash).startsWith("scrypt1$")) q.setPwHash.run(hashPw(password), u.student_id);
  loginGuard.reset(studentId);
  const token = crypto.randomBytes(24).toString("hex");
  sessions.set(token, { id: u.student_id, exp: Date.now() + 24 * 3600 * 1000 });
  res.json({
    token,
    name: u.name,
    lmsVerified: !!u.lms_verified,
    lmsVerifiedAt: u.lms_verified_at || null,
    paymentMethod: studentWallet(u).paymentMethod,
    paymentMethods: studentWallet(u).paymentMethods,
    defaultPaymentId: studentWallet(u).defaultPaymentId,
    activeRental: rentalView(q.activeRental.get(u.student_id)) || null,
    unpaidFee: unpaidView(u.unpaid_fee),
  });
});

app.get("/api/me", (req, res) => {
  const t = (req.headers.authorization || "").replace("Bearer ", "");
  const s = sessions.get(t);
  if (!s || s.exp < Date.now()) return bad(res, "로그인이 필요해요.", 401);
  const u = q.getStudent.get(s.id);
  if (!u) return bad(res, "사용자를 찾을 수 없어요.", 404);
  res.json({
    studentId: u.student_id,
    name: u.name,
    lmsVerified: !!u.lms_verified,
    lmsVerifiedAt: u.lms_verified_at || null,
    paymentMethod: studentWallet(u).paymentMethod,
    paymentMethods: studentWallet(u).paymentMethods,
    defaultPaymentId: studentWallet(u).defaultPaymentId,
    unpaidFee: unpaidView(u.unpaid_fee),
  });
});

app.post("/api/payment-method", (req, res) => {
  const t = (req.headers.authorization || "").replace("Bearer ", "");
  const s = sessions.get(t);
  if (!s || s.exp < Date.now()) return bad(res, "로그인이 필요해요.", 401);
  const body = req.body || {};
  const incoming = Array.isArray(body.paymentMethods) ? body.paymentMethods : [body];
  const methods = [];
  for (const item of incoming) {
    const parsed = normalizePayment(item);
    if (parsed.error) return bad(res, parsed.error);
    methods.push({ ...parsed.value, id: String(item.id || `card-${methods.length + 1}`) });
  }
  if (methods.length > 5) return bad(res, "결제수단은 5개까지 등록할 수 있어요.");
  let defaultPaymentId = String(body.defaultPaymentId || "");
  if (!methods.some((item) => item.id === defaultPaymentId)) {
    defaultPaymentId = methods[0] ? methods[0].id : "";
  }
  const selected = methods.find((item) => item.id === defaultPaymentId) || null;
  q.setPaymentWallet.run(
    JSON.stringify({ paymentMethods: methods, defaultPaymentId }),
    selected ? selected.brand : null,
    selected ? selected.nickname : null,
    selected ? selected.number : null,
    selected ? selected.expiry : null,
    null,
    null,
    selected ? selected.last4 : null,
    selected ? selected.registeredAt : null,
    s.id
  );
  res.json({
    ok: true,
    paymentMethods: methods,
    defaultPaymentId,
    paymentMethod: selected,
  });
});

app.post("/api/unpaid", (req, res) => {
  const u = studentFromReq(req, res);
  if (!u) return;
  const incoming = unpaidView(req.body);
  if (!incoming) return bad(res, "미납액을 기록할 수 없어요.");
  const stored = mergeUnpaid(u.unpaid_fee, incoming);
  if (!stored || stored.amount > 10000000) return bad(res, "미납액을 기록할 수 없어요.");
  q.setUnpaid.run(JSON.stringify(stored), u.student_id);
  res.json({ ok: true, unpaidFee: stored });
});

app.post("/api/unpaid/settle", (req, res) => {
  const u = studentFromReq(req, res);
  if (!u) return;
  q.setUnpaid.run(null, u.student_id);
  res.json({ ok: true, unpaidFee: null });
});

app.get("/api/me/rentals", (req, res) => {
  const u = studentFromReq(req, res);
  if (!u) return;
  const rentals = q.listRentalsByStudent.all(u.student_id).map((r) => ({
    id: r.id,
    rentalId: r.id,
    studentId: r.student_id,
    station: r.station,
    slot: r.slot,
    rented_at: r.rented_at,
    due_at: r.due_at,
    returned_at: r.returned_at || null,
    return_station: null,
    return_slot: null,
    status: r.returned_at ? "returned" : "active",
  }));
  res.json({ rentals });
});

app.post("/api/fault-report", (req, res) => {
  const u = studentFromReq(req, res);
  if (!u) return;
  const category = String((req.body && req.body.category) || "").trim();
  const message = String((req.body && req.body.message) || "").trim();
  const station = String((req.body && req.body.station) || "").trim().toUpperCase().slice(0, 8);
  if (!["umbrella", "door", "sensor", "app", "other"].includes(category)) {
    return bad(res, "신고 유형을 선택해 주세요.");
  }
  if (message.length < 4 || message.length > 500) return bad(res, "내용을 4~500자로 적어 주세요.");
  const rawPhotos = Array.isArray(req.body && req.body.photos) ? req.body.photos : [];
  if (rawPhotos.length > 3) return bad(res, "사진은 3장까지 첨부할 수 있어요.");
  const photos = [];
  for (const item of rawPhotos) {
    if (!jpegDataUrlOk(item)) return bad(res, "사진 형식이 맞지 않아요. JPEG만 올릴 수 있어요.");
    photos.push(String(item));
  }
  let prev = [];
  try { prev = u.fault_reports ? JSON.parse(u.fault_reports) : []; } catch { prev = []; }
  if (!Array.isArray(prev)) prev = [];
  const item = {
    id: `fr-${Date.now().toString(36)}`,
    category,
    message,
    station: station || null,
    createdAt: Date.now(),
    photoCount: photos.length,
    photos,
  };
  const next = [item, ...prev].slice(0, 40);
  q.setFaultReports.run(JSON.stringify(next), u.student_id);
  const { photos: _photos, ...pub } = item;
  res.json({ ok: true, report: pub });
});

app.get("/api/students/:id/rental", (req, res) => {
  const student = q.getStudent.get(req.params.id);
  res.json({
    activeRental: rentalView(q.activeRental.get(req.params.id)) || null,
    unpaidFee: unpaidView(student && student.unpaid_fee),
  });
});

app.get("/api/station/:code", (req, res) => {
  const code = toStation(req.params.code);
  res.json({ station: code, maxHwSlot: MAX_HW_SLOT, slots: q.stationUmbrellas.all(code) });
});

// 대여: 우산 out + rentals + 문 열기 명령 (한 트랜잭션)
app.post("/api/rent", (req, res) => {
  const station = toStation(req.body && req.body.station);
  const slot = toSlot(req.body && req.body.slot);
  const studentId = String((req.body && req.body.studentId) || "");
  if (!station || !studentId) return bad(res, "station/studentId가 필요해요.");
  if (!slotIsManaged(station, slot)) return bad(res, "이 대여소는 준비중이에요.", 409);
  if (!assertSlot(res, slot)) return;

  const u = q.umbrellaAt.get(station, slot);
  if (!u || u.status === "out") return bad(res, "그 칸은 이미 대여 중이에요.", 409);
  if (q.activeRental.get(studentId)) return bad(res, "이미 대여 중인 우산이 있어요. 먼저 반납해 주세요.", 409);
  const student = q.getStudent.get(studentId);
  if (student && unpaidView(student.unpaid_fee)) {
    return bad(res, "미납액이 있어 대여할 수 없어요. 먼저 결제해 주세요.", 409);
  }
  // backend.js LOCATION_MASTER_IDS 와 같은 학번. 유세인트 인증 없이 대여할 수 있다.
  const masterRent = studentId === "20262589" || studentId === "20269998";
  if (!student || (!student.lms_verified && !masterRent)) {
    return bad(res, "재학생 인증 후 대여해 주세요.", 403);
  }

  const now = Date.now();
  const due_at = now + RENT_LIMIT_MS;
  db.exec("BEGIN");
  try {
    q.setUmbrella.run("out", studentId, now, station, slot);
    const tag = normTagUid(u.tag_uid);
    const r = q.insertRental.run(studentId, station, slot, now, due_at, tag);
    q.insertRentalLog.run("rent", studentId, student.name || "", station, slot, tag, now);
    const c = q.insertCommand.run(station, slot, "open", studentId, now);
    db.exec("COMMIT");
    res.json({
      ok: true, id: Number(c.lastInsertRowid), rentalId: Number(r.lastInsertRowid),
      station, slot, rented_at: now, due_at,
      commandAt: now, serverNow: Date.now(),
    });
  } catch (e) {
    db.exec("ROLLBACK");
    bad(res, "대여 처리 중 오류가 발생했어요.", 500);
  }
});

function returnTarget(req, res) {
  const station = toStation(req.body && req.body.station);
  const slot = toSlot(req.body && req.body.slot);
  const studentId = String((req.body && req.body.studentId) || "");
  if (!slotIsManaged(station, slot)) {
    bad(res, "이 대여소는 준비중이에요.", 409);
    return null;
  }
  if (!assertSlot(res, slot)) return null;
  const active = q.activeRental.get(studentId);
  if (!active) {
    bad(res, "반납할 대여 정보가 없어요.", 409);
    return null;
  }
  const u = q.umbrellaAt.get(station, slot);
  if (!u || u.status !== "out") {
    bad(res, "그 칸에는 이미 우산이 있어요. 비어 있는 칸에만 반납할 수 있어요.", 409);
    return null;
  }
  return { station, slot, studentId, active };
}

// 반납 시작: 문만 연다. 우산이 IR에 잡히기 전에는 대여를 끝내지 않는다.
app.post("/api/return", (req, res) => {
  const target = returnTarget(req, res);
  if (!target) return;
  const now = Date.now();
  const c = q.insertCommand.run(target.station, target.slot, "open_return", target.studentId, now);
  res.json({
    ok: true, id: Number(c.lastInsertRowid), station: target.station, slot: target.slot,
    commandAt: now, serverNow: Date.now(),
  });
});

// 우산이 인식된 뒤에만 반납을 확정한다.
app.post("/api/return/commit", (req, res) => {
  const target = returnTarget(req, res);
  if (!target) return;
  const now = Date.now();
  db.exec("BEGIN");
  try {
    q.setUmbrella.run("in", null, null, target.station, target.slot);
    q.closeRental.run(now, target.active.id);
    const who = q.getStudent.get(target.studentId);
    q.insertRentalLog.run(
      "return", target.studentId, (who && who.name) || "",
      target.station, target.slot, normTagUid(target.active.uid), now
    );
    db.exec("COMMIT");
    res.json({
      ok: true, station: target.station, slot: target.slot, returned_at: now, serverNow: Date.now(),
    });
  } catch (e) {
    db.exec("ROLLBACK");
    bad(res, "반납 처리 중 오류가 발생했어요.", 500);
  }
});

// 문만 열기 (상태 변경 없음)
app.post("/api/open", (req, res) => {
  const station = toStation(req.body && req.body.station);
  const slot = toSlot(req.body && req.body.slot);
  const action = (req.body && req.body.action) || "open";
  if (!station) return bad(res, "station이 필요해요.");
  if (!assertSlot(res, slot)) return;
  const now = Date.now();
  const info = q.insertCommand.run(station, slot, action, (req.body && req.body.studentId) || null, now);
  res.json({
    ok: true, id: Number(info.lastInsertRowid), station, slot, action,
    commandAt: now, serverNow: Date.now(),
  });
});

// ---------- 관리 ----------
app.get("/api/admin/students", (_req, res) => {
  const students = q.listStudents.all().map((s) => ({
    studentId: s.student_id, name: s.name, created_at: s.created_at,
    lmsVerified: !!s.lms_verified, lmsVerifiedAt: s.lms_verified_at || null,
    paymentRegistered: !!s.payment_last4,
    activeRental: rentalView(q.activeRental.get(s.student_id)) || null,
  }));
  res.json({ students });
});
app.get("/api/admin/umbrellas", (_req, res) => {
  res.json({ umbrellas: q.allUmbrellas.all().map((u) => ({ id: `${u.station}-${u.slot}`, ...u })) });
});
app.get("/api/admin/rentals", (_req, res) => {
  res.json({ rentals: q.listActiveRentals.all().map((r) => ({ ...r, studentId: r.student_id })) });
});
app.get("/api/admin/students/:id/rentals", (req, res) => {
  const studentId = String(req.params.id || "").trim();
  if (!/^\d{6,10}$/.test(studentId)) return bad(res, "학번을 확인해 주세요.");
  const rentals = q.listRentalsByStudent.all(studentId).map((r) => ({
    id: r.id,
    studentId: r.student_id,
    station: r.station,
    slot: r.slot,
    rented_at: r.rented_at,
    due_at: r.due_at,
    returned_at: r.returned_at || null,
    return_station: null,
    return_slot: null,
    status: r.returned_at ? "returned" : "active",
  }));
  res.json({ rentals });
});
app.post("/api/admin/students/delete", (req, res) => {
  const studentId = String((req.body && req.body.studentId) || "").trim();
  if (!/^\d{6,10}$/.test(studentId)) return bad(res, "학번을 확인해 주세요.");
  const u = q.getStudent.get(studentId);
  if (!u) return bad(res, "사용자를 찾을 수 없어요.", 404);
  db.exec("BEGIN");
  try {
    q.freeUmbrellasByStudent.run(studentId);
    q.deleteRentalsByStudent.run(studentId);
    q.deleteStudentById.run(studentId);
    db.exec("COMMIT");
    res.json({ ok: true, studentId });
  } catch (e) {
    db.exec("ROLLBACK");
    bad(res, "사용자를 삭제하지 못했어요.", 500);
  }
});
function normTagUid(raw) {
  const uid = String(raw || "").toUpperCase().replace(/[^0-9A-F]/g, "");
  if (uid.length < 4 || uid.length > 20) return "";
  return uid;
}
app.get("/api/admin/rental-logs", (_req, res) => {
  const logs = q.listRentalLogs.all().map((row) => ({
    id: row.id,
    kind: row.kind,
    studentId: row.student_id,
    name: row.name,
    station: row.station,
    slot: row.slot,
    uid: row.uid || "",
    created_at: row.created_at,
  }));
  res.json({ logs });
});
app.get("/api/admin/theft-logs", (_req, res) => {
  const logs = db.prepare(
    "SELECT id, station, slot, uid, created_at FROM theft_logs ORDER BY created_at DESC LIMIT 30"
  ).all();
  res.json({ logs });
});
app.get("/api/admin/umbrella-tags", (_req, res) => {
  const tags = db.prepare("SELECT uid, name, created_at FROM umbrella_tags ORDER BY created_at DESC").all();
  res.json({ tags });
});
app.post("/api/admin/umbrella-tags", (req, res) => {
  const uid = normTagUid(req.body && req.body.uid);
  const name = String((req.body && req.body.name) || "").trim().slice(0, 20);
  if (!uid) return bad(res, "RFID 코드는 4~20자리 16진수예요.");
  const n = db.prepare("SELECT COUNT(*) AS n FROM umbrella_tags").get().n;
  const exists = db.prepare("SELECT uid FROM umbrella_tags WHERE uid = ?").get(uid);
  if (!exists && n >= 24) return bad(res, "등록 우산은 24개까지예요.");
  db.prepare(
    "INSERT INTO umbrella_tags(uid, name, created_at) VALUES (?, ?, ?) ON CONFLICT(uid) DO UPDATE SET name = excluded.name"
  ).run(uid, name, Date.now());
  res.json({ ok: true, uid });
});
app.post("/api/admin/umbrella-tags/delete", (req, res) => {
  const uid = normTagUid(req.body && req.body.uid);
  if (!uid) return bad(res, "RFID 코드를 확인해 주세요.");
  db.prepare("DELETE FROM umbrella_tags WHERE uid = ?").run(uid);
  res.json({ ok: true, uid });
});
app.get("/api/admin/fault-reports", (_req, res) => {
  const students = db.prepare("SELECT student_id, name, fault_reports FROM students").all();
  const reports = [];
  for (const s of students) {
    let list = [];
    try { list = s.fault_reports ? JSON.parse(s.fault_reports) : []; } catch { list = []; }
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const photos = Array.isArray(item.photos) ? item.photos : [];
      reports.push({
        id: item.id,
        category: item.category,
        message: item.message,
        station: item.station || null,
        createdAt: item.createdAt,
        photoCount: Number(item.photoCount) || photos.length,
        studentId: s.student_id,
        name: s.name,
        uid: s.student_id,
      });
    }
  }
  reports.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
  res.json({ reports });
});
app.get("/api/admin/fault-reports/:studentId/:id", (req, res) => {
  const studentId = String(req.params.studentId || "");
  const id = String(req.params.id || "");
  const s = q.getStudent.get(studentId);
  let list = [];
  try { list = s && s.fault_reports ? JSON.parse(s.fault_reports) : []; } catch { list = []; }
  const item = Array.isArray(list) ? list.find((row) => row && row.id === id) : null;
  const photos = item && Array.isArray(item.photos)
    ? item.photos.filter((p) => typeof p === "string" && p.startsWith("data:image/jpeg"))
    : [];
  res.json({ photos });
});
app.post("/api/admin/umbrella-status", (req, res) => {
  const station = toStation(req.body && req.body.station);
  const slot = toSlot(req.body && req.body.slot);
  const status = req.body && req.body.status;
  if (!["in", "out"].includes(status)) return bad(res, "status는 in/out 만 가능해요.");
  if (!slotIsManaged(station, slot)) return bad(res, "이 칸은 준비중이라 보관중/대여중으로 바꿀 수 없어요.");
  q.setUmbrella.run(status, null, null, station, slot);
  res.json({ ok: true });
});

// ---------- 장치 ----------
app.get("/api/device/commands", requireDeviceKey, (req, res) => {
  const station = toStation(req.query.station || "A1");
  res.json({ station, commands: q.pendingCommands.all(station, MAX_HW_SLOT, 5) });
});
app.get("/api/device/next", requireDeviceKey, (req, res) => {
  const station = toStation(req.query.station || "A1");
  const row = q.pendingCommands.get(station, MAX_HW_SLOT, 1);
  res.json(row ? { ok: true, has: true, ...row } : { ok: true, has: false, station });
});
app.post("/api/device/commands/:id/done", requireDeviceKey, (req, res) => {
  const id = Number(req.params.id);
  const info = q.doneCommand.run(Date.now(), id);
  if (info.changes === 0) return bad(res, "명령을 찾을 수 없어요.", 404);
  res.json({ ok: true, id });
});
app.post("/api/device/event", requireDeviceKey, (req, res) => {
  const station = toStation((req.body && req.body.station) || "A1");
  const slot = toSlot(req.body && req.body.slot);
  const kind = String((req.body && req.body.kind) || "");
  const payload = (req.body && req.body.payload) || {};
  if (!["rfid", "ir", "servo", "return_ok", "theft"].includes(kind)) {
    return bad(res, "kind는 rfid/ir/servo/return_ok/theft 중 하나여야 해요.");
  }
  if (!assertSlot(res, slot)) return;
  if (kind === "theft") {
    db.prepare("INSERT INTO theft_logs(station, slot, uid, created_at) VALUES (?, ?, ?, ?)").run(
      station, slot, String(payload.uid || "").toUpperCase().replace(/[^0-9A-F]/g, ""), Date.now()
    );
  }
  const info = q.insertEvent.run(station, slot, kind, JSON.stringify(payload), Date.now());
  if (kind === "rfid" && payload.uid) {
    // 태그는 우산을 따라 이동하므로 다른 칸에 남아 있던 같은 UID는 지운다
    const uid = String(payload.uid).toUpperCase().replace(/\s+/g, "");
    q.clearTagElsewhere.run(uid, station, slot);
    q.setTagUid.run(uid, station, slot);
  }
  res.json({ ok: true, id: Number(info.lastInsertRowid) });
});

/** 아두이노/브리지 하트비트 (메모리) */
const devicePresence = Object.create(null);
app.post("/api/device/presence", requireDeviceKey, (req, res) => {
  const station = toStation((req.body && req.body.station) || "A1");
  const now = Date.now();
  devicePresence[station] = {
    ...(devicePresence[station] || {}),
    code: station,
    last_seen: now,
    link: String((req.body && req.body.link) || "wired"),
    mcu_ok: req.body && req.body.mcu_ok != null ? !!req.body.mcu_ok : (devicePresence[station] && devicePresence[station].mcu_ok),
    wifi_rssi: req.body && req.body.wifi_rssi != null ? Number(req.body.wifi_rssi) : (devicePresence[station] && devicePresence[station].wifi_rssi),
    wifi_ip: (req.body && req.body.wifi_ip) || (devicePresence[station] && devicePresence[station].wifi_ip) || null,
    ...(req.body && req.body.ir1 != null ? { ir1: !!req.body.ir1 } : {}),
    ...(req.body && req.body.ir2 != null ? { ir2: !!req.body.ir2 } : {}),
    ...(req.body && req.body.rfid1 != null ? { rfid1: String(req.body.rfid1) } : {}),
    ...(req.body && req.body.rfid2 != null ? { rfid2: String(req.body.rfid2) } : {}),
  };
  res.json({ ok: true, station });
});
app.get("/api/device/presence", (req, res) => {
  const station = toStation(req.query.station || "A1");
  const row = devicePresence[station] || null;
  const ONLINE_MS = 60000;
  res.json({
    station,
    online: !!(row && row.last_seen && nowFresh(row.last_seen, ONLINE_MS)),
    age_ms: row && row.last_seen ? Date.now() - row.last_seen : null,
    ...row,
  });
});
function nowFresh(ts, ms) {
  return Date.now() - Number(ts) <= ms;
}

/** 웹앱이 문 닫힘(auto_close / return_ok)을 기다리며 폴링 */
app.get("/api/device/events", (req, res) => {
  const station = toStation(req.query.station);
  const slot = toSlot(req.query.slot);
  if (!station || !assertSlot(res, slot)) return;
  const rows = q.recentEventsAt.all(station, slot, 0);
  res.json({
    events: rows.map((e) => {
      let payload = {};
      try { payload = JSON.parse(e.payload || "{}"); } catch (_) {}
      return { id: e.id, station: e.station, slot: e.slot, kind: e.kind, payload, created_at: e.created_at };
    }),
  });
});

app.get("/api/debug/recent", (_req, res) => {
  res.json({
    maxHwSlot: MAX_HW_SLOT, backend: "local",
    umbrellas: q.allUmbrellas.all(),
    commands: q.recentCommands.all(),
    events: q.recentEvents.all(),
  });
});
app.get("/api/health", (_req, res) => {
  res.json({ ok: true, backend: "local", maxHwSlot: MAX_HW_SLOT, lanIPs: getLanIPs(), port: PORT });
});

// 항상 JSON 으로 에러 응답 (HTML 스택트레이스 노출 방지)
app.use((err, _req, res, _next) => {
  console.error("[api]", err);
  const status = err.type === "entity.parse.failed" ? 400 : 500;
  res.status(status).json({ error: status === 400 ? "요청 형식이 올바르지 않아요." : "서버 오류가 발생했어요." });
});

app.listen(PORT, HOST, () => {
  console.log("========================================");
  console.log(" Umbrella local server");
  console.log(`  app     : http://localhost:${PORT}/`);
  console.log(`  admin   : http://localhost:${PORT}/admin.html`);
  console.log(`  device  : http://localhost:${PORT}/device.html`);
  for (const ip of getLanIPs()) console.log(`  LAN     : http://${ip}:${PORT}/   (Arduino SERVER_HOST="${ip}")`);
  console.log(`  DEVICE_KEY = ${DEVICE_KEY}  HW slots = 1..${MAX_HW_SLOT}`);
  console.log("========================================");
});
