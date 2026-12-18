// Explicit .js: this module is checked with plain Node, which does not resolve
// extensionless paths the way Vite does.
import { normalizeRow, normalizeKey, pick, LINKS, SOURCE } from './csv.js'
import { linkFor } from './xlsxSheet.js'
import { normalizeGradeId, isMavericks } from '../lib/grades.js'

/**
 * Reads the school's "Trip app" sheet: ONE tab, one row-group per grade, one
 * row per batch.
 *
 *   Grades | Destination | Dates | Starting Text | Parent Orientation |
 *   Student Orientation | Itinerary (nucleus) (link) | Travel details | Safety
 *
 * This is not the eight-tab schema in docs/SHEET-SCHEMA.md. The school wrote
 * this one, so it wins; `assembleTrip` stays for the other shape and the two
 * are told apart by their headers, never by configuration.
 *
 * The grade cell is merged across a grade's rows, so CSV gives it only on the
 * first row and blanks afterwards — hence the carry-forward. Losing that turns
 * every batch after the first into an orphan row that silently vanishes.
 */

const FLAT_MARKERS = ['destination', 'headertext', 'startingtext', 'parentorientation', 'studentorientation', 'tripname']

/** True when the rows look like the Trip app sheet rather than a Trips tab. */
export function looksLikeTripApp(rows) {
  const first = rows?.[0]
  if (!first) return false
  const keys = Object.keys(normalizeRow(first))
  return FLAT_MARKERS.filter((m) => keys.includes(m)).length >= 2
}

const val = (row, ...aliases) => String(pick(row, ...aliases) || '').trim()

/**
 * The school renames headers as it goes — "Dates" became "Dates/ Sections" and
 * "Starting Text" became "Header Text" between two reads on the same day, which
 * silently emptied the hero and the overview. Every read of these two columns
 * goes through these lists; never inline a single header name.
 */
const DATE_ALIASES = ['datessections', 'dates', 'datesection', 'date', 'tripdates']
/**
 * The junior tab split its old one-cell "Dates" into TWO columns (2026-11-27):
 * `Dates` now holds the real dates per batch and a new `Sections` column holds
 * the section names, both written as "Batch 1: … ⏎ Batch 2: …". Sections used to
 * be read off the Dates cell, so without this column the junior grades lost
 * every section name (and section matching) the moment real dates arrived.
 */
const SECTION_ALIASES = ['sections', 'section', 'batchsections']

/**
 * A row's Dates cell, with its separate Sections cell folded back in so every
 * reader sees the senior shape it already understands:
 *
 *   Dates:    "Batch 1: 6-7 January 2027 ⏎ Batch 2: 11-12 January 2027"
 *   Sections: "Batch 1: Trust, Concord, Peace ⏎ Batch 2: Hope, Truth, Harmony"
 *   ->        "Batch 1: 6-7 January 2027 ⏎ Section: Trust, Concord, Peace ⏎
 *              Batch 2: 11-12 January 2027 ⏎ Section: Hope, Truth, Harmony"
 *
 * Segments are paired by the batch NUMBER the school typed, not by position, so
 * a missing batch in one column cannot shift the other's sections onto it. A
 * row with no Sections column (the senior SS tab) is returned untouched.
 */
function datesCell(row) {
  const dates = val(row, ...DATE_ALIASES)
  const sections = val(row, ...SECTION_ALIASES)
  if (!sections) return dates
  const secSegs = splitBatchSegments(sections, 1)
  if (!secSegs) return dates ? `${dates}\nSection: ${sections}` : `Section: ${sections}`
  const dateSegs = splitBatchSegments(dates, 1) || []
  const flat = (s) => String(s || '').replace(/\s*\n\s*/g, ' ').trim()
  const dateOf = new Map(dateSegs.map((seg) => [seg.label, flat(seg.text)]))
  const secOf = new Map(secSegs.map((seg) => [seg.label, flat(seg.text)]))
  const labels = [...new Set([...dateSegs, ...secSegs].map((seg) => seg.label))]
  return labels
    .map((label) => {
      const sec = secOf.get(label)
      return `${label}: ${dateOf.get(label) || ''}${sec ? `\nSection: ${sec}` : ''}`
    })
    .join('\n')
}

const OVERVIEW_ALIASES = ['headertext', 'startingtext', 'header', 'starttext', 'intro', 'introduction', 'overview']
/**
 * Optional column for naming a trip, when one grade runs more than one and the
 * destination alone does not say which is which.
 *
 * NOT how MLC is modelled — that was the first reading of the school's request
 * and it was wrong. MLC is its own entry in `GRADES` with its own card after
 * Grade 12; see `src/lib/grades.js`. This column is for the other thing they
 * described: "sometime batch wise different trips so one grade have many trips".
 */
