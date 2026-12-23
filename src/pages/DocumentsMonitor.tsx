import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as XLSX from 'xlsx'
import jsPDF from 'jspdf'
// TODO: match the service name/path to what `pac code add-data-source` generated in src/generated
import { MonitoringofPDLogsService as Svc } from '../generated/services/MonitoringofPDLogsService'

type Row = Record<string, string>

const COLUMNS = ['Date', 'For', 'Particular', 'Out To', 'Remarks']
const WRAP_COLS = new Set(['Particular', 'Remarks'])
// Table column widths (must add up to 100%): Particular and Remarks are the wide ones
const COL_WIDTHS: Record<string, string> = { Date: '11%', For: '12%', Particular: '33%', 'Out To': '12%', Remarks: '32%' }
const MONTHS = Array.from({ length: 12 }, (_, i) => new Date(2000, i, 1).toLocaleString('default', { month: 'long' }))
const EMPTY_FORM = Object.fromEntries(COLUMNS.map(c => [c, '']))

// ── Direction: Incoming = both "Out To" and "For" are empty; anything else = Outgoing ──
const isEmpty = (v: unknown) => !String(v ?? '').trim()
const isIncoming = (r: Row) => isEmpty(r['Out To']) && isEmpty(r['For'])
const DIRECTION = {
  outgoing: { label: 'Outgoing', bg: 'rgba(59,130,246,0.14)', bgHover: 'rgba(59,130,246,0.28)', border: 'rgba(96,165,250,0.45)', text: '#bfdbfe', solid: '#60a5fa' },
  incoming: { label: 'Incoming', bg: 'rgba(245,158,11,0.14)', bgHover: 'rgba(245,158,11,0.28)', border: 'rgba(251,191,36,0.5)', text: '#fde68a', solid: '#fbbf24' },
}
const directionOf = (r: Row) => (isIncoming(r) ? DIRECTION.incoming : DIRECTION.outgoing)

// ── SharePoint field mapping ──────────────────────────────────────────────────
// Edit the internal column names here to match the generated model in src/generated/models
const F = {
  date: 'Date',
  for: 'For',
  particular: 'Particular',
  outTo: 'OutTo',
  remarks: 'Remarks',
}
// Any of these that are Choice columns in SharePoint must be sent as { Value: '...' }
const CHOICE_FIELDS = new Set<string>([])

// Choice/Person values come back as objects — flatten to plain text
const spVal = (v: any): string => {
  if (v === null || v === undefined) return ''
  if (typeof v === 'object') return String(v.Value ?? v.Title ?? '')
  return String(v)
}
const spWrite = (field: string, v: string, empty: any) =>
  v ? (CHOICE_FIELDS.has(field) ? { Value: v } : v) : empty

// forCreate: omit empty fields. For updates, empty fields are sent as null so cleared cells actually clear.
const toPayload = (r: Row, forCreate: boolean): any => {
  const empty = forCreate ? undefined : null
  const p: Record<string, any> = {
    [F.for]: spWrite(F.for, r['For'], empty),
    [F.particular]: spWrite(F.particular, r['Particular'], empty),
    [F.outTo]: spWrite(F.outTo, r['Out To'], empty),
    [F.remarks]: spWrite(F.remarks, r['Remarks'], empty),
  }
  if (r['Date']) p[F.date] = r['Date']
  if (forCreate) Object.keys(p).forEach(k => p[k] === undefined && delete p[k])
  return p
}

// Generated SharePoint services often return { success, data, error } instead of throwing,
// so surface failures ourselves (and log the raw result to the browser console for debugging)
const assertOk = (res: any, label: string) => {
  console.log(label, res)
  if (res && res.success === false) {
    const e = res.error
    throw new Error(e?.message || (typeof e === 'string' ? e : JSON.stringify(e)))
  }
  return res
}

