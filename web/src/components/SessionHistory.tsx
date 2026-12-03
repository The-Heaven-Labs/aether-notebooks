import { useState, useEffect } from 'react'
import { ArrowLeft, MessageSquare, Play, Edit2, Share2 } from 'lucide-react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeHighlight from 'rehype-highlight'
import { api } from '../api/client'
import type { AgentSessionListItem } from '../types/agent'
import { chatMarkdownComponents } from './AgentChatTranscript'
import { AgentMessageImages } from './AgentMessageImages'
import { PermissionsPanel } from './PermissionsPanel'
import { SessionViewer } from './SessionViewer'
import { useSessionSharing } from '../hooks/useSessionSharing'

type SessionSummary = AgentSessionListItem

interface SessionMessage {
  id: string
  role: string
  content?: string
  tool_calls?: any
  reasoning_content?: string
  created_at: string
  image_ids?: string[]
}

interface SessionHistoryProps {
  agentId: string
  /** When set, list the notebook's visible chats instead of all of the agent's. */
  notebookId?: string
  onBack: () => void
  onResumeSession: (session: SessionSummary) => void
}

function truncateSummary(content: string | undefined, max = 400): string {
  if (!content) return ''
  return content.length > max ? `${content.slice(0, max).trimEnd()}…` : content
}

