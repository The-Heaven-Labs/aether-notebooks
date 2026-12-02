import { lazy, Suspense, useState, useEffect, useRef, useMemo, useCallback, memo, useId } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Play, Loader2, ChevronUp, ChevronDown, Eye, EyeOff, ChevronRight, Clock, X, SeparatorHorizontal, Copy, Link, Check, LayoutDashboard, Code2, AlignLeft, Server } from 'lucide-react'
import { Compartment, EditorState, type Extension } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { defaultKeymap, historyKeymap, history } from '@codemirror/commands'
import { sql, PostgreSQL, MySQL, StandardSQL } from '@codemirror/lang-sql'
import { autocompletion, completionKeymap, acceptCompletion } from '@codemirror/autocomplete'
import { syntaxHighlighting } from '@codemirror/language'
import { useQuery } from '@tanstack/react-query'
import { OutputRenderer } from './OutputRenderer'
import { connectorSchemaQueryKey, getConnectorSchema } from '../api/schema'
import { buildSqlCompletionSchema } from '../utils/sqlCompletion'
import { ConnectorUnavailableHint } from './ConnectorUnavailableHint'
import { sqlHighlight } from './sqlHighlight'
const MarkdownView = lazy(() => import('./MarkdownCell').then(m => ({ default: m.MarkdownView })))
import type { Cell as APICell, Connector, ExecuteRouting } from '../types'
import type { ChartConfig } from '../charts'
import { normalizeChartConfig } from '../charts/normalizeChartConfig'
import { executableConnectorOptions, connectorOptionLabel, isHiddenSelection } from '../utils/connectors'
import type { NotebookCollab } from './collabRuntime'
import { TOUR_ANCHOR } from '../onboarding/anchors'

// ── Yjs collaboration cache (shared across all cells in a notebook) ───────────

export type { NotebookCollab } from './collabRuntime'
export const collabCache = new Map<string, NotebookCollab>()

/** Non-creating lookup: returns the shared collab entry only if one exists. */
export function peekCollab(notebookId: string): NotebookCollab | undefined {
  return collabCache.get(notebookId)
}

/**
 * Returns the shared collab entry for a notebook, creating the Yjs document
 * and relay provider on first use. Async because the collaboration stack
 * (Yjs + Hocuspocus + y-codemirror) is imported on demand.
 */
export async function getOrCreateCollab(notebookId: string): Promise<NotebookCollab> {
  const existing = collabCache.get(notebookId)
  if (existing) { existing.refCount++; return existing }

  const { createCollab } = await import('./collabRuntime')
  // Another cell may have created the provider while the module loaded.
  const raced = collabCache.get(notebookId)
  if (raced) { raced.refCount++; return raced }
  return createCollab(notebookId, collabCache)
}

export function updateCellFocus(notebookId: string, cellId: string | null) {
  const collab = collabCache.get(notebookId)
  if (!collab?.provider.awareness) return
  collab.provider.awareness.setLocalStateField('focus', {
    cellId,
    scrollTop: null,
    updatedAt: Date.now(),
  })
}

export function updateCellScroll(notebookId: string, scrollTop: number | null) {
  const collab = collabCache.get(notebookId)
  if (!collab?.provider.awareness) return
  const current = collab.provider.awareness.getLocalState()?.focus
  if (current?.scrollTop === scrollTop) return
  collab.provider.awareness.setLocalStateField('focus', {
    cellId: current?.cellId ?? null,
    scrollTop,
    updatedAt: Date.now(),
  })
}

function releaseCollab(notebookId: string) {
  const entry = collabCache.get(notebookId)
  if (!entry) return
  entry.refCount--
  if (entry.refCount <= 0) {
    try { entry.provider.destroy() } catch { /* ignore */ }
    entry.doc.destroy()
    collabCache.delete(notebookId)
  }
}

export function slugify(text: string): string | null {
  if (!text?.trim()) return null
  return text
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\w-]/g, '')
}

