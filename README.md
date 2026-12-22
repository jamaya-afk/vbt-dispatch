# VBT Dispatch

Clean rebuild — focused on the essentials.

## What it does

- **Manager** creates POs, assigns drivers, sees today's board, approves submitted loads, marks loads as billed
- **Drivers** see their assigned trips with PO/customer/material info, follow guided flow: Start Trip → Arrived at Pickup → Upload Ticket Photo → Customer Signature → Complete Delivery
- **A delivered load is a completed trip.** The delivered count on a load is
  derived from its completed trips and can never be typed in: "Stop early"
  submits exactly the trips completed so far, a load whose count disagrees
  with its trips cannot be approved (reject or void it), and Ready to Bill and
  vendor costing refuse to price it.
- All steps auto-capture GPS + timestamps
- Loads must have ticket photo + signature before delivery is allowed
- Approved loads are locked and immutable
- Archive billed loads into the database's history with one click

## Users and sign-in

Office: `joshua`, `oscar`, `perla`. Drivers: `beryle`, `matthew`, `rigo`,
`leonardo`, `carlos`, plus anyone added on Drivers & Trucks.

No password is written here. A fresh install seeds each login with the
password in `<NAME>_PASS` (e.g. `OSCAR_PASS`) or, when that is unset, a
built-in default that is in the source and therefore **public**.

- **A login on a published default is NOT SET UP and cannot sign in** (in
  production). The default opens nothing — no session, not even the
  change-password page — so nobody can claim an account by being the first to
  sign in with a password that is in the source. A session opened with a
  default before this rule ends at the next deploy.
- **Every login gets its first password from the owner or an admin, never from
  the source.** Two ways, both tested:
  1. *Service variables.* Set `<NAME>_PASS` (8+ characters, private) for a
     login that is not set up — e.g. `JOSHUA_PASS` — and redeploy. That value
     opens the login once.
  2. *Admin reset.* Drivers & Trucks → Logins (admin only) lists every login as
     not set up / temporary / set, and **Reset sign-in** issues a random
     temporary password, shown once, and ends that person's sessions.
- **A password someone else set is temporary.** A set-up value, an admin reset
  and an office-set driver password all open only the change-password page;
  the person chooses their own (8+ characters, not a default, not containing
  the username) before anything else works. The flag is stored, so it survives
  a restart.
- **A first production start on an empty database** gives each login without
  `<NAME>_PASS` a random set-up password printed once in the boot log.
- If every admin is not set up, the boot log says so and names the variables
  to set; it never opens a door.
- **Admin and manager are different.** Both run the day (POs, assignment,
  approval, billing). Only an admin restores a backup, connects or disconnects
  QuickBooks, sets the default rates, clears a held truck, or lists and resets
  logins. All three seed office logins are admins.
- **Anyone can change their own password**: *Change password* beside *Sign out*
  (`/change-password`). The change is in the audit log.
