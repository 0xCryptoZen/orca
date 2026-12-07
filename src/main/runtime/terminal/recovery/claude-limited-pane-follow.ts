// Routes automatic Claude switches through onClaudeAccountSelected and restarts limited panes.

import type {
  ClaudeAccountSelectionChange,
  ClaudeRateLimitAccountsState
} from '../../../../shared/agent-accounts/managed-account-types'
import {
  claudeLaunchAccountId,
  isClaudePaneOnAccount
} from '../../../../shared/agent-accounts/claude/claude-pane-account-folder'
import { isLegacyAgentSessionAccountHome } from '../../../../shared/agent-session/lifecycle/accounts/agent-session-account-home'
import type { AgentProviderSessionMetadata } from '../../../../shared/agent-session/lifecycle/agent-session-resume'
import type { AgentStatusIpcPayload } from '../../../../shared/agent-status/contracts/agent-status-ipc-payload'
import { NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE } from '../../../../shared/native-chat/transcript/continuation/native-chat-usage-limit-cut'
import {
  automaticAccountSwitchAfter,
  cutCooldownResetAt
} from '../../../../shared/settings/host-owned-settings'
import { CLAUDE_NON_SUBSCRIPTION_ENV } from '../../../claude/structured/lifecycle/claude-structured-acquisition-message'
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
  claudePaneLimitFact,
  collectClaudeTerminalUsageLimitCuts,
  isClaudeTerminalUsageLimitCutCurrent,
  readClaudeTerminalCutCandidate,
  type ClaudeTerminalCutCandidate
} from './terminal-usage-limit-cuts'

