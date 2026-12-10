# HOLOOL Dental: architecture and roadmap

This is the technical baseline for the FRD in `docs/HOLOOL_Dental_FRD.pdf`. Requirement IDs (`FR-…`, `NFR-…`) refer to that document.

## 1. Shape of the system

```
                 ┌────────────┐ ┌──────────────┐ ┌──────────────┐ ┌───────────────┐ ┌──────────────┐
 front ends      │  Website   │ │ Admin console│ │ Clinic web   │ │ Patient mobile│ │ Partner      │
                 │ (visitor)  │ │ (HOLOOL)     │ │ app (staff)  │ │ app           │ │ portal       │
                 └─────┬──────┘ └──────┬───────┘ └──────┬───────┘ └──────┬────────┘ └──────┬───────┘
                       │ /v1/public    │ /v1/admin      │ /v1/clinic     │ /v1/patient     │ /v1/partner
                 ┌─────▼───────────────▼────────────────▼────────────────▼─────────────────▼───────┐
 one back end    │  API (Fastify, TypeScript)                                                      │
                 │  guards: session → subscription state → access rule (module ∩ role) → limits   │
                 │  domain modules: catalog · packages · subscriptions · IAM · patients · …        │
                 └─────┬──────────────────────────────┬──────────────────────────┬─────────────────┘
                       │                              │                          │
                 ┌─────▼──────┐               ┌───────▼───────┐          ┌───────▼────────┐
                 │ PostgreSQL │               │ outbox → jobs │          │ AI services     │
                 │ + RLS      │               │ (SMS, WhatsApp│          │ (X-ray, scribe, │
                 │            │               │ email, push)  │          │ smile, models)  │
                 └────────────┘               └───────────────┘          └────────────────┘
```

* **One multi-tenant back end** (FRD 2). Each front end has its own API prefix and its own guard: `public` (no session), `admin` (platform user), `clinic` (tenant user), and later `patient` and `partner`.
* **Monorepo** (`pnpm` workspaces): `apps/api`, `apps/web` (clinic web app), `packages/design-system` (the HOLOOL tokens, fonts, icons and reference screens). The website, admin console, patient app and partner portal are added as `apps/*` in later phases.

## 2. Tenancy and isolation (FR-TEN-01..05, NFR-06)

* A **tenant** is one clinic or group (`tenants.kind = clinic`), or one outside lab or aligner company (`kind = partner`, FR-PKG-14).
* Every tenant-owned row carries `tenant_id`. Isolation is enforced twice:
  1. every query in the API filters by the tenant from the session, and
  2. **PostgreSQL row-level security** (`FORCE ROW LEVEL SECURITY`) on every tenant table, keyed on the transaction-local setting `app.tenant_id`. `src/db/tx.ts` opens every request in a transaction with `withTenant`, `withPlatform` or `withPublic`. A query that forgets its filter still cannot see another tenant's rows, and an insert with another tenant's id is rejected. The tests cover both layers.
* The API must connect as a **non-superuser** role, because superusers bypass RLS.
* Branches (FR-TEN-02): users, roles per branch, and patient-to-branch links all carry the branch. A patient has **one file per tenant** that all of the tenant's branches share (FR-TEN-03).

## 3. Packages, subscriptions, entitlements (FRD 3)

| Concept | Table(s) | Notes |
| --- | --- | --- |
| Module catalog | `modules`, `module_dependencies` | Code, AR/EN name, status, `core`/`optional`/`addon`, audience, Admin-enabled pilots |
| Package | `packages` → `package_versions` → `package_version_modules` | **Versioned**: an edit makes a new version. Subscribers stay on their version until renewal, or move at once when the Admin chooses "apply to current subscribers" (FR-PKG-10) |
| Add-on | `addons`, `subscription_addons` | Either an extra module or an extra limit (FR-PKG-08) |
| Coupon | `coupons` | (FR-PKG-09) |
| Subscription | `subscriptions` | Lifecycle `trial → active → past_due → suspended → cancelled` (3.4), as a pure state machine in `src/domain/lifecycle.ts` run by `runLifecycle` |

The package builder rejects a package that misses a core module, breaks a dependency, includes an add-on-only module or mixes audiences (`src/domain/package-rules.ts`).

**Entitlements** = the modules of the subscribed package version ∪ the active module add-ons, minus Admin-enabled-only modules that the tenant has not been granted. **Limits** = the package limits plus the limit add-ons. When a limit is reached, only the action that exceeds it is blocked, with HTTP `402 limit_reached`, and the response lists the add-ons that raise it (FR-SUB-04).

## 4. The access rule (FRD 2.3, 4)

Every clinic request runs the guard in `src/http/guards.ts`:

1. **Session.** The token names a session row, which must exist, not be revoked, and be active within the tenant's inactivity timeout (FR-SEC-02). Deactivating a user revokes their sessions at once (FR-USR-04).
2. **Subscription state.** `cancelled` → no access; `suspended` → read-only (any non-GET request is refused).
3. **Branch.** The `X-Branch-Id` header must be a branch where the user holds a role (FR-USR-02). Owners can use every branch.
4. **Module.** The route's module must be in the user's **effective modules** = role modules ∩ entitlements. The Clinic Owner gets every entitlement (FR-ROLE-04).

Everything is read from the database on each request, so permission changes apply on the next request (FR-PERM-05). Role grants are **stored as the owner set them** and intersected with the entitlements at request time. A downgrade therefore revokes a module from every role at once, and the grant comes back by itself when the module returns (FR-PERM-06).

Responses tell the two failures apart: `module_not_subscribed` (the package lacks the module) and `module_not_granted` (the role lacks it).

## 5. Audit (FR-ACC-04, FR-SEC-03, NFR-09, NFR-13)

`audit_log` is written in the same transaction as the change it records: who, what, before, after, when, reason. It is append-only: RLS gives no update or delete rights, and a trigger rejects any update or delete. Every read of a patient file is logged. Owners search the log and export it as CSV. In production, also grant the API role only `INSERT, SELECT` on this table, and replicate it to write-once storage for the 5-year retention.

## 6. Messages

Outgoing messages are written to `outbox` in the same transaction as the change that causes them, in the recipient's language (FR-LNG-02). A worker in the API process (`services/outbox.ts`, on unless `OUTBOX_WORKER=off`) sends rows whose `send_after` has passed, locking them with `FOR UPDATE SKIP LOCKED` so several API instances can run it. A failed send is retried with backoff (2, 4, 8, 16 minutes) and marked `failed` after five attempts. Only the development provider exists so far: it records the message as sent and fails any recipient ending in `0000`, for tests. The WhatsApp Business and SMS providers plug in through `setProvider`. See §12 for reminders.

## 7. Payments (FR-WEB-04)

`src/services/payments.ts` defines one `PaymentProvider` interface. The provider is chosen by country: Paymob or Fawry for Egypt, HyperPay or Moyasar for KSA, Stripe or Checkout.com for the UAE and international. Only a development provider exists today: the payment token `fail` declines and anything else succeeds.

## 8. Front end

* The React clinic app (`apps/web`) uses the design-system tokens and icons directly. Arabic is RTL and the default; English is the mirrored LTR screen (FR-LNG-01). The user's language is saved on their profile.
* The menu shows only modules the user can open. The server still enforces every check (2.3).
* Screens copy the design system's components, not just its tokens. The clinic home is `components/ClinicDashboard`: four figure cards (today, month revenue, plan acceptance, unpaid balances; each only for users with that module, from `GET /v1/clinic/dashboard`), today's chairs with one row per dentist, the patient in the chair on the jaw overview, and the waiting row. The public booking and visit pages follow `components/PatientApp`: day tiles, pill time slots split into morning, afternoon and evening, a footer with the price, and a button that names the day and time.
* The role editor follows FR-PERM-01..04. It groups the catalog by domain with one switch per module. Locked modules show which package or add-on unlocks them, and a dependency must be confirmed before it is granted.

