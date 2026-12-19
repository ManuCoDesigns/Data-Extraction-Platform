/**
 * RecordReviewer — Clean data review panel for Data Extraction
 * Full-page, purpose-built for reviewing extracted supplier records.
 * Replaces the VS Code JSON editor approach with a structured review UI.
 */
import { useState, useRef, useCallback, useEffect } from 'react'
import { X, CheckCircle, XCircle, AlertTriangle, Globe, ChevronLeft, ChevronRight, Edit3, Save, ExternalLink, Code, Columns2, Keyboard } from 'lucide-react'
import type { ExtractedRecord } from '@/types'
import { toast } from '@/components/ui'
import { resourcesApi } from '@/api/client'
import { JsonEditor } from './JsonEditor'
import { RecordRequiredBar } from '@/components/enh/RequiredFields'
import { EvidencePanel } from '@/components/enh/EvidencePanel'
import { SIGNAL_LABEL, type Signal } from '@/components/enh/SourceQuality'
import { FixPanel } from '@/components/enh/FixPanel'

interface SchemaField {
  name: string; type?: string; required?: boolean
  description?: string; enum?: string[]; fixed_value?: unknown
}
interface Props {
  record: ExtractedRecord; allRecords: ExtractedRecord[]; currentIndex: number
  schemaFields: SchemaField[]; extractionInstructions?: string; schemaName?: string
  sourceWebsiteUrl?: string; extrasFields?: string[]; extrasSource?: string
  sourceId: string; projectId: string
  isExtractor: boolean; isReviewer: boolean; isAdmin: boolean
  onAdminReview: (id: string, action: 'approve' | 'return', note?: string) => Promise<void>
  onFix: (id: string, fields: Record<string, unknown>, replace?: boolean) => Promise<void>
  onReview: (id: string, action: 'approve' | 'reject', note?: string) => Promise<void>
  onNavigate: (index: number) => void; onClose: () => void
  signals?: Record<string, Signal[]>
}

// ── Colour helpers ────────────────────────────────────────────────────────────
const SITE_COLORS: Record<string, string> = {
  mine: '#3b82f6', quarry: '#6366f1', pit: '#8b5cf6',
  refinery: '#f59e0b', smelter: '#ef4444', 'processing plant': '#f97316',
  'exploration site': '#10b981', laboratory: '#a855f7', wharf: '#06b6d4',
  'handling site': '#64748b', 'recycling facility': '#84cc16',
}
const SITE_ICONS: Record<string, string> = {
  mine: '⛏️', quarry: '🪨', pit: '🕳️', refinery: '🏭', smelter: '🔥',
  'processing plant': '⚙️', 'exploration site': '🔍', laboratory: '🧪',
  wharf: '⚓', 'handling site': '📦', 'recycling facility': '♻️',
}
const TIER_COLORS = ['', '#3b82f6', '#f59e0b', '#64748b']
const TIER_LABELS = ['', 'Tier 1 — Extraction', 'Tier 2 — Processing', 'Tier 3 — Trading']

// Small helper for a consistent section header: gradient icon badge + label +
// optional count pill. Used across every section card below so the visual
// rhythm matches the rest of the app (Dashboard/SourceDetail/Files review).
function SectionHeader({ icon, label, count, grad }: { icon: string; label: string; count?: number; grad: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14 }}>
      <div style={{
        width: 28, height: 28, borderRadius: 9, flexShrink: 0,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        fontSize: 14, background: grad, boxShadow: '0 2px 6px rgba(0,0,0,0.12)',
      }}>{icon}</div>
      <p style={{ fontSize: 11, fontWeight: 700, color: 'var(--tx-64748b)', textTransform: 'uppercase', letterSpacing: '0.08em', margin: 0, flex: 1 }}>
        {label}
      </p>
      {count !== undefined && (
        <span style={{ fontSize: 10, fontWeight: 700, padding: '2px 9px', borderRadius: 20, background: grad, color: '#fff' }}>
          {count}
        </span>
      )}
    </div>
  )
}

