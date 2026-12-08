// Preserves a terminal worker's Dispatch binding across an in-place pane restart.
import type { OrchestrationDb } from '../../orchestration/db/orchestration-db'
import { rebindRestartedWorkerTerminal } from '../../orchestration/db/worker-dispatch/worker-restart-resume'

export type ReplacedPtyWorkerHold = {
  dispatchId: string
  handles: ReadonlySet<string>
  paneKey: string
  fail: (() => void) | null
}
export function holdWorkerDispatchForPaneRestart(host: {
  db: OrchestrationDb | null
  handleByPtyId: ReadonlyMap<string, string>
  getLeafHandle: () => string | undefined
  getAuthority: (
    h: string
  ) => { paneKey: string | null; processIncarnation: string | null; hostScope?: unknown } | null
  getPaneKey: (h: string) => string | null
  getInc: (h: string) => string | null
  holds: Map<string, ReplacedPtyWorkerHold>
  ptyId: string
  ownPaneKey: string
}) {
  const { db, holds, ptyId, ownPaneKey } = host
  if (db?.findActiveRemoteAttachmentForPane(ownPaneKey)) {
    return null
  }
  const [leaf, ptyH] = [host.getLeafHandle(), host.handleByPtyId.get(ptyId)]
  const dispatch =
    db && (leaf ?? ptyH) ? db.getActiveDispatchForTerminal((leaf ?? ptyH)!, ownPaneKey) : undefined
  if (!db || !dispatch) {
    return { rebindAndRelease: () => true, releaseFailed: () => {} }
  }
  const hold: ReplacedPtyWorkerHold = {
    dispatchId: dispatch.id,
    handles: new Set([leaf, ptyH].filter((h): h is string => Boolean(h))),
    paneKey: ownPaneKey,
    fail: null
  }
  holds.set(ptyId, hold)
  const release = (ok: boolean): boolean => {
    void (holds.get(ptyId) === hold && (holds.delete(ptyId), !ok && hold.fail?.()))
    return ok
  }
  return {
    rebindAndRelease: (newPtyId: string, createdHandle?: string): boolean => {
      const h = createdHandle || host.handleByPtyId.get(newPtyId) || host.getLeafHandle()
      const a = h ? host.getAuthority(h) : null
      const pk = a?.paneKey ?? (h ? host.getPaneKey(h) : null)
      const inc = a?.processIncarnation ?? (h ? host.getInc(h) : null)
      const hostScope = a?.hostScope ? JSON.stringify(a.hostScope) : undefined
      return release(
        Boolean(
          h &&
          pk &&
          inc &&
          rebindRestartedWorkerTerminal(db, {
            dispatchId: hold.dispatchId,
            handle: h,
            paneKey: pk,
            processIncarnation: inc,
            ...(hostScope ? { hostScope } : {})
          })
        )
      )
    },
    releaseFailed: () => release(false)
  }
}
