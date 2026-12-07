// Routes automatic Claude switches through onClaudeAccountSelected and restarts limited panes.

import type {
  ClaudeAccountSelectionChange,
  ClaudeManagedAccount,
  ClaudeRateLimitAccountsState
} from '../../../../shared/agent-accounts/managed-account-types'
import {
  claudeLaunchAccountId,
  isClaudePaneOnAccount
} from '../../../../shared/agent-accounts/claude/claude-pane-account-folder'
import { isLegacyAgentSessionAccountHome } from '../../../../shared/agent-session/lifecycle/accounts/agent-session-account-home'
import {
  normalizeAgentProviderSession,
  type AgentProviderSessionMetadata
} from '../../../../shared/agent-session/lifecycle/agent-session-resume'
import type { AgentStatusIpcPayload } from '../../../../shared/agent-status/contracts/agent-status-ipc-payload'
import { NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE } from '../../../../shared/native-chat/transcript/continuation/native-chat-usage-limit-cut'
import { isRemoteRuntimePtyId } from '../../../../shared/remote-runtime/remote-runtime-pty-id'
import {
  automaticAccountSwitchAfter,
  cutCooldownResetAt
} from '../../../../shared/settings/host-owned-settings'
import { CLAUDE_NON_SUBSCRIPTION_ENV } from '../../../claude/structured/lifecycle/claude-structured-acquisition-message'
import type { ClaudeAccountService } from '../../../claude-accounts/service'
import { getSelectedClaudeAccountIdInState } from '../../../claude-accounts/selection/runtime-selection'
import { hasClaudeNonSubscriptionSettingsEnv } from '../../../providers/accounts/account-recovery-history'
import {
  automaticSwitchCutIdentity,
  type AccountSwitchSettings
} from '../../../providers/accounts/automatic-account-switch'
import { hostCooldownAccountKey } from '../../../providers/accounts/next-account-resolution'
import type {
  AutomaticAccountSwitchCut,
  AutomaticSwitchProvider
} from '../../../providers/accounts/automatic-switch-adapter'
import { readAgentPaneForeground } from '../../session-lifecycle/projection/agent-pane-foreground-read'
import { resolveHostClaudePaneFolder } from '../../session-lifecycle/projection/claude-host-account-switch'
import type { RuntimePtyWorktreeRecord } from '../records/runtime-terminal-state-records'
import {
  collectClaudeTerminalUsageLimitCuts,
  isClaudeTerminalUsageLimitCutCurrent,
  type ClaudeTerminalCutCandidate
} from './terminal-usage-limit-cuts'

export type ClaudeLimitedPaneHost = {
  getSettings: () => AccountSwitchSettings
  launchEnv: () => NodeJS.ProcessEnv
  isWorkspaceAsleep: (worktreeId: string) => boolean
  getClaudeAccountsSnapshot: () => ClaudeRateLimitAccountsState
  getClaudeConfigDirectory: () => string | null
  getSelectionEpoch: () => number
  attemptedCuts: Set<string>
  restartingPanes: Set<string>
  restartedPanes: Map<
    string,
    { session: AgentProviderSessionMetadata; accountId: string | null | undefined }
  >
  getCandidate: (ptyId: string) => ClaudeTerminalCutCandidate | null
  isClaudeForeground: (ptyId: string) => Promise<boolean>
  restartInPlace: (
    ptyId: string,
    session: { agent: 'claude'; providerSession: AgentProviderSessionMetadata; prompt?: string },
    stillCurrent: () => Promise<boolean>
  ) => Promise<{ ok: true; ptyId: string } | { ok: false; reason: string }>
}

const isOffSelected = (
  restarted: { accountId: string | null | undefined } | undefined,
  transcriptPath: string,
  saved: readonly ClaudeManagedAccount[],
  snap: ClaudeRateLimitAccountsState
) => {
  const folder = resolveHostClaudePaneFolder(
    restarted,
    transcriptPath,
    saved,
    snap,
    process.platform
  )
  return (
    Boolean(folder && folder.kind !== 'own-folder') &&
    !isClaudePaneOnAccount(folder, claudeLaunchAccountId(snap, snap.activeAccountId), snap)
  )
}

