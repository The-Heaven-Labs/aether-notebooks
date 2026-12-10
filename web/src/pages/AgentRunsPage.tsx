import type React from 'react'
import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Activity, Square } from 'lucide-react'
import { api } from '../api/client'
import { AppShell } from '../components/AppShell'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { EmptyState } from '../components/EmptyState'
import { ErrorBanner } from '../components/ErrorBanner'
import { SectionHeader } from '../components/SectionHeader'
import { StyledTable, rowStyle, cellStyle } from '../components/StyledTable'
import { useAuth } from '../hooks/useAuth'
import { useMediaQuery } from '../hooks/useMediaQuery'
import { formatTokens } from '../utils/agentStats'
import { formatElapsed } from '../utils/formatElapsed'
import { formatRelativeTime } from '../utils/formatRelativeTime'
import type { AgentRun, AgentRunsResponse, AgentRunStopResponse } from '../types/agentRun'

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
 */
export function AgentRunsPage() {
  const { user } = useAuth()
  const qc = useQueryClient()
  const isPlatformAdmin = localStorage.getItem('aether_is_platform_admin') === 'true'
  const isAdmin = user?.role === 'admin' || isPlatformAdmin
  // The table needs eleven columns; narrow viewports get one card per run.
  const isNarrow = useMediaQuery(768)

  const [stateFilter, setStateFilter] = useState('')
  const [agentFilter, setAgentFilter] = useState<AgentFilter | null>(null)
  const [orgFilter, setOrgFilter] = useState('')
  const [target, setTarget] = useState<AgentRun | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  // Render must stay pure: elapsed durations are derived from this ticking
  // snapshot instead of calling Date.now() inline.
  const [now, setNow] = useState(Date.now)

  useEffect(() => {
    document.title = 'Live agent runs — Aether Notebooks'
  }, [])

  // Keeps every "running for" and "last activity" value moving between polls.
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [])

  const { data, isLoading, error } = useQuery({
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

  const runs = useMemo(() => data?.runs ?? [], [data])

  const agents = useMemo(() => {
    const seen = new Map<string, string>()
    for (const run of runs) seen.set(run.agent_id, run.agent_name)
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
    (!orgFilter || run.org_id.startsWith(orgFilter)),
  )
  const hasFilters = stateFilter !== '' || agentFilter !== null || orgFilter !== ''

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

  const awaiting = runs.filter((run) => run.state === 'waiting_confirmation' || run.state === 'waiting_answer').length
  const longest = runs.reduce((max, run) => Math.max(max, now - new Date(run.started_at).getTime()), 0)
  const tokensInFlight = runs.reduce((sum, run) => sum + run.tokens.input + run.tokens.output, 0)

  const kpis = [
    { label: 'Active runs', value: String(runs.length) },
    { label: 'Awaiting input', value: String(awaiting) },
    { label: 'Longest run', value: formatElapsed(longest) },
    { label: 'Tokens in flight', value: formatTokens(tokensInFlight) },
  ]

  const stopButton = (run: AgentRun) => (
    <button
      type="button"
      style={styles.stopButton}
      onClick={() => setTarget(run)}
      disabled={run.state === 'cancelling' || stopRun.isPending}
    >
      <Square size={12} /> Stop run
    </button>
  )

  const sessionLabel = (run: AgentRun) => run.session_title || `Session ${run.session_id.slice(0, 8)}`
  const runningFor = (run: AgentRun) => formatElapsed(now - new Date(run.started_at).getTime())
  const lastActivity = (run: AgentRun) => formatRelativeTime(run.last_activity_at, now) || '—'

  return (
    <AppShell>
      <div style={styles.content}>
        <SectionHeader
          title="Live agent runs"
          subtitle="What agents are executing right now. Stop a run without seeing its content."
        />

        {notice && (
          <div style={styles.notice} role="status">
            <span>{notice}</span>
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
          {isPlatformAdmin && (
            <input
              aria-label="Filter by org ID"
              style={styles.control}
              placeholder="Org ID"
              value={orgFilter}
              onChange={(e) => setOrgFilter(e.target.value.trim())}
            />
          )}
        </div>

        <div style={styles.kpis}>
          {kpis.map((kpi) => (
            <div key={kpi.label} style={styles.kpi}>
              <div style={styles.kpiValue}>{isLoading ? '…' : kpi.value}</div>
              <div style={styles.kpiLabel}>{kpi.label}</div>
            </div>
          ))}
        </div>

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
                <div style={styles.cardHeader}>
                  <span style={{ ...styles.stateChip, color: STATE_COLOR[run.state] }}>
                    {STATE_LABEL[run.state]}
                  </span>
                  <span style={styles.cardTitle}>{sessionLabel(run)}</span>
                </div>
                <dl style={styles.cardFields}>
                  <div style={styles.cardField}>
                    <dt style={styles.cardLabel}>Agent</dt>
                    <dd style={styles.cardValue}>
                      {run.agent_name}
                      <span style={styles.muted}> · {run.model_name || '—'}</span>
                    </dd>
                  </div>
                  <div style={styles.cardField}>
                    <dt style={styles.cardLabel}>User</dt>
                    <dd style={styles.cardValue}>{run.user_email}</dd>
                  </div>
                  {isPlatformAdmin && (
                    <div style={styles.cardField}>
                      <dt style={styles.cardLabel}>Org</dt>
                      <dd style={styles.cardValue}>{run.org_name}</dd>
                    </div>
                  )}
                  <div style={styles.cardField}>
                    <dt style={styles.cardLabel}>Notebook</dt>
                    <dd style={styles.cardValue}>{run.notebook_title || '—'}</dd>
                  </div>
                  <div style={styles.cardField}>
                    <dt style={styles.cardLabel}>Running for</dt>
                    <dd style={styles.cardValue}>{runningFor(run)}</dd>
                  </div>
                  <div style={styles.cardField}>
                    <dt style={styles.cardLabel}>Turns</dt>
                    <dd style={styles.cardValue}>{run.current_turn}/{run.max_turns}</dd>
                  </div>
                  <div style={styles.cardField}>
                    <dt style={styles.cardLabel}>Tokens</dt>
                    <dd
                      style={styles.cardValue}
                      title={`cache ${formatTokens(run.tokens.cache_read)} · reasoning ${formatTokens(run.tokens.reasoning)} · subagents ${formatTokens(run.tokens.subagent_input + run.tokens.subagent_output)}`}
                    >
                      {formatTokens(run.tokens.input)} in / {formatTokens(run.tokens.output)} out
                    </dd>
                  </div>
                  <div style={styles.cardField}>
                    <dt style={styles.cardLabel}>Last activity</dt>
                    <dd style={styles.cardValue}>{lastActivity(run)}</dd>
                  </div>
                </dl>
                {stopButton(run)}
              </div>
            ))}
          </div>
        )}

        {visible.length > 0 && !isNarrow && (
          <StyledTable headers={[
            'State',
            'Session',
            'Notebook',
            'Agent',
            'User',
            ...(isPlatformAdmin ? ['Org'] : []),
            'Running for',
            'Turns',
            'Tokens',
            'Last activity',
            'Actions',
          ]}>
            {visible.map((run) => (
              <tr key={run.run_id} style={rowStyle}>
                <td style={cellStyle}>
                  <span style={{ ...styles.stateChip, color: STATE_COLOR[run.state] }}>
                    {STATE_LABEL[run.state]}
                  </span>
                </td>
                <td style={cellStyle}>{sessionLabel(run)}</td>
                <td style={cellStyle}>{run.notebook_title || '—'}</td>
                <td style={cellStyle}>
                  {run.agent_name}
                  <div style={styles.muted}>{run.model_name || '—'}</div>
                </td>
                <td style={cellStyle}>{run.user_email}</td>
                {isPlatformAdmin && <td style={cellStyle}>{run.org_name}</td>}
                <td style={cellStyle}>{runningFor(run)}</td>
                <td style={cellStyle}>{run.current_turn}/{run.max_turns}</td>
                <td
                  style={cellStyle}
                  title={`cache ${formatTokens(run.tokens.cache_read)} · reasoning ${formatTokens(run.tokens.reasoning)} · subagents ${formatTokens(run.tokens.subagent_input + run.tokens.subagent_output)}`}
                >
                  {formatTokens(run.tokens.input)} in / {formatTokens(run.tokens.output)} out
                </td>
                <td style={cellStyle}>{lastActivity(run)}</td>
                <td style={cellStyle}>{stopButton(run)}</td>
              </tr>
            ))}
          </StyledTable>
        )}

        <ConfirmDialog
          open={target !== null}
          title="Stop this agent run?"
          message={target
            ? `${target.agent_name} will stop at its next checkpoint. The session can be resumed later.`
            : undefined}
          confirmLabel="Stop"
          destructive
          onConfirm={() => { if (target) stopRun.mutate(target) }}
          onCancel={() => setTarget(null)}
        />
      </div>
    </AppShell>
  )
}

