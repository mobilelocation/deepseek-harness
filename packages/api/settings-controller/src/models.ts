/** Host model catalog, default selection, and provider sign-in Remote operations. */

import { randomUUID } from 'node:crypto'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { AuthorizationPrompt } from '@deepseek-ai/dsh-authorization'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-settings'
import type { Context } from '@deepseek-ai/cordis'
import { authorizationFailure, safeAuthorizationUrl } from './provider-authorization.ts'
import type {
  ModelCatalog,
  ModelReasoning,
  ProviderAuthorizationFrame, ProviderAuthorizationInfo, ProviderAuthorizationPrompt, ProviderAuthorizationPromptId,
} from './types.ts'

/**
 * Build the browser model catalog without requiring a Session.
 * @param ctx - Host context carrying the live LLM registry.
 * @returns successful non-empty provider groups and isolated provider failures.
 */
async function buildModelCatalog(ctx: Context): Promise<ModelCatalog> {
  const defaultSelection = ctx.agentDefaultModel.currentSelection()
  const providers = ctx.llm.listProviders()
  const catalog = await Promise.all(providers.map(async (provider) => {
    try {
      const models = await ctx.llm.listModels(provider.id)
      const entries = await Promise.all(models.map(async (model) => {
        const resolved = await ctx.llm.resolveModelInfo(provider.id, model.id)
        let reasoning: ModelReasoning | undefined
        if (resolved.reasoning !== undefined) {
          reasoning = {
            efforts: resolved.reasoning.efforts.map(effort => ({
              id: effort.id,
              name: effort.name,
              ...(effort.description === undefined ? {} : { description: effort.description }),
            })),
            ...(resolved.reasoning.defaultEffort === undefined
              ? {}
              : { defaultEffort: resolved.reasoning.defaultEffort }),
          }
        }
        return {
          id: model.id,
          name: model.name,
          ...(model.description === undefined ? {} : { description: model.description }),
          ...(reasoning === undefined ? {} : { reasoning }),
          ...(model.badge === undefined ? {} : { badge: model.badge }),
        }
      }))
      return {
        kind: 'group' as const,
        group: { id: provider.id, name: provider.name, models: entries },
      }
    } catch (error) {
      return {
        kind: 'failure' as const,
        failure: {
          id: provider.id,
          name: provider.name,
          message: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }))
  const groups = catalog.flatMap(item => item.kind === 'group' ? [item.group] : [])
    .filter(group => group.models.length > 0)
  return {
    default: { ...defaultSelection },
    routableProviders: groups.map(group => group.id),
    groups,
    failures: catalog.flatMap(item => item.kind === 'failure' ? [item.failure] : []),
  }
}

/**
 * Check configured provider API-key references independently of model availability.
 * @param ctx - Host registry, settings, and credential services.
 * @returns whether any API-key provider has a configured credential.
 */
async function hasProviderApiKey(ctx: Context): Promise<boolean> {
  const settings = ctx.get('settings')
  const credentials = ctx.get('credentials')
  if (settings === undefined || credentials === undefined) {
    throw new RemoteError('models/provider-credentials-unavailable', 'provider credentials are unavailable', {})
  }
  const namespaces = settings.describe({ redactSecrets: true })
  for (const provider of ctx.llm.listConfigurableProviders()) {
    if (provider.provider === 'deepseek-account') continue
    let profile = namespaces.find(namespace => namespace.ns === provider.settingsNs)?.value
    for (const key of provider.settingsPath) {
      profile = typeof profile === 'object' && profile !== null ? Reflect.get(profile, key) : undefined
    }
    if (typeof profile !== 'object' || profile === null) continue
    const ref: unknown = Reflect.get(profile, 'apiKeyEnv')
    if (typeof ref === 'string' && ref.length > 0
      && (await credentials.describe(credentialRef(ref))).configured) return true
  }
  return false
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host model catalog and default-selection commands. */
    modelController: ModelController
  }
}

/** Model configuration API over the live registry, Agent default, and provider authorization seam. */
export class ModelController extends TypertRemoteService {
  static inject = ['llm', 'agentDefaultModel']
  private readonly answers = new Map<ProviderAuthorizationPromptId, (answer: string) => void>()
  private readonly lifetime = new AbortController()

  /** @param ctx - Host context containing the model and configuration services. */
  constructor(ctx: Context) {
    super(ctx, 'modelController', { namespace: 'models' })
    ctx.effect(() => () => { this.lifetime.abort() }, 'provider authorization lifetime')
  }

  /**
   * Read a provider's sign-in availability and configured grant presence without exposing its record.
   * @param provider - adapter-declared provider route.
   * @returns safe OAuth state; unsupported routes report unavailable.
   */
  @Remote
  async describeAuthorization(provider: string): Promise<ProviderAuthorizationInfo> {
    const key = this.authorizationKey(provider)
    const flow = key === undefined ? undefined : this.ctx.get('authorization')?.describe(key)
    const credentials = this.ctx.get('credentials')
    const available = credentials !== undefined && flow?.methods.some(method => method.id === 'oauth') === true
    let configured = false
    if (key !== undefined && credentials !== undefined && available) {
      try {
        const record = await credentials.describeRecord(key)
        configured = record.configured && record.kind === 'grant'
      } catch (_error) {
        // Credential-provider diagnostics can contain stored content; only the safe failure crosses the wire.
        throw authorizationFailure('failed')
      }
    }
    return { available, configured, inFlight: flow?.inFlight === true }
  }

  /**
   * Sign into a provider through its registered OAuth flow; disconnecting or closing cancels the attempt.
   * Iterator return and throw abort pending reads immediately, then await flow cleanup.
   * Updates retain at most one notice and one question; withdrawal retires its answer capability.
   * Provider failures return fixed safe diagnostics, never provider error payloads.
   * @param provider - adapter-declared provider route, never an arbitrary credential key.
   * @param signal - caller and transport lifetime.
   * @returns interaction updates followed by confirmed authorization or cancellation.
   */
  @Remote({ mode: 'stream' })
  authorize(provider: string, signal: AbortSignal): AsyncIterable<ProviderAuthorizationFrame> {
    const controller = new AbortController()
    const lifetime = AbortSignal.any([signal, controller.signal, this.lifetime.signal])
    const iterate = async function* (this: ModelController): AsyncGenerator<ProviderAuthorizationFrame, void> {
      const key = this.authorizationKey(provider)
      const authorization = this.ctx.get('authorization')
      if (key === undefined || authorization === undefined || !(await this.describeAuthorization(provider)).available) {
        throw authorizationFailure('unavailable')
      }
      let state: Extract<ProviderAuthorizationFrame, { type: 'update' }> = { type: 'update' }
      let revision = 0
      let wake = (): void => undefined
      const result: { settled?: ProviderAuthorizationFrame; failed: boolean } = { failed: false }
      const changed = (): void => { revision++; wake() }
      const prompt = async (question: AuthorizationPrompt): Promise<string> => {
        const id = brandString<ProviderAuthorizationPromptId>(randomUUID())
        const pending = Promise.withResolvers<string>()
        const withdrawn = (): void => { pending.reject(authorizationFailure('invalid-answer')) }
        const promptSignal = question.signal === undefined ? lifetime : AbortSignal.any([lifetime, question.signal])
        if (promptSignal.aborted) throw authorizationFailure('invalid-answer')
        promptSignal.addEventListener('abort', withdrawn, { once: true })
        this.answers.set(id, (answer) => {
          if (question.kind === 'select' && !question.options.some(option => option.id === answer)) {
            throw authorizationFailure('invalid-answer')
          }
          this.answers.delete(id)
          pending.resolve(answer)
        })
        let projected: ProviderAuthorizationPrompt
        if (question.kind === 'select') {
          projected = { id, kind: 'select', message: question.message, options: question.options.map(option => ({
            id: option.id, label: option.label,
            ...option.description === undefined ? {} : { description: option.description },
          })) }
        } else {
          projected = {
            id, kind: question.kind, message: question.message,
            ...question.placeholder === undefined ? {} : { placeholder: question.placeholder },
          }
        }
        state = { ...state, prompt: projected }
        changed()
        try { return await pending.promise }
        finally {
          promptSignal.removeEventListener('abort', withdrawn)
          this.answers.delete(id)
          if (state.prompt?.id === id) { state = { type: 'update', ...state.notice === undefined ? {} : { notice: state.notice } }; changed() }
        }
      }
      const done = authorization.begin({
        key, method: 'oauth', signal: lifetime,
        interaction: {
          notify: (notice) => {
            if (lifetime.aborted) return
            const url = safeAuthorizationUrl(notice.url)
            const previous = notice.url === undefined && notice.code === undefined ? state.notice : undefined
            state = { ...state, notice: {
              ...previous,
              message: notice.message,
              ...url === undefined ? {} : { url },
              ...notice.code === undefined ? {} : { code: notice.code },
            } }
            changed()
          },
          prompt,
        },
      }).then(
        (outcome) => { result.settled = { type: 'settled', status: outcome.status }; changed() },
        () => { result.failed = true; changed() },
      )
      try {
        let seen = 0
        while (true) {
          if (revision !== seen) {
            seen = revision
            if (result.failed) throw authorizationFailure('failed')
            if (result.settled !== undefined) { yield result.settled; return }
            yield state
          } else await new Promise<void>((resolve) => { wake = resolve })
        }
      } finally {
        controller.abort()
        await done
      }
    }
    const iterator = iterate.call(this)
    const close = iterator.return.bind(iterator)
    const fail = iterator.throw.bind(iterator)
    // Generator close requests queue behind next(); abort must wake that pending read first.
    return Object.assign(iterator, {
      return: (value: void | PromiseLike<void>) => { controller.abort(); return close(value) },
      throw: (error?: unknown) => { controller.abort(); return fail(error) },
    })
  }

  /**
   * Answer one active sign-in question using its single-use capability; invalid choices do not consume it.
   * @param id - unpredictable capability received by the initiating stream.
   * @param answer - typed value or option id; never returned or logged.
   * @throws RemoteError when the question has ended or the answer is invalid.
   */
  @Remote
  answerAuthorization(id: ProviderAuthorizationPromptId, answer: string): void {
    const accept = this.answers.get(id)
    if (accept === undefined || answer.length > 65_536) {
      throw authorizationFailure('invalid-answer')
    }
    accept(answer)
  }

  private authorizationKey(provider: string) {
    return this.ctx.llm.listConfigurableProviders().find(entry => entry.provider === provider)?.authorizationKey
  }

  /**
   * Make the default an account model after login when no provider API key is configured.
   * A saved default naming a listed account model is retained with its reasoning effort.
   * @returns after saving the first available model or retaining the existing default.
   */
  @Remote
  async initializeDefaultModel(): Promise<void> {
    const provider = 'deepseek-account'
    if (await hasProviderApiKey(this.ctx)) return
    const catalog = await buildModelCatalog(this.ctx)
    const models = catalog.groups.find(group => group.id === provider)?.models ?? []
    const model = models[0]
    if (model === undefined) throw new RemoteError('models/provider-models-unavailable',
      `provider "${provider}" has no available models`, { provider })
    const saved = this.ctx.agentDefaultModel.currentSelection()
    if (saved.provider === provider && models.some(listed => listed.id === saved.model)) return
    const selection = { provider, model: model.id,
      ...model.reasoning?.defaultEffort === undefined ? {}
        : { reasoningEffort: brandString<ReasoningEffortId>(model.reasoning.defaultEffort) },
    }
    await this.ctx.agentDefaultModel.saveSelection(selection)
  }

  /**
   * Describe every currently routable model for Host-generation selectors.
   * @returns provider-grouped models, the deployment default, and isolated provider failures.
   */
  @Remote
  catalog(): Promise<ModelCatalog> {
    return buildModelCatalog(this.ctx)
  }
}
