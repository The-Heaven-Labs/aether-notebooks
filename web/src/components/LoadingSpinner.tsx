interface Props {
  size?: number
  style?: React.CSSProperties
  /**
   * Accessible label for the status region. Pass `null` when the spinner sits
   * next to text that already announces the loading state.
   */
  label?: string | null
}

/**
 * Indeterminate activity indicator. Used as the route-level Suspense fallback
 * and anywhere a short wait needs visible feedback (#281: it used to be a
 * static dot, which read as a frozen page).
 */
export function LoadingSpinner({ size = 20, style, label = 'Loading' }: Props) {
  const thickness = Math.max(2, Math.round(size / 8))
  return (
    <div
      role={label ? 'status' : undefined}
      aria-label={label ?? undefined}
      style={{
        width: size,
        height: size,
        boxSizing: 'border-box',
        borderRadius: '50%',
        border: `${thickness}px solid var(--border)`,
        borderTopColor: 'var(--accent)',
        animation: 'spin 0.8s linear infinite',
        flexShrink: 0,
        ...style,
      }}
    />
  )
}
