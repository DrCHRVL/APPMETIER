// utils/dataSync/engine/merge3.ts
//
// Fusion à trois points : BASE (dernière version serveur acceptée par ce
// poste), LOCAL (copie de travail du poste), SERVEUR (version actuelle).
//
// Principe — le serveur fait foi :
//   - ce que le poste n'a pas modifié depuis la base suit le serveur, sans
//     discussion (un poste resté hors ligne ne réinjecte plus rien de périmé) ;
//   - seules les modifications locales en attente (faites depuis la base) sont
//     réappliquées par-dessus la version serveur ;
//   - si le serveur a modifié la MÊME valeur entre-temps, le serveur l'emporte
//     et la valeur locale écartée est signalée (`conflicts`).
//
// Les objets sont fusionnés clé par clé ; les tableaux d'objets identifiés
// (`id` par défaut) élément par élément ; les tableaux de valeurs simples
// comme des ensembles. Tout le reste est une valeur atomique.
//
// `prefer: 'local'` inverse l'arbitrage des conflits : c'est l'usage du
// « rebasage » d'un store en mémoire (ses éditions sont les plus récentes).

export type ArrayKey = string | ((item: any) => string | number | null | undefined);

export interface Merge3Options {
  /** Identité des éléments d'un tableau, par nom du champ qui porte le tableau. Défaut : 'id'. */
  arrayKeys?: Record<string, ArrayKey>;
  /** Champs traités comme valeurs atomiques (jamais fusionnés à l'intérieur). */
  atomic?: string[];
  /** Arbitrage d'une valeur modifiée des deux côtés. Défaut : 'server'. */
  prefer?: 'server' | 'local';
  /**
   * Arbitrage propre à un champ modifié des deux côtés (ex. horodatage : le
   * plus récent) ; la valeur retenue n'est pas signalée comme conflit.
   */
  resolve?: Record<string, (local: unknown, server: unknown) => unknown>;
}

export interface Merge3Conflict {
  /** Chemin de la valeur (ex. « enquetes[1723].description »). */
  path: string;
  local: unknown;
  server: unknown;
}

export interface Merge3Result<T> {
  value: T;
  /** Modifications d'un côté écartées au profit de l'autre (valeur modifiée des deux côtés). */
  conflicts: Merge3Conflict[];
}

// ─── Égalité structurelle ────────────────────────────────────────────────────

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Égalité structurelle, insensible à l'ordre des clés d'objet ; une clé de
 * valeur `undefined` équivaut à une clé absente (comme après JSON).
 */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    // NaN, dates sérialisées… : comparaison stricte suffit pour du JSON.
    return false;
  }
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  let na = 0;
  for (const k in ao) {
    if (ao[k] === undefined) continue;
    na++;
    if (!deepEqual(ao[k], bo[k])) return false;
  }
  let nb = 0;
  for (const k in bo) if (bo[k] !== undefined) nb++;
  return na === nb;
}

// ─── Tableaux ────────────────────────────────────────────────────────────────

function isPrimitive(v: unknown): boolean {
  return v === null || (typeof v !== 'object' && typeof v !== 'function');
}

function keyFnFor(field: string, opts: Merge3Options): (item: any) => string | null {
  const spec = opts.arrayKeys?.[field] ?? 'id';
  return (item: any) => {
    if (!isPlainObject(item)) return null;
    const k = typeof spec === 'function' ? spec(item) : item[spec];
    if (typeof k === 'string' || typeof k === 'number') return `${typeof k}:${k}`;
    return null;
  };
}

/** Index par identité, ou null si un élément n'est pas identifiable / est en double. */
function indexBy(arr: unknown[], keyOf: (item: any) => string | null): Map<string, unknown> | null {
  const m = new Map<string, unknown>();
  for (const item of arr) {
    const k = keyOf(item);
    if (k === null || m.has(k)) return null;
    m.set(k, item);
  }
  return m;
}

function sameOrder(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((k, i) => k === b[i]);
}

// ─── Fusion ──────────────────────────────────────────────────────────────────

