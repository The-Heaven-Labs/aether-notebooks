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
      flexWrap: 'wrap',
      rowGap: 12,
      gap: stack ? 8 : 0,
      marginBottom: 24,
    }}>
      <div style={{ minWidth: 0 }}>
        <h2 style={{ fontSize: 22, fontWeight: 700, letterSpacing: '-0.3px', color: 'var(--text-primary)', margin: 0 }}>
          {title}
        </h2>
        {subtitle && (
          <p style={{ fontSize: 13, color: 'var(--text-muted)', marginTop: 2, marginBottom: 0 }}>
            {subtitle}
          </p>
        )}
      </div>
      {children && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: stack ? 'flex-start' : 'flex-end' }}>
          {children}
        </div>
      )}
    </div>
  )
}
