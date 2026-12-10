// utils/dataSync/DeletedIdsSyncService.ts
//
// Vestiges de suppression (enquêtes, actes, CR, mis en cause) partagés entre
// postes — coffre `deleted-ids`. Canal du moteur de synchronisation : le
// serveur fait foi, seules les suppressions locales en attente y sont ajoutées.

import { DeletedIdsSyncFile, DeletedTombstone } from '@/types/globalSyncTypes';
import { emitSyncCompleted } from './globalSyncCommon';
import { enqueteTombstoneKey } from './deletedEnqueteScope';
import { syncEngine } from './engine/SyncEngine';
import { localStore, asArray, withMetadata } from './engine/localStore';
import type { Merge3Options } from './engine/merge3';

const CHANNEL = 'deleted-ids';

type DeletedIds = {
  enqueteIds: DeletedTombstone[];
  acteIds: DeletedTombstone[];
  crIds: DeletedTombstone[];
  mecIds: DeletedTombstone[];
};

const valid = (raw: unknown) => asArray<DeletedTombstone>(raw).filter(t => t && typeof t.id === 'number');

// Les ids d'enquête sont attribués par contentieux : un vestige d'enquête
// s'identifie par (contentieux, id) ; les autres par leur id seul.
const MERGE: Merge3Options = {
  arrayKeys: {
    enqueteIds: (t: DeletedTombstone) => enqueteTombstoneKey(t),
    acteIds: 'id',
    crIds: 'id',
    mecIds: 'id',
  },
};

const local = localStore<DeletedIds>({
  enqueteIds: { key: 'deleted_ids', fallback: [], sanitize: valid },
  acteIds: { key: 'deleted_acte_ids', fallback: [], sanitize: valid },
  crIds: { key: 'deleted_cr_ids', fallback: [], sanitize: valid },
  mecIds: { key: 'deleted_mec_ids', fallback: [], sanitize: valid },
}, MERGE);

/** Union de vestiges, la date de suppression la plus récente gagne. */
function union(a: DeletedTombstone[], b: DeletedTombstone[], scoped: boolean): DeletedTombstone[] {
  const map = new Map<string, DeletedTombstone>();
  const keyOf = scoped ? enqueteTombstoneKey : (t: DeletedTombstone) => String(t.id);
  for (const t of [...a, ...b]) {
    if (!t || typeof t.id !== 'number') continue;
    const k = keyOf(t);
    const prev = map.get(k);
    if (!prev || (t.deletedAt || '') >= (prev.deletedAt || '')) map.set(k, t);
  }
  return Array.from(map.values());
}

function register(): void {
  if (syncEngine.has(CHANNEL)) return;
  syncEngine.register<DeletedIds>({
    id: CHANNEL,
    label: 'Suppressions',
    essential: true,
    vault: () => 'deleted-ids',
    read: local.read,
    write: local.write,
    decode: (p) => {
      const f = (p || {}) as Partial<DeletedIdsSyncFile>;
      return { enqueteIds: valid(f.enqueteIds), acteIds: valid(f.acteIds), crIds: valid(f.crIds), mecIds: valid(f.mecIds) };
    },
    encode: (v, prev) => withMetadata<DeletedIds>(v, prev),
    bootstrap: (l, s) => ({
      enqueteIds: union(l.enqueteIds, s.enqueteIds, true),
      acteIds: union(l.acteIds, s.acteIds, false),
      crIds: union(l.crIds, s.crIds, false),
      mecIds: union(l.mecIds, s.mecIds, false),
    }),
    merge: MERGE,
    afterApply: () => emitSyncCompleted('deletedIds'),
  });
}

export class DeletedIdsSyncService {
  private static instance: DeletedIdsSyncService;

  static getInstance(): DeletedIdsSyncService {
    if (!DeletedIdsSyncService.instance) DeletedIdsSyncService.instance = new DeletedIdsSyncService();
    return DeletedIdsSyncService.instance;
  }

  /** Le moteur assure la synchronisation périodique de tous les canaux. */
  startPeriodic(): void { register(); }
  stopPeriodic(): void { /* cycle global du moteur */ }

  async sync(): Promise<void> {
    register();
    await syncEngine.sync(CHANNEL);
  }

  /** Après une suppression locale (vestige ajouté) : transmission groupée. */
  schedulePush(): void {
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

export const deletedIdsSyncService = DeletedIdsSyncService.getInstance();
