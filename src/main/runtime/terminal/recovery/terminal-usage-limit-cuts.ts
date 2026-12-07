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

export type RestartedClaudePane = {
  session: AgentProviderSessionMetadata
  accountId: string | null | undefined
}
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
const isLocalPty = (p: ClaudeTerminalCutCandidate['pty']) =>
  p.connectionId === null && !isRemoteRuntimePtyId(p.ptyId) && !p.isWsl
export function readClaudeTerminalCutCandidate(
  src: {
    ptysById: ReadonlyMap<string, RuntimePtyWorktreeRecord>
    handleByPtyId: ReadonlyMap<string, string>
    claudeAgentTeams: { holdsHandle: (h: string) => boolean }
    paneKeyOfPty: (pty: RuntimePtyWorktreeRecord) => string | null
    getAgentStatusRowsForPane: (paneKey: string) => readonly AgentStatusIpcPayload[]
    restartedPanes: Map<string, RestartedClaudePane>
  },
  id: string
): ClaudeTerminalCutCandidate | null {
  const pty = src.ptysById.get(id)
  const key = pty && isLocalPty(pty) ? src.paneKeyOfPty(pty) : null
  const row = key ? src.getAgentStatusRowsForPane(key).find((c) => c.agentType === 'claude') : null
  if (!pty || !key || !row || row.structuredHost || row.executionHost === 'shared') {
    return null
  }
  const session = normalizeAgentProviderSession(row.providerSession)
  void (session && !row.providerSessionOnly && src.restartedPanes.delete(pty.ptyId))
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
  { pty, row, heldByAgentTeams, session }: ClaudeTerminalCutCandidate,
  isAsleep: (worktreeId: string) => boolean
) =>
  Boolean(
    pty.connected &&
    isLocalPty(pty) &&
    row?.executionHost !== 'shared' &&
    !heldByAgentTeams &&
    session?.id &&
    !isAsleep(pty.worktreeId)
  )
export function claudePaneLimitFact(row: AgentStatusIpcPayload | undefined) {
  const f =
    row?.agentType === 'claude' && !row.structuredHost && !row.providerSessionOnly
      ? row.mainAgent?.failure
      : undefined
  const at = row?.mainAgent?.stateStartedAt
  const fact =
    f &&
    typeof at === 'number' &&
    Number.isFinite(at) &&
    !claudePooledUsageLimit(f.message ?? '', at)
      ? claudeStopFailureFact(f, at)
      : null
  return fact?.kind === 'usageLimitReached'
    ? {
        stateStartedAt: at!,
        ...(fact.usageLimit?.resetsAt !== undefined ? { resetsAt: fact.usageLimit.resetsAt } : {})
      }
    : null
}
export function collectClaudeTerminalUsageLimitCuts(input: {
  panes: readonly ClaudeTerminalCutCandidate[]
  saved: readonly ClaudeManagedAccount[]
  host: ClaudeHostFolders
  isWorkspaceAsleep: (worktreeId: string) => boolean
  platform?: NodeJS.Platform
}): AutomaticAccountSwitchCut[] {
  const { panes, saved, host, isWorkspaceAsleep, platform = process.platform } = input
  const holders = countClaudeSessionHolders(panes)
  const cuts: AutomaticAccountSwitchCut[] = []
  for (const pane of panes) {
    const { pty, paneKey, row, session, restarted } = pane
    const limit =
      isEligibleLocalClaudePane(pane, isWorkspaceAsleep) &&
      session?.transcriptPath &&
      (holders.get(session.id) ?? 0) <= 1
        ? claudePaneLimitFact(row)
        : null
    const f = limit
      ? resolveHostClaudePaneFolder(restarted, session!.transcriptPath!, saved, host, platform)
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
    cuts.push({
      id: `terminal:${pty.worktreeId}:${paneKey}`,
      subject: {
        provider: 'claude',
        wslDistro: null,
        accountHome: home,
        transcriptPath: session!.transcriptPath!
      },
      cut: {
        turnItemId: `${session!.id}:${limit.stateStartedAt}`,
        turnEndedAt: limit.stateStartedAt,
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
        stateStartedAt: limit.stateStartedAt,
        sessionId: session!.id,
        transcriptPath: session!.transcriptPath!
      }
    })
  }
  return cuts
}
export const isClaudeTerminalUsageLimitCutCurrent = (
  cut: AutomaticAccountSwitchCut,
  live: ClaudeTerminalCutCandidate | null,
  isAsleep: (worktreeId: string) => boolean
): boolean =>
  Boolean(
    cut.pane &&
    live &&
    isEligibleLocalClaudePane(live, isAsleep) &&
    live.pty.ptyId === cut.pane.ptyId &&
    (live.pty.incarnationId ?? null) === cut.pane.incarnationId &&
    live.session?.id === cut.pane.sessionId &&
    claudePaneLimitFact(live.row)?.stateStartedAt === cut.pane.stateStartedAt
  )
