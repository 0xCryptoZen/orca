// Routes automatic Claude switches through onClaudeAccountSelected and restarts limited panes.
import type { ClaudeAccountSelectionChange } from '../../../../shared/agent-accounts/managed-account-types'
import { claudeLaunchAccountId } from '../../../../shared/agent-accounts/claude/claude-pane-account-folder'
import { isLegacyAgentSessionAccountHome } from '../../../../shared/agent-session/lifecycle/accounts/agent-session-account-home'
import type { AgentStatusIpcPayload } from '../../../../shared/agent-status/contracts/agent-status-ipc-payload'
import { NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE } from '../../../../shared/native-chat/transcript/continuation/native-chat-usage-limit-cut'
import { automaticAccountSwitchAfter } from '../../../../shared/settings/host-owned-settings'
import { CLAUDE_NON_SUBSCRIPTION_ENV } from '../../../claude/structured/lifecycle/claude-structured-acquisition-message'
import { getSelectedClaudeAccountIdInState } from '../../../claude-accounts/selection/runtime-selection'
import { hasClaudeNonSubscriptionSettingsEnv } from '../../../providers/accounts/account-recovery-history'
import { automaticSwitchCutIdentity } from '../../../providers/accounts/automatic-account-switch'
import { hostCooldownAccountKey } from '../../../providers/accounts/next-account-resolution'
import type {
  AutomaticAccountSwitchCut,
  AutomaticSwitchProvider
} from '../../../providers/accounts/automatic-switch-adapter'
import { readAgentPaneForeground } from '../../session-lifecycle/projection/agent-pane-foreground-read'
import type { RuntimePtyWorktreeRecord } from '../records/runtime-terminal-state-records'
import {
  claudePaneLimitFact,
  collectClaudeTerminalUsageLimitCuts,
  isClaudeCutFollowable,
  isClaudeTerminalUsageLimitCutCurrent,
  readClaudeTerminalCutCandidate,
  type ClaudeLimitedPaneHost,
  type ClaudeTerminalCutCandidate
} from './terminal-usage-limit-cuts'

