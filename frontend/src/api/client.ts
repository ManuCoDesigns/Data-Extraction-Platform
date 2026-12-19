import axios from 'axios'
import { setServerDown } from '@/lib/net'

const BASE_URL = import.meta.env.VITE_API_URL || '/api/v1'

export const api = axios.create({ baseURL: BASE_URL })

api.interceptors.request.use((config) => {
  const token = localStorage.getItem('access_token')
  if (token) config.headers.Authorization = `Bearer ${token}`
  return config
})

// ─── Token refresh queue ─────────────────────────────────────────────────────
// When the access token expires, multiple concurrent requests all get 401.
// Without a queue, each one would try to refresh — causing race conditions and
// repeated refresh calls that invalidate each other.
// Solution: the first 401 starts the refresh, all others wait in a queue.
// When refresh succeeds, every queued request gets the new token and retries.

let isRefreshing = false
let refreshQueue: Array<(token: string) => void> = []

function processQueue(newToken: string | null, error: unknown = null) {
  refreshQueue.forEach(resolve => {
    if (newToken) resolve(newToken)
  })
  refreshQueue = []
}

function redirectToLogin() {
  localStorage.removeItem('access_token')
  localStorage.removeItem('refresh_token')
  if (!window.location.pathname.includes('/login')) {
    window.location.href = '/login'
  }
}

const RETRY_STATUS = new Set([502, 503, 504])
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

api.interceptors.response.use(
  (res) => { setServerDown(false); return res },
  async (error) => {
    const original = error.config
    if (axios.isCancel(error)) return Promise.reject(error)

    // The server is waking up or briefly unreachable: retry reads twice, then tell the person.
    const unreachable = !error.response || RETRY_STATUS.has(error.response.status)
    if (unreachable && original) {
      const isRead = (original.method || 'get').toLowerCase() === 'get'
      original._net = (original._net || 0) + 1
      if (isRead && original._net <= 2) {
        await sleep(700 * 2 ** (original._net - 1))
        return api(original)
      }
      setServerDown(true)
    } else if (error.response) {
      setServerDown(false)
    }

    // Don't retry non-401 errors or requests that already retried
    if (!error.response || error.response.status !== 401 || original._retry) {
      return Promise.reject(error)
    }

    // Don't retry the refresh endpoint itself
    if (original.url?.includes('/auth/refresh') || original.url?.includes('/auth/login')) {
      redirectToLogin()
      return Promise.reject(error)
    }

    // If already refreshing — queue this request and wait
    if (isRefreshing) {
      return new Promise((resolve, reject) => {
        refreshQueue.push((newToken: string) => {
          original.headers.Authorization = `Bearer ${newToken}`
          original._retry = true
          resolve(api(original))
        })
      })
    }

    // Start refresh
    original._retry = true
    isRefreshing = true

    const refreshToken = localStorage.getItem('refresh_token')
    if (!refreshToken) {
      redirectToLogin()
      return Promise.reject(error)
    }

    try {
      const { data } = await axios.post(`${BASE_URL}/auth/refresh`, { refresh_token: refreshToken })
      const newToken = data.access_token
      localStorage.setItem('access_token', newToken)
      localStorage.setItem('refresh_token', data.refresh_token)
      api.defaults.headers.common['Authorization'] = `Bearer ${newToken}`
      processQueue(newToken)
      original.headers.Authorization = `Bearer ${newToken}`
      return api(original)
    } catch (refreshError) {
      processQueue(null, refreshError)
      redirectToLogin()
      return Promise.reject(refreshError)
    } finally {
      isRefreshing = false
    }
  }
)

// ─── Auth ─────────────────────────────────────────────────────────────────────
export const authApi = {
  publicStats: () => api.get('/auth/public-stats').then(r => r.data as { records_processed: number | null; accuracy_percent: number | null; active_projects: number | null; sources_delivered: number | null; last_activity_at: string | null }),
  login: (email: string, password: string, code?: string) =>
    api.post('/auth/login', { email, password, code: code || undefined }).then(r => r.data),
  me: () => api.get('/auth/me').then(r => r.data),
  changePassword: (current_password: string, new_password: string) =>
    api.post('/auth/change-password', { current_password, new_password }).then(r => r.data),
}

