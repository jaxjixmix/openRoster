/// <reference path="../pb_data/types.d.ts" />
// OpenRoster backend routes + validation. Helpers live in lib.js because each
// handler runs in its own JSVM instance.

// ------------------------------------------------------------------ clock in / out
routerAdd("POST", "/api/openroster/clock", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!e.auth) return h.bad(e, "Sign in first.", 401)
  const body = e.requestInfo().body || {}
  let employee = null
  if (body.employee && h.isManager(e.auth)) {
    try { employee = e.app.findRecordById("employees", body.employee) } catch (err) {}
  }
  if (!employee) employee = h.employeeForUser(e.app, e.auth.id)
  if (!employee) return h.bad(e, "No employee profile is linked to this account.", 404)

  const clientId = String(body.client_id || "").slice(0, 64)
  if (clientId) {
    const existing = e.app.findRecordsByFilter(
      "punches",
      "employee = {:employee} && client_id = {:clientId}",
      "",
      1,
      0,
      { employee: employee.id, clientId: clientId }
    )
    if (existing.length) {
      return e.json(200, {
        punch: existing[0],
        duplicate: true,
        clocked_in: ["in", "break_start", "break_end"].includes(existing[0].getString("type")),
        on_break: existing[0].getString("type") === "break_start",
        worked_minutes: 0,
      })
    }
  }

  const allowedTypes = ["in", "out", "break_start", "break_end"]
  if (!allowedTypes.includes(body.type)) return h.bad(e, "Unknown punch type.")
  const type = body.type
  if (type === "in" && employee.getString("status") !== "active") return h.bad(e, "This person is no longer active, so they can't clock in.", 403)

  let punchedAt = new Date()
  if (body.punched_at) {
    if (!clientId) return h.bad(e, "A client timestamp requires a client_id.", 422)
    const parsed = Date.parse(body.punched_at)
    const now = Date.now()
    if (isNaN(parsed) || parsed > now + 120000 || parsed < now - 72 * 3600 * 1000) {
      return h.bad(e, "Offline punch time is out of range.", 422)
    }
    punchedAt = new Date(parsed)
  }

  const punches = e.app.findRecordsByFilter(
    "punches",
    "employee = {:employee}",
    "-punched_at",
    1,
    0,
    { employee: employee.id }
  )
  const last = punches.length ? punches[0] : null
  const lastType = last ? last.getString("type") : ""

  if (type === "in") {
    if (lastType === "in") return h.bad(e, "Already clocked in at " + last.getString("punched_at") + ".", 409)
    if (lastType === "break_start") return h.bad(e, "End your break before clocking out or in again.", 409)
  }
  if (type === "out") {
    if (!last || lastType === "out") return h.bad(e, "No open clock-in to close.", 409)
    if (lastType === "break_start") return h.bad(e, "End your break before clocking out.", 409)
  }
  if (type === "break_start") {
    if (lastType !== "in") return h.bad(e, "Clock in before starting a break.", 409)
  }
  if (type === "break_end") {
    if (lastType !== "break_start") return h.bad(e, "No open break to end.", 409)
  }

  // A self-service punch must use the employee's own location. Managers may
  // clock someone in at another site. A fenced site is enforced even when the
  // browser shares no coordinates; offline replay is the one explicit exception.
  const offline = !!(clientId && body.punched_at)
  const chosenLocation = h.isManager(e.auth) && body.location ? body.location : employee.getString("location")
  let geofenceUnverified = false
  if (chosenLocation) {
    let location = null
    try { location = e.app.findRecordById("locations", chosenLocation) } catch (err) {}
    if (location) {
      const lat = location.getFloat("lat")
      const lng = location.getFloat("lng")
      const radius = location.getFloat("geofence_meters") || 0
      if (radius > 0 && (Math.abs(lat) > 0.0001 || Math.abs(lng) > 0.0001)) {
        const hasCoords = typeof body.lat === "number" && typeof body.lng === "number"
        if (!hasCoords) {
          if (!offline) {
            return h.bad(e, "This site requires your location to clock in. Share location access and retry.", 422)
          }
          geofenceUnverified = true
        } else {
          const distance = h.distanceMeters(body.lat, body.lng, lat, lng)
          if (distance > radius) {
            return h.bad(e, "You are " + distance + "m from " + location.getString("name") + ". Move within " + radius + "m to clock in.", 422)
          }
        }
      }
    }
  }

  const punch = new Record(e.app.findCollectionByNameOrId("punches"))
  punch.set("employee", employee.id)
  if (chosenLocation) punch.set("location", chosenLocation)
  punch.set("type", type)
  punch.set("punched_at", punchedAt.toISOString())
  if (clientId) punch.set("client_id", clientId)
  punch.set("source", body.source || "web")
  if (clientId && body.punched_at) {
    punch.set("note", "Offline punch; timestamp supplied by the device." + (geofenceUnverified ? " Geofence not verified." : ""))
  }
  if (body.lat) punch.set("lat", body.lat)
  if (body.lng) punch.set("lng", body.lng)
  punch.set("created_by", e.auth.id)
  e.app.save(punch)

  const offsetMinutes = Number(body.offset_minutes || 0)
  const localDay = new Date(punchedAt.getTime() + offsetMinutes * 60000).toISOString().slice(0, 10)
  const dayStart = h.kioskTimestamp(Date.parse(localDay + "T00:00:00Z") - offsetMinutes * 60000)
  const dayEnd = h.kioskTimestamp(Date.parse(localDay + "T00:00:00Z") + 86400000 - offsetMinutes * 60000)
  const todays = e.app.findRecordsByFilter(
    "punches",
    "employee = {:employee} && punched_at >= {:start} && punched_at < {:end}",
    "punched_at",
    100,
    0,
    { employee: employee.id, start: dayStart, end: dayEnd }
  )
  let worked = 0
  let openAt = null
  let breakAt = null
  let breakMs = 0
  todays.forEach((p) => {
    const t = h.toMs(p.getString("punched_at"))
    const punchType = p.getString("type")
    if (punchType === "in") {
      openAt = t
      breakAt = null
      breakMs = 0
    } else if (punchType === "break_start") {
      breakAt = t
    } else if (punchType === "break_end") {
      if (breakAt !== null) {
        breakMs += Math.max(0, t - breakAt)
        breakAt = null
      }
    } else if (punchType === "out" && openAt !== null) {
      worked += Math.max(0, t - openAt - breakMs)
      openAt = null
      breakAt = null
      breakMs = 0
    }
  })
  if (openAt !== null) {
    worked += Math.max(0, Date.now() - openAt - breakMs - (breakAt !== null ? Date.now() - breakAt : 0))
  }

  return e.json(200, {
    punch: punch,
    clocked_in: type === "in" || type === "break_start",
    on_break: type === "break_start",
    worked_minutes: Math.max(0, Math.round(worked / 60000)),
  })
}, $apis.requireAuth())

// ------------------------------------------------------------------ auto scheduler
routerAdd("POST", "/api/openroster/schedule/auto", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!h.isManager(e.auth)) return h.bad(e, "Manager access required.", 403)
  const body = e.requestInfo().body || {}
  const weekStart = body.week_start
  if (!weekStart) return h.bad(e, "week_start is required (YYYY-MM-DD).")
  const company = h.companyOf(e.app, e.auth)
  if (!company) return h.bad(e, "Company not configured.", 404)

  const offsets = Array.isArray(body.offsets) ? body.offsets : []
  const offsetFor = (dayIndex) => Number(offsets[dayIndex] || 0)
  const weekEnd = h.addDays(weekStart, 7)
  const weekStartMs = new Date(weekStart + "T00:00:00Z").getTime()

  let filter = "company = {:company} && employee = '' && " + h.shiftDayFilter()
  let params = {
    company: company.id,
    start: weekStart + " 00:00:00.000Z",
    end: weekEnd + " 00:00:00.000Z",
  }
  if (body.location) {
    filter += " && location = {:location}"
    params.location = body.location
  }
  const shifts = e.app.findRecordsByFilter("shifts", filter, "starts_at", 0, 0, params)

  let empFilter = "company = {:company} && status = 'active'"
  let empParams = { company: company.id }
  if (body.location) {
    empFilter += " && (location = {:location} || location = '')"
    empParams.location = body.location
  }
  const employees = e.app.findRecordsByFilter("employees", empFilter, "first_name", 0, 0, empParams)
  const availability = e.app.findRecordsByFilter(
    "availability",
    "employee.company = {:company}",
    "weekday",
    0,
    0,
    { company: company.id }
  )
  const availabilityByEmployee = {}
  availability.forEach((a) => {
    const key = a.getString("employee")
    if (!availabilityByEmployee[key]) availabilityByEmployee[key] = []
    availabilityByEmployee[key].push(a)
  })

  const assigned = e.app.findRecordsByFilter(
    "shifts",
    "company = {:company} && employee != '' && " + h.shiftDayFilter(),
    "starts_at",
    0,
    0,
    {
      company: company.id,
      start: weekStart + " 00:00:00.000Z",
      end: weekEnd + " 00:00:00.000Z",
    }
  )

  const slot = (s) => ({ startMs: h.toMs(s.getString("starts_at")), endMs: h.toMs(s.getString("ends_at")), date: h.shiftDate(s) })
  const hoursByEmployee = {}
  const shiftsByEmployee = {}
  assigned.forEach((s) => {
    const id = s.getString("employee")
    const hours = Math.max(0, (h.toMs(s.getString("ends_at")) - h.toMs(s.getString("starts_at"))) / 3600000 - (s.getFloat("break_minutes") || 0) / 60)
    hoursByEmployee[id] = (hoursByEmployee[id] || 0) + hours
    if (!shiftsByEmployee[id]) shiftsByEmployee[id] = []
    shiftsByEmployee[id].push(slot(s))
  })

  const timeOffCache = {}
  const timeOffFor = (employeeId) => {
    if (!timeOffCache[employeeId]) {
      timeOffCache[employeeId] = h.approvedTimeOff(e.app, employeeId, weekStart, h.addDays(weekEnd, -1))
    }
    return timeOffCache[employeeId]
  }

  const certCache = {}
  const certErrorFor = (employeeId, positionId) => {
    if (!positionId) return null
    const key = employeeId + "|" + positionId
    if (certCache[key] === undefined) certCache[key] = h.certificationError(e.app, employeeId, positionId)
    return certCache[key]
  }

  // Read each person once: with a large team these fields are compared for every open shift.
  const people = employees.filter((emp) => emp.getString("pay_type") !== "salary").map((emp) => ({
    id: emp.id,
    location: emp.getString("location"),
    department: emp.getString("department"),
    position: emp.getString("position"),
    maxHours: emp.getFloat("max_weekly_hours") || 40,
  }))

  const unfilled = []
  let totalAssigned = 0

  e.app.runInTransaction((txApp) => {
    shifts.forEach((shift) => {
    const startMs = h.toMs(shift.getString("starts_at"))
    const endMs = h.toMs(shift.getString("ends_at"))
    const hours = Math.max(0, (endMs - startMs) / 3600000 - (shift.getFloat("break_minutes") || 0) / 60)
    if (hours <= 0) return

    const shiftDate = h.shiftDate(shift)
    const dayIndex = Math.round((Date.parse(shiftDate + "T00:00:00Z") - weekStartMs) / 86400000)
    const localStartMs = startMs + offsetFor(dayIndex) * 60000
    const localEndMs = endMs + offsetFor(dayIndex) * 60000
    const weekday = new Date(shiftDate + "T00:00:00Z").getUTCDay()
    const localStart = (((localStartMs % 86400000) + 86400000) % 86400000) / 60000
    const localEnd = (((localEndMs % 86400000) + 86400000) % 86400000) / 60000

    let best = null
    let bestScore = -Infinity
    let reason = "No eligible employee"

    const location = shift.getString("location")
    const department = shift.getString("department")
    const position = shift.getString("position")
    people.forEach((emp) => {
      if (location && emp.location && emp.location !== location) return

      const empShifts = shiftsByEmployee[emp.id] || []
      if (empShifts.some((s) => h.overlaps(startMs, endMs, s.startMs, s.endMs))) return

      const booked = hoursByEmployee[emp.id] || 0
      if (booked + hours > emp.maxHours) {
        reason = "Weekly hour caps reached"
        return
      }

      const windows = availabilityByEmployee[emp.id] || []
      if (windows.length && !h.availabilityCovers(windows, weekday, localStart, localEnd)) {
        reason = "No one is available for this window"
        return
      }

      const off = timeOffFor(emp.id).some((r) => {
        return shiftDate >= h.isoDate(r.getString("start_date")) && shiftDate <= h.isoDate(r.getString("end_date"))
      })
      if (off) { reason = "Eligible staff are on approved leave"; return }

      const certError = certErrorFor(emp.id, position)
      if (certError) { reason = certError; return }

      let score = 0
      if (position && emp.position === position) score += 100
      if (department && emp.department === department) score += 30
      if (location && emp.location === location) score += 20
      score -= booked * 2
      if (booked + hours > 35) score -= 25
      if (empShifts.some((s) => s.date === shiftDate)) score += 5

      if (score > bestScore) {
        bestScore = score
        best = emp
      }
    })

    if (!best) {
      unfilled.push({ id: shift.id, starts_at: shift.getString("starts_at"), reason: reason })
      return
    }

    shift.set("employee", best.id)
    shift.set("source", "auto")
    txApp.save(shift)
    shiftsByEmployee[best.id] = (shiftsByEmployee[best.id] || []).concat([slot(shift)])
    hoursByEmployee[best.id] = (hoursByEmployee[best.id] || 0) + hours
    totalAssigned++
    })
  })

  return e.json(200, {
    assigned: totalAssigned,
    unfilled: unfilled,
    checked: shifts.length,
  })
}, $apis.requireAuth())