class Merger {
  conflicts: Merge3Conflict[] = [];
  constructor(private opts: Merge3Options) {}

  private conflict(path: string, local: unknown, server: unknown): unknown {
    this.conflicts.push({ path, local, server });
    return this.opts.prefer === 'local' ? local : server;
  }

  merge(base: unknown, local: unknown, server: unknown, field: string, path: string): unknown {
    if (deepEqual(local, server)) return server;
    if (deepEqual(local, base)) return server;   // rien en attente localement : le serveur fait foi
    if (deepEqual(server, base)) return local;   // seul le local a bougé : sa modification est réappliquée

    // Modifié des deux côtés.
    const resolver = this.opts.resolve?.[field];
    if (resolver) return resolver(local, server);
    if (this.opts.atomic?.includes(field)) return this.conflict(path, local, server);

    if (isPlainObject(local) && isPlainObject(server)) {
      const b = isPlainObject(base) ? base : undefined;
      const out: Record<string, unknown> = {};
      const keys = new Set([...Object.keys(server), ...Object.keys(local)]);
      for (const k of keys) {
        const v = this.merge(b?.[k], local[k], server[k], k, path ? `${path}.${k}` : k);
        if (v !== undefined) out[k] = v;
      }
      return out;
    }

    if (Array.isArray(local) && Array.isArray(server)) {
      const b = Array.isArray(base) ? base : [];
      const merged = this.mergeArray(b, local, server, field, path);
      if (merged !== undefined) return merged;
    }

    // Valeurs atomiques, types divergents, suppression contre modification.
    return this.conflict(path, local, server);
  }

  private mergeArray(base: unknown[], local: unknown[], server: unknown[], field: string, path: string): unknown[] | undefined {
    // Tableaux de valeurs simples : ensembles (ajouts et retraits de chaque côté).
    if ([base, local, server].every(arr => arr.every(isPrimitive))) {
      const inBase = new Set(base);
      const inLocal = new Set(local);
      const removedLocally = new Set(base.filter(v => !inLocal.has(v)));
      const out: unknown[] = [];
      const seen = new Set<unknown>();
      for (const v of server) {
        if (removedLocally.has(v) || seen.has(v)) continue;
        seen.add(v); out.push(v);
      }
      for (const v of local) {
        if (inBase.has(v) || seen.has(v)) continue;
        seen.add(v); out.push(v);
      }
      return out;
    }

    // Tableaux d'éléments identifiés : fusion élément par élément.
    const keyOf = keyFnFor(field, this.opts);
    const bm = indexBy(base, keyOf);
    const lm = indexBy(local, keyOf);
    const sm = indexBy(server, keyOf);
    if (!bm || !lm || !sm) return undefined; // non identifiable : valeur atomique

    const sKeys = [...sm.keys()];
    const lKeys = [...lm.keys()];
    const bKeys = [...bm.keys()];
    // Ordre : celui du serveur, sauf si seul le local a réordonné.
    const lead = !sameOrder(lKeys.filter(k => bm.has(k)), bKeys.filter(k => lm.has(k)))
      && sameOrder(sKeys.filter(k => bm.has(k)), bKeys.filter(k => sm.has(k)))
      ? [...lKeys, ...sKeys]
      : [...sKeys, ...lKeys];

    const out: unknown[] = [];
    const done = new Set<string>();
    for (const k of lead) {
      if (done.has(k)) continue;
      done.add(k);
      const label = k.slice(k.indexOf(':') + 1);
      const v = this.merge(bm.get(k), lm.get(k), sm.get(k), `${field}[]`, `${path}[${label}]`);
      if (v !== undefined) out.push(v);
    }
    return out;
  }
}

/**
 * Fusion à trois points. `base` undefined : aucune version de référence (les
 * deux côtés sont alors traités comme des ajouts concurrents).
 */
export function merge3<T>(base: T | undefined, local: T, server: T, opts: Merge3Options = {}): Merge3Result<T> {
  const m = new Merger(opts);
  const value = m.merge(base, local, server, '', '') as T;
  return { value, conflicts: m.conflicts };
}