// ─── Projects ─────────────────────────────────────────────────────────────────
export const projectsApi = {
  list: (page = 1, page_size = 20) => api.get('/projects', { params: { page, page_size } }).then(r => r.data),
  get: (id: string) => api.get(`/projects/${id}`).then(r => r.data),
  create: (data: { name: string; description?: string }) =>
    api.post('/projects', data).then(r => r.data),
  update: (id: string, data: object) => api.patch(`/projects/${id}`, data).then(r => r.data),
  delete: (id: string) => api.delete(`/projects/${id}`).then(r => r.data),
  listMembers: (id: string) => api.get(`/projects/${id}/members`).then(r => r.data),
  addMember: (projectId: string, userId: string, role: string) =>
    api.post(`/projects/${projectId}/members`, { user_id: userId, role }).then(r => r.data),
  removeMember: (projectId: string, userId: string) =>
    api.delete(`/projects/${projectId}/members/${userId}`).then(r => r.data),
  exportProject: async (projectId: string, status = 'all', filename?: string) => {
    const r = await api.get(`/projects/${projectId}/export`, {
      params: { status },
      responseType: 'blob',
    })
    const url = URL.createObjectURL(new Blob([r.data], { type: 'application/zip' }))
    const a = document.createElement('a')
    a.href = url
    a.download = filename || `project_export_${new Date().toISOString().slice(0,10)}.zip`
    a.click()
    URL.revokeObjectURL(url)
  },
  exportPreview: (projectId: string) =>
    api.get(`/projects/${projectId}/export-preview`).then(r => r.data),
  exportPackage: async (projectId: string, projectName = 'project') => {
    const r = await api.get(`/projects/${projectId}/export-package`, { responseType: 'blob' })
    const url = URL.createObjectURL(new Blob([r.data], { type: 'application/zip' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `${projectName.replace(/[^a-z0-9]/gi, '_')}_package_${new Date().toISOString().slice(0, 10)}.zip`
    a.click()
    URL.revokeObjectURL(url)
  },
}

// ─── Jobs ─────────────────────────────────────────────────────────────────────
export const jobsApi = {
  list: (params?: object) => api.get('/jobs', { params }).then(r => r.data),
  get: (id: string) => api.get(`/jobs/${id}`).then(r => r.data),
  history: (id: string) => api.get(`/jobs/${id}/history`).then(r => r.data),
  retry: (id: string) => api.post(`/jobs/${id}/retry`).then(r => r.data),
  skipLlm: (id: string) => api.post(`/jobs/${id}/skip-llm`).then(r => r.data),
  delete: (id: string) => api.delete(`/jobs/${id}`).then(r => r.data),
  upload: (projectId: string, formData: FormData) =>
    api.post(`/jobs/${projectId}/upload`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    }).then(r => r.data),
}

// ─── Records ──────────────────────────────────────────────────────────────────
export const recordsApi = {
  list: (jobId: string, params?: object) =>
    api.get('/records', { params: { job_id: jobId, ...params } }).then(r => r.data),
  get: (id: string) => api.get(`/records/${id}`).then(r => r.data),
  review: (id: string, action: string, note?: string, overrides?: Record<string, unknown>) =>
    api.post(`/records/${id}/review`, { action, note, field_overrides: overrides }).then(r => r.data),
  bulkReview: (recordIds: string[], action: string, note?: string) =>
    api.post('/records/bulk-review', { record_ids: recordIds, action, note }).then(r => r.data),
}

// ─── Schemas ──────────────────────────────────────────────────────────────────
export const schemasApi = {
  list: (projectId?: string) =>
    api.get('/schemas', { params: { project_id: projectId } }).then(r => r.data),
  create: (projectId: string, data: { name: string; definition: object }) =>
    api.post(`/schemas/${projectId}`, data).then(r => r.data),
  update: (id: string, data: { name?: string; description?: string }) =>
    api.patch(`/schemas/${id}`, data).then(r => r.data),
  delete: (id: string) => api.delete(`/schemas/${id}`).then(r => r.data),
  versions: (id: string) => api.get(`/schemas/${id}/versions`).then(r => r.data),
  addVersion: (id: string, data: { name: string; definition: object }) =>
    api.post(`/schemas/${id}/versions`, data).then(r => r.data),
  archive: (id: string) => api.post(`/schemas/${id}/archive`).then(r => r.data),
}

// ─── Submission ───────────────────────────────────────────────────────────────
export const submissionApi = {
  submit: (jobId: string, recordIds?: string[]) =>
    api.post(
      `/jobs/${jobId}/submit`,
      { destination: 'json_download', record_ids: recordIds ?? null },
      { responseType: 'blob' }
    ).then(r => r),
  list: (jobId: string) => api.get(`/jobs/${jobId}/submissions`).then(r => r.data),
}

// ─── Stats ────────────────────────────────────────────────────────────────────
export const statsApi = {
  dashboard: () => api.get('/stats/dashboard').then(r => r.data),
  sourcesSummary: () => api.get('/stats/sources-summary').then(r => r.data),
  productivity: (projectId?: string) =>
    api.get('/stats/productivity', { params: projectId ? { project_id: projectId } : {} }).then(r => r.data),
}

// ─── Notifications ────────────────────────────────────────────────────────────
export const notificationsApi = {
  // Called with no args, behaves exactly like the old "recent 50" list did
  // (the sidebar dropdown uses it this way) — now returns
  // {items, total, page, page_size, has_more} instead of a bare array.
  list: (params?: { page?: number; page_size?: number; unread_only?: boolean; action_only?: boolean }) =>
    api.get('/notifications', { params }).then(r => r.data),
  unreadCount: () => api.get('/notifications/unread-count').then(r => r.data),
  markRead: (id: string) => api.post(`/notifications/${id}/read`).then(r => r.data),
  markAllRead: () => api.post('/notifications/read-all').then(r => r.data),
  delete: (id: string) => api.delete(`/notifications/${id}`).then(r => r.data),
}

// ─── Users ────────────────────────────────────────────────────────────────────
export const usersApi = {
  list: () => api.get('/users').then(r => r.data),
  get: (id: string) => api.get(`/users/${id}`).then(r => r.data),
  create: (data: object) => api.post('/users', data).then(r => r.data),
  update: (id: string, data: object) => api.patch(`/users/${id}`, data).then(r => r.data),
  delete: (id: string) => api.delete(`/users/${id}`).then(r => r.data),
}

// ─── Project Resources ────────────────────────────────────────────────────────
export const resourcesApi = {
  list: (projectId: string) => api.get(`/projects/${projectId}/resources`).then(r => r.data),
  createFile: (projectId: string, formData: FormData) =>
    api.post(`/projects/${projectId}/resources`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    }).then(r => r.data),
  createLink: (projectId: string, title: string, url: string, description?: string) => {
    const fd = new FormData()
    fd.append('type', 'link')
    fd.append('title', title)
    fd.append('url', url)
    if (description) fd.append('description', description)
    return api.post(`/projects/${projectId}/resources`, fd, {
      headers: { 'Content-Type': 'multipart/form-data' },
    }).then(r => r.data)
  },
  createInstruction: (projectId: string, type: 'instruction' | 'sop' | 'escalation_reason', title: string, body: string, description?: string) => {
    const fd = new FormData()
    fd.append('type', type)
    fd.append('title', title)
    fd.append('body', body)
    if (description) fd.append('description', description)
    return api.post(`/projects/${projectId}/resources`, fd, {
      headers: { 'Content-Type': 'multipart/form-data' },
    }).then(r => r.data)
  },
  delete: (projectId: string, resourceId: string) =>
    api.delete(`/projects/${projectId}/resources/${resourceId}`).then(r => r.data),
  download: async (projectId: string, resourceId: string, filename: string) => {
    const res = await api.get(`/projects/${projectId}/resources/${resourceId}/download`, { responseType: 'blob' })
    triggerBrowserDownload(res.data, filename)
  },
}

// ─── Work Submissions ─────────────────────────────────────────────────────────
export const workSubmissionsApi = {
  list: (projectId: string, status?: string) =>
    api.get(`/projects/${projectId}/submissions`, { params: { status } }).then(r => r.data),
  listMine: () => api.get('/submissions/me').then(r => r.data),
  create: (projectId: string, formData: FormData) =>
    api.post(`/projects/${projectId}/submissions`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    }).then(r => r.data),
  review: (submissionId: string, action: string, notes?: string) =>
    api.post(`/submissions/${submissionId}/review`, { action, notes }).then(r => r.data),
  download: async (submissionId: string, filename: string) => {
    const res = await api.get(`/submissions/${submissionId}/download`, { responseType: 'blob' })
    triggerBrowserDownload(res.data, filename)
  },
}

