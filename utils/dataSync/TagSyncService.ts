// utils/dataSync/TagSyncService.ts
//
// Tags partagés (customTags + demandes de tags) — coffre `tags`. Canal du
// moteur de synchronisation : le serveur fait foi, seules les éditions locales
// en attente y sont réappliquées.

import { APP_CONFIG } from '@/config/constants';
import { TagDefinition } from '@/config/tags';
import type { TagRequest } from '@/utils/tagRequestManager';
import { TagSyncFile, TagTombstone } from '@/types/globalSyncTypes';
import { emitSyncCompleted } from './globalSyncCommon';
import { syncEngine } from './engine/SyncEngine';
import { localStore, asArray, withMetadata } from './engine/localStore';

const CHANNEL = 'tags';
const TAG_REQUESTS_KEY = 'tag_requests';
export const DELETED_TAG_IDS_KEY = 'deleted_tag_ids';
export const DELETED_TAG_REQUEST_IDS_KEY = 'deleted_tag_request_ids';
const TAG_TOMBSTONE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 jours

type Tags = {
  customTags: TagDefinition[];
  tagRequests: TagRequest[];
  deletedTagIds: TagTombstone[];
  deletedTagRequestIds: TagTombstone[];
};

// ─── Formats anciens ─────────────────────────────────────────────────────────
// customTags a existé sous forme d'objet { services: [...], infractions: [...] } :
// on aplatit en recopiant la clé de catégorie.
function flattenLegacyCustomTags(legacy: unknown): TagDefinition[] {
  if (!legacy) return [];
  if (Array.isArray(legacy)) return legacy as TagDefinition[];
  if (typeof legacy === 'object') {
    const out: TagDefinition[] = [];
    for (const [cat, arr] of Object.entries(legacy as Record<string, unknown>)) {
      if (!Array.isArray(arr)) continue;
      for (const entry of arr as Array<Record<string, unknown>>) {
        if (!entry || !entry.id || !entry.value) continue;
        out.push({ ...(entry as unknown as TagDefinition), category: (entry.category as string) || cat } as TagDefinition);
      }
    }
    return out;
  }
  return [];
}

// ─── Normalisation ───────────────────────────────────────────────────────────

// Les migrations historiques ont créé plusieurs TagDefinition d'ids différents
// mais de même valeur : un tag par (catégorie, valeur normalisée), en gardant
// celui qui porte une organisation. Auto-réparant et idempotent.
function dedupTagsByValue(tags: TagDefinition[]): TagDefinition[] {
  const groups = new Map<string, TagDefinition[]>();
  const noKey: TagDefinition[] = [];
  for (const tag of tags) {
    if (!tag || !tag.value || !tag.category) {
      if (tag) noKey.push(tag);
      continue;
    }
    const key = `${tag.category}::${(tag.value || '').trim().toLowerCase()}`;
    const arr = groups.get(key);
    if (arr) arr.push(tag);
    else groups.set(key, [tag]);
  }
  const result: TagDefinition[] = [];
  groups.forEach(group => {
    if (group.length === 1) { result.push(group[0]); return; }
    const sorted = [...group].sort((a, b) => {
      const aOrg = a.organization?.section ? 1 : 0;
      const bOrg = b.organization?.section ? 1 : 0;
      if (aOrg !== bOrg) return bOrg - aOrg;
      return (a.id || '').localeCompare(b.id || '');
    });
    result.push(sorted[0]);
  });
  return [...result, ...noKey];
}

function pruneExpired(tombstones: TagTombstone[]): TagTombstone[] {
  const cutoff = Date.now() - TAG_TOMBSTONE_TTL_MS;
  return tombstones.filter(t => {
    const ts = Date.parse(t.deletedAt || '');
    return !Number.isFinite(ts) || ts >= cutoff;
  });
}

