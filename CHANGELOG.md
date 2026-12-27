# Changelog

All notable changes to OpenRoster are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses
pre-1.0 prerelease versions while the payroll boundary remains alpha.

## [Unreleased]

### Added
- Schedule rebuilt around four views: **Day** (people by hour), **Week** and **2 weeks** (people by day) and **Month** (calendar). Phones get a day-by-day list and a compact month calendar.
- Drag a shift onto another person or the open row to reassign it, not only onto another day.
- Overnight shifts can be entered in the shift dialog; an end time before the start means the next day.
- Every dropdown is now one shared, keyboard-friendly control: lists of eight or more get a search box, and long lists draw only the rows in view.
- Rate changes ask for a start date and keep a history (`pay_rates`).
- Archiving asks for the last day worked. New **Casual** employment type.
- The dashboard lists swaps awaiting approval, and swaps show accepted ones first for managers.
- Punch corrections cover break start and break end; pay runs link to each pay stub; settings and setup offer every time zone.

### Changed
- The four-week schedule view is replaced by Month. Old links open the week view.
- Generated timesheets count only shifts that have ended. The time clock and dashboard leave breaks out of worked hours.
- Next.js 16.4.4 → 16.5.3 (security fix).

### Security
- New logins get a random temporary password instead of the public demo one, and everyone chooses their own at first sign-in. Accounts still using the demo password outside a demo workspace must change it.
- Archiving someone ends their session, blocks sign-in and clock-in, and opens their future shifts. The upgrade does the same for people already archived.

### Fixed
- **Pay:** approved hours of people who left were dropped from payroll, and salaries were not prorated to the last day.
- **Pay:** hours approved after a pay run was drafted were locked as paid without being on a pay stub. A draft that no longer matches must be created again, and hours can't be approved into a period whose run is already approved or paid.
- **Pay:** with monthly or semimonthly pay, a week crossing the period boundary was left out of both pay runs. Each run now pays the days inside its period. Runs already paid don't change: void and recreate one to pick up the days it missed.
- **Leave:** a starting balance, a balance edited on a profile and the **Adjust** button did not reach both the ledger and the balance, and leave beyond the balance left it unchanged. Balances now follow the ledger and can go below zero. The upgrade corrects existing ones.
- Reports and Timesheets costed past weeks at today's rate.
- **Pay:** a raise recalculated unpaid weeks already worked. Hours now keep the rate of their day.
- **Pay:** paid holidays added nothing to timesheets or payroll.
- **Pay:** timesheets stopped at 300 people and payroll at 500. Those limits are gone, along with the ones in auto-fill, copy week, forecast and kiosk.
- A second person without a login could not be added; a failed save left an unused login behind.
- Voiding a paid run from the Payroll page left its timesheets and pay period locked.
- **Pay:** evening work was counted twice when a clock-in and its shift fell on different UTC dates. Punches now count once, on the local day of the shift.
- **Pay:** a biweekly pay run used only one of a person's two weekly timesheets.
- **Pay:** leave spanning two weeks was paid in full in both, and unpaid leave was paid.
- Weekly overtime now respects a week that starts on Sunday.
- Auto-fill, Copy week and templates placed evening shifts on the wrong day or missed clashes; availability ignored the part of a shift after midnight.
- Typing in a dialog lost focus after each re-render; clearing a date crashed Reports and Forecast; the dashboard's Add shift link did nothing.
- People still clocked in from the day before showed as clocked out.
- Punches added for an earlier day were checked against the latest punch instead of the one before them.

Timesheets that were already submitted or approved are not recalculated. Regenerate open ones to pick up the pay fixes.

## [0.12.0-alpha] — 2026-12-15

### Security
- Kiosk PINs are now stored as salted, peppered, iterated HMAC-SHA-256 (`v2$2000$salt$digest`) instead of a bare SHA-256, with the pepper held outside the database (env or a generated file beside `pb_data`). Existing hashes keep working and upgrade on the next correct entry.
- Wrong-PIN lockouts, enforced server-side: 3 wrong PINs lock the employee out for 10 seconds, escalating to 30 s / 5 min / 15 min / 30 min; 20 wrong PINs lock the tablet, and only a manager can clear it. Pairing codes are capped per client address.
- Offline (queued) punches now require the employee PIN and are verified on sync; they were previously accepted with no PIN check and up to 72 hours of backdating. The backdate window is 12 hours and queued punches are noted as `PIN verified on sync`.
- New kiosk PIN policy: repeated digits, runs, short patterns, the employee's own phone number or dates on file, and PINs already used by another employee in the company are refused.
- Every kiosk PIN attempt is recorded in the new `kiosk_auth_events` collection (employee, tablet, hashed client address, timestamp) for manager review.
- Manager override PINs are stored as salted, peppered hashes and verified server-side; `kiosk_pins` is no longer readable by managers directly, legacy plaintext rows upgrade on next verification, and five wrong tries pause verification for a minute.