// ------------------------------------------------------------------ timesheet rollup
routerAdd("POST", "/api/openroster/timesheets/generate", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!h.isManager(e.auth)) return h.bad(e, "Manager access required.", 403)
  const body = e.requestInfo().body || {}
  const startDate = body.period_start
  const endDate = body.period_end
  if (!startDate || !endDate) return h.bad(e, "period_start and period_end are required.")
  const company = h.companyOf(e.app, e.auth)
  if (!company) return h.bad(e, "Company not configured.", 404)

  const employees = e.app.findRecordsByFilter(
    "employees",
    "company = {:company} && (status = 'active' || termination_date = '' || termination_date >= {:start})",
    "first_name",
    0,
    0,
    { company: company.id, start: startDate + " 00:00:00.000Z" }
  )
  const rates = h.rateHistory(e.app, company.id)
  const holidays = e.app.findRecordsByFilter(
    "holidays",
    "company = {:company} && paid = true && date >= {:start} && date <= {:end}",
    "date",
    0,
    0,
    { company: company.id, start: startDate + " 00:00:00.000Z", end: endDate + " 23:59:59.999Z" }
  )

  const weeklyLimit = company.getFloat("overtime_weekly_hours") || 40
  const dailyLimit = company.getFloat("overtime_daily_hours") || 8
  let sheets = 0

  e.app.runInTransaction((txApp) => {
    employees.forEach((emp) => {
      const salariedOn = (day) => h.rateOn(rates[emp.id], emp, day).salary
      if (salariedOn(startDate) && salariedOn(endDate)) return
      const nearby = txApp.findRecordsByFilter(
        "shifts",
        "employee = {:employee} && " + h.shiftDayFilter(),
        "starts_at",
        1000,
        0,
        {
          employee: emp.id,
          start: h.addDays(startDate, -1) + " 00:00:00.000Z",
          end: h.addDays(endDate, 2) + " 00:00:00.000Z",
        }
      )
      const punches = h.workedMinutesByDay(txApp, emp.id, startDate, endDate, company.getFloat("punch_rounding_minutes") || 0, body.offsets, nearby)
      const byDay = {}
      nearby.forEach((s) => {
        const key = h.shiftDate(s)
        if (key < startDate || key > endDate || h.toMs(s.getString("ends_at")) >= Date.now()) return
        const mins = (h.toMs(s.getString("ends_at")) - h.toMs(s.getString("starts_at"))) / 60000 - (s.getFloat("break_minutes") || 0)
        if (mins > 0) byDay[key] = (byDay[key] || 0) + mins
      })
      Object.keys(punches).forEach((key) => { byDay[key] = punches[key] })

      const off = h.approvedTimeOff(txApp, emp.id, startDate, endDate)
      const ptoByDay = {}
      off.forEach((r) => {
        const leave = h.paidLeaveByDay(r, startDate, endDate)
        Object.keys(leave).forEach((day) => { ptoByDay[day] = (ptoByDay[day] || 0) + leave[day] })
      })

      // A paid holiday pays the usual hours of permanent staff who would have worked that weekday.
      const holidayByDay = {}
      const lastDay = h.dayOf(emp, "termination_date")
      const hireDate = h.dayOf(emp, "hire_date")
      const permanent = ["casual", "contractor"].indexOf(emp.getString("employment_type")) === -1
      const employed = (day) => (lastDay ? day <= lastDay : emp.getString("status") === "active") && (!hireDate || day >= hireDate)
      const due = holidays.filter((holiday) => {
        const day = h.dayOf(holiday, "date")
        const onLeave = off.some((r) => day >= h.dayOf(r, "start_date") && day <= h.dayOf(r, "end_date"))
        const rostered = byDay[day] > 0 || nearby.some((s) => h.shiftDate(s) === day)
        return permanent && employed(day) && !onLeave && !rostered && !salariedOn(day)
      })
      if (due.length) {
        const before = { employee: emp.id, start: h.addDays(startDate, -28) + " 00:00:00.000Z", end: endDate + " 00:00:00.000Z" }
        const usual = {}
        txApp.findRecordsByFilter("shifts", "employee = {:employee} && " + h.shiftDayFilter(), "", 0, 0, before).forEach((s) => {
          const mins = (h.toMs(s.getString("ends_at")) - h.toMs(s.getString("starts_at"))) / 60000 - (s.getFloat("break_minutes") || 0)
          usual[h.shiftDate(s)] = (usual[h.shiftDate(s)] || 0) + mins / 60
        })
        // Hours on a timesheet beat the roster: they also cover leave, holidays and unrostered work.
        const recorded = {}
        txApp.findRecordsByFilter("timesheet_entries", "employee = {:employee} && date >= {:start} && date < {:end}", "", 0, 0, before).forEach((entry) => {
          const day = h.dayOf(entry, "date")
          recorded[day] = (recorded[day] || 0) + entry.getFloat("regular_hours") + entry.getFloat("pto_hours") + entry.getFloat("holiday_hours")
        })
        Object.keys(recorded).forEach((day) => { usual[day] = recorded[day] })
        due.forEach((holiday) => {
          const day = h.dayOf(holiday, "date")
          const hours = h.usualHours(usual, day, hireDate)
          if (hours > 0) holidayByDay[day] = { hours: hours, name: holiday.getString("name") }
        })
      }

      const ptoHours = h.round2(Object.keys(ptoByDay).reduce((sum, day) => sum + ptoByDay[day], 0))
      const holidayHours = h.round2(Object.keys(holidayByDay).reduce((sum, day) => sum + holidayByDay[day].hours, 0))
      if (!Object.keys(byDay).length && !ptoHours && !holidayHours) return

      const computed = h.computeTimesheetHours(byDay, dailyLimit, weeklyLimit, parseInt(company.getString("week_start") || "1", 10))
      const daily = computed.daily

      let sheet
      try {
        sheet = txApp.findFirstRecordByFilter(
          "timesheets",
          "employee = {:employee} && period_start = {:start}",
          { employee: emp.id, start: startDate + " 00:00:00.000Z" }
        )
        if (sheet.getString("status") !== "open") return
      } catch (err) {
        sheet = new Record(txApp.findCollectionByNameOrId("timesheets"))
        sheet.set("employee", emp.id)
        sheet.set("period_start", startDate + " 00:00:00.000Z")
        sheet.set("period_end", endDate + " 00:00:00.000Z")
        sheet.set("status", "open")
      }

      sheet.set("regular_hours", computed.regular)
      sheet.set("overtime_hours", computed.overtime)
      sheet.set("pto_hours", ptoHours)
      sheet.set("holiday_hours", holidayHours)
      sheet.set("total_hours", h.round2(computed.regular + computed.overtime + ptoHours + holidayHours))
      txApp.save(sheet)

      const oldEntries = txApp.findRecordsByFilter("timesheet_entries", "timesheet = {:sheet}", "date", 1000, 0, { sheet: sheet.id })
      oldEntries.forEach((entry) => txApp.delete(entry))

      // One row per day, so payroll can use the rate that applied on that day.
      const days = Object.keys(Object.assign({}, daily, ptoByDay, holidayByDay)).sort()
      days.forEach((day) => {
        const notes = []
        if (daily[day]) notes.push(punches[day] ? "From punches" : "From scheduled shift")
        if (ptoByDay[day]) notes.push("Approved paid time off")
        if (holidayByDay[day]) notes.push("Paid holiday: " + holidayByDay[day].name)
        const entry = new Record(txApp.findCollectionByNameOrId("timesheet_entries"))
        entry.set("timesheet", sheet.id)
        entry.set("employee", emp.id)
        entry.set("date", day + " 00:00:00.000Z")
        entry.set("regular_hours", daily[day] ? daily[day].regular : 0)
        entry.set("overtime_hours", daily[day] ? daily[day].overtime : 0)
        // The field allows 24 h a day; anything above stays in the sheet total.
        entry.set("pto_hours", Math.min(24, h.round2(ptoByDay[day] || 0)))
        entry.set("holiday_hours", holidayByDay[day] ? holidayByDay[day].hours : 0)
        entry.set("note", notes.join(" · "))
        txApp.save(entry)
      })
      sheets++
    })
  })

  return e.json(200, { sheets: sheets, period_start: startDate, period_end: endDate })
}, $apis.requireAuth())

// ------------------------------------------------------------------ apply shift templates
routerAdd("POST", "/api/openroster/shift_templates/apply", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!h.isManager(e.auth)) return h.bad(e, "Manager access required.", 403)
  const body = e.requestInfo().body || {}
  const weekStart = body.week_start
  if (!weekStart) return h.bad(e, "week_start is required.")
  const company = h.companyOf(e.app, e.auth)
  if (!company) return h.bad(e, "Company not configured.", 404)
  const templates = e.app.findRecordsByFilter("shift_templates", "company = {:company} && active = true", "weekday,start_time", 0, 0, { company: company.id })
  const offsets = Array.isArray(body.offsets) ? body.offsets : []

  let created = 0
  const skipped = []
  e.app.runInTransaction((txApp) => {
    for (let day = 0; day < 7; day++) {
      const localDate = h.addDays(weekStart, day)
      const weekday = new Date(localDate + "T00:00:00Z").getUTCDay()
      const offset = Number(offsets[day] || 0)
      templates.forEach((template) => {
        if (parseInt(template.getString("weekday"), 10) !== weekday) return
        try {
          txApp.findFirstRecordByFilter(
            "shifts",
            "template = {:template} && local_date = {:date}",
            { template: template.id, date: localDate + " 00:00:00.000Z" }
          )
          return
        } catch (err) {}

        const start = template.getString("start_time")
        const end = template.getString("end_time")
        if (!start || !end) {
          skipped.push({ template: template.id, date: localDate, reason: "Missing start or end time" })
          return
        }
        const endDate = end <= start ? h.addDays(localDate, 1) : localDate
        const starts = h.kioskTimestamp(Date.parse(localDate + "T" + start + ":00Z") - offset * 60000)
        const ends = h.kioskTimestamp(Date.parse(endDate + "T" + end + ":00Z") - offset * 60000)

        const record = new Record(txApp.findCollectionByNameOrId("shifts"))
        record.set("company", company.id)
        record.set("template", template.id)
        record.set("location", template.getString("location"))
        record.set("department", template.getString("department"))
        record.set("position", template.getString("position"))
        record.set("employee", template.getString("employee"))
        record.set("starts_at", starts)
        record.set("ends_at", ends)
        record.set("local_date", localDate + " 00:00:00.000Z")
        record.set("local_start", start)
        record.set("local_end", end)
        record.set("break_minutes", template.getFloat("break_minutes"))
        record.set("status", "draft")
        record.set("source", "manual")
        record.set("notes", template.getString("notes"))

        if (record.getString("employee")) {
          const assignmentError = h.shiftAssignmentError(txApp, record, record.getString("employee"), "")
          if (assignmentError) {
            skipped.push({ template: template.id, date: localDate, reason: assignmentError })
            return
          }
          const clash = txApp.findRecordsByFilter(
            "shifts",
            "employee = {:employee} && starts_at < {:end} && ends_at > {:start}",
            "",
            1,
            0,
            { employee: record.getString("employee"), start: starts, end: ends }
          )
          if (clash.length) {
            skipped.push({ template: template.id, date: localDate, reason: "Overlapping shift" })
            return
          }
        }
        txApp.save(record)
        created++
      })
    }
  })

  return e.json(200, { created: created, skipped: skipped })
}, $apis.requireAuth())

