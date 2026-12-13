/** Safe diagnostics and notice links for provider authorization Remote operations. */
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'

/**
 * Redact provider and credential-store failures before returning them to a client.
 * @param reason - safe failure classification.
 * @returns fixed diagnostic without provider error text or stored credentials.
 */
export function authorizationFailure(reason: 'unavailable' | 'failed' | 'invalid-answer'): RemoteError {
  return new RemoteError('models/authorization-failed', 'Provider sign-in could not be completed. Try again.', { reason })
}

/**
 * Keep only navigable HTTP notice links.
 * @param value - provider URL, or undefined when no link accompanies the notice.
 * @returns normalized HTTP URL; absent, malformed, or unsafe links return undefined.
 */
export function safeAuthorizationUrl(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined
  } catch (_error) {
    // Provider notices may contain a non-URL; the message still renders without a link.
    return undefined
  }
}
