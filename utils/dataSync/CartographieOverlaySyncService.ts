// utils/dataSync/CartographieOverlaySyncService.ts
//
// Synchronisation dédiée des overlays cartographie : MEC ex nihilo, dossiers
// ex nihilo, liens renseignement, annotations de cluster, boosts de score
// MEC, et MEC épinglés au Top10. Permet à un collègue ouvrant le module
// cartographie de récupérer tous les ajouts manuels de l'équipe.
//
// Fichier serveur : P:\...\10_App METIER\cartographie-overlays.json
// Backups        : P:\...\10_App METIER\admin\backups\cartographie-overlays-*.json
//
// Stratégie de fusion :
//   - chaque entité (MEC, dossier, lien, annotation, boost) porte un
//     `updatedAt` → "le plus récent gagne par id" en cas de conflit
//   - tombstones par catégorie : un id supprimé sur un poste est conservé
//     dans la liste `deleted*` du fichier serveur jusqu'à expiration (TTL
//     30 jours). Au merge, l'entité est retirée des deux côtés. Évite
//     qu'un poste désynchronisé ressuscite un élément qu'un collègue
//     vient de supprimer.
//   - pinnedMecIds : union des deux ensembles, moins les ids présents dans
//     les tombstones `deletedPinnedMecIds`. Sans ce filtrage, désépingler en
//     local était silencieusement annulé au prochain pull (le serveur avait
//     encore l'épingle, l'union la ressuscitait).

import { CartographieOverlaySyncFile, CartographieTombstone } from '@/types/globalSyncTypes';
import {
  useCartographieOverlayStore,
  forceFlushCartographieOverlay,
  pruneCartographieTombstones,
  registerCartographieOverlayMutationListener,
  type CartographieTombstoneEntry,
  type ClusterAnnotation,
  type DossierExNihilo,
  type LienRenseignement,
  type MecCampAssignment,
  type MecExNihilo,
  type MecScoreBoost,
  type TagZoneAssignment,
} from '@/stores/useCartographieOverlayStore';
import { emitSyncCompleted } from './globalSyncCommon';
import { syncEngine } from './engine/SyncEngine';
import { withMetadata } from './engine/localStore';
import type { Merge3Options } from './engine/merge3';

const PUSH_DEBOUNCE_MS = 1500;
const CHANNEL = 'cartographie';

// Identité des éléments : id, sauf bonus et camps (un par MEC) et zones (une par tag).
const MERGE: Merge3Options = {
  arrayKeys: { mecScoreBoosts: 'mecId', mecCamps: 'mecId', tagZones: 'tag' },
};

interface WithIdAndUpdated { id: string; updatedAt?: number; createdAt?: number }

function isCartographieSyncAvailable(): boolean {
  return typeof window !== 'undefined'
    && !!window.siralBridge?.globalSync_pullCartographie
    && !!window.siralBridge?.globalSync_pushCartographie;
}

// ─── Helpers de merge ────────────────────────────────────────────────────────

/** Timestamp effectif pour comparer deux versions d'une entité. */
function tsOf(e: WithIdAndUpdated): number {
  return e.updatedAt || e.createdAt || 0;
}

/**
 * Merge deux listes d'entités identifiées par `id`, en prenant la version
 * la plus récente de chaque côté. Les tombstones (`deletedIds`) suppriment
 * définitivement les entrées correspondantes du résultat.
 */
function mergeWithTombstones<T extends WithIdAndUpdated>(
  local: T[],
  server: T[],
  tombstones: { id: string; deletedAt: number | string }[],
): T[] {
  // Convertir tombstones en map id → deletedAt (ms)
  const tombMap = new Map<string, number>();
  for (const t of tombstones) {
    const ts = typeof t.deletedAt === 'string' ? Date.parse(t.deletedAt) : t.deletedAt;
    if (!Number.isFinite(ts)) continue;
    const prev = tombMap.get(t.id) || 0;
    if (ts > prev) tombMap.set(t.id, ts);
  }

  // Build merged map by id.
  const merged = new Map<string, T>();
  for (const e of [...server, ...local]) {
    if (!e || !e.id) continue;
    const existing = merged.get(e.id);
    if (!existing) { merged.set(e.id, e); continue; }
    if (tsOf(e) > tsOf(existing)) merged.set(e.id, e);
  }

  // Filtrer par tombstone : si tombstone.deletedAt > entity.updatedAt → supprimé.
  const out: T[] = [];
  for (const [id, e] of merged) {
    const tombTs = tombMap.get(id);
    if (tombTs !== undefined && tombTs >= tsOf(e)) continue;
    out.push(e);
  }
  return out;
}