export type { ClaudeLimitedPaneHost }
type Cut = AutomaticAccountSwitchCut
const readSnap = (h: Pick<ClaudeLimitedPaneHost, 'getClaudeAccountsSnapshot'>) => {
  try {
    return h.getClaudeAccountsSnapshot()
  } catch {
    return null
  }
}
export function createClaudeTerminalSwitchBridge(
  src: Parameters<typeof readClaudeTerminalCutCandidate>[0] &
    Omit<ClaudeLimitedPaneHost, 'attemptedCuts' | 'getCandidate' | 'isClaudeForeground'> & {
      listClaudePanes: () => readonly { pty: RuntimePtyWorktreeRecord }[]
      getAgentProviderSessionRows: () => readonly AgentStatusIpcPayload[]
      subscribeAgentStatusRowChanges?: (listener: (paneKey: string) => void) => () => void
      onSettingsChanged?: (listener: () => void) => (() => void) | undefined
      ptyController: Parameters<typeof readAgentPaneForeground>[0]
      onClaudeAccountSelected: (change: ClaudeAccountSelectionChange) => Promise<unknown>
    }
) {
  const host: ClaudeLimitedPaneHost = {
    ...src,
    attemptedCuts: new Set<string>(),
    getCandidate: (id) => readClaudeTerminalCutCandidate(src, id),
    isClaudeForeground: async (id) =>
      (await readAgentPaneForeground(src.ptyController, id, 'claude')) === true
  }
  const limited = new Set<string>()
  let watching = false
  let seeded = false
  const subscribe = (changed: () => void) => {
    watching = true
    const offA = src.onSettingsChanged?.(changed)
    const offB = src.subscribeAgentStatusRowChanges?.((k) => {
      const had = limited.delete(k)
      if (src.getAgentStatusRowsForPane(k).some((r) => claudePaneLimitFact(r) !== null)) {
        limited.add(k)
        if (!had) {
          changed()
        }
      }
    })
    return () => {
      watching = seeded = false
      limited.clear()
      offA?.()
      offB?.()
    }
  }
  const terminalUsageLimitCuts = (): Cut[] => {
    host.restartedPanes.forEach(
      (_, id) => !src.ptysById.get(id)?.connected && host.restartedPanes.delete(id)
    )
    const cur = src.getSettings()
    const enabled = automaticAccountSwitchAfter(cur, 'claude') < Date.now()
    if (enabled && watching && !seeded) {
      seeded = true
      src
        .getAgentProviderSessionRows()
        .forEach((r) => r.paneKey && claudePaneLimitFact(r) && limited.add(r.paneKey))
    }
    const active = enabled && (!watching || limited.size > 0)
    if (!active) {
      host.attemptedCuts.clear()
    }
    const snap = active ? readSnap(host) : null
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
    subscribe,
    selectClaude: async (
      selection: {
        selectHostAccountIfIdle: (
          id: string,
          c: (idle: () => boolean) => void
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
          isClaudeCutFollowable(c, host, Date.now(), after, true) ? [c.pane!.ptyId] : []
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
      isClaudeTerminalUsageLimitCutCurrent(
        cut,
        cut.pane ? host.getCandidate(cut.pane.ptyId) : null,
        src.isWorkspaceAsleep
      ),
    followTerminalUsageLimitCuts: async (provider: AutomaticSwitchProvider, cuts: readonly Cut[]) =>
      provider === 'claude' ? followLimitedClaudePanesWithHost(cuts, host) : undefined
  }
}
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
  const env = host.launchEnv()
  const checked = new Map<string, Promise<boolean>>()
  const nonSub = (d: string) =>
    checked.get(d) ?? checked.set(d, hasClaudeNonSubscriptionSettingsEnv(d)).get(d)!
  const dir = host.getClaudeConfigDirectory()
  const cool = hostCooldownAccountKey('claude', claudeLaunchAccountId(init, init.activeAccountId))
  if (
    CLAUDE_NON_SUBSCRIPTION_ENV.some((k) => env[k]?.trim()) ||
    (dir && (await nonSub(dir))) ||
    (s.accountCooldowns?.claude?.[cool] ?? 0) > now
  ) {
    return
  }
  for (const cut of paneCuts) {
    if (automaticAccountSwitchAfter(host.getSettings(), 'claude') >= now) {
      break
    }
    const p = cut.pane!
    const cutId = automaticSwitchCutIdentity(cut.id, cut.cut)
    const key = `${p.worktreeId}\0${p.paneKey}`
    const cand = host.getCandidate(p.ptyId)
    const epoch = host.getSelectionEpoch()
    const snap = readSnap(host)
    if (
      !snap ||
      !cand?.session ||
      host.restartingPanes.has(key) ||
      !isClaudeCutFollowable(cut, host, now, snap, true, cand) ||
      (isLegacyAgentSessionAccountHome(cut.home) && (await nonSub(cut.home.path)))
    ) {
      continue
    }
    host.attemptedCuts.add(cutId)
    host.restartingPanes.add(key)
    try {
      const res = await host.restartInPlace(
        p.ptyId,
        {
          agent: 'claude',
          providerSession: cand.session,
          ...(s.nativeChatAutoContinueAfterUsageLimit
            ? { prompt: NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE }
            : {})
        },
        async () => {
          const cur = readSnap(host)
          return Boolean(
            cur &&
            isClaudeCutFollowable(cut, host, now, cur, false) &&
            (await host.isClaudeForeground(p.ptyId))
          )
        }
      )
      if (res.ok) {
        host.attemptedCuts.delete(cutId)
        host.restartedPanes.set(res.ptyId, {
          session: cand.session,
          accountId:
            host.getSelectionEpoch() === epoch
              ? claudeLaunchAccountId(snap, snap.activeAccountId)
              : undefined
        })
      }
    } catch (error) {
      console.warn('[runtime] failed to restart limited Claude terminal', p.ptyId, error)
    } finally {
      host.restartingPanes.delete(key)
    }
  }
}
