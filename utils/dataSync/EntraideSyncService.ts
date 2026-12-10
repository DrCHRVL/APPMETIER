import { estTjOrigine } from '@/lib/web/identite';
// utils/dataSync/EntraideSyncService.ts
//
// Registre PARTAGÉ du module Entraide internationale : un seul coffre chiffré
// `entraide` (périmètre global du trousseau), lu et écrit par tous les
// utilisateurs du module — greffe et magistrats voient le même registre.
//
// Copie locale : clé `entraide` (IndexedDB) — l'écran reste utilisable hors
// ligne et repart de là au démarrage.
//
// Fusion (plusieurs postes, plusieurs utilisateurs) :
//   - demandes, autorités, services : union par `id`, la `dateMiseAJour`
//     la plus récente gagne ; signataires : par `username` ;
//   - tombstones : une suppression l'emporte sur toute version antérieure
//     (une fiche modifiée APRÈS sa suppression réapparaît — geste volontaire) ;
//   - une lecture serveur qui ÉCHOUE n'est jamais confondue avec un coffre
//     vide : on n'écrit pas tant que l'état serveur n'est pas connu.

import { SiralBridge } from '../siralBridge';
import { APP_CONFIG } from '@/config/constants';
import { syncEngine } from './engine/SyncEngine';
import { withMetadata } from './engine/localStore';
import { migrerServices, SERVICES_DEPART } from '@/utils/entraide/logique';
import type {
  AutoriteEtrangere,
  DemandeEntraide,
  EntraideData,
  EntraideTombstone,
  ServiceEnqueteur,
  SignataireEntraide,
} from '@/types/entraideTypes';

const PUSH_DEBOUNCE_MS = 1500;
const CHANNEL = 'entraide';

export const ENTRAIDE_VIDE: EntraideData = { demandes: [], autorites: [], services: [], signataires: [], tombstones: [] };

type AvecDate = { dateMiseAJour?: string };

function t(x: AvecDate | undefined): number {
  return Date.parse(x?.dateMiseAJour || '') || 0;
}

function fusionnerParCle<T extends AvecDate>(a: T[], b: T[], cle: (x: T) => string): T[] {
  const m = new Map<string, T>();
  for (const x of [...a, ...b]) {
    if (!x) continue;
    const k = cle(x);
    if (!k) continue;
    const cur = m.get(k);
    if (!cur || t(x) > t(cur)) m.set(k, x);
  }
  return Array.from(m.values());
}

function fusionnerTombstones(a: EntraideTombstone[], b: EntraideTombstone[]): EntraideTombstone[] {
  const m = new Map<string, EntraideTombstone>();
  for (const x of [...a, ...b]) {
    if (!x?.id) continue;
    const cur = m.get(x.id);
    if (!cur || Date.parse(x.deletedAt) > Date.parse(cur.deletedAt)) m.set(x.id, x);
  }
  return Array.from(m.values());
}

/** Coordonnées seules : écarte l'image de signature des anciennes données
 *  (fonction retirée) — elle disparaît du coffre à la prochaine écriture. */
function sansImage(xs: SignataireEntraide[]): SignataireEntraide[] {
  return xs
    .filter((x) => x && typeof x === 'object')
    .map((x) => {
      if (!('signature' in x)) return x;
      const { signature: _image, ...reste } = x as SignataireEntraide & { signature?: unknown };
      return reste;
    });
}

/** Fusion pure de deux états (exportée pour les tests et le connecteur). */
export function fusionnerEntraide(a: EntraideData, b: EntraideData): EntraideData {
  const tombstones = fusionnerTombstones(a.tombstones || [], b.tombstones || []);
  const morts = new Map(tombstones.map((x) => [x.id, Date.parse(x.deletedAt) || 0]));
  const vivant = (x: { id: string } & AvecDate) => !morts.has(x.id) || t(x) > (morts.get(x.id) || 0);
  return {
    demandes: fusionnerParCle<DemandeEntraide>(a.demandes || [], b.demandes || [], (x) => x.id).filter(vivant),
    autorites: fusionnerParCle<AutoriteEtrangere>(a.autorites || [], b.autorites || [], (x) => x.id).filter(vivant),
    services: fusionnerParCle<ServiceEnqueteur>(a.services || [], b.services || [], (x) => x.id).filter(vivant),
    signataires: sansImage(fusionnerParCle<SignataireEntraide>(a.signataires || [], b.signataires || [], (x) => x.username)),
    tombstones,
  };
}


function normaliser(raw: unknown): EntraideData {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<EntraideData>;
  return {
    demandes: Array.isArray(r.demandes) ? r.demandes : [],
    autorites: Array.isArray(r.autorites) ? r.autorites : [],
    services: Array.isArray(r.services) ? r.services : [],
    signataires: Array.isArray(r.signataires) ? sansImage(r.signataires) : [],
    tombstones: Array.isArray(r.tombstones) ? r.tombstones : [],
  };
}

export type EntraideStatut = { charge: boolean; enLigne: boolean; derniereSynchro: string | null; erreur: string | null };

