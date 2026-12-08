// An automatic Claude switch moves running terminals the way a person's switch does.
import type * as mg from '../../../../shared/agent-accounts/managed-account-types'
import { getSelectedClaudeAccountIdInState } from '../../../claude-accounts/selection/runtime-selection'

export async function selectClaudeAndMoveTerminals(
  host: {
    getClaudeAccountsSnapshot: () => mg.ClaudeRateLimitAccountsState
    onClaudeAccountSelected: (change: mg.ClaudeAccountSelectionChange) => Promise<unknown>
  },
  selection: {
    selectHostAccountIfIdle: (
      id: string,
      beforeCommit: (stillIdle: () => boolean) => void
    ) => Promise<{ activeAccountId: string | null } | undefined>
  },
  id: string,
  beforeCommit: (stillIdle: () => boolean) => void
) {
  const before = host.getClaudeAccountsSnapshot()
  const moved = await selection.selectHostAccountIfIdle(id, beforeCommit)
  if (moved?.activeAccountId === id) {
    const after = host.getClaudeAccountsSnapshot()
    const target = { runtime: 'host' as const }
    void host.onClaudeAccountSelected({
      target,
      before: { state: before, accountId: getSelectedClaudeAccountIdInState(before, target) },
      after: { state: after, accountId: getSelectedClaudeAccountIdInState(after, target) }
    })
  }
  return moved
}
