# Synchronisation — le serveur fait foi

## Principe

Les données de SIRAL vivent sur le serveur, dans des **coffres** chiffrés de bout en bout (`/api/vaults/<nom>`).
Chaque poste (ordinateur ou téléphone) en garde une **copie locale** (IndexedDB). Cette copie n'est pas la référence. Elle sert à deux choses :

- c'est la **version de secours** quand le serveur est injoignable ;
- c'est là que sont conservées les modifications **en attente d'envoi** au serveur.

Au démarrage, en ligne, l'application attend la version serveur des données essentielles avant de s'afficher : enquêtes, vestiges de suppression, tags, résultats d'audience. Cette attente dure 8 s au plus. Si le serveur ne répond pas à temps, ou hors ligne, l'application s'ouvre sur la copie locale. Un bandeau l'indique alors : « Copie locale — données du JJ/MM HH:MM ».

## Un moteur unique

Toutes les données partagées passent par un seul moteur, `utils/dataSync/engine/SyncEngine.ts`. Chaque donnée y est un **canal** : un coffre serveur et sa copie locale.

| Canal | Coffre | Service |
|---|---|---|
| Enquêtes d'un contentieux | `ctx-<id>` | `MultiSyncManager` |
| Vestiges de suppression | `deleted-ids` | `DeletedIdsSyncService` |
| Tags | `tags` | `TagSyncService` |
| Résultats d'audience | `audience` | `AudienceSyncService` |
| Alertes (historique) | `alerts` | `AlertSyncService` |
| Règles d'alerte d'un contentieux | `ctx-alerts-<id>` | `ContentieuxAlertsSyncService` |
| Utilisateurs, modules, habilitations, contentieux, papeterie | `users-config` | `UserManager` |
| Préférences utilisateur (dont tâches générales, trames de clôture et de SAS, récap hebdo : champ `reglages`) | `user-prefs-<user>` | `UserPreferencesSyncService` |
| Entraide internationale | `entraide` | `EntraideSyncService` |
| Cartographie (annotations) | `cartographie` | `CartographieOverlaySyncService` |
| Cartographie (contributions) | `cartographie-contributions` | `CartographieContributionsSyncService` |
| Configuration cartographie / AIR / instruction (cabinets, types personnalisés) | `cartographie-config`, `air-config`, `instruction-config` | `engine/sharedConfig.ts` |
| Instruction, AIR (privés, partage réciproque) | `instructions-<user>` / `instructions-shared__a__b`, `air-…` | `engine/partnerSync.ts` |

Les habilitations (`users-config`) sont relues en cours de session : un module ouvert ou un contentieux attribué par l'administrateur s'applique sans recharger l'application (`UserManager.onChange` → `useUserStore`). Seul un administrateur du TJ écrit ce coffre ; pour un membre, le canal est en lecture seule.

