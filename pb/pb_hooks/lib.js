// Shared helpers for OpenRoster hooks. Required inside each handler because
// PocketBase executes callbacks in isolated JSVMs.
const MANAGER_ROLES = ["admin", "manager"]
const MS_DAY = 86400000

function isManager(auth) {
  return !!auth && (auth.isSuperuser() || MANAGER_ROLES.indexOf(auth.getString("role")) !== -1)
}

function isAdmin(auth) {
  return !!auth && (auth.isSuperuser() || auth.getString("role") === "admin")
}

function bad(e, message, status) {
  return e.json(status || 400, { message: message })
}

function toMs(value) {
  if (!value) return NaN
  return new Date(String(value).replace(" ", "T")).getTime()
}

function isoDate(value) {
  return String(value).slice(0, 10)
}

function addDays(dateStr, n) {
  const d = new Date(dateStr + "T00:00:00Z")
  return new Date(d.getTime() + n * MS_DAY).toISOString().slice(0, 10)
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100
}

function minutesOfDay(hhmm) {
  const parts = String(hhmm || "00:00").split(":")
  return (parseInt(parts[0], 10) || 0) * 60 + (parseInt(parts[1], 10) || 0)
}

function employeeForUser(app, userId) {
  try {
    return app.findFirstRecordByFilter("employees", "user = {:user}", { user: userId })
  } catch (err) {
    return null
  }
}

function companyOf(app, auth) {
  if (!auth) return null
  const employee = employeeForUser(app, auth.id)
  if (employee) return app.findRecordById("companies", employee.getString("company"))
  const companies = app.findRecordsByFilter("companies", "1 = 1", "-created", 1, 0)
  return companies.length ? companies[0] : null
}

const DEMO_PASSWORD = "OpenRoster123!"

function isDemoWorkspace(app) {
  try { return !!app.findAuthRecordByEmail("users", "maya@harborhearth.co") } catch (err) { return false }
}

function companyToday(company) {
  try {
    return new DateTime().time().in(new Timezone(company.getString("timezone") || "UTC")).format("2006-01-02")
  } catch (err) {
    return new Date().toISOString().slice(0, 10)
  }
}

function dayOf(record, field) {
  return record.getString(field).slice(0, 10)
}

// Ends a leaver's access and hands their future work back, so nothing stays with someone who has gone.
function releaseLeaver(app, employee) {
  if (employee.getString("user")) {
    const user = app.findRecordById("users", employee.getString("user"))
    user.refreshTokenKey()
    app.save(user)
  }
  const params = { id: employee.id, now: kioskTimestamp(), last: dayOf(employee, "termination_date") + " 23:59:59.999Z" }
  // Shifts after the last day go too, even past ones: a shift without punches would be paid as worked.
  const shifts = app.findRecordsByFilter("shifts", "employee = {:id} && (starts_at > {:now} || local_date > {:last})", "", 0, 0, params)
  shifts.forEach((shift) => {
    shift.set("employee", "")
    app.save(shift)
  })
  app.findRecordsByFilter("shift_templates", "employee = {:id}", "", 0, 0, params).forEach((template) => {
    template.set("employee", "")
    app.save(template)
  })
  app.findRecordsByFilter("shift_swaps", "(offered_by = {:id} || accepted_by = {:id}) && (status = 'open' || status = 'accepted')", "", 0, 0, params).forEach((swap) => {
    swap.set("status", "cancelled")
    app.save(swap)
  })
  return shifts.length
}

// Writes the new rate to the history. The first change also stores the old rate as the starting row.
function recordRate(app, original, employee, effectiveFrom, userId) {
  const collection = app.findCollectionByNameOrId("pay_rates")
  const put = (source, from) => {
    let row
    try {
      row = app.findFirstRecordByFilter("pay_rates", "employee = {:id} && effective_from = {:from}", { id: employee.id, from: from + " 00:00:00.000Z" })
    } catch (err) {
      row = new Record(collection)
      row.set("employee", employee.id)
      row.set("effective_from", from + " 00:00:00.000Z")
    }
    row.set("pay_type", source.getString("pay_type"))
    row.set("pay_rate", source.getFloat("pay_rate"))
    row.set("created_by", userId)
    app.save(row)
  }
  const rows = app.findRecordsByFilter("pay_rates", "employee = {:id}", "", 0, 0, { id: employee.id })
  if (!rows.length) put(original, "1970-01-01")
  // The rate on the profile is always the newest row, so a backdated change replaces later ones.
  rows.forEach((row) => { if (dayOf(row, "effective_from") > effectiveFrom) app.delete(row) })
  put(employee, effectiveFrom)
}

function rateHistory(app, companyId) {
  const byEmployee = {}
  app.findRecordsByFilter("pay_rates", "employee.company = {:company}", "effective_from", 0, 0, { company: companyId }).forEach((row) => {
    const id = row.getString("employee")
    if (!byEmployee[id]) byEmployee[id] = []
    byEmployee[id].push(row)
  })
  return byEmployee
}

// rows are one person's history, oldest first. Without any, the profile rate has never changed.
function rateOn(rows, employee, day) {
  let source = (rows && rows[0]) || employee
  ;(rows || []).forEach((row) => { if (dayOf(row, "effective_from") <= day) source = row })
  return { rate: source.getFloat("pay_rate") || 0, salary: source.getString("pay_type") === "salary" }
}

// Splits a period into one line per rate. hoursByDay: { "YYYY-MM-DD": { regular, overtime, pto, holiday } }
function payLines(rows, employee, hoursByDay, startDate, endDate) {
  const lines = {}
  const lastDay = dayOf(employee, "termination_date")
  for (let day = startDate; day <= endDate; day = addDays(day, 1)) {
    const pay = rateOn(rows, employee, day)
    const key = (pay.salary ? "salary:" : "hourly:") + pay.rate
    const line = lines[key] || (lines[key] = { rate: pay.rate, salary: pay.salary, days: 0, regular: 0, overtime: 0, pto: 0, holiday: 0 })
    if (pay.salary) {
      if (!lastDay || day <= lastDay) line.days++
      continue
    }
    const worked = hoursByDay[day] || {}
    ;["regular", "overtime", "pto", "holiday"].forEach((kind) => { line[kind] += worked[kind] || 0 })
  }
  return Object.keys(lines).map((key) => lines[key])
}

// Hours someone usually works on a holiday's weekday, from the four weeks before it.
// hoursByDate holds those days; they must have worked at least half of those since they were hired.
function usualHours(hoursByDate, date, hireDate) {
  const days = [7, 14, 21, 28].map((back) => addDays(date, -back)).filter((day) => !hireDate || day >= hireDate)
  const worked = days.map((day) => hoursByDate[day] || 0).filter((hours) => hours > 0)
  if (!worked.length || worked.length * 2 < days.length) return 0
  return round2(worked.reduce((sum, hours) => sum + hours, 0) / worked.length)
}

function approvedTimeOff(app, employeeId, startDate, endDate) {
  return app.findRecordsByFilter(
    "time_off_requests",
    "employee = {:employee} && status = 'approved' && start_date <= {:end} && end_date >= {:start}",
    "start_date",
    200,
    0,
    { employee: employeeId, start: startDate + " 00:00:00.000Z", end: endDate + " 23:59:59.999Z" }
  )
}

function overlaps(startA, endA, startB, endB) {
  return startA < endB && endA > startB
}

function kioskTokenFromRequest(e) {
  const info = e.requestInfo()
  const headers = (info && info.headers) || {}
  return String(headers["x_kiosk_token"] || headers["x-kiosk-token"] || headers["X-Kiosk-Token"] || "")
}

function kioskDeviceForToken(app, token) {
  if (!token) return null
  try {
    return app.findFirstRecordByFilter(
      "kiosk_devices",
      "token_hash = {:hash} && active = true",
      { hash: $security.sha256(String(token)) }
    )
  } catch (err) {
    return null
  }
}

function kioskDeviceView(device, location) {
  return {
    id: device.id,
    name: device.getString("name"),
    location: device.getString("location"),
    location_name: location ? location.getString("name") : "",
    active: device.getBool("active"),
    last_seen: device.getString("last_seen"),
  }
}

