// utils/dataSync/CartographieContributionsSyncService.ts
//
// Synchronisation des CONTRIBUTIONS cartographie : la projection minimale des
// dossiers (enquêtes des contentieux accessibles + dossiers d'instruction
// rattachés à un contentieux) de chaque utilisateur, agrégée dans un fichier
// serveur commun. C'est ce qui rend le module « commun à tous » :
//   - un collègue qui ajoute des noms / dossiers dans SON module instruction
//     et les rattache à un contentieux les voit apparaître chez tout le monde ;
//   - la carte couvre TOUS les contentieux, même ceux auxquels l'utilisateur
//     courant n'a pas accès (un collègue qui y a accès les publie).
//
// Fichier serveur : `cartographie-contributions.json`
//
// Confidentialité : on ne publie QUE la projection minimale (cf.
// CartoContributionSource) — jamais les notes perso, OPP, débats JLD ou pièces.
//
// Stratégie de fusion : chaque utilisateur n'écrit que SA propre entrée
// (clé `windowsUsername`). Pas de conflit par entité : « le plus récent par
// auteur gagne ». Les entrées plus vieilles que CONTRIB_TTL_MS sont élaguées
// pour borner la taille du fichier (utilisateur parti, poste abandonné…).

import type {
  CartographieContributionsSyncFile,
  CartoContributorEntry,
  CartoContributionSource,
} from '@/types/globalSyncTypes';
import type { Enquete } from '@/types/interfaces';
import type { MisEnExamen } from '@/types/instructionTypes';
import type { ContentieuxId } from '@/types/userTypes';
import type { EnqueteWithContext } from '@/utils/mindmapGraph';
import { useCartographieContributionsStore } from '@/stores/useCartographieContributionsStore';
import { SiralBridge } from '@/utils/siralBridge';
import { syncEngine } from './engine/SyncEngine';
import { withMetadata } from './engine/localStore';

const PUSH_DEBOUNCE_MS = 2000;
const CHANNEL = 'cartographie-contributions';
/** Dernier registre des contributions connu de ce poste (copie de travail). */
const CACHE_KEY = 'carto_contributions_cache';
/** Au-delà, une contribution non rafraîchie est élaguée (poste abandonné). */
const CONTRIB_TTL_MS = 365 * 24 * 60 * 60 * 1000;


// ─── Projection (local → wire) ───────────────────────────────────────────────

/** Projette une source locale vers la forme minimale publiée sur le serveur. */
export function projectContributionSource(src: EnqueteWithContext): CartoContributionSource {
  const { enquete, contentieuxId, misEnExamen, condamnes } = src;
  return {
    contentieuxId,
    enqueteId: enquete.id,
    numero: enquete.numero,
    statut: enquete.statut,
    dateCreation: enquete.dateCreation,
    dateMiseAJour: enquete.dateMiseAJour,
    services: enquete.services,
    misEnCause: (enquete.misEnCause || []).map(m => {
      const mm = m as {
        id?: string | number; nom: string; statut?: string;
        isVictime?: boolean; isSuspect?: boolean; suspectRole?: string;
      };
      return {
        id: mm.id,
        nom: mm.nom,
        statut: mm.statut,
        isVictime: mm.isVictime,
        isSuspect: mm.isSuspect,
        suspectRole: mm.suspectRole,
      };
    }),
    misEnExamen: misEnExamen?.map(e => ({
      nom: e.nom,
      infractions: e.infractions?.map(i => ({
        natinfCode: i.natinfCode,
        qualification: i.qualification,
      })),
    })),
    condamnes: condamnes?.map(c => ({ nom: c.nom })),
  };
}

// ─── Reconstruction (wire → EnqueteWithContext) ──────────────────────────────

/** Reconstruit une source consommable par le moteur de graphe à partir du wire. */
function contributionToSource(c: CartoContributionSource): EnqueteWithContext {
  const pseudoEnquete = {
    id: c.enqueteId,
    numero: c.numero,
    statut: c.statut,
    dateCreation: c.dateCreation,
    dateMiseAJour: c.dateMiseAJour || c.dateCreation,
    services: c.services || [],
    actes: [],
    comptesRendus: [],
    documents: [],
    notes: '',
    tags: [],
    misEnCause: (c.misEnCause || []).map(m => ({
      id: m.id,
      nom: m.nom,
      statut: m.statut,
      isVictime: m.isVictime,
      isSuspect: m.isSuspect,
      suspectRole: m.suspectRole,
    })),
  } as unknown as Enquete;
  return {
    enquete: pseudoEnquete,
    contentieuxId: c.contentieuxId as ContentieuxId,
    misEnExamen: c.misEnExamen as unknown as MisEnExamen[] | undefined,
    condamnes: c.condamnes,
  };
}

// ─── Service ─────────────────────────────────────────────────────────────────

type Contributions = { contributors: CartoContributorEntry[] };

export class CartographieContributionsSyncService {
  private static instance: CartographieContributionsSyncService;

  /** Ma contribution, telle que le module Cartographie la déclare (null : pas encore déclarée). */
  private localEntry: CartoContributorEntry | null = null;
  /** Signature des contributions distantes déjà publiées dans le store. */
  private lastRemoteSignature: string | null = null;

