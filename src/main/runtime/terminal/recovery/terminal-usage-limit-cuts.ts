// Derives automatic-account-switch cuts from live terminal hook rows; stores no state.

import type { ClaudeManagedAccount } from '../../../../shared/agent-accounts/managed-account-types'
import type { ClaudeHostFolders } from '../../../../shared/agent-accounts/claude/claude-pane-account-folder'
import type { AgentSessionAccountHome } from '../../../../shared/agent-session/lifecycle/accounts/agent-session-account-home'
import type { AgentProviderSessionMetadata } from '../../../../shared/agent-session/lifecycle/agent-session-resume'
import type { AgentStatusIpcPayload } from '../../../../shared/agent-status/contracts/agent-status-ipc-payload'
import { isRemoteRuntimePtyId } from '../../../../shared/remote-runtime/remote-runtime-pty-id'
import {
  claudePooledUsageLimit,
  claudeStopFailureFact
} from '../../../claude/structured/journal/claude-usage-limits'
import type { AutomaticAccountSwitchCut } from '../../../providers/accounts/automatic-switch-adapter'
import {
  countClaudeSessionHolders,
  resolveHostClaudePaneFolder
} from '../../session-lifecycle/projection/claude-host-account-switch'
import type { RuntimePtyWorktreeRecord } from '../records/runtime-terminal-state-records'

export type ClaudeTerminalCutCandidate = {
  pty: RuntimePtyWorktreeRecord
  paneKey: string
  row: AgentStatusIpcPayload | undefined
  session: AgentProviderSessionMetadata | null
  restarted?: { accountId: string | null | undefined }
  heldByAgentTeams: boolean
}

const isEligibleLocalClaudePane = (
  { pty, heldByAgentTeams, session }: ClaudeTerminalCutCandidate,
  isWorkspaceAsleep: (worktreeId: string) => boolean
) =>
  Boolean(
    pty.connected &&
    pty.connectionId === null &&
    !isRemoteRuntimePtyId(pty.ptyId) &&
    !pty.isWsl &&
    !heldByAgentTeams &&
    session?.id &&
    !isWorkspaceAsleep(pty.worktreeId)
  )

/** Reads a live Claude StopFailure usage-limit stop; pooled load-balancer replies never qualify. */
export function claudePaneLimitFact(
  row: AgentStatusIpcPayload | undefined
): { stateStartedAt: number; resetsAt?: number } | null {
  const failure =
    row?.agentType === 'claude' && !row.structuredHost ? row.mainAgent?.failure : undefined
  const stateStartedAt = row?.mainAgent?.stateStartedAt
  if (
    !failure ||
    typeof stateStartedAt !== 'number' ||
    !Number.isFinite(stateStartedAt) ||
    claudePooledUsageLimit(failure.message ?? '', stateStartedAt)
  ) {
    return null
  }
  const fact = claudeStopFailureFact(failure, stateStartedAt)
  return fact?.kind === 'usageLimitReached'
    ? {
        stateStartedAt,
        ...(fact.usageLimit?.resetsAt !== undefined ? { resetsAt: fact.usageLimit.resetsAt } : {})
      }
    : null
}

/** Derives Claude terminal usage-limit cuts from live hook rows for the automatic-switch sweep. */
export function collectClaudeTerminalUsageLimitCuts(input: {
  panes: readonly ClaudeTerminalCutCandidate[]
  saved: readonly ClaudeManagedAccount[]
  host: ClaudeHostFolders
  isWorkspaceAsleep: (worktreeId: string) => boolean
  platform?: NodeJS.Platform
}): AutomaticAccountSwitchCut[] {
  const platform = input.platform ?? process.platform
  const holders = countClaudeSessionHolders(input.panes)
  const cuts: AutomaticAccountSwitchCut[] = []
  for (const pane of input.panes) {
    const { pty, paneKey, row, session, restarted } = pane
    if (
      !isEligibleLocalClaudePane(pane, input.isWorkspaceAsleep) ||
      !session?.transcriptPath ||
      (holders.get(session.id) ?? 0) > 1
    ) {
      continue
    }
    const limit = claudePaneLimitFact(row)
    const folder = limit
      ? resolveHostClaudePaneFolder(
          restarted,
          session.transcriptPath,
          input.saved,
          input.host,
          platform
        )
      : undefined
    const path =
      !folder || folder.kind === 'own-folder'
        ? undefined
        : folder.kind === 'account'
          ? (input.saved.find((c) => c.id === folder.accountId)?.managedAuthPath ??
            input.host.accounts.find((c) => c.id === folder.accountId)?.home)
          : input.host.systemDefaultHome
    if (!limit || !folder || !path) {
      continue
    }
    const home: AgentSessionAccountHome = { variable: 'CLAUDE_CONFIG_DIR', path }
    cuts.push({
      id: `terminal:${pty.worktreeId}:${paneKey}`,
      subject: {
        provider: 'claude',
        wslDistro: null,
        accountHome: home,
        transcriptPath: session.transcriptPath
      },
      cut: {
        turnItemId: `${session.id}:${limit.stateStartedAt}`,
        turnEndedAt: limit.stateStartedAt,
        ...(limit.resetsAt !== undefined ? { resetsAt: limit.resetsAt } : {}),
        chain: 0
      },
      home,
      ...(folder.kind === 'account' ? { launchedAccountId: folder.accountId } : {}),
      pane: {
        ptyId: pty.ptyId,
        worktreeId: pty.worktreeId,
        paneKey,
        incarnationId: pty.incarnationId ?? null,
        stateStartedAt: limit.stateStartedAt,
        sessionId: session.id,
        transcriptPath: session.transcriptPath
      }
    })
  }
  return cuts
}

export function isClaudeTerminalUsageLimitCutCurrent(
  cut: AutomaticAccountSwitchCut,
  livePane: ClaudeTerminalCutCandidate | null,
  isWorkspaceAsleep: (worktreeId: string) => boolean
): boolean {
  const pane = cut.pane
  return Boolean(
    pane &&
    livePane &&
    isEligibleLocalClaudePane(livePane, isWorkspaceAsleep) &&
    livePane.pty.ptyId === pane.ptyId &&
    (livePane.pty.incarnationId ?? null) === pane.incarnationId &&
    livePane.session?.id === pane.sessionId &&
    claudePaneLimitFact(livePane.row)?.stateStartedAt === pane.stateStartedAt
  )
}
