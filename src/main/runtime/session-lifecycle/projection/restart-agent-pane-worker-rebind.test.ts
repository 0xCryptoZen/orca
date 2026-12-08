import { describe, expect, it } from 'vitest'
import { testOrcaSessionId } from '../../../../shared/agent-session/identity/orca-session-address-test-fixture'
import * as rebindMod from './restart-agent-pane-worker-rebind'
import { OrchestrationDb } from '../../orchestration/db/orchestration-db'
import { rebindRestartedWorkerTerminal } from '../../orchestration/db/worker-dispatch/worker-restart-resume'

describe('restart-agent-pane-worker-rebind', () => {
  it('holds an active worker Dispatch across leaf/pty handles and rebinds retained (--keep-open) resources while keeping them retained', () => {
    const db = new OrchestrationDb(':memory:')
    try {
      const task = db.createTask({ runId: 'run_legacy_local', spec: 'keep-open worker' })
      const dispatchId = db.createStartingWorkerDispatch({
        creator: {
          kind: 'session',
          orcaSessionId: testOrcaSessionId('00000000-0000-0000-0000-000000000001')
        },
        maxDepth: 5,
        taskId: task.id,
        startOptions: { agent: 'claude' }
      }).dispatch.id
      db.db.exec(`
        UPDATE dispatch_contexts SET status='dispatched', assignee_handle='term_leaf', assignee_pane_key='tab-1:leaf-1' WHERE id='${dispatchId}';
        UPDATE worker_dispatches SET state='ready', agent_terminal_handle='term_leaf' WHERE dispatch_id='${dispatchId}';
        INSERT INTO worker_terminal_resources (id,origin_dispatch_id,owner_dispatch_id,terminal_handle,pane_key,process_incarnation,endpoint_incarnation,ownership_state,release_state,retained_reason) VALUES ('res-1','${dispatchId}','${dispatchId}','term_leaf','tab-1:leaf-1','inc-1','inc-1','owned','retained','user_requested');
      `)
      const holds = new Map<string, rebindMod.ReplacedPtyWorkerHold>()
      const hold = rebindMod.holdWorkerDispatchForPaneRestart({
        db,
        handleByPtyId: new Map([['pty-worker', 'term_pty']]),
        getLeafHandle: () => 'term_leaf',
        getAuthority: (h) =>
          h === 'term_new' ? { paneKey: 'tab-1:leaf-1', processIncarnation: 'inc-2' } : null,
        getPaneKey: () => null,
        getInc: () => null,
        holds,
        ptyId: 'pty-worker',
        ownPaneKey: 'tab-1:leaf-1'
      })!
      const held = holds.get('pty-worker')!
      expect([held.dispatchId, held.paneKey, [...held.handles]]).toEqual([
        dispatchId,
        'tab-1:leaf-1',
        ['term_leaf', 'term_pty']
      ])
      expect([hold.rebindAndRelease('pty-new', 'term_new'), holds.has('pty-worker')]).toEqual([
        true,
        false
      ])
      expect(db.getWorkerTerminalResourceByOwner(dispatchId)).toMatchObject({
        terminal_handle: 'term_new',
        process_incarnation: 'inc-2',
        release_state: 'retained'
      })
      db.db.exec(
        "UPDATE worker_terminal_resources SET release_state = 'requested' WHERE id = 'res-1'"
      )
      expect(
        rebindRestartedWorkerTerminal(db, {
          dispatchId,
          handle: 'term_3',
          paneKey: 'tab-1:leaf-1',
          processIncarnation: 'inc-3'
        })
      ).toBe(false)
    } finally {
      db.close()
    }
  })
})
