# Valley Best paperwork — what the application fills in, what it calculates, what a person still provides

The sample packet (CamScanner, 14 Sep 2026: Cornelio, Truck #3, trailer 3B,
four Vulcan loads of 3/4" Class 2 Base from the Madera plant to the CCC campus
at North Fork for Dave Christian Construction, then a VBT pre-load of pea
gravel on PO 3298) holds five documents. Three are **VBT's own** (the Daily
Log Book, the Freight Bill/Log, the internal pickup/delivery ticket) and should
be *generated* from the records the office and the driver already create in the
app. One is an **external source document** (the supplier scale ticket) that
VBT captures and links but never recreates. One is a **regulatory attestation**
(the DVIR) that the app prefills but never answers.

The rule throughout: **enter once, carry forward, calculate what is reliable,
leave unknown what is unknown, make the gaps visible.** Nothing here changes
the approved financial rules (delivered quantity = completed trips; planned
tons stay distinct from scale-ticket tons; vendor cost on planned tons unless
the owner changes that rule; batches freeze rate and basis).

Legend for the "How" column: **CARRY** = copied from the authoritative record;
**CALC** = derived by the server from records; **DRIVER** = the driver taps or
types it on the phone; **OFFICE** = the office enters it; **CAPTURE** = read
from a supplier document (photo now, OCR-assisted later), confirmed by a
person; **UNKNOWN** = left blank and flagged until entered.

What already exists in VBT and is reused by every form below:

| Record | Holds |
|---|---|
| Shift (Start day → End day) | driver, truck, trailer, date, start/end time, start/end odometer, breaks, truck changes with odometers, pre-trip inspection (11 items, satisfactory/defects, remarks, signature), daily miles (derived, one leg per vehicle) |
| Freight segment | customer, jobsite, origin yard(s), start/end odometer, start/end time, billable miles and hours (derived), its loads and trips, ticket numbers and tons |
| Load / trip | PO, customer, job, jobsite address, material, planned count, driver, truck, trailer, planned and actual yard, per-trip timestamps (start, at yard, loaded, at job, delivered), per-trip ticket (source, number, net tons, photo), signature (name, image, server time) |
| PO / customer / vendor masters | PO number, customer, job, jobsite, planned yard, material, prices and billing basis, yard addresses and pins |
| Print pages (today) | `Daily Log` (shift: odometer legs, segments, breaks, inspection, events) and `Freight Bill / Log` (segment: loads, tickets, step times, corrections), DRAFT until final |

---

## 1. Daily Log Book

One per driver per day. **Implemented (P1).** Generated on every read from the
shift and the day's segments, trips, tickets and inspection; the driver
reviews it on the phone, adds fuel purchases and signs it once the day is
ended; the office prints it from Today → Drivers' day. See README, "The Daily
Log Book". Only two inputs were new: fuel entries and the end-of-day signature
(server-stamped, with a snapshot and hash of what was signed; later changes
read "changed since signed" and ask for a new signature).

| Paper field | Authoritative source in VBT | How | Still provided by | Validation / exception | Output |
|---|---|---|---|---|---|
| Driver | shift.driverName (roster) | CARRY | — | — | Daily Log |
| Truck # | shift.truckNum (Start day; today's dispatched truck is the default) | CARRY | driver confirms at Start day | truck ≠ the truck on the day's loads → exception on the log and the board | Daily Log |
| Trailer # | shift.trailerNum | CARRY | driver confirms at Start day | — | Daily Log |
| Date, day of week | shift.date | CARRY / CALC | — | — | Daily Log |
| Time start | shift.startAt (server time of Start day) | CARRY | — | — | Daily Log |
| Time end | shift.endAt (server time of End day) | CARRY | — | day still open at print → "DRAFT, day open" | Daily Log |
| Total time (e.g. "11.5 − .5 = 11 hr") | end − start − breaks (shift.breaks) | CALC | driver taps Break / back | no break on a day over 8 h → note "no break recorded" (never invented) | Daily Log |
| Row: Invoice # / PO | load.poId → po.poNumber for each load hauled in the leg | CARRY | — | — | Daily Log |
| Row: Material | load.material | CARRY | — | — | Daily Log |
| Row: Start location | leg origin: VBT yard, the trip's actual yard, or the previous destination | CARRY (from trips and segments) | — | a yard the driver tapped that is not the planned one is shown as tapped (no substitution) | Daily Log |
| Row: Destination | po.address / city for the leg's loads; "End of day" for the last leg | CARRY | — | — | Daily Log |
| Row: OD start / OD end / Total miles | shift start odometer, segment start/end odometers, truck-change odometers, end odometer; legs derived in order | CARRY / CALC | driver types each odometer when asked (Start day, freight start, Finish freight, truck change, End day) | a reading below the previous one is refused unless confirmed; a missing freight end leaves the leg "open"; Linxup odometer shown beside it as a read-only check | Daily Log |
| "Miles today" | end odometer − start odometer, per vehicle | CALC | — | — | Daily Log |
| Loads count per row ("4 loads") | completed trips in the leg | CALC | — | never counts a started or loaded trip | Daily Log |
| Condition checklist (12 items) | shift.inspection (11 items today; see §5 for the item list change) | CARRY from the DVIR confirmation | driver confirms each item at Start day | not confirmed → printed blank, flagged | Daily Log + DVIR |
| Comments / Repairs | shift.inspection.remarks + shift.notes | CARRY | driver / office types | — | Daily Log |
| Fuel purchase location (and gallons) | **shift.fuel (P1)** — was not recorded before | DRIVER (new: a Fuel tap on the day card: gallons, location, optional receipt photo) | driver | gallons must be a number; location from the yard/vendor list or typed | Daily Log + Freight Bill |
| Signature, date | **shift.dayLog (P1)**: the driver signs the finished log on the phone; server time; snapshot + hash kept | DRIVER | driver signs after End day | unsigned → DRAFT; changed after signing → DRAFT "changed since signed", sign again | Daily Log |