const isFollowable = (
  c: AutomaticAccountSwitchCut,
  floor: number,
  now: number,
  saved: readonly ClaudeManagedAccount[],
  snap: ClaudeRateLimitAccountsState,
  host: Pick<ClaudeLimitedPaneHost, 'attemptedCuts' | 'restartedPanes'>
) =>
  Boolean(
    c.pane &&
    c.cut.turnEndedAt > floor &&
    cutCooldownResetAt(c.cut, now) > now &&
    !host.attemptedCuts.has(automaticSwitchCutIdentity(c.id, c.cut)) &&
    isOffSelected(host.restartedPanes.get(c.pane.ptyId), c.pane.transcriptPath, saved, snap)
  )

export function createClaudeTerminalSwitchBridge(
  src: Omit<ClaudeLimitedPaneHost, 'attemptedCuts' | 'getCandidate' | 'isClaudeForeground'> & {
    ptysById: ReadonlyMap<string, RuntimePtyWorktreeRecord>
    paneKeyOfPty: (pty: RuntimePtyWorktreeRecord) => string | null
    getAgentStatusRowsForPane: (paneKey: string) => readonly AgentStatusIpcPayload[]
    isHeldByAgentTeams: (ptyId: string) => boolean
    ptyController: Parameters<typeof readAgentPaneForeground>[0]
    onClaudeAccountSelected: (change: ClaudeAccountSelectionChange) => Promise<unknown>
  }
) {
  const host: ClaudeLimitedPaneHost = {
    ...src,
    attemptedCuts: new Set<string>(),
    getCandidate: (id) => {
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
      return {
        pty,
        paneKey: key,
        row,
        session,
        restarted: src.restartedPanes.get(pty.ptyId),
        heldByAgentTeams: src.isHeldByAgentTeams(pty.ptyId)
      }
    },
    isClaudeForeground: async (id) =>
      (await readAgentPaneForeground(src.ptyController, id, 'claude')) === true
  }
  const terminalUsageLimitCuts = (): AutomaticAccountSwitchCut[] => {
    host.restartedPanes.forEach(
      (_, id) => !src.ptysById.get(id)?.connected && host.restartedPanes.delete(id)
    )
    try {
      const panes = [...src.ptysById.values()].flatMap((pty) => {
        const c = pty.connected ? host.getCandidate(pty.ptyId) : null
        return c && !src.restartingPanes.has(`${pty.worktreeId}\0${c.paneKey}`) ? [c] : []
      })
      const cuts = collectClaudeTerminalUsageLimitCuts({
        panes,
        saved: src.getSettings().claudeManagedAccounts ?? [],
        host: host.getClaudeAccountsSnapshot(),
        isWorkspaceAsleep: src.isWorkspaceAsleep
      })
      const liveIds = new Set(cuts.map((c) => automaticSwitchCutIdentity(c.id, c.cut)))
      host.attemptedCuts.forEach((id) => liveIds.has(id) || host.attemptedCuts.delete(id))
      return cuts
    } catch {
      return []
    }
  }
  return {
    selectClaude: async (
      selection: ClaudeAccountService,
      id: string,
      beforeCommit: (stillIdle: () => boolean) => void
    ) => {
      const before = selection.listAccounts()
      const after = await selection.selectHostAccountIfIdle(id, beforeCommit)
      if (after?.activeAccountId === id) {
        const target = { runtime: 'host' as const }
        const cur = src.getSettings()
        const floor = automaticAccountSwitchAfter(cur, 'claude')
        const excludePtyIds = terminalUsageLimitCuts().flatMap((c) =>
          isFollowable(c, floor, Date.now(), cur.claudeManagedAccounts ?? [], after, host)
            ? [c.pane!.ptyId]
            : []
        )
        void src.onClaudeAccountSelected({
          target,
          before: { state: before, accountId: getSelectedClaudeAccountIdInState(before, target) },
          after: { state: after, accountId: getSelectedClaudeAccountIdInState(after, target) },
          ...(excludePtyIds.length ? { excludePtyIds } : {})
        })
      }
      return after
    },
    terminalUsageLimitCuts,
    isTerminalUsageLimitCutCurrent: (cut: AutomaticAccountSwitchCut) =>
      Boolean(
        cut.pane &&
        isClaudeTerminalUsageLimitCutCurrent(
          cut,
          host.getCandidate(cut.pane.ptyId),
          src.isWorkspaceAsleep
        )
      ),
    followTerminalUsageLimitCuts: async (
      provider: AutomaticSwitchProvider,
      cuts: readonly AutomaticAccountSwitchCut[]
    ) => (provider === 'claude' ? followLimitedClaudePanesWithHost(cuts, host) : undefined)
  }
}

