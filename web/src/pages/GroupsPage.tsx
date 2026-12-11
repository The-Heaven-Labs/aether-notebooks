import { useState, useEffect, useRef, useCallback } from 'react'
import { ChevronRight } from 'lucide-react'
import { AppShell } from '../components/AppShell'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '../api/client'
import type { Group, GroupMember, Member, PendingGroupMember, PendingGroupMemberResult } from '../types'
import { useAuth } from '../hooks/useAuth'
import { ErrorBanner } from '../components/ErrorBanner'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { groupLabel } from '../utils/groupLabel'
import { looksLikeEmail } from '../utils/email'

// ─── MemberDropdown ──────────────────────────────────────────────────────────

interface MemberDropdownProps {
  options: Member[]
  value: string
  onChange: (userId: string) => void
  placeholder?: string
  /** Offer an "add as pending member" action when the query looks like an email that matches no user. */
  onAddPending?: (email: string) => void
}

function formatPendingNotice(result: PendingGroupMemberResult): string {
  const parts = [`${result.added} added`]
  if (result.skipped.length > 0) {
    const reasons = new Set(result.skipped.map((s) => s.reason))
    const labels: string[] = []
    if (reasons.has('already_member')) labels.push('already members')
    if (reasons.has('already_pending')) labels.push('already pending')
    if (reasons.has('invalid')) labels.push('invalid')
    parts.push(`${result.skipped.length} skipped${labels.length ? `: ${labels.join(', ')}` : ''}`)
  }
  return parts.join(', ')
}

function MemberDropdown({ options, value, onChange, placeholder = 'Add member…', onAddPending }: MemberDropdownProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [focusedIdx, setFocusedIdx] = useState(-1)
  const containerRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLUListElement>(null)

  const selectedMember = options.find((m) => m.user_id === value)

  const filtered = query.trim()
    ? options.filter((m) => {
        const q = query.toLowerCase()
        return (m.name ?? '').toLowerCase().includes(q) || m.email.toLowerCase().includes(q)
      })
    : options

  const canAddPending = !!onAddPending && filtered.length === 0 && looksLikeEmail(query)

  const openDropdown = () => {
    setOpen(true)
    setQuery('')
    setFocusedIdx(-1)
    setTimeout(() => inputRef.current?.focus(), 0)
  }

  const closeDropdown = useCallback(() => {
    setOpen(false)
    setQuery('')
    setFocusedIdx(-1)
  }, [])

  const selectOption = (userId: string) => {
    onChange(userId)
    closeDropdown()
  }

  // Close on outside click
  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        closeDropdown()
      }
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open, closeDropdown])

  // Scroll focused item into view
  useEffect(() => {
    if (focusedIdx < 0 || !listRef.current) return
    const item = listRef.current.children[focusedIdx] as HTMLElement | undefined
    item?.scrollIntoView({ block: 'nearest' })
  }, [focusedIdx])

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (!open) {
      if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown') {
        e.preventDefault()
        openDropdown()
      }
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      closeDropdown()
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setFocusedIdx((i) => Math.min(i + 1, filtered.length - 1))
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      setFocusedIdx((i) => Math.max(i - 1, 0))
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      if (focusedIdx >= 0 && filtered[focusedIdx]) {
        selectOption(filtered[focusedIdx].user_id)
      } else if (canAddPending) {
        onAddPending!(query.trim())
        closeDropdown()
      }
      return
    }
  }

  const displayLabel = selectedMember
    ? selectedMember.name ? `${selectedMember.name} (${selectedMember.email})` : selectedMember.email
    : placeholder

  return (
    <div ref={containerRef} style={dd.container}>
      {/* Trigger button */}
      <button
        type="button"
        style={{ ...dd.trigger, color: selectedMember ? 'var(--text-primary)' : 'var(--text-secondary)' }}
        onClick={() => open ? closeDropdown() : openDropdown()}
        onKeyDown={handleKeyDown}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <span style={dd.triggerLabel}>{displayLabel}</span>
        <span style={{ ...dd.chevron, transform: open ? 'rotate(180deg)' : 'rotate(0deg)' }}>▾</span>
      </button>

      {/* Dropdown panel */}
      {open && (
        <div style={dd.panel}>
          {/* Search input */}
          <div style={dd.searchWrapper}>
            <input
              ref={inputRef}
              style={dd.searchInput}
              type="text"
              value={query}
              onChange={(e) => { setQuery(e.target.value); setFocusedIdx(-1) }}
              onKeyDown={handleKeyDown}
              placeholder="Search…"
              autoComplete="off"
            />
          </div>

          {/* Options list */}
          <ul ref={listRef} style={dd.list} role="listbox">
            {filtered.length === 0 && !canAddPending && (
              <li style={dd.empty}>No members found</li>
            )}
            {filtered.map((m, idx) => {
              const isFocused = idx === focusedIdx
              const isSelected = m.user_id === value
              return (
                <li
                  key={m.user_id}
                  role="option"
                  aria-selected={isSelected}
                  style={{
                    ...dd.option,
                    background: isFocused ? 'var(--accent-light)' : isSelected ? 'var(--accent-light)' : 'transparent',
                    color: isSelected ? 'var(--accent)' : 'var(--text-primary)',
                  }}
                  onMouseEnter={() => setFocusedIdx(idx)}
                  onMouseDown={(e) => { e.preventDefault(); selectOption(m.user_id) }}
                >
                  <span style={dd.optionName}>{m.name || m.email}</span>
                  {m.name && <span style={dd.optionEmail}>{m.email}</span>}
                </li>
              )
            })}
            {canAddPending && (
              <li
                role="option"
                aria-selected={false}
                style={{ ...dd.option, color: 'var(--accent)', fontWeight: 600 }}
                onMouseDown={(e) => { e.preventDefault(); onAddPending!(query.trim()); closeDropdown() }}
              >
                <span style={dd.optionName}>Add {query.trim()} as pending member</span>
              </li>
            )}
          </ul>
        </div>
      )}
    </div>
  )
}

