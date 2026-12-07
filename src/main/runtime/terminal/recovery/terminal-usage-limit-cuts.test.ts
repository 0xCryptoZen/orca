import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type {
  ClaudeManagedAccount,
  ClaudeManagedAccountSummary,
  ClaudeRateLimitAccountsState
} from '../../../../shared/agent-accounts/managed-account-types'
import type { ClaudeHostFolders } from '../../../../shared/agent-accounts/claude/claude-pane-account-folder'
import type { AgentStatusIpcPayload } from '../../../../shared/agent-status/contracts/agent-status-ipc-payload'
import { buildAgentResumeStartupPlan } from '../../../../shared/agent-launch/startup/tui-agent-resume-startup'
import { NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE } from '../../../../shared/native-chat/transcript/continuation/native-chat-usage-limit-cut'
import { installClaudeProfileRouter } from '../../../claude-accounts/profiles/routing/claude-profile-installed-router'
import {
  ClaudeProfileRouter,
  type ClaudeProfileRouterSettings
} from '../../../claude-accounts/profiles/routing/claude-profile-router'
import { claudeStateFile } from '../../../claude-accounts/sign-in/claude-account-folder'
import { hasClaudeNonSubscriptionSettingsEnv } from '../../../providers/accounts/account-recovery-history'
import {
  MANAGED_ACCOUNT_LANES,
  switchAccountAfterLimit,
  type AccountSwitchSettings
} from '../../../providers/accounts/automatic-account-switch'
import type { ClaudeTerminalCutCandidate } from './terminal-usage-limit-cuts'
import {
  collectClaudeTerminalUsageLimitCuts,
  isClaudeTerminalUsageLimitCutCurrent
} from './terminal-usage-limit-cuts'
import { followLimitedClaudePanesWithHost } from './claude-limited-pane-follow'
import { holdWorkerDispatchForPaneRestart } from '../../session-lifecycle/projection/restart-agent-pane-worker-rebind'
import type { OrchestrationDb } from '../../orchestration/db/orchestration-db'

const NOW = Date.parse('2026-12-07T18:00:00.000Z')
const STOP_AT = NOW - 5_000

function ptyRecord(
  overrides: Partial<ClaudeTerminalCutCandidate['pty']> = {}
): ClaudeTerminalCutCandidate['pty'] {
  return {
    ptyId: 'pty-1',
    worktreeId: 'wt-1',
    connectionId: null,
    connected: true,
    incarnationId: 'inc-1',
    isWsl: false,
    ...overrides
  }
}
function testSettings(
  overrides: Partial<AccountSwitchSettings> = {}
): AccountSwitchSettings & ClaudeProfileRouterSettings {
  return {
    workspaceDir: '/tmp/orca-test',
    nestWorkspaces: false,
    refreshLocalBaseRefOnWorktreeCreate: false,
    branchPrefix: 'none',
    branchPrefixCustom: '',
    automaticAccountSwitching: true,
    claudeManagedAccounts: [],
    activeClaudeManagedAccountId: null,
    activeClaudeManagedAccountIdsByRuntime: { host: null, wsl: {} },
    agentStatusHooksEnabled: true,
    disabledTuiAgents: [],
    ...overrides
  }
}
function savedAccount(id: string, email: string, managedAuthPath: string): ClaudeManagedAccount {
  return {
    id,
    email,
    authMethod: 'subscription-oauth',
    managedAuthPath,
    createdAt: NOW - 60_000,
    lastAuthenticatedAt: NOW - 60_000,
    updatedAt: NOW - 60_000
  }
}
function summaryAccount(id: string, email: string, home: string): ClaudeManagedAccountSummary {
  return { ...savedAccount(id, email, home), home }
}

