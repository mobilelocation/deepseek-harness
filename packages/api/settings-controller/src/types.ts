/**
 * Browser-safe failure vocabulary and model catalog values of the configuration
 * surfaces this package serves. The redacted views live with their seam in
 * `@deepseek-ai/dsh-settings/types`, whose Cordis event declarations already
 * register that file for the Client compilation face.
 *
 * @module @deepseek-ai/dsh-api-settings-controller/types
 */

import type { LlmModelBadge } from '@deepseek-ai/dsh-llm/types'
import type { Branded } from '@deepseek-ai/dsh-brand'

/** Unpredictable, single-use capability for answering one active sign-in question. */
export type ProviderAuthorizationPromptId = Branded<'ProviderAuthorizationPromptId'>

/** Sign-in availability and stored credential presence, never credential contents. */
export interface ProviderAuthorizationInfo {
  readonly available: boolean
  readonly configured: boolean
  readonly inFlight: boolean
}

/** One question from the provider, with no Host cancellation objects. */
export type ProviderAuthorizationPrompt = {
  readonly id: ProviderAuthorizationPromptId
  readonly message: string
} & ({
  readonly kind: 'text' | 'secret'
  readonly placeholder?: string
} | {
  readonly kind: 'select'
  readonly options: readonly { readonly id: string; readonly label: string; readonly description?: string }[]
})

/** Coalesced interaction state or the confirmed outcome of one sign-in stream. */
export type ProviderAuthorizationFrame = {
  readonly type: 'update'
  readonly notice?: { readonly message: string; readonly url?: string; readonly code?: string }
  readonly prompt?: ProviderAuthorizationPrompt
} | {
  readonly type: 'settled'
  readonly status: 'authorized' | 'cancelled'
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    /** Sign-in failed; the diagnostic intentionally excludes provider error text and credentials. */
    'models/authorization-failed': { readonly reason: 'unavailable' | 'failed' | 'invalid-answer' }
    /**
     * Every seam refusal that is not a stale write: an unregistered or malformed
     * namespace, a read-only provider, schema validation, storage.
     */
    'settings/rejected': { readonly ns: string }
    /**
     * The stored revision moved after the caller read it. Its own outcome rather
     * than an invalid request: the caller must re-read and re-apply.
     */
    'settings/conflict': { readonly ns: string; readonly expected: number; readonly actual: number }
    /**
     * The provider refused a valid credential write, for example because the
     * stored document no longer parses. The details name only the reference,
     * never the value.
     */
    'credential/rejected': { readonly ref: string }
    /** Default-model initialization cannot inspect configured provider API keys. */
    'models/provider-credentials-unavailable': Record<string, never>
    /** The account provider lists no model to save as the default. */
    'models/provider-models-unavailable': { readonly provider: string }
  }
}

/** Confirmation that the settings document was handed to the native editor. */
export interface SettingsDocumentOpenValue {
  readonly opened: true
}

/** One adapter-owned reasoning effort for an exact model route. */
export interface ModelReasoningEffort {
  readonly id: string
  readonly name: string
  readonly description?: string
}

/** Selectable reasoning metadata for one exact model route. */
export interface ModelReasoning {
  readonly efforts: readonly ModelReasoningEffort[]
  readonly defaultEffort?: string
}

/** One model displayed inside its provider group. */
export interface ModelCatalogModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly reasoning?: ModelReasoning
  /** Provider-authored label shown beside the name; display data only. */
  readonly badge?: LlmModelBadge
}

/** One provider and its successfully loaded model catalog. */
export interface ModelProviderGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly ModelCatalogModel[]
}

/** One provider whose model catalog lookup failed. */
export interface ModelCatalogFailure {
  readonly id: string
  readonly name: string
  readonly message: string
}

/** Exact model route saved as the deployment default. */
export interface ModelCatalogSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

/** Host-generation model catalog and the default used by unconfigured Sessions. */
export interface ModelCatalog {
  readonly default: ModelCatalogSelection
  /** Provider routes with at least one currently available catalog model. */
  readonly routableProviders: readonly string[]
  readonly groups: readonly ModelProviderGroup[]
  readonly failures: readonly ModelCatalogFailure[]
}