function kioskContext(e) {
  const token = kioskTokenFromRequest(e)
  const device = kioskDeviceForToken(e.app, token)
  if (!device) return { error: bad(e, "Kiosk is not paired. Ask a manager for a new code.", 401) }
  let company = null
  let location = null
  try { company = e.app.findRecordById("companies", device.getString("company")) } catch (err) {}
  try { location = e.app.findRecordById("locations", device.getString("location")) } catch (err) {}
  if (!company || !location) return { error: bad(e, "Kiosk configuration is incomplete.", 409) }
  device.set("last_seen", new Date().toISOString())
  e.app.save(device)
  return { device: device, company: company, location: location }
}

// ------------------------------------------------------------ kiosk PIN security
// A v2 PIN hash is HMAC-SHA256(salt + ":" + pin, pepper) iterated KIOSK_PIN_ROUNDS times,
// stored as `v2$<rounds>$<salt>$<digest>`. The pepper lives outside the database (env or a
// generated file beside pb_data), so a stolen database alone cannot be cracked offline, and
// the per-employee salt stops one cracked PIN (or a precomputed table) from opening others.
// Rows written before this change are a bare sha256(pin); they still verify and are rehashed
// to v2 the next time the right PIN is entered.
const KIOSK_PIN_ALGO = "v2"
const KIOSK_PIN_ROUNDS = 2000
const KIOSK_PIN_MIN = 4
const KIOSK_PIN_MAX = 8
const KIOSK_PIN_WINDOW_MS = 15 * 60 * 1000
const KIOSK_PAIR_WINDOW_MS = 10 * 60 * 1000
const KIOSK_EMPLOYEE_FAIL_LIMIT = 3
const KIOSK_DEVICE_FAIL_LIMIT = 20
const KIOSK_PAIR_FAIL_LIMIT = 10
// Fetch enough rows to score every lockout tier, not just the first threshold.
const KIOSK_LOCK_QUERY_LIMIT = 200
// seconds of lockout by consecutive failure count (index 0 = no failures yet)
const KIOSK_LOCK_STEPS = [0, 0, 0, 10, 30, 300, 900, 1800]
const KIOSK_DEVICE_LOCK_SECONDS = 900
const KIOSK_PAIR_LOCK_SECONDS = 600

function kioskDigest(message, key) {
  if (typeof $security !== "undefined" && $security && typeof $security.hs256 === "function") {
    return $security.hs256(String(message), String(key))
  }
  if (typeof globalThis !== "undefined" && typeof globalThis.__kioskDigest === "function") {
    return globalThis.__kioskDigest(String(message), String(key))
  }
  throw new Error("No HMAC-SHA256 implementation is available for kiosk PIN hashing")
}

function kioskEqual(a, b) {
  const left = String(a || "")
  const right = String(b || "")
  if (typeof $security !== "undefined" && $security && typeof $security.equal === "function") {
    return $security.equal(left, right)
  }
  if (left.length !== right.length) return false
  let diff = 0
  for (let i = 0; i < left.length; i++) diff |= left.charCodeAt(i) ^ right.charCodeAt(i)
  return diff === 0
}

// $os.readFile hands back a string on some builds and a byte array on others.
function kioskReadFile(path) {
  const value = $os.readFile(path)
  if (value === null || value === undefined) return ""
  if (typeof value === "string") return value
  if (typeof value.length === "number") {
    let out = ""
    for (let i = 0; i < value.length; i++) out += String.fromCharCode(value[i])
    return out
  }
  return String(value)
}

// The pepper never travels with the hash or inside pb_data (which backups archive).
// Preference order: env var, OPENROSTER_PIN_PEPPER_FILE, a generated file beside pb_data.
// A missing or unusable pepper throws: PINs are never stored unpeppered.
function kioskPepperPath() {
  let custom = ""
  try { if (typeof $os !== "undefined" && $os.getenv) custom = String($os.getenv("OPENROSTER_PIN_PEPPER_FILE") || "").trim() } catch (err) {}
  if (custom) return custom
  let dataDir = ""
  try { dataDir = String($app.dataDir() || "").replace(/\/+$/, "") } catch (err) {}
  if (!dataDir) return ""
  const slash = dataDir.lastIndexOf("/")
  const parent = slash > 0 ? dataDir.slice(0, slash) : "."
  return parent + "/openroster_pin_pepper"
}

function kioskPepperRead(path) {
  try { return kioskReadFile(path).trim() } catch (err) { return "" }
}

function kioskPepperFromFile(path) {
  const existing = kioskPepperRead(path)
  if (existing) return existing
  // mkdir is atomic, so only one concurrent request can create the pepper; the rest read it.
  const lockPath = path + ".lock"
  let locked = false
  try {
    if (typeof $os === "undefined" || typeof $os.mkdir !== "function") throw new Error("$os.mkdir is unavailable")
    $os.mkdir(lockPath, 0o700)
    locked = true
  } catch (err) {
    const raced = kioskPepperRead(path)
    if (raced) return raced
    throw new Error("could not acquire the PIN pepper lock at " + lockPath + " (" + err + ")")
  }
  try {
    const current = kioskPepperRead(path)
    if (current) return current
    const made = $security.randomString(48)
    const temp = path + ".tmp." + $security.randomString(8)
    try {
      $os.writeFile(temp, made, 0o600)
      if (typeof $os.rename === "function") $os.rename(temp, path)
      else $os.writeFile(path, made, 0o600)
    } catch (err) {
      try { if (typeof $os.remove === "function") $os.remove(temp) } catch (cleanupErr) {}
      throw err
    }
    const check = kioskPepperRead(path)
    if (check !== made) throw new Error("the pepper file at " + path + " did not keep what was written")
    console.log("kiosk: generated a PIN pepper at " + path + " — back it up separately from pb_data")
    return made
  } finally {
    if (locked) { try { if (typeof $os.remove === "function") $os.remove(lockPath) } catch (err) {} }
  }
}

function kioskPepper() {
  let fromEnv = ""
  try { if (typeof $os !== "undefined" && $os.getenv) fromEnv = String($os.getenv("OPENROSTER_PIN_PEPPER") || "").trim() } catch (err) {}
  if (fromEnv) return fromEnv
  if (typeof globalThis !== "undefined" && globalThis.__kioskPepper) return globalThis.__kioskPepper
  const path = kioskPepperPath()
  if (!path) throw new Error("OPENROSTER_PIN_PEPPER is not set and the data directory is unknown")
  const pepper = kioskPepperFromFile(path)
  globalThis.__kioskPepper = pepper
  return pepper
}

function kioskPinChain(salt, pin, rounds, pepper) {
  let digest = salt + ":" + String(pin || "")
  const total = Math.max(1, Math.floor(Number(rounds) || 1))
  for (let i = 0; i < total; i++) digest = kioskDigest(digest, pepper)
  return digest
}

function kioskPinParse(stored) {
  const value = String(stored || "")
  if (!value) return null
  if (/^[0-9a-f]{64}$/.test(value)) return { algo: "legacy", rounds: 0, salt: "", digest: value }
  const parts = value.split("$")
  if (parts.length !== 4 || parts[0] !== KIOSK_PIN_ALGO) return null
  const rounds = parseInt(parts[1], 10)
  if (!rounds || rounds < 1 || !parts[2] || !parts[3]) return null
  return { algo: parts[0], rounds: rounds, salt: parts[2], digest: parts[3] }
}

function kioskHashPin(pin, pepper) {
  const salt = (typeof $security !== "undefined" && $security)
    ? String($security.randomString(24))
    : String(globalThis.__kioskSaltSeed || (globalThis.__kioskSaltSeed = Date.now())) + String(Math.random()).slice(2, 12)
  return KIOSK_PIN_ALGO + "$" + KIOSK_PIN_ROUNDS + "$" + salt + "$" + kioskPinChain(salt, pin, KIOSK_PIN_ROUNDS, pepper)
}

// A keyed, company-wide fingerprint of the PIN used only to keep PINs unique between
// employees. It is peppered, so it is as hard to brute force as the verifier itself.
function kioskPinKey(pin, pepper) {
  return kioskDigest("openroster-kiosk-pin|" + String(pin || ""), pepper).slice(0, 32)
}

function kioskPinKeyTaken(app, companyId, key, ignoreEmployeeId) {
  if (!key || !companyId) return false
  const filter = "company = {:company} && kiosk_pin_key = {:key}" + (ignoreEmployeeId ? " && id != {:ignore}" : "")
  const params = { company: companyId, key: key }
  if (ignoreEmployeeId) params.ignore = ignoreEmployeeId
  try { return app.findRecordsByFilter("employees", filter, "", 1, 0, params).length > 0 } catch (err) { return false }
}

