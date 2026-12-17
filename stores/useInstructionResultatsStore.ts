/**
 * Store dédié aux résultats d'audience des dossiers d'instruction.
 *
 * Source de vérité : le champ `resultatAudience` de chaque DossierInstruction.
 * Le résultat suit ainsi la synchronisation des dossiers (coffre
 * `instructions-<user>`) et le connecteur peut le lire et l'écrire. Ce store
 * n'en est que la projection, indexée comme avant, pour les modales et la
 * cartographie : la page racine lui passe les dossiers (`brancherDossiers`)
 * et la fonction qui les modifie.
 *
 * Même shape que `ResultatAudience` (réutilisation du type pour bénéficier
 * des modales existantes), mais le champ `enqueteId` y stocke l'identifiant
 * du `DossierInstruction`.
 *
 * Migration : les résultats saisis avant ce changement vivaient dans un JSON
 * local séparé (`instruction_resultats__<windowsUsername>`). Ils sont recopiés
 * dans leur dossier au premier chargement ; une copie de sauvegarde de
 * l'ancien JSON est conservée sous `<clé>__avant_migration`.
 */

import { create } from '@/lib/zustand';
import type { ResultatAudience } from '@/types/audienceTypes';
import type { DossierInstruction } from '@/types/instructionTypes';
import { siralStorage } from '@/services/storage/siralStorage';
import { APP_CONFIG } from '@/config/constants';

const STORAGE_PREFIX = APP_CONFIG.STORAGE_KEYS.INSTRUCTION_RESULTATS;

/** Clé de l'ancien JSON local (user-scoped). `null` si pas d'utilisateur. */
const buildStorageKey = (username: string | null): string | null =>
  username ? `${STORAGE_PREFIX}__${username}` : null;

/**
 * Construit la clé composite stockée dans le dictionnaire des résultats.
 * Format : `${contentieuxId}__${dossierId}`.
 */
export const buildInstructionResultatKey = (
  contentieuxId: string,
  dossierId: number,
): string => `${contentieuxId}__${dossierId}`;

const FALLBACK_CONTENTIEUX = 'instructions';

/** Écrit (ou retire, avec `undefined`) le résultat dans le dossier. */
export type EcrireResultatDossier = (dossierId: number, resultat: ResultatAudience | undefined) => void;

const horodatage = (r?: ResultatAudience | null): number =>
  (r?.modifiedAt ? Date.parse(r.modifiedAt) : 0) || 0;

const readLegacy = async (
  storageKey: string,
): Promise<Record<string, ResultatAudience>> => {
  try {
    const data = await siralStorage.read<Record<string, ResultatAudience>>(storageKey);
    return data || {};
  } catch {
    return {};
  }
};

interface InstructionResultatsState {
  resultats: Record<string, ResultatAudience>;
  isLoading: boolean;
  /** Username courant (clé de l'ancien JSON à migrer). */
  currentUsername: string | null;
  /** Résultats de l'ancien JSON local pas encore recopiés dans un dossier. */
  legacy: Record<string, ResultatAudience> | null;
  ecrire: EcrireResultatDossier | null;

  /** Charge l'ancien JSON local de l'utilisateur, à migrer dans les dossiers. */
  setUser: (username: string | null) => Promise<void>;
  /**
   * Projette les dossiers chargés et retient la fonction qui les modifie.
   * À n'appeler qu'une fois les dossiers chargés (sinon la migration ne
   * trouverait aucun dossier).
   */
  brancherDossiers: (dossiers: DossierInstruction[], ecrire: EcrireResultatDossier) => void;

  saveResultat: (resultat: ResultatAudience) => Promise<boolean>;
  deleteResultat: (contentieuxId: string, dossierId: number) => Promise<boolean>;
  getResultat: (contentieuxId: string, dossierId: number) => ResultatAudience | null;
  hasResultat: (contentieuxId: string, dossierId: number) => boolean;
}

