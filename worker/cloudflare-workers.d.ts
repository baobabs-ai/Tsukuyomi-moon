declare module 'cloudflare:workers' {
  import type { DoStorageAdapter, WorkerEnv } from './types';

  export interface DurableObjectId {
    toString(): string;
    equals(other: DurableObjectId): boolean;
    readonly name?: string;
  }

  export interface DurableObjectState {
    readonly id: DurableObjectId;
    readonly storage: DoStorageAdapter;
    blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
    waitUntil(promise: Promise<unknown>): void;
  }

  export class DurableObject<Env = WorkerEnv> {
    protected readonly ctx: DurableObjectState;
    protected readonly env: Env;
    constructor(ctx: DurableObjectState, env: Env);
  }

  export const env: WorkerEnv;

  export const exports: {
    default: {
      fetch(request: Request): Promise<Response>;
    };
  };
}

declare module 'cloudflare:test' {
  import type { DurableObjectState } from 'cloudflare:workers';

  export function runInDurableObject<O, R>(
    stub: unknown,
    callback: (instance: O, state: DurableObjectState) => R | Promise<R>,
  ): Promise<R>;

  export function runDurableObjectAlarm(stub: unknown): Promise<boolean>;

  export function evictDurableObject(
    stub: unknown,
    options?: { webSockets?: 'close' | 'hibernate' },
  ): Promise<void>;

  export function evictAllDurableObjects(options?: {
    webSockets?: 'close' | 'hibernate';
  }): Promise<void>;

  export function reset(): Promise<void>;
}