// Legacy rows have no kiosk_pin_key until their owner punches successfully, so the unique
// fingerprint cannot see them. Verify the candidate PIN against those keyless hashes too.
function kioskPinTakenByLegacy(app, companyId, pin, ignoreEmployeeId, pepper) {
  if (!companyId || !pin) return false
  const filter = "company = {:company} && kiosk_pin_hash != '' && kiosk_pin_key = ''" + (ignoreEmployeeId ? " && id != {:ignore}" : "")
  const params = { company: companyId }
  if (ignoreEmployeeId) params.ignore = ignoreEmployeeId
  let rows = []
  try { rows = app.findRecordsByFilter("employees", filter, "", 0, 0, params) } catch (err) { rows = [] }
  for (let i = 0; i < rows.length; i++) {
    if (kioskPinVerify(rows[i], pin, pepper).ok) return true
  }
  return false
}

function kioskPinVerify(employee, pin, pepper) {
  const parsed = kioskPinParse(employee.getString("kiosk_pin_hash"))
  if (!parsed) return { ok: false, needsRehash: false, legacy: false }
  const value = String(pin || "")
  if (parsed.algo === "legacy") {
    let legacy = ""
    try { legacy = String($security.sha256(value)) } catch (err) { legacy = "" }
    const ok = !!legacy && kioskEqual(legacy, parsed.digest)
    return { ok: ok, needsRehash: ok, legacy: true }
  }
  const digest = kioskPinChain(parsed.salt, value, parsed.rounds, pepper)
  const ok = kioskEqual(digest, parsed.digest)
  return { ok: ok, needsRehash: ok && parsed.rounds < KIOSK_PIN_ROUNDS, legacy: false }
}

// Pure policy check. Returns "" when the PIN is acceptable, otherwise the reason to show.
function kioskPinIsWeak(pin, hints) {
  const value = String(pin || "")
  if (!/^\d+$/.test(value) || value.length < KIOSK_PIN_MIN || value.length > KIOSK_PIN_MAX) {
    return "Kiosk PIN must be " + KIOSK_PIN_MIN + "–" + KIOSK_PIN_MAX + " digits."
  }
  const digits = value.split("").map((d) => Number(d))
  if (digits.every((d) => d === digits[0])) return "Kiosk PIN cannot be the same digit repeated."
  let up = true, down = true
  for (let i = 1; i < digits.length; i++) {
    if (digits[i] - digits[i - 1] !== 1) up = false
    if (digits[i - 1] - digits[i] !== 1) down = false
  }
  if (up || down) return "Kiosk PIN cannot be a run of consecutive digits."
  for (let size = 1; size <= 2; size++) {
    if (value.length % size !== 0) continue
    if (value === value.slice(0, size).repeat(value.length / size)) return "Kiosk PIN cannot repeat a short pattern."
  }
  const h = hints || {}
  const tails = []
  const pushTails = (digits) => {
    if (!digits) return
    if (digits.length >= 6 && digits.length <= KIOSK_PIN_MAX) tails.push(digits)
    if (digits.length >= 6) tails.push(digits.slice(-6))
    if (digits.length >= KIOSK_PIN_MIN) tails.push(digits.slice(-KIOSK_PIN_MIN))
    if (digits.length > KIOSK_PIN_MAX) tails.push(digits.slice(-KIOSK_PIN_MAX))
  }
  pushTails(String(h.phone || "").replace(/\D/g, ""))
  pushTails(String(h.employee_number || "").replace(/\D/g, ""))
  const onFile = String(h.hire_date || "").slice(0, 10).replace(/-/g, "")
  if (onFile.length === 8) { tails.push(onFile.slice(4, 6) + onFile.slice(6, 8)); tails.push(onFile.slice(6, 8) + onFile.slice(4, 6)) }
  for (let i = 0; i < tails.length; i++) if (tails[i] === value) return "Kiosk PIN cannot be the employee's own phone number or a date on file."
  return ""
}

function kioskLockSeconds(fails) {
  const n = Math.max(0, Math.floor(Number(fails) || 0))
  if (n >= KIOSK_LOCK_STEPS.length) return KIOSK_LOCK_STEPS[KIOSK_LOCK_STEPS.length - 1]
  return KIOSK_LOCK_STEPS[n]
}

function kioskLockLabel(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0))
  if (s < 60) return s + (s === 1 ? " second" : " seconds")
  const m = Math.round(s / 60)
  return m + (m === 1 ? " minute" : " minutes")
}

// One hash of the client address so the attempt trail can be correlated without storing IPs.
function kioskIpHash(e) {
  let ip = ""
  try { ip = e && typeof e.realIP === "function" ? String(e.realIP()) : "" } catch (err) { ip = "" }
  if (!ip) return ""
  try { return String($security.sha256("openroster-kiosk-ip|" + ip)).slice(0, 32) } catch (err) { return "" }
}

// PocketBase writes dates as `2026-11-22 23:05:57.907Z` (a space, not a `T`), and filters
// compare them as strings, so every timestamp written or compared here uses that exact form.
function kioskTimestamp(value) {
  const date = value === undefined || value === null ? new Date() : new Date(value)
  const iso = isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString()
  return iso.replace("T", " ")
}

function kioskAuthEvent(app, kind, fields) {
  try {
    const record = new Record(app.findCollectionByNameOrId("kiosk_auth_events"))
    record.set("kind", kind)
    if (fields && fields.employee) record.set("employee", fields.employee)
    if (fields && fields.device) record.set("device", fields.device)
    if (fields && fields.ip_hash) record.set("ip_hash", fields.ip_hash)
    if (fields && fields.note) record.set("note", fields.note)
    record.set("at", kioskTimestamp())
    app.save(record)
    return record
  } catch (err) {
    console.log("kiosk auth event failed: " + err)
    return null
  }
}

function kioskFailWindow(app, filter, windowMs, limit) {
  const clauses = ["kind = {:kind}", "at >= {:since}"]
  const params = { kind: "fail", since: kioskTimestamp(Date.now() - windowMs) }
  if (filter.employee) { clauses.push("employee = {:employee}"); params.employee = filter.employee }
  if (filter.device) { clauses.push("device = {:device}"); params.device = filter.device }
  if (filter.ip_hash) { clauses.push("ip_hash = {:ip_hash}"); params.ip_hash = filter.ip_hash }
  let rows = []
  try { rows = app.findRecordsByFilter("kiosk_auth_events", clauses.join(" && "), "-at", limit, 0, params) } catch (err) { rows = [] }
  return rows
}

function kioskFailuresSince(app, filter, sinceMs, limit) {
  const clauses = ["kind = {:kind}"]
  const params = { kind: "fail" }
  if (sinceMs > 0) { clauses.push("at >= {:since}"); params.since = kioskTimestamp(sinceMs) }
  if (filter.employee) { clauses.push("employee = {:employee}"); params.employee = filter.employee }
  if (filter.device) { clauses.push("device = {:device}"); params.device = filter.device }
  if (filter.ip_hash) { clauses.push("ip_hash = {:ip_hash}"); params.ip_hash = filter.ip_hash }
  let rows = []
  try { rows = app.findRecordsByFilter("kiosk_auth_events", clauses.join(" && "), "-at", limit, 0, params) } catch (err) { rows = [] }
  return rows
}

function kioskLastResetAt(app, filter) {
  const clauses = ["kind = {:kind}"]
  const params = { kind: "reset" }
  if (filter.employee) { clauses.push("employee = {:employee}"); params.employee = filter.employee }
  if (filter.device) { clauses.push("device = {:device}"); params.device = filter.device }
  if (filter.ip_hash) { clauses.push("ip_hash = {:ip_hash}"); params.ip_hash = filter.ip_hash }
  try {
    const rows = app.findRecordsByFilter("kiosk_auth_events", clauses.join(" && "), "-at", 1, 0, params)
    return rows.length ? toMs(rows[0].getString("at")) : 0
  } catch (err) { return 0 }
}

