/** Per-request facts that every audit row must carry, without threading them through each call. */
import { AsyncLocalStorage } from 'node:async_hooks';

export const requestContext = new AsyncLocalStorage<{ viaSupport: string | null }>();
