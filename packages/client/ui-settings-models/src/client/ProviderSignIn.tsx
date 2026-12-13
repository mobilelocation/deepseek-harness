/** Provider OAuth interaction. Only notices and question answers cross the browser transport. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ProviderAuthorizationFrame, ProviderAuthorizationInfo, ProviderAuthorizationPrompt } from '@deepseek-ai/dsh-api-remotes/client'
import type { ModelsAuthorizationOperations } from './operations.ts'
import type { ModelsKey } from './locales.ts'
import styles from './ModelsSection.module.css'

interface SignInProps {
  provider: string
  info: ProviderAuthorizationInfo | 'failed'
  operations: ModelsAuthorizationOperations
  t: (key: ModelsKey) => string
  disabled: boolean
  onBusyChange: (busy: boolean) => void
}

/**
 * Render the provider's registered sign-in flow without retaining credentials or answers.
 * @param props - route identity, Host callbacks, and editor interaction state.
 * @returns sign-in controls and progress; unsupported providers render nothing.
 */
export function ProviderSignIn({ provider, info: source, operations, t, disabled, onBusyChange }: SignInProps): ReactNode {
  const [retried, setRetried] = useState<{ source: SignInProps['info']; value: SignInProps['info'] }>()
  const info = retried?.source === source ? retried.value : source
  const [phase, setPhase] = useState<'idle' | 'running' | 'authorized' | 'cancelled' | 'failed'>('idle')
  const [update, setUpdate] = useState<Extract<ProviderAuthorizationFrame, { type: 'update' }>>()
  const attempt = useRef<AbortController | undefined>(undefined)
  const generation = useRef(0)
  useEffect(() => {
    return () => {
      generation.current++
      attempt.current?.abort()
    }
  }, [provider, operations])

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const value = await operations.describeAuthorization(provider)
      setRetried({ source, value: value ?? 'failed' })
    } catch (_error) {
      // Status reads fail independently of settings edits and disclose no transport diagnostics.
      setRetried({ source, value: 'failed' })
    }
  }, [operations, provider, source])

  const begin = useCallback(async (): Promise<void> => {
    if (attempt.current !== undefined) return
    const controller = new AbortController()
    const started = generation.current
    attempt.current = controller
    setPhase('running')
    setUpdate(undefined)
    onBusyChange(true)
    let settled = false
    try {
      for await (const frame of operations.authorize(provider, controller.signal)) {
        if (generation.current !== started) return
        if (frame.type === 'update') setUpdate(frame)
        else {
          settled = true
          setPhase(frame.status)
          setUpdate(undefined)
        }
      }
      if (!settled && generation.current === started) setPhase(controller.signal.aborted ? 'cancelled' : 'failed')
    } catch (_error) {
      // Host diagnostics and carrier errors may contain provider text; this interaction owns localized recovery.
      if (generation.current === started) setPhase(controller.signal.aborted ? 'cancelled' : 'failed')
    } finally {
      attempt.current = undefined
      if (generation.current === started) setUpdate(undefined)
      onBusyChange(false)
    }
  }, [operations, provider, onBusyChange])
  const reload = useCallback((): void => { void refresh() }, [refresh])
  const start = useCallback((): void => { void begin() }, [begin])
  const cancel = useCallback((): void => { attempt.current?.abort() }, [])

  if (info === 'failed') return <div className={styles['field']}>
    <p role="alert" className={styles['error']}>{t('oauthReadFailed')}</p>
    <Button onClick={reload}>{t('retry')}</Button>
  </div>
  if (!info.available) return null
  const running = phase === 'running'
  let signInLabel = t('oauthSignIn')
  if (info.configured || phase === 'authorized') signInLabel = t('oauthSignInAgain')
  const busyElsewhere = info.inFlight && phase === 'idle'
  return <div className={styles['field']}>
    <span className={styles['fieldLabel']}>{t('oauthTitle')}</span>
    <div role="status" aria-live="polite">
      {(phase === 'authorized' || (phase === 'idle' && info.configured)) && <p className={styles['savedNotice']}>{t('oauthSignedIn')}</p>}
      {phase === 'cancelled' && <p className={styles['advancedHint']}>{t('oauthCancelled')}</p>}
      {running && <p className={styles['advancedHint']}>{t('oauthWaiting')}</p>}
      {update?.notice !== undefined && <div>
        <p>{update.notice.message}</p>
        {update.notice.code !== undefined && <p><code>{update.notice.code}</code></p>}
        {update.notice.url !== undefined && <a href={update.notice.url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{t('oauthOpenPage')}</a>}
      </div>}
    </div>
    {phase === 'failed' && <p role="alert" className={styles['error']}>{t('oauthFailed')}</p>}
    {running && update?.prompt !== undefined && <Question key={update.prompt.id} prompt={update.prompt} operations={operations} t={t} />}
    {running
      ? <Button onClick={cancel}>{t('oauthCancel')}</Button>
      : <Button disabled={disabled || busyElsewhere} onClick={start}>{signInLabel}</Button>}
    {!running && busyElsewhere && <div><p className={styles['advancedHint']}>{t('oauthBusy')}</p>
      <Button onClick={reload}>{t('retry')}</Button></div>}
  </div>
}

function Question({ prompt, operations, t }: {
  prompt: ProviderAuthorizationPrompt
  operations: ModelsAuthorizationOperations
  t: (key: ModelsKey) => string
}): ReactNode {
  const [answer, setAnswer] = useState(prompt.kind === 'select' ? prompt.options[0]?.id ?? '' : '')
  const [sent, setSent] = useState(false)
  const [failed, setFailed] = useState(false)
  const submit = async (): Promise<void> => {
    setSent(true)
    const value = answer
    if (prompt.kind !== 'select') setAnswer('')
    try {
      if (!await operations.answerAuthorization(prompt.id, value)) { setFailed(true); setSent(false) }
    } catch (_error) {
      // Never retain an answer or render a transport diagnostic after submission.
      setFailed(true); setSent(false)
    }
  }
  const inputType = prompt.kind === 'secret' ? 'password' : 'text'
  return <form onSubmit={(event) => { event.preventDefault(); void submit() }} className={styles['field']}>
    <label className={styles['field']}>
      <span className={styles['fieldLabel']}>{prompt.message}</span>
      {prompt.kind === 'select'
        ? <select className={`${styles['input']} ${styles['selectInput']}`} value={answer} disabled={sent} onChange={(event) => { setAnswer(event.target.value) }}>
          {prompt.options.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
        </select>
        : <input className={styles['input']} type={inputType} autoComplete="off" value={answer} placeholder={prompt.placeholder} disabled={sent} onChange={(event) => { setAnswer(event.target.value) }} />}
    </label>
    {failed && <p role="alert" className={styles['error']}>{t('oauthAnswerFailed')}</p>}
    <Button type="submit" disabled={sent}>{t('oauthContinue')}</Button>
  </form>
}
