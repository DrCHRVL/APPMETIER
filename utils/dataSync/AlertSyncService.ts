// utils/dataSync/AlertSyncService.ts
//
// Règles et validations d'alertes historiques (globales) — coffre `alerts`.
// Canal du moteur de synchronisation : le serveur fait foi. Conservé pour les
// postes qui n'ont pas encore migré vers les alertes par contentieux.

import { APP_CONFIG } from '@/config/constants';
import { AlertRule, AlertValidations, AlertValidation } from '@/types/interfaces';
import { AlertSyncFile } from '@/types/globalSyncTypes';
import { emitSyncCompleted } from './globalSyncCommon';
import { syncEngine } from './engine/SyncEngine';
import { localStore, asArray, asRecord, withMetadata } from './engine/localStore';

const CHANNEL = 'alerts';

type Alerts = { alertRules: AlertRule[]; alertValidations: AlertValidations };

const local = localStore<Alerts>({
  alertRules: { key: APP_CONFIG.STORAGE_KEYS.ALERT_RULES, fallback: [], sanitize: asArray },
  alertValidations: { key: APP_CONFIG.STORAGE_KEYS.ALERT_VALIDATIONS, fallback: {}, sanitize: asRecord },
});

// Premier passage d'un poste : règles unies par id (local prioritaire),
// validations : la plus récente gagne.
function bootstrap(l: Alerts, s: Alerts): Alerts {
  const rules = new Map<number, AlertRule>();
  for (const r of s.alertRules) if (r?.id) rules.set(r.id, r);
  for (const r of l.alertRules) if (r?.id) rules.set(r.id, r);
  const validations: AlertValidations = { ...s.alertValidations };
  for (const [k, lv] of Object.entries(l.alertValidations)) {
    const sv = validations[k] as AlertValidation | undefined;
    validations[k] = !sv || ((lv as AlertValidation).validatedAt || '') >= (sv.validatedAt || '') ? lv : sv;
  }
  return { alertRules: Array.from(rules.values()), alertValidations: validations };
}

function register(): void {
  if (syncEngine.has(CHANNEL)) return;
  syncEngine.register<Alerts>({
    id: CHANNEL,
    label: 'Alertes',
    vault: () => 'alerts',
    read: local.read,
    write: local.write,
    decode: (p) => {
      const f = (p || {}) as Partial<AlertSyncFile>;
      return { alertRules: asArray<AlertRule>(f.alertRules), alertValidations: asRecord(f.alertValidations) as AlertValidations };
    },
    encode: (v, prev) => withMetadata<Alerts>(v, prev),
    bootstrap,
    afterApply: () => emitSyncCompleted('alerts'),
  });
}

export class AlertSyncService {
  private static instance: AlertSyncService;

  static getInstance(): AlertSyncService {
    if (!AlertSyncService.instance) AlertSyncService.instance = new AlertSyncService();
    return AlertSyncService.instance;
  }

  startPeriodic(): void { register(); }
  stopPeriodic(): void { /* cycle global du moteur */ }

  async sync(): Promise<void> {
    register();
    await syncEngine.sync(CHANNEL);
  }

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

export const alertSyncService = AlertSyncService.getInstance();