// { fails, lockedUntil, retryAfter, attemptsLeft } — derived from the attempt trail, so a
// manager reset (a `reset` event) clears it without touching counters and nothing goes stale.
function kioskLockState(app, filter, limit, windowMs, lockSeconds, sinceMs) {
  const rows = kioskFailWindow(app, filter, windowMs, Math.max(limit || 0, KIOSK_LOCK_QUERY_LIMIT))
  const resetAt = Math.max(kioskLastResetAt(app, filter), Number(sinceMs) || 0)
  const relevant = rows.filter((row) => toMs(row.getString("at")) > resetAt)
  const fails = relevant.length
  const newest = relevant.length ? toMs(relevant[0].getString("at")) : 0
  const lockFor = fails >= limit ? (lockSeconds || kioskLockSeconds(fails)) : 0
  const lockedUntil = lockFor ? newest + lockFor * 1000 : 0
  const retryAfter = lockedUntil > Date.now() ? Math.ceil((lockedUntil - Date.now()) / 1000) : 0
  return { fails: fails, lockedUntil: lockedUntil, retryAfter: retryAfter, attemptsLeft: Math.max(0, limit - fails), managerUnlock: false }
}

// A tablet lock is triggered by `limit` failures inside `windowMs`, then persists until a
// device-scoped manager reset even after the window has rolled past the failures.
function kioskDeviceLockState(app, deviceId, limit, windowMs) {
  const filter = { device: deviceId }
  const resetAt = kioskLastResetAt(app, filter)
  const rows = kioskFailuresSince(app, filter, resetAt, 1000)
  const times = rows
    .map((row) => toMs(row.getString("at")))
    .filter((time) => !isNaN(time) && time > resetAt)
    .sort((a, b) => a - b)
  let triggered = false
  for (let i = 0; i < times.length; i++) {
    let j = i
    while (j < times.length && times[j] - times[i] <= windowMs) j++
    if (j - i >= limit) { triggered = true; break }
  }
  if (triggered) {
    return { fails: limit, lockedUntil: 0, retryAfter: 0, attemptsLeft: 0, managerUnlock: true }
  }
  const recent = times.filter((time) => time >= Date.now() - windowMs).length
  return { fails: recent, lockedUntil: 0, retryAfter: 0, attemptsLeft: Math.max(0, limit - recent), managerUnlock: false }
}

function kioskLocked(e, message, retryAfter, extra) {
  const seconds = Math.max(0, Math.round(retryAfter || 0))
  const data = { locked: true, retry_after: seconds }
  if (extra) Object.keys(extra).forEach((key) => { data[key] = extra[key] })
  return e.json(429, { message: message, data: data })
}

function shiftDate(record) {
  const local = record.getString("local_date")
  return local ? String(local).slice(0, 10) : String(record.getString("starts_at")).slice(0, 10)
}

// Selects shifts by their local day. Rows without local_date fall back to the UTC start.
function shiftDayFilter() {
  return "((local_date >= {:start} && local_date < {:end}) || (local_date = '' && starts_at >= {:start} && starts_at < {:end}))"
}

// Days a leave request is charged to: its weekdays, or every day when it only covers a weekend.
function leaveDays(startDate, endDate) {
  const days = []
  for (let day = startDate; day <= endDate; day = addDays(day, 1)) days.push(day)
  const weekdays = days.filter((day) => [0, 6].indexOf(new Date(day + "T00:00:00Z").getUTCDay()) === -1)
  return weekdays.length ? weekdays : days
}

// Paid leave hours per day inside a period, so leave across two weeks is not paid twice.
function paidLeaveByDay(request, startDate, endDate) {
  const byDay = {}
  if (request.getString("type") === "unpaid") return byDay
  const days = leaveDays(isoDate(request.getString("start_date")), isoDate(request.getString("end_date")))
  days.forEach((day) => {
    if (day >= startDate && day <= endDate) byDay[day] = (request.getFloat("hours") || 0) / days.length
  })
  return byDay
}

// weekday is the shift's local weekday; an end at or before the start runs past midnight.
function availabilityCovers(windows, weekday, startMinutes, endMinutes) {
  const covers = (day, from, to) => windows.some((window) => {
    if (parseInt(window.getString("weekday"), 10) !== (day + 7) % 7) return false
    const opens = minutesOfDay(window.getString("start_time"))
    let closes = minutesOfDay(window.getString("end_time"))
    if (closes <= opens) closes += 1440
    return opens <= from && closes >= to
  })
  const overnight = endMinutes <= startMinutes
  const end = overnight ? endMinutes + 1440 : endMinutes
  if (covers(weekday, startMinutes, end) || covers(weekday - 1, startMinutes + 1440, end + 1440)) return true
  // 23:59 is the latest a same-day window can close, so it counts as midnight.
  return overnight && covers(weekday, startMinutes, 1439) && (endMinutes === 0 || covers(weekday + 1, 0, endMinutes))
}

function weekStartDate(dateStr, weekStartsOn) {
  const d = new Date(dateStr + "T00:00:00Z")
  const day = d.getUTCDay()
  const diff = (day - (weekStartsOn || 0) + 7) % 7
  return new Date(d.getTime() - diff * MS_DAY).toISOString().slice(0, 10)
}

function weekKey(dateStr, weekStartsOn) {
  return weekStartDate(dateStr, weekStartsOn === undefined ? 1 : weekStartsOn)
}

function computeTimesheetHours(byDayMinutes, dailyLimit, weeklyLimit, weekStartsOn) {
  const daily = {}
  Object.keys(byDayMinutes).sort().forEach((day) => {
    const hours = round2(byDayMinutes[day] / 60)
    const overtime = dailyLimit > 0 ? round2(Math.max(0, hours - dailyLimit)) : 0
    daily[day] = { regular: round2(hours - overtime), overtime: overtime }
  })

  const weekTotals = {}
  Object.keys(daily).forEach((day) => {
    const week = weekKey(day, weekStartsOn)
    weekTotals[week] = round2((weekTotals[week] || 0) + daily[day].regular)
  })
  Object.keys(daily).forEach((day) => {
    const week = weekKey(day, weekStartsOn)
    if (weekTotals[week] > weeklyLimit) {
      const excess = round2(weekTotals[week] - weeklyLimit)
      const take = Math.min(excess, daily[day].regular)
      daily[day].regular = round2(daily[day].regular - take)
      daily[day].overtime = round2(daily[day].overtime + take)
      weekTotals[week] = round2(weekTotals[week] - take)
    }
  })

  let regular = 0
  let overtime = 0
  Object.keys(daily).forEach((day) => {
    regular += daily[day].regular
    overtime += daily[day].overtime
  })
  return { daily: daily, regular: round2(regular), overtime: round2(overtime) }
}

function roundMinutes(minutes, step) {
  const rounding = Number(step) || 0
  if (rounding <= 0) return minutes
  return Math.round(minutes / rounding) * rounding
}

// Each clock-in/out pair counts on exactly one local day: the day of the shift it overlaps,
// otherwise the day it started. `offsets` holds the local UTC offset (minutes) at the start of
// each day from startDate. Punches a day either side are read so pairs crossing the edge close.
function workedMinutesByDay(app, employeeId, startDate, endDate, roundingMinutes, offsets, shifts) {
  const punches = app.findRecordsByFilter(
    "punches",
    "employee = {:employee} && punched_at >= {:start} && punched_at < {:end}",
    "punched_at",
    2000,
    0,
    {
      employee: employeeId,
      start: addDays(startDate, -2) + " 00:00:00.000Z",
      end: addDays(endDate, 3) + " 00:00:00.000Z",
    }
  )
  const zone = Array.isArray(offsets) ? offsets : []
  const startMs = Date.parse(startDate + "T00:00:00Z")
  const localDay = (ts) => {
    let index = Math.floor((ts + Number(zone[0] || 0) * 60000 - startMs) / MS_DAY)
    const opens = (i) => startMs + i * MS_DAY - Number(zone[Math.max(0, Math.min(i, zone.length - 1))] || 0) * 60000
    while (ts < opens(index)) index--
    while (ts >= opens(index + 1)) index++
    return addDays(startDate, index)
  }
  const dayOf = (from, to) => {
    const shift = (shifts || []).find((row) => overlaps(from, to, toMs(row.getString("starts_at")), toMs(row.getString("ends_at"))))
    return shift ? shiftDate(shift) : localDay(from)
  }
  const byDay = {}
  let openAt = null
  let breakAt = null
  let breakMinutes = 0
  punches.forEach((p) => {
    const ts = toMs(p.getString("punched_at"))
    const type = p.getString("type")
    if (type === "in") {
      openAt = ts
      breakAt = null
      breakMinutes = 0
    } else if (type === "break_start") {
      breakAt = ts
    } else if (type === "break_end") {
      if (breakAt !== null) {
        breakMinutes += Math.max(0, (ts - breakAt) / 60000)
        breakAt = null
      }
    } else if (type === "out" && openAt !== null) {
      const key = dayOf(openAt, ts)
      const worked = Math.max(0, (ts - openAt) / 60000 - breakMinutes)
      if (key >= startDate && key <= endDate) byDay[key] = (byDay[key] || 0) + worked
      openAt = null
      breakAt = null
      breakMinutes = 0
    }
  })
  Object.keys(byDay).forEach((day) => {
    byDay[day] = roundMinutes(byDay[day], roundingMinutes)
  })
  return byDay
}

