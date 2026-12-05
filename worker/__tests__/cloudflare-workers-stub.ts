import type { DoStorageAdapter } from '../types';

export interface StubDurableObjectState {
  readonly id: { toString(): string };
  readonly storage: DoStorageAdapter;
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
  waitUntil(promise: Promise<unknown>): void;
}

/**
 * Lightweight runtime stub for `cloudflare:workers` used only by Node-based Vitest runs
 * (`vitest.config.ts`). Real Workers deploys and `vitest.worker.config.ts` resolve the native
 * workerd `cloudflare:workers` runtime module.
 */
export class DurableObject<Env = unknown> {
  protected readonly ctx: StubDurableObjectState;
  protected readonly env: Env;

  constructor(ctx: StubDurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }
}