function claudeRow(overrides: {
  message?: string
  error?: string
  stateStartedAt?: number
  sessionId?: string
  transcriptPath?: string
  executionHost?: 'shared'
}): AgentStatusIpcPayload {
  return {
    agentType: 'claude',
    state: 'done',
    prompt: '',
    paneKey: 'tab-1:leaf-1',
    connectionId: null,
    receivedAt: overrides.stateStartedAt ?? STOP_AT,
    stateStartedAt: overrides.stateStartedAt ?? STOP_AT,
    ...(overrides.executionHost ? { executionHost: overrides.executionHost } : {}),
    providerSession: {
      key: 'session_id',
      id: overrides.sessionId ?? 'sess-1',
      ...(overrides.transcriptPath ? { transcriptPath: overrides.transcriptPath } : {})
    },
    mainAgent: {
      state: 'done',
      stateStartedAt: overrides.stateStartedAt ?? STOP_AT,
      outcome: 'failure',
      failure: {
        error: overrides.error ?? 'rate_limit',
        message: overrides.message ?? "You've hit your limit · resets 11pm (UTC)"
      }
    }
  }
}

function paneCandidate(
  ptyId: string,
  paneKey: string,
  sessionId: string,
  transcriptPath: string,
  extra: {
    message?: string
    isWsl?: boolean
    heldByAgentTeams?: boolean
    executionHost?: 'shared'
  } = {}
): ClaudeTerminalCutCandidate {
  return {
    pty: ptyRecord({ ptyId, ...(extra.isWsl ? { isWsl: true } : {}) }),
    paneKey,
    row: claudeRow({
      sessionId,
      transcriptPath,
      ...(extra.message ? { message: extra.message } : {}),
      ...(extra.executionHost ? { executionHost: extra.executionHost } : {})
    }),
    session: { key: 'session_id', id: sessionId, transcriptPath },
    heldByAgentTeams: extra.heldByAgentTeams ?? false
  }
}

