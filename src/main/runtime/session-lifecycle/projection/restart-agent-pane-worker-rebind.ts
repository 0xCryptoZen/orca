// Preserves a terminal worker's Dispatch binding across an in-place pane restart.

import type { OrchestrationDb } from '../../orchestration/db/orchestration-db'
import { rebindRestartedWorkerTerminal } from '../../orchestration/db/worker-dispatch/worker-restart-resume'

type WorkerHold = { dispatchId: string; handle: string; fail: (() => void) | null }

export function holdWorkerDispatchForPaneRestart(
  host: {
    db: OrchestrationDb | null
    handleByPtyId: ReadonlyMap<string, string>
    getAuthority: (
      h: string
    ) => { paneKey: string | null; processIncarnation: string | null; hostScope?: unknown } | null
    getPaneKey: (h: string) => string | null
    getInc: (h: string) => string | null
    holds: Map<string, WorkerHold>
  },
  ptyId: string,
  ownPaneKey: string
) {
  const { db, holds } = host
  const oldHandle = host.handleByPtyId.get(ptyId)
  const dispatch =
    db && oldHandle ? db.getActiveDispatchForTerminal(oldHandle, ownPaneKey) : undefined
  if (!db || !oldHandle || !dispatch) {
    return { rebindAndRelease: () => true, releaseFailed: () => {} }
  }
  const hold: WorkerHold = { dispatchId: dispatch.id, handle: oldHandle, fail: null }
  holds.set(ptyId, hold)
  const release = (rebound: boolean): boolean => {
    if (holds.get(ptyId) === hold) {
      holds.delete(ptyId)
      if (!rebound) {
        hold.fail?.()
      }
    }
    return rebound
  }
  return {
    rebindAndRelease: (newPtyId: string, createdHandle?: string): boolean => {
      const handle = createdHandle || host.handleByPtyId.get(newPtyId)
      const auth = handle ? host.getAuthority(handle) : null
      const paneKey = auth?.paneKey ?? (handle ? host.getPaneKey(handle) : null)
      const inc = auth?.processIncarnation ?? (handle ? host.getInc(handle) : null)
      return release(
        Boolean(
          handle &&
          paneKey &&
          inc &&
          rebindRestartedWorkerTerminal(db, {
            dispatchId: hold.dispatchId,
            handle,
            paneKey,
            processIncarnation: inc,
            ...(auth?.hostScope ? { hostScope: JSON.stringify(auth.hostScope) } : {})
          })
        )
      )
    },
    releaseFailed: () => release(false)
  }
}