  static getInstance(): CartographieContributionsSyncService {
    if (!CartographieContributionsSyncService.instance) {
      CartographieContributionsSyncService.instance = new CartographieContributionsSyncService();
    }
    return CartographieContributionsSyncService.instance;
  }

  /**
   * Canal du moteur de synchronisation (coffre `cartographie-contributions`).
   * Copie de travail : le dernier registre connu, où MA contribution est
   * remplacée par sa version courante. Les entrées des collègues suivent donc
   * toujours le serveur ; seule la mienne est transmise.
   */
  private register(): void {
    if (syncEngine.has(CHANNEL)) return;
    syncEngine.register<Contributions>({
      id: CHANNEL,
      label: 'Contributions cartographiques',
      vault: () => 'cartographie-contributions',
      read: async () => {
        const cached = await SiralBridge.getData<CartoContributorEntry[]>(CACHE_KEY, []);
        if (SiralBridge.didReadFail(CACHE_KEY)) throw new Error('Lecture locale impossible (contributions)');
        const list = Array.isArray(cached) ? cached : [];
        const mine = this.localEntry;
        if (!mine) return { contributors: list };
        return { contributors: [...list.filter(c => c.windowsUsername !== mine.windowsUsername), mine] };
      },
      write: async (value) => {
        await SiralBridge.setData(CACHE_KEY, value.contributors);
        this.publishRemote(value.contributors);
      },
      decode: (p) => ({ contributors: ((p as CartographieContributionsSyncFile | null)?.contributors || []).filter(c => c?.windowsUsername) }),
      encode: (v, prev) => withMetadata(v, prev),
      // Contributions des collègues inactives depuis un an : retirées.
      normalize: (v) => {
        const cutoff = Date.now() - CONTRIB_TTL_MS;
        const me = this.localEntry?.windowsUsername;
        return { contributors: v.contributors.filter(c => c.windowsUsername === me || (c.updatedAt || 0) >= cutoff) };
      },
      bootstrap: (l, s) => {
        const byUser = new Map<string, CartoContributorEntry>();
        for (const c of [...s.contributors, ...l.contributors]) {
          const prev = byUser.get(c.windowsUsername);
          if (!prev || (c.updatedAt || 0) >= (prev.updatedAt || 0)) byUser.set(c.windowsUsername, c);
        }
        return { contributors: Array.from(byUser.values()) };
      },
      merge: { arrayKeys: { contributors: 'windowsUsername' }, atomic: ['contributors[]'] },
    });
  }

  /** Démarre la synchronisation (à l'ouverture du module) et publie l'état connu. */
  start(): void {
    this.register();
    void SiralBridge.getData<CartoContributorEntry[]>(CACHE_KEY, []).then(list => {
      if (Array.isArray(list)) this.publishRemote(list);
    });
    void this.sync();
  }

  stop(): void { /* cycle global du moteur */ }

  /**
   * Déclare la contribution locale de l'utilisateur courant (projection de ses
   * sources). Appelée par le module Cartographie à chaque évolution de ses
   * données. Programme une transmission si la contribution a réellement changé.
   */
  setLocalContribution(
    windowsUsername: string | null | undefined,
    displayName: string | undefined,
    sources: EnqueteWithContext[],
  ): void {
    if (!windowsUsername) return;
    const enquetes: CartoContributionSource[] = [];
    const instructions: CartoContributionSource[] = [];
    for (const s of sources) {
      const projected = projectContributionSource(s);
      if (projected.statut === 'instruction') instructions.push(projected);
      else enquetes.push(projected);
    }
    const nextPayload = JSON.stringify({ enquetes, instructions });
    const prevPayload = this.localEntry
      ? JSON.stringify({ enquetes: this.localEntry.enquetes, instructions: this.localEntry.instructions })
      : null;
    if (nextPayload === prevPayload) return; // rien de neuf → pas d'envoi

    this.localEntry = {
      windowsUsername,
      displayName,
      updatedAt: Date.now(),
      enquetes,
      instructions,
    };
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

  /** Publie dans le store les sources des COLLÈGUES (la mienne est déjà affichée en direct). */
  private publishRemote(contributors: CartoContributorEntry[]): void {
    const me = this.localEntry?.windowsUsername;
    const remoteContributors = contributors.filter(c => c.windowsUsername !== me);
    const remoteSignature = this.contributorsSignature(remoteContributors);
    if (useCartographieContributionsStore.getState().loaded && remoteSignature === this.lastRemoteSignature) return;
    const remote: EnqueteWithContext[] = [];
    for (const c of remoteContributors) {
      for (const s of c.enquetes || []) remote.push(contributionToSource(s));
      for (const s of c.instructions || []) remote.push(contributionToSource(s));
    }
    this.lastRemoteSignature = remoteSignature;
    useCartographieContributionsStore.getState().setRemoteSources(remote);
  }

  /** Signature (auteur, updatedAt) d'une liste de contributions — ordre indifférent. */
  private contributorsSignature(list: CartoContributorEntry[]): string {
    return list
      .map(c => `${c.windowsUsername}:${c.updatedAt || 0}`)
      .sort()
      .join('|');
  }
}

export const cartographieContributionsSyncService = CartographieContributionsSyncService.getInstance();
