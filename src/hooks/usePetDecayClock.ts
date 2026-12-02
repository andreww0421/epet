import { useEffect, useRef } from 'react';
import { isWorkspaceAccess, workspaceAccessKey, type WorkspaceAccess, type WorkspaceRole } from '../../shared/contracts/workspace';
import { canWriteWorkspace } from '../auth/workspaceAccess';
import { isDraftDataWithinAccess } from '../services/workspaceDrafts';
import { getStoreSessionGeneration, useStore } from '../store/useStore';
import type { BackendSyncStatus } from './useBackendSync';

type PetDecayClock = {
  enabled: boolean;
  status: BackendSyncStatus;
  access: WorkspaceAccess | null;
  generation: number | null;
  workspaceId: string | null;
  userId: string | null;
  role: WorkspaceRole | null;
};

/** Settle elapsed intervals only after server-authorized hydration and sync. */
export const usePetDecayClock = (options: PetDecayClock) => {
  const latest = useRef(options);
  latest.current = options;
  const key = options.access ? workspaceAccessKey(options.access) : null;
  const ready = options.enabled && canWriteWorkspace(options.role) &&
    (options.status === 'connected' || options.status === 'saving');

  useEffect(() => {
    if (!ready || !key) return;
    const settle = () => {
      const current = latest.current;
      const access = current.access;
      if (!current.enabled ||
          (current.status !== 'connected' && current.status !== 'saving') ||
          !isWorkspaceAccess(access) || !canWriteWorkspace(access.role) ||
          workspaceAccessKey(access) !== key ||
          access.userId !== current.userId || access.workspaceId !== current.workspaceId ||
          access.role !== current.role || current.generation === null ||
          current.generation !== getStoreSessionGeneration() ||
          document.visibilityState === 'hidden') return;
      const store = useStore.getState();
      if (!isDraftDataWithinAccess(store.data, access)) return;
      // Scoped teachers persist class cursors, never the shared workspace clock.
      store.triggerDecay(access.classIds === null);
    };
    settle();
    const timer = window.setInterval(settle, 60_000);
    window.addEventListener('focus', settle);
    document.addEventListener('visibilitychange', settle);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', settle);
      document.removeEventListener('visibilitychange', settle);
    };
  }, [ready, key, options.generation]);
};