// ------------------------------------------------------------------ copy a week
routerAdd("POST", "/api/openroster/schedule/copy", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!h.isManager(e.auth)) return h.bad(e, "Manager access required.", 403)
  const body = e.requestInfo().body || {}
  if (!body.from_week || !body.to_week) return h.bad(e, "from_week and to_week are required.")
  const company = h.companyOf(e.app, e.auth)
  if (!company) return h.bad(e, "Company not configured.", 404)

  const weekStartsOn = parseInt(company.getString("week_start") || "1", 10)
  const fromStart = h.weekStartDate(body.from_week, weekStartsOn)
  const toStart = h.weekStartDate(body.to_week, weekStartsOn)
  if (fromStart === toStart) return h.bad(e, "Source and target weeks are the same.")
  const dayDiff = Math.round((Date.parse(toStart + "T00:00:00Z") - Date.parse(fromStart + "T00:00:00Z")) / 86400000)
  const fromEnd = h.addDays(fromStart, 7)
  const toEnd = h.addDays(toStart, 7)

  const existing = e.app.findRecordsByFilter(
    "shifts",
    "company = {:company} && " + h.shiftDayFilter(),
    "",
    1,
    0,
    { company: company.id, start: toStart + " 00:00:00.000Z", end: toEnd + " 00:00:00.000Z" }
  )
  if (existing.length) return h.bad(e, "The target week already has shifts. Choose an empty week.", 409)

  const shifts = e.app.findRecordsByFilter(
    "shifts",
    "company = {:company} && " + h.shiftDayFilter(),
    "starts_at",
    0,
    0,
    { company: company.id, start: fromStart + " 00:00:00.000Z", end: fromEnd + " 00:00:00.000Z" }
  )
  const fromOffsets = Array.isArray(body.from_offsets) ? body.from_offsets : []
  const toOffsets = Array.isArray(body.to_offsets) ? body.to_offsets : []
  const fromMs = Date.parse(fromStart + "T00:00:00Z")
  const active = {}
  e.app.findRecordsByFilter("employees", "company = {:company} && status = 'active'", "", 0, 0, { company: company.id }).forEach((emp) => { active[emp.id] = true })
  let created = 0

  e.app.runInTransaction((txApp) => {
    shifts.forEach((shift) => {
      const index = Math.round((Date.parse(h.shiftDate(shift) + "T00:00:00Z") - fromMs) / 86400000)
      const offsetDelta = (Number(toOffsets[index] || 0) - Number(fromOffsets[index] || 0)) * 60000
      const copy = new Record(txApp.findCollectionByNameOrId("shifts"))
      copy.set("company", company.id)
      copy.set("location", shift.getString("location"))
      copy.set("department", shift.getString("department"))
      copy.set("position", shift.getString("position"))
      copy.set("employee", active[shift.getString("employee")] ? shift.getString("employee") : "")
      copy.set("starts_at", new Date(h.toMs(shift.getString("starts_at")) + dayDiff * 86400000 + offsetDelta).toISOString())
      copy.set("ends_at", new Date(h.toMs(shift.getString("ends_at")) + dayDiff * 86400000 + offsetDelta).toISOString())
      copy.set("local_date", h.addDays(h.isoDate(shift.getString("local_date") || shift.getString("starts_at")), dayDiff) + " 00:00:00.000Z")
      copy.set("local_start", shift.getString("local_start"))
      copy.set("local_end", shift.getString("local_end"))
      copy.set("break_minutes", shift.getFloat("break_minutes"))
      copy.set("status", "draft")
      copy.set("source", "manual")
      copy.set("notes", shift.getString("notes"))
      copy.set("created_by", e.auth.id)
      txApp.save(copy)
      created++
    })
  })

  return e.json(200, { created: created, from_week: fromStart, to_week: toStart })
}, $apis.requireAuth())

// ------------------------------------------------------------------ shift swaps
routerAdd("GET", "/api/openroster/swaps", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!e.auth) return h.bad(e, "Sign in first.", 401)
  const employee = h.employeeForUser(e.app, e.auth.id)
  let filter = ""
  let params = {}
  if (!h.isManager(e.auth)) {
    if (!employee) return e.json(200, { items: [] })
    filter = "status = 'open' || offered_by = {:employee} || accepted_by = {:employee}"
    params = { employee: employee.id }
  }
  const rows = e.app.findRecordsByFilter("shift_swaps", filter, "-created", 200, 0, params)
  const items = rows.map((row) => h.swapView(e.app, row)).filter(Boolean)
  return e.json(200, { items: items })
}, $apis.requireAuth())

routerAdd("POST", "/api/openroster/swaps", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!e.auth) return h.bad(e, "Sign in first.", 401)
  const employee = h.employeeForUser(e.app, e.auth.id)
  if (!employee) return h.bad(e, "No employee profile is linked to this account.", 404)
  const body = e.requestInfo().body || {}
  if (!body.shift) return h.bad(e, "Shift is required.")
  const shift = e.app.findRecordById("shifts", body.shift)
  if (shift.getString("employee") !== employee.id) return h.bad(e, "You can only offer your own shift.", 403)
  if (shift.getString("status") !== "published") return h.bad(e, "Only published shifts can be offered.", 409)

  const existing = e.app.findRecordsByFilter(
    "shift_swaps",
    "shift = {:shift} && (status = 'open' || status = 'accepted')",
    "",
    1,
    0,
    { shift: shift.id }
  )
  if (existing.length) return h.bad(e, "This shift already has an open swap.", 409)

  let swap = null
  e.app.runInTransaction((txApp) => {
    const record = new Record(txApp.findCollectionByNameOrId("shift_swaps"))
    record.set("shift", shift.id)
    record.set("offered_by", employee.id)
    record.set("status", "open")
    record.set("note", String(body.note || ""))
    record.set("created_by", e.auth.id)
    txApp.save(record)
    swap = record
  })
  h.notifyManagers(e.app, "claim", "Shift offered for swap", "A team member offered a shift for swap.", "/swaps")
  h.audit(e.app, e.auth, "shift_swaps", swap.id, "schedule", "Offered shift for swap")
  return e.json(200, { swap: h.swapView(e.app, swap) })
}, $apis.requireAuth())

routerAdd("POST", "/api/openroster/swaps/accept", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!e.auth) return h.bad(e, "Sign in first.", 401)
  const employee = h.employeeForUser(e.app, e.auth.id)
  if (!employee) return h.bad(e, "No employee profile is linked to this account.", 404)
  const body = e.requestInfo().body || {}
  let swap = e.app.findRecordById("shift_swaps", body.swap)
  if (swap.getString("status") !== "open") return h.bad(e, "This swap is no longer open.", 409)
  if (swap.getString("offered_by") === employee.id) return h.bad(e, "You cannot accept your own swap.")

  const shift = e.app.findRecordById("shifts", swap.getString("shift"))
  if (shift.getString("employee") !== swap.getString("offered_by")) return h.bad(e, "This shift changed; offer a new swap.", 409)
  const error = h.shiftAssignmentError(e.app, shift, employee.id, shift.id)
  if (error) return h.bad(e, error)

  e.app.runInTransaction((txApp) => {
    const record = txApp.findRecordById("shift_swaps", swap.id)
    if (record.getString("status") !== "open" || record.getString("accepted_by")) {
      throw new BadRequestError("This swap was just accepted by someone else.")
    }
    const freshShift = txApp.findRecordById("shifts", record.getString("shift"))
    if (freshShift.getString("employee") !== record.getString("offered_by")) {
      throw new BadRequestError("This shift changed; offer a new swap.")
    }
    record.set("accepted_by", employee.id)
    record.set("status", "accepted")
    txApp.save(record)
    swap = record
  })
  h.notifyEmployee(e.app, swap.getString("offered_by"), "claim", "Swap accepted", "Someone accepted your shift swap. A manager still needs to approve it.", "/swaps")
  h.notifyManagers(e.app, "claim", "Swap awaiting approval", "A shift swap was accepted and needs manager approval.", "/swaps")
  h.audit(e.app, e.auth, "shift_swaps", swap.id, "schedule", "Accepted shift swap")
  return e.json(200, { swap: h.swapView(e.app, swap) })
}, $apis.requireAuth())

routerAdd("POST", "/api/openroster/swaps/status", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!e.auth) return h.bad(e, "Sign in first.", 401)
  const body = e.requestInfo().body || {}
  const status = String(body.status || "")
  if (!["approved", "denied", "cancelled"].includes(status)) return h.bad(e, "Invalid swap status.")
  let swap = e.app.findRecordById("shift_swaps", body.swap)
  const from = swap.getString("status")
  if (from === "approved" || from === "denied" || from === "cancelled") return h.bad(e, "This swap is already closed.", 409)

  if (status === "cancelled") {
    const own = h.employeeForUser(e.app, e.auth.id)
    if (!h.isManager(e.auth) && (!own || own.id !== swap.getString("offered_by"))) {
      return h.bad(e, "You can only cancel your own swap.", 403)
    }
  } else if (!h.isManager(e.auth)) {
    return h.bad(e, "Manager access required.", 403)
  }

  if (status === "approved") {
    if (from !== "accepted") return h.bad(e, "Only an accepted swap can be approved.", 409)
    const accepted = swap.getString("accepted_by")
    if (!accepted) return h.bad(e, "No one has accepted this swap.", 409)
    const shift = e.app.findRecordById("shifts", swap.getString("shift"))
    const error = h.shiftAssignmentError(e.app, shift, accepted, shift.id)
    if (error) return h.bad(e, error)
    e.app.runInTransaction((txApp) => {
      const record = txApp.findRecordById("shift_swaps", swap.id)
      const target = txApp.findRecordById("shifts", shift.id)
      target.set("employee", accepted)
      target.set("source", "swap")
      txApp.save(target)
      record.set("status", "approved")
      txApp.save(record)
      swap = record
    })
    h.notifyEmployee(e.app, swap.getString("offered_by"), "claim", "Swap approved", "Your shift swap was approved.", "/schedule")
    h.notifyEmployee(e.app, accepted, "claim", "Swap approved", "The shift you accepted is now on your schedule.", "/schedule")
  } else {
    e.app.runInTransaction((txApp) => {
      const record = txApp.findRecordById("shift_swaps", swap.id)
      record.set("status", status)
      txApp.save(record)
      swap = record
    })
    h.notifyEmployee(e.app, swap.getString("offered_by"), "claim", "Swap " + status, "Your shift swap was " + status + ".", "/swaps")
    if (swap.getString("accepted_by")) {
      h.notifyEmployee(e.app, swap.getString("accepted_by"), "claim", "Swap " + status, "The shift swap was " + status + ".", "/swaps")
    }
  }

  h.audit(e.app, e.auth, "shift_swaps", swap.id, "schedule", "Swap " + status)
  return e.json(200, { swap: h.swapView(e.app, swap) })
}, $apis.requireAuth())

// ------------------------------------------------------------------ claim an open shift
routerAdd("POST", "/api/openroster/shifts/claim", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!e.auth) return h.bad(e, "Sign in first.", 401)
  const body = e.requestInfo().body || {}
  if (!body.shift) return h.bad(e, "Shift is required.")
  const employee = h.employeeForUser(e.app, e.auth.id)
  if (!employee) return h.bad(e, "No employee profile is linked to this account.", 404)

  const shift = e.app.findRecordById("shifts", body.shift)
  if (shift.getString("employee")) return h.bad(e, "That shift is already assigned.", 409)
  if (shift.getString("status") !== "published") return h.bad(e, "That shift is not published.", 409)

  const assignmentError = h.shiftAssignmentError(e.app, shift, employee.id, shift.id)
  if (assignmentError) return h.bad(e, assignmentError)

  e.app.runInTransaction((txApp) => {
    const record = txApp.findRecordById("shifts", shift.id)
    if (record.getString("employee")) throw new BadRequestError("That shift was just claimed by someone else.")
    if (record.getString("status") !== "published") throw new BadRequestError("That shift is no longer published.")
    record.set("employee", employee.id)
    record.set("source", "swap")
    txApp.save(record)
    shift.set("employee", employee.id)
    shift.set("source", "swap")
  })
  h.audit(e.app, e.auth, "shifts", shift.id, "schedule", "Claimed open shift")
  h.notifyEmployee(e.app, employee.id, "claim", "Shift claimed", "Your claimed shift is now on your schedule.", "/schedule")
  h.notifyManagers(e.app, "claim", "Open shift claimed", "A team member claimed an open shift.", "/schedule")
  return e.json(200, { shift: shift })
}, $apis.requireAuth())

// ------------------------------------------------------------------ timesheet approval
routerAdd("POST", "/api/openroster/timesheets/approve", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!h.isManager(e.auth)) return h.bad(e, "Manager access required.", 403)
  const body = e.requestInfo().body || {}
  const ids = Array.isArray(body.ids) ? body.ids : []
  if (!ids.length) return h.bad(e, "No timesheets selected.")

  let approved = 0
  const approvedIds = []
  e.app.runInTransaction((txApp) => {
    ids.forEach((id) => {
      const sheet = txApp.findRecordById("timesheets", id)
      const status = sheet.getString("status")
      if (status === "approved") return
      if (status === "paid") return
      if (status !== "open" && status !== "submitted") {
        throw new BadRequestError("Only open timesheets can be approved.")
      }
      const late = h.lateApprovalError(txApp, sheet)
      if (late) throw new BadRequestError(late)
      sheet.set("status", "approved")
      sheet.set("approved_by", e.auth.id)
      sheet.set("approved_at", new Date().toISOString())
      txApp.save(sheet)
      approvedIds.push(id)
      approved++
    })
  })

  approvedIds.forEach((id) => {
    h.audit(e.app, e.auth, "timesheets", id, "update", "Timesheet approved")
  })

  return e.json(200, { approved: approved })
}, $apis.requireAuth())