function buildStub(company, employee, hours, rules, periodDays) {
  const multiplier = company.getFloat("overtime_multiplier") || 1.5
  // One line per rate; without a rate change the whole period is one line at the profile rate.
  const lines = hours.lines || [{
    rate: employee.getFloat("pay_rate") || 0,
    salary: employee.getString("pay_type") === "salary",
    days: periodDays || 1,
    regular: hours.regular, overtime: hours.overtime, pto: hours.pto, holiday: hours.holiday,
  }]
  const total = (value) => lines.reduce((sum, line) => sum + (value(line) || 0), 0)
  const regularHours = total((line) => line.regular)
  const overtimeHours = total((line) => line.overtime)
  const ptoHours = total((line) => line.pto)
  const holidayHours = total((line) => line.holiday)
  const totalHours = round2(regularHours + overtimeHours + ptoHours + holidayHours)

  // shortcut: salary prorated by calendar days; move to a pay calendar for exact period splits
  const regularPay = round2(total((line) => line.salary ? (line.rate / 365) * line.days : (line.regular || 0) * line.rate))
  const overtimePay = round2(total((line) => line.salary ? 0 : (line.overtime || 0) * line.rate * multiplier))
  const ptoPay = round2(total((line) => line.salary ? 0 : (line.pto || 0) * line.rate))
  const holidayPay = round2(total((line) => line.salary ? 0 : (line.holiday || 0) * line.rate))
  const gross = round2(regularPay + overtimePay + ptoPay + holidayPay)

  let taxes = 0
  let deductions = 0
  let employerTaxes = 0
  const breakdown = []
  rules.forEach((rule) => {
    const calc = rule.getString("calc")
    const ruleRate = rule.getFloat("rate") || 0
    let amount = 0
    const appliesTo = rule.getString("applies_to") || "gross"
    if (calc === "percent") {
      const base = appliesTo === "regular" ? regularPay : appliesTo === "total_hours" ? totalHours : gross
      amount = base * (ruleRate / 100)
    } else if (calc === "fixed_per_hour") {
      amount = totalHours * ruleRate
    } else {
      amount = ruleRate
    }
    amount = round2(amount)
    if (!amount) return
    const isEmployer = rule.getBool("employer")
    const type = rule.getString("type")
    if (isEmployer) employerTaxes = round2(employerTaxes + amount)
    else if (type === "federal_tax" || type === "state_tax" || type === "social_security" || type === "medicare") taxes = round2(taxes + amount)
    else deductions = round2(deductions + amount)
    breakdown.push({
      name: rule.getString("name"),
      type: type,
      calc: calc,
      rate: ruleRate,
      amount: amount,
      employer: isEmployer,
    })
  })

  const net = round2(Math.max(0, gross - taxes - deductions))
  return {
    employee: employee.id,
    regular_hours: round2(regularHours),
    overtime_hours: round2(overtimeHours),
    pto_hours: round2(ptoHours),
    holiday_hours: round2(holidayHours),
    regular_pay: regularPay,
    overtime_pay: overtimePay,
    pto_pay: ptoPay,
    holiday_pay: holidayPay,
    gross_pay: gross,
    employee_taxes: taxes,
    employee_deductions: deductions,
    employer_taxes: employerTaxes,
    net_pay: net,
    breakdown: breakdown,
  }
}

function certificationError(app, employeeId, positionId) {
  if (!positionId) return null
  let position = null
  try { position = app.findRecordById("positions", positionId) } catch (err) { return null }
  let required = []
  try {
    const value = position.get("required_certifications")
    required = Array.isArray(value) ? value : []
  } catch (err) {}
  if (!required.length) return null
  const today = new Date().toISOString().slice(0, 10)

  for (const certificationId of required) {
    const rows = app.findRecordsByFilter(
      "employee_certifications",
      "employee = {:employee} && certification = {:certification}",
      "-expires_at",
      10,
      0,
      { employee: employeeId, certification: certificationId }
    )
    const valid = rows.some((row) => {
      const expires = row.getString("expires_at")
      return !expires || expires.slice(0, 10) >= today
    })
    if (!valid) {
      let name = "certification"
      try { name = app.findRecordById("certifications", certificationId).getString("name") } catch (err) {}
      return "Missing or expired certification: " + name + "."
    }
  }
  return null
}

function shiftAssignmentError(app, record, employeeId, ignoreId) {
  const employee = app.findRecordById("employees", employeeId)
  const company = app.findRecordById("companies", employee.getString("company"))
  const date = shiftDate(record)
  // A past shift up to the last day can still be corrected for final pay.
  const lastDay = dayOf(employee, "termination_date")
  if (employee.getString("status") !== "active" && (lastDay ? date > lastDay : toMs(record.getString("starts_at")) > Date.now())) {
    return "This person is no longer active, so they can't be given this shift."
  }
  const certError = certificationError(app, employeeId, record.getString("position"))
  if (certError) return certError

  const leave = approvedTimeOff(app, employeeId, date, date)
  if (leave.length > 0) return "This employee has approved time off on that day."

  const localStart = record.getString("local_start")
  const localEnd = record.getString("local_end")
  if (localStart && localEnd) {
    const weekday = String(new Date(date + "T00:00:00Z").getUTCDay())
    const allWindows = app.findRecordsByFilter(
      "availability",
      "employee = {:employee}",
      "weekday",
      200,
      0,
      { employee: employeeId }
    )
    if (allWindows.length > 0) {
      const covered = availabilityCovers(allWindows, parseInt(weekday, 10), minutesOfDay(localStart), minutesOfDay(localEnd))
      if (!covered) return "The employee is not available for this shift window."
    }
  }

  const weekStartsOn = parseInt(company.getString("week_start") || "1", 10)
  const start = weekStartDate(date, weekStartsOn)
  const end = addDays(start, 6)
  const rows = app.findRecordsByFilter(
    "shifts",
    "employee = {:employee} && id != {:id} && local_date >= {:start} && local_date <= {:end}",
    "starts_at",
    500,
    0,
    { employee: employeeId, id: ignoreId || "", start: start + " 00:00:00.000Z", end: end + " 00:00:00.000Z" }
  )
  let scheduled = 0
  rows.forEach((row) => {
    scheduled += Math.max(0, (toMs(row.getString("ends_at")) - toMs(row.getString("starts_at"))) / 3600000 - (row.getFloat("break_minutes") || 0) / 60)
  })
  const shiftHours = Math.max(0, (toMs(record.getString("ends_at")) - toMs(record.getString("starts_at"))) / 3600000 - (record.getFloat("break_minutes") || 0) / 60)
  const maxHours = employee.getFloat("max_weekly_hours") || 40
  if (scheduled + shiftHours > maxHours) return "This shift would exceed the employee's weekly hour cap (" + maxHours + "h)."

  return null
}

function lastDayOfMonth(year, monthIndex) {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate()
}

