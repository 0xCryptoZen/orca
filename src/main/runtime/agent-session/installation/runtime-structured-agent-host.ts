import type { TeammateHomeBots } from '../records/agent-session-record-home-names'
import type { AgentSessionRecordStoreLocation } from '../records/agent-session-record-store-slot'
import {
  localAgentSessionRecordStoreLocation,
  startLocalAgentSessionRecordStoreOpen,
  type AgentSessionRecordStoreStartupOpen
} from '../records/local-agent-session-record-store-startup-open'
import { ensureStructuredAgentModelCatalogOwner } from '../model-catalog/structured-agent-model-catalog-wiring'
import type { StructuredAgentModelCatalogDeps } from './structured-agent-runtime-registration-types'
import { resolveStructuredCodexAccountKind } from '../environment/structured-agent-account-home'
import { nativeChatShellEnvironmentPolicy } from '../../../../shared/native-chat/settings/native-chat-shell-environment'
import { claudeStructuredAuthPolicyForSettings } from '../../../claude-accounts/runtime-auth/claude-structured-auth-policy'
import { resolveStructuredAgentCommandAsync } from '../../../native-chat/agent-launch/structured-agent-command-resolution'
import { structuredAgentConfiguredArgs } from '../../../native-chat/agent-launch/structured-agent-configured-args'
import { getProfileUserDataPath } from '../../../orca-profiles/profile-storage-paths'
import { isTuiAgent } from '../../../../shared/agent-launch/catalog/tui-agent-config'
import {
  structuredAgentLaunchEnv,
  type StructuredAgentLaunchEnvSettings
} from '../environment/structured-agent-launch-env'
import type { StructuredAgentId } from '../../../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import type { RuntimeWorkspaceCatalog } from '../../workspaces/catalog/workspace-catalog'
import type { OrcaRuntimeWithRefreshPtyWorktreeRecordsFromController } from '../../terminal/lifecycle/pty-worktree-refresh'
import type { RuntimeAccountController } from '../environment/runtime-account-controller'
import type { OrcaRuntimeWithPruneMobileSessionTabGroupLayout } from '../../session-lifecycle/projection/prune-mobile-session-tab-group-layout'
import type { OrcaRuntimeWithGetStructuredAgentSessionCreateSupport } from '../../session-tabs/chat/structured-session-create-support'
import type { AgentSessionRecord } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import type { StructuredAgentSessionHostDeps } from '../../../native-chat/agent-session-wire/host/structured-agent-session-host-types'
import { OrcaRuntimeWithStartTuiIdleVisibleReadProbe } from '../../terminal/wait/terminal-wait-visible-probe'
import {
  hostShellEnvironment,
  hostShellEnvironmentRevision
} from '../environment/structured-agent-shell-environment'
import {
  usageLimitAccountSources,
  usageLimitAutoContinueSwitchDeps,
  withSavedAccounts
} from './usage-limit-account-usage'
import type { StructuredAgentSessionRuntimeDeps } from './structured-agent-session-runtime-contract'
import { antigravityChatSignIn } from '../../../antigravity/antigravity-chat-account'
import {
  automaticAccountSwitchAfter,
  type AutomaticAccountSwitchProvider
} from '../../../../shared/settings/host-owned-settings'
import type { OrderedAccountProvider } from '../../../../shared/agent-accounts/provider-account-order'
import type { RecoveryContextCache } from '../lifecycle/structured-session-recovery-options'
import { hostSleepKey } from '../../terminal/stop/worktree-terminal-sleep-key'
import type {
  AccountSwitchSettings,
  AccountSwitchStatePatch
} from '../../../providers/accounts/automatic-account-switch'
import type {
  AutomaticSwitchAdapter,
  AutomaticSwitchProvider
} from '../../../providers/accounts/automatic-switch-adapter'
import { createClaudeTerminalSwitchBridge } from '../../terminal/recovery/claude-limited-pane-follow'
import { resolveHostStructuredAgentLaunchEnvironment } from '../launch/structured-agent-launch-support'
import { isWslGuestProcessAsync } from '../../../wsl/filesystem/wsl-guest-windows-drive-path'

type TabGroupLayout = OrcaRuntimeWithPruneMobileSessionTabGroupLayout
type CreateSupport = OrcaRuntimeWithGetStructuredAgentSessionCreateSupport

