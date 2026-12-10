// hooks/useSyncEngineStatus.ts
//
// Statut du moteur de synchronisation (utils/dataSync/engine/SyncEngine).

import { useEffect, useState } from 'react';
import { syncEngine, EngineStatus } from '@/utils/dataSync/engine/SyncEngine';

export const useSyncEngineStatus = (): EngineStatus => {
  const [status, setStatus] = useState<EngineStatus>(() => syncEngine.getStatus());
  useEffect(() => {
    setStatus(syncEngine.getStatus());
    return syncEngine.subscribe(setStatus);
  }, []);
  return status;
};
