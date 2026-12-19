import { useEffect, useRef, useState, useMemo } from 'react'
import { createPortal } from 'react-dom'
import { useParams, Link, useNavigate } from 'react-router-dom'
import { SourceNav } from '@/components/SourceNav'
import { JsonRecordViewer } from './JsonRecordViewer'
import { ActionMenu } from '@/components/ActionMenu'
import { SopPanel } from '@/components/SopPanel'
import { XtriumNoticesBanner } from '@/components/XtriumNoticesBanner'
import { PeerReviewPanel } from '@/components/PeerReviewPanel'
import { isPeerOf } from '@/lib/peers'
import { ObservationsPanel } from '@/components/enh/ObservationsPanel'
import { observationsApi } from '@/api/client'
import { AskClientModal } from '@/components/enh/AskClient'
import { SourceActivity } from '@/components/enh/SourceActivity'
import { SourceChat } from '@/components/enh/SourceChat'
import { FlagErrorModal } from '@/components/enh/FlagErrorModal'
import { SourceQuality } from '@/components/enh/SourceQuality'
import { VersionsPanel } from '@/components/enh/VersionsPanel'
import { AdminModePicker, AdminDraftBanner, AdminCopiesPanel, AdminRecordCopy, type UploadMode } from '@/components/enh/AdminUpload'
import { FeedbackPanel } from '@/components/enh/FeedbackPanel'
import { SourceChallenges } from '@/components/enh/AuditChallenges'
import { SourceRequiredCard } from '@/components/enh/RequiredFields'
import { LinkChip } from '@/pages/DataHealth'
import {
  ArrowLeft, Globe, Upload, Download, CheckCircle, XCircle,
  Edit3, ChevronRight, AlertCircle, Save, Users as UsersIcon,
  Clock, Brain, Trash2, Search, Sparkles, Shield, Info, ChevronDown, RotateCcw, Code, Send, Eye, FolderOpen,
  Folder, AlertTriangle, File as FileIcon, Zap, Link2, Database, MessageSquarePlus, History as HistoryIcon
} from 'lucide-react'
import { sourcesApi, projectsApi, schemasApi, recordsApi, submissionApi, jobsApi, xtriumApi, resourcesApi, enhApi, qualityApi } from '@/api/client'
import type { Source, SourceStatus, Project, Schema, User } from '@/types'
import { Button, Card, Badge, Modal, Input, Select, Textarea, EmptyState, Spinner, Avatar, ConfirmDialog, cn, toast, safeFromNow, safeFormat } from '@/components/ui'
import { useAuthStore } from '@/store/auth'
import { format, formatDistanceToNow } from 'date-fns'
import { fmtDateTime } from '@/lib/prefs'
import { ask } from '@/lib/confirm'

const STATUS_META: Record<SourceStatus, { label: string; color: 'gray'|'amber'|'red'|'blue'|'purple'|'green'|'indigo' }> = {
  not_started:       { label: 'Not Started',      color: 'gray' },
  extracting:        { label: 'Extracting',       color: 'blue' },
  needs_fixes:       { label: 'Needs Fixes',       color: 'amber' },
  ready_for_review:  { label: 'Ready for Review',  color: 'indigo' },
  in_review:         { label: 'In Review',         color: 'purple' },
  changes_requested: { label: 'Changes Requested', color: 'red' },
  llm_verification:  { label: 'LLM Verification',  color: 'purple' },
  approved:          { label: 'Approved',          color: 'green' },
}

type Tab = 'records' | 'files' | 'details' | 'sop' | 'observations'

// A fresh page for every source, so stepping from one source to the next never carries over
// the previous one's open tabs or half-finished edits.
/** Used when a project has not set its own escalation reasons. Taken from SOP-DS-003 (broken pages, login-only or confidential
 *  content, paywalls, wrong entity, schema gaps), so extractors are never stuck with an empty list. */
const DEFAULT_ESCALATION_REASONS = [
  'Link is broken and no official alternate source exists',
  'Page is blank or has nothing extractable',
  'Needs a login or is confidential',
  'Behind a paywall',
  'Page does not match the expected company or item',
  'Content does not fit the schema or SOP',
  'Other (explain in the note)',
]

export function SourceDetailPage() {
  const { sourceId } = useParams<{ sourceId: string }>()
  return <SourceDetailInner key={sourceId} />
}