function generatePayPeriods(frequency, from, to, weekStartsOn, payOffset) {
  const periods = []
  const offset = payOffset === undefined ? 5 : payOffset
  const addPeriod = (start, end) => {
    if (end < from || start > to) return
    periods.push({ start: start, end: end, pay_date: addDays(end, offset) })
  }

  if (frequency === "monthly" || frequency === "semimonthly") {
    let cursor = new Date(from + "T00:00:00Z")
    cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth(), 1))
    const limit = new Date(to + "T00:00:00Z")
    while (cursor <= limit) {
      const year = cursor.getUTCFullYear()
      const month = cursor.getUTCMonth()
      const first = year + "-" + String(month + 1).padStart(2, "0") + "-01"
      const last = year + "-" + String(month + 1).padStart(2, "0") + "-" + String(lastDayOfMonth(year, month)).padStart(2, "0")
      if (frequency === "monthly") {
        addPeriod(first, last)
      } else {
        addPeriod(first, year + "-" + String(month + 1).padStart(2, "0") + "-15")
        addPeriod(year + "-" + String(month + 1).padStart(2, "0") + "-16", last)
      }
      cursor = new Date(Date.UTC(year, month + 1, 1))
    }
    return periods
  }

  const step = frequency === "weekly" ? 7 : 14
  let start = weekStartDate(from, weekStartsOn)
  while (start <= to) {
    const end = addDays(start, step - 1)
    if (end >= from) addPeriod(start, end)
    start = addDays(start, step)
  }
  return periods
}

// True when creating the draft again would pay someone differently, e.g. hours approved since.
function draftIsStale(app, auth, run) {
  const now = payrollPayload(app, auth, { period_start: dayOf(run, "period_start"), period_end: dayOf(run, "period_end") }, false)
  if (now.error) throw new BadRequestError(now.error)
  const drafted = {}
  app.findRecordsByFilter("pay_stubs", "pay_run = {:run}", "", 0, 0, { run: run.id }).forEach((stub) => {
    drafted[stub.getString("employee")] = stub.getFloat("gross_pay") + "/" + stub.getFloat("net_pay")
  })
  return now.stubs.length !== Object.keys(drafted).length || now.stubs.some((stub) => drafted[stub.employee] !== stub.gross_pay + "/" + stub.net_pay)
}

// Weekly timesheets with at least one day in the period. A week can touch two monthly periods.
function sheetsTouching(app, companyId, startDate, endDate, status) {
  return app.findRecordsByFilter(
    "timesheets",
    "employee.company = {:company} && period_start <= {:end} && period_end >= {:start} && status = {:status}",
    "employee",
    0,
    0,
    { company: companyId, start: startDate + " 00:00:00.000Z", end: endDate + " 23:59:59.999Z", status: status }
  )
}

// A split week is settled only once paid runs cover all of its days.
function fullyPaid(sheet, paidRuns) {
  const end = dayOf(sheet, "period_end")
  for (let day = dayOf(sheet, "period_start"); day <= end; day = addDays(day, 1)) {
    if (!paidRuns.some((run) => dayOf(run, "period_start") <= day && dayOf(run, "period_end") >= day)) return false
  }
  return true
}

// Hours approved after their pay run was approved would be locked as paid without being on a stub.
function lateApprovalError(app, sheet) {
  const employee = app.findRecordById("employees", sheet.getString("employee"))
  const runs = app.findRecordsByFilter(
    "pay_runs",
    "company = {:company} && (status = 'approved' || status = 'paid') && period_start <= {:end} && period_end >= {:start}",
    "",
    1,
    0,
    { company: employee.getString("company"), start: sheet.getString("period_start"), end: sheet.getString("period_end") }
  )
  if (!runs.length) return ""
  return "The pay run for this period is already " + runs[0].getString("status") + ". Void it, approve these hours, then create the run again so they are paid."
}

function payrollPayload(app, auth, body, commit) {
  const startDate = body.period_start
  const endDate = body.period_end
  if (!startDate || !endDate) return { error: "period_start and period_end are required." }
  const company = companyOf(app, auth)
  if (!company) return { error: "Company not configured." }

  const sheets = sheetsTouching(app, company.id, startDate, endDate, "approved")
  const rules = app.findRecordsByFilter("pay_rules", "company = {:company} && active = true", "name", 200, 0, { company: company.id })

  const stubs = []
  let totalGross = 0
  let totalTax = 0
  let totalDeductions = 0
  let totalNet = 0

  // A pay period can hold several weekly timesheets per person.
  const kinds = ["regular", "overtime", "pto", "holiday"]
  const hoursByEmployee = {}
  const addHours = (employeeId, day, record, sign) => {
    const byDay = hoursByEmployee[employeeId]
    const hours = byDay[day] || (byDay[day] = {})
    kinds.forEach((kind) => { hours[kind] = (hours[kind] || 0) + sign * record.getFloat(kind + "_hours") })
  }
  const approvedSheets = {}
  sheets.forEach((sheet) => {
    const id = sheet.getString("employee")
    approvedSheets[sheet.id] = sheet
    if (!hoursByEmployee[id]) hoursByEmployee[id] = {}
    // The sheet total is what was approved. Its days below only move those hours to the right date,
    // and payLines then drops the days of a split week that belong to the next or previous period.
    addHours(id, dayOf(sheet, "period_start"), sheet, 1)
  })
  const entries = Object.keys(approvedSheets).length ? app.findRecordsByFilter(
    "timesheet_entries",
    "employee.company = {:company} && timesheet.status = 'approved' && timesheet.period_start <= {:end} && timesheet.period_end >= {:start}",
    "",
    0,
    0,
    { company: company.id, start: startDate + " 00:00:00.000Z", end: endDate + " 23:59:59.999Z" }
  ) : []
  entries.forEach((entry) => {
    const sheet = approvedSheets[entry.getString("timesheet")]
    if (!sheet) return
    const id = sheet.getString("employee")
    addHours(id, dayOf(sheet, "period_start"), entry, -1)
    addHours(id, dayOf(entry, "date"), entry, 1)
  })

  const employees = app.findRecordsByFilter(
    "employees",
    "company = {:company} && (status = 'active' || termination_date >= {:start})",
    "first_name",
    0,
    0,
    { company: company.id, start: startDate + " 00:00:00.000Z" }
  )
  // Approved hours are always paid, whatever happened to the person since.
  const listed = {}
  employees.forEach((employee) => { listed[employee.id] = true })
  const others = Object.keys(hoursByEmployee).filter((id) => !listed[id]).map((id) => app.findRecordById("employees", id))
  const rates = rateHistory(app, company.id)
  employees.concat(others).forEach((employee) => {
    const lines = payLines(rates[employee.id], employee, hoursByEmployee[employee.id] || {}, startDate, endDate)
    if (!lines.some((line) => line.days > 0 || round2(line.regular + line.overtime + line.pto + line.holiday) > 0)) return
    const stub = buildStub(company, employee, { lines: lines }, rules)
    stubs.push(stub)
    totalGross = round2(totalGross + stub.gross_pay)
    totalTax = round2(totalTax + stub.employee_taxes)
    totalDeductions = round2(totalDeductions + stub.employee_deductions)
    totalNet = round2(totalNet + stub.net_pay)
  })

  let run = null
  if (commit) {
    let existing = null
    try {
      existing = app.findFirstRecordByFilter(
        "pay_runs",
        "company = {:company} && period_start = {:start} && status != 'voided'",
        { company: company.id, start: startDate + " 00:00:00.000Z" }
      )
      if (existing.getString("status") !== "draft") {
        return { error: "This period is already " + existing.getString("status") + "." }
      }
    } catch (err) {
      existing = null
    }

    app.runInTransaction((txApp) => {
      let runRecord
      if (existing) {
        runRecord = txApp.findRecordById("pay_runs", existing.id)
      } else {
        runRecord = new Record(txApp.findCollectionByNameOrId("pay_runs"))
        runRecord.set("company", company.id)
        runRecord.set("period_start", startDate + " 00:00:00.000Z")
        runRecord.set("period_end", endDate + " 00:00:00.000Z")
        runRecord.set("status", "draft")
      }
      if (body.pay_date) runRecord.set("pay_date", body.pay_date + " 00:00:00.000Z")
      if (body.notes) runRecord.set("notes", body.notes)
      runRecord.set("total_gross", totalGross)
      runRecord.set("total_tax", totalTax)
      runRecord.set("total_deductions", totalDeductions)
      runRecord.set("total_net", totalNet)
      runRecord.set("created_by", auth.id)
      txApp.save(runRecord)

      const oldStubs = txApp.findRecordsByFilter("pay_stubs", "pay_run = {:run}", "", 0, 0, { run: runRecord.id })
      oldStubs.forEach((stub) => txApp.delete(stub))

      stubs.forEach((data) => {
        const stub = new Record(txApp.findCollectionByNameOrId("pay_stubs"))
        stub.set("pay_run", runRecord.id)
        Object.keys(data).forEach((key) => stub.set(key, data[key]))
        txApp.save(stub)
      })

      const perPeriod = company.getFloat("pto_accrual_hours_per_period") || 0
      const perHour = company.getFloat("pto_accrual_hours_per_hour") || 0
      if (perPeriod || perHour) {
        stubs.forEach((data) => {
          const employee = txApp.findRecordById("employees", data.employee)
          const hours = (data.regular_hours || 0) + (data.overtime_hours || 0)
          accruePto(txApp, employee, perPeriod + perHour * hours, startDate, endDate, auth.id)
        })
      }
      run = runRecord
    })
  }

  return {
    run: run,
    stubs: stubs,
    totals: {
      employees: stubs.length,
      gross: totalGross,
      taxes: totalTax,
      deductions: totalDeductions,
      net: totalNet,
    },
  }
}