// ------------------------------------------------------------------ pay periods
routerAdd("POST", "/api/openroster/pay_periods/generate", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!h.isManager(e.auth)) return h.bad(e, "Manager access required.", 403)
  const body = e.requestInfo().body || {}
  const from = String(body.from || "")
  const to = String(body.to || (from ? h.addDays(from, 365) : ""))
  if (!from || !to) return h.bad(e, "from and to are required (YYYY-MM-DD).")
  if (to < from) return h.bad(e, "to must be after from.")
  const company = h.companyOf(e.app, e.auth)
  if (!company) return h.bad(e, "Company not configured.", 404)

  const periods = h.generatePayPeriods(
    company.getString("pay_frequency") || "biweekly",
    from,
    to,
    parseInt(company.getString("week_start") || "1", 10),
    5
  )

  let created = 0
  e.app.runInTransaction((txApp) => {
    periods.forEach((period) => {
      try {
        txApp.findFirstRecordByFilter(
          "pay_periods",
          "company = {:company} && period_start = {:start}",
          { company: company.id, start: period.start + " 00:00:00.000Z" }
        )
        return
      } catch (err) {}
      const record = new Record(txApp.findCollectionByNameOrId("pay_periods"))
      record.set("company", company.id)
      record.set("period_start", period.start + " 00:00:00.000Z")
      record.set("period_end", period.end + " 00:00:00.000Z")
      record.set("pay_date", period.pay_date + " 00:00:00.000Z")
      record.set("status", "open")
      record.set("created_by", e.auth.id)
      txApp.save(record)
      created++
    })
  })

  return e.json(200, { created: created, generated: periods.length })
}, $apis.requireAuth())

// ------------------------------------------------------------------ payroll
routerAdd("POST", "/api/openroster/payroll/preview", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!h.isManager(e.auth)) return h.bad(e, "Manager access required.", 403)
  const result = h.payrollPayload(e.app, e.auth, e.requestInfo().body || {}, false)
  if (result.error) return h.bad(e, result.error)
  return e.json(200, result)
}, $apis.requireAuth())

routerAdd("POST", "/api/openroster/payroll/run", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!h.isManager(e.auth)) return h.bad(e, "Manager access required.", 403)
  const result = h.payrollPayload(e.app, e.auth, e.requestInfo().body || {}, true)
  if (result.error) return h.bad(e, result.error)
  return e.json(200, result)
}, $apis.requireAuth())

// ------------------------------------------------------------------ pay run lifecycle
routerAdd("POST", "/api/openroster/payroll/status", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!h.isManager(e.auth)) return h.bad(e, "Manager access required.", 403)
  const body = e.requestInfo().body || {}
  const status = String(body.status || "")
  if (!body.run) return h.bad(e, "Pay run is required.")
  if (status !== "approved" && status !== "paid" && status !== "voided") {
    return h.bad(e, "Status must be approved, paid or voided.")
  }

  let paidSheets = 0
  let beforeState = null
  let afterState = null
  e.app.runInTransaction((txApp) => {
    const run = txApp.findRecordById("pay_runs", body.run)
    const from = run.getString("status")
    const keys = ["status", "period_start", "period_end", "total_gross", "total_tax", "total_deductions", "total_net", "void_reason"]
    beforeState = h.snapshot(run, keys)

    if (status === "approved") {
      if (from !== "draft") throw new BadRequestError("Only draft pay runs can be approved.")
      if (h.draftIsStale(txApp, e.auth, run)) throw new BadRequestError("Hours or pay changed since this draft was created. Create the draft again, then approve it.")
      run.set("status", "approved")
      txApp.save(run)
      return
    }

    if (status === "paid") {
      if (from !== "approved") throw new BadRequestError("Only approved pay runs can be marked paid.")
      run.set("status", "paid")
      txApp.save(run)
      const sheets = txApp.findRecordsByFilter(
        "timesheets",
        "employee.company = {:company} && period_start >= {:start} && period_end <= {:end} && status = 'approved'",
        "",
        0,
        0,
        {
          company: run.getString("company"),
          start: run.getString("period_start"),
          end: run.getString("period_end"),
        }
      )
      sheets.forEach((sheet) => {
        sheet.set("status", "paid")
        txApp.save(sheet)
        paidSheets++
      })
      try {
        const period = txApp.findFirstRecordByFilter(
          "pay_periods",
          "company = {:company} && period_start = {:start}",
          { company: run.getString("company"), start: run.getString("period_start") }
        )
        period.set("status", "closed")
        period.set("locked_at", new Date().toISOString())
        txApp.save(period)
      } catch (err) {}
      return
    }

    if (from === "voided") throw new BadRequestError("This pay run is already voided.")
    run.set("status", "voided")
    run.set("voided_at", new Date().toISOString())
    run.set("void_reason", String(body.reason || "Voided by manager"))
    txApp.save(run)

    // Full reversal for paid runs: stubs and pay history stay, but the era reopens.
    if (from === "paid") {
      const paidSheets = txApp.findRecordsByFilter(
        "timesheets",
        "employee.company = {:company} && period_start >= {:start} && period_end <= {:end} && status = 'paid'",
        "",
        0,
        0,
        {
          company: run.getString("company"),
          start: run.getString("period_start"),
          end: run.getString("period_end"),
        }
      )
      paidSheets.forEach((sheet) => {
        sheet.set("status", "approved")
        txApp.save(sheet)
      })
    }

    // Reverse the PTO accrual this run booked so a replacement run re-books it.
    const accruals = txApp.findRecordsByFilter(
      "pto_entries",
      "company = {:company} && type = 'accrual' && period_start = {:start}",
      "",
      0,
      0,
      { company: run.getString("company"), start: run.getString("period_start").slice(0, 10) + " 00:00:00.000Z" }
    )
    accruals.forEach((entry) => {
      txApp.delete(entry)
      const employeeId = entry.getString("employee")
      if (employeeId) h.syncPtoBalance(txApp, employeeId)
    })

    try {
      const period = txApp.findFirstRecordByFilter(
        "pay_periods",
        "company = {:company} && period_start = {:start}",
        { company: run.getString("company"), start: run.getString("period_start") }
      )
      period.set("status", "open")
      period.set("locked_at", "")
      txApp.save(period)
    } catch (err) {}
  })

  const saved = e.app.findRecordById("pay_runs", body.run)
  afterState = h.snapshot(saved, ["status", "period_start", "period_end", "total_gross", "total_tax", "total_deductions", "total_net", "void_reason"])
  h.audit(e.app, e.auth, "pay_runs", body.run, "payroll", "Pay run marked " + status + (paidSheets ? " (" + paidSheets + " timesheets paid)" : ""), beforeState, afterState)

  if (status === "paid") {
    const stubs = e.app.findRecordsByFilter("pay_stubs", "pay_run = {:run}", "", 0, 0, { run: body.run })
    stubs.forEach((stub) => {
      h.notifyEmployee(
        e.app,
        stub.getString("employee"),
        "payroll",
        "Pay statement available",
        "Your pay statement is ready for the period ending " + saved.getString("period_end").slice(0, 10) + ".",
        "/payroll/stub/" + stub.id
      )
    })
  }

  return e.json(200, { ok: true, timesheets_paid: paidSheets })
}, $apis.requireAuth())

// ------------------------------------------------------------------ bootstrap
routerAdd("GET", "/api/openroster/bootstrap", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!e.auth) return h.bad(e, "Sign in first.", 401)
  const employee = h.employeeForUser(e.app, e.auth.id)
  let company = null
  if (employee) company = e.app.findRecordById("companies", employee.getString("company"))
  else {
    const companies = e.app.findRecordsByFilter("companies", "1 = 1", "-created", 1, 0)
    company = companies.length ? companies[0] : null
  }
  const locations = company
    ? e.app.findRecordsByFilter("locations", "company = {:company}", "name", 0, 0, { company: company.id })
    : []
  return e.json(200, {
    user: {
      id: e.auth.id,
      email: e.auth.getString("email"),
      name: e.auth.getString("name"),
      role: e.auth.getString("role"),
      avatar: e.auth.getString("avatar"),
      must_change_password: e.auth.getBool("must_change_password"),
    },
    employee: employee,
    company: company,
    locations: locations,
    is_manager: h.isManager(e.auth),
  })
}, $apis.requireAuth())

// ------------------------------------------------------------------ punch correction
routerAdd("POST", "/api/openroster/punches/correct", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!h.isManager(e.auth)) return h.bad(e, "Manager access required.", 403)
  const body = e.requestInfo().body || {}
  const reason = String(body.reason || "").trim()
  if (!body.punch) return h.bad(e, "Punch is required.")
  if (!reason) return h.bad(e, "A correction reason is required.")

  let beforeState = null
  let afterState = null
  e.app.runInTransaction((txApp) => {
    const punch = txApp.findRecordById("punches", body.punch)
    beforeState = h.snapshot(punch, ["type", "punched_at", "note"])
    if (["in", "out", "break_start", "break_end"].includes(body.type)) punch.set("type", body.type)
    if (body.punched_at) punch.set("punched_at", body.punched_at)
    punch.set("note", reason)
    txApp.save(punch)
    afterState = h.snapshot(punch, ["type", "punched_at", "note"])
  })

  const saved = e.app.findRecordById("punches", body.punch)
  h.audit(e.app, e.auth, "punches", body.punch, "clock", "Corrected punch: " + reason, beforeState, afterState)
  return e.json(200, { punch: saved })
}, $apis.requireAuth())

// ------------------------------------------------------------------ client error reporting
routerAdd("POST", "/api/openroster/client-error", (e) => {
  const body = e.requestInfo().body || {}
  const message = String(body.message || "").slice(0, 1000)
  if (!message) return e.json(400, { message: "message is required" })
  const payload = {
    message: message,
    path: String(body.path || "").slice(0, 300),
    stack: String(body.stack || "").slice(0, 4000),
    userAgent: String(body.userAgent || "").slice(0, 300),
  }
  console.error("CLIENT_ERROR " + JSON.stringify(payload))
  return e.json(200, { ok: true })
})

// ------------------------------------------------------------------ notifications
routerAdd("POST", "/api/openroster/notifications/read-all", (e) => {
  if (!e.auth) return e.json(401, { message: "Sign in first." })
  const rows = e.app.findRecordsByFilter(
    "notifications",
    "user = {:user} && read = false",
    "",
    1000,
    0,
    { user: e.auth.id }
  )
  let updated = 0
  e.app.runInTransaction((txApp) => {
    rows.forEach((row) => {
      const record = txApp.findRecordById("notifications", row.id)
      record.set("read", true)
      txApp.save(record)
      updated++
    })
  })
  return e.json(200, { updated: updated })
}, $apis.requireAuth())

// ------------------------------------------------------------------ expiry reminders
routerAdd("POST", "/api/openroster/reminders/run", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!h.isManager(e.auth)) return h.bad(e, "Manager access required.", 403)
  return e.json(200, h.runExpiryReminders(e.app))
}, $apis.requireAuth())

// ------------------------------------------------------------------ first-run setup
routerAdd("GET", "/api/openroster/status", (e) => {
  let setupRequired = true
  let demoAvailable = false
  try {
    const companies = e.app.findRecordsByFilter("companies", "1 = 1", "", 1, 0)
    const users = e.app.findRecordsByFilter("users", "1 = 1", "", 1, 0)
    setupRequired = companies.length === 0 && users.length === 0
  } catch (err) {
    setupRequired = true
  }
  try {
    e.app.findAuthRecordByEmail("users", "maya@harborhearth.co")
    demoAvailable = true
  } catch (err) {}
  return e.json(200, { setup_required: setupRequired, demo_available: demoAvailable })
})