describe('terminal-usage-limit-cuts', () => {
  it('derives a Claude terminal cut from a StopFailure hook row and rejects pooled, own-folder, WSL, Agent Teams, and shared panes', () => {
    const acctA = '/tmp/orca-test/claude-a'
    const acctB = '/tmp/orca-test/claude-b'
    const saved: ClaudeManagedAccount[] = [
      savedAccount('acct-a', 'a@example.test', acctA),
      savedAccount('acct-b', 'b@example.test', acctB)
    ]
    const host: ClaudeHostFolders = {
      accounts: [
        summaryAccount('acct-a', 'a@example.test', acctA),
        summaryAccount('acct-b', 'b@example.test', acctB)
      ],
      systemDefaultHome: '/tmp/orca-test/system-default'
    }
    const transcriptA = `${acctA}/projects/repo/sess-1.jsonl`
    const validPane = paneCandidate('pty-valid', 'tab-1:leaf-1', 'sess-1', transcriptA)
    const cuts = collectClaudeTerminalUsageLimitCuts({
      panes: [
        validPane,
        paneCandidate(
          'pty-pooled',
          'tab-2:leaf-2',
          'sess-pooled',
          `${acctA}/projects/repo/p.jsonl`,
          {
            message:
              'All available accounts have exhausted a shared session or weekly usage limit. Earliest reset at 2026-12-08T00:00:00Z.'
          }
        ),
        paneCandidate('pty-own', 'tab-3:leaf-3', 'sess-own', '/tmp/custom/projects/repo/o.jsonl'),
        paneCandidate('pty-wsl', 'tab-4:leaf-4', 'sess-wsl', transcriptA, { isWsl: true }),
        paneCandidate('pty-team', 'tab-5:leaf-5', 'sess-team', `${acctA}/projects/repo/t.jsonl`, {
          heldByAgentTeams: true
        }),
        paneCandidate('pty-tmux', 'tab-6:leaf-6', 'sess-tmux', `${acctA}/projects/repo/x.jsonl`, {
          executionHost: 'shared'
        })
      ],
      saved,
      host,
      isWorkspaceAsleep: () => false,
      platform: 'linux'
    })

    expect(cuts).toHaveLength(1)
    expect(cuts[0]).toMatchObject({
      id: 'terminal:wt-1:tab-1:leaf-1',
      launchedAccountId: 'acct-a',
      home: { variable: 'CLAUDE_CONFIG_DIR', path: acctA },
      subject: { provider: 'claude', wslDistro: null, transcriptPath: transcriptA },
      pane: {
        ptyId: 'pty-valid',
        paneKey: 'tab-1:leaf-1',
        incarnationId: 'inc-1',
        stateStartedAt: STOP_AT,
        sessionId: 'sess-1'
      }
    })
    expect(cuts[0].cut.resetsAt).toBeGreaterThan(STOP_AT)
    expect(isClaudeTerminalUsageLimitCutCurrent(cuts[0], validPane, () => false)).toBe(true)
    expect(
      isClaudeTerminalUsageLimitCutCurrent(
        cuts[0],
        { ...validPane, pty: ptyRecord({ ptyId: 'pty-valid', incarnationId: 'inc-2' }) },
        () => false
      )
    ).toBe(false)
    expect(isClaudeTerminalUsageLimitCutCurrent(cuts[0], validPane, () => true)).toBe(false)

    // Shared session held by two panes must not cut.
    expect(
      collectClaudeTerminalUsageLimitCuts({
        panes: [validPane, { ...validPane, pty: ptyRecord({ ptyId: 'pty-dup' }), paneKey: 't:l2' }],
        saved,
        host,
        isWorkspaceAsleep: () => false,
        platform: 'linux'
      })
    ).toHaveLength(0)
  })

  it('switches host from A to B for a seeded terminal cut and blocks on API-key env or settings.json env', async () => {
    const root = await mkdtemp(join(tmpdir(), 'orca-term-switch-'))
    let settings = testSettings({
      activeClaudeManagedAccountId: 'acct-a',
      activeClaudeManagedAccountIdsByRuntime: { host: 'acct-a', wsl: {} }
    })
    const router = new ClaudeProfileRouter({
      getSettings: () => settings,
      dataRoot: root,
      userHome: root,
      env: {}
    })
    const systemHome = router.systemDefaultHome()
    const homeA = router.accountHome('acct-a')
    const homeB = router.accountHome('acct-b')
    const projects = join(systemHome, 'projects')
    await mkdir(homeA, { recursive: true })
    await mkdir(homeB, { recursive: true })
    await mkdir(join(projects, 'repo'), { recursive: true })
    await symlink(projects, join(homeA, 'projects'), 'junction')
    await symlink(projects, join(homeB, 'projects'), 'junction')
    const transcriptA = join(homeA, 'projects', 'repo', 'sess-term.jsonl')
    await writeFile(transcriptA, '')
    for (const [id, dir] of [
      ['acct-a', homeA],
      ['acct-b', homeB]
    ] as const) {
      await writeFile(
        claudeStateFile(dir, root),
        JSON.stringify({ oauthAccount: { emailAddress: `${id}@example.test` } })
      )
      await writeFile(
        join(dir, '.credentials.json'),
        JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-token' } })
      )
    }
    installClaudeProfileRouter(router)
    try {
      const saved: ClaudeManagedAccount[] = [
        savedAccount('acct-a', 'acct-a@example.test', homeA),
        savedAccount('acct-b', 'acct-b@example.test', homeB)
      ]
      settings = { ...settings, claudeManagedAccounts: saved }
      const host: ClaudeHostFolders = {
        accounts: [
          summaryAccount('acct-a', 'acct-a@example.test', homeA),
          summaryAccount('acct-b', 'acct-b@example.test', homeB)
        ],
        systemDefaultHome: systemHome
      }
      const cuts = collectClaudeTerminalUsageLimitCuts({
        panes: [paneCandidate('pty-term', 'tab-1:leaf-1', 'sess-term', transcriptA)],
        saved,
        host,
        isWorkspaceAsleep: () => false,
        platform: 'linux'
      })
      expect(cuts).toHaveLength(1)

      const runSwitch = (launchEnv: NodeJS.ProcessEnv = {}) => {
        const selected: string[] = []
        return switchAccountAfterLimit(
          { provider: 'claude', cuts, isCurrent: () => true, commitAtCut: (_cut, run) => run() },
          {
            lane: MANAGED_ACCOUNT_LANES.claude,
            settings: () => settings,
            saveState: (patch) => {
              settings = { ...settings, ...patch }
            },
            rateLimits: null,
            launchEnv: () => launchEnv,
            launchHome: async () => ({ variable: 'CLAUDE_CONFIG_DIR', path: homeA }),
            transcript: async (cut) => cut.subject.transcriptPath,
            canPrepare: () => true,
            select: async (id, beforeCommit) => {
              beforeCommit(() => true)
              selected.push(id)
              return { activeAccountId: id }
            },
            now: () => NOW
          }
        ).then((result) => ({ result, selected }))
      }

      // 1. API-key env blocks switching.
      await expect(runSwitch({ ANTHROPIC_API_KEY: 'sk-test' })).resolves.toEqual({
        result: undefined,
        selected: []
      })
      // 2. settings.json env block with ANTHROPIC_BASE_URL blocks switching.
      await writeFile(
        join(homeA, 'settings.json'),
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4000' } })
      )
      await expect(hasClaudeNonSubscriptionSettingsEnv(homeA)).resolves.toBe(true)
      await expect(runSwitch()).resolves.toEqual({ result: undefined, selected: [] })
      // 3. Without non-subscription env, terminal cut switches A -> B.
      await writeFile(join(homeA, 'settings.json'), JSON.stringify({ env: {} }))
      await expect(hasClaudeNonSubscriptionSettingsEnv(homeA)).resolves.toBe(false)
      const moved = await runSwitch()
      expect(moved.selected).toEqual(['acct-b'])
      expect(moved.result).toMatchObject({ movedTo: 'acct-b@example.test' })
    } finally {
      installClaudeProfileRouter(undefined)
      await rm(root, { recursive: true, force: true })
    }
  })

  it('appends the continue prompt to the Claude resume command without persisting it in launchConfig', () => {
    const plan = buildAgentResumeStartupPlan({
      agent: 'claude',
      providerSession: { key: 'session_id', id: 'sess-123' },
      cmdOverrides: {},
      platform: 'linux',
      shell: 'posix',
      prompt: NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE
    })
    expect(plan?.launchCommand).toContain('--resume')
    expect(plan?.launchCommand).toContain('sess-123')
    expect(plan?.launchCommand).toContain(NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE)
    expect(JSON.stringify(plan?.launchConfig)).not.toContain(
      NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE
    )
  })

  it('restarts a limited Claude pane after switch with optional continue prompt and never retries a failed cut', async () => {
    const acctA = '/tmp/orca-test/claude-a'
    const acctB = '/tmp/orca-test/claude-b'
    const transcriptA = `${acctA}/projects/repo/sess-follow.jsonl`
    const saved: ClaudeManagedAccount[] = [
      savedAccount('acct-a', 'a@example.test', acctA),
      savedAccount('acct-b', 'b@example.test', acctB)
    ]
    const hostSnapshot: ClaudeRateLimitAccountsState = {
      activeAccountId: 'acct-b',
      accounts: [
        summaryAccount('acct-a', 'a@example.test', acctA),
        summaryAccount('acct-b', 'b@example.test', acctB)
      ],
      systemDefaultHome: '/tmp/orca-test/system-default'
    }
    const candidate = paneCandidate('pty-limit', 'tab-1:leaf-1', 'sess-follow', transcriptA)
    const cuts = collectClaudeTerminalUsageLimitCuts({
      panes: [candidate],
      saved,
      host: hostSnapshot,
      isWorkspaceAsleep: () => false,
      platform: 'linux'
    })
    const calls: { ptyId: string; prompt?: string }[] = []
    const attemptedCuts = new Set<string>()
    const restartingPanes = new Set<string>()
    const restartedPanes = new Map()
    let selectionEpoch = 1
    const runFollow = (
      continueAfterLimit: boolean,
      ok = true,
      bumpEpochDuringRestart = false,
      batch = cuts,
      onRestart?: (stillCurrent: () => Promise<boolean>) => Promise<void>
    ) =>
      followLimitedClaudePanesWithHost(
        batch,
        {
          getSettings: () =>
            testSettings({
              automaticAccountSwitching: autoSwitchEnabled,
              nativeChatAutoContinueAfterUsageLimit: continueAfterLimit,
              claudeManagedAccounts: saved
            }),
          launchEnv: () => ({}),
          isWorkspaceAsleep: () => false,
          getClaudeAccountsSnapshot: () => hostSnapshot,
          getClaudeConfigDirectory: () => null,
          getSelectionEpoch: () => selectionEpoch,
          attemptedCuts,
          restartingPanes,
          restartedPanes,
          getCandidate: () => candidate,
          isClaudeForeground: async () => true,
          restartInPlace: async (ptyId, session, stillCurrent) => {
            calls.push({ ptyId, prompt: session.prompt })
            if (onRestart) {
              await onRestart(stillCurrent)
              return { ok: false, reason: 'stale' }
            }
            expect(await stillCurrent()).toBe(true)
            if (bumpEpochDuringRestart) {
              selectionEpoch += 1
            }
            return ok ? { ok: true, ptyId: 'pty-new' } : { ok: false, reason: 'create_failed' }
          }
        },
        NOW
      )
    let autoSwitchEnabled = true
    await runFollow(true, true)
    expect(calls).toEqual([
      { ptyId: 'pty-limit', prompt: NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE }
    ])
    expect(restartedPanes.get('pty-new')).toMatchObject({ accountId: 'acct-b' })
    expect(attemptedCuts.size).toBe(0)
    await runFollow(true, true, true)
    expect(restartedPanes.get('pty-new')).toMatchObject({ accountId: undefined })
    await runFollow(false, false)
    expect(calls[2]).toEqual({ ptyId: 'pty-limit', prompt: undefined })
    expect(attemptedCuts.size).toBe(1)
    await runFollow(false, false)
    expect(calls).toHaveLength(3)
    attemptedCuts.clear()
    await runFollow(
      false,
      false,
      false,
      [cuts[0], { ...cuts[0], id: 'terminal:wt-1:tab-2:leaf-2' }],
      async (stillCurrent) => {
        autoSwitchEnabled = false
        expect(await stillCurrent()).toBe(false)
      }
    )
    expect(calls).toHaveLength(4)
    const destRoot = await mkdtemp(join(tmpdir(), 'orca-dest-nonsub-'))
    try {
      await writeFile(
        join(destRoot, 'settings.json'),
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4000' } })
      )
      autoSwitchEnabled = true
      attemptedCuts.clear()
      hostSnapshot.accounts = [
        hostSnapshot.accounts[0],
        summaryAccount('acct-b', 'b@example.test', destRoot)
      ]
      saved[1] = savedAccount('acct-b', 'b@example.test', destRoot)
      await runFollow(true, true)
      expect(calls).toHaveLength(4)
    } finally {
      await rm(destRoot, { recursive: true, force: true })
    }
  })

  it('holds an active worker Dispatch by exact handle and returns false from rebindAndRelease on failure', () => {
    const holds = new Map<
      string,
      { dispatchId: string; handle: string; fail: (() => void) | null }
    >()
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test stub only exercises getActiveDispatchForTerminal on the hold path
    const fakeDb = {
      getActiveDispatchForTerminal: (handle: string) =>
        handle === 'term_old' ? { id: 'ctx_worker_1' } : undefined
    } as unknown as OrchestrationDb
    const hold = holdWorkerDispatchForPaneRestart({
      db: fakeDb,
      handleByPtyId: new Map([['pty-worker', 'term_old']]),
      getAuthority: () => null,
      getPaneKey: () => null,
      getInc: () => null,
      holds,
      ptyId: 'pty-worker',
      ownPaneKey: 'tab-1:leaf-1'
    })
    expect(holds.get('pty-worker')).toMatchObject({
      dispatchId: 'ctx_worker_1',
      handle: 'term_old'
    })
    let failed = false
    holds.get('pty-worker')!.fail = () => {
      failed = true
    }
    expect(hold.rebindAndRelease('pty-new', 'term_new')).toBe(false)
    expect(holds.has('pty-worker')).toBe(false)
    expect(failed).toBe(true)
  })
})
