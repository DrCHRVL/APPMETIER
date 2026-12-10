// utils/dataSync/ContentieuxAlertsSyncService.ts
//
// Règles d'alertes PARTAGÉES d'un contentieux — coffre `ctx-alerts-<id>`.
// Canal du moteur de synchronisation (un canal par contentieux) : le serveur
// fait foi, seules les modifications locales en attente y sont réappliquées.

import { AlertRule } from '@/types/interfaces';
import { ContentieuxAlertsSyncFile } from '@/types/globalSyncTypes';
import { ContentieuxId } from '@/types/userTypes';
import { SiralBridge } from '@/utils/siralBridge';
import { emitSyncCompleted } from './globalSyncCommon';
import { syncEngine, vaultSegment } from './engine/SyncEngine';
import { localStore, asArray, withMetadata } from './engine/localStore';

type Rules = { rules: AlertRule[] };

const channelId = (c: ContentieuxId) => `ctx-alerts:${c}`;
const localKey = (c: ContentieuxId) => `shared_alerts_ctx_${c}`;

function register(contentieuxId: ContentieuxId): string {
  const id = channelId(contentieuxId);
  if (syncEngine.has(id)) return id;
  const local = localStore<Rules>({
    rules: { key: localKey(contentieuxId), fallback: [], sanitize: asArray },
  });
  syncEngine.register<Rules>({
    id,
    label: `Alertes ${contentieuxId}`,
    vault: () => `ctx-alerts-${vaultSegment(contentieuxId)}`,
    read: local.read,
    write: local.write,
    decode: (p) => ({ rules: asArray<AlertRule>((p as Partial<ContentieuxAlertsSyncFile> | null)?.rules) }),
    encode: (v, prev) => withMetadata({ contentieuxId, rules: v.rules }, prev),
    // Coffre absent : il n'est créé qu'avec des règles (amorçage explicite,
    // cf. seedFromLegacy) — jamais vide par simple passage d'un poste.
    createOnServer: (v) => v.rules.length > 0,
    // Premier passage d'un poste : les règles partagées du serveur font foi.
    bootstrap: (_l, s) => s,
    afterApply: () => emitSyncCompleted(`contentieuxAlerts:${contentieuxId}`),
  });
  return id;
}

export class ContentieuxAlertsSyncService {
  private static instance: ContentieuxAlertsSyncService;

  static getInstance(): ContentieuxAlertsSyncService {
    if (!ContentieuxAlertsSyncService.instance) {
      ContentieuxAlertsSyncService.instance = new ContentieuxAlertsSyncService();
    }
    return ContentieuxAlertsSyncService.instance;
  }

  /** Le moteur assure la synchronisation périodique de tous les canaux. */
  startPeriodic(contentieuxId: ContentieuxId): void { register(contentieuxId); }
  stopPeriodic(_contentieuxId: ContentieuxId): void { /* cycle global du moteur */ }

  async sync(contentieuxId: ContentieuxId): Promise<void> {
    await syncEngine.sync(register(contentieuxId));
  }

  /** Enregistre les règles localement puis les transmet aussitôt. */
  async saveRules(contentieuxId: ContentieuxId, rules: AlertRule[]): Promise<void> {
    const id = register(contentieuxId);
    await SiralBridge.setData(localKey(contentieuxId), rules);
    await SiralBridge.flush(localKey(contentieuxId));
    emitSyncCompleted(`contentieuxAlerts:${contentieuxId}`);
    await syncEngine.sync(id);
  }

  /**
   * Amorce le coffre partagé avec des règles (clés locales historiques ou
   * défauts), SEULEMENT s'il n'existe pas encore. Renvoie true si ces règles
   * sont désormais celles du contentieux.
   */
  async seedFromLegacy(contentieuxId: ContentieuxId, rules: AlertRule[]): Promise<boolean> {
    const id = register(contentieuxId);
    const before = await this.getRules(contentieuxId);
    if (before.length > 0) return false;
    await SiralBridge.setData(localKey(contentieuxId), rules);
    await SiralBridge.flush(localKey(contentieuxId));
    const outcome = await syncEngine.sync(id);
    if (outcome.status !== 'ok') return false;
    // Si un autre poste a amorcé entre-temps, ses règles (serveur) ont pris le pas.
    const after = await this.getRules(contentieuxId);
    emitSyncCompleted(`contentieuxAlerts:${contentieuxId}`);
    return after.length === rules.length && after.every((r, i) => r.id === rules[i].id);
  }

  async getRules(contentieuxId: ContentieuxId): Promise<AlertRule[]> {
    const raw = await SiralBridge.getData<AlertRule[]>(localKey(contentieuxId), []);
    return Array.isArray(raw) ? raw : [];
  }

  schedulePush(contentieuxId: ContentieuxId): void {
    syncEngine.schedule(register(contentieuxId), 800);
  }

  async flushPending(contentieuxId: ContentieuxId): Promise<void> {
    await syncEngine.flush(register(contentieuxId));
  }

  isInitialized(contentieuxId: ContentieuxId): boolean {
    return !!syncEngine.getChannelStatus(channelId(contentieuxId))?.lastSyncedAt;
  }
}

export const contentieuxAlertsSyncService = ContentieuxAlertsSyncService.getInstance();