routerAdd("POST", "/api/openroster/setup", (e) => {
  const h = require(`${__hooks}/lib.js`)
  const body = e.requestInfo().body || {}
  const companies = e.app.findRecordsByFilter("companies", "1 = 1", "", 1, 0)
  const users = e.app.findRecordsByFilter("users", "1 = 1", "", 1, 0)
  if (companies.length || users.length) {
    return e.json(409, { message: "This workspace is already initialized." })
  }

  const companyName = String(body.company_name || "").trim()
  const adminName = String(body.admin_name || "").trim()
  const adminEmail = String(body.admin_email || "").trim().toLowerCase()
  const adminPassword = String(body.admin_password || "")
  const locationName = String(body.location_name || "").trim()
  const locationAddress = String(body.location_address || "").trim()
  const timezone = String(body.timezone || "America/Los_Angeles")
  const currency = String(body.currency || "USD").toUpperCase().slice(0, 3)
  const locale = String(body.locale || "en-US")
  const weekStart = String(body.week_start || "1") === "0" ? "0" : "1"

  if (!companyName) return e.json(400, { message: "Company name is required." })
  if (!adminName) return e.json(400, { message: "Administrator name is required." })
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(adminEmail)) return e.json(400, { message: "A valid administrator email is required." })
  if (adminPassword.length < 10) return e.json(400, { message: "Use a password with at least 10 characters." })
  if (!locationName) return e.json(400, { message: "A first location is required." })

  let ids = {}
  e.app.runInTransaction((txApp) => {
    const againCompanies = txApp.findRecordsByFilter("companies", "1 = 1", "", 1, 0)
    const againUsers = txApp.findRecordsByFilter("users", "1 = 1", "", 1, 0)
    if (againCompanies.length || againUsers.length) {
      throw new BadRequestError("This workspace was initialized by another request. Reload and sign in.")
    }
    const company = new Record(txApp.findCollectionByNameOrId("companies"))
    company.set("name", companyName)
    company.set("legal_name", companyName)
    company.set("timezone", timezone)
    company.set("currency", currency)
    company.set("locale", locale)
    company.set("week_start", weekStart)
    company.set("pay_frequency", "biweekly")
    company.set("overtime_weekly_hours", 40)
    company.set("overtime_daily_hours", 8)
    company.set("overtime_multiplier", 1.5)
    company.set("setup_complete", true)
    company.set("expiry_reminder_days", 30)
    txApp.save(company)

    const location = new Record(txApp.findCollectionByNameOrId("locations"))
    location.set("company", company.id)
    location.set("name", locationName)
    location.set("address", locationAddress)
    location.set("timezone", timezone)
    location.set("active", true)
    txApp.save(location)

    const department = new Record(txApp.findCollectionByNameOrId("departments"))
    department.set("company", company.id)
    department.set("name", "General")
    department.set("color", "#3F6B57")
    txApp.save(department)

    const position = new Record(txApp.findCollectionByNameOrId("positions"))
    position.set("company", company.id)
    position.set("department", department.id)
    position.set("name", "Team member")
    position.set("default_rate", 0)
    position.set("active", true)
    txApp.save(position)

    const user = new Record(txApp.findCollectionByNameOrId("users"))
    user.set("email", adminEmail)
    user.set("password", adminPassword)
    user.set("passwordConfirm", adminPassword)
    user.set("name", adminName)
    user.set("role", "admin")
    user.set("verified", true)
    txApp.save(user)

    const parts = adminName.split(/\s+/)
    const employee = new Record(txApp.findCollectionByNameOrId("employees"))
    employee.set("user", user.id)
    employee.set("company", company.id)
    employee.set("location", location.id)
    employee.set("department", department.id)
    employee.set("position", position.id)
    employee.set("first_name", parts[0] || "Admin")
    employee.set("last_name", parts.slice(1).join(" ") || "User")
    employee.set("email", adminEmail)
    employee.set("hire_date", new Date().toISOString())
    employee.set("employment_type", "full_time")
    employee.set("pay_type", "salary")
    employee.set("pay_rate", 0)
    employee.set("overtime_exempt", true)
    employee.set("max_weekly_hours", 40)
    employee.set("pto_balance_hours", 0)
    employee.set("status", "active")
    txApp.save(employee)

    const year = new Date().getUTCFullYear()
    const periods = h.generatePayPeriods("biweekly", year + "-01-01", (year + 1) + "-12-31", parseInt(weekStart, 10), 5)
    periods.forEach((period) => {
      const payPeriod = new Record(txApp.findCollectionByNameOrId("pay_periods"))
      payPeriod.set("company", company.id)
      payPeriod.set("period_start", period.start + " 00:00:00.000Z")
      payPeriod.set("period_end", period.end + " 00:00:00.000Z")
      payPeriod.set("pay_date", period.pay_date + " 00:00:00.000Z")
      payPeriod.set("status", "open")
      payPeriod.set("created_by", user.id)
      txApp.save(payPeriod)
    })

    ids = { company: company.id, location: location.id, user: user.id, employee: employee.id }
  })

  return e.json(201, {
    ok: true,
    company_id: ids.company,
    location_id: ids.location,
    user_id: ids.user,
    employee_id: ids.employee,
  })
})

// ------------------------------------------------------------------ demand forecasting
// POST /api/openroster/demand/recommend
// body: { week_start, covers: { "YYYY-MM-DD": number } | 7-array, productivity? }
// productivity = covers one person can serve in a standard 8h shift.
// Returns headcount/hour recommendations with an explanation. Never creates shifts.
routerAdd("POST", "/api/openroster/demand/recommend", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!h.isManager(e.auth)) return h.bad(e, "Manager access required.", 403)
  const body = e.requestInfo().body || {}
  const weekStart = body.week_start
  if (!weekStart || !/^\d{4}-\d{2}-\d{2}$/.test(weekStart)) return h.bad(e, "week_start must be YYYY-MM-DD.")
  const company = h.companyOf(e.app, e.auth)
  if (!company) return h.bad(e, "Company not configured.", 404)

  let covers = body.covers
  if (Array.isArray(covers)) {
    if (covers.length !== 7) return h.bad(e, "covers needs 7 numbers, one per day.")
    const byDate = {}
    covers.forEach((value, index) => { byDate[h.addDays(weekStart, index)] = value })
    covers = byDate
  }
  if (!covers || typeof covers !== "object") return h.bad(e, "covers is required: 7 numbers by day.")

  const productivity = Math.max(1, Number(body.productivity) || 16)
  const shiftHours = 8
  const maxHours = company.getFloat("overtime_weekly_hours") || 40
  const budget = company.getFloat("weekly_labor_budget") || 0
  const employees = e.app.findRecordsByFilter(
    "employees",
    "company = {:company} && status = 'active' && pay_type != 'salary'",
    "first_name",
    0,
    0,
    { company: company.id }
  )
  const averageRate = employees.length
    ? employees.reduce((sum, emp) => sum + (emp.getFloat("pay_rate") || 0), 0) / employees.length
    : 0

  const days = []
  let weekHours = 0
  let weekCost = 0
  let weekHeadcount = 0
  for (let day = 0; day < 7; day++) {
    const date = h.addDays(weekStart, day)
    const value = Number(covers[date])
    if (!value || value <= 0) { days.push({ date: date, covers: 0, headcount: 0, hours: 0, cost: 0, explanation: "" }); continue }
    const people = Math.ceil(value / productivity)
    const hours = people * shiftHours
    const cost = Math.round(hours * averageRate * 100) / 100
    weekHeadcount += people
    weekHours = Math.round((weekHours + hours) * 100) / 100
    weekCost = Math.round((weekCost + cost) * 100) / 100
    days.push({
      date: date,
      covers: Math.round(value * 10) / 10,
      headcount: people,
      hours: hours,
      cost: cost,
      explanation: Math.round(value * 10) / 10 + " covers / " + productivity + " covers per person → " + people +
        (people === 1 ? " person" : " people") + " × " + shiftHours + "h. Budget " + budget,
    })
  }

  return e.json(200, {
    week_start: weekStart,
    productivity: productivity,
    days: days,
    week_headcount: weekHeadcount,
    week_hours: weekHours,
    week_cost: weekCost,
    budget: budget,
    over_budget: budget > 0 && weekCost > budget,
    average_rate: Math.round(averageRate * 100) / 100,
  })
}, $apis.requireAuth())

// POST /api/openroster/demand/apply
// body: { week_start, location?, covers, productivity?, note? }
// Creates DRAFT shifts (8h, 09:00 local) sized from the covers values. Never publishes.
// Days that already carry forecast shifts for this week are skipped unless replace=true.
routerAdd("POST", "/api/openroster/demand/apply", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!h.isManager(e.auth)) return h.bad(e, "Manager access required.", 403)
  const body = e.requestInfo().body || {}
  const weekStart = body.week_start
  if (!weekStart || !/^\d{4}-\d{2}-\d{2}$/.test(weekStart)) return h.bad(e, "week_start must be YYYY-MM-DD.")
  const company = h.companyOf(e.app, e.auth)
  if (!company) return h.bad(e, "Company not configured.", 404)

  let covers = body.covers
  if (Array.isArray(covers)) {
    if (covers.length !== 7) return h.bad(e, "covers needs 7 numbers, one per day.")
    const byDate = {}
    covers.forEach((value, index) => { byDate[h.addDays(weekStart, index)] = value })
    covers = byDate
  }
  if (!covers || typeof covers !== "object") return h.bad(e, "covers is required: 7 numbers by day.")

  const productivity = Math.max(1, Number(body.productivity) || 16)
  const note = "forecast:" + weekStart
  const offsets = Array.isArray(body.offsets) ? body.offsets : [-420, -420, -420, -420, -420, -420, -420]
  const offsetFor = (dayIndex) => Number(offsets[dayIndex] || 0)
  if (body.location) {
    try { e.app.findRecordById("locations", body.location) } catch (err) {
      return h.bad(e, "Unknown location.", 422)
    }
  }

  const weekEnd = h.addDays(weekStart, 7)
  let existing = []
  try {
    existing = e.app.findRecordsByFilter(
      "shifts",
      "company = {:company} && local_date >= {:start} && local_date < {:end} && notes = {:note}",
      "",
      1,
      0,
      { company: company.id, start: weekStart + " 00:00:00.000Z", end: weekEnd + " 00:00:00.000Z", note: note }
    )
  } catch (err) {}
  if (existing.length && !body.replace) {
    return e.json(200, { created: 0, replaced: false, skipped_reason: "already_forecasted" })
  }
  if (existing.length && body.replace) {
    e.app.runInTransaction((txApp) => {
      existing.forEach((row) => { txApp.delete(row) })
      const everything = txApp.findRecordsByFilter(
        "shifts",
        "company = {:company} && local_date >= {:start} && local_date < {:end} && notes = {:note}",
        "",
        0,
        0,
        { company: company.id, start: weekStart + " 00:00:00.000Z", end: weekEnd + " 00:00:00.000Z", note: note }
      )
      everything.forEach((row) => { txApp.delete(row) })
    })
  }

  let created = 0
  const createdIds = []
  e.app.runInTransaction((txApp) => {
    for (let day = 0; day < 7; day++) {
      const date = h.addDays(weekStart, day)
      const value = Number(covers[date])
      if (!value || value <= 0) continue
      const people = Math.ceil(value / productivity)
      // one 8h shift per needed person; break minutes ride on the shift, never the math
      for (let personIndex = 0; personIndex < people; personIndex++) {
        const offset = offsetFor(day)
        const shift = new Record(txApp.findCollectionByNameOrId("shifts"))
        shift.set("company", company.id)
        if (body.location) shift.set("location", body.location)
        shift.set("starts_at", new Date(Date.parse(date + "T09:00:00Z") - offset * 60000).toISOString())
        shift.set("ends_at", new Date(Date.parse(date + "T17:00:00Z") - offset * 60000).toISOString())
        shift.set("local_date", date + " 00:00:00.000Z")
        shift.set("local_start", "09:00")
        shift.set("local_end", "17:00")
        shift.set("break_minutes", 30)
        shift.set("status", "draft")
        shift.set("source", "manual")
        shift.set("notes", note)
        shift.set("created_by", e.auth.id)
        txApp.save(shift)
        createdIds.push(shift.id)
        created++
      }
    }
  })

  h.audit(e.app, e.auth, "shifts", "", "schedule", "Forecast applied for week " + weekStart + " (" + created + " draft shifts)")
  return e.json(200, { created: created, replaced: !!body.replace, note: note })
}, $apis.requireAuth())

// ------------------------------------------------------------------ kiosk devices
routerAdd("GET", "/api/openroster/kiosk/devices", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!h.isManager(e.auth)) return h.bad(e, "Manager access required.", 403)
  const company = h.companyOf(e.app, e.auth)
  if (!company) return h.bad(e, "Company not configured.", 404)
  const rows = e.app.findRecordsByFilter("kiosk_devices", "company = {:company}", "name", 0, 0, { company: company.id })
  return e.json(200, {
    items: rows.map((row) => {
      let location = null
      try { location = e.app.findRecordById("locations", row.getString("location")) } catch (err) {}
      return h.kioskDeviceView(row, location)
    }),
  })
}, $apis.requireAuth())

routerAdd("POST", "/api/openroster/kiosk/devices", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!h.isManager(e.auth)) return h.bad(e, "Manager access required.", 403)
  const company = h.companyOf(e.app, e.auth)
  if (!company) return h.bad(e, "Company not configured.", 404)
  const body = e.requestInfo().body || {}
  const name = String(body.name || "Kiosk tablet").trim().slice(0, 120)
  if (!body.location) return h.bad(e, "Choose a location for this kiosk.")
  let location
  try { location = e.app.findRecordById("locations", body.location) } catch (err) { return h.bad(e, "Unknown location.", 422) }
  if (location.getString("company") !== company.id) return h.bad(e, "That location belongs to another company.", 403)

  const code = $security.randomStringWithAlphabet(6, "0123456789")
  const expires = new Date(Date.now() + 10 * 60000).toISOString()
  try {
    const record = new Record(e.app.findCollectionByNameOrId("kiosk_devices"))
    record.set("company", company.id)
    record.set("location", location.id)
    record.set("name", name)
    record.set("pair_code_hash", $security.sha256(code))
    record.set("pair_expires_at", expires)
    record.set("active", true)
    record.set("paired_by", e.auth.id)
    e.app.save(record)
    h.audit(e.app, e.auth, "kiosk_devices", record.id, "create", "Created kiosk pairing code for " + name)
    return e.json(201, { device: h.kioskDeviceView(record, location), code: code, expires_at: expires })
  } catch (err) {
    console.log("kiosk device create failed: " + err)
    return e.json(500, { message: "Could not create kiosk device: " + String(err) })
  }
}, $apis.requireAuth())

