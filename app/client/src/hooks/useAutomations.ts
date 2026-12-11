import { useCallback, useEffect, useState } from 'react'
import { api, ApiError } from '../lib/api'
import type { AutomationFolder, AutomationItem, AutomationsResponse, AutomationSourceState } from '../../../shared/automations'

/**
 * Every real automation on the install (GET /api/admin/automations, obj 902559)
 * plus the Workflows page folders. Read-only list; the folder actions write only
 * the folder tables (organization), never an automation's state.
 */
export interface UseAutomationsResult {
  items: AutomationItem[]
  folders: AutomationFolder[]
  sources: AutomationSourceState[]
  routineClockTz: string
  loading: boolean
  error: string | null
  refresh: () => Promise<void>
  createFolder: (name: string, workspace?: string | null) => Promise<{ ok: boolean; error?: string; folder?: AutomationFolder }>
  renameFolder: (id: number, name: string) => Promise<{ ok: boolean; error?: string }>
  deleteFolder: (id: number) => Promise<{ ok: boolean; error?: string }>
  moveToFolder: (automationId: string, folderId: number | null) => Promise<{ ok: boolean; error?: string }>
}

function messageOf(e: unknown, fallback: string): string {
  if (e instanceof ApiError && e.body && typeof e.body === 'object' && typeof (e.body as { error?: unknown }).error === 'string') {
    return (e.body as { error: string }).error
  }
  return e instanceof Error ? e.message : fallback
}

export function useAutomations(): UseAutomationsResult {
  const [data, setData] = useState<AutomationsResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      setData(await api.get<AutomationsResponse>('/admin/automations'))
      setError(null)
    } catch (e) {
      setError(messageOf(e, 'Could not load automations'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
    const t = setInterval(() => { void refresh() }, 60_000)
    return () => clearInterval(t)
  }, [refresh])

  const act = useCallback(async <T,>(fn: () => Promise<T>, fallback: string): Promise<{ ok: boolean; error?: string; value?: T }> => {
    try {
      const value = await fn()
      await refresh()
      return { ok: true, value }
    } catch (e) {
      return { ok: false, error: messageOf(e, fallback) }
    }
  }, [refresh])

  const createFolder = useCallback(async (name: string, workspace?: string | null) => {
    const r = await act(() => api.post<{ folder: AutomationFolder }>('/admin/automation-folders', { name, workspace: workspace ?? null }), 'Could not create the folder')
    return { ok: r.ok, error: r.error, folder: r.value?.folder }
  }, [act])
  const renameFolder = useCallback((id: number, name: string) => act(() => api.patch(`/admin/automation-folders/${id}`, { name }), 'Could not rename the folder'), [act])
  const deleteFolder = useCallback((id: number) => act(() => api.del(`/admin/automation-folders/${id}`), 'Could not delete the folder'), [act])
  const moveToFolder = useCallback(
    (automationId: string, folderId: number | null) => act(() => api.put('/admin/automations/folder', { automation_id: automationId, folder_id: folderId }), 'Could not move it'),
    [act],
  )

  return {
    items: data?.items ?? [],
    folders: data?.folders ?? [],
    sources: data?.sources ?? [],
    routineClockTz: data?.routine_clock_tz ?? 'UTC',
    loading,
    error,
    refresh,
    createFolder,
    renameFolder,
    deleteFolder,
    moveToFolder,
  }
}
