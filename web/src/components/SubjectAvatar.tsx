import { Mail, Users, UsersRound } from 'lucide-react'

export type SubjectAvatarKind = 'user' | 'group' | 'org_role' | 'pending_user'

function initials(name: string): string {
  return name
    .split(' ')
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('')
}

/** Round badge for a permission or picker subject: initials for people, an
 * icon for groups, roles, and pending invites. */
export function SubjectAvatar({ name, type, size = 30 }: { name: string; type: SubjectAvatarKind; size?: number }) {
  return (
    <span
      aria-hidden="true"
      className={`access-avatar${type === 'user' ? ' is-user' : type === 'pending_user' ? ' is-pending' : ''}`}
      style={{ width: size, height: size, fontSize: size <= 24 ? 10 : 11 }}
    >
      {type === 'user'
        ? initials(name)
        : type === 'pending_user'
          ? <Mail size={13} />
          : type === 'group'
            ? <Users size={13} />
            : <UsersRound size={13} />}
    </span>
  )
}
