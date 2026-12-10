HOLOOL Dental is one connected platform for dental clinics and groups: a public website that sells packages, an admin console, the clinic web app, the patient mobile app and a partner portal for outside labs. The visual language follows the "Dental Clinic Preview" Figma kit: a clean white page, one strong blue, light grey sections, white cards with a fine border and a soft shadow, Inter for Latin text and real clinic photography. Every screen exists in Arabic (right to left) and English (left to right).

## The palette (from the Figma kit)

| Kit name | Hex | Token | Role |
| --- | --- | --- | --- |
| Primary | `#2563EB` | `primary` | Buttons, links, the chosen day and time, the visit happening now, icons, the logo |
| Blue scale, light | `#E6EDFE` | `brand` | Icon tiles, the active nav item, today's-appointments card, badges, the newsletter band |
| Background | `#F5F5F5` | `surface-200` | Alternating website sections, the dashboard canvas, quiet fills |
| White | `#FFFFFF` | `surface-100`, `card` | The page and every card |
| Dark | `#111827` | `ink` | Headings and body text |
| Gray | `#6B7280` | `ink-muted` | Secondary text |
| Light Gray | `#E5E7EB` | `line` | Card and field borders, dividers |
| Success | `#22C55E` | dot only | Too light for text (2.3:1): text and fills use `success` `#15803D` on `success-tint` |

The kit's Text colour `#0B0B0B` is not used: all text is `ink` `#111827`, so there is no black in the system.

## What makes it HOLOOL

- **White page, blue actions.** One `primary` blue for everything that acts or is selected; everything else is white, light grey and `ink` text.
- **Cards with a border and a soft shadow.** White cards with a 1px `line` border and `shadow-card`, `radius-lg`. Sections on the website alternate between white and `surface-200` grey.
- **Light-blue icon tiles.** Every icon on a card sits in a 44px `brand` tile in `primary` blue, as in the kit.
- **The tooth chart.** Teeth sit on the real dental arch, numbered in FDI. Use it wherever a patient is in focus: the chair card, the patient's record, the odontogram screen. The full charting screen (`components/OdontogramImage`) paints per-surface statuses onto a real jaw image that pans and zooms but never rotates; the flat chart is for overviews.
- **Real people, real rooms.** Photography of dentists, patients and treatment rooms with `radius-xl` corners. Dentists appear as round photo avatars.

## Content fundamentals

- Two languages, always. Arabic in friendly Egyptian everyday wording ("احجز موعد", "أكّد حضورك", "لسه ما وصلش"); English in plain sentence case ("Book a visit", "Confirm", "Not here yet"). The English screen is the Arabic screen mirrored: same order, same components, `dir="ltr"`.
- Buttons say what happens: "احجز الأحد 10:30", not "تأكيد". The same action keeps the same name everywhere.
- Use the dentist's term with the FDI tooth number: "حشو عصب، ضرس 36".
- Money: amount then currency ("350 ج.م"). Dates: Gregorian, plus Hijri where the clinic turns it on. Western digits. Wrap times and Latin names in an LTR isolate inside Arabic text.
- Label what is not live yet: Available, In development, Pilot, Planned. Never show a roadmap item as a working feature.
- No emoji, no all-caps labels.

## Visual foundations

**Colour.** Page `surface-100` white; website sections alternate with `surface-200` grey; the clinic app's canvas is `surface-200` with white cards. Text `ink`, secondary `ink-muted`. On `primary` use `on-ink` and `on-ink-muted`. Light-blue grounds take `brand-strong` text.

| Meaning | Ground | Text or mark |
| --- | --- | --- |
| Main action, selected, happening now | `primary` | `on-ink` |
| Active nav item, icon tiles, highlight card | `brand` | `brand-strong` or `ink` |
| Checkup and treatment appointments | `sky-tint` | `sky` |
| Hygiene, treated tooth, arrived, paid | `success-tint` | `success` |
| Orthodontics appointments, root canal | `violet-tint` | `violet` |
| Surgery and implants, crown, waiting, pending | `warning-tint` | `warning` |
| Overdue, cancelled, needs treatment | `danger-tint` | `danger` |
| Cosmetic restoration (tooth chart) | `cosmetic-tint` | `cosmetic` |
| Temporary crown (tooth chart) | `temp-tint` | `temp` |
| Finished, not arrived, extracted | `surface-200` | `ink-muted` |

Every coloured state also carries a word, so no state depends on colour alone.

**Type.** Inter for Latin text and all digits (the kit's typeface), Cairo for Arabic (`--font-sans`; the files are in `fonts/`). Headings are weight 700 with slightly tight tracking; names and buttons 600; text 400. `display` 72px for the website hero only (kit decision); `h2` 40px for website sections; `title` 28px for page titles; `heading` 20px for card titles and subheadings (kit decision); `figure` for the big number; `body-lg` for website leads; `body`, `small` and `caption` for the rest.

**Layout.** Website: 120px side margins on a 1440px page, an 80px top bar with the active link underlined in `primary`, a split hero (headline and two buttons beside a large photo with floating stat cards), centred section titles, three-column card grids, a photo collage beside a list of reasons, a light-blue newsletter band and a four-column footer. Clinic web app: a white sidebar with a `line` border on the start edge, the active item a `brand` pill with `brand-strong` text; a header with the greeting, search and the one `primary` action; a 12-column grid of white cards on the grey canvas; the day by chair, one row per dentist, the current time a `primary` line. Patient app: white screens, `primary` card for the next visit, light-blue icon tiles for shortcuts, a white floating tab bar with the active tab as a `brand` pill.

**Depth.** `shadow-card` under every card; `shadow-float` for things that float: the tab bar, menus, stat cards over a photo.

**Controls.** Buttons 44px (36px small, 56px large), pill shaped: filled `primary` or white outline. Inputs 44px, `radius-sm`, `line` border. Focus is a solid 2px `primary` ring with 2px offset.

## Iconography

Use the HOLOOL icon set in `assets/Icons/`: 23 outline icons on a 24px grid, 1.8px stroke, round caps and joins. Draw them inline in `primary` blue, inside a `brand` tile on cards; in the nav they are `ink-muted`, `primary` when active. 20px in dense UI, 24px in tiles. Mirror back and forward chevrons between languages; never mirror the tooth, clock or check. The set has no home, plus, chevron, user, file, lab or X-ray icon; the examples draw those in the same stroke style.

## Imagery

- Photos in `assets/Photos/` come from the Figma kit and the HOLOOL package. Confirm each licence before publishing, and never present a pictured person as a named dentist, a profile or a testimonial.
- Illustrations in `assets/Illustrations/` (clinic care, connectivity, supplies, AI assistant) are for empty states and feature art, on white. The connectivity drawing shows a partner's logo: use it only where that partnership is approved.
- The boards in `assets/Reference/` are visual references only.

## Logo

The mark is an outline tooth with a smile line inside, drawn in the icon set's 1.8px stroke: the outline in `primary` blue, the smile in light blue. Beside it set "HOLOOL Dental" in Inter 700, `ink`. Files and rules are in `assets/Logos/`. On a `primary` surface the mark and wordmark are white.
