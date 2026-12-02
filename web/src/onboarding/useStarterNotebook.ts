import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { createStarterNotebook } from './progressApi'

/**
 * Opens the org's sample notebook, creating it on first use. Shared by the
 * Guides menu, the Files start-here card and the Connectors footer card so the
 * pending state and failure behavior stay identical.
 */
export function useStarterNotebook() {
  const navigate = useNavigate()
  const pendingRef = useRef(false)
  const mounted = useRef(true)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => () => { mounted.current = false }, [])

  const open = useCallback(async () => {
    // The ref, not the state, is the in-flight gate: two clicks in the same
    // tick would both read the pre-render `pending === false`.
    if (pendingRef.current) return false
    pendingRef.current = true
    setPending(true)
    setError(null)
    try {
      const { notebook_id } = await createStarterNotebook()
      if (mounted.current) navigate(`/notebooks/${notebook_id}`)
      return true
    } catch {
      if (mounted.current) setError('Could not open the sample notebook. Try again.')
      return false
    } finally {
      pendingRef.current = false
      if (mounted.current) setPending(false)
    }
  }, [navigate])

  return { open, pending, error }
}
