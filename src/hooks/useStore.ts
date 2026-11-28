import { useSyncExternalStore } from 'react';
import type { WorkbenchStore, StoreState } from '../core/store';

/** 以 useSyncExternalStore 订阅框架无关的 store，保证 tearing-safe */
export function useWorkbenchStore(store: WorkbenchStore): StoreState {
  return useSyncExternalStore(
    store.subscribe,
    () => store.getState(),
    () => store.getState(),
  );
}