/** Restarts limited Claude panes whose account is no longer the host's selected account. */
export async function followLimitedClaudePanesWithHost(
  cuts: readonly AutomaticAccountSwitchCut[],
  host: ClaudeLimitedPaneHost,
  now = Date.now()
): Promise<void> {
  const paneCuts = cuts.filter((c) => c.pane && c.subject.provider === 'claude')
  const settings = host.getSettings()
  const after = automaticAccountSwitchAfter(settings, 'claude')
  if (!paneCuts.length || after >= now) {
    return
  }
  let snapshot
  try {
    snapshot = host.getClaudeAccountsSnapshot()
  } catch {
    return
  }
  const launchEnv = host.launchEnv()
  const configDir = host.getClaudeConfigDirectory()
  const selected = claudeLaunchAccountId(snapshot, snapshot.activeAccountId)
  const envChecks = new Map<string, Promise<boolean>>()
  const hasNonSub = (dir: string) =>
    envChecks.get(dir) ?? envChecks.set(dir, hasClaudeNonSubscriptionSettingsEnv(dir)).get(dir)!
  if (
    CLAUDE_NON_SUBSCRIPTION_ENV.some((name) => launchEnv[name]?.trim()) ||
    (configDir && (await hasNonSub(configDir))) ||
    (settings.accountCooldowns?.claude?.[hostCooldownAccountKey('claude', selected)] ?? 0) > now
  ) {
    return
  }
  const prompt = settings.nativeChatAutoContinueAfterUsageLimit
    ? NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE
    : undefined
  for (const cut of paneCuts) {
    const pane = cut.pane!
    const cutId = automaticSwitchCutIdentity(cut.id, cut.cut)
    const fullPaneKey = `${pane.worktreeId}\0${pane.paneKey}`
    const candidate = host.getCandidate(pane.ptyId)
    if (
      !isFollowable(cut, after, now, settings.claudeManagedAccounts ?? [], snapshot, host) ||
      host.restartingPanes.has(fullPaneKey) ||
      !candidate?.session ||
      !isClaudeTerminalUsageLimitCutCurrent(cut, candidate, host.isWorkspaceAsleep) ||
      (isLegacyAgentSessionAccountHome(cut.home) && (await hasNonSub(cut.home.path)))
    ) {
      continue
    }
    const session = candidate.session
    const epochBefore = host.getSelectionEpoch()
    const snapBefore = host.getClaudeAccountsSnapshot()
    const selectedBefore = claudeLaunchAccountId(snapBefore, snapBefore.activeAccountId)
    host.attemptedCuts.add(cutId)
    host.restartingPanes.add(fullPaneKey)
    try {
      const result = await host.restartInPlace(
        pane.ptyId,
        { agent: 'claude', providerSession: session, ...(prompt ? { prompt } : {}) },
        async () =>
          isClaudeTerminalUsageLimitCutCurrent(
            cut,
            host.getCandidate(pane.ptyId),
            host.isWorkspaceAsleep
          ) &&
          isOffSelected(
            host.restartedPanes.get(pane.ptyId),
            pane.transcriptPath,
            host.getSettings().claudeManagedAccounts ?? [],
            host.getClaudeAccountsSnapshot()
          ) &&
          host.isClaudeForeground(pane.ptyId)
      )
      if (result.ok) {
        host.attemptedCuts.delete(cutId)
        host.restartedPanes.set(result.ptyId, {
          session,
          accountId: host.getSelectionEpoch() === epochBefore ? selectedBefore : undefined
        })
      }
    } catch (error) {
      console.warn('[runtime] failed to restart limited Claude terminal', pane.ptyId, error)
    } finally {
      host.restartingPanes.delete(fullPaneKey)
    }
  }
}
