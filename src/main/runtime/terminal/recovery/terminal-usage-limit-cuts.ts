// Derives automatic-account-switch cuts from live terminal hook rows; stores no state.

import type { ClaudeManagedAccount } from '../../../../shared/agent-accounts/managed-account-types'
import type {
  ClaudeHostFolders,
  ClaudePaneFolder
} from '../../../../shared/agent-accounts/claude/claude-pane-account-folder'
import type { AgentSessionAccountHome } from '../../../../shared/agent-session/lifecycle/accounts/agent-session-account-home'
import {
  normalizeAgentProviderSession,
  type AgentProviderSessionMetadata
} from '../../../../shared/agent-session/lifecycle/agent-session-resume'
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

function resolveClaudePaneAccountHome(
  folder: ClaudePaneFolder | undefined,
  saved: readonly ClaudeManagedAccount[],
  host: ClaudeHostFolders
): { home: AgentSessionAccountHome; launchedAccountId?: string } | null {
  if (!folder || folder.kind === 'own-folder') {
    return null
  }
  if (folder.kind === 'account') {
    const configDir =
      saved.find((c) => c.id === folder.accountId)?.managedAuthPath ??
      host.accounts.find((c) => c.id === folder.accountId)?.home
    return configDir
      ? {
          home: { variable: 'CLAUDE_CONFIG_DIR', path: configDir },
          launchedAccountId: folder.accountId
        }
      : null
  }
  return host.systemDefaultHome
    ? { home: { variable: 'CLAUDE_CONFIG_DIR', path: host.systemDefaultHome } }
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
  for (const { pty, paneKey, row, session, restarted, heldByAgentTeams } of input.panes) {
    if (
      !pty.connected ||
      pty.connectionId !== null ||
      isRemoteRuntimePtyId(pty.ptyId) ||
      pty.isWsl ||
      heldByAgentTeams ||
      !session?.id ||
      !session.transcriptPath ||
      (holders.get(session.id) ?? 0) > 1 ||
      input.isWorkspaceAsleep(pty.worktreeId)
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
    const account = resolveClaudePaneAccountHome(folder, input.saved, input.host)
    if (!limit || !account) {
      continue
    }
    cuts.push({
      id: `terminal:${pty.worktreeId}:${paneKey}`,
      subject: {
        provider: 'claude',
        wslDistro: null,
        accountHome: account.home,
        transcriptPath: session.transcriptPath
      },
      cut: {
        turnItemId: `${session.id}:${limit.stateStartedAt}`,
        turnEndedAt: limit.stateStartedAt,
        ...(limit.resetsAt !== undefined ? { resetsAt: limit.resetsAt } : {}),
        chain: 0
      },
      home: account.home,
      ...(account.launchedAccountId !== undefined
        ? { launchedAccountId: account.launchedAccountId }
        : {}),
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
  const pty = livePane?.pty
  return Boolean(
    pane &&
    livePane &&
    pty?.connected &&
    pty.ptyId === pane.ptyId &&
    pty.connectionId === null &&
    !isRemoteRuntimePtyId(pty.ptyId) &&
    !pty.isWsl &&
    (pty.incarnationId ?? null) === pane.incarnationId &&
    !livePane.heldByAgentTeams &&
    livePane.session?.id === pane.sessionId &&
    !isWorkspaceAsleep(pty.worktreeId) &&
    claudePaneLimitFact(livePane.row)?.stateStartedAt === pane.stateStartedAt
  )
}

export function candidateOfClaudePty(
  pty: RuntimePtyWorktreeRecord,
  deps: {
    paneKeyOfPty: (pty: RuntimePtyWorktreeRecord) => string | null
    getAgentStatusRowsForPane: (paneKey: string) => readonly AgentStatusIpcPayload[]
    restartedPanes: Map<
      string,
      { session: AgentProviderSessionMetadata; accountId: string | null | undefined }
    >
    isHeldByAgentTeams: (ptyId: string) => boolean
  }
): ClaudeTerminalCutCandidate | null {
  const recorded = deps.paneKeyOfPty(pty)
  const row =
    recorded && pty.connectionId === null && !isRemoteRuntimePtyId(pty.ptyId) && !pty.isWsl
      ? deps.getAgentStatusRowsForPane(recorded).find((c) => c.agentType === 'claude')
      : undefined
  if (!recorded || !row || row.structuredHost) {
    return null
  }
  const session = normalizeAgentProviderSession(row.providerSession)
  if (session && !row.providerSessionOnly) {
    deps.restartedPanes.delete(pty.ptyId)
  }
  return {
    pty,
    paneKey: recorded,
    row,
    session,
    restarted: deps.restartedPanes.get(pty.ptyId),
    heldByAgentTeams: deps.isHeldByAgentTeams(pty.ptyId)
  }
}
