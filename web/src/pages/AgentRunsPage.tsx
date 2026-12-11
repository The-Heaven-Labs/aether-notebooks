import type React from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Activity, CheckCircle2, Loader2, RefreshCw, Square } from 'lucide-react'
import { api } from '../api/client'
import { AppShell } from '../components/AppShell'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { EmptyState } from '../components/EmptyState'
import { ErrorBanner } from '../components/ErrorBanner'
import { SectionHeader } from '../components/SectionHeader'
import { StyledTable, rowStyle, cellStyle } from '../components/StyledTable'
import { useAuth } from '../hooks/useAuth'
import { formatTokens } from '../utils/agentStats'
import { formatElapsed } from '../utils/formatElapsed'
import { formatRelativeTime } from '../utils/formatRelativeTime'
import type {
  AgentRun,
  AgentRunBulkStopResponse,
  AgentRunsResponse,
  AgentRunStopResponse,
} from '../types/agentRun'
import './AgentRunsPage.css'

const STATE_LABEL: Record<AgentRun['state'], string> = {
  running: 'Running',
  waiting_confirmation: 'Awaiting approval',
  waiting_answer: 'Awaiting answer',
  cancelling: 'Stopping',
}

const STATE_COLOR: Record<AgentRun['state'], string> = {
  running: 'var(--success)',
  waiting_confirmation: 'var(--warning-text)',
  waiting_answer: 'var(--warning-text)',
  cancelling: 'var(--text-muted)',
}

/** The agent a filter was selected for; the label survives polls where the
 * agent's run has already ended, so the select never goes blank while a filter
 * is still hiding rows. */
interface AgentFilter {
  id: string
  name: string
}

/**
 * Instance-wide view of the agent turns that are executing right now.
 *
 * Organized around stopping a runaway turn, not around reading it: the
 * endpoint it consumes carries identifiers, counts and token totals only, so
 * this page cannot render message or tool content by construction.
 *
 * The desktop row is deliberately narrow — state, run, agent, user, elapsed,
 * tokens, action — because the sidebar leaves roughly 1000px at the 1280
 * breakpoint. Notebook, model, turns and last activity ride as sublines instead
 * of competing for their own columns.
 */
