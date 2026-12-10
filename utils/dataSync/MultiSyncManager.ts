// utils/dataSync/MultiSyncManager.ts
//
// Synchronisation des enquêtes, un coffre serveur par contentieux (`ctx-<id>`).
// Chaque contentieux accessible est un canal du moteur unique
// (engine/SyncEngine) : le serveur fait foi, la copie locale (clés
// `ctx_<id>_*`) n'est que la version de secours et le support des
// modifications en attente. Les contentieux en lecture seule suivent le
// serveur sans jamais y écrire.
//
// Ce module garde l'interface historique (initialize, triggerSync,
// sauvegardes…) et démarre aussi les autres canaux partagés.

import { DataMergeService } from './DataMergeService';
import { SiralBridge } from '../siralBridge';
import { ContentieuxManager } from '../contentieuxManager';
import { tagSyncService } from './TagSyncService';
import { audienceSyncService } from './AudienceSyncService';
import { alertSyncService } from './AlertSyncService';
import { deletedIdsSyncService } from './DeletedIdsSyncService';
import { scopeEnqueteTombstones, enqueteTombstoneKey } from './deletedEnqueteScope';
import { contentieuxAlertsSyncService } from './ContentieuxAlertsSyncService';
import { getCurrentUserInfo } from './globalSyncCommon';
import { syncEngine, SyncOutcome } from './engine/SyncEngine';
import { localStore, asArray, asRecord } from './engine/localStore';
import { Merge3Options } from './engine/merge3';
import { dedupeDocuments } from '@/utils/documents/dedupeDocuments';
import { mergeModifications, mergeLastViewedBy } from '@/utils/modificationLogger';
import { SyncData, SyncStatus, SyncResult, SyncMetadata } from '@/types/dataSyncTypes';
import { ContentieuxId, ContentieuxDefinition } from '@/types/userTypes';
import { Enquete } from '@/types/interfaces';

/**
 * Flush des sauvegardes locales en attente, appelé AVANT chaque lecture des
 * données locales pour la sync. Le store d'enquêtes persiste avec un throttle :
 * sans ce flush, une sync tombant dans la fenêtre de throttle lisait un cache
 * périmé. Enregistré par l'UI (app/page.tsx) via `registerMultiSyncPreFlush`.
 */
let _preSyncFlush: (() => Promise<void>) | null = null;
export function registerMultiSyncPreFlush(cb: (() => Promise<void>) | null): void {
  _preSyncFlush = cb;
}

// ─── Canal d'un contentieux ──────────────────────────────────────────────────

type CtxData = Pick<SyncData, 'enquetes' | 'audienceResultats' | 'customTags' | 'alertRules'> & {
  alertValidations: NonNullable<SyncData['alertValidations']>;
};
type CtxContent = CtxData & {
  deletedIds: number[];
  deletedActeIds: number[];
  deletedCRIds: number[];
  deletedMECIds: number[];
};

const TOMBSTONE_FIELDS = ['deletedIds', 'deletedActeIds', 'deletedCRIds', 'deletedMECIds'] as const;

const latest = (a: unknown, b: unknown) => (String(a ?? '') > String(b ?? '') ? a : b);

const CTX_MERGE: Merge3Options = {
  resolve: {
    // Horodatage de modification : il change à chaque édition, deux éditions
    // concurrentes de champs différents ne sont pas un conflit.
    dateMiseAJour: latest,
    modifications: (l, s) => mergeModifications(l as Enquete['modifications'], s as Enquete['modifications']),
    lastViewedBy: (l, s) => mergeLastViewedBy(l as Record<string, string>, s as Record<string, string>),
  },
};

const channelId = (id: ContentieuxId) => `ctx:${id}`;

function numbers(raw: unknown): number[] {
  return asArray<unknown>(raw).filter((n): n is number => typeof n === 'number');
}

function tombIds(raw: unknown): number[] {
  return asArray<{ id?: unknown }>(raw).map(e => e?.id).filter((n): n is number => typeof n === 'number');
}