// The ledger is the balance, so a balance typed on a profile is also written there.
function addPtoEntry(app, employee, type, hours, note, userId) {
  const entry = new Record(app.findCollectionByNameOrId("pto_entries"))
  entry.set("company", employee.getString("company"))
  entry.set("employee", employee.id)
  entry.set("date", companyToday(app.findRecordById("companies", employee.getString("company"))) + " 00:00:00.000Z")
  entry.set("type", type)
  entry.set("hours", hours)
  entry.set("note", note)
  if (userId) entry.set("created_by", userId)
  app.save(entry)
}

function syncPtoBalance(app, employeeId) {
  const entries = app.findRecordsByFilter("pto_entries", "employee = {:employee}", "", 10000, 0, { employee: employeeId })
  const balance = round2(entries.reduce((sum, entry) => sum + (entry.getFloat("hours") || 0), 0))
  const employee = app.findRecordById("employees", employeeId)
  employee.set("pto_balance_hours", balance)
  app.save(employee)
  return balance
}

function applyPtoUsage(app, request) {
  if (!request || request.getString("status") !== "approved") return
  if (request.getString("type") === "unpaid") return removePtoUsage(app, request.id, request.getString("employee"))
  const employeeId = request.getString("employee")
  if (!employeeId) return
  let employee
  try { employee = app.findRecordById("employees", employeeId) } catch (err) { return }

  let entry = null
  try {
    entry = app.findFirstRecordByFilter("pto_entries", "time_off_request = {:request}", { request: request.id })
  } catch (err) {}
  if (!entry) {
    entry = new Record(app.findCollectionByNameOrId("pto_entries"))
    entry.set("company", employee.getString("company"))
    entry.set("employee", employeeId)
    entry.set("time_off_request", request.id)
    entry.set("type", "usage")
  }
  entry.set("date", request.getString("start_date"))
  entry.set("hours", -Math.abs(request.getFloat("hours") || 0))
  entry.set("note", "Approved " + request.getString("type") + " request")
  entry.set("created_by", request.getString("approved_by") || "")
  app.save(entry)
  syncPtoBalance(app, employeeId)
}

function removePtoUsage(app, requestId, employeeId) {
  const entries = app.findRecordsByFilter("pto_entries", "time_off_request = {:request}", "", 100, 0, { request: requestId })
  entries.forEach((entry) => app.delete(entry))
  if (employeeId) syncPtoBalance(app, employeeId)
}

function accruePto(app, employee, amount, periodStart, periodEnd, createdBy) {
  const hours = round2(amount || 0)
  if (hours <= 0) return
  let entry
  try {
    entry = app.findFirstRecordByFilter(
      "pto_entries",
      "employee = {:employee} && period_start = {:start} && type = 'accrual'",
      { employee: employee.id, start: periodStart + " 00:00:00.000Z" }
    )
  } catch (err) {
    entry = new Record(app.findCollectionByNameOrId("pto_entries"))
  }
  entry.set("company", employee.getString("company"))
  entry.set("employee", employee.id)
  entry.set("date", periodEnd + " 00:00:00.000Z")
  entry.set("type", "accrual")
  entry.set("hours", hours)
  entry.set("period_start", periodStart + " 00:00:00.000Z")
  entry.set("note", "Payroll accrual")
  if (createdBy) entry.set("created_by", createdBy)
  app.save(entry)
  syncPtoBalance(app, employee.id)
}

function employeeSummary(app, employeeId) {
  if (!employeeId) return null
  try {
    const employee = app.findRecordById("employees", employeeId)
    return {
      id: employee.id,
      name: (employee.getString("first_name") + " " + employee.getString("last_name")).trim(),
    }
  } catch (err) {
    return null
  }
}

function swapView(app, swap) {
  let shift = null
  try { shift = app.findRecordById("shifts", swap.getString("shift")) } catch (err) { return null }
  let position = ""
  let location = ""
  try { position = app.findRecordById("positions", shift.getString("position")).getString("name") } catch (err) {}
  try { location = app.findRecordById("locations", shift.getString("location")).getString("name") } catch (err) {}
  return {
    id: swap.id,
    status: swap.getString("status"),
    note: swap.getString("note"),
    created: swap.getString("created"),
    shift: {
      id: shift.id,
      starts_at: shift.getString("starts_at"),
      ends_at: shift.getString("ends_at"),
      local_date: shift.getString("local_date"),
      local_start: shift.getString("local_start"),
      local_end: shift.getString("local_end"),
      position: position,
      location: location,
    },
    offered_by: employeeSummary(app, swap.getString("offered_by")),
    accepted_by: employeeSummary(app, swap.getString("accepted_by")),
  }
}

function runExpiryReminders(app) {
  const companies = app.findRecordsByFilter("companies", "1 = 1", "-created", 1, 0)
  const company = companies.length ? companies[0] : null
  const days = company ? (company.getFloat("expiry_reminder_days") || 30) : 30
  const today = new Date().toISOString().slice(0, 10)
  const threshold = addDays(today, days)
  let certifications = 0
  let documents = 0

  const certs = app.findRecordsByFilter(
    "employee_certifications",
    "expires_at >= {:today} && expires_at <= {:threshold}",
    "expires_at",
    0,
    0,
    { today: today + " 00:00:00.000Z", threshold: threshold + " 23:59:59.999Z" }
  )
  certs.forEach((row) => {
    let employee = null
    try { employee = app.findRecordById("employees", row.getString("employee")) } catch (err) { return }
    let name = "Certification"
    try { name = app.findRecordById("certifications", row.getString("certification")).getString("name") } catch (err) {}
    const employeeName = (employee.getString("first_name") + " " + employee.getString("last_name")).trim()
    const title = "Certification expiring: " + name + " — " + employeeName
    const body = name + " expires " + row.getString("expires_at").slice(0, 10) + " for " + employeeName + "."
    notifyOnce(app, employee.getString("user"), "system", title, body, "/people/" + employee.id)
    notifyManagersOnce(app, "system", title, body, "/people/" + employee.id)
    certifications++
  })

  const docs = app.findRecordsByFilter(
    "documents",
    "expires_at >= {:today} && expires_at <= {:threshold}",
    "expires_at",
    0,
    0,
    { today: today + " 00:00:00.000Z", threshold: threshold + " 23:59:59.999Z" }
  )
  docs.forEach((row) => {
    let employee = null
    try { employee = app.findRecordById("employees", row.getString("employee")) } catch (err) { return }
    const employeeName = (employee.getString("first_name") + " " + employee.getString("last_name")).trim()
    const title = "Document expiring: " + row.getString("name") + " — " + employeeName
    const body = row.getString("name") + " expires " + row.getString("expires_at").slice(0, 10) + " for " + employeeName + "."
    notifyOnce(app, employee.getString("user"), "system", title, body, "/people/" + employee.id)
    notifyManagersOnce(app, "system", title, body, "/people/" + employee.id)
    documents++
  })

  return { certifications: certifications, documents: documents, days: days }
}

function notificationPrefs(user) {
  let prefs = {}
  try { prefs = user.get("notification_prefs") || {} } catch (err) {}
  if (typeof prefs === "string") {
    try { prefs = JSON.parse(prefs) } catch (err) { prefs = {} }
  }
  return {
    in_app: prefs.in_app !== false,
    email: prefs.email === true,
  }
}

