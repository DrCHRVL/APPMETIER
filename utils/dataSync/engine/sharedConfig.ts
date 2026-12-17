// utils/dataSync/engine/sharedConfig.ts
//
// Configuration d'équipe (un objet unique partagé par tous) synchronisée par le
// moteur : le serveur fait foi, la clé locale n'est que la copie de secours.
// Fusion champ par champ (merge3) : deux collègues qui règlent des valeurs
// différentes conservent chacun leur réglage ; sur une même valeur, le serveur
// l'emporte.

import { SiralBridge } from '@/utils/siralBridge';
import { getCurrentUserInfo } from '../globalSyncCommon';
import { syncEngine } from './SyncEngine';

interface Stamped { updatedAt?: string; updatedBy?: string }

export interface SharedConfigOptions<C extends Stamped> {
  id: string;
  label: string;
  /** Coffre serveur. */
  vault: string;
  /** Clé de la copie locale. */
  key: string;
  /** Config valide à partir d'un blob éventuellement partiel. */
  normalize: (raw: Partial<C> | null) => C;
  /** Premier passage d'un poste qui a déjà une copie locale. Défaut : le
   *  serveur fait foi. */
  bootstrap?: (local: Omit<C, 'updatedAt' | 'updatedBy'>, server: Omit<C, 'updatedAt' | 'updatedBy'>) => Omit<C, 'updatedAt' | 'updatedBy'>;
}

export function sharedConfig<C extends Stamped>(opts: SharedConfigOptions<C>) {
  type Content = Omit<C, 'updatedAt' | 'updatedBy'>;
  let cache: C | null = null;
  let hasLocal = false;
  let registered = false;
  const listeners = new Set<(c: C) => void>();

  // L'horodatage n'entre pas dans la fusion : il changerait à chaque écriture
  // et ferait passer toute modification concurrente pour un conflit.
  const strip = (c: C): Content => {
    const out = { ...c } as Partial<C>;
    delete out.updatedAt;
    delete out.updatedBy;
    return out as Content;
  };
  const stamp = (c: Content, meta: Stamped | null): C =>
    ({ ...c, updatedAt: meta?.updatedAt, updatedBy: meta?.updatedBy }) as unknown as C;

  const emit = (c: C) => {
    for (const cb of listeners) {
      try { cb(c); } catch { /* écouteur non bloquant */ }
    }
  };

  async function readLocal(): Promise<C> {
    const stored = await SiralBridge.getData<Partial<C> | null>(opts.key, null);
    if (stored === null && SiralBridge.didReadFail(opts.key)) {
      throw new Error(`${opts.label} illisible`);
    }
    hasLocal = stored !== null;
    return opts.normalize(stored);
  }

  function ensure(): void {
    if (registered) return;
    registered = true;
    syncEngine.register<Content>({
      id: opts.id,
      label: opts.label,
      vault: () => opts.vault,
      read: async () => strip(await readLocal()),
      write: async (value, before) => {
        const next = stamp(value, cache);
        await SiralBridge.applySync(opts.key, stamp(before, cache), next);
        cache = next;
        emit(next);
      },
      decode: payload => strip(opts.normalize(payload as Partial<C>)),
      encode: async value => {
        const user = await getCurrentUserInfo().catch(() => null);
        return { ...value, updatedAt: new Date().toISOString(), updatedBy: user?.displayName };
      },
      // Premier passage de ce poste : la config de l'équipe fait foi.
      bootstrap: opts.bootstrap ?? ((_local, server) => server),
      // Coffre absent : on ne crée le partage qu'à partir d'un vrai réglage
      // local, jamais à partir des valeurs par défaut.
      createOnServer: () => hasLocal,
    });
  }

  return {
    async load(): Promise<C> {
      ensure();
      if (cache) return cache;
      let local: C;
      try {
        local = await readLocal();
      } catch {
        // Lecture illisible : défauts ÉPHÉMÈRES pour l'affichage, sans cache.
        return opts.normalize(null);
      }
      if (hasLocal) {
        cache = local;
        void syncEngine.sync(opts.id);
        return local;
      }
      // Premier démarrage de ce poste : attendre la config de l'équipe plutôt
      // que d'afficher (et risquer de sauvegarder) les valeurs par défaut.
      await syncEngine.sync(opts.id);
      cache ??= local;
      return cache;
    },

    /** Base FIABLE pour une écriture (refus si la copie locale est illisible). */
    async loadForWrite(): Promise<C> {
      ensure();
      if (cache) return cache;
      try {
        cache = await readLocal();
      } catch {
        throw new Error(
          `${opts.label} illisible : sauvegarde annulée pour ne pas écraser les réglages existants. Réessayez après rechargement de l’application.`,
        );
      }
      return cache;
    },

    async save(next: C): Promise<boolean> {
      ensure();
      const user = await getCurrentUserInfo().catch(() => null);
      const stamped = { ...next, updatedAt: new Date().toISOString(), updatedBy: user?.displayName || next.updatedBy };
      await SiralBridge.setData(opts.key, stamped);
      cache = stamped;
      emit(stamped);
      // Écriture disque immédiate (réglages souvent suivis d'un rechargement),
      // puis transmission au serveur.
      const ok = await SiralBridge.flush(opts.key);
      void syncEngine.sync(opts.id);
      return ok;
    },

    async refresh(): Promise<C> {
      cache = null;
      return this.load();
    },

    async sync(): Promise<void> {
      ensure();
      await syncEngine.sync(opts.id);
    },

    subscribe(cb: (c: C) => void): () => void {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
  };
}
