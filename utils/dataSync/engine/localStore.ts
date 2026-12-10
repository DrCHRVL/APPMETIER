// utils/dataSync/engine/localStore.ts
//
// Copie de travail d'un canal répartie sur plusieurs clés du stockage local
// (IndexedDB via SiralBridge) : chaque champ du contenu du canal ↔ une clé.

import { SiralBridge } from '@/utils/siralBridge';
import { deepEqual, Merge3Options } from './merge3';
import { getCurrentUserInfo, buildMetadata } from '../globalSyncCommon';

export interface LocalField<V> {
  key: string | (() => string);
  fallback: V;
  /** Mise en forme d'une valeur brute lue (formats anciens, valeur invalide). */
  sanitize?: (raw: unknown) => V;
}

type Fields<T> = { [K in keyof T]: LocalField<T[K]> };

function keyOf(f: LocalField<unknown>): string {
  return typeof f.key === 'function' ? f.key() : f.key;
}

/**
 * Lecture / écriture d'un contenu de canal réparti sur des clés locales.
 * `write` passe par SiralBridge.applySync : les stores qui détiennent encore
 * une copie en mémoire d'avant la synchro sont rebasés, jamais réécrits.
 */
export function localStore<T extends Record<string, unknown>>(fields: Fields<T>, merge?: Merge3Options) {
  const names = Object.keys(fields) as Array<keyof T & string>;
  return {
    async read(): Promise<T> {
      const out = {} as T;
      await Promise.all(names.map(async (name) => {
        const f = fields[name] as LocalField<unknown>;
        const key = keyOf(f);
        const raw = await SiralBridge.getData<unknown>(key, f.fallback);
        // Lecture en échec ≠ donnée absente : fusionner un « vide » effacerait
        // les données du serveur. On abandonne le cycle.
        if (SiralBridge.didReadFail(key)) throw new Error(`Lecture locale impossible (${key})`);
        out[name] = (f.sanitize ? f.sanitize(raw) : (raw ?? f.fallback)) as T[typeof name];
      }));
      return out;
    },
    async write(value: T, before: T): Promise<void> {
      await Promise.all(names.map(async (name) => {
        if (deepEqual(value[name], before[name])) return;
        const field = fields[name] as LocalField<unknown>;
        const spec = merge?.arrayKeys?.[name];
        const opts: Merge3Options | undefined = merge
          ? { ...merge, arrayKeys: { ...merge.arrayKeys, ...(spec ? { '': spec } : {}) } }
          : undefined;
        await SiralBridge.applySync(keyOf(field), before[name], value[name], opts);
      }));
    },
  };
}

/** Tableau attendu : toute autre valeur vaut tableau vide. */
export function asArray<V>(raw: unknown): V[] {
  return Array.isArray(raw) ? (raw as V[]) : [];
}

/** Dictionnaire attendu : toute autre valeur vaut dictionnaire vide. */
export function asRecord<V>(raw: unknown): Record<string, V> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, V>) : {};
}

/** Coffre « global » : contenu + métadonnées (version incrémentée, auteur, date). */
export async function withMetadata<T extends object>(content: T, previous: unknown | null): Promise<T & ReturnType<typeof buildMetadata>> {
  const prevVersion = Number((previous as { version?: unknown } | null)?.version) || 0;
  const user = await getCurrentUserInfo();
  return { ...buildMetadata(prevVersion, user), ...content };
}

/** Champs de métadonnées des coffres globaux, absents du contenu métier. */
export const METADATA_FIELDS = ['version', 'updatedAt', 'updatedBy', 'computerName'] as const;