export function AgentRunsPage() {
  const { user } = useAuth()
  const qc = useQueryClient()
  const isPlatformAdmin = localStorage.getItem('aether_is_platform_admin') === 'true'
  const isAdmin = user?.role === 'admin' || isPlatformAdmin
  // The row is measured against the space it actually has (the sidebar can be
  // expanded or collapsed), not the viewport: seven columns need ~980px, and
  // below that each run becomes a card instead of a horizontally scrolling row.
  const contentRef = useRef<HTMLDivElement>(null)
  const [availableWidth, setAvailableWidth] = useState(0)
  const isNarrow = availableWidth > 0 && availableWidth < 980

  const [stateFilter, setStateFilter] = useState('')
  const [agentFilter, setAgentFilter] = useState<AgentFilter | null>(null)
  const [orgFilter, setOrgFilter] = useState('')
  const [target, setTarget] = useState<AgentRun | null>(null)
  // Selection is keyed by session (the unit the stop endpoint targets) and is
  // pruned against the live rows below, so a run that ends between polls
  // cannot be acted on by a stale checkbox.
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [bulkTarget, setBulkTarget] = useState<string[] | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  // Render must stay pure: elapsed durations are derived from this ticking
  // snapshot instead of calling Date.now() inline.
  const [now, setNow] = useState(Date.now)

  useEffect(() => {
    document.title = 'Live agent runs — Aether Notebooks'
  }, [])

  // jsdom has no ResizeObserver; the table (its default) is what the unit tests
  // exercise, so leave the width at 0 there.
  useEffect(() => {
    const el = contentRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0
      setAvailableWidth(width)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  // Keeps "running for", "last activity" and the refresh age honest between
  // the 3s polls.
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [])

  const { data, isLoading, isFetching, error, refetch, dataUpdatedAt } = useQuery({
    queryKey: ['admin-agent-runs'],
    queryFn: () => api.get<AgentRunsResponse>('/api/v1/admin/agent-runs'),
    // Non-admins get the access notice instead: never fire a request the
    // server is guaranteed to reject.
    enabled: isAdmin,
    refetchInterval: 3000,
    staleTime: 0,
    refetchIntervalInBackground: false,
  })

  const stopRun = useMutation({
    mutationFn: (run: AgentRun) =>
      api.post<AgentRunStopResponse>(`/api/v1/admin/agent-runs/${run.session_id}/stop`),
    onSuccess: (res) => {
      setNotice(res.state === 'cancelling'
        ? 'Stop requested. The run stops at its next checkpoint.'
        : 'The run was already finished.')
      setTarget(null)
      qc.invalidateQueries({ queryKey: ['admin-agent-runs'] })
    },
    onError: (e: Error) => {
      setNotice(`Stop failed: ${e.message}`)
      setTarget(null)
    },
  })

  // One request for the whole batch: each single stop re-lists the run
  // registry, so a client-side loop would repeat that scan per selected row.
  // The server reports per-session outcomes, so a partial failure is visible
  // instead of hidden behind one error.
  const bulkStop = useMutation({
    mutationFn: (sessionIds: string[]) =>
      api.post<AgentRunBulkStopResponse>('/api/v1/admin/agent-runs/stop', { session_ids: sessionIds }),
    onSuccess: (res) => {
      const failed = res.results.filter((result) => result.error).length
      const total = res.stopped + failed
      setNotice(
        failed === 0
          ? `Stop requested for ${res.stopped} ${res.stopped === 1 ? 'run' : 'runs'}. Each stops at its next checkpoint.`
          : `Stop requested for ${res.stopped} of ${total} runs; ${failed} could not be stopped.`,
      )
      setBulkTarget(null)
      setSelected(new Set())
      qc.invalidateQueries({ queryKey: ['admin-agent-runs'] })
    },
    onError: (e: Error) => {
      setNotice(`Bulk stop failed: ${e.message}`)
      setBulkTarget(null)
    },
  })

  const runs = useMemo(() => data?.runs ?? [], [data])

  const agents = useMemo(() => {
    const seen = new Map<string, string>()
    for (const run of runs) seen.set(run.agent_id, run.agent_name)
    return [...seen.entries()].sort((a, b) => a[1].localeCompare(b[1]))
  }, [runs])

  const orgs = useMemo(() => {
    const seen = new Map<string, string>()
    for (const run of runs) seen.set(run.org_id, run.org_name)
    return [...seen.entries()].sort((a, b) => a[1].localeCompare(b[1]))
  }, [runs])

  // A selected agent whose run ended keeps its option (with the remembered
  // name) so the active filter stays visible instead of silently emptying the
  // table behind a blank-looking select.
  const agentOptions = useMemo(() => {
    if (!agentFilter || agents.some(([id]) => id === agentFilter.id)) return agents
    return [[agentFilter.id, agentFilter.name] as [string, string], ...agents]
  }, [agents, agentFilter])

  const visible = runs.filter((run) =>
    (!stateFilter || run.state === stateFilter) &&
    (!agentFilter || run.agent_id === agentFilter.id) &&
    (!orgFilter || run.org_id === orgFilter),
  )
  const hasFilters = stateFilter !== '' || agentFilter !== null || orgFilter !== ''

  // Only visible runs that can still be stopped take part in a selection. A
  // run already in "cancelling" has a stop in flight; re-selecting it would
  // let one click claim to stop something that is already stopping.
  const visibleStoppable = useMemo(
    () => visible.filter((run) => run.state !== 'cancelling'),
    [visible],
  )
  const selectedIds = useMemo(() => {
    const ids = new Set<string>()
    for (const run of visibleStoppable) {
      if (selected.has(run.session_id)) ids.add(run.session_id)
    }
    return ids
  }, [selected, visibleStoppable])
  const allVisibleSelected = visibleStoppable.length > 0 && selectedIds.size === visibleStoppable.length

  const toggleSelected = (sessionId: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(sessionId)) next.delete(sessionId)
      else next.add(sessionId)
      return next
    })
  }

  // Select-all follows the filters: it acts on the rows the admin can see, and
  // selecting again clears exactly those.
  const toggleAllVisible = () => {
    setSelected((prev) => {
      const next = new Set(prev)
      for (const run of visibleStoppable) {
        if (allVisibleSelected) next.delete(run.session_id)
        else next.add(run.session_id)
      }
      return next
    })
  }

  if (!isAdmin) {
    return (
      <AppShell>
        <div style={styles.content}>
          <EmptyState
            title="Admin access required"
            text="Live agent runs are visible to organization and platform admins."
          />
        </div>
      </AppShell>
    )
  }

  const clearFilters = () => {
    setStateFilter('')
    setAgentFilter(null)
    setOrgFilter('')
  }

  const awaiting = runs.filter((run) => run.state === 'waiting_confirmation' || run.state === 'waiting_answer').length
  const longest = runs.reduce((max, run) => Math.max(max, now - new Date(run.started_at).getTime()), 0)
  const tokensInFlight = runs.reduce((sum, run) => sum + run.tokens.input + run.tokens.output, 0)
  const updatedLabel = dataUpdatedAt
    ? formatRelativeTime(new Date(dataUpdatedAt).toISOString(), now)
    : '—'

  const kpis = [
    { label: 'Active runs', value: String(runs.length), tone: undefined },
    { label: 'Awaiting input', value: String(awaiting), tone: awaiting > 0 ? 'var(--warning-text)' : undefined },
    { label: 'Longest run', value: runs.length ? formatElapsed(longest) : '—', tone: undefined },
    { label: 'Tokens in flight', value: formatTokens(tokensInFlight), tone: undefined },
  ]

  // Dense rows: the default 16px cell gutter costs 32px per column, which is
  // what pushed the elapsed subline into an ellipsis at the 1280 breakpoint.
  const runCell: React.CSSProperties = { ...cellStyle, padding: '10px 12px' }

  const sessionLabel = (run: AgentRun) => run.session_title || `Session ${run.session_id.slice(0, 8)}`

  // The notebook is the one object an admin can jump into to understand what a
  // run is doing; keep it a real link so it can be middle-clicked or copied,
  // and fall back to plain text when the run has no notebook.
  const notebookLink = (run: AgentRun) =>
    run.notebook_id ? (
      <Link
        to={`/notebooks/${run.notebook_id}`}
        className="agent-run-notebook-link"
        title={`Open ${run.notebook_title || 'notebook'}`}
      >
        {run.notebook_title || 'Untitled notebook'}
      </Link>
    ) : (
      'No notebook'
    )
  const runningFor = (run: AgentRun) => formatElapsed(now - new Date(run.started_at).getTime())
  const lastActivity = (run: AgentRun) => formatRelativeTime(run.last_activity_at, now)
  const tokenTitle = (run: AgentRun) =>
    `cache ${formatTokens(run.tokens.cache_read)} · reasoning ${formatTokens(run.tokens.reasoning)} · subagents ${formatTokens(run.tokens.subagent_input + run.tokens.subagent_output)}`

  const stopButton = (run: AgentRun) => {
    const stopping = run.state === 'cancelling' || (stopRun.isPending && target?.run_id === run.run_id)
    return (
      <button
        type="button"
        className="agent-run-stop"
        style={styles.stopButton}
        aria-label="Stop run"
        title={`Stop the run for ${sessionLabel(run)}`}
        onClick={() => setTarget(run)}
        disabled={stopping}
      >
        <Square size={10} aria-hidden="true" />
        {stopping ? 'Stopping…' : 'Stop'}
      </button>
    )
  }

  return (
    <AppShell>
      <div ref={contentRef} style={styles.content}>
        <SectionHeader
          title="Live agent runs"
          subtitle="What agents are executing right now. Stop a run without seeing its content."
          stack={isNarrow}
        >
          <div style={styles.liveBar}>
            <span className="live-dot" aria-hidden="true" />
            <span style={styles.liveText}>
              {isFetching ? 'Refreshing…' : `Live · updated ${updatedLabel}`}
            </span>
            <button
              type="button"
              style={styles.refreshButton}
              aria-label="Refresh live runs"
              title="Refresh now"
              onClick={() => refetch()}
            >
              <RefreshCw size={12} style={isFetching ? { animation: 'spin 1s linear infinite' } : undefined} />
            </button>
          </div>
        </SectionHeader>

        {notice && (
          <div style={styles.notice} role="status">
            <CheckCircle2 size={14} style={{ color: 'var(--success)', flexShrink: 0 }} aria-hidden="true" />
            <span style={{ flex: 1 }}>{notice}</span>
            <button type="button" style={styles.noticeDismiss} onClick={() => setNotice(null)}>Dismiss</button>
          </div>
        )}

        {error && <ErrorBanner message={`Failed to load runs: ${(error as Error).message}`} />}

        <div style={styles.filterBar}>
          <select
            aria-label="Filter by state"
            style={styles.control}
            value={stateFilter}
            onChange={(e) => setStateFilter(e.target.value)}
          >
            <option value="">All states</option>
            {Object.entries(STATE_LABEL).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
          <select
            aria-label="Filter by agent"
            style={styles.control}
            value={agentFilter?.id ?? ''}
            onChange={(e) => {
              const id = e.target.value
              if (!id) {
                setAgentFilter(null)
                return
              }
              const known = runs.find((run) => run.agent_id === id)
              setAgentFilter({ id, name: known?.agent_name ?? id })
            }}
          >
            <option value="">All agents</option>
            {agentOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
          {isPlatformAdmin && orgs.length > 0 && (
            <select
              aria-label="Filter by org"
              style={styles.control}
              value={orgFilter}
              onChange={(e) => setOrgFilter(e.target.value)}
            >
              <option value="">All orgs</option>
              {orgs.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
          )}
          {hasFilters && (
            <button type="button" style={styles.clearButton} onClick={clearFilters}>
              Clear filters
            </button>
          )}
        </div>

        {selectedIds.size > 0 && (
          <div style={styles.bulkBar} role="region" aria-label="Selected runs">
            <span style={styles.bulkCount}>
              {selectedIds.size} {selectedIds.size === 1 ? 'run' : 'runs'} selected
            </span>
            <button
              type="button"
              style={styles.bulkStop}
              onClick={() => setBulkTarget([...selectedIds])}
              disabled={bulkStop.isPending}
            >
              <Square size={10} aria-hidden="true" />
              Stop {selectedIds.size} selected
            </button>
            <button type="button" style={styles.bulkClear} onClick={() => setSelected(new Set())}>
              Clear selection
            </button>
          </div>
        )}

        <div style={{
          ...styles.kpis,
          gridTemplateColumns: isNarrow ? 'repeat(2, minmax(0, 1fr))' : 'repeat(auto-fit, minmax(160px, 1fr))',
        }}>
          {kpis.map((kpi) => (
            <div key={kpi.label} style={styles.kpi}>
              <div style={{ ...styles.kpiValue, color: kpi.tone }}>{isLoading ? '…' : kpi.value}</div>
              <div style={styles.kpiLabel}>{kpi.label}</div>
            </div>
          ))}
        </div>

        {isLoading && !data && (
          <div style={styles.loading}>
            <Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} aria-hidden="true" />
            Loading live runs…
          </div>
        )}

        {!isLoading && visible.length === 0 && !error && (
          hasFilters ? (
            <EmptyState
              icon={<Activity size={22} />}
              title="No runs match the selected filters"
              text="Clear the state, agent, or org filter to see every active run."
            />
          ) : (
            <EmptyState
              icon={<Activity size={22} />}
              title="No agent runs are active"
              text="Runs appear here as soon as an agent starts working."
            />
          )
        )}

        {visible.length > 0 && isNarrow && (
          <div style={styles.cards}>
            {visible.map((run) => (
              <div key={run.run_id} style={styles.card}>
                <div style={styles.cardTop}>
                  <div style={styles.cardTitleRow}>
                    <input
                      type="checkbox"
                      aria-label={`Select run ${sessionLabel(run)}`}
                      checked={selectedIds.has(run.session_id)}
                      disabled={run.state === 'cancelling'}
                      onChange={() => toggleSelected(run.session_id)}
                      style={styles.selectBox}
                    />
                    <span style={styles.state}>
                      <span style={{ ...styles.dot, background: STATE_COLOR[run.state] }} aria-hidden="true" />
                      <span style={{ color: STATE_COLOR[run.state] }}>{STATE_LABEL[run.state]}</span>
                    </span>
                    <span style={styles.cardTitle} title={sessionLabel(run)}>{sessionLabel(run)}</span>
                  </div>
                  {stopButton(run)}
                </div>
                <div style={{ ...styles.sub, marginTop: -4 }}>{notebookLink(run)}</div>
                <dl style={styles.cardFields}>
                  <div style={styles.cardField}>
                    <dt style={styles.cardLabel}>Agent</dt>
                    <dd style={styles.cardValue}>
                      {run.agent_name}
                      {run.model_name && <span style={styles.muted}> · {run.model_name}</span>}
                    </dd>
                  </div>
                  <div style={styles.cardField}>
                    <dt style={styles.cardLabel}>User</dt>
                    <dd style={styles.cardValue}>
                      {run.user_email}
                      {isPlatformAdmin && <span style={styles.muted}> · {run.org_name}</span>}
                    </dd>
                  </div>
                  <div style={styles.cardField}>
                    <dt style={styles.cardLabel}>Running for</dt>
                    <dd style={styles.cardValue}>
                      {runningFor(run)}
                      <span style={styles.muted}> · {run.current_turn}/{run.max_turns} turns</span>
                    </dd>
                  </div>
                  <div style={styles.cardField}>
                    <dt style={styles.cardLabel}>Tokens</dt>
                    <dd style={styles.cardValue} title={tokenTitle(run)}>
                      {formatTokens(run.tokens.input)} in · {formatTokens(run.tokens.output)} out
                    </dd>
                  </div>
                  <div style={styles.cardField}>
                    <dt style={styles.cardLabel}>Last activity</dt>
                    <dd style={styles.cardValue}>{lastActivity(run) || '—'}</dd>
                  </div>
                </dl>
              </div>
            ))}
          </div>
        )}

        {visible.length > 0 && !isNarrow && (
          <StyledTable
            headers={[
              <input
                key="select-all"
                type="checkbox"
                aria-label={allVisibleSelected ? 'Deselect all visible runs' : 'Select all visible runs'}
                checked={allVisibleSelected}
                ref={(el) => { if (el) el.indeterminate = selectedIds.size > 0 && !allVisibleSelected }}
                onChange={toggleAllVisible}
                style={styles.selectBox}
              />,
              'State', 'Run', 'Agent', 'User', 'Elapsed', 'Tokens', 'Actions',
            ]}
            colWidths={['3%', '9%', '20%', '14%', '17%', '16%', '9%', '12%']}
            thStyle={{ padding: '10px 12px' }}
            headerClassNames={[undefined, undefined, undefined, undefined, undefined, undefined, undefined, 'agent-run-actions']}
          >
            {visible.map((run) => (
              <tr key={run.run_id} className="agent-run-row" style={rowStyle}>
                <td style={{ ...runCell, padding: '10px 2px 10px 12px' }}>
                  <input
                    type="checkbox"
                    aria-label={`Select run ${sessionLabel(run)}`}
                    checked={selectedIds.has(run.session_id)}
                    disabled={run.state === 'cancelling'}
                    onChange={() => toggleSelected(run.session_id)}
                    style={styles.selectBox}
                  />
                </td>
                <td style={runCell}>
                  <span style={styles.state}>
                    <span style={{ ...styles.dot, background: STATE_COLOR[run.state] }} aria-hidden="true" />
                    <span style={{ color: STATE_COLOR[run.state] }}>{STATE_LABEL[run.state]}</span>
                  </span>
                </td>
                <td style={runCell}>
                  <div style={styles.primary} title={sessionLabel(run)}>{sessionLabel(run)}</div>
                  <div style={styles.sub} title={run.notebook_title || undefined}>
                    {notebookLink(run)}
                  </div>
                </td>
                <td style={runCell}>
                  <div style={styles.primary} title={run.agent_name}>{run.agent_name}</div>
                  {run.model_name && <div style={styles.sub} title={run.model_name}>{run.model_name}</div>}
                </td>
                <td style={runCell}>
                  <div style={styles.primary} title={run.user_email}>{run.user_email}</div>
                  {isPlatformAdmin && <div style={styles.sub} title={run.org_name}>{run.org_name}</div>}
                </td>
                <td style={runCell}>
                  <div style={{ ...styles.primary, ...styles.num }}>{runningFor(run)}</div>
                  <div style={styles.sub} title={run.last_activity_at ? `Last activity ${lastActivity(run)}` : undefined}>
                    {run.current_turn}/{run.max_turns} turns
                    {run.last_activity_at && ` · active ${lastActivity(run)}`}
                  </div>
                </td>
                <td style={runCell} title={tokenTitle(run)}>
                  <div style={{ ...styles.primary, ...styles.num }}>{formatTokens(run.tokens.input)} in</div>
                  <div style={{ ...styles.sub, ...styles.num }}>{formatTokens(run.tokens.output)} out</div>
                </td>
                <td style={{ ...runCell, textAlign: 'right' }}>{stopButton(run)}</td>
              </tr>
            ))}
          </StyledTable>
        )}

        <ConfirmDialog
          open={target !== null}
          title="Stop this agent run?"
          message={target
            ? `${target.agent_name} · ${sessionLabel(target)} will stop at its next checkpoint. The session can be resumed later.`
            : undefined}
          confirmLabel="Stop"
          destructive
          onConfirm={() => { if (target) stopRun.mutate(target) }}
          onCancel={() => setTarget(null)}
        />

        <ConfirmDialog
          open={bulkTarget !== null}
          title={bulkTarget && bulkTarget.length === 1
            ? 'Stop this agent run?'
            : `Stop ${bulkTarget?.length ?? 0} agent runs?`}
          message={bulkTarget
            ? `${bulkTarget.length} ${bulkTarget.length === 1 ? 'run' : 'runs'} will stop at the next checkpoint. Every session stays resumable.`
            : undefined}
          confirmLabel={bulkTarget && bulkTarget.length > 1 ? `Stop ${bulkTarget.length} runs` : 'Stop'}
          destructive
          onConfirm={() => { if (bulkTarget) bulkStop.mutate(bulkTarget) }}
          onCancel={() => setBulkTarget(null)}
        />
      </div>
    </AppShell>
  )
}

const styles: Record<string, React.CSSProperties> = {
  content: { maxWidth: 1400, margin: '0 auto', padding: '24px 16px' },
  liveBar: { display: 'flex', alignItems: 'center', gap: 8, color: 'var(--text-muted)', fontSize: 12 },
  liveText: { fontVariantNumeric: 'tabular-nums' },
  refreshButton: {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
    width: 24, height: 24, padding: 0, borderRadius: 4, border: '1px solid var(--border)',
    background: 'transparent', color: 'var(--text-secondary)', cursor: 'pointer',
  },
  notice: {
    display: 'flex', alignItems: 'center', gap: 8,
    padding: '8px 12px', borderRadius: 4, border: '1px solid var(--border)',
    background: 'var(--bg-secondary)', color: 'var(--text-secondary)',
    fontSize: 13, marginBottom: 16,
  },
  noticeDismiss: {
    background: 'transparent', border: 'none', padding: 0, cursor: 'pointer',
    color: 'var(--text-muted)', fontSize: 12, fontWeight: 600,
  },
  filterBar: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 16 },
  control: {
    padding: '6px 10px', borderRadius: 4, border: '1px solid var(--border)',
    background: 'var(--bg-card)', color: 'var(--text-primary)', fontSize: 13,
    fontFamily: 'var(--font-sans)', minHeight: 32,
  },
  clearButton: {
    padding: '6px 10px', borderRadius: 4, border: 'none', background: 'transparent',
    color: 'var(--accent)', cursor: 'pointer', fontSize: 12, fontWeight: 600,
  },
  bulkBar: {
    display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap',
    padding: '8px 12px', marginBottom: 16, borderRadius: 4,
    border: '1px solid var(--accent)', background: 'var(--accent-light)',
  },
  bulkCount: { fontSize: 12, fontWeight: 700, color: 'var(--text-primary)' },
  bulkStop: {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6,
    padding: '5px 12px', borderRadius: 4, border: '1px solid var(--error-full)',
    background: 'transparent', color: 'var(--error-full)', cursor: 'pointer',
    fontSize: 12, fontWeight: 600, minHeight: 28,
  },
  bulkClear: {
    padding: '5px 8px', borderRadius: 4, border: 'none', background: 'transparent',
    color: 'var(--text-secondary)', cursor: 'pointer', fontSize: 12, fontWeight: 600,
  },
  selectBox: { margin: 0, cursor: 'pointer', accentColor: 'var(--accent)' },
  kpis: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 12, marginBottom: 20 },
  kpi: { padding: '14px 16px', border: '1px solid var(--border)', borderRadius: 4, background: 'var(--bg-card)' },
  kpiValue: {
    fontSize: 22, fontWeight: 700, color: 'var(--text-primary)',
    fontVariantNumeric: 'tabular-nums', lineHeight: 1.2,
  },
  kpiLabel: { fontSize: 12, color: 'var(--text-muted)', marginTop: 4 },
  loading: {
    display: 'flex', alignItems: 'center', gap: 8, padding: '40px 0',
    justifyContent: 'center', color: 'var(--text-muted)', fontSize: 13,
  },
  primary: {
    fontSize: 13, color: 'var(--text-primary)', lineHeight: 1.35,
    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
  },
  num: { fontVariantNumeric: 'tabular-nums' },
  sub: {
    fontSize: 11, color: 'var(--text-muted)', lineHeight: 1.35, marginTop: 2,
    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
  },
  muted: { color: 'var(--text-muted)' },
  state: {
    display: 'inline-flex', alignItems: 'center', gap: 6,
    fontSize: 12, fontWeight: 600, whiteSpace: 'nowrap',
  },
  dot: { width: 6, height: 6, borderRadius: '50%', flexShrink: 0 },
  stopButton: {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6,
    padding: '5px 10px', borderRadius: 4, border: '1px solid var(--border)',
    background: 'transparent', color: 'var(--text-primary)', cursor: 'pointer',
    fontSize: 12, fontWeight: 600, lineHeight: 1.2, whiteSpace: 'nowrap',
    minHeight: 28,
  },
  cards: { display: 'flex', flexDirection: 'column', gap: 12 },
  card: {
    display: 'flex', flexDirection: 'column', gap: 12, padding: 16,
    border: '1px solid var(--border)', borderRadius: 4, background: 'var(--bg-card)',
  },
  cardTop: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 },
  cardTitleRow: { display: 'flex', alignItems: 'flex-start', gap: 8, minWidth: 0 },
  // Up to two lines on a phone: the session title is the run's identity and
  // should not be reduced to "Churn investig…" beside the Stop control.
  cardTitle: {
    fontSize: 14, fontWeight: 600, color: 'var(--text-primary)', lineHeight: 1.35,
    overflow: 'hidden', display: '-webkit-box', WebkitLineClamp: 2,
    WebkitBoxOrient: 'vertical', overflowWrap: 'anywhere',
  },
  cardFields: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '8px 16px', margin: 0 },
  cardField: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 },
  cardLabel: {
    fontSize: 10, fontWeight: 700, letterSpacing: '0.06em', textTransform: 'uppercase',
    color: 'var(--text-muted)', fontFamily: 'var(--font-mono)',
  },
  cardValue: { margin: 0, fontSize: 13, color: 'var(--text-primary)', overflowWrap: 'anywhere' },
}