## 9. Roadmap

| Phase | Scope | FRD | Status |
| --- | --- | --- | --- |
| **0. Platform core** | Tenancy + RLS, module catalog, package builder, website sign-up and trial, subscription lifecycle, roles and module permissions, users and branches, limits and add-ons, audit, clinic app shell | 2, 3, 4, 13.4 (part), 13.5 (part) | **Done** |
| 0.1 Hardening | Two-factor (authenticator app, SMS or e-mail code), password reset, rate limits, support access with the owner's consent, setup checklist, demo data and trial reminders (FR-TRI-01..03), payment gateways (Stripe, Moyasar, Paymob), WhatsApp Cloud / Infobip / Unifonic / SendGrid with delivery receipts, Admin console UI (§14) | FR-SEC-01, FR-ACC-03, 14.5, FR-WEB-04 | **Done** (tax e-invoicing, ETA and ZATCA, moves to phase 4) |
| **1. Clinical core** | Scheduling, patient file and medical history, odontogram, treatment plans, billing, e-prescribing with safety checks, e-consent | 5.1, 5.5, 7.1, 11.1, 12.1, 13.1 | **Done: API and clinic screens** (§11) |
| 1.1 Clinical follow-ups | Reminders and online booking (§12); schedule week and list views with drag to move; patient wallet; inventory with bills of materials, deducted when a procedure is done (FR-ODO-05); printed Rx and consent with QR verification (§13) | 5.1, 8.1–8.3, 12.3, 13.7 | **Done** |
| 2. Imaging & AI | AI X-ray detection, cloud imaging, device bridge agent, offline capture and sync, AI scribe, perio by voice, referral letters | 5.2, 5.3, 5.6, 6.x, 13.2 | **Done:** cloud imaging and viewer (§15), AI X-ray reading and image quality (§16), perio by voice, scribe and referral letters (§17), device bridge, scans and case package, offline mode (§18). CBCT segmentation (6.4) waits for a vendor model |
| 3. Patient app | Booking, records, medications, wallet, family, referrals, privacy controls | 16.3–16.5, 17 | **Done** (§19). Native store builds and push notifications wait for the app-store accounts |
| 4. Revenue & operations | E-invoicing (ETA, ZATCA), claim rails (Nphies), insurance automation, inventory, lab cases, commission, true cost | 11, 12 | Done (§20–§22) |
| 5. Intelligence & prediction | KPIs, huddle, forecasts, no-show, group roll-up; prediction models in Phases 1, 2 and 3 | 9, 10 | Done (§23–§24); PRD-ORTHO, PRD-IMPLANT and PRD-ENDO need imaging models and are not built |
| 6. Partners & growth | Partner portal, lab design workflow, omnichannel inbox, coaching, marketplace, open API | 3.5, 15, 16.1–16.2, 12.4, 13.3 | **6a done** (§25): digital lab workspace, partner portal, design approval, checklists, case conversation. LAB-AIDESIGN waits for a vendor 3D model. **6b done** (§26): omnichannel inbox, ambient coaching. **6c done** (§27, §28): supplies marketplace; open API with OAuth 2.0, webhooks and the app marketplace. **All phases done** |

## 10. Business decisions

1. **Pricing unit.** *Decided:* a package has one price per clinic, whatever the number of branches. Branches beyond the package limit are bought as the `EXTRA-BRANCH` add-on. MRR is the package's monthly price plus its active add-ons.
2. **Trial end.** *Decided:* an unpaid trial goes to `past_due` (same 7-day grace period and banner), then `suspended`. The FRD's table does not say this explicitly.
3. **Patient visibility across branches.** *Decided:* a patient appears in a branch once registered or seen there (`patient_branches`), and the file itself is shared.
4. **User-management module.** It is a module (`PLT-IAM`), so a Branch Manager can be granted it (FR-USR-01). Non-owners can assign roles only inside their own branches and never the owner role.
5. **Discount approval** is a core module (`TPL-DISC`), because permissions are granted per module. The Branch Manager template has it. A discount above the owner's percentage (`tenants.discount_approval_pct`, default 10%) entered by someone without it waits for approval, and an option with a pending discount cannot be accepted (FR-TPL-05).
6. **Working hours** restrict booking only once a dentist has hours set for that branch. A new dentist can be booked straight away.
7. **What counts as a message.** *Decided for now:* only WhatsApp and SMS messages to a patient count against the package's monthly `messages` limit. Welcome, invite and billing messages to the clinic do not. When the limit is reached, patient messages stay queued as `failed` with the reason and the log shows a banner.
8. **Booking link.** Each clinic has a public `slug` (`/book/<slug>`), generated at sign-up and editable by the owner. Services and dentists are switched on for online booking clinic-wide; a dentist appears in a branch only with working hours there. A patient who books online is matched to an existing file by mobile number, otherwise a new file is created.
9. **Data residency (NFR-05).** Plan: one deployment per country (EG, SA, AE) with the same code, and the tenant's country picks the region at sign-up. This is still to be decided with infrastructure.

## 11. Clinical core (phase 1)

* **Scheduling.** Postgres exclusion constraints (`btree_gist`) stop a dentist or a chair being booked twice, even under concurrent requests; the API answers `409 slot_taken`. Leaves and working hours are checked in the branch's timezone. Status moves follow a fixed map (booked → confirmed → arrived → in chair → completed; no-show; cancel needs a reason), and checked-in patients form the waiting room. The clinic screen is a day timeline by chair or by dentist, as in the design system's ClinicDashboard.
* **Medical file.** Entries carry a code (`term`) that the alert banner and the prescription checks understand. Clinic entries are verified on entry; entries from the patient app wait for review. Every read of the file is audited.
* **Odontogram.** Teeth are stored in FDI; ADA is a display setting. Chart entries are append-only: a new finding supersedes the old one (`superseded_at`), so the chart can be shown as it was on any earlier visit. Entries made by an accepted plan cannot be removed by hand. The chart screen is the design system's `components/OdontogramImage`: the same jaw photograph, the 28 traced teeth (`apps/web/src/jaw-teeth.ts`, copied unchanged), surfaces picked on the tooth, the kit's seven statuses and icons, pan and zoom, and upper/lower/both views. The FRD findings that the kit has no status for (caries, fracture, implant, mobility) appear as "other diagnoses" with a coloured dot. One save sends every changed tooth in one request. Notes per tooth plus one general note are stored in `chart_notes`.
* **Plans → chart → billing.** A plan has up to three options. Accepting one is an e-signature that locks prices, cancels the other options and puts the planned work on the chart. Marking an item done changes the chart to done and posts a charge at the locked price. A procedure outside any plan is charged at the branch price.
* **Billing.** Payments go into the user's open cash shift, and one receipt can be split across methods. Closing the shift compares counted cash with the float plus cash taken. Invoices and credit notes are numbered per clinic (`doc_sequences`); a credit note cannot exceed what is left on its invoice. E-invoicing (ETA, ZATCA) is phase 4.
* **E-prescribing.** A rule engine checks each drug against the patient's allergies (including cross-allergy), current medicines, conditions, age and drugs already on the prescription. Each alert gives its source and safer alternatives. A blocking alert (a documented allergy or a high-severity finding) needs a written reason, and every alert and decision is audited. Only the prescriber can sign; signing adds the drugs to the medication list.
* **E-consent.** The patient signs a template either on the clinic tablet or through a one-time WhatsApp link, which stops working after use.

## 12. Reminders and online booking (ENG-REM, ENG-BOOK)