/** Merge l'union de deux listes de tombstones (par id, deletedAt le plus récent gagne). */
function mergeTombstones(
  local: CartographieTombstoneEntry[] | undefined,
  serverWire: CartographieTombstone[] | undefined,
): CartographieTombstoneEntry[] {
  const out = new Map<string, number>();
  for (const t of local || []) out.set(t.id, Math.max(out.get(t.id) || 0, t.deletedAt || 0));
  for (const t of serverWire || []) {
    const ts = Date.parse(t.deletedAt);
    if (!Number.isFinite(ts)) continue;
    out.set(t.id, Math.max(out.get(t.id) || 0, ts));
  }
  return Array.from(out, ([id, deletedAt]) => ({ id, deletedAt }));
}

/** Convertit une tombstone interne (deletedAt: number) au format wire (string ISO). */
function tombstonesToWire(list: CartographieTombstoneEntry[] | undefined): CartographieTombstone[] {
  if (!list) return [];
  return list.map(t => ({ id: t.id, deletedAt: new Date(t.deletedAt).toISOString() }));
}

/** Convertit un format wire (deletedAt: string ISO) en tombstones internes. */
function tombstonesFromWire(list: CartographieTombstone[] | undefined): CartographieTombstoneEntry[] {
  if (!list) return [];
  return list
    .map(t => ({ id: t.id, deletedAt: Date.parse(t.deletedAt) }))
    .filter(t => Number.isFinite(t.deletedAt));
}

// ─── Service ─────────────────────────────────────────────────────────────────

export class CartographieOverlaySyncService {
  private static instance: CartographieOverlaySyncService;

  static getInstance(): CartographieOverlaySyncService {
    if (!CartographieOverlaySyncService.instance) {
      CartographieOverlaySyncService.instance = new CartographieOverlaySyncService();
    }
    return CartographieOverlaySyncService.instance;
  }

  /**
   * Canal du moteur de synchronisation (coffre `cartographie`). La copie de
   * travail est le store en mémoire : lecture et écriture immédiates, aucune
   * édition ne s'intercale entre elles.
   */
  private register(): void {
    if (syncEngine.has(CHANNEL)) return;
    syncEngine.register<MergedSnapshot>({
      id: CHANNEL,
      label: 'Cartographie',
      vault: () => 'cartographie',
      prepare: async () => { pruneCartographieTombstones(); },
      read: async () => stripSynthetic(snapshotLocal()),
      write: async (value) => {
        useCartographieOverlayStore.getState().applyServerSnapshot(value);
        try {
          await forceFlushCartographieOverlay();
        } catch (err) {
          console.error('CartographieSync: écriture locale après fusion échouée', err);
        }
      },
      decode: (p) => stripSynthetic(serverFileToSnapshot((p || {}) as CartographieOverlaySyncFile)),
      encode: (v, prev) => withMetadata({
        pinnedMecIds: v.pinnedMecIds,
        mecsExNihilo: v.mecsExNihilo,
        dossiersExNihilo: v.dossiersExNihilo,
        liensRenseignement: v.liensRenseignement,
        clusterAnnotations: v.clusterAnnotations,
        mecScoreBoosts: v.mecScoreBoosts,
        mecCamps: v.mecCamps,
        tagZones: v.tagZones,
        deletedMecExNihiloIds: tombstonesToWire(v.deletedMecExNihiloIds),
        deletedDossierExNihiloIds: tombstonesToWire(v.deletedDossierExNihiloIds),
        deletedLienIds: tombstonesToWire(v.deletedLienIds),
        deletedClusterAnnotationIds: tombstonesToWire(v.deletedClusterAnnotationIds),
        deletedMecScoreBoostIds: tombstonesToWire(v.deletedMecScoreBoostIds),
        deletedMecCampIds: tombstonesToWire(v.deletedMecCampIds),
        deletedTagZones: tombstonesToWire(v.deletedTagZones),
        deletedPinnedMecIds: tombstonesToWire(v.deletedPinnedMecIds),
      }, prev),
      normalize: applyTombstones,
      bootstrap: (l, s) => mergeLegacy(withSynthetic(l), withSynthetic(s)),
      merge: MERGE,
      // pas de scope dédié pour l'instant — réutilise le scope existant
      afterApply: () => emitSyncCompleted('audience'),
    });
  }