export function SessionHistory({ agentId, notebookId, onBack, onResumeSession }: SessionHistoryProps) {
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [sharedSessions, setSharedSessions] = useState<SessionSummary[]>([])
  const [selectedSession, setSelectedSession] = useState<SessionSummary | null>(null)
  const [viewerSession, setViewerSession] = useState<SessionSummary | null>(null)
  const [messages, setMessages] = useState<SessionMessage[]>([])
  const [loading, setLoading] = useState(true)
  const [loadingMessages, setLoadingMessages] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [editingTitle, setEditingTitle] = useState<string | null>(null)
  const [editValue, setEditValue] = useState('')
  const sharing = useSessionSharing()

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    // In notebook scope the notebook listing is the useful unit: it includes
    // this user's chats across agents plus chats shared into the notebook.
    const load = notebookId
      ? api.get<SessionSummary[]>(`/api/v1/notebooks/${notebookId}/sessions`).then((all) => {
          const list = all ?? []
          return [
            list.filter(s => s.shared !== true),
            list.filter(s => s.shared === true),
          ] as [SessionSummary[], SessionSummary[]]
        })
      : Promise.all([
          api.get<SessionSummary[]>(`/api/v1/agents/${agentId}/sessions`),
          api.get<SessionSummary[]>('/api/v1/sessions/shared').catch(() => []),
        ]).then(([own, shared]) => [
          (own ?? []).filter(s => !s.shared),
          (shared ?? []).filter(s => s.shared !== false && s.agent_id === agentId),
        ] as [SessionSummary[], SessionSummary[]])
    load
      .then(([own, shared]) => {
        if (cancelled) return
        setSessions(own)
        setSharedSessions(shared)
      })
      .catch(() => { if (!cancelled) setError('Failed to load sessions') })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [agentId, notebookId])

  const loadSession = async (session: SessionSummary) => {
    setSelectedSession(session)
    setLoadingMessages(true)
    setError(null)
    try {
      const msgs = await api.get<SessionMessage[]>(`/api/v1/sessions/${session.id}/messages`)
      setMessages(msgs ?? [])
    } catch {
      setError('Failed to load messages')
    } finally {
      setLoadingMessages(false)
    }
  }

  const handleSaveTitle = async (sessionId: string, title: string) => {
    const trimmed = title.trim()
    try {
      await api.patch(`/api/v1/sessions/${sessionId}/title`, { title: trimmed || null })
      setSessions(prev => prev.map(s => s.id === sessionId ? { ...s, title: trimmed || null } : s))
      setEditingTitle(null)
    } catch {
      setError('Failed to update title')
    }
  }

  if (viewerSession) {
    return (
      <SessionViewer
        sessionId={viewerSession.id}
        session={viewerSession}
        onClose={() => setViewerSession(null)}
      />
    )
  }

  if (selectedSession) {
    return (
      <>
        {error && <div style={styles.error}>{error}</div>}
        <div style={styles.sessionHeader}>
          <button onClick={() => setSelectedSession(null)} style={styles.backBtn}>
            <ArrowLeft size={14} /> Back to history
          </button>
          <button onClick={() => onResumeSession(selectedSession)} style={styles.resumeBtn}>
            <Play size={12} /> Resume
          </button>
          {(selectedSession.can_edit === true || selectedSession.shared === false) && (
            <button
              onClick={() => void sharing.open(selectedSession.id)}
              style={styles.shareBtn}
              title="Share this session"
            >
              <Share2 size={12} /> Share
            </button>
          )}
          <span style={styles.sessionDate}>
            {new Date(selectedSession.created_at).toLocaleDateString()}
          </span>
        </div>
        <div style={styles.messageList}>
          {loadingMessages ? (
            <div style={styles.loadingText}>Loading...</div>
          ) : messages.length === 0 ? (
            <div style={styles.loadingText}>No messages</div>
          ) : (
            messages.map((msg) => (
              msg.role === 'compaction' ? (
                <div key={msg.id} style={{ ...styles.historyMessage, ...styles.compactionBubble }}>
                  <div style={styles.compactionLabel}>⚙ Context compacted</div>
                  <div style={styles.compactionSummary}>{truncateSummary(msg.content)}</div>
                </div>
              ) : (
                <div key={msg.id} style={{
                  ...styles.historyMessage,
                  ...(msg.role === 'user' ? styles.userBubble : msg.role === 'assistant' ? styles.assistantBubble : styles.toolBubble),
                }}>
                  {msg.image_ids && msg.image_ids.length > 0 && <AgentMessageImages images={msg.image_ids} />}
                  <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeHighlight]} components={chatMarkdownComponents}>{msg.content || (msg.tool_calls ? 'Tool calls' : '(empty)')}</ReactMarkdown>
                </div>
              )
            ))
          )}
        </div>
        {sharing.sessionId && sharing.state && (
          <PermissionsPanel
            resourceType="agent_session"
            resourceId={sharing.sessionId}
            resourceName={selectedSession.title || selectedSession.first_message || 'Agent session'}
            canEdit
            sessionNotebookLink={{
              notebookId: sharing.state.notebookId,
              onSave: sharing.setNotebook,
            }}
            sessionNotebookInheritance={{
              enabled: sharing.state.inheritEnabled,
              hasNotebook: sharing.state.hasNotebook,
              onToggle: sharing.setInherit,
            }}
            onClose={sharing.close}
          />
        )}
      </>
    )
  }

  return (
    <>
      {error && <div style={styles.error}>{error}</div>}
      <div style={styles.sessionHeader}>
        <button onClick={onBack} style={styles.backBtn}>
          <ArrowLeft size={14} /> Back to chat
        </button>
        <span style={styles.headerTitle}>{notebookId ? 'Notebook chats' : 'Chat History'}</span>
      </div>
      <div style={styles.sessionList}>
        {loading ? (
          <div style={styles.loadingText}>Loading...</div>
        ) : sessions.length === 0 && sharedSessions.length === 0 ? (
          <div style={styles.loadingText}>{notebookId ? 'No chats in this notebook yet' : 'No past sessions'}</div>
        ) : (
          <>
            <div style={styles.sectionLabel}>{notebookId ? 'In this notebook' : 'My sessions'}</div>
            {sessions.length === 0 ? (
              <div style={styles.loadingText}>{notebookId ? 'No chats yet' : 'No past sessions'}</div>
            ) : (
              sessions.map((s) => (
                <button key={s.id} style={styles.sessionItem} onClick={() => !editingTitle && loadSession(s)}>
                  <MessageSquare size={14} style={{ flexShrink: 0, marginTop: 2 }} />
                  <div style={styles.sessionInfo}>
                    <div style={styles.sessionPreview} onClick={(e) => {
                      e.stopPropagation()
                      setEditingTitle(s.id)
                      setEditValue(s.title || s.first_message || '')
                    }}>
                      {editingTitle === s.id ? (
                        <input
                          style={styles.titleInput}
                          value={editValue}
                          onChange={(e) => setEditValue(e.target.value)}
                          onBlur={() => handleSaveTitle(s.id, editValue)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') handleSaveTitle(s.id, editValue)
                            if (e.key === 'Escape') setEditingTitle(null)
                          }}
                          autoFocus
                          maxLength={50}
                        />
                      ) : (
                        <>
                          {s.title || s.first_message || '(empty session)'}
                          <Edit2 size={12} style={styles.editIcon} />
                        </>
                      )}
                    </div>
                    <div style={styles.sessionMeta}>
                      {new Date(s.created_at).toLocaleDateString()} · {s.message_count} messages
                    </div>
                  </div>
                </button>
              ))
            )}

            {sharedSessions.length > 0 && (
              <>
                <div style={styles.sectionLabel}>Shared with me</div>
                {sharedSessions.map((s) => (
                  <button key={s.id} style={styles.sessionItem} onClick={() => setViewerSession(s)}>
                    <MessageSquare size={14} style={{ flexShrink: 0, marginTop: 2 }} />
                    <div style={styles.sessionInfo}>
                      <div style={styles.sessionPreview}>
                        {s.title || s.first_message || '(empty session)'}
                        <span style={styles.sharedBadge}>Shared</span>
                      </div>
                      <div style={styles.sessionMeta}>
                        {s.owner_email && <span style={styles.ownerEmail}>{s.owner_email}</span>}
                        {s.owner_email && <span>·</span>}
                        <span>{new Date(s.created_at).toLocaleDateString()} · {s.message_count} messages</span>
                      </div>
                    </div>
                  </button>
                ))}
              </>
            )}
          </>
        )}
      </div>
    </>
  )
}

