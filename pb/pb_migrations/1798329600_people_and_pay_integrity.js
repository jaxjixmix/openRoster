/// <reference path="../pb_data/types.d.ts" />
const HOURS = { timesheets: ['holiday_hours'], timesheet_entries: ['holiday_hours'], pay_stubs: ['holiday_hours', 'holiday_pay'] }

// Balances typed on a profile were never written to the ledger, and some ledger changes never reached the balance.
function reconcileLeave(app) {
  const round = (n) => Math.round(n * 100) / 100
  const ledger = app.findCollectionByNameOrId('pto_entries')
  const rows = {}
  app.findRecordsByFilter('pto_entries', "id != ''", '', 0, 0).forEach((entry) => {
    const id = entry.getString('employee')
    ;(rows[id] = rows[id] || []).push(entry)
  })
  app.findRecordsByFilter('employees', "id != ''", '', 0, 0).forEach((employee) => {
    const entries = rows[employee.id] || []
    const balance = employee.getFloat('pto_balance_hours')
    const sum = round(entries.reduce((total, entry) => total + entry.getFloat('hours'), 0))
    if (balance === sum) return
    const add = (type, hours, note) => {
      if (!hours) return
      const entry = new Record(ledger)
      entry.set('company', employee.getString('company'))
      entry.set('employee', employee.id)
      entry.set('date', new Date().toISOString())
      entry.set('type', type)
      entry.set('hours', hours)
      entry.set('note', note)
      app.save(entry)
    }
    const opened = entries.some((entry) => entry.getString('note') === 'Opening balance' || entry.getString('period_start'))
    const usage = entries.some((entry) => entry.getString('time_off_request'))
    const manual = entries.some((entry) => entry.getString('note') !== 'Opening balance' && !entry.getString('period_start') && !entry.getString('time_off_request'))
    let next = sum
    if (!opened && (!usage || sum < 0)) {
      // The typed starting balance is still the stored one: add it under the entries made since.
      add('carryover', balance, 'Opening balance')
      next = round(balance + sum)
    } else if (!manual && sum >= 0) {
      // Only an edit on the profile explains the difference, so keep the balance people see.
      add('adjustment', round(balance - sum), 'Balance edited on the profile')
      next = balance
    }
    employee.set('pto_balance_hours', next)
    app.save(employee)
  })
}

migrate((app) => {
  const employees = app.findCollectionByNameOrId('employees')
  // People without a login all store user = '', so uniqueness only applies to real logins.
  employees.removeIndex('idx_employees_user')
  employees.addIndex('idx_employees_user', true, 'user', "user != ''")
  const employment = employees.fields.getByName('employment_type')
  if (!employment.values.includes('casual')) employment.values = employment.values.concat(['casual'])
  // Leave can be taken in advance. With a minimum of 0 the balance update failed and the old number stayed.
  employees.fields.getByName('pto_balance_hours').min = -10000
  app.save(employees)
  reconcileLeave(app)

  const users = app.findCollectionByNameOrId('users')
  users.fields.add(new BoolField({ name: 'must_change_password' }))
  app.save(users)

  for (const [name, fields] of Object.entries(HOURS)) {
    const collection = app.findCollectionByNameOrId(name)
    fields.forEach((field) => collection.fields.add(new NumberField({ name: field, min: 0 })))
    app.save(collection)
  }

  // Rate history: rows are written by the server when a rate changes, so past days keep their rate.
  app.save(new Collection({
    type: 'base',
    name: 'pay_rates',
    listRule: '@request.auth.role = "admin" || @request.auth.role = "manager" || employee.user = @request.auth.id',
    viewRule: '@request.auth.role = "admin" || @request.auth.role = "manager" || employee.user = @request.auth.id',
    createRule: null,
    updateRule: null,
    deleteRule: null,
    fields: [
      { name: 'employee', type: 'relation', required: true, collectionId: employees.id, maxSelect: 1, cascadeDelete: false },
      { name: 'effective_from', type: 'date', required: true },
      { name: 'pay_type', type: 'select', values: ['hourly', 'salary'], maxSelect: 1 },
      { name: 'pay_rate', type: 'number', min: 0, max: 10000000 },
      { name: 'created_by', type: 'relation', collectionId: users.id, maxSelect: 1, cascadeDelete: false },
      { name: 'created', type: 'autodate', onCreate: true },
      { name: 'updated', type: 'autodate', onCreate: true, onUpdate: true },
    ],
    indexes: ['CREATE UNIQUE INDEX idx_pay_rates_employee_from ON pay_rates (employee, effective_from)'],
  }))

  // People archived before this version kept their session, their future shifts and no last day.
  const now = new Date().toISOString().replace('T', ' ')
  app.findRecordsByFilter('employees', "status = 'archived'", '', 0, 0).forEach((employee) => {
    if (!employee.getString('termination_date')) {
      const left = employee.getString('archived_at') || employee.getString('updated') || now
      employee.set('termination_date', left.slice(0, 10) + ' 00:00:00.000Z')
      app.save(employee)
    }
    if (employee.getString('user')) {
      try {
        const user = app.findRecordById('users', employee.getString('user'))
        user.refreshTokenKey()
        app.save(user)
      } catch {}
    }
    app.findRecordsByFilter('shifts', 'employee = {:id} && starts_at > {:now}', '', 0, 0, { id: employee.id, now: now }).forEach((shift) => {
      shift.set('employee', '')
      app.save(shift)
    })
  })
}, (app) => {
  app.delete(app.findCollectionByNameOrId('pay_rates'))
  for (const [name, fields] of Object.entries(HOURS)) {
    const collection = app.findCollectionByNameOrId(name)
    fields.forEach((field) => collection.fields.removeByName(field))
    app.save(collection)
  }
  const users = app.findCollectionByNameOrId('users')
  users.fields.removeByName('must_change_password')
  app.save(users)
  // The old unique index and the missing 'casual' value would reject valid people, so both stay. So do the leave corrections.
})