  start(): void {
    this.register();
    registerCartographieOverlayMutationListener(() => this.schedulePush());
    void this.sync();
  }

  stop(): void {
    registerCartographieOverlayMutationListener(null);
  }

  /** Le moteur assure la synchronisation périodique de tous les canaux. */
  startPeriodic(): void { this.register(); }
  stopPeriodic(): void { /* cycle global du moteur */ }

  schedulePush(): void {
    this.register();
    syncEngine.schedule(CHANNEL, PUSH_DEBOUNCE_MS);
  }

  async flushPending(): Promise<void> {
    await syncEngine.flush(CHANNEL);
  }

  async sync(): Promise<void> {
    this.register();
    await syncEngine.sync(CHANNEL);
  }

  isInitialized(): boolean {
    return !!syncEngine.getChannelStatus(CHANNEL)?.lastSyncedAt;
  }
}

function snapshotLocal(): LocalSnapshot {
  const s = useCartographieOverlayStore.getState();
  return {
    pinnedMecIds: s.pinnedMecIds,
    mecsExNihilo: s.mecsExNihilo,
    dossiersExNihilo: s.dossiersExNihilo,
    liensRenseignement: s.liensRenseignement,
    clusterAnnotations: s.clusterAnnotations,
    mecScoreBoosts: s.mecScoreBoosts.map(b => ({ ...b, id: b.mecId })),
    mecCamps: (s.mecCamps || []).map(c => ({ ...c, id: c.mecId })),
    tagZones: s.tagZones || [],
    deletedMecExNihiloIds: s.deletedMecExNihiloIds || [],
    deletedDossierExNihiloIds: s.deletedDossierExNihiloIds || [],
    deletedLienIds: s.deletedLienIds || [],
    deletedClusterAnnotationIds: s.deletedClusterAnnotationIds || [],
    deletedMecScoreBoostIds: s.deletedMecScoreBoostIds || [],
    deletedMecCampIds: s.deletedMecCampIds || [],
    deletedTagZones: s.deletedTagZones || [],
    deletedPinnedMecIds: s.deletedPinnedMecIds || [],
  };
}

function serverFileToSnapshot(file: CartographieOverlaySyncFile): LocalSnapshot {
  return {
    pinnedMecIds: file.pinnedMecIds || [],
    mecsExNihilo: (file.mecsExNihilo || []) as MecExNihilo[],
    dossiersExNihilo: (file.dossiersExNihilo || []) as DossierExNihilo[],
    liensRenseignement: (file.liensRenseignement || []) as LienRenseignement[],
    clusterAnnotations: (file.clusterAnnotations || []) as ClusterAnnotation[],
    mecScoreBoosts: ((file.mecScoreBoosts || []) as MecScoreBoost[]).map(b => ({ ...b, id: b.mecId })),
    mecCamps: ((file.mecCamps || []) as MecCampAssignment[]).map(c => ({ ...c, id: c.mecId })),
    tagZones: (file.tagZones || []) as TagZoneAssignment[],
    deletedMecExNihiloIds: tombstonesFromWire(file.deletedMecExNihiloIds),
    deletedDossierExNihiloIds: tombstonesFromWire(file.deletedDossierExNihiloIds),
    deletedLienIds: tombstonesFromWire(file.deletedLienIds),
    deletedClusterAnnotationIds: tombstonesFromWire(file.deletedClusterAnnotationIds),
    deletedMecScoreBoostIds: tombstonesFromWire(file.deletedMecScoreBoostIds),
    deletedMecCampIds: tombstonesFromWire(file.deletedMecCampIds),
    deletedTagZones: tombstonesFromWire(file.deletedTagZones),
    deletedPinnedMecIds: tombstonesFromWire(file.deletedPinnedMecIds),
  };
}