// ── Editable field ─────────────────────────────────────────────────────────────
function EditField({ label, value, field, onSave, required, isExtra, signals, locked }: {
  label: string; value: unknown; field: string; signals?: Signal[]
  onSave: (field: string, val: string) => void
  required?: boolean; isExtra?: boolean; locked?: boolean
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(String(value ?? ''))
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => { if (editing) inputRef.current?.focus() }, [editing])

  const display = value === null || value === undefined || value === '' ? null : String(value)

  return (
    <div id={`fld-${field}`} style={{ padding: '10px 0 10px', borderBottom: '1px solid var(--bd-f1f5f9)', display: 'flex', gap: 12, alignItems: 'flex-start', ...(signals?.length ? { borderLeft: '3px solid #f59e0b', paddingLeft: 10, marginLeft: -13, background: 'var(--bg-fffbeb, transparent)' } : {}) }}>
      <div style={{ minWidth: 180, flexShrink: 0 }}>
        <p style={{ fontSize: 11, fontWeight: 700, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.06em', margin: 0, display: 'flex', alignItems: 'center', gap: 4 }}>
          {label}
          {required && <span style={{ color: 'var(--tx-ef4444)' }}>*</span>}
          {isExtra && <span style={{ fontSize: 9, padding: '0 5px', borderRadius: 3, background: 'var(--bg-f3e8ff)', color: 'var(--tx-7c3aed)', border: '1px solid var(--bd-e9d5ff)' }}>extra</span>}
          {locked && <span title="The reviewers passed this field, so it cannot be changed. Fix the fields marked for correction." style={{ fontSize: 9, padding: '0 5px', borderRadius: 3, background: 'var(--bg-ecfdf5)', color: 'var(--tx-059669)', border: '1px solid var(--bd-6ee7b7)', textTransform: 'none' }}>✓ passed, locked</span>}
        </p>
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        {signals && signals.length > 0 && (
          <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', marginBottom: 5 }}>
            {[...new Set(signals.map(x => x.kind))].map(k => {
              const first = signals.find(x => x.kind === k)!
              return <span key={k} title={first.text} style={{ fontSize: 10, fontWeight: 700, padding: '1px 8px', borderRadius: 20, background: 'var(--bg-fffbeb)', color: 'var(--tx-b45309)', border: '1px solid var(--bd-fde68a)' }}>{SIGNAL_LABEL[k]?.label ?? k}{first.by && k !== 'finding' ? `: ${first.by}` : ''}</span>
            })}
          </div>
        )}
        {editing ? (
          <div style={{ display: 'flex', gap: 6 }}>
            <input ref={inputRef} value={draft} onChange={e => setDraft(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') { onSave(field, draft); setEditing(false) } if (e.key === 'Escape') setEditing(false) }}
              style={{ flex: 1, padding: '4px 8px', fontSize: 13, border: '1.5px solid #3b82f6', borderRadius: 6, outline: 'none', fontFamily: 'var(--font-mono)' }} />
            <button onClick={() => { onSave(field, draft); setEditing(false) }}
              style={{ padding: '4px 10px', background: '#3b82f6', color: '#fff', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 12,fontWeight: 600 }}>Save</button>
          </div>
        ) : (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 24, cursor: locked ? 'default' : 'text' }}
            onClick={() => { if (locked) return; setDraft(String(value ?? '')); setEditing(true) }}>
            {display
              ? <span style={{ fontSize: 13, color: 'var(--tx-0f172a)', wordBreak: 'break-word', lineHeight: 1.5 }}>{display}</span>
              : <span style={{ fontSize: 13, color: '#cbd5e1', fontStyle: 'italic' }}>—</span>
            }
            {!locked && <Edit3 size={11} style={{ color: '#cbd5e1', flexShrink: 0, opacity: 0 }} className="edit-icon" />}
          </div>
        )}
      </div>
    </div>
  )
}

export function JsonRecordViewer({
  record, allRecords, currentIndex, schemaFields, schemaName,
  sourceWebsiteUrl, extrasFields = [], extrasSource, sourceId, projectId,
  isExtractor, isReviewer, isAdmin, onFix, onReview, onAdminReview, onNavigate, onClose, signals,
}: Props) {
  // SOP dropdown auto-detects from whatever SOP resources are actually
  // attached to this project (Resources tab, type=sop) — rather than a
  // hardcoded list, so newly-added SOPs show up here automatically.
  const [sopOptions, setSopOptions] = useState<string[]>([])
  useEffect(() => {
    if (!projectId) return
    resourcesApi.list(projectId)
      .then((r: any) => {
        const list = Array.isArray(r) ? r : r?.items ?? []
        setSopOptions(list.filter((res: any) => res.type === 'sop').map((res: any) => res.title))
      })
      .catch(() => setSopOptions([]))
  }, [projectId])
  const fields = record.extracted_fields || {}
  const errors = record.validation_errors || []
  const webFlags = record.web_check_flags || []

  const [viewTab, setViewTab] = useState<'review' | 'json'>('review')
  const [rejectNote, setRejectNote] = useState('')
  const [showReject, setShowReject] = useState(false)
  const [saving, setSaving] = useState<'approve' | 'reject' | null>(null)
  const [localFields, setLocalFields] = useState<Record<string, unknown>>(fields)
  const [hasChanges, setHasChanges] = useState(false)

  const handleSaveField = useCallback((field: string, val: string) => {
    setLocalFields(prev => ({ ...prev, [field]: val }))
    setHasChanges(true)
  }, [])

  const handleSaveAll = async () => {
    try {
      await onFix(record.id, localFields)
      setHasChanges(false)
      toast.success('Changes saved')
    } catch (e: any) { toast.error(e?.response?.data?.detail || 'Save failed') }
  }

  const isLocked = (f: string) => Array.isArray(record.editable_fields) && !record.editable_fields.includes(f)

  const [showAdminReturn, setShowAdminReturn] = useState(false)
  const [adminReturnNote, setAdminReturnNote] = useState('')
  const [adminActing, setAdminActing] = useState<'approve' | 'return' | null>(null)
  const [sideOpen, setSideOpen] = useState(() => { try { return localStorage.getItem('dx.viewerSide') === '1' } catch { return false } })
  const [showKeys, setShowKeys] = useState(false)
  const toggleSide = () => setSideOpen(v => { const n = !v; try { localStorage.setItem('dx.viewerSide', n ? '1' : '0') } catch { /* ignore */ } return n })

  const handleAdminApprove = async () => {
    setAdminActing('approve')
    try { await onAdminReview(record.id, 'approve'); onNavigate(Math.min(currentIndex + 1, allRecords.length - 1)) }
    catch { toast.error('Admin approve failed') }
    finally { setAdminActing(null) }
  }

  const handleAdminReturn = async () => {
    if (!adminReturnNote.trim()) { toast.error('Add a note explaining what needs fixing'); return }
    setAdminActing('return')
    try { await onAdminReview(record.id, 'return', adminReturnNote); setShowAdminReturn(false); setAdminReturnNote('') }
    catch { toast.error('Return failed') }
    finally { setAdminActing(null) }
  }

  const handleApprove = async () => {
    setSaving('approve')
    try { await onReview(record.id, 'approve'); onNavigate(Math.min(currentIndex + 1, allRecords.length - 1)) }
    catch { toast.error('Approve failed') }
    finally { setSaving(null) }
  }

  const handleReject = async () => {
    if (!rejectNote.trim()) { toast.error('Add a note explaining what needs to be fixed'); return }
    setSaving('reject')
    try { await onReview(record.id, 'reject', rejectNote); setShowReject(false); setRejectNote('') }
    catch { toast.error('Reject failed') }
    finally { setSaving(null) }
  }

  // Key scalar fields to show prominently
  const SCALAR_FIELDS = [
    { field: 'company_name', label: 'Company Name', required: true },
    { field: 'canonical_name', label: 'Canonical Name', required: true },
    { field: 'headquarters_location', label: 'Headquarters' },
    { field: 'website', label: 'Website' },
    { field: 'company_description', label: 'Description' },
    { field: 'industry_sector', label: 'Industry Sector', required: true },
    { field: 'type_description', label: 'Company Type' },
    { field: 'products_raw', label: 'Products (raw)' },
    { field: 'data_transparency_level', label: 'Transparency' },
  ]

  const sites = Array.isArray(localFields.manufacturing_sites) ? localFields.manufacturing_sites as any[] : []
  const products = Array.isArray(localFields.products_offered) ? localFields.products_offered as any[] : []
  const sources = Array.isArray(localFields.sources) ? localFields.sources as any[] : []
  const extras = Array.isArray(localFields.extras) ? localFields.extras as any[] : []
  const jvStakes = Array.isArray(localFields.jv_stakes) ? localFields.jv_stakes as any[] : []
  const annualProd = Array.isArray(localFields.annual_production) ? localFields.annual_production as any[] : []

  const tier = localFields.supply_chain_tier as number
  const isApproved = record.review_status === 'approved'
  const isRejected = record.review_status === 'rejected'

  const companyName = String(localFields.company_name || localFields.material_name || localFields.segment_name
    || localFields.supplier_name || localFields.name || localFields.title || 'Record')
  const website = localFields.website as string | null

  const progressPct = Math.round(((currentIndex + 1) / allRecords.length) * 100)

  // Keyboard: j/k or arrows move between records, a approves, r opens "send back", s saves, w toggles the side panel, ? shows this list.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const el = e.target as HTMLElement | null
      const typing = !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)
      if (typing) { if (e.key === 'Escape') el!.blur(); return }
      if (viewTab !== 'review') return
      const k = e.key
      if (k === '?') { e.preventDefault(); setShowKeys(v => !v) }
      else if (k === 'Escape') { if (showKeys) setShowKeys(false); else if (showReject || showAdminReturn) { setShowReject(false); setShowAdminReturn(false) } else onClose() }
      else if (k === 'j' || k === 'ArrowRight') { if (currentIndex < allRecords.length - 1) { e.preventDefault(); onNavigate(currentIndex + 1) } }
      else if (k === 'k' || k === 'ArrowLeft') { if (currentIndex > 0) { e.preventDefault(); onNavigate(currentIndex - 1) } }
      else if (k === 'w') { toggleSide() }
      else if (k === 's' && hasChanges) { e.preventDefault(); handleSaveAll() }
      else if (k === 'a') {
        if (isAdmin && record.review_status === 'pending_admin_review' && !adminActing) handleAdminApprove()
        else if (isReviewer && !isApproved && !saving) handleApprove()
      } else if (k === 'r') {
        if (isAdmin && record.review_status === 'pending_admin_review') { e.preventDefault(); setShowAdminReturn(true) }
        else if (isReviewer && !isApproved) { e.preventDefault(); setShowReject(true) }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'var(--bg-f8fafc)', zIndex: 9999, display: 'flex', flexDirection: 'column', overflow: 'hidden', fontFamily: 'system-ui, -apple-system, sans-serif' }}>

      {/* ── Progress rail — thin gradient bar showing position in the queue ── */}
      <div style={{ height: 3, background: 'var(--bg-f1f5f9)', flexShrink: 0 }}>
        <div style={{ height: '100%', width: `${progressPct}%`, background: 'linear-gradient(90deg,#6366f1,#8b5cf6)', transition: 'width 0.3s ease' }} />
      </div>

      {/* ── TOP BAR ─────────────────────────────────────────────────────── */}
      <div style={{ background: 'var(--bg-fff)', borderBottom: '1px solid var(--bd-e2e8f0)', padding: '0 24px', display: 'flex', alignItems: 'center', gap: 16, height: 56, flexShrink: 0, boxShadow: '0 1px 3px rgba(0,0,0,0.05)' }}>
        {/* Nav */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <button onClick={() => onNavigate(currentIndex - 1)} disabled={currentIndex === 0}
            style={{ padding: '6px 10px', border: '1px solid var(--bd-e2e8f0)', borderRadius: 8, background: 'var(--bg-fff)', cursor: currentIndex === 0 ? 'not-allowed' : 'pointer', opacity: currentIndex === 0 ? 0.4 : 1, transition: 'all 0.15s' }}>
            <ChevronLeft size={14} color="#64748b" />
          </button>
          <span style={{ fontSize: 12, color: 'var(--tx-64748b)', padding: '0 4px', minWidth: 60, textAlign: 'center', fontWeight: 600 }}>{currentIndex + 1} / {allRecords.length}</span>
          <button onClick={() => onNavigate(currentIndex + 1)} disabled={currentIndex === allRecords.length - 1}
            style={{ padding: '6px 10px', border: '1px solid var(--bd-e2e8f0)', borderRadius: 8, background: 'var(--bg-fff)', cursor: currentIndex === allRecords.length - 1 ? 'not-allowed' : 'pointer', opacity: currentIndex === allRecords.length - 1 ? 0.4 : 1, transition: 'all 0.15s' }}>
            <ChevronRight size={14} color="#64748b" />
          </button>
        </div>

        {/* Company name + status */}
        <div style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 10 }}>
          <h2 style={{ fontSize: 16, fontWeight: 700, color: 'var(--tx-0f172a)', margin: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 300 }}>{companyName}</h2>
          {tier && (
            <span style={{ fontSize: 11, fontWeight: 600, padding: '2px 10px', borderRadius: 20, background: `${TIER_COLORS[tier]}18`, color: TIER_COLORS[tier], border: `1px solid ${TIER_COLORS[tier]}40`, flexShrink: 0 }}>
              {TIER_LABELS[tier]}
            </span>
          )}
          {isApproved && (
            <span style={{ fontSize: 11, fontWeight: 700, padding: '2px 10px', borderRadius: 20, background: 'linear-gradient(135deg,#10b981,#059669)', color: '#fff', flexShrink: 0, boxShadow: '0 2px 6px rgba(16,185,129,0.3)' }}>✓ Approved</span>
          )}
          {isRejected && (
            <span style={{ fontSize: 11, fontWeight: 700, padding: '2px 10px', borderRadius: 20, background: 'linear-gradient(135deg,#ef4444,#dc2626)', color: '#fff', flexShrink: 0, boxShadow: '0 2px 6px rgba(239,68,68,0.3)' }}>✗ Sent back</span>
          )}
          {errors.length > 0 && <span style={{ fontSize: 11, fontWeight: 600, padding: '2px 10px', borderRadius: 20, background: 'var(--bg-fffbeb)', color: 'var(--tx-b45309)', border: '1px solid var(--bd-fcd34d)', flexShrink: 0 }}>⚠ {errors.length} schema error{errors.length > 1 ? 's' : ''}</span>}
          {webFlags.length > 0 && <span style={{ fontSize: 11, fontWeight: 600, padding: '2px 10px', borderRadius: 20, background: 'var(--bg-fff7ed)', color: 'var(--tx-c2410c)', border: '1px solid var(--bd-fed7aa)', flexShrink: 0 }}>🌐 {webFlags.length} web flag{webFlags.length > 1 ? 's' : ''}</span>}
          {website && <a href={website} target="_blank" rel="noreferrer" style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, color: 'var(--tx-3b82f6)', textDecoration: 'none', flexShrink: 0 }}><Globe size={12} />{new URL(website).hostname}</a>}
        </div>

          <button type="button" onClick={toggleSide} aria-pressed={sideOpen} title="Show the source text and website next to the record (W)"
            style={{ display: viewTab === 'review' && !record.is_escalation_only ? 'flex' : 'none', alignItems: 'center', gap: 6, padding: '6px 11px', border: `1px solid ${sideOpen ? '#a5b4fc' : 'var(--bd-e2e8f0)'}`, borderRadius: 8, background: sideOpen ? 'var(--bg-eef2ff)' : 'var(--bg-fff)', color: sideOpen ? '#4338ca' : 'var(--tx-64748b)', fontSize: 12, fontWeight: 600, cursor: 'pointer', flexShrink: 0 }}>
            <Columns2 size={13} /> Side by side
          </button>
          <button type="button" onClick={() => setShowKeys(v => !v)} aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)"
            style={{ display: 'flex', padding: 7, border: '1px solid var(--bd-e2e8f0)', borderRadius: 8, background: 'var(--bg-fff)', cursor: 'pointer', flexShrink: 0 }}><Keyboard size={14} color="#64748b" /></button>

          {/* View tabs */}
          <div style={{ display: 'flex', background: 'var(--bg-f1f5f9)', borderRadius: 8, overflow: 'hidden', border: '1px solid var(--bd-e2e8f0)', flexShrink: 0 }}>
            {[{ id: 'review', label: 'Review' }, { id: 'json', label: '{ } JSON Editor' }].map(t => (
              <button key={t.id} onClick={() => setViewTab(t.id as 'review' | 'json')} style={{
                padding: '5px 14px', border: 'none', cursor: 'pointer', fontSize: 12, fontWeight: 600,
                background: viewTab === t.id ? 'var(--bg-fff)' : 'transparent',
                color: viewTab === t.id ? 'var(--tx-1d4ed8)' : 'var(--tx-64748b)',
                boxShadow: viewTab === t.id ? '0 1px 3px rgba(0,0,0,0.1)' : 'none',
                transition: 'all 0.15s',
              }}>{t.label}</button>
            ))}
          </div>

          {/* Actions */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            {hasChanges && viewTab === 'review' && (
            <button onClick={handleSaveAll} style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '7px 14px', background: 'var(--bg-fff)', border: '1.5px solid #3b82f6', borderRadius: 8, color: 'var(--tx-3b82f6)', fontSize: 12, fontWeight: 600, cursor: 'pointer', transition: 'all 0.15s' }}>
              <Save size={13} /> Save changes
            </button>
          )}
          {isAdmin && record.review_status === 'pending_admin_review' && (
            <>
              <button onClick={() => setShowAdminReturn(r => !r)}
                style={{ padding: '7px 14px', background: showAdminReturn ? 'var(--bg-fef2f2)' : 'var(--bg-fff)', border: `1.5px solid ${showAdminReturn ? '#ef4444' : 'var(--bd-fde68a)'}`, borderRadius: 8, color: showAdminReturn ? 'var(--tx-dc2626)' : 'var(--tx-b45309)', fontSize: 12, fontWeight: 600, cursor: 'pointer', transition: 'all 0.15s' }}>
                {adminActing === 'return' ? 'Returning…' : '↩ Return for Correction'}
              </button>
              <button onClick={handleAdminApprove} disabled={adminActing === 'approve'}
                style={{
                  padding: '7px 18px',
                  background: adminActing === 'approve' ? 'var(--bg-d1fae5)' : 'linear-gradient(135deg,#f59e0b,#b45309)',
                  border: 'none', borderRadius: 8, color: '#fff', fontSize: 12, fontWeight: 700,
                  cursor: 'pointer', opacity: adminActing === 'approve' ? 0.7 : 1,
                  boxShadow: adminActing === 'approve' ? 'none' : '0 3px 10px rgba(245,158,11,0.35)',
                  transition: 'all 0.15s',
                }}>
                {adminActing === 'approve' ? 'Approving…' : '✓ Admin Approve — Fully Delivered'}
              </button>
            </>
          )}
          {isReviewer && !isApproved && (
            <>
              <button onClick={() => setShowReject(r => !r)}
                style={{ padding: '7px 14px', background: showReject ? 'var(--bg-fef2f2)' : 'var(--bg-fff)', border: `1.5px solid ${showReject ? '#ef4444' : 'var(--bd-e2e8f0)'}`, borderRadius: 8, color: showReject ? 'var(--tx-dc2626)' : 'var(--tx-64748b)', fontSize: 12, fontWeight: 600, cursor: 'pointer', transition: 'all 0.15s' }}>
                {saving === 'reject' ? 'Sending…' : '✗ Send Back'}
              </button>
              <button onClick={handleApprove} disabled={saving === 'approve'}
                style={{
                  padding: '7px 18px',
                  background: saving === 'approve' ? 'var(--bg-d1fae5)' : 'linear-gradient(135deg,#10b981,#059669)',
                  border: 'none', borderRadius: 8, color: '#fff', fontSize: 12, fontWeight: 700,
                  cursor: 'pointer', opacity: saving === 'approve' ? 0.7 : 1,
                  boxShadow: saving === 'approve' ? 'none' : '0 3px 10px rgba(16,185,129,0.35)',
                  transition: 'all 0.15s',
                }}>
                {saving === 'approve' ? 'Approving…' : '✓ Approve'}
              </button>
            </>
          )}
          <button onClick={onClose} style={{ padding: '7px', background: 'var(--bg-f1f5f9)', border: 'none', borderRadius: 8, cursor: 'pointer', display: 'flex', alignItems: 'center', transition: 'all 0.15s' }}>
            <X size={16} color="#64748b" />
          </button>
        </div>
      </div>

      {/* Reject note input */}
      {showAdminReturn && (
        <div style={{ position: 'relative', background: 'var(--bg-fff)', borderBottom: '1px solid var(--bd-fde68a)', padding: '12px 24px', display: 'flex', gap: 10, alignItems: 'center', flexShrink: 0, overflow: 'hidden' }}>
          <div style={{ position: 'absolute', top: 0, left: 0, right: 0, height: 2, background: 'linear-gradient(90deg,#f59e0b,#b45309)' }} />
          <input value={adminReturnNote} onChange={e => setAdminReturnNote(e.target.value)}
            placeholder="What needs to be fixed before this can be delivered? (required)"
            style={{ flex: 1, padding: '8px 12px', border: '1.5px solid var(--bd-fde68a)', borderRadius: 8, fontSize: 13, outline: 'none', background: 'var(--bg-fff)' }}
            onKeyDown={e => e.key === 'Enter' && handleAdminReturn()} />
          <button onClick={handleAdminReturn} style={{ padding: '8px 16px', background: 'linear-gradient(135deg,#f59e0b,#b45309)', color: '#fff', border: 'none', borderRadius: 8, fontSize: 12, fontWeight: 700, cursor: 'pointer', boxShadow: '0 3px 10px rgba(245,158,11,0.3)' }}>
            {adminActing === 'return' ? 'Returning…' : 'Return for Correction'}
          </button>
          <button onClick={() => setShowAdminReturn(false)} style={{ padding: 8, background: 'none', border: 'none', cursor: 'pointer' }}><X size={14} color="#b45309" /></button>
        </div>
      )}
      {showReject && (
        <div style={{ position: 'relative', background: 'var(--bg-fff)', borderBottom: '1px solid var(--bd-fca5a5)', padding: '12px 24px', display: 'flex', gap: 10, alignItems: 'center', flexShrink: 0, overflow: 'hidden' }}>
          <div style={{ position: 'absolute', top: 0, left: 0, right: 0, height: 2, background: 'linear-gradient(90deg,#ef4444,#dc2626)' }} />
          <input value={rejectNote} onChange={e => setRejectNote(e.target.value)}
            placeholder="What needs to be fixed? (required)"
            style={{ flex: 1, padding: '8px 12px', border: '1.5px solid var(--bd-fca5a5)', borderRadius: 8, fontSize: 13, outline: 'none', background: 'var(--bg-fff)' }}
            onKeyDown={e => e.key === 'Enter' && handleReject()} />
          <button onClick={handleReject} style={{ padding: '8px 16px', background: 'linear-gradient(135deg,#ef4444,#dc2626)', color: '#fff', border: 'none', borderRadius: 8, fontSize: 12, fontWeight: 700, cursor: 'pointer', boxShadow: '0 3px 10px rgba(239,68,68,0.3)' }}>
            {saving === 'reject' ? 'Sending…' : 'Send Back'}
          </button>
          <button onClick={() => setShowReject(false)} style={{ padding: '8px', background: 'none', border: 'none', cursor: 'pointer' }}><X size={14} color="#ef4444" /></button>
        </div>
      )}

      {viewTab === 'review' && signals && Object.keys(signals).filter(k => signals[k].length).length > 0 && (
        <div style={{ margin: '0 24px 8px', padding: '8px 12px', borderRadius: 10, background: 'var(--bg-fffbeb)', border: '1px solid var(--bd-fde68a)', color: 'var(--tx-b45309)', fontSize: 12, display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          <b>Look at these first:</b>
          {Object.keys(signals).filter(k => signals[k].length).map(k => (
            <button key={k} type="button" onClick={() => document.getElementById(`fld-${k}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' })} style={{ fontSize: 11, fontWeight: 700, padding: '1px 8px', borderRadius: 20, border: '1px solid var(--bd-fde68a)', background: 'transparent', color: 'inherit', cursor: 'pointer' }}>{k}</button>
          ))}
        </div>
      )}
      {viewTab === 'review' && !record.is_escalation_only && schemaFields.some(f => f.required) && (
        <RecordRequiredBar fields={schemaFields} data={localFields} />
      )}
      {viewTab === 'review' && !record.is_escalation_only && sideOpen && (
        <EvidencePanel record={record} localFields={localFields} sourceWebsiteUrl={sourceWebsiteUrl} onClose={toggleSide} />
      )}
      {showKeys && (
        <div role="dialog" aria-label="Keyboard shortcuts" onClick={() => setShowKeys(false)}
          style={{ position: 'fixed', inset: 0, zIndex: 20, background: 'rgba(15,23,42,0.35)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div onClick={e => e.stopPropagation()} style={{ background: 'var(--bg-fff)', borderRadius: 16, padding: '22px 26px', width: 'min(420px, 92vw)', boxShadow: '0 20px 50px rgba(0,0,0,0.25)' }}>
            <p style={{ fontSize: 15, fontWeight: 700, color: 'var(--tx-0f172a)', margin: '0 0 14px' }}>Keyboard shortcuts</p>
            {[['J or right arrow', 'Next record'], ['K or left arrow', 'Previous record'], ['A', 'Approve this record'], ['R', 'Send back, with a note'], ['S', 'Save your changes'], ['W', 'Show or hide the side panel'], ['Esc', 'Close this view'], ['?', 'Show this list']].map(([k, d]) => (
              <div key={k} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '7px 0', borderBottom: '1px solid var(--bd-f8fafc)' }}>
                <span style={{ fontSize: 13, color: 'var(--tx-475569)' }}>{d}</span>
                <kbd style={{ fontSize: 12, fontWeight: 700, color: 'var(--tx-334155)', background: 'var(--bg-f1f5f9)', border: '1px solid var(--bd-e2e8f0)', borderBottomWidth: 2, borderRadius: 6, padding: '2px 8px' }}>{k}</kbd>
              </div>
            ))}
            <p style={{ fontSize: 11, color: '#94a3b8', margin: '12px 0 0' }}>Shortcuts pause while you type in a box.</p>
          </div>
        </div>
      )}

      {/* ── JSON EDITOR TAB ─────────────────────────────────────────────── */}
      {viewTab === 'json' && (
        <div style={{ flex: 1, overflow: 'hidden' }}>
          <JsonEditor
            record={record}
            sourceId={sourceId}
            canEdit={isExtractor}
            onSave={async (fields) => { await onFix(record.id, fields, true); }}
          />
        </div>
      )}

      {/* ── MAIN BODY ───────────────────────────────────────────────────── */}
      {viewTab === 'review' && record.is_escalation_only && (() => {
        const isSchemaUncertainty = (record.escalation_reason || '').toLowerCase().includes('schema uncertainty')
        return (
          <div style={{ flex: 1, overflow: 'auto', padding: '32px', display: 'flex', justifyContent: 'center' }} className="scrollbar-thin">
            <div style={{ maxWidth: 560, width: '100%' }}>
              <div style={{
                background: isSchemaUncertainty ? 'linear-gradient(135deg,var(--bg-fffbeb),var(--bg-fef3c7))' : 'var(--bg-fff)',
                border: `1px solid ${isSchemaUncertainty ? 'var(--bd-fde68a)' : 'var(--bd-e2e8f0)'}`,
                borderRadius: 16, padding: 28, boxShadow: '0 1px 4px rgba(0,0,0,0.06)',
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 20 }}>
                  <div style={{ width: 44, height: 44, borderRadius: 12, flexShrink: 0,
                    background: isSchemaUncertainty ? 'linear-gradient(135deg,#f59e0b,#b45309)' : 'linear-gradient(135deg,#94a3b8,#64748b)',
                    display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    <AlertTriangle size={22} color="#fff" />
                  </div>
                  <div>
                    <p style={{ fontSize: 11, fontWeight: 700, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '.06em', margin: 0 }}>
                      Escalation — No Data Found
                    </p>
                    <p style={{ fontSize: 16, fontWeight: 700, color: 'var(--tx-0f172a)', margin: '2px 0 0' }}>{record.escalation_reason}</p>
                  </div>
                </div>
                {isSchemaUncertainty && (
                  <div style={{ background: 'var(--bg-fff)', border: '1px solid var(--bd-fde68a)', borderRadius: 10, padding: '10px 14px',
                    marginBottom: 18, display: 'flex', gap: 8, alignItems: 'center' }}>
                    <AlertTriangle size={14} color="#b45309" />
                    <p style={{ fontSize: 12, color: 'var(--tx-92400e)', margin: 0, fontWeight: 700 }}>Needs Project Lead input before approval</p>
                  </div>
                )}
                <p style={{ fontSize: 11, fontWeight: 700, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '.06em', margin: '0 0 8px' }}>Note</p>
                <p style={{ fontSize: 14, color: 'var(--tx-374151)', lineHeight: 1.6, whiteSpace: 'pre-wrap', margin: 0 }}>
                  {record.raw_text && record.raw_text !== '(no note provided)' ? record.raw_text : 'No additional note provided.'}
                </p>
              </div>
            </div>
          </div>
        )
      })()}
      {viewTab === 'review' && !record.is_escalation_only && <div style={{ flex: 1, overflow: 'auto', padding: '24px', display: 'grid', gridTemplateColumns: sideOpen ? '1fr' : '1fr 1fr', gap: 20, alignContent: 'start', paddingRight: sideOpen ? 'calc(44% + 24px)' : 24 }} className="scrollbar-thin">

        {/* ── LEFT COLUMN ────────────────────────────────────────────────── */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>

          {/* A sent-back record, for the extractor: the flagged fields first */}
          {!isAdmin && Array.isArray(record.editable_fields) && record.editable_fields.length > 0 && (
            <FixPanel record={record} values={localFields} signals={signals} onChange={handleSaveField} onSave={handleSaveAll} dirty={hasChanges} />
          )}

          {/* Validation errors */}
          {(errors.length > 0 || webFlags.length > 0) && (
            <div style={{ position: 'relative', background: 'var(--bg-fff)', border: '1px solid var(--bd-fee2e2)', borderRadius: 14, padding: '16px 20px 16px 22px', boxShadow: '0 1px 3px rgba(0,0,0,0.05)', overflow: 'hidden' }}>
              <div style={{ position: 'absolute', top: 0, left: 0, bottom: 0, width: 4, background: 'linear-gradient(180deg,#ef4444,#dc2626)' }} />
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
                <div style={{ width: 22, height: 22, borderRadius: 7, background: 'linear-gradient(135deg,#ef4444,#dc2626)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                  <AlertTriangle size={12} color="#fff" />
                </div>
                <p style={{ fontSize: 12, fontWeight: 700, color: 'var(--tx-dc2626)', margin: 0, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Issues to fix</p>
              </div>
              {errors.map((e: any, i: number) => (
                <div key={i} style={{ display: 'flex', gap: 8, marginBottom: 6 }}>
                  <AlertTriangle size={13} color="#ef4444" style={{ flexShrink: 0, marginTop: 2 }} />
                  <p style={{ fontSize: 12, color: 'var(--tx-b91c1c)', margin: 0 }}><strong>{e.field}</strong>: {e.error}</p>
                </div>
              ))}
              {webFlags.map((f: any, i: number) => (
                <div key={`w${i}`} style={{ display: 'flex', gap: 8, marginBottom: 6 }}>
                  <Globe size={13} color="#f59e0b" style={{ flexShrink: 0, marginTop: 2 }} />
                  <p style={{ fontSize: 12, color: 'var(--tx-92400e)', margin: 0 }}>
                    <strong>{f.field}</strong>: {f.issue}
                    {f.suggested_value && <span style={{ color: 'var(--tx-059669)' }}> → {f.suggested_value}</span>}
                  </p>
                </div>
              ))}
            </div>
          )}

          {/* Core Fields */}
          <div style={{ background: 'var(--bg-fff)', border: '1px solid var(--bd-e2e8f0)', borderRadius: 14, padding: '16px 20px', boxShadow: '0 1px 3px rgba(0,0,0,0.05)' }}
            onMouseEnter={e => e.currentTarget.querySelectorAll<HTMLElement>('.edit-icon').forEach(el => el.style.opacity = '1')}
            onMouseLeave={e => e.currentTarget.querySelectorAll<HTMLElement>('.edit-icon').forEach(el => el.style.opacity = '0')}>
            <SectionHeader icon="📋" label="Core Information" grad="linear-gradient(135deg,#6366f1,#4f46e5)" />
            {SCALAR_FIELDS.map(({ field, label, required }) => {
              const isExtra = extrasFields.includes(field)
              if (localFields[field] === undefined && !isExtra) return null
              return (
                <EditField key={field} field={field} label={label} signals={signals?.[field]} locked={isLocked(field)}
                  value={localFields[field]} required={required} isExtra={isExtra}
                  onSave={handleSaveField} />
              )
            })}
          </div>

          {/* Any remaining scalar fields not in SCALAR_FIELDS */}
          {(() => {
            const shownFields = new Set([...SCALAR_FIELDS.map(f => f.field),
              'supplier_id','duns_number','typical_lead_time_days','is_verified','canonical_name',
              'manufacturing_sites','products_offered','sources','extras','jv_stakes','annual_production',
              'data_completeness_flags','certification_references','regulation_references','certifications_raw',
              'supply_chain_tier','industry_sector'])
            const others = Object.keys(localFields).filter(k => !shownFields.has(k) && typeof localFields[k] !== 'object')
            if (!others.length) return null
            return (
              <div style={{ background: 'var(--bg-fff)', border: '1px solid var(--bd-e2e8f0)', borderRadius: 14, padding: '16px 20px', boxShadow: '0 1px 3px rgba(0,0,0,0.05)' }}
                onMouseEnter={e => e.currentTarget.querySelectorAll<HTMLElement>('.edit-icon').forEach(el => el.style.opacity = '1')}
                onMouseLeave={e => e.currentTarget.querySelectorAll<HTMLElement>('.edit-icon').forEach(el => el.style.opacity = '0')}>
                <SectionHeader icon="✏️" label="Additional Fields" grad="linear-gradient(135deg,#64748b,#475569)" />
                {others.map(field => (
                  field === 'sop_used' ? (
                    <div key={field} style={{ padding: '10px 0', borderBottom: '1px solid var(--bd-f1f5f9)', display: 'flex', gap: 12, alignItems: 'center' }}>
                      <div style={{ minWidth: 180, flexShrink: 0 }}>
                        <p style={{ fontSize: 11, fontWeight: 700, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.06em', margin: 0 }}>
                          SOP Used
                        </p>
                      </div>
                      <select
                        value={String(localFields.sop_used ?? '')}
                        onChange={e => handleSaveField('sop_used', e.target.value)}
                        style={{ flex: 1, padding: '5px 8px', fontSize: 13, border: '1px solid var(--bd-e2e8f0)', borderRadius: 6,
                          outline: 'none', background: 'var(--bg-fff)', color: 'var(--tx-0f172a)' }}>
                        <option value="">— Select SOP —</option>
                        {sopOptions.map(sop => <option key={sop} value={sop}>{sop}</option>)}
                        {Boolean(localFields.sop_used) && !sopOptions.includes(String(localFields.sop_used)) && (
                          <option value={String(localFields.sop_used)}>{String(localFields.sop_used)} (not in Resources)</option>
                        )}
                      </select>
                      {sopOptions.length === 0 && (
                        <span style={{ fontSize: 11, color: '#94a3b8', flexShrink: 0 }}>No SOPs attached — add one in the project's Resources tab</span>
                      )}
                    </div>
                  ) : (
                    <EditField key={field} field={field} label={field.replace(/_/g,' ')} signals={signals?.[field]} locked={isLocked(field)}
                      value={localFields[field]} isExtra={extrasFields.includes(field)}
                      onSave={handleSaveField} />
                  )
                ))}
              </div>
            )
          })()}

          {/* Extras */}
          {extras.length > 0 && extras[0] && Object.keys(extras[0]).length > 0 && (
            <div style={{ background: 'var(--bg-faf5ff)', border: '1px solid var(--bd-e9d5ff)', borderRadius: 14, padding: '16px 20px' }}>
              <SectionHeader icon="✨" label={`Extras${extrasSource ? ` · ${extrasSource}` : ''}`} grad="linear-gradient(135deg,#a855f7,#7c3aed)" />
              {Object.entries(extras[0]).map(([k, v]) => v != null && (
                <div key={k} style={{ display: 'flex', gap: 12, padding: '7px 0', borderBottom: '1px solid var(--bd-ede9fe)' }}>
                  <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--tx-7c3aed)', minWidth: 160, flexShrink: 0, fontFamily: 'var(--font-mono)', textTransform: 'none' }}>{k}</span>
                  <span style={{ fontSize: 12, color: 'var(--tx-374151)', lineHeight: 1.5 }}>{String(v)}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* ── RIGHT COLUMN ───────────────────────────────────────────────── */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>

          {/* Manufacturing Sites */}
          {sites.length > 0 && (
            <div style={{ background: 'var(--bg-fff)', border: '1px solid var(--bd-e2e8f0)', borderRadius: 14, padding: '16px 20px', boxShadow: '0 1px 3px rgba(0,0,0,0.05)' }}>
              <SectionHeader icon="🏭" label="Manufacturing Sites" count={sites.length} grad="linear-gradient(135deg,#3b82f6,#2563eb)" />
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {sites.map((s: any, i: number) => {
                  const color = SITE_COLORS[s.site_type] || '#94a3b8'
                  const siteData = typeof s === 'string'
                    ? { location: s, country: null, site_type: 'mine', raw: null }
                    : s
                  return (
                    <div key={i} style={{ borderLeft: `4px solid ${color}`, borderRadius: '0 10px 10px 0', background: 'var(--bg-f8fafc)', overflow: 'hidden' }}>
                      <div style={{ padding: '10px 14px', display: 'flex', alignItems: 'flex-start', gap: 10 }}>
                        <span style={{ fontSize: 18, flexShrink: 0 }}>{SITE_ICONS[siteData.site_type] || '📍'}</span>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <p style={{ fontSize: 13, fontWeight: 700, color: 'var(--tx-0f172a)', margin: '0 0 4px', lineHeight: 1.3 }}>{siteData.location}</p>
                          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                            {siteData.country && <span style={{ fontSize: 11, color: 'var(--tx-64748b)' }}>📌 {siteData.country}</span>}
                            <span style={{ fontSize: 10, fontWeight: 600, padding: '1px 8px', borderRadius: 20, background: `${color}18`, color, border: `1px solid ${color}40` }}>{siteData.site_type || 'site'}</span>
                          </div>
                        </div>
                      </div>
                      {siteData.raw && (
                        <div style={{ padding: '0 14px 10px', borderTop: `1px solid ${color}20` }}>
                          <p style={{ fontSize: 11, color: 'var(--tx-475569)', lineHeight: 1.6, margin: '8px 0 0', fontFamily: 'var(--font-mono)', background: 'var(--bg-fff)', padding: '8px 10px', borderRadius: 6, border: '1px solid var(--bd-e2e8f0)' }}>{siteData.raw}</p>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          )}

          {/* Products */}
          {products.length > 0 && (
            <div style={{ background: 'var(--bg-fff)', border: '1px solid var(--bd-e2e8f0)', borderRadius: 14, padding: '16px 20px', boxShadow: '0 1px 3px rgba(0,0,0,0.05)' }}>
              <SectionHeader icon="📦" label="Products Offered" count={products.length} grad="linear-gradient(135deg,#10b981,#059669)" />
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(160px,1fr))', gap: 8 }}>
                {products.map((p: any, i: number) => {
                  const pd = typeof p === 'string' ? { product_name: p, grade: null, category: null, source_url: null } : p
                  return (
                    <div key={i} style={{ background: 'var(--bg-f0fdf4)', borderRadius: 10, border: '1px solid var(--bd-bbf7d0)', borderTop: '3px solid #10b981', padding: '10px 12px' }}>
                      <p style={{ fontSize: 13, fontWeight: 700, color: 'var(--tx-0f172a)', margin: '0 0 4px' }}>{pd.product_name}</p>
                      {pd.grade && <p style={{ fontSize: 11, color: 'var(--tx-059669)', fontStyle: 'italic', margin: '0 0 6px' }}>{pd.grade}</p>}
                      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                        {pd.category && <span style={{ fontSize: 10, fontWeight: 600, padding: '1px 7px', borderRadius: 20, background: 'var(--bg-fef9c3)', color: '#854d0e', border: '1px solid #fef08a' }}>{pd.category}</span>}
                        {pd.product_id && <span style={{ fontSize: 10, color: '#94a3b8', fontFamily: 'var(--font-mono)' }}>{pd.product_id}</span>}
                      </div>
                      {pd.source_url && (
                        <a href={pd.source_url} target="_blank" rel="noreferrer"
                          style={{ fontSize: 10, color: 'var(--tx-3b82f6)', textDecoration: 'none', display: 'flex', alignItems: 'center', gap: 3, marginTop: 6, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          <ExternalLink size={9} /> {pd.source_url.replace(/^https?:\/\//, '')}
                        </a>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          )}

          {/* JV Stakes */}
          {jvStakes.length > 0 && (
            <div style={{ background: 'var(--bg-fff)', border: '1px solid var(--bd-e2e8f0)', borderRadius: 14, padding: '16px 20px', boxShadow: '0 1px 3px rgba(0,0,0,0.05)' }}>
              <SectionHeader icon="🤝" label="JV Stakes" count={jvStakes.length} grad="linear-gradient(135deg,#a855f7,#7c3aed)" />
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {jvStakes.map((j: any, i: number) => (
                  <div key={i} style={{ display: 'flex', gap: 12, padding: '10px 14px', background: 'var(--bg-faf5ff)', borderRadius: 10, border: '1px solidvar(--bd-e9d5ff)', borderLeft: '4px solid #7c3aed' }}>
                    <div style={{ textAlign: 'center', flexShrink: 0 }}>
                      <p style={{ fontSize: 20, fontWeight: 800, color: '#6d28d9', margin: 0, lineHeight: 1 }}>{j.ownership_pct}%</p>
                      <p style={{ fontSize: 9, color: 'var(--tx-7c3aed)', margin: 0 }}>ownership</p>
                    </div>
                    <div>
                      <p style={{ fontSize: 13, fontWeight: 700, color: 'var(--tx-0f172a)', margin: '0 0 2px' }}>{j.site_name}</p>
                      <p style={{ fontSize: 11, color: 'var(--tx-64748b)', margin: '0 0 2px' }}>{j.country} · {j.commodity}</p>
                      {j.jv_partners?.length > 0 && <p style={{ fontSize: 10, color: '#94a3b8', margin: 0 }}>Partners: {j.jv_partners.join(', ')}</p>}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Annual Production */}
          {annualProd.length > 0 && (
            <div style={{ background: 'var(--bg-fff)', border: '1px solid var(--bd-e2e8f0)', borderRadius: 14, overflow: 'hidden', boxShadow: '0 1px 3px rgba(0,0,0,0.05)' }}>
              <div style={{ padding: '14px 20px', background: 'linear-gradient(135deg,var(--bg-fffbeb),var(--bg-fef3c7))', borderBottom: '1px solid var(--bd-fde68a)' }}>
                <SectionHeader icon="📊" label="Annual Production" grad="linear-gradient(135deg,#f59e0b,#d97706)" />
              </div>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                <thead><tr style={{ background: 'var(--bg-fffbeb)' }}>
                  {['Commodity','Volume','Unit','Year','Notes'].map(h => <th key={h} style={{ textAlign: 'left', padding: '8px 16px', fontSize: 10,fontWeight: 700, color: 'var(--tx-92400e)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>{h}</th>)}
                </tr></thead>
                <tbody>
                  {annualProd.map((r: any, i: number) => (
                    <tr key={i} style={{ borderBottom: '1px solid #fef9c3', background: i % 2 === 0 ? 'var(--bg-fff)' : '#fefce8' }}>
                      <td style={{ padding: '8px 16px', fontWeight: 700, color: 'var(--tx-0f172a)' }}>{r.commodity}</td>
                      <td style={{ padding: '8px 16px', color: 'var(--tx-059669)', fontFamily: 'var(--font-mono)', fontWeight: 600 }}>{r.volume}</td>
                      <td style={{ padding: '8px 16px', color: 'var(--tx-64748b)' }}>{r.unit}</td>
                      <td style={{ padding: '8px 16px', color: 'var(--tx-64748b)' }}>{r.year}</td>
                      <td style={{ padding: '8px 16px', color: '#94a3b8', fontSize: 11 }}>{r.notes}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* Sources */}
          {sources.length > 0 && (
            <div style={{ background: 'var(--bg-fff)', border: '1px solid var(--bd-e2e8f0)', borderRadius: 14, padding: '16px 20px', boxShadow: '0 1px 3px rgba(0,0,0,0.05)' }}>
              <SectionHeader icon="📚" label="Sources" grad="linear-gradient(135deg,#06b6d4,#0891b2)" />
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {sources.map((s: any, i: number) => {
                  if (typeof s === 'string') return (
                    <a key={i} href={s} target="_blank" rel="noreferrer" style={{ fontSize: 12, color: 'var(--tx-3b82f6)', textDecoration: 'none', padding: '8px 12px', background: 'var(--bg-eff6ff)', borderRadius: 8, display: 'block', border: '1px solid var(--bd-bfdbfe)', borderLeft: '4px solid #3b82f6' }}>🔗 {s}</a>
                  )
                  const tC = s.tier === 'tier1' ? { bg: 'var(--bg-ecfdf5)', text: 'var(--tx-065f46)', b: '#6ee7b7', label: 'Official' }
                           : s.tier === 'tier2' ? { bg: 'var(--bg-eff6ff)', text: 'var(--tx-1e40af)', b: '#93c5fd', label: 'Company' }
                           : { bg: 'var(--bg-f8fafc)', text: 'var(--tx-475569)', b: '#cbd5e1', label: 'Web' }
                  return (
                    <div key={i} style={{ padding: '10px 14px', background: 'var(--bg-f8fafc)', borderRadius: 10, border: '1px solid var(--bd-e2e8f0)', borderLeft: '4px solid #0ea5e9' }}>
                      <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                        <span style={{ fontSize: 10, fontWeight: 700, padding: '2px 8px', borderRadius: 20, background: tC.bg, color: tC.text, border: `1px solid ${tC.b}`, flexShrink: 0, marginTop: 1 }}>{tC.label}</span>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          {s.source_name && <p style={{ fontSize: 12, fontWeight: 600, color: 'var(--tx-0f172a)', margin: '0 0 3px' }}>{s.source_name}</p>}
                          {s.source_url && <a href={s.source_url} target="_blank" rel="noreferrer" style={{ fontSize: 11, color: '#0ea5e9', textDecoration: 'none', display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.source_url}</a>}
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      </div>}
    </div>
  )
}