function normalize(v: Tags): Tags {
  const deletedTagIds = pruneExpired(v.deletedTagIds);
  const deletedTagRequestIds = pruneExpired(v.deletedTagRequestIds);
  const deadTags = new Set(deletedTagIds.map(t => t.id));
  const deadReqs = new Set(deletedTagRequestIds.map(t => t.id));
  return {
    customTags: dedupTagsByValue(v.customTags.filter(t => t && !deadTags.has(t.id))),
    tagRequests: v.tagRequests.filter(r => r && !deadReqs.has(r.id)),
    deletedTagIds,
    deletedTagRequestIds,
  };
}

// Premier passage d'un poste : arbitrage historique (union par id, demande la
// plus récemment instruite gagne, local prioritaire à défaut).
function unionById<T extends { id: string }>(local: T[], server: T[], stamp?: (x: T) => string | undefined): T[] {
  const map = new Map<string, T>();
  for (const item of server) if (item?.id) map.set(item.id, item);
  for (const item of local) {
    if (!item?.id) continue;
    const existing = map.get(item.id);
    const a = existing && stamp?.(item);
    const b = existing && stamp?.(existing);
    map.set(item.id, a && b && a < b ? existing! : item);
  }
  return Array.from(map.values());
}

function unionTombstones(a: TagTombstone[], b: TagTombstone[]): TagTombstone[] {
  const map = new Map<string, TagTombstone>();
  for (const t of [...a, ...b]) {
    if (!t || typeof t.id !== 'string') continue;
    const prev = map.get(t.id);
    if (!prev || (t.deletedAt || '') >= (prev.deletedAt || '')) map.set(t.id, t);
  }
  return Array.from(map.values());
}

const local = localStore<Tags>({
  customTags: { key: APP_CONFIG.STORAGE_KEYS.CUSTOM_TAGS, fallback: [], sanitize: flattenLegacyCustomTags },
  tagRequests: { key: TAG_REQUESTS_KEY, fallback: [], sanitize: asArray },
  deletedTagIds: { key: DELETED_TAG_IDS_KEY, fallback: [], sanitize: asArray },
  deletedTagRequestIds: { key: DELETED_TAG_REQUEST_IDS_KEY, fallback: [], sanitize: asArray },
});

function register(): void {
  if (syncEngine.has(CHANNEL)) return;
  syncEngine.register<Tags>({
    id: CHANNEL,
    label: 'Tags',
    essential: true,
    vault: () => 'tags',
    read: local.read,
    write: local.write,
    decode: (p) => {
      const f = (p || {}) as Partial<TagSyncFile>;
      return {
        customTags: flattenLegacyCustomTags(f.customTags),
        tagRequests: asArray<TagRequest>(f.tagRequests),
        deletedTagIds: asArray<TagTombstone>(f.deletedTagIds),
        deletedTagRequestIds: asArray<TagTombstone>(f.deletedTagRequestIds),
      };
    },
    encode: (v, prev) => withMetadata<Tags>(v, prev),
    normalize,
    bootstrap: (l, s) => ({
      customTags: unionById(l.customTags, s.customTags),
      tagRequests: unionById(l.tagRequests, s.tagRequests, r => r.reviewedAt || r.requestedAt),
      deletedTagIds: unionTombstones(l.deletedTagIds, s.deletedTagIds),
      deletedTagRequestIds: unionTombstones(l.deletedTagRequestIds, s.deletedTagRequestIds),
    }),
    afterApply: () => emitSyncCompleted('tags'),
  });
}

export class TagSyncService {
  private static instance: TagSyncService;

  static getInstance(): TagSyncService {
    if (!TagSyncService.instance) TagSyncService.instance = new TagSyncService();
    return TagSyncService.instance;
  }

  startPeriodic(): void { register(); }
  stopPeriodic(): void { /* cycle global du moteur */ }

  async sync(): Promise<void> {
    register();
    await syncEngine.sync(CHANNEL);
  }

  /** Après une édition locale de tags ou de demandes : transmission groupée. */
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

export const tagSyncService = TagSyncService.getInstance();