export function getFirstHeadingSlug(source: string): string | null {
  const match = source.match(/^#{1,6}\s+(.+)$/m)
  if (!match) return null
  return slugify(match[1])
}

// ── Types ─────────────────────────────────────────────────────────────────────

export interface SaveState {
  saving: boolean
  savedAt: Date | null
  error: string | null
}

interface Props {
  cell: APICell
  connectors: Connector[]
  /** Notebook-level default connector; cells with no connector_id inherit it. */
  notebookConnectorId?: string
  notebookId: string
  onRun: (cellId: string) => void
  onCancel?: (cellId: string) => void
  onDelete: (cellId: string) => void
  onSourceChange: (cellId: string, source: string) => void
  onSave?: (cellId: string, source: string) => void
  onAssignConnector: (cellId: string, connectorId: string) => void
  onClearConnector?: (cellId: string) => void
  onMoveUp?: (cellId: string) => void
  onMoveDown?: (cellId: string) => void
  onSwitchType?: (cellId: string) => void
  onDuplicate?: (cellId: string) => void
  running?: boolean | number
  saveState?: SaveState
  runAt?: Date
  metrics?: { connect_time_ms: number; query_time_ms: number; render_time_ms: number; total_time_ms: number }
  routing?: ExecuteRouting
  onUpdateCellMeta?: (cellId: string, updates: Partial<Pick<APICell, 'source_visible' | 'outputs_hidden' | 'cell_collapsed' | 'slide_break' | 'title' | 'slug' | 'limit'>>) => void
  onChartConfigChange?: (cellId: string, config: ChartConfig) => void
  onViewModeChange?: (cellId: string, viewMode: 'table' | 'chart') => void
  onShowHistory?: (cellId: string) => void
  onFocus?: (cellId: string) => void
  onEditStart?: () => void
  onEditEnd?: () => void
  onAddToDashboard?: (cellId: string) => void
  onEmbed?: (cellId: string) => void
  canShare?: boolean
  focused?: boolean
  index?: number
  paramValues?: Record<string, string>
}

// ── Helper ────────────────────────────────────────────────────────────────────

function fmtTime(date: Date): string {
  const diffSec = Math.floor((Date.now() - date.getTime()) / 1000)
  if (diffSec < 5) return 'just now'
  if (diffSec < 60) return `${diffSec}s ago`
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m ago`
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

/** Tooltip for the "ran on" footer chip: service, warehouse, and CH identity. */
function routingTitle(routing: ExecuteRouting): string {
  const parts = [`Served by ${routing.connector_name}`]
  if (routing.warehouse_name) parts.push(`warehouse: ${routing.warehouse_name}`)
  if (routing.ch_user) parts.push(`identity: ${routing.ch_user}`)
  return parts.join(' · ')
}

// ── CodeEditorView ────────────────────────────────────────────────────────────
// Embeds the full CodeMirror + Yjs editor (behaviour identical to former CodeCell)

// Module-level store for EditorView instances, keyed by cell ID
const editorViews = new Map<string, EditorView>()

/** Move cursor to end of document for a given cell's editor */
export function focusCellEditorEnd(cellId: string) {
  const view = editorViews.get(cellId)
  if (view) {
    const len = view.state.doc.length
    view.dispatch({ selection: { anchor: len, head: len } })
    view.focus()
  }
}

interface CodeEditorProps {
  cell: APICell
  notebookId: string
  onRun: (cellId: string) => void
  onSourceChange: (cellId: string, source: string) => void
  collapsed: boolean
  connector?: Connector
  index?: number
  onEditStart?: () => void
  onEditEnd?: () => void
  readOnly?: boolean
}

function languageExtension(
  cell: APICell,
  connector?: Connector,
  schemaData?: Record<string, readonly string[]>,
): Extension[] {
  // JavaScript cells load their language package on demand (see the editor
  // effect); SQL dialects ship with the editor because every code cell uses
  // one.
  if (cell.language === 'javascript') return []
  // Choose SQL dialect based on connector type
  const connType = connector?.type
  const schema = schemaData
  if (connType === 'clickhouse') return [sql({ dialect: MySQL, schema }), autocompletion()]
  if (connType === 'postgres') return [sql({ dialect: PostgreSQL, schema }), autocompletion()]
  if (connType === 'databricks') return [sql({ dialect: StandardSQL, schema }), autocompletion()]
  // Default: MySQL dialect covers a broad set of keywords including SHOW, TABLES, etc.
  return [sql({ dialect: MySQL, schema }), autocompletion()]
}

function CodeEditorView({ cell, notebookId, onRun, onSourceChange, collapsed, connector, index, onEditStart, onEditEnd, readOnly }: CodeEditorProps) {
  const editorRef = useRef<HTMLDivElement>(null)
  const onRunRef = useRef(onRun)
  const onSourceChangeRef = useRef(onSourceChange)
  const onEditStartRef = useRef(onEditStart)
  const onEditEndRef = useRef(onEditEnd)
  onRunRef.current = onRun
  onSourceChangeRef.current = onSourceChange
  onEditStartRef.current = onEditStart
  onEditEndRef.current = onEditEnd
  const collabCompartment = useRef(new Compartment())
  const languageCompartment = useRef(new Compartment())
  // True only while attachCollab pushes Yjs content into the editor, so the
  // programmatic change is never treated as a user edit (and never autosaved).
  const applyingYjsRef = useRef(false)

  const { data: schemaCatalog } = useQuery({
    queryKey: connectorSchemaQueryKey(connector?.id ?? ''),
    queryFn: () => getConnectorSchema(connector!.id),
    enabled: !!connector && cell.language !== 'javascript',
    staleTime: 5 * 60_000,
  })
  const schemaData = useMemo(() => (schemaCatalog ? buildSqlCompletionSchema(schemaCatalog) : undefined), [schemaCatalog])

  useEffect(() => {
    if (cell.language === 'javascript') return
    const view = editorViews.get(cell.id)
    if (!view) return
    view.dispatch({
      effects: languageCompartment.current.reconfigure(languageExtension(cell, connector, schemaData)),
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [schemaData, connector?.id, cell.language, cell.id])

  useEffect(() => {
    if (!editorRef.current) return

    let cancelled = false
    let acquired = false
    let detachCollab: (() => void) | undefined
    const compartment = collabCompartment.current

    const formatCell = (editorView: EditorView) => {
      const raw = editorView.state.doc.toString()
      void import('sql-formatter').then(({ format }) => {
        // The editor may have been recreated (or the cell unmounted) while
        // the formatter loaded.
        if (editorViews.get(cell.id) !== editorView) return
        try {
          const formatted = format(raw, { language: 'sql', tabWidth: 2 })
          editorView.dispatch({
            changes: { from: 0, to: raw.length, insert: formatted },
          })
        } catch { /* leave as-is */ }
      })
      return true
    }

    const cellKeymap = keymap.of([
      { key: 'Mod-Enter', run: () => { onRunRef.current(cell.id); return true } },
      { key: 'Mod-Shift-f', run: formatCell },
      { key: 'Ctrl-.', run: formatCell },
      {
        key: 'Tab',
        run: (view) => {
          if (acceptCompletion(view)) return true
          const pos = view.state.selection.main.from
          view.dispatch({
            changes: { from: pos, to: view.state.selection.main.to, insert: '  ' },
            selection: { anchor: pos + 2, head: pos + 2 },
          })
          return true
        },
      },
      {
        key: 'Shift-Tab',
        run: (view) => {
          const pos = view.state.selection.main.from
          const line = view.state.doc.lineAt(pos)
          const beforeCursor = view.state.sliceDoc(Math.max(line.from, pos - 2), pos)
          const spaces = beforeCursor.length - beforeCursor.replace(/^ {1,2}/, '').length
          if (spaces > 0) {
            view.dispatch({
              changes: { from: pos - spaces, to: pos, insert: '' },
              selection: { anchor: pos - spaces, head: pos - spaces },
            })
          }
          return true
        },
      },
      ...defaultKeymap,
      ...historyKeymap,
      ...completionKeymap,
    ])

    const view = new EditorView({
      state: EditorState.create({
        doc: cell.source,
        extensions: [
          cellKeymap,
          languageCompartment.current.of(languageExtension(cell, connector)),
          syntaxHighlighting(sqlHighlight),
          EditorView.theme({
            '&': { fontFamily: 'var(--font-mono)', fontSize: '13px' },
            '.cm-content': { padding: '14px 16px', minHeight: '72px' },
            '.cm-line': { lineHeight: '1.65' },
            '.cm-focused': { outline: 'none' },
            '.cm-editor': { background: 'var(--cm-editor-bg)' },
            '.cm-gutters': { display: 'none' },
            // Fix cursor visibility: use text color so it's always visible in any theme
            '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--text-primary)' },
          }),
          history(),
          EditorView.editable.of(!readOnly),
          EditorView.contentAttributes.of({
            'aria-label': cell.title
              ? `SQL editor: ${cell.title}`
              : `SQL editor cell ${index !== undefined ? index + 1 : ''}`,
          }),
          compartment.of([]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged && !applyingYjsRef.current) onSourceChangeRef.current(cell.id, update.state.doc.toString())
            if (update.focusChanged) {
              updateCellFocus(notebookId, update.view.hasFocus ? cell.id : null)
            }
          }),
        ],
      }),
      parent: editorRef.current,
    })
    editorViews.set(cell.id, view)

    // Detect CodeMirror focus/blur for edit mode tracking
    const cmEditor = view.dom
    const handleFocus = () => onEditStartRef.current?.()
    const handleBlur = () => onEditEndRef.current?.()
    cmEditor.addEventListener('focusin', handleFocus)
    cmEditor.addEventListener('focusout', handleBlur)

    // JavaScript cells: load the JS language package on demand instead of
    // shipping it with the SQL editor.
    if (cell.language === 'javascript') {
      void import('@codemirror/lang-javascript').then(({ javascript }) => {
        if (cancelled) return
        view.dispatch({ effects: languageCompartment.current.reconfigure(javascript()) })
      })
    }

    // Collaboration (Yjs + Hocuspocus + y-codemirror) loads on demand; the
    // editor stays usable while it arrives and binds to the shared document
    // once the provider has synced.
    void (async () => {
      const collab = await getOrCreateCollab(notebookId)
      acquired = true
      if (cancelled) { releaseCollab(notebookId); acquired = false; return }
      const { attachCollabToEditor } = await import('./collabRuntime')
      if (cancelled) return
      detachCollab = attachCollabToEditor({
        view,
        compartment,
        collab,
        cellId: cell.id,
        applyingYjsRef,
      })
    })()

    return () => {
      cancelled = true
      editorViews.delete(cell.id)
      cmEditor.removeEventListener('focusin', handleFocus)
      cmEditor.removeEventListener('focusout', handleBlur)
      detachCollab?.()
      view.destroy()
      if (acquired) releaseCollab(notebookId)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cell.id, notebookId, collapsed])

  // Sync external source changes (e.g. from agent update_cell) into Yjs
  const lastSourceRef = useRef(cell.source)
  useEffect(() => {
    if (cell.source !== lastSourceRef.current && cell.source !== undefined) {
      lastSourceRef.current = cell.source
      // Never create a provider here: if none exists the editor mounts later
      // and attachCollab seeds Yjs from the cell source.
      const collab = peekCollab(notebookId)
      if (!collab) return
      const ytext = collab.doc.getText(`cell:${cell.id}`)
      if (ytext.toString() !== cell.source) {
        collab.doc.transact(() => {
          ytext.delete(0, ytext.length)
          ytext.insert(0, cell.source)
        })
      }
    }
  }, [cell.source, cell.id, notebookId])

  return <div ref={editorRef} style={styles.codeEditor} />
}

function generateTitlePlaceholder(source: string, isCode: boolean): string {
  if (!source?.trim()) {
    return isCode ? 'e.g., Monthly active users' : 'e.g., Analysis summary'
  }
  const firstLine = source.trim().split('\n')[0].trim()
  if (!firstLine) {
    return isCode ? 'e.g., Monthly active users' : 'e.g., Analysis summary'
  }
  if (isCode) {
    if (firstLine.length <= 40) return firstLine
    return firstLine.slice(0, 37) + '…'
  } else {
    const cleaned = firstLine.replace(/^#+\s*/, '').trim()
    if (cleaned.length > 0) return cleaned.slice(0, 40)
    return 'e.g., Analysis summary'
  }
}

// ── Cell ──────────────────────────────────────────────────────────────────────

export const Cell = memo(function Cell({
  cell,
  connectors,
  notebookConnectorId,
  notebookId,
  onRun,
  onCancel,
  onDelete,
  onSourceChange,
  onSave,
  onAssignConnector,
  onClearConnector,
  onMoveUp,
  onMoveDown,
  onSwitchType,
  onDuplicate,
  running = false,
  saveState,
  runAt,
  metrics,
  routing,
  onUpdateCellMeta,
  onChartConfigChange,
  onViewModeChange,
  onShowHistory,
  onFocus,
  onEditStart,
  onEditEnd,
  onAddToDashboard,
  onEmbed,
  canShare = true,
  focused = false,
  index,
  paramValues,
}: Props) {
  const [connectorOpen, setConnectorOpen] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [editingTitle, setEditingTitle] = useState(false)
  const [titleDraft, setTitleDraft] = useState(cell.title ?? '')
  const [elapsedSec, setElapsedSec] = useState(0)
  useEffect(() => {
    if (!running) { setElapsedSec(0); return }
    const start = typeof running === 'number' ? running : Date.now()
    setElapsedSec(Math.floor((Date.now() - start) / 1000))
    const id = setInterval(() => setElapsedSec(Math.floor((Date.now() - start) / 1000)), 1000)
    return () => clearInterval(id)
  }, [running])

  const isCode = cell.type === 'code'
  const sourceVisible = cell.source_visible ?? true
  const outputHidden = cell.outputs_hidden ?? false
  const hasOutputs = isCode && cell.outputs.length > 0 && !outputHidden
  const connector = connectors.find((c) => c.id === cell.connector_id)
  // Cells with no connector of their own inherit the notebook-level default.
  // The badge and the editor's SQL dialect/completion use that effective
  // connector; the picker still shows "Inherit from notebook" for the cell.
  const notebookConnector = notebookConnectorId
    ? connectors.find((c) => c.id === notebookConnectorId)
    : undefined
  const inheritedConnector = cell.connector_id ? undefined : notebookConnector
  const effectiveConnector = connector ?? inheritedConnector
  // Execution pickers never list blocked provisioners, and they only list the
  // demo connector when it is this cell's effective connector (or the org has
  // no real connector). A stored reference to a hidden one falls back to
  // "Inherit from notebook" instead of a blank/mismatched select (the
  // reference stays until reassigned). The hint explains the fallback; it is
  // wired via aria-describedby on the select. The hint also needs a known
  // catalog: the page gates loading, so an empty connectors prop means "can't
  // tell" — never "unavailable".
  const executableConnectors = executableConnectorOptions(connectors, cell.connector_id ?? notebookConnectorId)
  const selectedConnectorVisible = cell.connector_id != null && executableConnectors.some((c) => c.id === cell.connector_id)
  const connectorHintId = useId()
  const connectorHidden = connectors.length > 0 && isHiddenSelection(cell.connector_id, executableConnectors)
  const chartConfig = useMemo(() => normalizeChartConfig(cell.metadata?.chart), [cell.metadata?.chart])
  const handleChartConfigChange = useCallback(
    (cfg: ChartConfig) => onChartConfigChange?.(cell.id, cfg),
    [cell.id, onChartConfigChange],
  )
  const viewMode = cell.metadata?.viewMode as 'table' | 'chart' | undefined
  const handleViewModeChange = useCallback(
    (vm: 'table' | 'chart') => onViewModeChange?.(cell.id, vm),
    [cell.id, onViewModeChange],
  )

  // ── Collapsed ───────────────────────────────────────────────────────────────

  if (cell.cell_collapsed) {
    return (
      <div
        id={'cell-' + cell.id}
        style={{
          ...styles.collapsed,
          borderLeft: `1px solid ${isCode ? 'var(--accent)' : 'var(--success)'}`,
        }}>
        <button
          style={styles.expandTrigger}
          onClick={() => onUpdateCellMeta?.(cell.id, { cell_collapsed: false, source_visible: true })}
        >
          <ChevronRight size={11} />
          <span style={styles.cellTypeTag}>{isCode ? 'SQL' : 'MD'}</span>
          <span style={styles.collapsedTitle}>
            {cell.title || generateTitlePlaceholder(cell.source, isCode)}
          </span>
        </button>
      </div>
    )
  }

  // ── Normal ──────────────────────────────────────────────────────────────────

  const hasFooter = Boolean(saveState || runAt || metrics || routing)
  const footer = hasFooter ? (
    <div style={styles.footer}>
      <span role="status" aria-live="polite" style={saveState?.error ? styles.footerError : styles.footerMuted}>
        {saveState?.saving
          ? 'Saving…'
          : saveState?.error
            ? saveState.error
            : saveState?.savedAt
              ? `Saved ${fmtTime(saveState.savedAt)}`
              : ''}
      </span>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        {routing && (
          <span
            style={{ ...styles.footerMuted, display: 'inline-flex', alignItems: 'center', gap: 4 }}
            title={routingTitle(routing)}
          >
            <Server size={10} aria-hidden="true" />
            ran on {routing.connector_name}
            {routing.warehouse_name ? ` · ${routing.warehouse_name}` : ''}
          </span>
        )}
        {metrics && (
          <span
            style={styles.footerMuted}
            title={`Connect: ${metrics.connect_time_ms}ms, Query: ${metrics.query_time_ms}ms, Render: ${metrics.render_time_ms}ms`}
          >
            ⏱ {(metrics.total_time_ms / 1000).toFixed(1)}s
          </span>
        )}
        {runAt && (
          <span style={styles.footerMuted} title={runAt.toLocaleString()}>
            Ran <time dateTime={runAt.toISOString()}>{runAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time> ({fmtTime(runAt)})
          </span>
        )}
      </div>
    </div>
  ) : null

  return (
    <>
      {/* ── Slide break indicator ── */}
      {cell.slide_break && (
        <div style={styles.slideBreakIndicator}>
          <span style={styles.slideBreakLabel}>Joined with previous slide</span>
        </div>
      )}
      <div
        id={'cell-' + cell.id}
        className="aether-cell"
        style={{
          ...styles.cell,
          borderLeft: `1px solid ${isCode ? 'var(--accent)' : 'var(--success)'}`,
          ...(focused ? {
            boxShadow: `0 0 0 1px ${isCode ? 'var(--accent)' : 'var(--success)'}, 0 2px 8px ${isCode ? 'color-mix(in srgb, var(--accent) 15%, transparent)' : 'color-mix(in srgb, var(--success) 15%, transparent)'}`,
          } : {}),
        }}
      onClick={() => { onFocus?.(cell.id); updateCellFocus(notebookId, cell.id) }}
    >
      {/* ── Meta bar ── */}
      <div
        className="aether-cell-meta"
        style={{
          ...styles.metaBar,
          background: isCode ? 'var(--bg-cell-code)' : 'var(--bg-cell-text)',
        }}
      >
        <div className="aether-cell-meta-left" style={styles.metaLeft}>
          {index !== undefined && <span style={styles.cellNumber}>{index + 1}</span>}
          <span style={styles.cellTypeTag}>{isCode ? 'SQL' : 'MD'}</span>

          {running && (
            <>
              <span style={styles.runningBadge}>
                <Loader2 size={10} style={{ animation: 'spin 1s linear infinite', display: 'inline-block' }} />
                Running… {elapsedSec}s
              </span>
              {onCancel && (
                <button
                  style={styles.cancelRunBtn}
                  onClick={(e) => { e.stopPropagation(); onCancel(cell.id) }}
                  title="Cancel query"
                  aria-label="Cancel query"
                >
                  <X size={10} />
                </button>
              )}
            </>
          )}

          {/* Connector: badge → inline select on click */}
          {isCode && (
            connectorOpen ? (
              <>
                <select
                  aria-label="Connector"
                  aria-describedby={connectorHidden ? connectorHintId : undefined}
                  style={styles.connectorSelect}
                  value={selectedConnectorVisible ? cell.connector_id ?? '' : ''}
                  onChange={(e) => {
                    if (e.target.value === '') onClearConnector?.(cell.id)
                    else onAssignConnector(cell.id, e.target.value)
                    setConnectorOpen(false)
                  }}
                  onBlur={() => setConnectorOpen(false)}
                  autoFocus
                >
                  <option value="">Inherit from notebook</option>
                  {executableConnectors.map((c) => (
                    <option key={c.id} value={c.id} disabled={c.can_use === false}>
                      {connectorOptionLabel(c)}
                    </option>
                  ))}
                </select>
                {connectorHidden && <ConnectorUnavailableHint id={connectorHintId} />}
              </>
            ) : (
              <button
                style={styles.connectorBadge}
                onClick={(e) => { e.stopPropagation(); setConnectorOpen(true) }}
                title={inheritedConnector ? 'Inherited from notebook — click to override' : 'Click to change connector'}
              >
                {effectiveConnector?.name ?? 'Select connector'}
              </button>
            )
          )}

          {/* LIMIT selector for code cells */}
          {isCode && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span style={{ fontSize: 11, fontFamily: 'var(--font-mono)', color: 'var(--text-muted)' }}>Row limit:</span>
              <select
                style={styles.limitSelect}
                value={cell.limit == null ? 'null' : String(cell.limit)}
                onChange={(e) => {
                  const val = e.target.value
                  onUpdateCellMeta?.(cell.id, { limit: val === 'null' ? null : parseInt(val) })
                }}
                onClick={(e) => e.stopPropagation()}
              >
                <option value="null">Unlimited</option>
                {cell.limit != null && !['1000', '100', '10'].includes(String(cell.limit)) && (
                  <option value={String(cell.limit)}>LIMIT {cell.limit}</option>
                )}
                <option value="1000">LIMIT 1000</option>
                <option value="100">LIMIT 100</option>
                <option value="10">LIMIT 10</option>
              </select>
            </span>
          )}

          {/* Title */}
          {editingTitle ? (
            <input
              style={styles.titleInput}
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={() => {
                setEditingTitle(false)
                if (titleDraft !== (cell.title ?? '')) {
                  onUpdateCellMeta?.(cell.id, { title: titleDraft })
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                if (e.key === 'Escape') { setTitleDraft(cell.title ?? ''); setEditingTitle(false) }
              }}
              onClick={(e) => e.stopPropagation()}
              autoFocus
            />
          ) : cell.title ? (
            <div
              style={styles.titleRendered}
              role="button"
              tabIndex={0}
              aria-label="Edit cell title"
              onClick={(e) => { e.stopPropagation(); setTitleDraft(cell.title ?? ''); setEditingTitle(true) }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  e.stopPropagation()
                  setTitleDraft(cell.title ?? '')
                  setEditingTitle(true)
                }
              }}
              title="Click to edit title (supports markdown)"
            >
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{cell.title}</ReactMarkdown>
            </div>
          ) : (
            <input
              style={styles.titleInput}
              value={cell.title ?? ''}
              onFocus={(e) => { setTitleDraft(e.target.value); setEditingTitle(true) }}
              onChange={() => {}}
              onClick={(e) => e.stopPropagation()}
              placeholder={generateTitlePlaceholder(cell.source, isCode)}
            />
          )}
        </div>

        {/* Hover toolbar */}
        <div className="aether-cell-actions" style={styles.actions} role="toolbar" aria-label="Cell actions">
          {isCode && (() => {
            // A provisioner-only org shows the "select a connector" state: the
            // only connectors left are hidden from execution pickers.
            const hasConnector = !!(cell.connector_id || executableConnectors.length > 0)
            return (
              <button
                style={{ ...styles.actionBtn, opacity: hasConnector ? 1 : 0.4 }}
                onClick={(e) => { e.stopPropagation(); onRun(cell.id) }}
                disabled={!!running}
                title={hasConnector ? 'Run (Ctrl+Enter)' : 'Select a connector first'}
                aria-label="Run cell (Ctrl+Enter)"
                data-tour={TOUR_ANCHOR.notebook.run}
              >
                {running
                  ? <Loader2 size={11} style={{ animation: 'spin 1s linear infinite' }} />
                  : <Play size={11} />
                }
              </button>
            )
          })()}
          {isCode && (
            <button
              style={styles.actionBtn}
              onClick={() => {
                const edView = editorViews.get(cell.id)
                if (edView) {
                  const raw = edView.state.doc.toString()
                  const lang = cell.language === 'javascript' ? 'postgresql' : 'sql'
                  void import('sql-formatter').then(({ format }) => {
                    if (editorViews.get(cell.id) !== edView) return
                    try {
                      const formatted = format(raw, { language: lang, tabWidth: 2 })
                      edView.dispatch({ changes: { from: 0, to: raw.length, insert: formatted } })
                    } catch { /* leave as-is */ }
                  })
                }
              }}
              title="Format SQL (Ctrl+Shift+F / Ctrl+.)"
              aria-label="Format SQL"
            >
              <AlignLeft size={11} />
            </button>
          )}
          <button style={styles.actionBtn} onClick={() => onSwitchType?.(cell.id)} title={isCode ? 'Convert to Markdown cell' : 'Convert to SQL cell'} aria-label={isCode ? 'Convert to Markdown cell' : 'Convert to SQL cell'}>
            {isCode ? 'MD' : 'SQL'}
          </button>
          {onMoveUp && <button style={styles.actionBtn} onClick={() => onMoveUp(cell.id)} aria-label="Move cell up"><ChevronUp size={11} /></button>}
          {onMoveDown && <button style={styles.actionBtn} onClick={() => onMoveDown(cell.id)} aria-label="Move cell down"><ChevronDown size={11} /></button>}
          {onDuplicate && (
            <button style={styles.actionBtn} onClick={() => onDuplicate(cell.id)} title="Duplicate cell" aria-label="Duplicate cell">
              <Copy size={12} />
            </button>
          )}
          {(() => {
            if (index === undefined) return null
            const idx = index + 1
            const titleSlug = cell.slug ?? slugify(cell.title ?? '')
            const mdSlug = getFirstHeadingSlug(cell.source)
            const baseSlug = isCode ? (titleSlug ?? `cell-${idx}`) : (mdSlug ?? titleSlug ?? `cell-${idx}`)
            const anchorSlug = `cell-${idx}-${baseSlug}`
            if (copiedId === cell.id) {
              return (
                <span style={styles.copiedBadge}>
                  <Check size={10} />
                  Copied!
                </span>
              )
            }
            return (
              <button
                style={styles.actionBtn}
                onClick={(e) => {
                  e.stopPropagation()
                  const url = `${window.location.origin}/notebooks/${notebookId}#${anchorSlug}`
                  navigator.clipboard.writeText(url)
                  setCopiedId(cell.id)
                  setTimeout(() => setCopiedId(null), 2000)
                }}
                title="Copy link to cell"
                aria-label="Copy link to cell"
              >
                <Link size={11} />
              </button>
            )
          })()}
          <button
            style={styles.actionBtn}
            onClick={() => onUpdateCellMeta?.(cell.id, { source_visible: !sourceVisible })}
            title={sourceVisible ? 'Hide source' : 'Show source'}
            aria-label={sourceVisible ? 'Hide source' : 'Show source'}
          >
            {sourceVisible ? <EyeOff size={11} /> : <Eye size={11} />}
          </button>
          {isCode && (
            <button
              style={styles.actionBtn}
              onClick={() => onUpdateCellMeta?.(cell.id, { outputs_hidden: !outputHidden })}
              title={outputHidden ? 'Show output' : 'Hide output'}
              aria-label={outputHidden ? 'Show output' : 'Hide output'}
            >
              {outputHidden ? <EyeOff size={11} /> : <Eye size={11} />}
            </button>
          )}
          <button
            style={styles.actionBtn}
            onClick={() => onUpdateCellMeta?.(cell.id, { cell_collapsed: true })}
            title="Collapse"
            aria-label="Collapse cell"
          >
            <ChevronRight size={11} />
          </button>
          <button style={styles.actionBtn} onClick={() => onShowHistory?.(cell.id)} title="History" aria-label="Cell history">
            <Clock size={11} />
          </button>
            {onEmbed && canShare !== false && (
              <button
                style={styles.actionBtn}
                onClick={(e) => { e.stopPropagation(); onEmbed(cell.id) }}
                title="Embed this cell"
                aria-label="Embed this cell"
              >
                <Code2 size={11} />
              </button>
            )}
          {onAddToDashboard && (
            <button
              style={styles.actionBtn}
              onClick={(e) => { e.stopPropagation(); onAddToDashboard(cell.id) }}
              title="Add to dashboard"
              aria-label="Add to dashboard"
            >
              <LayoutDashboard size={11} />
            </button>
          )}
          <button
            type="button"
            title={cell.slide_break
              ? 'Joined with previous slide. Click to unmerge and start a new slide here.'
              : 'By default each cell starts a new slide. Click to merge this cell with the previous slide.'}
            aria-label={cell.slide_break
              ? 'Unmerge from previous slide (start a new slide here)'
              : 'Merge with previous slide'}
            style={{ ...styles.actionBtn, color: cell.slide_break ? 'var(--accent)' : 'var(--text-muted)' }}
            onClick={() => onUpdateCellMeta?.(cell.id, { slide_break: !cell.slide_break })}
          >
            {cell.slide_break ? <Link size={13} /> : <SeparatorHorizontal size={13} />}
          </button>
          <button
            style={{ ...styles.actionBtn, ...styles.actionBtnDelete }}
            onClick={(e) => { e.stopPropagation(); onDelete(cell.id) }}
            title="Delete"
            aria-label="Delete cell"
          >
            <X size={11} />
          </button>
        </div>
      </div>

      {/* ── Editor ── */}
      {sourceVisible && (
        isCode
          ? <CodeEditorView
              cell={cell}
              notebookId={notebookId}
              onRun={onRun}
              onSourceChange={onSourceChange}
              collapsed={false}
              connector={effectiveConnector}
              index={index}
              onEditStart={onEditStart}
              onEditEnd={onEditEnd}
              readOnly={!onSave}
            />
          : <Suspense fallback={null}><MarkdownView cell={cell} notebookId={notebookId} onSourceChange={onSourceChange} onSave={onSave} onEditStart={onEditStart} onEditEnd={onEditEnd} paramValues={paramValues} /></Suspense>
      )}

      {/* ── Output + footer ── */}
      {/* One plain wrapper, not a styled box: the tour's output step is about
          the rows *and* the timing, and the timing lives in the footer. Both
          children keep their own borders so the cell's geometry is unchanged. */}
      {(hasOutputs || hasFooter) && (
        <div data-tour={hasOutputs ? TOUR_ANCHOR.notebook.output : undefined}>
          {hasOutputs && (
            <div style={styles.outputWrap}>
              <OutputRenderer
                outputs={cell.outputs}
                cellId={cell.id ?? undefined}
                chartConfig={chartConfig}
                onChartConfigChange={handleChartConfigChange}
                viewMode={viewMode}
                onViewModeChange={handleViewModeChange}
              />
            </div>
          )}
          {footer}
        </div>
      )}
    </div>
    </>
  )
})