Time saved: the office never retypes the day; the driver's taps are the day.
The only new input is fuel.

## 2. Freight Bill / Log

One per freight segment (customer + jobsite + day). Generated from the
segment, its trips and their tickets. Replaces the handwritten trip table.

| Paper field | Authoritative source in VBT | How | Still provided by | Validation / exception | Output |
|---|---|---|---|---|---|
| Customer (header) | segment.customer ← po.customer | CARRY | — | — | Freight Bill |
| Truck #, Trailer # | segment.truckNum / trailerNum (the shift's at segment open) | CARRY | — | differs from the load's dispatched truck → printed note (exists) | Freight Bill |
| Date, day | segment.date | CARRY / CALC | — | — | Freight Bill |
| Driver | segment.driverName | CARRY | — | — | Freight Bill |
| Time start / Time end / Total hours | segment.startAt (first pickup arrival) / segment.endAt (Finish freight tap); hours derived, lunch deducted when a break falls inside | CALC | driver taps | segment still open → DRAFT; office-typed ending → "needs review" (exists) | Freight Bill |
| Row: Tons | trip.ticket.netTons (supplier ticket) | CAPTURE (typed today, OCR-assisted later) | driver | required for a supplier ticket; 0–200; "VBT" tickets have no tons; actual tons never replaced by planned tons | Freight Bill |
| Row: Tag # | trip.ticket.number | CAPTURE | driver | unique across all loads; mismatch with the photo → exception at approval | Freight Bill |
| Row: Start location | trip.actualYardName | CARRY | driver's one tap (or the picker) | — | Freight Bill |
| Row: End destination | po.address / city | CARRY | — | — | Freight Bill |
| OD start / OD end / Total miles | segment.odStart / odEnd; billable miles derived | CARRY / CALC | driver types at freight start and Finish freight | window checks exist (below the leg start, overlap with another segment) | Freight Bill |
| Total tons | sum of completed trips' ticket tons | CALC | — | a completed trip without tons on an actual-tons customer → exception (exists) | Freight Bill |
| Total gallons purchased / purchase location | fuel entries of the day (new, §1) | CARRY | driver | — | Freight Bill |
| Lunch start / end | shift.breaks | CARRY | driver taps Break | — | Freight Bill |
| Signature, date | End-day signature or the paper signature | DRIVER | — | — | Freight Bill |

The existing Freight Bill page already prints the loads, tickets and step
times; it needs the paper layout (tons and tag columns, odometers, totals,
lunch, fuel, signature) rather than new data.

## 3. Supplier scale tickets (Vulcan Materials and others)

External source documents. VBT keeps the photo as the evidence and records
what it needs; it never prints its own version of the supplier's ticket.

