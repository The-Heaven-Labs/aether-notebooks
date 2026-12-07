import { useState, useEffect, useCallback, useRef, useMemo, lazy, Suspense } from 'react'
import { useParams, Link, useNavigate, useLocation } from 'react-router-dom'
import { ChevronsRight, ChevronLeft, Loader2, X, Check, GripVertical, Shield, Clock, Trash2, Globe, Pencil, MessageSquare } from 'lucide-react'
import { DndContext, closestCenter, PointerSensor, KeyboardSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core'
import { SortableContext, verticalListSortingStrategy, useSortable, arrayMove, sortableKeyboardCoordinates } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeRaw from 'rehype-raw'
import { AppShell } from '../components/AppShell'
import { Skeleton } from '../components/Skeleton'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '../api/client'
import type { Notebook, Cell, Output, Connector, Parameter, CellVersion, NotebookSnapshot, Dashboard, Widget, ExecuteRouting } from '../types'
import type { ChartConfig } from '../charts'
import { Cell as NotebookCell, focusCellEditorEnd, collabCache, updateCellScroll, type NotebookCollab } from '../components/Cell'
import { focusMarkdownCell } from '../utils/editorFocus'
import { createFlashQueue, isAgentOrigin, resolveAgentAwareFlash, type FlashQueue } from '../utils/agentFocus'
import { clearDirtyForSyncedCells, mergeServerCell, saveDelayFor } from '../utils/mergeCells'
import { PendingExecutions, newExecutionId } from '../utils/pendingExecutions'
import { useNotebookKeyboardShortcuts } from '../hooks/useNotebookKeyboardShortcuts'
import { ConnectorSelector } from '../components/ConnectorSelector'
import { TOUR_ANCHOR } from '../onboarding/anchors'
import { emitTourEvent } from '../onboarding/events'
import { useTourAutoStart } from '../onboarding/useTourAutoStart'
import { readTourReplay } from '../onboarding/replay'

// Panels that only appear on demand: load them when opened instead of with
// the notebook page.
const ParametersBar = lazy(() => import('../components/ParametersBar').then(m => ({ default: m.ParametersBar })))
const SchemaBrowser = lazy(() => import('../components/SchemaBrowser').then(m => ({ default: m.SchemaBrowser })))
const SchedulesPanel = lazy(() => import('../components/SchedulesPanel').then(m => ({ default: m.SchedulesPanel })))
const HistoryPanel = lazy(() => import('../components/HistoryPanel').then(m => ({ default: m.HistoryPanel })))
const NotebookHistoryPanel = lazy(() => import('../components/NotebookHistoryPanel').then(m => ({ default: m.NotebookHistoryPanel })))
const PermissionsPanel = lazy(() => import('../components/PermissionsPanel').then(m => ({ default: m.PermissionsPanel })))
const ShareModal = lazy(() => import('../components/ShareModal').then(m => ({ default: m.ShareModal })))
const SessionViewer = lazy(() => import('../components/SessionViewer').then(m => ({ default: m.SessionViewer })))
import { ErrorBanner } from '../components/ErrorBanner'
import { CollaboratorAvatars } from '../components/CollaboratorAvatars'
import { useNotebookWs, shouldFlashExecutingCell, type CellOutputMeta, type CellOutputMetrics } from '../hooks/useNotebookWs'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { NotebookChats } from '../components/NotebookChats'
import type { AgentSessionListItem } from '../types/agent'
import { exportNotebookHTML } from '../utils/notebookExport'

interface NotebookWithCells extends Notebook {
  cells: Cell[]
  can_share?: boolean
}

/**
 * The two execute outcomes the page handles: the full result (an older server
 * that ignored the async preference) and the acceptance of an asynchronous run.
 */
type ExecuteResponse =
  | { outputs: Output[]; metrics?: CellOutputMetrics; routing?: ExecuteRouting }
  | { status: 'running'; execution_id: string }

/** Scrolls to an element, honoring the user's reduced-motion preference. */
function scrollToCellElement(el: HTMLElement, block: ScrollLogicalPosition = 'center') {
  const reduceMotion = typeof window !== 'undefined'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  el.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block })
}

function fmtTime(date: Date): string {
  const now = Date.now()
  const diffMs = now - date.getTime()
  const diffSec = Math.floor(diffMs / 1000)
  const diffMin = Math.floor(diffSec / 60)
  const diffHour = Math.floor(diffMin / 60)
  const diffDay = Math.floor(diffHour / 24)

  if (diffSec < 60) return 'Just now'
  if (diffMin < 60) return `${diffMin} minute${diffMin !== 1 ? 's' : ''} ago`
  if (diffHour < 24) return `${diffHour} hour${diffHour !== 1 ? 's' : ''} ago`
  if (diffDay < 7) return `${diffDay} day${diffDay !== 1 ? 's' : ''} ago`
  return date.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })
}

function AddCellBar({ onAddCode, onAddText, tourAnchor }: {
  onAddCode: () => void
  onAddText: () => void
  /** Marks the + Code button as the notebook tour's add-cell anchor. */
  tourAnchor?: boolean
}) {
  return (
    <div className="aether-add-cell-bar" style={addBarStyles.bar}>
      <div style={addBarStyles.line} />
      <div className="aether-add-cell-actions" style={addBarStyles.buttons}>
        <button
          style={addBarStyles.btn}
          data-tour={tourAnchor ? TOUR_ANCHOR.notebook.addCell : undefined}
          onClick={onAddCode}
        >
          + Code
        </button>
        <button style={addBarStyles.btn} onClick={onAddText}>+ Text</button>
      </div>
      <div style={addBarStyles.line} />
    </div>
  )
}

const addBarStyles: Record<string, React.CSSProperties> = {
  bar: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    cursor: 'pointer',
  },
  line: {
    flex: 1,
    height: 1,
    background: 'var(--border-light)',
    transition: 'background 0.15s',
  },
  buttons: {
    display: 'flex',
    gap: 6,
    transition: 'opacity 0.12s',
    flexShrink: 0,
  },
  btn: {
    padding: '2px 10px',
    border: '1px dashed var(--border)',
    borderRadius: 4,
    background: 'var(--bg-card)',
    color: 'var(--text-muted)',
    fontSize: 11,
    fontFamily: 'var(--font-mono)',
    cursor: 'pointer',
    lineHeight: 1.4,
  },
}

// Stable noop function to avoid creating new references each render
const noop = () => {}

function SortableCellWrapper({ children, id }: { children: React.ReactNode; id: string }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id })
  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : 1,
    position: 'relative',
  }
  return (
    <div ref={setNodeRef} style={style}>
      <button
        type="button"
        {...attributes}
        {...listeners}
        style={{
          position: 'absolute',
          left: -28,
          top: 12,
          cursor: 'grab',
          color: 'var(--text-muted)',
          opacity: 0.4,
          display: 'flex',
          zIndex: 5,
          background: 'none',
          border: 'none',
          padding: 0,
        }}
        title="Drag to reorder"
      >
        <GripVertical size={16} />
      </button>
      {children}
    </div>
  )
}