export const useInstructionResultatsStore = create<InstructionResultatsState>((set, get) => ({
  resultats: {},
  isLoading: true,
  currentUsername: null,
  legacy: null,
  ecrire: null,

  setUser: async (username: string | null) => {
    const previous = get().currentUsername;
    if (previous === username) return;

    set({ currentUsername: username, legacy: null });
    const key = buildStorageKey(username);
    if (!key) return;
    const data = await readLegacy(key);
    if (get().currentUsername !== username) return;
    set({ legacy: data });
  },

  brancherDossiers: (dossiers, ecrire) => {
    const resultats: Record<string, ResultatAudience> = {};
    for (const d of dossiers) {
      if (!d.resultatAudience) continue;
      const ctxId = d.contentieuxId || FALLBACK_CONTENTIEUX;
      resultats[buildInstructionResultatKey(ctxId, d.id)] = d.resultatAudience;
    }

    // Migration de l'ancien JSON local : chaque résultat rejoint son dossier,
    // sauf si le dossier porte déjà un résultat plus récent.
    const legacy = get().legacy;
    const username = get().currentUsername;
    const legacyKey = buildStorageKey(username);
    if (legacy && legacyKey && Object.keys(legacy).length) {
      const restants: Record<string, ResultatAudience> = {};
      for (const [cle, r] of Object.entries(legacy)) {
        const d = dossiers.find(x => x.id === r?.enqueteId);
        if (!d) {
          restants[cle] = r; // dossier pas (encore) là : on réessaiera
          continue;
        }
        if (horodatage(r) > horodatage(d.resultatAudience) || !d.resultatAudience) {
          const ctxId = d.contentieuxId || FALLBACK_CONTENTIEUX;
          const migre = { ...r, contentieuxId: ctxId };
          resultats[buildInstructionResultatKey(ctxId, d.id)] = migre;
          ecrire(d.id, migre);
        }
      }
      // Rien n'a rejoint de dossier : état inchangé (la page racine rappelle
      // cette fonction quand `legacy` change — pas de boucle).
      if (Object.keys(restants).length !== Object.keys(legacy).length) {
        set({ legacy: restants });
        void (async () => {
          try {
            const backupKey = `${legacyKey}__avant_migration`;
            if (!(await siralStorage.exists(backupKey))) {
              await siralStorage.createOrUpdate(backupKey, legacy);
            }
            if (Object.keys(restants).length) await siralStorage.createOrUpdate(legacyKey, restants);
            else await siralStorage.delete(legacyKey);
          } catch (e) {
            console.error('InstructionResultatsStore: migration de l\'ancien JSON', e);
          }
        })();
      }
    }

    set({ resultats, ecrire, isLoading: false });
  },

  saveResultat: async (resultat: ResultatAudience): Promise<boolean> => {
    const ecrire = get().ecrire;
    if (!ecrire) throw new Error('Dossiers d\'instruction non chargés — impossible d\'enregistrer le résultat');
    const ctxId = resultat.contentieuxId || FALLBACK_CONTENTIEUX;
    const next = { ...resultat, contentieuxId: ctxId, modifiedAt: new Date().toISOString() };
    set({ resultats: { ...get().resultats, [buildInstructionResultatKey(ctxId, resultat.enqueteId)]: next } });
    ecrire(resultat.enqueteId, next);
    return true;
  },

  deleteResultat: async (contentieuxId: string, dossierId: number): Promise<boolean> => {
    const ecrire = get().ecrire;
    if (!ecrire) throw new Error('Dossiers d\'instruction non chargés — impossible de supprimer');
    const next = { ...get().resultats };
    delete next[buildInstructionResultatKey(contentieuxId, dossierId)];
    set({ resultats: next });
    ecrire(dossierId, undefined);
    return true;
  },

  getResultat: (contentieuxId: string, dossierId: number): ResultatAudience | null => {
    return get().resultats[buildInstructionResultatKey(contentieuxId, dossierId)] || null;
  },

  hasResultat: (contentieuxId: string, dossierId: number): boolean => {
    const r = get().resultats[buildInstructionResultatKey(contentieuxId, dossierId)];
    if (!r) return false;
    if (r.isPreArchiveSaisies) return false;
    return true;
  },
}));
