import { Fragment, useEffect, useRef, useState } from 'react'
import { Search, X } from 'lucide-react'
import { looksLikeEmail, normalizeEmail } from '../utils/email'
import { TOUR_ANCHOR } from '../onboarding/anchors'
import { SubjectAvatar, type SubjectAvatarKind } from './SubjectAvatar'

/** One selectable subject. `section` groups options under a header and
 * `secondary` is the muted right-hand hint (an email, a count, a status). */
export interface AccessPickerOption {
  key: string
  kind: SubjectAvatarKind
  name: string
  secondary?: string
  section: string
}

interface Props {
  options: AccessPickerOption[]
  /** Emails that already resolve to a person, group, or staged entry. A query
   * matching one of them must not offer "add by email" a second time. */
  knownEmails: Set<string>
  onPick: (option: AccessPickerOption) => void
  onCancel: () => void
  placeholder?: string
  ariaLabel?: string
  emptyLabel?: string
}

/**
 * Inline, always-open searchable subject picker: a filter input plus a listbox
 * with keyboard navigation (Arrow/Enter) that sections people, groups, and
 * pending invites. Typing a full email that matches nobody offers the
 * pending-user action instead of a global user search.
 */
export function AccessPicker({
  options,
  knownEmails,
  onPick,
  onCancel,
  placeholder = 'Search people and groups…',
  ariaLabel = 'Search people and groups',
  emptyLabel = 'No people or groups left to add.',
}: Props) {
  const [query, setQuery] = useState('')
  const [focusedIdx, setFocusedIdx] = useState(-1)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  const q = query.trim().toLowerCase()
  const filtered = q
    ? options.filter((o) =>
        o.name.toLowerCase().includes(q) ||
        (o.secondary ?? '').toLowerCase().includes(q))
    : options

  // Offer an explicit "add by email" action when the query looks like an email
  // that matches no person, group, or existing entry — never a global user
  // search. The email is lowercased to match the pending API's canonical form.
  const pendingEmail =
    q.length > 0 && looksLikeEmail(query) && !knownEmails.has(q)
      ? normalizeEmail(query)
      : null
  const pendingOption: AccessPickerOption | null =
    pendingEmail && filtered.length === 0
      ? {
          key: `pending_user:${pendingEmail}`,
          kind: 'pending_user',
          name: pendingEmail,
          secondary: 'Pending — awaiting first login',
          section: 'Pending',
        }
      : null
  const displayOptions = pendingOption ? [...filtered, pendingOption] : filtered

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setFocusedIdx((i) => Math.min(i + 1, displayOptions.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setFocusedIdx((i) => Math.max(i - 1, -1))
    } else if (e.key === 'Enter' && focusedIdx >= 0 && displayOptions[focusedIdx]) {
      e.preventDefault()
      onPick(displayOptions[focusedIdx])
    } else if (e.key === 'Escape') {
      // Close the picker first; the dialog's window-level Escape handler
      // skips events already handled locally (defaultPrevented).
      e.preventDefault()
      e.stopPropagation()
      onCancel()
    }
  }

  return (
    <div className="access-picker">
      <div className="access-picker-search">
        <Search size={14} aria-hidden="true" className="access-picker-search-icon" />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls="access-picker-listbox"
          aria-activedescendant={focusedIdx >= 0 ? `access-picker-option-${focusedIdx}` : undefined}
          aria-label={ariaLabel}
          autoComplete="off"
          placeholder={placeholder}
          value={query}
          onChange={(e) => { setQuery(e.target.value); setFocusedIdx(-1) }}
          onKeyDown={handleKeyDown}
        />
        <button
          type="button"
          className="access-icon-btn"
          onClick={onCancel}
          title="Cancel"
          aria-label="Cancel adding access"
        >
          <X size={14} />
        </button>
      </div>
      <ul id="access-picker-listbox" role="listbox" aria-label={ariaLabel} className="access-picker-list">
        {displayOptions.length === 0 && (
          <li className="access-picker-empty">
            {q ? <>No matches for “{query}”.</> : emptyLabel}
          </li>
        )}
        {displayOptions.map((option, idx) => {
          const showSection = idx === 0 || displayOptions[idx - 1].section !== option.section
          return (
            <Fragment key={option.key}>
              {showSection && (
                <li className="access-label access-picker-section" role="presentation">{option.section}</li>
              )}
              <li
                id={`access-picker-option-${idx}`}
                role="option"
                aria-selected={idx === focusedIdx}
                className={`access-picker-option${idx === focusedIdx ? ' is-focused' : ''}`}
                data-tour={option.kind === 'pending_user' ? TOUR_ANCHOR.sharing.pending : undefined}
                onMouseEnter={() => setFocusedIdx(idx)}
                onMouseDown={(e) => { e.preventDefault(); onPick(option) }}
              >
                <SubjectAvatar name={option.name} type={option.kind} size={26} />
                <span className="access-picker-option-name">{option.name}</span>
                {option.secondary && <span className="access-picker-option-meta">{option.secondary}</span>}
              </li>
            </Fragment>
          )
        })}
      </ul>
    </div>
  )
}