| Ticket field | VBT record | How | Still provided by | Validation / exception | Used by |
|---|---|---|---|---|---|
| Ticket No | trip.ticket.number | CAPTURE (typed; OCR suggestion later) | driver | unique; duplicate → 409 (exists) | Freight Bill, invoice note, vendor bill |
| Supplier / plant (5098-112 Austin Quarry) | trip.actualYardId (the yard the driver tapped) | CARRY | driver's one tap | plant on the ticket ≠ tapped yard → exception at approval (new, OCR-era) | cost, Freight Bill |
| Date, time in/out of plant | trip timestamps (arrived at yard, loaded) | CARRY (VBT's own stamps); ticket time kept on the photo | — | ticket time far from the Loaded stamp → exception (new, OCR-era) | evidence |
| Customer, customer PO (214176 / 25031), order, destination | po.customer, po.poNumber, po.address | CARRY | — | ticket customer PO ≠ VBT PO → exception (new, OCR-era) | approval |
| Product (16020 3/4IN CL 2 BASE) | load.material | CARRY | — | product ≠ material → exception | approval |
| Truck (VB3), license, trailer id | trip.truckUnitId / trailerId (dispatched) | CARRY | — | truck on ticket ≠ truck on trip → exception | approval |
| Gross / tare / net lbs, net kg | **net tons only today** (ticket.netTons) | CAPTURE: add gross and tare (optional) so net = gross − tare is checked | driver (optional) | net ≠ gross − tare → exception | Freight Bill, billing on actual tons |
| Tons, tons today, loads today | ticket.netTons; running totals derived from VBT's own completed trips | CALC | — | supplier's "loads today" ≠ VBT's completed trips at that time → exception | Freight Bill |
| Weighmaster, warranty text, QR | photo only | — | — | — | evidence |

The vendor-cost rule is unchanged: cost is priced on planned tons per trip
until the owner approves otherwise; the ticket's tons remain the customer-side
actual quantity and the evidence.

## 4. Valley Best internal pickup / delivery ticket (No. 4721)

Today a pre-printed pad. Generated from the load and PO; the office prints or
the driver shows it on the phone; the receiver signs.

| Paper field | Authoritative source in VBT | How | Still provided by | Validation / exception | Output |
|---|---|---|---|---|---|
| Ticket No. | a VBT ticket number series (new: `VBT-<n>`, issued when the internal ticket is created at Loaded) | CALC | — | unique (exists for ticket numbers) | internal ticket |
| Company name (sold to) | po.customer | CARRY | — | — | internal ticket |
| Truck number | trip.truckNum | CARRY | — | — | internal ticket |
| Date | trip loaded time / load.deliveryDate | CARRY | — | — | internal ticket |
| Job location, address, city/state/zip | po.job, po.address, po.city | CARRY | — | — | internal ticket |
| PO number | po.poNumber | CARRY | — | — | internal ticket |
| Pickup / delivery box | pickup when the customer collects at the VBT yard; delivery otherwise (new: a flag on the load) | OFFICE | office | — | internal ticket |
| Sold by / Cash / COD / Charge / On acct | customer master terms (new: a `terms` field, default "Charge") | CARRY | office once per customer | — | internal ticket |
| Quantity, description | completed trips (count or tons) and load.material | CALC / CARRY | — | never counts an open trip | internal ticket |
| Price, amount | the load's customer rate and the approved pricing rules (list, default flagged, frozen by the batch) | CALC | — | default rate → printed "default rate"; $0 → flagged | internal ticket |
| Received by | the customer signature already captured at delivery (name, image, server time) | CARRY | customer signs the phone | missing → submission refused (exists) | internal ticket |

This replaces the pad for yard sales and pre-loads (the "Pre-load / PO 3298 /
Pea Gravel" case) with the same record the invoice uses.

## 5. Driver's Vehicle Inspection Report (DVIR)

Prefilled, never pre-answered. The record is the driver's confirmation.

| Paper field | Authoritative source in VBT | How | Still provided by | Validation / exception | Output |
|---|---|---|---|---|---|
| Carrier, address | company constants | CARRY | — | — | DVIR |
| Date, time | shift.date, shift.startAt (and endAt for the post-trip line) | CARRY | — | — | DVIR |
| Truck / tractor no., trailer no. | shift.truckNum, trailerNum | CARRY | driver confirms | — | DVIR |
| Odometer reading | shift.startOdometer (– endOdometer) | CARRY | driver types | below last reading → confirm (exists) | DVIR |
| Defective-item checklist (truck ~48 items, trailer 14) | shift.inspection.items / defects — **today 11 items with "all satisfactory" pre-ticked** | DRIVER: the phone shows the DOT list grouped as on the form; the driver ticks the defects found or confirms "no defects" explicitly; the box is not pre-ticked | driver | no explicit confirmation → the day cannot start (exists: boolean required); defects without remarks → prompt | DVIR + Daily Log checklist |
| Remarks | inspection.remarks | DRIVER | driver | — | DVIR |
| "Condition of the above vehicle is satisfactory" | inspection.satisfactory, set only by the driver's explicit confirmation | DRIVER | driver | — | DVIR |
| Driver's signature | inspection signature (exists, required) | DRIVER | driver | unsigned → refused (exists) | DVIR |
| Above defects corrected / need not be corrected; mechanic's signature and date; driver's second signature | **new**: an office/mechanic follow-up on the shift's inspection when defects were listed | OFFICE | mechanic / office | defects listed and no follow-up → open exception on the review | DVIR |

Only the pre-ticked default changes: the app stops answering the inspection
for the driver. Everything else is prefilled.

## 6. What is missing in VBT today (the gaps the forms expose)

1. **Fuel purchases** — *closed by P1 (shift.fuel)*. Was: not recorded anywhere; needed on the Daily Log and the Freight Bill. Smallest: a Fuel entry on the day card (gallons, location, optional receipt photo) stored on the shift.
2. **Day-end signature** — *closed for the Daily Log by P1 (shift.dayLog, signed on the phone after End day)*; the Freight Bill still signs on paper until P2. Was: the Daily Log and Freight Bill are signed on paper; the phone collects a signature at Start day only. Smallest: a signature at End day, stored on the shift and printed on both forms.
3. **Daily Log legs by destination** — *closed by P1 (rows derived from the legs and segments)*. Was: the page prints odometer legs per vehicle and segments; the paper lists each leg with its start location, destination, PO and material. Smallest: derive legs from the shift's odometer points and the trips' yard/jobsite facts (no new data).
4. **Freight Bill layout** — the page prints loads and step times; the paper's columns (tons, tag, start, end, odometers, totals, lunch, fuel) are a different arrangement of data VBT already has.
5. **Internal ticket** — no equivalent exists; generated from load, PO, price and signature; needs a ticket-number series, a pickup/delivery flag and customer terms.
6. **DVIR** — the inspection list is 11 generic items with "all satisfactory" pre-ticked; the DOT form lists ~60 items by vehicle part and a trailer section, and has the defect-correction follow-up. Smallest: replace the item list with the form's, remove the pre-tick, add the follow-up on the shift.
7. **Scale-ticket data** — only number, net tons and the photo are captured; gross/tare, plant, time, the customer PO and the truck printed on the ticket are on the photo only. Smallest: optional gross and tare now (net checked); OCR-assisted capture of the rest later, always confirmed by a person, with mismatches as approval exceptions.

## 7. Smallest practical implementation (in order of time saved)

| Step | Delivers | Touches | New data |
|---|---|---|---|
| P1 Daily Log Book — **DONE** | the paper form generated per shift: header, legs with PO/material/locations/odometers/miles, checklist, remarks, fuel, signature; DRAFT while the day is open | the existing Daily Log page (layout), shift record | fuel entries, End-day signature |
| P2 Freight Bill/Log | the paper form generated per segment: trip rows (tons, tag, locations, odometers), totals, hours with lunch, fuel, signature | the existing Freight Bill page (layout) | none beyond P1 |
| P3 Internal ticket | generated per load/trip from PO, material, completed count or tons, price rules, received-by signature; printable and shown on the phone | load/PO, a ticket-number series, customer terms, pickup/delivery flag | three small fields |
| P4 DVIR | the DOT item list by part and trailer, no pre-tick, defect follow-up; the Daily Log checklist reads from it | Start-day form, shift.inspection, Daily Log page, End of day review (open defects) | item list change, follow-up record |
| P5 Scale-ticket capture | optional gross/tare with net check; mismatch exceptions (truck, PO, product, plant, time) once OCR suggestions exist; the photo stays the evidence | Loaded form, approval checklist | two optional numbers now |

Each step is a print page or a small form over records VBT already keeps; none
adds a document store, a scheduler or a second data model. The financial rules
do not move: the internal ticket's price and amount come from the same engine
as the invoice, the Freight Bill's tons are the tickets', the Daily Log's
miles are the odometers', and every "could not be calculated" stays blank and
flagged rather than guessed.


---

## 8. OA8 — lifecycle audit and what was built (November 2026)

Hierarchy audited: **Shift → Freight Segment → Load → Trip**, against the code,
not against this document. A freight segment is still closed only by the
driver's Finish freight (or the office, with a reason) — never because its last
known load was delivered.

### 8.1 Status of each document

| Document | Status | Where |
|---|---|---|
| Daily Log Book | **Done (P1)**, now with the driver's item-by-item inspection answers and the office's defect follow-up printed beside it | `/api/daily-log/print` |
| Freight Bill / Log | **Done**: FB-`<segment id>`, trips with tickets and tons, odometers, hours, **lunch, fuel, the driver's Daily Log signature, a load-by-load quantity table and printed exceptions**; FINAL only when the freight is locked | `/api/freight-segments/:id/freight-bill` |
| Delivery ticket + POD | **New**: DT-`<load id>`, one per load, trips with scale tickets, the customer's signature image, every ticket photo; no prices; FINAL once approved | `/api/loads/:id/delivery-ticket` |
| Document packet | **New**: Freight Bill + every load's delivery ticket (per freight); the frozen invoice lines + every load's delivery ticket (per billing batch) | `/api/freight-segments/:id/packet`, `/api/billing-batches/:id/packet` |
| Supplier scale ticket | Captured (number, net tons, photo), never recreated — unchanged | the Loaded step |
| DVIR | **Reworked** (see 8.3) | Start day, Vehicle Defects |
| Fuel | Done in P1 (driver entry, office add/remove with a reason); now also on the Freight Bill | day card |
| End-of-day reconciliation | **Extended** to the drivers' days and paperwork, with acknowledgment (see 8.4) | End of day tile, `/api/day-review` |

### 8.2 Entered once, carried forward — and where it still is not

Carried, never retyped: customer, PO, job, jobsite (PO) → load → trip → Daily
Log, Freight Bill, delivery ticket, invoice; driver/truck/trailer (dispatch →
Start day default → shift → segment → trip stamp → every document); ticket
number, tons and photo (Loaded step → Freight Bill, delivery ticket, invoice
attachment); customer signature (delivery → delivery ticket, invoice
attachment); inspection answers (Start day → Daily Log checklist, defect
report); fuel (day card → Daily Log, Freight Bill); the driver's end-of-day
signature (Daily Log → Freight Bill).

Still entered more than once (each is a decision for the owner, not a bug):

1. **Odometer** — Start day, each freight start, Finish freight, a truck
   change, End day: four or more readings on an outside-yard day. The last
   Finish freight and End day readings are often the same number typed twice.
2. **Truck and trailer** — chosen at dispatch and confirmed at Start day (the
   dispatched truck is the default, so it is one tap, but it is asked).
3. **Ticket photo** — per trip at Loaded; the older load-level photo step is
   still accepted and is filled from the trip's photo when it is empty.

Fields the paper has and VBT does not record (printed as blank or absent,
never invented): the DOT ~60-item inspection list and a separate trailer
section (VBT asks 11 items); a post-trip inspection; the mechanic's own
signature image (VBT records the name, the repair and who cleared it); gross
and tare weights; customer payment terms and a pickup/delivery flag for the
pre-printed internal ticket (the delivery ticket above carries no prices).

### 8.3 DVIR rules, as built

- **Nothing is pre-answered.** Every item arrives as OK or Defect from the
  driver's own tap; an inspection with an unanswered item is refused. One tap
  ("I inspected every item") marks the *unanswered* items OK — his statement —
  and never changes an item he marked defective.
- **Minor vs. out-of-service.** Brakes, Tires and wheels, Steering and
  Coupling / fifth wheel are **blocking**: the truck is held whatever the
  driver declares (his declaration is recorded and changes nothing). Any other
  defect is **minor**: the driver states whether the truck is safe to drive
  today; "not safe" holds it the same way. A defect needs his description.
- **A hold stops every path.** No Start day, no truck change, no Quick Assign,
  no new PO or added load on it (`force` overrides conflicts, never a hold), no
  trip start on a load already planned on it. The board shows the truck as
  HELD with the defect, flags loads planned on it, and counts it on the
  Vehicle Defects tile and the End-of-day review.
- **Clearance is a recorded act.** An admin records the decision, the person
  responsible and the repair; a blocking defect is cleared only by a repair.
  A minor report without a hold may be closed by the office. Nothing clears by
  itself — not time, not a later clean inspection.
- **History is kept.** The inspection as the driver made it is stored with the
  report and never edited. Closing, reopening (with a reason — the hold
  returns) and closing again are appended; nothing is overwritten.
- The next driver on a truck with an open minor report is shown it and must
  acknowledge it before his day starts.

### 8.4 End-of-day review, as built

Beside the loads, one block per driver who worked: Daily Log not signed,
changed since signed, day never ended, trips run with no day started, no
inspection, miles not computable, hours over 14 or under half an hour with
trips, freight left open or closed by the office. Each says why and what to do.
"No fuel recorded" and "no break recorded" are notes, never counted. An
exception is resolved at its source or **acknowledged with a note** (who,
when, why; undoable; audited). An acknowledgment changes no record and belongs
to the exact wording it was made against, so a changed fact reopens it.
Blocked loads and vehicle defects cannot be acknowledged away.

### 8.5 Not built

- The pre-printed internal ticket with price and terms (P3) — needs the
  owner's decisions on a ticket-number series, terms and the pickup/delivery
  flag. The delivery ticket above covers proof of delivery without money.
- The DOT item list and a trailer section; a post-trip inspection; an
  inspection of the second truck after a mid-day truck change.
- Scale-ticket gross/tare capture and OCR (P5).


---

## 9. Pre-merge verification (November 2026)

### 9.1 Sample documents against the scanned packet

Generated with `sample-documents.sh` from records entered through the API, then
read page by page against the CamScanner packet of 14 Sep 2026.

| Paper | Generated | Result |
|---|---|---|
| Daily Log: Cornelio, Truck 3, 3B, 5:30 → 5:00, 11.5 − .5 = 11 hr | same header; breaks 0h 30m; total 11 hr | matches |
| Daily Log rows: 85,558 → 85,591 (33), 85,591 → 85,808 (217, 4 loads, base), → 85,868; miles today 310 | three legs 33 / 217 / 60, miles today 310, 4 loads; billable 217, non-billable 93 | matches |
| Daily Log row "3298 · 3/8 · VBT pre-load · end of day" | the pre-load is in the trips table (PO 3298, Pea Gravel, VBT Yard, ticket 4721, "in progress", not counted) and raises "not completed"; the third odometer row carries no PO | **differs** — see 9.4 (3) |
| Daily Log fuel "75 VBT", signature, date | 75.00 gal at VBT Yard; the driver's signature with the server time | matches |
| Daily Log checklist (the paper's 11 items) | VBT's 11 items — a different list | **differs** — see 9.2 |
| Freight Bill: DCC, Truck 3 / 3B, 6:30 → 3:00, 8.5 hr, tons 23.20 / 23.19 / 24.45 / 23.80, tags 37432733 / 798 / 862 / 920, 85,591 → 85,808 | same values; total 94.64 tons, 217 miles; lunch 12:00–12:30; fuel; the driver's Daily Log signature; date with weekday | matches (the paper leaves total tons blank; 94.64 is the supplier's own "tons today" on ticket 37432920) |
| Scale tickets (4) | each photo printed once under its ticket number in the delivery ticket and both packets | matches |
| Internal ticket No. 4721 (pre-load, PO 3298, pea gravel) | delivery ticket DT for the pre-load load: DRAFT, "started and not delivered", no signature | no priced internal ticket exists (P3) |
| DVIR | no standalone DVIR page; the inspection prints on the Daily Log | **gap** — see 9.2 |

Defects found by this inspection and fixed: the load-level ticket photo was
printed a second time when it was the same image as a trip's ticket; the
Freight Bill and delivery ticket showed an ISO date without the weekday; the
Freight Bill named the signer by username; fuel on the Freight Bill is the
day's and now says so; the invoice packet did not say what quantity a ton line
was billed on.

**A billing fact the sample exposed (not a defect, a decision):** this
customer's invoice line is 100.00 tons (4 loads × the 25-ton rule) = $3,000.00,
while the four scale tickets total 94.64 tons ($2,839.20 at the same rate).
That is the "planned" billing basis, which is the default for every customer.
The packet now prints both figures and the difference. Which basis each
customer is billed on is the owner's call (customer record → billing basis).

### 9.2 The inspection against the requirements — what could and could not be verified

**Not verified as compliant, and not claimed to be.** The regulation texts
could not be opened from the development environment (the official sites were
not reachable); what follows comes from search results over the regulation
text and CHP material, and needs confirming against the current text or with
the company's compliance adviser before anyone relies on it.

What the sources consistently say:

- **Federal (49 CFR 396.11, 396.13, 392.7)** — a written report "at the
  completion of each day's work on each vehicle operated"; federally, a
  property carrier's driver need not file one when no defect was found; before
  driving, the driver satisfies himself the vehicle is safe and reviews the
  last report. The minimum parts list was not retrieved verbatim.
- **California (13 CCR 1215, 1234(e); Vehicle Code 34500.7)** — the driver
  inspects daily before driving and reviews the last report; the report says
  so when no defect was found, and the driver signs it in every case; a driver
  who operates more than one vehicle in a day prepares a report for each; the
  carrier must require the daily report (the CHP terminal checklist asks for a
  "negative DVIR" when nothing was found) and keep reports at least three
  months. Valley Best hauls within California, so these appear to apply; that
  is for the owner or the adviser to confirm.

Gaps between that and VBT today:

| Topic | VBT today | Gap |
|---|---|---|
| When | one inspection, at Start day | **no end-of-day (post-trip) report**; the paper DVIR is filled for the whole day (5:30–5:00, 85,558–85,868) |
| No-defect days | every Start day records an answer per item and a signature | appears to meet the "negative report" idea for the pre-trip; not for the end of day |
| Each vehicle operated | the second truck after a mid-day truck change is not inspected | **gap** |
| Reviewing the last report | an open defect report on the truck is shown and must be acknowledged | a *closed* last report is not shown to the next driver |
| Items — the company's own Daily Log | Lights/Reflectors, Connections, Oil & Water, Brake Inspection, Horn & Wipers, Proof of Ins/Registration, Mirrors, Tires & Wheels, Steering System, Coupling Devices, Fire Extinguisher | VBT asks Brakes, Tires and wheels, Lights and reflectors, Steering, Horn, Mirrors, Windshield and wipers, Coupling / fifth wheel, Trailer and tarp, Fluid leaks, Emergency equipment. **Not asked:** Connections (trailer air/electrical), Oil & Water, Proof of Insurance/Registration, a separate parking-brake line |
| Items — the DOT form in the packet | about 45 tractor items and 14 trailer items | VBT has **no trailer section** (one line, "Trailer and tarp") and none of the form's detail (air compressor, air lines, battery, belts and hoses, exhaust, frame, fuel tanks, suspension, landing gear, king pin, …) |
| Mechanic's certification | name, repair, who cleared it and when; closing/reopening history | no mechanic signature image; no driver counter-signature after the repair |
| Retention | reports are kept with the store indefinitely | none found |

Recommended (needs the owner's approval — it changes what drivers do every
day): (1) make the item list the company's own Daily Log list plus the trailer
items that apply to the 3B-type trailers; (2) add an end-of-day inspection
answer to End day (one more screen, same rules); (3) ask the same inspection
for the new truck at a truck change; (4) decide the blocking list with the
adviser. None of this is built.

### 9.3 Odometer entry — recommendation, not built

Where a reading is typed today: Start day; the first pickup of each freight at
an outside yard; Finish freight; both trucks at a truck change; End day. On the
sample day that is four readings (85,558 · 85,591 · 85,808 · 85,868) — the same
four the paper Daily Log carries, so the app asks no more than the paper does.
The repetition is in the typing, and in two places the same number is typed
twice:

1. **Finish freight immediately followed by End day** (the freight ends where
   the day ends): two prompts, usually the same number.
2. **End day refuses while a freight is open** (`segment_open`), sending the
   driver back to Finish freight to type a reading, then to End day to type it
   again.

Recommended workflow (keeps every reading point, so freight miles, daily miles
and the history stay exactly as they are):

- **A. One reading closes both.** When the driver taps End day with a freight
  open, ask once: "This also finishes the *customer* freight — ending odometer?"
  with an explicit confirm. One number is stored as the freight's end and the
  day's end. The freight is still closed by the driver's own confirmation,
  never because a load was delivered.
- **B. Offer the tracker's odometer as a suggestion.** On a truck linked to
  Linxup with a fresh position, show "Tracker reads 85,808 — use it" beside the
  field. The driver confirms or types his own; the record stores the value and
  its source (typed / tracker-suggested). Nothing is filled in silently, and a
  stale tracker offers nothing.
- **C. Keep the freight-start reading** — it is what separates billable from
  non-billable miles and is the one number that cannot be derived.

A and B together remove most typed digits without removing any reading. Not
recommended: dropping per-freight readings for ton-billed customers (the
Freight Bill and the Daily Log rows both need them).

### 9.4 Open decisions

1. Billing basis per customer: planned tons (default) or scale-ticket tons.
2. The inspection item list, the blocking list, an end-of-day inspection and a
   truck-change inspection (9.2).
3. Pre-loads: a load loaded today for tomorrow reads "trip not completed" on
   the Daily Log and the review every time. Either accept it as the honest
   record, or define a pre-load as its own kind of trip.
4. Odometer workflow A and B (9.3).
5. The priced internal ticket (ticket-number series, terms, pickup/delivery).


---

## 10. Inspection workflow, checklist, billing basis, pre-loads, document integrity (final pass)

### 10.1 What the requirements reference asks, and what VBT now records

Reference: 13 CCR §1215 and §1234, 49 CFR §396.11, FMCSA guidance. **This is a
record of what was built against that reference, not a claim of compliance.**
The regulation texts could not be opened from the development environment, so
the requirement column is the owner's statement of the reference plus what
search results over the texts returned; the applicable vehicle classes
(tractor, end dump, transfer, pup trailers; intrastate or interstate) change
what applies. The carrier's compliance adviser must confirm before this is
relied on.

| Requirement (as referenced) | VBT now | Still to confirm or missing |
|---|---|---|
| Pre-trip inspection before the driver operates a vehicle | Start day cannot open without an item-by-item inspection of the truck, signed | — |
| …each truck, including a replacement mid-day | Truck change is refused without the same inspection of the new truck | — |
| Truck and every attached trailer identified | Each inspection and report names the truck and the trailer on it | One trailer per truck is modelled; doubles/pups as two trailers are not |
| Written report at the completion of the day's work, for every vehicle operated | End day requires a report per vehicle driven, signed | A day the office closes has none — flagged, never invented |
| Report covers defects discovered by or reported to the driver | Defects from the day's pre-trip are folded into that vehicle's end-of-day report | Defects reported to the driver by others mid-day are entered by him at End day only |
| Explicit no-defect result | "No defects found or reported today" is its own answer; nothing is pre-selected | — |
| Driver signs | Pre-trip signature and end-of-day signature, server-timed | — |
| Defect likely to affect safe operation corrected before dispatch, and certified | Blocking list holds the truck on every dispatch path; clearance by an admin with repair and person responsible | **Which defects are "likely to affect safe operation" is a judgement — the blocking list needs the adviser's confirmation.** The mechanic's own signature image is not captured (name only) |
| Next driver reviews the last report and acknowledges repairs | Open defect reports must be acknowledged; the last end-of-day report is shown and recorded | No driver signature on the *certification of repair* itself |
| Reports retained (three months referenced) and retrievable | Listed and printed by date, truck, driver; nothing prunes them; tested at 120 days | Retention depends on the database backups, which are outside the app |

### 10.2 Checklist comparison

| Component | Legally required (per the reference) | On Valley Best's paper | VBT item | Blocking |
|---|---|---|---|---|
| Service brakes | yes | Brake Inspection | Brakes | yes |
| Trailer brake connections | yes | Connections | Trailer brake connections | yes |
| Parking brake | yes | (asked for by the owner) | Parking brake | yes |
| Steering | yes | Steering System | Steering | yes |
| Lighting and reflectors | yes | Lights/Reflectors | Lights and reflectors | no |
| Tires | yes | Tires & Wheels | Tires and wheels | yes |
| Wheels and rims | yes | Tires & Wheels | Tires and wheels (one item for both) | yes |
| Horn | yes | Horn & Wipers | Horn | no |
| Windshield wipers | yes | Horn & Wipers | Windshield and wipers | no |
| Mirrors | yes | Mirrors | Mirrors | no |
| Coupling devices | yes | Coupling Devices | Coupling / fifth wheel | yes |
| Emergency equipment | yes | Fire Extinguisher | Emergency equipment | no |
| Oil and water | no — company | Oil & Water | Oil and water | no |
| Proof of insurance / registration | no — company | Proof of Ins/Registration | Insurance and registration | no |
| Fluid leaks | no — reminder | — | Fluid leaks | no |
| Trailer body and tarp | no — reminder | — | Trailer and tarp | no |

Not on the list, and said plainly: the DOT form in the packet has about 45
tractor items and 14 trailer items (air compressor, air lines, battery, belts
and hoses, exhaust, frame, fuel tanks, suspension, landing gear, king pin,
doors, roof, …). VBT asks the 12 referenced components plus the company's
items. Whether the longer form is required, and whether tires and wheels may
share one line, is for the adviser.

### 10.3 Billing basis

See README "Billing basis". Three bases (planned, scale-ticket, contract);
source is the order, else the customer when a person set it, else *assumed*.
Frozen on the batch as `billingBasis { basis, source, confirmed, setBy, note,
frozenAt }` and on each load. **Not built:** a billing-basis control on the
New PO / Edit PO screens (the order override is an API operation today), and a
rule that refuses to batch a customer whose basis nobody has confirmed — that
is the owner's decision (10.6).

### 10.4 Pre-loads

See README "Pre-loads". The driver marks it at End day; the office has no
screen to mark or unmark one afterwards (the audit log records the mark).

### 10.5 Document integrity

| Document | Fixed when | What keeps it | A later change to the record |
|---|---|---|---|
| Daily Log | the driver signs | snapshot + hash on the shift; earlier signatures kept | reads "changed since signed", names the sections, asks for a new signature; `?signed=1` serves what was signed |
| Pre-trip inspection, end-of-day vehicle report | recorded | stored once on the shift; no edit route | cannot change; a correction is a new defect-report history entry |
| Delivery ticket | the load is approved | issued page + fingerprint + who/when | the issued page is shown with a notice; `?current=1` for the record now |
| Freight Bill | the freight locks | same | same |
| Billing batch / packet | the batch is made | lines, amounts and basis on the batch | never re-priced; the packet prints tickets as issued |

Corrections stay traceable through the audit log (user, time, and the reason
wherever the operation asks for one: void, restore, unbill, date move, freight
edit, defect clearance and reopen, basis change, review acknowledgment).

### 10.6 Decisions and confirmations still open

Business (owner): the billing basis of each customer; whether an unconfirmed
basis should block batching; whether pre-loads should also be markable by the
office; the priced internal ticket; odometer workflow (9.3).
Compliance adviser: everything in 10.1's last column and 10.2's closing
paragraph — in particular the blocking list, the item list for these vehicle
classes, whether the end-of-day report as built meets the written-report
requirement, and retention.
