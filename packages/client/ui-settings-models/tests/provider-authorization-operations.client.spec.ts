/** Sign-in callbacks preserve the generated Remote stream and keep refusals structured. */
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import { createModelsOperations } from '../src/client/operations.ts'

it('binds provider status, stream cancellation, and question answers to the models namespace', async () => {
  const info = { available: true, configured: false, inFlight: false }
  const refused = { ok: false as const, error: new RemoteError('models/authorization-failed', 'Sign-in unavailable', { reason: 'failed' }) }
  const describeAuthorization = vi.fn(async () => ({ ok: true as const, value: info }))
  const answerAuthorization = vi.fn(async () => ({ ok: true as const, value: undefined }))
  const signal = new AbortController().signal
  const models = {
    describeAuthorization,
    async *authorize(provider: string, lifetime: AbortSignal) {
      expect(provider).toBe('github-copilot')
      expect(lifetime).toBe(signal)
      yield { type: 'settled' as const, status: 'authorized' as const }
    },
    answerAuthorization,
  }
  const ctx = Object.assign(new Context(), { remote: { models } })
  const operations = createModelsOperations(ctx)
  expect(await operations.describeAuthorization('github-copilot')).toEqual(info)
  const frames = []
  for await (const frame of operations.authorize('github-copilot', signal)) frames.push(frame)
  expect(frames).toEqual([{ type: 'settled', status: 'authorized' }])
  expect(await operations.answerAuthorization('question' as never, '')).toBe(true)
  expect(answerAuthorization).toHaveBeenCalledExactlyOnceWith('question', '')
  Object.assign(models, {
    describeAuthorization: async () => refused,
    answerAuthorization: async () => refused,
  })
  expect(await operations.describeAuthorization('github-copilot')).toBeUndefined()
  expect(await operations.answerAuthorization('question' as never, 'answer')).toBe(false)
})