function notify(app, userId, type, title, body, link) {
  if (!userId) return
  let user = null
  try { user = app.findRecordById("users", userId) } catch (err) { return }
  const profile = employeeForUser(app, userId)
  if (profile && profile.getString("status") === "archived") return
  const prefs = notificationPrefs(user)

  if (prefs.in_app) {
    try {
      const record = new Record(app.findCollectionByNameOrId("notifications"))
      record.set("user", userId)
      record.set("type", type)
      record.set("title", title)
      record.set("body", body || "")
      record.set("link", link || "")
      record.set("read", false)
      app.save(record)
    } catch (err) {
      console.log("notification create failed: " + err)
    }
  }

  if (prefs.email && user.getString("email")) {
    try {
      const settings = app.settings()
      const message = new MailerMessage({
        from: {
          address: settings.meta.senderAddress || "no-reply@openroster.local",
          name: settings.meta.senderName || "OpenRoster",
        },
        to: [{ address: user.getString("email") }],
        subject: title,
        html: "<p>" + String(body || "").replace(/</g, "&lt;") + "</p>" +
          (link ? "<p><a href=\"" + link + "\">Open OpenRoster</a></p>" : ""),
      })
      app.newMailClient().send(message)
    } catch (err) {
      console.log("notification email failed: " + err)
    }
  }
}

function notifyEmployee(app, employeeId, type, title, body, link) {
  if (!employeeId) return
  try {
    const employee = app.findRecordById("employees", employeeId)
    if (employee.getString("user")) notify(app, employee.getString("user"), type, title, body, link)
  } catch (err) {}
}

function notifyOnce(app, userId, type, title, body, link) {
  if (!userId) return
  const today = new Date().toISOString().slice(0, 10) + " 00:00:00.000Z"
  try {
    const existing = app.findRecordsByFilter(
      "notifications",
      "user = {:user} && title = {:title} && created >= {:today}",
      "",
      1,
      0,
      { user: userId, title: title, today: today }
    )
    if (existing.length) return
  } catch (err) {}
  notify(app, userId, type, title, body, link)
}

function notifyManagersOnce(app, type, title, body, link) {
  const users = app.findRecordsByFilter("users", "role = 'admin' || role = 'manager'", "name", 0, 0)
  users.forEach((user) => notifyOnce(app, user.id, type, title, body, link))
}

function notifyManagers(app, type, title, body, link) {
  const users = app.findRecordsByFilter("users", "role = 'admin' || role = 'manager'", "name", 0, 0)
  users.forEach((user) => notify(app, user.id, type, title, body, link))
}

function distanceMeters(lat1, lng1, lat2, lng2) {
  const earth = 6371000
  const toRad = (value) => (value * Math.PI) / 180
  const dLat = toRad(lat2 - lat1)
  const dLng = toRad(lng2 - lng1)
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2)
  return Math.round(earth * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)))
}

function snapshot(record, keys) {
  if (!record) return null
  const out = {}
  keys.forEach((key) => { out[key] = record.get(key) })
  return out
}

function sameFields(a, b, keys) {
  if (!a || !b) return false
  return keys.every((key) => JSON.stringify(a.get(key)) === JSON.stringify(b.get(key)))
}

function audit(app, auth, collection, recordId, action, summary, before, after) {
  if (!auth) return
  try {
    if (collection === "audit_log") return
    if (auth.collection().name !== "users") return
    const log = new Record(app.findCollectionByNameOrId("audit_log"))
    log.set("actor", auth.id)
    log.set("action", action)
    log.set("collection", collection)
    log.set("record_id", recordId || "")
    log.set("summary", summary || (action + " " + collection))
    if (before) log.set("before", before)
    if (after) log.set("after", after)
    log.set("at", new Date().toISOString())
    app.save(log)
  } catch (err) {
    console.log("audit failed: " + err)
  }
}

module.exports = {
  isManager: isManager,
  isAdmin: isAdmin,
  bad: bad,
  toMs: toMs,
  isoDate: isoDate,
  addDays: addDays,
  round2: round2,
  minutesOfDay: minutesOfDay,
  employeeForUser: employeeForUser,
  companyOf: companyOf,
  approvedTimeOff: approvedTimeOff,
  overlaps: overlaps,
  shiftDate: shiftDate,
  kioskTokenFromRequest: kioskTokenFromRequest,
  kioskDeviceForToken: kioskDeviceForToken,
  kioskPinVerify: kioskPinVerify,
  kioskHashPin: kioskHashPin,
  kioskPinParse: kioskPinParse,
  kioskPinChain: kioskPinChain,
  kioskPinIsWeak: kioskPinIsWeak,
  kioskPinKey: kioskPinKey,
  kioskPinKeyTaken: kioskPinKeyTaken,
  kioskPinTakenByLegacy: kioskPinTakenByLegacy,
  kioskPepper: kioskPepper,
  kioskPepperPath: kioskPepperPath,
  kioskDigest: kioskDigest,
  kioskEqual: kioskEqual,
  kioskLockSeconds: kioskLockSeconds,
  kioskTimestamp: kioskTimestamp,
  kioskReadFile: kioskReadFile,
  kioskLockLabel: kioskLockLabel,
  kioskLockState: kioskLockState,
  kioskDeviceLockState: kioskDeviceLockState,
  kioskLastResetAt: kioskLastResetAt,
  kioskAuthEvent: kioskAuthEvent,
  kioskIpHash: kioskIpHash,
  kioskLocked: kioskLocked,
  KIOSK_PIN_ROUNDS: KIOSK_PIN_ROUNDS,
  KIOSK_PIN_MIN: KIOSK_PIN_MIN,
  KIOSK_PIN_MAX: KIOSK_PIN_MAX,
  KIOSK_PIN_WINDOW_MS: KIOSK_PIN_WINDOW_MS,
  KIOSK_PAIR_WINDOW_MS: KIOSK_PAIR_WINDOW_MS,
  KIOSK_EMPLOYEE_FAIL_LIMIT: KIOSK_EMPLOYEE_FAIL_LIMIT,
  KIOSK_DEVICE_FAIL_LIMIT: KIOSK_DEVICE_FAIL_LIMIT,
  KIOSK_PAIR_FAIL_LIMIT: KIOSK_PAIR_FAIL_LIMIT,
  KIOSK_DEVICE_LOCK_SECONDS: KIOSK_DEVICE_LOCK_SECONDS,
  KIOSK_PAIR_LOCK_SECONDS: KIOSK_PAIR_LOCK_SECONDS,
  kioskDeviceView: kioskDeviceView,
  kioskContext: kioskContext,
  certificationError: certificationError,
  shiftAssignmentError: shiftAssignmentError,
  weekStartDate: weekStartDate,
  weekKey: weekKey,
  shiftDayFilter: shiftDayFilter,
  paidLeaveByDay: paidLeaveByDay,
  DEMO_PASSWORD: DEMO_PASSWORD,
  isDemoWorkspace: isDemoWorkspace,
  companyToday: companyToday,
  dayOf: dayOf,
  releaseLeaver: releaseLeaver,
  recordRate: recordRate,
  rateHistory: rateHistory,
  rateOn: rateOn,
  payLines: payLines,
  usualHours: usualHours,
  availabilityCovers: availabilityCovers,
  computeTimesheetHours: computeTimesheetHours,
  workedMinutesByDay: workedMinutesByDay,
  roundMinutes: roundMinutes,
  buildStub: buildStub,
  addPtoEntry: addPtoEntry,
  syncPtoBalance: syncPtoBalance,
  applyPtoUsage: applyPtoUsage,
  removePtoUsage: removePtoUsage,
  accruePto: accruePto,
  notify: notify,
  employeeSummary: employeeSummary,
  swapView: swapView,
  notifyEmployee: notifyEmployee,
  notifyOnce: notifyOnce,
  notifyManagersOnce: notifyManagersOnce,
  runExpiryReminders: runExpiryReminders,
  notifyManagers: notifyManagers,
  notificationPrefs: notificationPrefs,
  distanceMeters: distanceMeters,
  snapshot: snapshot,
  sameFields: sameFields,
  generatePayPeriods: generatePayPeriods,
  payrollPayload: payrollPayload,
  draftIsStale: draftIsStale,
  lateApprovalError: lateApprovalError,
  sheetsTouching: sheetsTouching,
  fullyPaid: fullyPaid,
  audit: audit,
}
