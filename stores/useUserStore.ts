import { create } from '@/lib/zustand';
import { demarrerIndicateurs } from '@/lib/web/indicateursPoste';
import { UserManager } from '@/utils/userManager';
import {
  UserProfile,
  ContentieuxDefinition,
  ContentieuxId,
  PermissionAction,
  UserPermissionsContext,
  ModuleId,
} from '@/types/userTypes';
import { canDo as canDoCheck, isAdmin as isAdminCheck, isJLD as isJLDCheck, getSyncMode } from '@/utils/permissions';
import { migrateToMultiContentieux } from '@/utils/migration/migrateToMultiContentieux';
import { MultiSyncManager } from '@/utils/dataSync/MultiSyncManager';
import { syncEngine } from '@/utils/dataSync/engine/SyncEngine';
import { ContentieuxManager } from '@/utils/contentieuxManager';

interface UserState {
  isLoading: boolean;
  isAuthenticated: boolean;
  error: string | null;
  user: UserProfile | null;
  permissions: UserPermissionsContext | null;
  contentieux: ContentieuxDefinition[];

  // Actions
  initialize: () => Promise<void>;
  refreshUsers: () => Promise<void>;

  // Helpers (fonctions stables — ne causent jamais de re-render)
  canDo: (contentieuxId: ContentieuxId, action: PermissionAction) => boolean;
  isAdmin: () => boolean;
  isJLD: () => boolean;
  hasOverboard: () => boolean;
  hasModule: (moduleId: ModuleId) => boolean;
  getSyncMode: (contentieuxId: ContentieuxId) => 'read_write' | 'read_only' | 'none';
  getAccessibleContentieux: () => ContentieuxDefinition[];
}

export const useUserStore = create<UserState>((set, get) => ({
  isLoading: true,
  isAuthenticated: false,
  error: null,
  user: null,
  permissions: null,
  contentieux: [],

  initialize: async () => {
    try {
      set({ isLoading: true, error: null });

      // Migration one-shot mono→multi contentieux
      try {
        await migrateToMultiContentieux();
      } catch (migErr) {
        console.error('UserStore: migration échouée (non bloquante)', migErr);
      }

      const manager = UserManager.getInstance();
      let ctx: Awaited<ReturnType<typeof manager.initialize>> = null;
      let unreachable = false;
      try {
        ctx = await manager.initialize();
      } catch (initErr: any) {
        if (initErr?.message === 'UNREACHABLE_NO_CACHE') {
          unreachable = true;
        } else {
          throw initErr;
        }
      }

      if (unreachable) {
        set({
          error:
            "Serveur partagé injoignable et aucune configuration locale disponible. Vérifiez votre connexion réseau puis relancez l'application — ne pas continuer évite d'écraser la liste des utilisateurs sur le serveur.",
          isAuthenticated: false,
        });
        return;
      }

      if (ctx) {
        const defs = manager.getContentieux();
        set({
          user: ctx.user,
          permissions: ctx,
          contentieux: defs,
          isAuthenticated: true,
        });

        // Hydrater le cache ContentieuxManager pour tous les contentieux accessibles.
        // Sans cet appel, setEnquetes/getSyncMode/getLoadedContentieuxIds opèrent sur
        // une Map vide → co-saisines invisibles côté cible, transfert sans cibles,
        // listener réactif jamais déclenché.
        const syncModesAll = new Map<ContentieuxId, 'read_write' | 'read_only' | 'none'>();
        for (const cId of ctx.accessibleContentieux) {
          syncModesAll.set(cId, getSyncMode(ctx, cId));
        }
        try {
          await ContentieuxManager.getInstance().loadContentieux(
            defs,
            ctx.accessibleContentieux,
            syncModesAll,
          );
        } catch (mgrErr) {
          console.error('UserStore: hydratation ContentieuxManager échouée', mgrErr);
        }

        // Le serveur fait foi : en ligne, on attend sa version des données
        // essentielles (enquêtes, vestiges de suppression, tags, audiences)
        // avant d'afficher, 8 s au plus. Au-delà, ou hors ligne, l'application
        // s'ouvre sur la copie locale — un bandeau le signale — et la synchro
        // se poursuit en arrière-plan.
        const syncModes = new Map<ContentieuxId, 'read_write' | 'read_only'>();
        for (const cId of ctx.accessibleContentieux) {
          const m = syncModesAll.get(cId);
          if (m && m !== 'none') syncModes.set(cId, m);
        }
        // Indicateurs d'activité scellés pour l'administrateur général (compteurs seuls).
        demarrerIndicateurs();
        try {
          await MultiSyncManager.getInstance().initialize(defs, ctx.accessibleContentieux, syncModes);
          const online = typeof navigator === 'undefined' || navigator.onLine;
          await syncEngine.initialSync(online ? 8000 : 0);
        } catch (syncErr) {
          console.warn('UserStore: synchronisation non démarrée', syncErr);
        }
      } else {
        set({
          error: "Impossible d'identifier l'utilisateur Windows. Vérifiez votre session.",
          isAuthenticated: false,
        });
      }
    } catch (err) {
      console.error('UserStore: erreur initialisation', err);
      set({
        error: "Erreur lors de l'identification utilisateur.",
        isAuthenticated: false,
      });
    } finally {
      set({ isLoading: false });
    }
  },

  refreshUsers: async () => {
    const manager = UserManager.getInstance();
    let ctx: Awaited<ReturnType<typeof manager.initialize>> = null;
    try {
      ctx = await manager.initialize();
    } catch (err: any) {
      // Un rafraîchissement hors-ligne (UNREACHABLE_NO_CACHE) ne doit pas
      // produire une rejection non gérée : on conserve l'état courant.
      if (err?.message !== 'UNREACHABLE_NO_CACHE') throw err;
      return;
    }
    if (ctx) {
      set({
        user: ctx.user,
        permissions: ctx,
        contentieux: manager.getContentieux(),
      });
    }
  },

  // Helpers — lisent le state via get(), pas de re-render quand appelés
  canDo: (contentieuxId: ContentieuxId, action: PermissionAction): boolean => {
    const { permissions } = get();
    if (!permissions) return false;
    return canDoCheck(permissions, contentieuxId, action);
  },

  isAdmin: (): boolean => {
    const { permissions } = get();
    if (!permissions) return false;
    return isAdminCheck(permissions);
  },

  isJLD: (): boolean => {
    const { permissions } = get();
    if (!permissions) return false;
    return isJLDCheck(permissions);
  },

  hasOverboard: (): boolean => {
    return get().permissions?.hasOverboard ?? false;
  },

  hasModule: (moduleId: ModuleId): boolean => {
    const { user } = get();
    if (!user) return false;
    return user.modules.includes(moduleId);
  },

  getSyncMode: (contentieuxId: ContentieuxId): 'read_write' | 'read_only' | 'none' => {
    const { permissions } = get();
    if (!permissions) return 'none';
    return getSyncMode(permissions, contentieuxId);
  },

  getAccessibleContentieux: (): ContentieuxDefinition[] => {
    const { contentieux, permissions } = get();
    return contentieux.filter(c => permissions?.accessibleContentieux?.includes(c.id) ?? false);
  },
}));