export function NotebookPage() {
  const { id } = useParams<{ id: string }>()
  const location = useLocation()
  const qc = useQueryClient()
  const [collabVersion, setCollabVersion] = useState(0)
  const [runningCells, setRunningCells] = useState<Record<string, number>>({})
  const [localCells, setLocalCells] = useState<Cell[]>([])
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [descDraft, setDescDraft] = useState('')
  const [editingDesc, setEditingDesc] = useState(false)
  const paramStorageKey = `aether_params_${id}`
  const [paramValues, setParamValues] = useState<Record<string, string>>(() => {
    try { return JSON.parse(localStorage.getItem(paramStorageKey) ?? '{}') } catch { return {} }
  })
  const [showSchema, setShowSchema] = useState(false)
  const [showSchedules, setShowSchedules] = useState(false)
  const [showParameters, setShowParameters] = useState(false)
  const [notebookConnectorId, setNotebookConnectorId] = useState<string>('')
  const [mutationError, setMutationError] = useState<string | null>(null)
  const [showPermissions, setShowPermissions] = useState(false)
  const [showShare, setShowShare] = useState(false)
  const [embedCellId, setEmbedCellId] = useState<string | undefined>(undefined)
  const [showHistory, setShowHistory] = useState(false)
  const [historySnapshots, setHistorySnapshots] = useState<NotebookSnapshot[]>([])
  const [cellSaveState, setCellSaveState] = useState<Record<string, { saving: boolean; savedAt: Date | null; error: string | null }>>({})

  // Derive global save status from per-cell save states
  const latestCellSave = useMemo(() => {
    let latest: Date | null = null
    for (const state of Object.values(cellSaveState)) {
      if (state.savedAt && (!latest || state.savedAt > latest)) {
        latest = state.savedAt
      }
    }
    return latest
  }, [cellSaveState])

  const anyCellSaving = useMemo(() =>
    Object.values(cellSaveState).some(s => s.saving),
    [cellSaveState]
  )

  const backUrl = (() => { try { const f = sessionStorage.getItem('aether_last_folder'); return f ? `/?folder=${f}` : '/' } catch { return '/' } })()

  const anyCellError = useMemo(() =>
    Object.values(cellSaveState).some(s => s.error),
    [cellSaveState]
  )

  const localCellsRef = useRef(localCells)
  localCellsRef.current = localCells
  const paramValuesRef = useRef(paramValues)
  paramValuesRef.current = paramValues
  const notebookConnectorIdRef = useRef(notebookConnectorId)
  notebookConnectorIdRef.current = notebookConnectorId

  const [following, setFollowing] = useState<{ email: string; name: string } | null>(null)
  // Presence for the AI agent: show it only while it is actually working in
  // this notebook, and drop it after a minute of quiet (#318).
  const [agentActive, setAgentActive] = useState(false)
  const agentActiveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const noteAgentActivity = useCallback((userEmail?: string) => {
    if (!isAgentOrigin(userEmail)) return
    setAgentActive(true)
    if (agentActiveTimer.current) clearTimeout(agentActiveTimer.current)
    agentActiveTimer.current = setTimeout(() => setAgentActive(false), 60_000)
  }, [])
  useEffect(() => () => {
    if (agentActiveTimer.current) clearTimeout(agentActiveTimer.current)
  }, [])
  const [viewOpen, setViewOpen] = useState(false)
  const [shareOpen, setShareOpen] = useState(false)
  const viewBtnRef = useRef<HTMLButtonElement>(null)
  const shareBtnRef = useRef<HTMLButtonElement>(null)
  const cancelCell = useCallback(async (cellId: string) => {
    try {
      await api.post(`/api/v1/notebooks/${id}/cells/${cellId}/cancel`, {})
    } catch {
      // Ignore — the query may have already finished
    }
    setRunningCells((prev) => {
      const next = { ...prev }
      delete next[cellId]
      return next
    })
  }, [id])

  const [cellRunAt, setCellRunAt] = useState<Record<string, Date>>({})
  const [cellRouting, setCellRouting] = useState<Record<string, ExecuteRouting>>({})
  const [focusedCellId, setFocusedCellId] = useState<string | null>(null)
  const [allCollapsed, setAllCollapsed] = useState(false)
  const [allCodeHidden, setAllCodeHidden] = useState(false)
  const [allOutputsHidden, setAllOutputsHidden] = useState(false)
  const [, setTick] = useState(0) // forces re-render to update "X minutes ago" text

  // Refresh the "Last updated" relative time every 30 seconds
  useEffect(() => {
    const id = setInterval(() => setTick(t => t + 1), 30_000)
    return () => clearInterval(id)
  }, [])
  const [isEditingCell, setIsEditingCell] = useState(false)
  const autoFocusCellRef = useRef(false)
  // The runs this client is waiting on, keyed by execution id: a broadcast that
  // arrives before — or instead of — the execute response is still recognised
  // as ours, and a collaborator's result is not.
  const pendingExecRef = useRef(new PendingExecutions())
  // The page does not remount on a route change, so switching notebooks (or
  // leaving the page) must release every pending run: a waiter nobody will ever
  // wake would otherwise keep "run all" blocked forever.
  useEffect(() => () => pendingExecRef.current.clear(), [id])
  const dirtyCellsRef = useRef(new Set<string>())
  // Newest server state accepted per cell, as a DB `updated_at` (epoch ms).
  // Merges reject server copies older than it (a GET already in flight when a
  // save landed, or a stale cached payload) so they cannot resurrect old text.
  const savedCellUpdatedAtRef = useRef(new Map<string, number>())
  const saveTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({})
  const [historyCell, setHistoryCell] = useState<string | null>(null)
  const [historyVersions, setHistoryVersions] = useState<CellVersion[]>([])
  // Read-only shared-session viewer (opened from the Chats drawer / history).
  const [viewerSessionId, setViewerSessionId] = useState<string | null>(null)
  const [viewerSession, setViewerSession] = useState<AgentSessionListItem | null>(null)
  const [showChats, setShowChats] = useState(false)
  const openSessionViewer = useCallback((session: AgentSessionListItem) => {
    setViewerSession(session)
    setViewerSessionId(session.id)
  }, [])
  const closeSessionViewer = useCallback(() => {
    setViewerSession(null)
    setViewerSessionId(null)
  }, [])
  // Drag-and-drop sensors
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )

  const handleDragEnd = useCallback((event: DragEndEvent) => {
    const { active, over } = event
    if (!over || active.id === over.id) return
    setLocalCells((prev) => {
      const oldIndex = prev.findIndex(c => c.id === active.id)
      const newIndex = prev.findIndex(c => c.id === over.id)
      if (oldIndex < 0 || newIndex < 0) return prev
      return arrayMove(prev, oldIndex, newIndex)
    })
  }, [])

  // Real-time cell output + metadata updates via WebSocket
  const flashCell = (cellId: string) => {
    let attempts = 0
    const maxAttempts = 20
    const interval = setInterval(() => {
      const el = document.getElementById('cell-' + cellId)
      if (el) {
        clearInterval(interval)
        scrollToCellElement(el)
        el.classList.add('cell-flash')
        setTimeout(() => el.classList.remove('cell-flash'), 1500)
      } else if (++attempts >= maxAttempts) {
        clearInterval(interval)
      }
    }, 50)
  }
  const flashCellRef = useRef<(cellId: string) => void>(noop)
  useEffect(() => {
    flashCellRef.current = flashCell
  })
  const agentFlashRef = useRef<FlashQueue | null>(null)
  useEffect(() => {
    const queue = createFlashQueue((cellId) => flashCellRef.current(cellId))
    agentFlashRef.current = queue
    return () => queue.cancel()
  }, [])
  const shouldScroll = useCallback((userEmail?: string) => {
    return following && userEmail === following.email
  }, [following])

  useNotebookWs(id, useCallback((cellId: string, outputs: Array<{ type: string; data: unknown }>, meta: CellOutputMeta) => {
    const ownRun = pendingExecRef.current.isOwn(meta.executionId, cellId)
    noteAgentActivity(meta.userEmail)
    const metrics = meta.metrics ?? (meta.totalTimeMs
      ? { connect_time_ms: 0, query_time_ms: 0, render_time_ms: 0, total_time_ms: meta.totalTimeMs }
      : undefined)
    setLocalCells((prev) =>
      prev.map((c) => (c.id === cellId ? { ...c, outputs: outputs as Output[], metrics: metrics || c.metrics } : c)),
    )
    // A WS output is a newer run (possibly from another user): the HTTP
    // routing metadata we hold for this cell is stale and must not keep
    // attributing the new outputs to an older endpoint. The runner's own
    // broadcast is exempt: it is a second transport for the same result and
    // must not erase the routing the response (or this message) supplied.
    if (!ownRun) {
      setCellRouting((prev) => {
        if (!(cellId in prev)) return prev
        const next = { ...prev }
        delete next[cellId]
        return next
      })
    }
    setRunningCells((prev) => {
      const next = { ...prev }
      delete next[cellId]
      return next
    })
    setCellRunAt((prev) => ({ ...prev, [cellId]: new Date() }))
    if (ownRun) {
      // The runner's own result: apply the routing it carries, or drop a chip
      // left by an earlier run when this one failed — an error completion
      // reports no routing, and the synchronous and transport-error paths both
      // clear it for the same reason.
      setCellRouting((prev) => {
        const next = { ...prev }
        if (meta.routing) next[cellId] = meta.routing as ExecuteRouting
        else delete next[cellId]
        return next
      })
    } else {
      const action = resolveAgentAwareFlash({ userEmail: meta.userEmail, followsUser: !!shouldScroll(meta.userEmail) })
      if (action === 'queue') {
        agentFlashRef.current?.push(cellId)
      } else if (action === 'flash') {
        flashCell(cellId)
      }
    }
    pendingExecRef.current.finish(meta.executionId, cellId)
  }, [shouldScroll, noteAgentActivity]), useCallback((cellId: string, metadata: Record<string, unknown>, userEmail?: string) => {
    noteAgentActivity(userEmail)
    setLocalCells((prev) =>
      prev.map((c) => (c.id === cellId ? { ...c, metadata } : c)),
    )
    if (!pendingExecRef.current.has(cellId) && shouldScroll(userEmail)) {
      flashCell(cellId)
    }
  }, [shouldScroll, noteAgentActivity]), useCallback((cellId: string, updates: Record<string, unknown>, userEmail?: string) => {
    // cell_updated event received — apply broadcast fields to local cache
    // Skip source for regular users (Yjs is source of truth), but apply
    // it for agent updates since Yjs may not be synced in real-time.
    const isAgent = isAgentOrigin(userEmail)
    const { source: _source, ...rest } = updates as Record<string, unknown> & { source?: unknown }
    const payload = isAgent ? (updates as Record<string, unknown>) : rest
    // An agent write of the source supersedes any pending human autosave:
    // clear the dirty flag and its debounce timer so neither can resurrect
    // the stale local text in a later merge.
    if (isAgent && typeof updates.source === 'string') {
      dirtyCellsRef.current.delete(cellId)
      clearTimeout(saveTimers.current[cellId])
      delete saveTimers.current[cellId]
    }
    if (Object.keys(payload).length > 0) {
      setLocalCells((prev) =>
        prev.map((c) => c.id === cellId ? { ...c, ...payload } as Cell : c),
      )
      qc.setQueryData<NotebookWithCells>(['notebook', id], (old) =>
        old ? { ...old, cells: old.cells.map((c) => c.id === cellId ? { ...c, ...payload } as Cell : c) } : old,
      )
    }
    if (!pendingExecRef.current.has(cellId) && shouldScroll(userEmail)) {
      flashCell(cellId)
    }
  }, [id, qc, shouldScroll, noteAgentActivity]), useCallback((cell: Cell, userEmail?: string) => {
    noteAgentActivity(userEmail)
    setLocalCells((prev) => {
      if (prev.some((c) => c.id === cell.id)) return prev
      const shifted = prev.map((c) =>
        c.position >= cell.position ? { ...c, position: c.position + 1 } : c
      )
      return [...shifted, cell].sort((a, b) => a.position - b.position)
    })
    qc.setQueryData<NotebookWithCells>(['notebook', id], (old) => {
      if (!old || old.cells.some((c) => c.id === cell.id)) return old
      const shifted = old.cells.map((c) =>
        c.position >= cell.position ? { ...c, position: c.position + 1 } : c
      )
      return { ...old, cells: [...shifted, cell].sort((a, b) => a.position - b.position) }
    })
    const action = resolveAgentAwareFlash({ userEmail, followsUser: !!shouldScroll(userEmail) })
    if (action === 'queue') {
      agentFlashRef.current?.push(cell.id)
      setFocusedCellId(cell.id)
    } else if (action === 'flash' && !pendingExecRef.current.has(cell.id)) {
      flashCell(cell.id)
    }
  }, [id, qc, shouldScroll, noteAgentActivity]), useCallback((cellId: string, userEmail?: string) => {
    noteAgentActivity(userEmail)
    setLocalCells((prev) => prev.filter((c) => c.id !== cellId))
    qc.setQueryData<NotebookWithCells>(['notebook', id], (old) =>
      old ? { ...old, cells: old.cells.filter((c) => c.id !== cellId) } : old,
    )
  }, [id, qc, noteAgentActivity]), useCallback(() => {
    qc.invalidateQueries({ queryKey: ['notebook', id] })
  }, [id, qc]), useCallback((cellId: string, startedAt?: string, userEmail?: string) => {
    noteAgentActivity(userEmail)
    setRunningCells((prev) => ({ ...prev, [cellId]: startedAt ? new Date(startedAt).getTime() : Date.now() }))
    // Only scroll to an agent-initiated run when the user follows the agent.
    if (shouldFlashExecutingCell(userEmail, pendingExecRef.current, cellId) && shouldScroll(userEmail)) {
      flashCell(cellId)
    }
  }, [noteAgentActivity, shouldScroll]), useCallback((data: { running_cells?: Array<{ cell_id: string; started_at: string }> }) => {
    const cells = data.running_cells
    if (cells?.length) {
      setRunningCells((prev) => {
        const next = { ...prev }
        for (const c of cells) next[c.cell_id] = new Date(c.started_at).getTime()
        return next
      })
    }
  }, []), useCallback(() => {
    // A dropped notebook socket may have missed cell updates while offline —
    // including the result of a run still in flight. Release every pending run
    // (a waiter nobody will wake would block "run all" forever) and refetch to
    // resync what the broadcast could no longer deliver.
    pendingExecRef.current.clear()
    qc.invalidateQueries({ queryKey: ['notebook', id] })
  }, [id, qc]))

  // Scroll to cell from URL hash (#cell-{id})
  useEffect(() => {
    if (!id) return
    // Read from the router location, with a window fallback: a same-notebook
    // palette hit pushes via react-router (no `hashchange` fires), so depending
    // on `location.hash` re-triggers this effect. See SearchPalette.
    const hash = location.hash || window.location.hash
    if (hash.startsWith('#cell-')) {
      const cellId = hash.slice(6)
      const timer = setInterval(() => {
        const el = document.getElementById('cell-' + cellId)
        if (el) {
          clearInterval(timer)
          scrollToCellElement(el)
          el.classList.add('cell-flash')
          setTimeout(() => el.classList.remove('cell-flash'), 1500)
        }
      }, 100)
      return () => clearInterval(timer)
    }
  }, [id, location.hash])

  // Awareness: follow the followed user's focus
  useEffect(() => {
    const c = id ? collabCache.get(id) : undefined
    const awareness = c?.provider?.awareness
    if (!awareness) return

    const handler = () => {
      if (!following) return
      const states = awareness.getStates()
      for (const [, state] of states) {
        if (state.user?.email === following.email && state.focus) {
          if (state.focus.scrollTop != null && cellsContainerRef.current) {
            cellsContainerRef.current.scrollTop = state.focus.scrollTop
          } else if (state.focus.cellId) {
            const el = document.getElementById('cell-' + state.focus.cellId)
            if (el) {
              scrollToCellElement(el)
            }
          }
          break
        }
      }
    }

    handler()
    awareness.on('change', handler)
    return () => awareness.off('change', handler)
  }, [id, following, collabVersion])

  // Poll awareness states when following (belt-and-suspenders for change events)
  useEffect(() => {
    if (!following || !id) return
    const c = collabCache.get(id)
    const awareness = c?.provider?.awareness
    if (!awareness) return

    const check = () => {
      if (!following) return
      const states = awareness.getStates()
      for (const [, state] of states) {
        if (state.user?.email === following.email && state.focus) {
          if (state.focus.scrollTop != null && cellsContainerRef.current) {
            cellsContainerRef.current.scrollTop = state.focus.scrollTop
          } else if (state.focus.cellId) {
            const el = document.getElementById('cell-' + state.focus.cellId)
            if (el) {
              scrollToCellElement(el)
            }
          }
          break
        }
      }
    }

    check()
    const timer = setInterval(check, 800)
    return () => clearInterval(timer)
  }, [id, following, collabVersion])

  // Awareness: broadcast who we're following
  useEffect(() => {
    if (!id) return
    const collab = collabCache.get(id)
    if (!collab?.provider.awareness) return
    collab.provider.awareness.setLocalStateField('following', {
      email: following?.email ?? null,
    })
  }, [id, following, collabVersion])

  // Escape key unfollow
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && following) {
        setFollowing(null)
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [following])

  // Escape closes the topmost drawer. Capture phase so overlays that stop
  // propagation (e.g. the live-mode panel) can't swallow the key first.
  useEffect(() => {
    if (!historyCell && !showHistory && !showChats && !viewerSessionId) return
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (viewerSessionId) closeSessionViewer()
      else if (showChats) setShowChats(false)
      else if (showHistory) setShowHistory(false)
      else setHistoryCell(null)
    }
    window.addEventListener('keydown', handler, true)
    return () => window.removeEventListener('keydown', handler, true)
  }, [historyCell, showHistory, showChats, viewerSessionId, closeSessionViewer])

  const cellsContainerRef = useRef<HTMLDivElement>(null)

  // Throttled scroll tracking + persist to sessionStorage
  useEffect(() => {
    const el = cellsContainerRef.current
    if (!el || !id) return
    let ticking = false
    const handler = () => {
      if (!ticking) {
        requestAnimationFrame(() => {
          updateCellScroll(id, el.scrollTop)
          try { sessionStorage.setItem(`aether_scroll_${id}`, String(el.scrollTop)) } catch {}
          ticking = false
        })
        ticking = true
      }
    }
    el.addEventListener('scroll', handler, { passive: true })
    return () => el.removeEventListener('scroll', handler)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, localCells.length])

  // Restore scroll position on mount (after cells have loaded)
  useEffect(() => {
    if (!id || localCells.length === 0) return
    const el = cellsContainerRef.current
    if (!el) return
    const saved = (() => { try { return sessionStorage.getItem(`aether_scroll_${id}`) } catch { return null } })()
    if (!saved) return
    const scrollTop = parseInt(saved, 10)
    if (isNaN(scrollTop)) return
    // Smooth animated scroll to saved position, then re-apply to handle lazy loading.
    // Reduced-motion users jump straight there.
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const start = el.scrollTop
    const duration = 700
    setTimeout(() => {
      if (reduceMotion) {
        el.scrollTop = scrollTop
        return
      }
      const startTime = performance.now()
      const animate = (now: number) => {
        const t = Math.min((now - startTime) / duration, 1)
        const ease = 1 - Math.pow(1 - t, 3)
        el.scrollTop = start + (scrollTop - start) * ease
        if (t < 1) requestAnimationFrame(animate)
        else {
          // Re-apply for ~250ms after animation completes to handle lazy content
          let attempts = 8
          const correct = () => {
            if (!el || attempts-- <= 0) return
            if (Math.abs(el.scrollTop - scrollTop) > 5) el.scrollTop = scrollTop
            requestAnimationFrame(correct)
          }
          requestAnimationFrame(correct)
        }
      }
      requestAnimationFrame(animate)
    }, 150)
  }, [id, localCells.length])

  const cellsEndRef = useRef<HTMLDivElement>(null)

  // Add-to-dashboard modal
  const [addToDashboardCellId, setAddToDashboardCellId] = useState<string | null>(null)
  const [addToDashboardToast, setAddToDashboardToast] = useState<string | null>(null)
  const [deleteCellTarget, setDeleteCellTarget] = useState<string | null>(null)
  const [deleteNotebookConfirm, setDeleteNotebookConfirm] = useState(false)
  const navigate = useNavigate()

  const { data: notebook, isLoading, error: notebookError } = useQuery({
    queryKey: ['notebook', id],
    queryFn: () => api.get<NotebookWithCells>(`/api/v1/notebooks/${id}`),
    enabled: !!id,
  })

  const readOnly = !notebook?.can_edit

  const { data: connectors = [] } = useQuery({
    queryKey: ['connectors'],
    queryFn: () => api.get<Connector[]>('/api/v1/connectors'),
  })

  const { data: dashboards = [] } = useQuery({
    queryKey: ['dashboards'],
    queryFn: () => api.get<Dashboard[]>('/api/v1/dashboards'),
    enabled: addToDashboardCellId !== null,
  })

  useEffect(() => {
    localStorage.setItem(paramStorageKey, JSON.stringify(paramValues))
  }, [paramValues, paramStorageKey])

  const initializedRef = useRef(false)
  useEffect(() => {
    initializedRef.current = false
    savedCellUpdatedAtRef.current.clear()
    setLocalCells([])
  }, [id])
  useEffect(() => {
    if (notebook && !initializedRef.current) {
      initializedRef.current = true
      setTitleDraft(notebook.title)
      setDescDraft(notebook.description ?? '')
      setNotebookConnectorId(notebook.connector_id ?? '')
      document.title = `${notebook.title} — Aether Notebooks`
    }
    // Always sync localCells with notebook data (for agent updates)
    if (notebook) {
      // Track the newest server state this client has seen per cell. Snapshots
      // older than it are stale by definition and must never overwrite the
      // local source (see mergeServerCell).
      for (const nbCell of notebook.cells ?? []) {
        const serverAt = Date.parse(nbCell.updated_at ?? '')
        const known = savedCellUpdatedAtRef.current.get(nbCell.id)
        if (Number.isFinite(serverAt) && (known == null || serverAt > known)) {
          savedCellUpdatedAtRef.current.set(nbCell.id, serverAt)
        }
      }
      // Equal sources mean nothing is unsaved here — drop stale dirty flags so
      // they cannot keep an outdated local source alive across refetches.
      dirtyCellsRef.current = clearDirtyForSyncedCells(dirtyCellsRef.current, localCellsRef.current, notebook.cells)
      setLocalCells(prev => {
        const merged = notebook.cells.map(nbCell =>
          mergeServerCell(
            prev.find(c => c.id === nbCell.id),
            nbCell,
            {
              pendingExec: pendingExecRef.current.has(nbCell.id),
              dirty: dirtyCellsRef.current.has(nbCell.id),
              savedUpdatedAt: savedCellUpdatedAtRef.current.get(nbCell.id),
            },
          ),
        )
        const changed = merged.length !== prev.length || merged.some((c, i) => c !== prev[i])
        return changed ? merged : prev
      })
    }
    return () => { document.title = "Aether Notebooks" }
  }, [notebook])

  // Auto-focus first cell when notebook loads
  useEffect(() => {
    if (notebook && notebook.cells.length > 0 && !focusedCellId) {
      setFocusedCellId(notebook.cells[0].id)
    }
  }, [notebook])

  const createCell = useMutation({
    mutationFn: ({ type, position }: { type: 'code' | 'text'; position?: number }) =>
      api.post<Cell>(`/api/v1/notebooks/${id}/cells`, {
        type,
        language: type === 'code' ? 'sql' : 'markdown',
        source: '',
        position,
      }),
    onSuccess: (cell) => {
      // New cells inherit the notebook connector: they are stored with no
      // connector_id so a later notebook-level change applies to them too.
      // Only an explicit cell-level choice (the cell's connector picker) pins
      // one.
      setLocalCells((prev) => {
        if (prev.some((c) => c.id === cell.id)) return prev
        const shifted = prev.map((c) =>
          c.position >= cell.position ? { ...c, position: c.position + 1 } : c
        )
        return [...shifted, cell].sort((a, b) => a.position - b.position)
      })
      qc.setQueryData<NotebookWithCells>(['notebook', id], (old) => {
        if (!old || old.cells.some((c) => c.id === cell.id)) return old
        const shifted = old.cells.map((c) =>
          c.position >= cell.position ? { ...c, position: c.position + 1 } : c
        )
        return { ...old, cells: [...shifted, cell].sort((a, b) => a.position - b.position) }
      })
      setTimeout(() => {
        const el = document.getElementById('cell-' + cell.id)
        if (el) scrollToCellElement(el)
      }, 100)
      if (autoFocusCellRef.current) {
        autoFocusCellRef.current = false
        setFocusedCellId(cell.id)
      }
      // The tour's step asks for a code cell, so a text cell must not advance it.
      if (cell.type === 'code') emitTourEvent('cell.added')
    },
    onError: (err: Error) => setMutationError(err.message),
  })

  const deleteCell = useMutation({
    mutationFn: (cellId: string) =>
      api.delete(`/api/v1/notebooks/${id}/cells/${cellId}`),
    onSuccess: (_, cellId) => {
      savedCellUpdatedAtRef.current.delete(cellId)
      setLocalCells((prev) => prev.filter((c) => c.id !== cellId))
      qc.setQueryData<NotebookWithCells>(['notebook', id], (old) =>
        old ? { ...old, cells: (old.cells ?? []).filter((c) => c.id !== cellId) } : old
      )
    },
    onError: (err: Error) => setMutationError(err.message),
  })

  const duplicateCell = useMutation({
    mutationFn: (cellId: string) =>
      api.post<Cell>(`/api/v1/notebooks/${id}/cells/${cellId}/duplicate`, {}),
    onSuccess: (newCell) => {
      setLocalCells((prev) => {
        const shifted = prev.map((c) =>
          c.position >= newCell.position ? { ...c, position: c.position + 1 } : c
        )
        return [...shifted, newCell].sort((a, b) => a.position - b.position)
      })
      qc.setQueryData<NotebookWithCells>(['notebook', id], (old) =>
        old ? { ...old, cells: [...(old.cells ?? []), newCell] } : old
      )
    },
    onError: (err: Error) => setMutationError(err.message),
  })

  const renameNotebook = useMutation({
    mutationFn: (title: string) =>
      api.put(`/api/v1/notebooks/${id}`, { title }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['notebook', id] }),
    onError: (err: Error) => setMutationError(err.message),
  })

  const updateNotebook = useMutation({
    mutationFn: (data: { title?: string; description?: string; connector_id?: string }) =>
      api.put<Notebook>(`/api/v1/notebooks/${id}`, data),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['notebook', id] }),
    onError: (err: Error) => setMutationError(err.message),
  })

  const saveParameters = useMutation({
    mutationFn: (params: Parameter[]) =>
      api.put(`/api/v1/notebooks/${id}`, { parameters: params }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['notebook', id] }),
    onError: (err: Error) => setMutationError(err.message),
  })

  const deleteNotebookMut = useMutation({
    mutationFn: () => api.delete(`/api/v1/notebooks/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['notebooks'] })
      navigate('/')
    },
    onError: (err: Error) => setMutationError(err.message),
  })

  const switchCellType = useCallback(async (cellId: string) => {
    setIsEditingCell(false)
    const cells = localCellsRef.current
    const cell = cells.find((c) => c.id === cellId)
    if (!cell) return
    const newType = cell.type === 'code' ? 'text' : 'code'
    const newLanguage = newType === 'code' ? 'sql' : 'markdown'
    await api.put(`/api/v1/notebooks/${id}/cells/${cellId}`, {
      type: newType,
      language: newLanguage,
    })
    const updater = (c: Cell): Cell => c.id === cellId ? { ...c, type: newType as Cell['type'], language: newLanguage, outputs: [] } : c
    setLocalCells((prev) => prev.map(updater))
    qc.setQueryData<NotebookWithCells>(['notebook', id], (old) =>
      old ? { ...old, cells: (old.cells ?? []).map(updater) } : old
    )
  }, [id, qc])

  const updateCellMeta = useCallback(async (cellId: string, updates: Partial<Pick<Cell, 'source_visible' | 'outputs_hidden' | 'cell_collapsed' | 'slide_break' | 'title' | 'slug' | 'limit'>>) => {
    try {
      await api.put(`/api/v1/notebooks/${id}/cells/${cellId}`, updates)
      setLocalCells((prev) => prev.map((c) => c.id === cellId ? { ...c, ...updates } : c))
    } catch (err) {
      setMutationError(err instanceof Error ? err.message : 'Failed to update cell')
    }
  }, [id])

  const updateCellChartConfig = useCallback(async (cellId: string, config: ChartConfig) => {
    try {
      const cells = localCellsRef.current
      setLocalCells((prev) => prev.map((c) => c.id === cellId ? { ...c, metadata: { ...c.metadata, chart: config } } : c))
      const cell = cells.find((c) => c.id === cellId)
      const metadata = { ...cell?.metadata, chart: config }
      await api.put(`/api/v1/notebooks/${id}/cells/${cellId}`, { metadata })
    } catch (err) {
      setMutationError(err instanceof Error ? err.message : 'Failed to update chart config')
    }
  }, [id])

  const updateCellViewMode = useCallback(async (cellId: string, viewMode: 'table' | 'chart') => {
    try {
      const cells = localCellsRef.current
      setLocalCells((prev) => prev.map((c) => c.id === cellId ? { ...c, metadata: { ...c.metadata, viewMode } } : c))
      const cell = cells.find((c) => c.id === cellId)
      const metadata = { ...cell?.metadata, viewMode }
      await api.put(`/api/v1/notebooks/${id}/cells/${cellId}`, { metadata })
    } catch (err) {
      setMutationError(err instanceof Error ? err.message : 'Failed to update view mode')
    }
  }, [id])

  const fetchHistory = useCallback(async (cellId: string) => {
    const versions = await api.get<CellVersion[]>(`/api/v1/notebooks/${id}/cells/${cellId}/versions`)
    setHistoryVersions(versions)
    setHistoryCell(cellId)
  }, [id])

  // Stable handlers for Cell memoization (must be after all referenced functions)
  const stableFocusHandler = useCallback((cid: string) => setFocusedCellId(cid), [])
  const stableDeleteHandler = useCallback((cid: string) => {
    setDeleteCellTarget(cid)
  }, [])
  const stableDashboardHandler = useCallback((cid: string) => setAddToDashboardCellId(cid), [])
  const stableHistoryHandler = useCallback((cid: string) => fetchHistory(cid), [fetchHistory])
  const stableEmbedHandler = useCallback((cid: string) => { setEmbedCellId(cid); setShowShare(true) }, [])
  const stableOnEditStart = useCallback(() => setIsEditingCell(true), [])
  const stableOnEditEnd = useCallback(() => setIsEditingCell(false), [])
  const stableDuplicate = useCallback((cid: string) => duplicateCell.mutate(cid), [duplicateCell])
  const moveCell = useCallback((cellId: string, dir: -1 | 1) => {
    setLocalCells((prev) => {
      const idx = prev.findIndex((c) => c.id === cellId)
      if (idx < 0) return prev
      const next = [...prev]
      const swap = idx + dir
      if (swap < 0 || swap >= next.length) return prev
      ;[next[idx], next[swap]] = [next[swap], next[idx]]
      return next
    })
  }, [])

  const stableMoveUp = useCallback((cid: string) => moveCell(cid, -1), [moveCell])
  const stableMoveDown = useCallback((cid: string) => moveCell(cid, 1), [moveCell])

  const restoreVersion = useCallback(async (cellId: string, versionId: string) => {
    try {
      const cell = await api.post<Cell>(`/api/v1/notebooks/${id}/cells/${cellId}/versions/${versionId}/restore`, {})
      setLocalCells((prev) => prev.map((c) => c.id === cell.id ? cell : c))
      setHistoryCell(null)
    } catch (err) {
      setMutationError(err instanceof Error ? err.message : 'Failed to restore version')
    }
  }, [id])

  const openSnapshotHistory = useCallback(async () => {
    try {
      const snaps = await api.get<NotebookSnapshot[]>(`/api/v1/notebooks/${id}/snapshots`)
      setHistorySnapshots(snaps)
      setShowHistory(true)
    } catch (err) {
      setMutationError(err instanceof Error ? err.message : 'Failed to load version history')
    }
  }, [id])

  const createSnapshot = useCallback(async (name: string) => {
    await api.post(`/api/v1/notebooks/${id}/snapshots`, { name })
    // Refresh the list
    const snaps = await api.get<NotebookSnapshot[]>(`/api/v1/notebooks/${id}/snapshots`)
    setHistorySnapshots(snaps)
  }, [id])

  const restoreSnapshot = useCallback(async (snapshotId: string) => {
    await api.post(`/api/v1/notebooks/${id}/snapshots/${snapshotId}/restore`, {})
    setShowHistory(false)
    // Reload the notebook data
    qc.invalidateQueries({ queryKey: ['notebook', id] })
  }, [id, qc])

  const saveCellSource = useCallback(async (cellId: string, source: string) => {
    setCellSaveState((prev) => ({ ...prev, [cellId]: { saving: true, savedAt: prev[cellId]?.savedAt ?? null, error: null } }))
    try {
      const saved = await api.put<Cell>(`/api/v1/notebooks/${id}/cells/${cellId}`, { source })
      const savedAt = Date.parse(saved?.updated_at ?? '')
      const knownAt = savedCellUpdatedAtRef.current.get(cellId)
      if (Number.isFinite(savedAt) && (knownAt == null || savedAt > knownAt)) {
        savedCellUpdatedAtRef.current.set(cellId, savedAt)
      }
      // Keep the notebook cache's derived source in step with the save. The WS
      // `cell_updated` broadcast deliberately omits `source` (Yjs owns the
      // text), so without this the cache keeps the cell's pre-save source and
      // any later cache update merges that stale text back over the editor.
      qc.setQueryData<NotebookWithCells>(['notebook', id], (old) => {
        if (!old) return old
        const cells = old.cells ?? []
        const cached = cells.find(c => c.id === cellId)
        if (!cached) return old
        const cachedAt = Date.parse(cached.updated_at ?? '')
        const nextUpdatedAt = Number.isFinite(savedAt) && (!Number.isFinite(cachedAt) || savedAt > cachedAt)
          ? saved.updated_at
          : cached.updated_at
        if (cached.source === source && cached.updated_at === nextUpdatedAt) return old
        return {
          ...old,
          cells: cells.map(c => (c.id === cellId ? { ...c, source, updated_at: nextUpdatedAt } : c)),
        }
      })
      // Only clear the dirty flag if no newer edit landed while the save was
      // in flight; otherwise the unsaved text must keep winning the merge.
      const current = localCellsRef.current.find(c => c.id === cellId)
      if (!current || current.source === source) {
        dirtyCellsRef.current.delete(cellId)
      }
      setCellSaveState((prev) => ({ ...prev, [cellId]: { saving: false, savedAt: new Date(), error: null } }))
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Save failed'
      setCellSaveState((prev) => ({ ...prev, [cellId]: { saving: false, savedAt: prev[cellId]?.savedAt ?? null, error: msg } }))
    }
  }, [id, qc])

  const updateSource = useCallback((cellId: string, source: string) => {
    const current = localCellsRef.current.find(c => c.id === cellId)
    // If source is the same as what we already have, skip (no save needed)
    if (current && current.source === source) return

    dirtyCellsRef.current.add(cellId)
    setLocalCells((prev) => {
      const cell = prev.find(c => c.id === cellId)
      if (cell && cell.source === source) return prev
      return prev.map((c) => (c.id === cellId ? { ...c, source } : c))
    })

    // Defer — never drop — the save while a recent agent update suppresses
    // autosave; a user keystroke in that window must still be persisted.
    clearTimeout(saveTimers.current[cellId])
    saveTimers.current[cellId] = setTimeout(() => {
      const latest = localCellsRef.current.find(c => c.id === cellId)
      // Superseded by a newer edit or agent update — its own timer handles it.
      if (latest && latest.source !== source) return
      saveCellSource(cellId, source)
    }, saveDelayFor(current?.agent_updated_at, Date.now()))
  }, [saveCellSource])

  const assignConnector = useCallback(async (cellId: string, connectorId: string) => {
    await api.put(`/api/v1/notebooks/${id}/cells/${cellId}`, {
      connector_id: connectorId,
    })
    setLocalCells((prev) =>
      prev.map((c) => (c.id === cellId ? { ...c, connector_id: connectorId } : c))
    )
  }, [id])

  const clearCellConnector = useCallback(async (cellId: string) => {
    await api.put(`/api/v1/notebooks/${id}/cells/${cellId}`, { connector_id: '' })
    setLocalCells((prev) =>
      prev.map((c) => (c.id === cellId ? { ...c, connector_id: undefined } : c))
    )
  }, [id])

  const updateCellParam = useCallback(async (cellId: string, paramName: string, value: string) => {
    const cells = localCellsRef.current
    const cell = cells.find(c => c.id === cellId)
    if (!cell || !cell.parameters) return
    const updated = cell.parameters.map(p => p.name === paramName ? { ...p, default: value } : p)
    setLocalCells(prev => prev.map(c => c.id === cellId ? { ...c, parameters: updated } : c))
    await api.put(`/api/v1/notebooks/${id}/cells/${cellId}`, { parameters: updated })
  }, [id])

  const applyNotebookConnector = useCallback((connectorId: string | null) => {
    const val = connectorId ?? ''
    setNotebookConnectorId(val)
    updateNotebook.mutate({ connector_id: val })
  }, [updateNotebook])

  const addCellToDashboard = useCallback(async (dashboardId: string, cellId: string) => {
    const cells = localCellsRef.current
    const cell = cells.find(c => c.id === cellId)
    if (!cell) return
    // Fetch existing widgets to compute layout
    const dash = await api.get<Dashboard & { widgets: Widget[] }>(`/api/v1/dashboards/${dashboardId}`)
    const existingWidgets = dash.widgets ?? []
    const maxBottom = existingWidgets.reduce((max: number, w: Widget) => Math.max(max, w.layout.row + w.layout.height), 0)
    const layout = { row: maxBottom, col: 0, width: 6, height: 8 }
    const chartMeta = (cell as any).metadata?.chart
    const hasChart = !!chartMeta?.chartType
    const widgetType = cell.type === 'text' ? 'text' : hasChart ? 'chart' : 'table'
    await api.post(`/api/v1/dashboards/${dashboardId}/widgets`, {
      notebook_id: id,
      cell_id: cellId,
      type: widgetType,
      layout,
      // Chart widgets render the cell config; never snapshot it into the widget.
      config: {},
    })
    setAddToDashboardCellId(null)
    setAddToDashboardToast(`Added to "${dash.title}"`)
    setTimeout(() => setAddToDashboardToast(null), 3000)
  }, [id])

  const saveAndRun = useCallback(
    // "Run all" passes `waitForCompletion` so cells execute one at a time;
    // a single run returns as soon as the server has accepted it.
    async (cellId: string, options?: { waitForCompletion?: boolean }): Promise<boolean> => {
      const cells = localCellsRef.current
      const params = paramValuesRef.current
      const nbConnectorId = notebookConnectorIdRef.current
      const cell = cells.find((c) => c.id === cellId)
      if (!cell) return false

      // Pre-flight: check connector is assigned
      const effectiveConnectorId = cell.connector_id || nbConnectorId
      if (!effectiveConnectorId) {
        setLocalCells((prev) =>
          prev.map((c) =>
            c.id === cellId
              ? { ...c, outputs: [{ type: 'error', data: 'No connector selected. Assign a connector to this cell or set a default notebook connector.' }] }
              : c
          )
        )
        return false
      }

      await api.put(`/api/v1/notebooks/${id}/cells/${cellId}`, { source: cell.source })

      const executionId = newExecutionId()
      pendingExecRef.current.start(executionId, cellId)
      // Register the completion awaiter before sending: a fast run can report
      // its result before the HTTP response resolves, and a waiter registered
      // afterwards would never be woken. Only "run all" waits, so only it
      // registers a waiter.
      const completed = options?.waitForCompletion
        ? pendingExecRef.current.wait(executionId)
        : Promise.resolve()
      setRunningCells((s) => ({ ...s, [cellId]: Date.now() }))
      try {
        const result = await api.post<ExecuteResponse>(
          `/api/v1/notebooks/${id}/cells/${cellId}/execute`,
          { parameters: params },
          { async: true, executionId },
        )

        if ('status' in result) {
          // Asynchronous run: the result arrives over the WebSocket, which also
          // stops the cell. Anything else is an inline result.
          if (options?.waitForCompletion) {
            // Run all waits until the socket reports the result, so cells keep
            // executing one at a time. Liveness bound: a broadcast lost while
            // the socket stays up is only released by a reconnect or a notebook
            // switch — both of which clear() the registry, resolving this wait.
            // The same lost message also leaves the cell showing Running…:
            // nothing prunes runningCells on reconnect, so only cancelling or
            // re-running the cell clears it.
            await completed
          }
        } else {
          // The server ignored the preference (an older build): finish inline.
          setLocalCells((prev) =>
            prev.map((c) => (c.id === cellId ? { ...c, outputs: result.outputs, metrics: result.metrics } : c)),
          )
          setCellRouting((prev) => {
            const next = { ...prev }
            if (result.routing) next[cellId] = result.routing
            else delete next[cellId]
            return next
          })
          setCellRunAt((prev) => ({ ...prev, [cellId]: new Date() }))
          pendingExecRef.current.finish(executionId, cellId)
          setRunningCells((s) => {
            const next = { ...s }
            delete next[cellId]
            return next
          })
        }

        emitTourEvent('cell.run')
        return true
      } catch (err: unknown) {
        // A transport failure can arrive with an empty message (for example a
        // proxy's non-JSON error page over HTTP/2, which has no status text);
        // never render an error box with nothing in it.
        const msg = err instanceof Error && err.message ? err.message : 'Execution failed'
        setLocalCells((prev) =>
          prev.map((c) =>
            c.id === cellId ? { ...c, outputs: [{ type: 'error', data: msg }] } : c,
          ),
        )
        // The failed run produced no endpoint: drop any chip from an earlier
        // successful run so it cannot be read as this run's routing.
        setCellRouting((prev) => {
          if (!(cellId in prev)) return prev
          const next = { ...prev }
          delete next[cellId]
          return next
        })
        pendingExecRef.current.finish(executionId, cellId)
        setRunningCells((s) => {
          const next = { ...s }
          delete next[cellId]
          return next
        })
        return false
      }
    },
    [id],
  )

  const runAll = useCallback(async () => {
    const cells = localCellsRef.current
    for (const cell of cells) {
      if (cell.type === 'code') await saveAndRun(cell.id, { waitForCompletion: true })
    }
  }, [saveAndRun])

  const toggleCollapseAll = useCallback(async () => {
    const newCollapsed = !allCollapsed
    setAllCollapsed(newCollapsed)
    // Apply optimistically, then persist in parallel — one round trip per cell
    // instead of a serial chain.
    setLocalCells(prev => prev.map(c => ({
      ...c,
      source_visible: !newCollapsed,
      cell_collapsed: newCollapsed,
    })))
    await Promise.all(localCells.map(cell =>
      api.put(`/api/v1/notebooks/${id}/cells/${cell.id}`, {
        source_visible: !newCollapsed,
        cell_collapsed: newCollapsed,
      })
    ))
  }, [allCollapsed, localCells, id])

  const toggleAllCode = useCallback(async () => {
    const newHidden = !allCodeHidden
    setAllCodeHidden(newHidden)
    setLocalCells(prev => prev.map(c =>
      c.type === 'code' ? { ...c, source_visible: !newHidden } : c
    ))
    await Promise.all(localCells
      .filter(cell => cell.type === 'code')
      .map(cell => api.put(`/api/v1/notebooks/${id}/cells/${cell.id}`, {
        source_visible: !newHidden,
      })))
  }, [allCodeHidden, localCells, id])

  const toggleAllOutputs = useCallback(async () => {
    const newHidden = !allOutputsHidden
    setAllOutputsHidden(newHidden)
    setLocalCells(prev => prev.map(c =>
      c.type === 'code' ? { ...c, outputs_hidden: newHidden } : c
    ))
    await Promise.all(localCells
      .filter(cell => cell.type === 'code')
      .map(cell => api.put(`/api/v1/notebooks/${id}/cells/${cell.id}`, {
        outputs_hidden: newHidden,
      })))
  }, [allOutputsHidden, localCells, id])

  const mergedParamValues = useMemo(() => {
    const merged: Record<string, string> = { ...paramValues }
    if (notebook?.parameters) {
      for (const p of notebook.parameters) {
        if (!(p.name in merged)) merged[p.name] = p.default
      }
    }
    return merged
  }, [paramValues, notebook?.parameters])

  useNotebookKeyboardShortcuts(
    {
      runFocusedCell: () => { if (focusedCellId) saveAndRun(focusedCellId) },
      runFocusedCellAndAdvance: () => {
        if (!focusedCellId) return
        const cellId = focusedCellId
        const idx = localCells.findIndex((c) => c.id === cellId)
        if (idx < localCells.length - 1) {
          const nextId = localCells[idx + 1].id
          setFocusedCellId(nextId)
          saveAndRun(cellId).then(() => requestAnimationFrame(() => {
            const el = document.getElementById('cell-' + nextId)
            if (el) scrollToCellElement(el, 'start')
          }))
        } else {
          saveAndRun(cellId)
          createCell.mutate({ type: 'code', position: localCells[idx].position + 1 })
        }
      },
      addCellBelow: () => {
        const idx = localCells.findIndex((c) => c.id === focusedCellId)
        const pos = idx >= 0 ? localCells[idx].position + 1 : undefined
        autoFocusCellRef.current = true
        createCell.mutate({ type: 'code', position: pos })
      },
      addCellAbove: () => {
        const idx = localCells.findIndex((c) => c.id === focusedCellId)
        const pos = idx >= 0 ? localCells[idx].position : undefined
        autoFocusCellRef.current = true
        createCell.mutate({ type: 'code', position: pos })
      },
      deleteFocusedCell: () => {
        if (!focusedCellId) return
        const idx = localCells.findIndex((c) => c.id === focusedCellId)
        if (idx >= 0) {
          if (idx < localCells.length - 1) {
            setFocusedCellId(localCells[idx + 1].id)
          } else if (idx > 0) {
            setFocusedCellId(localCells[idx - 1].id)
          }
        }
        deleteCell.mutate(focusedCellId)
      },
      moveFocusDown: () => {
        if (!focusedCellId) return
        const idx = localCells.findIndex((c) => c.id === focusedCellId)
        if (idx < localCells.length - 1) {
          const nextId = localCells[idx + 1].id
          setFocusedCellId(nextId)
          requestAnimationFrame(() => {
            const el = document.getElementById('cell-' + nextId)
            if (el) scrollToCellElement(el, 'nearest')
          })
        }
      },
      moveFocusUp: () => {
        if (!focusedCellId) return
        const idx = localCells.findIndex((c) => c.id === focusedCellId)
        if (idx > 0) {
          const prevId = localCells[idx - 1].id
          setFocusedCellId(prevId)
          requestAnimationFrame(() => {
            const el = document.getElementById('cell-' + prevId)
            if (el) scrollToCellElement(el, 'nearest')
          })
        }
      },
      moveCellUp: () => { if (focusedCellId) moveCell(focusedCellId, -1) },
      moveCellDown: () => { if (focusedCellId) moveCell(focusedCellId, 1) },
      convertToMarkdown: () => {
        const cell = localCells.find((c) => c.id === focusedCellId)
        if (focusedCellId && cell?.type !== 'text') switchCellType(focusedCellId)
      },
      convertToCode: () => {
        const cell = localCells.find((c) => c.id === focusedCellId)
        if (focusedCellId && cell?.type !== 'code') switchCellType(focusedCellId)
      },
      enterEditMode: () => {
        if (!focusedCellId) return
        setIsEditingCell(true)
        requestAnimationFrame(() => {
          focusCellEditorEnd(focusedCellId)
          focusMarkdownCell(focusedCellId)
        })
      },
      exitEditMode: () => {
        setIsEditingCell(false)
        // Blur the active element to exit CodeMirror
        const active = document.activeElement as HTMLElement | null
        if (active?.closest('.cm-editor')) active.blur()
      },
      duplicateCell: () => { if (focusedCellId) duplicateCell.mutate(focusedCellId) },
      toggleSlideBreak: () => {
        const cell = localCells.find((c) => c.id === focusedCellId)
        if (focusedCellId && cell) updateCellMeta(focusedCellId, { slide_break: !cell.slide_break })
      },
    },
    isEditingCell
  )

  const runningCount = runningCells.size
  const schemaConnectorId = notebookConnectorId || null

  // The notebook tour starts on any notebook entry once its cells are on
  // screen, not only through the first-run redirect. The provider gates the
  // decision (unseen or resumable, kill switch, no active tour); `activeRef`
  // there makes the redirect's force start and this hook idempotent together.
  useTourAutoStart('notebook', !isLoading && localCells.length > 0)

  // The Sharing tour lives inside the Permissions panel. A Guides replay
  // announces the intent, so open the panel here; PermissionsPanel's
  // useTourAutoStart then consumes the pending replay and starts the tour.
  useEffect(() => {
    if (!notebook) return
    const openForReplay = () => setShowPermissions(true)
    // A replay requested before this page mounted (the menu navigated here)
    // left only the sessionStorage flag; honour it once the notebook exists.
    if (readTourReplay() === 'sharing') openForReplay()
    const onReplay = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== 'sharing') return
      openForReplay()
    }
    window.addEventListener('aether:tour-replay', onReplay)
    return () => window.removeEventListener('aether:tour-replay', onReplay)
  }, [notebook])

  // The notebook tour's add-cell anchor sits after the first code cell, so
  // "add a cell" inserts beside the example instead of above the intro (which
  // would leave an empty cell shadowing steps 2 and 3 on a replay).
  const firstCodeCellIndex = localCells.findIndex((cell) => cell.type === 'code')
  const userEmail = localStorage.getItem('aether_user_email') ?? ''
  const [collab, setCollab] = useState<NotebookCollab | null>(null)
  useEffect(() => {
    if (!id) { setCollab(null); return }
    const initial = collabCache.get(id)
    setCollab(initial ?? null)
    if (initial) setCollabVersion(v => v + 1)
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail
      if (detail.notebookId === id) { setCollab(collabCache.get(id) ?? null); setCollabVersion(v => v + 1) }
    }
    window.addEventListener('aether-collab', handler)
    return () => window.removeEventListener('aether-collab', handler)
  }, [id])

  if (isLoading) return (
    <AppShell noPadding>
      <div role="status" aria-label="Loading notebook" style={{ padding: '32px 40px' }}>
        <Skeleton width={120} height={14} style={{ marginBottom: 16 }} />
        <Skeleton width={400} height={32} style={{ marginBottom: 8 }} />
        <Skeleton width={300} height={16} style={{ marginBottom: 32 }} />
        <Skeleton height={120} style={{ marginBottom: 12 }} />
        <Skeleton height={120} style={{ marginBottom: 12 }} />
        <Skeleton height={80} />
      </div>
    </AppShell>
  )
  if (!notebook) return (
    <AppShell noPadding>
      <div style={{ padding: '40px', color: 'var(--text-muted)', textAlign: 'center' }}>
        {notebookError ? String(notebookError) : 'Notebook not found'}
      </div>
    </AppShell>
  )

  return (
    <AppShell noPadding>
    <div style={styles.page}>
      {/* Notebook Header */}
      <div className="nbh">
        <div className="nbh-top">
          <Link to={backUrl} className="nbh-back" title="Back to Files">
            <ChevronLeft size={14} style={{ flexShrink: 0 }} />
            <span>Files</span>
          </Link>
          <div className="nbh-meta" role="status" aria-live="polite">
            <span>Last updated {fmtTime(new Date(notebook.updated_at))}</span>
            {anyCellSaving && (
              <span className="nbh-saving"><Loader2 size={10} style={{ animation: 'spin 1s linear infinite' }} />Saving…</span>
            )}
            {!anyCellSaving && latestCellSave && (
              <span className="nbh-saved"><Check size={11} /> All changes saved</span>
            )}
            {!anyCellSaving && anyCellError && (
              <span className="nbh-save-error">Save error</span>
            )}
            {notebook.owner_name && (
              <span className="nbh-owner-inline">· Created by {notebook.owner_name}{notebook.owner_email ? ` (${notebook.owner_email})` : ''}</span>
            )}
          </div>
        </div>
        <div className="nbh-title-section">
          {editingTitle ? (
            <input
              style={styles.titleInput}
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={() => {
                setEditingTitle(false)
                if (titleDraft.trim() && titleDraft.trim() !== notebook.title) {
                  renameNotebook.mutate(titleDraft.trim())
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                if (e.key === 'Escape') setEditingTitle(false)
              }}
              autoFocus
            />
          ) : (
            <h1 className="nbh-title">
              <button
                type="button"
                className="nbh-title-btn"
                onClick={() => { setTitleDraft(notebook.title); setEditingTitle(true) }}
                title="Rename notebook"
              >
                {notebook.title}
              </button>
            </h1>
          )}
          {editingDesc ? (
            <input
              style={styles.descInput}
              value={descDraft}
              onChange={(e) => setDescDraft(e.target.value)}
              onBlur={() => {
                setEditingDesc(false)
                if (descDraft !== (notebook?.description ?? '')) {
                  updateNotebook.mutate({ description: descDraft })
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === 'Escape') (e.target as HTMLInputElement).blur()
              }}
              autoFocus
            />
          ) : (
            <div className="nbh-desc-row">
              <div
                className="nbh-desc"
                onClick={() => { setDescDraft(notebook.description ?? ''); setEditingDesc(true) }}
                title="Click to edit description"
              >
                {notebook.description ? (
                  <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeRaw]}>
                    {notebook.description}
                  </ReactMarkdown>
                ) : (
                  <span className="nbh-desc-placeholder">Add a description for this notebook…</span>
                )}
              </div>
              <button
                type="button"
                className="nbh-desc-edit"
                aria-label="Edit description"
                onClick={() => { setDescDraft(notebook.description ?? ''); setEditingDesc(true) }}
              >
                <Pencil size={12} />
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Toolbar */}
      <div className="nbt">
        <div className="nbt-left">
          <span data-tour={TOUR_ANCHOR.notebook.connector} style={{ display: 'inline-flex' }}>
            <ConnectorSelector
              style={styles.connectorSelect}
              value={notebookConnectorId || null}
              onChange={applyNotebookConnector}
              placeholder="Select a connector"
              allowClear
            />
          </span>
          <div className="nbt-run">
            {/* Run All — standalone */}
            <button type="button" style={styles.runAllBtn} onClick={runAll} disabled={runningCount > 0}>
              <ChevronsRight size={13} style={{ display: 'inline', verticalAlign: 'middle', marginRight: 4 }} />Run All
            </button>
            {/* History — standalone */}
            <button
              type="button"
              style={{ ...styles.schemaBtn, ...(showHistory ? styles.schemaBtnActive : {}), display: 'flex', alignItems: 'center', gap: 4 }}
              onClick={openSnapshotHistory}
            >
              <Clock size={13} /> History
            </button>
          </div>
          <div className="nbt-presence">
            <CollaboratorAvatars
              awareness={collab?.provider.awareness ?? null}
              currentUserEmail={userEmail}
              following={following}
              onFollow={(c) => setFollowing({ email: c.email, name: c.name })}
              onUnfollow={() => setFollowing(null)}
              showAgent={agentActive}
              onFollowAgent={() => {
                if (following?.email === 'agent@aether') {
                  setFollowing(null)
                } else {
                  setFollowing({ email: 'agent@aether', name: 'AI Agent' })
                }
              }}
            />
          </div>
        </div>
        <div className="nbt-right">
          {/* Notebook chats — the discoverable door to this notebook's agent
              conversations. The View menu keeps the same toggle for muscle
              memory, but the primary action lives here. */}
          <button
            type="button"
            style={{ ...styles.schemaBtn, ...(showChats ? styles.schemaBtnActive : {}), display: 'inline-flex', alignItems: 'center', gap: 4 }}
            onClick={() => { setShowChats(v => !v); setViewOpen(false); setShareOpen(false) }}
            aria-pressed={showChats}
            title="Chats in this notebook"
          >
            <MessageSquare size={13} /> Chats
          </button>
          {/* View dropdown */}
          <div
            style={{ position: 'relative' }}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && viewOpen) {
                e.stopPropagation()
                setViewOpen(false)
                viewBtnRef.current?.focus()
              }
            }}
          >
            <button
              ref={viewBtnRef}
              type="button"
              aria-haspopup="true"
              aria-expanded={viewOpen}
              style={{ ...styles.schemaBtn, ...(viewOpen ? styles.schemaBtnActive : {}) }}
              onClick={() => { setViewOpen(v => !v); setShareOpen(false) }}
            >
              View ▾
            </button>
            {viewOpen && (
              <>
                <div style={styles.dropdownBackdrop} onClick={() => setViewOpen(false)} />
                <div style={styles.dropdown}>
                  <button
                    type="button"
                    style={{ ...styles.dropdownItem, ...(showParameters ? styles.dropdownItemActive : {}) }}
                    onClick={() => { setShowParameters(v => !v); setViewOpen(false) }}
                  >
                    Parameters
                  </button>
                  <button
                    type="button"
                    style={{ ...styles.dropdownItem, ...(showSchema ? styles.dropdownItemActive : {}) }}
                    onClick={() => { setShowSchema(v => !v); setViewOpen(false) }}
                  >
                    Schema
                  </button>
                  <button
                    type="button"
                    style={{ ...styles.dropdownItem, ...(showSchedules ? styles.dropdownItemActive : {}) }}
                    onClick={() => { setShowSchedules(v => !v); setViewOpen(false) }}
                  >
                    Schedules
                  </button>
                  <button
                    type="button"
                    style={{ ...styles.dropdownItem, ...(showChats ? styles.dropdownItemActive : {}) }}
                    onClick={() => { setShowChats(v => !v); setViewOpen(false) }}
                  >
                    Chats
                  </button>
                  <div style={styles.dropdownSeparator} />
                  <button
                    type="button"
                    style={styles.dropdownItem}
                    onClick={() => { toggleCollapseAll(); setViewOpen(false) }}
                  >
                    {allCollapsed ? 'Show All' : 'Collapse All'}
                  </button>
                  <button
                    type="button"
                    style={styles.dropdownItem}
                    onClick={() => { toggleAllCode(); setViewOpen(false) }}
                  >
                    {allCodeHidden ? 'Show Code' : 'Hide Code'}
                  </button>
                  <button
                    type="button"
                    style={styles.dropdownItem}
                    onClick={() => { toggleAllOutputs(); setViewOpen(false) }}
                  >
                    {allOutputsHidden ? 'Show Outputs' : 'Hide Outputs'}
                  </button>
                </div>
              </>
            )}
          </div>
          {/* Share dropdown */}
          <div
            data-tour={TOUR_ANCHOR.notebook.share}
            style={{ position: 'relative' }}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && shareOpen) {
                e.stopPropagation()
                setShareOpen(false)
                shareBtnRef.current?.focus()
              }
            }}
          >
            <button
              ref={shareBtnRef}
              type="button"
              aria-haspopup="true"
              aria-expanded={shareOpen}
              style={{ ...styles.schemaBtn, ...(shareOpen ? styles.schemaBtnActive : {}) }}
              onClick={() => { setShareOpen(v => !v); setViewOpen(false) }}
            >
              Share ▾
            </button>
            {shareOpen && (
              <>
                <div style={styles.dropdownBackdrop} onClick={() => setShareOpen(false)} />
                <div style={styles.dropdown}>
                  <button
                    type="button"
                    style={styles.dropdownItem}
                    onClick={() => {
                      const token = localStorage.getItem('aether_token')
                      fetch(`/api/v1/notebooks/${id}/export`, { headers: { Authorization: `Bearer ${token}` } })
                        .then(r => r.blob())
                        .then(blob => {
                          const url = URL.createObjectURL(blob)
                          const a = document.createElement('a')
                          a.href = url
                          a.download = `${notebook.title}.ipynb`
                          document.body.appendChild(a)
                          a.click()
                          document.body.removeChild(a)
                          URL.revokeObjectURL(url)
                          setShareOpen(false)
                        })
                    }}
                  >
                    Export (.ipynb)
                  </button>
                  <button
                    type="button"
                    style={styles.dropdownItem}
                    onClick={() => {
                      exportNotebookHTML({ ...notebook, cells: localCellsRef.current })
                      setShareOpen(false)
                    }}
                  >
                    Export (HTML)
                  </button>
                  <button
                    type="button"
                    style={styles.dropdownItem}
                    onClick={() => { window.open(`/notebooks/${id}/present`, '_blank'); setShareOpen(false) }}
                  >
                    Present mode
                  </button>
                  {notebook?.can_edit && (
                    <>
                      <div style={styles.dropdownSeparator} />
                      <button
                        type="button"
                        style={styles.dropdownItem}
                        onClick={() => { setShowPermissions(true); setShareOpen(false) }}
                      >
                        <Shield size={13} style={{ marginRight: 6 }} /> Permissions
                      </button>
                    </>
                  )}
                  {notebook?.can_share !== false && (
                    <>
                      <div style={styles.dropdownSeparator} />
                      <button
                        type="button"
                        style={styles.dropdownItem}
                        onClick={() => { setShowShare(true); setShareOpen(false) }}
                      >
                        <Globe size={13} style={{ marginRight: 6 }} /> Public link
                      </button>
                    </>
                  )}

                </div>
              </>
            )}
          </div>
          {/* Delete notebook */}
          {notebook?.can_edit && (
            <button
              type="button"
              style={{ ...styles.schemaBtn, color: 'var(--text-muted)' }}
              onClick={() => setDeleteNotebookConfirm(true)}
              title="Delete notebook"
            >
              <Trash2 size={13} /> Delete
            </button>
          )}
        </div>
      </div>

      {mutationError && (
        <ErrorBanner message={mutationError} onDismiss={() => setMutationError(null)} />
      )}

      {(showParameters || (notebook?.parameters?.length ?? 0) > 0) && (
        <Suspense fallback={null}>
          <ParametersBar
            parameters={notebook.parameters ?? []}
            values={paramValues}
            onChange={setParamValues}
            onSaveDefinitions={(params) => saveParameters.mutate(params)}
          />
        </Suspense>
      )}

      {/* Body: optional schema sidebar + cells + optional schedules panel */}
      <div style={styles.body}>
        {showSchema && (
          <Suspense fallback={null}>
            <SchemaBrowser
              connectorId={schemaConnectorId}
              onClose={() => setShowSchema(false)}
            />
          </Suspense>
        )}
        <div style={styles.mainColumn}>
          <div ref={cellsContainerRef} style={styles.cellsArea}>
            <div style={styles.bodyInner}>
              <div style={styles.cells}>
                {!readOnly && (
                  <AddCellBar
                    tourAnchor={firstCodeCellIndex === -1}
                    onAddCode={() => {
                      const first = localCells[0]
                      createCell.mutate({ type: 'code', position: first ? first.position : 0 })
                    }}
                    onAddText={() => {
                      const first = localCells[0]
                      createCell.mutate({ type: 'text', position: first ? first.position : 0 })
                    }}
                  />
                )}
                <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
                  <SortableContext items={localCells.map(c => c.id)} strategy={verticalListSortingStrategy}>
                    {localCells.map((cell, i) => (
                      <SortableCellWrapper key={cell.id} id={cell.id}>
                        <div data-cell-id={cell.id} data-tour={i === 0 ? TOUR_ANCHOR.notebook.firstCell : undefined}>
                          {cell.type === 'code' && cell.parameters && cell.parameters.length > 0 && (
                            <div style={styles.cellParams}>
                              <span style={styles.cellParamsLabel}>Cell params:</span>
                              {cell.parameters.map((p) => (
                                <div key={p.name} style={styles.cellParam}>
                                  <span style={styles.cellParamName}>{p.name}</span>
                                  <span style={styles.cellParamEq}>=</span>
                                  <input
                                    style={styles.cellParamInput}
                                    value={p.default}
                                    onChange={(e) => updateCellParam(cell.id, p.name, e.target.value)}
                                  />
                                </div>
                              ))}
                            </div>
                          )}
                          <NotebookCell
                            cell={cell}
                            connectors={connectors}
                            notebookConnectorId={notebookConnectorId || undefined}
                            notebookId={id!}
                            onRun={notebook?.can_run ? saveAndRun : noop}
                            onCancel={runningCells[cell.id] ? cancelCell : undefined}
                            onDelete={readOnly ? noop : stableDeleteHandler}
                            onSourceChange={readOnly ? noop : updateSource}
                            onSave={readOnly ? undefined : saveCellSource}
                            onAssignConnector={readOnly ? noop as any : assignConnector}
                            onClearConnector={readOnly ? undefined : clearCellConnector}
                            onMoveUp={readOnly || i === 0 ? undefined : stableMoveUp}
                            onMoveDown={readOnly || i === localCells.length - 1 ? undefined : stableMoveDown}
                            onSwitchType={readOnly ? undefined : switchCellType}
                            onDuplicate={readOnly ? undefined : stableDuplicate}
                            running={runningCells[cell.id] ?? false}
                            saveState={cellSaveState[cell.id]}
                            runAt={cellRunAt[cell.id] ?? (cell.last_run_at ? new Date(cell.last_run_at) : undefined)}
                            metrics={cell.metrics}
                            routing={cellRouting[cell.id]}
                            onUpdateCellMeta={readOnly ? undefined : updateCellMeta}
                            onChartConfigChange={readOnly ? undefined : updateCellChartConfig}
                            onViewModeChange={readOnly ? undefined : updateCellViewMode}
                            onShowHistory={readOnly ? undefined : stableHistoryHandler}
                            onFocus={stableFocusHandler}
                            onEditStart={stableOnEditStart}
                            onEditEnd={stableOnEditEnd}
                             onAddToDashboard={readOnly ? undefined : stableDashboardHandler}
                             onEmbed={readOnly ? undefined : stableEmbedHandler}
                             canShare={notebook?.can_share !== false}
                             focused={cell.id === focusedCellId}
                            index={i}
                            paramValues={mergedParamValues}
                          />
                          {!readOnly && (
                            <AddCellBar
                              tourAnchor={i === firstCodeCellIndex}
                              onAddCode={() => createCell.mutate({ type: 'code', position: cell.position + 1 })}
                              onAddText={() => createCell.mutate({ type: 'text', position: cell.position + 1 })}
                            />
                          )}
                        </div>
                      </SortableCellWrapper>
                    ))}
                  </SortableContext>
                </DndContext>

                {!readOnly && (
                  <div style={styles.addRow}>
                    <button type="button" style={styles.addBtn} onClick={() => createCell.mutate({ type: 'code' })}>
                      + Code Cell
                    </button>
                    <button type="button" style={styles.addBtn} onClick={() => createCell.mutate({ type: 'text' })}>
                      + Text Cell
                    </button>
                  </div>
                )}
                <div ref={cellsEndRef} />
              </div>
            </div>
          </div>
          {showSchedules && (
            <Suspense fallback={null}>
              <SchedulesPanel
                notebookId={id!}
                parameters={notebook.parameters ?? []}
              />
            </Suspense>
          )}
        </div>

      </div>

      {/* Add to dashboard modal */}
      {addToDashboardCellId && (
        <div style={atdStyles.overlay} onClick={() => setAddToDashboardCellId(null)}>
          <div style={atdStyles.modal} onClick={(e) => e.stopPropagation()}>
            <div style={atdStyles.header}>
              <span style={atdStyles.title}>Add to Dashboard</span>
              <button style={atdStyles.close} onClick={() => setAddToDashboardCellId(null)} aria-label="Close">
                <X size={14} />
              </button>
            </div>
            <div style={atdStyles.body}>
              {dashboards.length === 0 ? (
                <p style={atdStyles.empty}>No dashboards found. Create one first.</p>
              ) : (
                <ul style={atdStyles.list}>
                  {dashboards.map((dash) => (
                    <li key={dash.id}>
                      <button
                        style={atdStyles.dashItem}
                        onClick={() => addCellToDashboard(dash.id, addToDashboardCellId)}
                      >
                        {dash.title}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Success toast */}
      {addToDashboardToast && (
        <div style={atdStyles.toast}>
          {addToDashboardToast}
        </div>
      )}

      {historyCell && (
        <>
          <div style={{ position: 'fixed', inset: 0, zIndex: 199 }} onClick={() => setHistoryCell(null)} />
          <div role="dialog" aria-modal="true" aria-label="Cell version history" style={{ position: 'fixed', right: 0, top: 0, bottom: 0, width: 300, maxWidth: '100vw', overflow: 'hidden', display: 'flex', flexDirection: 'column', zIndex: 200 }}>
            <Suspense fallback={null}>
              <HistoryPanel
                versions={historyVersions}
                currentSource={localCells.find((c) => c.id === historyCell)?.source ?? ''}
                onRestore={(vId) => restoreVersion(historyCell, vId)}
                onClose={() => setHistoryCell(null)}
              />
            </Suspense>
          </div>
        </>
      )}

      {showHistory && (
        <>
          <div className="scrim-enter" style={{ position: 'fixed', inset: 0, zIndex: 199, background: 'var(--bg-overlay)' }} onClick={() => setShowHistory(false)} />
          <div role="dialog" aria-modal="true" aria-label="Notebook history" className="floating-panel-enter" style={{ position: 'fixed', top: 'calc(52px + 16px)', right: 16, bottom: 16, width: 380, maxWidth: 'calc(100vw - 32px)', borderRadius: 8, border: '1px solid var(--border)', boxShadow: 'var(--shadow-md)', overflow: 'hidden', display: 'flex', flexDirection: 'column', zIndex: 200 }}>
            <Suspense fallback={null}>
              <NotebookHistoryPanel
                snapshots={historySnapshots}
                onCreateSnapshot={createSnapshot}
                onRestore={restoreSnapshot}
                onClose={() => setShowHistory(false)}
                canEdit={notebook?.can_edit ?? false}
              />
            </Suspense>
          </div>
        </>
      )}

      {showChats && (
        <>
          <div style={{ position: 'fixed', inset: 0, zIndex: 199 }} onClick={() => setShowChats(false)} />
          <div role="dialog" aria-modal="true" aria-label="Notebook chats" style={{ position: 'fixed', right: 0, top: 52, bottom: 0, width: 380, maxWidth: '100vw', overflow: 'hidden', display: 'flex', flexDirection: 'column', zIndex: 200, background: 'var(--bg-primary)', borderLeft: '1px solid var(--border)' }}>
            <NotebookChats
              notebookId={id!}
              onOpenSession={openSessionViewer}
              onResumeSession={(session) => {
                setShowChats(false)
                window.dispatchEvent(new CustomEvent('aether:resume-agent-session', {
                  detail: { id: session.id, agentId: session.agent_id, notebookId: id! },
                }))
              }}
              onClose={() => setShowChats(false)}
              onNewChat={() => {
                setShowChats(false)
                window.dispatchEvent(new CustomEvent('aether:new-agent-chat'))
              }}
            />
          </div>
        </>
      )}

      {viewerSessionId && (
        <>
          <div style={{ position: 'fixed', inset: 0, zIndex: 201 }} onClick={closeSessionViewer} />
          <div role="dialog" aria-modal="true" aria-label="Agent session" style={{ position: 'fixed', right: 0, top: 52, bottom: 0, width: 420, maxWidth: '100vw', overflow: 'hidden', display: 'flex', flexDirection: 'column', zIndex: 202, background: 'var(--bg-primary)', borderLeft: '1px solid var(--border)' }}>
            <Suspense fallback={null}>
              <SessionViewer sessionId={viewerSessionId} session={viewerSession} onClose={closeSessionViewer} />
            </Suspense>
          </div>
        </>
      )}

    </div>
    <ConfirmDialog
      open={!!deleteCellTarget}
      title="Delete cell"
      message="Delete this cell? This cannot be undone."
      confirmLabel="Delete"
      destructive
      onConfirm={() => { if (deleteCellTarget) deleteCell.mutate(deleteCellTarget); setDeleteCellTarget(null) }}
      onCancel={() => setDeleteCellTarget(null)}
    />
    <ConfirmDialog
      open={deleteNotebookConfirm}
      title="Delete notebook"
      message={`Delete "${notebook?.title ?? 'this notebook'}"? It will be moved to trash and automatically deleted after 7 days.`}
      confirmLabel="Delete notebook"
      destructive
      onConfirm={() => { setDeleteNotebookConfirm(false); deleteNotebookMut.mutate() }}
      onCancel={() => setDeleteNotebookConfirm(false)}
    />
    {showPermissions && notebook && (
      <Suspense fallback={null}>
        <PermissionsPanel
          resourceType="notebook"
          resourceId={notebook.id}
          resourceName={notebook.title}
          parentFolderId={notebook.folder_id}
          resourceOwnerId={notebook.created_by}
          canEdit={notebook.can_edit}
          onClose={() => setShowPermissions(false)}
        />
      </Suspense>
    )}
    {showShare && notebook && (
      <Suspense fallback={null}>
        <ShareModal
          resourceType="notebook"
          resourceId={notebook.id}
          canShare={notebook.can_share ?? false}
          onClose={() => { setShowShare(false); setEmbedCellId(undefined) }}
          initialTab={embedCellId ? 'embed' : undefined}
          initialCellId={embedCellId}
        />
      </Suspense>
    )}
    </AppShell>
  )
}

const styles: Record<string, React.CSSProperties> = {
  page: {
    flex: 1,
    background: 'var(--bg-primary)',
    display: 'flex',
    flexDirection: 'column',
    overflow: 'hidden',
    minHeight: 0,
  },

  // ── Header ──
  titleInput: {
    fontSize: 30,
    fontWeight: 700,
    color: 'var(--text-primary)',
    background: 'transparent',
    border: 'none',
    borderBottom: '1px solid var(--text-muted)',
    outline: 'none',
    width: '100%',
    fontFamily: 'var(--font-sans)',
    lineHeight: 1.15,
    letterSpacing: '-0.2px',
    padding: '2px 0',
    marginBottom: 2,
  },
  descInput: {
    width: '100%',
    border: 'none',
    outline: 'none',
    fontSize: 13,
    lineHeight: 1.5,
    minHeight: 22,
    color: 'var(--text-muted)',
    background: 'transparent',
    fontFamily: 'var(--font-sans)',
    padding: '1px 0',
  },
  // ── Toolbar ──
  connectorSelect: {
    fontSize: 12,
    fontFamily: 'var(--font-mono)',
    padding: '4px 8px',
    border: '1px solid var(--border)',
    borderRadius: 4,
    background: 'var(--bg-primary)',
    color: 'var(--text-primary)',
    cursor: 'pointer',
    minWidth: 160,
  },
  runAllBtn: {
    padding: '6px 16px',
    background: 'var(--button-primary-bg)',
    color: 'var(--button-primary-text)',
    border: 'none',
    borderRadius: 4,
    fontSize: 13,
    fontWeight: 600,
    cursor: 'pointer',
  },
  schemaBtn: {
    padding: '5px 12px',
    background: 'none',
    color: 'var(--text-secondary)',
    border: '1px solid var(--border)',
    borderRadius: 4,
    fontSize: 12,
    cursor: 'pointer',
  },
  schemaBtnActive: {
    background: 'var(--bg-secondary)',
    border: '1px solid var(--text-muted)',
    color: 'var(--text-primary)',
  },
  dropdown: {
    position: 'absolute' as const,
    top: '100%',
    right: 0,
    marginTop: 4,
    background: 'var(--bg-card)',
    border: '1px solid var(--border)',
    borderRadius: 8,
    boxShadow: 'var(--shadow-md)',
    zIndex: 100,
    minWidth: 180,
    padding: '4px 0',
  },
  dropdownBackdrop: {
    position: 'fixed' as const,
    inset: 0,
    zIndex: 99,
  },
  dropdownItem: {
    display: 'flex',
    alignItems: 'center',
    width: '100%',
    padding: '6px 12px',
    border: 'none',
    background: 'none',
    cursor: 'pointer',
    fontSize: 13,
    color: 'var(--text-primary)',
    textAlign: 'left' as const,
  },
  dropdownItemActive: {
    display: 'flex',
    alignItems: 'center',
    width: '100%',
    padding: '6px 12px',
    border: 'none',
    background: 'var(--bg-secondary)',
    cursor: 'pointer',
    fontSize: 13,
    color: 'var(--accent)',
    textAlign: 'left' as const,
  },
  dropdownSeparator: {
    height: 1,
    background: 'var(--border-light)',
    margin: '4px 0',
  },

  // ── Body / cells area ──
  body: {
    flex: 1,
    display: 'flex',
    flexDirection: 'row',
    overflow: 'hidden',
    minHeight: 0,
  },
  mainColumn: {
    flex: 1,
    display: 'flex',
    flexDirection: 'column',
    overflow: 'hidden',
    minWidth: 0,
  },
  cellsArea: {
    flex: 1,
    overflowY: 'auto',
    padding: '32px 0 80px',
  },
  bodyInner: {
    maxWidth: 1200,
    margin: '0 auto',
    padding: '0 40px',
  },

  // Cells: each cell is its own card, separated by gap
  cells: {
    display: 'flex',
    flexDirection: 'column',
    gap: 12,
  },

  // Cell params bar (above a code cell)
  cellParams: {
    borderBottom: '1px solid var(--border)',
    padding: '4px 16px',
    display: 'flex',
    flexWrap: 'wrap' as const,
    gap: 8,
    alignItems: 'center',
    background: 'var(--bg-secondary)',
  },
  cellParamsLabel: {
    fontSize: 9,
    fontFamily: 'var(--font-mono)',
    fontWeight: 700,
    letterSpacing: '0.1em',
    color: 'var(--text-muted)',
    textTransform: 'uppercase' as const,
  },
  cellParam: {
    display: 'flex',
    alignItems: 'center',
    gap: 4,
  },
  cellParamName: {
    fontFamily: 'var(--font-mono)',
    fontSize: 11,
    color: 'var(--accent)',
  },
  cellParamEq: {
    color: 'var(--text-muted)',
    fontSize: 11,
  },
  cellParamInput: {
    fontSize: 11,
    fontFamily: 'var(--font-mono)',
    background: 'var(--bg-card)',
    border: '1px solid var(--border)',
    borderRadius: 3,
    padding: '1px 5px',
    color: 'var(--text-primary)',
    width: 90,
    outline: 'none',
  },

  // Add cell row
  addRow: {
    display: 'flex',
    gap: 8,
    paddingTop: 12,
  },
  addBtn: {
    padding: '6px 14px',
    border: '1px dashed var(--border)',
    borderRadius: 4,
    background: 'transparent',
    color: 'var(--text-muted)',
    fontSize: 12,
    fontFamily: 'var(--font-mono)',
    cursor: 'pointer',
    transition: 'border-color 0.15s, color 0.15s',
  },
}

const atdStyles: Record<string, React.CSSProperties> = {
  overlay: {
    position: 'fixed',
    inset: 0,
    background: 'var(--bg-overlay)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 1000,
  },
  modal: {
    background: 'var(--bg-card)',
    border: '1px solid var(--border)',
    borderRadius: 4,
    boxShadow: 'var(--shadow-md)',
    width: 360,
    maxWidth: '90vw',
    maxHeight: '60vh',
    display: 'flex',
    flexDirection: 'column',
    overflow: 'hidden',
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: '14px 18px',
    borderBottom: '1px solid var(--border)',
  },
  title: {
    fontSize: 14,
    fontWeight: 700,
    color: 'var(--text-primary)',
  },
  close: {
    background: 'none',
    border: 'none',
    cursor: 'pointer',
    color: 'var(--text-muted)',
    display: 'flex',
    alignItems: 'center',
    padding: '2px 4px',
    borderRadius: 4,
  },
  body: {
    padding: '12px 0',
    overflowY: 'auto',
  },
  empty: {
    padding: '12px 18px',
    fontSize: 13,
    color: 'var(--text-muted)',
    fontStyle: 'italic',
  },
  list: {
    listStyle: 'none',
    margin: 0,
    padding: 0,
  },
  dashItem: {
    display: 'block',
    width: '100%',
    padding: '10px 18px',
    textAlign: 'left',
    background: 'none',
    border: 'none',
    fontSize: 13,
    color: 'var(--text-primary)',
    cursor: 'pointer',
    fontFamily: 'var(--font-sans)',
  },
  toast: {
    position: 'fixed',
    bottom: 24,
    left: '50%',
    transform: 'translateX(-50%)',
    background: 'var(--bg-elevated)',
    border: '1px solid var(--border)',
    borderRadius: 4,
    padding: '10px 20px',
    fontSize: 13,
    color: 'var(--text-primary)',
    boxShadow: 'var(--shadow-md)',
    zIndex: 1100,
    whiteSpace: 'nowrap',
  },
}
