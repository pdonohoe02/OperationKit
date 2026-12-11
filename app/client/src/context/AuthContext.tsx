import { createContext, useContext, useState, useEffect, useCallback, type ReactNode } from 'react'
import type { User } from '@operationkit/shared'
import { api, ApiError } from '../lib/api'
import { clearKbCache, setKbCacheScope } from '../lib/kbCache'
import { isStandaloneApp, refreshHomeScreenSession, signOutHomeScreenApp, startHomeScreenSessionKeeper } from '../lib/homeScreenApp'

/**
 * Cloudflare Access let this person in, but no Operation Kit user has their
 * email (obj 720332). Shown instead of the password form; never auto-creates.
 */
export interface AccessDenied {
  email: string
  code: 'no_account' | 'ambiguous_account'
  logoutUrl: string
}

interface AuthContextType {
  user: User | null
  loading: boolean
  /** Set when a verified Cloudflare Access email matched no single user. */
  accessDenied: AccessDenied | null
  /** Drop the access-denied page and show the password form (break-glass). */
  showPasswordLogin: () => void
  login: (username: string, password: string) => Promise<void>
  logout: () => Promise<void>
  /** Replace the password; clears a forced one-time-password state (obj 719935). */
  changePassword: (currentPassword: string, newPassword: string) => Promise<void>
}

const AuthContext = createContext<AuthContextType | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [loading, setLoading] = useState(true)
  const [accessDenied, setAccessDenied] = useState<AccessDenied | null>(null)
  // Context's cache (obj 900867) is per person: point it at whoever is signed in
  // now, during render, so no page ever reads it under the previous user.
  setKbCacheScope(user?.id ?? null)

  useEffect(() => {
    // No app session yet: behind Cloudflare Access the server can sign us in
    // from Cloudflare's verified identity (one login). Anything else — feature
    // off, no header, token rejected — falls through to the password page.
    async function signInViaCloudflare(): Promise<User | null> {
      try {
        const { user } = await api.post<{ user: User }>('/auth/cloudflare-access')
        return user
      } catch (err) {
        const body = err instanceof ApiError ? (err.body as { code?: string; email?: string; logout_url?: string } | null) : null
        if (body && (body.code === 'no_account' || body.code === 'ambiguous_account') && body.email) {
          setAccessDenied({ email: body.email, code: body.code, logoutUrl: body.logout_url || '/cdn-cgi/access/logout' })
        }
        return null
      }
    }
    /**
     * We have a session, but it says "choose a new password" (obj 900108).
     * Behind Cloudflare Access that is a leftover: the cookie was minted from
     * the one-time setup password, and the person signs in at the Access door
     * now. Trade it for an Access-backed session so the prompt is gone for
     * good. Anything else — Access off, no header, email not linked — keeps the
     * session it has and the change-password page shows, exactly as before. No
     * accessDenied page from here: they are already signed in.
     */
    async function upgradeForcedChangeSession(me: User): Promise<User> {
      try {
        const { user } = await api.post<{ user: User }>('/auth/cloudflare-access')
        return user
      } catch {
        return me
      }
    }
    /**
     * A Home Screen app (obj 902333) whose app session ran out reopens it from
     * its device pass on this origin before anything else: the Cloudflare and
     * password routes would work, but a Cloudflare trip leaves the app on iPhone.
     */
    async function reopenHomeScreenSession(): Promise<User> {
      if (!isStandaloneApp() || (await refreshHomeScreenSession()).result !== 'ok') throw new Error('no pass')
      return api.get<User>('/auth/me')
    }
    api.get<User>('/auth/me')
      .catch(() => reopenHomeScreenSession())
      .then(me => (me?.must_change_password ? upgradeForcedChangeSession(me) : me))
      .catch(() => signInViaCloudflare())
      .then(data => setUser(data))
      .catch(() => setUser(null))
      .finally(() => setLoading(false))
  }, [])

  const login = useCallback(async (username: string, password: string) => {
    const { user } = await api.post<{ user: User }>('/auth/login', { username, password })
    setAccessDenied(null)
    setUser(user)
  }, [])

  // obj 902333: a signed-in Home Screen app keeps its Access session fresh on this origin.
  useEffect(() => (user ? startHomeScreenSessionKeeper() : undefined), [user?.id])

  const logout = useCallback(async () => {
    // Signing out forgets every cached Context page on this browser.
    clearKbCache()
    if (isStandaloneApp()) {
      // A Home Screen app never goes to the Cloudflare logout page (another
      // origin, so iPhone would leave the app): it drops its pass and sessions
      // here and reloads at the same-origin start page.
      try { await api.post('/auth/logout') } catch { /* signout below clears it too */ }
      await signOutHomeScreenApp()
      return
    }
    const res = await api.post<{ ok: boolean; access_logout_url?: string }>('/auth/logout')
    // Behind Cloudflare Access, also end the Access session — otherwise the next
    // page load would sign straight back in.
    if (res?.access_logout_url) {
      window.location.assign(res.access_logout_url)
      return
    }
    setUser(null)
  }, [])

  const showPasswordLogin = useCallback(() => setAccessDenied(null), [])

  const changePassword = useCallback(async (currentPassword: string, newPassword: string) => {
    const { user } = await api.post<{ user: User }>('/auth/change-password', {
      current_password: currentPassword,
      new_password: newPassword,
    })
    setUser(user)
  }, [])

  return (
    <AuthContext.Provider value={{ user, loading, accessDenied, showPasswordLogin, login, logout, changePassword }}>
      {children}
    </AuthContext.Provider>
  )
}

/** The signed-in user, or null outside an AuthProvider (shared lists rendered in tests). */
export function useOptionalAuthUser(): AuthContextType['user'] | null {
  return useContext(AuthContext)?.user ?? null
}

export function useAuth(): AuthContextType {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}