// ── Styles ────────────────────────────────────────────────────────────────────

const styles: Record<string, React.CSSProperties> = {
  // Cell container — full card with border
  cell: {
    background: 'var(--bg-card)',
    border: '1px solid var(--border)',
    borderRadius: 4,
    overflow: 'hidden',
  },

  // Meta bar
  metaBar: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: '6px 16px',
    gap: 8,
    minHeight: 32,
  },
  metaLeft: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  cellNumber: {
    fontSize: 10,
    fontFamily: 'var(--font-mono)',
    fontWeight: 700,
    color: 'var(--text-muted)',
    flexShrink: 0,
    userSelect: 'none',
    marginRight: 6,
  },
  cellTypeTag: {
    fontSize: 10,
    fontFamily: 'var(--font-mono)',
    fontWeight: 700,
    letterSpacing: '0.08em',
    color: 'var(--text-muted)',
    textTransform: 'uppercase' as const,
    flexShrink: 0,
    userSelect: 'none',
  },
  runningBadge: {
    fontSize: 10,
    fontFamily: 'var(--font-mono)',
    color: 'var(--accent)',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    flexShrink: 0,
  },
  cancelRunBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: '1px 4px',
    fontSize: 10,
    fontFamily: 'var(--font-mono)',
    fontWeight: 600,
    color: 'var(--error)',
    background: 'none',
    border: '1px solid var(--error)',
    borderRadius: 3,
    cursor: 'pointer',
    lineHeight: 1,
    flexShrink: 0,
  },
  connectorBadge: {
    fontSize: 11,
    fontFamily: 'var(--font-mono)',
    color: 'var(--text-muted)',
    background: 'none',
    border: 'none',
    padding: 0,
    cursor: 'pointer',
    flexShrink: 0,
  },
  connectorSelect: {
    fontSize: 11,
    fontFamily: 'var(--font-mono)',
    color: 'var(--text-secondary)',
    border: '1px solid var(--border)',
    borderRadius: 3,
    padding: '1px 4px',
    background: 'var(--bg-card)',
    outline: 'none',
  },
  limitSelect: {
    fontSize: 11,
    fontFamily: 'var(--font-mono)',
    color: 'var(--text-muted)',
    border: '1px solid var(--border)',
    borderRadius: 3,
    padding: '1px 4px',
    background: 'var(--bg-card)',
    outline: 'none',
  },
  titleInput: {
    flex: 1,
    border: 'none',
    outline: 'none',
    fontSize: 12,
    fontWeight: 500,
    color: 'var(--text-primary)',
    background: 'transparent',
    fontFamily: 'var(--font-sans)',
    minWidth: 0,
    caretColor: 'var(--text-primary)',
  },
  titleRendered: {
    flex: 1,
    fontSize: 12,
    fontWeight: 500,
    color: 'var(--text-primary)',
    fontFamily: 'var(--font-sans)',
    minWidth: 0,
    cursor: 'pointer',
    lineHeight: 1.4,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap' as const,
  },

  // Hover toolbar
  actions: {
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    transition: 'opacity 0.12s',
    // Shrinkable so the toolbar can wrap on narrow screens instead of
    // overflowing the meta bar.
    flexShrink: 1,
    minWidth: 0,
  },
  actionBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: '3px 6px',
    fontSize: 10,
    fontFamily: 'var(--font-mono)',
    fontWeight: 600,
    color: 'var(--text-muted)',
    background: 'none',
    border: 'none',
    borderRadius: 3,
    cursor: 'pointer',
    lineHeight: 1,
  },
  actionBtnDelete: {
    color: 'var(--error)',
  },
  copiedBadge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 3,
    padding: '3px 6px',
    fontSize: 10,
    fontFamily: 'var(--font-mono)',
    fontWeight: 600,
    color: 'var(--success)',
    background: 'var(--success-light)',
    border: '1px solid var(--success)',
    borderRadius: 3,
    whiteSpace: 'nowrap',
  },
  timing: {
    display: 'inline-flex',
    alignItems: 'center',
    padding: '3px 6px',
    fontSize: 10,
    fontFamily: 'var(--font-mono)',
    fontWeight: 600,
    color: 'var(--text-muted)',
    whiteSpace: 'nowrap',
  },

  // Code editor area
  codeEditor: {
    borderTop: '1px solid var(--border-light)',
    borderBottom: '1px solid var(--border-light)',
  },

  // Output
  outputWrap: {
    borderTop: '1px solid var(--border-light)',
  },

  // Footer
  footer: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: '3px 16px',
    minHeight: 20,
  },
  footerMuted: {
    fontSize: 10,
    fontFamily: 'var(--font-mono)',
    color: 'var(--text-muted)',
  },
  footerError: {
    fontSize: 10,
    fontFamily: 'var(--font-mono)',
    color: 'var(--error-full)',
  },

  // Collapsed
  collapsed: {
    background: 'var(--bg-card)',
    border: '1px solid var(--border)',
    borderRadius: 4,
    padding: '4px 16px',
  },
  expandTrigger: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    background: 'none',
    border: 'none',
    cursor: 'pointer',
    padding: '2px 0',
    color: 'var(--text-muted)',
  },
  collapsedTitle: {
    fontSize: 12,
    fontFamily: 'var(--font-sans)',
    color: 'var(--text-muted)',
    fontStyle: 'italic',
  },

  // Slide break indicator
  slideBreakIndicator: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: '4px 0',
    position: 'relative' as const,
  },
  slideBreakLabel: {
    fontSize: 9,
    fontFamily: 'var(--font-mono)',
    fontWeight: 700,
    letterSpacing: '0.1em',
    textTransform: 'uppercase' as const,
    color: 'var(--accent)',
    background: 'var(--bg-primary)',
    padding: '0 12px',
    position: 'relative' as const,
    zIndex: 1,
  },
}