export abstract class RuntimeStructuredAgentHost extends OrcaRuntimeWithStartTuiIdleVisibleReadProbe {
  /** The bots every record-store open of this runtime titles teammates' Homes by. */
  protected readonly teammateHomeBots: TeammateHomeBots = () => this.store?.getBots?.() ?? []

  /** The local record store as every opener of this runtime opens it. */
  protected recordStoreLocation(): AgentSessionRecordStoreLocation {
    return localAgentSessionRecordStoreLocation(
      this.legacyStructuredSessionTabIds,
      this.teammateHomeBots
    )
  }

  /** Starts the saved-chat open early; the next startup restoration consumes this attempt. */
  beginStructuredAgentSessionStartupOpen(
    maintenanceAfter: Promise<void>,
    open?: AgentSessionRecordStoreStartupOpen
  ): void {
    this.structuredAgentSessionStartupOpen =
      open ?? startLocalAgentSessionRecordStoreOpen(this.recordStoreLocation(), maintenanceAfter)
  }

  /** Apply the host-owning desktop's account overlay to configured agent environment. */
  protected structuredAgentLaunchEnv(
    agent: StructuredAgentId,
    settings: Partial<StructuredAgentLaunchEnvSettings>
  ) {
    return structuredAgentLaunchEnv(agent, settings, this.accounts.hostLaunchEnvFor(agent))
  }

  protected structuredAgentCatalogDependencies(): StructuredAgentModelCatalogDeps &
    Pick<StructuredAgentSessionRuntimeDeps, 'bindClaudeRateLimits'> {
    const s = () => this.requireStore().getSettings()
    return {
      stateDirectory: getProfileUserDataPath(),
      // Resolve plain folder workspaces as well as git worktrees (using TaskFolder root for multi-repo workspaces).
      resolveWorkspacePath: async (workspaceId) => {
        const resolved = await this.resolveRuntimeFileTarget(`id:${workspaceId}`)
        return resolved.worktree.taskFolderRoot ?? resolved.worktree.path
      },
      resolveClaudeCommand: (o) => resolveStructuredAgentCommandAsync('claude', s(), o),
      resolveCodexCommand: (o) => resolveStructuredAgentCommandAsync('codex', s(), o),
      resolveLaunchArgs: (a) => structuredAgentConfiguredArgs(a, s()),
      resolveShellEnvironmentPolicy: () => nativeChatShellEnvironmentPolicy(s()),
      resolveClaudeAuthPolicy: () => claudeStructuredAuthPolicyForSettings(s()),
      resolveAgentLaunchEnv: (a) => (isTuiAgent(a) ? this.structuredAgentLaunchEnv(a, s()) : {}),
      resolveAgentCommandSettings: s,
      resolveCodexAccountKind: (h) => resolveStructuredCodexAccountKind(h, s()),
      bindClaudeRateLimits: (h, id) => this.accounts.usageRateLimits()?.bindClaudeRateLimits(h, id),
      resolveAgentAccountHome: (a) => this.resolveStructuredAgentAccountHome(a, 'catalog'),
      ...(this.prepareCodexCatalogProbeHomeFn
        ? { prepareCodexCatalogProbeHome: this.prepareCodexCatalogProbeHomeFn }
        : {})
    }
  }

  async structuredAgentModelCatalog() {
    return (await ensureStructuredAgentModelCatalogOwner(this.structuredAgentCatalogDependencies()))
      .modelCatalog
  }