// ─── Sources ──────────────────────────────────────────────────────────────────
export const sourcesApi = {
  getPeerReviews: (id: string) => api.get(`/sources/${id}/peer-reviews`).then(r => r.data),
  setPeerReviewers: (id: string, userIds: string[]) => api.put(`/sources/${id}/peer-reviewers`, { user_ids: userIds }).then(r => r.data),
  submitPeerReview: (id: string, comment: string) => api.post(`/sources/${id}/peer-review/submit`, { comment }).then(r => r.data),
  list: (projectId?: string, status?: string, assignedToMe?: boolean) =>
    api.get('/sources', { params: { project_id: projectId, status, assigned_to_me: assignedToMe || undefined } }).then(r => r.data),
  create: (projectId: string, data: object) =>
    api.post('/sources', data, { params: { project_id: projectId } }).then(r => r.data),
  get: (id: string) => api.get(`/sources/${id}`).then(r => r.data),
  update: (id: string, data: object) => api.patch(`/sources/${id}`, data).then(r => r.data),
  delete: (id: string) => api.delete(`/sources/${id}`).then(r => r.data),
  upload: (id: string, formData: FormData, onProgress?: (pct: number) => void) =>
    api.post(`/sources/${id}/upload`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      onUploadProgress: onProgress
        ? (e) => onProgress(e.total ? Math.round((e.loaded / e.total) * 100) : 0)
        : undefined,
    }).then(r => r.data),
  uploadCorrections: (id: string, formData: FormData) =>
    api.post(`/sources/${id}/upload-corrections`, formData, { headers: { 'Content-Type': 'multipart/form-data' }, timeout: 120000 }).then(r => r.data as { updated: { record: string; changed: string[]; skipped?: string[] }[]; unchanged: string[]; locked: string[]; unmatched: string[]; rows: number }),
  uploadMulti: (id: string, files: File[], onProgress?: (pct: number) => void, replaceReason?: string, adminMode?: string) => {
    const formData = new FormData()
    if (replaceReason) formData.append('replace_reason', replaceReason)
    if (adminMode) formData.append('admin_mode', adminMode)
    files.forEach(f => formData.append('files', f, (f as any).webkitRelativePath || f.name))
    return api.post(`/sources/${id}/upload-multi`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      onUploadProgress: onProgress
        ? (e) => onProgress(e.total ? Math.round((e.loaded / e.total) * 100) : 0)
        : undefined,
    }).then(r => r.data)
  },
  workload: (projectId?: string) =>
    api.get('/sources/workload', { params: projectId ? { project_id: projectId } : {} }).then(r => r.data),
  escalations: (mineOnly = true, projectId?: string) =>
    api.get('/sources/escalations', { params: { mine_only: mineOnly, project_id: projectId } }).then(r => r.data),
  adminReview: (sourceId: string, recordId: string, payload: { action: string; note: string; field_comments?: Record<string, string> }) =>
    api.post(`/sources/${sourceId}/records/${recordId}/admin-review`, payload).then(r => r.data),
  adminApproveAll: (sourceId: string, payload: { note?: string; record_ids?: string[]; include_pending?: boolean } = {}) =>
    api.post(`/sources/${sourceId}/records/admin-approve-all`, payload).then(r => r.data),
  getTimeline: (sourceId: string, recordId: string) =>
    api.get(`/sources/${sourceId}/records/${recordId}/timeline`).then(r => r.data),
  exportTimesheet: async (projectId?: string) => {
    const res = await api.get('/sources/export/timesheet', {
      params: projectId ? { project_id: projectId } : {},
      responseType: 'blob',
    })
    const disposition = res.headers['content-disposition'] as string | undefined
    const match = disposition?.match(/filename="?([^"]+)"?/)
    const filename = match?.[1] || `delivery_timesheet_${new Date().toISOString().slice(0, 10)}.xlsx`
    const url = window.URL.createObjectURL(new Blob([res.data]))
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    a.remove()
    window.URL.revokeObjectURL(url)
  },
  records: (id: string, params?: object) =>
    api.get(`/sources/${id}/records`, { params }).then(r => r.data),
  fixRecord: (sourceId: string, recordId: string, extracted_fields: object, replace = false) =>
    api.patch(`/sources/${sourceId}/records/${recordId}`, { extracted_fields, replace }).then(r => r.data),
  deleteRecord: (sourceId: string, recordId: string) =>
    api.delete(`/sources/${sourceId}/records/${recordId}`).then(r => r.data),
  reviewRecord: (sourceId: string, recordId: string, action: 'approve' | 'reject', note?: string) =>
    api.post(`/sources/${sourceId}/records/${recordId}/review`, { action, note }).then(r => r.data),
  approve: (id: string) => api.post(`/sources/${id}/approve`).then(r => r.data),
  scrape: (id: string) => api.post(`/sources/${id}/scrape`).then(r => r.data),
  verify: (id: string) => api.post(`/sources/${id}/verify`).then(r => r.data),
  reset: (id: string, clearRecords = true, reason?: string) =>
    api.post(`/sources/${id}/reset`, null, { params: { clear_records: clearRecords, reason } }).then(r => r.data),
  clearRecords: (id: string) =>
    api.delete(`/sources/${id}/records`).then(r => r.data),
  unlockRecords: (id: string) =>
    api.post(`/sources/${id}/unlock`).then(r => r.data),
  dismissFlag: (sourceId: string, recordId: string, flagIndex: number) =>
    api.delete(`/sources/${sourceId}/records/${recordId}/flags/${flagIndex}`).then(r => r.data),
  schema: (id: string) => api.get(`/sources/${id}/schema`).then(r => r.data),
  export: async (id: string, filename: string) => {
    const res = await api.get(`/sources/${id}/export`, { responseType: 'blob' })
    triggerBrowserDownload(res.data, filename)
  },
  performanceStats: (projectId?: string) =>
    api.get('/sources/stats/performance', { params: { project_id: projectId } }).then(r => r.data),
  listFiles: (id: string) =>
    api.get(`/sources/${id}/files`).then(r => r.data),
  downloadFiles: async (id: string, filename: string) => {
    const res = await api.get(`/sources/${id}/files/download`, { responseType: 'blob' })
    triggerBrowserDownload(res.data, filename)
  },
  getFileContent: (sourceId: string, fileId: string) =>
    api.get(`/sources/${sourceId}/files/${fileId}/content`).then(r => r.data),
  reviewFile: (sourceId: string, fileId: string, action: 'approve' | 'reject', note = '') =>
    api.post(`/sources/${sourceId}/files/${fileId}/review`, { action, note }).then(r => r.data),
  sendBackToReviewers: (sourceId: string) =>
    api.post(`/sources/${sourceId}/send-back-to-reviewers`).then(r => r.data),
  allowReupload: (sourceId: string, hours = 48, note = '') =>
    api.post(`/sources/${sourceId}/allow-reupload`, { hours, note }).then(r => r.data),
  allowReuploadBulk: (ids: string[], hours = 48, note = '') =>
    api.post('/sources/allow-reupload-bulk', { source_ids: ids, hours, note }).then(r => r.data),
  closeReupload: (sourceId: string) =>
    api.delete(`/sources/${sourceId}/allow-reupload`).then(r => r.data),
  escalateNoData: (sourceId: string, reason: string, note = '') =>
    api.post(`/sources/${sourceId}/escalate-no-data`, { reason, note }).then(r => r.data),
}