const TRIPNAME_ALIASES = ['tripname', 'trip', 'programme', 'program', 'camp', 'triptype', 'tripcode']

/** Groups the flat rows by grade, carrying the merged grade cell downwards. */
export function groupByGrade(rows) {
  const groups = new Map()
  let currentGrade = ''

  for (const raw of rows) {
    const row = normalizeRow(raw)
    const cell = val(row, 'grades', 'grade', 'class')
    if (cell) {
      const id = normalizeGradeId(cell)
      // A grade cell that cannot be read still ENDS the previous group. Keeping
      // the carry-forward here silently filed the sheet's "MlC" row (Manali)
      // under Grade 11, showing one group's trip to another's parents.
      if (!id) console.warn(`[trip app] ignoring rows for "${cell}" — not a grade this app knows.`)
      currentGrade = id || ''
    }
    if (!currentGrade) continue

    // A row that carries nothing but the merged grade cell is padding.
    // LINKS is an object and SOURCE is the row's tab index, so both must be
    // skipped here or every blank row counts as filled and the grouping silently
    // takes in the sheet's empty rows.
    const hasContent = Object.entries(row).some(
      ([k, v]) =>
        k !== 'grades' && k !== 'grade' && k !== LINKS && k !== SOURCE && String(v || '').trim()
    )
    if (!hasContent) continue

    if (!groups.has(currentGrade)) groups.set(currentGrade, [])
    groups.get(currentGrade).push(row)
  }
  return groups
}

/**
 * Every one of these columns is meant to hold a link, and the school fills them
 * with smart chips. A chip's URL is absent from the CSV export — 0 of 22 cells
 * carried one — but present in the workbook export, which is what the sheets
 * adapter now reads (`xlsxSheet.js`). So a cell's link comes from one of two
 * places: the text itself when someone pasted a plain URL, or `linkFor(row, …)`
 * when it is a chip.
 */
const BATCH_LINK_COLUMNS = [
  { aliases: ['parentorientation', 'parentsorientation', 'parentorientationdeck'], category: 'Parent orientation' },
  { aliases: ['studentorientation', 'studentsorientation'], category: 'Student orientation' },
  { aliases: ['itinerarynucleuslink', 'itinerarylink', 'itinerarynucleus', 'itinerary'], category: 'Itinerary' },
  /**
   * The batch's student list, added 2026-08-19 on the school's instruction ("add one tab
   * after itinary student list, take list links in the sheet of trip app main sheet").
   *
   * A BATCH column, not a common one: a list is exactly a batch's travelling group, so
   * reading it across the whole grade would put both batches' lists on both cards.
   *
   * The aliases cover the spellings the sheet is likely to use, because the column does
   * not exist in the workbook yet — this reads it the moment someone adds it, and the tab
   * simply does not appear until then. `normalize.js` strips spaces, case and punctuation
   * from headers, so "Student List (link)" and "student list link" both land here.
   */
  {
    aliases: ['studentlistlink', 'studentlist', 'studentslist', 'studentslistlink', 'studentnamelist', 'namelist'],
    category: 'Student list',
  },
]

/**
 * The reporting venue: where children are dropped off, as a PICTURE on Travel
 * details (2026-11-26). Every grade reports to ONE venue, so this is one photo
 * per trip — the first link found down the trip's rows, a smart chip or a pasted
 * URL.
 */
const VENUE_ALIASES = ['reportingvenue', 'reportingvenueimage', 'reportingvenuephoto', 'venue', 'venueimage']

function venueFrom(rows) {
  for (const row of rows) {
    const cell = val(row, ...VENUE_ALIASES)
    if (!cell) continue
    const url = linkFor(row, ...VENUE_ALIASES) || cell.match(/https?:\/\/\S+/i)?.[0]
    if (url) return url
  }
  return ''
}

/**
 * Common to the whole grade. The school fills these once, on the merged first
 * row of the group, so they must be read across every row — reading only the
 * student's own batch row loses them for everyone in Batch 2.
 */
const COMMON_LINK_COLUMNS = [
  { aliases: ['picfolderlink', 'picfolder', 'photos', 'photofolder'], category: 'Photos' },
  { aliases: ['lastyearspicforaddinginpage', 'lastyearspic', 'lastyearphotos'], category: 'Photos from last year' },
]

/**
 * Read as TEXT and printed on the page, per the school's instruction: a parent
 * should not have to open a file to learn what to pack. If one of these cells
 * holds a URL instead, it still becomes a card — the check is per cell, so the
 * two can be mixed while the sheet is being filled in.
 */