  /** Read the setting live so turning it off stops every pending automatic continuation. */
  protected usageLimitAutoContinueHostDeps(): StructuredAgentSessionHostDeps['usageLimitAutoContinue'] {
    const settings = (): AccountSwitchSettings => this.requireStore().getSettings()
    let agyHost = process.platform !== 'linux'
    if (process.platform === 'linux') {
      void isWslGuestProcessAsync().then((wsl) => (agyHost = !wsl))
    }
    const transcripts = new WeakMap<AgentSessionRecord, RecoveryContextCache>()
    const sources = usageLimitAccountSources({
      rateLimits: () => this.accounts.usageRateLimits(),
      settings,
      shellEnvironment: () => hostShellEnvironment(true),
      shellEnvironmentRevision: hostShellEnvironmentRevision,
      claudeLaunchEnv: (value) => this.structuredAgentLaunchEnv('claude', value)
    })
    const accountSources = withSavedAccounts(sources, () => settings().antigravityChatAuth)
    const stateKey = (provider: AutomaticAccountSwitchProvider, now: number, extra = '') =>
      `${accountSources.accountWitness(provider)}:${Object.entries(
        settings().accountCooldowns?.[provider] ?? {}
      )
        .filter(([, until]) => Number.isFinite(until) && until > now)
        .map(([key]) => key)
        .sort()
        .join(',')}${extra}`
    const claudeBridge = createClaudeTerminalSwitchBridge({
      getSettings: settings,
      getClaudeAccountsSnapshot: () => this.accounts.getClaudeAccountsSnapshot(),
      getClaudeConfigDirectory: () => this.accounts.getClaudeConfigDirectory({ runtime: 'host' }),
      getSelectionEpoch: () => this.claudeSelectionEpoch,
      launchEnv: () => ({ ...process.env, ...this.structuredAgentLaunchEnv('claude', settings()) }),
      isWorkspaceAsleep: (w) => this.isWorktreeTerminalSleepHeld(w),
      ptysById: this.ptysById,
      getAgentProviderSessionRows: () => this.getAgentProviderSessionRows(),
      subscribeAgentStatusRowChanges: this.subscribeAgentStatusRowChanges,
      getPtyRecordForPaneKey: (key) => this.getPtyRecordForPaneKey(key),
      getAgentRowsForProviderSession: (a, s) => this.getAgentRowsForProviderSession(a, s),
      paneKeyOfPty: (pty) => this.paneOfPty(pty).paneKey,
      getAgentStatusRowsForPane: (key) => this.getAgentStatusRowsForPane(key),
      handleByPtyId: this.handleByPtyId,
      claudeAgentTeams: this.claudeAgentTeams,
      restartingPanes: this.restartingClaudePanes,
      restartedPanes: this.restartedClaudePanes,
      ptyController: this.ptyController,
      restartInPlace: (id, s, still) => this.restartAgentPaneInPlace(id, s, still),
      onClaudeAccountSelected: (change) => this.onClaudeAccountSelected(change)
    })
    const managedAdapter = (
      provider: OrderedAccountProvider,
      label: string
    ): AutomaticSwitchAdapter => ({
      provider,
      label,
      after: () => automaticAccountSwitchAfter(settings(), provider),
      idle: () => this.accounts.hostAccountSelection(provider)?.accountMutationIdle() ?? true,
      stateKey: (now) => stateKey(provider, now),
      switch: async (input) => {
        const selection = this.accounts.hostAccountSelection(provider)
        if (!selection?.accountMutationIdle()) {
          return
        }
        const store = this.requireStore()
        const [sw, rec] = await Promise.all([
          import('../../../providers/accounts/automatic-account-switch'),
          import('../lifecycle/structured-session-recovery-options')
        ])
        return sw.switchAccountAfterLimit(
          { ...input, provider },
          {
            lane: sw.MANAGED_ACCOUNT_LANES[provider],
            settings,
            saveState: (patch: AccountSwitchStatePatch) => void store.updateSettings?.(patch),
            rateLimits: this.accounts.usageRateLimits(),
            now: Date.now,
            launchEnv: () => ({
              ...process.env,
              ...this.structuredAgentLaunchEnv(provider, settings())
            }),
            launchHome: (cut) =>
              cut.record
                ? this.resolveStructuredAgentLaunchAccountHome(cut.record, 'identity')
                : this.resolveStructuredAgentAccountHome(provider, 'read').catch(() => null),
            transcript: async (cut, env, assertCurrent) => {
              if (!cut.record) {
                return cut.subject.transcriptPath
              }
              const cache = transcripts.get(cut.record) ?? {}
              transcripts.set(cut.record, cache)
              const recovery = await rec.structuredSessionRecoveryOptions(cut.record, env, {
                cache,
                resolveWorkspacePath: async (id) =>
                  (await this.resolveRuntimeFileTarget(`id:${id}`)).worktree.path,
                assertCurrent
              })
              return recovery.transcriptPath
            },
            canPrepare: selection.accountMutationIdle,
            select: (id, beforeCommit) =>
              provider === 'claude'
                ? claudeBridge.selectClaude(selection, id, beforeCommit)
                : selection.selectHostAccountIfIdle(id, beforeCommit)
          }
        )
      }
    })
    const antigravityAdapter: AutomaticSwitchAdapter = {
      provider: 'antigravity',
      label: 'Antigravity',
      after: () => (agyHost ? automaticAccountSwitchAfter(settings(), 'antigravity') : Infinity),
      idle: () => true,
      stateKey: (now) => stateKey('antigravity', now, `:${antigravityChatSignIn.get().revision}`),
      holdsAcquire: true,
      switch: async (input) => {
        const store = this.requireStore()
        if (!agyHost || !store.flushPendingOrThrowAsync || !store.updateSettings) {
          return
        }
        const { switchAntigravityAfterLimit } =
          await import('../../../providers/accounts/automatic-antigravity-account-switch')
        return switchAntigravityAfterLimit(input, {
          runtime: {
            requireStore: () => store,
            getUsageRateLimits: () => this.accounts.usageRateLimits(),
            onAntigravityAccountSwitched: (change) => this.onAntigravityAccountSwitched(change)
          },
          settings,
          saveState: (patch: AccountSwitchStatePatch) => store.updateSettings?.(patch),
          flushState: () =>
            store.flushPendingOrThrowAsync!({ drainToStableGeneration: false, trackedOnly: true }),
          launchEnvironment: (v) =>
            resolveHostStructuredAgentLaunchEnvironment('antigravity', v, true),
          now: Date.now
        })
      }
    }
    const automaticSwitchAdapters = new Map<AutomaticSwitchProvider, AutomaticSwitchAdapter>([
      ['claude', managedAdapter('claude', 'Claude')],
      ['codex', managedAdapter('codex', 'Codex')],
      ['antigravity', antigravityAdapter]
    ])
    return {
      ...usageLimitAutoContinueSwitchDeps(
        () => this.requireStore().getSettings(),
        () => this.accounts.usageRateLimits(),
        (patch) => this.requireStore().updateSettings?.(patch)
      ),
      isAccountSwitchingEnabled: () => true,
      subscribe: (changed) => this.requireStore().onSettingsChanged?.(changed) ?? (() => {}),
      isWorkspaceAsleep: (workspaceId, hostId) =>
        hostId === undefined
          ? this.isWorktreeTerminalSleepHeld(workspaceId)
          : this.terminalSleepStateByHostWorktree.has(hostSleepKey(hostId, workspaceId)),
      automaticSwitchAdapters,
      ...claudeBridge,
      ...accountSources
    }
  }