routerAdd("POST", "/api/openroster/kiosk/devices/revoke", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!h.isManager(e.auth)) return h.bad(e, "Manager access required.", 403)
  const body = e.requestInfo().body || {}
  if (!body.device) return h.bad(e, "Device is required.")
  const company = h.companyOf(e.app, e.auth)
  let device
  try { device = e.app.findRecordById("kiosk_devices", body.device) } catch (err) { return h.bad(e, "Unknown device.", 404) }
  if (!company || device.getString("company") !== company.id) return h.bad(e, "Unknown device.", 404)
  device.set("active", false)
  device.set("token_hash", "")
  device.set("pair_code_hash", "")
  device.set("pair_expires_at", "")
  e.app.save(device)
  h.audit(e.app, e.auth, "kiosk_devices", device.id, "update", "Revoked kiosk " + device.getString("name"))
  return e.json(200, { ok: true })
}, $apis.requireAuth())

// Public: a tablet exchanges a one-time manager code for a device token.
routerAdd("POST", "/api/openroster/kiosk/pair", (e) => {
  const h = require(`${__hooks}/lib.js`)
  const body = e.requestInfo().body || {}
  // An address we cannot read shares one budget: the cap gets stricter, never looser.
  const ipHash = h.kioskIpHash(e) || "unknown-client"
  const scope = { ip_hash: ipHash }
  const lock = h.kioskLockState(e.app, scope, h.KIOSK_PAIR_FAIL_LIMIT, h.KIOSK_PAIR_WINDOW_MS, h.KIOSK_PAIR_LOCK_SECONDS)
  if (lock.retryAfter > 0) {
    return h.kioskLocked(e, "Too many pairing attempts. Try again in " + h.kioskLockLabel(lock.retryAfter) + ".", lock.retryAfter)
  }
  const code = String(body.code || "").trim()
  if (!/^\d{6}$/.test(code)) {
    h.kioskAuthEvent(e.app, "fail", { ip_hash: ipHash, note: "malformed pair code" })
    return e.json(422, { message: "Enter the 6-digit pairing code." })
  }
  let device = null
  try {
    device = e.app.findFirstRecordByFilter(
      "kiosk_devices",
      "pair_code_hash = {:hash} && active = true",
      { hash: $security.sha256(code) }
    )
  } catch (err) { device = null }
  if (!device || !device.getString("pair_expires_at") || h.toMs(device.getString("pair_expires_at")) < Date.now()) {
    const expired = !!device
    h.kioskAuthEvent(e.app, "fail", { device: device ? device.id : "", ip_hash: ipHash, note: "bad or expired pair code" })
    const after = h.kioskLockState(e.app, scope, h.KIOSK_PAIR_FAIL_LIMIT, h.KIOSK_PAIR_WINDOW_MS, h.KIOSK_PAIR_LOCK_SECONDS)
    if (after.retryAfter > 0) return h.kioskLocked(e, "Too many pairing attempts. Try again in " + h.kioskLockLabel(after.retryAfter) + ".", after.retryAfter)
    return e.json(401, { message: expired ? "That pairing code has expired. Ask a manager for a new one." : "That pairing code is not valid." })
  }
  const token = $security.randomString(48)
  device.set("token_hash", $security.sha256(token))
  device.set("pair_code_hash", "")
  device.set("pair_expires_at", "")
  device.set("last_seen", new Date().toISOString())
  e.app.save(device)
  h.kioskAuthEvent(e.app, "reset", { ip_hash: ipHash, note: "paired" })
  let location = null
  try { location = e.app.findRecordById("locations", device.getString("location")) } catch (err) {}
  return e.json(200, { token: token, device: h.kioskDeviceView(device, location) })
})

// ------------------------------------------------------------------ kiosk device APIs
routerAdd("GET", "/api/openroster/kiosk/roster", (e) => {
  const h = require(`${__hooks}/lib.js`)
  const ctx = h.kioskContext(e)
  if (ctx.error) return ctx.error
  const { device, company, location } = ctx
  const employees = e.app.findRecordsByFilter(
    "employees",
    "company = {:company} && status = 'active' && location = {:location}",
    "first_name",
    0,
    0,
    { company: company.id, location: location.id }
  )
  return e.json(200, {
    device: h.kioskDeviceView(device, location),
    company: { id: company.id, name: company.getString("name"), timezone: company.getString("timezone"), locale: company.getString("locale") },
    employees: employees.map((employee) => {
      const punch = e.app.findRecordsByFilter("punches", "employee = {:employee}", "-punched_at", 1, 0, { employee: employee.id })[0]
      const lastType = punch ? punch.getString("type") : ""
      return {
        id: employee.id,
        first_name: employee.getString("first_name"),
        last_name: employee.getString("last_name"),
        name: (employee.getString("first_name") + " " + employee.getString("last_name")).trim(),
        position: (() => {
          try { return e.app.findRecordById("positions", employee.getString("position")).getString("name") } catch (err) { return "" }
        })(),
        has_pin: !!employee.getString("kiosk_pin_hash"),
        clocked_in: lastType === "in" || lastType === "break_start" || lastType === "break_end",
        on_break: lastType === "break_start",
        last_punch_at: punch ? punch.getString("punched_at") : "",
      }
    }),
  })
})

routerAdd("POST", "/api/openroster/kiosk/punch", (e) => {
  const h = require(`${__hooks}/lib.js`)
  const ctx = h.kioskContext(e)
  if (ctx.error) return ctx.error
  const { device, company, location } = ctx
  const body = e.requestInfo().body || {}
  const employeeId = String(body.employee || "")
  const type = String(body.type || "")
  if (!["in", "out", "break_start", "break_end"].includes(type)) return h.bad(e, "Unknown punch type.")
  if (!employeeId) return h.bad(e, "Employee is required.")

  // A tablet that is failing across employees is not a fat-finger: lock the device first.
  const deviceScope = { device: device.id }
  const deviceLock = h.kioskDeviceLockState(e.app, device.id, h.KIOSK_DEVICE_FAIL_LIMIT, h.KIOSK_PIN_WINDOW_MS)
  if (deviceLock.managerUnlock || deviceLock.retryAfter > 0) {
    return h.kioskLocked(e, "This tablet is locked after too many wrong PINs. A manager can unlock it in Settings.", deviceLock.retryAfter, { manager_unlock: deviceLock.managerUnlock })
  }

  let employee = null
  try { employee = e.app.findRecordById("employees", employeeId) } catch (err) { return h.bad(e, "Unknown employee.", 404) }
  if (employee.getString("company") !== company.id || employee.getString("location") !== location.id || employee.getString("status") !== "active") {
    return h.bad(e, "This employee is not assigned to this kiosk's location.", 403)
  }

  const clientId = String(body.client_id || "").slice(0, 64)
  const offline = body.offline === true && !!clientId && !!body.punched_at
  const pin = String(body.pin || "")
  // Every punch carries a PIN, offline included: the queue is verified here, on sync.
  if (!employee.getString("kiosk_pin_hash")) return h.bad(e, "Ask a manager to set a kiosk PIN for this employee.", 422)
  if (!pin) return h.bad(e, offline ? "This queued punch has no PIN, so it cannot be verified. Ask a manager to help." : "Enter your PIN.", 422)

  const recent = e.app.findRecordsByFilter("punches", "employee = {:employee}", "-punched_at", 1, 0, { employee: employee.id })
  const employeeScope = { employee: employee.id }
  // Authentication time, not punch time: a device reset clears the tablet's employee locks.
  const employeeResetMs = Math.max(h.kioskLastResetAt(e.app, employeeScope), h.kioskLastResetAt(e.app, deviceScope))
  const employeeLock = h.kioskLockState(e.app, employeeScope, h.KIOSK_EMPLOYEE_FAIL_LIMIT, h.KIOSK_PIN_WINDOW_MS, 0, employeeResetMs)
  if (employeeLock.retryAfter > 0) {
    return h.kioskLocked(e, "Too many wrong PINs. Try again in " + h.kioskLockLabel(employeeLock.retryAfter) + ".", employeeLock.retryAfter)
  }

  let pepper = ""
  try { pepper = h.kioskPepper() } catch (err) {
    console.log("kiosk: PIN pepper unavailable: " + err)
    return e.json(503, { message: "Kiosk PIN verification is unavailable. Ask an administrator to configure OPENROSTER_PIN_PEPPER or the pepper file." })
  }
  const verdict = h.kioskPinVerify(employee, pin, pepper)
  if (!verdict.ok) {
    h.kioskAuthEvent(e.app, "fail", { employee: employee.id, device: device.id, ip_hash: h.kioskIpHash(e) })
    const after = h.kioskLockState(e.app, employeeScope, h.KIOSK_EMPLOYEE_FAIL_LIMIT, h.KIOSK_PIN_WINDOW_MS, 0, employeeResetMs)
    const deviceAfter = h.kioskDeviceLockState(e.app, device.id, h.KIOSK_DEVICE_FAIL_LIMIT, h.KIOSK_PIN_WINDOW_MS)
    const front = employee.getString("first_name") + " " + employee.getString("last_name") + " at " + location.getString("name")
    if (after.retryAfter > 0 || deviceAfter.managerUnlock) {
      h.notifyManagersOnce(e.app, "system", "Kiosk PIN locked out", "Repeated wrong PINs for " + front + ". The kiosk is paused until the lockout expires or a manager unlocks it in Settings.", "/settings")
      const wait = after.retryAfter
      const message = deviceAfter.managerUnlock
        ? "This tablet is locked after too many wrong PINs. A manager can unlock it in Settings."
        : "Too many wrong PINs. Try again in " + h.kioskLockLabel(wait) + ", or ask a manager to unlock this kiosk."
      // This request failed PIN verification, unlike a pre-verification lockout, so the
      // tablet can drop the queued entry instead of retrying the bad PIN forever.
      return h.kioskLocked(e, message, wait, { pin_rejected: true, manager_unlock: deviceAfter.managerUnlock })
    }
    if (after.attemptsLeft <= 1) {
      h.notifyManagersOnce(e.app, "system", "Kiosk PIN warning", "Someone keeps entering the wrong kiosk PIN for " + front + ".", "/settings")
    }
    return e.json(401, { message: "Incorrect PIN.", data: { pin_rejected: true, attempts_left: after.attemptsLeft, retry_after: 0 } })
  }
  // A successful server-side PIN check clears the employee's failure count by event time.
  h.kioskAuthEvent(e.app, "reset", { employee: employee.id, note: "PIN verified" })
  if (verdict.needsRehash) {
    // Legacy sha256 rows (and shorter chains) are upgraded the moment the right PIN is typed.
    const key = h.kioskPinKey(pin, pepper)
    employee.set("kiosk_pin_hash", h.kioskHashPin(pin, pepper))
    employee.set("kiosk_pin_set_at", new Date().toISOString())
    if (!h.kioskPinKeyTaken(e.app, company.id, key, employee.id)) employee.set("kiosk_pin_key", key)
    e.app.save(employee)
  }

  if (clientId) {
    const existing = e.app.findRecordsByFilter("punches", "client_id = {:clientId}", "", 1, 0, { clientId: clientId })
    if (existing.length) return e.json(200, { punch: existing[0], duplicate: true })
  }
  let punchedAt = new Date()
  if (body.punched_at) {
    if (!clientId) return h.bad(e, "A client timestamp requires a client_id.", 422)
    const parsed = Date.parse(body.punched_at)
    const now = Date.now()
    if (isNaN(parsed) || parsed > now + 120000 || parsed < now - 12 * 3600 * 1000) return h.bad(e, "Offline punch time is out of range.", 422)
    punchedAt = new Date(parsed)
  }

  const lastType = recent.length ? recent[0].getString("type") : ""
  if (type === "in" && (lastType === "in" || lastType === "break_start")) return h.bad(e, "This employee is already clocked in.", 409)
  if (type === "out" && (!lastType || lastType === "out")) return h.bad(e, "No open clock-in to close.", 409)
  if (type === "out" && lastType === "break_start") return h.bad(e, "End the break first.", 409)
  if (type === "break_start" && lastType !== "in") return h.bad(e, "Clock in before starting a break.", 409)
  if (type === "break_end" && lastType !== "break_start") return h.bad(e, "No open break to end.", 409)

  const punch = new Record(e.app.findCollectionByNameOrId("punches"))
  punch.set("employee", employee.id)
  punch.set("location", location.id)
  punch.set("type", type)
  punch.set("punched_at", punchedAt.toISOString())
  punch.set("source", "kiosk")
  punch.set("kiosk_device", device.id)
  if (clientId) punch.set("client_id", clientId)
  if (clientId && body.punched_at) {
    punch.set("note", "Kiosk offline punch; timestamp supplied by the device, PIN verified on sync.")
  }
  e.app.save(punch)
  return e.json(200, { punch: punch, device: h.kioskDeviceView(device, location) })
})