// ── Modal: Add Row ────────────────────────────────────────────────────────────
function AddRowModal({
  onConfirm,
  onCancel,
}: {
  onConfirm: (row: Row) => void
  onCancel: () => void
}) {
  const [form, setForm] = useState<Row>({ ...EMPTY_FORM })
  const [confirming, setConfirming] = useState(false)

  const set = (col: string, val: string) => setForm(f => ({ ...f, [col]: val }))

  if (confirming) {
    return (
      <div style={M.overlay}>
        <div style={M.box}>
          <h3 style={M.title}>Confirm new entry</h3>
          <p style={M.sub}>Please review before saving. You can still edit or delete it after saving.</p>
          <div style={M.reviewGrid}>
            {COLUMNS.map(col => (
              <React.Fragment key={col}>
                <span style={M.reviewLabel}>{col}</span>
                <span style={M.reviewValue}>{form[col] || <em style={{ color: '#475569' }}>—</em>}</span>
              </React.Fragment>
            ))}
          </div>
          <div style={M.actions}>
            <button style={{ ...M.btn, ...M.btnGhost }} onClick={() => setConfirming(false)}>← Back</button>
            <button style={{ ...M.btn, ...M.btnSuccess }} onClick={() => onConfirm(form)}>Confirm &amp; Save</button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div style={M.overlay}>
      <div style={M.box}>
        <h3 style={M.title}>Add new entry</h3>
        <p style={M.sub}>Fill in the details below. All fields except Date are optional.</p>
        <div style={M.formGrid}>
          {COLUMNS.map(col => (
            <React.Fragment key={col}>
              <label style={M.label}>{col}</label>
              {col === 'Date' ? (
                <input
                  type="date"
                  value={form[col]}
                  onChange={e => set(col, e.target.value)}
                  style={M.input}
                />
              ) : WRAP_COLS.has(col) ? (
                <textarea
                  value={form[col]}
                  onChange={e => set(col, e.target.value)}
                  style={{ ...M.input, ...M.textarea }}
                  rows={3}
                />
              ) : (
                <input
                  type="text"
                  value={form[col]}
                  onChange={e => set(col, e.target.value)}
                  style={M.input}
                />
              )}
            </React.Fragment>
          ))}
        </div>
        <div style={M.actions}>
          <button style={{ ...M.btn, ...M.btnGhost }} onClick={onCancel}>Cancel</button>
          <button style={{ ...M.btn, ...M.btnPrimary }} onClick={() => setConfirming(true)}>Review →</button>
        </div>
      </div>
    </div>
  )
}

// ── Modal: Edit Row ───────────────────────────────────────────────────────────
function EditRowModal({
  row,
  saving,
  onSave,
  onDelete,
  onCancel,
}: {
  row: Row
  saving: boolean
  onSave: (row: Row) => void
  onDelete: (row: Row) => void
  onCancel: () => void
}) {
  const [form, setForm] = useState<Row>({ ...row })
  const set = (col: string, val: string) => setForm(f => ({ ...f, [col]: val }))
  const changed = COLUMNS.some(c => (form[c] ?? '') !== (row[c] ?? ''))
  const [confirmingDelete, setConfirmingDelete] = useState(false)

  if (confirmingDelete) {
    return (
      <div style={M.overlay}>
        <div style={M.box}>
          <h3 style={M.title}>Delete this entry?</h3>
          <p style={M.sub}>It will be removed from the app and from the SharePoint list.</p>
          <div style={M.reviewGrid}>
            {COLUMNS.map(col => (
              <React.Fragment key={col}>
                <span style={M.reviewLabel}>{col}</span>
                <span style={M.reviewValue}>{row[col] || <em style={{ color: '#475569' }}>—</em>}</span>
              </React.Fragment>
            ))}
          </div>
          <div style={M.actions}>
            <button style={{ ...M.btn, ...M.btnGhost }} onClick={() => setConfirmingDelete(false)} disabled={saving}>Cancel</button>
            <button style={{ ...M.btn, ...M.btnDanger }} onClick={() => onDelete(row)} disabled={saving}>
              {saving ? 'Deleting...' : 'Delete entry'}
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div style={M.overlay}>
      <div style={M.box}>
        <h3 style={M.title}>Edit entry</h3>
        <p style={M.sub}>Update the details below, then save your changes.</p>
        <div style={M.formGrid}>
          {COLUMNS.map(col => (
            <React.Fragment key={col}>
              <label style={M.label}>{col}</label>
              {col === 'Date' ? (
                <input
                  type="date"
                  value={form[col] ?? ''}
                  onChange={e => set(col, e.target.value)}
                  style={M.input}
                />
              ) : WRAP_COLS.has(col) ? (
                <textarea
                  value={form[col] ?? ''}
                  onChange={e => set(col, e.target.value)}
                  style={{ ...M.input, ...M.textarea }}
                  rows={3}
                />
              ) : (
                <input
                  type="text"
                  value={form[col] ?? ''}
                  onChange={e => set(col, e.target.value)}
                  style={M.input}
                />
              )}
            </React.Fragment>
          ))}
        </div>
        <div style={M.actions}>
          <button style={{ ...M.btn, ...M.btnDanger, marginRight: 'auto' }} onClick={() => setConfirmingDelete(true)} disabled={saving}>Delete</button>
          <button style={{ ...M.btn, ...M.btnGhost }} onClick={onCancel} disabled={saving}>Cancel</button>
          <button
            style={{ ...M.btn, ...M.btnSuccess }}
            onClick={() => (changed ? onSave(form) : onCancel())}
            disabled={saving}
          >
            {saving ? 'Saving...' : 'Save changes'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Modal: Day Entries ───────────────────────────────────────────────────────
function DayEntriesModal({
  date,
  rows,
  onClose,
  onEdit,
}: {
  date: string
  rows: Row[]
  onClose: () => void
  onEdit: (row: Row) => void
}) {
  const [hoveredRowId, setHoveredRowId] = useState<string | null>(null)
  const incomingCount = rows.filter(isIncoming).length
  const outgoingCount = rows.length - incomingCount
  const formattedDate = useMemo(() => {
    const d = new Date(`${date}T00:00:00`)
    return Number.isNaN(d.getTime()) ? date : d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
  }, [date])

  return (
    <div style={M.overlay}>
      <div style={{ ...M.box, maxWidth: '1200px', width: '95vw', maxHeight: '95vh' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', marginBottom: '12px' }}>
          <div>
            <h3 style={M.title}>Entries for {formattedDate}</h3>
            <p style={M.sub}>
              {rows.length} record{rows.length === 1 ? '' : 's'}
              {outgoingCount > 0 && <span style={{ color: DIRECTION.outgoing.text }}> · {outgoingCount} outgoing</span>}
              {incomingCount > 0 && <span style={{ color: DIRECTION.incoming.text }}> · {incomingCount} incoming</span>}
            </p>
          </div>
          <button style={{ ...M.btn, ...M.btnGhost }} onClick={onClose}>Close</button>
        </div>

        {rows.length === 0 ? (
          <div style={{ ...M.emptyState, color: '#94a3b8' }}>No records for this day.</div>
        ) : (
          <div style={M.tableShell}>
            <table style={M.detailTable}>
              <thead>
                <tr>
                  <th style={M.detailHead}>Type</th>
                  {COLUMNS.map(col => <th key={col} style={{ ...M.detailHead, width: COL_WIDTHS[col] }}>{col}</th>)}
                </tr>
              </thead>
              <tbody>
                {rows.map(row => {
                  const rowKey = (row as any).id || `${date}-${row['For'] || 'entry'}`
                  const isHoveredRow = hoveredRowId === rowKey
                  const dir = directionOf(row)
                  return (
                    <tr
                      key={rowKey}
                      style={{
                        ...M.detailRow,
                        cursor: 'pointer',
                        background: isHoveredRow ? dir.bgHover : dir.bg,
                        transition: 'background 0.18s ease, box-shadow 0.18s ease',
                        boxShadow: isHoveredRow ? `inset 0 0 0 1px ${dir.border}` : 'none',
                      }}
                      onClick={() => onEdit(row)}
                      onMouseEnter={() => setHoveredRowId(rowKey)}
                      onMouseLeave={() => setHoveredRowId(null)}
                      onKeyDown={e => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          onEdit(row)
                        }
                      }}
                      tabIndex={0}
                      role="button"
                    >
                      <td style={{ ...M.detailCell, borderLeft: `4px solid ${dir.solid}`, whiteSpace: 'nowrap' }}>
                        <span style={{ ...M.typeBadge, background: dir.bg, color: dir.text, borderColor: dir.border }}>
                          {dir.label}
                        </span>
                      </td>
                      {COLUMNS.map(col => (
                        <td key={`${rowKey}-${col}`} style={M.detailCell}>{row[col] ?? ''}</td>
                      ))}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}

// ── Main Component ────────────────────────────────────────────────────────────
export default function DocumentsMonitor() {
  const [rows, setRows] = useState<Row[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const fileName = 'Documents-Monitoring.xlsx'
  const [exportMenuOpen, setExportMenuOpen] = useState(false)
  const [showAddModal, setShowAddModal] = useState(false)
  const [selectedDay, setSelectedDay] = useState<{ date: string; rows: Row[] } | null>(null)
  const [editingRow, setEditingRow] = useState<Row | null>(null)
  const [hoveredDay, setHoveredDay] = useState<string | null>(null)
  const tableRef = useRef<HTMLDivElement | null>(null)
  const exportMenuRef = useRef<HTMLDivElement | null>(null)

  const [fMonth, setFMonth] = useState('')
  const [fDay, setFDay] = useState('')
  const [fYear, setFYear] = useState('')
  const [forFilter, setForFilter] = useState('')
  const [monthCursor, setMonthCursor] = useState<Date>(() => new Date())

  const loadFromSharePoint = useCallback(async () => {
  setLoading(true)
  try {
    const PAGE = 500            // rows per request
    const MAX_PAGES = 100       // safety stop so a bug can't loop forever
    let all: any[] = []
    let skipToken: string | undefined = undefined

    for (let page = 0; page < MAX_PAGES; page++) {
      const res: any = assertOk(
        await Svc.getAll(
          skipToken
            ? { top: PAGE, skipToken }
            : { top: PAGE }
        ),
        `getAll page ${page + 1}`
      )
      const chunk: any[] = res?.data ?? []
      all = all.concat(chunk)

      // keep going only if the connector says there's more
      skipToken = res?.skipToken ?? res?.nextLink ?? undefined
      if (!skipToken || chunk.length === 0) break
    }

    const loaded: Row[] = all.map(d => ({
      id: String(d.ID ?? d.Id ?? d.id),
      Date: d[F.date] ? String(d[F.date]).slice(0, 10) : '',
      For: spVal(d[F.for]),
      Particular: spVal(d[F.particular]),
      'Out To': spVal(d[F.outTo]),
      Remarks: spVal(d[F.remarks]),
    }))
    setRows(loaded)
    return loaded
  } catch (err: any) {
    alert('Load failed: ' + (err.message || String(err)))
  } finally {
    setLoading(false)
  }
}, [])

  useEffect(() => { loadFromSharePoint() }, [loadFromSharePoint])

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node))
        setExportMenuOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])

  // Insert only new rows (no id) — never touches existing rows
  const saveNewRows = async (newRows: Row[]) => {
    if (!newRows.length) return
    setSaving(true)
    try {
      // SharePoint has no bulk insert, so one create per row
      for (const r of newRows) {
        const payload = toPayload(r, true)
        console.log('create payload', payload)
        assertOk(await Svc.create(payload), 'create result')
      }
      await loadFromSharePoint()
    } catch (err: any) {
      alert('Save failed: ' + (err.message || String(err)))
    } finally {
      setSaving(false)
    }
  }

  // Update one row (from the Edit popup) — never inserts. Returns true on success.
  const saveEdit = async (row: Row): Promise<boolean> => {
    setSaving(true)
    try {
      const payload = toPayload(row, false)
      console.log('update payload', payload)
      assertOk(await Svc.update((row as any).id, payload), 'update result')
      await loadFromSharePoint()
      return true
    } catch (err: any) {
      alert('Save failed: ' + (err.message || String(err)))
      return false
    } finally {
      setSaving(false)
    }
  }

  // Delete one row from the SharePoint list, then reload. Returns true on success.
  const deleteRow = async (row: Row): Promise<boolean> => {
    setSaving(true)
    try {
      const id = (row as any).id
      assertOk(await Svc.delete(id), 'delete result')
      // The generated delete() may return nothing even when it fails, so check the list itself
      const latest = await loadFromSharePoint()
      if (latest?.some(r => r.id === id)) {
        throw new Error('The entry is still in the list. Check that you have permission to delete items.')
      }
      return true
    } catch (err: any) {
      alert('Delete failed: ' + (err.message || String(err)))
      return false
    } finally {
      setSaving(false)
    }
  }

  const handleAddConfirm = async (row: Row) => {
    setShowAddModal(false)
    await saveNewRows([row])
  }

  // Keep the popup open while saving so nothing is lost if the save fails
  const handleEditSave = async (row: Row) => {
    const ok = await saveEdit(row)
    if (ok) {
      setEditingRow(null)
      setSelectedDay(null)
    }
  }

  const handleDelete = async (row: Row) => {
    const ok = await deleteRow(row)
    if (ok) {
      setEditingRow(null)
      setSelectedDay(null)
    }
  }

  const exportXlsx = () => {
    const periodLabel = getExportPeriodLabel(filtered)
    const titleRow = `Outgoing and Incoming Documents Monitoring — ${periodLabel}`
    const aoa = [[titleRow], [], COLUMNS, ...filtered.map(r => COLUMNS.map(c => r[c] ?? ''))]
    const ws = XLSX.utils.aoa_to_sheet(aoa)
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, 'Sheet1')
    XLSX.writeFile(wb, fileName || 'export.xlsx')
    setExportMenuOpen(false)
  }

  const exportPdf = async () => {
  setExportMenuOpen(false)
  if (!filtered.length) return

  const pdf = new jsPDF('l', 'mm', 'a4')
  const pw = pdf.internal.pageSize.getWidth()
  const ph = pdf.internal.pageSize.getHeight()
  const margin = 10
  const usableWidth = pw - margin * 2
  const colWidths = COLUMNS.map(c => usableWidth * (parseFloat(COL_WIDTHS[c]) / 100))
  const headerHeight = 10
  let y = margin

  const drawHeader = (startY: number) => {
    pdf.setFillColor(15, 36, 68)
    pdf.setDrawColor(15, 36, 68)
    pdf.setLineWidth(0.35)
    let x = margin
    COLUMNS.forEach((_, i) => {
      pdf.rect(x, startY, colWidths[i], headerHeight, 'FD')
      x += colWidths[i]
    })
    pdf.setFont('helvetica', 'bold')
    pdf.setFontSize(9)
    pdf.setTextColor(255, 255, 255)
    x = margin
    COLUMNS.forEach((col, i) => {
      pdf.text(col, x + 2, startY + 6.5)
      x += colWidths[i]
    })
    // ← reset back to normal right after drawing header
    pdf.setFont('helvetica', 'normal')
    pdf.setFontSize(8)
    pdf.setTextColor(20, 20, 20)
    return startY + headerHeight
  }

  // Title
  const periodLabel = getExportPeriodLabel(filtered)
  const titleText = `Outgoing and Incoming Documents Monitoring — ${periodLabel}`
  const titleLines = pdf.splitTextToSize(titleText, usableWidth)
  pdf.setFontSize(13)
  pdf.setFont('helvetica', 'bold')
  pdf.setTextColor(20, 20, 20)
  pdf.text(titleLines, margin, y + 6)
  y += 14 + (titleLines.length - 1) * 4

  y = drawHeader(y)

  filtered.forEach((row, idx) => {
    const cellTexts = COLUMNS.map((col, i) =>
      pdf.splitTextToSize(String(row[col] ?? ''), colWidths[i] - 4)
    )
    const maxLines = Math.max(...cellTexts.map(t => t.length))
    const thisRowHeight = Math.max(8, maxLines * 4.5 + 4)

    if (y + thisRowHeight > ph - margin) {
      pdf.addPage('l')
      y = margin
      y = drawHeader(y)
    }

    if (idx % 2 === 0) {
      pdf.setFillColor(240, 244, 248)
      pdf.rect(margin, y, usableWidth, thisRowHeight, 'F')
    }

    pdf.setDrawColor(140, 156, 173)
    pdf.setLineWidth(0.25)
    let x = margin
    COLUMNS.forEach((_, i) => {
      pdf.rect(x, y, colWidths[i], thisRowHeight, 'S')
      x += colWidths[i]
    })

    pdf.setTextColor(20, 20, 20)
    x = margin
    COLUMNS.forEach((_, i) => {
      pdf.text(cellTexts[i], x + 2, y + 5)
      x += colWidths[i]
    })

    y += thisRowHeight
  })

  pdf.save((fileName || 'export').replace(/\.xlsx?$/i, '') + '.pdf')
}

  const forOptions = useMemo(() => {
    const set = new Set<string>()
    rows.forEach(r => { if (r['For']) set.add(r['For']) })
    return Array.from(set).sort()
  }, [rows])

  const parseDate = (v?: string) => {
    if (!v) return null
    const d = new Date(v)
    return isNaN(d.getTime()) ? null : d
  }

  const getExportPeriodLabel = (rowsToExport: Row[]) => {
    const dates = rowsToExport
      .map(r => parseDate(r['Date']))
      .filter((d): d is Date => d instanceof Date && !isNaN(d.getTime()))

    if (!dates.length) {
      const now = new Date()
      return now.toLocaleString('default', { month: 'long', year: 'numeric' })
    }

    const min = new Date(Math.min(...dates.map(d => d.getTime())))
    const max = new Date(Math.max(...dates.map(d => d.getTime())))

    if (min.getMonth() === max.getMonth() && min.getFullYear() === max.getFullYear()) {
      return min.toLocaleString('default', { month: 'long', year: 'numeric' })
    }

    return `${min.toLocaleString('default', { month: 'long' })} ${min.getFullYear()} - ${max.toLocaleString('default', { month: 'long' })} ${max.getFullYear()}`
  }

  const toIsoDate = (date: Date) => {
    const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000)
    return local.toISOString().slice(0, 10)
  }

  const filtered = useMemo(() => {
    return rows
      .filter(r => {
        if (forFilter && forFilter !== r['For']) return false
        const [y, m, d] = r['Date'].split('-') // stored as YYYY-MM-DD
        if (fYear && y !== fYear) return false
        if (fMonth && m !== fMonth) return false
        if (fDay && d !== fDay) return false
        return true
      })
      .sort((a, b) => {
        const da = parseDate(a['Date'])
        const db = parseDate(b['Date'])
        if (!da && !db) return 0
        if (!da) return 1
        if (!db) return -1
        return db.getTime() - da.getTime()
      })
  }, [rows, fMonth, fDay, fYear, forFilter])

  // Apply a date filter and move the calendar to the chosen month/year
  const changeDateFilter = (month: string, day: string, year: string) => {
    setFMonth(month)
    setFDay(day)
    setFYear(year)
    if (month || year) {
      setMonthCursor(new Date(
        Number(year || monthCursor.getFullYear()),
        month ? Number(month) - 1 : monthCursor.getMonth(),
        1,
      ))
    }
  }

  const entriesByDate = useMemo(() => {
    const map = new Map<string, Row[]>()
    filtered.forEach(r => {
      const key = r['Date'] ? toIsoDate(parseDate(r['Date']) as Date) : 'NO_DATE'
      if (!map.has(key)) map.set(key, [])
      map.get(key)?.push(r)
    })
    return map
  }, [filtered])

  const calendarDays = useMemo(() => {
    const monthStart = new Date(monthCursor.getFullYear(), monthCursor.getMonth(), 1)
    const startOffset = monthStart.getDay()

    const days: Array<{ date: Date; iso: string; rows: Row[] }> = []
    for (let i = 0; i < 42; i++) {
      const day = new Date(monthStart)
      day.setDate(monthStart.getDate() - startOffset + i)
      const iso = toIsoDate(day)
      days.push({
        date: day,
        iso,
        rows: entriesByDate.get(iso) ?? [],
      })
    }
    return days
  }, [entriesByDate, monthCursor])

  // Years for the dropdown: covers all records, this year, and whichever year is on screen
  const yearOptions = useMemo(() => {
    const years = rows.map(r => Number(r['Date'].slice(0, 4))).filter(Boolean)
    years.push(new Date().getFullYear(), monthCursor.getFullYear())
    const first = Math.min(...years)
    const last = Math.max(...years)
    return Array.from({ length: last - first + 1 }, (_, i) => first + i)
  }, [rows, monthCursor])

  return (
    <div style={S.root}>
      {showAddModal && (
        <AddRowModal
          onConfirm={handleAddConfirm}
          onCancel={() => setShowAddModal(false)}
        />
      )}

      {selectedDay && (
        <DayEntriesModal
          date={selectedDay.date}
          rows={selectedDay.rows}
          onClose={() => setSelectedDay(null)}
          onEdit={(row) => {
            setEditingRow(row)
            setSelectedDay(null)
          }}
        />
      )}

      {editingRow && (
        <EditRowModal
          row={editingRow}
          saving={saving}
          onSave={handleEditSave}
          onDelete={handleDelete}
          onCancel={() => setEditingRow(null)}
        />
      )}

      <div style={S.header}>
        <h2 style={S.heading}>
          Outgoing and Incoming Documents Monitoring Page
          {rows.length > 0 && (
            <span style={S.badge}>{rows.length} row{rows.length !== 1 ? 's' : ''}</span>
          )}
          {saving && <span style={S.badge}>Saving...</span>}
        </h2>
        <p style={S.subheading}>Records load automatically. Use “Add entry” to add a record, or click a record to edit or delete it.</p>
      </div>

      <div style={S.toolbar}>
        <div style={S.toolbarLeft}>
          <button onClick={() => setShowAddModal(true)} style={{ ...S.btn, ...S.btnPrimary }}>
            + Add entry
          </button>

          <div ref={exportMenuRef} style={{ position: 'relative' }}>
            <button onClick={() => setExportMenuOpen(v => !v)} style={S.btn} disabled={!rows.length}>
              ↓ Export ▾
            </button>
            {exportMenuOpen && (
              <div style={S.dropdownMenu}>
                <button style={S.dropdownItem} onClick={exportXlsx}>Excel (.xlsx)</button>
                <button style={S.dropdownItem} onClick={exportPdf}>PDF</button>
              </div>
            )}
          </div>

          <button onClick={loadFromSharePoint} style={S.btn} title="Refresh">↺ Refresh</button>
        </div>

        <div style={S.toolbarRight}>
          <div style={S.filterGroup}>
            <span style={S.filterLabel}>Date</span>
            <select aria-label="Filter month" value={fMonth} onChange={e => changeDateFilter(e.target.value, fDay, fYear)} style={S.filterInput}>
              <option value="" style={S.option}>All months</option>
              {MONTHS.map((name, i) => <option key={name} value={String(i + 1).padStart(2, '0')} style={S.option}>{name}</option>)}
            </select>
            <select aria-label="Filter day" value={fDay} onChange={e => changeDateFilter(fMonth, e.target.value, fYear)} style={S.filterInput}>
              <option value="" style={S.option}>All days</option>
              {Array.from({ length: 31 }, (_, i) => String(i + 1).padStart(2, '0')).map(d => <option key={d} value={d} style={S.option}>{Number(d)}</option>)}
            </select>
            <select aria-label="Filter year" value={fYear} onChange={e => changeDateFilter(fMonth, fDay, e.target.value)} style={S.filterInput}>
              <option value="" style={S.option}>All years</option>
              {yearOptions.map(y => <option key={y} value={String(y)} style={S.option}>{y}</option>)}
            </select>
          </div>
          <div style={S.filterGroup}>
            <label htmlFor="for-filter" style={S.filterLabel}>For</label>
            <select id="for-filter" value={forFilter} onChange={e => setForFilter(e.target.value)} style={S.filterInput}>
              <option value="" style={S.option}>(All)</option>
              {forOptions.map(f => <option key={f} value={f} style={S.option}>{f}</option>)}
            </select>
          </div>
        </div>
      </div>

      <div style={S.calendarCard}>
        <div style={S.calendarHeader}>
          <button style={S.navBtn} onClick={() => setMonthCursor(new Date(monthCursor.getFullYear(), monthCursor.getMonth() - 1, 1))}>
            ←
          </button>
          <div style={S.monthPicker}>
            <select
              aria-label="Month"
              value={monthCursor.getMonth()}
              onChange={e => setMonthCursor(new Date(monthCursor.getFullYear(), Number(e.target.value), 1))}
              style={S.monthSelect}
            >
              {MONTHS.map((name, i) => <option key={name} value={i} style={S.option}>{name}</option>)}
            </select>
            <select
              aria-label="Year"
              value={monthCursor.getFullYear()}
              onChange={e => setMonthCursor(new Date(Number(e.target.value), monthCursor.getMonth(), 1))}
              style={S.monthSelect}
            >
              {yearOptions.map(y => <option key={y} value={y} style={S.option}>{y}</option>)}
            </select>
          </div>
          <button style={S.navBtn} onClick={() => setMonthCursor(new Date(monthCursor.getFullYear(), monthCursor.getMonth() + 1, 1))}>
            →
          </button>
        </div>

        <div style={S.legend}>
          {[DIRECTION.outgoing, DIRECTION.incoming].map(d => (
            <span key={d.label} style={S.legendItem}>
              <span style={{ ...S.legendDot, background: d.solid }} />
              {d.label}
            </span>
          ))}
        </div>

        <div style={S.weekRow}>
          {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(day => (
            <div key={day} style={S.weekDay}>{day}</div>
          ))}
        </div>

        <div style={S.calendarGrid}>
          {calendarDays.map(({ date, iso, rows: dayRows }) => {
            const isCurrentMonth = date.getFullYear() === monthCursor.getFullYear() && date.getMonth() === monthCursor.getMonth()
            const hasEntries = dayRows.length > 0
            const isClickable = isCurrentMonth && hasEntries
            const isHovered = hoveredDay === iso && isClickable

            return (
              <div
                key={iso}
                style={{
                  ...S.dayCell,
                  ...(isCurrentMonth ? {} : S.dayCellOutside),
                  ...(hasEntries && isCurrentMonth ? S.dayCellFilled : {}),
                  ...(isHovered ? S.dayCellHover : {}),
                  ...(isClickable ? { cursor: 'pointer' } : { cursor: 'default' }),
                }}
                onClick={() => {
                  if (isClickable) {
                    setSelectedDay({ date: iso, rows: dayRows })
                  }
                }}
                onKeyDown={e => {
                  if (isClickable && (e.key === 'Enter' || e.key === ' ')) {
                    e.preventDefault()
                    setSelectedDay({ date: iso, rows: dayRows })
                  }
                }}
                role={isClickable ? 'button' : undefined}
                tabIndex={isClickable ? 0 : -1}
                onMouseEnter={() => isClickable && setHoveredDay(iso)}
                onMouseLeave={() => setHoveredDay(null)}
              >
                <div style={S.dayTopRow}>
                  <span style={{ ...S.dayNumber, ...(isCurrentMonth ? {} : S.dayNumberMuted) }}>{date.getDate()}</span>
                  {hasEntries && isCurrentMonth && (
                    <span style={{ display: 'flex', gap: '4px' }}>
                      {[DIRECTION.outgoing, DIRECTION.incoming].map(d => {
                        const n = dayRows.filter(r => directionOf(r) === d).length
                        return n > 0 ? (
                          <span
                            key={d.label}
                            title={`${n} ${d.label.toLowerCase()}`}
                            style={{ ...S.dayCount, background: d.bg, color: d.text, borderColor: d.border }}
                          >
                            {n}
                          </span>
                        ) : null
                      })}
                    </span>
                  )}
                </div>

                <div style={S.dayEntries}>
                  {isCurrentMonth && dayRows.slice(0, 3).map((entry, idx) => {
                    const dir = directionOf(entry)
                    return (
                    <button
                      key={(entry as any).id || `${iso}-${entry['For'] || 'entry'}-${idx}`}
                      type="button"
                      style={{
                        ...S.entryChip,
                        background: isHovered ? dir.bgHover : dir.bg,
                        borderColor: dir.border,
                        borderLeft: `3px solid ${dir.solid}`,
                        color: dir.text,
                      }}
                      onClick={e => {
                        e.stopPropagation()
                        setEditingRow(entry)
                      }}
                    >
                      {entry['For'] || entry['Particular'] || 'Entry'}
                    </button>
                    )
                  })}
                  {isCurrentMonth && dayRows.length > 3 && <span style={S.moreTag}>+{dayRows.length - 3} more</span>}
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

// ── Styles ────────────────────────────────────────────────────────────────────
const S: Record<string, React.CSSProperties> = {
  root: { display: 'flex', flexDirection: 'column', height: '100vh', padding: '24px', fontFamily: 'system-ui, sans-serif', boxSizing: 'border-box' as const },
  header: { marginBottom: '20px', flexShrink: 0 },
  heading: { margin: '0 0 4px', fontSize: '33px', fontWeight: 500, color: '#e2e8f0', display: 'flex', alignItems: 'center', gap: '10px' },
  subheading: { margin: 0, fontSize: '13px', color: '#64748b' },
  badge: { display: 'inline-block', padding: '2px 10px', fontSize: '12px', fontWeight: 400, borderRadius: '99px', background: 'rgba(255,255,255,0.06)', color: '#94a3b8', border: '1px solid rgba(255,255,255,0.08)' },
  toolbar: { display: 'flex', flexWrap: 'wrap' as const, gap: '8px', alignItems: 'center', marginBottom: '16px', flexShrink: 0 },
  toolbarLeft: { display: 'flex', flexWrap: 'wrap' as const, gap: '8px', alignItems: 'center' },
  toolbarRight: { display: 'flex', flexWrap: 'wrap' as const, gap: '8px', alignItems: 'center', marginLeft: 'auto' },
  btn: { padding: '7px 13px', fontSize: '13px', border: '1px solid rgba(255,255,255,0.12)', background: 'rgba(255,255,255,0.05)', color: '#cbd5e1', borderRadius: '8px', cursor: 'pointer', whiteSpace: 'nowrap' as const, fontWeight: 400, display: 'inline-flex', alignItems: 'center', gap: '6px' },
  btnPrimary: { background: 'rgba(59,130,246,0.15)', color: '#93c5fd', border: '1px solid rgba(59,130,246,0.3)' },
  btnSuccess: { background: 'rgba(34,197,94,0.12)', color: '#86efac', border: '1px solid rgba(34,197,94,0.3)' },
  btnDanger: { background: 'rgba(239,68,68,0.08)', color: '#fca5a5', border: '1px solid rgba(239,68,68,0.3)' },
  dropdownMenu: { position: 'absolute' as const, top: 'calc(100% + 4px)', left: 0, background: '#1e293b', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '8px', overflow: 'hidden', zIndex: 100, minWidth: '140px', boxShadow: '0 8px 24px rgba(0,0,0,0.4)' },
  dropdownItem: { display: 'block', width: '100%', padding: '9px 14px', fontSize: '13px', textAlign: 'left' as const, background: 'transparent', border: 'none', color: '#cbd5e1', cursor: 'pointer' },
  filterGroup: { display: 'flex', alignItems: 'center', gap: '6px' },
  filterLabel: { fontSize: '12px', color: '#64748b', whiteSpace: 'nowrap' as const },
  filterInput: { fontSize: '13px', padding: '6px 8px', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '8px', background: 'rgba(255,255,255,0.05)', color: '#cbd5e1', colorScheme: 'dark' },
  option: { background: '#1e293b', color: '#e2e8f0' },
  monthPicker: { display: 'flex', gap: '8px' },
  monthSelect: { fontSize: '16px', fontWeight: 600, padding: '6px 10px', border: '1px solid rgba(255,255,255,0.12)', borderRadius: '8px', background: 'rgba(255,255,255,0.05)', color: '#e2e8f0', colorScheme: 'dark', cursor: 'pointer' },
  calendarCard: { flex: 1, display: 'flex', flexDirection: 'column', gap: '10px', border: '1px solid rgba(255,255,255,0.08)', borderRadius: '16px', background: 'rgba(15,23,42,0.7)', padding: '12px', minHeight: 0 },
  calendarHeader: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '4px' },
  navBtn: { width: '32px', height: '32px', borderRadius: '999px', border: '1px solid rgba(255,255,255,0.12)', background: 'rgba(255,255,255,0.04)', color: '#e2e8f0', cursor: 'pointer' },
  weekRow: { display: 'grid', gridTemplateColumns: 'repeat(7, minmax(0, 1fr))', gap: '8px', color: '#64748b', fontSize: '12px', letterSpacing: '0.05em', textTransform: 'uppercase' },
  weekDay: { padding: '6px 8px', textAlign: 'center' as const },
  calendarGrid: { display: 'grid', gridTemplateColumns: 'repeat(7, minmax(0, 1fr))', gap: '8px', flex: 1, minHeight: 0 },
  dayCell: { minHeight: '150px', background: 'rgba(15,23,42,0.75)', border: '1px solid rgba(148,163,184,0.18)', borderRadius: '12px', padding: '8px', display: 'flex', flexDirection: 'column', gap: '8px', overflow: 'hidden', cursor: 'pointer' },
  dayCellOutside: { background: 'rgba(15,23,42,0.2)', border: '1px dashed rgba(148,163,184,0.12)', opacity: 0.4 },
  dayCellFilled: { borderColor: 'rgba(96,165,250,0.45)', background: 'rgba(30,41,59,0.9)' },
  dayCellHover: { boxShadow: '0 12px 24px rgba(59,130,246,0.18)', transform: 'translateY(-1px)' },
  dayTopRow: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' },
  dayNumber: { fontSize: '14px', color: '#e2e8f0', fontWeight: 600 },
  dayNumberMuted: { color: '#64748b' },
  dayCount: { background: 'rgba(59,130,246,0.18)', color: '#bfdbfe', borderRadius: '999px', fontSize: '11px', padding: '2px 7px', border: '1px solid rgba(59,130,246,0.35)' },
  dayEntries: { display: 'flex', flexDirection: 'column', gap: '6px', overflow: 'hidden' },
  entryChip: { width: '100%', textAlign: 'left' as const, background: 'rgba(148,163,184,0.12)', border: '1px solid rgba(148,163,184,0.18)', borderRadius: '8px', color: '#e2e8f0', cursor: 'pointer', padding: '5px 7px', fontSize: '12px', lineHeight: '1.3', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
  legend: { display: 'flex', gap: '16px', justifyContent: 'flex-end', fontSize: '12px', color: '#94a3b8' },
  legendItem: { display: 'inline-flex', alignItems: 'center', gap: '6px' },
  legendDot: { width: '10px', height: '10px', borderRadius: '3px', display: 'inline-block' },
  moreTag: { fontSize: '11px', color: '#94a3b8', paddingTop: '2px' },
  empty: { padding: '40px', textAlign: 'center' as const, color: '#475569', fontSize: '13px' },
}

// ── Modal Styles ──────────────────────────────────────────────────────────────
const M: Record<string, React.CSSProperties> = {
  overlay: { position: 'fixed' as const, inset: 0, background: 'rgba(0,0,0,0.6)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 200 },
  box: { background: '#0f172a', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '16px', padding: '28px', width: '100%', maxWidth: '520px', maxHeight: '90vh', overflowY: 'auto' as const, boxShadow: '0 24px 48px rgba(0,0,0,0.5)' },
  title: { margin: '0 0 4px', fontSize: '17px', fontWeight: 600, color: '#e2e8f0' },
  sub: { margin: '0 0 20px', fontSize: '13px', color: '#64748b' },
  formGrid: { display: 'grid', gridTemplateColumns: '140px 1fr', gap: '10px 12px', alignItems: 'start', marginBottom: '24px' },
  label: { fontSize: '13px', color: '#94a3b8', paddingTop: '8px' },
  input: { fontSize: '13px', padding: '8px 10px', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '8px', background: 'rgba(255,255,255,0.05)', color: '#e2e8f0', width: '100%', boxSizing: 'border-box' as const, colorScheme: 'dark' },
  textarea: { resize: 'vertical' as const, minHeight: '72px', lineHeight: '1.5' },
  reviewGrid: { display: 'grid', gridTemplateColumns: '140px 1fr', gap: '8px 12px', marginBottom: '24px' },
  reviewLabel: { fontSize: '12px', color: '#64748b', paddingTop: '2px' },
  reviewValue: { fontSize: '13px', color: '#e2e8f0', wordBreak: 'break-word' as const },
  actions: { display: 'flex', justifyContent: 'flex-end', gap: '8px' },
  btn: { padding: '8px 16px', fontSize: '13px', borderRadius: '8px', cursor: 'pointer', border: 'none', fontWeight: 500 },
  btnGhost: { background: 'rgba(255,255,255,0.05)', color: '#94a3b8', border: '1px solid rgba(255,255,255,0.1)' },
  btnPrimary: { background: 'rgba(59,130,246,0.2)', color: '#93c5fd', border: '1px solid rgba(59,130,246,0.4)' },
  btnSuccess: { background: 'rgba(34,197,94,0.15)', color: '#86efac', border: '1px solid rgba(34,197,94,0.35)' },
  btnDanger: { background: 'rgba(239,68,68,0.15)', color: '#fca5a5', border: '1px solid rgba(239,68,68,0.4)' },
  emptyState: { padding: '18px', borderRadius: '12px', background: 'rgba(148,163,184,0.08)', border: '1px solid rgba(148,163,184,0.12)', textAlign: 'center' as const },
  tableShell: { overflowX: 'auto' as const, borderRadius: '12px', border: '1px solid rgba(255,255,255,0.08)' },
  detailTable: { width: '100%', borderCollapse: 'collapse' as const, minWidth: '640px', background: 'rgba(15,23,42,0.75)' },
  detailHead: { padding: '10px 12px', fontSize: '12px', color: '#94a3b8', textAlign: 'left' as const, borderBottom: '1px solid rgba(255,255,255,0.08)', background: 'rgba(255,255,255,0.02)' },
  typeBadge: { display: 'inline-block', padding: '2px 9px', borderRadius: '999px', fontSize: '11px', fontWeight: 600, border: '1px solid' },
  detailRow: { borderBottom: '1px solid rgba(255,255,255,0.05)' },
  detailCell: { padding: '10px 12px', color: '#e2e8f0', fontSize: '13px', verticalAlign: 'top' as const, borderBottom: '1px solid rgba(255,255,255,0.05)', whiteSpace: 'pre-wrap' as const, wordBreak: 'break-word' as const },
}