import { describe, expect, it } from 'vitest'
import { render } from '@testing-library/react'
import { LoadingSpinner } from './LoadingSpinner'

describe('LoadingSpinner', () => {
  it('is an animated, labeled status indicator rather than a static dot', () => {
    const { getByRole } = render(<LoadingSpinner />)
    const status = getByRole('status')
    expect(status).toHaveAttribute('aria-label', 'Loading')
    // A static dot was issue #281: the fallback must actually animate.
    expect(status.style.animation).toContain('spin')
    expect(status.style.animation).toContain('infinite')
  })

  it('honors the requested size', () => {
    const { getByRole } = render(<LoadingSpinner size={24} />)
    expect(getByRole('status').style.width).toBe('24px')
    expect(getByRole('status').style.height).toBe('24px')
  })
})
