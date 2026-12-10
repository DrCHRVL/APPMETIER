// utils/dataSync/InstructionSyncService.ts
//
// Synchronisation du module instruction : dossiers PRIVÉS par magistrat,
// partageables sur déclaration réciproque (cf. engine/partnerSync.ts).
//
// Stockage local (copie de secours) :
//   - dossiers   : `instructions__<windowsUsername>`  (clé partagée avec useInstructions)
//   - vestiges   : `instructions_deleted__<windowsUsername>`
//   - partage    : `instructions_share__<windowsUsername>`
// Coffres serveur : `instructions-<user>` (personnel), `instructions-shared__a__b` (groupe).

import { APP_CONFIG } from '@/config/constants';
import type { DossierInstruction } from '@/types/instructionTypes';
import type { InstructionTombstone } from '@/types/instructionSyncTypes';
import {
  PartnerSyncService,
  type PartnerSyncStatus,
  type PartnerSyncResult,
  type PartnerShareConfig,
  type PartnerShareLinkStatus,
  type PartnerShareState,
} from './engine/partnerSync';

export type InstructionSyncStatus = PartnerSyncStatus;
export type InstructionSyncResult = PartnerSyncResult;
export type InstructionShareConfig = PartnerShareConfig;
export type InstructionShareLinkStatus = PartnerShareLinkStatus;
export type InstructionShareState = PartnerShareState;

/**
 * Calcule, pour une liste de dossiers, le n° de parquet à AFFICHER en
 * désambiguïsant les doublons : si plusieurs dossiers portent le même n° de
 * parquet (cas d'une fusion entre magistrats), les occurrences suivantes
 * reçoivent un suffixe « (2) », « (3) »… La correction reste humaine ensuite.
 * Retourne une Map id → libellé d'affichage (seulement pour les dossiers en doublon).
 */
export function parquetDisplayMap(dossiers: Array<{ id: number; numeroParquet?: string }>): Map<number, string> {
  const seen = new Map<string, number>();
  const out = new Map<number, string>();
  // Ordre stable par id pour que le « (2) » tombe toujours sur le même dossier.
  for (const d of [...dossiers].sort((a, b) => a.id - b.id)) {
    const pq = (d.numeroParquet || '').trim();
    if (!pq) continue;
    const n = (seen.get(pq) || 0) + 1;
    seen.set(pq, n);
    if (n > 1) out.set(d.id, `${pq} (${n})`);
  }
  return out;
}

export const instructionSyncService = new PartnerSyncService<DossierInstruction, InstructionTombstone>({
  id: 'instructions',
  label: 'Instruction',
  prefix: 'instructions',
  storageBase: APP_CONFIG.STORAGE_KEYS.INSTRUCTIONS,
  itemsField: 'dossiers',
  tombsField: 'deletedIds',
  keyField: 'id',
  itemTime: d => Date.parse(d.dateMiseAJour || d.dateCreation || '') || 0,
  syncEvent: 'instructions-sync-completed',
  shareEvent: 'instruction-share-changed',
  listUsers: () => window.siralBridge?.instructionSync_listUsers?.(''),
  listBackups: user => window.siralBridge?.instructionSync_listBackups?.('', user),
  readBackup: (user, filename) => window.siralBridge?.instructionSync_readBackup?.('', user, filename),
});