/** Sous-éléments supprimés retirés, pièces dédoublonnées. Idempotent. */
function normalizeCtx(v: CtxContent): CtxContent {
  const actes = new Set(v.deletedActeIds);
  const crs = new Set(v.deletedCRIds);
  const mecs = new Set(v.deletedMECIds);
  const enquetes = v.enquetes.map(e => {
    const next: Enquete = {
      ...e,
      comptesRendus: (e.comptesRendus || []).filter(c => !crs.has(c.id)),
      misEnCause: (e.misEnCause || []).filter(m => !mecs.has(m.id)),
      actes: (e.actes || []).filter(a => !actes.has(a.id)),
      ecoutes: (e.ecoutes || []).filter(a => !actes.has(a.id)),
      geolocalisations: (e.geolocalisations || []).filter(a => !actes.has(a.id)),
      documents: dedupeDocuments(e.documents || []),
    };
    // Rien retiré : on garde l'objet tel quel (pas de champ vide ajouté).
    const same = (['comptesRendus', 'misEnCause', 'actes', 'ecoutes', 'geolocalisations', 'documents'] as const)
      .every(k => (next[k] as unknown[]).length === ((e[k] as unknown[] | undefined)?.length ?? 0));
    return same ? e : next;
  });
  return { ...v, enquetes };
}

function toSyncData(v: CtxContent): SyncData {
  return { ...v, version: 1 };
}

function fromSyncData(d: SyncData): CtxContent {
  return {
    enquetes: asArray(d.enquetes),
    audienceResultats: asRecord(d.audienceResultats),
    customTags: asArray(d.customTags),
    alertRules: asArray(d.alertRules),
    alertValidations: asRecord(d.alertValidations),
    deletedIds: numbers(d.deletedIds),
    deletedActeIds: numbers(d.deletedActeIds),
    deletedCRIds: numbers(d.deletedCRIds),
    deletedMECIds: numbers(d.deletedMECIds),
  };
}

/** Ajoute aux vestiges globaux ceux reçus du coffre (jamais de retrait). */
async function mergeTombstonesToLocal(key: string, ids: number[], contentieux?: string): Promise<void> {
  if (ids.length === 0) return;
  type Tomb = { id: number; contentieux?: string; deletedAt: string };
  const existing = await SiralBridge.getData<Tomb[]>(key, []);
  const arr = Array.isArray(existing) ? existing : [];
  // Enquêtes : clé (contentieux, id) — un même id vit dans plusieurs contentieux.
  const keyOf = contentieux
    ? (t: { id: number; contentieux?: string }) => enqueteTombstoneKey(t)
    : (t: { id: number }) => String(t.id);
  const byKey = new Map<string, Tomb>();
  for (const t of arr) if (t && typeof t.id === 'number') byKey.set(keyOf(t), t);
  const now = new Date().toISOString();
  for (const id of ids) {
    const entry: Tomb = contentieux ? { id, contentieux, deletedAt: now } : { id, deletedAt: now };
    if (!byKey.has(keyOf(entry))) byKey.set(keyOf(entry), entry);
  }
  if (byKey.size !== arr.length) await SiralBridge.setData(key, Array.from(byKey.values()));
}

