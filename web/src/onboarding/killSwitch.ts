/** Local escape hatch: setting this key to "1" disables every auto-start. */
export const ONBOARDING_KILL_SWITCH = 'aether:onboarding:disabled'

/**
 * Guarded read: storage can throw when blocked (private mode), which must mean
 * "not set" so onboarding still works for those users.
 */
export function onboardingDisabled(): boolean {
  if (typeof localStorage === 'undefined') return false
  try {
    return localStorage.getItem(ONBOARDING_KILL_SWITCH) === '1'
  } catch {
    return false
  }
}
