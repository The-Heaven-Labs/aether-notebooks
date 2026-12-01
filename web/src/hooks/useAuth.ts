import { useState, useCallback, useContext, createContext, useLayoutEffect } from 'react'
import { login as apiLogin, logout as apiLogout, register as apiRegister } from '../api/auth'
import { UNAUTHORIZED_EVENT } from '../api/client'

function parseJwt(token: string): Record<string, unknown> | null {
  try {
    const payload = token.split('.')[1]
    return JSON.parse(atob(payload))
  } catch {
    return null
  }
}

function getStoredUser() {
  const token = localStorage.getItem('aether_token')
  if (!token) return null
  const claims = parseJwt(token)
  if (!claims) return null
  // Check expiry
  if (claims.exp && (claims.exp as number) * 1000 < Date.now()) {
    localStorage.removeItem('aether_token')
    return null
  }
  return {
    user_id: claims.uid as string,
    org_id: claims.oid as string,
    role: claims.role as string,
  }
}

type User = { user_id: string; org_id: string; role: string } | null

interface AuthContextValue {
  user: User
  login: (email: string, password: string) => Promise<void>
  /** Returns onboarding_token if account was created without an org, null otherwise */
  register: (email: string, password: string, name: string) => Promise<string | null>
  loginWithToken: (token: string) => void
  logout: () => void
  isAuthenticated: boolean
}

export const AuthContext = createContext<AuthContextValue | null>(null)

export function useAuthProvider(): AuthContextValue {
  const [user, setUser] = useState<User>(getStoredUser)

  const login = useCallback(async (email: string, password: string) => {
    const resp = await apiLogin(email, password)
    localStorage.setItem('aether_user_name', resp.user.name)
    localStorage.setItem('aether_user_email', resp.user.email)
    localStorage.setItem('aether_org_name', resp.org.name)
    if (resp.user.is_platform_admin) {
      localStorage.setItem('aether_is_platform_admin', 'true')
    } else {
      localStorage.removeItem('aether_is_platform_admin')
    }
    const claims = parseJwt(resp.token)
    if (claims) {
      setUser({ user_id: claims.uid as string, org_id: claims.oid as string, role: claims.role as string })
    }
  }, [])

  const register = useCallback(async (email: string, password: string, name: string): Promise<string | null> => {
    const resp = await apiRegister(email, password, name)
    if (resp.onboarding_token) {
      localStorage.setItem('aether_onboarding_token', resp.onboarding_token)
      return resp.onboarding_token
    }
    if (resp.token && resp.user && resp.org) {
      const { token, user, org } = resp as Required<typeof resp>
      localStorage.setItem('aether_user_name', user.name)
      localStorage.setItem('aether_user_email', user.email)
      localStorage.setItem('aether_org_name', org.name)
      if ((user as { is_platform_admin?: boolean }).is_platform_admin) {
        localStorage.setItem('aether_is_platform_admin', 'true')
      } else {
        localStorage.removeItem('aether_is_platform_admin')
      }
      const claims = parseJwt(token)
      if (claims) {
        setUser({ user_id: claims.uid as string, org_id: claims.oid as string, role: claims.role as string })
      }
    }
    return null
  }, [])

  const loginWithToken = useCallback((token: string) => {
    localStorage.setItem('aether_token', token)
    const claims = parseJwt(token)
    if (claims) {
      setUser({ user_id: claims.uid as string, org_id: claims.oid as string, role: claims.role as string })
    }
  }, [])

  const logout = useCallback(() => {
    apiLogout()
    localStorage.removeItem('aether_user_name')
    localStorage.removeItem('aether_user_email')
    localStorage.removeItem('aether_org_name')
    localStorage.removeItem('aether_is_platform_admin')
    setUser(null)
  }, [])

  // A rejected request means the session is gone even though this provider was
  // mounted with a valid-looking token (#284): drop the user so ProtectedRoute
  // sends the browser to /login with the current location saved.
  useLayoutEffect(() => {
    const onUnauthorized = () => setUser(null)
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized)
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized)
  }, [])

  // Check token expiry on every render (before paint) so ProtectedRoute catches expired tokens immediately
  useLayoutEffect(() => {
    if (!user) return
    const token = localStorage.getItem('aether_token')
    if (!token) { setUser(null); return }
    const claims = parseJwt(token)
    if (!claims || (claims.exp && (claims.exp as number) * 1000 < Date.now())) {
      localStorage.removeItem('aether_token')
      setUser(null)
    }
  })

  return { user, login, register, loginWithToken, logout, isAuthenticated: !!user }
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}