const TEXT_COLUMNS = [
  { key: 'safety', aliases: ['safetyguidelines', 'safety'], category: 'Safety' },
  { key: 'doDonts', aliases: ['dodonts', 'dodont', 'dosanddonts'], category: "Do's and don'ts" },
  { key: 'carry', aliases: ['thingstocarry', 'packinglist'], category: 'Things to carry' },
]

/**
 * Carries the three guideline columns DOWN the tab, the way the school fills them
 * in: one poster set typed on the first row of a section, blank on every row below.
 *
 * The junior-school tab is filled exactly like that — Safety, Do's and don'ts and
 * Things to carry sit on the SR.KG row and no other row on the tab carries them
 * (measured 2026-08-26) — so without this, Grades 1 to 6 open with none of the three
 * sections while the sheet plainly holds a deck for them. It is the same instruction
 * the senior tab already satisfies row by row: the school's "these posters were not
 * reflected in all grades", and the button Grade 7 has "same every where".
 *
 * Carried PER TAB and never across one. The junior school has its own packing deck
 * ("Things-to-carry (JS)", a different file from the senior one), so letting the
 * senior tab's last row reach the junior tab would show a Grade 1 parent the wrong
 * list. Rows arrive tagged with `SOURCE` by `xlsxSheet.js`; a source-less row (the
 * CSV path, one tab) is one tab by definition.
 *
 * Two things it deliberately will not do:
 *   - overwrite. A cell the school filled in always wins, so a grade with its own
 *     poster keeps it.
 *   - fill a padding row. A row carrying nothing but a merged grade cell would
 *     become "content" and `groupByGrade` would take it in as an extra batch.
 */
export function carryGuidelines(rows) {
  const held = new Map()

  return (rows || []).map((raw) => {
    const row = normalizeRow(raw)
    const tab = row[SOURCE] ?? 0
    const ownContent = Object.entries(row).some(
      ([k, v]) =>
        k !== 'grades' && k !== 'grade' && k !== LINKS && k !== SOURCE && String(v || '').trim()
    )

    let filled = null
    for (const col of TEXT_COLUMNS) {
      const key = `${tab}|${col.key}`
      const cell = val(row, ...col.aliases)
      if (cell) {
        held.set(key, { text: cell, url: linkFor(row, ...col.aliases) })
        continue
      }
      const above = ownContent && held.get(key)
      if (!above) continue
      // Copied, never mutated: the workbook's rows are shared with every other
      // read of the same page load.
      if (!filled) filled = { ...row, [LINKS]: { ...(row[LINKS] || {}) } }
      const into = normalizeKey(col.aliases[0])
      filled[into] = above.text
      if (above.url) filled[LINKS][into] = above.url
    }
    return filled || row
  })
}

/**
 * One document card per link cell.
 *
 * A cell holding a smart chip has no URL, and the school's sheet is entirely
 * chips today. Those become **pending** cards — the name is shown, the card does
 * not open anything, and it says so — because hiding them removed whole tabs and
 * a parent could not tell that an orientation deck exists at all. The names are
 * still collected so the caller can report exactly which cells need fixing.
 *
 * `fileNamesOnly` is for the text columns: prose in one of those is guidance to
 * print, not a lost link, so only a leftover chip file name becomes a card.
 *
 * Chip URLs are resolved in **every** column, including the three text ones
 * (2026-08-14, reversing the 2026-08-13 rule that held them back). The argument
 * for holding back was that a working poster link makes those tabs look finished
 * while the text a parent needs is still missing. In practice the sheet's text
 * cells have stayed chips, so the choice was between a link a parent can open
 * and a dashed card they cannot — and the link wins. If the school later pastes
 * the text in, the cell stops being a chip and prints as text anyway.
 */