/** Retire l'`id` synthétique (= mecId) des bonus et camps. */
function stripSynthetic(s: LocalSnapshot): MergedSnapshot {
  const strip = <T extends { id?: string }>(arr: T[]) => arr.map(({ id: _id, ...rest }) => { void _id; return rest; });
  return {
    ...s,
    mecScoreBoosts: strip(s.mecScoreBoosts) as MecScoreBoost[],
    mecCamps: strip(s.mecCamps) as MecCampAssignment[],
  };
}

function withSynthetic(s: MergedSnapshot): LocalSnapshot {
  return {
    ...s,
    mecScoreBoosts: s.mecScoreBoosts.map(b => ({ ...b, id: b.mecId })),
    mecCamps: s.mecCamps.map(c => ({ ...c, id: c.mecId })),
  };
}

/**
 * Applique les vestiges de suppression : une entité supprimée (vestige plus
 * récent que sa dernière modification) disparaît, sur quelque poste qu'elle
 * ait été modifiée entre-temps.
 */
function applyTombstones(v: MergedSnapshot): MergedSnapshot {
  const l = withSynthetic(v);
  const keep = <T extends WithIdAndUpdated>(arr: T[], tombs: CartographieTombstoneEntry[]) =>
    mergeWithTombstones(arr, [], tombs.map(t => ({ id: t.id, deletedAt: t.deletedAt })));
  const pinnedDead = new Set(v.deletedPinnedMecIds.map(t => t.id));
  const tagDead = new Map(v.deletedTagZones.map(t => [t.id, t.deletedAt]));
  return stripSynthetic({
    ...l,
    pinnedMecIds: v.pinnedMecIds.filter(id => !pinnedDead.has(id)),
    mecsExNihilo: keep(l.mecsExNihilo, v.deletedMecExNihiloIds),
    dossiersExNihilo: keep(l.dossiersExNihilo, v.deletedDossierExNihiloIds),
    liensRenseignement: keep(l.liensRenseignement, v.deletedLienIds),
    clusterAnnotations: keep(l.clusterAnnotations, v.deletedClusterAnnotationIds),
    mecScoreBoosts: keep(l.mecScoreBoosts, v.deletedMecScoreBoostIds),
    mecCamps: keep(l.mecCamps, v.deletedMecCampIds),
    tagZones: v.tagZones.filter(z => { const ts = tagDead.get(z.tag); return ts === undefined || ts < (z.updatedAt || 0); }),
  });
}

/** Premier passage d'un poste : arbitrage historique (horodatages + vestiges). */
function mergeLegacy(local: LocalSnapshot, server: LocalSnapshot): MergedSnapshot {
  const deletedMec = mergeTombstones(local.deletedMecExNihiloIds, tombstonesToWire(server.deletedMecExNihiloIds));
  const deletedDossier = mergeTombstones(local.deletedDossierExNihiloIds, tombstonesToWire(server.deletedDossierExNihiloIds));
  const deletedLien = mergeTombstones(local.deletedLienIds, tombstonesToWire(server.deletedLienIds));
  const deletedCluster = mergeTombstones(local.deletedClusterAnnotationIds, tombstonesToWire(server.deletedClusterAnnotationIds));
  const deletedBoost = mergeTombstones(local.deletedMecScoreBoostIds, tombstonesToWire(server.deletedMecScoreBoostIds));
  const deletedCamp = mergeTombstones(local.deletedMecCampIds, tombstonesToWire(server.deletedMecCampIds));
  const deletedTagZone = mergeTombstones(local.deletedTagZones, tombstonesToWire(server.deletedTagZones));
  const deletedPinned = mergeTombstones(local.deletedPinnedMecIds, tombstonesToWire(server.deletedPinnedMecIds));

  const pinnedTombSet = new Set(deletedPinned.map(t => t.id));
  const pinnedUnion = Array.from(new Set([...(local.pinnedMecIds || []), ...(server.pinnedMecIds || [])]));

  return stripSynthetic({
    pinnedMecIds: pinnedUnion.filter(id => !pinnedTombSet.has(id)),
    mecsExNihilo: mergeWithTombstones(local.mecsExNihilo, server.mecsExNihilo, deletedMec),
    dossiersExNihilo: mergeWithTombstones(local.dossiersExNihilo, server.dossiersExNihilo, deletedDossier),
    liensRenseignement: mergeWithTombstones(local.liensRenseignement, server.liensRenseignement, deletedLien),
    clusterAnnotations: mergeWithTombstones(local.clusterAnnotations, server.clusterAnnotations, deletedCluster),
    mecScoreBoosts: mergeWithTombstones(local.mecScoreBoosts, server.mecScoreBoosts, deletedBoost),
    mecCamps: mergeWithTombstones(local.mecCamps, server.mecCamps, deletedCamp),
    tagZones: mergeTagZones(local.tagZones, server.tagZones, deletedTagZone),
    deletedMecExNihiloIds: deletedMec,
    deletedDossierExNihiloIds: deletedDossier,
    deletedLienIds: deletedLien,
    deletedClusterAnnotationIds: deletedCluster,
    deletedMecScoreBoostIds: deletedBoost,
    deletedMecCampIds: deletedCamp,
    deletedTagZones: deletedTagZone,
    deletedPinnedMecIds: deletedPinned,
  });
}