class EntraideSyncService {
  private data: EntraideData = ENTRAIDE_VIDE;
  private statut: EntraideStatut = { charge: false, enLigne: false, derniereSynchro: null, erreur: null };
  private listeners = new Set<() => void>();
  private actif = false;
  private chargement: Promise<void> | null = null;

  getData(): EntraideData { return this.data; }
  getStatut(): EntraideStatut { return this.statut; }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  private emit(): void {
    this.listeners.forEach((fn) => { try { fn(); } catch { /* écouteur fautif ignoré */ } });
  }

  private setStatut(p: Partial<EntraideStatut>): void {
    this.statut = { ...this.statut, ...p };
    this.emit();
  }

  /**
   * Canal du moteur de synchronisation (coffre `entraide`). Le registre vit en
   * mémoire ici : lecture et écriture de la copie de travail sont immédiates,
   * aucune édition ne peut s'intercaler entre elles.
   */
  private register(): void {
    if (syncEngine.has(CHANNEL)) return;
    syncEngine.register<EntraideData>({
      id: CHANNEL,
      label: 'Entraide internationale',
      vault: () => (this.actif ? 'entraide' : null),
      read: async () => { await this.charger(); return this.data; },
      write: async (value) => {
        this.data = value;
        this.emit();
        await SiralBridge.setData(APP_CONFIG.STORAGE_KEYS.ENTRAIDE, value);
        await SiralBridge.flush(APP_CONFIG.STORAGE_KEYS.ENTRAIDE);
      },
      // Les signatures manuscrites éventuellement présentes sur le serveur
      // sont gardées ici : la normalisation les retire, et l'écart déclenche
      // l'envoi d'un registre purgé.
      decode: (p) => ({ ...normaliser(p), signataires: Array.isArray((p as Partial<EntraideData> | null)?.signataires) ? (p as EntraideData).signataires : [] }),
      encode: (v, prev) => withMetadata<EntraideData>(v, prev),
      normalize: (v) => normaliserApresFusion(v),
      bootstrap: (l, s) => fusionnerEntraide(l, s),
      merge: { arrayKeys: { signataires: 'username' } },
    });
    syncEngine.subscribe(() => {
      const st = syncEngine.getChannelStatus(CHANNEL);
      if (!st) return;
      const enLigne = !st.lastError;
      if (st.lastError !== this.statut.erreur || st.lastSyncedAt !== this.statut.derniereSynchro || enLigne !== this.statut.enLigne) {
        this.setStatut({ enLigne, erreur: st.lastError, derniereSynchro: st.lastSyncedAt });
      }
    });
  }

  configure(enabled: boolean): void {
    if (enabled === this.actif) return;
    this.actif = enabled;
    if (!enabled) return;
    this.register();
    this.charger().then(() => this.sync());
  }

  charger(): Promise<void> {
    if (!this.chargement) {
      this.chargement = (async () => {
        const raw = await SiralBridge.getData<unknown>(APP_CONFIG.STORAGE_KEYS.ENTRAIDE, null);
        this.data = normaliser(raw);
        this.setStatut({ charge: true });
      })();
    }
    return this.chargement;
  }

  async modifier(fn: (d: EntraideData) => EntraideData): Promise<void> {
    await this.charger();
    this.data = fn(this.data);
    this.emit();
    await SiralBridge.setData(APP_CONFIG.STORAGE_KEYS.ENTRAIDE, this.data);
    if (this.actif) syncEngine.schedule(CHANNEL, PUSH_DEBOUNCE_MS);
  }

  async sync(): Promise<void> {
    if (!this.actif) return;
    this.register();
    await syncEngine.sync(CHANNEL);
  }

  async flushPending(): Promise<void> {
    await syncEngine.flush(CHANNEL);
  }
}

/**
 * Normalisation métier après fusion : vestiges de suppression appliqués,
 * signatures manuscrites retirées, services de départ (TJ d'origine, registre
 * vierge) et migration du référentiel des services.
 */
function normaliserApresFusion(v: EntraideData): EntraideData {
  let out: EntraideData = { ...v, signataires: sansImage(v.signataires) };
  const morts = new Map(out.tombstones.map((x) => [x.id, Date.parse(x.deletedAt) || 0]));
  const vivant = (x: { id: string } & AvecDate) => !morts.has(x.id) || t(x) > (morts.get(x.id) || 0);
  out = { ...out, demandes: out.demandes.filter(vivant), autorites: out.autorites.filter(vivant), services: out.services.filter(vivant) };
  if (out.services.length === 0 && estTjOrigine()) {
    const maintenant = new Date().toISOString();
    const depart = SERVICES_DEPART.filter((s) => !morts.has(s.id));
    if (depart.length) out = { ...out, services: depart.map((s) => ({ ...s, dateMiseAJour: maintenant })) };
  }
  const migration = migrerServices(out.services, out.demandes);
  if (migration) {
    const maintenant = new Date().toISOString();
    out = {
      ...out,
      services: migration.services.map(({ modifie, ...s }) => (modifie ? { ...s, dateMiseAJour: maintenant } : s)),
      tombstones: [...out.tombstones, ...migration.supprimes.map((id) => ({ id, deletedAt: maintenant }))],
    };
  }
  return out;
}

export const entraideSyncService = new EntraideSyncService();