  protected abstract listResolvedWorktreeSnapshot(
    ...args: Parameters<RuntimeWorkspaceCatalog['listResolvedWorktreeSnapshot']>
  ): ReturnType<RuntimeWorkspaceCatalog['listResolvedWorktreeSnapshot']>

  protected abstract refreshPtyWorktreeRecordsFromController(
    ...args: Parameters<
      OrcaRuntimeWithRefreshPtyWorktreeRecordsFromController['refreshPtyWorktreeRecordsFromController']
    >
  ): ReturnType<
    OrcaRuntimeWithRefreshPtyWorktreeRecordsFromController['refreshPtyWorktreeRecordsFromController']
  >

  protected abstract isWorktreeTerminalSleepHeld(workspaceId: string): boolean

  abstract notifyFolderWorkspaceChanged(): void

  abstract notifyBranchRenamed(repoId: string): void

  abstract notifyWorktreeFolderRenamed(
    repoId: string,
    oldWorktreeId: string,
    newWorktreeId: string
  ): void

  declare getCommitMessageAgentEnvironmentResolvers: RuntimeAccountController['getCommitMessageAgentEnvironment']
  abstract refreshStructuredConversationTabTitle(
    ...args: Parameters<TabGroupLayout['refreshStructuredConversationTabTitle']>
  ): ReturnType<TabGroupLayout['refreshStructuredConversationTabTitle']>
  abstract resolveStructuredAgentAccountHome(
    ...args: Parameters<CreateSupport['resolveStructuredAgentAccountHome']>
  ): ReturnType<CreateSupport['resolveStructuredAgentAccountHome']>
  abstract resolveStructuredAgentLaunchAccountHome(
    ...args: Parameters<CreateSupport['resolveStructuredAgentLaunchAccountHome']>
  ): ReturnType<CreateSupport['resolveStructuredAgentLaunchAccountHome']>
  abstract prepareStructuredAgentLaunchAccountHome(
    ...args: Parameters<CreateSupport['prepareStructuredAgentLaunchAccountHome']>
  ): ReturnType<CreateSupport['prepareStructuredAgentLaunchAccountHome']>
  abstract codexSystemDefaultHomeSelected(): boolean
  protected abstract assertStructuredChatAcquireAdmissible(
    record: AgentSessionRecord
  ): Promise<void>
}