function registerContentieux(id: ContentieuxId, def: ContentieuxDefinition, mode: 'read_write' | 'read_only'): void {
  const prefix = (k: string) => `ctx_${id}_${k}`;
  const store = localStore<CtxData>({
    enquetes: { key: prefix('enquetes'), fallback: [], sanitize: asArray },
    audienceResultats: { key: prefix('audienceResultats'), fallback: {}, sanitize: asRecord },
    customTags: { key: prefix('customTags'), fallback: [], sanitize: asArray },
    alertRules: { key: prefix('alertRules'), fallback: [], sanitize: asArray },
    alertValidations: { key: prefix('alertValidations'), fallback: {}, sanitize: asRecord },
  }, CTX_MERGE);
  const pickData = (v: CtxContent): CtxData => ({
    enquetes: v.enquetes,
    audienceResultats: v.audienceResultats,
    customTags: v.customTags,
    alertRules: v.alertRules,
    alertValidations: v.alertValidations,
  });

  syncEngine.register<CtxContent>({
    id: channelId(id),
    label: def.label || id,
    vault: () => `ctx-${id}`,
    essential: true,
    readOnly: () => mode === 'read_only',
    prepare: async () => {
      if (_preSyncFlush) {
        try { await _preSyncFlush(); } catch { /* flush best-effort */ }
      }
    },
    read: async () => {
      // Vestiges de suppression : clés globales (canal deleted-ids), relues
      // ici pour être transmises avec le coffre du contentieux.
      const [data, enq, acte, cr, mec] = await Promise.all([
        store.read(),
        SiralBridge.getData<Array<{ id: number; contentieux?: string }>>('deleted_ids', []),
        SiralBridge.getData('deleted_acte_ids', []),
        SiralBridge.getData('deleted_cr_ids', []),
        SiralBridge.getData('deleted_mec_ids', []),
      ]);
      return {
        ...data,
        // Limités à CE contentieux (+ vestiges globaux) : un id supprimé
        // ailleurs ne doit pas atteindre l'enquête homonyme d'ici.
        deletedIds: scopeEnqueteTombstones(enq, id),
        deletedActeIds: tombIds(acte),
        deletedCRIds: tombIds(cr),
        deletedMECIds: tombIds(mec),
      };
    },
    write: async (value, before) => {
      await store.write(pickData(value), pickData(before));
      await mergeTombstonesToLocal('deleted_ids', value.deletedIds, id);
      await mergeTombstonesToLocal('deleted_acte_ids', value.deletedActeIds);
      await mergeTombstonesToLocal('deleted_cr_ids', value.deletedCRIds);
      await mergeTombstonesToLocal('deleted_mec_ids', value.deletedMECIds);
      await ContentieuxManager.getInstance().replaceData(id, pickData(value));
      // Le store d'enquêtes peut avoir été initialisé avant l'arrivée de la
      // version serveur : on le prévient (il recharge depuis la copie locale).
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('siral-pull-applied', { detail: { contentieuxId: id } }));
      }
    },
    decode: payload => fromSyncData(((payload as { data?: SyncData } | null)?.data ?? {}) as SyncData),
    encode: async (value, previous) => {
      const prev = ((previous as { data?: SyncData } | null)?.data ?? {}) as Partial<SyncData>;
      const user = await getCurrentUserInfo();
      const version = (Number(prev.version) || 0) + 1;
      const metadata: SyncMetadata = {
        lastModified: new Date().toISOString(),
        modifiedBy: user.displayName,
        computerName: user.computerName,
        version,
      };
      // `...prev` : champs du coffre que ce poste ne gère pas (demandes de tags).
      return { data: { ...prev, ...value, version }, metadata };
    },
    normalize: normalizeCtx,
    // Premier passage de ce poste : arbitrage historique (union par id, la
    // version la plus récente de chaque enquête).
    bootstrap: (local, server) =>
      fromSyncData(DataMergeService.intelligentMerge(toSyncData(local), toSyncData(server)).merged),
    merge: CTX_MERGE,
  });
}

function toResult(o: SyncOutcome): SyncResult {
  const timestamp = new Date().toISOString();
  switch (o.status) {
    case 'ok':
      return { success: true, timestamp, action: o.pulled || o.pushed ? 'auto_merged' : 'no_conflicts' };
    case 'offline':
      return { success: false, timestamp, action: 'error', error: 'Serveur inaccessible' };
    case 'inactive':
      return { success: false, timestamp, action: 'error', error: 'Contentieux non chargé' };
    default:
      return { success: false, timestamp, action: 'error', error: o.error };
  }
}

// ─── Gestionnaire ────────────────────────────────────────────────────────────

export class MultiSyncManager {
  private static instance: MultiSyncManager;
  private ids: ContentieuxId[] = [];
  private currentUser = 'Utilisateur Inconnu';

  private constructor() {}

  public static getInstance(): MultiSyncManager {
    if (!MultiSyncManager.instance) {
      MultiSyncManager.instance = new MultiSyncManager();
    }
    return MultiSyncManager.instance;
  }

  /**
   * Enregistre les canaux (contentieux accessibles + données partagées) et
   * démarre la boucle du moteur. Ne synchronise rien elle-même : le premier
   * passage est `syncEngine.initialSync` (cf. useUserStore).
   */
  public async initialize(
    definitions: ContentieuxDefinition[],
    accessibleIds: ContentieuxId[],
    syncModes: Map<ContentieuxId, 'read_write' | 'read_only'>
  ): Promise<void> {
    this.stopAll();
    if (!SiralBridge.isAvailable()) return;

    getCurrentUserInfo().then(u => { this.currentUser = u.displayName; }).catch(() => {});

    for (const def of definitions) {
      if (!accessibleIds.includes(def.id)) continue;
      registerContentieux(def.id, def, syncModes.get(def.id) || 'read_only');
      this.ids.push(def.id);
    }

    deletedIdsSyncService.startPeriodic();
    tagSyncService.startPeriodic();
    audienceSyncService.startPeriodic();
    alertSyncService.startPeriodic();
    for (const id of accessibleIds) contentieuxAlertsSyncService.startPeriodic(id);

    syncEngine.start();
  }

