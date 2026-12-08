import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type * as managed from '../../../../shared/agent-accounts/managed-account-types'
import type { ClaudeHostFolders } from '../../../../shared/agent-accounts/claude/claude-pane-account-folder'
import { testOrcaSessionId } from '../../../../shared/agent-session/identity/orca-session-address-test-fixture'
import type { AgentStatusIpcPayload } from '../../../../shared/agent-status/contracts/agent-status-ipc-payload'
import { buildAgentResumeStartupPlan } from '../../../../shared/agent-launch/startup/tui-agent-resume-startup'
import { getDefaultSettings } from '../../../../shared/orca-profiles/constants'
import { NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE } from '../../../../shared/native-chat/transcript/continuation/native-chat-usage-limit-cut'
import { installClaudeProfileRouter } from '../../../claude-accounts/profiles/routing/claude-profile-installed-router'
import * as routerMod from '../../../claude-accounts/profiles/routing/claude-profile-router'
import { claudeStateFile } from '../../../claude-accounts/sign-in/claude-account-folder'
import { hasClaudeNonSubscriptionSettingsEnv } from '../../../providers/accounts/account-recovery-history'
import * as autoSw from '../../../providers/accounts/automatic-account-switch'
import * as cutsMod from './terminal-usage-limit-cuts'
import * as followMod from './claude-limited-pane-follow'
import * as rebindMod from '../../session-lifecycle/projection/restart-agent-pane-worker-rebind'
import { OrchestrationDb } from '../../orchestration/db/orchestration-db'
import { rebindRestartedWorkerTerminal } from '../../orchestration/db/worker-dispatch/worker-restart-resume'
const NOW = Date.parse('2026-12-07T18:00:00.000Z')
const STOP_AT = NOW - 5_000
const ptyRecord = (overrides: Partial<cutsMod.ClaudeTerminalCutCandidate['pty']> = {}) => ({
  ptyId: 'pty-1',
  worktreeId: 'wt-1',
  connectionId: null,
  connected: true,
  incarnationId: 'inc-1',
  isWsl: false,
  ...overrides
})
const testSettings = (o: Partial<autoSw.AccountSwitchSettings> = {}) => ({
  ...getDefaultSettings('/tmp/orca-test'),
  automaticAccountSwitching: true,
  ...o
})
const savedAccount = (
  id: string,
  email: string,
  managedAuthPath: string
): managed.ClaudeManagedAccount => ({
  id,
  email,
  authMethod: 'subscription-oauth',
  managedAuthPath,
  createdAt: NOW - 60_000,
  lastAuthenticatedAt: NOW - 60_000,
  updatedAt: NOW - 60_000
})
const claudeRow = (o: {
  message?: string
  sessionId?: string
  transcriptPath?: string
  executionHost?: 'shared'
  providerSessionOnly?: boolean
}): AgentStatusIpcPayload => ({
  agentType: 'claude',
  state: 'done',
  prompt: '',
  paneKey: 'tab-1:leaf-1',
  connectionId: null,
  receivedAt: STOP_AT,
  stateStartedAt: STOP_AT,
  ...(o.executionHost ? { executionHost: o.executionHost } : {}),
  ...(o.providerSessionOnly ? { providerSessionOnly: true } : {}),
  providerSession: {
    key: 'session_id',
    id: o.sessionId ?? 'sess-1',
    ...(o.transcriptPath ? { transcriptPath: o.transcriptPath } : {})
  },
  mainAgent: {
    state: 'done',
    stateStartedAt: STOP_AT,
    outcome: 'failure',
    failure: {
      error: 'rate_limit',
      message: o.message ?? "You've hit your limit · resets 11pm (UTC)"
    }
  }
})
const paneCandidate = (
  ptyId: string,
  paneKey: string,
  sessionId: string,
  transcriptPath: string,
  extra: Parameters<typeof claudeRow>[0] & { isWsl?: boolean; heldByAgentTeams?: boolean } = {}
): cutsMod.ClaudeTerminalCutCandidate => ({
  pty: ptyRecord({ ptyId, ...(extra.isWsl ? { isWsl: true } : {}) }),
  paneKey,
  row: claudeRow({ sessionId, transcriptPath, ...extra }),
  session: { key: 'session_id', id: sessionId, transcriptPath },
  heldByAgentTeams: extra.heldByAgentTeams ?? false
})
const acctA = '/tmp/orca-test/claude-a'
const acctB = '/tmp/orca-test/claude-b'
const defaultSaved = (a = acctA, b = acctB) => [
  savedAccount('acct-a', 'acct-a@example.test', a),
  savedAccount('acct-b', 'acct-b@example.test', b)
]
const defaultHost = (
  a = acctA,
  b = acctB,
  sys = '/tmp/orca-test/system-default'
): ClaudeHostFolders => ({
  accounts: defaultSaved(a, b).map((c) => ({ ...c, home: c.managedAuthPath })),
  systemDefaultHome: sys
})
const collectLinux = (
  p: cutsMod.ClaudeTerminalCutCandidate[],
  s = defaultSaved(),
  h = defaultHost()
) => cutsMod.collectClaudeTerminalUsageLimitCuts(p, s, h, () => false, 'linux')
describe('terminal-usage-limit-cuts', () => {
  it('derives a Claude terminal cut from a StopFailure hook row and rejects pooled, own-folder, WSL, Agent Teams, and shared panes', () => {
    const transcriptA = `${acctA}/projects/repo/sess-1.jsonl`
    const validPane = paneCandidate('pty-valid', 'tab-1:leaf-1', 'sess-1', transcriptA)
    const cuts = collectLinux([
      validPane,
      paneCandidate('pty-pooled', 't:2', 's-p', `${acctA}/projects/repo/p.jsonl`, {
        message: 'All available accounts have exhausted a shared session or weekly usage limit.'
      }),
      paneCandidate('pty-own', 't:3', 's-o', '/tmp/custom/projects/repo/o.jsonl'),
      paneCandidate('pty-wsl', 't:4', 's-w', transcriptA, { isWsl: true }),
      paneCandidate('pty-team', 't:5', 's-t', `${acctA}/projects/repo/t.jsonl`, {
        heldByAgentTeams: true
      }),
      paneCandidate('pty-tmux', 't:6', 's-x', `${acctA}/projects/repo/x.jsonl`, {
        executionHost: 'shared'
      }),
      paneCandidate('pty-idonly', 't:7', 's-i', `${acctA}/projects/repo/i.jsonl`, {
        providerSessionOnly: true
      })
    ])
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
    expect([
      cutsMod.isClaudeTerminalUsageLimitCutCurrent(cuts[0], validPane, () => false),
      cutsMod.isClaudeTerminalUsageLimitCutCurrent(
        cuts[0],
        { ...validPane, pty: ptyRecord({ ptyId: 'pty-valid', incarnationId: 'inc-2' }) },
        () => false
      ),
      cutsMod.isClaudeTerminalUsageLimitCutCurrent(cuts[0], validPane, () => true)
    ]).toEqual([true, false, false])
    expect(
      collectLinux([
        validPane,
        { ...validPane, pty: ptyRecord({ ptyId: 'pty-dup' }), paneKey: 't:l2' }
      ])
    ).toHaveLength(0)
    const plan = buildAgentResumeStartupPlan({
      agent: 'claude',
      providerSession: { key: 'session_id', id: 'sess-123' },
      cmdOverrides: {},
      platform: 'linux',
      shell: 'posix',
      prompt: NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE
    })
    expect(plan?.launchCommand).toMatch(
      new RegExp(`--resume.*sess-123.*${NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE.slice(0, 12)}`)
    )
    expect(JSON.stringify(plan?.launchConfig)).not.toContain(
      NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE
    )
  })
  it('switches host from A to B for a seeded terminal cut and blocks on API-key env or settings.json env', async () => {
    const root = await mkdtemp(join(tmpdir(), 'orca-term-switch-'))
    let settings = testSettings({
      activeClaudeManagedAccountId: 'acct-a',
      activeClaudeManagedAccountIdsByRuntime: { host: 'acct-a', wsl: {} }
    })
    const router = new routerMod.ClaudeProfileRouter({
      getSettings: () => settings,
      dataRoot: root,
      userHome: root,
      env: {}
    })
    const systemHome = router.systemDefaultHome()
    const [homeA, homeB] = [router.accountHome('acct-a'), router.accountHome('acct-b')]
    const projects = join(systemHome, 'projects')
    await Promise.all(
      [homeA, homeB, join(projects, 'repo')].map((d) => mkdir(d, { recursive: true }))
    )
    await Promise.all([homeA, homeB].map((d) => symlink(projects, join(d, 'projects'), 'junction')))
    const transcriptA = join(homeA, 'projects', 'repo', 'sess-term.jsonl')
    await writeFile(transcriptA, '')
    await Promise.all(
      (
        [
          ['acct-a', homeA],
          ['acct-b', homeB]
        ] as const
      ).flatMap(([id, dir]) => [
        writeFile(
          claudeStateFile(dir, root),
          JSON.stringify({ oauthAccount: { emailAddress: `${id}@example.test` } })
        ),
        writeFile(
          join(dir, '.credentials.json'),
          JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-token' } })
        )
      ])
    )
    installClaudeProfileRouter(router)
    try {
      const saved = defaultSaved(homeA, homeB)
      settings = { ...settings, claudeManagedAccounts: saved }
      const cuts = collectLinux(
        [paneCandidate('pty-term', 'tab-1:leaf-1', 'sess-term', transcriptA)],
        saved,
        defaultHost(homeA, homeB, systemHome)
      )
      expect(cuts).toHaveLength(1)
      const runSwitch = (launchEnv: NodeJS.ProcessEnv = {}) => {
        const selected: string[] = []
        return autoSw
          .switchAccountAfterLimit(
            { provider: 'claude', cuts, isCurrent: () => true, commitAtCut: (_cut, run) => run() },
            {
              lane: autoSw.MANAGED_ACCOUNT_LANES.claude,
              settings: () => settings,
              saveState: (patch) => void (settings = { ...settings, ...patch }),
              rateLimits: null,
              launchEnv: () => launchEnv,
              launchHome: async () => ({ variable: 'CLAUDE_CONFIG_DIR', path: homeA }),
              transcript: async (cut) => cut.subject.transcriptPath,
              canPrepare: () => true,
              select: async (id, beforeCommit) => (
                beforeCommit(() => true),
                selected.push(id),
                { activeAccountId: id }
              ),
              now: () => NOW
            }
          )
          .then((result) => ({ result, selected }))
      }
      await expect(runSwitch({ ANTHROPIC_API_KEY: 'sk-test' })).resolves.toEqual({
        result: undefined,
        selected: []
      })
      await writeFile(
        join(homeA, 'settings.json'),
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4000' } })
      )
      expect(await hasClaudeNonSubscriptionSettingsEnv(homeA)).toBe(true)
      await expect(runSwitch()).resolves.toEqual({ result: undefined, selected: [] })
      await writeFile(join(homeA, 'settings.json'), JSON.stringify({ env: {} }))
      expect(await hasClaudeNonSubscriptionSettingsEnv(homeA)).toBe(false)
      expect(await runSwitch()).toMatchObject({
        selected: ['acct-b'],
        result: { movedTo: 'acct-b@example.test' }
      })
    } finally {
      installClaudeProfileRouter(undefined)
      await rm(root, { recursive: true, force: true })
    }
  })
  it('restarts a limited Claude pane after switch with optional continue prompt and never retries a failed cut', async () => {
    const transcriptA = `${acctA}/projects/repo/sess-follow.jsonl`
    const saved = defaultSaved()
    const snap: managed.ClaudeRateLimitAccountsState = {
      activeAccountId: 'acct-b',
      ...defaultHost()
    }
    const cand = paneCandidate('pty-limit', 'tab-1:leaf-1', 'sess-follow', transcriptA)
    const cuts = collectLinux([cand], saved, snap)
    const calls: { ptyId: string; prompt?: string }[] = []
    const attemptedCuts = new Set<string>()
    const restartingPanes = new Set<string>()
    const restartedPanes = new Map()
    let [selectionEpoch, autoSwitchEnabled, snapReads, alive] = [1, true, 0, true]
    const runFollow = (
      continueAfterLimit: boolean,
      ok = true,
      bumpEpoch = false,
      batch = cuts,
      onRestart?: (stillCurrent: () => Promise<boolean>) => Promise<void>
    ) =>
      followMod.followLimitedClaudePanesWithHost(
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
          getClaudeAccountsSnapshot: () => ((snapReads += 1), snap),
          getClaudeConfigDirectory: () => null,
          getSelectionEpoch: () => selectionEpoch,
          attemptedCuts,
          restartingPanes,
          restartedPanes,
          getCandidate: () => cand,
          isClaudeForeground: async () => true,
          restartInPlace: async (ptyId, session, stillCurrent) => {
            calls.push({ ptyId, prompt: session.prompt })
            if (onRestart) {
              await onRestart(stillCurrent)
              return { ok: false, reason: 'stale' }
            }
            expect(await stillCurrent()).toBe(true)
            selectionEpoch += Number(bumpEpoch)
            return ok ? { ok: true, ptyId: 'pty-new' } : { ok: false, reason: 'create_failed' }
          }
        },
        NOW,
        () => alive
      )
    await runFollow(true, true)
    expect([calls[0], restartedPanes.get('pty-new'), attemptedCuts.size]).toEqual([
      { ptyId: 'pty-limit', prompt: NATIVE_CHAT_USAGE_LIMIT_CONTINUE_MESSAGE },
      expect.objectContaining({ accountId: 'acct-b' }),
      0
    ])
    await runFollow(true, true, true)
    expect(restartedPanes.get('pty-new')).toMatchObject({ accountId: undefined })
    await runFollow(false, false)
    expect([calls[2], attemptedCuts.size]).toEqual([{ ptyId: 'pty-limit', prompt: undefined }, 1])
    await runFollow(false, false)
    expect(calls).toHaveLength(3)
    attemptedCuts.clear()
    const batch = [cuts[0], { ...cuts[0], id: 'terminal:wt-1:tab-2:leaf-2' }]
    await runFollow(false, false, false, batch, async (still) => {
      autoSwitchEnabled = false
      expect(await still()).toBe(false)
    })
    expect(calls).toHaveLength(4)
    autoSwitchEnabled = true
    attemptedCuts.clear()
    await runFollow(false, false, false, batch, async (still) => {
      const pending = still()
      alive = await ((alive = false), pending)
    })
    expect([alive, calls.length]).toEqual([false, 5])
    alive = true
    const batch100 = Array.from({ length: 100 }, (_, i) => ({
      ...cuts[0],
      id: `terminal:wt-1:tab-${i}:leaf-1`,
      pane: { ...cuts[0].pane!, paneKey: `tab-${i}:leaf-1` }
    }))
    batch100.forEach((c) => attemptedCuts.add(autoSw.automaticSwitchCutIdentity(c.id, c.cut)))
    snapReads = 0
    await runFollow(false, false, false, batch100)
    expect([snapReads, calls.length]).toEqual([0, 5])
    const destRoot = await mkdtemp(join(tmpdir(), 'orca-dest-nonsub-'))
    try {
      await writeFile(
        join(destRoot, 'settings.json'),
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4000' } })
      )
      attemptedCuts.clear()
      saved[1] = savedAccount('acct-b', 'b@example.test', destRoot)
      snap.accounts = [snap.accounts[0], { ...saved[1], home: destRoot }]
      await runFollow(true, true)
      expect(calls).toHaveLength(5)
    } finally {
      await rm(destRoot, { recursive: true, force: true })
    }
  })
  it('sweeps only limited panes from row mutations and recounts shared-session holders', () => {
    const snap = { activeAccountId: 'acct-b', ...defaultHost() }
    const rows = new Map<string, AgentStatusIpcPayload>()
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: fixture reads only cut-candidate pty fields
    const ptys = new Map(['p1', 'p2'].map((k) => [k, ptyRecord({ ptyId: k }) as never]))
    let [rowScans, snapReads, onMutate] = [0, 0, (k: string): void => void k]
    const bridge = followMod.createClaudeTerminalSwitchBridge({
      getSettings: () => testSettings({ claudeManagedAccounts: defaultSaved() }),
      launchEnv: () => ({}),
      isWorkspaceAsleep: () => false,
      getClaudeAccountsSnapshot: () => ((snapReads += 1), snap),
      getClaudeConfigDirectory: () => null,
      getSelectionEpoch: () => 1,
      restartingPanes: new Set(),
      restartedPanes: new Map(),
      ptysById: ptys,
      handleByPtyId: new Map(),
      claudeAgentTeams: { holdsHandle: () => false },
      paneKeyOfPty: (pty) => pty.ptyId,
      getAgentStatusRowsForPane: (k) => (rows.has(k) ? [rows.get(k)!] : []),
      getAgentProviderSessionRows: () => ((rowScans += 1), [...rows.values()]),
      subscribeAgentStatusRowChanges: (l) => ((onMutate = l), () => {}),
      getPtyRecordForPaneKey: (k) => ptys.get(k) ?? null,
      getAgentRowsForProviderSession: (_, s) =>
        [...rows.values()].filter((r) => r.providerSession?.id === s.id),
      ptyController: null,
      restartInPlace: async () => ({ ok: true, ptyId: 'pty-new' }),
      onClaudeAccountSelected: async () => {}
    })
    const sweep = (n = 1) => Array.from({ length: n }, () => bridge.terminalUsageLimitCuts().length)
    const setRow = (k: string, sessionId: string, limited = false) => {
      const row = claudeRow({ sessionId, transcriptPath: `${acctA}/projects/repo/s.jsonl` })
      rows.set(k, { ...row, paneKey: k, ...(limited ? {} : { mainAgent: undefined }) })
      onMutate(k)
    }
    expect(sweep(30)).toEqual(Array(30).fill(0))
    setRow('p1', 'sess-perf', true)
    setRow('p2', 'sess-perf')
    expect(sweep()).toEqual([0])
    setRow('p2', 'sess-other')
    expect(sweep(30)).toEqual(Array(30).fill(1))
    setRow('p1', 'sess-perf')
    expect([...sweep(), rowScans, snapReads]).toEqual([0, 1, 31])
  })
  it('holds an active worker Dispatch across leaf/pty handles and rebinds retained (--keep-open) resources while keeping them retained', () => {
    const db = new OrchestrationDb(':memory:')
    try {
      const task = db.createTask({ runId: 'run_legacy_local', spec: 'keep-open worker' })
      const dispatchId = db.createStartingWorkerDispatch({
        creator: {
          kind: 'session',
          orcaSessionId: testOrcaSessionId('00000000-0000-0000-0000-000000000001')
        },
        maxDepth: 5,
        taskId: task.id,
        startOptions: { agent: 'claude' }
      }).dispatch.id
      db.db.exec(`
        UPDATE dispatch_contexts SET status='dispatched', assignee_handle='term_leaf', assignee_pane_key='tab-1:leaf-1' WHERE id='${dispatchId}';
        UPDATE worker_dispatches SET state='ready', agent_terminal_handle='term_leaf' WHERE dispatch_id='${dispatchId}';
        INSERT INTO worker_terminal_resources (id,origin_dispatch_id,owner_dispatch_id,terminal_handle,pane_key,process_incarnation,endpoint_incarnation,ownership_state,release_state,retained_reason) VALUES ('res-1','${dispatchId}','${dispatchId}','term_leaf','tab-1:leaf-1','inc-1','inc-1','owned','retained','user_requested');
      `)
      const holds = new Map<string, rebindMod.ReplacedPtyWorkerHold>()
      const hold = rebindMod.holdWorkerDispatchForPaneRestart({
        db,
        handleByPtyId: new Map([['pty-worker', 'term_pty']]),
        getLeafHandle: () => 'term_leaf',
        getAuthority: (h) =>
          h === 'term_new' ? { paneKey: 'tab-1:leaf-1', processIncarnation: 'inc-2' } : null,
        getPaneKey: () => null,
        getInc: () => null,
        holds,
        ptyId: 'pty-worker',
        ownPaneKey: 'tab-1:leaf-1'
      })!
      const held = holds.get('pty-worker')!
      expect([held.dispatchId, held.paneKey, [...held.handles]]).toEqual([
        dispatchId,
        'tab-1:leaf-1',
        ['term_leaf', 'term_pty']
      ])
      expect([hold.rebindAndRelease('pty-new', 'term_new'), holds.has('pty-worker')]).toEqual([
        true,
        false
      ])
      expect(db.getWorkerTerminalResourceByOwner(dispatchId)).toMatchObject({
        terminal_handle: 'term_new',
        process_incarnation: 'inc-2',
        release_state: 'retained'
      })
      db.db.exec(
        "UPDATE worker_terminal_resources SET release_state = 'requested' WHERE id = 'res-1'"
      )
      expect(
        rebindRestartedWorkerTerminal(db, {
          dispatchId,
          handle: 'term_3',
          paneKey: 'tab-1:leaf-1',
          processIncarnation: 'inc-3'
        })
      ).toBe(false)
    } finally {
      db.close()
    }
  })
})
