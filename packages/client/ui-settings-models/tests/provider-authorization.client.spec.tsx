// @vitest-environment jsdom
/** Provider sign-in interaction with no real provider or credential. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ProviderAuthorizationFrame } from '@deepseek-ai/dsh-api-remotes/client'
import { ProviderSignIn } from '../src/client/ProviderSignIn.tsx'
import { en, zh } from '../src/client/locales.ts'
import type { ModelsAuthorizationOperations } from '../src/client/operations.ts'

const INFO = { available: true, configured: false, inFlight: false }

function operationsWith(overrides: Partial<ModelsAuthorizationOperations> = {}): ModelsAuthorizationOperations {
  return {
    describeAuthorization: async () => INFO,
    async *authorize() { yield { type: 'settled', status: 'authorized' } },
    answerAuthorization: async () => true,
    ...overrides,
  }
}

// The stream is scripted at the Host-operation callback; rendering and cancellation are real.
afterEach(cleanup)

it('shows device instructions, cancels the caller lifetime, and retains a retry action', async () => {
  const lifetime = Promise.withResolvers<AbortSignal>()
  const busy = vi.fn()
  render(<ProviderSignIn provider="github-copilot" info={INFO} t={key => en[key]} disabled={false} onBusyChange={busy}
    operations={{
      describeAuthorization: async () => ({ available: true, configured: false, inFlight: false }),
      async *authorize(_provider, signal) {
        lifetime.resolve(signal)
        yield { type: 'update', notice: { message: 'GitHub device login', url: 'https://github.com/login/device', code: 'ABCD-EFGH' } }
        await new Promise<void>((resolve) =>{  signal.addEventListener('abort', () =>{  resolve() }, { once: true }) })
        yield { type: 'settled', status: 'cancelled' }
      },
      answerAuthorization: async () => true,
    }} />)
  fireEvent.click(await screen.findByRole('button', { name: en.oauthSignIn }))
  expect(await screen.findByText('ABCD-EFGH')).toBeTruthy()
  expect(screen.getByRole('link', { name: en.oauthOpenPage }).getAttribute('href')).toBe('https://github.com/login/device')
  fireEvent.click(screen.getByRole('button', { name: en.oauthCancel }))
  expect((await lifetime.promise).aborted).toBe(true)
  expect(await screen.findByRole('button', { name: en.oauthSignIn })).toBeTruthy()
  expect(busy.mock.calls).toEqual([[true], [false]])
})

it('reports a committed sign-in without requiring or returning an API key', async () => {
  render(<ProviderSignIn provider="github-copilot" info={INFO} t={key => en[key]} disabled={false} onBusyChange={() => undefined}
    operations={{
      describeAuthorization: async () => ({ available: true, configured: false, inFlight: false }),
      async *authorize(): AsyncGenerator<ProviderAuthorizationFrame> { yield { type: 'settled', status: 'authorized' } },
      answerAuthorization: async () => true,
    }} />)
  fireEvent.click(await screen.findByRole('button', { name: en.oauthSignIn }))
  expect(await screen.findByText(en.oauthSignedIn)).toBeTruthy()
  expect(screen.queryByLabelText(en.keyInput)).toBeNull()
})

it('aborts the active flow on unmount', async () => {
  let signal: AbortSignal | undefined
  const busy = vi.fn()
  const mounted = render(<ProviderSignIn provider="github-copilot" info={INFO} t={key => en[key]} disabled={false} onBusyChange={busy}
    operations={{
      describeAuthorization: async () => ({ available: true, configured: false, inFlight: false }),
      async *authorize(_provider, lifetime) {
        signal = lifetime
        yield { type: 'update' }
        await new Promise<void>((resolve) =>{  lifetime.addEventListener('abort', () =>{  resolve() }, { once: true }) })
      },
      answerAuthorization: async () => true,
    }} />)
  fireEvent.click(await screen.findByRole('button', { name: en.oauthSignIn }))
  await waitFor(() =>{  expect(signal).toBeDefined() })
  mounted.unmount()
  expect(signal?.aborted).toBe(true)
  await waitFor(() => { expect(busy.mock.calls).toEqual([[true], [false]]) })
})

it.each(['text', 'secret', 'select'] as const)('submits a %s prompt once and clears the typed answer', async (kind) => {
  const submitted = Promise.withResolvers<undefined>()
  const answer = vi.fn(async () => { submitted.resolve(undefined); return true })
  render(<ProviderSignIn provider="github-copilot" info={INFO} t={key => en[key]} disabled={false} onBusyChange={() => undefined}
    operations={{
      describeAuthorization: async () => ({ available: true, configured: false, inFlight: false }),
      async *authorize() {
        if (kind === 'select') {
          yield { type: 'update', prompt: { id: 'question' as never, kind: 'select', message: 'Provider question',
            options: [{ id: 'work', label: 'Work account' }],
          } }
        } else yield { type: 'update', prompt: { id: 'question' as never, kind, message: 'Provider question' } }
        await submitted.promise
        yield { type: 'settled', status: 'authorized' }
      },
      answerAuthorization: answer,
    }} />)
  fireEvent.click(await screen.findByRole('button', { name: en.oauthSignIn }))
  const field = await screen.findByLabelText('Provider question')
  if (kind === 'secret') expect(field.getAttribute('type')).toBe('password')
  if (kind !== 'select') fireEvent.change(field, { target: { value: 'private-answer' } })
  fireEvent.click(screen.getByRole('button', { name: en.oauthContinue }))
  await screen.findByText(en.oauthSignedIn)
  expect(answer).toHaveBeenCalledExactlyOnceWith('question', kind === 'select' ? 'work' : 'private-answer')
  expect(document.body.textContent).not.toContain('private-answer')
})

it('keeps failure recovery localized and does not render transport diagnostics', async () => {
  render(<ProviderSignIn provider="github-copilot" info={INFO} t={key => en[key]} disabled={false} onBusyChange={() => undefined}
    operations={{
      describeAuthorization: async () => ({ available: true, configured: false, inFlight: false }),
      async *authorize(): AsyncGenerator<ProviderAuthorizationFrame> { throw new Error('secret-token') },
      answerAuthorization: async () => true,
    }} />)
  fireEvent.click(await screen.findByRole('button', { name: en.oauthSignIn }))
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', en.oauthFailed)
  expect(document.body.textContent).not.toContain('secret-token')
  expect(screen.getByRole('button', { name: en.oauthSignIn })).toBeTruthy()
})

it('allows retrying a refused select answer without losing its selected account', async () => {
  const answer = vi.fn(async () => false)
  const operations: ModelsAuthorizationOperations = {
    describeAuthorization: async () => INFO,
    async *authorize(_provider, signal) {
      yield { type: 'update', prompt: { id: 'question' as never, kind: 'select', message: 'Account', options: [{ id: 'work', label: 'Work account' }] } }
      await new Promise<void>((resolve) =>{  signal.addEventListener('abort', () =>{  resolve() }, { once: true }) })
    },
    answerAuthorization: answer,
  }
  render(<ProviderSignIn provider="github-copilot" info={INFO} operations={operations} t={key => en[key]}
    disabled={false} onBusyChange={() => undefined} />)
  fireEvent.click(screen.getByRole('button', { name: en.oauthSignIn }))
  const submit = await screen.findByRole('button', { name: en.oauthContinue })
  fireEvent.click(submit)
  await screen.findByText(en.oauthAnswerFailed)
  expect(submit).toHaveProperty('disabled', false)
  fireEvent.click(submit)
  expect(answer).toHaveBeenCalledTimes(2)
})

it('submits the empty enterprise URL Copilot uses for a github.com account', async () => {
  const submitted = Promise.withResolvers<undefined>()
  const answer = vi.fn(async () => { submitted.resolve(undefined); return true })
  render(<ProviderSignIn provider="github-copilot" info={INFO} t={key => en[key]} disabled={false} onBusyChange={() => undefined}
    operations={{
      describeAuthorization: async () => INFO,
      async *authorize() {
        yield { type: 'update', prompt: { id: 'enterprise-url' as never, kind: 'text', message: 'Enterprise URL (leave blank for github.com)' } }
        await submitted.promise
        yield { type: 'settled', status: 'authorized' }
      },
      answerAuthorization: answer,
    }} />)
  fireEvent.click(screen.getByRole('button', { name: en.oauthSignIn }))
  await screen.findByLabelText('Enterprise URL (leave blank for github.com)')
  const submit = screen.getByRole('button', { name: en.oauthContinue })
  expect(submit).toHaveProperty('disabled', false)
  fireEvent.click(submit)
  expect(answer).toHaveBeenCalledExactlyOnceWith('enterprise-url', '')
  await screen.findByText(en.oauthSignedIn)
})

it('retries failed sign-in status reads without rendering their diagnostics', async () => {
  const describeAuthorization = vi.fn<ModelsAuthorizationOperations['describeAuthorization']>()
    .mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('private-status-error')).mockResolvedValue(INFO)
  render(<ProviderSignIn provider="github-copilot" info="failed" t={key => en[key]} disabled={false}
    onBusyChange={() => undefined} operations={operationsWith({ describeAuthorization })} />)
  fireEvent.click(screen.getByRole('button', { name: en.retry }))
  await waitFor(() => { expect(describeAuthorization).toHaveBeenCalledTimes(1) })
  fireEvent.click(screen.getByRole('button', { name: en.retry }))
  await waitFor(() => { expect(describeAuthorization).toHaveBeenCalledTimes(2) })
  expect(screen.getByRole('alert').textContent).toBe(en.oauthReadFailed)
  expect(document.body.textContent).not.toContain('private-status-error')
  fireEvent.click(screen.getByRole('button', { name: en.retry }))
  await screen.findByRole('button', { name: en.oauthSignIn })
})

it('refreshes another window’s busy state and shows an existing stored sign-in', async () => {
  render(<ProviderSignIn provider="github-copilot" info={{ ...INFO, configured: true, inFlight: true }}
    t={key => en[key]} disabled={false} onBusyChange={() => undefined} operations={operationsWith({
      describeAuthorization: async () => ({ ...INFO, configured: true }),
    })} />)
  expect(screen.getByRole('button', { name: en.oauthSignInAgain })).toHaveProperty('disabled', true)
  expect(screen.getByText(en.oauthSignedIn)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: en.retry }))
  await waitFor(() => { expect(screen.getByRole('button', { name: en.oauthSignInAgain })).toHaveProperty('disabled', false) })
})

it('does not offer sign-in for an unavailable route', () => {
  const view = render(<ProviderSignIn provider="custom" info={{ ...INFO, available: false }}
    t={key => en[key]} disabled={false} onBusyChange={() => undefined} operations={operationsWith()} />)
  expect(view.container.textContent).toBe('')
})

it.each([false, true])('reports a stream ending without a result after cancellation=%s', async (cancelled) => {
  render(<ProviderSignIn provider="github-copilot" info={INFO} t={key => en[key]} disabled={false}
    onBusyChange={() => undefined} operations={operationsWith({
      async *authorize(_provider, signal) {
        if (cancelled) {
          yield { type: 'update' }
          await new Promise<void>((resolve) => { signal.addEventListener('abort', () => { resolve() }, { once: true }) })
        }
      },
    })} />)
  fireEvent.click(screen.getByRole('button', { name: en.oauthSignIn }))
  if (cancelled) fireEvent.click(await screen.findByRole('button', { name: en.oauthCancel }))
  await screen.findByText(cancelled ? en.oauthCancelled : en.oauthFailed)
})

it.each([false, true])('ignores a late stream frame or rejection after unmount: rejection=%s', async (reject) => {
  let signal: AbortSignal | undefined
  const view = render(<ProviderSignIn provider="github-copilot" info={INFO} t={key => en[key]} disabled={false}
    onBusyChange={() => undefined} operations={operationsWith({
      async *authorize(_provider, lifetime) {
        signal = lifetime
        yield { type: 'update' }
        await new Promise<void>((resolve) => { lifetime.addEventListener('abort', () => { resolve() }, { once: true }) })
        if (reject) throw new Error('late-provider-error')
        yield { type: 'update' }
      },
    })} />)
  fireEvent.click(screen.getByRole('button', { name: en.oauthSignIn }))
  await waitFor(() => { expect(signal).toBeDefined() })
  view.unmount()
  expect(signal?.aborted).toBe(true)
})

it('treats a cancelled transport rejection as cancellation rather than failure', async () => {
  render(<ProviderSignIn provider="github-copilot" info={INFO} t={key => en[key]} disabled={false}
    onBusyChange={() => undefined} operations={operationsWith({
      async *authorize(_provider, signal) {
        yield { type: 'update' }
        await new Promise<void>((resolve) => { signal.addEventListener('abort', () => { resolve() }, { once: true }) })
        throw new Error('cancelled transport')
      },
    })} />)
  fireEvent.click(screen.getByRole('button', { name: en.oauthSignIn }))
  fireEvent.click(await screen.findByRole('button', { name: en.oauthCancel }))
  await screen.findByText(en.oauthCancelled)
})

it('keeps only one attempt when repeated clicks arrive before the first render', async () => {
  const opened = vi.fn()
  render(<ProviderSignIn provider="github-copilot" info={INFO} t={key => en[key]} disabled={false}
    onBusyChange={() => undefined} operations={operationsWith({
      async *authorize() { opened(); yield { type: 'settled', status: 'authorized' } },
    })} />)
  const button = screen.getByRole('button', { name: en.oauthSignIn })
  act(() => { button.click(); button.click() })
  await screen.findByText(en.oauthSignedIn)
  expect(opened).toHaveBeenCalledTimes(1)
})

it('changes an account selection and contains a rejected answer transport', async () => {
  const answer = vi.fn(async () => { throw new Error('private-answer-error') })
  render(<ProviderSignIn provider="github-copilot" info={INFO} t={key => en[key]} disabled={false}
    onBusyChange={() => undefined} operations={operationsWith({
      async *authorize(_provider, signal) {
        yield { type: 'update', prompt: { id: 'selection' as never, kind: 'select', message: 'Account',
          options: [{ id: 'work', label: 'Work account' }, { id: 'personal', label: 'Personal account' }],
        } }
        await new Promise<void>((resolve) => { signal.addEventListener('abort', () => { resolve() }, { once: true }) })
      },
      answerAuthorization: answer,
    })} />)
  fireEvent.click(screen.getByRole('button', { name: en.oauthSignIn }))
  fireEvent.change(await screen.findByLabelText('Account'), { target: { value: 'personal' } })
  fireEvent.click(screen.getByRole('button', { name: en.oauthContinue }))
  await screen.findByText(en.oauthAnswerFailed)
  expect(answer).toHaveBeenCalledExactlyOnceWith('selection', 'personal')
  expect(document.body.textContent).not.toContain('private-answer-error')
})

it('renders a select question with no options without inventing an answer', async () => {
  render(<ProviderSignIn provider="github-copilot" info={INFO} t={key => en[key]} disabled={false}
    onBusyChange={() => undefined} operations={operationsWith({
      async *authorize(_provider, signal) {
        yield { type: 'update', prompt: { id: 'empty-selection' as never, kind: 'select', message: 'Account', options: [] } }
        await new Promise<void>((resolve) => { signal.addEventListener('abort', () => { resolve() }, { once: true }) })
      },
    })} />)
  fireEvent.click(screen.getByRole('button', { name: en.oauthSignIn }))
  expect(await screen.findByLabelText('Account')).toHaveProperty('value', '')
})

it.each([['en', en], ['zh', zh]] as const)('records keyless provider device sign-in output in %s', async (locale, copy) => {
  const operations: ModelsAuthorizationOperations = {
    describeAuthorization: async () => ({ available: true, configured: false, inFlight: false }),
    async *authorize(_provider, signal) {
      yield { type: 'update', notice: { message: 'GitHub device login', url: 'https://github.com/login/device', code: 'ABCD-EFGH' } }
      await new Promise<void>((resolve) =>{  signal.addEventListener('abort', () =>{  resolve() }, { once: true }) })
    },
    answerAuthorization: async () => true,
  }
  const view = render(<ProviderSignIn provider="github-copilot" info={INFO} operations={operations} t={key => copy[key]}
    disabled={false} onBusyChange={() => undefined} />)
  fireEvent.click(await screen.findByRole('button', { name: copy.oauthSignIn }))
  await screen.findByText('ABCD-EFGH')
  await expect(`${view.container.textContent}\n`).toMatchFileSnapshot(`./expected/provider-sign-in-${locale}.txt`)
})