function SourceDetailInner() {
  const { projectId, sourceId } = useParams<{ projectId: string; sourceId: string }>()
  const navigate = useNavigate()
  const { user } = useAuthStore()
  const [project, setProject] = useState<Project | null>(null)
  const [source, setSource] = useState<Source | null>(null)
  const [records, setRecords] = useState<any[]>([])
  const [members, setMembers] = useState<User[]>([])
  const [loading, setLoading] = useState(true)
  const [sourceNotFound, setSourceNotFound] = useState(false)
  const [sourceLoadError, setSourceLoadError] = useState(false)
  const [tab, setTab] = useState<Tab>('records')
  const [showAsk, setShowAsk] = useState(false)
  const [uploadWarnings, setUploadWarnings] = useState<string[]>([])
  // An upload that would replace records already seen by peers is refused. This offers to load the same file as corrections instead.
  const [lockedUpload, setLockedUpload] = useState<string | null>(null)
  const [corrBusy, setCorrBusy] = useState(false)
  const [replaceReason, setReplaceReason] = useState('')
  const [adminMode, setAdminMode] = useState<UploadMode>('reference')
  const [showVersions, setShowVersions] = useState(false)
  const [corrResult, setCorrResult] = useState<{ updated: { record: string; changed: string[]; skipped?: string[] }[]; unchanged: string[]; locked: string[]; unmatched: string[] } | null>(null)
  const applyCorrections = async () => {
    if (!sourceId || !file) return
    setCorrBusy(true)
    try {
      const fd = new FormData(); fd.append('file', file)
      const r = await sourcesApi.uploadCorrections(sourceId, fd)
      setCorrResult(r); setLockedUpload(null)
      toast.success(r.updated.length ? `Corrections applied to ${r.updated.length} record${r.updated.length === 1 ? '' : 's'}` : 'No record needed a change')
      load()
    } catch (e: any) { toast.error(e?.response?.data?.detail || "Couldn't apply the corrections") } finally { setCorrBusy(false) }
  }
  const [linkInfo, setLinkInfo] = useState<{ status: string; detail?: string } | null>(null)

  const formatDuration = (start: string | null | undefined, end: string | null | undefined) => {
    if (!start) return null
    const startD = new Date(start)
    const endD = end ? new Date(end) : new Date()
    const ms = endD.getTime() - startD.getTime()
    if (ms < 0) return null
    const hrs = ms / 3600000
    if (hrs < 1) return `${Math.round(ms / 60000)}m`
    if (hrs < 24) return `${hrs.toFixed(1)}h`
    const days = Math.floor(hrs / 24)
    return `${days}d ${Math.round(hrs % 24)}h`
  }
  const [validityFilter, setValidityFilter] = useState('')
  const [showUpload, setShowUpload] = useState(false)
  const [showEscalate, setShowEscalate] = useState(false)
  const [escalateReason, setEscalateReason] = useState('')
  const [escalateNote, setEscalateNote] = useState('')
  const [escalating, setEscalating] = useState(false)
  const [escalationReasons, setEscalationReasons] = useState<string[]>([])
  const [loadingEscalationReasons, setLoadingEscalationReasons] = useState(true)
  useEffect(() => {
    // Pre-fetches as soon as the source itself loads — not gated behind the
    // modal opening — so the reason list is already sitting ready by the
    // time someone actually clicks Escalate, no felt delay.
    if (!source?.project_id) return
    setLoadingEscalationReasons(true)
    resourcesApi.list(source.project_id)
      .then((r: any) => {
        const list = Array.isArray(r) ? r : r?.items ?? []
        const own = list.filter((res: any) => res.type === 'escalation_reason').map((res: any) => res.title)
        setEscalationReasons(own.length ? own : DEFAULT_ESCALATION_REASONS)
      })
      .catch(() => setEscalationReasons(DEFAULT_ESCALATION_REASONS))
      .finally(() => setLoadingEscalationReasons(false))
  }, [source?.project_id])

  const handleEscalateNoData = async () => {
    if (!escalateReason) { toast.error('Select a reason'); return }
    setEscalating(true)
    try {
      await sourcesApi.escalateNoData(sourceId!, escalateReason, escalateNote)
      toast.success('Escalated — sent for reviewer approval')
      setShowEscalate(false)
      setEscalateReason(''); setEscalateNote('')
      load()
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Failed to escalate')
    } finally {
      setEscalating(false)
    }
  }
  const [handingBack, setHandingBack] = useState(false)
  const handleSendBackToReviewers = async () => {
    if (!sourceId) return
    setHandingBack(true)
    try {
      await sourcesApi.sendBackToReviewers(sourceId)
      toast.success('Sent back to the reviewers')
      load()
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Could not send it back')
    } finally {
      setHandingBack(false)
    }
  }
  const [reuploadBusy, setReuploadBusy] = useState(false)
  const toggleReupload = async (open: boolean) => {
    if (!sourceId) return
    setReuploadBusy(true)
    try {
      if (open) { await sourcesApi.allowReupload(sourceId, 48); toast.success('Opened for one re-upload. The extractor has been told.') }
      else { await sourcesApi.closeReupload(sourceId); toast.success('Re-upload closed') }
      load()
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Could not change re-upload access')
    } finally {
      setReuploadBusy(false)
    }
  }
  const [showEditSource, setShowEditSource] = useState(false)
  const [editSourceForm, setEditSourceForm] = useState({ name: '', description: '', website_url: '' })
  const [showSchemaJson, setShowSchemaJson] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [file, setFile] = useState<File | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const [folderFiles, setFolderFiles] = useState<FileList | null>(null)
  const folderRef = useRef<HTMLInputElement>(null)
  const [uploadMode, setUploadMode] = useState<'file' | 'folder'>('file')
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(new Set())

  // ── Raw uploaded files (exact original structure, independent of records) ──
  const [rawFiles, setRawFiles] = useState<{ id: string; relative_path: string; is_directory: boolean; size_bytes: number; review_status?: string; review_note?: string | null; reviewed_at?: string | null }[]>([])
  const [activeFileIndex, setActiveFileIndex] = useState<number | null>(null)
  const [rawFilesLoading, setRawFilesLoading] = useState(false)
  const [rawFilesLoaded, setRawFilesLoaded] = useState(false)
  const [downloadingFiles, setDownloadingFiles] = useState(false)
  const [collapsedRawFolders, setCollapsedRawFolders] = useState<Set<string>>(new Set())

  const loadRawFiles = async () => {
    if (!sourceId) return
    setRawFilesLoading(true)
    try {
      const r = await sourcesApi.listFiles(sourceId)
      setRawFiles(r?.entries ?? [])
    } catch {
      setRawFiles([])
    } finally {
      setRawFilesLoading(false)
      setRawFilesLoaded(true)
    }
  }

  const handleDownloadOriginal = async () => {
    if (!sourceId || !source) return
    setDownloadingFiles(true)
    try {
      await sourcesApi.downloadFiles(sourceId, `${source.name.replace(/[^a-z0-9]/gi, '_')}_original_upload.zip`)
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Download failed')
    } finally {
      setDownloadingFiles(false)
    }
  }

  // Groups the flat raw-file list into a folder tree for display, the same
  // pattern already used for the records folder tree below. The entry type
  // is derived from rawFiles itself (rather than redeclared here) so this
  // can never silently drift out of sync with it again — that mismatch is
  // exactly what caused the last build to fail.
  type RawDisplayItem =
    | { kind: 'folder'; path: string; depth: number; count: number }
    | { kind: 'file'; entry: (typeof rawFiles)[number]; depth: number }

  const rawDisplayItems = useMemo<RawDisplayItem[]>(() => {
    type Node = { files: typeof rawFiles; children: Map<string, Node> }
    const root: Node = { files: [], children: new Map() }

    for (const e of rawFiles) {
      const cleanPath = e.relative_path.endsWith('/') ? e.relative_path.slice(0, -1) : e.relative_path
      const parts = cleanPath.split('/').filter(Boolean)
      if (e.is_directory) {
        let node = root
        for (const part of parts) {
          if (!node.children.has(part)) node.children.set(part, { files: [], children: new Map() })
          node = node.children.get(part)!
        }
        continue
      }
      const folderParts = parts.slice(0, -1)
      let node = root
      for (const part of folderParts) {
        if (!node.children.has(part)) node.children.set(part, { files: [], children: new Map() })
        node = node.children.get(part)!
      }
      node.files.push(e)
    }

    const countAll = (node: Node): number => {
      let n = node.files.length
      for (const child of node.children.values()) n += countAll(child)
      return n
    }

    const items: RawDisplayItem[] = []
    for (const e of root.files) items.push({ kind: 'file', entry: e, depth: 0 })

    const walk = (node: Node, pathPrefix: string, depth: number) => {
      const sorted = Array.from(node.children.entries()).sort((a, b) => a[0].localeCompare(b[0]))
      for (const [name, child] of sorted) {
        const fullPath = pathPrefix ? `${pathPrefix}/${name}` : name
        items.push({ kind: 'folder', path: fullPath, depth, count: countAll(child) })
        if (!collapsedRawFolders.has(fullPath)) {
          for (const e of child.files) items.push({ kind: 'file', entry: e, depth: depth + 1 })
          walk(child, fullPath, depth + 1)
        }
      }
    }
    walk(root, '', 0)
    return items
  }, [rawFiles, collapsedRawFolders])

  const toggleRawFolder = (path: string) => {
    setCollapsedRawFolders(prev => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path); else next.add(path)
      return next
    })
  }

  const formatBytes = (n: number) => {
    if (n < 1024) return `${n} B`
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
    return `${(n / 1024 / 1024).toFixed(1)} MB`
  }

  // ── Xtrium Catalog IQ integration ──────────────────────────────────────────
  const [showReportFailure, setShowReportFailure] = useState(false)
  const [failureReason, setFailureReason] = useState('')
  const [failureNotes, setFailureNotes] = useState('')
  const [reportingFailure, setReportingFailure] = useState(false)
  const [submittingToXtrium, setSubmittingToXtrium] = useState(false)
  const [checkingXtriumStatus, setCheckingXtriumStatus] = useState(false)

  const handleSubmitToXtrium = async (confirmResubmit = false, confirmIncomplete = false): Promise<void> => {
    if (!sourceId) return
    setSubmittingToXtrium(true)
    let retry: [boolean, boolean] | null = null
    try {
      const result = await xtriumApi.submitWithConfirm(sourceId, confirmResubmit, confirmIncomplete)
      const bundleNote = result.bundled ? ` (${result.records_submitted} records bundled into one payload)` : ''
      toast.success(`Submitted to Xtrium Catalog IQ — item #${result.item_id} now "${result.item_status}"${bundleNote}`)
      load()
    } catch (err: any) {
      const detail = err?.response?.data?.detail
      if (err?.response?.status === 409) {
        const incomplete = String(detail).startsWith('Incomplete')
        if (await ask(incomplete ? String(detail) : `${detail}\n\nSubmit again anyway?`, { confirmLabel: 'Submit anyway', tone: 'warning' })) {
          retry = incomplete ? [confirmResubmit, true] : [true, confirmIncomplete]
        }
      } else {
        toast.error(detail || 'Submit to Xtrium failed')
      }
    } finally {
      setSubmittingToXtrium(false)
    }
    if (retry) await handleSubmitToXtrium(retry[0], retry[1])
  }

  const handleReportFailure = async () => {
    if (!sourceId || !failureReason.trim()) return
    setReportingFailure(true)
    try {
      await xtriumApi.reportFailure(sourceId, failureReason, failureNotes)
      toast.success('Failure reported to Xtrium Catalog IQ')
      setShowReportFailure(false)
      setFailureReason('')
      setFailureNotes('')
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Report failure failed')
    } finally {
      setReportingFailure(false)
    }
  }

  const handleCheckXtriumStatus = async () => {
    if (!sourceId) return
    setCheckingXtriumStatus(true)
    try {
      const result = await xtriumApi.checkStatus(sourceId)
      if (result.rework_applied_to_source) {
        toast.success(`Xtrium sent this back for rework — feedback applied and now visible in Escalations`)
        load()
      } else if (result.status === 'Ingested') {
        toast.success('Xtrium has approved and ingested this submission — complete!')
      } else if (result.status === 'Rejected') {
        toast.error(`Xtrium rejected this submission${result.failure_reason ? ': ' + result.failure_reason : ''}`)
      } else {
        toast.success(`Xtrium status: ${result.status}`)
      }
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Status check failed')
    } finally {
      setCheckingXtriumStatus(false)
    }
  }

  const [adminReviewing, setAdminReviewing] = useState(false)
  const [bulkApproving, setBulkApproving] = useState(false)
  const [flagRecord, setFlagRecord] = useState<{ id: string; label: string } | null>(null)
  const [showTimeline, setShowTimeline] = useState<string | null>(null)
  const [timeline, setTimeline] = useState<any>(null)
  const [timelineLoading, setTimelineLoading] = useState(false)
  const [fieldComments, setFieldComments] = useState<Record<string, string>>({})
  const [adminNote, setAdminNote] = useState('')

  const loadTimeline = async (recordId: string) => {
    if (!sourceId) return
    setShowTimeline(recordId)
    setTimelineLoading(true)
    try {
      const t = await sourcesApi.getTimeline(sourceId, recordId)
      setTimeline(t)
    } catch {
      setTimeline(null)
    } finally {
      setTimelineLoading(false)
    }
  }

  const handleAdminReview = async (recordId: string, action: 'approve' | 'return', noteOverride?: string) => {
    if (!sourceId) return
    setAdminReviewing(true)
    try {
      await sourcesApi.adminReview(sourceId, recordId, { action, note: noteOverride ?? adminNote, field_comments: fieldComments })
      toast.success(action === 'approve' ? 'Record fully approved' : 'Record returned for correction')
      setAdminNote('')
      setFieldComments({})
      setShowTimeline(null)
      load()
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Admin review failed')
    } finally {
      setAdminReviewing(false)
    }
  }

  const [pendingAdminTotal, setPendingAdminTotal] = useState(0)
  const [recordsTotal, setRecordsTotal] = useState(0)
  const [unreviewedTotal, setUnreviewedTotal] = useState(0)
  const handleReviewAll = async () => {
    if (!sourceId) return
    if (!await ask(`Review and approve all ${unreviewedTotal + pendingAdminTotal} remaining schema-valid record${unreviewedTotal + pendingAdminTotal === 1 ? '' : 's'} in "${source?.name}" as admin?\n\nEach one is logged as signed off by you.`, { confirmLabel: 'Approve all remaining', tone: 'warning' })) return
    setBulkApproving(true)
    try {
      const res = await sourcesApi.adminApproveAll(sourceId, { include_pending: true })
      toast.success(`${res.approved ?? 0} record${res.approved === 1 ? '' : 's'} approved`)
      load()
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Bulk approval failed')
    } finally { setBulkApproving(false) }
  }
  const [recordsPage, setRecordsPage] = useState(1)
  const [loadingMore, setLoadingMore] = useState(false)
  const loadMoreRecords = async () => {
    if (!sourceId) return
    setLoadingMore(true)
    try {
      const r: any = await sourcesApi.records(sourceId, { validity: validityFilter || undefined, page_size: 200, page: recordsPage + 1 })
      setRecords(prev => [...prev, ...(r?.items ?? [])]); setRecordsPage(recordsPage + 1)
    } catch { toast.error('Could not load more records') } finally { setLoadingMore(false) }
  }
  const pendingAdminCount = Math.max(pendingAdminTotal, records.filter((r: any) => r.review_status === 'pending_admin_review').length)

  const handleApproveAll = async () => {
    if (!sourceId) return
    if (pendingAdminCount === 0) { toast('info', 'Nothing is waiting for approval'); return }
    if (!await ask(`Approve all ${pendingAdminCount} record${pendingAdminCount === 1 ? '' : 's'} waiting for your sign-off in "${source?.name}"?`, { confirmLabel: 'Approve all', tone: 'warning' })) return
    setBulkApproving(true)
    try {
      const res = await sourcesApi.adminApproveAll(sourceId)
      if (res.approved > 0) toast.success(`${res.approved} record${res.approved === 1 ? '' : 's'} approved`)
      else toast('info', res.message || 'Nothing to approve')
      load()
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Bulk approval failed')
    } finally {
      setBulkApproving(false)
    }
  }

  type DisplayItem =
    | { kind: 'folder'; path: string; depth: number; count: number }
    | { kind: 'record'; record: any; depth: number }

  const displayItems = useMemo<DisplayItem[]>(() => {
    const hasFolders = records.some(r => typeof r.extracted_fields?._source_file === 'string' && r.extracted_fields._source_file.includes('/'))
    if (!hasFolders) {
      return records.map(r => ({ kind: 'record', record: r, depth: 0 } as DisplayItem))
    }

    type Node = { records: any[]; children: Map<string, Node> }
    const root: Node = { records: [], children: new Map() }

    for (const r of records) {
      const sf = r.extracted_fields?._source_file as string | undefined
      if (!sf || !sf.includes('/')) { root.records.push(r); continue }
      const parts = sf.split('/')
      const folderParts = parts.slice(0, -1)
      let node = root
      for (const part of folderParts) {
        if (!node.children.has(part)) node.children.set(part, { records: [], children: new Map() })
        node = node.children.get(part)!
      }
      node.records.push(r)
    }

    const countAll = (node: Node): number => {
      let n = node.records.length
      for (const child of node.children.values()) n += countAll(child)
      return n
    }

    const items: DisplayItem[] = []
    for (const r of root.records) items.push({ kind: 'record', record: r, depth: 0 })

    const walk = (node: Node, pathPrefix: string, depth: number) => {
      const sorted = Array.from(node.children.entries()).sort((a, b) => a[0].localeCompare(b[0]))
      for (const [name, child] of sorted) {
        const fullPath = pathPrefix ? `${pathPrefix}/${name}` : name
        items.push({ kind: 'folder', path: fullPath, depth, count: countAll(child) })
        if (!collapsedFolders.has(fullPath)) {
          for (const r of child.records) items.push({ kind: 'record', record: r, depth: depth + 1 })
          walk(child, fullPath, depth + 1)
        }
      }
    }
    walk(root, '', 0)
    return items
  }, [records, collapsedFolders])

  const [showAssign, setShowAssign] = useState(false)
  const [editRecord, setEditRecord] = useState<any | null>(null)
  const [editFields, setEditFields] = useState<Record<string, string>>({})
  const [savingEdit, setSavingEdit] = useState(false)
  const [deleteSourceConfirm, setDeleteSourceConfirm] = useState(false)
  const [showReset, setShowReset] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [resetClearRecords, setResetClearRecords] = useState(true)
  const [resetReason, setResetReason] = useState('')
  const [deleteRecord, setDeleteRecord] = useState<any | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [schemaDefinition, setSchemaDefinition] = useState<any>(null)
  const [showSchemaPanel, setShowSchemaPanel] = useState(false)
  const [scraping, setScraping] = useState(false)
  const [verifying, setVerifying] = useState(false)
  const [verifyResult, setVerifyResult] = useState<any>(null)
  const [showVerifyResult, setShowVerifyResult] = useState(false)
  const [activeRecordIndex, setActiveRecordIndex] = useState<number | null>(null)
  const [qsig, setQsig] = useState<any>(null)
  const isLeadUser = ['org_admin', 'project_admin', 'qa_lead'].some(role => user?.roles?.includes(role))
  const sigFor = (recordId?: string) => {
    const rec = qsig?.records?.find((x: any) => x.record_id === recordId)
    const out: Record<string, any[]> = {}
    rec?.fields?.forEach((f: any) => { if (f.signals.length) out[f.name] = f.signals })
    return out
  }

  const load = () => {
    if (!projectId || !sourceId) return
    setLoading(true)
    setSourceNotFound(false)
    setSourceLoadError(false)
    projectsApi.get(projectId).then(setProject).catch(() => {})
    qualityApi.signals(sourceId).then(setQsig).catch(() => setQsig(null))
    // This is the one fetch that gates the page: `loading` only clears once
    // it actually settles, success or failure — never before, which is what
    // previously caused a "Source not found" flash on every visit (loading
    // was cleared immediately, before this had a chance to resolve). A real
    // 404 shows "not found"; any other failure (network blip, server error,
    // Railway cold start) shows a distinct retry message instead of
    // wrongly claiming the source doesn't exist.
    sourcesApi.get(sourceId)
      .then(setSource)
      .catch((err: any) => {
        if (err?.response?.status === 404) setSourceNotFound(true)
        else setSourceLoadError(true)
      })
      .finally(() => setLoading(false))
    sourcesApi.records(sourceId, { validity: validityFilter || undefined, page_size: 200 })
      .then((r: any) => { setRecords(r?.items ?? []); setRecordsTotal(r?.total ?? (r?.items ?? []).length); setRecordsPage(1) })
      .catch(() => toast.error('Could not load records — refresh to retry'))
    // The list above shows the first 200 records only; the real number waiting for sign-off comes from the server.
    sourcesApi.records(sourceId, { review_status: 'pending_admin_review', page_size: 1 })
      .then((r: any) => setPendingAdminTotal(r?.total ?? 0))
      .catch(() => {})
    sourcesApi.records(sourceId, { review_status: 'pending', validity: 'valid', page_size: 1 })
      .then((r: any) => setUnreviewedTotal(r?.total ?? 0))
      .catch(() => {})
    projectsApi.listMembers(projectId)
      .then((m: any) => setMembers(m.map((x: any) => ({ id: x.user_id, full_name: x.full_name, email: x.email }))))
      .catch(() => {})
    sourcesApi.schema(sourceId).then(setSchemaDefinition).catch(() => {})
    enhApi.links(projectId).then((r: any) => {
      const row = (r.items ?? []).find((i: any) => i.source_id === sourceId)
      setLinkInfo(row ? { status: row.status, detail: row.detail } : null)
    }).catch(() => {})
  }
  useEffect(() => { load(); setRawFilesLoaded(false) }, [projectId, sourceId, validityFilter])

  // Depends on rawFilesLoaded too, not just tab — otherwise resetting the
  // flag (e.g. after a fresh upload) while already sitting on the Files
  // tab would never trigger a refetch, since the tab value itself hasn't
  // changed. This is what let a re-upload silently keep showing whatever
  // was there before it, until the person navigated away and back.
  useEffect(() => {
    if (tab === 'files' && !rawFilesLoaded) loadRawFiles()
  }, [tab, rawFilesLoaded])

  const [obsOwe, setObsOwe] = useState(false)
  useEffect(() => { if (sourceId) observationsApi.forSource(sourceId).then(r => setObsOwe(!!r.i_owe)).catch(() => {}) }, [sourceId])

  const userRoles = user?.roles ?? []
  const isAdmin = userRoles.includes('org_admin') || userRoles.includes('project_admin')
  const isExtractor = source?.assigned_extractor_id === user?.id || isAdmin
  const isReviewer = isPeerOf(source, user?.id) || isAdmin || userRoles.includes('qa_lead')

  const [uploadProgress, setUploadProgress] = useState(0)
  const [splitStatus, setSplitStatus] = useState<string | null>(null)

  const AUTO_SPLIT_THRESHOLD_BYTES = 40 * 1024 * 1024
  const SPLIT_CHUNK_TARGET_BYTES   = 20 * 1024 * 1024

  const splitJsonFile = async (f: File): Promise<File[] | null> => {
    const text = await f.text()
    let data: any
    try { data = JSON.parse(text) } catch { return null }
    if (!Array.isArray(data)) return null

    const baseName = f.name.replace(/\.json$/i, '')
    const chunks: File[] = []
    let current: any[] = []
    let currentBytes = 2

    for (const record of data) {
      const recordBytes = new Blob([JSON.stringify(record)]).size + 1
      if (currentBytes + recordBytes > SPLIT_CHUNK_TARGET_BYTES && current.length > 0) {
        const blob = new Blob([JSON.stringify(current)], { type: 'application/json' })
        chunks.push(new File([blob], `${baseName}_part${chunks.length + 1}.json`, { type: 'application/json' }))
        current = []
        currentBytes = 2
      }
      current.push(record)
      currentBytes += recordBytes
    }
    if (current.length > 0) {
      const blob = new Blob([JSON.stringify(current)], { type: 'application/json' })
      chunks.push(new File([blob], `${baseName}_part${chunks.length + 1}.json`, { type: 'application/json' }))
    }
    return chunks
  }

  const splitCsvFile = (f: File, text: string): File[] => {
    const lines = text.split(/\r?\n/)
    const header = lines[0]
    const baseName = f.name.replace(/\.csv$/i, '')
    const chunks: File[] = []
    let current: string[] = [header]
    let currentBytes = new Blob([header]).size

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i]
      if (!line.trim()) continue
      const lineBytes = new Blob([line]).size + 1
      if (currentBytes + lineBytes > SPLIT_CHUNK_TARGET_BYTES && current.length > 1) {
        const blob = new Blob([current.join('\n')], { type: 'text/csv' })
        chunks.push(new File([blob], `${baseName}_part${chunks.length + 1}.csv`, { type: 'text/csv' }))
        current = [header]
        currentBytes = new Blob([header]).size
      }
      current.push(line)
      currentBytes += lineBytes
    }
    if (current.length > 1) {
      const blob = new Blob([current.join('\n')], { type: 'text/csv' })
      chunks.push(new File([blob], `${baseName}_part${chunks.length + 1}.csv`, { type: 'text/csv' }))
    }
    return chunks
  }

  const describeUploadError = (err: any): string => {
    if (!err?.response) {
      if (err?.code === 'ECONNABORTED' || /timeout/i.test(err?.message || '')) {
        return 'Upload timed out — your connection may be too slow for this file size. Try again or use a smaller file.'
      }
      return 'Could not reach the server — check your internet connection and try again.'
    }
    const status = err.response.status
    const detail = err.response.data?.detail
    if (status === 413) return detail || 'File is too large for the server to accept.'
    if (status === 422) return detail || 'The file was rejected — check its format matches what this source expects.'
    if (status === 401 || status === 403) return 'Your session may have expired — refresh the page and try again.'
    if (status >= 500) return detail ? `Server error: ${detail}` : 'The server hit an unexpected error while processing this upload.'
    return detail || `Upload failed (HTTP ${status}).`
  }

  const handleUpload = async (e: React.FormEvent, reason?: string) => {
    e.preventDefault()
    if (!sourceId) return
    if (folderFiles && folderFiles.length > 0) return handleFolderUpload(reason)
    if (!file) return

    if (file.size > AUTO_SPLIT_THRESHOLD_BYTES) {
      const ext = file.name.toLowerCase().split('.').pop()
      if (ext === 'json' || ext === 'csv') {
        setSplitStatus('Splitting large file…')
        try {
          const chunks = ext === 'json'
            ? await splitJsonFile(file)
            : splitCsvFile(file, await file.text())
          setSplitStatus(null)
          if (chunks && chunks.length > 1) {
            toast.success(`Large file split into ${chunks.length} parts automatically`)
            setUploading(true)
            setUploadProgress(0)
            try {
              const summary = await sourcesApi.uploadMulti(sourceId, chunks, setUploadProgress, reason, isAdmin ? adminMode : undefined)
              toast.success(`Uploaded ${summary.files_processed} part${summary.files_processed !== 1 ? 's' : ''}: ${summary.valid_rows} valid, ${summary.invalid_rows} need fixes`)
              if (summary.batch_warnings?.length) setUploadWarnings(summary.batch_warnings)
              setShowUpload(false)
              setFile(null)
              load()
              setRawFilesLoaded(false)
            } catch (err: any) {
              toast.error(describeUploadError(err))
            } finally {
              setUploading(false)
              setUploadProgress(0)
            }
            return
          }
        } catch {
          setSplitStatus(null)
        }
      } else {
        toast.error(`This ${ext?.toUpperCase()} file is ${(file.size / 1024 / 1024).toFixed(0)}MB — automatic splitting only works for JSON/CSV. Use Folder Upload with pre-split files instead.`)
        return
      }
    }

    setUploading(true)
    setUploadProgress(0)
    try {
      const fd = new FormData()
      fd.append('file', file)
      if (reason) fd.append('replace_reason', reason)
      if (isAdmin) fd.append('admin_mode', adminMode)
      const summary = await sourcesApi.upload(sourceId, fd, setUploadProgress)
      const isZip = file.name.toLowerCase().endsWith('.zip')
      const isAI = summary.extraction_method === 'llm'
      const method = isAI ? 'AI extraction' : isZip ? `${summary.files_processed} file${summary.files_processed !== 1 ? 's' : ''} from ZIP` : 'schema mapping'
      toast.success(`${isAdmin && adminMode === 'draft' ? 'Loaded as data, not submitted. ' : isAdmin && adminMode === 'reference' ? 'Saved privately. Only admins can see it, and the source is unchanged. ' : reason ? 'Replaced. The old data is kept under Versions. ' : ''}Uploaded via ${method}: ${summary.valid_rows} valid, ${summary.invalid_rows} need fixes`)
      setReplaceReason(''); setLockedUpload(null); setCorrResult(null)
      if (summary.batch_warnings?.length) setUploadWarnings(summary.batch_warnings)
      setShowUpload(false)
      setFile(null)
      load()
      setRawFilesLoaded(false)
    } catch (err: any) {
      if (err?.response?.status === 423) { setLockedUpload(String(err.response.data?.detail || 'This source is locked for bulk changes.')); setCorrResult(null) }
      else toast.error(describeUploadError(err))
    } finally {
      setUploading(false)
      setUploadProgress(0)
    }
  }

  const handleFolderUpload = async (reason?: string) => {
    if (!sourceId || !folderFiles || folderFiles.length === 0) return
    setUploading(true)
    setUploadProgress(0)
    try {
      const summary = await sourcesApi.uploadMulti(sourceId, Array.from(folderFiles), setUploadProgress, reason, isAdmin ? adminMode : undefined)
      toast.success(`Uploaded ${summary.files_processed} file${summary.files_processed !== 1 ? 's' : ''} from folder: ${summary.valid_rows} valid, ${summary.invalid_rows} need fixes`)
      if (summary.batch_warnings?.length) setUploadWarnings(summary.batch_warnings)
      setShowUpload(false)
      setFolderFiles(null)
      load()
      setRawFilesLoaded(false)
    } catch (err: any) {
      toast.error(describeUploadError(err))
    } finally {
      setUploading(false)
      setUploadProgress(0)
    }
  }

  const handleAssign = async (field: 'assigned_extractor_id' | 'assigned_reviewer_id', value: string) => {
    if (!sourceId) return
    try {
      await sourcesApi.update(sourceId, { [field]: value })
      load()
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Failed to assign')
    }
  }

  const handleReview = async (recordId: string, action: 'approve' | 'reject', note?: string) => {
    if (!sourceId) return
    try {
      await sourcesApi.reviewRecord(sourceId, recordId, action, note)
      toast.success(action === 'approve' ? 'Record approved' : 'Sent back to extractor')
      load()
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Review action failed')
    }
  }

  const handleFixRecord = async (recordId: string, fields: Record<string, unknown>, replace = false) => {
    if (!sourceId) return
    await sourcesApi.fixRecord(sourceId, recordId, fields, replace)
    load()
  }

  const handleReviewRecord = async (recordId: string, action: 'approve' | 'reject', note?: string) => {
    if (!sourceId) return
    await sourcesApi.reviewRecord(sourceId, recordId, action, note)
    load()
  }

  const openEdit = (record: any) => {
    setEditRecord(record)
    const strFields: Record<string, string> = {}
    Object.entries(record.extracted_fields || {}).forEach(([k, v]) => { strFields[k] = String(v ?? '') })
    setEditFields(strFields)
  }

  const saveEdit = async () => {
    if (!editRecord || !sourceId) return
    setSavingEdit(true)
    try {
      await sourcesApi.fixRecord(sourceId, editRecord.id, editFields)
      toast.success('Record updated')
      setEditRecord(null)
      load()
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Failed to save')
    } finally {
      setSavingEdit(false)
    }
  }

  const handleApproveSource = async () => {
    if (!sourceId) return
    try {
      await sourcesApi.approve(sourceId)
      toast.success('Source approved!')
      load()
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Cannot approve yet — check that all records are approved')
    }
  }

  const handleExport = async () => {
    if (!sourceId || !source) return
    try {
      await sourcesApi.export(sourceId, `${source.name.replace(/[^a-z0-9]/gi, '_')}_export.zip`)
      toast.success('Export downloaded')
    } catch (err: any) {
      toast.error('Export failed — source must be approved first')
    }
  }

  const handleDeleteSource = async () => {
    if (!sourceId || !projectId) return
    setDeleting(true)
    try {
      await sourcesApi.delete(sourceId)
      toast.success('Source deleted')
      navigate(`/projects/${projectId}/sources`)
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Cannot delete this source')
      setDeleting(false)
      setDeleteSourceConfirm(false)
    }
  }

  const [submitting, setSubmitting] = useState(false)

  const handleSubmitSource = async () => {
    if (!sourceId) return
    setSubmitting(true)
    try {
      const jobs = await jobsApi.list({ source_id: sourceId, page_size: 10 })
      const sourceJobs = (jobs.items || jobs || []).filter((j: any) => j.source_id === sourceId || j.project_id)

      let submitted = false
      for (const job of sourceJobs) {
        try {
          const resp = await submissionApi.submit(job.id)
          const blob = new Blob([resp.data], { type: 'application/json' })
          const url = URL.createObjectURL(blob)
          const a = document.createElement('a')
          a.href = url
          const cn = (source as any)?.canonical_name || source?.name?.toLowerCase().replace(/\s+/g, '-') || 'submission'
          a.download = `${cn}_submission.json`
          a.click()
          URL.revokeObjectURL(url)
          submitted = true
          toast.success('Submission complete — file downloaded with SHA256 audit trail')
          load()
          break
        } catch { continue }
      }

      if (!submitted) {
        toast.error('No approved records found to submit. Approve records first then approve the source.')
      }
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Submission failed')
    } finally {
      setSubmitting(false)
    }
  }

  const handleUpdateSource = async () => {
    if (!sourceId) return
    try {
      await sourcesApi.update(sourceId, {
        name: editSourceForm.name,
        description: editSourceForm.description || null,
        website_url: editSourceForm.website_url || null,
      })
      toast.success('Source updated')
      setShowEditSource(false)
      load()
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Update failed')
    }
  }

  const handleReset = async () => {
    if (!sourceId) return
    setResetting(true)
    try {
      await sourcesApi.reset(sourceId, resetClearRecords, resetReason)
      toast.success(`Source reset to "Not Started"${resetClearRecords ? ' — all records cleared' : ''}`)
      setShowReset(false)
      setResetReason('')
      load()
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Reset failed')
    } finally { setResetting(false) }
  }

  const handleDeleteRecord = async () => {
    if (!deleteRecord || !sourceId) return
    setDeleting(true)
    try {
      await sourcesApi.deleteRecord(sourceId, deleteRecord.id)
      toast.success('Record deleted')
      setDeleteRecord(null)
      load()
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Failed to delete record')
    } finally { setDeleting(false) }
  }

  const handleScrape = async () => {
    if (!sourceId) return
    setScraping(true)
    try {
      const summary = await sourcesApi.scrape(sourceId)
      toast.success(`Scraped: ${summary.valid_rows} records extracted, ${summary.invalid_rows} need fixes`)
      load()
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Scraping failed — check the website URL is accessible')
    } finally { setScraping(false) }
  }

  const handleVerify = async () => {
    if (!sourceId) return
    setVerifying(true)
    setVerifyResult(null)
    try {
      const result = await sourcesApi.verify(sourceId)
      setVerifyResult(result)
      setShowVerifyResult(true)
      toast.success(`Verification complete — ${result.verified} pass, ${result.flagged} flagged`)
      load()
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Verification failed')
    } finally { setVerifying(false) }
  }

  if (loading) return <div className="flex justify-center py-16"><Spinner className="w-8 h-8" /></div>
  if (sourceNotFound) return <EmptyState title="Source not found" description="It may have been deleted, or the link is incorrect." />
  if (sourceLoadError) return (
    <EmptyState
      title="Couldn't load this source"
      description="A connection or server issue got in the way — this usually resolves on retry."
      action={<Button onClick={load}><RotateCcw className="w-4 h-4" /> Retry</Button>}
    />
  )
  if (!source) return <div className="flex justify-center py-16"><Spinner className="w-8 h-8" /></div>

  if (activeRecordIndex !== null && records[activeRecordIndex]) {
    return (
      <div style={{ position: 'fixed', inset: 0, zIndex: 9999, overflow: 'hidden' }}>
        <JsonRecordViewer
          key={records[activeRecordIndex].id}
          record={records[activeRecordIndex]}
          allRecords={records}
          currentIndex={activeRecordIndex}
          schemaFields={schemaDefinition?.fields ?? []}
          extractionInstructions={schemaDefinition?.extraction_instructions}
          schemaName={schemaDefinition?.name}
          sourceWebsiteUrl={source.website_url}
          sourceId={sourceId!}
          projectId={source.project_id}
          isExtractor={isExtractor}
          isReviewer={isReviewer}
          isAdmin={isAdmin}
          onFix={handleFixRecord}
          onReview={handleReviewRecord}
          onAdminReview={handleAdminReview}
          onNavigate={setActiveRecordIndex}
          signals={sigFor(records[activeRecordIndex].id)}
          onClose={() => { setActiveRecordIndex(null); load() }}
        />
      </div>
    )
  }

  const filesOnlyForViewer = rawFiles.filter(f => !f.is_directory)
  if (activeFileIndex !== null && filesOnlyForViewer[activeFileIndex]) {
    return (
      <div style={{ position: 'fixed', inset: 0, zIndex: 9999, overflow: 'hidden' }}>
        <FileViewer
          files={filesOnlyForViewer}
          currentIndex={activeFileIndex}
          sourceId={sourceId!}
          isReviewer={isReviewer}
          onNavigate={setActiveFileIndex}
          onClose={() => setActiveFileIndex(null)}
          onReviewed={() => { setRawFilesLoaded(false); loadRawFiles() }}
        />
      </div>
    )
  }

  const meta = STATUS_META[source.status]
  const canApproveSource = (isReviewer || isAdmin) && source.status !== 'approved'
  const allRecordsApproved = records.length > 0 && records.every(r => r.review_status === 'approved') && recordsTotal <= records.length
  const pendingCount = records.filter(r => r.review_status === 'pending').length
  const approvedCount = records.filter(r => r.review_status === 'approved').length
  const xtriumRefId = (source as any).external_ref_id as string | null | undefined
  const isFromXtrium = !!xtriumRefId

  const toggleFolder = (path: string) => {
    setCollapsedFolders(prev => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path); else next.add(path)
      return next
    })
  }

  return (
    <div className="p-8 space-y-6">
      <SourceNav sourceId={sourceId!} />
      <div className="flex items-start justify-between flex-wrap gap-3">
        <div>
          <div className="flex items-center gap-2 text-sm text-gray-400 mb-1">
            <Link to={`/projects/${projectId}`} className="hover:text-gray-600">{project?.name}</Link>
            <ChevronRight className="w-3.5 h-3.5" />
            <Link to={`/projects/${projectId}/sources`} className="hover:text-gray-600">Sources</Link>
            <ChevronRight className="w-3.5 h-3.5" />
            <span className="text-gray-600 truncate max-w-[200px]">{source.name}</span>
          </div>
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="text-2xl font-bold text-gray-900">{source.name}</h1>
            <Badge variant={meta.color}>{meta.label}</Badge>
            {(source as any).reset_count > 0 && (
              <span title="This source has been reset — the extraction timer was preserved through each reset"
                style={{ fontSize: 11, fontWeight: 700, padding: '3px 9px', borderRadius: 20,
                  background: 'var(--bg-fff7ed)', color: 'var(--tx-c2410c)', border: '1px solid var(--bd-fed7aa)',
                  display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <RotateCcw style={{ width: 11, height: 11 }} /> Reset ×{(source as any).reset_count}
              </span>
            )}
            {isFromXtrium && (
              <span title="This source was pulled from Xtrium Catalog IQ"
                style={{ fontSize: 11, fontWeight: 700, padding: '3px 9px', borderRadius: 20,
                  background: 'var(--bg-eff6ff)', color: 'var(--tx-1d4ed8)', border: '1px solid var(--bd-bfdbfe)',
                  display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <Link2 style={{ width: 11, height: 11 }} /> Xtrium Catalog IQ #{xtriumRefId}
              </span>
            )}
          </div>
          {source.website_url && (
            <a href={source.website_url} target="_blank" rel="noopener noreferrer"
              className="text-sm text-brand-600 hover:text-brand-700 flex items-center gap-1 mt-1">
              <Globe className="w-3.5 h-3.5" /> {source.website_url}
              {linkInfo && linkInfo.status !== 'unchecked' && linkInfo.status !== 'none' && (
                <span onClick={e => e.stopPropagation()}><LinkChip status={linkInfo.status as any} detail={linkInfo.detail} /></span>
              )}
            </a>
          )}
        </div>
        <div className="flex items-center gap-2 flex-wrap justify-end">
          {isExtractor && source.status !== 'approved' && (
            <Button variant="secondary" size="sm" onClick={() => setShowUpload(true)}>
              <Upload className="w-3.5 h-3.5" /> Upload Data
            </Button>
          )}
          {isAdmin && source.status !== 'approved' && source.assigned_extractor_id && (
            source.reupload_until
              ? <Button variant="secondary" size="sm" onClick={() => toggleReupload(false)} loading={reuploadBusy}
                  title="The extractor can replace the data once. Click to close it.">
                  <Upload className="w-3.5 h-3.5" /> Re-upload open until {new Date(source.reupload_until).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}: close
                </Button>
              : <Button variant="secondary" size="sm" onClick={() => toggleReupload(true)} loading={reuploadBusy}
                  title="Let the assigned extractor replace the data once, even when it is locked. The old data is kept as a version.">
                  <Upload className="w-3.5 h-3.5" /> Allow re-upload
                </Button>
          )}
          {!isAdmin && isExtractor && source.reupload_until && (
            <span className="text-xs font-semibold text-emerald-700">An admin opened this source for one re-upload. Use Upload Data.</span>
          )}
          {(isExtractor || isReviewer) && (
            <Button variant="secondary" size="sm" onClick={() => setShowVersions(true)}>
              <HistoryIcon className="w-3.5 h-3.5" /> Versions
            </Button>
          )}
          {isExtractor && source.status === 'changes_requested' && (
            <Button size="sm" onClick={handleSendBackToReviewers} loading={handingBack}>
              <CheckCircle className="w-3.5 h-3.5" /> I have fixed them: send back to reviewers
            </Button>
          )}
          {isExtractor && source.status !== 'approved' && (
            <Button variant="secondary" size="sm" onClick={() => setShowEscalate(true)}
              style={{ color: 'var(--tx-b45309)', borderColor: 'var(--bd-fde68a)' }}>
              <AlertTriangle className="w-3.5 h-3.5" /> Escalate — No Data Found
            </Button>
          )}
          {isExtractor && source.website_url && source.status !== 'approved' && (
            <Button variant="secondary" size="sm" onClick={handleScrape} loading={scraping}>
              <Search className="w-3.5 h-3.5" />
              {scraping ? 'Scraping…' : 'Auto-Scrape Website'}
            </Button>
          )}
          {isReviewer && records.length > 0 && source.status !== 'not_started' && (
            <Button variant="secondary" size="sm" onClick={handleVerify} loading={verifying}
              className={verifyResult ? '!border-emerald-300 !text-emerald-700' : ''}>
              <Shield className="w-3.5 h-3.5" />
              {verifying ? 'Verifying…' : 'LLM Verify vs Website'}
            </Button>
          )}
          {canApproveSource && (
            <Button size="sm" onClick={handleApproveSource}
              style={{ background: '#10b981', border: 'none', color: '#fff' }}>
              <CheckCircle className="w-3.5 h-3.5" />
              {source.approved_records === source.total_records && source.total_records > 0
                ? 'Approve Source'
                : `Approve Source ${source.approved_records > 0 ? `(${source.approved_records}/${source.total_records} approved)` : ''}`}
            </Button>
          )}
          {source.status === 'approved' && isAdmin && (
            <Button size="sm" onClick={handleExport}>
              <Download className="w-3.5 h-3.5" /> Export Package
            </Button>
          )}
          {source.status === 'approved' && (
            <Button size="sm" loading={submitting} onClick={handleSubmitSource}
              className="!bg-green-600 hover:!bg-green-700">
              <Send className="w-3.5 h-3.5" /> Submit Records
            </Button>
          )}
          {isFromXtrium && (
            <Link to={`/projects/${source.project_id}/sources/${source.id}/sop`}
              className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl text-sm font-semibold border border-gray-200 bg-white text-gray-700 hover:bg-gray-50 transition">
              <FileIcon className="w-3.5 h-3.5" /> View SOP
            </Link>
          )}
          {isFromXtrium && isAdmin && source.status === 'approved' && (
            <Button size="sm" loading={submittingToXtrium} onClick={() => handleSubmitToXtrium()}
              style={{ background: '#2563eb', border: 'none', color: '#fff' }}>
              <Zap className="w-3.5 h-3.5" /> Submit to Xtrium
            </Button>
          )}
          {isFromXtrium && isAdmin && source.status === 'approved' && !(source as any).xtrium_submitted_at && (
            <Button size="sm" variant="secondary" onClick={async () => {
              const link = window.prompt('Link to the file you shared with Xtrium (e.g. Google Drive):')
              if (!link) return
              try { await xtriumApi.markHandedOff(sourceId!, link.trim()); toast.success('Marked as delivered to Xtrium by hand-off'); load() }
              catch (err: any) { toast.error(err?.response?.data?.detail || 'Could not mark as handed off') }
            }}>
              Mark as sent by Drive
            </Button>
          )}
          <ActionMenu items={[
            { key: 'ask', label: 'Ask the client', icon: <MessageSquarePlus className="w-3.5 h-3.5" />, onClick: () => setShowAsk(true) },
            { key: 'activity', label: 'View activity', icon: <HistoryIcon className="w-3.5 h-3.5" />,
              hidden: !['org_admin', 'project_admin', 'qa_lead'].some(r => user?.roles?.includes(r)),
              onClick: () => navigate(`/audit?source=${source.id}`) },
            { key: 'edit', label: 'Edit Source', icon: <Edit3 className="w-3.5 h-3.5" />, hidden: !isAdmin,
              onClick: () => {
                setEditSourceForm({ name: source.name, description: source.description || '', website_url: source.website_url || '' })
                setShowEditSource(true)
              } },
            { key: 'status', label: 'Check Xtrium Status', icon: <Link2 className="w-3.5 h-3.5" />,
              hidden: !(isFromXtrium && isAdmin), loading: checkingXtriumStatus, onClick: handleCheckXtriumStatus },
            { key: 'clear', label: 'Clear Records', icon: <Trash2 className="w-3.5 h-3.5" />, tone: 'warn', divider: true,
              hidden: !(isAdmin && records.length > 0),
              onClick: async () => {
                if (!await ask(`Clear all ${records.length} records from "${source.name}"?\n\nThis cannot be undone.`, { confirmLabel: 'Clear records', tone: 'danger' })) return
                try {
                  const r = await sourcesApi.clearRecords(sourceId!)
                  toast.success(r.message || 'Records cleared')
                  load()
                } catch (err: any) {
                  toast.error(err?.response?.data?.detail || 'Clear failed')
                }
              } },
            { key: 'approveall', label: 'Approve all pending', icon: <CheckCircle className="w-3.5 h-3.5" />,
              hidden: !(isAdmin && pendingAdminCount > 0), loading: bulkApproving, onClick: handleApproveAll },
            { key: 'unlock', label: 'Unlock Records', icon: <RotateCcw className="w-3.5 h-3.5" />, tone: 'warn',
              hidden: !(source.status === 'approved' && isAdmin),
              onClick: async () => {
                if (!await ask(`Unlock all submitted records in "${source.name}"?\n\nThis resets their submitted status so they can be corrected and re-submitted.`, { confirmLabel: 'Unlock', tone: 'warning' })) return
                try {
                  const r = await sourcesApi.unlockRecords(sourceId!)
                  toast.success(r.message || 'Records unlocked — source moved back to In Review')
                  load()
                } catch (err: any) {
                  toast.error(err?.response?.data?.detail || 'Unlock failed')
                }
              } },
            { key: 'reset', label: 'Reset Source', icon: <RotateCcw className="w-3.5 h-3.5" />, tone: 'warn',
              hidden: !isAdmin, onClick: () => setShowReset(true) },
            { key: 'fail', label: 'Report Failure to Xtrium', icon: <AlertTriangle className="w-3.5 h-3.5" />, tone: 'danger', divider: true,
              hidden: !(isFromXtrium && isAdmin && source.status !== 'approved'), onClick: () => setShowReportFailure(true) },
            { key: 'delete', label: 'Delete Source', icon: <Trash2 className="w-3.5 h-3.5" />, tone: 'danger',
              hidden: !(isAdmin && source.status !== 'approved'), onClick: () => setDeleteSourceConfirm(true) },
          ]} />
        </div>
      </div>

      <AdminDraftBanner sourceId={source.id} reloadKey={String(source.updated_at ?? '') + String(source.status)} onSubmitted={load} />
      {isFromXtrium && isAdmin && <XtriumNoticesBanner sourceId={source.id} reloadKey={String(source.updated_at ?? '')} />}

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {[
          { label: 'Total Records', value: source.total_records, icon: <Database className="w-[18px] h-[18px]" />, grad: 'from-brand-500 to-brand-700', ring: 'shadow-brand-500/25', accent: 'bg-brand-600', text: 'text-brand-700' },
          { label: 'Schema Valid', value: source.valid_records, icon: <CheckCircle className="w-[18px] h-[18px]" />, grad: 'from-emerald-500 to-emerald-600', ring: 'shadow-emerald-500/25', accent: 'bg-emerald-500', text: 'text-emerald-700' },
          { label: 'Needs Fixes', value: source.invalid_records, icon: <AlertTriangle className="w-[18px] h-[18px]" />, grad: 'from-amber-500 to-orange-600', ring: 'shadow-amber-500/25', accent: 'bg-amber-500', text: 'text-amber-700' },
          { label: 'Approved', value: source.approved_records, icon: <Shield className="w-[18px] h-[18px]" />, grad: 'from-blue-500 to-blue-600', ring: 'shadow-blue-500/25', accent: 'bg-blue-500', text: 'text-blue-700' },
        ].map(({ label, value, icon, grad, ring, accent, text }) => (
          <div key={label} className="relative bg-white rounded-2xl border border-gray-100 p-4 overflow-hidden shadow-card hover:shadow-float hover:-translate-y-0.5 transition-all duration-200">
            <div className={cn('absolute top-0 left-0 right-0 h-1', accent)} />
            <div className="flex items-center justify-between mb-3">
              <div className={cn('w-10 h-10 rounded-xl flex items-center justify-center text-white bg-gradient-to-br shadow-lg', grad, ring)}>
                {icon}
              </div>
            </div>
            <p className="text-[28px] font-extrabold text-gray-900 leading-none tracking-tight tabular-nums">{value}</p>
            <p className={cn('text-xs font-bold mt-1.5', text)}>{label}</p>
            {source.total_records > 0 && (
              <div className="mt-2.5 bg-gray-100 rounded-full h-1.5 overflow-hidden">
                <div className={cn('h-full rounded-full transition-all duration-500', accent)}
                  style={{ width: `${Math.min(100, Math.round((value / source.total_records) * 100))}%` }} />
              </div>
            )}
          </div>
        ))}
      </div>

      <Card className="p-4 flex items-center gap-6 flex-wrap">
        {[
          { role: 'Extractor', icon: '⛏️', grad: 'from-violet-400 to-purple-600', field: 'assigned_extractor_id' as const, name: source.assigned_extractor_name, id: source.assigned_extractor_id },
        ].map(({ role, icon, grad, field, name, id }) => (
          <div key={role} className="flex items-center gap-2.5">
            <div className={cn('w-9 h-9 rounded-full flex items-center justify-center text-base shrink-0 bg-gradient-to-br shadow-sm', grad)}>{icon}</div>
            <div>
              <p className="text-[10px] font-bold text-gray-400 uppercase tracking-wider mb-0.5">{role}</p>
              {isAdmin ? (
                <Select value={id ?? ''} onChange={e => handleAssign(field, e.target.value)} className="!py-0.5 !text-xs !h-7 w-36">
                  <option value="">Unassigned</option>
                  {members.map(m => <option key={m.id} value={m.id}>{m.full_name}</option>)}
                </Select>
              ) : (
                <p className={cn('text-sm font-semibold', name ? 'text-gray-900' : 'text-gray-400')}>{name ?? 'Unassigned'}</p>
              )}
            </div>
          </div>
        ))}
        <div className="ml-auto flex items-center gap-1.5 text-xs text-gray-400">
          <Clock className="w-3 h-3" />
          Updated {safeFromNow(source.updated_at)}
        </div>
      </Card>

      {source.total_records === 0 && ((source.peer_ids ?? []).length > 0 || !!source.assigned_reviewer_id) && ['changes_requested', 'in_review', 'ready_for_review'].includes(source.status) && (
        <div className="bg-amber-50 border border-amber-300 rounded-xl px-4 py-3 text-sm text-amber-900">
          <b>This source has peer reviews but no records.</b> The record was removed after review, so the reviewers' comments below no longer have anything to attach to.
          {isAdmin
            ? ' Upload the corrected file with Upload Data. Admins are not locked, and the upload is logged. The peers will need to review the new record.'
            : ' Use Upload Data to add the record again. If it is refused, tell an admin.'}
        </div>
      )}

      <PeerReviewPanel sourceId={source.id} onChanged={load} />

      <SourceChallenges sourceId={source.id} refreshKey={source.updated_at} />

      <FeedbackPanel sourceId={source.id} refreshKey={source.updated_at} onOpenRecord={rid => { const i = records.findIndex((x: any) => x.id === rid); if (i >= 0) setActiveRecordIndex(i) }} />

      <SourceQuality data={qsig} isLead={isLeadUser} sourceId={source.id} projectId={source.project_id} onOpenRecord={rid => { const i = records.findIndex((x: any) => x.id === rid); if (i >= 0) setActiveRecordIndex(i) }} />

      <SourceChat sourceId={source.id} />

      <SourceActivity sourceId={source.id} refreshKey={source.updated_at} />

      {obsOwe && tab !== 'observations' && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 flex items-center justify-between gap-3 flex-wrap">
          <span><b>Record your observations.</b> List any issues you ran into on this source, or confirm you found none. It is required.</span>
          <button onClick={() => setTab('observations')} className="px-3 py-1.5 rounded-lg bg-red-600 text-white text-sm font-semibold">Record now</button>
        </div>
      )}

      <div style={{ display: 'flex', gap: 4, padding: '4px', background: 'var(--bg-f1f5f9)', borderRadius: 12, alignSelf: 'flex-start' }}>
        {((isFromXtrium ? ['records', 'files', 'details', 'sop', 'observations'] : ['records', 'files', 'details', 'observations']) as Tab[]).map(t => (
          <button key={t} onClick={() => setTab(t)} style={{
            padding: '7px 18px', borderRadius: 9, border: 'none', cursor: 'pointer',
            fontSize: 13, fontWeight: 600, transition: 'all 0.15s',
            background: tab === t ? 'var(--bg-fff)' : 'transparent',
            color: tab === t ? 'var(--tx-1d4ed8)' : 'var(--tx-64748b)',
            boxShadow: tab === t ? '0 1px 4px rgba(0,0,0,0.1)' : 'none',
          }}>
            {t === 'records' ? `Records (${recordsTotal > records.length ? `${records.length} of ${recordsTotal}` : records.length})` : t === 'files' ? 'Files' : t === 'sop' ? 'SOP' : t === 'observations' ? <>Observations{obsOwe && <span style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 8, background: '#dc2626', marginLeft: 6 }} />}</> : 'Details & Notes'}
          </button>
        ))}
      </div>

      {tab === 'records' && (
        <div className="space-y-4">

          {(source.extraction_started_at || (source as any).llm_verification_started_at || source.review_started_at) && (
            <div style={{ background: 'var(--bg-f8fafc)', border: '1px solid var(--bd-e2e8f0)', borderRadius: 12,
              padding: '10px 16px', marginBottom: 12, display: 'flex', alignItems: 'center',
              gap: 18, flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <Clock style={{ width: 13, height: 13, color: 'var(--tx-64748b)' }} />
                <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--tx-64748b)', textTransform: 'uppercase', letterSpacing: '.04em' }}>
                  Time in pipeline
                </span>
              </div>
              {[
                { label: 'Extraction', start: source.extraction_started_at, end: source.extraction_completed_at, color: 'var(--tx-3b82f6)' },
                { label: 'LLM Verify', start: (source as any).llm_verification_started_at, end: (source as any).llm_verification_completed_at, color: 'var(--tx-059669)' },
                { label: 'Review', start: source.review_started_at, end: source.review_completed_at, color: 'var(--tx-7c3aed)' },
              ].map(({ label, start, end, color }) => {
                const d = formatDuration(start, end)
                if (!d) return null
                return (
                  <div key={label} style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                    <div style={{ width: 6, height: 6, borderRadius: '50%', background: color }} />
                    <span style={{ fontSize: 12, color: 'var(--tx-64748b)' }}>{label}:</span>
                    <span style={{ fontSize: 12, fontWeight: 700, color: end ? 'var(--tx-1e293b)' : color }}>
                      {d}{!end && ' (ongoing)'}
                    </span>
                  </div>
                )
              })}
              {source.extraction_started_at && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 5, marginLeft: 'auto' }}>
                  <span style={{ fontSize: 12, color: 'var(--tx-64748b)' }}>Total:</span>
                  <span style={{ fontSize: 13, fontWeight: 800, color: source.approved_at ? 'var(--tx-059669)' : 'var(--tx-0f172a)' }}>
                    {formatDuration(source.extraction_started_at, source.approved_at)}
                    {!source.approved_at && ' (ongoing)'}
                  </span>
                </div>
              )}
            </div>
          )}

          {(() => {
            const escalated = records.filter((r: any) =>
              (r.correction_count ?? 0) > 0 &&
              (r.review_status === 'pending' || r.review_status === 'rejected')
            )
            if (escalated.length === 0) return null
            return (
              <div className="relative bg-white border border-red-100 rounded-2xl pl-5 pr-5 py-4 mb-3 shadow-card overflow-hidden">
                <div className="absolute top-0 left-0 bottom-0 w-1.5 bg-gradient-to-b from-red-500 to-rose-600" />
                <div className="flex items-center gap-3 mb-3">
                  <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-red-500 to-rose-600 flex items-center justify-center shadow-lg shadow-red-500/25 shrink-0">
                    <AlertTriangle className="w-4 h-4 text-white" />
                  </div>
                  <p className="text-sm font-bold text-gray-900">
                    {escalated.length} record{escalated.length !== 1 ? 's' : ''} sent back for correction
                  </p>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {escalated.slice(0, 3).map((r: any) => {
                    const comments = r.reviewer_field_comments || {}
                    const all: any[] = []
                    Object.entries(comments).forEach(([field, entries]: [string, any]) => {
                      (entries || []).forEach((e: any) => {
                        if (e.type === 'correction' || e.type === 'rejection') all.push({ ...e, field })
                      })
                    })
                    all.sort((a, b) => (a.ts || '').localeCompare(b.ts || ''))
                    const latest = all[all.length - 1]
                    const ef = r.extracted_fields || {}
                    const sourceFile = ef._source_file as string | undefined
                    const label = sourceFile ? sourceFile.split('/').pop()!.replace(/\.(json|csv|xlsx?|pdf|txt)$/i, '') : recordTitle(ef, r)
                    return (
                      <div key={r.id} onClick={() => { const idx = records.findIndex((x: any) => x.id === r.id); if (idx >= 0) setActiveRecordIndex(idx) }}
                        style={{ background: 'var(--bg-fff)', border: '1px solid var(--bd-fecaca)', borderRadius: 10,
                          padding: '10px 12px', cursor: 'pointer' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 3 }}>
                          <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--tx-1e293b)' }}>{label}</span>
                          {r.correction_count > 1 && (
                            <span style={{ fontSize: 10, fontWeight: 700, color: 'var(--tx-dc2626)', background: 'var(--bg-fef2f2)',
                              padding: '1px 6px', borderRadius: 20 }}>×{r.correction_count}</span>
                          )}
                        </div>
                        {latest?.comment ? (
                          <p style={{ fontSize: 12, color: 'var(--tx-7f1d1d)', margin: 0 }}>
                            "{latest.comment}" <span style={{ color: '#94a3b8' }}>— {latest.user}</span>
                          </p>
                        ) : r.review_note ? (
                          <p style={{ fontSize: 12, color: 'var(--tx-7f1d1d)', margin: 0 }}>"{r.review_note}"</p>
                        ) : null}
                      </div>
                    )
                  })}
                  {escalated.length > 3 && (
                    <Link to="/escalations" style={{ fontSize: 12, color: 'var(--tx-dc2626)', fontWeight: 600, textDecoration: 'none' }}>
                      + {escalated.length - 3} more →
                    </Link>
                  )}
                </div>
              </div>
            )
          })()}

          {source.status === 'approved' ? (
            <div className="relative bg-white border border-emerald-100 rounded-2xl pl-5 pr-5 py-4 flex items-center gap-3 shadow-card overflow-hidden">
              <div className="absolute top-0 left-0 bottom-0 w-1.5 bg-gradient-to-b from-emerald-500 to-teal-600" />
              <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-emerald-500 to-teal-600 flex items-center justify-center shadow-lg shadow-emerald-500/25 shrink-0">
                <CheckCircle className="w-4 h-4 text-white" />
              </div>
              <p className="text-sm text-gray-700 flex-1">
                <strong className="text-gray-900">Source Approved</strong> — {(source.total_records ?? 0) > (source.approved_records ?? 0) ? `${source.approved_records ?? 0} of ${source.total_records} records are approved; the rest are not signed off yet.` : 'all records have been reviewed.'} Use <strong className="text-gray-900">Export Package</strong> to download.
              </p>
              {isAdmin && unreviewedTotal + pendingAdminTotal > 0 && (
                <Button size="sm" onClick={handleReviewAll} disabled={bulkApproving}
                  style={{ background: '#2563eb', border: 'none', color: '#fff', flexShrink: 0 }}>
                  <CheckCircle className="w-3.5 h-3.5" /> {bulkApproving ? 'Approving…' : `Review all remaining (${unreviewedTotal + pendingAdminTotal})`}
                </Button>
              )}
              <Button size="sm" onClick={handleExport} style={{ background: '#059669', border: 'none', color: '#fff', flexShrink: 0 }}>
                <Download className="w-3.5 h-3.5" /> Export Package
              </Button>
            </div>
          ) : records.length > 0 && (isReviewer || isAdmin) ? (
            <div style={{ background: allRecordsApproved ? 'var(--bg-ecfdf5)' : 'var(--bg-fffbeb)', border: `1px solid ${allRecordsApproved ? 'var(--bd-6ee7b7)' : 'var(--bd-fcd34d)'}`, borderRadius: 12, padding: '14px 18px' }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, marginBottom: allRecordsApproved ? 10 : 8 }}>
                <Eye size={16} color={allRecordsApproved ? '#059669' : '#d97706'} style={{ flexShrink: 0, marginTop: 1 }} />
                <div style={{ flex: 1 }}>
                  <p style={{ fontSize: 13, fontWeight: 700, color: allRecordsApproved ? 'var(--tx-065f46)' : 'var(--tx-92400e)', margin: 0 }}>
                    {allRecordsApproved
                      ? `All ${records.length} records approved — ready to approve source`
                      : `${pendingCount} record${pendingCount !== 1 ? 's' : ''} pending review · ${approvedCount} approved`}
                  </p>
                  <p style={{ fontSize: 12, color: allRecordsApproved ? 'var(--tx-059669)' : 'var(--tx-b45309)', margin: '3px 0 0' }}>
                    {allRecordsApproved
                      ? 'Click "Approve Source" to mark this source as complete and unlock export.'
                      : 'Click any record below to open the review panel. Use ✓ Approve or ✗ Send Back on each record.'}
                  </p>
                </div>
                {isAdmin && unreviewedTotal > 0 && (
                  <Button size="sm" onClick={handleReviewAll} disabled={bulkApproving || adminReviewing}
                    style={{ background: '#2563eb', border: 'none', color: '#fff', flexShrink: 0 }}>
                    <CheckCircle className="w-3.5 h-3.5" /> {bulkApproving ? 'Approving…' : `Review all remaining (${unreviewedTotal + pendingAdminTotal})`}
                  </Button>
                )}
                {isAdmin && pendingAdminCount > 0 && (
                  <Button size="sm" onClick={handleApproveAll} disabled={bulkApproving || adminReviewing}
                    style={{ background: '#16a34a', border: 'none', color: '#fff', flexShrink: 0 }}>
                    <CheckCircle className="w-3.5 h-3.5" /> {bulkApproving ? 'Approving…' : `Approve all (${pendingAdminCount})`}
                  </Button>
                )}
              </div>
              {allRecordsApproved && (
                <Button size="sm" onClick={handleApproveSource}
                  style={{ background: '#10b981', border: 'none', color: '#fff' }}>
                  <CheckCircle className="w-3.5 h-3.5" /> Approve Source & Unlock Export
                </Button>
              )}
            </div>
          ) : null}
          {showVerifyResult && verifyResult && (
            <div className={cn(
              'border rounded-xl p-4 flex items-start justify-between gap-4',
              verifyResult.flagged > 0 ? 'bg-amber-50 border-amber-200' : 'bg-emerald-50 border-emerald-200'
            )}>
              <div className="flex items-start gap-3">
                <Shield className={cn('w-4 h-4 mt-0.5 shrink-0', verifyResult.flagged > 0 ? 'text-amber-600' : 'text-emerald-600')} />
                <div>
                  <p className={cn('text-sm font-semibold', verifyResult.flagged > 0 ? 'text-amber-800' : 'text-emerald-800')}>
                    LLM Website Verification Complete
                  </p>
                  <p className="text-xs mt-1 text-gray-600">{verifyResult.message}</p>
                  <div className="flex gap-4 mt-2 text-xs">
                    <span className="text-emerald-700 font-medium">✓ {verifyResult.verified} verified</span>
                    <span className="text-amber-600 font-medium">⚠ {verifyResult.flagged} flagged</span>
                    {verifyResult.truncated && <span className="text-gray-400">· Page was large, truncated to 80k chars</span>}
                  </div>
                </div>
              </div>
              <button onClick={() => setShowVerifyResult(false)} className="text-gray-400 hover:text-gray-600 text-xs">✕</button>
            </div>
          )}

          {schemaDefinition?.fields?.some((f: any) => f.required) && records.length > 0 && (
            <SourceRequiredCard fields={schemaDefinition.fields} records={records} />
          )}

          <div className="flex items-center gap-2 flex-wrap">
            {['', 'valid', 'invalid'].map(v => (
              <button key={v} onClick={() => setValidityFilter(v)}
                className={cn('px-3 py-1.5 rounded-lg text-xs font-medium border transition',
                  validityFilter === v ? 'bg-brand-600 text-white border-brand-600' : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'
                )}
              >
                {v === '' ? 'All' : v === 'valid' ? 'Schema-valid' : 'Needs fixes'}
              </button>
            ))}
            {schemaDefinition?.fields?.length > 0 && (
              <button
                onClick={() => setShowSchemaPanel(p => !p)}
                className={cn('ml-auto flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition',
                  showSchemaPanel ? 'bg-brand-600 text-white border-brand-600' : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'
                )}
              >
                <Info className="w-3.5 h-3.5" /> Schema Reference
              </button>
            )}
          </div>

          <div className={cn('flex gap-4', showSchemaPanel ? 'items-start' : '')}>
            {showSchemaPanel && schemaDefinition && (
              <div className="w-72 shrink-0">
                <Card className="p-4 sticky top-4">
                  <div className="flex items-center justify-between mb-3">
                    <h4 className="text-xs font-semibold text-gray-700 uppercase tracking-wide">
                      {schemaDefinition.name || 'Schema'} Fields
                    </h4>
                    <div className="flex items-center gap-2">
                      <button onClick={() => setShowSchemaJson(true)}
                        className="text-xs text-brand-600 hover:text-brand-700 font-medium flex items-center gap-1">
                        <Code className="w-3 h-3" /> Full JSON
                      </button>
                      <button onClick={() => setShowSchemaPanel(false)} className="text-gray-400 hover:text-gray-600">
                        <XCircle className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                  {schemaDefinition.extraction_instructions && (
                    <div className="mb-3 p-2 bg-brand-50 rounded-lg text-xs text-brand-700 leading-relaxed">
                      {schemaDefinition.extraction_instructions}
                    </div>
                  )}
                  <div className="space-y-2 max-h-[60vh] overflow-y-auto scrollbar-thin">
                    {(schemaDefinition.fields || []).map((f: any) => (
                      <div key={f.name} className={cn(
                        'p-2.5 rounded-lg border text-xs',
                        'fixed_value' in f ? 'bg-gray-50 border-gray-100' : 'bg-white border-gray-200'
                      )}>
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-mono font-semibold text-gray-800">{f.name}</span>
                          <span className="text-gray-400">{f.type || 'string'}</span>
                          {f.required && <span className="text-red-500 font-medium">required</span>}
                          {'fixed_value' in f && <span className="text-blue-500">fixed: {String(f.fixed_value)}</span>}
                        </div>
                        {f.description && <p className="text-gray-500 mt-1 leading-relaxed">{f.description}</p>}
                        {f.enum?.length > 0 && (
                          <div className="mt-1.5 flex flex-wrap gap-1">
                            {f.enum.map((v: string) => (
                              <span key={v} className="bg-gray-100 text-gray-600 px-1.5 py-0.5 rounded text-xs font-mono">{v}</span>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </Card>
              </div>
            )}

            <div className="flex-1 min-w-0">

          {records.length === 0 ? (
            <EmptyState
              title={validityFilter === 'invalid' ? 'No records need fixes' : validityFilter === 'valid' ? 'No schema-valid records' : 'No records yet'}
              description={validityFilter ? 'Nothing matches this filter. Choose All to see every record.' : isExtractor ? 'Upload a file or use Auto-Scrape Website to extract records.' : 'Waiting for the extractor to upload data.'}
              action={validityFilter ? (
                <Button variant="secondary" onClick={() => setValidityFilter('')}>Show all records</Button>
              ) : isExtractor ? (
                <div className="flex gap-2 flex-wrap justify-center">
                  <Button onClick={() => setShowUpload(true)}><Upload className="w-4 h-4" /> Upload File</Button>
                  {source.website_url && (
                    <Button variant="secondary" onClick={handleScrape} loading={scraping}>
                      <Search className="w-4 h-4" /> Auto-Scrape Website
                    </Button>
                  )}
                </div>
              ) : undefined}
            />
          ) : (
            <Card className="overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr style={{ background: 'var(--bg-f8fafc)', borderBottom: '2px solid var(--bd-e2e8f0)' }}>
                      {['Record', ...(hasCompanyCols(records) ? ['Sites', 'Products'] : []), 'Schema', 'Web Check', 'Review', ''].map((h, i) => (
                        <th key={h+i} style={{ textAlign: 'left', padding: '10px 16px', fontSize: 10, fontWeight: 700, color: 'var(--tx-64748b)', textTransform: 'uppercase', letterSpacing: '0.08em', whiteSpace: 'nowrap' }}
                          className={['Sites', 'Products', 'Web Check'].includes(h) ? 'hidden md:table-cell' : ''}>
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-50">
                    {displayItems.map((item, i) => {
                      if (item.kind === 'folder') {
                        const isCollapsed = collapsedFolders.has(item.path)
                        return (
                          <tr key={'folder-' + item.path}
                            onClick={() => toggleFolder(item.path)}
                            style={{ cursor: 'pointer', background: 'var(--bg-f8fafc)' }}
                            className="hover:bg-gray-100 transition">
                            <td colSpan={hasCompanyCols(records) ? 7 : 5} style={{ padding: '7px 16px', paddingLeft: 16 + item.depth * 20 }}>
                              <div className="flex items-center gap-2">
                                {isCollapsed ? <ChevronRight className="w-3.5 h-3.5 text-gray-400" /> : <ChevronDown className="w-3.5 h-3.5 text-gray-400" />}
                                <Folder className="w-3.5 h-3.5 text-amber-500" />
                                <span className="text-xs font-semibold text-gray-600">{item.path.split('/').pop()}</span>
                                <span className="text-xs text-gray-400">({item.count} record{item.count !== 1 ? 's' : ''})</span>
                              </div>
                            </td>
                          </tr>
                        )
                      }

                      const r = item.record
                      const idx = records.findIndex(x => x.id === r.id)
                      const ef = r.extracted_fields || {}
                      const sourceFile = ef._source_file as string | undefined
                      const fileName = sourceFile ? sourceFile.split('/').pop()!.replace(/\.(json|csv|xlsx?|pdf|txt)$/i, '') : null
                      const primaryName = String(fileName || recordTitle(ef, r))
                      const sector = (ef.industry_sector || (typeof ef.industry === 'string' ? ef.industry : undefined)) as string | undefined
                      const tier = ef.supply_chain_tier as number | undefined
                      const sites = Array.isArray(ef.manufacturing_sites) ? ef.manufacturing_sites.length : 0
                      const products = Array.isArray(ef.products_offered) ? ef.products_offered.length : 0
                      const webFlagCount = (r.web_check_flags || []).length
                      return (
                        <tr key={r.id}
                          style={{
                            borderLeft: `3px solid ${r.review_status === 'approved' ? '#10b981' : r.review_status === 'rejected' ? '#ef4444' : r.is_schema_valid ? '#6366f1' : '#f59e0b'}`,
                            cursor: 'pointer', transition: 'background 0.1s',
                          }}
                          className="hover:bg-slate-50 transition"
                          onClick={() => setActiveRecordIndex(idx)}
                        >
                          <td className="px-5 py-3" style={{ paddingLeft: 20 + item.depth * 20 }}>
                            <p className="font-semibold text-gray-900 truncate max-w-[200px]">{primaryName}</p>
                            {sourceFile && (
                              <p className="text-[10px] text-gray-400 mt-0.5 font-mono truncate max-w-[200px]" title={sourceFile}>{sourceFile}</p>
                            )}
                            <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                              {sector && <span className="text-xs text-gray-400">{sector}</span>}
                              {tier && <span className="text-xs bg-blue-50 text-blue-600 border border-blue-100 px-1.5 rounded">tier {tier}</span>}
                            </div>
                          </td>
                          {hasCompanyCols(records) && (<>
                          <td className="px-4 py-3 hidden md:table-cell">
                            {sites > 0
                              ? <span className="text-sm font-medium text-gray-700">🏭 {sites} site{sites !== 1 ? 's' : ''}</span>
                              : <span className="text-xs text-gray-300">—</span>
                            }
                          </td>
                          <td className="px-4 py-3 hidden md:table-cell">
                            {products > 0
                              ? <span className="text-sm font-medium text-gray-700">📦 {products} product{products !== 1 ? 's' : ''}</span>
                              : <span className="text-xs text-gray-300">—</span>
                            }
                          </td>
                          </>)}
                          <td className="px-4 py-3">
                            {r.is_schema_valid ? (
                              <Badge variant="green"><CheckCircle className="w-3 h-3" /> Valid</Badge>
                            ) : (
                              <div>
                                <Badge variant="amber"><AlertCircle className="w-3 h-3" /> {r.validation_errors.length} error{r.validation_errors.length !== 1 ? 's' : ''}</Badge>
                                <div className="mt-1 space-y-0.5">
                                  {r.validation_errors.slice(0, 2).map((e: any, i: number) => (
                                    <p key={i} className="text-xs text-amber-600">{e.field}: {e.error}</p>
                                  ))}
                                </div>
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-3 hidden md:table-cell">
                            {r.web_verified === null || r.web_verified === undefined ? (
                              <span className="text-xs text-gray-300">Not run</span>
                            ) : r.web_verified ? (
                              <Badge variant="green"><CheckCircle className="w-3 h-3" /> Verified</Badge>
                            ) : (
                              <div>
                                <Badge variant="red"><AlertCircle className="w-3 h-3" /> {webFlagCount} issue{webFlagCount !== 1 ? 's' : ''}</Badge>
                                {r.web_check_summary && (
                                  <p className="text-xs text-gray-500 mt-0.5 max-w-[160px] truncate">{r.web_check_summary}</p>
                                )}
                                {(r.web_check_flags || []).slice(0, 2).map((f: any, i: number) => (
                                  <p key={i} className="text-xs text-red-600 mt-0.5">
                                    <span className="font-mono">{f.field}</span>: {f.issue}
                                    {f.suggested_value && <span className="text-green-600"> → {f.suggested_value}</span>}
                                  </p>
                                ))}
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-3">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <ReviewBadge status={r.review_status} />
                              {(r.correction_count ?? 0) > 0 && (
                                <span style={{
                                  fontSize: 10, fontWeight: 700, padding: '2px 8px', borderRadius: 20,
                                  background: 'var(--bg-fef2f2)', color: 'var(--tx-dc2626)', border: '1px solid var(--bd-fecaca)',
                                  display: 'inline-flex', alignItems: 'center', gap: 3, whiteSpace: 'nowrap',
                                }}>
                                  ↩ Returned {r.correction_count}×
                                </span>
                              )}
                              {Object.keys(sigFor(r.id)).length > 0 && (
                                <span title={Object.keys(sigFor(r.id)).join(', ')} style={{
                                  fontSize: 10, fontWeight: 700, padding: '2px 8px', borderRadius: 20,
                                  background: 'var(--bg-fffbeb)', color: 'var(--tx-b45309)', border: '1px solid var(--bd-fde68a)',
                                  display: 'inline-flex', alignItems: 'center', gap: 3, whiteSpace: 'nowrap',
                                }}>
                                  ⚠ {Object.keys(sigFor(r.id)).length} to check
                                </span>
                              )}
                              {r.reviewer_field_comments && Object.values(r.reviewer_field_comments).some((arr: any) => Array.isArray(arr) && arr.length > 0) && (
                                <button
                                  onClick={e => { e.stopPropagation(); loadTimeline(r.id) }}
                                  style={{
                                    fontSize: 10, fontWeight: 700, padding: '2px 8px', borderRadius: 20,
                                    background: 'var(--bg-faf5ff)', color: 'var(--tx-7c3aed)', border: '1px solid var(--bd-e9d5ff)',
                                    cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 3,
                                  }}>
                                  💬 Feedback
                                </button>
                              )}
                            </div>
                            {r.review_note && <p className="text-xs text-gray-400 mt-1 max-w-[180px] truncate">"{r.review_note}"</p>}
                          </td>
                          <td className="px-4 py-3 text-right">
                            <div className="flex items-center gap-2 justify-end">
                              <button
                                onClick={e => { e.stopPropagation(); loadTimeline(r.id) }}
                                title="View full history and timing"
                                style={{
                                  fontSize: 10, padding: '4px 9px', borderRadius: 8,
                                  background: 'var(--bg-f8fafc)', color: 'var(--tx-64748b)', border: '1px solid var(--bd-e2e8f0)',
                                  cursor: 'pointer', whiteSpace: 'nowrap',
                                }}>
                                📋 History
                              </button>
                              {(['org_admin', 'project_admin', 'qa_lead'].some(role => user?.roles?.includes(role)) || (source as any).peer_ids?.includes(user?.id)) && (
                                <button
                                  onClick={e => { e.stopPropagation(); setFlagRecord({ id: r.id, label: recordTitle(r.extracted_fields, r) }) }}
                                  title="Log an error you found on this record"
                                  style={{
                                    fontSize: 10, padding: '4px 9px', borderRadius: 8,
                                    background: 'var(--bg-fef2f2)', color: 'var(--tx-b91c1c)', border: '1px solid var(--bd-fecaca)',
                                    cursor: 'pointer', whiteSpace: 'nowrap',
                                  }}>
                                  ⚑ Flag error
                                </button>
                              )}
                              {isAdmin && r.review_status === 'pending_admin_review' && (
                                <span style={{
                                  fontSize: 11, fontWeight: 700, padding: '4px 10px', borderRadius: 20,
                                  background: 'var(--bg-fffbeb)', color: 'var(--tx-d97706)', border: '1px solid var(--bd-fde68a)',
                                  whiteSpace: 'nowrap',
                                }}>Needs your approval</span>
                              )}
                              <span style={{
                                fontSize: 11, fontWeight: 600, padding: '4px 10px', borderRadius: 20,
                                background: 'var(--bg-eff6ff)', color: 'var(--tx-2563eb)', border: '1px solid var(--bd-bfdbfe)',
                                whiteSpace: 'nowrap',
                              }}>Open →</span>
                              {isExtractor && (
                                <button onClick={e => { e.stopPropagation(); setDeleteRecord(r) }} className="p-1 text-gray-300 hover:text-red-500 transition">
                                  <Trash2 className="w-3 h-3" />
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              {recordsTotal > records.length && (
                <div className="flex items-center justify-between gap-3 px-4 py-3 border-t" style={{ borderColor: 'var(--bd-e2e8f0)' }}>
                  <span className="text-xs" style={{ color: 'var(--tx-64748b)' }}>Showing {records.length} of {recordsTotal} records</span>
                  <Button size="sm" variant="secondary" onClick={loadMoreRecords} loading={loadingMore}>Load the next {Math.min(200, recordsTotal - records.length)}</Button>
                </div>
              )}
            </Card>
          )}
            </div>
          </div>
        </div>
      )}

      {tab === 'files' && (
        <div className="space-y-4">
          <div style={{ background: 'var(--bg-eff6ff)', border: '1px solid var(--bd-bfdbfe)', borderRadius: 12, padding: '14px 18px', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <FileIcon style={{ width: 18, height: 18, color: 'var(--tx-2563eb)', flexShrink: 0 }} />
            <div style={{ flex: 1, minWidth: 200 }}>
              <p style={{ fontSize: 13, fontWeight: 700, color: '#1e3a8a', margin: 0 }}>
                Exact original upload — {rawFiles.filter(f => !f.is_directory).length} file{rawFiles.filter(f => !f.is_directory).length !== 1 ? 's' : ''}
                {rawFiles.some(f => f.is_directory) ? `, ${rawFiles.filter(f => f.is_directory).length} folder${rawFiles.filter(f => f.is_directory).length !== 1 ? 's' : ''}` : ''}
              </p>
              <p style={{ fontSize: 12, color: 'var(--tx-1d4ed8)', margin: '2px 0 0' }}>
                Every file exactly as uploaded, independent of what was turned into records — only some of these may be primary data.
              </p>
            </div>
            <Button size="sm" onClick={handleDownloadOriginal} loading={downloadingFiles} disabled={rawFiles.length === 0}
              style={{ background: '#2563eb', border: 'none', color: '#fff', flexShrink: 0 }}>
              <Download className="w-3.5 h-3.5" /> Download Original
            </Button>
          </div>

          {rawFilesLoading ? (
            <div className="flex justify-center py-12"><Spinner className="w-6 h-6" /></div>
          ) : rawFiles.length === 0 ? (
            <EmptyState title="No raw files stored" description="This source's current upload predates raw-file preservation, or hasn't been uploaded yet." />
          ) : (
            <Card className="overflow-hidden">
              <div className="overflow-x-auto scrollbar-thin">
                <table className="w-full text-sm">
                  <thead>
                    <tr style={{ background: 'var(--bg-f8fafc)', borderBottom: '2px solid var(--bd-e2e8f0)' }}>
                      <th style={{ textAlign: 'left', padding: '10px 16px', fontSize: 10, fontWeight: 700, color: 'var(--tx-64748b)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>Name</th>
                      <th style={{ textAlign: 'left', padding: '10px 16px', fontSize: 10, fontWeight: 700, color: 'var(--tx-64748b)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>Review</th>
                      <th style={{ textAlign: 'right', padding: '10px 16px', fontSize: 10, fontWeight: 700, color: 'var(--tx-64748b)', textTransform: 'uppercase', letterSpacing: '0.08em' }}>Size</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-50">
                    {rawDisplayItems.map((item) => {
                      if (item.kind === 'folder') {
                        const isCollapsed = collapsedRawFolders.has(item.path)
                        return (
                          <tr key={'rawfolder-' + item.path}
                            onClick={() => toggleRawFolder(item.path)}
                            style={{ cursor: 'pointer', background: 'var(--bg-f8fafc)' }}
                            className="hover:bg-gray-100 transition">
                            <td colSpan={3} style={{ padding: '7px 16px', paddingLeft: 16 + item.depth * 20 }}>
                              <div className="flex items-center gap-2">
                                {isCollapsed ? <ChevronRight className="w-3.5 h-3.5 text-gray-400" /> : <ChevronDown className="w-3.5 h-3.5 text-gray-400" />}
                                <Folder className="w-3.5 h-3.5 text-amber-500" />
                                <span className="text-xs font-semibold text-gray-600">{item.path.split('/').pop()}</span>
                                <span className="text-xs text-gray-400">
                                  {item.count === 0 ? '(empty folder)' : `(${item.count} item${item.count !== 1 ? 's' : ''})`}
                                </span>
                              </div>
                            </td>
                          </tr>
                        )
                      }
                      const e = item.entry
                      const name = e.relative_path.split('/').filter(Boolean).pop() || e.relative_path
                      const filesOnly = rawFiles.filter(f => !f.is_directory)
                      const fileIdx = filesOnly.findIndex(f => f.id === e.id)
                      return (
                        <tr key={'rawfile-' + e.relative_path}
                          onClick={() => fileIdx >= 0 && setActiveFileIndex(fileIdx)}
                          className="hover:bg-slate-50 transition cursor-pointer">
                          <td className="px-5 py-2.5" style={{ paddingLeft: 20 + item.depth * 20 }}>
                            <div className="flex items-center gap-2">
                              <FileIcon className="w-3.5 h-3.5 text-gray-400 shrink-0" />
                              <span className="text-sm text-gray-800 font-mono truncate max-w-[380px]" title={e.relative_path}>{name}</span>
                            </div>
                          </td>
                          <td className="px-5 py-2.5">
                            <FileReviewBadge status={e.review_status} />
                          </td>
                          <td className="px-5 py-2.5 text-right text-xs text-gray-500">{formatBytes(e.size_bytes)}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </Card>
          )}
        </div>
      )}

      {tab === 'observations' && <ObservationsPanel sourceId={source.id} onChange={setObsOwe} />}

      {tab === 'sop' && isFromXtrium && (
        <SopPanel sourceId={source.id} fullPageHref={`/projects/${source.project_id}/sources/${source.id}/sop`} />
      )}

      {tab === 'details' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <Card className="p-6 space-y-3">
            <h3 className="text-sm font-semibold text-gray-700 mb-2">Timing & Pipeline History</h3>
            {[
              { label: 'Schema', value: source.schema_name },
              { label: 'Description', value: source.description || '(none)' },
              { label: 'Website', value: source.website_url || '(none)' },
              { label: 'Created', value: safeFormat(source.created_at, 'MMM d, yyyy HH:mm') },
              { label: 'Extraction started', value: source.extraction_started_at ? format(new Date(source.extraction_started_at), 'MMM d, HH:mm') : '—' },
              { label: 'Extraction duration', value: formatDuration(source.extraction_started_at, source.extraction_completed_at) ?? '—' },
              { label: 'LLM verification started', value: (source as any).llm_verification_started_at ? format(new Date((source as any).llm_verification_started_at), 'MMM d, HH:mm') : '—' },
              { label: 'LLM verification duration', value: formatDuration((source as any).llm_verification_started_at, (source as any).llm_verification_completed_at) ?? '—' },
              { label: 'Review started', value: source.review_started_at ? format(new Date(source.review_started_at), 'MMM d, HH:mm') : '—' },
              { label: 'Review duration', value: formatDuration(source.review_started_at, source.review_completed_at) ?? '—' },
              { label: 'Approved / Delivered', value: source.approved_at ? format(new Date(source.approved_at), 'MMM d, HH:mm') : '—' },
              { label: 'Total time (claim → delivery)', value: formatDuration(source.extraction_started_at, source.approved_at) ?? '—' },
              { label: 'Times reset', value: (source as any).reset_count > 0 ? `${(source as any).reset_count}×` : 'Never' },
              { label: 'Xtrium Catalog IQ item', value: xtriumRefId ? `#${xtriumRefId}` : '(not from Xtrium)' },
              { label: 'Last synced with Xtrium', value: (source as any).external_synced_at ? format(new Date((source as any).external_synced_at), 'MMM d, HH:mm') : '—' },
            ].map(({ label, value }) => (
              <div key={label} className="flex justify-between text-sm border-b border-gray-50 pb-2 last:border-0">
                <span className="text-gray-500">{label}</span>
                <span className="font-medium text-gray-800 text-right max-w-[60%] truncate">{value}</span>
              </div>
            ))}
          </Card>

          <Card className="p-6">
            <h3 className="text-sm font-semibold text-gray-700 mb-2">Notes & Assumptions</h3>
            <p className="text-xs text-gray-400 mb-3">Visible on the final export cover sheet.</p>
            <NotesEditor source={source} canEdit={isExtractor || isReviewer} onSave={load} />
          </Card>
        </div>
      )}


      <Modal open={showVersions} onClose={() => setShowVersions(false)} title="Versions of this data" size="lg">
        {sourceId && <VersionsPanel sourceId={sourceId} onRestored={() => { load(); setRawFilesLoaded(false) }} />}
        {isAdmin && sourceId && <AdminCopiesPanel sourceId={sourceId} onApplied={() => { load(); setRawFilesLoaded(false) }} />}
      </Modal>

      <Modal open={showUpload} onClose={() => !uploading && setShowUpload(false)} title="Upload Data" description="Add extracted data to this source.">
        <form onSubmit={handleUpload} className="flex flex-col" style={{ maxHeight: '72vh' }}>

          <div className="overflow-y-auto scrollbar-thin -mx-6 px-6 space-y-4" style={{ paddingBottom: 4 }}>

            {source.total_records > 0 && (
              <div className="bg-amber-50 border border-amber-200 rounded-xl px-3 py-2 text-xs text-amber-700">
                Re-uploading replaces all {source.total_records} existing records. The current data is kept under Versions, so nothing is lost.
              </div>
            )}

            {isAdmin && <AdminModePicker mode={adminMode} setMode={setAdminMode} hasRecords={source.total_records > 0} />}

            {lockedUpload && (
              <div className="bg-indigo-50 border border-indigo-200 rounded-xl px-3 py-3 text-xs text-indigo-900 space-y-2">
                <p className="m-0"><b>This file cannot replace the records.</b> {lockedUpload}</p>
                <p className="m-0">You can load the same file as <b>corrections</b> instead. Each row is matched to a record by its name and updates it in place, so the reviewers' catches stay attached. Only records that were sent back are changed.</p>
                <Button type="button" size="sm" loading={corrBusy} disabled={!file} onClick={applyCorrections}>Apply as corrections to sent-back records</Button>
                <hr className="border-indigo-200 my-2" />
                <ReplaceBox reason={replaceReason} setReason={setReplaceReason} disabled={!file && !(folderFiles && folderFiles.length)} busy={uploading} onGo={(e) => handleUpload(e, replaceReason.trim())} />
              </div>
            )}
            {corrResult && (
              <div className="bg-emerald-50 border border-emerald-200 rounded-xl px-3 py-3 text-xs text-emerald-900 space-y-1.5">
                <p className="m-0"><b>{corrResult.updated.length} updated</b>{corrResult.unchanged.length ? `, ${corrResult.unchanged.length} already matched the file` : ''}.</p>
                {corrResult.updated.map(u => <p key={u.record} className="m-0">{u.record}: {u.changed.length ? `changed ${u.changed.slice(0, 8).join(', ')}${u.changed.length > 8 ? '…' : ''}` : 'no field changes'}{u.skipped && u.skipped.length > 0 ? <span className="text-amber-800"> — left as they were because the reviewers passed them: {u.skipped.join(', ')}</span> : null}</p>)}
                {corrResult.locked.length > 0 && <p className="m-0 text-amber-800">Not changed because they are locked or not sent back: {corrResult.locked.join(', ')}</p>}
                {corrResult.unmatched.length > 0 && <p className="m-0 text-amber-800">No matching record, so not added: {corrResult.unmatched.join(', ')}</p>}
                {(corrResult.locked.length > 0 || corrResult.updated.some(u => (u.skipped ?? []).length > 0)) && (
                  <div className="pt-1.5 space-y-1.5 text-amber-900">
                    <p className="m-0"><b>Some edits in your file were not saved.</b> A correction can only change the fields the reviewers flagged, on records that were sent back. Anything else in the file was left as it was.</p>
                    <p className="m-0">If the data itself was wrong, replace it with this file as a new version. The current data is kept, and the peers review the new data again.</p>
                    <ReplaceBox reason={replaceReason} setReason={setReplaceReason} disabled={!file} busy={uploading} onGo={(e) => handleUpload(e, replaceReason.trim())} />
                  </div>
                )}
                <p className="m-0">Now hand the source back for review from the source page.</p>
              </div>
            )}

            <div className="flex gap-1 bg-gray-100 rounded-xl p-1">
              {([
                { key: 'file',   label: 'File',   icon: Upload },
                { key: 'folder', label: 'Folder',  icon: FolderOpen },
              ] as const).map(({ key, label, icon: Icon }) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => { setUploadMode(key); if (key === 'folder') setFile(null); else setFolderFiles(null) }}
                  className={cn(
                    'flex-1 flex items-center justify-center gap-1.5 py-2 rounded-lg text-sm font-medium transition',
                    uploadMode === key ? 'bg-white text-brand-700 shadow-sm' : 'text-gray-500 hover:text-gray-700'
                  )}
                >
                  <Icon className="w-3.5 h-3.5" /> {label}
                </button>
              ))}
            </div>

            {uploadMode === 'file' && (
              <>
                <div
                  onClick={() => !uploading && fileRef.current?.click()}
                  className={cn(
                    'border-2 border-dashed rounded-xl p-5 text-center cursor-pointer transition',
                    file ? 'border-brand-400 bg-brand-50' : 'border-gray-300 hover:border-brand-400 hover:bg-gray-50',
                    uploading && 'opacity-60 cursor-not-allowed'
                  )}
                >
                  <input
                    ref={fileRef}
                    type="file"
                    accept=".csv,.xlsx,.xls,.json,.pdf,.txt,.zip"
                    className="hidden"
                    onChange={e => { setFile(e.target.files?.[0] ?? null); setFolderFiles(null); setLockedUpload(null); setCorrResult(null) }}
                  />
                  <Upload className="w-6 h-6 mx-auto text-gray-400 mb-2" />
                  {file ? (
                    <div>
                      <p className="text-sm font-semibold text-brand-700">{file.name}</p>
                      <p className="text-xs text-gray-500 mt-0.5">{(file.size / 1024).toFixed(1)} KB</p>
                      {file.name.toLowerCase().endsWith('.zip') && (
                        <p className="text-xs text-brand-600 mt-1.5 font-medium">ZIP detected — all files inside will be processed</p>
                      )}
                    </div>
                  ) : (
                    <div>
                      <p className="text-sm text-gray-600 font-medium">Drop a file or click to browse</p>
                      <p className="text-xs text-gray-400 mt-1">ZIP · JSON · CSV · Excel · PDF · TXT</p>
                    </div>
                  )}
                </div>

                {file && /\.(pdf|txt)$/i.test(file.name) && (
                  <div className="flex items-start gap-2 bg-purple-50 border border-purple-200 rounded-xl p-3">
                    <Brain className="w-4 h-4 text-purple-600 shrink-0 mt-0.5" />
                    <p className="text-xs text-purple-700">
                      <strong>AI extraction</strong> — reads the document and extracts records automatically. Takes 10–30s.
                    </p>
                  </div>
                )}
              </>
            )}

            {uploadMode === 'folder' && (
              <div
                onClick={() => !uploading && folderRef.current?.click()}
                className={cn(
                  'border-2 border-dashed rounded-xl p-5 text-center cursor-pointer transition',
                  folderFiles && folderFiles.length > 0 ? 'border-brand-400 bg-brand-50' : 'border-gray-300 hover:border-brand-400 hover:bg-gray-50',
                  uploading && 'opacity-60 cursor-not-allowed'
                )}
              >
                <input
                  ref={folderRef}
                  type="file"
                  // @ts-ignore — non-standard attributes, supported by all major browsers for folder selection
                  webkitdirectory=""
                  directory=""
                  multiple
                  className="hidden"
                  onChange={e => { setFolderFiles(e.target.files); setFile(null) }}
                />
                <FolderOpen className="w-6 h-6 mx-auto text-gray-400 mb-2" />
                {folderFiles && folderFiles.length > 0 ? (
                  <div>
                    <p className="text-sm font-semibold text-brand-700">{folderFiles.length} files selected</p>
                    <p className="text-xs text-gray-500 mt-0.5">
                      {(Array.from(folderFiles).reduce((s, f) => s + f.size, 0) / 1024).toFixed(1)} KB total
                    </p>
                  </div>
                ) : (
                  <div>
                    <p className="text-sm text-gray-600 font-medium">Select a folder</p>
                    <p className="text-xs text-gray-400 mt-1">Every file inside is processed together — matches SOP folder deliveries</p>
                  </div>
                )}
              </div>
            )}

            <details className="group">
              <summary className="text-xs text-gray-400 cursor-pointer select-none flex items-center gap-1 hover:text-gray-600">
                <ChevronDown className="w-3 h-3 transition group-open:rotate-180" /> What file types are supported?
              </summary>
              <div className="grid grid-cols-2 gap-2 text-xs mt-2">
                {[
                  { icon: '🗂️', label: 'ZIP / Folder', desc: 'All files inside processed at once' },
                  { icon: '📄', label: 'JSON / CSV / Excel', desc: 'Structured file with records' },
                  { icon: '📋', label: 'PDF / TXT', desc: 'AI extracts records automatically' },
                  { icon: '⚡', label: 'Auto-Scrape', desc: 'Use the scrape button instead', accent: true },
                ].map(({ icon, label, desc, accent }) => (
                  <div key={label} className={cn('flex items-start gap-2 p-2 rounded-lg border',
                    accent ? 'bg-brand-50 border-brand-100' : 'bg-gray-50 border-gray-100')}>
                    <span className="text-sm leading-none mt-0.5">{icon}</span>
                    <div>
                      <p className={cn('font-medium', accent ? 'text-brand-700' : 'text-gray-700')}>{label}</p>
                      <p className={cn('leading-snug mt-0.5', accent ? 'text-brand-500' : 'text-gray-400')}>{desc}</p>
                    </div>
                  </div>
                ))}
              </div>
            </details>
          </div>

          {splitStatus && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 14px',
              background: 'var(--bg-eff6ff)', border: '1px solid var(--bd-bfdbfe)', borderRadius: 10 }}>
              <div style={{ width: 14, height: 14, border: '2px solid var(--bd-bfdbfe)', borderTopColor: '#2563eb',
                borderRadius: '50%', animation: 'dep-spin 0.8s linear infinite' }} />
              <span style={{ fontSize: 12, color: 'var(--tx-1d4ed8)', fontWeight: 600 }}>{splitStatus}</span>
              <style>{`@keyframes dep-spin{to{transform:rotate(360deg)}}`}</style>
            </div>
          )}

          {uploading && (
            <div style={{ padding: '0 0 4px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                <span style={{ fontSize: 11, color: 'var(--tx-64748b)', fontWeight: 600 }}>
                  {uploadProgress < 100 ? 'Uploading…' : 'Processing on server…'}
                </span>
                <span style={{ fontSize: 11, color: 'var(--tx-64748b)', fontWeight: 700 }}>
                  {uploadProgress < 100 ? `${uploadProgress}%` : ''}
                </span>
              </div>
              <div style={{ background: 'var(--bg-e2e8f0)', borderRadius: 99, height: 6, overflow: 'hidden' }}>
                <div style={{
                  background: uploadProgress < 100 ? '#2563eb' : '#8b5cf6',
                  height: '100%', width: uploadProgress < 100 ? `${uploadProgress}%` : '100%',
                  borderRadius: 99, transition: 'width 0.2s ease',
                }} />
              </div>
            </div>
          )}

          <div className="flex justify-end gap-3 pt-4 mt-2 border-t border-gray-100">
            <Button variant="secondary" type="button" onClick={() => setShowUpload(false)} disabled={uploading}>Cancel</Button>
            <Button type="submit" loading={uploading} disabled={!file && !(folderFiles && folderFiles.length > 0)}>
              {uploading
                ? (uploadProgress < 100
                    ? `Uploading… ${uploadProgress}%`
                    : folderFiles && folderFiles.length > 0 ? `Processing ${folderFiles.length} files…` : file?.name.toLowerCase().endsWith('.zip') ? 'Processing ZIP…' : file && /\.(pdf|txt)$/i.test(file.name) ? 'AI extracting…' : 'Processing…')
                : <><Upload className="w-4 h-4" /> {folderFiles && folderFiles.length > 0 ? `Upload ${folderFiles.length} Files` : 'Upload & Validate'}</>
              }
            </Button>
          </div>
        </form>
      </Modal>

      <Modal open={showEscalate} onClose={() => !escalating && setShowEscalate(false)} title="Escalate — No Data Found">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12,
            background: 'linear-gradient(135deg,var(--bg-fffbeb),var(--bg-fef3c7))', border: '1px solid var(--bd-fde68a)',
            borderRadius: 12, padding: '14px 16px' }}>
            <div style={{ width: 36, height: 36, borderRadius: 10, flexShrink: 0,
              background: 'linear-gradient(135deg,#f59e0b,#b45309)',
              display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <AlertTriangle className="w-4 h-4" color="#fff" />
            </div>
            <p style={{ fontSize: 12.5, color: 'var(--tx-92400e)', margin: 0, lineHeight: 1.5 }}>
              Per SOP-DS-003 Section 8 — for sources with nothing extractable.
              Goes through the same reviewer approval as a normal record.
            </p>
          </div>

          <div>
            <label style={{ fontSize: 13, fontWeight: 700, color: 'var(--tx-374151)', display: 'block', marginBottom: 8 }}>
              Reason *
            </label>
            {loadingEscalationReasons ? (
              <div style={{ padding: '14px 12px', textAlign: 'center', fontSize: 12, color: '#94a3b8',
                background: 'var(--bg-f8fafc)', borderRadius: 10, border: '1px solid var(--bd-f1f5f9)' }}>
                Loading reasons…
              </div>
            ) : escalationReasons.length === 0 ? (
              <p style={{ fontSize: 12, color: '#94a3b8', padding: '10px 12px', background: 'var(--bg-f8fafc)',
                borderRadius: 10, border: '1px solid var(--bd-f1f5f9)', margin: 0 }}>
                No escalation reasons attached to this project yet — add some in the Resources tab.
              </p>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {escalationReasons.map(r => {
                  const selected = escalateReason === r
                  return (
                    <button key={r} type="button" onClick={() => setEscalateReason(r)}
                      style={{
                        textAlign: 'left', padding: '10px 14px', borderRadius: 10, fontSize: 13, fontWeight: 600,
                        cursor: 'pointer', transition: 'all 0.12s',
                        background: selected ? 'linear-gradient(135deg,var(--bg-fffbeb),var(--bg-fef3c7))' : 'var(--bg-fff)',
                        border: `1.5px solid ${selected ? '#f59e0b' : 'var(--bd-e2e8f0)'}`,
                        color: selected ? 'var(--tx-92400e)' : 'var(--tx-374151)',
                        display: 'flex', alignItems: 'center', gap: 10,
                      }}>
                      <span style={{
                        width: 16, height: 16, borderRadius: '50%', flexShrink: 0,
                        border: `2px solid ${selected ? '#f59e0b' : '#cbd5e1'}`,
                        display: 'flex', alignItems: 'center', justifyContent: 'center',
                      }}>
                        {selected && <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#f59e0b' }} />}
                      </span>
                      {r}
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          <div>
            <label style={{ fontSize: 13, fontWeight: 700, color: 'var(--tx-374151)', display: 'block', marginBottom: 8 }}>
              Note <span style={{ fontWeight: 500, color: '#94a3b8' }}>(optional)</span>
            </label>
            <textarea value={escalateNote} onChange={e => setEscalateNote(e.target.value)} rows={3}
              placeholder="Any extra context for the reviewer"
              style={{ width: '100%', padding: '10px 12px', fontSize: 13, border: '1px solid var(--bd-e2e8f0)',
                borderRadius: 10, outline: 'none', resize: 'vertical', boxSizing: 'border-box' }} />
          </div>

          <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', paddingTop: 4 }}>
            <Button variant="secondary" onClick={() => setShowEscalate(false)} disabled={escalating}>Cancel</Button>
            <Button onClick={handleEscalateNoData} loading={escalating} disabled={!escalateReason}
              style={{ background: 'linear-gradient(135deg,#f59e0b,#b45309)', border: 'none',
                boxShadow: escalateReason ? '0 3px 10px rgba(245,158,11,0.3)' : 'none' }}>
              <AlertTriangle className="w-3.5 h-3.5" /> Submit Escalation
            </Button>
          </div>
        </div>
      </Modal>

      <Modal open={!!editRecord} onClose={() => setEditRecord(null)} title="Fix Record" size="md">
        {editRecord && (
          <div className="space-y-4">
            {!editRecord.is_schema_valid && (
              <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 space-y-1">
                {editRecord.validation_errors.map((e: any, i: number) => (
                  <p key={i} className="text-xs text-amber-700"><strong>{e.field}:</strong> {e.error}</p>
                ))}
              </div>
            )}
            <div className="space-y-3 max-h-96 overflow-y-auto scrollbar-thin">
              {Object.entries(editFields).map(([key, value]) => (
                <Input key={key} label={key} value={value} onChange={e => setEditFields(f => ({ ...f, [key]: e.target.value }))} />
              ))}
            </div>
            <div className="flex justify-end gap-3 pt-2">
              <Button variant="secondary" onClick={() => setEditRecord(null)}>Cancel</Button>
              <Button onClick={saveEdit} loading={savingEdit}><Save className="w-4 h-4" /> Save & Revalidate</Button>
            </div>
          </div>
        )}
      </Modal>

      <ConfirmDialog
        open={deleteSourceConfirm}
        title="Delete Source"
        description={`"${source.name}" and all its records will be permanently deleted. This cannot be undone.`}
        confirmLabel="Delete Source"
        variant="danger"
        loading={deleting}
        onConfirm={handleDeleteSource}
        onCancel={() => setDeleteSourceConfirm(false)}
      />
      <ConfirmDialog
        open={!!deleteRecord}
        title="Delete Record"
        description="This record will be permanently deleted from the source."
        confirmLabel="Delete Record"
        variant="danger"
        loading={deleting}
        onConfirm={handleDeleteRecord}
        onCancel={() => setDeleteRecord(null)}
      />

      <Modal open={showEditSource} onClose={() => setShowEditSource(false)} title="Edit Source" description="Update the source name, description, or website URL.">
        <div className="space-y-4">
          <Input label="Source Name" value={editSourceForm.name}
            onChange={e => setEditSourceForm(f => ({ ...f, name: e.target.value }))} />
          <Input label="Website URL" value={editSourceForm.website_url} placeholder="https://www.company.com"
            onChange={e => setEditSourceForm(f => ({ ...f, website_url: e.target.value }))} />
          <div>
            <label className="block text-xs font-semibold text-gray-600 mb-1.5">Description</label>
            <textarea value={editSourceForm.description} rows={3}
              onChange={e => setEditSourceForm(f => ({ ...f, description: e.target.value }))}
              className="w-full text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-brand-500"
              placeholder="Brief description of this source…" />
          </div>
          <div className="flex justify-end gap-3 pt-2">
            <Button variant="secondary" onClick={() => setShowEditSource(false)}>Cancel</Button>
            <Button onClick={handleUpdateSource} disabled={!editSourceForm.name.trim()}>
              <Save className="w-4 h-4" /> Save Changes
            </Button>
          </div>
        </div>
      </Modal>

      <FlagErrorModal record={flagRecord} onClose={() => setFlagRecord(null)} />
      <AskClientModal open={showAsk} onClose={() => setShowAsk(false)} projectId={source.project_id} sourceId={source.id} />
      <Modal open={uploadWarnings.length > 0} onClose={() => setUploadWarnings([])} title="Check these before you continue"
        description="The upload worked, but a few things may need a second look.">
        <ul className="m-0 p-0 list-none space-y-2.5">
          {uploadWarnings.map((w, i) => (
            <li key={i} className="flex items-start gap-2.5 bg-amber-50 rounded-xl px-3.5 py-3">
              <AlertTriangle className="w-4 h-4 text-amber-600 mt-0.5 shrink-0" />
              <p className="text-sm text-amber-950 m-0 leading-relaxed">{w}</p>
            </li>
          ))}
        </ul>
        <div className="flex items-center justify-between gap-3 mt-5">
          <button type="button" onClick={() => { setUploadWarnings([]); setShowAsk(true) }} className="text-sm font-semibold text-brand-600 hover:underline">Ask the client about this</button>
          <Button onClick={() => setUploadWarnings([])}>Got it</Button>
        </div>
      </Modal>
      <Modal open={showSchemaJson} onClose={() => setShowSchemaJson(false)} title={schemaDefinition?.name || 'Schema Definition'} size="lg">
        <div style={{ height: 500, borderRadius: 8, overflow: 'hidden', border: '1px solid var(--bd-e2e8f0)' }}>
          <textarea readOnly value={JSON.stringify(schemaDefinition, null, 2)}
            style={{ width: '100%', height: '100%', fontFamily: 'var(--font-mono)', fontSize: 12, padding: 16, border: 'none', outline: 'none', resize: 'none', background: '#0f172a', color: '#e2e8f0', lineHeight: 1.6 }} />
        </div>
        <div className="flex justify-end mt-4">
          <Button variant="secondary" size="sm" onClick={() => {
            navigator.clipboard.writeText(JSON.stringify(schemaDefinition, null, 2))
            toast.success('Schema JSON copied to clipboard')
          }}>Copy JSON</Button>
        </div>
      </Modal>

      <Modal open={showReset} onClose={() => !resetting && setShowReset(false)} title="Reset Source" description="This will undo all extraction progress and allow the source to be re-extracted from scratch.">
        <div className="space-y-4">
          <div className="bg-orange-50 border border-orange-200 rounded-xl p-4 text-sm text-orange-800">
            <p className="font-semibold mb-1">⚠ Admin Action — "{source?.name}"</p>
            <p>This resets the source status back to <strong>Not Started</strong>. Use this to recover from bad test data or incorrect extractions.</p>
          </div>
          <label className="flex items-center gap-3 cursor-pointer p-3 bg-gray-50 rounded-xl border border-gray-200">
            <input type="checkbox" checked={resetClearRecords} onChange={e => setResetClearRecords(e.target.checked)} className="w-4 h-4 text-orange-500" />
            <div>
              <p className="text-sm font-semibold text-gray-800">Clear all records ({source?.total_records} records)</p>
              <p className="text-xs text-gray-500">Recommended — removes test/incorrect records so the extractor starts clean</p>
            </div>
          </label>
          {!resetClearRecords && (
            <p className="text-xs text-gray-500 bg-gray-50 p-3 rounded-lg">Records will be kept but the status, review progress, and timestamps will be reset.</p>
          )}
          <div>
            <label className="text-sm font-semibold text-gray-800 block mb-1.5">Reason for reset</label>
            <textarea value={resetReason} onChange={e => setResetReason(e.target.value)}
              placeholder="e.g. Wrong file uploaded — extractor grabbed data from the wrong product page"
              rows={2}
              className="w-full text-sm px-3 py-2 border border-gray-200 rounded-xl outline-none resize-y focus:border-orange-400" />
            <p className="text-xs text-gray-400 mt-1">Recorded in the audit log and shown on the client delivery report.</p>
          </div>
          <div className="bg-blue-50 border border-blue-100 rounded-xl p-3 text-xs text-blue-700 flex items-start gap-2">
            <Clock className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
            <span>The extraction timer is <strong>not</strong> restarted — total time-to-delivery will still include this setback, so it stays visible in reporting.</span>
          </div>
          <div className="flex justify-end gap-3 pt-2">
            <Button variant="secondary" onClick={() => setShowReset(false)} disabled={resetting}>Cancel</Button>
            <Button onClick={handleReset} loading={resetting} className="!bg-orange-500 hover:!bg-orange-600">
              <RotateCcw className="w-4 h-4" /> Reset{resetClearRecords ? ' & Clear Records' : ' Status Only'}
            </Button>
          </div>
        </div>
      </Modal>

      {/* Report Failure to Xtrium modal */}
      <Modal open={showReportFailure} onClose={() => !reportingFailure && setShowReportFailure(false)} title="Report Failure to Xtrium Catalog IQ"
        description="Reports that this link could not be scraped — e.g. 404, aggressive anti-bot, paywall.">
        <div className="space-y-4">
          <Input label="Failure reason" value={failureReason} onChange={e => setFailureReason(e.target.value)}
            placeholder="e.g. 404 Not Found - Datasheet link expired on source site" required autoFocus />
          <div>
            <label className="block text-xs font-semibold text-gray-600 mb-1.5">Notes (optional)</label>
            <textarea value={failureNotes} rows={2} onChange={e => setFailureNotes(e.target.value)}
              className="w-full text-sm border border-gray-200 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-brand-500"
              placeholder="e.g. Tried 3 retries over 5 minutes" />
          </div>
          <div className="flex justify-end gap-3 pt-2">
            <Button variant="secondary" onClick={() => setShowReportFailure(false)} disabled={reportingFailure}>Cancel</Button>
            <Button onClick={handleReportFailure} loading={reportingFailure} disabled={!failureReason.trim()}
              className="!bg-red-600 hover:!bg-red-700">
              <AlertTriangle className="w-4 h-4" /> Report Failure
            </Button>
          </div>
        </div>
      </Modal>

      {showTimeline && createPortal(
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', display: 'flex',
          alignItems: 'center', justifyContent: 'center', zIndex: 200, padding: 16 }}
          onClick={() => { setShowTimeline(null); setTimeline(null) }}>
          <div style={{ background: 'var(--bg-fff)', borderRadius: 16, padding: 24, maxWidth: 620, width: '100%',
            maxHeight: '85vh', overflowY: 'auto' }} onClick={e => e.stopPropagation()}>

            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}>
              <div>
                <h3 style={{ fontSize: 16, fontWeight: 700, color: 'var(--tx-0f172a)', margin: 0 }}>Record Timeline</h3>
                {timeline && (
                  <p style={{ fontSize: 12, color: '#94a3b8', margin: '3px 0 0' }}>
                    {timeline.revision_count} revision{timeline.revision_count !== 1 ? 's' : ''} · {timeline.correction_count} correction{timeline.correction_count !== 1 ? 's' : ''}
                  </p>
                )}
              </div>
              <button onClick={() => { setShowTimeline(null); setTimeline(null) }}
                style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 20, color: '#94a3b8' }}>×</button>
            </div>

            {timelineLoading ? (
              <div style={{ textAlign: 'center', padding: 40, color: '#94a3b8' }}>Loading…</div>
            ) : !timeline ? (
              <div style={{ textAlign: 'center', padding: 40, color: '#94a3b8' }}>Could not load timeline</div>
            ) : (
              <div>
                {isAdmin && sourceId && showTimeline && <AdminRecordCopy sourceId={sourceId} recordId={showTimeline} />}
                {isAdmin && timeline.current_status === 'pending_admin_review' && (
                  <div style={{ background: 'var(--bg-fffbeb)', border: '1px solid var(--bd-fde68a)', borderRadius: 12,
                    padding: '14px 16px', marginBottom: 18 }}>
                    <p style={{ fontSize: 13, fontWeight: 700, color: 'var(--tx-92400e)', margin: '0 0 8px' }}>
                      ⚠ This record needs your final approval
                    </p>
                    <textarea value={adminNote} onChange={e => setAdminNote(e.target.value)}
                      placeholder="Optional note (visible in the timeline and export)"
                      rows={2} style={{ width: '100%', fontSize: 13, padding: '8px 10px', borderRadius: 8,
                        border: '1px solid var(--bd-fde68a)', outline: 'none', resize: 'vertical', marginBottom: 10,
                        boxSizing: 'border-box' }} />
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button onClick={() => handleAdminReview(showTimeline!, 'approve')} disabled={adminReviewing}
                        style={{ flex: 1, padding: '8px 14px', background: '#059669', color: '#fff', border: 'none',
                          borderRadius: 8, fontSize: 13, fontWeight: 700, cursor: adminReviewing ? 'not-allowed' : 'pointer',
                          opacity: adminReviewing ? .6 : 1 }}>
                        ✓ Approve — Fully Delivered
                      </button>
                      <button onClick={() => handleAdminReview(showTimeline!, 'return')} disabled={adminReviewing}
                        style={{ flex: 1, padding: '8px 14px', background: 'var(--bg-fff)', color: 'var(--tx-dc2626)',
                          border: '1px solid var(--bd-fecaca)', borderRadius: 8, fontSize: 13, fontWeight: 700,
                          cursor: adminReviewing ? 'not-allowed' : 'pointer', opacity: adminReviewing ? .6 : 1 }}>
                        ↩ Return for Correction
                      </button>
                    </div>
                  </div>
                )}

                <div style={{ display: 'flex', gap: 8, marginBottom: 16, flexWrap: 'wrap' }}>
                  {[
                    { label: 'Current', value: timeline.current_status.replace(/_/g, ' '), color: 'var(--tx-2563eb)' },
                    { label: 'Revisions', value: timeline.revision_count, color: 'var(--tx-7c3aed)' },
                    { label: 'Corrections', value: timeline.correction_count, color: 'var(--tx-dc2626)' },
                  ].map(({ label, value, color }) => (
                    <div key={label} style={{ background: color + '15', border: `1px solid ${color}30`,
                      borderRadius: 10, padding: '8px 12px', textAlign: 'center', flex: 1 }}>
                      <p style={{ fontSize: 16, fontWeight: 800, color, margin: 0, textTransform: 'capitalize' }}>{value}</p>
                      <p style={{ fontSize: 11, color: '#94a3b8', margin: 0 }}>{label}</p>
                    </div>
                  ))}
                </div>

                <div style={{ position: 'relative', marginBottom: 16 }}>
                  <div style={{ position: 'absolute', left: 15, top: 0, bottom: 0, width: 2, background: 'var(--bg-e2e8f0)' }} />
                  {(timeline.events || []).map((ev: any, i: number) => (
                    <div key={i} style={{ display: 'flex', gap: 12, marginBottom: 14, position: 'relative' }}>
                      <div style={{ width: 32, height: 32, borderRadius: '50%', background: 'var(--bg-fff)',
                        border: '2px solid var(--bd-e2e8f0)', flexShrink: 0, display: 'flex', alignItems: 'center',
                        justifyContent: 'center', fontSize: 12, zIndex: 1 }}>
                        {ev.action.includes('approved') ? '✓' : ev.action.includes('returned') || ev.action.includes('rejected') ? '↩' : '→'}
                      </div>
                      <div style={{ flex: 1, paddingTop: 4 }}>
                        <p style={{ fontSize: 13, fontWeight: 600, color: 'var(--tx-1e293b)', margin: 0, textTransform: 'capitalize' }}>
                          {ev.action.replace(/_/g, ' ')}
                        </p>
                        <div style={{ display: 'flex', gap: 8, marginTop: 2 }}>
                          <span style={{ fontSize: 11, color: '#94a3b8' }}>
                            {fmtDateTime(ev.timestamp)}
                          </span>
                          {ev.seconds_since_previous != null && (
                            <span style={{ fontSize: 11, color: 'var(--tx-7c3aed)', fontWeight: 600 }}>
                              ⏱ {ev.seconds_since_previous < 60
                                ? `${ev.seconds_since_previous}s`
                                : ev.seconds_since_previous < 3600
                                  ? `${Math.round(ev.seconds_since_previous / 60)}m`
                                  : `${Math.round(ev.seconds_since_previous / 3600)}h`}
                            </span>
                          )}
                        </div>
                        {ev.after_value?.note && (
                          <p style={{ fontSize: 11, color: 'var(--tx-64748b)', marginTop: 3,
                            background: 'var(--bg-f8fafc)', borderRadius: 6, padding: '4px 8px' }}>
                            💬 "{ev.after_value.note}"
                          </p>
                        )}
                      </div>
                    </div>
                  ))}
                  {(timeline.events || []).length === 0 && (
                    <p style={{ fontSize: 13, color: '#94a3b8', textAlign: 'center', padding: '20px 0' }}>No events recorded yet</p>
                  )}
                </div>

                {timeline.reviewer_field_comments && Object.keys(timeline.reviewer_field_comments).length > 0 && (
                  <div style={{ borderTop: '1px solid var(--bd-f1f5f9)', paddingTop: 16 }}>
                    <p style={{ fontSize: 13, fontWeight: 700, color: 'var(--tx-0f172a)', marginBottom: 10 }}>Field Comments</p>
                    {Object.entries(timeline.reviewer_field_comments as Record<string, any[]>).map(([field, comments]) => (
                      <div key={field} style={{ marginBottom: 12 }}>
                        <p style={{ fontSize: 11, fontWeight: 700, color: 'var(--tx-64748b)', textTransform: 'uppercase',
                          letterSpacing: '.05em', marginBottom: 6 }}>
                          {field === '_general' ? 'General Notes' : field}
                        </p>
                        {comments.map((cm: any, i: number) => (
                          <div key={i} style={{
                            background: cm.type === 'correction' || cm.type === 'rejection' ? 'var(--bg-fef2f2)' : 'var(--bg-f0fdf4)',
                            border: `1px solid ${cm.type === 'correction' || cm.type === 'rejection' ? 'var(--bd-fecaca)' : 'var(--bd-bbf7d0)'}`,
                            borderRadius: 10, padding: '8px 12px', marginBottom: 6,
                          }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                              <span style={{ fontSize: 10, fontWeight: 700,
                                color: cm.role === 'admin' ? 'var(--tx-dc2626)' : cm.role === 'reviewer' ? 'var(--tx-7c3aed)' : 'var(--tx-2563eb)',
                                background: cm.role === 'admin' ? 'var(--bg-fef2f2)' : cm.role === 'reviewer' ? 'var(--bg-faf5ff)' : 'var(--bg-eff6ff)',
                                padding: '1px 6px', borderRadius: 20 }}>
                                {cm.role || 'reviewer'}
                              </span>
                              <span style={{ fontSize: 11, color: '#94a3b8' }}>{cm.user}</span>
                              <span style={{ fontSize: 11, color: '#94a3b8', marginLeft: 'auto' }}>
                                {cm.ts ? fmtDateTime(cm.ts) : ''}
                              </span>
                            </div>
                            <p style={{ fontSize: 13, color: 'var(--tx-1e293b)', margin: 0 }}>{cm.comment}</p>
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>,
        document.body
      )}

    </div>
  )
}

// ─── Raw file review — a lightweight parallel to record review, for files ────
// (manifests, QA checklists, review logs) that never become ExtractedRecords
// and so previously had no review step of their own at all.

function FileReviewBadge({ status }: { status?: string }) {
  const map: Record<string, { bg: string; color: string; label: string }> = {
    pending:  { bg: 'var(--bg-f1f5f9)', color: 'var(--tx-64748b)', label: 'Not Reviewed' },
    approved: { bg: 'var(--bg-ecfdf5)', color: 'var(--tx-059669)', label: 'Approved' },
    rejected: { bg: 'var(--bg-fef2f2)', color: 'var(--tx-dc2626)', label: 'Rejected' },
  }
  const m = map[status ?? 'pending'] ?? map.pending
  return (
    <span style={{ fontSize: 11, fontWeight: 700, padding: '3px 9px', borderRadius: 20, background: m.bg, color: m.color, display: 'inline-block', whiteSpace: 'nowrap' }}>
      {m.label}
    </span>
  )
}

// A readable name for a record, whatever kind of data it holds.
const RECORD_TITLE_KEYS = ['segment_name', 'company_name', 'material_name', 'supplier_name', 'product_name', 'entity_name', 'name', 'title', 'canonical_name', 'label']
const RECORD_TITLE_SKIP = new Set(['data_origin', 'method', 'retrieved_at', 'source_url', 'url', 'notes', 'description'])
function recordTitle(ef: Record<string, any> | undefined, r: any): string {
  if (r?.is_escalation_only) return `No data found: ${r.escalation_reason || 'escalated'}`
  for (const k of RECORD_TITLE_KEYS) {
    const v = ef?.[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  if (typeof r?.canonical_name === 'string' && r.canonical_name.trim()) return r.canonical_name.trim()
  for (const [k, v] of Object.entries(ef || {})) {
    if (k.startsWith('_') || RECORD_TITLE_SKIP.has(k) || typeof v !== 'string') continue
    const t = v.trim()
    if (t && t.length <= 80 && !/^https?:\/\//i.test(t) && !/^\d{4}-\d{2}-\d{2}/.test(t)) return t
  }
  return String(r?.id ?? '').slice(0, 8)
}
// The Sites / Products columns only mean something for company-style records.
function hasCompanyCols(records: any[]): boolean {
  return records.some(r => {
    const ef = r?.extracted_fields || {}
    return (Array.isArray(ef.manufacturing_sites) && ef.manufacturing_sites.length > 0)
      || (Array.isArray(ef.products_offered) && ef.products_offered.length > 0)
  })
}

function CsvPreviewTable({ text }: { text: string }) {
  const lines = text.split(/\r?\n/).filter(l => l.trim().length > 0)
  if (lines.length === 0) return <p style={{ color: '#94a3b8', fontSize: 13 }}>Empty file</p>
  const rows = lines.slice(0, 200).map(l => l.split(','))
  const [header, ...body] = rows
  return (
    <div style={{ background: 'var(--bg-fff)', border: '1px solid var(--bd-e2e8f0)', borderRadius: 12, overflow: 'auto' }} className="scrollbar-thin">
      <table style={{ width: '100%', fontSize: 12, borderCollapse: 'collapse' }}>
        <thead>
          <tr style={{ background: 'var(--bg-f8fafc)' }}>
            {header.map((h, i) => (
              <th key={i} style={{ textAlign: 'left', padding: '8px 12px', fontWeight: 700, color: 'var(--tx-64748b)', borderBottom: '2px solid var(--bd-e2e8f0)', whiteSpace: 'nowrap' }}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.map((row, ri) => (
            <tr key={ri} style={{ borderBottom: '1px solid var(--bd-f1f5f9)' }}>
              {row.map((cell, ci) => <td key={ci} style={{ padding: '8px 12px', color: 'var(--tx-1e293b)', whiteSpace: 'nowrap' }}>{cell}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
      {lines.length > 200 && (
        <p style={{ padding: '8px 12px', fontSize: 11, color: '#94a3b8', borderTop: '1px solid var(--bd-f1f5f9)', margin: 0 }}>
          Showing first 200 rows of {lines.length}. Download Original for the full file.
        </p>
      )}
    </div>
  )
}

function FileViewer({ files, currentIndex, sourceId, isReviewer, onNavigate, onClose, onReviewed }: {
  files: { id: string; relative_path: string; is_directory: boolean; size_bytes: number; review_status?: string; review_note?: string | null; reviewed_at?: string | null }[]
  currentIndex: number
  sourceId: string
  isReviewer: boolean
  onNavigate: (index: number) => void
  onClose: () => void
  onReviewed: () => void
}) {
  const file = files[currentIndex]
  const [content, setContent] = useState<any>(null)
  const [loading, setLoading] = useState(true)
  const [reviewNote, setReviewNote] = useState('')
  const [reviewing, setReviewing] = useState(false)

  useEffect(() => {
    setLoading(true)
    setContent(null)
    sourcesApi.getFileContent(sourceId, file.id)
      .then(d => { setContent(d); setReviewNote(d.review_note || '') })
      .catch(() => setContent({ kind: 'unsupported', content: null }))
      .finally(() => setLoading(false))
  }, [file.id, sourceId])

  const handleReview = async (action: 'approve' | 'reject') => {
    setReviewing(true)
    try {
      await sourcesApi.reviewFile(sourceId, file.id, action, reviewNote)
      toast.success(action === 'approve' ? 'File approved' : 'File rejected')
      onReviewed()
    } catch (err: any) {
      toast.error(err?.response?.data?.detail || 'Review failed')
    } finally {
      setReviewing(false)
    }
  }

  const fileName = file.relative_path.split('/').filter(Boolean).pop() || file.relative_path

  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 9999, background: 'var(--bg-fff)', display: 'flex', flexDirection: 'column' }}>
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '14px 20px', borderBottom: '1px solid var(--bd-e2e8f0)', flexShrink: 0 }}>
        <button onClick={onClose} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--tx-64748b)', padding: 4 }}>
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div style={{ flex: 1, minWidth: 0 }}>
          <p className="truncate" style={{ fontSize: 14, fontWeight: 700, color: 'var(--tx-0f172a)', margin: 0 }}>{fileName}</p>
          <p className="truncate" style={{ fontSize: 11, color: '#94a3b8', margin: 0, fontFamily: 'monospace' }}>{file.relative_path}</p>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          <button onClick={() => onNavigate(Math.max(0, currentIndex - 1))} disabled={currentIndex === 0}
            style={{ padding: '6px 12px', borderRadius: 8, border: '1px solid var(--bd-e2e8f0)', background: 'var(--bg-fff)', fontSize: 12, fontWeight: 600, color: 'var(--tx-374151)',
              cursor: currentIndex === 0 ? 'not-allowed' : 'pointer', opacity: currentIndex === 0 ? 0.4 : 1 }}>
            ← Prev
          </button>
          <span style={{ fontSize: 12, color: '#94a3b8', minWidth: 50, textAlign: 'center' }}>{currentIndex + 1} / {files.length}</span>
          <button onClick={() => onNavigate(Math.min(files.length - 1, currentIndex + 1))} disabled={currentIndex === files.length - 1}
            style={{ padding: '6px 12px', borderRadius: 8, border: '1px solid var(--bd-e2e8f0)', background: 'var(--bg-fff)', fontSize: 12, fontWeight: 600, color: 'var(--tx-374151)',
              cursor: currentIndex === files.length - 1 ? 'not-allowed' : 'pointer', opacity: currentIndex === files.length - 1 ? 0.4 : 1 }}>
            Next →
          </button>
        </div>
      </div>

      {/* Body */}
      <div style={{ flex: 1, display: 'flex', overflow: 'hidden' }}>
        {/* Content preview */}
        <div className="scrollbar-thin" style={{ flex: 1, overflow: 'auto', padding: 20, background: 'var(--bg-f8fafc)' }}>
          {loading ? (
            <div className="flex justify-center py-16"><Spinner className="w-6 h-6" /></div>
          ) : content?.kind === 'unsupported' ? (
            <div style={{ textAlign: 'center', padding: 60 }}>
              <FileIcon className="w-10 h-10 mx-auto text-gray-300 mb-3" />
              <p style={{ fontSize: 14, color: 'var(--tx-64748b)', fontWeight: 600, margin: 0 }}>Can't preview this file type</p>
              <p style={{ fontSize: 12, color: '#94a3b8', marginTop: 4 }}>Use "Download Original" from the Files tab to view it.</p>
            </div>
          ) : content?.kind === 'json' ? (
            <pre className="scrollbar-thin" style={{ background: '#0f172a', color: '#e2e8f0', borderRadius: 12, padding: 20, fontSize: 12, lineHeight: 1.6, overflow: 'auto', margin: 0 }}>
              {(() => { try { return JSON.stringify(JSON.parse(content.content), null, 2) } catch { return content.content } })()}
            </pre>
          ) : content?.kind === 'csv' ? (
            <CsvPreviewTable text={content.content} />
          ) : (
            <pre className="scrollbar-thin" style={{ background: 'var(--bg-fff)', border: '1px solid var(--bd-e2e8f0)', borderRadius: 12, padding: 20, fontSize: 13, lineHeight: 1.7, whiteSpace: 'pre-wrap', color: 'var(--tx-1e293b)', margin: 0, overflow: 'auto' }}>
              {content?.content}
            </pre>
          )}
        </div>

        {/* Review panel */}
        <div className="scrollbar-thin" style={{ width: 320, borderLeft: '1px solid var(--bd-e2e8f0)', padding: 20, overflowY: 'auto', flexShrink: 0 }}>
          <p style={{ fontSize: 11, fontWeight: 700, color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '.05em', marginBottom: 10 }}>Review</p>

          <div style={{ marginBottom: 16 }}>
            <FileReviewBadge status={file.review_status} />
          </div>

          {file.reviewed_at && (
            <div style={{ background: 'var(--bg-f8fafc)', border: '1px solid var(--bd-e2e8f0)', borderRadius: 10, padding: 12, marginBottom: 16 }}>
              <p style={{ fontSize: 11, color: '#94a3b8', margin: '0 0 4px' }}>
                {file.review_status === 'approved' ? 'Approved' : 'Rejected'} {safeFromNow(file.reviewed_at)}
              </p>
              {file.review_note && <p style={{ fontSize: 13, color: 'var(--tx-1e293b)', margin: 0 }}>"{file.review_note}"</p>}
            </div>
          )}

          {isReviewer ? (
            <>
              <label style={{ fontSize: 12, fontWeight: 600, color: 'var(--tx-374151)', display: 'block', marginBottom: 6 }}>Note (optional)</label>
              <textarea value={reviewNote} onChange={e => setReviewNote(e.target.value)} rows={4}
                placeholder="Any notes about this file…"
                style={{ width: '100%', fontSize: 13, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--bd-e2e8f0)', outline: 'none', resize: 'vertical', marginBottom: 12, boxSizing: 'border-box' }} />
              <div style={{ display: 'flex', gap: 8 }}>
                <button onClick={() => handleReview('approve')} disabled={reviewing}
                  style={{ flex: 1, padding: '9px 14px', background: '#059669', color: '#fff', border: 'none', borderRadius: 8, fontSize: 13, fontWeight: 700,
                    cursor: reviewing ? 'not-allowed' : 'pointer', opacity: reviewing ? .6 : 1 }}>
                  ✓ Approve
                </button>
                <button onClick={() => handleReview('reject')} disabled={reviewing}
                  style={{ flex: 1, padding: '9px 14px', background: 'var(--bg-fff)', color: 'var(--tx-dc2626)', border: '1px solid var(--bd-fecaca)', borderRadius: 8, fontSize: 13, fontWeight: 700,
                    cursor: reviewing ? 'not-allowed' : 'pointer', opacity: reviewing ? .6 : 1 }}>
                  ✗ Reject
                </button>
              </div>
            </>
          ) : (
            <p style={{ fontSize: 12, color: '#94a3b8' }}>Only reviewers, QA leads, or admins can review files.</p>
          )}

          <div style={{ marginTop: 20, paddingTop: 16, borderTop: '1px solid var(--bd-f1f5f9)' }}>
            <p style={{ fontSize: 11, color: '#94a3b8', margin: 0 }}>Size: {file.size_bytes ? `${(file.size_bytes / 1024).toFixed(1)} KB` : '—'}</p>
          </div>
        </div>
      </div>
    </div>
  )
}

function ReviewBadge({ status }: { status: string }) {
  const map: Record<string, { variant: 'green'|'red'|'gray'|'amber'; label: string }> = {
    pending: { variant: 'gray', label: 'Pending' },
    approved: { variant: 'green', label: 'Approved' },
    rejected: { variant: 'red', label: 'Sent back' },
    pending_admin_review: { variant: 'amber', label: 'Awaiting Admin' },
  }
  const m = map[status] ?? map.pending
  return <Badge variant={m.variant}>{m.label}</Badge>
}

function NotesEditor({ source, canEdit, onSave }: { source: Source; canEdit: boolean; onSave: () => void }) {
  const [notes, setNotes] = useState(source.notes ?? '')
  const [saving, setSaving] = useState(false)

  const save = async () => {
    setSaving(true)
    try {
      await sourcesApi.update(source.id, { notes })
      toast.success('Notes saved')
      onSave()
    } catch {
      toast.error('Failed to save notes')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-3">
      <Textarea rows={6} value={notes} onChange={e => setNotes(e.target.value)} disabled={!canEdit}
        placeholder="Any assumptions made during extraction, known data gaps, or context the next person should know…" />
      {canEdit && (
        <Button size="sm" onClick={save} loading={saving} disabled={notes === (source.notes ?? '')}>
          <Save className="w-3.5 h-3.5" /> Save Notes
        </Button>
      )}
    </div>
  )
}


/** Replace the data with the chosen file as a new version. The reason is kept with the old version and sent to the reviewers. */
function ReplaceBox({ reason, setReason, disabled, busy, onGo }: { reason: string; setReason: (v: string) => void; disabled: boolean; busy: boolean; onGo: (e: React.FormEvent) => void }) {
  const ok = reason.trim().length >= 10
  return (
    <div className="space-y-2 text-xs">
      <p className="m-0"><b>Or replace the data with this file as a new version.</b> The records now on the source are kept under Versions, with the reviewers' comments. The peer reviews start again and the reviewers are told why.</p>
      <textarea value={reason} onChange={e => setReason(e.target.value)} rows={2} placeholder="Why is the data being replaced? For example: the wrong file was uploaded. At least 10 characters." className="w-full border border-gray-200 rounded-lg px-2.5 py-1.5 text-sm bg-white text-gray-900" />
      <Button type="button" size="sm" loading={busy} disabled={disabled || !ok} onClick={onGo as any}>Replace with a new version</Button>
    </div>
  )
}
