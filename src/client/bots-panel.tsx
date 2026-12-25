/**
 * The Bots module's own panel: its health board, GitHub App discovery and dismissal, GitHub and forum bots and bindings,
 * and the operator controls. It talks to the Bots management API through its own caller, poll and locale namespace and
 * imports no SuperAgent client module, so it shares no context, copy or state with SuperAgent's panel.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { Context } from '@deepseek-ai/cordis'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SidebarPanelIconOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type { BotsApiResponse, BotsStateView } from '../bots/api.ts'
import type { Health } from '../sources/host.ts'
import STYLES from './client.css?raw'
import { botsCaller, useBotsPoll, type BotsCall, type BotsMessages } from './bots-api.ts'
import { en, zh, type DshBotsKey } from './bots-locales.ts'
import { Button, Dot, Icon, Input, Modal, Switch, Tag, type DotState, type IconName } from './controls.tsx'

export type T = Translate<DshBotsKey>

type BotRow = BotsApiResponse<'GET github-bots'>[number]
type BindingRow = BotsApiResponse<'GET github-issue-bindings'>[number]
type ForumBotRow = BotsApiResponse<'GET forum-bots'>[number]
type ForumBindingRow = BotsApiResponse<'GET forum-posts/:id/bindings'>[number]
type Report = NonNullable<BotsApiResponse<'POST discovery'>['report']>

const NS = 'dshBots'
const PANEL_ID = 'dsh-bots' as MainPanelId
const STATE_DOT: Record<BindingRow['state'], DotState> = { active: 'ongoing', paused: 'warning', stopped: 'idle' }
const HEALTH_DOT: Record<Health['state'], DotState> = { starting: 'ongoing', ready: 'done', paused: 'warning', error: 'error' }

interface BotsContext { t: T; call: BotsCall; notify: (text: string) => void }
const Bots = createContext<BotsContext | undefined>(undefined)
function useBots(): BotsContext {
  const value = useContext(Bots)
  if (!value) throw new Error('dsh-bots page rendered outside its panel')
  return value
}
const errorText = (failure: unknown): string => failure instanceof Error ? failure.message : String(failure)
const messages = (t: T): BotsMessages => ({
  offline: t('offline'), notRunning: t('notRunning'), serverError: status => t('serverError', { status }),
  requestFailed: status => t('requestFailed', { status }),
})

/** Wrap an async action with re-entrancy protection, busy state, an optional reload, and a notice when it fails. */
function useAction<A extends unknown[]>(action: (...args: A) => Promise<unknown>, { reload }: { reload?: () => Promise<unknown> } = {}) {
  const { notify } = useBots()
  const [busy, setBusy] = useState(false)
  const running = useRef(false)
  const run = async (...args: A): Promise<boolean> => {
    if (running.current) return false
    running.current = true
    setBusy(true)
    try { await action(...args); await reload?.(); return true }
    catch (failure) { notify(errorText(failure)); return false }
    finally { running.current = false; setBusy(false) }
  }
  return { run, busy }
}

