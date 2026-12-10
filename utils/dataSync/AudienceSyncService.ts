// utils/dataSync/AudienceSyncService.ts
//
// Résultats d'audience (OI, CSS, CRPC…) — coffre `audience`. Canal du moteur
// de synchronisation : le serveur fait foi, seules les saisies locales en
// attente y sont réappliquées (une suppression locale en attente reste une
// suppression : elle ne ressuscite plus par le jeu des horodatages).

import { APP_CONFIG } from '@/config/constants';
import { ResultatAudience } from '@/types/audienceTypes';
import { AudienceSyncFile } from '@/types/globalSyncTypes';
import { migrateLegacyResultats } from '@/utils/audienceLegacy';
import { emitSyncCompleted } from './globalSyncCommon';
import { syncEngine } from './engine/SyncEngine';
import { localStore, asRecord, withMetadata } from './engine/localStore';

const CHANNEL = 'audience';

type Audience = { audienceResultats: Record<string, ResultatAudience> };

const local = localStore<Audience>({
  audienceResultats: { key: APP_CONFIG.STORAGE_KEYS.AUDIENCE_RESULTATS, fallback: {}, sanitize: asRecord },
});

// Premier passage d'un poste : arbitrage historique, la saisie la plus récente gagne.
function byModifiedAt(local: Record<string, ResultatAudience>, server: Record<string, ResultatAudience>) {
  const out: Record<string, ResultatAudience> = { ...server };
  for (const [k, l] of Object.entries(local)) {
    const s = out[k];
    out[k] = !s || (l.modifiedAt || '') >= (s.modifiedAt || '') ? l : s;
  }
  return out;
}

function register(): void {
  if (syncEngine.has(CHANNEL)) return;
  syncEngine.register<Audience>({
    id: CHANNEL,
    label: 'Résultats d’audience',
    essential: true,
    vault: () => 'audience',
    read: local.read,
    write: local.write,
    decode: (p) => ({ audienceResultats: asRecord<ResultatAudience>((p as Partial<AudienceSyncFile> | null)?.audienceResultats) }),
    encode: (v, prev) => withMetadata<Audience>(v, prev),
    // Clés nues historiques (« 123 ») ramenées à la clé composite (« crimorg__123 »).
    normalize: (v) => ({ audienceResultats: migrateLegacyResultats(v.audienceResultats).migrated }),
    bootstrap: (l, s) => ({ audienceResultats: byModifiedAt(l.audienceResultats, s.audienceResultats) }),
    afterApply: () => emitSyncCompleted('audience'),
  });
}

export class AudienceSyncService {
  private static instance: AudienceSyncService;

  static getInstance(): AudienceSyncService {
    if (!AudienceSyncService.instance) AudienceSyncService.instance = new AudienceSyncService();
    return AudienceSyncService.instance;
  }

  startPeriodic(): void { register(); }
  stopPeriodic(): void { /* cycle global du moteur */ }

  async sync(): Promise<void> {
    register();
    await syncEngine.sync(CHANNEL);
  }

  /**
   * Après une saisie ou une suppression locale : transmission groupée.
   * (`touchedKey` : conservé pour compatibilité — la fusion à trois points
   * sait seule ce qui a été modifié localement.)
   */
  schedulePush(_touchedKey?: string): void {
    register();
    syncEngine.schedule(CHANNEL, 800);
  }

  async flushPending(): Promise<void> {
    await syncEngine.flush(CHANNEL);
  }

  isInitialized(): boolean {
    return !!syncEngine.getChannelStatus(CHANNEL)?.lastSyncedAt;
  }
}

export const audienceSyncService = AudienceSyncService.getInstance();
