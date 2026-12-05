import Stripe from 'stripe';
import type { StripeBillingClient, WorkerEnv } from './types';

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

/** Resolves the active Stripe client (supporting clean test injection via `STRIPE_CLIENT_OVERRIDE`). */
export function resolveStripeClient(env: WorkerEnv): StripeBillingClient | null {
  if (env.STRIPE_CLIENT_OVERRIDE) return env.STRIPE_CLIENT_OVERRIDE;
  const secretKey = env.STRIPE_SECRET_KEY?.trim();
  if (!secretKey) return null;
  return createStripeClient(secretKey) as unknown as StripeBillingClient;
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