Restent volontairement hors du moteur : les données consultées en direct sur le serveur (pièces et documents, présence, événements partagés, journal d'audit, référentiel NATINF), les sauvegardes complètes (`snapshot-<user>`), et des états d'affichage propres à l'appareil (alertes déjà vues, options d’export PDF, accès aux dossiers du poste).

Le moteur synchronise un canal à plusieurs moments :

- **dès que le serveur signale que son coffre a changé** (voir « Signal « coffre modifié » » ci-dessous) ;
- environ 2 s après une modification locale ;
- au retour du réseau ;
- au retour de l'application au premier plan ;
- et, en filet de sécurité, tous les canaux à intervalle régulier : toutes les 2 min quand le signal fonctionne, toutes les 30 s sinon.

## Signal « coffre modifié »

Le poste garde ouvert un flux (`GET /api/sync/events`, Server-Sent Events) en donnant la liste des coffres qu'il synchronise. Dès qu'un de ces coffres change, le serveur envoie son **nom et son jeton de version, jamais son contenu**. Le poste lance alors un cycle normal (lecture conditionnelle, fusion, déchiffrement local). Un changement fait par un collègue arrive en général en moins d'une seconde.

- **Sources des changements** (`lib/server/vaultSignals.ts`) : les écritures du serveur (`writeVault` et `deleteVault` préviennent aussitôt), et les écritures faites directement dans les fichiers par le service attaché (autre conteneur, même volume). Celles-ci sont repérées par un relevé du dossier des coffres chaque seconde (date de modification et taille), seulement pour les tribunaux qui ont un poste à l'écoute.
- **Sa propre écriture** : si le jeton signalé est celui de la base du poste, rien n'est relu.
- **Coffres annexes** (`ChannelSpec.relatedVaults`) : un canal peut demander à être resynchronisé quand un autre coffre change. Exemple : le coffre personnel d'un partenaire, pour le partage d'instruction ou d'AIR.
- **Événements partagés** : le même flux signale un nouvel événement, que le poste lit aussitôt (la relecture toutes les 20 s reste en filet). La présence garde son rythme propre : c'est un battement par nature.
- **Cloisonnement** : uniquement le tribunal de la session. Le flux ne signale jamais le trousseau ou l'invitation d'autrui, ni le séquestre ou les indicateurs scellés (`signalAutorise`).
- **Proxys** : un battement est envoyé toutes les 25 s, car certains proxys coupent les connexions muettes. Le flux n'est ni compressé ni mis en mémoire tampon (`Cache-Control: no-transform`, `X-Accel-Buffering: no`, exception `encode` dans le `Caddyfile`). Le serveur ferme le flux au bout de 10 min ; le navigateur se reconnecte, et la session est alors revérifiée (compte suspendu, accès retiré).
- **Repli** : le mode direct (`EngineStatus.live`) n'est actif qu'après réception du signal « prêt ». Si le flux est coupé ou refusé, le moteur revient à la relecture toutes les 30 s. À chaque reconnexion, il fait un tour complet pour rattraper ce qui a pu passer pendant la coupure.
- **Un flux par onglet visible** : un onglet en arrière-plan ferme son flux (l'iPhone le couperait de toute façon). Au retour au premier plan, il le rouvre et rattrape.

## Un cycle de synchronisation

Pour chaque canal, le poste retient la **base** : la dernière version serveur qu'il a acceptée, avec son jeton de version. Elle est stockée dans la table IndexedDB `syncbase`.

1. **Lecture conditionnelle** du coffre (`If-None-Match: <jeton>`). Si le coffre n'a pas changé, le serveur répond 304 et rien n'est transféré.
2. **Fusion à trois points** base / local / serveur (`engine/merge3.ts`) :
   - ce que le poste n'a pas modifié depuis la base **suit le serveur**. Un poste resté longtemps hors ligne ne réinjecte donc rien de périmé, y compris des éléments supprimés entre-temps ;
   - seules les **modifications locales faites depuis la base** sont réappliquées ;
   - si la **même valeur** a été modifiée des deux côtés, **le serveur l'emporte**. La valeur locale écartée est notée dans le journal local `sync_conflicts_log`, et l'utilisateur est prévenu par une notification ;
   - les objets sont fusionnés champ par champ, et les listes élément par élément (par `id`). Deux collègues qui modifient des champs différents d'une même enquête conservent donc tous les deux leur modification.
3. **Écriture locale** de la version fusionnée. Les copies en mémoire des écrans ouverts sont « rebasées » : `SiralBridge.applySync`, qui prévient aussi les autres onglets. Elles ne peuvent donc pas écraser la version serveur.
4. **Écriture conditionnelle** au serveur s'il reste des modifications locales à transmettre (`If-Match: <jeton>`). Si un collègue a écrit entre-temps, le serveur refuse l'écriture (409) : on relit, on refusionne et on réessaie. Aucune écriture n'en écrase une autre. Quand l'envoi réussit après un tel refus sans valeur écartée, l'utilisateur en est informé (`SyncEngine.onMerged`) : « Un collègue a enregistré au même moment : ses modifications et les vôtres ont été réunies ».

Deux onglets ouverts sur le même poste ne synchronisent jamais le même coffre en même temps (`navigator.locks`).

## Côté serveur

- Jeton de version d'un coffre : l'IV de son enveloppe chiffrée, qui change à chaque écriture (`vaultToken`, `lib/server/store.ts`).
- `GET /api/vaults/<nom>` renvoie le jeton (corps et en-tête `ETag`), ou 304 si `If-None-Match` correspond.
- `PUT /api/vaults/<nom>` avec `If-Match` (ou `If-None-Match: *` pour une création) répond 409 `{ conflict: true, token }` si le coffre a changé. Sans ces en-têtes, l'écriture reste inconditionnelle, ce qui garde compatibles les anciens clients et le service attaché.
- Chaque écriture archive la version précédente (`.versions/`). C'est là que puisent « Sauvegardes » et « Restaurer ».

## Premier passage d'un poste

Un poste qui rencontre un coffre pour la première fois n'a pas encore de base. Il ne sait donc pas ce qu'il a modifié. Pour ce seul premier passage, on reprend l'arbitrage historique du canal : union par identifiant, et la version la plus récente l'emporte. Aucune saisie faite avant la mise à jour n'est perdue.

Cas particuliers :

- configurations d'équipe et habilitations : la version du serveur fait foi. Exception : `instruction-config`, autrefois propre à chaque poste. On y ajoute les cabinets et types créés sur le poste ;
- réglages personnels autrefois propres au poste (`global_todos`, `clotureTemplate`, `sasTemplate`, `weekly_popup_config`) : versés une fois dans les préférences synchronisées. Une liste à `id` est réunie à celle venue d'un autre appareil.

## Restauration, réparation

`SyncEngine.replace` impose un contenu au serveur **et** à la copie locale, sans fusion. Il sert à deux opérations :

- restaurer une version antérieure d'un coffre ;
- réparer le coffre à partir de la copie locale (`MultiSyncManager.repairWithLocalData`).

La version remplacée reste dans l'historique du coffre.

## Tests

```
node scripts/sync-merge3.test.mjs            # fusion à trois points
node scripts/sync-engine.test.mjs            # moteur : deux postes, faux serveur, 409, hors ligne, mode direct
node scripts/vault-cas.test.mjs              # écriture conditionnelle côté serveur
node scripts/vault-signals.test.mjs          # signal « coffre modifié » : écritures serveur et directes, cloisonnement
node scripts/users-config-sync.test.mjs      # habilitations : deux administrateurs, un membre, hors ligne
node scripts/multi-tj.test.mjs               # multi-tribunaux (habilitations par TJ)
node scripts/carto-importance-manuelle.test.mjs
```

De bout en bout (après `npm run build`, puis copie de `.next/static` et `public` dans `.next/standalone`) :

```
node scripts/e2e-web.test.js      # dont : écriture d'un collègue et écriture directe (attaché) reçues en ~1 s, 409, flux
node scripts/e2e-mobile.test.js   # à lancer après e2e-web
```
