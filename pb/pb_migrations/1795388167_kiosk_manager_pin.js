/// <reference path="../pb_data/types.d.ts" />
// The manager override PIN used to be a plaintext field managers could read directly.
// Store a server-side hash instead, keep the collection server-only, and track failed
// attempts so the verify route can throttle guesses.
const MANAGER_RULE = '@request.auth.role = "admin" || @request.auth.role = "manager"'

migrate((app) => {
  const collection = app.findCollectionByNameOrId('kiosk_pins')
  if (!collection.fields.getByName('pin_hash')) {
    collection.fields.add(new TextField({ name: 'pin_hash', max: 255 }))
  }
  if (!collection.fields.getByName('failed_attempts')) {
    collection.fields.add(new NumberField({ name: 'failed_attempts', min: 0, max: 1000 }))
  }
  if (!collection.fields.getByName('locked_until')) {
    collection.fields.add(new DateField({ name: 'locked_until' }))
  }
  const pin = collection.fields.getByName('pin')
  if (pin) pin.required = false
  collection.listRule = null
  collection.viewRule = null
  collection.createRule = null
  collection.updateRule = null
  collection.deleteRule = null
  app.save(collection)
}, (app) => {
  const collection = app.findCollectionByNameOrId('kiosk_pins')
  collection.listRule = MANAGER_RULE
  collection.viewRule = MANAGER_RULE
  collection.createRule = MANAGER_RULE
  collection.updateRule = MANAGER_RULE
  collection.deleteRule = MANAGER_RULE
  const pin = collection.fields.getByName('pin')
  if (pin) pin.required = true
  if (collection.fields.getByName('pin_hash')) collection.fields.removeByName('pin_hash')
  if (collection.fields.getByName('failed_attempts')) collection.fields.removeByName('failed_attempts')
  if (collection.fields.getByName('locked_until')) collection.fields.removeByName('locked_until')
  app.save(collection)
})