### Added
- `POST /api/openroster/kiosk/reset-lock` for managers, and an **Unlock** action per tablet in Settings → Kiosk mode.
- Manager-visible rejection banner on the kiosk for queued punches that could not be verified.

### Changed
- Kiosk surface redesign: dark clock rail, warm roster canvas, paired-device identity, live working / break / queued metrics, richer employee cards, centered pairing / action / PIN panels, and clearer status and feedback states.
- Kiosk keypad: PIN dots grow with the PIN instead of always showing four, wrong PINs shake the pad, the keypad disables itself during a lockout with a countdown, and every key answers with a haptic buzz or a click.
- Demo seed gives each employee their own non-obvious kiosk PIN and prints the list.

## [0.11.0-alpha] — 2026-11-09

### Added
- Standalone `/kiosk` PWA for paired tablets: pairing codes, device tokens, location-scoped roster, employee PIN keypad, large touch targets, idle reset, wake lock and fullscreen.
- Manager Settings pairing/revocation list with last-seen timestamps.
- Hashed employee kiosk PINs set in the person editor.
- Kiosk offline queue with idempotent replay; offline punches are marked `PIN not verified` for manager review.
- Dedicated kiosk manifest and `/docs/KIOSK.md` native-prep contract.

### Security
- Device tokens are clock-only, scoped to one company/location, and revocable.
- Kiosk pair codes expire after 10 minutes.

## [0.10.0-alpha] — 2026-11-04

### Security
- Geofenced locations require coordinates for online punches; offline punches are marked unverified.
- Open-shift claim, swap-accept and first-run setup re-check state inside transactions.
- Caddy example ships HSTS, nosniff, frame denial, referrer and permissions policies, and a framing/base/form CSP.
- Backups are created with mode 600.
- `main` is protected with required CI checks and review.

### Changed
- Public-release governance: Contributor Covenant, CHANGELOG, Dependabot, SECURITY supported versions, release checklist.
- Production dependency audit gate added to CI; dev-only minimatch/ESLint findings documented.
- Package metadata moved to 0.10.0 / MIT.

## [0.9.0-alpha] — 2026-11-04

### Added
- Schedule day / week / 2-week / 4-week / month views with week rows and calendar grid.
- Shift context menu: copy, paste, repeat next week, repeat next 4 weeks, delete.
- Drag-to-move shifts between days with drop highlighting.
- Auto-fill and Publish confirmations with counts and previews; undoable delete.
- Visible shift action buttons, add slots on populated days, sticky mobile day headers.
- URL state for schedule view, week, and layout.

### Fixed
- Schedule color legend now follows departments; open shifts use a neutral rail.
- Data type floor and contrast on schedule cards; timeline labels anchor to start time.
- Menu focus, arrow keys, Escape restore, aria-expanded and tablist semantics.
- Missing English i18n keys surfaced by the schedule re-critique.

### Security
- Fenced locations require coordinates for online punches; offline punches are marked unverified.
- Claim, swap-accept and first-run setup re-check state inside transactions.

## [0.8.0-alpha] — 2026-11-04

### Added
- Demand forecast alpha: weekly covers, recommended headcount/hours/cost with per-day explanations and draft-only shift creation.
- Versioned payroll JSON export and documented CSV contract.
- English/Spanish i18n foundation with company language setting.
- PWA install, service worker shell, and offline punch queue.

### Fixed
- Voiding a paid pay run reverts paid timesheets and reverses PTO accruals.
- Root `.env.example`; consistent `NEXT_PUBLIC_PB_URL` across local and Docker.
- Actionable banner when PocketBase is unreachable.

## [0.7.0-alpha] — 2026-11-03

### Changed
- Schedule calendar layout: labelled week rows for 2/4-week views, weekday header and dimmed adjacent-month days for month.
- Bounded schedule rendering with per-day caps and “view day” drill-down; day-grouping map and slower realtime refetch.

## [0.6.0-alpha] — 2026-11-03

### Added
- Installable PWA, offline punch queue with idempotent replay, and offline fallback page.
- CSV exports for punches, pay stubs, and audit activity.
- Retention policy and purge tooling for notifications, audit entries, and archived-employee documents.
- Richer reports: date ranges, variance, overtime forecast, PTO liability, labor by location.

### Changed
- Production containers run non-root with healthchecks and resource limits.
- Accessibility pass: focus trap/restore, skip link, keyboard tabs, labeled fields, reduced motion.

## [0.5.0-alpha] — 2026-11-03

### Added
- Printable pay stubs, company locale, break punches, rounding, kiosk PIN, DST tests.
- Notifications, shift swaps, copy week, shift templates, labor budget, time-off calendar, certifications, expiry reminders.
- PocketBase type generation, monitoring hook, and richer operations docs.

## [0.1.0-alpha] — 2026-11-03

### Added
- First public alpha: setup wizard, schedule, time clock, timesheets, time off, people, payroll preview, reports, settings.
