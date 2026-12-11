/**
 * One Settings app: Models | API & MCP | Integrations | Secrets | Workspaces |
 * Branding | Email | Knowledge search (admin: embedding provider + index status) |
 * Full Auto (admin: per-workspace switch, obj 901865) | Phone app (everyone, obj 902333) |
 * Notifications (admin: Telegram phone alerts + test, obj 902604).
 *
 * Agents & Skills is NOT a Settings tab (obj 900684): it was a second copy of
 * the registry that already lives on the Agents & Skills page (/agents). The old
 * /settings/agents-skills URL redirects there (LEGACY_REDIRECTS in lib/routes.ts).
 *
 * Sprint 4b reorg (obj 900496): renamed from the earlier You / Connectors /
 * Secrets / Seats / Org / Agents / Platform set — see
 * docs/settings/SPRINT-4B-REORG.md for the why. Old bookmarks still work via
 * the redirects below.
 *
 * obj 900686: the Platform tab is gone. '/settings/platform' has redirected to
 * Jobs since obj 900495 (LEGACY_REDIRECTS), so the tab was only a link to Jobs.
 * Its last piece, the queue auto-start switch, now lives on the Jobs page.
 */
import { Suspense, useEffect, useState, type ReactNode } from 'react'
import { Navigate, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { useAuth } from '../../context/AuthContext'
import { Button, PageContainer, PageHeader, Skeleton, SkeletonText, Tabs } from '../ui'
import type { TabItem } from '../ui'
import { canManageSharedSecrets } from '../../lib/secretsAccess'
import { isSettingsTabLoaded, preloadSettingsTab, preloadSettingsTabsWhenIdle } from './settingsTabPreload'

/** Placeholder for a tab whose code is still loading: a section title and a
    couple of rows, in the page's own width, under the tabs that stay put. */
export function SettingsTabSkeleton() {
  return (
    <div data-testid="settings-tab-skeleton" className="flex flex-col gap-4" aria-busy="true" aria-label="Loading">
      <Skeleton className="h-5 w-40" />
      <div className="flex flex-col gap-3 rounded-md border border-line bg-surface-1 p-4">
        <Skeleton className="h-4 w-1/3" />
        <SkeletonText lines={3} />
      </div>
      <div className="flex flex-col gap-3 rounded-md border border-line bg-surface-1 p-4">
        <Skeleton className="h-4 w-1/4" />
        <SkeletonText lines={2} />
      </div>
    </div>
  )
}

const MODELS = 'models'
const API_MCP = 'api-mcp'
const INTEGRATIONS = 'integrations'
const SECRETS = 'secrets'
const WORKSPACES = 'workspaces'
const BRANDING = 'branding'
const EMAIL = 'email'
const KNOWLEDGE_SEARCH = 'knowledge-search'
const FULL_AUTO = 'full-auto'
const PHONE_APP = 'phone-app'
const NOTIFICATIONS = 'notifications'
const BROWSER = 'browser'

const TAB_COPY: Record<string, string> = {
  [MODELS]: 'Subscription seats, API-key providers, and which model runs by default.',
  [API_MCP]: 'Connect a coding agent, your API key, MCP agent keys, and webhooks.',
  [INTEGRATIONS]: 'Accounts agents can work in for you, like GitHub and Google Workspace.',
  [SECRETS]: 'Your own secrets, shared workspace secrets, and reviewer test credentials.',
  [WORKSPACES]: 'Workspaces and users.',
  [BRANDING]: 'Logo, colors, and name shown across the app.',
  [EMAIL]: 'Outbound mail and onboarding notifications.',
  [KNOWLEDGE_SEARCH]: 'How knowledge search matches pages by meaning, and the state of its index.',
  [FULL_AUTO]: 'Stop everyday asks in a workspace. Off by default; hard stops always still ask.',
  [NOTIFICATIONS]: 'Phone alerts when a card needs a person: Telegram, or a webhook to any other app.',
  [BROWSER]: 'The sandboxed browser that AI reviews and chat bots use: is it running, and did its last check pass.',
  [PHONE_APP]: 'Put the app on your phone Home Screen so it opens as an app, not a browser tab.',
}

export function SettingsPage() {
  const { user } = useAuth()
  const location = useLocation()
  const navigate = useNavigate()
  const isGlobalAdmin = user?.role === 'admin'
  const canSharedSecrets = canManageSharedSecrets(user)

  const tabs: TabItem[] = [
    ...(isGlobalAdmin ? [{ key: MODELS, label: 'Models' }] : []),
    { key: API_MCP, label: 'API & MCP' },
    { key: INTEGRATIONS, label: 'Integrations' },
    // Everyone gets Secrets since obj 900681: "Mine" (personal secrets, folded in
    // from API & MCP) is for every user; the Shared / Test credentials sub-tabs
    // stay admin-only inside SettingsSecrets.
    { key: SECRETS, label: 'Secrets' },
    // obj 902333: everyone, since every person can put the app on their phone.
    { key: PHONE_APP, label: 'Phone app' },
    ...(isGlobalAdmin
      ? [
          { key: WORKSPACES, label: 'Workspaces' },
          { key: BRANDING, label: 'Branding' },
          { key: EMAIL, label: 'Email' },
          { key: NOTIFICATIONS, label: 'Notifications' },
          { key: BROWSER, label: 'Browser' },
          { key: KNOWLEDGE_SEARCH, label: 'Knowledge search' },
          { key: FULL_AUTO, label: 'Full Auto' },
        ]
      : []),
  ]

  const segment = location.pathname.split('/')[2] || API_MCP
  const allowed = new Set(tabs.map(t => t.key))
  const tabKeys = tabs.map(t => t.key).join(',')

  // obj 902550: fetch every tab's code once the page is idle, so the first
  // switch finds it loaded instead of waiting on the network.
  useEffect(() => preloadSettingsTabsWhenIdle(tabKeys.split(',')), [tabKeys])

  // The router navigates in a transition, which keeps the OLD tab selected
  // until the new one can render. A tab whose code is already here renders in
  // the same frame, so it just navigates. One whose code is still on the way
  // is selected at once with a skeleton under it (`pending`), cleared as soon
  // as the URL moves (to that tab, or anywhere else, e.g. Back).
  const [pending, setPending] = useState<string | null>(null)
  useEffect(() => setPending(null), [segment])
  // Old bookmarks from before the sprint 4b reorg (obj 900496), plus the
  // older Account/Test-credentials ones from before that.
  if (segment === 'account' || segment === 'you') {
    return <Navigate to={{ pathname: `/settings/${API_MCP}`, search: location.search }} replace />
  }
  if (segment === 'connectors') {
    return <Navigate to={{ pathname: `/settings/${INTEGRATIONS}`, search: location.search }} replace />
  }
  if (segment === 'seats') {
    return <Navigate to={{ pathname: `/settings/${MODELS}`, search: location.search }} replace />
  }
  // Settings → Org became Settings → Workspaces (obj 900758).
  if (segment === 'org') {
    return <Navigate to={{ pathname: `/settings/${WORKSPACES}`, search: location.search }} replace />
  }
  if (segment === 'test-credentials') {
    return <Navigate to={`/settings/${SECRETS}`} replace />
  }
  if (!allowed.has(segment)) {
    return <Navigate to={`/settings/${tabs[0]?.key ?? API_MCP}`} replace />
  }

  // The tab the page shows: the clicked one while its code loads.
  const shown = pending ?? segment
  const tabRow = (content: ReactNode) => (
    <Tabs
      items={tabs}
      value={shown}
      onChange={key => {
        void preloadSettingsTab(key)?.catch(() => {})
        setPending(key === segment || isSettingsTabLoaded(key) ? null : key)
        navigate(`/settings/${key}`)
      }}
      onTabIntent={key => void preloadSettingsTab(key)?.catch(() => {})}
      label="Settings sections"
      activation="manual"
      panelClassName="mt-5"
    >
      <div data-testid="settings-content" className="w-full min-w-0">
        {content}
      </div>
    </Tabs>
  )

  return (
    // One content width for every tab (polish F5, obj 900806): the 1200px reading
    // width, and no tab sets its own cap. Before, Models / API & MCP /
    // Integrations stopped at ~790–920px while Secrets / Workspaces / Branding
    // ran to 1600px, so the page jumped as you switched tabs.
    <PageContainer width="default" scroll="page">
      <PageHeader
        title="Settings"
        description={
          shown === SECRETS && !canSharedSecrets
            ? 'Your own secrets. Stored encrypted; never shown again after you save them.'
            : TAB_COPY[shown] || 'Your settings.'
        }
        actions={
          isGlobalAdmin ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              data-testid="settings-setup-link"
              onClick={() => navigate('/setup')}
            >
              Setup checklist
            </Button>
          ) : undefined
        }
      />
      {/* The Suspense boundary sits OUTSIDE the tabs on purpose. Tabs renders
          the content inside the selected tab's panel, so anything inside it is
          remounted on every switch, and a freshly mounted boundary always shows
          its fallback (for at least React's 300ms reveal throttle), even when
          the tab's code is already here. Out here it stays mounted, so a switch
          keeps the current content until the next tab can render, and a deep
          link or reload still gets the tabs with a skeleton under them. */}
      <Suspense fallback={tabRow(<SettingsTabSkeleton />)}>
        {tabRow(pending !== null ? <SettingsTabSkeleton /> : <Outlet />)}
      </Suspense>
    </PageContainer>
  )
}