* **Reminders (FR-REM-01..03).** Booking a visit queues a confirmation and a reminder at each of the clinic's `reminder_hours` (default 48 h and 3 h; up to three), on its `reminder_channel`. Moving a visit re-queues them; cancelling or a no-show cancels them. A message whose visit is no longer booked or confirmed when it is due is `skipped`. Completing a visit queues aftercare instructions (by procedure category, 30 minutes later) and, for procedures with `recall_months`, a recall; a new booking cancels a pending recall.
* **Patient replies (FR-REM-02).** Each message carries a private link (`/r/<token>`) where the patient confirms, cancels or asks for another time. Replies on WhatsApp/SMS arrive at `POST /v1/hooks/inbound-message` (shared secret in `x-hook-secret`), are matched to the patient's latest upcoming visit, and accept `1/2/3` or words in Arabic and English. A request for another time flags the visit on the schedule; moving it sends a new confirmation.
* **Online booking (FR-BOOK-01..03).** Owners turn it on per branch in Settings: slot step, gap between visits, minimum notice, how far ahead, an optional deposit (shown, not yet collected), and which services and dentists. Free times need the dentist's working hours, no overlap with visits or leave (with the gap), and a free chair. The booking re-checks the slot inside the transaction and the database constraints refuse a double booking. Booking closes when the package lacks `ENG-BOOK` or the clinic is read-only or suspended.
* **Still to do.** WhatsApp Business and SMS providers and their inbound webhooks; collecting the deposit; rate limit and CAPTCHA on the public booking endpoint (marked `TODO(NFR)` in the code); quiet hours for reminders.

## 13. Phase 1.1: schedule, wallet, inventory, printed documents

* **Schedule.** Day (by chair or by dentist), week and list views. A visit is moved by dragging it to another time, chair, dentist or day; the same server checks run as for a new booking, so a busy slot answers `409` and nothing moves. Dragging uses pointer events, so it works with a mouse and on a tablet.
* **Patient wallet (LOY-WALLET, FR-WAL-01..06).** Movements are append-only (`wallet_movements`); the balance is their sum. An overpayment goes to the wallet by itself. The wallet can pay only what is owed, never more. A refund held for approval reduces what is available; only the owner approves it, and a cash refund leaves the owner's open shift. The owner can adjust a balance with a reason.
* **Inventory (OPS-INV, FR-INV-01..03, FR-ODO-05).** Stock is kept in batches with expiry, per branch, plus a central warehouse (`branch_id` null). Receiving creates a batch; transfers, use and write-offs take first-expiry-first. Each procedure has a bill of materials (`procedure_materials`); marking it done takes those materials from the branch. If stock runs out the procedure still completes and the shortage is recorded, then shown on the inventory page. Counts post the difference as an adjustment. Alerts list items under their reorder level and batches expiring within 30 days.
* **Printed prescription and consent (FR-RX-06, FR-RX-08).** Signing gives the document a 10-character code (no I, L, O or U, so it reads well over the phone) and a SHA-256 fingerprint of what was signed. The print page (`/print/rx/:id`, `/print/consent/:id`) is an A5 sheet with the branch letterhead, the dentist's licence number and a QR to `/v/<code>`; the browser saves it as PDF, which keeps Arabic text correct. The public verify page shows the clinic, the dentist, the patient's first name and last initial and, for a prescription, the drugs; for a consent only who signed and when. If the stored record no longer matches its fingerprint, the page warns that the document changed. A signed prescription is sent to the patient on WhatsApp as a verify link. The patient signs a consent sent by link on `/consent/<token>`.

## 14. Phase 0.1: hardening

- **Sign-in (FR-SEC-01/02).** A password is followed by a code when the user turned on an authenticator
  app (RFC 6238, `lib/totp.ts`; the step last used is kept so one code opens one session) or when the
  owner requires two-factor for everyone; users without an app get the code by SMS, or by e-mail if
  they have no mobile. Codes live in `auth_challenges` as hashes, five tries, ten minutes. Password
  reset sends a one-time link and ends every session. Sessions time out after the clinic's idle limit.
- **Rate limits.** Fixed windows in memory (`lib/rate-limit.ts`): sign-in and codes per account and per
  IP, public booking per mobile, `/v1/public` and `/v1/hooks` per IP. One process for now; a shared store
  (Redis) comes with a second API instance.
- **Gateways.** `services/messaging.ts` sends WhatsApp through the Cloud API (approved templates
  `<name>_ar|_en`), SMS through Unifonic for +966/+971 and Infobip elsewhere, e-mail through SendGrid. A
  channel without keys prints to the console. `POST /v1/hooks/whatsapp` checks Meta's signature, takes
  patient replies (1/2/3) and delivery receipts (`outbox.delivery`). `services/payments.ts` charges
  through Stripe, Moyasar or Paymob by country; a 3-D Secure step returns `payment_action_required`.
- **Support access (FR-ACC-03).** Support never holds clinic credentials. The owner grants access in
  Settings for 1–72 hours, view-only by default. The admin opens a session (`POST
  /v1/admin/tenants/:id/support-session`, with a reason) that is tied to that consent: it ends when the
  consent ends or is revoked, a view-only session gets 403 `support_read_only` on any write, support
  cannot change its own access or the owner's sign-in, and every change it makes is written to the audit
  log with `via_support`. The clinic tab opens with `#support=<token>`, kept in `sessionStorage`, so the
  owner's own sign-in in the same browser is untouched.
- **Trial (FR-TRI-01..03).** `GET /clinic/setup` reports seven steps (branches, chairs, price list,
  team, roles, reminder messages, first appointment), each done by doing it; the owner can hide the
  card. Demo data (six patients and their visits, `is_demo`) loads and clears in one click and does not
  count against the patient limit. The lifecycle job runs hourly; on each day set in the Admin console
  (`platform_settings.trial_reminder_days`, default 7/3/1) the owner gets an e-mail with the checkout
  link, once per day, and a missed day sends only the nearest reminder.
- **Admin console** (`/admin`): clinics with MRR and actions (extend trial, change package, suspend,
  open as support), package editor with the package rules, add-ons and coupons, role templates,
  modules, leads, and platform settings.

## 15. Phase 2: imaging (IMG-CLOUD, FR-BRG-02, FR-CLD-01/03)