function documentsFrom(
  rows,
  columns,
  lostLinks,
  { labelWithBatch = true, fileNamesOnly = false, labelOf = null } = {}
) {
  const out = []
  const seen = new Set()
  // `labelOf` is keyed by row and the caller builds it from the WHOLE grade group.
  // Deriving labels from `rows` here was wrong whenever `rows` had been filtered to one
  // parent's batch: a single row cannot collide with anything, so `batchLabels` trusted
  // the sheet's text, and a Batch 2 parent's cards came out tagged "B1".
  const labels = labelWithBatch && !labelOf ? batchLabels(rows) : []
  rows.forEach((row, i) => {
    const batch = labelWithBatch ? (labelOf ? labelOf.get(row) || '' : labels[i]) : ''
    for (const col of columns) {
      const cell = val(row, ...col.aliases)
      if (!cell) continue
      // A common column repeated down the group is one document, not several.
      const key = `${col.category}|${cell}|${batch}`
      if (seen.has(key)) continue
      seen.add(key)

      // A pasted URL is its own link; a smart chip carries its URL beside the
      // cell, recovered from the workbook export.
      const chipUrl = isUrl(cell) ? '' : linkFor(row, ...col.aliases)

      /**
       * In a text column, prose is guidance to print and only a FILE becomes a
       * card. A resolvable link is what makes a cell a file — its name does not,
       * and used not to be consulted at all: the test was the shape of the name,
       * so the junior school's new packing deck, named "Things-to-carry (JS)",
       * failed it on the space alone. That dropped the deck off the page and
       * printed its file name as a packing instruction (2026-08-26).
       *
       * The name test stays for the cell with no link to check — a leftover chip
       * name still becomes a pending card there, so a parent can see the file
       * exists.
       */
      if (fileNamesOnly && !isUrl(cell) && !chipUrl && !looksLikeFileName(cell)) continue

      if (!isUrl(cell) && !chipUrl) {
        lostLinks.push(`${col.category}: "${cell}"`)
        // The chip's own name is the best label there is — it says which grade,
        // batch and destination the file is for.
        out.push({ grade: '', label: cell, url: '', category: col.category, batch, pending: true })
        continue
      }

      out.push({
        grade: '',
        // Which batch this file belongs to, kept as its own field so the page can
        // group a category's files and show the batches side by side. Reading it
        // back out of the label is not possible: a chip's label is whatever the
        // school named the file.
        batch,
        // A chip names the file itself ("G7 B1 … Parent's Orientation"), which
        // says more than the column ever could; a bare URL has no name, so the
        // column and batch have to supply one.
        label: chipUrl ? readableName(cell) : batch ? `${col.category} — ${batch}` : col.category,
        url: chipUrl || cell,
        category: col.category,
      })
    }
  })
  return out
}

/**
 * A Google Sheets smart chip exports as its display text with the URL dropped,
 * so a cell that is not a URL cannot become a link. Treated as text instead of
 * guessing, and reported once per load so the cause is visible.
 */
function isUrl(s) {
  return /^https?:\/\//i.test(s)
}

/**
 * A single hyphen/underscore-joined token with no spaces — the shape a chip's
 * display name leaves behind. Real guidance is a sentence, so it has spaces.
 */
function looksLikeFileName(s) {
  return !/\s/.test(s) && /[-_]/.test(s)
}

/**
 * "safety-guidelines-poster" is a file name, and on a card a parent clicks it
 * should read like a title. Only slugs are touched — a chip that already has a
 * real name ("G7 B1 … Parent's Orientation") is left exactly as the school
 * wrote it.
 */
