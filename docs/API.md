# OpenRoster custom API

PocketBase serves the standard `/api/collections/*` CRUD endpoints. The app adds these routes in `pb/pb_hooks/main.pb.js`.

All routes except `status` and `setup` require `Authorization: <PocketBase auth token>`.

| Method | Path | Access | Purpose |
|---|---|---|---|
| GET | `/api/openroster/status` | public | `{ setup_required, demo_available }` |
| POST | `/api/openroster/setup` | public once | Create company, location, admin and pay periods |
| GET | `/api/openroster/bootstrap` | auth | Current user, employee, company, locations |
| POST | `/api/openroster/clock` | auth | Punch with `{type, offset_minutes?, lat?, lng?, client_id?, punched_at?}`; offline replay uses `client_id` + `punched_at` |
| POST | `/api/openroster/punches/correct` | manager | Correct a punch with `{punch, punched_at, type, reason}` |
| POST | `/api/openroster/schedule/auto` | manager | Auto-fill `{week_start, location?, offsets}` |
| POST | `/api/openroster/schedule/copy` | manager | Copy `{from_week, to_week, from_offsets, to_offsets}` into an empty week |
| POST | `/api/openroster/shift_templates/apply` | manager | Generate drafts from active templates `{week_start, offsets}` |
| POST | `/api/openroster/shifts/claim` | staff | Claim an open published shift `{shift}` |
| GET | `/api/openroster/swaps` | auth | List open/own/company swaps |
| POST | `/api/openroster/swaps` | staff | Offer own shift `{shift, note?}` |
| POST | `/api/openroster/swaps/accept` | staff | Accept `{swap}` |
| POST | `/api/openroster/swaps/status` | manager/owner | `{swap, status: approved|denied|cancelled}` |
| POST | `/api/openroster/timesheets/generate` | manager | Roll up `{period_start, period_end}` |
| POST | `/api/openroster/timesheets/approve` | manager | Bulk approve `{ids}` |
| POST | `/api/openroster/pay_periods/generate` | manager | Generate periods `{from, to}` |
| POST | `/api/openroster/payroll/preview` | manager | Preview `{period_start, period_end}` |
| POST | `/api/openroster/payroll/run` | manager | Create/update draft `{period_start, period_end}` |
| POST | `/api/openroster/payroll/status` | manager | `{run, status: approved|paid|voided, reason?}` |
| POST | `/api/openroster/notifications/read-all` | auth | Mark every unread notification for the caller as read |

## Examples

```bash
TOKEN=$(curl -s -X POST http://127.0.0.1:8097/api/collections/users/auth-with-password \
  -H 'Content-Type: application/json' \
  -d '{"identity":"manager@example.com","password":"..."}' | jq -r .token)

curl -s http://127.0.0.1:8097/api/openroster/bootstrap \
  -H "Authorization: $TOKEN" | jq
```

## Kiosk tablets

| Method | Path | Access | Purpose |
|---|---|---|---|
| GET | `/api/openroster/kiosk/devices` | manager | List paired devices (no token hashes) |
| POST | `/api/openroster/kiosk/devices` | manager | Create a device and one-time 6-digit pairing code |
| POST | `/api/openroster/kiosk/devices/revoke` | manager | Revoke a device token |
| POST | `/api/openroster/kiosk/pair` | public | Exchange a pairing code for a device token |
| GET | `/api/openroster/kiosk/roster` | device | Active employees at the device location + clock state |
| POST | `/api/openroster/kiosk/punch` | device | Employee punch with PIN; offline replay uses `offline:true` + `client_id` |
| POST | `/api/openroster/kiosk/employee-pin` | manager | Set/clear an employee's hashed kiosk PIN |
| GET | `/api/openroster/kiosk/manager-pin` | manager | Whether a manager override PIN is set (never the PIN) |
| POST | `/api/openroster/kiosk/manager-pin` | manager | Set/clear the manager override PIN `{pin}` (hashed server-side) |
| POST | `/api/openroster/kiosk/manager-pin/verify` | manager | Verify `{pin}`; five wrong tries lock for a minute |

Device routes require `X-Kiosk-Token`. Tokens are clock-only and scoped to one
company and location; see [`KIOSK.md`](KIOSK.md).

## Offline punches

A location with `geofence_meters > 0` requires browser coordinates for online punches; missing coordinates are rejected. Employees cannot switch to another location to dodge a fence. Queued offline punches are accepted without coordinates and marked `Geofence not verified.` in the note.

Queued punches replay through `POST /api/openroster/clock` with `client_id` and `punched_at`. `client_id` makes the call idempotent; a duplicate returns `{duplicate:true}`. `punched_at` is accepted only with `client_id`, must be within 72 hours, and is flagged `source=offline` plus an audit note. Geofence checks require coordinates and cannot run while the device is offline.

## Money and time

- Dates are stored UTC; clients display company-local time.
- Shift local wall times are stored in `local_date`, `local_start`, `local_end` for availability checks.
- Pay periods are generated from `companies.pay_frequency`; pay date defaults to period end + 5 days.
- Payroll is a preview/export tool, not a tax engine.

## Expiry reminders

`POST /api/openroster/reminders/run` (manager) scans certifications and documents inside the company reminder window and creates deduplicated in-app/email notifications. A daily cron runs the same job at 08:00.

## Certifications

`certifications` defines company-wide skills/licenses; `employee_certifications` links them to people with optional expiry. `positions.required_certifications` is enforced by auto-fill, shift assignment, templates and swaps.

## Time off and blackouts

`blackout_dates` is company-scoped and readable by authenticated staff; managers manage records. The month calendar (`/calendar`) combines leave, blackouts and scheduled-shift conflicts.

## Notifications

`notifications` is a normal PocketBase collection. Each record belongs to one `user`; list/view/update rules only expose the owner's records. `users.notification_prefs` stores `{ in_app: boolean, email: boolean }`. In-app delivery is always written for eligible events; email is opt-in and uses PocketBase mail settings. Server-generated notifications and email are English-only in the alpha (`ui_language` currently affects the web interface, not server messages).
