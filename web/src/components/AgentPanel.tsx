import { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react'
import { Send, Loader2, Copy, Check, Square, X, Share2, Plus, MessageSquare } from 'lucide-react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeHighlight from 'rehype-highlight'
import { useQueryClient } from '@tanstack/react-query'
import { api, getToken } from '../api/client'
import type { Agent, AgentSession, AgentTaskItem, ModelConfig, SessionUsage, TokenBreakdown, WSMessage } from '../types/agent'
import { mapServerMessagesToChat, applyToolResult, oldestPendingToolAgeMs, applySteeringMessage } from '../utils/agentTranscript'
import { formatTokens } from '../utils/agentStats'
import { AgentChatTranscript, chatMarkdownComponents, chatStyles, fmtTime } from './AgentChatTranscript'
import type { ChatMessage } from './AgentChatTranscript'
import { PanelHeader } from './PanelHeader'
import { PermissionsPanel } from './PermissionsPanel'
import { SessionHistory } from './SessionHistory'
import { SlashCommandPicker } from './SlashCommandPicker'
import { TaskList } from './TaskList'
import { useSessionSharing } from '../hooks/useSessionSharing'
import { TOUR_ANCHOR } from '../onboarding/anchors'
import { emitTourEvent } from '../onboarding/events'
import { useTourAutoStart } from '../onboarding/useTourAutoStart'
import { useTours } from '../onboarding/TourProvider'

export { CompactionDivider } from './AgentChatTranscript'

interface AgentPanelProps {
  notebookId?: string
  pageContext?: { type: 'notebook' | 'dashboard' | 'files'; id?: string; title?: string }
  width?: number
  onResize?: (width: number) => void
  onClose?: () => void
  onMinimize?: () => void
  onDock?: () => void
  docked?: boolean
  /** 'page' renders a full-page chat: no resize/dock/minimize chrome. */
  variant?: 'panel' | 'page'
  /** When set, the panel opens this session instead of restoring the
   * localStorage session (used by the /chats/:id page). */
  initialSessionId?: string
  /** Called whenever the active session changes, so /chats/:id can keep the
   * address bar pointing at the open chat. */
  onSessionChange?: (sessionId: string) => void
  /** A notebook-chat row asked to continue this session (opened from the
   * notebook Chats drawer). The panel switches to notebook scope if needed. */
  resumeRequest?: { id: string; agentId?: string; notebookId?: string } | null
  onResumeHandled?: () => void
}

import { getWsUrl } from '../config'
const WS_URL = getWsUrl() + '/api/v1/ws/agents/'
const LAST_AGENT_KEY = 'aether:lastAgentId'
const LAST_SESSION_KEY = 'aether:lastSessionId'
const CHAT_STATE_KEY = 'aether:agentChat:'
const DRAFT_KEY = 'aether:agentChatDraft:'
const SCOPE_KEY = 'aether:agentScope'

// Intentionally closed sockets must not trigger the reconnect loop. The flag
// lives on the socket itself so a socket opened later still reconnects after a
// drop (a shared sentinel used to suppress the new socket's onclose too).
type ReconnectSuppressibleSocket = WebSocket & { __suppressReconnect?: boolean }
function suppressSocketReconnect(ws: WebSocket | null) {
  if (ws) (ws as ReconnectSuppressibleSocket).__suppressReconnect = true
}

// mergeTokenBreakdown applies a server token breakdown (token_update / done)
// over the previous state with replace semantics: fields carried by the event
// win, absent fields keep their previous value. `done` therefore never adds the
// turn cumulative on top of the last `token_update` (which already reported it),
// and an absent context_current in `done` survives.
export function mergeTokenBreakdown(prev: TokenBreakdown | null, tokens?: TokenBreakdown | null): TokenBreakdown | null {
  if (!tokens) return prev
  return {
    input: tokens.input ?? prev?.input ?? 0,
    output: tokens.output ?? prev?.output ?? 0,
    reasoning: tokens.reasoning ?? prev?.reasoning ?? 0,
    cache_read: tokens.cache_read ?? prev?.cache_read ?? 0,
    model_calls: tokens.model_calls ?? prev?.model_calls ?? 0,
    system_prompt: tokens.system_prompt ?? prev?.system_prompt ?? 0,
    skill_override: tokens.skill_override ?? prev?.skill_override ?? 0,
    history: tokens.history ?? prev?.history ?? 0,
    user_message: tokens.user_message ?? prev?.user_message ?? 0,
    tool_definitions: tokens.tool_definitions ?? prev?.tool_definitions ?? 0,
    tool_calls: tokens.tool_calls ?? prev?.tool_calls ?? 0,
    tool_results: tokens.tool_results ?? prev?.tool_results ?? 0,
    context_current: tokens.context_current ?? prev?.context_current,
    duration_ms: tokens.duration_ms ?? prev?.duration_ms,
  }
}

// contextPercent is the context-first meter: how full the model's context
// window is right now, not cumulative session input+output.
export function contextPercent(
  totalTokens: TokenBreakdown | null | undefined,
  sessionUsage: SessionUsage | null | undefined,
  contextWindow: number,
): number {
  const current = totalTokens?.context_current ?? sessionUsage?.context_tokens ?? 0
  const window = contextWindow || sessionUsage?.context_window || 1
  return (current / window) * 100
}

export function TokenUsageMeter({ totalTokens, sessionUsage, contextWindow, hasCompacted, modelConfigs, modelConfigId, messages }: {
  totalTokens: TokenBreakdown | null
  sessionUsage: SessionUsage | null
  contextWindow: number
  hasCompacted: boolean
  modelConfigs: ModelConfig[]
  modelConfigId: string
  messages: ChatMessage[]
}) {
  const [showTokenDetails, setShowTokenDetails] = useState(false)
  if (!totalTokens && !sessionUsage) return null

  const costFmt = (compute: (mc: ModelConfig) => number): string => {
    const mc = modelConfigs.find(m => m.id === modelConfigId)
    if (!mc || (!mc.price_per_input_token && !mc.price_per_output_token)) return ''
    const c = compute(mc)
    if (c <= 0) return ''
    return `$${c.toFixed(c < 0.01 ? 6 : 4)}`
  }

  const sessionIn = sessionUsage?.input ?? totalTokens?.input ?? 0
  const sessionOut = sessionUsage?.output ?? totalTokens?.output ?? 0
  const sessionCache = sessionUsage?.cache_read ?? totalTokens?.cache_read ?? 0
  const subagentIn = sessionUsage?.subagent_input ?? 0
  const subagentOut = sessionUsage?.subagent_output ?? 0
  const sessionTotal = sessionIn + sessionOut + subagentIn + subagentOut
  const windowSize = contextWindow || sessionUsage?.context_window || 0
  const currentContext = totalTokens?.context_current ?? sessionUsage?.context_tokens ?? 0
  const percent = Math.round(contextPercent(totalTokens, sessionUsage, contextWindow))

  const compactionThreshold = (() => {
    const mc = modelConfigs.find((m) => m.id === modelConfigId)
    const t = mc?.default_params?.['compaction_threshold']
    return typeof t === 'number' ? Math.trunc(t) : 70
  })()
  const compactions = messages.filter((m) => m.role === 'compaction')
  const latestCompaction = compactions[compactions.length - 1]

  return (
    <span style={{ position: 'relative' }}>
      <span
        onClick={() => setShowTokenDetails(v => !v)}
        style={{ fontSize: 11, color: 'var(--text-muted)', marginLeft: 8, whiteSpace: 'nowrap', cursor: 'pointer', borderBottom: '1px dashed var(--text-muted)' }}
      >
        {(sessionIn + subagentIn).toLocaleString()}↑ / {(sessionOut + subagentOut).toLocaleString()}↓
        {(() => {
          const mc = modelConfigs.find(m => m.id === modelConfigId)
          if (!mc || (!mc.price_per_input_token && !mc.price_per_output_token)) return null
          const cost = ((sessionIn + subagentIn) * mc.price_per_input_token + (sessionOut + subagentOut) * mc.price_per_output_token + sessionCache * mc.price_per_cache_read_token) / 1000000
          return <span style={{ marginLeft: 6, opacity: 0.7, fontSize: 10 }}>${cost < 0.01 ? cost.toFixed(6) : cost.toFixed(4)}</span>
        })()}
        {windowSize > 0 && (
          <span style={{ marginLeft: 6, opacity: 0.6 }}>
            ({percent}%){hasCompacted ? ' ⚙' : ''}
          </span>
        )}
      </span>
      {showTokenDetails && (
        <>
          <div
            style={{ position: 'fixed', inset: 0, zIndex: 999 }}
            onClick={() => setShowTokenDetails(false)}
          />
          <div style={{
            position: 'absolute', top: '100%', right: 0, zIndex: 1000,
            background: 'var(--bg-primary)', border: '1px solid var(--border)',
            borderRadius: 8, padding: 12, minWidth: 280, marginTop: 4,
            fontSize: 12, boxShadow: '0 4px 12px rgba(0,0,0,0.15)',
          }}>
            <div style={{ fontWeight: 600, marginBottom: 8, color: 'var(--text-primary)' }}>Token Usage</div>

            {sessionUsage && (
              <div style={{ marginBottom: 4 }}>
                <div style={{ color: 'var(--text-muted)', fontSize: 10, marginBottom: 4 }}>This session</div>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 24, marginBottom: 4 }}>
                  <span style={{ color: 'var(--text-secondary)' }} title="Total prompt tokens across every model call in this session">Input (cumulative)</span>
                  <span>{sessionUsage.input.toLocaleString()} <span style={{ fontSize: 10, opacity: 0.6 }}>{costFmt(mc => mc.price_per_input_token * sessionUsage.input / 1000000)}</span></span>
                </div>
                {sessionUsage.cache_read > 0 && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 24, marginBottom: 2, paddingLeft: 16 }}>
                    <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>Cache read</span>
                    <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>{sessionUsage.cache_read.toLocaleString()} <span style={{ fontSize: 10, opacity: 0.6 }}>{costFmt(mc => mc.price_per_cache_read_token * sessionUsage.cache_read / 1000000)}</span></span>
                  </div>
                )}
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 24, marginBottom: 4 }}>
                  <span style={{ color: 'var(--text-secondary)' }}>Output</span>
                  <span>{sessionUsage.output.toLocaleString()} <span style={{ fontSize: 10, opacity: 0.6 }}>{costFmt(mc => mc.price_per_output_token * sessionUsage.output / 1000000)}</span></span>
                </div>
                {sessionUsage.reasoning > 0 && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 24, marginBottom: 4, paddingLeft: 16 }}>
                    <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>Reasoning</span>
                    <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>{sessionUsage.reasoning.toLocaleString()}</span>
                  </div>
                )}

                {(sessionUsage.subagent_input > 0 || sessionUsage.subagent_output > 0) && (
                  <div style={{ borderTop: '1px solid var(--border)', margin: '6px 0', paddingTop: 6 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 24, marginBottom: 2 }}>
                      <span style={{ color: 'var(--text-secondary)', fontSize: 11 }}>Subagent Input</span>
                      <span style={{ fontSize: 11 }}>{sessionUsage.subagent_input.toLocaleString()}</span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 24 }}>
                      <span style={{ color: 'var(--text-secondary)', fontSize: 11 }}>Subagent Output</span>
                      <span style={{ fontSize: 11 }}>{sessionUsage.subagent_output.toLocaleString()}</span>
                    </div>
                  </div>
                )}

                <div style={{ borderTop: '1px solid var(--border)', margin: '6px 0', paddingTop: 6, display: 'flex', justifyContent: 'space-between', gap: 24 }}>
                  <span style={{ color: 'var(--text-secondary)' }}>Total</span>
                  <span style={{ fontWeight: 600 }}>{(() => {
                    const mc = modelConfigs.find(m => m.id === modelConfigId)
                    const cost = mc && (mc.price_per_input_token || mc.price_per_output_token)
                      ? ((sessionIn + subagentIn) * mc.price_per_input_token + (sessionOut + subagentOut) * mc.price_per_output_token + sessionCache * mc.price_per_cache_read_token) / 1000000
                      : null
                    return sessionTotal.toLocaleString() + (cost !== null ? `  $${cost < 0.01 ? cost.toFixed(6) : cost.toFixed(4)}` : '')
                  })()}</span>
                </div>
                {sessionUsage.model_calls > 0 && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 24, color: 'var(--text-muted)', fontSize: 11, marginTop: 4 }}>
                    <span>Model calls</span>
                    <span>{sessionUsage.model_calls}</span>
                  </div>
                )}
              </div>
            )}

            {windowSize > 0 && (
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 24, color: 'var(--text-muted)', fontSize: 11, marginTop: 4 }}>
                <span>Current context</span>
                <span>
                  {currentContext.toLocaleString()} / {windowSize.toLocaleString()} ({percent}%)
                  {compactionThreshold > 0 ? ` · compacts at ${compactionThreshold}%` : ' · auto-compact off'}
                </span>
              </div>
            )}
            {compactions.length > 0 ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: 4, fontSize: 10, color: 'var(--accent)' }}>
                <span>
                  ⚙ Compacted {compactions.length}×
                  {latestCompaction && latestCompaction.tokens_before !== undefined && latestCompaction.tokens_after !== undefined
                    ? ` · last: ${formatTokens(latestCompaction.tokens_before)} → ~${formatTokens(latestCompaction.tokens_after)}`
                    : ''}
                </span>
              </div>
            ) : hasCompacted ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginTop: 4, fontSize: 10, color: 'var(--accent)' }}>
                <span>⚙ Compacted</span>
                <span style={{ opacity: 0.6, fontSize: 9 }}>context was summarized</span>
              </div>
            ) : null}

            {totalTokens && (totalTokens.system_prompt > 0 || totalTokens.tool_definitions > 0 || totalTokens.history > 0) && (
              <div style={{ borderTop: '1px dashed var(--border)', margin: '6px 0', paddingTop: 6 }}>
                <div style={{ color: 'var(--text-muted)', fontSize: 10, marginBottom: 4 }}>Estimated (tiktoken)</div>
                {totalTokens.system_prompt > 0 && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 24, marginBottom: 2 }}>
                    <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>System prompt</span>
                    <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>{totalTokens.system_prompt.toLocaleString()}</span>
                  </div>
                )}
                {totalTokens.skill_override > 0 && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 24, marginBottom: 2 }}>
                    <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>Skill override</span>
                    <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>{totalTokens.skill_override.toLocaleString()}</span>
                  </div>
                )}
                {totalTokens.history > 0 && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 24, marginBottom: 2 }}>
                    <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>History</span>
                    <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>{totalTokens.history.toLocaleString()}</span>
                  </div>
                )}
                {totalTokens.user_message > 0 && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 24, marginBottom: 2 }}>
                    <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>User message</span>
                    <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>{totalTokens.user_message.toLocaleString()}</span>
                  </div>
                )}
                {totalTokens.tool_definitions > 0 && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 24, marginBottom: 2 }}>
                    <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>Tool definitions</span>
                    <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>{totalTokens.tool_definitions.toLocaleString()}</span>
                  </div>
                )}
                {totalTokens.tool_calls > 0 && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 24, marginBottom: 2 }}>
                    <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>Tool calls</span>
                    <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>{totalTokens.tool_calls.toLocaleString()}</span>
                  </div>
                )}
                {totalTokens.tool_results > 0 && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 24, marginBottom: 2 }}>
                    <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>Tool results</span>
                    <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>{totalTokens.tool_results.toLocaleString()}</span>
                  </div>
                )}
                {(() => {
                  const byTool: Record<string, number> = {}
                  for (const m of messages) {
                    if (m.tokens_direct && m.content) {
                      const name = m.content.split(' ')[0] || m.content
                      byTool[name] = (byTool[name] || 0) + m.tokens_direct
                    }
                  }
                  const entries = Object.entries(byTool).sort((a, b) => b[1] - a[1])
                  if (entries.length === 0) return null
                  return (
                    <div style={{ marginTop: 8, borderTop: '1px dashed var(--border)', paddingTop: 6 }}>
                      <div style={{ color: 'var(--text-muted)', fontSize: 10, marginBottom: 4 }}>Tool I/O (direct)</div>
                      {entries.map(([name, tok]) => (
                        <div key={name} style={{ display: 'flex', justifyContent: 'space-between', gap: 24, marginBottom: 2 }}>
                          <span style={{ color: 'var(--text-muted)', fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 160 }}>{name}</span>
                          <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>{tok.toLocaleString()} <span style={{ fontSize: 9, opacity: 0.6 }}>{tok >= 1000 ? (tok/1000).toFixed(1)+'k' : ''}</span></span>
                        </div>
                      ))}
                    </div>
                  )
                })()}
              </div>
            )}
          </div>
        </>
      )}
    </span>
  )
}