function readableName(s) {
  if (!looksLikeFileName(s)) return s
  const words = s.replace(/[-_]+/g, ' ').trim()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/** "Batch 1: 12-19 December 2026 …" -> "Batch 1". */
function batchLabel(row, i, total) {
  const dates = datesCell(row)
  // A row whose cell holds EVERY batch (the junior school's shape) is not one
  // batch's row, so it carries no batch label: its decks and lists belong to the
  // whole grade, and tagging them "B1" would tell a Batch 3 parent the file is
  // not theirs.
  if (splitBatchSegments(dates)) return ''
  const m = dates.match(/batch\s*\d+/i)
  if (m) return m[0].replace(/\s+/g, ' ')
  return total > 1 ? `Batch ${i + 1}` : ''
}

/** "Batch 2: 13-20 December 2026" -> "13-20 December 2026". */
function stripBatchPrefix(s) {
  return String(s || '').replace(/^batch\s*\d+\s*[:–-]\s*/i, '').trim()
}

/**
 * One label per row of a grade's group, with collisions broken by position.
 *
 * The sheet's own text is trusted first, and normally that is right. But Grade
 * 7 currently has **both** of its rows reading "Batch 1:" (measured 2026-08-14 —
 * the second should say Batch 2), and taking that at face value does two
 * visible kinds of damage: the Orientation tab shows two cards labelled
 * identically, and because the label is part of `documentsFrom`'s de-duplication
 * key, two batches that also share a file name collapse into one card and a
 * whole batch's deck disappears.
 *
 * Position is the only thing that still distinguishes the rows once the text
 * does not, so it wins when the text repeats. A single-row group is left alone:
 * there is nothing to collide with, and renumbering it would invent a batch.
 */
function batchLabels(rows) {
  const raw = rows.map((row, i) => batchLabel(row, i, rows.length))
  if (rows.length < 2) return raw

  const seen = new Map()
  for (const label of raw) seen.set(label, (seen.get(label) || 0) + 1)

  // Silent on purpose: this runs once per document column as well as for the
  // batch list itself, so warning here said the same thing four times. The
  // caller reports it once instead.
  return raw.map((label, i) => (!label || seen.get(label) === 1 ? label : `Batch ${i + 1}`))
}

/** True when the sheet's own batch text repeated and position had to take over. */
function batchLabelsCollided(rows) {
  if (rows.length < 2) return false
  const raw = rows.map((row, i) => batchLabel(row, i, rows.length))
  return new Set(raw.filter(Boolean)).size !== raw.filter(Boolean).length
}

/**
 * Every "Batch N:" segment of ONE cell, or null when the cell holds at most one.
 *
 * The junior school writes all of a grade's batches into a single Dates/Sections
 * cell (measured 2026-10-12, Jambughoda):
 *
 *   "Batch 1: TL, Fortitude, Resilience, Valour
 *    Batch 2: Responsibility, Courage, Mettle
 *    Batch 3: Tenacity, Freedom"
 *
 * The senior sheet gives each batch its own ROW, so this cell was read as one
 * batch: the Overview showed a single card tagged "Batch 1" carrying the first
 * batch's sections as its headline and the other two batches printed under it as
 * detail, which is what a parent of a Tenacity child saw and could not place.
 * Splitting on the labels the school itself typed turns the one cell back into
 * one card per batch, and leaves a cell with a single label (or none) untouched.
 */
function splitBatchSegments(cell, min = 2) {
  const text = String(cell || '')
  const marks = [...text.matchAll(/batch\s*(\d+)\s*[:\u2013-]/gi)]
  if (marks.length < Math.max(1, min)) return null
  return marks.map((m, i) => ({
    label: `Batch ${m[1]}`,
    // Up to the next label, with the separator the school used between segments
    // ("…Valour, Batch 2: …") trimmed off the end of this one.
    text: text
      .slice(m.index + m[0].length, i + 1 < marks.length ? marks[i + 1].index : text.length)
      .replace(/[,;\s]+$/, '')
      .trim(),
  }))
}

/**
 * Section names out of a Dates cell. The school writes them two ways:
 *
 *   "Batch 1: 12-19 December 2026\n\nSection: Acuity, Cognizance, Idea & Perspicacity"
 *   "Batch 1: Ardour, Elan, Exuberance, Rhapsody."
 *
 * so a "Section:" line is used when present, and otherwise the text after the
 * batch label is read as the list. Anything containing a digit is a date, not a
 * section.
 */
export function sectionsOf(row) {
  const cell = datesCell(row)
  if (!cell) return []

  // Every "Section:" line, not just the first — a junior cell, once its Sections
  // column is folded in, carries one per batch.
  const explicitAll = [...cell.matchAll(/sections?\s*:\s*([^\n]+)/gi)].map((m) => m[1])
  const explicit = explicitAll.length ? [null, explicitAll.join(',')] : null
  // A cell holding every batch lists every batch's sections, so all of them
  // belong to this row — reading only the first match said a Batch 3 child was
  // not listed against this trip at all.
  const segments = splitBatchSegments(cell)
  const source = explicit
    ? explicit[1]
    : segments
      ? segments.map((seg) => seg.text.split('\n')[0]).join(',')
      : (cell.match(/batch\s*\d+\s*:\s*([^\n]+)/i)?.[1] ?? '')

  return source
    .split(/[,&]|\band\b/i)
    .map((s) => s.replace(/[.\s]+$/, '').trim().toLowerCase())
    .filter((s) => s && !/\d/.test(s))
}

/**
 * One batch's section names as the school typed them, for the student list's batch tabs.
 * Same two spellings as `sectionsOf`: a "Section:" line, or a first line with no date in it.
 */
function batchSectionNames(text) {
  const t = String(text || '')
  const explicit = [...t.matchAll(/sections?\s*:\s*([^\n]+)/gi)].map((m) => m[1])
  const source = explicit.length ? explicit.join(',') : (t.split('\n')[0] || '')
  return source
    .split(/[,&/]|\band\b/i)
    .map((s) => s.replace(/[.\s]+$/, '').trim())
    .filter((s) => s && !/\d/.test(s))
}

const sameSection = (a, b) => normalizeSection(a) === normalizeSection(b)

/** The key two spellings of one section share ("Mavericks - 5" and "MLC" included). */
export const sectionKey = (s) => normalizeSection(s)

/**
 * "Mavericks -7" and "mavericks-7" are the same section. So are "Mavericks - 5"
 * and the sheet's "MLC": the roster and the trip sheet name one programme two
 * ways, and Grade 5's Batch 1 lists it as "MLC".
 */
function normalizeSection(s) {
  if (isMavericks(s)) return 'mlc'
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '')
}

