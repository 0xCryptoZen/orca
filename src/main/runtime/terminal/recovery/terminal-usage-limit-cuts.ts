// Derives automatic-account-switch cuts from live terminal hook rows; stores no state.

import type { ClaudeManagedAccount } from '../../../../shared/agent-accounts/managed-account-types'
import type { ClaudeHostFolders } from '../../../../shared/agent-accounts/claude/claude-pane-account-folder'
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
  pty: Pick<
    RuntimePtyWorktreeRecord,
    'ptyId' | 'worktreeId' | 'connectionId' | 'connected' | 'incarnationId' | 'isWsl'
  >
  paneKey: string
  row: AgentStatusIpcPayload | undefined
  session: AgentProviderSessionMetadata | null
  restarted?: { accountId: string | null | undefined }
  heldByAgentTeams: boolean
}
export function readClaudeTerminalCutCandidate(
  src: {
    ptysById: ReadonlyMap<string, RuntimePtyWorktreeRecord>
    handleByPtyId: ReadonlyMap<string, string>
    claudeAgentTeams: { holdsHandle: (h: string) => boolean }
    paneKeyOfPty: (pty: RuntimePtyWorktreeRecord) => string | null
    getAgentStatusRowsForPane: (paneKey: string) => readonly AgentStatusIpcPayload[]
    restartedPanes: Map<
      string,
      { session: AgentProviderSessionMetadata; accountId: string | null | undefined }
    >
  },
  id: string
): ClaudeTerminalCutCandidate | null {
  const pty = src.ptysById.get(id)
  const key = pty ? src.paneKeyOfPty(pty) : null
  const row =
    pty && key && pty.connectionId === null && !isRemoteRuntimePtyId(pty.ptyId) && !pty.isWsl
      ? src.getAgentStatusRowsForPane(key).find((c) => c.agentType === 'claude')
      : undefined
  if (!pty || !key || !row || row.structuredHost) {
    return null
  }
  const session = normalizeAgentProviderSession(row.providerSession)
  if (session && !row.providerSessionOnly) {
    src.restartedPanes.delete(pty.ptyId)
  }
  const h = src.handleByPtyId.get(pty.ptyId)
  return {
    pty,
    paneKey: key,
    row,
    session,
    restarted: src.restartedPanes.get(pty.ptyId),
    heldByAgentTeams: h !== undefined && src.claudeAgentTeams.holdsHandle(h)
  }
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
  const f = row?.agentType === 'claude' && !row.structuredHost ? row.mainAgent?.failure : undefined
  const at = row?.mainAgent?.stateStartedAt
  if (
    !f ||
    typeof at !== 'number' ||
    !Number.isFinite(at) ||
    claudePooledUsageLimit(f.message ?? '', at)
  ) {
    return null
  }
  const fact = claudeStopFailureFact(f, at)
  if (fact?.kind !== 'usageLimitReached') {
    return null
  }
  return fact.usageLimit?.resetsAt !== undefined
    ? { stateStartedAt: at, resetsAt: fact.usageLimit.resetsAt }
    : { stateStartedAt: at }
}
/** Derives Claude terminal usage-limit cuts from live hook rows for the automatic-switch sweep. */
export function collectClaudeTerminalUsageLimitCuts({
  panes,
  saved,
  host,
  isWorkspaceAsleep,
  platform = process.platform
}: {
  panes: readonly ClaudeTerminalCutCandidate[]
  saved: readonly ClaudeManagedAccount[]
  host: ClaudeHostFolders
  isWorkspaceAsleep: (worktreeId: string) => boolean
  platform?: NodeJS.Platform
}): AutomaticAccountSwitchCut[] {
  const holders = countClaudeSessionHolders(panes)
  const cuts: AutomaticAccountSwitchCut[] = []
  for (const pane of panes) {
    const { pty, paneKey, row, session, restarted } = pane
    if (
      !isEligibleLocalClaudePane(pane, isWorkspaceAsleep) ||
      !session?.transcriptPath ||
      (holders.get(session.id) ?? 0) > 1
    ) {
      continue
    }
    const limit = claudePaneLimitFact(row)
    const f = limit
      ? resolveHostClaudePaneFolder(restarted, session.transcriptPath, saved, host, platform)
      : undefined
    const path =
      !f || f.kind === 'own-folder'
        ? undefined
        : f.kind === 'account'
          ? (saved.find((c) => c.id === f.accountId)?.managedAuthPath ??
            host.accounts.find((c) => c.id === f.accountId)?.home)
          : host.systemDefaultHome
    if (!limit || !f || !path) {
      continue
    }
    const home: AgentSessionAccountHome = { variable: 'CLAUDE_CONFIG_DIR', path }
    const at = limit.stateStartedAt
    const tp = session.transcriptPath
    cuts.push({
      id: `terminal:${pty.worktreeId}:${paneKey}`,
      subject: { provider: 'claude', wslDistro: null, accountHome: home, transcriptPath: tp },
      cut: {
        turnItemId: `${session.id}:${at}`,
        turnEndedAt: at,
        ...(limit.resetsAt !== undefined ? { resetsAt: limit.resetsAt } : {}),
        chain: 0
      },
      home,
      ...(f.kind === 'account' ? { launchedAccountId: f.accountId } : {}),
      pane: {
        ptyId: pty.ptyId,
        worktreeId: pty.worktreeId,
        paneKey,
        incarnationId: pty.incarnationId ?? null,
        stateStartedAt: at,
        sessionId: session.id,
        transcriptPath: tp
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