const styles: Record<string, React.CSSProperties> = {
  content: { maxWidth: 1400, margin: '0 auto', padding: '24px 16px' },
  notice: {
    display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12,
    padding: '8px 12px', borderRadius: 4, background: 'var(--bg-secondary)',
    color: 'var(--text-secondary)', fontSize: 13, marginBottom: 16,
  },
  noticeDismiss: {
    background: 'transparent', border: 'none', padding: 0, cursor: 'pointer',
    color: 'var(--text-muted)', fontSize: 12, fontWeight: 600,
  },
  filterBar: { display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 16 },
  control: {
    padding: '7px 10px', borderRadius: 4, border: '1px solid var(--border)',
    background: 'var(--bg-card)', color: 'var(--text-primary)', fontSize: 13,
    fontFamily: 'var(--font-sans)',
  },
  kpis: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 12, marginBottom: 20 },
  kpi: { padding: '14px 16px', border: '1px solid var(--border)', borderRadius: 4, background: 'var(--bg-card)' },
  kpiValue: { fontSize: 22, fontWeight: 700, color: 'var(--text-primary)' },
  kpiLabel: { fontSize: 12, color: 'var(--text-muted)', marginTop: 4 },
  muted: { color: 'var(--text-muted)', fontSize: 11, marginTop: 2 },
  stateChip: { fontSize: 12, fontWeight: 600 },
  stopButton: {
    display: 'inline-flex', alignItems: 'center', gap: 6, padding: '5px 10px',
    borderRadius: 4, border: '1px solid var(--border)', background: 'transparent',
    color: 'var(--text-primary)', cursor: 'pointer', fontSize: 12,
  },
  cards: { display: 'flex', flexDirection: 'column', gap: 12 },
  card: {
    display: 'flex', flexDirection: 'column', gap: 12, padding: 16,
    border: '1px solid var(--border)', borderRadius: 4, background: 'var(--bg-card)',
  },
  cardHeader: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 10 },
  cardTitle: { fontSize: 14, fontWeight: 600, color: 'var(--text-primary)' },
  cardFields: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '8px 16px', margin: 0 },
  cardField: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 },
  cardLabel: {
    fontSize: 10, fontWeight: 700, letterSpacing: '0.06em', textTransform: 'uppercase',
    color: 'var(--text-muted)', fontFamily: 'var(--font-mono)',
  },
  cardValue: { margin: 0, fontSize: 13, color: 'var(--text-primary)', overflowWrap: 'anywhere' },
}
