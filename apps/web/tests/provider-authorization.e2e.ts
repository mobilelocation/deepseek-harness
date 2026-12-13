/** Real Loader/browser Copilot sign-in and request-time refresh; only GitHub HTTP returns synthetic data. */
import { mkdir, mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed, vi } from 'vitest'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-authorization'
import {
  assertFixtureInventory, compareOrRefreshGolden, launchWebScaffold,
  watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { credentialOnboardingStarted, openSettings } from './support.ts'

const EXPECTED = fileURLToPath(new URL('./expected/provider-authorization', import.meta.url))
const KEY = credentialKey('llm-pi-ai', 'github-copilot')
const PROMPT = 'GitHub Enterprise URL/domain (blank for github.com)'
const SIGNED_IN = 'Signed in. The credential is saved on the host.'
const FAILURE = 'Sign-in failed. Check your connection and try again.'
const DIAGNOSTIC = 'synthetic-private-github-diagnostic'
const USER_CODE = 'TEST-ONLY'
// Installed Copilot catalogs no longer contain gpt-4.1.
const MODEL = 'gpt-6.1-sol'
const MODE = webSnapshotMode()
const GOLDENS = ['prompt', 'device', 'cancelled', 'failed', 'authorized'].map(name => `${name}.expected.md`)

interface DeviceAttempt {
  id: number
  mode: 'cancel' | 'fail' | 'complete'
  polled: PromiseWithResolvers<undefined>
  release: PromiseWithResolvers<undefined>
}

// These are deliberately not usable credentials.
const refreshToken = (id: number): string => `synthetic-github-refresh-${String(id)}`
const accessToken = (id: number): string => `synthetic-copilot-access-${String(id)}`

describe('web e2e: Copilot provider authorization through the shipped flow', () => {
  let scaffold: WebScaffold | undefined
  let browser: Browser | undefined
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  let evidence: string
  let nextMode: DeviceAttempt['mode'] = 'cancel'
  const attempts: DeviceAttempt[] = []
  const exchanges = new Map<number, number>()
  const issuedTokens = new Set<string>()
  const requests: string[] = []
  const forbidden: string[] = []
  const frames: string[] = []
  const responseBodies: Promise<string>[] = []
  const responseFailures: unknown[] = []
  let restoreFetch: (() => void) | undefined

  beforeAll(async () => {
    if (MODE === 'refresh') await mkdir(EXPECTED, { recursive: true })
    evidence = await mkdtemp(join(tmpdir(), 'dsh-provider-authorization-'))
    console.info(`Provider authorization screenshots: ${evidence}`)
    const nativeFetch = globalThis.fetch
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input)
      if (!/(^|\.)(github\.com|githubcopilot\.com|ghe\.com)$/u.test(url.hostname)) return nativeFetch(input, init)
      const request = new Request(input, init)
      const endpoint = `${request.method} ${url.href}`
      const json = (value: object, status = 200): Response => Response.json(value, { status })
      if (endpoint === 'POST https://github.com/login/device/code') {
        requests.push(endpoint)
        const body = new URLSearchParams(await request.text())
        expect(body.get('scope')).toBe('read:user')
        expect(body.get('client_id')).toBeTruthy()
        const attempt: DeviceAttempt = {
          id: attempts.length + 1, mode: nextMode,
          polled: Promise.withResolvers<undefined>(), release: Promise.withResolvers<undefined>(),
        }
        attempts.push(attempt)
        if (attempt.mode === 'fail') return json({ error: DIAGNOSTIC }, 503)
        return json({
          device_code: `synthetic-device-${String(attempt.id)}`, user_code: USER_CODE,
          verification_uri: 'https://github.com/login/device', interval: 1, expires_in: 600,
        })
      }
      if (endpoint === 'POST https://github.com/login/oauth/access_token') {
        requests.push(endpoint)
        const body = new URLSearchParams(await request.text())
        expect(body.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:device_code')
        const attempt = attempts.find(item => body.get('device_code') === `synthetic-device-${String(item.id)}`)
        if (attempt === undefined) throw new Error('Unrecognized synthetic device code')
        attempt.polled.resolve(undefined)
        // Hold the real upstream poll at an observable request, not at a timer delay.
        await new Promise<void>((resolve, reject) => {
          const abort = (): void => { reject(new DOMException('Synthetic request aborted', 'AbortError')) }
          if (request.signal.aborted) { abort(); return }
          request.signal.addEventListener('abort', abort, { once: true })
          void attempt.release.promise.then(() => {
            request.signal.removeEventListener('abort', abort)
            resolve()
          })
        })
        request.signal.throwIfAborted()
        return json({ access_token: refreshToken(attempt.id), token_type: 'bearer', scope: 'read:user' })
      }
      if (endpoint === 'GET https://api.github.com/copilot_internal/v2/token') {
        requests.push(endpoint)
        const attempt = attempts.find(item => request.headers.get('authorization') === `Bearer ${refreshToken(item.id)}`)
        if (attempt === undefined) throw new Error('Copilot exchange did not use this attempt’s GitHub token')
        const count = (exchanges.get(attempt.id) ?? 0) + 1
        exchanges.set(attempt.id, count)
        const token = count === 1 ? accessToken(attempt.id) : `${accessToken(attempt.id)}-refreshed`
        issuedTokens.add(token)
        return json({ token, expires_at: Math.floor(Date.now() / 1000) + 3600 })
      }
      if (endpoint === 'GET https://api.individual.githubcopilot.com/models') {
        requests.push(endpoint)
        expect(issuedTokens.has(request.headers.get('authorization')?.replace(/^Bearer /u, '') ?? '')).toBe(true)
        return json({ data: [{
          id: MODEL, model_picker_enabled: true, policy: { state: 'enabled' },
          capabilities: { supports: { tool_calls: true } },
        }] })
      }
      if (endpoint === 'POST https://api.individual.githubcopilot.com/responses') {
        requests.push(endpoint)
        expect(request.headers.get('authorization')).toBe(`Bearer ${accessToken(attempts[3]!.id)}-refreshed`)
        expect(await request.json()).toMatchObject({ model: MODEL, stream: true })
        const item = { type: 'message', id: 'synthetic-message', role: 'assistant', content: [{ type: 'output_text', text: 'synthetic renewal reply', annotations: [] }] }
        const events = [
          { type: 'response.created', response: { id: 'synthetic-response' } },
          { type: 'response.output_item.added', output_index: 0, item },
          { type: 'response.output_item.done', output_index: 0, item },
          { type: 'response.completed', response: {
            id: 'synthetic-response', status: 'completed', output: [item],
            usage: { input_tokens: 3, output_tokens: 3, total_tokens: 6 },
          } },
        ]
        return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
          status: 200, headers: { 'content-type': 'text/event-stream' },
        })
      }
      // Fail closed on any additional GitHub endpoint, including model policy writes.
      forbidden.push(endpoint)
      throw new Error(`Unexpected external GitHub request: ${endpoint}`)
    })
    restoreFetch = () => { spy.mockRestore() }
    scaffold = await launchWebScaffold({})
    browser = await chromium.launch()
    page = await browser.newPage({ viewport: { width: 1100, height: 800 }, locale: 'en-US', colorScheme: 'light' })
    tripwire = watchConsole(page)
    page.on('websocket', (socket) => {
      socket.on('framereceived', (frame) => { frames.push(String(frame.payload)) })
      socket.on('framesent', (frame) => { frames.push(String(frame.payload)) })
    })
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.startsWith('/api/')) frames.push(request.postData() ?? '')
    })
    page.on('response', (response) => {
      if (new URL(response.url()).pathname.startsWith('/api/')
        && response.headers()['content-type']?.includes('application/json')) {
        responseBodies.push(response.text().catch((error: unknown) => {
          responseFailures.push(error)
          return ''
        }))
      }
    })
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url())
      if (url.origin === new URL(scaffold!.baseUrl).origin) await route.continue()
      else {
        forbidden.push(`browser ${route.request().url()}`)
        await route.abort('blockedbyclient')
      }
    })
    const onboarding = credentialOnboardingStarted(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await onboarding
  })

  afterAll(async () => {
    try {
      try {
        page?.removeAllListeners('response')
        await Promise.all(responseBodies)
        expect(responseFailures).toEqual([])
      } finally {
        await browser?.close()
      }
    } finally {
      try { await scaffold?.close() }
      finally {
        for (const attempt of attempts) attempt.release.resolve(undefined)
        restoreFetch?.()
      }
    }
  })

  it('cancels, retries after a private provider error, commits and renews the host grant', async () => {
    if (scaffold === undefined) throw new Error('Scaffold did not start')
    onTestFailed(async () => {
      await page.screenshot({ path: join(evidence, 'failure.png') })
    })
    const host = scaffold
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
    await openSettings(page, 'en')
    await settings.getByRole('button', { name: 'Models', exact: true }).click()
    await settings.getByRole('button', { name: 'Add model provider', exact: true }).click()
    const provider = settings.getByRole('combobox', { name: 'Provider', exact: true })
    await expect.poll(() => provider.locator('option[value="github-copilot"]').count(), { timeout: 10_000 }).toBe(1)
    await provider.selectOption('github-copilot')
    const oauth = settings.getByText('Account sign-in (OAuth)', { exact: true }).locator('..')
    const golden = async (name: string): Promise<void> => {
      await compareOrRefreshGolden(join(EXPECTED, `${name}.expected.md`), await oauth.ariaSnapshot(), MODE)
    }
    const prompt = async (label: 'Sign in' | 'Sign in again'): Promise<void> => {
      await oauth.getByRole('button', { name: label, exact: true }).click()
      const input = oauth.getByRole('textbox', { name: PROMPT, exact: true })
      await input.waitFor()
      expect(await input.inputValue()).toBe('')
      expect(await oauth.getByRole('button', { name: 'Continue', exact: true }).isEnabled()).toBe(true)
    }
    const continueBlank = async (): Promise<void> => {
      await oauth.getByRole('button', { name: 'Continue', exact: true }).click()
    }
    const credentialsPath = join(host.harnessHome, '.credentials.yaml')
    const patchPath = join(host.harnessHome, 'profiles', 'scaffold', 'cordis.patch.yml')
    const originalPatch = await readFile(patchPath, 'utf8')
    expect(await host.ctx.credentials.readRecord(KEY)).toBeUndefined()

    await prompt('Sign in')
    await golden('prompt')
    await continueBlank()
    await oauth.getByText(USER_CODE, { exact: true }).waitFor()
    const verification = oauth.getByRole('link', { name: 'Open verification page', exact: true })
    expect(await verification.getAttribute('href')).toBe('https://github.com/login/device')
    expect(await verification.getAttribute('rel')).toBe('noopener noreferrer')
    expect(await verification.getAttribute('referrerpolicy')).toBe('no-referrer')
    await attempts[0]!.polled.promise
    await golden('device')
    await page.setViewportSize({ width: 390, height: 844 })
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: theme })
      await expect.poll(() => page.locator('body').evaluate(body => body.hasAttribute('data-ds-dark-theme'))).toBe(theme === 'dark')
      await oauth.getByRole('button', { name: 'Cancel sign-in', exact: true }).scrollIntoViewIfNeeded()
      expect(await settings.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
      await page.screenshot({ path: join(evidence, `device-${theme}-390.png`) })
    }
    await oauth.getByRole('button', { name: 'Cancel sign-in', exact: true }).click()
    await oauth.getByText('Sign-in cancelled. You can try again.', { exact: true }).waitFor()
    await expect.poll(() => host.ctx.authorization.describe(KEY)?.inFlight, { timeout: 10_000 }).toBe(false)
    expect(await host.ctx.credentials.readRecord(KEY)).toBeUndefined()
    expect(await readFile(patchPath, 'utf8')).toBe(originalPatch)
    await golden('cancelled')

    nextMode = 'fail'
    await prompt('Sign in')
    await continueBlank()
    await oauth.getByRole('alert').getByText(FAILURE, { exact: true }).waitFor()
    await expect.poll(() => host.ctx.authorization.describe(KEY)?.inFlight, { timeout: 10_000 }).toBe(false)
    expect(await host.ctx.credentials.readRecord(KEY)).toBeUndefined()
    expect(await readFile(patchPath, 'utf8')).toBe(originalPatch)
    await golden('failed')

    nextMode = 'complete'
    await prompt('Sign in')
    await continueBlank()
    await oauth.getByText(USER_CODE, { exact: true }).waitFor()
    const first = attempts[2]!
    await first.polled.promise
    first.release.resolve(undefined)
    await oauth.getByText(SIGNED_IN, { exact: true }).waitFor()
    await golden('authorized')
    const grant = (id: number) => ({ kind: 'grant', payload: {
      type: 'oauth', refresh: refreshToken(id), access: accessToken(id), availableModelIds: [MODEL],
    } })
    expect(await host.ctx.credentials.readRecord(KEY)).toMatchObject(grant(first.id))
    const stored = await readFile(credentialsPath, 'utf8')
    expect(stored).toContain('llm-pi-ai/github-copilot:')
    expect(stored).toContain(refreshToken(first.id))
    expect(stored).toContain(accessToken(first.id))
    expect(await readFile(patchPath, 'utf8')).toBe(originalPatch)
    await settings.getByRole('button', { name: 'Apply', exact: true }).click()
    await settings.getByText('Saved github-copilot.', { exact: true }).waitFor()
    await settings.getByRole('button', { name: 'Edit github-copilot', exact: true }).click()
    await oauth.getByText(SIGNED_IN, { exact: true }).waitFor()
    expect(await settings.getByText('Env var not detected. Enter an API key, or configure COPILOT_GITHUB_TOKEN in your env.', { exact: true }).count()).toBe(0)
    await page.screenshot({ path: join(evidence, 'authorized-dark-390.png') })

    // Reauthentication uses the same scoped record, replacing rather than appending a grant.
    await prompt('Sign in again')
    await continueBlank()
    await oauth.getByText(USER_CODE, { exact: true }).waitFor()
    const renewed = attempts[3]!
    await renewed.polled.promise
    renewed.release.resolve(undefined)
    await oauth.getByText(SIGNED_IN, { exact: true }).waitFor()
    expect(await host.ctx.credentials.readRecord(KEY)).toMatchObject(grant(renewed.id))
    const rewritten = await readFile(credentialsPath, 'utf8')
    expect(rewritten).toContain(refreshToken(renewed.id))
    expect(rewritten).toContain(accessToken(renewed.id))
    expect(rewritten).not.toContain(refreshToken(first.id))
    expect(rewritten).not.toContain(accessToken(first.id))
    expect((await host.ctx.credentials.listRecords()).filter(record => record.key === KEY)).toHaveLength(1)
    const patch = await readFile(patchPath, 'utf8')
    expect(patch).toContain('github-copilot: {}')
    expect(patch).not.toContain('COPILOT_GITHUB_TOKEN')

    // Expire only this scaffold's grant; a real prepared request must run pi-ai's refresh.
    await host.ctx.credentials.modifyRecord(KEY, async (current) => {
      if (current?.kind !== 'grant' || typeof current.payload !== 'object' || current.payload === null || Array.isArray(current.payload)) {
        throw new Error('Expected the temporary Copilot OAuth grant')
      }
      return { kind: 'grant', payload: { ...current.payload, expires: 1 } }
    })
    const prepared = await host.ctx.llm.prepareCall({ provider: 'github-copilot', model: MODEL })
    const chunks = []
    for await (const chunk of prepared.stream({ ...prepared.config, messages: [] })) chunks.push(chunk)
    expect(chunks).toContainEqual(expect.objectContaining({ type: 'finish', reason: { kind: 'stop' } }))
    expect(JSON.stringify(chunks)).toContain('synthetic renewal reply')
    expect(exchanges.get(renewed.id)).toBe(2)
    expect(await host.ctx.credentials.readRecord(KEY)).toMatchObject({ kind: 'grant', payload: {
      type: 'oauth', refresh: refreshToken(renewed.id), access: `${accessToken(renewed.id)}-refreshed`,
      availableModelIds: [MODEL],
    } })
    const refreshed = await readFile(credentialsPath, 'utf8')
    expect(refreshed).toContain(`${accessToken(renewed.id)}-refreshed`)
    expect(await readFile(patchPath, 'utf8')).toBe(patch)

    frames.push(...await Promise.all(responseBodies), await page.content(), patch)
    const browserTraffic = frames.join('\n')
    expect(browserTraffic).toContain(USER_CODE)
    expect(browserTraffic).toContain(PROMPT)
    for (const attempt of attempts) {
      expect(browserTraffic).not.toContain(refreshToken(attempt.id))
      expect(browserTraffic).not.toContain(accessToken(attempt.id))
      expect(browserTraffic).not.toContain(`synthetic-device-${String(attempt.id)}`)
    }
    expect(browserTraffic).not.toContain(DIAGNOSTIC)
    expect(forbidden).toEqual([])
    expect(requests.filter(request => request.includes('/login/device/code'))).toHaveLength(4)
    expect(requests.filter(request => request.includes('/copilot_internal/v2/token'))).toHaveLength(3)
    expect(requests.filter(request => request.endsWith('/models'))).toHaveLength(3)
    expect(requests.filter(request => request.endsWith('/responses'))).toHaveLength(1)
    expect(tripwire.pageErrors).toEqual([])
    await assertFixtureInventory(EXPECTED, GOLDENS)
  })
})