const dd: Record<string, React.CSSProperties> = {
  container: {
    position: 'relative',
    flex: 1,
    minWidth: 0,
  },
  trigger: {
    width: '100%',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
    padding: '6px 10px',
    border: '1px solid var(--border)',
    borderRadius: 4,
    fontSize: 13,
    background: 'var(--bg-input)',
    cursor: 'pointer',
    textAlign: 'left' as const,
    fontFamily: 'var(--font-sans)',
  },
  triggerLabel: {
    flex: 1,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  chevron: {
    fontSize: 11,
    color: 'var(--text-secondary)',
    transition: 'transform 0.15s ease',
    flexShrink: 0,
  },
  panel: {
    position: 'absolute',
    top: 'calc(100% + 4px)',
    left: 0,
    right: 0,
    zIndex: 200,
    background: 'var(--bg-elevated)',
    border: '1px solid var(--border)',
    borderRadius: 4,
    boxShadow: 'var(--shadow-md)',
    overflow: 'hidden',
  },
  searchWrapper: {
    padding: '6px 8px',
    borderBottom: '1px solid var(--border)',
  },
  searchInput: {
    width: '100%',
    padding: '5px 8px',
    fontSize: 12,
    border: '1px solid var(--border)',
    borderRadius: 3,
    background: 'var(--bg-input)',
    color: 'var(--text-primary)',
    outline: 'none',
    fontFamily: 'var(--font-sans)',
  },
  list: {
    listStyle: 'none',
    margin: 0,
    padding: '4px 0',
    maxHeight: 200,
    overflowY: 'auto',
  },
  option: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    padding: '6px 12px',
    fontSize: 13,
    cursor: 'pointer',
    transition: 'background 0.1s ease',
  },
  optionName: {
    fontWeight: 500,
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  optionEmail: {
    fontSize: 11,
    color: 'var(--text-secondary)',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    marginLeft: 'auto',
    flexShrink: 0,
  },
  empty: {
    padding: '8px 12px',
    fontSize: 12,
    color: 'var(--text-muted)',
    fontStyle: 'italic',
  },
}

export function GroupsPage() {
  useEffect(() => { document.title = "Groups — Aether Notebooks" }, [])
  const { user } = useAuth()
  const isAdmin = user?.role === 'admin'
  const qc = useQueryClient()

  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [groupMembers, setGroupMembers] = useState<Record<string, GroupMember[]>>({})
  const [pendingMembers, setPendingMembers] = useState<Record<string, PendingGroupMember[]>>({})
  const [loadingMembers, setLoadingMembers] = useState<Record<string, boolean>>({})

  // Bulk email staging state
  const [bulkGroupId, setBulkGroupId] = useState<string | null>(null)
  const [bulkText, setBulkText] = useState('')
  const [bulkNotice, setBulkNotice] = useState<Record<string, string>>({})

  // Rename state: groupId → new name being edited
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [renameDisplayValue, setRenameDisplayValue] = useState('')

  // SSO rename confirmation: pending rename awaiting typed confirmation
  const [ssoRenameConfirm, setSsoRenameConfirm] = useState<{ id: string; name: string; displayName: string } | null>(null)
  const [ssoConfirmNameInput, setSsoConfirmNameInput] = useState('')
  const ssoConfirmInputRef = useRef<HTMLInputElement>(null)

  // New group form
  const [newGroupName, setNewGroupName] = useState('')
  const [newGroupDisplayName, setNewGroupDisplayName] = useState('')
  const [newGroupMembers, setNewGroupMembers] = useState<string[]>([])
  const [createError, setCreateError] = useState<string | null>(null)
  const [mutateError, setMutateError] = useState<string | null>(null)

  // Add member selection per group
  const [selectedUserId, setSelectedUserId] = useState<Record<string, string>>({})

  // Context menu state: which group's menu is open
  const [groupMenuOpen, setGroupMenuOpen] = useState<string | null>(null)
  const groupMenuRefs = useRef<Record<string, HTMLDivElement | null>>({})

  const { data: groups = [], isLoading: groupsLoading } = useQuery({
    queryKey: ['groups'],
    queryFn: () => api.get<Group[]>('/api/v1/groups'),
  })

  const { data: members = [] } = useQuery({
    queryKey: ['members'],
    queryFn: () => api.get<Member[]>('/api/v1/members'),
    enabled: isAdmin,
  })

  const ssoRenameGroup = ssoRenameConfirm ? groups.find((g) => g.id === ssoRenameConfirm.id) : undefined

  const updateGroup = useMutation({
    mutationFn: ({ id, name, display_name, confirm_name }: { id: string; name: string; display_name: string; confirm_name?: string }) =>
      api.put<Group>(`/api/v1/groups/${id}`, { name, display_name, confirm_name }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['groups'] })
      setRenamingId(null)
      setSsoRenameConfirm(null)
      setMutateError(null)
    },
    onError: (err: Error) => {
      setMutateError(err.message)
      setSsoRenameConfirm(null)
      qc.invalidateQueries({ queryKey: ['groups'] })
    },
  })

  const deleteGroup = useMutation({
    mutationFn: ({ id, force }: { id: string; force?: boolean }) =>
      api.delete(`/api/v1/groups/${id}${force ? '?force=true' : ''}`),
    onSuccess: (_, { id }) => {
      qc.invalidateQueries({ queryKey: ['groups'] })
      if (expandedId === id) setExpandedId(null)
      setGroupMembers((prev) => {
        const next = { ...prev }
        delete next[id]
        return next
      })
      setMutateError(null)
    },
    onError: (err: Error) => setMutateError(err.message),
  })

  const addMember = useMutation({
    mutationFn: ({ groupId, userId }: { groupId: string; userId: string }) =>
      api.post(`/api/v1/groups/${groupId}/members`, { user_id: userId }),
    onSuccess: (_, { groupId, userId }) => {
      const cached = qc.getQueryData<Member[]>(['members']) ?? []
      const member = cached.find((m) => m.user_id === userId)
      if (member) {
        setGroupMembers((prev) => ({
          ...prev,
          [groupId]: [...(prev[groupId] ?? []), { user_id: member.user_id, name: member.name, email: member.email }],
        }))
      }
      qc.invalidateQueries({ queryKey: ['groups'] })
      setSelectedUserId((prev) => ({ ...prev, [groupId]: '' }))
      setMutateError(null)
    },
    onError: (err: Error) => setMutateError(err.message),
  })

  const removeMember = useMutation({
    mutationFn: ({ groupId, userId }: { groupId: string; userId: string }) =>
      api.delete(`/api/v1/groups/${groupId}/members/${userId}`),
    onSuccess: (_, { groupId, userId }) => {
      setGroupMembers((prev) => ({
        ...prev,
        [groupId]: (prev[groupId] ?? []).filter((m) => m.user_id !== userId),
      }))
      qc.invalidateQueries({ queryKey: ['groups'] })
      setMutateError(null)
    },
    onError: (err: Error) => setMutateError(err.message),
  })

  const refreshGroupMembers = async (groupId: string) => {
    try {
      const [members, pending] = await Promise.all([
        api.get<GroupMember[]>(`/api/v1/groups/${groupId}/members`),
        api.get<PendingGroupMember[]>(`/api/v1/groups/${groupId}/pending-members`),
      ])
      setGroupMembers((prev) => ({ ...prev, [groupId]: members }))
      setPendingMembers((prev) => ({ ...prev, [groupId]: pending }))
    } catch {
      // Refreshes are best-effort; the mutation already surfaced any error.
    }
  }

  const addPending = useMutation({
    mutationFn: ({ groupId, emails }: { groupId: string; emails: string[] }) =>
      api.post<PendingGroupMemberResult>(`/api/v1/groups/${groupId}/pending-members`, { emails }),
    onSuccess: (result, { groupId }) => {
      setBulkNotice((prev) => ({ ...prev, [groupId]: formatPendingNotice(result) }))
      qc.invalidateQueries({ queryKey: ['groups'] })
      void refreshGroupMembers(groupId)
      setMutateError(null)
    },
    onError: (err: Error) => setMutateError(err.message),
  })

  const removePending = useMutation({
    mutationFn: ({ groupId, email }: { groupId: string; email: string }) =>
      api.delete(`/api/v1/groups/${groupId}/pending-members/${encodeURIComponent(email)}`),
    onSuccess: (_, { groupId, email }) => {
      setPendingMembers((prev) => ({
        ...prev,
        [groupId]: (prev[groupId] ?? []).filter((p) => p.email !== email),
      }))
      qc.invalidateQueries({ queryKey: ['groups'] })
      setMutateError(null)
    },
    onError: (err: Error) => setMutateError(err.message),
  })

  const handleAddPending = (groupId: string, email: string) => {
    addPending.mutate({ groupId, emails: [email] })
  }

  const handleBulkAdd = (groupId: string) => {
    const emails = bulkText.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean)
    if (emails.length === 0) return
    addPending.mutate({ groupId, emails }, {
      onSuccess: () => { setBulkText(''); setBulkGroupId(null) },
    })
  }

  const handleToggleExpand = async (groupId: string) => {
    if (expandedId === groupId) {
      setExpandedId(null)
      return
    }
    setExpandedId(groupId)
    if (groupMembers[groupId] !== undefined && pendingMembers[groupId] !== undefined) return

    setLoadingMembers((prev) => ({ ...prev, [groupId]: true }))
    try {
      const fetched = await Promise.all([
        api.get<GroupMember[]>(`/api/v1/groups/${groupId}/members`),
        api.get<PendingGroupMember[]>(`/api/v1/groups/${groupId}/pending-members`),
      ])
      setGroupMembers((prev) => ({ ...prev, [groupId]: fetched[0] }))
      setPendingMembers((prev) => ({ ...prev, [groupId]: fetched[1] }))
    } catch (e) {
      setMutateError(e instanceof Error ? e.message : 'Failed to load members')
      setGroupMembers((prev) => ({ ...prev, [groupId]: [] }))
      setPendingMembers((prev) => ({ ...prev, [groupId]: [] }))
    } finally {
      setLoadingMembers((prev) => ({ ...prev, [groupId]: false }))
    }
  }

  const handleRename = (group: Group) => {
    setRenamingId(group.id)
    setRenameValue(group.name)
    setRenameDisplayValue(group.display_name ?? '')
  }

  const handleRenameSubmit = (id: string) => {
    const trimmed = renameValue.trim()
    if (!trimmed) return
    if (/^everyone$/i.test(trimmed)) {
      setMutateError('"everyone" is a reserved group name')
      return
    }
    const group = groups.find((g) => g.id === id)
    const displayName = renameDisplayValue.trim()
    if (group && group.source === 'sso' && trimmed !== group.name) {
      setSsoConfirmNameInput('')
      setSsoRenameConfirm({ id: group.id, name: trimmed, displayName })
      return
    }
    updateGroup.mutate({ id, name: trimmed, display_name: displayName })
  }

  const handleSsoRenameConfirm = () => {
    if (!ssoRenameConfirm || !ssoRenameGroup) return
    updateGroup.mutate({
      id: ssoRenameConfirm.id,
      name: ssoRenameConfirm.name,
      display_name: ssoRenameConfirm.displayName,
      confirm_name: ssoRenameGroup.name,
    })
  }

  const [deleteGroupConfirm, setDeleteGroupConfirm] = useState<Group | null>(null)
  const [removeMemberConfirm, setRemoveMemberConfirm] = useState<{ groupId: string; member: GroupMember } | null>(null)
  const [removePendingConfirm, setRemovePendingConfirm] = useState<{ groupId: string; email: string } | null>(null)

  const handleDelete = (group: Group) => {
    setDeleteGroupConfirm(group)
  }

  const handleCreateGroup = async () => {
    const trimmed = newGroupName.trim()
    if (!trimmed) {
      setCreateError('Group name is required')
      return
    }
    if (/^everyone$/i.test(trimmed)) {
      setCreateError('"everyone" is a reserved group name')
      return
    }
    try {
      const group = await api.post<Group>('/api/v1/groups', {
        name: trimmed,
        display_name: newGroupDisplayName.trim(),
      })
      for (const userId of newGroupMembers) {
        await api.post(`/api/v1/groups/${group.id}/members`, { user_id: userId })
      }
      qc.invalidateQueries({ queryKey: ['groups'] })
      setNewGroupName('')
      setNewGroupDisplayName('')
      setNewGroupMembers([])
      setCreateError(null)
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : 'Failed to create group')
    }
  }

  // Close group context menu on outside click
  useEffect(() => {
    if (!groupMenuOpen) return
    const handler = (e: MouseEvent) => {
      const container = groupMenuRefs.current[groupMenuOpen]
      if (container && !container.contains(e.target as Node)) {
        setGroupMenuOpen(null)
      }
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [groupMenuOpen])

  const handleAddMemberClick = (groupId: string) => {
    const userId = selectedUserId[groupId]
    if (!userId) {
      setMutateError('Please select a member to add')
      return
    }
    addMember.mutate({ groupId, userId })
  }

  return (
    <AppShell>
      <div style={styles.body}>
        {/* Header */}
        <div style={styles.header}>
          <h1 style={styles.title}>Groups</h1>
          <p style={{ fontSize: 13, color: 'var(--text-muted)', marginTop: -8, marginBottom: 24 }}>
            Create permission groups to manage access control across your organization.
          </p>
          {isAdmin && (
            <>
            <div style={styles.createRow}>
              <input
                style={styles.input}
                type="text"
                value={newGroupName}
                onChange={(e) => setNewGroupName(e.target.value)}
                placeholder="New group name"
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && newGroupName.trim()) handleCreateGroup()
                }}
              />
              <input
                style={styles.input}
                type="text"
                value={newGroupDisplayName}
                onChange={(e) => setNewGroupDisplayName(e.target.value)}
                placeholder={newGroupName.trim() || 'Display name (optional)'}
                aria-label="New group display name"
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && newGroupName.trim()) handleCreateGroup()
                }}
              />
              <button
                  type="button"
                  style={{
                    ...styles.primaryBtn,
                    opacity: (!newGroupName.trim()) ? 0.5 : 1,
                    cursor: (!newGroupName.trim()) ? 'not-allowed' : 'pointer',
                  }}
                  title={!newGroupName.trim() ? 'Enter a group name' : undefined}
                  disabled={!newGroupName.trim()}
                  onClick={handleCreateGroup}
                >
                  + New Group
                </button>
            </div>
            <div style={{ marginTop: 8 }}>
              <MemberDropdown
                options={members.filter(m => !newGroupMembers.includes(m.user_id))}
                value=""
                onChange={(userId) => {
                  if (userId && !newGroupMembers.includes(userId)) {
                    setNewGroupMembers(prev => [...prev, userId])
                  }
                }}
                placeholder="Add initial members…"
              />
              {newGroupMembers.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
                  {newGroupMembers.map(uid => {
                    const member = members.find(m => m.user_id === uid)
                    return (
                      <span key={uid} style={styles.memberChip}>
                        {member?.name || member?.email || uid}
                        <button
                          type="button"
                          style={styles.memberChipRemove}
                          onClick={() => setNewGroupMembers(prev => prev.filter(id => id !== uid))}
                        >×</button>
                      </span>
                    )
                  })}
                </div>
              )}
            </div>
            </>
          )}
          {createError && <ErrorBanner message={createError} onDismiss={() => setCreateError(null)} />}
          {mutateError && <ErrorBanner message={mutateError} onDismiss={() => setMutateError(null)} />}
        </div>

        {/* Group list */}
        <div style={styles.list}>
          {groupsLoading && (
            <div style={styles.empty}>Loading groups…</div>
          )}
          {!groupsLoading && groups.length === 0 && (
            <div style={styles.empty}>No groups yet. {isAdmin ? 'Create one above.' : ''}</div>
          )}
          {groups.map((group) => {
            const isExpanded = expandedId === group.id
            const isEveryone = /^everyone$/i.test(group.name)
            const isSystem = group.source === 'system' || isEveryone
            const currentMembers = groupMembers[group.id] ?? []
            const currentPending = pendingMembers[group.id] ?? []
            const isLoadingGroup = loadingMembers[group.id] ?? false

            // Members not yet in the group
            const memberIdsInGroup = new Set(currentMembers.map((m) => m.user_id))
            const availableToAdd = members.filter((m) => !memberIdsInGroup.has(m.user_id))

            const isRenaming = renamingId === group.id

            return (
              <div key={group.id} style={styles.groupCard}>
                {/* Collapsed / header row */}
                <div style={{ ...styles.groupRow, borderRadius: isExpanded ? '6px 6px 0 0' : 6 }}>
                  <button
                    type="button"
                    style={styles.expandBtn}
                    onClick={() => handleToggleExpand(group.id)}
                    title={isExpanded ? 'Collapse' : 'Expand'}
                    aria-expanded={isExpanded}
                  >
                    <ChevronRight size={14} style={{ ...styles.chevron, transform: isExpanded ? 'rotate(90deg)' : 'rotate(0deg)' }} />
                    {isRenaming ? (
                      <span style={styles.renameFields} onClick={(e) => e.stopPropagation()}>
                        <span style={styles.renameField}>
                          <span style={styles.renameCaption}>Name</span>
                          <input
                            autoFocus
                            style={styles.renameInput}
                            value={renameValue}
                            onChange={(e) => setRenameValue(e.target.value)}
                            aria-label="Group name"
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') { e.stopPropagation(); handleRenameSubmit(group.id) }
                              if (e.key === 'Escape') { e.stopPropagation(); setRenamingId(null) }
                            }}
                          />
                        </span>
                        <span style={styles.renameField}>
                          <span style={styles.renameCaption}>Display label</span>
                          <input
                            style={styles.renameLabelInput}
                            value={renameDisplayValue}
                            onChange={(e) => setRenameDisplayValue(e.target.value)}
                            placeholder={`Label (default: ${group.name})`}
                            aria-label="Group display name"
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') { e.stopPropagation(); handleRenameSubmit(group.id) }
                              if (e.key === 'Escape') { e.stopPropagation(); setRenamingId(null) }
                            }}
                          />
                        </span>
                      </span>
                    ) : (
                      <span style={styles.groupName} title={group.name}>
                        {isEveryone ? group.name : groupLabel(group)}
                      </span>
                    )}
                    {isSystem && (
                      <span style={styles.systemBadge}>System</span>
                    )}
                    {group.source === 'sso' && (
                      <span style={styles.ssoBadge} title="Managed by your SSO provider">SSO</span>
                    )}
                    <span style={styles.memberCount}>
                      {group.member_count} {group.member_count === 1 ? 'member' : 'members'}
                      {currentPending.length > 0 && ` · ${currentPending.length} pending`}
                    </span>
                  </button>

                  {isAdmin && !isSystem && (
                    <div style={styles.actions}>
                      {isRenaming ? (
                        <>
                          <button
                            type="button"
                            style={styles.actionBtn}
                            onClick={() => handleRenameSubmit(group.id)}
                            disabled={updateGroup.isPending}
                          >
                            Save
                          </button>
                          <button
                            type="button"
                            style={styles.actionBtn}
                            onClick={() => setRenamingId(null)}
                          >
                            Cancel
                          </button>
                        </>
                      ) : (
                        <div
                          ref={(el) => { groupMenuRefs.current[group.id] = el }}
                          style={{ position: 'relative' }}
                        >
                          <button
                            type="button"
                            style={styles.menuTrigger}
                            onClick={() => setGroupMenuOpen(groupMenuOpen === group.id ? null : group.id)}
                            aria-haspopup="menu"
                            aria-expanded={groupMenuOpen === group.id}
                            title="Group actions"
                          >
                            ⋯
                          </button>
                          {groupMenuOpen === group.id && (
                            <div style={styles.contextMenu}>
                              <button
                                type="button"
                                style={styles.contextMenuItem}
                                onClick={() => { setGroupMenuOpen(null); handleRename(group) }}
                              >
                                Rename
                              </button>
                              <button
                                type="button"
                                style={{ ...styles.contextMenuItem, color: 'var(--error)' }}
                                onClick={() => { setGroupMenuOpen(null); handleDelete(group) }}
                                disabled={deleteGroup.isPending}
                              >
                                Delete
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Expanded content */}
                {isExpanded && (
                  <div style={{ ...styles.expandedBody, borderRadius: '0 0 6px 6px' }}>
                    {isEveryone && (
                      <div style={styles.systemNote}>
                        All organization members are automatically part of this group. Membership cannot be managed manually.
                      </div>
                    )}
                    {isLoadingGroup && (
                      <div style={styles.loadingText}>Loading members…</div>
                    )}
                    {!isLoadingGroup && currentMembers.length === 0 && currentPending.length === 0 && (
                      <div style={styles.emptyMembers}>No members in this group.</div>
                    )}
                    {!isLoadingGroup && currentMembers.map((m) => (
                      <div key={m.user_id} style={styles.memberRow}>
                        <span style={styles.memberName}>
                          {m.name || m.email}
                          {m.source === 'sso' && (
                            <span style={styles.memberSourceBadge} title="Synced from your SSO provider">SSO</span>
                          )}
                          {/* In an SSO group the exception is the manual member:
                              SSO removals only delete rows it synced, so an
                              admin-added person survives the identity provider.
                              A fully manual group needs no badges at all. */}
                          {group.source === 'sso' && m.source === 'manual' && (
                            <span
                              style={styles.memberManualBadge}
                              title="Added by an admin; your SSO provider does not manage this membership"
                            >
                              Manual
                            </span>
                          )}
                        </span>
                        <span style={styles.memberEmail}>{m.email}</span>
                        {isAdmin && !isSystem && (
<button
                          type="button"
                          style={styles.removeBtn}
                          title="Remove from group"
                          onClick={() => {
                            setRemoveMemberConfirm({ groupId: group.id, member: m })
                          }}
                          disabled={removeMember.isPending}
                        >
                            ×
                          </button>
                        )}
                      </div>
                    ))}
                    {!isLoadingGroup && currentPending.map((p) => (
                      <div key={`pending:${p.email}`} style={styles.memberRow}>
                        <span style={styles.memberName}>{p.email}</span>
                        <span style={styles.pendingBadge}>Pending — awaiting first login</span>
                        {isAdmin && !isSystem && (
                          <button
                            type="button"
                            style={styles.removeBtn}
                            title="Remove pending member"
                            onClick={() => setRemovePendingConfirm({ groupId: group.id, email: p.email })}
                            disabled={removePending.isPending}
                          >
                            ×
                          </button>
                        )}
                      </div>
                    ))}

                    {isAdmin && !isSystem && (
                      <>
                        <div style={styles.addMemberRow}>
                          <MemberDropdown
                            options={availableToAdd}
                            value={selectedUserId[group.id] ?? ''}
                            onChange={(userId) =>
                              setSelectedUserId((prev) => ({ ...prev, [group.id]: userId }))
                            }
                            onAddPending={(email) => handleAddPending(group.id, email)}
                          />
                          <button
                            type="button"
                            style={{
                              ...styles.primaryBtn,
                              opacity: (!selectedUserId[group.id] || addMember.isPending) ? 0.5 : 1,
                              cursor: (!selectedUserId[group.id] || addMember.isPending) ? 'not-allowed' : 'pointer',
                            }}
                            title={!selectedUserId[group.id] ? 'Select a member first' : undefined}
                            disabled={!selectedUserId[group.id] || addMember.isPending}
                            onClick={() => handleAddMemberClick(group.id)}
                          >
                            Add
                          </button>
                          <button
                            type="button"
                            style={styles.actionBtn}
                            title="Stage memberships by email before they have an account"
                            onClick={() => {
                              setBulkGroupId(bulkGroupId === group.id ? null : group.id)
                              setBulkText('')
                            }}
                          >
                            Paste emails
                          </button>
                        </div>
                        {bulkGroupId === group.id && (
                          <div style={styles.bulkPanel}>
                            <textarea
                              style={styles.bulkInput}
                              value={bulkText}
                              onChange={(e) => setBulkText(e.target.value)}
                              placeholder={'One email per line\nor comma/semicolon separated'}
                              rows={4}
                              aria-label="Emails to pre-provision"
                            />
                            <div style={{ display: 'flex', gap: 8 }}>
                              <button
                                type="button"
                                style={{
                                  ...styles.primaryBtn,
                                  opacity: (!bulkText.trim() || addPending.isPending) ? 0.5 : 1,
                                  cursor: (!bulkText.trim() || addPending.isPending) ? 'not-allowed' : 'pointer',
                                }}
                                disabled={!bulkText.trim() || addPending.isPending}
                                onClick={() => handleBulkAdd(group.id)}
                              >
                                Add emails
                              </button>
                              <button
                                type="button"
                                style={styles.actionBtn}
                                onClick={() => { setBulkGroupId(null); setBulkText('') }}
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        )}
                        {bulkNotice[group.id] && (
                          <div style={styles.bulkNotice}>{bulkNotice[group.id]}</div>
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>

      {/* Confirm dialogs */}
      <ConfirmDialog
        open={!!deleteGroupConfirm}
        title={deleteGroupConfirm?.source === 'sso' ? 'Delete SSO-managed group' : 'Delete group'}
        message={
          deleteGroupConfirm?.source === 'sso'
            ? `"${groupLabel(deleteGroupConfirm)}" is managed by SSO. Deleting it won't stop your identity provider from recreating it if it still sends a group named "${deleteGroupConfirm.name}". Delete anyway?`
            : `Delete group "${deleteGroupConfirm ? groupLabel(deleteGroupConfirm) : ''}"? This cannot be undone.`
        }
        confirmLabel={deleteGroupConfirm?.source === 'sso' ? 'Delete anyway' : 'Delete'}
        destructive
        onConfirm={() => {
          if (deleteGroupConfirm) {
            deleteGroup.mutate({ id: deleteGroupConfirm.id, force: deleteGroupConfirm.source === 'sso' })
          }
          setDeleteGroupConfirm(null)
        }}
        onCancel={() => setDeleteGroupConfirm(null)}
      />
      <ConfirmDialog
        open={!!removeMemberConfirm}
        title="Remove member"
        message={`Remove ${removeMemberConfirm?.member.name || removeMemberConfirm?.member.email} from this group?`}
        confirmLabel="Remove"
        destructive
        onConfirm={() => {
          if (removeMemberConfirm) removeMember.mutate({ groupId: removeMemberConfirm.groupId, userId: removeMemberConfirm.member.user_id })
          setRemoveMemberConfirm(null)
        }}
        onCancel={() => setRemoveMemberConfirm(null)}
      />
      <ConfirmDialog
        open={!!removePendingConfirm}
        title="Remove pending member"
        message={`Remove ${removePendingConfirm?.email} from this group? They have not logged in yet, so this cancels their pre-provisioned access.`}
        confirmLabel="Remove"
        destructive
        onConfirm={() => {
          if (removePendingConfirm) removePending.mutate(removePendingConfirm)
          setRemovePendingConfirm(null)
        }}
        onCancel={() => setRemovePendingConfirm(null)}
      />
      <ConfirmDialog
        open={!!ssoRenameConfirm}
        title="Rename SSO-managed group?"
        message={
          ssoRenameGroup
            ? `"${groupLabel(ssoRenameGroup)}" is synced from your identity provider. Renaming it disconnects the sync: the next SSO login will create a new group for "${ssoRenameGroup.name}" and remove members from this one, so its permissions and warehouse grants stop applying.`
            : ''
        }
        confirmLabel="Rename group"
        destructive
        confirmDisabled={!ssoRenameGroup || ssoConfirmNameInput !== ssoRenameGroup.name || updateGroup.isPending}
        defaultFocusRef={ssoConfirmInputRef}
        onConfirm={handleSsoRenameConfirm}
        onCancel={() => setSsoRenameConfirm(null)}
      >
        <div style={{ marginBottom: 4 }}>
          <label
            htmlFor="sso-confirm-name"
            style={{ display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 4 }}
          >
            Type <strong>{ssoRenameGroup?.name}</strong> to confirm
          </label>
          <input
            id="sso-confirm-name"
            ref={ssoConfirmInputRef}
            style={{ ...styles.input, width: '100%', boxSizing: 'border-box' }}
            value={ssoConfirmNameInput}
            onChange={(e) => setSsoConfirmNameInput(e.target.value)}
            aria-label="Confirm group name"
            placeholder={ssoRenameGroup?.name}
          />
        </div>
      </ConfirmDialog>
    </AppShell>
  )
}

const styles: Record<string, React.CSSProperties> = {
  memberSourceBadge: {
    marginLeft: 6,
    fontSize: 9,
    fontFamily: 'var(--font-mono)',
    fontWeight: 700,
    letterSpacing: '0.05em',
    color: 'var(--accent)',
    background: 'var(--accent-light)',
    border: '1px solid var(--accent)',
    borderRadius: 3,
    padding: '0 4px',
    verticalAlign: 'middle',
  },
  memberManualBadge: {
    marginLeft: 6,
    fontSize: 9,
    fontFamily: 'var(--font-mono)',
    fontWeight: 700,
    letterSpacing: '0.05em',
    color: 'var(--text-secondary)',
    background: 'color-mix(in srgb, var(--text-primary) 6%, transparent)',
    border: '1px dashed var(--border)',
    borderRadius: 3,
    padding: '0 4px',
    verticalAlign: 'middle',
  },
  body: { maxWidth: 860, margin: '0 auto', padding: '32px 40px', width: '100%' },
  header: { marginBottom: 24 },
  title: { fontSize: 22, fontWeight: 700, margin: '0 0 16px 0' },
  createRow: { display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', marginBottom: 8 },
  input: {
    flex: '1 1 160px',
    minWidth: 0,
    boxSizing: 'border-box',
    padding: '7px 12px',
    border: '1px solid var(--border)',
    borderRadius: 4,
    fontSize: 13,
    background: 'var(--bg-input)',
    color: 'var(--text-primary)',
    caretColor: 'var(--text-primary)',
    outline: 'none',
  },
  primaryBtn: {
    flexShrink: 0,
    padding: '7px 16px',
    background: 'var(--button-primary-bg)',
    color: 'var(--button-primary-text)',
    border: 'none',
    borderRadius: 4,
    fontSize: 13,
    fontWeight: 600,
    cursor: 'pointer',
  },
  list: { display: 'flex', flexDirection: 'column', gap: 8 },
  empty: {
    padding: '40px 0',
    textAlign: 'center',
    color: 'var(--text-muted)',
    fontSize: 13,
  },
  groupCard: {
    border: '1px solid var(--border)',
    borderRadius: 6,
  },
  groupRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: '10px 14px',
    background: 'var(--bg-primary)',
  },
  expandBtn: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    background: 'transparent',
    border: 'none',
    cursor: 'pointer',
    padding: 0,
    flex: 1,
    textAlign: 'left' as const,
    minWidth: 0,
  },
  chevron: {
    fontSize: 10,
    color: 'var(--text-secondary)',
    transition: 'transform 0.15s ease',
    flexShrink: 0,
  },
  groupName: {
    fontSize: 14,
    fontWeight: 600,
    color: 'var(--text-primary)',
  },
  memberCount: {
    fontSize: 12,
    color: 'var(--text-secondary)',
    marginLeft: 8,
    fontWeight: 400,
  },
  renameFields: {
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
    flex: 1,
    minWidth: 0,
  },
  renameField: {
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    minWidth: 0,
  },
  renameCaption: {
    fontSize: 10,
    fontWeight: 600,
    color: 'var(--text-muted)',
    textTransform: 'uppercase' as const,
    letterSpacing: '0.5px',
    lineHeight: 1.2,
  },
  renameInput: {
    fontSize: 14,
    fontWeight: 600,
    padding: '2px 6px',
    border: '1px solid var(--accent)',
    borderRadius: 3,
    outline: 'none',
    background: 'var(--bg-input)',
    color: 'var(--text-primary)',
    caretColor: 'var(--text-primary)',
    minWidth: 160,
  },
  renameLabelInput: {
    fontSize: 12,
    padding: '2px 6px',
    border: '1px solid var(--border)',
    borderRadius: 3,
    outline: 'none',
    background: 'var(--bg-input)',
    color: 'var(--text-secondary)',
    caretColor: 'var(--text-primary)',
    minWidth: 160,
  },
  menuTrigger: {
    padding: '4px 8px',
    fontSize: 16,
    fontWeight: 700,
    lineHeight: 1,
    border: '1px solid var(--border)',
    borderRadius: 4,
    background: 'transparent',
    cursor: 'pointer',
    color: 'var(--text-secondary)',
    letterSpacing: 1,
  },
  contextMenu: {
    position: 'absolute',
    top: 'calc(100% + 4px)',
    right: 0,
    zIndex: 200,
    minWidth: 120,
    background: 'var(--bg-elevated)',
    border: '1px solid var(--border)',
    borderRadius: 4,
    boxShadow: 'var(--shadow-md)',
    overflow: 'hidden',
    padding: '4px 0',
  },
  contextMenuItem: {
    display: 'block',
    width: '100%',
    padding: '6px 14px',
    fontSize: 13,
    fontWeight: 500,
    border: 'none',
    background: 'transparent',
    cursor: 'pointer',
    color: 'var(--text-primary)',
    textAlign: 'left' as const,
    whiteSpace: 'nowrap' as const,
  },
  actions: { display: 'flex', gap: 6, flexShrink: 0 },
  actionBtn: {
    padding: '4px 10px',
    fontSize: 12,
    fontWeight: 500,
    border: '1px solid var(--border)',
    borderRadius: 4,
    background: 'transparent',
    cursor: 'pointer',
    color: 'inherit',
  },
  systemBadge: {
    fontSize: 10,
    fontWeight: 600,
    color: 'var(--text-muted)',
    background: 'var(--bg-secondary)',
    border: '1px solid var(--border)',
    borderRadius: 3,
    padding: '1px 6px',
    marginLeft: 6,
    textTransform: 'uppercase' as const,
    letterSpacing: '0.5px',
    lineHeight: '18px',
  },
  ssoBadge: {
    fontSize: 10,
    fontWeight: 600,
    color: 'var(--accent)',
    background: 'var(--accent-light)',
    border: '1px solid var(--border)',
    borderRadius: 3,
    padding: '1px 6px',
    marginLeft: 6,
    textTransform: 'uppercase' as const,
    letterSpacing: '0.5px',
    lineHeight: '18px',
  },
  systemNote: {
    fontSize: 12,
    color: 'var(--text-muted)',
    fontStyle: 'italic',
    padding: '4px 0 8px 0',
    lineHeight: 1.5,
  },
  deleteBtn: {
    padding: '4px 10px',
    fontSize: 12,
    fontWeight: 500,
    border: '1px solid transparent',
    borderRadius: 4,
    background: 'transparent',
    cursor: 'pointer',
    color: 'var(--error)',
  },
  expandedBody: {
    borderTop: '1px solid var(--border)',
    padding: '12px 16px',
    background: 'var(--bg-secondary)',
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
  },
  loadingText: { fontSize: 13, color: 'var(--text-muted)', padding: '4px 0' },
  emptyMembers: { fontSize: 13, color: 'var(--text-muted)', fontStyle: 'italic', padding: '2px 0' },
  memberRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    padding: '4px 0',
  },
  memberName: {
    fontSize: 13,
    fontWeight: 500,
    minWidth: 140,
  },
  memberEmail: {
    fontSize: 12,
    color: 'var(--text-secondary)',
    fontFamily: 'var(--font-mono)',
    flex: 1,
  },
  pendingBadge: {
    flex: 1,
    alignSelf: 'center',
    maxWidth: 'fit-content',
    fontSize: 11,
    fontStyle: 'italic',
    color: 'var(--text-muted)',
    background: 'var(--bg-card)',
    border: '1px solid var(--border)',
    borderRadius: 10,
    padding: '1px 8px',
  },
  bulkPanel: {
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
    marginTop: 6,
    paddingTop: 8,
    borderTop: '1px solid var(--border)',
  },
  bulkInput: {
    width: '100%',
    padding: '7px 10px',
    fontSize: 12,
    fontFamily: 'var(--font-mono)',
    border: '1px solid var(--border)',
    borderRadius: 4,
    background: 'var(--bg-input)',
    color: 'var(--text-primary)',
    resize: 'vertical' as const,
    boxSizing: 'border-box' as const,
  },
  bulkNotice: {
    fontSize: 12,
    color: 'var(--text-secondary)',
    background: 'var(--accent-light)',
    border: '1px solid var(--border)',
    borderRadius: 4,
    padding: '4px 8px',
    marginTop: 6,
  },
  removeBtn: {
    padding: '2px 7px',
    fontSize: 14,
    fontWeight: 700,
    border: '1px solid transparent',
    borderRadius: 4,
    background: 'transparent',
    cursor: 'pointer',
    color: 'var(--error)',
    lineHeight: 1,
    flexShrink: 0,
  },
  addMemberRow: {
    display: 'flex',
    gap: 8,
    alignItems: 'center',
    marginTop: 6,
    paddingTop: 8,
    borderTop: '1px solid var(--border)',
  },
  memberChip: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    padding: '2px 8px',
    fontSize: 12,
    background: 'var(--accent-light)',
    color: 'var(--accent)',
    borderRadius: 12,
    border: '1px solid var(--border)',
  },
  memberChipRemove: {
    background: 'none',
    border: 'none',
    cursor: 'pointer',
    color: 'var(--text-muted)',
    fontSize: 14,
    padding: '0 2px',
    lineHeight: 1,
  },
}
