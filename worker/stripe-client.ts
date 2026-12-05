import Stripe from 'stripe';

export const STRIPE_API_VERSION = '2026-09-30.endive' as const;

const subtleCryptoProvider = Stripe.createSubtleCryptoProvider();

/**
 * Creates a Cloudflare Workers-safe Stripe SDK client using Web Fetch + SubtleCrypto
 * (no `node:https`) pinned explicitly to the verified 2026 API version.
 */
export function createStripeClient(secretKey: string): Stripe {
  return new Stripe(secretKey, {
    apiVersion: STRIPE_API_VERSION as Stripe.LatestApiVersion,
    httpClient: Stripe.createFetchHttpClient(),
  });
}

/** Verifies an incoming Stripe webhook payload asynchronously via Web Crypto HMAC-SHA256. */
export async function verifyStripeWebhookEvent(
  rawBody: string,
  signatureHeader: string,
  webhookSecret: string,
): Promise<Stripe.Event> {
  const stripe = createStripeClient('sk_webhook_verify_placeholder');
  return stripe.webhooks.constructEventAsync(
    rawBody,
    signatureHeader,
    webhookSecret,
    undefined,
    subtleCryptoProvider,
  );
}