/**
 * Splits one grade's rows into TRIPS, because a grade does not always travel to
 * one place. Grade 11 goes batch-wise to different destinations (the school,
 * 2026-08-21: "sometime batch wise different trips so one grade have many
 * trips"), and until now the second destination was silently discarded —
 * `firstWith` took the first non-empty Destination cell for the whole grade, so
 * both batches were labelled with one trip's name, and the two trips' safety
 * rules and packing lists were pooled into one list shown to everyone.
 *
 * **The Destination cell is the divider, and no new column is needed.** It is
 * already how the school types the sheet:
 *
 *   - a row WITH a Destination starts a new trip
 *   - a row with it BLANK is another batch of the trip above
 *
 * So Grades 7-10 — destination typed once on the merged first row, blank on the
 * continuation rows — come out as exactly one trip with two batches, unchanged.
 * Grade 11 becomes two trips the moment its second destination is filled in.
 *
 * Rows before the first Destination cell stay with the first group: a grade
 * whose destination has not been decided yet is still one trip, not a headless
 * one plus a real one.
 */
const destinationOf = (row) => val(row, 'destination', 'place', 'location')
const tripNameOf = (row) => val(row, ...TRIPNAME_ALIASES)
/** A row "names a trip" if it carries either identifying column. */
const namesATrip = (row) => !!(destinationOf(row) || tripNameOf(row))

export function splitIntoTrips(rows) {
  const out = []
  for (const row of rows) {
    const previous = out[out.length - 1]
    // A row that names a trip starts a new one — but only once the group it would
    // join is itself named. That is what keeps an unnamed leading row (a grade
    // whose destination is not decided yet) as the head of the first trip rather
    // than a phantom trip of its own.
    if (!previous || (namesATrip(row) && previous.some(namesATrip))) {
      out.push([row])
      continue
    }
    previous.push(row)
  }
  return out
}

/** What the trip switcher shows. One entry per trip the grade travels on. */
function tripOptionsFor(groups) {
  return groups.map((group, index) => {
    const dest = group.map(destinationOf).find(Boolean) || ''
    const name = group.map(tripNameOf).find(Boolean) || ''
    const dates = group
      .flatMap((r) => {
        // A junior row holds every batch's dates in one cell; list each of them.
        const cell = val(r, ...DATE_ALIASES)
        const segs = splitBatchSegments(cell)
        return segs
          ? segs.map((seg) => seg.text.split('\n')[0].trim())
          : [stripBatchPrefix((cell.split('\n')[0] || '').trim())]
      })
      .filter(Boolean)
    return {
      index,
      /**
       * The destination is the headline because it is what a parent recognises
       * from the school's letter. A trip name rides alongside it as a short tag
       * rather than replacing it: a name alone would not tell a parent where
       * their child is going, and a destination alone would not tell them which
       * of the grade's two groups this is.
       */
      title: dest || name || 'Educational trip',
      name: dest ? name : '',
      dates: [...new Set(dates)].join('  ·  '),
      batchCount: group.length,
    }
  })
}

/**
 * `tripIndex` picks which of the grade's trips to assemble. It defaults to the
 * first, so every existing caller keeps its behaviour; `trip.tripOptions` tells
 * the page whether there is more than one to offer.
 */