function Section({ title, count, action, children }: { title: string; count?: number; action?: ReactNode; children: ReactNode }) {
  return <section className="dt-section">
    <h2 className="dt-section-title">
      <span className="dt-section-name">{title}</span>{count !== undefined && <span className="dt-count">{count}</span>}
      {action && <span style={{ marginLeft: 'auto' }}>{action}</span>}
    </h2>
    {children}
  </section>
}
function Hint({ children }: { children: ReactNode }) { return <p className="dt-hint">{children}</p> }
function LabelValue({ label, value }: { label: string; value: ReactNode }) {
  return <span className="dt-lv"><span className="dt-lv-label">{label}</span> <span className="dt-lv-value">{value}</span></span>
}
function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return <div className="dt-field"><span className="dt-field-head">{label}</span>{children}{hint && <Hint>{hint}</Hint>}</div>
}
function LoadState({ error, loading }: { error?: Error | undefined; loading: boolean }) {
  const { t } = useBots()
  if (error) return <p className="dt-error" role="alert">{error.message}</p>
  return loading ? <Hint>{t('loading')}</Hint> : null
}
function ConfirmButton({ label, title, message, onConfirm, icon }: {
  label: string; title: string; message: string; onConfirm: () => Promise<unknown>; icon?: IconName
}) {
  const { t } = useBots()
  const [open, setOpen] = useState(false)
  const confirm = useAction(onConfirm)
  return <>
    <Button variant="outline" size="sm" icon={icon && <Icon name={icon} size={14} />} onClick={() => setOpen(true)}>{label}</Button>
    <Modal open={open} onClose={() => setOpen(false)} title={title} closeLabel={t('close')} description={message}
      footer={<>
        <Button variant="ghost" onClick={() => setOpen(false)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={confirm.busy}
          onClick={() => { void confirm.run().then(done => { if (done) setOpen(false) }) }}>{t('confirm')}</Button>
      </>} />
  </>
}
function Toast({ text, onDone, holdMs = 3000 }: { text: string; onDone: () => void; holdMs?: number }) {
  const done = useRef(onDone)
  done.current = onDone
  useEffect(() => { const timer = setTimeout(() => done.current(), holdMs + 1000); return () => clearTimeout(timer) }, [holdMs])
  return createPortal(<div className="dt-toast" role="status" style={{ ['--dt-toast-hold' as string]: `${holdMs}ms` }}>{text}</div>,
    document.body)
}
/** Write-only App private key: paste it or load a .pem file; nothing reads it back from the server. */
function PrivateKeyField({ value, onChange }: { value: string; onChange: (next: string) => void }) {
  const { t } = useBots()
  return <Field label={t('privateKey')} hint={t('privateKeyHint')}>
    <textarea aria-label={t('privateKey')} className="dt-textarea" rows={4} value={value} onChange={event => onChange(event.target.value)} />
    <input type="file" accept=".pem,application/x-pem-file" aria-label={t('privateKeyFile')}
      onChange={event => { const chosen = event.target.files?.[0]; if (chosen) void chosen.text().then(onChange) }} />
  </Field>
}

function healthName(t: T, name: string): string {
  const key = `health.${name}` as DshBotsKey
  const text = t(key)
  return text === key ? name : text
}
function HealthSection({ health }: { health: Record<string, Health> }) {
  const { t } = useBots()
  const entries = Object.entries(health)
  return <Section title={t('health')} count={entries.length}>
    {entries.length ? <ul className="dt-list">{entries.map(([name, entry]) => <li className="dt-row" key={name}>
      <Dot state={HEALTH_DOT[entry.state]} label={t(`healthState.${entry.state}`)} />
      <div className="dt-row-main">
        <div className="dt-row-title">
          <span className="dt-row-name">{healthName(t, name)}</span>
          <span className="dt-status-text" data-state={HEALTH_DOT[entry.state]}>{t(`healthState.${entry.state}`)}</span>
        </div>
        <div className="dt-row-meta"><span className="dt-mono">{name}</span><span>{entry.detail}</span></div>
      </div>
    </li>)}</ul> : <Hint>{t('healthNone')}</Hint>}
  </Section>
}

function ReportView({ report }: { report: Report }) {
  const { t } = useBots()
  const groups: [string, string[]][] = [[t('discoveryCreated'), report.created], [t('discoveryReconciled'), report.reconciled],
    [t('discoveryMissing'), report.missing], [t('discoverySkipped'), report.skipped], [t('discoveryProblems'), report.problems]]
  return <ul className="dt-list"><li className="dt-row"><div className="dt-row-main">
    <div className="dt-row-meta">
      <LabelValue label={t('discoveryAccount')} value={<span className="dt-mono">{report.account || t('discoveryNone')}</span>} />
    </div>
    {groups.map(([label, values]) => <div className="dt-row-meta" key={label}>
      <LabelValue label={label} value={values.length ? <>{values.map(value => <Tag key={value} tone="neutral">{value}</Tag>)}</>
        : t('discoveryNone')} />
    </div>)}
  </div></li></ul>
}

function DiscoverySection({ state, reload }: { state: BotsStateView; reload: () => Promise<unknown> }) {
  const { t, call } = useBots()
  const [report, setReport] = useState<Report>()
  const run = useAction(async () => {
    const answer = await call('POST discovery')
    setReport(answer.report ?? undefined)
    await reload()
  })
  const restore = useAction(async (login: string) => { await call('POST apps/:login/restore', { login }) }, { reload })
  return <>
    <Section title={t('discovery')}
      action={<Button variant="outline" size="sm" icon={<Icon name="refresh" size={14} />} disabled={run.busy || !state.github.configured}
        onClick={() => { void run.run() }}>{t('discoveryRun')}</Button>}>
      {!state.github.configured && <Hint>{t('githubNotConfigured')}</Hint>}
      {report && <ReportView report={report} />}
    </Section>
    <Section title={t('dismissed')} count={state.dismissed.length}>
      {state.dismissed.length ? <ul className="dt-list">{state.dismissed.map(login => <li className="dt-row" key={login}>
        <Dot state="idle" />
        <div className="dt-row-main">
          <div className="dt-row-title"><span className="dt-row-name dt-mono">{login}</span></div>
          <div className="dt-row-buttons">
            <Button variant="outline" size="sm" icon={<Icon name="refresh" size={14} />} disabled={restore.busy}
              onClick={() => { void restore.run(login) }}>{t('restore')}</Button>
          </div>
        </div>
      </li>)}</ul> : <Hint>{t('dismissedEmpty')}</Hint>}
    </Section>
  </>
}

function BotCard({ bot, reload, onSupply }: { bot: BotRow; reload: () => Promise<unknown>; onSupply: () => void }) {
  const { t, call } = useBots()
  const dismiss = async () => { await call('POST apps/:login/dismiss', { login: bot.appLogin }); await reload() }
  return <li className="dt-row">
    <Dot state={bot.credentialReady ? 'done' : 'warning'} label={t(bot.credentialReady ? 'credentialReady' : 'credentialMissing')} />
    <div className="dt-row-main">
      <div className="dt-row-title">
        <span className="dt-row-name dt-mono">{bot.appLogin}</span>
        {!bot.credentialReady && <Tag tone="warning">{t('credentialMissing')}</Tag>}
      </div>
      <div className="dt-row-meta">
        <LabelValue label={t('appId')} value={bot.appId} />
        <LabelValue label={t('installationId')} value={bot.installationId} />
        <LabelValue label={t('idleSeconds')} value={bot.idleSeconds} />
        <LabelValue label={t('maxRounds')} value={bot.maxRounds} />
      </div>
      <p className="dt-hint dt-clamp">{bot.persona}</p>
      <div className="dt-row-buttons">
        {!bot.credentialReady && <Button variant="outline" size="sm" icon={<Icon name="shield" size={14} />} onClick={onSupply}>
          {t('supplyKey')}</Button>}
        <ConfirmButton label={t('dismiss')} title={t('dismissTitle')} message={t('dismissConfirm')} icon="trash" onConfirm={dismiss} />
      </div>
    </div>
  </li>
}

function CredentialModal({ bot, onClose, reload }: { bot: BotRow; onClose: () => void; reload: () => Promise<unknown> }) {
  const { t, call } = useBots()
  const [privateKey, setPrivateKey] = useState('')
  const submit = useAction(async () => {
    await call('PUT github-bots/:id/credential', { id: bot.id, body: { privateKey } })
    setPrivateKey('')
    await reload()
    onClose()
  })
  return <Modal open onClose={onClose} title={t('supplyKeyTitle')} closeLabel={t('close')}
    footer={<>
      <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
      <Button variant="primary" disabled={submit.busy || !privateKey.trim()} onClick={() => { void submit.run() }}>{t('save')}</Button>
    </>}>
    <div className="dt-form"><PrivateKeyField value={privateKey} onChange={setPrivateKey} /></div>
  </Modal>
}

function CreateBotModal({ onClose, reload }: { onClose: () => void; reload: () => Promise<unknown> }) {
  const { t, call } = useBots()
  const [appLogin, setAppLogin] = useState('')
  const [appId, setAppId] = useState('')
  const [installationId, setInstallationId] = useState('')
  const [persona, setPersona] = useState('')
  const [privateKey, setPrivateKey] = useState('')
  const [idleSeconds, setIdleSeconds] = useState('')
  const [maxRounds, setMaxRounds] = useState('')
  const submit = useAction(async () => {
    await call('POST github-bots', { body: { appLogin, appId, installationId, persona, privateKey,
      ...idleSeconds ? { idleSeconds: Number(idleSeconds) } : {}, ...maxRounds ? { maxRounds: Number(maxRounds) } : {} } })
    await reload()
    onClose()
  })
  return <Modal open onClose={onClose} title={t('createBotTitle')} closeLabel={t('close')}
    footer={<>
      <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
      <Button variant="primary" disabled={submit.busy} onClick={() => { void submit.run() }}>{t('create')}</Button>
    </>}>
    <div className="dt-form">
      <Field label={t('appLogin')} hint={t('appLoginHint')}>
        <Input aria-label={t('appLogin')} value={appLogin} onChange={event => setAppLogin(event.target.value)} />
      </Field>
      <Field label={t('appId')}>
        <Input aria-label={t('appId')} value={appId} onChange={event => setAppId(event.target.value)} />
      </Field>
      <Field label={t('installationId')}>
        <Input aria-label={t('installationId')} value={installationId} onChange={event => setInstallationId(event.target.value)} />
      </Field>
      <Field label={t('persona')} hint={t('personaHint')}>
        <textarea aria-label={t('persona')} className="dt-textarea" rows={3} value={persona}
          onChange={event => setPersona(event.target.value)} />
      </Field>
      <PrivateKeyField value={privateKey} onChange={setPrivateKey} />
      <Field label={t('idleSeconds')} hint={t('overridesHint')}>
        <Input aria-label={t('idleSeconds')} type="number" value={idleSeconds} onChange={event => setIdleSeconds(event.target.value)} />
      </Field>
      <Field label={t('maxRounds')} hint={t('overridesHint')}>
        <Input aria-label={t('maxRounds')} type="number" value={maxRounds} onChange={event => setMaxRounds(event.target.value)} />
      </Field>
    </div>
  </Modal>
}

function CreateBindingModal({ bots, repository, onClose, reload }: { bots: BotRow[]; repository: string; onClose: () => void
  reload: () => Promise<unknown> }) {
  const { t, call } = useBots()
  const [target, setTarget] = useState(repository)
  const [issueNumber, setIssueNumber] = useState('')
  const [actorBotId, setActorBotId] = useState('')
  const [gateBotId, setGateBotId] = useState('')
  const [ownerLogin, setOwnerLogin] = useState('')
  const [idleSeconds, setIdleSeconds] = useState('')
  const [maxRounds, setMaxRounds] = useState('')
  const [issueOpen, setIssueOpen] = useState(true)
  const submit = useAction(async () => {
    await call('POST github-issue-bindings', { body: { repository: target, issueNumber: Number(issueNumber), actorBotId, gateBotId, issueOpen,
      ...ownerLogin ? { ownerLogin } : {}, ...idleSeconds ? { idleSeconds: Number(idleSeconds) } : {},
      ...maxRounds ? { maxRounds: Number(maxRounds) } : {} } })
    await reload()
    onClose()
  })
  const options = bots.map(bot => <option key={bot.id} value={bot.id}>{bot.appLogin}</option>)
  return <Modal open onClose={onClose} title={t('createBindingTitle')} closeLabel={t('close')}
    footer={<>
      <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
      <Button variant="primary" disabled={submit.busy} onClick={() => { void submit.run() }}>{t('create')}</Button>
    </>}>
    <div className="dt-form">
      <Field label={t('repository')}>
        <Input aria-label={t('repository')} value={target} onChange={event => setTarget(event.target.value)} />
      </Field>
      <Field label={t('issueNumber')}>
        <Input aria-label={t('issueNumber')} type="number" value={issueNumber} onChange={event => setIssueNumber(event.target.value)} />
      </Field>
      <Field label={t('actor')}>
        <select aria-label={t('actor')} className="dt-select" value={actorBotId} onChange={event => setActorBotId(event.target.value)}>
          <option value="">{t('selectBot')}</option>{options}
        </select>
      </Field>
      <Field label={t('gate')}>
        <select aria-label={t('gate')} className="dt-select" value={gateBotId} onChange={event => setGateBotId(event.target.value)}>
          <option value="">{t('selectBot')}</option>{options}
        </select>
      </Field>
      <Field label={t('ownerLogin')}>
        <Input aria-label={t('ownerLogin')} value={ownerLogin} onChange={event => setOwnerLogin(event.target.value)} />
      </Field>
      <Field label={t('idleSeconds')} hint={t('overridesHint')}>
        <Input aria-label={t('idleSeconds')} type="number" value={idleSeconds} onChange={event => setIdleSeconds(event.target.value)} />
      </Field>
      <Field label={t('maxRounds')} hint={t('overridesHint')}>
        <Input aria-label={t('maxRounds')} type="number" value={maxRounds} onChange={event => setMaxRounds(event.target.value)} />
      </Field>
      <Field label={t('issueOpen')}>
        <Switch checked={issueOpen} onChange={setIssueOpen} label={t('issueOpen')} />
      </Field>
    </div>
  </Modal>
}

function githubReason(t: T, binding: BindingRow): string | undefined {
  if (binding.state === 'paused' && binding.pauseReason) return t(`pauseReason.${binding.pauseReason}`)
  if (binding.state === 'stopped' && binding.stopReason) return t(`stopReason.${binding.stopReason}`)
  return undefined
}
function BindingCard({ binding, bots, reload }: { binding: BindingRow; bots: BotRow[]; reload: () => Promise<unknown> }) {
  const { t, call } = useBots()
  const login = (id: string) => bots.find(bot => bot.id === id)?.appLogin ?? id
  const pause = useAction(async () => { await call('POST github-issue-bindings/:id/pause', { id: binding.id }) }, { reload })
  const resume = useAction(async () => { await call('POST github-issue-bindings/:id/resume', { id: binding.id }) }, { reload })
  const stop = async () => { await call('POST github-issue-bindings/:id/stop', { id: binding.id }); await reload() }
  const reason = githubReason(t, binding)
  return <li className="dt-row">
    <Dot state={STATE_DOT[binding.state]} label={t(`state.${binding.state}`)} />
    <div className="dt-row-main">
      <div className="dt-row-title">
        <span className="dt-row-name dt-mono">{binding.repository}#{binding.issueNumber}</span>
        <span className="dt-status-text" data-state={STATE_DOT[binding.state]}>{t(`state.${binding.state}`)}</span>
        {reason && <Tag tone="neutral">{reason}</Tag>}
      </div>
      <div className="dt-row-meta">
        <LabelValue label={t('actor')} value={<span className="dt-mono">{login(binding.actorBotId)}</span>} />
        <LabelValue label={t('gate')} value={<span className="dt-mono">{login(binding.gateBotId)}</span>} />
        <LabelValue label={t('rounds', { rounds: binding.rounds, max: binding.maxRounds })} value={t('epoch', { epoch: binding.epoch })} />
        {binding.pendingGateRound !== null && <Tag tone="info">{t('pendingGate')}</Tag>}
        {binding.postingState === 'posting' && <Tag tone="info">{t('posting')}</Tag>}
        {binding.escalationState === 'pending' && <Tag tone="warning">{t('escalationPending')}</Tag>}
      </div>
      {binding.state !== 'stopped' && <div className="dt-row-buttons">
        {binding.state === 'active' && <Button variant="outline" size="sm" icon={<Icon name="pause" size={14} />}
          disabled={pause.busy} onClick={() => { void pause.run() }}>{t('pause')}</Button>}
        {binding.state === 'paused' && <Button variant="outline" size="sm" icon={<Icon name="play" size={14} />}
          disabled={resume.busy} onClick={() => { void resume.run() }}>{t('resume')}</Button>}
        <ConfirmButton label={t('stop')} title={t('stopTitle')} message={t('stopConfirm')} icon="stop" onConfirm={stop} />
      </div>}
    </div>
  </li>
}

function GithubSurface({ repository, reloadState }: { repository: string; reloadState: () => Promise<unknown> }) {
  const { t, call } = useBots()
  const bots = useBotsPoll(() => call('GET github-bots'), [])
  const bindings = useBotsPoll(() => call('GET github-issue-bindings'), [])
  const [botOpen, setBotOpen] = useState(false)
  const [bindingOpen, setBindingOpen] = useState(false)
  const [credentialFor, setCredentialFor] = useState<BotRow>()
  const botList = bots.data ?? []
  // Dismissal and discovery change what the module reports about itself, so the state board is read again with them.
  const reload = useCallback(async () => { await Promise.all([bots.reload(), bindings.reload(), reloadState()]) },
    [bots.reload, bindings.reload, reloadState])
  return <>
    <Section title={t('github')} count={botList.length}
      action={<Button variant="primary" size="sm" icon={<Icon name="plus" size={14} />} onClick={() => setBotOpen(true)}>{t('newBot')}</Button>}>
      <LoadState error={bots.error} loading={!bots.data} />
      {bots.data && (botList.length ? <ul className="dt-list">{botList.map(bot => <BotCard key={bot.id} bot={bot} reload={reload}
        onSupply={() => setCredentialFor(bot)} />)}</ul> : <Hint>{t('githubEmptyBots')}</Hint>)}
    </Section>
    <Section title={t('bindings')} count={bindings.data?.length ?? 0}
      action={<Button variant="primary" size="sm" icon={<Icon name="plus" size={14} />} disabled={!botList.length}
        onClick={() => setBindingOpen(true)}>{t('newBinding')}</Button>}>
      <LoadState error={bindings.error} loading={!bindings.data} />
      {bindings.data && (bindings.data.length ? <ul className="dt-list">{bindings.data.map(binding =>
        <BindingCard key={binding.id} binding={binding} bots={botList} reload={reload} />)}</ul>
        : <Hint>{t('githubEmptyBindings')}</Hint>)}
    </Section>
    {botOpen && <CreateBotModal onClose={() => setBotOpen(false)} reload={reload} />}
    {bindingOpen && <CreateBindingModal bots={botList} repository={repository} onClose={() => setBindingOpen(false)} reload={reload} />}
    {credentialFor && <CredentialModal bot={credentialFor} onClose={() => setCredentialFor(undefined)} reload={reload} />}
  </>
}

function ForumBotCard({ bot, onEdit }: { bot: ForumBotRow; onEdit: () => void }) {
  const { t } = useBots()
  return <li className="dt-row">
    <Dot state="idle" />
    <div className="dt-row-main">
      <div className="dt-row-title"><span className="dt-row-name dt-mono">{bot.user.login}</span>{bot.user.name && <Tag tone="neutral">{bot.user.name}</Tag>}</div>
      <div className="dt-row-meta">
        <LabelValue label={t('forumOwner')} value={<span className="dt-mono">{bot.owner.login}</span>} />
        <LabelValue label={t('idleSeconds')} value={bot.idle_seconds} />
        <LabelValue label={t('maxRounds')} value={bot.max_rounds} />
      </div>
      <p className="dt-hint dt-clamp">{bot.persona}</p>
      <div className="dt-row-buttons">
        <Button variant="outline" size="sm" icon={<Icon name="settings" size={14} />} onClick={onEdit}>{t('forumEdit')}</Button>
      </div>
    </div>
  </li>
}

function ForumBotModal({ bot, onClose, reload }: { bot?: ForumBotRow; onClose: () => void; reload: () => Promise<unknown> }) {
  const { t, call } = useBots()
  const [login, setLogin] = useState(bot?.user.login ?? '')
  const [name, setName] = useState(bot?.user.name ?? '')
  const [persona, setPersona] = useState(bot?.persona ?? '')
  const [idleSeconds, setIdleSeconds] = useState(bot ? String(bot.idle_seconds) : '')
  const [maxRounds, setMaxRounds] = useState(bot ? String(bot.max_rounds) : '')
  const submit = useAction(async () => {
    const limits = { ...idleSeconds ? { idle_seconds: Number(idleSeconds) } : {}, ...maxRounds ? { max_rounds: Number(maxRounds) } : {} }
    if (bot) await call('PATCH forum-bots/:id', { id: String(bot.id), body: { persona, ...limits } })
    else await call('POST forum-bots', { body: { login, ...name ? { name } : {}, persona, ...limits } })
    await reload()
    onClose()
  })
  return <Modal open onClose={onClose} title={t(bot ? 'forumEditBotTitle' : 'forumCreateBotTitle')} closeLabel={t('close')}
    footer={<>
      <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
      <Button variant="primary" disabled={submit.busy} onClick={() => { void submit.run() }}>{bot ? t('save') : t('create')}</Button>
    </>}>
    <div className="dt-form">
      {!bot && <Field label={t('forumLogin')}>
        <Input aria-label={t('forumLogin')} value={login} onChange={event => setLogin(event.target.value)} />
      </Field>}
      {!bot && <Field label={t('forumName')}>
        <Input aria-label={t('forumName')} value={name} onChange={event => setName(event.target.value)} />
      </Field>}
      <Field label={t('persona')} hint={t('personaHint')}>
        <textarea aria-label={t('persona')} className="dt-textarea" rows={3} value={persona}
          onChange={event => setPersona(event.target.value)} />
      </Field>
      <Field label={t('idleSeconds')} hint={bot ? undefined : t('overridesHint')}>
        <Input aria-label={t('idleSeconds')} type="number" value={idleSeconds} onChange={event => setIdleSeconds(event.target.value)} />
      </Field>
      <Field label={t('maxRounds')} hint={bot ? undefined : t('overridesHint')}>
        <Input aria-label={t('maxRounds')} type="number" value={maxRounds} onChange={event => setMaxRounds(event.target.value)} />
      </Field>
    </div>
  </Modal>
}

function forumReason(t: T, binding: ForumBindingRow): string | undefined {
  if (binding.state === 'paused' && binding.pause_reason) return t(`pauseReason.${binding.pause_reason}`)
  if (binding.state === 'stopped' && binding.stop_reason) return t(`stopReason.${binding.stop_reason}`)
  return undefined
}
function ForumBindingCard({ binding, reload }: { binding: ForumBindingRow; reload: () => Promise<unknown> }) {
  const { t, call } = useBots()
  const id = String(binding.id)
  const pause = useAction(async () => { await call('POST forum-bindings/:id/pause', { id }) }, { reload })
  const resume = useAction(async () => { await call('POST forum-bindings/:id/resume', { id }) }, { reload })
  const stop = async () => { await call('POST forum-bindings/:id/stop', { id }); await reload() }
  const reason = forumReason(t, binding)
  return <li className="dt-row">
    <Dot state={STATE_DOT[binding.state]} label={t(`state.${binding.state}`)} />
    <div className="dt-row-main">
      <div className="dt-row-title">
        <span className="dt-row-name">{binding.post.title}</span>
        <span className="dt-status-text" data-state={STATE_DOT[binding.state]}>{t(`state.${binding.state}`)}</span>
        {reason && <Tag tone="neutral">{reason}</Tag>}
      </div>
      <div className="dt-row-meta">
        <LabelValue label={t('actor')} value={<span className="dt-mono">{binding.actor.user.login}</span>} />
        <LabelValue label={t('gate')} value={<span className="dt-mono">{binding.gate.user.login}</span>} />
        <LabelValue label={t('forumOwner')} value={<span className="dt-mono">{binding.owner.login}</span>} />
        <LabelValue label={t('rounds', { rounds: binding.rounds, max: binding.max_rounds })} value={t('epoch', { epoch: binding.epoch })} />
        {binding.pending_gate_round !== null && <Tag tone="info">{t('pendingGate')}</Tag>}
      </div>
      {binding.state !== 'stopped' && <div className="dt-row-buttons">
        {binding.state === 'active' && <Button variant="outline" size="sm" icon={<Icon name="pause" size={14} />}
          disabled={pause.busy} onClick={() => { void pause.run() }}>{t('pause')}</Button>}
        {binding.state === 'paused' && <Button variant="outline" size="sm" icon={<Icon name="play" size={14} />}
          disabled={resume.busy} onClick={() => { void resume.run() }}>{t('resume')}</Button>}
        <ConfirmButton label={t('stop')} title={t('stopTitle')} message={t('stopConfirm')} icon="stop" onConfirm={stop} />
      </div>}
    </div>
  </li>
}

function ForumBindingModal({ postId, bots, onClose, reload }: { postId: number; bots: ForumBotRow[]; onClose: () => void
  reload: () => Promise<unknown> }) {
  const { t, call } = useBots()
  const [actorBotId, setActorBotId] = useState('')
  const [gateBotId, setGateBotId] = useState('')
  const [idleSeconds, setIdleSeconds] = useState('')
  const [maxRounds, setMaxRounds] = useState('')
  const submit = useAction(async () => {
    await call('POST forum-posts/:id/bindings', { id: String(postId), body: { actor_bot_id: Number(actorBotId),
      gate_bot_id: Number(gateBotId), ...idleSeconds ? { idle_seconds: Number(idleSeconds) } : {},
      ...maxRounds ? { max_rounds: Number(maxRounds) } : {} } })
    await reload()
    onClose()
  })
  const options = bots.map(bot => <option key={bot.id} value={String(bot.id)}>{bot.user.login}</option>)
  return <Modal open onClose={onClose} title={t('forumCreateBindingTitle')} closeLabel={t('close')}
    footer={<>
      <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
      <Button variant="primary" disabled={submit.busy} onClick={() => { void submit.run() }}>{t('create')}</Button>
    </>}>
    <div className="dt-form">
      <Field label={t('actor')}>
        <select aria-label={t('actor')} className="dt-select" value={actorBotId} onChange={event => setActorBotId(event.target.value)}>
          <option value="">{t('selectBot')}</option>{options}
        </select>
      </Field>
      <Field label={t('gate')}>
        <select aria-label={t('gate')} className="dt-select" value={gateBotId} onChange={event => setGateBotId(event.target.value)}>
          <option value="">{t('selectBot')}</option>{options}
        </select>
      </Field>
      <Field label={t('idleSeconds')} hint={t('overridesHint')}>
        <Input aria-label={t('idleSeconds')} type="number" value={idleSeconds} onChange={event => setIdleSeconds(event.target.value)} />
      </Field>
      <Field label={t('maxRounds')} hint={t('overridesHint')}>
        <Input aria-label={t('maxRounds')} type="number" value={maxRounds} onChange={event => setMaxRounds(event.target.value)} />
      </Field>
    </div>
  </Modal>
}

function ForumPostBindings({ postId, bots }: { postId: number; bots: ForumBotRow[] }) {
  const { t, call } = useBots()
  const bindings = useBotsPoll(() => call('GET forum-posts/:id/bindings', { id: String(postId) }), [postId])
  const [open, setOpen] = useState(false)
  return <>
    <LoadState error={bindings.error} loading={!bindings.data} />
    {bindings.data && (bindings.data.length ? <ul className="dt-list">{bindings.data.map(binding =>
      <ForumBindingCard key={binding.id} binding={binding} reload={bindings.reload} />)}</ul> : <Hint>{t('forumEmptyBindings')}</Hint>)}
    <div className="dt-row-buttons">
      <Button variant="primary" size="sm" icon={<Icon name="plus" size={14} />} disabled={bots.length < 2}
        onClick={() => setOpen(true)}>{t('forumNewBinding')}</Button>
    </div>
    {open && <ForumBindingModal postId={postId} bots={bots} onClose={() => setOpen(false)} reload={bindings.reload} />}
  </>
}

function ForumSurface() {
  const { t, call } = useBots()
  const bots = useBotsPoll(() => call('GET forum-bots'), [])
  const [postId, setPostId] = useState('')
  const [botOpen, setBotOpen] = useState(false)
  const [editing, setEditing] = useState<ForumBotRow>()
  const botList = bots.data ?? []
  const id = /^\d+$/.test(postId.trim()) ? Number(postId.trim()) : undefined
  return <>
    <Section title={t('forum')} count={botList.length}
      action={<Button variant="primary" size="sm" icon={<Icon name="plus" size={14} />} onClick={() => setBotOpen(true)}>
        {t('forumNewBot')}</Button>}>
      <LoadState error={bots.error} loading={!bots.data} />
      {bots.data && (botList.length ? <ul className="dt-list">{botList.map(bot => <ForumBotCard key={bot.id} bot={bot}
        onEdit={() => setEditing(bot)} />)}</ul> : <Hint>{t('forumEmptyBots')}</Hint>)}
    </Section>
    <Section title={t('forumBindings')}>
      <Field label={t('forumPostId')} hint={t('forumPostIdHint')}>
        <Input aria-label={t('forumPostId')} value={postId} onChange={event => setPostId(event.target.value)} />
      </Field>
      {id !== undefined && <ForumPostBindings postId={id} bots={botList} />}
    </Section>
    {botOpen && <ForumBotModal onClose={() => setBotOpen(false)} reload={bots.reload} />}
    {editing && <ForumBotModal bot={editing} onClose={() => setEditing(undefined)} reload={bots.reload} />}
  </>
}

/** The Bots panel: what the module reports about itself, and the operator's controls over its two surfaces. */
export function BotsPanel({ t }: { t: T }) {
  // Read the current translator via ref so locale changes do not recreate `call` and restart polling.
  const copy = useRef(t)
  copy.current = t
  const call = useMemo(() => botsCaller(() => messages(copy.current)), [])
  const [toast, setToast] = useState<{ text: string; id: number }>()
  const notify = useCallback((text: string) => setToast({ text, id: Date.now() }), [])
  const state = useBotsPoll(() => call('GET state'), [call])
  const context = useMemo(() => ({ t, call, notify }), [t, call, notify])
  return <Bots.Provider value={context}>
    <style>{STYLES}</style>
    <div className="dt-page"><div className="dt-column">
      <header className="dt-head"><div className="dt-head-title"><h1 className="dt-title">{t('title')}</h1></div></header>
      <main className="dt-main">
        <Hint>{t('intro')}</Hint>
        {state.error ? <p className="dt-error" role="alert">{state.error.message}</p> : !state.data ? <Hint>{t('loading')}</Hint> : <>
          <HealthSection health={state.data.health} />
          <DiscoverySection state={state.data} reload={state.reload} />
          {state.data.github.configured ? <GithubSurface repository={state.data.github.repository} reloadState={state.reload} />
            : <Section title={t('github')}><Hint>{t('githubNotConfigured')}</Hint></Section>}
          {state.data.forum.configured ? <ForumSurface />
            : <Section title={t('forum')}><Hint>{t('forumNotConfigured')}</Hint></Section>}
        </>}
      </main>
    </div></div>
    {toast && <Toast key={toast.id} text={toast.text} onDone={() => setToast(undefined)} />}
  </Bots.Provider>
}

function BotIcon({ size }: SidebarPanelIconOwnerProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round"
    strokeLinejoin="round" aria-hidden>
    <rect x="4.5" y="8" width="15" height="10.5" rx="3" /><path d="M12 8V4.5M9.5 4.5h5M9.25 12.75v1.5M14.75 12.75v1.5" />
  </svg>
}

/** Registers the Bots panel's own locale namespace, main panel and sidebar entry beside SuperAgent's on the shared client context. */
export function registerBotsPanel(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-bots: dictionaries')
  const t = ctx.locale.bind(NS)
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS, inject: () => ({}) },
    (props: { t: T }) => <BotsPanel t={props.t} />))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 11, label: () => t('panel'),
    locale: NS }, BotIcon))
}
