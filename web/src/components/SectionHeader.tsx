import type React from 'react'

interface Props {
  title: string
  subtitle?: string
  children?: React.ReactNode
  /** Stack the action slot below the heading; used on narrow surfaces where a
   * right-aligned action would squeeze the subtitle. */
  stack?: boolean
}

export function SectionHeader({ title, subtitle, children, stack = false }: Props) {
  return (
    <div style={{
      display: 'flex',
      flexDirection: stack ? 'column' : 'row',
      alignItems: stack ? 'flex-start' : 'flex-end',
      justifyContent: 'space-between',
      gap: stack ? 8 : 0,
      marginBottom: 24,
    }}>
      <div>
        <h2 style={{ fontSize: 22, fontWeight: 700, letterSpacing: '-0.3px', color: 'var(--text-primary)', margin: 0 }}>
          {title}
        </h2>
        {subtitle && (
          <p style={{ fontSize: 13, color: 'var(--text-muted)', marginTop: 2, marginBottom: 0 }}>
            {subtitle}
          </p>
        )}
      </div>
      {children && <div>{children}</div>}
    </div>
  )
}
