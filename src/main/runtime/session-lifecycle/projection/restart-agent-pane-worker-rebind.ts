// Preserves a terminal worker's Dispatch binding across an in-place pane restart.

import type { OrchestrationDb } from '../../orchestration/db/orchestration-db'
import { rebindRestartedWorkerTerminal } from '../../orchestration/db/worker-dispatch/worker-restart-resume'

export type ReplacedPtyWorkerHold = {
  dispatchId: string
  handle: string
  fail: (() => void) | null
}

export function holdWorkerDispatchForPaneRestart(
  host: {
    getExistingOrchestrationDb: () => OrchestrationDb | null
    handleByPtyId: ReadonlyMap<string, string>
    getOrchestrationDispatchAuthority: (h: string) => {
      paneKey: string | null
      processIncarnation: string | null
      hostScope?: unknown
    } | null
    getTerminalPaneKey: (h: string) => string | null
    getTerminalProcessIncarnation: (h: string) => string | null
    replacedPtyWorkerHolds: Map<string, ReplacedPtyWorkerHold>
  },
  ptyId: string,
  ownPaneKey: string
) {
  const db = host.getExistingOrchestrationDb()
  const oldHandle = host.handleByPtyId.get(ptyId)
  const dispatch =
    db && oldHandle ? db.getActiveDispatchForTerminal(oldHandle, ownPaneKey) : undefined
  if (!db || !oldHandle || !dispatch) {
    return {
      rebindAndRelease: (_newPtyId: string, _handle?: string) => true,
      releaseFailed: () => {}
    }
  }
  const hold: ReplacedPtyWorkerHold = { dispatchId: dispatch.id, handle: oldHandle, fail: null }
  host.replacedPtyWorkerHolds.set(ptyId, hold)
  const release = (rebound: boolean): void => {
    if (host.replacedPtyWorkerHolds.get(ptyId) !== hold) {
      return
    }
    host.replacedPtyWorkerHolds.delete(ptyId)
    if (!rebound) {
      hold.fail?.()
    }
  }
  return {
    rebindAndRelease: (newPtyId: string, createdHandle?: string): boolean => {
      const handle = createdHandle || host.handleByPtyId.get(newPtyId)
      const auth = handle ? host.getOrchestrationDispatchAuthority(handle) : null
      const paneKey = auth?.paneKey ?? (handle ? host.getTerminalPaneKey(handle) : null)
      const processIncarnation =
        auth?.processIncarnation ?? (handle ? host.getTerminalProcessIncarnation(handle) : null)
      const rebound = Boolean(
        handle &&
        paneKey &&
        processIncarnation &&
        rebindRestartedWorkerTerminal(db, {
          dispatchId: hold.dispatchId,
          handle,
          paneKey,
          processIncarnation,
          ...(auth?.hostScope ? { hostScope: JSON.stringify(auth.hostScope) } : {})
        })
      )
      release(rebound)
      return rebound
    },
    releaseFailed: () => release(false)
  }
}
