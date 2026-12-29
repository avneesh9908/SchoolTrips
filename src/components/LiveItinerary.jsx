import { useEffect, useState } from 'react'
import { describeDoc } from '../lib/docPreview'
import { parseCsv } from '../data/csv'
import { useAuth } from '../auth/AuthContext'
import { readThroughServer, listTabs } from './LiveList'

/**
 * The day-by-day plan, read from the school's itinerary SHEET and drawn on the page
 * (2026-12-02: "show the itinerary here through a sheet").
 *
 * The sheet has no header row: one column holds either a day heading ("Day 2 - 13 Dec
 * (Sunday)") or a time, and the next holds the activity. So the rows are grouped by day
 * rather than drawn as a table with a header.
 *
 * Read with `/export?format=csv`, NOT `gviz/tq` like the student list. gviz types each
 * column by its majority value, so the time column became a time column and every
 * "Day N" text in it came back blank — Day 2 onwards vanished (measured on g7). The
 * export keeps the displayed text and answers with CORS. A private sheet falls back to
 * the server read, which also returns displayed text.
 */
export function LiveItinerary({ url, onResolved }) {
  const [state, setState] = useState({ status: 'loading' })
  const [tab, setTab] = useState('')
  const { session } = useAuth()
  const listPass = session?.listPass || ''

  useEffect(() => {
    const { kind, id } = describeDoc(url)
    const gid = (String(url || '').match(/[?#&]gid=(\d+)/) || [])[1]
    if (kind !== 'sheet' || !id) {
      setState({ status: 'error' })
      return
    }

    const readTab = (g) =>
      fetch(`https://docs.google.com/spreadsheets/d/${id}/export?format=csv` + (g ? `&gid=${g}` : ''))
        .then((res) => {
          if (!res.ok) throw new Error(String(res.status))
          return res.text()
        })
        .then((text) => {
          if (/^\s*</.test(text)) throw new Error('not shared')
          return parseCsv(text)
        })
        .catch(() => {
          if (!listPass) throw new Error('no pass')
          return readThroughServer(listPass, id, g)
        })

    /**
     * One file, several itineraries (2026-12-29, G5: "B1 has an itinerary, and B2 & 3 have
     * a separate itinerary ... create two different tabs"). The trip sheet links only one
     * of them, so when the linked tab is one of two or more visible "...Itinerary" tabs,
     * every one is read and shown as its own tab, named as the sheet names it.
     */
    const load = listTabs(id)
      .catch(() => null)
      .then((tabs) => {
        const itins = (tabs || []).filter((t) => /itinerar/i.test(t.name))
        const linked = gid || '0'
        if (itins.length < 2 || !itins.some((t) => t.gid === linked)) {
          return readTab(gid).then((rows) => ({ days: groupDays(rows) }))
        }
        return Promise.all(itins.map((t) => readTab(t.gid))).then((all) => ({
          days: groupDays(all[itins.findIndex((t) => t.gid === linked)]),
          plans: itins
            .map((t, i) => ({ id: t.gid, label: itineraryTabLabel(t.name), days: groupDays(all[i]) }))
            .filter((p) => p.days.length),
        }))
      })

    let live = true
    load
      .then((data) => live && setState({ status: 'ready', ...data }))
      .catch(() => live && setState({ status: 'error' }))

    return () => {
      live = false
    }
  }, [url, listPass])

  useEffect(() => {
    if (!onResolved || state.status === 'loading') return
    onResolved(state.status === 'error' ? 0 : state.days.length)
  }, [state, onResolved])

  if (state.status === 'loading') return <div className="live-list is-note">Loading…</div>
  // A private sheet (401 to an anonymous read, no server key) — the card's own
  // "Open the day-by-day plan" link is the answer, with no error line above it.
  if (state.status === 'error' || !state.days.length) return null

  const plans = state.plans?.length > 1 ? state.plans : null
  const current = plans && (plans.find((p) => p.id === tab) || plans[0])
  const days = current ? current.days : state.days

  return (
    <div className="live-list live-itin">
      {plans && (
        <div className="live-list-tabs" role="tablist" aria-label="Itinerary by batch">
          {plans.map((p) => (
            <button
              key={p.id}
              type="button"
              role="tab"
              aria-selected={p.id === current.id}
              className={p.id === current.id ? 'is-active' : undefined}
              onClick={() => setTab(p.id)}
            >
              {p.label}
            </button>
          ))}
        </div>
      )}
      <div className="live-list-scroll">
        <table>
          {days.map((d, i) => (
            <tbody key={i}>
              {d.title && (
                <tr className="itin-day">
                  <th colSpan={2}>{d.title}</th>
                </tr>
              )}
              {d.items.map((it, j) => (
                <tr key={j}>
                  <td className="is-sr">{it.time}</td>
                  <td className="itin-what">{it.text}</td>
                </tr>
              ))}
            </tbody>
          ))}
        </table>
      </div>
    </div>
  )
}

/** "Batch 2 and 3 Itinerary" -> "Batch 2 & 3"; a tab named only "Itinerary" keeps that name. */
function itineraryTabLabel(name) {
  const short = name.replace(/itinerar(y|ies)/i, '').replace(/\band\b/gi, '&').replace(/[\s\-–:]+$|^[\s\-–:]+/g, '').replace(/\s+/g, ' ')
  return short || name
}

const TIME = /^\d{1,2}(:\d{2})?\s*(am|pm)?$|^\d{1,2}[:.]\d{2}/i
const DAY = /^day\b/i

/**
 * Rows → [{title, items: [{time, text}]}]. Empty columns are dropped first, so the
 * sheet's blank column A and its trailing grid do not shift anything.
 */
export function groupDays(rows) {
  const clean = (rows || []).map((r) => (r || []).map((c) => String(c ?? '').trim()))
  const width = Math.max(0, ...clean.map((r) => r.length))
  const used = []
  for (let c = 0; c < width; c++) if (clean.some((r) => r[c])) used.push(c)
  const days = []
  let day = null

  for (const r of clean) {
    const cells = used.map((c) => r[c] || '')
    const filled = cells.filter(Boolean)
    if (!filled.length) continue
    // A lone cell in the FIRST column is a heading; a lone cell further right is an
    // activity with no time ("Orientation followed by adventure activities").
    if ((filled.length === 1 && cells[0] && !TIME.test(cells[0])) || DAY.test(cells[0])) {
      day = { title: filled.join(' '), items: [] }
      days.push(day)
      continue
    }
    if (!day) {
      day = { title: '', items: [] }
      days.push(day)
    }
    const [first, ...rest] = cells
    if (TIME.test(first) || !first) day.items.push({ time: first, text: rest.filter(Boolean).join(' — ') })
    else day.items.push({ time: '', text: filled.join(' — ') })
  }
  return days.filter((d) => d.title || d.items.length)
}
