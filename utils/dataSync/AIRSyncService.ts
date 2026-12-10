// utils/dataSync/AIRSyncService.ts
//
// Synchronisation du module AIR : mesures PRIVÉES par utilisateur,
// partageables sur déclaration réciproque (cf. engine/partnerSync.ts).
//
// Stockage local (copie de secours) :
//   - mesures    : `air_mesures__<windowsUsername>`         (clé partagée avec useAIR)
//   - vestiges   : `air_mesures_deleted__<windowsUsername>`
//   - partage    : `air_mesures_share__<windowsUsername>`
// Coffres serveur : `air-<user>` (personnel), `air-shared__a__b` (groupe).
// Identité d'une mesure : `refAEM`.

import { APP_CONFIG } from '@/config/constants';
import type { AIRImportData } from '@/types/interfaces';
import type { AIRTombstone } from '@/types/airSyncTypes';
import {
  PartnerSyncService,
  type PartnerSyncStatus,
  type PartnerSyncResult,
  type PartnerShareConfig,
  type PartnerShareLinkStatus,
  type PartnerShareState,
} from './engine/partnerSync';

export type AIRSyncStatus = PartnerSyncStatus;
export type AIRSyncResult = PartnerSyncResult;
export type AIRShareConfig = PartnerShareConfig;
export type AIRShareLinkStatus = PartnerShareLinkStatus;
export type AIRShareState = PartnerShareState;

export const airSyncService = new PartnerSyncService<AIRImportData, AIRTombstone>({
  id: 'air',
  label: 'AIR',
  prefix: 'air',
  storageBase: APP_CONFIG.STORAGE_KEYS.AIR_MESURES,
  itemsField: 'mesures',
  tombsField: 'deletedRefs',
  keyField: 'refAEM',
  itemTime: m => Date.parse(m.dateMiseAJour || '') || 0,
  syncEvent: 'air-sync-completed',
  shareEvent: 'air-share-changed',
  listUsers: () => window.siralBridge?.airSync_listUsers?.(''),
  listBackups: user => window.siralBridge?.airSync_listBackups?.('', user),
  readBackup: (user, filename) => window.siralBridge?.airSync_readBackup?.('', user, filename),
});