// Manager override PIN: hashed server-side, never returned to clients, and rate-limited.
routerAdd("GET", "/api/openroster/kiosk/manager-pin", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!h.isManager(e.auth)) return h.bad(e, "Manager access required.", 403)
  const company = h.companyOf(e.app, e.auth)
  if (!company) return h.bad(e, "Company not configured.", 404)
  let row = null
  try { row = e.app.findFirstRecordByFilter("kiosk_pins", "company = {:company}", { company: company.id }) } catch (err) { row = null }
  const configured = !!(row && (row.getString("pin_hash") || row.getString("pin")))
  let retryAfter = 0
  const lockedUntil = row ? row.getString("locked_until") : ""
  if (lockedUntil) {
    const until = h.toMs(lockedUntil)
    if (until > Date.now()) retryAfter = Math.ceil((until - Date.now()) / 1000)
  }
  return e.json(200, { enabled: configured, locked_until: lockedUntil, retry_after: retryAfter })
}, $apis.requireAuth())

routerAdd("POST", "/api/openroster/kiosk/manager-pin", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!h.isManager(e.auth)) return h.bad(e, "Manager access required.", 403)
  const company = h.companyOf(e.app, e.auth)
  if (!company) return h.bad(e, "Company not configured.", 404)
  const body = e.requestInfo().body || {}
  const pin = String(body.pin || "").trim()
  let row = null
  try { row = e.app.findFirstRecordByFilter("kiosk_pins", "company = {:company}", { company: company.id }) } catch (err) { row = null }
  if (!pin) {
    if (row) e.app.delete(row)
    h.audit(e.app, e.auth, "kiosk_pins", row ? row.id : "", "delete", "Removed manager kiosk PIN")
    return e.json(200, { ok: true, enabled: false })
  }
  if (pin.length < 4 || pin.length > 12) return h.bad(e, "Manager kiosk PIN must be 4–12 characters.", 422)
  let pepper = ""
  try { pepper = h.kioskPepper() } catch (err) {
    console.log("kiosk: PIN pepper unavailable: " + err)
    return e.json(503, { message: "Kiosk PIN storage is unavailable. Ask an administrator to configure OPENROSTER_PIN_PEPPER or the pepper file." })
  }
  if (!row) {
    row = new Record(e.app.findCollectionByNameOrId("kiosk_pins"))
    row.set("company", company.id)
  }
  row.set("pin", "")
  row.set("pin_hash", h.kioskHashPin(pin, pepper))
  row.set("failed_attempts", 0)
  row.set("locked_until", "")
  row.set("enabled", true)
  e.app.save(row)
  h.audit(e.app, e.auth, "kiosk_pins", row.id, "update", "Set manager kiosk PIN")
  return e.json(200, { ok: true, enabled: true })
}, $apis.requireAuth())

routerAdd("POST", "/api/openroster/kiosk/manager-pin/verify", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!h.isManager(e.auth)) return h.bad(e, "Manager access required.", 403)
  const company = h.companyOf(e.app, e.auth)
  if (!company) return h.bad(e, "Company not configured.", 404)
  let row = null
  try { row = e.app.findFirstRecordByFilter("kiosk_pins", "company = {:company}", { company: company.id }) } catch (err) { row = null }
  if (!row || (!row.getString("pin_hash") && !row.getString("pin"))) return e.json(200, { ok: true })
  const now = Date.now()
  const lockedUntil = row.getString("locked_until") ? h.toMs(row.getString("locked_until")) : 0
  if (lockedUntil > now) {
    const retryAfter = Math.ceil((lockedUntil - now) / 1000)
    return e.json(429, { message: "Too many attempts. Try again in " + h.kioskLockLabel(retryAfter) + ".", data: { locked: true, retry_after: retryAfter } })
  }
  const body = e.requestInfo().body || {}
  const pin = String(body.pin || "").trim()
  let pepper = ""
  try { pepper = h.kioskPepper() } catch (err) {
    console.log("kiosk: PIN pepper unavailable: " + err)
    return e.json(503, { message: "Kiosk PIN verification is unavailable. Ask an administrator to configure OPENROSTER_PIN_PEPPER or the pepper file." })
  }
  let ok = false
  let needsUpgrade = false
  const storedHash = row.getString("pin_hash")
  if (storedHash) {
    const verdict = h.kioskPinVerify({ getString: (key) => (key === "kiosk_pin_hash" ? storedHash : "") }, pin, pepper)
    ok = verdict.ok
    needsUpgrade = verdict.needsRehash
  } else if (row.getString("pin")) {
    ok = h.kioskEqual(row.getString("pin"), pin)
    needsUpgrade = ok
  }
  if (!ok) {
    const attempts = row.getFloat("failed_attempts") + 1
    if (attempts >= 5) {
      row.set("failed_attempts", 0)
      row.set("locked_until", new Date(now + 60000).toISOString())
      e.app.save(row)
      return e.json(429, { message: "Too many attempts. Try again in 1 minute.", data: { locked: true, retry_after: 60 } })
    }
    row.set("failed_attempts", attempts)
    e.app.save(row)
    return e.json(401, { message: "Incorrect PIN.", data: { attempts_left: 5 - attempts, retry_after: 0 } })
  }
  if (needsUpgrade) {
    row.set("pin", "")
    row.set("pin_hash", h.kioskHashPin(pin, pepper))
  }
  row.set("failed_attempts", 0)
  row.set("locked_until", "")
  e.app.save(row)
  return e.json(200, { ok: true })
}, $apis.requireAuth())

routerAdd("POST", "/api/openroster/kiosk/employee-pin", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!h.isManager(e.auth)) return h.bad(e, "Manager access required.", 403)
  const body = e.requestInfo().body || {}
  if (!body.employee) return h.bad(e, "Employee is required.")
  const company = h.companyOf(e.app, e.auth)
  let employee = null
  try { employee = e.app.findRecordById("employees", body.employee) } catch (err) { return h.bad(e, "Unknown employee.", 404) }
  if (!company || employee.getString("company") !== company.id) return h.bad(e, "Unknown employee.", 404)
  const pin = String(body.pin || "").trim()
  if (pin) {
    const weak = h.kioskPinIsWeak(pin, {
      phone: employee.getString("phone"),
      employee_number: employee.getString("employee_number"),
      hire_date: employee.getString("hire_date"),
    })
    if (weak) return h.bad(e, weak, 422)
    let pepper = ""
    try { pepper = h.kioskPepper() } catch (err) {
      console.log("kiosk: PIN pepper unavailable: " + err)
      return e.json(503, { message: "Kiosk PIN storage is unavailable. Ask an administrator to configure OPENROSTER_PIN_PEPPER or the pepper file." })
    }
    const key = h.kioskPinKey(pin, pepper)
    if (h.kioskPinKeyTaken(e.app, company.id, key, employee.id) || h.kioskPinTakenByLegacy(e.app, company.id, pin, employee.id, pepper)) {
      return h.bad(e, "Another employee already uses that kiosk PIN. Choose a different one.", 422)
    }
    employee.set("kiosk_pin_hash", h.kioskHashPin(pin, pepper))
    employee.set("kiosk_pin_key", key)
    employee.set("kiosk_pin_set_at", new Date().toISOString())
  } else {
    employee.set("kiosk_pin_hash", "")
    employee.set("kiosk_pin_key", "")
    employee.set("kiosk_pin_set_at", "")
  }
  e.app.save(employee)
  // A manager setting a PIN is standing at the machine: clear the employee's lockout too.
  h.kioskAuthEvent(e.app, "reset", { employee: employee.id, note: "PIN changed by manager" })
  h.audit(e.app, e.auth, "employees", employee.id, "update", pin ? "Set kiosk PIN" : "Cleared kiosk PIN")
  return e.json(200, { ok: true })
}, $apis.requireAuth())

// A manager clears a lockout (employee or device) by starting a fresh attempt window.
routerAdd("POST", "/api/openroster/kiosk/reset-lock", (e) => {
  const h = require(`${__hooks}/lib.js`)
  if (!h.isManager(e.auth)) return h.bad(e, "Manager access required.", 403)
  const body = e.requestInfo().body || {}
  const company = h.companyOf(e.app, e.auth)
  if (!company) return h.bad(e, "Company not found.", 404)
  const fields = {}
  if (body.employee) {
    let employee = null
    try { employee = e.app.findRecordById("employees", body.employee) } catch (err) { return h.bad(e, "Unknown employee.", 404) }
    if (employee.getString("company") !== company.id) return h.bad(e, "Unknown employee.", 404)
    fields.employee = employee.id
  }
  if (body.device) {
    let device = null
    try { device = e.app.findRecordById("kiosk_devices", body.device) } catch (err) { return h.bad(e, "Unknown tablet.", 404) }
    if (device.getString("company") !== company.id) return h.bad(e, "Unknown tablet.", 404)
    fields.device = device.id
  }
  if (body.ip_hash) fields.ip_hash = String(body.ip_hash)
  if (!fields.employee && !fields.device && !fields.ip_hash) return h.bad(e, "Name the employee or the tablet to unlock.", 422)
  h.kioskAuthEvent(e.app, "reset", fields)
  return e.json(200, { ok: true, scope: fields.employee ? "employee" : fields.device ? "device" : "address" })
}, $apis.requireAuth())

// ------------------------------------------------------------------ validation
onRecordCreateRequest((e) => {
  const h = require(`${__hooks}/lib.js`)
  if (e.record.getString("ends_at") && h.toMs(e.record.getString("ends_at")) <= h.toMs(e.record.getString("starts_at"))) {
    throw new BadRequestError("Shift end must be after start.")
  }
  if (e.record.getString("employee")) {
    const clashes = e.app.findRecordsByFilter(
      "shifts",
      "employee = {:employee} && starts_at < {:end} && ends_at > {:start}",
      "",
      5,
      0,
      { employee: e.record.getString("employee"), start: e.record.getString("starts_at"), end: e.record.getString("ends_at") }
    )
    if (clashes.length) throw new BadRequestError("This employee already has an overlapping shift.")
    const assignmentError = h.shiftAssignmentError(e.app, e.record, e.record.getString("employee"), "")
    if (assignmentError) throw new BadRequestError(assignmentError)
  }
  e.next()
  if (!e.auth.isSuperuser() && e.record.getString("status") === "published" && e.record.getString("employee")) {
    h.notifyEmployee(
      e.app,
      e.record.getString("employee"),
      "schedule",
      "New shift assigned",
      "You have a shift on " + h.isoDate(e.record.getString("local_date") || e.record.getString("starts_at")) + " " + e.record.getString("local_start") + "–" + e.record.getString("local_end") + ".",
      "/schedule"
    )
  }
}, "shifts")

onRecordUpdateRequest((e) => {
  const h = require(`${__hooks}/lib.js`)
  if (e.record.getString("ends_at") && h.toMs(e.record.getString("ends_at")) <= h.toMs(e.record.getString("starts_at"))) {
    throw new BadRequestError("Shift end must be after start.")
  }
  if (e.record.getString("employee")) {
    const clashes = e.app.findRecordsByFilter(
      "shifts",
      "employee = {:employee} && starts_at < {:end} && ends_at > {:start} && id != {:id}",
      "",
      5,
      0,
      { employee: e.record.getString("employee"), start: e.record.getString("starts_at"), end: e.record.getString("ends_at"), id: e.record.id }
    )
    if (clashes.length) throw new BadRequestError("This employee already has an overlapping shift.")
    const assignmentError = h.shiftAssignmentError(e.app, e.record, e.record.getString("employee"), e.record.id)
    if (assignmentError) throw new BadRequestError(assignmentError)
  }
  e.next()
  if (!e.auth.isSuperuser() && e.record.getString("status") === "published" && e.record.getString("employee")) {
    h.notifyEmployee(
      e.app,
      e.record.getString("employee"),
      "schedule",
      "Shift updated",
      "Your shift on " + h.isoDate(e.record.getString("local_date") || e.record.getString("starts_at")) + " was updated.",
      "/schedule"
    )
  }
}, "shifts")

onRecordCreateRequest((e) => {
  const h = require(`${__hooks}/lib.js`)
  if (e.record.getString("employee")) {
    let emp
    try { emp = e.app.findRecordById("employees", e.record.getString("employee")) } catch (err) {}
    if ((!emp || emp.getString("user") !== e.auth.id) && !h.isManager(e.auth)) {
      throw new ForbiddenError("You can only manage your own availability.")
    }
  }
  e.next()
}, "availability")

onRecordCreateRequest((e) => {
  const h = require(`${__hooks}/lib.js`)
  if (e.record.getString("employee")) {
    let emp
    try { emp = e.app.findRecordById("employees", e.record.getString("employee")) } catch (err) {}
    if ((!emp || emp.getString("user") !== e.auth.id) && !h.isManager(e.auth)) {
      throw new ForbiddenError("You can only request your own time off.")
    }
  }
  if (!h.isManager(e.auth) || !e.record.getString("status")) e.record.set("status", "pending")
  e.next()
  if (e.record.getString("status") === "approved") h.applyPtoUsage(e.app, e.record)
  if (!e.auth.isSuperuser()) {
    h.notifyManagers(e.app, "timeoff", "New time off request", "A team member requested time off.", "/requests")
  }
}, "time_off_requests")