interface PendingImage {
  id: string
  blobUrl: string
  filename: string
  uploading: boolean
}

interface AgentChatState {
  agentId: string
  sessionId: string
  messages: ChatMessage[]
  tasks?: AgentTaskItem[]
  totalTokens?: TokenBreakdown
  contextWindow?: number
  sessionUsage?: SessionUsage | null
  hasCompacted?: boolean
  lastMessageId?: string
  modelConfigId?: string
}

export function AgentPanel({ notebookId, pageContext, width, onResize, onClose, onMinimize, onDock, docked, variant = 'panel', initialSessionId, onSessionChange, resumeRequest, onResumeHandled }: AgentPanelProps) {
  const pageMode = variant === 'page'
  // Chat scope. A notebook page defaults to its own chat; the user can flip to
  // the global chat and that preference sticks. Surfaces without a notebook
  // (the full-page chat, dashboards, Files) always use the global scope.
  const [scopePreference, setScopePreference] = useState<'notebook' | 'global'>(() => {
    try {
      const saved = localStorage.getItem(SCOPE_KEY)
      if (saved === 'notebook' || saved === 'global') return saved
    } catch { /* ignore */ }
    return 'notebook'
  })
  const scope: 'notebook' | 'global' = notebookId ? scopePreference : 'global'
  const scopeSuffix = scope === 'notebook' && notebookId ? `nb:${notebookId}` : '__global__'
  // Global keys keep their original names so existing chats still restore.
  const lastSessionKey = scope === 'global' ? LAST_SESSION_KEY : `${LAST_SESSION_KEY}:${scopeSuffix}`
  const chatStateKey = CHAT_STATE_KEY + scopeSuffix
  const draftKey = DRAFT_KEY + scopeSuffix
  const [agents, setAgents] = useState<Agent[]>([])
  const [selectedAgent, setSelectedAgent] = useState<Agent | null>(null)
  const [_sessionId, _setSessionId] = useState<string | null>(null)
  const setSessionId = useCallback((sid: string | null) => {
    sessionIdRef.current = sid
    try {
      if (sid) localStorage.setItem(lastSessionKey, sid)
      else localStorage.removeItem(lastSessionKey)
    } catch { /* ignore */ }
    _setSessionId(sid)
  }, [lastSessionKey])
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [tasks, setTasks] = useState<AgentTaskItem[]>([])
  const [sessionTitle, setSessionTitle] = useState<string | null>(null)
  const sessionSharing = useSessionSharing()
  const [input, setInput] = useState(() => { try { return localStorage.getItem(draftKey) || '' } catch { return '' } })
  const [isStreaming, setIsStreaming] = useState(false)
  const [hasCompacted, setHasCompacted] = useState(false)
  const [currentStreamingText, setCurrentStreamingText] = useState('')
  const [currentStreamingReasoning, setCurrentStreamingReasoning] = useState('')
  const streamingReasoningRef = useRef('')
  const needsCollapseRef = useRef(false)
  const streamingStartedAt = useRef<string | null>(null)
  const [elapsed, setElapsed] = useState(0)
  const [thinkingOpen, setThinkingOpen] = useState(true)
  const [totalTokens, setTotalTokens] = useState<TokenBreakdown | null>(null)
  const [sessionUsage, setSessionUsage] = useState<SessionUsage | null>(null)
  const [subagentView, setSubagentView] = useState<string | null>(() => {
    try { return localStorage.getItem('aether:subagentView') } catch { return null }
  })
  const subagentViewRef = useRef<string | null>(null)
  const [subagentMessages, setSubagentMessages] = useState<ChatMessage[]>([])
  const [subagentTokens, setSubagentTokens] = useState<Record<string, {input: number, output: number}>>({})
  const [subagentLoading, setSubagentLoading] = useState(false)
  const mainScrollRef = useRef<number>(0)
  // Persist subagentView across page refreshes
  useEffect(() => {
    if (subagentView) localStorage.setItem('aether:subagentView', subagentView)
    else localStorage.removeItem('aether:subagentView')
  }, [subagentView])
  const subagentScrollRef = useRef<HTMLDivElement | null>(null)
  const hasPendingTools = messages.some(m => m.role === 'tool' && !m.result)
  // Auto-scroll subagent chat when new messages arrive
  useEffect(() => {
    if (subagentScrollRef.current) {
      subagentScrollRef.current.scrollTop = subagentScrollRef.current.scrollHeight
    }
  }, [subagentMessages])
  const fetchSubagentMessages = async (taskId: string, setter: (msgs: ChatMessage[]) => void, setLoading: (v: boolean) => void) => {
    setLoading(true)
    try {
      const res = await fetch(`/api/v1/agents/subagent/${taskId}/messages`, {
        headers: { Authorization: 'Bearer ' + getToken() }
      })
      if (!res.ok) return
      const data = await res.json()
      setter(data.flatMap((m: any) => {
        const fn = (tc: any) => tc.function || tc
        if (m.role === 'assistant' && m.tool_calls?.length) {
          const entries: ChatMessage[] = []
          if (m.reasoning_content || m.content) {
            const c = m.content || m.reasoning_content || ''
            entries.push({ role: 'assistant', content: c, reasoning: c === m.reasoning_content ? undefined : (m.reasoning_content || undefined), duration_ms: m.duration_ms, created_at: m.created_at })
          }
          return entries
        }
        if (m.role === 'tool') {
          let name = 'tool'
          let params: string | undefined
          let result = m.content || ''
          try { const p = JSON.parse(m.content); if (p.name) { name = p.name; result = p.result || result } } catch {}
          const f = fn(m.tool_calls?.[0])
          if (f?.name) name = f.name
          if (f?.arguments) params = typeof f.arguments === 'string' ? f.arguments : JSON.stringify(f.arguments)
          return [{ role: 'tool', content: name, params, result, duration_ms: m.duration_ms, created_at: m.created_at }]
        }
        const finalContent = m.content || (!m.tool_calls?.length ? (m.reasoning_content || '') : '')
        return [{
          role: m.role,
          content: finalContent,
          reasoning: (finalContent === m.reasoning_content) ? undefined : (m.reasoning_content || undefined),
          duration_ms: m.duration_ms,
          created_at: m.created_at,
        }]
      }))
    } catch {} finally { setLoading(false) }
  }
  useEffect(() => {
    if (!isStreaming || !streamingStartedAt.current) { setElapsed(0); return }
    const id = setInterval(() => {
      setElapsed(Math.floor((Date.now() - new Date(streamingStartedAt.current!).getTime()) / 1000))
    }, 1000)
    return () => clearInterval(id)
  }, [isStreaming])
  const ts = () => new Date().toISOString()
  const formatElapsed = (s: number) => s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`

  const [contextWindow, setContextWindow] = useState<number>(0)
  const [reasoningEffort, setReasoningEffort] = useState('')
  const [modelConfigs, setModelConfigs] = useState<ModelConfig[]>([])
  const [modelConfigId, setModelConfigId] = useState('')
  const modelConfigIdRef = useRef('')
  modelConfigIdRef.current = modelConfigId
  const [reasoningEffortOpts, setReasoningEffortOpts] = useState<string[]>([])
  const reasoningEffortRef = useRef('')
  reasoningEffortRef.current = reasoningEffort
  const [autoConfirmTool, setAutoConfirmTool] = useState(true)
  const autoConfirmRef = useRef(true)
  autoConfirmRef.current = autoConfirmTool
  const [pendingConfirm, setPendingConfirm] = useState<{ tool: string; args: string; currentSource?: string } | null>(null)
  const [pendingQuestion, setPendingQuestion] = useState<{ question: string; options?: Array<{ title: string; description?: string } | string>; allowCustom: boolean } | null>(null)
  const sessionApprovedRef = useRef<Set<string>>(new Set())
  const chatClearedRef = useRef(false)

  const appendStreamingReasoning = (chunk: string) => {
    if (needsCollapseRef.current) {
      updateStreamingReasoning('')
      needsCollapseRef.current = false
    }
    const next = streamingReasoningRef.current + chunk
    streamingReasoningRef.current = next
    setCurrentStreamingReasoning(next)
  }

  const updateStreamingReasoning = (val: string) => {
    streamingReasoningRef.current = val
    setCurrentStreamingReasoning(val)
  }
  const sessionIdRef = useRef<string | null>(null)
  const [isLoadingAgents, setIsLoadingAgents] = useState(true)
  const [showHistory, setShowHistory] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showSlashPicker, setShowSlashPicker] = useState(false)
  const [copied, setCopied] = useState(false)
  const [pendingMessages, setPendingMessages] = useState<string[]>([])
  // Tracks socket liveness for the backlog drain (refs don't trigger effects).
  const [wsConnected, setWsConnected] = useState(false)
  const [pendingImages, setPendingImages] = useState<PendingImage[]>([])
  const pendingImagesRef = useRef<PendingImage[]>([])
  pendingImagesRef.current = pendingImages

  const uploadAgentImage = useCallback(async (file: File, sessionId: string): Promise<string> => {
    const form = new FormData()
    form.append('file', file)
    const res = await fetch(`/api/v1/agent-sessions/${sessionId}/attachments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${getToken()}` },
      body: form,
    })
    if (!res.ok) throw new Error(`upload failed: ${res.status}`)
    const data = await res.json()
    return data.id as string
  }, [])

  const addPendingImage = useCallback((file: File) => {
    const blobUrl = URL.createObjectURL(file)
    const pid: PendingImage = { id: '', blobUrl, filename: file.name, uploading: true }
    setPendingImages(prev => [...prev, pid])
    // Upload immediately
    const sid = sessionIdRef.current
    if (!sid) {
      setPendingImages(prev => prev.map(p => p.blobUrl === blobUrl ? { ...p, uploading: false } : p))
      return
    }
    uploadAgentImage(file, sid).then(attId => {
      setPendingImages(prev => prev.map(p => p.blobUrl === blobUrl ? { ...p, id: attId, uploading: false } : p))
    }).catch(() => {
      setPendingImages(prev => prev.map(p => p.blobUrl === blobUrl ? { ...p, uploading: false } : p))
    })
  }, [uploadAgentImage])

  const removePendingImage = useCallback((blobUrl: string) => {
    setPendingImages(prev => prev.filter(p => p.blobUrl !== blobUrl))
    URL.revokeObjectURL(blobUrl)
  }, [])

  // Register native paste listener when session is active
  useEffect(() => {
    if (!inputRef.current) return
    const el = inputRef.current
    const handler = (e: Event) => {
      const ce = e as ClipboardEvent
      if (!ce.clipboardData) return
      for (let i = 0; i < ce.clipboardData.items.length; i++) {
        if (ce.clipboardData.items[i].kind === 'file' && ce.clipboardData.items[i].type.startsWith('image/')) {
          ce.preventDefault()
          const file = ce.clipboardData.items[i].getAsFile()
          if (file) { addPendingImage(file); return }
        }
      }
      for (let i = 0; i < ce.clipboardData.files.length; i++) {
        if (ce.clipboardData.files[i].type.startsWith('image/')) {
          ce.preventDefault()
          addPendingImage(ce.clipboardData.files[i])
          return
        }
      }
    }
    el.addEventListener('paste', handler)
    return () => el.removeEventListener('paste', handler)
  }, [_sessionId])

  const handleDrop = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    const files = Array.from(e.dataTransfer.files).filter(f => f.type.startsWith('image/'))
    if (files.length === 0) return
    e.preventDefault()
    for (const file of files) {
      addPendingImage(file)
    }
  }, [addPendingImage])

  const handleDragOver = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (Array.from(e.dataTransfer.types).includes('Files')) {
      e.preventDefault()
    }
  }, [])

  const wsRef = useRef<WebSocket | null>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const messageListRef = useRef<HTMLDivElement>(null)
  const streamingTextRef = useRef('')
  const reconnectAttemptsRef = useRef(0)
  const processingRef = useRef(false)
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const sessionReqIdRef = useRef(0)
  // Last processed stream seq (F1): replayed/duplicated events with
  // seq <= lastSeq are dropped. Jumped forward by reconnect_sync's server_seq.
  const lastSeqRef = useRef(0)
  // Throttles watchdog/resync-triggered reconnects (min interval between them).
  const lastResyncRequestRef = useRef(0)
  const [retryNotice, setRetryNotice] = useState<{ attempt: number; max: number; error: string } | null>(null)

  // Sends a throttled `reconnect` to reconcile against the authoritative DB
  // state (used by the resync marker and the staleness watchdog).
  const requestResync = useCallback(() => {
    const now = Date.now()
    if (now - lastResyncRequestRef.current < 30000) return
    lastResyncRequestRef.current = now
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'reconnect', last_message_id: '' }))
    }
  }, [])

  // Staleness watchdog (F6): a result-less tool older than the largest
  // plausible tool window means its tool_result was lost mid-connection —
  // reconcile from the DB instead of spinning forever.
  useEffect(() => {
    const age = oldestPendingToolAgeMs(messages, Date.now())
    if (age !== null && age > 120000) requestResync()
  }, [messages, requestResync])
  const resizeRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const selectedAgentRef = useRef<Agent | null>(null)
  const agentsRef = useRef<Agent[]>([])
  agentsRef.current = agents
  // The scope key that already got its automatic "start a chat" attempt, so an
  // agents refetch cannot create a second empty session for the same scope.
  const autoStartedScopeRef = useRef<string | null>(null)
  // The last scope this panel attached a socket for; used to close the previous
  // notebook's connection when the user navigates between notebooks.
  const lastScopeRef = useRef<string>(scopeSuffix)
  // Guards against resolving the same external resume request twice when the
  // caller does not clear the prop.
  const handledResumeRef = useRef<string | null>(null)
  const lastScrollTimeRef = useRef(0)
  const prevScrollHeightRef = useRef(0)
  const isProgrammaticScrollRef = useRef(false)
  const forceScrollRef = useRef(false)
  const wasAtBottomRef = useRef(false)
  selectedAgentRef.current = selectedAgent

  const queryClient = useQueryClient()

  const scrollIntervalsRef = useRef<Set<ReturnType<typeof setInterval>>>(new Set())
  useEffect(() => {
    return () => {
      for (const id of scrollIntervalsRef.current) clearInterval(id)
      scrollIntervalsRef.current.clear()
    }
  }, [])

  const scrollToCell = useCallback((cellId: string) => {
    let attempts = 0
    const interval = setInterval(() => {
      const el = document.getElementById('cell-' + cellId)
      if (el) {
        clearInterval(interval)
        scrollIntervalsRef.current.delete(interval)
        el.scrollIntoView({ behavior: 'smooth', block: 'center' })
        el.classList.add('cell-flash')
        setTimeout(() => el.classList.remove('cell-flash'), 3000)
      } else if (++attempts >= 50) {
        clearInterval(interval)
        scrollIntervalsRef.current.delete(interval)
      }
    }, 100)
    scrollIntervalsRef.current.add(interval)
  }, [])

  useEffect(() => {
    api.get<Agent[]>('/api/v1/agents')
      .then(setAgents)
      .catch(() => setError('Failed to load agents'))
      .finally(() => setIsLoadingAgents(false))
    api.get<ModelConfig[]>('/api/v1/model-configs')
      .then(setModelConfigs)
      .catch(() => {})
  }, [])

  // The Agents tour only makes sense once the org has an agent to select.
  useTourAutoStart('agents', agents.length > 0)
  const { active: activeTour } = useTours()

  // Typing `/` opens the command picker; the Agents tour advances on it.
  useEffect(() => {
    if (showSlashPicker) emitTourEvent('slash.opened')
  }, [showSlashPicker])

  // Step 5 (index 4) explains the session controls, not the composer. The
  // skills step advanced as soon as the picker opened, so clear the draft and
  // close it there — otherwise the picker floats over the controls the next
  // step points at.
  useEffect(() => {
    if (activeTour?.id !== 'agents' || activeTour.index !== 4) return
    setShowSlashPicker(false)
    setInput('')
  }, [activeTour])

  const MODEL_CONFIG_KEY = 'aether:lastModelConfigId'
  const REASONING_EFFORT_KEY = 'aether:lastReasoningEffort'

  useEffect(() => {
    if (selectedAgent) {
      const params = selectedAgent.model_config_params || {}
      const opts = params['reasoning_effort_options']
      setReasoningEffortOpts(Array.isArray(opts) ? opts as string[] : [])
      const def = params['reasoning_effort']
      const defaultEffort = typeof def === 'string' ? def : ''
      setModelConfigId(selectedAgent.model_config_id ?? '')
      setReasoningEffort(defaultEffort)
      try {
        const savedModelConfig = localStorage.getItem(MODEL_CONFIG_KEY)
        if (savedModelConfig) setModelConfigId(savedModelConfig)
        const savedEffort = localStorage.getItem(REASONING_EFFORT_KEY)
        if (savedEffort) setReasoningEffort(savedEffort)
      } catch { /* ignore */ }
    }
  }, [selectedAgent])

  useEffect(() => {
    return () => {
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current)
        reconnectTimerRef.current = null
      }
      if (wsRef.current) {
        suppressSocketReconnect(wsRef.current)
        wsRef.current.onclose = null
        wsRef.current.onerror = null
        wsRef.current.onmessage = null
        wsRef.current.close()
        wsRef.current = null
      }
    }
  }, [])

  // Send page context to backend when it changes
  useEffect(() => {
    if (wsRef.current?.readyState === WebSocket.OPEN && pageContext) {
      wsRef.current.send(JSON.stringify({
        type: 'set_page_context',
        page_context: { type: pageContext.type, id: pageContext.id || '', title: pageContext.title || '' },
      }))
    }
  }, [pageContext])

  useEffect(() => {
    // Page mode owns its connection lifecycle via the initialSessionId effect.
    if (initialSessionId || isLoadingAgents) return
    const availableAgents = agentsRef.current
    if (availableAgents.length === 0) return

    // Navigating to another notebook (or flipping scope) must not keep the
    // previous notebook's socket alive: connectWebSocket would close it on the
    // next restore anyway, but clearing here also handles a scope with no chat.
    if (lastScopeRef.current !== scopeSuffix) {
      lastScopeRef.current = scopeSuffix
      sessionReqIdRef.current++
      suppressSocketReconnect(wsRef.current)
      try { wsRef.current?.close() } catch { /* ignore */ }
      wsRef.current = null
      // Drop the previous scope's transcript before restoring this one.
      setSelectedAgent(null)
      sessionIdRef.current = null
      _setSessionId(null)
      setMessages([])
      setTasks([])
      setSessionTitle(null)
      setShowHistory(false)
    }

    // A live session already connected to this scope is left alone.
    if (sessionIdRef.current && wsRef.current && wsRef.current.readyState === WebSocket.OPEN) return

    const savedState = loadChatState()
    const lastSessionId = localStorage.getItem(lastSessionKey)
    const rememberedAgentID = selectedAgentRef.current?.id || localStorage.getItem(LAST_AGENT_KEY)
    const fallbackAgent = availableAgents.find(a => a.id === rememberedAgentID) ?? availableAgents[0]

    // 1) Full restore: saved state with matching agent + messages
    if (savedState && savedState.messages && savedState.messages.length > 0) {
      const agent = availableAgents.find((a) => a.id === savedState.agentId) ?? fallbackAgent
      if (agent) {
        setSelectedAgent(agent)
        setSessionId(savedState.sessionId)
        setMessages(savedState.messages)
        setTasks(savedState.tasks || [])
        if (savedState.totalTokens) setTotalTokens(savedState.totalTokens)
        if (savedState.contextWindow) setContextWindow(savedState.contextWindow)
        if (savedState.sessionUsage) setSessionUsage(savedState.sessionUsage)
        if (savedState.hasCompacted) setHasCompacted(true)
        forceScrollRef.current = true
        connectWebSocket(savedState.sessionId)
        return
      }
    }

    // 2) Reconnect to last session even without saved messages
    if (lastSessionId) {
      const agent = availableAgents.find((a) => a.id === (savedState?.agentId || rememberedAgentID)) ?? fallbackAgent
      if (agent) {
        setSelectedAgent(agent)
        setSessionId(lastSessionId)
        setMessages([])
        forceScrollRef.current = true
        connectWebSocket(lastSessionId)
        return
      }
    }

    // 3) This scope has no chat yet: start one so a notebook always opens onto
    // its own conversation. `autoStartedScopeRef` makes that once per scope.
    if (fallbackAgent && autoStartedScopeRef.current !== scopeSuffix) {
      autoStartedScopeRef.current = scopeSuffix
      setSelectedAgent(fallbackAgent)
      void startSession(fallbackAgent)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeSuffix, chatStateKey, lastSessionKey, isLoadingAgents, initialSessionId])

  // Scope/notebook changes must not leak the previous chat's draft into the
  // new one; each scope keeps its own composer draft.
  useEffect(() => {
    try { setInput(localStorage.getItem(draftKey) || '') } catch { setInput('') }
  }, [draftKey])

  // The panel unmounts when closed; drop its socket then (scope changes handle
  // their own close above).
  useEffect(() => () => {
    sessionReqIdRef.current++
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }
    suppressSocketReconnect(wsRef.current)
    try { wsRef.current?.close() } catch { /* ignore */ }
    wsRef.current = null
  }, [])

  // Page mode: the route owns the session id. Open it instead of the
  // localStorage restore path. ChatPage keeps the URL in sync afterwards, and
  // the sessionIdRef guard skips the refetch/reconnect when the URL already
  // points at the session this panel just opened.
  useEffect(() => {
    if (!initialSessionId || isLoadingAgents || agents.length === 0) return
    if (sessionIdRef.current === initialSessionId) return
    let cancelled = false
    void (async () => {
      try {
        const sess = await api.get<AgentSession>(`/api/v1/sessions/${initialSessionId}`)
        if (cancelled) return
        const agent = agents.find((a) => a.id === sess.agent_id)
        if (agent) setSelectedAgent(agent)
        localStorage.setItem(LAST_AGENT_KEY, sess.agent_id)
        await resumeSession(initialSessionId, agent?.id ?? sess.agent_id, () => !cancelled)
      } catch {
        if (!cancelled) setError('Failed to open session')
      }
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialSessionId, agents, isLoadingAgents])

  // A notebook Chats drawer row asked to continue a session. Switch to the
  // notebook scope first when needed (the next render resolves the request),
  // then open it in place instead of the read-only viewer.
  useEffect(() => {
    if (!resumeRequest) return
    if (handledResumeRef.current === resumeRequest.id) return
    if (resumeRequest.notebookId && notebookId === resumeRequest.notebookId && scope !== 'notebook') {
      try { localStorage.setItem(SCOPE_KEY, 'notebook') } catch { /* ignore */ }
      setScopePreference('notebook')
      return
    }
    handledResumeRef.current = resumeRequest.id
    void resumeSession(resumeRequest.id, resumeRequest.agentId)
    onResumeHandled?.()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resumeRequest, scope, notebookId])

  const loadChatState = (): AgentChatState | null => {
    try {
      const raw = localStorage.getItem(chatStateKey)
      if (raw) return JSON.parse(raw)
    } catch { /* ignore */ }
    return null
  }

  const saveChatState = (agentId: string, sessionId: string, msgs: ChatMessage[], tks?: AgentTaskItem[], tok?: TokenBreakdown, cw?: number, usage?: SessionUsage | null, compacted?: boolean) => {
    try {
      const lastId = msgs.length > 0 ? msgs[msgs.length - 1].id : undefined
      localStorage.setItem(chatStateKey, JSON.stringify({ agentId, sessionId, messages: msgs, tasks: tks, totalTokens: tok, contextWindow: cw, sessionUsage: usage ?? null, hasCompacted: !!compacted, lastMessageId: lastId, modelConfigId: modelConfigIdRef.current || undefined }))
    } catch { /* ignore */ }
  }

  const clearChatState = () => {
    try { localStorage.removeItem(chatStateKey) } catch { /* ignore */ }
    try { localStorage.removeItem(draftKey) } catch {}
    setSubagentTokens({})
    setHasCompacted(false)
    setSessionUsage(null)
  }

  // Session switches must not leak the previous session's context: the meter
  // would otherwise show a stale percent/window until the first token_update
  // (context_current outranks the freshly seeded session_usage.context_tokens).
  const resetMeterState = useCallback(() => {
    setTotalTokens(null)
    setContextWindow(0)
    setSessionUsage(null)
    setHasCompacted(false)
  }, [])

  // The server's session usage snapshot is authoritative (it survives
  // compaction and subagents). A null/missing snapshot means "keep previous".
  const applyServerUsage = useCallback((usage?: SessionUsage | null) => {
    if (!usage) return
    setSessionUsage(usage)
    if (usage.context_window > 0) setContextWindow(usage.context_window)
  }, [])

  // Seed the meter from the REST snapshot when resuming/attaching to a session;
  // the live token_update/done events keep it fresh afterwards. Failures are
  // silent — the WS stream will correct any stale value.
  const loadSessionUsage = useCallback((sid: string) => {
    api.get<SessionUsage>(`/api/v1/agents/sessions/${sid}/usage`)
      .then((usage) => {
        if (!usage || sessionIdRef.current !== sid) return
        // An empty session snapshot would render a visible 0↑ / 0↓ meter.
        const hasData = usage.context_window > 0 || usage.context_tokens > 0 ||
          usage.input > 0 || usage.output > 0 || usage.model_calls > 0 ||
          usage.subagent_input > 0 || usage.subagent_output > 0
        if (!hasData) return
        applyServerUsage(usage)
      })
      .catch(() => { /* live WS will refresh */ })
  }, [applyServerUsage])

  const connectWebSocket = useCallback((sid: string, opts?: { seedUsage?: boolean }) => {
    // A pending reconnect for a previous socket must not fire after this one.
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }
    // Close any existing connection, suppressing its reconnect logic.
    if (wsRef.current) {
      suppressSocketReconnect(wsRef.current)
      try { wsRef.current.close() } catch {}
      wsRef.current = null
    }
    const token = getToken()
    const adminParam = localStorage.getItem('aether_admin_mode') === 'true' ? '&admin_mode=true' : ''
    const ws = new WebSocket(WS_URL + sid + '?token=' + token + adminParam)
    wsRef.current = ws
    lastSeqRef.current = 0
    setRetryNotice(null)
    // Brand-new sessions start empty (their first token_update carries usage),
    // so skip the REST seed and keep the meter hidden until there is data.
    if (opts?.seedUsage !== false) loadSessionUsage(sid)

    ws.onopen = () => {
        reconnectAttemptsRef.current = 0
        setWsConnected(true)
        const e = reasoningEffortRef.current
        if (e) { ws.send(JSON.stringify({ type: 'set_reasoning_effort', reasoning_effort: e })) }
        if (pageContext) { ws.send(JSON.stringify({ type: 'set_page_context', page_context: { type: pageContext.type, id: pageContext.id || '', title: pageContext.title || '' } })) }
        ws.send(JSON.stringify({ type: 'set_admin_mode', admin_mode: localStorage.getItem('aether_admin_mode') === 'true' }))
        const savedState = loadChatState()
        const lastId = savedState?.lastMessageId || ''
        ws.send(JSON.stringify({ type: 'reconnect', last_message_id: lastId }))
      }

      ws.onmessage = (event) => {
        const msg: WSMessage = JSON.parse(event.data)
        // Resumable stream (F1): drop replayed/duplicated events. reconnect_sync
        // carries no seq and always applies; it jumps lastSeq forward instead.
        const seq = (msg as { seq?: unknown }).seq
        if (typeof seq === 'number') {
          if (seq <= lastSeqRef.current) return
          lastSeqRef.current = seq
        }
        switch (msg.type) {
          case 'token':
            setIsStreaming(true)
            setRetryNotice(null)
            if (!streamingStartedAt.current) streamingStartedAt.current = ts()
            setCurrentStreamingText((prev) => { const next = prev + msg.data; streamingTextRef.current = next; return next })
            break
          case 'reasoning':
            setIsStreaming(true); if (!streamingStartedAt.current) streamingStartedAt.current = ts(); appendStreamingReasoning(msg.data); break
          case 'tool_call':
            setMessages((prev) => [...prev, { id: crypto.randomUUID(), role: 'tool', content: msg.tool, tool_call_id: (msg as { tool_call_id?: string }).tool_call_id, params: msg.params, reasoning: msg.reasoning || streamingReasoningRef.current || undefined, duration_ms: msg.duration_ms, created_at: ts() }])
            if (streamingReasoningRef.current) { needsCollapseRef.current = true; updateStreamingReasoning('') }
            break
          case 'tool_confirm_required':
            if (autoConfirmRef.current || sessionApprovedRef.current.has(msg.tool_name)) {
              wsRef.current?.send(JSON.stringify({ type: 'tool_confirm', approved: true, content: msg.tool_name }))
            } else {
              setPendingConfirm({ tool: msg.tool_name, args: msg.tool_args, currentSource: (msg as any).current_source || '' })
            }
            break
          case 'question':
            setPendingQuestion({ question: msg.question, options: msg.options, allowCustom: msg.allow_custom })
            break
          case 'tool_result':
            setMessages((prev) => applyToolResult(prev, {
              tool: msg.tool,
              tool_call_id: (msg as { tool_call_id?: string }).tool_call_id,
              params: msg.params,
              result: msg.result,
              error: (msg as { error?: string }).error,
              duration_ms: msg.duration_ms,
              tokens_direct: (msg as { tokens_direct?: number }).tokens_direct,
            })); break
          case 'resync':
            // Server dropped an event for this connection — reconcile now.
            requestResync(); break
          case 'llm_retry': {
            const r = msg as { attempt?: number; max_attempts?: number; error?: string }
            setRetryNotice({ attempt: r.attempt ?? 0, max: r.max_attempts ?? 0, error: r.error ?? '' })
            break
          }
          case 'steering': {
            // The engine folded a mid-turn follow-up into the running turn.
            // Sender already rendered it optimistically (deduped here); other
            // viewers sharing the session append it in stream order.
            const content = (msg as { content?: string }).content ?? ''
            if (content) setMessages((prev) => applySteeringMessage(prev, content))
            break
          }
          case 'steering_accepted':
            // Server took the follow-up into the running turn. Streaming state
            // already reflects this; nothing to render.
            setIsStreaming(true)
            if (!streamingStartedAt.current) streamingStartedAt.current = ts()
            break
          case 'steering_busy': {
            // Mailbox full: hold for the backlog drain (already rendered
            // optimistically at send time — queue without re-appending).
            const content = (msg as { content?: string }).content ?? ''
            if (content) setPendingMessages((prev) => (prev.includes(content) ? prev : [...prev, content]))
            break
          }
          case 'cell_created':
            if (notebookId) queryClient.invalidateQueries({ queryKey: ['notebook', notebookId] }); scrollToCell(msg.cell_id); break
          case 'cell_output':
            if (notebookId) queryClient.setQueryData(['notebook', notebookId], (old: any) => old ? { ...old, cells: old.cells.map((c: any) => c.id === msg.cell_id ? { ...c, outputs: msg.outputs as any[] } : c) } : old); scrollToCell(msg.cell_id); break
          case 'cell_updated': scrollToCell(msg.cell_id); break
          case 'reconnect_sync': {
            // Authoritative DB state replaces the list. The mapping folds
            // persisted tool results into their calls (F4) and the server_seq
            // jumps the stream clock past anything already reconciled (F1).
            const serverMsgs = mapServerMessagesToChat((msg as { messages?: any }).messages)
            if (serverMsgs.length > 0) setMessages(serverMsgs)
            if (serverMsgs.some((m) => m.role === 'compaction')) setHasCompacted(true)
            const serverSeq = (msg as { server_seq?: unknown }).server_seq
            if (typeof serverSeq === 'number' && serverSeq > lastSeqRef.current) lastSeqRef.current = serverSeq
            streamingTextRef.current = ''; setCurrentStreamingText('')
            setRetryNotice(null)
            const running = (msg as any).running
            setIsStreaming(!!running)
            if (running && !streamingStartedAt.current) streamingStartedAt.current = ts()
            applyServerUsage(msg.session_usage)
            break
          }
          case 'context_compacted': {
            const summary = (msg as any).summary as string
            const tokens = (msg as any).tokens as TokenBreakdown | undefined
            const before = tokens?.input ?? 0
            const after = tokens?.context_current
            setMessages((prev) => [...prev, { id: crypto.randomUUID(), role: 'compaction', content: summary, tokens_before: before, tokens_after: after, created_at: ts() }])
            // token_update fired before the compaction check and `done` carries
            // no context_current, so without this the headline keeps showing the
            // pre-compaction prompt size. Patch only the after-count: the rest
            // of the event's breakdown describes the summarization call.
            setTotalTokens(prev => prev ? { ...prev, context_current: tokens?.context_current ?? prev.context_current } : prev)
            setHasCompacted(true)
            break
          }
          case 'done': {
            setIsStreaming(false); needsCollapseRef.current = false; setRetryNotice(null)
            const tk = (msg as any).data?.tokens as TokenBreakdown | undefined
            const dm = tk?.duration_ms
            const finalText = streamingTextRef.current
            const finalReasoning = ((msg as any).data?.reasoning as string) || streamingReasoningRef.current || undefined
            updateStreamingReasoning('')
            if (finalText) { setMessages((prev) => [...prev, { id: crypto.randomUUID(), role: 'assistant', content: finalText, reasoning: finalReasoning, duration_ms: dm, created_at: ts() }]); streamingTextRef.current = ''; setCurrentStreamingText('') }
            else if (msg.data && 'content' in msg.data && msg.data.content) { setMessages((prev) => [...prev, { id: crypto.randomUUID(), role: 'assistant', content: (msg.data as any).content, reasoning: finalReasoning, duration_ms: dm, created_at: ts() }]) }
            if (tk) setTotalTokens(prev => mergeTokenBreakdown(prev, tk))
            applyServerUsage(msg.data?.session_usage)
            setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 50); break
          }
          case 'subagent_message':
            if (subagentViewRef.current === msg.task_id) {
              const fn = (tc: any) => tc?.function || tc
              setSubagentMessages((prev) => {
                const next = [...prev]
                if (msg.role === 'assistant' && msg.tool_calls?.length) {
                  if (msg.reasoning_content || msg.content) {
                    const c = msg.content || msg.reasoning_content || ''
                    next.push({ role: 'assistant', content: c, reasoning: c === msg.reasoning_content ? undefined : (msg.reasoning_content || undefined), duration_ms: msg.duration_ms, created_at: new Date().toISOString() })
                  }
                } else if (msg.role === 'tool') {
                  let name = 'tool'
                  let result = msg.content || ''
                  try { const p = JSON.parse(msg.content); if (p.name) { name = p.name; result = p.result || result } } catch {}
                  const f = fn(msg.tool_calls?.[0])
                  if (f?.name) name = f.name
                  const params = f?.arguments ? (typeof f.arguments === 'string' ? f.arguments : JSON.stringify(f.arguments)) : undefined
                  next.push({ role: 'tool', content: name, params, result, duration_ms: msg.duration_ms, created_at: new Date().toISOString() })
                } else {
                  const c = msg.content || (!msg.tool_calls?.length ? (msg.reasoning_content || '') : '')
                  next.push({ role: msg.role, content: c, reasoning: c === msg.reasoning_content ? undefined : (msg.reasoning_content || undefined), duration_ms: msg.duration_ms, created_at: new Date().toISOString() })
                }
                return next
              })
            }
            break
          case 'subagent_status':
            if (msg.tokens_input || msg.tokens_output) {
              setSubagentTokens(prev => ({ ...prev, [msg.task_id]: { input: msg.tokens_input || 0, output: msg.tokens_output || 0 } }))
            }
            applyServerUsage(msg.session_usage)
            setMessages((prev) => {
              const existing = prev.findIndex(m => m.role === 'subagent' && m.content === msg.task_id)
              const subagentMsg: ChatMessage = {
                id: crypto.randomUUID(), role: 'subagent', content: msg.task_id,
                params: JSON.stringify({ goal: msg.goal, status: msg.status, error: msg.error }),
                result: msg.status === 'completed' || msg.status === 'failed' ? JSON.stringify(msg.result || msg.status) : undefined,
                duration_ms: msg.duration_ms,
                created_at: ts(),
              }
              if (existing >= 0) {
                const updated = [...prev]
                updated[existing] = subagentMsg
                return updated
              }
              return [...prev, subagentMsg]
            }); break
          case 'error':
            updateStreamingReasoning(''); setIsStreaming(false); needsCollapseRef.current = false; setRetryNotice(null)
            // Keep any partially streamed text, then reconcile against the DB:
            // the failure is persisted server-side and reconnect_sync is the
            // truth (F7). Without this the panel dead-ends on a bare error.
            setMessages((prev) => {
              const next = [...prev]
              if (streamingTextRef.current) {
                next.push({ id: crypto.randomUUID(), role: 'assistant', content: streamingTextRef.current, created_at: ts() })
                streamingTextRef.current = ''; setCurrentStreamingText('')
              }
              next.push({ id: crypto.randomUUID(), role: 'assistant', content: 'Error: ' + msg.message, created_at: ts() })
              return next
            }); setTasks((prev) => prev.map((t) => t.status === 'in_progress' ? { ...t, status: 'pending' as const } : t)); requestResync(); setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 50); break
          case 'cancelled':
            setIsStreaming(false); needsCollapseRef.current = false; setTasks((prev) => prev.map((t) => t.status === 'in_progress' ? { ...t, status: 'pending' as const } : t))
            const cancelledText = streamingTextRef.current; setMessages((prev) => [...prev, { id: crypto.randomUUID(), role: 'assistant', content: cancelledText ? cancelledText + '\n\n*[Cancelled]*' : '*[Cancelled]*', created_at: ts() }]); streamingTextRef.current = ''; setCurrentStreamingText(''); updateStreamingReasoning(''); break
          case 'slash_result':
            setIsStreaming(false)
            if (msg.command === 'new') { clearChatState(); if (selectedAgentRef.current) { closeWS(); startSession(selectedAgentRef.current) } }
            else if (msg.command === 'summarize' && msg.data) {
              const d = msg.data as { session_id: string; summary: string }
              if (d.session_id) { closeWS(); connectToSession(d.session_id); const sm = [{ role: 'assistant', content: 'Previous session summary:\n\n' + d.summary, created_at: ts() }]; setMessages(sm); if (selectedAgentRef.current) saveChatState(selectedAgentRef.current.id, d.session_id, sm) }
              else { setMessages((prev) => [...prev, { role: 'assistant', content: (msg.data as any).summary ? 'Summary: ' + (msg.data as any).summary : JSON.stringify(msg.data), created_at: ts() }]) }
            }
            else if (msg.data) setMessages((prev) => [...prev, { role: 'assistant', content: JSON.stringify(msg.data, null, 2), created_at: ts() }])
            break
          
          case 'token_update':
            setTotalTokens(prev => mergeTokenBreakdown(prev, msg.tokens))
            applyServerUsage(msg.session_usage)
            break
          case 'tasks_updated':
            setTasks((prev) => { const inc = msg.data as AgentTaskItem[]; const m = [...prev]; for (const t of inc) { const idx = m.findIndex((x) => x.id === t.id); if (idx >= 0) m[idx] = { ...m[idx], ...t, ...(t.description ? {} : { description: m[idx].description }) }; else m.push(t) }; return m }); break
        }
      }

    ws.onclose = () => {
      if ((ws as ReconnectSuppressibleSocket).__suppressReconnect) return
      if (wsRef.current !== ws) return
      setWsConnected(false)
      if (reconnectTimerRef.current) return
      wsRef.current = null
      if (reconnectAttemptsRef.current < 5) {
        const delay = Math.min(1000 * Math.pow(2, reconnectAttemptsRef.current), 15000)
        reconnectAttemptsRef.current += 1
        reconnectTimerRef.current = setTimeout(() => { reconnectTimerRef.current = null; connectWebSocket(sid) }, delay)
      } else {
        reconnectAttemptsRef.current = 0
        if (pageMode) {
          // Keep the deep link and the cached transcript: a sustained outage
          // must not silently replace the shared chat with a new session.
          setError('Connection lost. Reload the page to reconnect.')
          setIsStreaming(false)
        } else {
          clearChatState()
          if (selectedAgentRef.current) startSession(selectedAgentRef.current)
        }
      }
    }

    ws.onerror = () => {
      if ((ws as ReconnectSuppressibleSocket).__suppressReconnect) return
      if (wsRef.current !== ws) return
      setError('WebSocket connection failed')
      setIsStreaming(false)
    }
  }, [notebookId, chatStateKey, queryClient, scrollToCell, loadSessionUsage, pageMode])

  const startSession = async (agent: Agent) => {
    const reqId = ++sessionReqIdRef.current
    // The notebook attachment follows the scope: a global chat opened from a
    // notebook is standalone, while a notebook chat is linked to it.
    const sessionNotebookID = scope === 'notebook' ? notebookId : undefined
    try {
      const res = await api.post<{ session_id: string; context_window?: number }>('/api/v1/agents/' + agent.id + '/session', {
        notebook_id: sessionNotebookID || null,
        page_context: pageContext || (notebookId ? { type: 'notebook', id: notebookId } : null),
      })
      if (reqId !== sessionReqIdRef.current) return // stale — superseded by newer startSession
      setSessionId(res.session_id)
      setSessionTitle(null)
      setSelectedAgent(agent)
      localStorage.setItem(LAST_AGENT_KEY, agent.id)
      setMessages([])
      setError(null)
      setTasks([])
      resetMeterState()
      setContextWindow(res.context_window ?? 0)
      connectWebSocket(res.session_id, { seedUsage: false })
      onSessionChange?.(res.session_id)
      emitTourEvent('session.created')
    } catch {
      if (reqId !== sessionReqIdRef.current) return
      setError('Failed to start session')
    }
  }

  const startSessionRef = useRef<typeof startSession | null>(null)
  useEffect(() => { startSessionRef.current = startSession })

  // The notebook Chats drawer's "New chat" action opens this panel and asks for
  // a fresh session; startSession links it to the current notebook. When no
  // agent is selected yet the next picker selection starts the new session.
  useEffect(() => {
    const handler = () => {
      chatClearedRef.current = true
      clearChatState()
      setMessages([])
      setTasks([])
      closeWS()
      setSessionId(null)
      setSessionTitle(null)
      const agent = selectedAgentRef.current
      if (agent) void startSessionRef.current?.(agent)
    }
    window.addEventListener('aether:new-agent-chat', handler)
    return () => window.removeEventListener('aether:new-agent-chat', handler)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // resumeSession opens an existing session by id: seed the transcript from
  // REST, then let the WS reconnect_sync take over. Shared by the history
  // resume action and the /chats/:id page.
  const resumeSession = async (sid: string, agentIdForSave?: string, isActive?: () => boolean) => {
    closeWS()
    setSessionId(sid)
    resetMeterState()
    try {
      const msgs = await api.get<Array<{ id: string; role: string; content: string; reasoning_content?: string; image_ids?: string[]; duration_ms?: number; tokens_direct?: number; tokens_after?: number; created_at?: string }>>(`/api/v1/sessions/${sid}/messages`)
      const formatted = mapServerMessagesToChat(msgs)
      setMessages(formatted)
      setError(null)
      if (formatted.some((m) => m.role === 'compaction')) setHasCompacted(true)
      const aid = agentIdForSave ?? selectedAgentRef.current?.id
      if (aid) {
        // A notebook chat list can expose sessions from several agents; follow
        // the session's agent so the model controls match the transcript.
        const agent = agents.find(a => a.id === aid)
        if (agent) {
          setSelectedAgent(agent)
          selectedAgentRef.current = agent
          try { localStorage.setItem(LAST_AGENT_KEY, aid) } catch { /* ignore */ }
        }
        saveChatState(aid, sid, formatted, undefined)
      }
    } catch {
      setMessages([])
    }
    // A superseded resume (route changed or panel unmounted) must not connect
    // a WebSocket or fire onSessionChange — that would hijack navigation.
    if (isActive && !isActive()) return
    setIsStreaming(false)
    connectWebSocket(sid)
    onSessionChange?.(sid)
  }

  const connectToSession = (sessionID: string) => {
    setSessionId(sessionID)
    setSessionTitle(null)
    setMessages([])
    setTasks([])
    resetMeterState()
    // The fork starts with an empty summary-only context; its first
    // token_update carries the server usage, so skip the REST seed.
    connectWebSocket(sessionID, { seedUsage: false })
    onSessionChange?.(sessionID)
  }

  const closeWS = () => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }
    suppressSocketReconnect(wsRef.current)
    try { wsRef.current?.close() } catch { /* already closed */ }
    wsRef.current = null
  }

  // The explicit start-over action: clear this scope's transcript and open a
  // fresh session with the same agent (linked to the notebook in notebook
  // scope). Kept separate from /new so the button works before the socket is
  // connected.
  const startNewChat = () => {
    chatClearedRef.current = true
    clearChatState()
    try { localStorage.removeItem(lastSessionKey) } catch { /* ignore */ }
    setMessages([])
    setTasks([])
    setSessionTitle(null)
    setShowHistory(false)
    closeWS()
    sessionIdRef.current = null
    _setSessionId(null)
    const agent = selectedAgentRef.current
    if (agent) void startSession(agent)
  }

  // Flip between the notebook's chat and the global chat. Each scope restores
  // its own transcript; the choice is remembered for the next visit.
  const changeScope = (next: 'notebook' | 'global') => {
    if (next === scope) return
    try { localStorage.setItem(SCOPE_KEY, next) } catch { /* ignore */ }
    closeWS()
    sessionIdRef.current = null
    _setSessionId(null)
    setSelectedAgent(null)
    setMessages([])
    setTasks([])
    setSessionTitle(null)
    setShowHistory(false)
    setScopePreference(next)
  }

  const cancelExecution = () => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'cancel' }))
    }
  }

  const sendText = (text: string, skipQueue = false) => {
    if (!text.trim()) return

    // Optimistic /new: handle before connection check so it can recover
    // from a disconnected state by starting a fresh session.
    if (text.startsWith('/') && text.slice(1).trim().toLowerCase() === 'new') {
      chatClearedRef.current = true
      clearChatState()
      setMessages([])
      setTasks([])
      closeWS()
      if (selectedAgentRef.current) startSession(selectedAgentRef.current)
      return
    }

    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
      if (!skipQueue) {
        // Offline fallback: queue for the drain effect, which sends once the
        // socket is open. (Previously the message was dropped here.)
        setPendingMessages((prev) => [...prev, text])
        setMessages((prev) => [...prev, { role: 'user', content: text, created_at: ts() }])
        setError('Not connected. Message queued — will send on reconnect.')
        return
      }
      setError('Not connected. Attempting to reconnect...')
      return
    }

    forceScrollRef.current = true
    setTotalTokens(prev => prev || { input: 0, output: 0, reasoning: 0, cache_read: 0, model_calls: 0, system_prompt: 0, skill_override: 0, history: 0, user_message: 0, tool_definitions: 0, tool_calls: 0, tool_results: 0 })

    // Slash commands must bypass the queue — they need to reach the backend
    // immediately, even while streaming.
    if (text.startsWith('/') && !text.toLowerCase().startsWith('/skill:')) {
      const command = text.slice(1).trim()
      setMessages((prev) => [...prev, { role: 'user', content: text, created_at: ts() }])
      wsRef.current.send(JSON.stringify({ type: 'slash_command', command }))
      return
    }

    // Socket is open: send immediately. When idle this starts a new turn;
    // while streaming the server steers it into the running turn instead of
    // queueing (the old behavior held it until done). A backlog (offline or
    // NACK overflow) keeps FIFO order via the queue below.
    if (!skipQueue && pendingMessages.length > 0) {
      setPendingMessages((prev) => [...prev, text])
      setMessages((prev) => [...prev, { role: 'user', content: text, created_at: ts() }])
      return
    }

    // Collect pending image IDs on idle sends only — steering is text-only, so
    // images stay in the composer while a turn is running instead of being
    // silently dropped by the server.
    const images = !isStreaming ? pendingImagesRef.current.filter(p => p.id && !p.uploading).map(p => p.id) : []
    if (images.length > 0) {
      // Clean up blob URLs
      pendingImagesRef.current.forEach(p => URL.revokeObjectURL(p.blobUrl))
      setPendingImages([])
    }

    const msg: Record<string, any> = { type: 'message', content: text }
    if (images.length > 0) {
      msg.images = images
    }
    setMessages((prev) => [...prev, { role: 'user', content: text, images, created_at: ts() }])
    wsRef.current.send(JSON.stringify(msg))
    setIsStreaming(true)
    streamingStartedAt.current = ts()
    streamingTextRef.current = ''
    setCurrentStreamingText('')
  }

  const sendMessage = () => {
    const text = input
    setInput('')
    try { localStorage.removeItem(draftKey) } catch {}
    sendText(text)
  }

  const copyAsMarkdown = () => {
    if (messages.length === 0) return
    const lines: string[] = []
    for (const msg of messages) {
      if (msg.role === 'user') {
        lines.push(`**User:** ${msg.content}`)
        if (msg.images?.length) {
          lines.push(...msg.images.map(() => '  _[Image]_'))
        }
      } else if (msg.role === 'assistant') {
        if (msg.reasoning) {
          const dur = msg.duration_ms ? ` (${msg.duration_ms}ms)` : ''
          lines.push(`> **Thinking:${dur}** ${msg.reasoning}`)
        }
        const dur = msg.duration_ms ? ` (${msg.duration_ms}ms)` : ''
        lines.push(`**Assistant:${dur}** ${msg.content}`)
        if (msg.images?.length) {
          lines.push(...msg.images.map(() => '  _[Image]_'))
        }
      } else if (msg.role === 'tool') {
        const dur = msg.duration_ms ? ` (${msg.duration_ms}ms)` : ''
        lines.push(`**Tool: ${msg.content}${dur}**`)
        if (msg.params) lines.push(`  Params: \`${msg.params}\``)
        if (msg.result) lines.push(`  Result: \`${msg.result.length > 500 ? msg.result.slice(0, 500) + '...' : msg.result}\``)
      }
      lines.push('')
    }
    navigator.clipboard.writeText(lines.join('\n').trim()).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    })
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape' && isStreaming) {
      e.preventDefault()
      cancelExecution()
      return
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      if (showSlashPicker) {
        return
      }
      sendMessage()
    }
    if (e.key === ' ' && showSlashPicker) {
      setShowSlashPicker(false)
    }
  }

  const scrollHandlerRef = useRef<((e: Event) => void) | null>(null)
  const scrollRefCb = useCallback((el: HTMLDivElement | null) => {
    if (messageListRef.current && scrollHandlerRef.current) {
      messageListRef.current.removeEventListener('scroll', scrollHandlerRef.current)
    }
    messageListRef.current = el
    if (el) {
      el.style.setProperty('overflow-anchor', 'none')
      const handler = () => {
        if (isProgrammaticScrollRef.current) {
          isProgrammaticScrollRef.current = false
          return
        }
        lastScrollTimeRef.current = Date.now()
        const el = messageListRef.current
        if (el) {
          const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 30
          wasAtBottomRef.current = nearBottom
        } else {
          wasAtBottomRef.current = false
        }
      }
      scrollHandlerRef.current = handler
      el.addEventListener('scroll', handler, { passive: true })
    } else {
      scrollHandlerRef.current = null
    }
  }, [])

  useLayoutEffect(() => {
    const el = messageListRef.current
    if (!el) return
    const now = Date.now()
    const scrollGuard = now - lastScrollTimeRef.current < 200
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 30
    if (scrollGuard && !forceScrollRef.current) return
    if (el.scrollHeight < prevScrollHeightRef.current) {
      prevScrollHeightRef.current = el.scrollHeight
      if (wasAtBottomRef.current) {
        isProgrammaticScrollRef.current = true
        el.scrollTop = el.scrollHeight
      }
      wasAtBottomRef.current = Math.max(0, el.scrollHeight - el.clientHeight) <= el.scrollTop + 5
      return
    }
    prevScrollHeightRef.current = el.scrollHeight
    if (!forceScrollRef.current && !nearBottom && !wasAtBottomRef.current) {
      wasAtBottomRef.current = false
      return
    }
    forceScrollRef.current = false
    isProgrammaticScrollRef.current = true
    el.scrollTop = el.scrollHeight
    wasAtBottomRef.current = true
  }, [messages, currentStreamingText, currentStreamingReasoning])

  useEffect(() => {
    if (_sessionId && selectedAgent && messages.length > 0 && !chatClearedRef.current) {
      saveChatState(selectedAgent.id, _sessionId, messages, tasks, totalTokens || undefined, contextWindow, sessionUsage, hasCompacted)
    }
    return () => {
      if (_sessionId && selectedAgent && messages.length > 0 && !chatClearedRef.current) {
        saveChatState(selectedAgent.id, _sessionId, messages, tasks, totalTokens || undefined, contextWindow, sessionUsage, hasCompacted)
      }
    }
  }, [messages, tasks, _sessionId, selectedAgent])

  // Offline/NACK backlog drain. Fires whenever the socket is open — including
  // while streaming (the send is steered into the running turn). The streaming
  // state reset below applies only when starting from idle: wiping partial
  // stream text mid-turn would lose the final message.
  useEffect(() => {
    if (pendingMessages.length === 0 || processingRef.current) return
    if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return

    processingRef.current = true
    const next = pendingMessages[0]
    const wasIdle = !isStreaming
    const timer = setTimeout(() => {
      wsRef.current?.send(JSON.stringify({ type: 'message', content: next }))
      setPendingMessages((prev) => prev.slice(1))
      if (wasIdle) {
        setIsStreaming(true)
        streamingStartedAt.current = ts()
        streamingTextRef.current = ''
        setCurrentStreamingText('')
      }
      processingRef.current = false
    }, 100)

    return () => {
      clearTimeout(timer)
      processingRef.current = false
    }
  }, [isStreaming, pendingMessages, wsConnected])

  useEffect(() => {
    if (selectedAgent) {
      const timer = setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 100)
      return () => clearTimeout(timer)
    }
  }, [selectedAgent])

  useEffect(() => {
    if (!_sessionId) return
    setSessionTitle(null)
    api.get<any>(`/api/v1/sessions/${_sessionId}`)
      .then((session) => {
        if (session.title) {
          setSessionTitle(session.title)
        }
      })
      .catch(() => {})
  }, [_sessionId])

  useEffect(() => {
    const handle = resizeRef.current
    if (!handle || !onResize) return

    let startX = 0
    let startWidth = 0

    const onMouseDown = (e: MouseEvent) => {
      e.preventDefault()
      startX = e.clientX
      startWidth = width ?? 460
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'

      const onMouseMove = (e: MouseEvent) => {
        const delta = startX - e.clientX
        const newWidth = Math.max(280, Math.min(960, startWidth + delta))
        onResize(newWidth)
      }

      const onMouseUp = () => {
        document.body.style.cursor = ''
        document.body.style.userSelect = ''
        document.removeEventListener('mousemove', onMouseMove)
        document.removeEventListener('mouseup', onMouseUp)
      }

      document.addEventListener('mousemove', onMouseMove)
      document.addEventListener('mouseup', onMouseUp)
    }

    handle.addEventListener('mousedown', onMouseDown)
    return () => handle.removeEventListener('mousedown', onMouseDown)
  }, [width, onResize])


  return (
    <div ref={panelRef} style={{ ...styles.panel, ...(pageMode ? styles.pagePanel : { width }) }}>
      {subagentView ? (
        <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', borderBottom: '1px solid var(--border)', flexShrink: 0 }}>
            <button onClick={() => { subagentViewRef.current = null; setSubagentView(null); setSubagentMessages([]); setTimeout(() => { const el = document.querySelector('[data-main-scroll]'); if (el) el.scrollTop = mainScrollRef.current }, 50) }}
              style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 4, cursor: 'pointer', color: 'var(--text-primary)', fontSize: 12, padding: '4px 10px', fontWeight: 500 }}>
              ← Back
            </button>
            <span style={{ flex: 1, fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>Subagent {subagentView.slice(0, 8)}</span>
            {subagentTokens[subagentView] && (
              <span style={{ fontSize: 10, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                {subagentTokens[subagentView].input.toLocaleString()}↑ / {subagentTokens[subagentView].output.toLocaleString()}↓
              </span>
            )}
            <button onClick={() => {
              const lines: string[] = []
              for (const m of subagentMessages) {
                const dur = m.duration_ms ? ` (${m.duration_ms}ms)` : ''
                if (m.role === 'user') {
                  lines.push(`**User:** ${m.content}`)
                } else if (m.role === 'assistant') {
                  if (m.reasoning) lines.push(`> **Thinking:${dur}** ${m.reasoning}`)
                  lines.push(`**Assistant:${dur}** ${m.content}`)
                } else if (m.role === 'tool') {
                  lines.push(`**Tool: ${m.content}${dur}**`)
                  if (m.result) lines.push(`  Result: \`${m.result.length > 500 ? m.result.slice(0, 500) + '...' : m.result}\``)
                }
                lines.push('')
              }
              navigator.clipboard.writeText(lines.join('\n').trim()).then(() => {
                setCopied(true)
                setTimeout(() => setCopied(false), 1500)
              })
            }}
              style={{ background: 'none', border: '1px solid var(--border)', borderRadius: 4, cursor: 'pointer', color: 'var(--text-secondary)', fontSize: 11, padding: '3px 8px' }}>
              {copied ? <Check size={12} style={{ color: 'var(--success, #10b981)' }} /> : 'Copy chat'}
            </button>
          </div>
          <div ref={subagentScrollRef} style={{ flex: 1, overflow: 'auto', padding: 12 }}>
            <AgentChatTranscript
              messages={subagentMessages}
              subagentView={subagentView}
              onSubagentSelect={(id) => { const el = document.querySelector('[data-main-scroll]'); mainScrollRef.current = el?.scrollTop || 0; subagentViewRef.current = id; setSubagentView(id); fetchSubagentMessages(id, setSubagentMessages, setSubagentLoading) }}
              leading={subagentLoading ? <div style={{ textAlign: 'center', color: 'var(--text-muted)', fontSize: 12, padding: 20 }}>Loading…</div> : undefined}
              emptyState={!subagentLoading ? (
                <div style={{ textAlign: 'center', color: 'var(--text-muted)', fontSize: 12, padding: 20 }}>
                  This subagent hasn't produced any messages yet.
                </div>
              ) : undefined}
            />
          </div>
        </div>
      ) : (<>
      {!pageMode && (
        <div
          ref={resizeRef}
          style={styles.resizeHandle}
        />
      )}
      <PanelHeader
        title={sessionTitle || (selectedAgent ? selectedAgent.name : 'AI Agent')}
        onClose={onClose}
        onMinimize={pageMode ? undefined : onMinimize}
        onDock={pageMode ? undefined : onDock}
        docked={docked}
        back={pageMode}
        closeTitle={pageMode ? 'Back' : 'Close agent panel'}
        style={{ borderBottom: '1px solid var(--border)', flexShrink: 0 }}
      />

      {notebookId && !pageMode && !showHistory && (
        <div style={styles.scopeBar} role="tablist" aria-label="Chat scope">
          <button
            type="button"
            role="tab"
            aria-selected={scope === 'notebook'}
            style={{ ...styles.scopeBtn, ...(scope === 'notebook' ? styles.scopeBtnActive : {}) }}
            onClick={() => changeScope('notebook')}
            title="Chats attached to this notebook — one conversation per notebook"
          >
            This notebook
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={scope === 'global'}
            style={{ ...styles.scopeBtn, ...(scope === 'global' ? styles.scopeBtnActive : {}) }}
            onClick={() => changeScope('global')}
            title="The global assistant, not attached to a notebook"
          >
            Global
          </button>
        </div>
      )}

      {showHistory && selectedAgent ? (
        <SessionHistory
          agentId={selectedAgent.id}
          notebookId={scope === 'notebook' ? notebookId : undefined}
          onBack={() => setShowHistory(false)}
          onResumeSession={async (session) => {
            setShowHistory(false)
            await resumeSession(session.id, session.agent_id)
          }}
        />
      ) : !selectedAgent ? (
        <div style={styles.agentSelect}>
          {error && <div style={styles.empty}>{error}</div>}
          {!isLoadingAgents && agents.length > 0 && (
            <>
              <div style={styles.startTitle}>Start a chat</div>
              <p style={styles.startBody}>
                {scope === 'notebook'
                  ? 'This chat stays attached to this notebook, so each notebook keeps its own conversation.'
                  : 'The global assistant is available on every page and is not attached to a notebook.'}
                {' '}Pick an agent to begin.
              </p>
            </>
          )}
          {isLoadingAgents ? (
            <div style={styles.loading}>
              <Loader2 size={20} style={{ animation: 'spin 1s linear infinite' }} />
              <span>Loading agents...</span>
            </div>
          ) : agents.length === 0 ? (
            <div style={styles.empty}>No agents available</div>
          ) : (
            <div style={{ position: 'relative', width: '100%' }}>
              <select
                className="agent-select"
                style={styles.select}
                value=""
                data-tour={TOUR_ANCHOR.agents.selector}
                onChange={(e) => {
                  const agent = agents.find((a) => a.id === e.target.value)
                  if (agent) startSession(agent)
                }}
              >
                <option value="" disabled>Select an agent...</option>
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>{a.name}</option>
                ))}
              </select>
              <svg style={{ position: 'absolute', right: 10, top: '50%', transform: 'translateY(-50%)', pointerEvents: 'none', color: 'var(--text-muted)' }} width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
                <path d="M6 9l6 6 6-6" />
              </svg>
            </div>
          )}
        </div>
      ) : (
        <>
          <div style={styles.agentInfo} data-tour={TOUR_ANCHOR.agents.controls}>
            {reasoningEffortOpts.length > 0 && (
              <select
                className="agent-select"
                value={reasoningEffort}
                onChange={(e) => {
                  const val = e.target.value
                  setReasoningEffort(val)
                  try { localStorage.setItem(REASONING_EFFORT_KEY, val) } catch {}
                  wsRef.current?.send(JSON.stringify({ type: 'set_reasoning_effort', reasoning_effort: val }))
                }}
                style={{ fontSize: 11, padding: '2px 20px 2px 6px', background: 'var(--bg-primary)', border: '1px solid var(--border)', borderRadius: 4, color: 'var(--text-muted)', cursor: 'pointer' }}
                title="Reasoning effort"
              >
                <option value="">Effort: Default</option>
                {reasoningEffortOpts.map(o => (
                  <option key={o} value={o}>{o}</option>
                ))}
              </select>
            )}
            {modelConfigs.length > 0 && (
              <select
                style={{ fontSize: 11, padding: '2px 20px 2px 6px', background: 'var(--bg-primary)', border: '1px solid var(--border)', borderRadius: 4, color: 'var(--text-muted)', cursor: 'pointer', maxWidth: 120 }}
                value={modelConfigId}
                onChange={(e) => {
                  const val = e.target.value
                  setModelConfigId(val)
                  try { localStorage.setItem(MODEL_CONFIG_KEY, val) } catch {}
                  const mc = modelConfigs.find(m => m.id === val)
                  const params = mc?.default_params || {}
                  const opts = params['reasoning_effort_options']
                  const effortOpts: string[] = Array.isArray(opts) ? opts as string[] : []
                  setReasoningEffortOpts(effortOpts)
                  const def = params['reasoning_effort']
                  const defaultEffort = typeof def === 'string' ? def : ''
                  const newEffort = effortOpts.length > 0 && !effortOpts.includes(reasoningEffort) ? defaultEffort : reasoningEffort
                  if (newEffort !== reasoningEffort) {
                    setReasoningEffort(newEffort)
                    try { localStorage.setItem(REASONING_EFFORT_KEY, newEffort) } catch {}
                    wsRef.current?.send(JSON.stringify({ type: 'set_reasoning_effort', reasoning_effort: newEffort }))
                  }
                  wsRef.current?.send(JSON.stringify({ type: 'set_model_config', model_config_id: val }))
                }}
                title="Model"
              >
                {modelConfigs.map(mc => (
                  <option key={mc.id} value={mc.id}>{mc.name}</option>
                ))}
              </select>
            )}
            <label style={{ fontSize: 10, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 3, cursor: 'pointer', whiteSpace: 'nowrap' }} title="Auto-accept all tool calls">
              <input type="checkbox" checked={autoConfirmTool} onChange={e => setAutoConfirmTool(e.target.checked)} style={{ margin: 0 }} />
              Auto-Approve
            </label>
            <button
              style={styles.changeAgentBtn}
              onClick={() => {
                closeWS()
                setSelectedAgent(null)
                setSessionId(null)
                setMessages([])
                clearChatState()
              }}
              title="Choose a different agent for this chat"
            >
              Change agent
            </button>
            <div data-tour={TOUR_ANCHOR.agents.sessionActions} style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <button
                style={styles.newChatBtn}
                onClick={startNewChat}
                title="Start a new chat in this scope"
              >
                <Plus size={13} /> New chat
              </button>
              <button
                style={styles.historyBtn}
                onClick={() => setShowHistory(true)}
                title={scope === 'notebook' ? 'Chats in this notebook' : 'All chat history for this agent'}
              >
                <MessageSquare size={13} /> {scope === 'notebook' ? 'Chats' : 'History'}
              </button>
              {_sessionId && (
                <button
                  style={styles.historyBtn}
                  onClick={() => { if (_sessionId) void sessionSharing.open(_sessionId) }}
                  title="Share this chat"
                >
                  <Share2 size={13} /> Share
                </button>
              )}
              <button
                style={styles.historyBtn}
                onClick={copyAsMarkdown}
                title="Copy conversation as markdown"
                disabled={messages.length === 0}
              >
                {copied ? <Check size={13} style={{ color: 'var(--success, #10b981)' }} /> : <Copy size={13} />} Copy
              </button>
            </div>
            <TokenUsageMeter
              totalTokens={totalTokens}
              sessionUsage={sessionUsage}
              contextWindow={contextWindow}
              hasCompacted={hasCompacted}
              modelConfigs={modelConfigs}
              modelConfigId={modelConfigId}
              messages={messages}
            />
          </div>

          <TaskList tasks={tasks} />

          <div ref={scrollRefCb} data-main-scroll style={styles.messageList}>
            <AgentChatTranscript
              messages={messages}
              subagentView={subagentView}
              onSubagentSelect={(id) => { const el = document.querySelector('[data-main-scroll]'); mainScrollRef.current = el?.scrollTop || 0; subagentViewRef.current = id; setSubagentView(id); fetchSubagentMessages(id, setSubagentMessages, setSubagentLoading) }}
              emptyState={(
                <div style={styles.emptyState}>
                  {scope === 'notebook'
                    ? 'Ask me anything about this notebook. I can read cells, create new ones, run queries, and make charts.'
                    : 'Ask me anything. I can help with notebooks, queries, analysis, and more.'}
                </div>
              )}
              trailing={<>
                {isStreaming && !currentStreamingText && (
                  <details open={thinkingOpen} style={{ ...chatStyles.message, ...chatStyles.reasoningMessage }}>
                    <summary onClick={(e) => { e.preventDefault(); setThinkingOpen((o) => !o) }} style={{ cursor: 'pointer', color: 'var(--text-muted)', fontSize: 11, userSelect: 'none' }}>{thinkingOpen ? '▼' : '▶'} {hasPendingTools ? 'Working' : 'Thinking'} <span style={{ opacity: 0.5 }}>• {formatElapsed(elapsed)}</span></summary>
                    {streamingStartedAt.current && <div style={{ fontSize: 9, color: 'var(--text-muted)', opacity: 0.5, marginBottom: 4 }}>{fmtTime(streamingStartedAt.current)}</div>}
                    <div style={{ marginTop: 6, whiteSpace: 'pre-wrap' }}>
                      {hasPendingTools ? <span style={{ color: 'var(--text-muted)' }}>Waiting for tool result…</span> : (currentStreamingReasoning || <span style={{ color: 'var(--text-muted)' }}>...</span>)}
                    </div>
                  </details>
                )}
                {currentStreamingText && (
                  <div style={{ ...chatStyles.message, ...chatStyles.assistantMessage }}>
                    {streamingStartedAt.current && <div style={{ fontSize: 9, color: 'var(--text-muted)', opacity: 0.5, marginBottom: 4 }}>{fmtTime(streamingStartedAt.current)} <span style={{ opacity: 0.5 }}>• {formatElapsed(elapsed)}</span></div>}
                    <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeHighlight]} components={chatMarkdownComponents}>{currentStreamingText}</ReactMarkdown>
                    <span style={styles.streamingDot} />
                  </div>
                )}
                {error && <div style={styles.error}>{error}</div>}
                {retryNotice && (
                  <div style={{ fontSize: 11, color: 'var(--warning, #f59e0b)', opacity: 0.9, margin: '4px 2px' }}>
                    Model call failed{retryNotice.error ? `: ${retryNotice.error.slice(0, 120)}` : ''} — retrying ({retryNotice.attempt}/{retryNotice.max || 3})…
                  </div>
                )}
              </>}
            />
          </div>

          <div>
            {pendingImages.length > 0 && (
              <div style={styles.imagePreviewRow}>
                {pendingImages.map((img, idx) => (
                  <div key={idx} style={styles.imagePreviewItem}>
                    <img src={img.blobUrl} alt={img.filename} style={styles.imagePreviewThumb} />
                    {img.uploading && <div style={styles.imageUploadingOverlay}><Loader2 size={14} style={{ animation: 'spin 1s linear infinite' }} /></div>}
                    <button
                      style={styles.imagePreviewRemove}
                      onClick={() => removePendingImage(img.blobUrl)}
                      title="Remove image"
                    >
                      <X size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}
            <div
              style={{ ...styles.inputArea, position: 'relative' }}
              onDrop={handleDrop}
              onDragOver={handleDragOver}
            >
            {showSlashPicker && (
              <SlashCommandPicker
                filter={input}
                onSelect={(cmd) => {
                  setShowSlashPicker(false)
                  setInput('')
                  sendText(cmd, true)
                }}
                onClose={() => setShowSlashPicker(false)}
              />
            )}
            <textarea
              ref={inputRef}
              style={styles.input}
              value={input}
              data-tour={TOUR_ANCHOR.agents.composer}
              onChange={(e) => {
                const val = e.target.value
                setInput(val)
                try { localStorage.setItem(draftKey, val) } catch {}
                // Show picker for any / command, allow longer inputs for /skill: autocomplete
                const isSkillCommand = val.toLowerCase().startsWith('/skill:')
                setShowSlashPicker(val.startsWith('/') && (isSkillCommand || val.length <= 15))
              }}
              onKeyDown={handleKeyDown}
              placeholder="Message agent... (/ for commands, paste images)"
            />
            {pendingMessages.length > 0 && (
              <span style={styles.pendingBadge}>{pendingMessages.length}</span>
            )}
            {isStreaming ? (
              <button
                style={styles.cancelButton}
                onClick={cancelExecution}
                title="Cancel (Esc)"
              >
                <Square size={16} />
              </button>
            ) : (
              <button
                style={{ ...styles.sendButton, ...(!input.trim() ? styles.sendButtonDisabled : {}) }}
                onClick={sendMessage}
                disabled={!input.trim()}
              >
                <Send size={16} />
              </button>
            )}
          </div>
          </div>
        </>
      )}

      {pendingConfirm && (
        <div style={{ position: 'absolute', inset: 0, zIndex: 100, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ background: 'var(--bg-primary)', border: '1px solid var(--border)', borderRadius: 8, padding: 16, maxWidth: '92%', minWidth: 300, fontSize: 13, maxHeight: '80%', display: 'flex', flexDirection: 'column' }}>
            <div style={{ fontWeight: 600, marginBottom: 8, color: 'var(--text-primary)' }}>Confirm Tool Call</div>
            <div style={{ marginBottom: 8, padding: '6px 8px', background: 'var(--bg-secondary)', borderRadius: 4, fontSize: 12, fontWeight: 600, color: 'var(--accent)' }}>{pendingConfirm.tool}</div>
            {pendingConfirm.currentSource && pendingConfirm.tool === 'update_cell' ? (() => {
              const newSource = (() => { try { return JSON.parse(pendingConfirm.args)?.source || '' } catch { return '' } })()
              const diff = computeDiff(pendingConfirm.currentSource, newSource)
              return (
                <div style={diffStyles.block}>
                  {diff.map((d, i) => (
                    <div key={i} style={{ ...diffStyles.line, ...(d.type === 'ctx' ? diffStyles.ctx : {}) }}>
                      <span style={diffStyles.num}>{d.num || ''}</span>
                      <span style={{ flex: 1, whiteSpace: 'pre' }}>
                        {d.charSpans ? d.charSpans.map((s, si) => (
                          <span key={si} style={{
                            ...(s.type === 'add' ? { ...diffStyles.addText, ...diffStyles.addBg } : {}),
                            ...(s.type === 'del' ? { ...diffStyles.delText, ...diffStyles.delBg } : {}),
                            borderRadius: 2, padding: '0 1px',
                          }}>{s.text}</span>
                        )) : d.line}
                      </span>
                    </div>
                  ))}
                </div>
              )
            })() : pendingConfirm.args && formatToolArgs(pendingConfirm.args)}
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 6, flexWrap: 'wrap' }}>
              <button onClick={() => {
                wsRef.current?.send(JSON.stringify({ type: 'tool_confirm', approved: false, content: pendingConfirm.tool }))
                setMessages((prev) => [...prev, { role: 'assistant', content: `⛔ Denied tool call: **${pendingConfirm.tool}**`, created_at: ts() }])
                setPendingConfirm(null)
              }} style={{ padding: '6px 14px', border: '1px solid var(--border)', borderRadius: 4, background: 'none', color: 'var(--text-secondary)', cursor: 'pointer', fontSize: 12 }}>
                Deny
              </button>
              <button onClick={() => {
                wsRef.current?.send(JSON.stringify({ type: 'tool_confirm', approved: true, content: pendingConfirm.tool }))
                setMessages((prev) => [...prev, { role: 'assistant', content: `✅ Approved: **${pendingConfirm.tool}**`, created_at: ts() }])
                setPendingConfirm(null)
              }} style={{ padding: '6px 14px', border: '1px solid var(--border)', borderRadius: 4, background: 'var(--button-primary-bg)', color: 'var(--button-primary-text)', cursor: 'pointer', fontWeight: 600, fontSize: 12 }}>
                Approve Once
              </button>
              <button onClick={() => {
                sessionApprovedRef.current.add(pendingConfirm.tool)
                wsRef.current?.send(JSON.stringify({ type: 'tool_confirm', approved: true, content: pendingConfirm.tool }))
                setMessages((prev) => [...prev, { role: 'assistant', content: `✅ Always allow **${pendingConfirm.tool}** for this session`, created_at: ts() }])
                setPendingConfirm(null)
              }} style={{ padding: '6px 14px', border: 'none', borderRadius: 4, background: 'var(--button-primary-bg)', color: 'var(--button-primary-text)', cursor: 'pointer', fontWeight: 600, fontSize: 12 }}>
                Always Allow in Session
              </button>
            </div>
          </div>
        </div>
      )}

      {pendingQuestion && <QuestionDialog question={pendingQuestion} wsRef={wsRef} setMessages={setMessages} ts={ts} onClose={() => { setPendingQuestion(null); setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 50) }} />}

      {selectedAgent && sessionSharing.sessionId && sessionSharing.state && (
        <PermissionsPanel
          resourceType="agent_session"
          resourceId={sessionSharing.sessionId}
          resourceName={sessionTitle || `${selectedAgent.name} session`}
          canEdit
          sessionNotebookLink={{
            notebookId: sessionSharing.state.notebookId,
            onSave: sessionSharing.setNotebook,
          }}
          sessionNotebookInheritance={{
            enabled: sessionSharing.state.inheritEnabled,
            hasNotebook: sessionSharing.state.hasNotebook,
            onToggle: sessionSharing.setInherit,
          }}
          onClose={sessionSharing.close}
        />
      )}

      <style>{`
        @keyframes spin {
          from { transform: rotate(0deg); }
          to { transform: rotate(360deg); }
        }
        .agent-select { -webkit-appearance: none; -moz-appearance: none; appearance: none; }
        details > summary { list-style: none; }
        details > summary::-webkit-details-marker { display: none; }
      `}</style>
      </>)}
    </div>
  )
}