const styles: Record<string, React.CSSProperties> = {
  sessionHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    padding: '10px 16px',
    borderBottom: '1px solid var(--border-light)',
    background: 'var(--bg-secondary)',
  },
  backBtn: {
    display: 'flex',
    alignItems: 'center',
    gap: 4,
    fontSize: 12,
    padding: '4px 8px',
    background: 'none',
    border: '1px solid var(--border)',
    borderRadius: 4,
    cursor: 'pointer',
    color: 'var(--text-secondary)',
  },
  resumeBtn: {
    display: 'flex',
    alignItems: 'center',
    gap: 4,
    fontSize: 12,
    padding: '4px 10px',
    background: 'var(--button-primary-bg)',
    border: 'none',
    borderRadius: 4,
    cursor: 'pointer',
    color: 'var(--button-primary-text)',
    fontWeight: 500,
  },
  shareBtn: {
    display: 'flex',
    alignItems: 'center',
    gap: 4,
    fontSize: 12,
    padding: '4px 8px',
    background: 'none',
    border: '1px solid var(--border)',
    borderRadius: 4,
    cursor: 'pointer',
    color: 'var(--text-secondary)',
  },
  headerTitle: { fontSize: 12, fontWeight: 500, color: 'var(--text-muted)' },
  sessionDate: { fontSize: 12, color: 'var(--text-muted)', marginLeft: 'auto' },
  sectionLabel: {
    fontSize: 11,
    fontWeight: 600,
    color: 'var(--text-muted)',
    padding: '10px 8px 4px',
    textTransform: 'uppercase' as const,
    letterSpacing: '0.5px',
  },
  sharedBadge: {
    marginLeft: 6,
    fontSize: 9,
    fontWeight: 600,
    textTransform: 'uppercase' as const,
    letterSpacing: '0.04em',
    color: 'var(--accent)',
    background: 'var(--bg-secondary)',
    border: '1px solid var(--border)',
    borderRadius: 3,
    padding: '0 4px',
  },
  ownerEmail: { color: 'var(--accent)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const },
  sessionList: { flex: 1, overflowY: 'auto', padding: 8 },
  sessionItem: {
    display: 'flex',
    gap: 8,
    width: '100%',
    padding: '10px 8px',
    background: 'none',
    border: 'none',
    borderBottom: '1px solid var(--border-light)',
    cursor: 'pointer',
    color: 'var(--text-primary)',
    textAlign: 'left' as const,
  },
  sessionInfo: { flex: 1, minWidth: 0 },
  sessionPreview: {
    fontSize: 13,
    fontWeight: 500,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap' as const,
  },
  sessionMeta: { display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, color: 'var(--text-muted)', marginTop: 2, minWidth: 0 },
  titleInput: {
    width: '100%',
    fontSize: 13,
    fontWeight: 500,
    background: 'var(--bg-primary)',
    border: '1px solid var(--accent)',
    borderRadius: 3,
    padding: '2px 4px',
    color: 'var(--text-primary)',
    outline: 'none',
  },
  editIcon: {
    marginLeft: 4,
    opacity: 0.3,
    color: 'var(--text-muted)',
  },
  messageList: { flex: 1, overflowY: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 8 },
  historyMessage: {
    padding: '8px 12px', borderRadius: 6, fontSize: 13, lineHeight: 1.4,
    maxWidth: '85%', wordBreak: 'break-word' as const,
  },
  userBubble: { background: 'var(--button-primary-bg)', color: 'var(--button-primary-text)', alignSelf: 'flex-end' },
  assistantBubble: { background: 'var(--bg-secondary)', color: 'var(--text-primary)', alignSelf: 'flex-start' },
  toolBubble: { background: 'rgba(var(--accent-rgb, 59, 130, 246), 0.1)', color: 'var(--text-secondary)', alignSelf: 'flex-start', fontSize: 11 },
  compactionBubble: {
    background: 'var(--bg-elevated)', color: 'var(--text-secondary)', alignSelf: 'stretch',
    border: '1px dashed var(--border)', fontSize: 12,
  },
  compactionLabel: { fontWeight: 600, opacity: 0.8, marginBottom: 4 },
  compactionSummary: { whiteSpace: 'pre-wrap' as const, opacity: 0.9 },
  loadingText: { textAlign: 'center', padding: 20, color: 'var(--text-muted)', fontSize: 13 },
  error: { padding: '8px 12px', background: 'var(--bg-secondary)', border: '1px solid var(--error, #ef4444)', borderRadius: 6, color: 'var(--error, #ef4444)', fontSize: 13, margin: 8 },
}