- **Files.** `lib/storage.ts` keeps files under `<tenant>/images/<id>/`: a local folder in development,
  any S3-compatible store in production (`S3_BUCKET`, `S3_ENDPOINT`, keys), signed with AWS Signature V4
  (checked against AWS's published example). Storage counts against the package's `storage_gb`.
- **Upload.** `POST /v1/clinic/patients/:id/images?name=…` with the file as the body. The format is read
  from the content (DICOM, JPEG, PNG, TIFF; STL, PLY, OBJ by name). The original is kept byte for byte;
  a preview (PNG for radiographs, JPEG for photos, ≤3000 px) and a 320 px thumbnail are made with sharp.
  DICOM: uncompressed and JPEG-baseline pixel data are windowed as the device set them (or stretched
  between percentiles), MONOCHROME1 is inverted, a volume previews its middle slice; pixel spacing,
  modality, study date and device are kept. Other compressions keep the original without a preview.
  A second copy of the same file for the same patient, or a retry with the same `client_ref`, returns the
  first image (FR-CLD-02).
- **Access.** Images belong to the patient, so they follow patient visibility: every branch the patient
  is linked to, for users assigned there (FR-CLD-01). `<img>` cannot send a bearer token, so the API hands
  out links signed for ten minutes (`/v1/files/images/:id/:variant?exp&sig`). Removal hides the image,
  keeps the file, needs a reason and is audited.
- **Viewer** (patient file, X-rays & photos tab): drag-and-drop or camera upload, timeline by date,
  zoom and pan, brightness, contrast, invert, length in mm (DICOM spacing or calibration on a known
  length), arrows and labels saved with the image, and two images side by side.


## 16. Phase 2b: AI radiograph reading and image quality (IMG-AIX, IMG-QC)

- **Provider.** `services/ai.ts` wraps the model behind `AiProvider`. `AI_PROVIDER=claude` (the default
  when `ANTHROPIC_API_KEY` is set) calls the Claude API with structured output (findings and quality issues
  checked against a schema) and server-side fallback on refusal; `AI_MODEL` picks the model. The preview is
  resized to the model's image size, boxes come back in its pixels and are scaled to the original.
  `AI_PROVIDER=fake` gives fixed, plausible output for demos and tests; `off` disables reading.
  Every reading is logged in `ai_usage` (tokens, model, image) for credits and cost.
- **When.** A radiograph (bitewing, periapical, panoramic, cephalometric) is marked `pending` on upload and
  read after the upload transaction commits (`db.afterCommit`), so the model call holds no transaction.
  `POST /images/:id/analyze` reads again; undecided AI proposals are replaced, decisions are kept.
- **Findings** (`image_findings`): caries, bone loss, periapical lesion, calculus, restoration, crown,
  root canal, implant, missing tooth — with FDI tooth, surfaces, box, confidence. AI findings start as
  `proposed`; nothing reaches the chart or patient-facing views until the dentist accepts (FR-AIX-02/03).
  Accepting writes the odontogram (caries → existing caries + planned filling; periapical lesion → planned
  root canal; restorations, crowns, root canals, implants, missing → existing); undoing supersedes those
  entries. The dentist can edit, reject, or mark a finding the model missed (accepted at once). Each
  decision is audited (`finding.accept|reject|reopen|add`).
- **Quality** (FR-IQC-01/02): exposure is measured from the pixels for every radiograph, even with no
  model; the model adds cone cut, missing apices, overlap, wrong side, motion, positioning. A `retake`
  issue shows a warning with a Retake button; the new image is linked by `retake_of`.
  `GET /imaging/quality` (Reports page) gives images, flagged and retaken per operator and branch.

## 17. Phase 2c: perio by voice, ambient scribe, referral letters (CLN-PERIO, CLN-SCRIBE, CLN-REF)

- **Perio** (`domain/perio.ts`, `routes/perio.ts`, patient file → Perio). Six sites per tooth: pocket,
  recession, bleeding, suppuration, plaque; mobility and furcation per tooth (FR-PER-01). One draft exam
  per patient; missing teeth and implants come from the odontogram; the screen saves as you type and a
  finished exam is frozen. Spoken or typed phrases ("سنة 16، 3 2 4، نزيف", "tooth 36 lingual 5 6 7 bleeding 2")
  are parsed by the API into site values and shown for confirmation before they are applied (FR-PER-02);
  the three values of a side follow the order the examiner walks the arch. Speech is recognised in the
  browser (ar-EG / en-US). Each exam is compared with the last finished one; sites whose pocket or
  attachment loss is 2 mm or more worse are outlined (FR-PER-03). The stored summary (mean pocket,
  bleeding %, sites ≥4 / ≥6 mm, max attachment loss) is what the perio risk model reads (FR-PER-04).
- **Scribe** (`routes/scribe.ts`, patient file → Notes). Recording starts only after the patient's
  consent is recorded, verbal or signed, with who took it (FR-SCR-01). The browser transcribes as the visit
  goes (Egyptian or Gulf Arabic, English) and also records the audio, uploaded at the end and deleted
  after the clinic's `audio_retention_days` (default 30) by the hourly job, or at once if the recording
  is discarded (FR-SCR-04). Ending charges the minutes against `ai_scribe_minutes` for the month
  (FR-SCR-05). The AI drafts complaint, findings, procedures, plan, prescriptions and next visit from the
  transcript and the record (`services/clinical-context.ts`); the dentist edits and signs, and only the
  signed note enters `clinical_notes` (FR-SCR-03). Notes can also be typed and signed directly.
- **Referral letters** (`routes/referrals.ts`, patient file → Referrals). One click drafts the letter
  from the record and the reason, with the chosen radiographs attached (FR-REFL-01). Only an approved
  letter prints or sends; editing takes it back to draft (FR-REFL-02). Sending by e-mail or WhatsApp
  queues a message with a private link (`/l/:token`, 90 days) where the colleague reads and prints the
  letter with the images; the link shows the patient's name and age but not the file number.

## 18. Phase 2d: device bridge, scans, offline mode (IMG-BRIDGE, IMG-SCAN, PLT-OFFLINE)

- **Bridge agent** (`apps/bridge`, no dependencies, Node 20+). Every sensor, panoramic, CBCT, camera,
  scanner and CAD program can export to a folder, so the agent watches folders rather than drivers
  (FR-BRG-03). The clinic makes a one-time code in Settings → Imaging devices (8 digits, 10 minutes, one
  use); `holool-bridge pair <server> <code>` trades it for the agent's own token (stored hashed). Settings
  then says which device sits at which chair, served by which computer and exporting to which folder; the
  Admin keeps the device list (`device_models`, Admin → Imaging devices). `holool-bridge run` asks for its
  folders every minute (the heartbeat: online, version, files waiting), watches them with fs.watch and a
  3-second scan, waits for a file to stop growing, and uploads it with its SHA-256 as `client_ref`.
  Files already in a folder when it is first watched are not sent. The file goes to the patient someone
  opened at that chair ("Capture at chair" in the patient's imaging tab, `chair_focus`, FR-BRG-01); with
  nobody open, or no internet, the agent keeps the file and retries with backoff, and a retry never makes
  a second image (FR-CLD-02). Removing the computer in Settings stops its token at once.
- **Scans** (FR-SCN-01). STL, PLY and OBJ are stored as originals and open in a three.js viewer (turn,
  zoom, wireframe), loaded only when a scan is opened. **Case package** (FR-SCN-02, `routes/scans.ts`):
  pick scans and photos, fill the lab prescription (restoration, teeth, material, shade, date, notes) and
  download one ZIP (`lib/zip.ts`) with the original files, `prescription.txt` and `case.json`, which
  exocad, 3Shape or a lab opens. The patient appears by initials and record number only. The design comes
  back as an ordinary STL/PLY/OBJ upload; linking it to a lab case comes with section 15 (phase 4).
- **Offline** (FR-OFF-01/02). A service worker (`public/sw.js`) keeps the app shell and the clinic data
  read today (per branch, up to 36 hours) and answers from them when the network is down; the home page
  quietly reads today's patients' files so they are there too (audited as `patient.offline_copy`).
  Check-in and visit status, chart entries, notes, medical history and payments made offline are kept in
  IndexedDB (`src/offline.ts`) and sent in order on reconnection. Every change the app sends carries an
  `Idempotency-Key`; the API stores the answer in the same transaction as the change
  (`idempotency_keys`, kept 7 days), so a change whose answer was lost is never done twice. A status
  change says what it saw (`expected_status`); if someone else moved the visit meanwhile, or the server
  refuses a change, it becomes a conflict the user resolves from the banner: apply mine, or keep theirs
  (FR-OFF-02). Signing out empties the data kept on the device.

## 19. Phase 3: patient app (FRD 17, ENG-BOOK, PLT-HIS, LOY-WALLET, LOY-FAMILY, LOY-REFER)

- **One account per mobile** (FR-MOB-01, `routes/patient-app.ts`, `/v1/patient`). A six-digit code by SMS
  (5 per number an hour, 5 tries, 10 minutes) signs in; sessions are platform rows (`patient_sessions`)
  and the token is of kind `patient`, which the clinic guards refuse. The account belongs to no clinic.
- **Profiles** (FR-MOB-02/03). `patient_links` joins the account to clinic records (tenant RLS): by a
  one-time invitation from the patient's file (link and QR, sent by WhatsApp or SMS, 7 days), or by the
  clinic's reception QR (`/app/c/<slug>`), which finds the record by the verified mobile and first name or
  opens a new one. Whoever pays for a family (`families.payer_patient_id`) also sees the members' records;
  these links follow the family as the clinic changes it. Each call names a profile (`/p/:link/...`), runs
  in that clinic's transaction and offers only what the clinic's package includes; a clinic in read-only
  access can be read but not changed from the app.
- **What the app does**: home with the next visit (confirm, reschedule, cancel), booking against the same
  free slots as online booking (rescheduling books the new time and cancels the old one in one
  transaction), the file as the clinic keeps it plus the visit notes the dentist shares (FR-MED-02) and
  radiographs, prescriptions, treatment plans accepted and signed in the app (`acceptPlan`, channel
  `app`), consent forms, statement, wallet and points, family balances (payer only) and transfers
  (FR-FAM-05), the referral link and its rewards, privacy and data requests, and a printable summary
  (FR-MED-10). The web app is a PWA under `/app`, in the phone's language at first.
- **The patient's own entries** (FR-MED-03..08). Conditions, allergies, medications, tests, surgeries,
  reports and vaccinations live on the account (`patient_entries`, platform RLS). An uploaded PDF or photo
  is read by the AI (`readHealthDocument`) into proposed entries, each with a dental alert where it matters
  (HbA1c, anticoagulants, bisphosphonates, platelets...); nothing is saved until the patient confirms.
  Entries are copied into every clinic the patient shares their file with (`medical_items.source =
  'patient'`, unverified, `patient_entry_id`), raise alerts there marked as patient-reported, and the
  dentist verifies them; an edit clears the verification, and hiding, deleting or stopping sharing takes
  them out. A payer adds entries to a family member's file.
- **Loyalty and referrals** (FR-FAM-02/03, FR-RFP-01..04, `services/loyalty.ts`). The owner sets points
  per 100 paid and per visit, the value of a point and when points expire (Settings → Points and
  referrals). Points are earned on payments (not the wallet's own money) and on completed visits, and their
  value goes into the wallet; expired points take their value back (hourly). A new patient who comes by a
  referral link or code is tagged with the referrer, and the referrer's wallet gets the clinic's reward
  when that patient first pays. The referral report shows who brought whom and what was paid.
- **Privacy** (FR-MOB-06/07). Marketing, recording and sharing consents are kept on the record with their
  time; the patient can stop sharing their own entries with a clinic. Export and deletion requests reach
  the owner (Settings → Patient data requests) who closes them; deleting the account removes the
  patient's own entries, ends every session and link, and sends each clinic a deletion request, since
  clinics keep the records the law requires.


## 20. Phase 4a: e-invoicing and local payments (RCM-EINV, FR-EINV-01..04)

- **VAT on every invoice**. Price lists include VAT, so the patient's total never changes; the split is
  worked back from it (`domain/einvoice.ts`) and stored on the invoice (`subtotal`, `vat`, `vat_rate`,
  `vat_category`). KSA: 15 %, zero-rated (`Z`, VATEX-SA-HEA) for a Saudi patient (the patient's
  `nationality`, asked for in KSA clinics); UAE 5 %; Egypt exempt (`E`). A credit note takes its
  invoice's rate.
- **The authority document** (`services/einvoice.ts`), built in the transaction that issues the invoice or
  credit note when the owner turns e-invoicing on (Settings → E-invoicing). The tenant row is locked so the
  counter and the chain stay in order.
  - KSA (ZATCA phase 2): UBL 2.1 XML for a simplified tax invoice (B2C, reporting), ICV and PIH, the hash
    of the invoice without its extensions and QR, an ECDSA secp256k1 signature, and the TLV QR (seller,
    VAT number, time, total, VAT, hash, signature, public key). The clinic's key is made on first use and
    kept in `tenants.tax`, until onboarding replaces it with the CSID's.
  - Egypt (ETA e-receipt v1.2): the receipt JSON, its UUID (SHA-256 of the ETA serialisation), the
    previous receipt's UUID and, for a return, the original's; the QR links to the receipt on the ETA
    portal.
- **Sending**. After commit the document goes to ZATCA (`/invoices/reporting/single`, CSID basic auth) or
  ETA (OAuth for the POS, `/api/v1/receiptsubmissions`); without credentials a development authority
  accepts it. Network and server errors are retried with backoff by the worker (every minute). Our own
  check of the seller's details (ZATCA BR-KSA rules, ETA RIN/activity/POS) runs first: a document that
  would be rejected waits as `rejected` with the reasons, like one the authority rejects. After the clinic
  fixes its details it is rebuilt at the head of the chain and sent again (FR-EINV-03, Settings →
  E-invoice status, which also downloads the XML or JSON). Secrets are never sent back to the browser.
- **The printed invoice** (`/print/invoice/:id`) shows the lines, the VAT split and the authority's QR.
- **Local ways to pay** (FR-EINV-04). The desk offers only the country's methods: Egypt cash, card, bank
  transfer, mobile wallet, InstaPay, Fawry, valU; KSA adds mada and Apple Pay; UAE Apple Pay.
- **Card payment links**. From the patient's account the desk sends a link (WhatsApp, SMS, or copied; 7
  days). The patient pays on `/pay/<token>` through the country's gateway (Paymob, Moyasar, Stripe, as for
  subscriptions); the receipt is recorded with method `card_link`, outside any cash drawer, and earns
  points like any payment. A link is paid once; it can be cancelled while open. In development the page's
  card form stands in for the gateway's hosted card fields, which a live deployment loads with the
  gateway's publishable key.

## 21. Phase 4b: insurance (RCM-RAILS, RCM-ELIG, RCM-SCRUB, RCM-DENY, RCM-AIC; FRD 11.2–11.6)

- **Payers and rules** (Insurance → Payers, owner). Each payer has a rail (`nphies` in KSA,
  `eclaimlink`/`shafafiya` in the UAE, `uhia`/`tpa` in Egypt, `manual` anywhere) and rules kept as JSON:
  coverage % by procedure category (with a default), co-pay %, annual limit, codes or categories that
  need an X-ray, a narrative or a pre-authorisation, a pre-authorisation amount, exclusions, waiting
  periods and frequency limits. The policy document's text is kept for the coordinator. The rules are
  pure functions in `domain/insurance.ts` (`estimateShare`, `scrubClaim`), so they are tested without a
  database.
- **Policies and eligibility** (FR-ELG-01). A patient's policies sit on the Insurance tab. "Check
  eligibility" asks the payer through its rail; the worker also checks every patient booked in the next
  two days, at most once a day, and links the answer to the visit. The answer (eligible, coverage,
  co-pay, limit used and remaining) is stored on the policy and in `eligibility_checks`.
- **What the patient will pay** (FR-ELG-02, FR-TPL-03). Each plan option shows the insurance share and
  the patient share, with the reason when a line is not fully covered (excluded, waiting period, not
  covered, co-pay, limit reached). The desk can send the estimate to the patient by WhatsApp or SMS.
- **Claims and pre-authorisations** (FR-CLM-01..03). A claim is made from the patient's charges not yet
  claimed; a pre-authorisation from planned procedures. On creation each line is priced by the rules,
  radiographs of the tooth from the last six months (and panoramics) are attached, and the claim is
  checked: policy not active, tooth missing or not FDI, X-ray or narrative required, pre-authorisation
  required, frequency limit, duplicate, excluded. Each problem names its line and offers its fix (attach
  X-ray, draft narrative, edit tooth, remove line). With RCM-SCRUB a claim with errors cannot be sent.
  The narrative is drafted by the AI from the record and the claim, and the dentist edits and approves it.
- **Rails** (`services/rails.ts`). NPHIES: a FHIR R4 message Bundle (`eligibility-request`,
  `claim-request`, `priorauth-request`) with Claim, Coverage and Patient, and the ClaimResponse read back.
  DHA eClaimLink and DoH Shafafiya: the Claim.Submission XML through the DHPO SOAP service, and the
  remittance advice read back. Without the clinic's credentials (Insurance → Rail connections; secrets are
  never sent back) a development rail answers from the payer's rules. Egypt's UHIA and TPAs, and manual
  payers, are sent outside the system and their answer is entered by hand. The worker polls electronic
  rails every minute for decisions and payments.