function QuestionDialog({ question, wsRef, setMessages, ts, onClose }: {
  question: { question: string; options?: Array<{ title: string; description?: string } | string>; allowCustom: boolean }
  wsRef: React.MutableRefObject<WebSocket | null>
  setMessages: React.Dispatch<React.SetStateAction<ChatMessage[]>>
  ts: () => string
  onClose: () => void
}) {
  const [customValue, setCustomValue] = useState('')
  const [showCustom, setShowCustom] = useState(false)
  const [focusIdx, setFocusIdx] = useState(0)
  const containerRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const opts = question.options || []
  const optLen = opts.length
  const totalItems = optLen + 1

  const optTitle = (o: { title: string; description?: string } | string) => typeof o === 'string' ? o : o.title
  const optDesc = (o: { title: string; description?: string } | string) => typeof o === 'string' ? undefined : o.description

  const sendAnswer = (answer: string) => {
    wsRef.current?.send(JSON.stringify({ type: 'question_answer', answer }))
    setMessages((prev) => [...prev, { role: 'assistant', content: `❓ **${question.question}**\n\n→ ${answer}`, created_at: ts() }])
    onClose()
  }

  useEffect(() => {
    if (showCustom && inputRef.current) {
      inputRef.current.focus()
    }
  }, [showCustom])

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const handler = (e: KeyboardEvent) => {
      if (showCustom) {
        if (e.key === 'Escape') {
          setShowCustom(false)
          setFocusIdx(Math.max(optLen - 1, 0))
          e.preventDefault()
        }
        return
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setFocusIdx((p) => Math.min(p + 1, totalItems - 1))
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        setFocusIdx((p) => Math.max(p - 1, 0))
      } else if (e.key === 'Enter') {
        e.preventDefault()
        if (focusIdx < optLen) {
          sendAnswer(optTitle(opts[focusIdx]))
        } else {
          setShowCustom(true)
        }
      } else if (e.key === 'Escape') {
        onClose()
        e.preventDefault()
      }
    }
    el.addEventListener('keydown', handler)
    if (!showCustom) el.focus()
    return () => el.removeEventListener('keydown', handler)
  }, [showCustom, optLen, totalItems, focusIdx, opts, onClose, sendAnswer])

  return (
    <div ref={containerRef} tabIndex={-1}
      style={{ position: 'absolute', inset: 0, zIndex: 100, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div style={{ background: 'var(--bg-primary)', border: '1px solid var(--border)', borderRadius: 8, padding: 16, maxWidth: '92%', minWidth: 300, fontSize: 13, maxHeight: '80%', display: 'flex', flexDirection: 'column' }}>
        <div style={{ fontWeight: 600, marginBottom: 12, color: 'var(--text-primary)', fontSize: 14 }}>Question from Agent</div>
        <div style={{ marginBottom: 12, color: 'var(--text-primary)', lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>{question.question}</div>

        {!showCustom && (
          <div role="listbox" aria-label="Options" style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 8 }}>
            {opts.map((opt, i) => (
              <button key={i} role="option" aria-selected={i === focusIdx}
                onClick={() => sendAnswer(optTitle(opt))}
                onMouseEnter={() => setFocusIdx(i)}
                style={{ padding: '8px 12px', border: i === focusIdx ? '2px solid var(--accent)' : '1px solid var(--border)', borderRadius: 6, background: i === focusIdx ? 'var(--accent)' : 'var(--bg-secondary)', cursor: 'pointer', fontSize: 12, textAlign: 'left', transition: 'background 0.1s' }}>
                <div style={{ color: i === focusIdx ? '#fff' : 'var(--text-primary)', fontWeight: 600, lineHeight: 1.3 }}>{optTitle(opt)}</div>
                {optDesc(opt) && <div style={{ color: i === focusIdx ? 'rgba(255,255,255,0.7)' : 'var(--text-muted)', fontSize: 11, marginTop: 2, lineHeight: 1.3 }}>{optDesc(opt)}</div>}
              </button>
            ))}
            <button role="option" aria-selected={focusIdx === optLen}
              onClick={() => setShowCustom(true)}
              onMouseEnter={() => setFocusIdx(optLen)}
              style={{ padding: '8px 12px', border: focusIdx === optLen ? '2px solid var(--accent)' : '1px dashed var(--border)', borderRadius: 6, background: focusIdx === optLen ? 'var(--accent)' : 'none', color: focusIdx === optLen ? '#fff' : 'var(--text-secondary)', cursor: 'pointer', fontSize: 12, textAlign: 'left', transition: 'background 0.1s', fontStyle: 'italic' }}>
              Type your own answer...
            </button>
          </div>
        )}

        {showCustom && (
          <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
            <input
              type="text"
              value={customValue}
              onChange={(e) => setCustomValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && customValue.trim()) sendAnswer(customValue.trim())
                if (e.key === 'Escape') { setShowCustom(false); setFocusIdx(Math.max(optLen - 1, 0)); e.stopPropagation() }
              }}
              placeholder="Type your answer..."
              ref={inputRef}
              style={{ flex: 1, padding: '8px 10px', border: '1px solid var(--border)', borderRadius: 6, background: 'var(--bg-secondary)', color: 'var(--text-primary)', fontSize: 12, outline: 'none' }}
            />
            <button onClick={() => { if (customValue.trim()) sendAnswer(customValue.trim()) }}
              disabled={!customValue.trim()}
              style={{ padding: '8px 14px', border: 'none', borderRadius: 6, background: customValue.trim() ? 'var(--accent)' : 'var(--bg-secondary)', color: customValue.trim() ? '#fff' : 'var(--text-muted)', cursor: customValue.trim() ? 'pointer' : 'default', fontWeight: 600, fontSize: 12 }}>
              Send
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

function formatToolArgs(args: string) {
  let parsed: Record<string, unknown> | null = null
  try { parsed = JSON.parse(args) } catch {}
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return (
      <div style={{ marginBottom: 8 }}>
        {Object.entries(parsed).map(([key, val]) => (
          <div key={key} style={{ display: 'flex', gap: 8, marginBottom: 3, fontSize: 12 }}>
            <span style={{ color: 'var(--text-muted)', minWidth: 80, flexShrink: 0 }}>{key}</span>
            <span style={{ color: 'var(--text-primary)', wordBreak: 'break-word' }}>{typeof val === 'string' ? val : JSON.stringify(val)}</span>
          </div>
        ))}
      </div>
    )
  }
  return <div style={{ marginBottom: 8, fontSize: 11, color: 'var(--text-muted)', maxHeight: 100, overflow: 'auto', background: 'var(--bg-secondary)', padding: 6, borderRadius: 4, whiteSpace: 'pre-wrap' }}>{args}</div>
}

type CharSpan = { text: string; type: 'same' | 'add' | 'del' }
function charDiff(oldStr: string, newStr: string): CharSpan[] {
  let i = 0
  while (i < oldStr.length && i < newStr.length && oldStr[i] === newStr[i]) i++
  const prefix = oldStr.slice(0, i)
  let j = 0
  while (j < oldStr.length - i && j < newStr.length - i && oldStr[oldStr.length - 1 - j] === newStr[newStr.length - 1 - j]) j++
  const suffix = oldStr.slice(oldStr.length - j)
  const oldMid = oldStr.slice(i, oldStr.length - j)
  const newMid = newStr.slice(i, newStr.length - j)
  const spans: CharSpan[] = []
  if (prefix) spans.push({ text: prefix, type: 'same' })
  if (oldMid) spans.push({ text: oldMid, type: 'del' })
  if (newMid) spans.push({ text: newMid, type: 'add' })
  if (suffix) spans.push({ text: suffix, type: 'same' })
  return spans
}

type DiffLine = { type: 'ctx' | 'changed'; line: string; num?: number; charSpans?: CharSpan[] }
function computeDiff(oldText: string, newText: string): DiffLine[] {
  const oldLines = oldText.split('\n')
  const newLines = newText.split('\n')
  const result: DiffLine[] = []
  let i = 0, j = 0
  while (i < oldLines.length || j < newLines.length) {
    if (i < oldLines.length && j < newLines.length && oldLines[i] === newLines[j]) {
      result.push({ type: 'ctx', line: oldLines[i], num: i + 1 })
      i++; j++
    } else if (j < newLines.length && i < oldLines.length) {
      result.push({ type: 'changed', line: newLines[j], num: j + 1, charSpans: charDiff(oldLines[i], newLines[j]) })
      i++; j++
    } else if (j < newLines.length) {
      result.push({ type: 'changed', line: newLines[j], num: j + 1, charSpans: [{ text: newLines[j], type: 'add' }] })
      j++
    } else if (i < oldLines.length) {
      result.push({ type: 'changed', line: oldLines[i], num: i + 1, charSpans: [{ text: oldLines[i], type: 'del' }] })
      i++
    }
  }
  return result
}

const diffStyles = {
  block: { background: 'var(--bg-secondary)', borderRadius: 4, fontSize: 10, fontFamily: 'var(--font-mono)', maxHeight: 200, overflow: 'auto', marginBottom: 8, whiteSpace: 'pre' },
  line: { display: 'flex', alignItems: 'flex-start', padding: '1px 4px', lineHeight: '16px' },
  ctx: { color: 'var(--text-muted)' },
  addBg: { background: 'rgba(34,197,94,0.15)' },
  delBg: { background: 'rgba(239,68,68,0.15)' },
  addText: { color: '#22c55e' },
  delText: { color: '#ef4444' },
  num: { width: 28, flexShrink: 0, textAlign: 'right' as const, paddingRight: 6, opacity: 0.6 },
}

const styles: Record<string, React.CSSProperties> = {
  panel: {
    borderLeft: '1px solid var(--border)',
    background: 'var(--bg-primary)',
    display: 'flex',
    flexDirection: 'column',
    flexShrink: 0,
    height: '100%',
    minHeight: 0,
    position: 'relative',
    overflow: 'hidden',
  },
  pagePanel: {
    width: '100%',
    flex: 1,
    borderLeft: 'none',
  },
  resizeHandle: {
    position: 'absolute',
    left: -3,
    top: 0,
    bottom: 0,
    width: 6,
    cursor: 'col-resize',
    zIndex: 10,
  },
  agentSelect: {
    padding: 16,
  },
  startTitle: {
    fontSize: 14,
    fontWeight: 600,
    color: 'var(--text-primary)',
    marginBottom: 4,
  },
  startBody: {
    margin: '0 0 12px',
    fontSize: 12,
    lineHeight: 1.45,
    color: 'var(--text-muted)',
  },
  select: {
    width: '100%',
    padding: '10px 32px 10px 12px',
    background: 'var(--bg-secondary)',
    border: '1px solid var(--border)',
    borderRadius: 6,
    color: 'var(--text-primary)',
    fontSize: 14,
    cursor: 'pointer',
  },
  loading: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    padding: 20,
    color: 'var(--text-muted)',
    fontSize: 13,
  },
  empty: {
    textAlign: 'center',
    padding: 20,
    color: 'var(--text-muted)',
    fontSize: 13,
  },
  scopeBar: {
    display: 'flex',
    alignItems: 'center',
    gap: 2,
    padding: '6px 12px',
    borderBottom: '1px solid var(--border-light)',
    background: 'var(--bg-primary)',
    flexShrink: 0,
  },
  scopeBtn: {
    flex: 1,
    padding: '4px 8px',
    fontSize: 11,
    fontWeight: 500,
    background: 'none',
    border: '1px solid transparent',
    borderRadius: 4,
    color: 'var(--text-muted)',
    cursor: 'pointer',
  },
  scopeBtnActive: {
    background: 'var(--bg-secondary)',
    borderColor: 'var(--border)',
    color: 'var(--text-primary)',
    fontWeight: 600,
  },
  agentInfo: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    padding: '8px 16px',
    borderBottom: '1px solid var(--border-light)',
    background: 'var(--bg-secondary)',
    justifyContent: 'flex-end',
    flexWrap: 'wrap',
  },
  newChatBtn: {
    display: 'flex',
    alignItems: 'center',
    gap: 4,
    fontSize: 11,
    fontWeight: 600,
    padding: '3px 8px',
    background: 'var(--button-primary-bg)',
    color: 'var(--button-primary-text)',
    border: 'none',
    borderRadius: 4,
    cursor: 'pointer',
  },
  changeAgentBtn: {
    fontSize: 11,
    padding: '3px 8px',
    background: 'none',
    border: '1px solid var(--border)',
    borderRadius: 4,
    cursor: 'pointer',
    color: 'var(--text-secondary)',
  },
  historyBtn: {
    padding: '3px 8px',
    background: 'none',
    border: 'none',
    borderRadius: 4,
    cursor: 'pointer',
    color: 'var(--text-secondary)',
    display: 'flex',
    alignItems: 'center',
    gap: 4,
    fontSize: 11,
  },
  messageList: {
    flex: 1,
    overflowY: 'auto',
    padding: 16,
    display: 'flex',
    flexDirection: 'column',
    gap: 12,
    overscrollBehavior: 'contain',
    overflowAnchor: 'none',
  },
  emptyState: {
    flex: 1,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    textAlign: 'center',
    padding: 20,
    color: 'var(--text-muted)',
    fontSize: 13,
    lineHeight: 1.5,
  },
  streamingDot: {
    display: 'inline-block',
    width: 6,
    height: 6,
    borderRadius: '50%',
    background: 'var(--accent)',
    marginLeft: 8,
    animation: 'pulse 1s infinite',
  },
  error: {
    padding: '8px 12px',
    background: 'var(--bg-secondary)',
    border: '1px solid var(--error, #ef4444)',
    borderRadius: 6,
    color: 'var(--error, #ef4444)',
    fontSize: 13,
  },
  inputArea: {
    display: 'flex',
    gap: 8,
    padding: 12,
    borderTop: '1px solid var(--border)',
    background: 'var(--bg-secondary)',
  },
  input: {
    flex: 1,
    padding: '10px 12px',
    background: 'var(--bg-primary)',
    border: '1px solid var(--border)',
    borderRadius: 6,
    color: 'var(--text-primary)',
    fontSize: 14,
    resize: 'none',
    minHeight: 40,
    maxHeight: 120,
    fontFamily: 'inherit',
  },
  sendButton: {
    padding: '10px 12px',
    background: 'var(--button-primary-bg)',
    color: 'var(--button-primary-text)',
    border: 'none',
    borderRadius: 6,
    cursor: 'pointer',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendButtonDisabled: {
    opacity: 0.5,
    cursor: 'not-allowed',
  },
  cancelButton: {
    padding: '10px 12px',
    background: 'var(--error-full)',
    color: 'var(--button-primary-text)',
    border: 'none',
    borderRadius: 6,
    cursor: 'pointer',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  },
  pendingBadge: {
    position: 'absolute',
    right: 52,
    top: -4,
    background: 'var(--button-primary-bg)',
    color: 'var(--button-primary-text)',
    fontSize: 10,
    fontWeight: 600,
    minWidth: 16,
    height: 16,
    borderRadius: 8,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: '0 4px',
  },
  imagePreviewRow: {
    display: 'flex',
    gap: 8,
    padding: '8px 12px 0 12px',
    flexWrap: 'wrap' as const,
  },
  imagePreviewItem: {
    position: 'relative' as const,
    width: 64,
    height: 64,
    borderRadius: 6,
    overflow: 'hidden',
    border: '1px solid var(--border)',
  },
  imagePreviewThumb: {
    width: '100%',
    height: '100%',
    objectFit: 'cover' as const,
  },
  imageUploadingOverlay: {
    position: 'absolute' as const,
    inset: 0,
    background: 'rgba(0,0,0,0.4)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  },
  imagePreviewRemove: {
    position: 'absolute' as const,
    top: 2,
    right: 2,
    width: 18,
    height: 18,
    borderRadius: '50%',
    background: 'rgba(0,0,0,0.6)',
    border: 'none',
    color: 'white',
    cursor: 'pointer',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 0,
  },
}