interface LocalSnapshot {
  pinnedMecIds: string[];
  mecsExNihilo: MecExNihilo[];
  dossiersExNihilo: DossierExNihilo[];
  liensRenseignement: LienRenseignement[];
  clusterAnnotations: ClusterAnnotation[];
  // On ajoute virtuellement un `id` (= mecId) pour que les boosts passent
  // par le même algo de merge que les autres entités.
  mecScoreBoosts: (MecScoreBoost & { id: string })[];
  mecCamps: (MecCampAssignment & { id: string })[];
  tagZones: TagZoneAssignment[];
  deletedMecExNihiloIds: CartographieTombstoneEntry[];
  deletedDossierExNihiloIds: CartographieTombstoneEntry[];
  deletedLienIds: CartographieTombstoneEntry[];
  deletedClusterAnnotationIds: CartographieTombstoneEntry[];
  deletedMecScoreBoostIds: CartographieTombstoneEntry[];
  deletedMecCampIds: CartographieTombstoneEntry[];
  deletedTagZones: CartographieTombstoneEntry[];
  deletedPinnedMecIds: CartographieTombstoneEntry[];
}

type MergedSnapshot = Omit<LocalSnapshot, 'mecScoreBoosts' | 'mecCamps'> & {
  mecScoreBoosts: MecScoreBoost[];
  mecCamps: MecCampAssignment[];
};



/**
 * Merge tagZones par `tag` avec last-write-wins via `updatedAt`, en filtrant
 * les tags présents dans les tombstones (clé tombstone.id = tag). Sans
 * tombstones, supprimer une assignation localement était silencieusement
 * annulé au prochain pull car le serveur conservait l'entrée.
 */
function mergeTagZones(
  local: TagZoneAssignment[],
  server: TagZoneAssignment[],
  tombstones: CartographieTombstoneEntry[],
): TagZoneAssignment[] {
  const tombMap = new Map<string, number>();
  for (const t of tombstones) {
    const prev = tombMap.get(t.id) || 0;
    if (t.deletedAt > prev) tombMap.set(t.id, t.deletedAt);
  }
  const byTag = new Map<string, TagZoneAssignment>();
  for (const entry of [...server, ...local]) {
    const cur = byTag.get(entry.tag);
    const curTs = cur?.updatedAt || 0;
    const newTs = entry.updatedAt || 0;
    if (!cur || newTs >= curTs) byTag.set(entry.tag, entry);
  }
  // Filtrer les entrées dont le tombstone est plus récent que l'updatedAt.
  const out: TagZoneAssignment[] = [];
  for (const [tag, entry] of byTag) {
    const tombTs = tombMap.get(tag);
    if (tombTs !== undefined && tombTs >= (entry.updatedAt || 0)) continue;
    out.push(entry);
  }
  return out;
}

export const cartographieOverlaySyncService = CartographieOverlaySyncService.getInstance();