type Snap = ClaudeRateLimitAccountsState
type Cut = AutomaticAccountSwitchCut
export type ClaudeLimitedPaneHost = {
  getSettings: () => AccountSwitchSettings
  launchEnv: () => NodeJS.ProcessEnv
  isWorkspaceAsleep: (worktreeId: string) => boolean
  getClaudeAccountsSnapshot: () => Snap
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
const readSnap = (h: Pick<ClaudeLimitedPaneHost, 'getClaudeAccountsSnapshot'>) => {
  try {
    return h.getClaudeAccountsSnapshot()
  } catch {
    return null
  }
}
const isCutFollowable = (
  cut: Cut,
  host: ClaudeLimitedPaneHost,
  now: number,
  snap: Snap,
  checkAttempted: boolean
) => {
  const s = host.getSettings()
  const floor = automaticAccountSwitchAfter(s, 'claude')
  const p = cut.pane
  if (
    !p ||
    floor >= now ||
    cut.cut.turnEndedAt <= floor ||
    cutCooldownResetAt(cut.cut, now) <= now ||
    (checkAttempted && host.attemptedCuts.has(automaticSwitchCutIdentity(cut.id, cut.cut)))
  ) {
    return false
  }
  const f = resolveHostClaudePaneFolder(
    host.restartedPanes.get(p.ptyId),
    p.transcriptPath,
    s.claudeManagedAccounts ?? [],
    snap,
    process.platform
  )
  return (
    Boolean(f && f.kind !== 'own-folder') &&
    !isClaudePaneOnAccount(f, claudeLaunchAccountId(snap, snap.activeAccountId), snap)
  )
}
export function createClaudeTerminalSwitchBridge(
  src: Parameters<typeof readClaudeTerminalCutCandidate>[0] &
    Omit<
      ClaudeLimitedPaneHost,
      | 'attemptedCuts'
      | 'getCandidate'
      | 'isClaudeForeground'
      | 'getClaudeAccountsSnapshot'
      | 'getClaudeConfigDirectory'
    > & {
      accounts: {
        getClaudeAccountsSnapshot: () => Snap
        getClaudeConfigDirectory: (t: { runtime: 'host' }) => string | null
      }
      listClaudePanes: () => readonly { pty: RuntimePtyWorktreeRecord }[]
      getAgentProviderSessionRows: () => readonly AgentStatusIpcPayload[]
      ptyController: Parameters<typeof readAgentPaneForeground>[0]
      onClaudeAccountSelected: (change: ClaudeAccountSelectionChange) => Promise<unknown>
    }
) {
  const host: ClaudeLimitedPaneHost = {
    ...src,
    getClaudeAccountsSnapshot: () => src.accounts.getClaudeAccountsSnapshot(),
    getClaudeConfigDirectory: () => src.accounts.getClaudeConfigDirectory({ runtime: 'host' }),
    attemptedCuts: new Set<string>(),
    getCandidate: (id) => readClaudeTerminalCutCandidate(src, id),
    isClaudeForeground: async (id) =>
      (await readAgentPaneForeground(src.ptyController, id, 'claude')) === true
  }
  const terminalUsageLimitCuts = (): Cut[] => {
    const cur = src.getSettings()
    if (
      automaticAccountSwitchAfter(cur, 'claude') >= Date.now() ||
      !src.getAgentProviderSessionRows().some((r) => claudePaneLimitFact(r) !== null)
    ) {
      host.attemptedCuts.clear()
      return []
    }
    const snap = readSnap(host)
    if (!snap) {
      return []
    }
    const cuts = collectClaudeTerminalUsageLimitCuts({
      panes: src
        .listClaudePanes()
        .map(({ pty }) => host.getCandidate(pty.ptyId))
        .filter((c): c is ClaudeTerminalCutCandidate => c !== null),
      saved: cur.claudeManagedAccounts ?? [],
      host: snap,
      isWorkspaceAsleep: src.isWorkspaceAsleep
    })
    const liveIds = new Set(cuts.map((c) => automaticSwitchCutIdentity(c.id, c.cut)))
    host.attemptedCuts.forEach((id) => liveIds.has(id) || host.attemptedCuts.delete(id))
    return cuts
  }
  return {
    selectClaude: async (
      selection: {
        selectHostAccountIfIdle: (
          id: string,
          commit: (idle: () => boolean) => void
        ) => Promise<{ activeAccountId: string | null } | undefined>
      },
      id: string,
      beforeCommit: (stillIdle: () => boolean) => void
    ) => {
      const before = host.getClaudeAccountsSnapshot()
      const moved = await selection.selectHostAccountIfIdle(id, beforeCommit)
      if (moved?.activeAccountId === id) {
        const after = host.getClaudeAccountsSnapshot()
        const target = { runtime: 'host' as const }
        const excludePtyIds = terminalUsageLimitCuts().flatMap((c) =>
          isCutFollowable(c, host, Date.now(), after, true) ? [c.pane!.ptyId] : []
        )
        void src.onClaudeAccountSelected({
          target,
          before: { state: before, accountId: getSelectedClaudeAccountIdInState(before, target) },
          after: { state: after, accountId: getSelectedClaudeAccountIdInState(after, target) },
          ...(excludePtyIds.length ? { excludePtyIds } : {})
        })
      }
      return moved
    },
    terminalUsageLimitCuts,
    isTerminalUsageLimitCutCurrent: (cut: Cut) =>
      Boolean(
        cut.pane &&
        isClaudeTerminalUsageLimitCutCurrent(
          cut,
          host.getCandidate(cut.pane.ptyId),
          src.isWorkspaceAsleep
        )
      ),
    followTerminalUsageLimitCuts: async (provider: AutomaticSwitchProvider, cuts: readonly Cut[]) =>
      provider === 'claude' ? followLimitedClaudePanesWithHost(cuts, host) : undefined
  }
}
/** Restarts limited Claude panes whose account is no longer the host's selected account. */
export async function followLimitedClaudePanesWithHost(
  cuts: readonly Cut[],
  host: ClaudeLimitedPaneHost,
  now = Date.now()
): Promise<void> {
  const paneCuts = cuts.filter((c) => c.pane && c.subject.provider === 'claude')
  const s = host.getSettings()
  const init =
    paneCuts.length && automaticAccountSwitchAfter(s, 'claude') < now ? readSnap(host) : null
  if (!init) {
    return
  }
  const envChecks = new Map<string, Promise<boolean>>()
  const hasNonSub = (d: string) =>
    envChecks.get(d) ?? envChecks.set(d, hasClaudeNonSubscriptionSettingsEnv(d)).get(d)!
  const dir = host.getClaudeConfigDirectory()
  const sel = claudeLaunchAccountId(init, init.activeAccountId)
  if (
    CLAUDE_NON_SUBSCRIPTION_ENV.some((k) => host.launchEnv()[k]?.trim()) ||
    (dir && (await hasNonSub(dir))) ||
    (s.accountCooldowns?.claude?.[hostCooldownAccountKey('claude', sel)] ?? 0) > now
  ) {
    return
  }
  const prompt = s.nativeChatAutoContinueAfterUsageLimit
    ? NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE
    : undefined
  for (const cut of paneCuts) {
    if (automaticAccountSwitchAfter(host.getSettings(), 'claude') >= now) {
      break
    }
    const pane = cut.pane!
    const cutId = automaticSwitchCutIdentity(cut.id, cut.cut)
    const key = `${pane.worktreeId}\0${pane.paneKey}`
    const cand = host.getCandidate(pane.ptyId)
    const snap = readSnap(host)
    if (
      !snap ||
      !isCutFollowable(cut, host, now, snap, true) ||
      host.restartingPanes.has(key) ||
      !cand?.session ||
      !isClaudeTerminalUsageLimitCutCurrent(cut, cand, host.isWorkspaceAsleep) ||
      (isLegacyAgentSessionAccountHome(cut.home) && (await hasNonSub(cut.home.path)))
    ) {
      continue
    }
    const epoch = host.getSelectionEpoch()
    host.attemptedCuts.add(cutId)
    host.restartingPanes.add(key)
    try {
      const res = await host.restartInPlace(
        pane.ptyId,
        { agent: 'claude', providerSession: cand.session, ...(prompt ? { prompt } : {}) },
        async () => {
          const cur = readSnap(host)
          return Boolean(
            cur &&
            isCutFollowable(cut, host, now, cur, false) &&
            isClaudeTerminalUsageLimitCutCurrent(
              cut,
              host.getCandidate(pane.ptyId),
              host.isWorkspaceAsleep
            ) &&
            (await host.isClaudeForeground(pane.ptyId))
          )
        }
      )
      if (res.ok) {
        host.attemptedCuts.delete(cutId)
        const acct =
          host.getSelectionEpoch() === epoch
            ? claudeLaunchAccountId(snap, snap.activeAccountId)
            : undefined
        host.restartedPanes.set(res.ptyId, { session: cand.session, accountId: acct })
      }
    } catch (error) {
      console.warn('[runtime] failed to restart limited Claude terminal', pane.ptyId, error)
    } finally {
      host.restartingPanes.delete(key)
    }
  }
}