// ─── Xtrium Catalog IQ integration ────────────────────────────────────────────
// Radnyi/Chetan's system — the master queue of link batches to research. We
// pull assigned work, extract through our own pipeline, then push results
// back and check for rework. See backend/app/api/v1/routes/integrations.py.
export const xtriumApi = {
  pull: (projectId: string, batchSize = 50) =>
    api.post('/integrations/xtrium/pull', { project_id: projectId, batch_size: batchSize }).then(r => r.data),
  submit: (sourceId: string, notes = '') =>
    api.post(`/integrations/xtrium/sources/${sourceId}/submit`, { notes }).then(r => r.data),
  markHandedOff: (sourceId: string, link: string, method = 'Google Drive', note = '') =>
    api.post(`/integrations/xtrium/sources/${sourceId}/mark-handed-off`, { method, link, note }).then(r => r.data),
  reportFailure: (sourceId: string, failureReason: string, notes = '') =>
    api.post(`/integrations/xtrium/sources/${sourceId}/fail`, { failure_reason: failureReason, notes }).then(r => r.data),
  checkStatus: (sourceId: string) =>
    api.get(`/integrations/xtrium/sources/${sourceId}/status`).then(r => r.data),
  stats: () => api.get('/integrations/xtrium/stats').then(r => r.data),
  dashboard: () => api.get('/integrations/xtrium/dashboard').then(r => r.data),
  missingCheck: (days = 30) => api.get('/integrations/xtrium/missing-check', { params: { days } }).then(r => r.data),
  sop: (sourceId: string) =>
    api.get(`/integrations/xtrium/sources/${sourceId}/sop`).then(r => r.data),
  clearSources: (sourceIds: string[]) =>
    api.post('/integrations/xtrium/clear', { source_ids: sourceIds }, { timeout: 60000 }).then(r => r.data),
  syncSources: (sourceIds: string[]) =>
    api.post('/integrations/xtrium/sync', { source_ids: sourceIds }, { timeout: 60000 }).then(r => r.data),
  notices: (sourceId: string) =>
    api.get(`/integrations/xtrium/sources/${sourceId}/notices`).then(r => r.data),
  exportSources: (projectId?: string) =>
    api.get('/integrations/xtrium/export', {
      params: projectId ? { project_id: projectId } : {},
      responseType: 'blob',
      timeout: 120000,
    }).then(r => r.data as Blob),
  history: (sourceId: string) =>
    api.get(`/integrations/xtrium/sources/${sourceId}/history`).then(r => r.data),
  verify: () =>
    api.post('/integrations/xtrium/verify', {}, { timeout: 120000 }).then(r => r.data),
  submitWithConfirm: (sourceId: string, confirmResubmit = false, confirmIncomplete = false) =>
    api.post(`/integrations/xtrium/sources/${sourceId}/submit`, {
      notes: '', confirm_resubmit: confirmResubmit, confirm_incomplete: confirmIncomplete,
    }).then(r => r.data),
  checkRework: (sourceIds?: string[]) =>
    api.post('/integrations/xtrium/check-rework', { source_ids: sourceIds ?? null }, { timeout: 120000 }).then(r => r.data),
  submitReady: (sourceIds: string[]) =>
    api.post('/integrations/xtrium/submit-ready', { source_ids: sourceIds }, { timeout: 120000 }).then(r => r.data),
  payloadPreview: (sourceId: string) =>
    api.get(`/integrations/xtrium/sources/${sourceId}/payload-preview`).then(r => r.data),
}

