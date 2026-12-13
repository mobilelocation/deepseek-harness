/** Provider sign-in uses the authorization seam without exposing credential records. */
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Authorization from '@deepseek-ai/dsh-authorization'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import { credentialStoreFrom } from '@deepseek-ai/dsh-llm-pi-ai/src/auth.ts'
import { ModelController } from '../src/models.ts'
import type { ProviderAuthorizationFrame } from '../src/types.ts'
import { MemoryCredentials } from '../../../credentials/credentials/tests/memory.ts'

/** Direct calls exercise iterator closure in addition to the Remote iterable interface. */
interface IteratorController extends ModelController {
  authorize(provider: string, signal: AbortSignal): AsyncGenerator<ProviderAuthorizationFrame, void>
}

const contexts: Context[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

async function boot() {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(MemoryCredentials)
  await ctx.plugin(Authorization)
  await ctx.plugin(LlmRuntime)
  ctx.provide('agentDefaultModel', {} as never)
  await ctx.plugin(ModelController)
  const key = credentialKey('llm-pi-ai', 'github-copilot')
  ctx.llm.registerConfigurableProviders([{
    provider: 'github-copilot', displayName: 'GitHub Copilot', settingsNs: 'llm-pi-ai',
    settingsPath: ['providers', 'github-copilot'], authorizationKey: key,
  }])
  return { ctx, key, owner: ctx.modelController as IteratorController }
}

it('relays a device code and reports success only after the shared record commits', async () => {
  const { ctx, key, owner } = await boot()
  ctx.authorization.registerFlow({ key, label: 'Copilot', methods: [{ id: 'oauth', label: 'GitHub' }],
    async run(session) {
      session.notify({ message: 'Continue on GitHub', url: 'https://github.com/login/device', code: 'ABCD-EFGH' })
      const answer = await session.prompt({ kind: 'text', message: 'Organization' })
      expect(answer).toBe('example')
      await session.commit({ kind: 'grant', payload: { access: 'host-only-token' } })
    },
  })
  expect(await owner.describeAuthorization('github-copilot')).toEqual({ available: true, configured: false, inFlight: false })
  const stream = owner.authorize('github-copilot', new AbortController().signal)
  const update = (await stream.next()).value
  expect(update).toMatchObject({ type: 'update', notice: { code: 'ABCD-EFGH' }, prompt: { kind: 'text' } })
  if (update?.type !== 'update' || update.prompt === undefined) throw new Error('missing prompt')
  owner.answerAuthorization(update.prompt.id, 'example')
  const frames = []
  for await (const frame of stream) frames.push(frame)
  expect(frames.at(-1)).toEqual({ type: 'settled', status: 'authorized' })
  expect(await ctx.credentials.readRecord(key)).toEqual({ kind: 'grant', payload: { access: 'host-only-token' } })
  expect(await owner.describeAuthorization('github-copilot')).toEqual({ available: true, configured: true, inFlight: false })
  expect(JSON.stringify(frames)).not.toContain('host-only-token')
})

it('exposes provider sign-in through the existing models Remote owner', async () => {
  const { ctx, key } = await boot()
  expect(await ctx.modelController.describeAuthorization('github-copilot')).toEqual({
    available: false, configured: false, inFlight: false,
  })
  ctx.authorization.registerFlow({ key, label: 'Copilot', methods: [{ id: 'oauth', label: 'GitHub' }],
    async run(session) {
      expect(await session.prompt({ kind: 'text', message: 'Code' })).toBe('reply')
      await session.commit({ kind: 'grant', payload: {} })
    },
  })
  const frames = []
  for await (const frame of ctx.modelController.authorize('github-copilot', new AbortController().signal)) {
    frames.push(frame)
    if (frame.type === 'update' && frame.prompt !== undefined) ctx.modelController.answerAuthorization(frame.prompt.id, 'reply')
  }
  expect(frames.at(-1)).toEqual({ type: 'settled', status: 'authorized' })
})

it('does not authorize an arbitrary record or a route without a declared OAuth flow', async () => {
  const { ctx, owner } = await boot()
  const privateKey = credentialKey('private', 'github-copilot')
  ctx.authorization.registerFlow({ key: privateKey, label: 'Private', methods: [{ id: 'oauth', label: 'Private' }],
    async run() { throw new Error('must not run') },
  })
  for (const provider of ['private/github-copilot', 'github-copilot', '__proto__', '']) {
    expect(await owner.describeAuthorization(provider)).toEqual({ available: false, configured: false, inFlight: false })
    await expect(owner.authorize(provider, new AbortController().signal).next()).rejects.toMatchObject({
      code: 'models/authorization-failed', details: { reason: 'unavailable' },
    })
  }
})

it.each(['return', 'throw'] as const)('withdraws pending prompts when iterator %s interrupts a pending read', async (method) => {
  const { ctx, key, owner } = await boot()
  ctx.authorization.registerFlow({ key, label: 'Copilot', methods: [{ id: 'oauth', label: 'GitHub' }],
    async run(session) { await session.prompt({ kind: 'secret', message: 'Code' }) },
  })
  const stream = owner.authorize('github-copilot', new AbortController().signal)
  const update = (await stream.next()).value
  if (update?.type !== 'update' || update.prompt === undefined) throw new Error('missing prompt')
  const pending = stream.next()
  const error = new Error('consumer stopped')
  const closing = (method === 'return' ? stream.return(undefined) : stream.throw(error))
    .then(() => 'returned', (reason: unknown) => reason)
  let watchdog: ReturnType<typeof setTimeout> | undefined
  try {
    const outcome = await Promise.race([
      closing,
      new Promise<never>((_resolve, reject) => {
        watchdog = setTimeout(() => { reject(new Error('iterator close blocked behind pending next')) }, 1_000)
      }),
    ])
    expect(outcome).toBe(method === 'return' ? 'returned' : error)
    await pending
    expect(ctx.authorization.describe(key)?.inFlight).toBe(false)
    expect(() => { owner.answerAuthorization(update.prompt!.id, 'late') }).toThrow()
  } finally {
    clearTimeout(watchdog)
    await ctx.fiber.dispose()
    await pending
    await closing
  }
})

it('removes a question withdrawn by a provider callback without cancelling the flow', async () => {
  const { ctx, key, owner } = await boot()
  const question = new AbortController()
  const finish = Promise.withResolvers<undefined>()
  ctx.authorization.registerFlow({ key, label: 'Copilot', methods: [{ id: 'oauth', label: 'GitHub' }],
    async run(session) {
      await session.prompt({ kind: 'text', message: 'Callback', signal: question.signal }).catch(() => undefined)
      await finish.promise
      await session.commit({ kind: 'grant', payload: {} })
    },
  })
  const stream = owner.authorize('github-copilot', new AbortController().signal)
  const update = (await stream.next()).value
  if (update?.type !== 'update' || update.prompt === undefined) throw new Error('missing prompt')
  question.abort()
  expect((await stream.next()).value).toEqual({ type: 'update' })
  expect(() => { owner.answerAuthorization(update.prompt!.id, 'late') }).toThrow()
  finish.resolve(undefined)
  expect((await stream.next()).value).toEqual({ type: 'settled', status: 'authorized' })
  await stream.return(undefined)
})

it('contains provider error text and unsafe links without exposing secrets', async () => {
  const { ctx, key, owner } = await boot()
  const finish = Promise.withResolvers<undefined>()
  ctx.authorization.registerFlow({ key, label: 'Copilot', methods: [{ id: 'oauth', label: 'GitHub' }],
    async run(session) {
      session.notify({ message: 'Continue', url: 'javascript:alert(1)' })
      await finish.promise
      throw new Error('access_token=secret-provider-error')
    },
  })
  const stream = owner.authorize('github-copilot', new AbortController().signal)
  expect((await stream.next()).value).toEqual({ type: 'update', notice: { message: 'Continue' } })
  finish.resolve(undefined)
  await expect(stream.next()).rejects.toMatchObject({
    code: 'models/authorization-failed', details: { reason: 'failed' },
    message: 'Provider sign-in could not be completed. Try again.',
  })
})

it('does not present a stored API key as an OAuth sign-in', async () => {
  const { ctx, key, owner } = await boot()
  ctx.authorization.registerFlow({ key, label: 'Copilot', methods: [{ id: 'oauth', label: 'GitHub' }], async run() {} })
  await ctx.credentials.modifyRecord(key, async () => ({ kind: 'api-key', key: 'synthetic-static-key' }))
  expect(await owner.describeAuthorization('github-copilot')).toEqual({ available: true, configured: false, inFlight: false })
})

it('contains credential status failures without returning stored data in an error', async () => {
  const { ctx, key, owner } = await boot()
  ctx.authorization.registerFlow({ key, label: 'Copilot', methods: [{ id: 'oauth', label: 'GitHub' }], async run() {} })
  vi.spyOn(ctx.credentials, 'describeRecord').mockRejectedValue(new Error('secret-record-payload'))
  await expect(owner.describeAuthorization('github-copilot')).rejects.toMatchObject({
    code: 'models/authorization-failed', details: { reason: 'failed' },
    message: 'Provider sign-in could not be completed. Try again.',
  })
})

it('validates select answers and consumes a question capability only once', async () => {
  const { ctx, key, owner } = await boot()
  ctx.authorization.registerFlow({ key, label: 'Copilot', methods: [{ id: 'oauth', label: 'GitHub' }],
    async run(session) {
      expect(await session.prompt({ kind: 'select', message: 'Account', options: [
        { id: 'work', label: 'Work', description: 'Organization' }, { id: 'guest', label: 'Guest' },
      ] })).toBe('work')
      await session.commit({ kind: 'grant', payload: {} })
    },
  })
  const stream = owner.authorize('github-copilot', new AbortController().signal)
  const update = (await stream.next()).value
  if (update?.type !== 'update' || update.prompt === undefined) throw new Error('missing prompt')
  const id = update.prompt.id
  expect(() =>{  owner.answerAuthorization(id, 'personal') }).toThrow()
  expect(() =>{  owner.answerAuthorization(id, 'x'.repeat(65_537)) }).toThrow()
  owner.answerAuthorization(id, 'work')
  expect(() =>{  owner.answerAuthorization(id, 'work') }).toThrow()
  const frames = []
  for await (const frame of stream) frames.push(frame)
  expect(frames.at(-1)).toEqual({ type: 'settled', status: 'authorized' })
})

it.each(['caller', 'host'] as const)('withdraws a waiting flow on %s cancellation', async (source) => {
  const { ctx, key, owner } = await boot()
  ctx.authorization.registerFlow({ key, label: 'Copilot', methods: [{ id: 'oauth', label: 'GitHub' }],
    async run(session) { await session.prompt({ kind: 'text', message: 'Code', placeholder: 'Paste code' }) },
  })
  const caller = new AbortController()
  const stream = owner.authorize('github-copilot', caller.signal)
  await stream.next()
  if (source === 'caller') caller.abort()
  else await ctx.fiber.dispose()
  const frames = []
  for await (const frame of stream) frames.push(frame)
  expect(frames.at(-1)).toEqual({ type: 'settled', status: 'cancelled' })
})

it('does not start an already cancelled request', async () => {
  const { ctx, key, owner } = await boot()
  const run = vi.fn(async () => undefined)
  ctx.authorization.registerFlow({ key, label: 'Copilot', methods: [{ id: 'oauth', label: 'GitHub' }], run })
  const caller = new AbortController()
  caller.abort()
  expect((await owner.authorize('github-copilot', caller.signal).next()).value).toEqual({ type: 'settled', status: 'cancelled' })
  expect(run).not.toHaveBeenCalled()
})

it('makes a sign-in available to pi-ai and retains its refresh rotation in the same record', async () => {
  const { ctx, key, owner } = await boot()
  const store = credentialStoreFrom(ctx)
  ctx.authorization.registerFlow({ key, label: 'Copilot', methods: [{ id: 'oauth', label: 'GitHub' }],
    async run() {
      await store.modify('github-copilot', async () => ({ type: 'oauth', access: 'initial-token', refresh: 'initial-refresh', expires: 1 }))
    },
  })
  const frames = []
  for await (const frame of owner.authorize('github-copilot', new AbortController().signal)) frames.push(frame)
  expect(frames.at(-1)).toEqual({ type: 'settled', status: 'authorized' })
  expect(await store.read('github-copilot')).toMatchObject({ type: 'oauth', access: 'initial-token' })
  await store.modify('github-copilot', async (current) => {
    expect(current).toMatchObject({ type: 'oauth', refresh: 'initial-refresh' })
    return { type: 'oauth', access: 'rotated-token', refresh: 'rotated-refresh', expires: 2 }
  })
  expect(await ctx.credentials.readRecord(key)).toEqual({ kind: 'grant', payload: {
    type: 'oauth', access: 'rotated-token', refresh: 'rotated-refresh', expires: 2,
  } })
  expect(JSON.stringify(frames)).not.toMatch(/initial-token|rotated-token|refresh/)
})

it('keeps device verification instructions visible through progress-only notices', async () => {
  const { ctx, key, owner } = await boot()
  const progress = Promise.withResolvers<undefined>()
  const finish = Promise.withResolvers<undefined>()
  ctx.authorization.registerFlow({ key, label: 'Copilot', methods: [{ id: 'oauth', label: 'GitHub' }],
    async run(session) {
      session.notify({ message: 'Enter code', url: 'https://github.com/login/device', code: 'ABCD-EFGH' })
      await progress.promise
      session.notify({ message: 'Waiting for GitHub' })
      await finish.promise
      await session.commit({ kind: 'grant', payload: {} })
    },
  })
  const stream = owner.authorize('github-copilot', new AbortController().signal)
  await stream.next()
  progress.resolve(undefined)
  expect((await stream.next()).value).toEqual({ type: 'update', notice: {
    message: 'Waiting for GitHub', url: 'https://github.com/login/device', code: 'ABCD-EFGH',
  } })
  finish.resolve(undefined)
  for await (const _frame of stream) { /* Drain the confirmed settlement. */ }
})

it('does not publish an already withdrawn provider question', async () => {
  const { ctx, key, owner } = await boot()
  const question = new AbortController()
  question.abort()
  ctx.authorization.registerFlow({ key, label: 'Copilot', methods: [{ id: 'oauth', label: 'GitHub' }],
    async run(session) { await session.prompt({ kind: 'text', message: 'Retired callback', signal: question.signal }) },
  })
  await expect(owner.authorize('github-copilot', new AbortController().signal).next()).rejects.toMatchObject({
    code: 'models/authorization-failed', details: { reason: 'failed' },
  })
})

it('keeps a replacement question when a competing callback question is withdrawn', async () => {
  const { ctx, key, owner } = await boot()
  const first = new AbortController()
  const second = Promise.withResolvers<undefined>()
  ctx.authorization.registerFlow({ key, label: 'Copilot', methods: [{ id: 'oauth', label: 'GitHub' }],
    async run(session) {
      const callback = session.prompt({ kind: 'text', message: 'Callback', signal: first.signal }).catch(() => undefined)
      await second.promise
      expect(await session.prompt({ kind: 'text', message: 'Replacement' })).toBe('done')
      await callback
      await session.commit({ kind: 'grant', payload: {} })
    },
  })
  const stream = owner.authorize('github-copilot', new AbortController().signal)
  await stream.next()
  second.resolve(undefined)
  const update = (await stream.next()).value
  if (update?.type !== 'update' || update.prompt === undefined) throw new Error('missing prompt')
  first.abort()
  await Promise.resolve()
  owner.answerAuthorization(update.prompt.id, 'done')
  for await (const _frame of stream) { /* Drain the confirmed settlement. */ }
})

it('ignores a late notice after caller cancellation', async () => {
  const { ctx, key, owner } = await boot()
  const notice = Promise.withResolvers<(value: { message: string }) => void>()
  ctx.authorization.registerFlow({ key, label: 'Copilot', methods: [{ id: 'oauth', label: 'GitHub' }],
    async run(session) { notice.resolve((value) => { session.notify(value) }); await session.prompt({ kind: 'text', message: 'Code' }) },
  })
  const caller = new AbortController()
  const stream = owner.authorize('github-copilot', caller.signal)
  await stream.next()
  caller.abort()
  const notify = await notice.promise
  notify({ message: 'Late progress' })
  const frames = []
  for await (const frame of stream) frames.push(frame)
  expect(JSON.stringify(frames)).not.toContain('Late progress')
})

it('omits a notice link that is not a URL', async () => {
  const { ctx, key, owner } = await boot()
  const finish = Promise.withResolvers<undefined>()
  ctx.authorization.registerFlow({ key, label: 'Copilot', methods: [{ id: 'oauth', label: 'GitHub' }],
    async run(session) {
      session.notify({ message: 'Continue', url: 'not a URL' })
      await finish.promise
      await session.commit({ kind: 'grant', payload: {} })
    },
  })
  const stream = owner.authorize('github-copilot', new AbortController().signal)
  expect((await stream.next()).value).toEqual({ type: 'update', notice: { message: 'Continue' } })
  finish.resolve(undefined)
  for await (const _frame of stream) { /* Drain the confirmed settlement. */ }
})

it('reports a declared route unavailable when authorization and credential services are absent', async () => {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LlmRuntime)
  ctx.llm.registerConfigurableProviders([{
    provider: 'github-copilot', displayName: 'GitHub Copilot', settingsNs: 'llm-pi-ai', settingsPath: [],
    authorizationKey: credentialKey('llm-pi-ai', 'github-copilot'),
  }])
  ctx.provide('agentDefaultModel', {} as never)
  await ctx.plugin(ModelController)
  const owner = ctx.modelController
  expect(await owner.describeAuthorization('github-copilot')).toEqual({ available: false, configured: false, inFlight: false })
  await expect(owner.authorize('github-copilot', new AbortController().signal)[Symbol.asyncIterator]().next()).rejects.toMatchObject({
    code: 'models/authorization-failed', details: { reason: 'unavailable' },
  })
})