- **Money**. When a claim is sent, each charge carries its insurance share; the payer's decision replaces
  it with what was approved. The patient's balance is charges − insurance share − credit notes − payments,
  so a denial moves the amount back to the patient. Payments from the payer are recorded against the
  claim (by the rail or by hand) until the approved amount is paid.
- **Denials and appeals** (FR-DEN-01..03, RCM-DENY). The queue lists rejected and partly approved claims,
  oldest first, with the amount denied and a suggested fix from the denial reason. The AI drafts an appeal
  letter from the record, the claim and the policy; the user edits and sends it and the claim goes back
  to the payer. The report gives the denial rate by payer, reason or dentist for the last six months.
- **Coordinator** (FR-AIC-01, RCM-AIC). Questions about a patient's policy are answered from the payer's
  rules and policy document only, with the lines used.

## 22. Phase 4c: lab cases, commission, true cost, orthodontic contracts (OPS-LAB, OPS-COMM, OPS-COST, RCM-ORTHO)

Migration `017_operations.sql`; pure rules in `domain/operations.ts`, queries in `services/operations.ts`, routes in `routes/operations.ts`.

**Lab cases (OPS-LAB).** A case (`LAB-000001`) belongs to a patient, a dentist and optionally a plan item. When the item is completed the case is linked to its charge. Status moves `sent → at_lab → returned → fitted`; `returned → at_lab` sends it back, and `cancelled` is allowed until it returns. Every move is an event. A case is flagged `overdue` after its due date and `fit_soon` when the fit visit is within two days of the due date. Both flags show in the lab list, the dashboard banner and the patient's lab tab. A remake opens a new case pointing to the old one, with a reason (fit, shade, contact, breakage, other). This gives a remake rate per lab.