export function assembleTripApp(gradeId, rows, { section, tripIndex = 0 } = {}) {
  const groups = groupByGrade(carryGuidelines(rows))
  const forGrade = groups.get(gradeId)
  if (!forGrade || forGrade.length === 0) return null

  const tripGroups = splitIntoTrips(forGrade)
  const tripOptions = tripOptionsFor(tripGroups)
  // Out-of-range falls back to the first trip rather than blanking the page: a
  // stale bookmark pointing at a trip the sheet no longer has must still read.
  const all = tripGroups[tripIndex] || tripGroups[0]

  /**
   * **Every batch, for everyone** (2026-08-19). A grade travels in batches and a
   * student is in exactly one, so this used to narrow the dates, travel timings
   * and per-batch decks down to the batch the child's section was listed against.
   *
   * The school dropped that narrowing: students move between batches during the
   * term, and the sheet's section lists go stale the moment one does — a family
   * reading only their old batch's dates and train timings is worse off than a
   * family reading both batches and finding their own. Staff already saw every
   * batch, so the trip page is now the same page for parents and staff.
   *
   * Login and the grade/child picker are untouched: the section still arrives
   * here, it just no longer filters. `batchMatched` stays on the shape so the UI
   * can still say whether the sheet lists this section against a batch at all.
   */
  const matched = section ? all.filter((row) => sectionsOf(row).some((s) => sameSection(s, section))) : []
  const batchMatched = matched.length > 0

  if (section && !batchMatched && all.some((row) => sectionsOf(row).length)) {
    console.warn(
      `[trip app] ${gradeId}: section "${section}" is not listed against any batch in the sheet. ` +
        'Every batch is shown either way, but add it to the Dates/Sections cell so the sheet stays correct.'
    )
  }

  /**
   * How many of the grade's trips carry this column at all.
   *
   * This is what tells a MERGED cell apart from a per-trip one, and it has to be
   * counted rather than assumed. A merged cell exports its value onto the first
   * row it covers and blanks the rest, so a Header Text merged down the whole of
   * Grade 11 lands on Mokhamal's row alone. Before this, splitting the grade into
   * four trips left Ambapani, Kilad and Kevdi with `overview: ''` — and since
   * `buildSections` gates the Overview on it, three of the four trips lost the
   * tab entirely. The school caught it: "overview text for all you see this is
   * common".
   */
  const groupsCarrying = (aliases) =>
    tripGroups.filter((group) => group.some((r) => val(r, ...aliases))).length

  /**
   * The trip's own value, falling back to the grade's when the column is written
   * **once** across the whole grade — which is what a merged cell looks like
   * after the split, and is the school's own way of saying "this applies to all
   * of them".
   *
   * The `<= 1` guard is the whole safety of it, and it is deliberately not a
   * plain "fall back if empty". Where two trips each fill a column, neither
   * inherits the other's: that is how Manali's snow-gear briefing stays off the
   * Coorg parents' page. Sharing happens only where there is a single value in
   * the grade to share.
   */
  const firstWith = (...aliases) => {
    for (const row of all) {
      const v = val(row, ...aliases)
      if (v) return v
    }
    if (groupsCarrying(aliases) <= 1) {
      for (const row of forGrade) {
        const v = val(row, ...aliases)
        if (v) return v
      }
    }
    return ''
  }

  const destination = firstWith('destination', 'place', 'location')

  /**
   * The Dates cell holds two things: the batch's dates on the first line, then
   * its sections below. Only the first line belongs in the hero — the rest is
   * what tells a parent which batch their child is in, so it gets its own block
   * rather than being flattened into a one-line subtitle.
   */
  /**
   * Labels are computed over the WHOLE group, and `labelOf` exists because the
   * per-batch document columns still need a label looked up by row.
   *
   * This is what the school caught on 2026-08-17, back when a parent's page was
   * filtered to one batch: their child is in Acumen, which the sheet lists against
   * Batch 2, and the page said "Batch 1". `batchLabels` deliberately leaves a
   * one-row group alone, because renumbering a single row would invent a batch — so
   * filtering before labelling threw away the only thing that knew this row was the
   * second one. Nothing filters now, but keep labelling over `all`: it is the group
   * that carries the position.
   */
  const allLabels = batchLabels(all)
  const labelOf = new Map(all.map((row, i) => [row, allLabels[i]]))

  if (batchLabelsCollided(all)) {
    console.warn(
      `[trip app] ${gradeId}: more than one row carries the same batch name, so batches are being ` +
        'numbered by position instead. Correct the Dates/Sections cell in the sheet — the second ' +
        'batch should say "Batch 2".'
    )
  }

  const asCard = (label, text) => {
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean)
    return {
      label,
      headline: stripBatchPrefix(lines[0] || ''),
      detail: lines.slice(1).join('\n'),
      sections: batchSectionNames(text),
    }
  }

  const batches = all
    .flatMap((row, i) => {
      const cell = datesCell(row)
      if (!cell) return []
      // One cell, every batch: one card each, labelled as the school typed them.
      const segments = splitBatchSegments(cell)
      if (segments) return segments.map((seg) => asCard(seg.label, seg.text))
      const lines = cell.split('\n').map((l) => l.trim()).filter(Boolean)
      return [{
        label: allLabels[i],
        // The label sits in a pill immediately beside this line, so the cell's own
        // "Batch 2:" prefix is repetition at best — and a flat contradiction when the
        // sheet has both rows mislabelled and position has corrected the pill. Same
        // treatment `heroDates` already gives the Overview meta line.
        headline: stripBatchPrefix(lines[0] || ''),
        detail: lines.slice(1).join('\n'),
        sections: batchSectionNames(stripBatchPrefix(cell)),
      }]
    })

  // Travel details are prose per batch, not the structured legs the eight-tab
  // schema assumes, so each cell becomes one block with its batch as the title.
  const travel = all
    .map((row, i) => ({
      grade: gradeId,
      leg: allLabels[i] || 'Travel',
      trainNo: '',
      departure: '',
      platform: '',
      coachSeat: '',
      notes: val(row, 'traveldetails', 'travel', 'traveldetail'),
    }))
    .filter((t) => t.notes)

  const venue = venueFrom(all)

  const lostLinks = []
  const documents = [
    ...documentsFrom(all, BATCH_LINK_COLUMNS, lostLinks, { labelOf }),
    ...documentsFrom(all, COMMON_LINK_COLUMNS, lostLinks, { labelWithBatch: false }),
    // A text column holding a URL — or a chip pointing at one — is a poster.
    ...documentsFrom(all, TEXT_COLUMNS, lostLinks, {
      labelWithBatch: false,
      fileNamesOnly: true,
    }),
  ].map((d) => ({ ...d, grade: gradeId }))

  /** Text columns become lines on the page, one list item per line. */
  const textLines = (aliases) => {
    const collect = (rows) => {
      const seen = new Set()
      for (const row of rows) {
        const cell = val(row, ...aliases)
        // A cell that resolves to a file is a document, not guidance — whatever the
        // file is called. Same rule as `documentsFrom` above and the same reason:
        // "Things-to-carry (JS)" was being printed as a line a parent should pack.
        if (!cell || isUrl(cell) || linkFor(row, ...aliases)) continue
        for (const line of cell.split('\n')) {
          const t = line.replace(/^[-•*\s]+/, '').trim()
          // A chip's leftover file name ("safety-guidelines-poster") is not
          // guidance; printing it would read as a broken attachment.
          if (t && !looksLikeFileName(t)) seen.add(t)
        }
      }
      return [...seen]
    }
    const own = collect(all)
    if (own.length) return own
    // Same rule as `firstWith`: a list written once for the whole grade is a
    // merged cell and belongs to every trip. Written by two trips it stays with
    // each, never pooled — which is what would put one trip's packing list on
    // another trip's page.
    return groupsCarrying(aliases) <= 1 ? collect(forGrade) : []
  }

  /**
   * The sheet has ONE Do/Dont's column, so the two sides can only be told apart
   * by how the line starts ("Do: …" / "Don't: …"). Prefixed lines become the
   * two-column layout; anything unprefixed stays one list, so a school that just
   * types sentences still gets a correct page.
   */
  const dos = []
  const donts = []
  const doDonts = []
  for (const line of textLines(['dodonts', 'dodont', 'dosanddonts'])) {
    const m = line.match(/^(don'?ts?|dos?)\s*[:\-–—]\s*(.+)$/i)
    if (!m) doDonts.push(line)
    else if (/^don/i.test(m[1])) donts.push(m[2])
    else dos.push(m[2])
  }

  if (lostLinks.length) {
    console.warn(
      `[trip app] ${gradeId}: ${lostLinks.length} cell(s) hold a Google smart chip, which exports without its URL, ` +
        `so they cannot be linked. Paste the plain URL, or use =HYPERLINK("url","label"):\n  ` +
        lostLinks.join('\n  ')
    )
  }

  const media = all.flatMap((row) =>
    splitLinks(val(row, 'photos', 'photo', 'media', 'photosvideos', 'photoslinks')).map((url) => ({
      grade: gradeId,
      type: /\.(mp4|mov|webm)$/i.test(url) || /youtu|vimeo|video/i.test(url) ? 'video' : 'photo',
      url,
      caption: '',
    }))
  )

  return {
    grade: gradeId,
    title: destination || 'Educational trip',
    /**
     * Every trip this grade travels on, so the page can offer a switcher. Length
     * 1 for a grade with a single destination, which is all of 7-10 — the
     * switcher hides itself rather than showing a control with one option.
     */
    tripOptions,
    tripIndex: tripOptions[tripIndex] ? tripIndex : 0,
    /** The programme's name from the Trip name column, "" when unnamed. */
    tripName: firstWith(...TRIPNAME_ALIASES),
    dates: batches.map((b) => b.headline).filter(Boolean).join('  ·  '),
    batches,
    /**
     * False when the sheet does not list this child's section against any batch.
     * Every batch is shown either way — this is a data-quality signal, not a
     * switch, and it is what the console warning above reports on.
     */
    batchMatched,
    section: section || '',
    batchCount: all.length,
    status: 'confirmed',
    coverImage: '',
    overview: firstWith(...OVERVIEW_ALIASES),
    coordinator: firstWith('coordinator', 'tripcoordinator'),
    coordinatorPhone: firstWith('coordinatorphone', 'phone', 'contact'),
    coordinatorEmail: firstWith('coordinatoremail', 'email'),
    emergency: firstWith('emergency', 'emergencycontact'),
    itinerary: [],
    documents,
    safety: textLines(['safetyguidelines', 'safety']),
    doDonts,
    dos,
    donts,
    carry: textLines(['thingstocarry', 'packinglist']),
    reminders: [],
    travel,
    /** The reporting venue's photo URL, or '' — one per trip. */
    venue,
    media,
  }
}

/** One cell can hold several links, separated by newlines, commas or spaces. */
function splitLinks(cell) {
  if (!cell) return []
  return cell.split(/[\s,;]+/).map((s) => s.trim()).filter(isUrl)
}