- **A revoked login stops on its next request**, not when its seven-day cookie
  runs out: a new password (the user's own or one the office set) signs out the
  user's other devices; disabling or removing a driver signs out the phone.
  The stored session rows are deleted, so a restart does not bring them back.
- **A signed-out call is 401, not 403** — on office routes too, so an office screen whose session ended returns to the login form instead of saying "Office access required".
- **A signed-out API call is told so** (`401 session_expired`, JSON) and the
  screen says "You were signed out" and returns to the login form, instead of
  a tap that does nothing. Pages still redirect to the login form.
- Signing in issues a new session id; responses refuse framing by other sites
  and content sniffing, and production asks for https only.
- **`/healthz` in production** answers the verdict only (ok / degraded, database
  reachable, store loaded). The full report — recent errors, store size,
  integration state — needs an office session or the `X-Health-Token` header
  matching `HEALTH_TOKEN`.

## Setup (Railway)

1. Add a Postgres database to your project (+ New → Database → PostgreSQL)
2. Reference `DATABASE_URL` from Postgres → your app's variables
3. Deploy — data persists forever

## The office day

- **Dispatch** is the one board. Every status on it comes from the server
  (`/api/today`), computed once with the same rule that refuses a conflicting
  assignment: loads Unassigned → Assigned → In Progress → Awaiting Approval →
  Ready to Bill → Completed; drivers Available / Assigned / In progress / Done /
  Off; trucks Available / Assigned / In progress / In shop. The attention row
  (unassigned, in progress, awaiting approval, ready to bill with its amount,
  missing information, conflicts, carried over, free trucks and drivers) is
  actionable: each tile filters the board or opens the screen that works it.
- **Calendar** is the planning view beside the board: scheduled work by day,
  week or month, with a date picker. Every item is the board's own row
  (customer, job, PO, pickup yard, jobsite, driver, truck, load count,
  status) read from the load's `deliveryDate`, so an Edit PO date change
  moves it at once and there is no second schedule to drift. Archived loads
  stay on their dates, flagged. An item opens the same Load Details and Edit
  PO; "Open this day on Dispatch" hands the day to the board. Telemetry is
  not shown on the calendar and never moves a date.
- **Quick Assign** is Driver → Truck → Yard → (Trailer) → Confirm, from a card
  or by dragging a load onto a driver. A conflict (driver mid-haul elsewhere,
  truck or trailer on another driver's load) is shown in the app with Cancel
  or go ahead; a go-ahead is written to the audit log with its reason. Picking
  a driver suggests his usual truck when it is free today; nothing is written
  until Confirm. A sheet opened before another dispatcher changed the same
  field is refused at Confirm ("This load changed while the sheet was open",
  409) and reopens on the current state — the older choice never overwrites
  the newer one unseen; fields the sheet did not touch still merge. Edit PO
  works the same way (409 `stale_po`).
- **Approve** confirms five facts before a load locks: Driver, Truck, Pickup
  yard, Ticket, Delivery. A ⚠ item can be approved anyway, and what was
  missing stays on the load and in the audit log for billing to see.
- **Edit PO** changes the order; the work follows only where it is still
  operational. The rules are in [PO-EDITING.md](PO-EDITING.md). "Add a load"
  puts more work on the same order with the same checks as the New PO form.
- **Every change to a load goes through its own operation.** The generic load
  update (`PUT /api/loads/:id`) accepts only notes, the planned count while the
  load is still operational, and the ticket photo and signature. Driver, truck,
  trailer and yard change through Quick Assign; the date through Move Date or
  Edit PO; the delivered count, trips and stamps through the driver's trip
  steps; approval, billing, void and their bookkeeping through their own
  actions; prices are set at creation. Anything else is refused by name, with
  the operation to use, and nothing is written.
- **Billing** reads Submitted → Approved → Ready to Bill → Billed → Archived.
  Ready to Bill prices each load with the invoice engine. Manual billing asks
  for the outside invoice reference; its undo is Unbill in History, with a
  reason. A load billed through QuickBooks is released only by voiding its
  batch. Unarchive brings an archive batch back exactly as it was.
- **A failed save leaves nothing behind.** If the database refuses a write,
  the store rolls back to what is on disk and the caller is told; mutating
  requests run one at a time so a rollback never takes another change with it.
  The lock is held until the handler has finished its work and answered, not
  until the connection closes: a phone that drops mid-save keeps the next
  write waiting until that save has settled.
- **A restore is all or nothing.** An admin can restore `store_prev` (before
  the last save), `store_boot` (when the process started) or
  `store_before_restore` (what the last restore replaced, so a restore is
  undoable). The backup is checked before anything is written; the current row
  is set aside and the backup installed in one transaction; only then does
  memory follow, and the restored state becomes the point a later failed save
  rolls back to. A restore waits its turn behind any save in flight, is refused
  while a QuickBooks send is running, and if it fails nothing has changed.
- **A read describes committed state.** Reads never save, and a read that
  arrives while a write is being saved waits for that write to settle (a few
  milliseconds), so it never shows a value that may yet roll back. The browser
  applies answers in the order it asked for them: a slow, older answer that
  lands after a newer one is dropped.
- **An id is never handed out twice.** Load ids and auto PO numbers come from
  counters that travel with the data, and from high-water marks kept outside
  it (the `id_high_water` row, `data-ids.json` in file mode) that are never
  rolled back, rotated or restored. A new id is always past the highest ever
  issued: after a restart, after restoring an older backup, after a save that
  failed. Every other id is time-based and checked against what is on record.
- **Every screen reads one state, and a stale screen changes only what it
  touched.** Dispatch and the Calendar are built from one row rule on the
  server (a rejected load is its own bucket on both); "Ready to Bill" is one
  rule shared by the strip, the Dispatch tile, the reports and the refresh
  fingerprint (a load on an unsent batch counts nowhere). The office poll
  repaints whichever screen is open — Approvals, Purchase Orders, Ready to
  Bill, History — not only Dispatch. Quick Assign, the customer form, the
  fleet rows, the yard edit and Edit PO send only the fields the person changed, so two
  dispatchers editing the same record from two tabs cannot revert each
  other's unrelated fields; Quick Assign and Edit PO also send what the form
  showed for each field they change (`base`), so the same field changed by
  both is refused for the later form, never merged over (409
  `stale_assignment` / `stale_po`); and every action is revalidated on the server against the current
  record (locked, already approved, archived, deleted, truck already on
  another load), so a stale tab can never bypass a rule by acting on old
  information.
- **A QuickBooks answer always lands on the record.** The QuickBooks routes
  work outside the write lock (they talk to QuickBooks for seconds). The batch
  or bill they work on, its loads and the connection are pinned for that
  request, so another request's failed save — which rolls the store back —
  can no longer leave the send writing onto orphans (a batch stuck "syncing"
  while the response said "sent"). A send whose first save is refused puts
  the batch back instead of leaving it "syncing"; the notification log's
  background save never rolls anything back; a refused manual bill or
  customer update changes nothing; a PO keeps its invoice fields and cannot
  be deleted while its billed loads sit in the archive; a voided load whose
  PO is archived waits for that history to come back before it is unvoided.
- **The fleet, the roster and the logins are the office's.** Seed trucks,
  drivers and logins are planted once, onto an empty fleet, an empty roster
  and a users table with no logins; a truck, driver or login the office
  removed stays removed across restarts and deploys. Every form that refuses
  a change (fleet, notification settings, costing, a PO with a duplicate
  number, a driver's submission with a count that disagrees) refuses before
  it changes anything, so a 400 never leaves a half-applied record behind.
- **Unfinished work holds its driver and truck.** A trip started yesterday
  and left open, or a load half delivered, keeps its driver and truck busy on
  today's board and in the conflict check ("unfinished since <date>"); the
  Carried Over tile shows it and the office moves it to today or closes it.
  A load whose every trip was delivered after midnight stays on the driver's
  Today (badged with its day) for the 20-hour workday window so he signs and
  submits it himself; after that it is the office's, like other leftovers.
  Start day offers the truck the office dispatched the driver's loads on today
  (marked "today's load"), his usual truck otherwise; an arrival names a yard
  the office knows; the signature time is the server's.
  The live-refresh version carries the operating date, so a screen left open
  across midnight repaints onto the new day.
  Dispatch uses the Calendar's words (Approved / Billed); a load on a billing
  batch says so; Load Details names the truck and reads the status in words;
  Edit PO lists the PO's voided loads so a void can be undone; Material Costs
  calls a default rate an estimate. On the phone, Stop early first asks for
  the photo and the signature it needs, a load sent back can redo both, and a
  tap that gets no answer says so.
- **A trip under way is the driver's wherever the calendar put it; a
  cancelled load takes no more work.** A load with a trip under way (started
  within the 20 hours a workday stays active) stays on the driver's phone
  (badged FROM <date>) and holds its driver and truck on today's board even
  when it is dated yesterday or was moved to tomorrow mid-haul; an older open
  trip, a load merely assigned or one paused on an earlier day stays the
  office's to move or close. A voided load refuses the driver's taps, Approve,
  Reject and Mark Billed. Stop early is offered on every in-progress step
  before the jobsite; a rejected partial load can redo its photo and
  signature. Two open trips are allowed and change no count. Freight hours
  whose first load was voided are not priceable (never a $0 invoice); a
  default customer rate is called one on Ready to Bill and the preview;
  Dispatch has a Rejected tile; Load Details names the batch, the approver,
  handovers and the void, and offers Void wherever Delete is refused.
- **The money trace.** One engine prices Ready to Bill, the preview, the
  batch, the invoice, the vendor bill, Material Costs and Profitability from
  completed trips only. An explicit customer price is fixed when the load is
  made; a default is a placeholder resolved live until the batch freezes the
  line, so adding the customer's price later bills the approved load at it.
  The approval card shows the amount, the rate (and whether it is a default),
  and the vendor cost; a $0 amount is a ⚠ to acknowledge. A load on a vendor
  bill is voided through the bill, never around it; the bill fixes the rate it
  pays onto the trips; a yard that hauled anything is not deleted; a price is
  a number of 0 or more; Profitability names its estimates. A batch freezes
  the rate and the billing basis it priced on, so a later change to either
  never re-prices a sent invoice on screen; the signed POD and every
  completed trip's ticket image travel with the invoice to QuickBooks. A
  batch remembers which customer master it was made for, so a rename before
  the send still reaches the QuickBooks customer VBT already resolved.
- **The end of the day is one list.** The End of day tile on Dispatch (and
  `/api/day-review`) sorts every load of the day — plus unfinished work from
  earlier days — into clean, still open, needs attention or blocked, by the
  rules the screens already apply, each with its reasons in words and its next
  step, and reads the day back in sentences (deliveries against approval and
  billing, default rates, batches to reconcile, open work). A load waiting for
  the office's approval is open work, not clean ("completed — waiting for
  approval — approve it"); a load whose every trip is delivered but not
  submitted says so; work carried from earlier days is listed with its day
  and reconciled apart from the day's own deliveries. It reads and
  changes nothing; Details opens the load. On the phone the planned outside
  yard is one tap ("Arrived at Vulcan"), with "picked up somewhere else?" one
  link away.
- **Locations and prices are records, reused.** A yard has a name, a street
  address, a city, a confirmed pin and a Linxup geofence; a new yard that looks
  like an existing one is a "possible existing yard" to confirm, never a
  silent second record; an unknown or inactive yard cannot be put on an order.
  A customer's jobsites are its past PO addresses: the New PO form offers them
  (and offers one back when it is typed by hand), and the same address carries
  its confirmed pin. Once any load on an order has delivered work, the order's
  jobsite and customer are frozen — a new address is a new PO. A voided vendor
  bill or invoice batch gives the rates it fixed back to the list; a sent one
  is the price history the price forms suggest from ("Last paid $X on DATE ·
  Use"), never apply. Evidence trusts confirmed pins only; a geofence Linxup
  deleted names its yard's mapping stale instead of changing the yard.
- **Linxup beside VBT.** With `LINXUP_WEBHOOK_TOKEN` set, Linxup's Push API
  posts truck positions to `/api/linxup/position` (and device status/update
  messages to their own paths). A truck is linked to a tracker by id on
  Drivers & Trucks; the board and the Fleet Map then show the truck's own
  state (Moving / Idling / Stopped / At place / Stale / Offline) next to
  VBT's, with the source named ("Linxup GPS" vs "Phone GPS"). Linxup's driver
  is shown as information; a disagreement with VBT's assignment is an
  attention item, never a reassignment. Telemetry lives in its own tables
  (`linxup_*`), never in the dispatch store. See `LINXUP-INTEGRATION.md`.
- **Linxup as evidence.** Geofence visits, stops, Linxup vehicle trips
  (ignition cycles, not VBT trips) and usage hours are kept by event time and
  read beside each VBT load: Load Details shows a LINXUP TELEMETRY section
  (what the truck did at the yard and near the jobsite, its activity, and a
  timeline with the driver's taps between Linxup's entries, every line naming
  its source); the approval dialog gets one evidence line per trip; the board
  shows the truck's last geofence. A yard is mapped to its Linxup geofence on
  Vendors (a name match is only suggested). Disagreements — driver, pickup,
  jobsite, location — are attention items. Telemetry never completes, arrives,
  approves, assigns or bills anything.

## Weekly schedule

The office's week on one screen: drivers across, days down (`schedule.js`,
`public/schedule.js`). **It is not a second schedule.** Each card is a load on
Dispatch, the phones, approval and billing, read by its date, driver and truck.

- **An order is what a job owes** ("15 loads of fill sand"), however many
  drivers haul it. Delivered = completed trips of its loads + loads an outside
  hauler did + loads delivered before the app. Owed = ordered − delivered.
- **A driver's count is his share, not a limit.** Blank shares split evenly
  and re-split when a driver is added or taken off. While the job owes loads he
  can haul another; trips already out count, so two drivers never go for the
  same last load. What he does not haul goes back to the job, and his
  submission is not "incomplete".
- **Still owed** lists loads on no day. One button puts them on today (or the
  week shown) with the drivers and trucks each job had last. A job that never
  had a driver is named, not guessed.
- **The job code is the PO number**; more loads under a code go on the same PO.
  The same code at another address is another job and gets `CODE (2)`.
- **The office's number** (3083, 3084 …) belongs to the day, covers every
  customer that day, and is stamped on that day's loads until they are
  submitted.
- **Outside haulers** have no phone here: the office records their count, with
  who and when. **Those loads count on the job but do not reach Ready to Bill;
  bill them by hand.**
- **Import Excel** reads the dispatch workbook, shows every job to correct and
  tick, then saves all of it or nothing. Past days create no loads or trips,
  only the delivered count from the sheet. The same job is not imported twice.
- Site, lots, superintendent (tap to call) and note show on the driver's phone.
- A held truck is refused here too. Started work cannot be dragged. A change
  made on an outdated screen is refused, never merged.
- Edit PO does not move the dates of a scheduled job, and its PO stays live
  after its loads are archived.

## Vehicle inspection, holds and clearance

**Not a statement of regulatory compliance.** The workflow below was built
against 13 CCR §1215 and §1234, 49 CFR §396.11 and FMCSA guidance as a
reference; whether it satisfies the carrier's obligations for its vehicle
classes is for the carrier's compliance adviser to confirm (PAPERWORK.md §10).

Two different records, never confused:

- **Pre-trip inspection — before a truck is driven.** At Start day, and again
  for the replacement truck at every truck change (the change is refused
  without it). Fifteen items, each answered OK or Defect by the driver; nothing
  is pre-selected; signed. The record names the truck and the trailer attached.
- **End-of-day vehicle report — at the completion of the day's work.** End day
  asks, for every vehicle driven that day, either an explicit "no defects found
  or reported today" or the defects, with one signature. Defects reported at
  the pre-trip the same day are part of that vehicle's report. A day the
  office had to close has no such report: none is invented, and the review and
  the printed report say so.

The checklist says why each item is asked: **required** (the components the
regulations list: service brakes and trailer brake connections, parking brake,
steering, lights and reflectors, tires, horn, windshield wipers, mirrors,
coupling devices, wheels and rims, emergency equipment), **company** (on
Valley Best's own Daily Log: oil and water, insurance and registration) or
**reminder** (fluid leaks, trailer and tarp).

- **Blocking defects hold the truck** — Brakes, Trailer brake connections,
  Parking brake, Steering, Tires and wheels, Coupling / fifth wheel — whatever
  the driver declares, at the pre-trip or at the end of the day. For any other
  defect he states whether the truck is safe to drive; "not safe" holds it too.
- **A held truck cannot be dispatched**: no Start day, truck change, Quick
  Assign, new PO or added load on it (`force` does not override a hold), no
  driver put on a load that sits on it, and no trip starts on such a load.
- **Clearance is recorded by an admin**: the decision, the person responsible,
  the repair. A blocking defect clears only by a repair.
- **Nothing is overwritten**: the inspection and the report stay as the driver
  made them; closing, reopening (with a reason) and closing again are appended.
- **The next driver** is shown the truck's open defect reports (and must
  acknowledge them) and its last end-of-day report; both are recorded on his
  own pre-trip.
- **Retrieval and retention**: `GET /api/dvir?from&to&truckId&driverId` lists
  every report; `GET /api/shifts/:id/dvir` prints one page per vehicle (Today →
  Drivers' day → Inspection report). Reports live with the dispatch data and
  nothing prunes them, so they are retrievable for as long as the data is.
- API: `GET /api/defect-reports`, `POST /api/defect-reports/:id/resolve`,
  `POST /api/defect-reports/:id/reopen`.

## Pre-loads

A truck loaded today for delivery on a later day is a **pre-load**, not an
unfinished delivery. At End day the driver ticks the loaded-and-not-delivered
trips that are pre-loads. From then on: the Daily Log of the day it was loaded
shows "Pre-load — loaded for a later day" (listed, not counted, no exception),
the end-of-day review lists it as a note, the load stays the driver's over a
night or a weekend, and the delivery is counted on the day it is delivered
("Completed (pre-loaded *date*)"). The day that loaded it never changes when
the delivery happens, so a signed Daily Log stays signed.

## Billing basis

A per-ton price needs a billing basis, and it is never assumed in silence:

- **Planned quantity** — the per-load rule (25 t per load by default).
- **Scale-ticket quantity** — the net tons on the tickets of delivered trips.
- **Other, contract-defined** — the app does not compute it: the load reads as
  not priceable, with the contract note, and is billed by hand.

Set on the customer (Customers → edit; who set it and when are kept) or on one
order (`PUT /api/pos/:id/billing-basis`, with a reason; overrides the
customer). Until someone sets it, a customer reads **not set — planned tons
assumed**, and Load Details, the end-of-day review and the invoice packet say
so. The basis, its source and whether it had been confirmed are **frozen into
the batch** with the lines; a later change to the customer or the order
changes nothing on a batch (the order's basis is refused once a load is
batched). The packet prints billed tons beside scale-ticket tons and their
difference; the billed amount is the batch's frozen amount.

## Documents from the records

Every document is read from dispatch when it is opened; nothing is typed for a
document, so it cannot disagree with the board. One document per record — a
reprint is the same document, with a record-version stamp.

- **Freight Bill** `FB-<segment>`: trips, tickets, tons, odometers, hours,
  lunch, fuel, the driver's Daily Log signature, a quantity table per load and
  any exceptions. FINAL only when the freight is locked.
- **Delivery ticket / POD** `DT-<load>` (Load Details → Delivery ticket): trips
  with scale tickets, the customer's signature, every ticket photo. No prices.
  FINAL once approved; gaps the approver accepted stay printed.
- **Packets**: per freight (Freight Bill + delivery tickets) and per billing
  batch (the frozen invoice lines + delivery tickets) — Billing Batches →
  Packet.

### Issued documents are not rewritten

A delivery ticket is **issued** when its load is approved; a Freight Bill when
its freight locks. The page is kept then, word for word, with who issued it,
when, and a fingerprint. Afterwards, if anything it prints changes (a customer
renamed, a jobsite or yard edited, a load voided), opening the document shows
the **issued** page with a notice that the record has changed; `?current=1`
shows the record as it reads now, marked as not the issued document. A new
issue happens only through the record's own audited path, and every issue is
listed. The signed Daily Log works the same way (`?signed=1`), and a billing
batch's lines and basis are frozen on the batch.

### Sample documents

`bash sample-documents.sh [dir]` enters a realistic day through the same API
the phone and the office use (the Cornelio packet of 14 Sep 2026: Truck #3,
trailer 3B, four Vulcan loads to North Fork, a pea-gravel pre-load, 75 gal of
fuel, 85,558 → 85,868) and saves the Daily Log, Freight Bill, delivery tickets
and both packets as PDF and PNG for a person to inspect. `TICKET_DIR` may point
at real scale-ticket photos (`ticket-1.jpg` …).

## End of day, including paperwork

The End of day review also lists each driver's day: Daily Log unsigned or
changed since signed, day never ended, trips with no day started, miles or
hours that cannot be computed or look wrong, freight left open, and open
vehicle defects. Each item says why and what to do, and can be resolved at its
source or acknowledged with a note (audited, undoable). An acknowledgment
changes no record. See PAPERWORK.md §8.

## The Daily Log Book (paperwork P1)

The paper Daily Log Book is generated, one per driver per operating day, from
what the app already recorded; nobody retypes the day.

| Paper field | Comes from |
|---|---|
| Driver, Truck, Trailer, Date (with weekday) | the driver's Start day (the shift) |
| Time start / Time end / Total time | Start day and End day stamps, minus the breaks the driver tapped |
| Rows: Invoice # / PO, Material, Start location, Destination, OD start, OD end, Miles, Loads | the day's odometer legs and freight segments: start of day → first yard, each freight (origin yard → jobsite, loads = its completed trips, PO and material from its loads), the gaps between, last reading → end of day; a truck change ends one leg and starts the next |
| Miles today | the legs' start → end readings, each reading counted once; billable and non-billable shown beside |
| Trips table (one row per load hauled) | each trip: PO, customer, material, actual yard (or the planned yard marked *planned*), destination, ticket number and net tons, start / loaded / delivered times, status |
| Condition checklist | the pre-trip inspection recorded at Start day: satisfactory → every item X; not satisfactory → the named defects marked, the rest left blank; no record → all blank and flagged |
| Comments / Repairs | inspection defects and remarks, truck changes, odometer-below-last confirmations, office closures |
| Fuel purchase location and gallons | **new input**: the driver adds fuel purchases on the phone (gallons, yard or typed place, optional receipt photo); the office can add or remove one with a reason |
| Signature and date | **new input**: the driver signs the finished log on the phone; the time is the server's |

Rules the generator keeps:

- **Only completed trips are loads.** A started or loaded trip is listed, flagged, and not counted; its ticket tons are not added.
- **Miles only from valid readings.** A missing reading prints as missing; a reading lower than the one before is kept, shown and flagged, and the day's total is withheld rather than guessed. Nothing is inferred from maps or planned routes.
- **Nothing fabricated.** No day started → the log says so, lists the trips that ran with no day open as exceptions, and cannot be signed. No inspection → blank checklist. No fuel → "No fuel purchase recorded".
- **Midnight.** A day keeps its trips until it is ended: a trip run after midnight inside a day started yesterday is on yesterday's log.
- **Signing.** Driver only, own log, once the day is ended and its freight closed. The server stamps the time and stores exactly what was signed with a hash. Any later change to a source (a trip, a ticket, fuel, a PO address, a customer name) makes the live log read **changed since signed**, names the changed sections, and asks the driver to sign again; the signed version stays available (`?signed=1`) and the earlier signatures are kept in history. Master-data edits never silently rewrite a signed record.

Where it is:

- **Phone**: the day card offers *Daily Log* while the day is open, *Review & sign Daily Log* once it is ended, and *Daily Logs* (earlier days) before a day starts. The review screen shows the log, flags what needs attention, takes fuel purchases and the signature, and links *Print / save as PDF*.
- **Office**: Today → Drivers' day → *Daily Log Book* (signed / unsigned shown on the button) opens the printable page by driver and date; *Add fuel for driver…* records fuel with a reason; *Shift detail* is the older per-shift page.
- **API**: `GET /api/daily-log?driverId&date`, `GET /api/daily-log/recent`, `GET /api/daily-log/print?driverId&date[&signed=1]`, `POST /api/shifts/:id/fuel`, `DELETE /api/shifts/:id/fuel/:fuelId` (reason), `POST /api/daily-log/sign` (driver). The log is derived on every read; only the fuel entries and the sign-off (with its snapshot) are stored, on the shift.

## Files

- `server.js` — backend (Express, one in-memory store persisted as one Postgres row)
- `qb.js` — QuickBooks Online client
- `public/index.html` — frontend (single page app)
- `public/logo.png` — VBC logo
- `ASSESSMENT.md` — current state, roadmap and status; `PO-EDITING.md` — PO editing rules; `SPEC.md` — master specification and rules

## Tests

The first five run one at a time (they share `data.json` and stop any running
server):

```
npm test                      # bash test-e2e.sh — API end to end (port 4600)
PORT=4630 VBT_TEST_HOOKS=1 node server.js &   # then:
node test-browser.js          # headless Chromium, office and driver screens
npm run test:scenario         # a five-truck day, start to billing to restart
npm run test:auth             # bash test-auth.sh — sign-in safety (port 4640; adds a Postgres pass when PG 16 is installed)
npm run test:paperwork        # bash test-paperwork.sh — inspection, holds and clearance, end-of-day review, documents (port 4660)
npm run test:schedule         # node test-schedule.js — weekly schedule and Excel import (port 4690, own copy)
node test-schedule-browser.js # the schedule screen and the driver's card in Chromium (port 4691, own copy)
```

## Data

Postgres (the Railway Postgres service, via `DATABASE_URL`) is the single
source of truth for every operational record: POs, loads, trips, drivers,
trucks, trailers, vendors and yards, saved coordinates, GPS points, approvals,
billing batches, QuickBooks sync history, void/audit history and customers.
Supabase Storage holds ticket and signature photos only. There is no
spreadsheet export or sync; archiving billed loads moves them into the
database's history where reports still read them.

Field records follow the paperwork: a **load** is one driver's assignment on
a PO (material, planned count, truck, trailer); each **trip** is one physical
delivery and carries its own **ticket**, captured once when the driver taps
Loaded at the yard (supplier scale ticket with net tons and photo, or a VBT
internal ticket). Ticket numbers are unique across every trip on every load,
live or archived. A load reports **planned tons** (quantity-per-load rule,
25 t by default) and **actual tons** (sum of the ticket tons of its
*completed* trips) side by side; invoices use planned unless the customer's
billing basis is set to "actual", and an actual-basis load with a delivered
trip that has no ticket tons is never priced silently. A ticket is proof of
loading, not of delivery: a trip that was loaded and ticketed but never
completed stays on the record as an open ticket, is shown at approval and in
Load Details, and contributes nothing to the actual tons, the invoice or the
freight segment total.

Above the load sit the driver's day and the billable window:
**Shift → Freight Segment → Load → Trip.** A **shift** is one driver's whole
day (truck, trailer, start/end odometer, breaks, truck changes, pre-trip
inspection); daily miles come from its odometer legs, one per vehicle. A
**freight segment** is one continuous customer-billable operation, opened at
the first pickup for a customer and jobsite with a single odometer reading and
closed only by an explicit "Finish freight" (never by a delivery); it holds
one or more loads and their trips, and its miles and hours are counted once,
never split across loads. VBT yard → pickup yard repositioning is outside
every segment. Billable miles are the segment's, daily miles the shift's, and
non-billable miles the remainder, always derived. Ton customers bill from
trip tickets; hour and mile customers bill from closed segments. A segment
locks when all its loads are approved; corrections go through the existing
void path. The Daily Log and Freight Bill are print pages rendered from these
records on request, marked DRAFT until final.

## QuickBooks Online Integration

Approved loads can be batched and sent to QuickBooks as customer invoices
(receivables) and vendor bills (payables). Loads only enter QuickBooks after
admin approval AND an explicit "Send to QuickBooks" click; nothing is synced
automatically.

### Workflow

1. Driver completes load → manager approves → load is locked and lands in **Ready to Bill**.
2. In **Ready to Bill**, filter by month / customer / city / PO / material / driver, select approved loads.
3. Click **Preview Invoice** to see how loads will be grouped (one invoice per customer + PO + jobsite).
4. Click **Send to QuickBooks**. The app:
   - Finds or creates the customer in QuickBooks.
   - Creates one invoice per group, with line items grouped by material.
   - Includes PO number, jobsite, delivery date range, and internal batch ID in the memo.
   - Saves the QuickBooks invoice ID + number back into our database.
   - Attaches ticket photos and customer signatures to the QuickBooks invoice.
   - Marks the loads `sent_to_quickbooks` so they cannot be re-billed.
5. View, retry failed sends, or void batches in **Ready to Bill → Billing Batches**.

Approved/sent loads are locked from deletion. Mistakes use **Void** (which
reverses the local lock and optionally voids the invoice in QB) — never delete.

### Three outcomes of a send, never two

A create request to QuickBooks ends in one of three states, for invoice
batches and vendor bills alike:

- **Sent** — QuickBooks confirmed the document; its id is recorded and the
  loads are marked billed.
- **Failed** — QuickBooks definitively refused (a validation error), or the
  request never left. Retry resets the batch and Send creates the document.
- **External result unknown — reconcile** — the request may have reached
  QuickBooks and VBT cannot tell whether the document exists: a timeout, a
  dropped connection, a 5xx, an answer with no readable body, a restart
  mid-send. Nothing assumes "nothing was created": Send is refused,
  **Reconcile** asks QuickBooks for the document (found → adopted, the loads
  billed; not found → ready to send again), Void asks QuickBooks first and
  releases the loads only once it has answered (or once the operator states,
  on the record, that they checked QuickBooks by hand). The loads stay on the
  batch, so they cannot be billed twice, and no invoice id is written without
  QuickBooks' word. Every create carries Intuit's `requestid` (the batch or
  bill id) so a repeat of the same request is answered with the original
  document rather than a second one.

### Setup

1. Register an Intuit Developer app at https://developer.intuit.com.
2. In the QuickBooks tab (admin only), click **Connect QuickBooks** to start OAuth.
3. After authorization, the realmId / refresh token are stored encrypted.

### Environment variables

```
QB_CLIENT_ID         # from Intuit Developer Keys & OAuth tab
QB_CLIENT_SECRET     # from Intuit Developer Keys & OAuth tab
QB_REDIRECT_URI      # e.g. https://your-domain/api/quickbooks/callback
QB_ENVIRONMENT       # 'sandbox' (default) or 'production'
QB_SCOPES            # default: com.intuit.quickbooks.accounting
QB_DEFAULT_ITEM_NAME # invoice line item ref, default 'Services'
QB_MINOR_VERSION     # QB API minor version, default 70
QB_ENCRYPTION_KEY    # passphrase used to AES-256-GCM encrypt stored tokens
```

`QB_REDIRECT_URI` must match exactly what is registered in the Intuit
Developer dashboard for the chosen environment. Test in sandbox first; flip
`QB_ENVIRONMENT=production` after the integration is verified.

### Linxup environment variables

```
LINXUP_WEBHOOK_TOKEN        # bearer token Linxup presents on every webhook; unset = push integration off
LINXUP_WEBHOOK_TOKEN_NEXT   # optional second token accepted during a rotation
LINXUP_COMPANY_ID           # the account's companyId; messages for any other company are refused

LINXUP_API_BASE_URL         # the account's "host link" from Linxup Setup → API/Developers → API documentation page (e.g. https://<host>/…); unset = pull client off
LINXUP_API_KEY              # a V3 ("Experimental") API key generated on that page — never the webhook token, never a browser value
LINXUP_API_AUTH             # how the key is presented, as the account's Swagger shows it:
                            #   bearer (default)        → Authorization: Bearer <key>
                            #   header:<Name>           → <Name>: <key>            e.g. header:X-API-Key
                            #   jwt:<login path>        → POST <login path> with X-API-Key: <key>, Accept: text/plain and an
                            #                             empty body answers the JWT as plain text; sent as Bearer and renewed
                            #                             60 s before its exp claim (once more on a 401)
LINXUP_API_INVENTORY_PATH   # the tracker/device list endpoint from the Swagger (a path starting with /); used by the connectivity check
LINXUP_API_TIMEOUT_MS       # optional, default 15000
```

The values confirmed against the account's Swagger (October 2026):

```
LINXUP_API_BASE_URL=https://api.linxup.com/pullapi
LINXUP_API_AUTH=jwt:/api/v3/jwts
LINXUP_API_INVENTORY_PATH=/api/v3/trackers
```

The login is `POST https://api.linxup.com/pullapi/api/v3/jwts` with `X-API-Key`
and `Accept: text/plain`, no body; the answer is the JWT itself. The server
joins the base URL and each path without repeating segments, so a base that
already ends in `/api/v3` works too.

All of these are server-side environment variables (Railway → the service →
Variables). None is ever written to the store, sent to the browser, logged, or
echoed by any route; `/healthz` and `/api/linxup-api/status` report only
"configured: yes/no", the host name, the auth mode and the summary of the last
check. The office runs the check from Drivers & Trucks → **Linxup API → Check
connection**: one read-only GET of the inventory path, summarized (HTTP status,
how many trackers, which fields, how many carry an id / VIN / IMEI / serial);
the trackers it names join the tracker mirror as "seen in the API inventory"
— with or without the webhook token — so the picker and the mapping review can
use them before any webhook message arrives. The card reports four counts that
are never one number: trackers known, from the API inventory (with the time of
the last listing), heard by webhook, linked to trucks. Each tracker in the
picker says where VBT knows it from (inventory, heard, or both) and how fresh.

**Apply tracker workbook** (same card) uses the owner's equipment reference
`linxup-tracker-setup.json` (from `Tracker_Setup.xlsx`: tracker name, device
serial, VIN, dash-cam id per truck). It refreshes the inventory, copies the
workbook's VIN and tracker serial onto the truck with the same number when the
truck has none (a different existing value is kept and flagged), and links the
truck to the one live tracker the identifiers prove — exact, unique VIN first;
exact, unique serial second; the exact name only when a VIN or serial confirms
it. It never replaces an existing link, never links a truck the workbook does
not name (an exact VIN or serial match there is reported as a proposal), and
refuses ambiguous (two live trackers) or conflicting (VIN or serial disagree)
matches with the reason. Trucks the workbook does not name and workbook rows
with no truck are listed; no truck is created. The workbook's driver column is
reported as what it says; VBT's usual and assigned drivers never change. The
action is idempotent and logged; the link records its match source
(`workbook+api:vin`, `workbook+api:serial`).

**Report probe** (same card): one read-only call to a documented V3 report
(trips, stops, geofence visits, usage hours, each with its in-progress
variant, or the tracker list). Leave the query empty and VBT sends the
required `startDate`/`endDate` as epoch milliseconds for the window chosen
beside it (last 6 h, 24 h, 72 h or 7 days); a typed query is sent exactly as
typed (LINXUP-INTEGRATION.md §T). It
reports status, shape, row count, field names and types, the rows' time range
and the age of the newest, whether rows carry a tracker id and coordinates,
pagination hints, and whether the existing evidence rules accept the rows.
The sample row is redacted of coordinates and addresses; nothing is stored.
When a report fails, the probe says where (JWT login, network, Linxup's answer,
or a non-JSON body), shows Linxup's HTTP status beside VBT's, the content type,
a request id when one is sent, the exact path and query, and the first 300
characters of Linxup's message with every secret scrubbed (LINXUP-INTEGRATION.md
§S). Reports are historical evidence; live positions come only from the
webhook (§R for the configuration steps).

Register one URL per message type in Linxup: `https://<host>/api/linxup/position`,
`/device-status`, `/device-update`, `/geofence-event`, `/trip`, `/stop`,
`/usage-hours`, `/alert`, `/geofence-change`, `/media`. The first seven are
interpreted; alerts, geofence changes and media are kept raw for the next phase.

### Sync Log

Every QuickBooks request (customer create/match, invoice create, attachment,
bill create, OAuth connect/disconnect) is recorded with timestamp, related
load IDs, batch ID, QB entity ID, status, and the user who triggered it. View
in **QuickBooks → Sync Log**.