**Commission (OPS-COMM).** Each charge now carries `dentist_id` (the plan's dentist, otherwise whoever posted it). One scheme per dentist, chosen from:
- `production`: percentage of what was billed.
- `collection`: percentage of what was collected. Receipts and insurer payments are matched to charges oldest first, up to the end of the month.
- `per_procedure`: a fixed amount per procedure code, plus a default.
- `salary_plus`: a fixed salary plus a percentage.

Lab cost is deducted from the base when the scheme says so. Lab cost is the case linked to the charge or plan item; a case linked to neither is deducted in the month it came back. The monthly statement lists each line: procedure, lab, orthodontic revenue recognised, salary. A dentist sees only their own statement; the owner sees all of them. When the month is over, closing it freezes a copy and the copy is served from then on. The owner can export the month as CSV for payroll.

**True cost (OPS-COST).** For each completed procedure, cost is the sum of:
- materials actually issued (stock movements × unit cost, falling back to the latest batch cost);
- lab cost;
- the dentist's share under their scheme;
- chair time (`default_minutes` × the chair-hour rate set in Settings).

Margin is reported by procedure, dentist or branch for any date range. Orthodontic instalments are left out so the contract is not counted twice.

**Orthodontic contracts (RCM-ORTHO).** A contract (`ORT-000001`) has a total, a down payment and N monthly instalments over a treatment length. The last instalment absorbs rounding. Billing:
- Instalments that are due are posted as charges by the 60-second worker. Creating a contract posts whatever is already due.
- Completing a contract bills the rest.
- Cancelling deletes the instalments not yet billed.

Revenue is recognised straight-line over the treatment months, separately from billing. A completed contract recognises the rest in its last month; a cancelled one recognises only what was billed. The report per month shows billed, recognised and deferred revenue.

**Packaging.** Lab cases are in every package that has OPS-LAB. Commission, true cost and orthodontic contracts are add-ons (ADDON-COMM, ADDON-COST, ADDON-ORTHO), as are denial management and the insurance Q&A (ADDON-DENY, ADDON-AIC). The Group package includes them all. Every route checks the module and returns `module_not_subscribed` otherwise.

## 23. Phase 5a: practice intelligence (BI-KPI, BI-HUDDLE, BI-MISSED, BI-FCST, BI-NOSHOW, BI-GROUP; FRD §10)

Migration `018_intelligence.sql`; pure rules in `domain/intelligence.ts`, queries in `services/intelligence.ts`, routes in `routes/intelligence.ts`.

**KPIs (BI-KPI).** Eight figures for any range, branch, dentist and procedure: production, collections, new patients, case acceptance, average plan value, no-show rate, chair utilisation and recall return. Each is compared with the period of the same length just before it. Collections filtered by dentist or procedure use the same oldest-first matching as commission. A dentist without BI-GROUP who is not the owner always sees only their own figures (FR-KPI-03).

**Morning huddle (BI-HUDDLE).** One row per visit of the day with what the team should raise: balance owed, accepted treatment not yet booked, overdue recall, insurance not verified, birthday, medical alert and high no-show risk. The owner chooses a send time and the roles that receive it. The 60-second worker sends it once per branch per day on WhatsApp (`huddle_sends`).

**Missed treatment (BI-MISSED).** Accepted or presented plan items with no future booking, ranked by value × likelihood of acceptance × (1 + urgency). Each patient can get a reminder (WhatsApp or SMS) or have a call logged with its outcome.

**No-show prediction and smart fill (BI-NOSHOW).** Every new booking (desk, online or app) gets a score from model `ns-1.0`. The score is a logistic over the patient's history, late cancels, whether they are new, lead time, channel, hour and day, and the factors are stored with it. Above the clinic's threshold the booking gets an extra reminder three hours before and, if the clinic chooses, a deposit link. When a visit more than two hours ahead is cancelled, up to five matching patients from the waitlist get a link. The first to accept gets the slot (row lock; the others see `slot_taken`).

**Cash forecast (BI-FCST).** 52 weeks, starting Saturday. Money in comes from bookings (price × (1 − no-show risk)), accepted plans (85% over 12 weeks), orthodontic instalments, insurance due 30 days after submission, and a run rate for new work. Money out is recurring costs plus lab costs. Saved what-if scenarios (more dentists or chairs, price change, extra monthly cost) are compared side by side with the current position. Owner only.

**Group and reporting (BI-GROUP).** Branch comparison with ranks and a CSV export, plus dataset downloads (charges, receipts, appointments, plans, patients — without names or phones). Owners can create API keys (`hk_…`, shown once, stored as SHA-256) for the read-only reporting API at `/v1/reporting` (branches, KPIs, datasets).

**Packaging.** Pro has KPIs, huddle and missed treatment. Forecast, no-show and group are add-ons (ADDON-FCST, ADDON-NOSHOW, ADDON-GROUP), all included in the Group package.

## 24. Phase 5b: clinical prediction models (PRD-CARIES, PRD-PERIO, PRD-SURG, pilot PRD-SYS; FRD §9)

Migration `019_predictions.sql`. The rules are pure functions in `domain/predictions.ts`; the inputs are gathered in `services/predictions.ts`; the routes are in `routes/predictions.ts`.

**Common rules (FR-PRD-01..06).**
- Each score stores its level, value, factors (code, direction, weight, value), model version and the time it was computed.
- Scores are recomputed whenever the risk tab is opened, the patient's habits change, or an extraction is about to be completed. A new score is written only if its inputs hash changed (inputs plus the live version); the old score is kept as history.
- If key inputs are missing, the status is `insufficient`, with no level, and the missing inputs are listed. Optional inputs that are missing are listed alongside a score.
- A dentist can agree or disagree with a score, and must give a reason to disagree. There is one answer per dentist per score, stored in `prediction_feedback`.
- Pilot models carry a visible label. The Admin turns them on per clinic (`tenant_module_grants`); that switch alone is enough, whatever the package.
- Versions are listed in code and in `prediction_model_versions`, with one live version per model. The Admin can make any version live; choosing an older one is the rollback, and scores are recomputed on their next read.
- The admin page shows scores, clinics, dentist agreement and accuracy. Accuracy for caries: whether new caries appeared within a year of the score. For perio: whether more 4 mm+ pockets appeared at the next exam, at least 90 days later.

**Caries risk (`car-1.1`; `car-1.0` kept for rollback).** A points model in the style of CAMBRA.
- Inputs: active lesions (from the chart and accepted X-ray findings), restorations in the last 3 years, sugar, plaque from the last perio exam, dry mouth (from conditions or drying medicines), diabetes, age and fluoride.
- Key inputs: a charted mouth, diet and fluoride.
- Output: low, moderate, high or extreme; a recall interval (12, 6, 3 or 3 months); and a prevention package (fluoride varnish, sealants under 18, diet counselling). The package is added to a draft plan in one click.

**Perio progression (`per-1.0`).**
- Stage (2018) comes from the largest attachment loss (pocket depth plus recession, less 1 mm) and from X-ray bone loss, raised by complexity: 6 mm+ pockets or furcation give stage III; five or more lost teeth or a collapsing bite give stage IV.
- Extent is localized or generalized, with 30% of teeth as the cut-off.
- Grade comes from direct evidence (an earlier exam at least 6 months before), otherwise from % bone loss divided by age, otherwise B. Smoking 10+ a day raises it to C. Diabetes raises it to at least B.
- Outputs:
  - a 12-month progression probability (logistic);
  - a 10-year tooth-loss probability per tooth, from pocket depth, mobility, furcation, bone loss, smoking, diabetes and whether the tooth is a molar;
  - a maintenance interval;
  - a specialist referral flag for stage III/IV or grade C;
  - a scaling and root planing plus maintenance plan.

**Surgical risk (`srg-1.0`).** One score for each planned extraction or coronectomy on a live plan.
- MRONJ: based on the antiresorptive, its indication (osteoporosis or cancer) and years of use (AAOMS 2022, rounded). It is raised by age over 65, the lower jaw, steroids, diabetes and smoking. Duration and, for zoledronate, pamidronate and denosumab, the indication are key inputs. They are recorded on the medication entry (`medical_items.data`: since, route, indication).
- Nerve proximity: assessed for 38 and 48 on a CBCT. AI proposes no contact, within 2 mm, or contact (`nerveProximity` in the AI layer; Claude in production, a fixed reading in the fake). The dentist confirms or changes it.
- A high score, or a patient on an antiresorptive with missing data, requires the dentist to acknowledge the alert before the item can be completed. Completing it otherwise fails with `surgical_alert_unacknowledged`. The acknowledgement and its note are audited, and the score must be acknowledged again if its inputs change.

**Pilot: undiagnosed diabetes (`sys-0.1`).**
- Inputs: age, BMI, mobile teeth, recession sites and bleeding.
- It suggests an HbA1c test for moderate or high results, and stands down if diabetes is already recorded.

**Habits.** `patient_risk_factors` holds what the record does not: sugar, fluoride, smoking (and cigarettes per day), height and weight.

**Packaging.**
- Pro includes caries and perio.
- Surgical alerts are an add-on (ADDON-SURG) and are included in Group.
- PRD-SYS, PRD-IMPLANT and PRD-ENDO are pilots enabled by the Admin.
- The risk tab appears for any user with at least one prediction module.

## 25. Phase 6a: digital lab and partners (LAB-WS, LAB-FLOW, LAB-PARTNER, LAB-COMMS, FR-PKG-12..16, PRT-*; FRD §3.5, §15)

Migration `020_lab_workspace.sql`. Rules: `domain/lab.ts`. Case logic: `services/lab.ts`. Clinic routes: `routes/lab.ts` (`/v1/clinic`). Partner routes: `routes/partner.ts` (`/v1/partner`).

**One page per case (LAB-WS).**
- The Phase 4c lab case gains a product type, material, stage and partner.
- Stages: new → design → approval → production → delivered → fitted, plus cancelled. The old status field is kept in step with the stage.
- The page holds the prescription, files in slots (scans, photos, design, lab output, invoice, voice, other), the stage tracker, the checklist, the conversation and the history. Every upload, download, stage move and review is an event.
- Files are versioned per slot. An X-ray or photo can be attached from imaging without uploading it again. Clinic files have a "shared with the lab" switch.
- Board (by stage) and list views, filtered by dentist, branch, partner, product, stage and due date. Cases due back after the fitting appointment are flagged `at_risk`.

**Design and production (LAB-FLOW).**
- A design upload creates a new pending version, moves the case to approval, and sends the dentist a WhatsApp link.
- The dentist approves it, which ticks the design steps and moves the case to production. Or they reject it with a required reason, which moves the case back to design.
- The production checklist comes from a per-product template: FRD defaults, which the owner can edit. Production steps can't be ticked before the design is approved. Ticking the last step marks the case delivered.
- On delivery with no fitting booked, the patient gets a WhatsApp message to book the fitting.

**Partners (LAB-PARTNER, FR-PKG-12..16, PRT-*).**
- Labs and aligner companies are tenants of kind `partner` on their own packages (portal, flow, comms), with limits on connected clinics and active cases.
- A clinic invites a partner by e-mail. The partner accepts with the link, either signed in or by starting a partner trial from the invite page.
- A partner sees only cases assigned to it through an active link, and only files marked shared. It sees the patient as a short reference (name initial, sex, age), never the file or mobile.
- RLS `partner_side` policies give this access in the database itself.
- Revoking a link returns the partner's open cases to the clinic. A suspended partner can't receive new cases.
- The partner uploads designs and output, ticks steps, and records its invoice, which becomes the case cost and so feeds commission and true cost.
- The clinic's partner table shows each partner's cases, open cases, average turnaround and remake rate.

**Conversation (LAB-COMMS).**
- Threaded comments on the case, optionally tagged to a tooth or pinned to a point on a shared photo. 3D-scan pins are approximated by photo pins.
- @mentions notify clinic staff and make them followers. A partner can mention only the case's followers.
- Voice notes are recorded in the browser. Messages between Arabic and English are auto-translated (`translate` in the AI layer), with the original one click away.
- AI summary of the thread and open questions (`summarizeCase`).
- Translation and summaries spend AI credits on the actor's tenant.

**Not built.** LAB-AIDESIGN (FR-AID: AI crown and aligner design proposals) needs a vendor 3D design model.

## 26. Phase 6b: omnichannel inbox and ambient coaching (LOY-INBOX, LOY-COACH; FRD §16.1, §16.2)
**One thread per patient (LOY-INBOX).**
- Channels: WhatsApp and SMS (existing inbound hook and WhatsApp webhook), Messenger and Instagram (`/v1/hooks/meta`, signed with the app secret), the website chat (`/chat/<clinic>`) and the patient app chat.
- Inbound messages are routed to a clinic by the connected channel (`inbox_channels`), else by the last message the clinic sent to that number, else by a unique patient mobile.
- A known patient's messages land on their single conversation; the clinic's own reminders and confirmations are shown in the same thread. Unknown senders become leads and can be linked to a patient later; linking merges the threads.
- A phone number is trusted only on WhatsApp and SMS. Other channels match by their own handle; a matching mobile is only offered as a suggestion.
- Replies to an understood reminder answer ("1" to confirm) are logged without marking the thread unread.

**Working the inbox.**
- Status (open, pending, closed), assignee and team. Replying to an unassigned thread assigns it to the replier. Closing records a resolution; a new message reopens it as a new spell.
- Internal notes are never sent. Replies go out through the outbox on the chosen channel (WhatsApp, SMS, Meta page token, web chat, app).
- Approved reply templates with {name}, {clinic} and {booking_link}. "Help me" drafts a reply from approved templates only (AI credits).
- From the thread: book, move or cancel a visit (logged as events) and send a payment link (needs billing).
- Visibility follows branches: staff see their branches' threads and threads assigned to them.
- Response stats per agent and channel: replies, average and median first response, resolved, time to resolve.

**Bot.** On channels with the bot on, the first message gets the welcome template and later ones the closest bot template by keywords. Asking for a person, a third bot turn or no matching template hands over to staff.

**Ambient coaching (LOY-COACH).**
- After a dentist signs a scribe visit with consent and a long enough transcript, the AI reviews how the plan was presented: seven themes (options, cost, benefits, risks, visual aids, next step, invited questions), strengths, things to try and the patient's unanswered questions, with a 1–5 score.
- Reviews are private to the dentist. The owner sees each person; branch trends show only branches with at least two dentists and no names.
- Accepted against declined visits (plan outcome within 30 days) show which themes differ.
- The owner can backfill reviews for earlier signed visits.

**Fixed on the way.** The offline prefetch of today's patient files asked for every section, including billing a dentist isn't granted. It now asks only for the sections the role opens.

## 27. Phase 6c-1: supplies marketplace and delivery (OPS-MKT, GTM-SUPPLY; FRD §12.4, §14.4)
**Catalog (FR-MKT-01).** Platform tables, not per clinic: `supply_vendors` (HOLOOL or an approved distributor, one currency each, delivery days and fee, minimum order) and `supply_products` (per supplier: SKU, category, stock unit, units per pack, pack price). The Admin edits both in the console. A clinic sees active suppliers in its subscription currency. The seed holds HOLOOL in every currency and two Egyptian distributors, with the starter stock SKUs.

**Orders.**
- `purchase_orders` (one supplier and one delivery place per order: a branch, or the central warehouse for the owner), `purchase_order_lines` (pack price fixed on the line), `purchase_order_events`.
- Status: draft → approved → confirmed → shipped → delivered → received; cancelled before shipping.
- A clinic builds a cart per supplier in the catalog and turns it into a draft. Draft lines can be edited and keep their ids.
- Approval is one tap (FR-MKT-02). It fixes the money: delivery (free with the GTM-SUPPLY bundle), the bundle's supplies credit, and the total counted against the month's budget. Below the supplier minimum it is refused. Over the budget only the owner can approve.

**Low stock and auto-reorder (FR-MKT-02, FR-MKT-04).**
- A stock item can be tied to a catalog product, with auto-reorder and a pack quantity.
- The worker (every minute) and "check now" open a draft per branch and supplier for linked items at or under their reorder level that are not already on an open order. The quantity is the set pack count, else enough packs to reach twice the reorder level.
- Auto-reorder items go on their own order, which is approved at once while the owner's monthly budget allows. Otherwise it waits as a draft marked over budget.

**Delivery and receipt (FR-MKT-03, FR-SUP-02).**
- HOLOOL logistics sees every clinic's approved orders in the Admin console and moves them to confirmed, shipped (carrier, tracking, expected date) and delivered.
- The clinic receives the order (any time after approval), with less than ordered, batch and expiry if needed. Receipt adds the stock to the order's place at pack price ÷ pack size, as an inventory receive referencing the order.
- A product received for the first time becomes a stock item tied to it.

**Bundle (FR-SUP-01).** The `supplies_credit` package limit is a monthly credit. The `EXTRA-SUPPLY-1000` add-on raises it; the ADDON-SUPPLY add-on (module GTM-SUPPLY) makes delivery free. The Group package includes 2,000 a month. Credit is used on approval, oldest orders first.

## 28. Phase 6c-2: open API and app marketplace (PLT-API; FRD §13.3, FR-API-01/02)
**Apps.** `api_apps` is a platform table. The Admin registers an app (developer, category, redirect URIs, the scopes it may ask for, an optional webhook URL). The client secret is shown once and only its SHA-256 is kept; it can be rotated. The webhook secret is shown at registration. Status: draft → certified → suspended. Clinics see and can install certified apps only. Narrowing an app's scopes narrows every installation at once.

**Scopes.** `patients.read`, `patients.write`, `appointments.read`, `invoices.read`, `clinical.read`. Nothing reaches medical history, users, roles or the subscription.

**OAuth 2.0 (authorization code, RFC 6749 + PKCE S256).**
- The app sends the owner to `/oauth/authorize` in the clinic web app. The consent screen shows the app, what each scope means in plain words, and the events it will hear about. Only the owner can allow.
- Allowing installs the app (`app_installations`, one active per clinic and app; allowing again replaces the grant) and returns a one-time code, valid 10 minutes, to the registered redirect URI with `state`. Denying returns `error=access_denied`.
- `POST /v1/oauth/token` swaps the code for an access token (1 hour) and a refresh token (30 days, rotated on every use). Client auth is in the body or HTTP Basic. Errors follow the RFC shape. `POST /v1/oauth/revoke` ends a token.
- Tokens are stored hashed (`oauth_tokens`). Removing the app revokes all of them and drops pending events.

**The API (`/v1/open`).** The `openApi(scope)` guard finds the token, checks that the installation is active, the app certified, the clinic has PLT-API and is not locked, and that the scope was granted (`insufficient_scope`). It then runs the handler under the clinic's RLS context, like a staff request, and counts usage on the installation.
- Endpoints: `/me`, patients (list, get, create), appointments (by range, at most 93 days), invoices with lines, and a patient's signed clinical notes and procedures. Lists use cursor paging (`data`, `has_more`, `next_cursor`).
- Limit: 600 requests a minute per token; the token endpoint 60 a minute per IP.
- `/v1/open/openapi.json` is the OpenAPI 3.1 description, and `/developers` renders it.

**Webhooks.** Every change is already audited, so `audit()` also maps the action to an event (`patient.created`, `appointment.status_changed`, `invoice.issued`, `payment.received`, `clinical.note_signed`, …). It queues a `webhook_deliveries` row for each active installation of a certified app that has a webhook URL and the event's scope.
- The worker posts the JSON with `x-holool-event`, `x-holool-delivery` and `x-holool-signature: t=<unix>,v1=<HMAC-SHA256 of "t.body">`.
- On a non-2xx answer it retries with backoff up to 8 times, then marks the delivery failed.
- In development, `POST /v1/dev/webhook-sink` answers 204 for testing; it is not registered in production.

**Clinic screens.**
- "Connected apps" (PLT-API) lists installed apps: what each reaches, requests, events delivered or failed, who installed it, last use. It also shows the delivery log and has remove.
- The marketplace tab lists certified apps. Everyone with the module sees the page; only the owner installs or removes.
- The Admin console has "API apps": register, edit, certify/suspend, new secret.

**Packages.** PLT-API is in Pro and Group.