onRecordUpdateRequest((e) => {
  const h = require(`${__hooks}/lib.js`)
  const original = e.record.original()
  const wasApproved = !!original && original.getString("status") === "approved"
  e.next()
  const approved = e.record.getString("status") === "approved"
  if (approved) h.applyPtoUsage(e.app, e.record)
  else if (wasApproved) h.removePtoUsage(e.app, e.record.id, e.record.getString("employee"))
  if (!e.auth.isSuperuser() && e.record.getString("status") !== (original ? original.getString("status") : "")) {
    h.notifyEmployee(
      e.app,
      e.record.getString("employee"),
      "timeoff",
      "Time off " + e.record.getString("status"),
      "Your time off request was " + e.record.getString("status") + ".",
      "/requests"
    )
  }
}, "time_off_requests")

onRecordDeleteRequest((e) => {
  const h = require(`${__hooks}/lib.js`)
  const id = e.record.id
  const employeeId = e.record.getString("employee")
  const wasApproved = e.record.getString("status") === "approved"
  e.next()
  if (wasApproved) h.removePtoUsage(e.app, id, employeeId)
}, "time_off_requests")

onRecordUpdateRequest((e) => {
  const h = require(`${__hooks}/lib.js`)
  const original = e.record.original()
  if (!h.isAdmin(e.auth) && original && original.getString("role") !== e.record.getString("role")) {
    throw new ForbiddenError("Only an administrator can change roles.")
  }
  if (!e.auth || !e.auth.isSuperuser()) {
    const password = String((e.requestInfo().body || {}).password || "")
    const temporary = !!original && original.getBool("must_change_password")
    if (password && password === h.DEMO_PASSWORD) throw new BadRequestError("That password is public. Choose a different one.")
    if (password && temporary && original.validatePassword(password)) throw new BadRequestError("Choose a password different from the temporary one.")
    e.record.set("must_change_password", temporary && !password)
  }
  e.next()
}, "users")

// Someone else chose this password, so the person replaces it at first sign-in.
onRecordCreateRequest((e) => {
  if (!e.auth || !e.auth.isSuperuser()) e.record.set("must_change_password", true)
  e.next()
}, "users")

// Accounts made by earlier versions may still use the published demo password.
onRecordAuthWithPasswordRequest((e) => {
  const h = require(`${__hooks}/lib.js`)
  if (e.record && e.password === h.DEMO_PASSWORD && !h.isDemoWorkspace(e.app) && e.record.validatePassword(e.password)) {
    e.record.set("must_change_password", true)
    e.app.save(e.record)
  }
  e.next()
}, "users")

// Covers every way in: password, token refresh and password reset.
onRecordAuthRequest((e) => {
  const h = require(`${__hooks}/lib.js`)
  const employee = h.employeeForUser(e.app, e.record.id)
  if (employee && employee.getString("status") === "archived") throw new ForbiddenError("This account is no longer active. Contact your manager.")
  e.next()
}, "users")

// ------------------------------------------------------------------ leaving, returning and rate changes
onRecordUpdateRequest((e) => {
  const h = require(`${__hooks}/lib.js`)
  const original = e.record.original()
  const company = e.app.findRecordById("companies", e.record.getString("company"))
  const today = h.companyToday(company)
  const archived = e.record.getString("status") === "archived"
  const leaving = archived && original.getString("status") !== "archived"

  if (leaving) {
    const userId = e.record.getString("user")
    if (e.auth && userId === e.auth.id) throw new BadRequestError("You can't archive your own profile.")
    if (userId && !h.isAdmin(e.auth) && e.app.findRecordById("users", userId).getString("role") === "admin") {
      throw new ForbiddenError("Only an administrator can archive an administrator.")
    }
    const last = e.app.findRecordsByFilter("punches", "employee = {:id}", "-punched_at", 1, 0, { id: e.record.id })
    if (last.length && last[0].getString("type") !== "out") {
      throw new BadRequestError("This person is still clocked in. Clock them out first so their hours are paid.")
    }
    e.record.set("archived_at", new Date().toISOString())
  }
  if (archived) {
    if (!h.dayOf(e.record, "termination_date")) e.record.set("termination_date", today + " 00:00:00.000Z")
    if (h.dayOf(e.record, "termination_date") > today) throw new BadRequestError("The last day can't be in the future. Archive them once they have finished.")
  } else if (original.getString("status") === "archived") {
    e.record.set("archived_at", "")
    e.record.set("termination_date", "")
  }

  const rateChanged = original.getString("pay_type") !== e.record.getString("pay_type") || original.getFloat("pay_rate") !== e.record.getFloat("pay_rate")
  const ptoChange = h.round2(e.record.getFloat("pto_balance_hours") - original.getFloat("pto_balance_hours"))
  const userId = e.auth && !e.auth.isSuperuser() ? e.auth.id : ""
  const effectiveFrom = String((e.requestInfo().body || {}).pay_effective_from || today).slice(0, 10)
  if (rateChanged && !/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom)) throw new BadRequestError("The rate start date must be YYYY-MM-DD.")

  const app = e.app
  app.runInTransaction((txApp) => {
    e.app = txApp
    try {
      e.next()
      if (rateChanged) h.recordRate(txApp, original, e.record, effectiveFrom, userId)
      if (ptoChange) h.addPtoEntry(txApp, e.record, "adjustment", ptoChange, "Balance edited on the profile", userId)
      if (leaving) h.releaseLeaver(txApp, e.record)
    } finally {
      e.app = app
    }
  })
}, "employees")

onRecordUpdateRequest((e) => {
  const h = require(`${__hooks}/lib.js`)
  if (e.auth && e.auth.isSuperuser()) return e.next()
  const original = e.record.original()
  if (!original) return e.next()

  const from = original.getString("status")
  const to = e.record.getString("status")
  const moneyFields = ["employee", "period_start", "period_end", "regular_hours", "overtime_hours", "pto_hours", "total_hours"]
  const changed = !h.sameFields(original, e.record, moneyFields)

  if (from === "approved" && (changed || (to !== "approved" && to !== "paid"))) {
    throw new BadRequestError("Approved timesheets are locked. Ask a superuser to correct them.")
  }
  if (from === "paid") {
    throw new BadRequestError("Paid timesheets are locked.")
  }
  const late = to === "approved" && from !== "approved" ? h.lateApprovalError(e.app, e.record) : ""
  if (late) throw new BadRequestError(late)
  e.next()
}, "timesheets")

onRecordUpdateRequest((e) => {
  const h = require(`${__hooks}/lib.js`)
  if (e.auth && e.auth.isSuperuser()) return e.next()
  const original = e.record.original()
  if (!original) return e.next()

  const from = original.getString("status")
  const to = e.record.getString("status")
  const moneyFields = ["company", "period_start", "period_end", "total_gross", "total_tax", "total_deductions", "total_net"]
  const changed = !h.sameFields(original, e.record, moneyFields)

  if (from === "draft" && (to === "approved" || to === "paid") && h.draftIsStale(e.app, e.auth, original)) {
    throw new BadRequestError("Hours or pay changed since this draft was created. Create the draft again, then approve it.")
  }
  if (from === "approved" && (changed || (to !== "paid" && to !== "voided"))) {
    throw new BadRequestError("Approved pay runs are locked. Mark them paid or void them.")
  }
  if (from === "paid" && to !== "voided") {
    throw new BadRequestError("Paid pay runs are locked. Void the run to correct it.")
  }
  if (from === "voided") {
    throw new BadRequestError("Voided pay runs are immutable.")
  }
  e.next()
}, "pay_runs")

// ------------------------------------------------------------------ PTO ledger
onRecordCreateRequest((e) => {
  const h = require(`${__hooks}/lib.js`)
  const app = e.app
  app.runInTransaction((txApp) => {
    e.app = txApp
    try {
      e.next()
      const balance = e.record.getFloat("pto_balance_hours")
      if (balance) h.addPtoEntry(txApp, e.record, "carryover", balance, "Opening balance", e.auth && !e.auth.isSuperuser() ? e.auth.id : "")
    } finally {
      e.app = app
    }
  })
}, "employees")

onRecordCreateRequest((e) => {
  const h = require(`${__hooks}/lib.js`)
  e.next()
  h.syncPtoBalance(e.app, e.record.getString("employee"))
}, "pto_entries")

onRecordUpdateRequest((e) => {
  const h = require(`${__hooks}/lib.js`)
  const before = e.record.original().getString("employee")
  e.next()
  h.syncPtoBalance(e.app, e.record.getString("employee"))
  if (before !== e.record.getString("employee")) h.syncPtoBalance(e.app, before)
}, "pto_entries")

onRecordDeleteRequest((e) => {
  const h = require(`${__hooks}/lib.js`)
  const employeeId = e.record.getString("employee")
  e.next()
  h.syncPtoBalance(e.app, employeeId)
}, "pto_entries")

// ------------------------------------------------------------------ audit
onRecordCreateRequest((e) => {
  const h = require(`${__hooks}/lib.js`)
  e.next()
  h.audit(e.app, e.auth, "shifts", e.record.id, "create", "Created shift")
}, "shifts")

onRecordUpdateRequest((e) => {
  const h = require(`${__hooks}/lib.js`)
  e.next()
  h.audit(e.app, e.auth, "shifts", e.record.id, "update", "Updated shift")
}, "shifts")

onRecordCreateRequest((e) => {
  const h = require(`${__hooks}/lib.js`)
  e.next()
  h.audit(e.app, e.auth, "employees", e.record.id, "create", "Added " + e.record.getString("first_name") + " " + e.record.getString("last_name"))
}, "employees")

onRecordCreateRequest((e) => {
  const h = require(`${__hooks}/lib.js`)
  e.next()
  h.audit(e.app, e.auth, "pay_runs", e.record.id, "payroll", "Payroll run for " + e.record.getString("period_start"))
}, "pay_runs")

onRecordUpdateRequest((e) => {
  const h = require(`${__hooks}/lib.js`)
  e.next()
  h.audit(e.app, e.auth, "employees", e.record.id, "update", "Updated " + e.record.getString("first_name") + " " + e.record.getString("last_name"))
}, "employees")

onRecordUpdateRequest((e) => {
  const h = require(`${__hooks}/lib.js`)
  const keys = ["status", "period_start", "period_end", "total_gross", "total_tax", "total_deductions", "total_net", "void_reason"]
  const before = h.snapshot(e.record.original(), keys)
  e.next()
  const after = h.snapshot(e.record, keys)
  h.audit(e.app, e.auth, "pay_runs", e.record.id, "payroll", "Pay run marked " + e.record.getString("status"), before, after)
}, "pay_runs")

onRecordUpdateRequest((e) => {
  const h = require(`${__hooks}/lib.js`)
  const keys = ["status", "regular_hours", "overtime_hours", "pto_hours", "total_hours", "approved_by", "approved_at"]
  const before = h.snapshot(e.record.original(), keys)
  e.next()
  const after = h.snapshot(e.record, keys)
  h.audit(e.app, e.auth, "timesheets", e.record.id, "update", "Timesheet marked " + e.record.getString("status"), before, after)
}, "timesheets")

onRecordDeleteRequest((e) => {
  const h = require(`${__hooks}/lib.js`)
  const id = e.record.id
  e.next()
  h.audit(e.app, e.auth, e.collection.name, id, "delete", "Deleted " + e.collection.name)
}, "shifts", "employees")

onRecordCreateRequest((e) => {
  const h = require(`${__hooks}/lib.js`)
  const employeeId = e.record.getString("employee")
  let employee = null
  try { employee = e.app.findRecordById("employees", employeeId) } catch (err) {}
  if (!employee) throw new BadRequestError("Employee is required.")

  if (!h.isManager(e.auth)) {
    if (employee.getString("user") !== e.auth.id) throw new ForbiddenError("You can only punch for yourself.")
    if (e.record.getString("type") === "in" && employee.getString("status") !== "active") throw new ForbiddenError("You are no longer active, so you can't clock in.")
    const punchTime = h.toMs(e.record.getString("punched_at"))
    if (Math.abs(Date.now() - punchTime) > 10 * 60000) {
      throw new BadRequestError("Punches can only be recorded at the time they happen.")
    }
  }

  // Compare with the punch before this one in time, so a manager can fill in a missed punch from an earlier day.
  const last = e.app.findRecordsByFilter("punches", "employee = {:employee} && punched_at <= {:at}", "-punched_at", 1, 0, {
    employee: employeeId,
    at: h.kioskTimestamp(h.toMs(e.record.getString("punched_at"))),
  })
  if (last.length && last[0].getString("type") === e.record.getString("type")) {
    throw new BadRequestError(e.record.getString("type") === "in" ? "Already clocked in." : "No open clock-in to close.")
  }
  e.next()
}, "punches")

cronAdd("openroster_expiry_reminders", "0 8 * * *", () => {
  const h = require(`${__hooks}/lib.js`)
  try {
    h.runExpiryReminders($app)
  } catch (err) {
    console.log("expiry reminders failed: " + err)
  }
})