// ─── Extra tools: links, questions, digest, audit, stats, bulk, account settings ─────────────
export const enhApi = {
  links: (projectId?: string) => api.get('/enh/links', { params: { project_id: projectId || undefined } }).then(r => r.data),
  checkLinks: (body: { project_id?: string; source_ids?: string[]; only_unchecked?: boolean; force?: boolean; limit?: number }) =>
    api.post('/enh/links/check', body, { timeout: 120000 }).then(r => r.data),
  markLink: (sourceId: string, status: string, note?: string) => api.put(`/enh/links/${sourceId}`, { status, note }).then(r => r.data),
  counts: () => api.get('/enh/counts').then(r => r.data),
  duplicateSources: (projectId?: string) => api.get('/enh/duplicates/sources', { params: { project_id: projectId || undefined } }).then(r => r.data),
  duplicates: (projectId?: string) => api.get('/enh/duplicates', { params: { project_id: projectId || undefined } }).then(r => r.data),
  questions: (params: { project_id?: string; source_id?: string; status?: string } = {}) => api.get('/enh/questions', { params }).then(r => r.data),
  ask: (body: { project_id: string; source_id?: string | null; question: string }) => api.post('/enh/questions', body).then(r => r.data),
  answer: (id: string, answer: string) => api.patch(`/enh/questions/${id}`, { answer }).then(r => r.data),
  reopen: (id: string) => api.post(`/enh/questions/${id}/reopen`).then(r => r.data),
  markSent: (ids: string[]) => api.post('/enh/questions/mark-sent', { ids }).then(r => r.data),
  importQuestions: (body: { project_id: string; items: any[] }) => api.post('/enh/questions/import', body).then(r => r.data as { added: number; updated: number; total: number }),
  removeQuestion: (id: string) => api.delete(`/enh/questions/${id}`).then(r => r.data),
  digest: (projectId?: string) => api.get('/enh/digest', { params: { project_id: projectId || undefined } }).then(r => r.data),
  emailDigest: () => api.post('/enh/digest/email-me').then(r => r.data),
  runReminders: () => api.post('/enh/reminders/run').then(r => r.data),
  audit: (params: Record<string, string | number | undefined>) => api.get('/enh/audit', { params }).then(r => r.data),
  peopleStats: (days = 30, projectId?: string) => api.get('/enh/stats/people', { params: { days, project_id: projectId || undefined } }).then(r => r.data),
  messages: (sourceId: string) => api.get(`/enh/sources/${sourceId}/messages`).then(r => r.data),
  postMessage: (sourceId: string, body: string, to_user_id?: string) => api.post(`/enh/sources/${sourceId}/messages`, { body, to_user_id }).then(r => r.data),
  markMessagesRead: (sourceId: string) => api.post(`/enh/sources/${sourceId}/messages/read`).then(r => r.data),
  deleteMessage: (id: string) => api.delete(`/enh/messages/${id}`).then(r => r.data),
  inbox: () => api.get('/enh/messages/inbox').then(r => r.data),
  sourceActivity: (sourceId: string) => api.get(`/enh/sources/${sourceId}/activity`).then(r => r.data as { items: { id: string; at: string; who: string; text: string; tone: string; detail?: string | null }[]; more: boolean }),
  nudge: (source_ids: string[]) => api.post('/enh/nudge', { source_ids }).then(r => r.data as { sent: number; skipped: { source_id: string; reason: string }[] }),
  monitor: (days = 30, projectId?: string) => api.get('/enh/monitor', { params: { days, project_id: projectId || undefined } }).then(r => r.data),
  myStats: (days = 30) => api.get('/enh/stats/me', { params: { days } }).then(r => r.data),
  people: (projectId?: string) => api.get('/enh/people', { params: { project_id: projectId || undefined } }).then(r => r.data),
  redoPlan: (body: { source_ids: string[]; extractor_ids: string[]; reviewer_ids?: string[]; seed?: number }) => api.post('/enh/redo/plan', body, { timeout: 120000 }).then(r => r.data),
  redoApply: (body: { assignments: { source_id: string; extractor_id: string; reviewer_id: string | null }[]; start_over: boolean; note?: string }) => api.post('/enh/redo/apply', body, { timeout: 300000 }).then(r => r.data),
  bulkUndo: (snapshots: any[]) => api.post('/enh/sources/bulk/undo', { snapshots }).then(r => r.data),
  bulk: (body: { source_ids: string[]; action: string; user_id?: string | null; user_ids?: string[]; note?: string }) => api.post('/enh/sources/bulk', body).then(r => r.data),
  settings: () => api.get('/enh/me/settings').then(r => r.data),
  saveSettings: (body: { email_alerts?: boolean; email_digest?: boolean; prefs?: Record<string, string> }) => api.put('/enh/me/settings', body).then(r => r.data),
  totpSetup: () => api.post('/enh/2fa/setup').then(r => r.data),
  totpEnable: (code: string) => api.post('/enh/2fa/enable', { code }).then(r => r.data),
  totpDisable: (code: string, password: string) => api.post('/enh/2fa/disable', { code, password }).then(r => r.data),
  totpReset: (userId: string) => api.post(`/enh/users/${userId}/2fa/reset`).then(r => r.data),
}

function triggerBrowserDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}

// ─── Quality ──────────────────────────────────────────────────────────────────
// Downloads ask for a file (blob), so an error reply arrives as a blob too. Read its message so the page can show the real reason.
async function blobGet(url: string, params: any, timeout?: number) {
  try {
    return await api.get(url, { params, responseType: 'blob', ...(timeout ? { timeout } : {}) })
  } catch (e: any) {
    const d = e?.response?.data
    if (d instanceof Blob) {
      try {
        const t = await d.text()
        let detail = t
        try { detail = JSON.parse(t)?.detail ?? t } catch { /* plain text */ }
        e.response.data = { detail: typeof detail === 'string' ? detail : JSON.stringify(detail) }
      } catch { /* keep original */ }
    }
    throw e
  }
}

export const qualityApi = {
  recordFindings: (recordId: string) => api.get(`/quality/records/${recordId}/findings`).then(r => r.data),
  raise: (body: { record_id: string; field?: string; category: string; severity: string; note?: string }) => api.post('/quality/findings', body).then(r => r.data),
  sourceFindings: (sourceId: string, status?: string) => api.get(`/quality/sources/${sourceId}/findings`, { params: { status } }).then(r => r.data),
  resolve: (id: string, body: { status: string; truth_value?: string; note?: string }) => api.post(`/quality/findings/${id}/resolve`, body).then(r => r.data),
  scan: (sourceId: string) => api.post(`/quality/sources/${sourceId}/scan`).then(r => r.data as { created: number; withdrawn?: number; records: number; sop_checked?: boolean }),
  sample: (sourceId: string, limit = 30) => api.get(`/quality/sources/${sourceId}/sample`, { params: { limit } }).then(r => r.data),
  audit: (body: { record_id: string; field: string; verdict: string; truth_value?: string; note?: string }) => api.post('/quality/audits', body).then(r => r.data),
  submitFinal: (file: File, o: { apply: boolean; approve: boolean; projectId?: string; sourceId?: string }) => {
    const fd = new FormData()
    fd.append('file', file)
    fd.append('apply', o.apply ? 'true' : 'false')
    fd.append('approve', o.approve ? 'true' : 'false')
    if (o.projectId) fd.append('project_id', o.projectId)
    if (o.sourceId) fd.append('source_id', o.sourceId)
    return api.post('/quality/answer-key/submit', fd, { headers: { 'Content-Type': 'multipart/form-data' }, timeout: 300000 }).then(r => r.data)
  },
  rounds: (o: { projectId?: string; sourceId?: string } = {}) => api.get('/quality/rounds', { params: { project_id: o.projectId || undefined, source_id: o.sourceId || undefined }, timeout: 120000 }).then(r => r.data),
  roundsDownload: async (o: { projectId?: string; sourceId?: string } = {}) => {
    const r = await api.get('/quality/rounds', { params: { project_id: o.projectId || undefined, source_id: o.sourceId || undefined, export: 'xlsx' }, responseType: 'blob', timeout: 120000 })
    const url = URL.createObjectURL(new Blob([r.data]))
    const a = document.createElement('a')
    a.href = url
    a.download = `v1_vs_v2_${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.xlsx`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 2000)
  },
  answerKey: (file: File, o: { apply?: boolean; projectId?: string; sourceId?: string; decisions?: Record<string, string>; comments?: Record<string, string> }) => {
    const fd = new FormData()
    fd.append('file', file)
    fd.append('apply', o.apply ? 'true' : 'false')
    if (o.decisions && Object.keys(o.decisions).length) fd.append('decisions', JSON.stringify(o.decisions))
    if (o.comments && Object.keys(o.comments).length) fd.append('comments', JSON.stringify(o.comments))
    if (o.projectId) fd.append('project_id', o.projectId)
    if (o.sourceId) fd.append('source_id', o.sourceId)
    return api.post('/quality/answer-key', fd, { headers: { 'Content-Type': 'multipart/form-data' }, timeout: 300000 }).then(r => r.data)
  },
  verdictsPreview: (file: File, projectId?: string) => {
    const fd = new FormData()
    fd.append('file', file)
    if (projectId) fd.append('project_id', projectId)
    return api.post('/quality/verdicts/preview', fd, { headers: { 'Content-Type': 'multipart/form-data' }, timeout: 300000 }).then(r => r.data)
  },
  verdictsSendBack: (items: { source_id: string; record_id: string; comment: string }[]) =>
    api.post('/quality/verdicts/send-back', { items }, { timeout: 300000 }).then(r => r.data),
  answerKeyDownload: async (file: File, o: { format: 'xlsx' | 'json' | 'llm' | 'llm_zip'; apply?: boolean; projectId?: string; sourceId?: string; decisions?: Record<string, string> }) => {
    const fd = new FormData()
    fd.append('file', file)
    fd.append('apply', 'false')
    if (o.decisions && Object.keys(o.decisions).length) fd.append('decisions', JSON.stringify(o.decisions))
    fd.append('export', o.format)
    if (o.projectId) fd.append('project_id', o.projectId)
    if (o.sourceId) fd.append('source_id', o.sourceId)
    const r = await api.post('/quality/answer-key', fd, { headers: { 'Content-Type': 'multipart/form-data' }, timeout: 300000, responseType: 'blob' })
    const url = URL.createObjectURL(new Blob([r.data]))
    const a = document.createElement('a')
    a.href = url
    a.download = `final_check${o.format.startsWith('llm') ? '_for_llm' : ''}_${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.${o.format === 'llm' ? 'md' : o.format === 'llm_zip' ? 'zip' : o.format}`
    a.click()
    URL.revokeObjectURL(url)
  },
  deleteAudit: (id: string) => api.delete(`/quality/audits/${id}`).then(r => r.data),
  sources: (projectId?: string) => api.get('/quality/sources', { params: { project_id: projectId || undefined } }).then(r => r.data),
  reviewSources: (params: { project_id?: string; scope?: string }) => api.get('/quality/review/sources', { params }).then(r => r.data),
  reviewSource: (sourceId: string) => api.get(`/quality/review/sources/${sourceId}`).then(r => r.data),
  sourceAudit: (body: { source_id: string; render?: boolean }) => api.post('/quality/review/source-audit', body, { timeout: 180000 }).then(r => r.data),
  mark: (body: { record_id: string; field: string; verdict: string; truth_value?: string; note?: string; category?: string; severity?: string; credit?: string[]; same_value?: boolean; original_ok?: boolean }) => api.post('/quality/review/mark', body).then(r => r.data),
  comment: (body: { record_id: string; field?: string; comment: string; sop_rule?: string; kind?: string }) => api.post('/quality/review/comment', body).then(r => r.data),
  deleteComment: (params: { record_id: string; field: string; ts: string }) => api.delete('/quality/review/comment', { params }).then(r => r.data),
  signals: (sourceId: string) => api.get(`/quality/sources/${sourceId}/signals`).then(r => r.data),
  exportPeer: async (params: { project_id?: string; scope?: string; format: 'xlsx' | 'json' }) => {
    const r = await api.get('/quality/export', { params, responseType: 'blob' })
    const url = URL.createObjectURL(new Blob([r.data]))
    const a = document.createElement('a'); a.href = url; a.download = `peer_reviewed_sources_${new Date().toISOString().slice(0, 10)}.${params.format}`; a.click(); URL.revokeObjectURL(url)
  },
  feedback: (sourceId: string) => api.get(`/quality/sources/${sourceId}/feedback`).then(r => r.data),
  extractorReport: (params: { project_id?: string; source_id?: string; user_id?: string; days?: number; date_from?: string; date_to?: string }) => api.get('/quality/extractor-report', { params }).then(r => r.data),
  engagement: (project_id?: string) => api.get('/quality/engagement-report', { params: { project_id } }).then(r => r.data),
  batchList: (project_id?: string) => api.get('/quality/batch-report/list', { params: { project_id } }).then(r => r.data),
  batchReport: (batch: string, project_id?: string) => api.get('/quality/batch-report', { params: { batch, project_id } }).then(r => r.data),
  processReport: (params: { project_id?: string; source_id?: string; date_from?: string; date_to?: string }) => api.get('/quality/process-report', { params }).then(r => r.data),
  exportProcessReport: async (params: { project_id?: string; source_id?: string; date_from?: string; date_to?: string }) => {
    const r = await blobGet('/quality/process-report/export', params)
    const url = URL.createObjectURL(new Blob([r.data]))
    const a = document.createElement('a'); a.href = url; a.download = `process_report_${new Date().toISOString().slice(0, 10)}.xlsx`; a.click(); URL.revokeObjectURL(url)
  },
  exportExtractorReport: async (params: { project_id?: string; source_id?: string; user_id?: string; days?: number; date_from?: string; date_to?: string }) => {
    const r = await blobGet('/quality/extractor-report/export', params)
    const url = URL.createObjectURL(new Blob([r.data]))
    const a = document.createElement('a'); a.href = url; a.download = `extractor_report_${new Date().toISOString().slice(0, 10)}.xlsx`; a.click(); URL.revokeObjectURL(url)
  },
  sopRequirements: (projectId?: string, refresh?: boolean) => api.get('/quality/sop-requirements', { params: { project_id: projectId || undefined, refresh: refresh || undefined }, timeout: 180000 }).then(r => r.data),
  sopRequirementsFor: (sourceId: string, refresh?: boolean) => api.get(`/quality/sources/${sourceId}/sop-requirements`, { params: { refresh: refresh || undefined }, timeout: 120000 }).then(r => r.data),
  exportSopRequirements: async (projectId?: string) => {
    const r = await api.get('/quality/sop-requirements/export', { params: { project_id: projectId || undefined }, responseType: 'blob', timeout: 180000 })
    const url = URL.createObjectURL(new Blob([r.data]))
    const a = document.createElement('a'); a.href = url; a.download = `sop_requirements_${new Date().toISOString().slice(0, 10)}.xlsx`; a.click(); URL.revokeObjectURL(url)
  },
  nimbleStatus: () => api.get('/quality/nimble/status').then(r => r.data as { configured: boolean }),
  siteCheck: (body: { record_id: string; url?: string; render?: boolean; include_text?: boolean }) => api.post('/quality/review/site-check', body).then(r => r.data),
  sopCheck: (sourceId: string) => api.get(`/quality/sources/${sourceId}/sop-check`).then(r => r.data),
  sopOverview: (projectId?: string) => api.get('/quality/sop-overview', { params: { project_id: projectId || undefined } }).then(r => r.data),
  summary: (params: { project_id?: string; source_id?: string; days?: number; date_from?: string; date_to?: string }) => api.get('/quality/summary', { params }).then(r => r.data),
}

export const observationsApi = {
  forSource: (sourceId: string) => api.get(`/observations/sources/${sourceId}`).then(r => r.data),
  saveMine: (sourceId: string, body: { none: boolean; items: { kind: string; note?: string; record_id?: string }[] }) => api.put(`/observations/sources/${sourceId}/mine`, body).then(r => r.data),
  pending: () => api.get('/observations/pending').then(r => r.data as { count: number; items: any[] }),
  summary: (params: { project_id?: string; kind?: string; source_id?: string }) => api.get('/observations', { params }).then(r => r.data),
  download: async (params: { project_id?: string; kind?: string }) => {
    const r = await api.get('/observations', { params: { ...params, export: 'xlsx' }, responseType: 'blob', timeout: 120000 })
    const url = URL.createObjectURL(new Blob([r.data]))
    const a = document.createElement('a')
    a.href = url
    a.download = `observations_${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.xlsx`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 2000)
  },
}
