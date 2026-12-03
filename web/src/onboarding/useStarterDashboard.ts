import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { createStarterDashboard } from './progressApi'

/**
 * Opens the org's sample dashboard, creating it on first use. Kept in lockstep
 * with useStarterNotebook so the pending and failure behavior is identical.
 */
export function useStarterDashboard() {
  const navigate = useNavigate()
  const pendingRef = useRef(false)
  const mounted = useRef(true)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const open = useCallback(async () => {
    if (pendingRef.current) return false
    pendingRef.current = true
    setPending(true)
    setError(null)
    try {
      const { dashboard_id } = await createStarterDashboard()
      if (mounted.current) navigate(`/dashboards/${dashboard_id}`)
      return true
    } catch {
      if (mounted.current) setError('Could not open the sample dashboard. Try again.')
      return false
    } finally {
      pendingRef.current = false
      if (mounted.current) setPending(false)
    }
  }, [navigate])

  return { open, pending, error }
}