  public stopAll(): void {
    for (const id of this.ids) {
      contentieuxAlertsSyncService.stopPeriodic(id);
      syncEngine.unregister(channelId(id));
    }
    this.ids = [];
    tagSyncService.stopPeriodic();
    audienceSyncService.stopPeriodic();
    alertSyncService.stopPeriodic();
    deletedIdsSyncService.stopPeriodic();
    syncEngine.stop();
  }

  /** Après une sauvegarde locale : transmission groupée au serveur. */
  public triggerPostSaveSync(contentieuxId: ContentieuxId): void {
    if (syncEngine.has(channelId(contentieuxId))) syncEngine.schedule(channelId(contentieuxId), 2000);
  }

  /**
   * Synchronisation immédiate. Un cycle déjà en cours a pu lire le serveur
   * avant la dernière écriture d'un collègue (ou de l'attaché) : on l'attend,
   * puis on en relance un.
   */
  public async triggerSync(contentieuxId: ContentieuxId): Promise<SyncResult> {
    const id = channelId(contentieuxId);
    if (!syncEngine.has(id)) return toResult({ status: 'inactive' });
    await syncEngine.flush(id);
    return toResult(await syncEngine.sync(id));
  }

  public async triggerSyncAll(): Promise<Map<ContentieuxId, SyncResult>> {
    const results = new Map<ContentieuxId, SyncResult>();
    await Promise.all(this.ids.map(async id => { results.set(id, await this.triggerSync(id)); }));
    return results;
  }

  public getStatus(contentieuxId: ContentieuxId): SyncStatus | null {
    const st = syncEngine.getChannelStatus(channelId(contentieuxId));
    if (!st) return null;
    return {
      isOnline: syncEngine.getStatus().online,
      isSync: st.syncing,
      lastSyncAttempt: st.lastSyncedAt,
      lastSuccessfulSync: st.lastSyncedAt,
      currentUser: this.currentUser,
    };
  }

  /**
   * Statut consolidé pour l'indicateur global : en ligne si le dernier échange
   * a abouti, synchro en cours si un contentieux synchronise, date la plus
   * récente. Null tant qu'aucun contentieux n'est enregistré.
   */
  public getAggregateStatus(): SyncStatus | null {
    const statuses = this.ids.map(id => this.getStatus(id)).filter((s): s is SyncStatus => !!s);
    if (statuses.length === 0) return null;
    const mostRecent = (dates: Array<string | null>): string | null =>
      dates.filter((d): d is string => !!d).sort().reverse()[0] || null;
    return {
      isOnline: statuses[0].isOnline,
      isSync: statuses.some(s => s.isSync),
      lastSyncAttempt: mostRecent(statuses.map(s => s.lastSyncAttempt)),
      lastSuccessfulSync: mostRecent(statuses.map(s => s.lastSuccessfulSync)),
      currentUser: this.currentUser,
    };
  }

  /** Versions antérieures du coffre d'un contentieux (historique serveur). */
  public async listBackups(contentieuxId: ContentieuxId): Promise<string[]> {
    try {
      return (await window.siralBridge?.dataSync_listContentieuxBackups?.(contentieuxId)) ?? [];
    } catch {
      return [];
    }
  }

  /** Restaure une version antérieure : elle devient la version serveur ET locale. */
  public async restoreFromBackup(contentieuxId: ContentieuxId, filename: string): Promise<boolean> {
    try {
      const backup = await window.siralBridge?.dataSync_readContentieuxBackup?.(contentieuxId, filename);
      if (!backup) return false;
      const data = ((backup as { data?: SyncData }).data ?? backup) as SyncData;
      return await syncEngine.replace<CtxContent>(channelId(contentieuxId), () => fromSyncData(data));
    } catch (error) {
      console.error(`❌ Sync[${contentieuxId}]: Échec restauration`, error);
      return false;
    }
  }

  /** Impose la copie locale au serveur (réparation manuelle). */
  public async repairWithLocalData(contentieuxId: ContentieuxId): Promise<boolean> {
    try {
      return await syncEngine.replace<CtxContent>(channelId(contentieuxId), local => local);
    } catch (error) {
      console.error(`❌ Sync[${contentieuxId}]: Échec réparation`, error);
      return false;
    }
  }
}
