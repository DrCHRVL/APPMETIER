# Connecteur Claude web (serveur MCP distant)

Brancher **claude.ai** directement sur SIRAL : depuis n'importe quelle
conversation Claude web (ou l'app mobile Claude), le magistrat administrateur
dispose des **outils de l'attaché** — lecture des dossiers, pièces et
chronologies, **fichier global** d'un dossier, trames, skills et base de
connaissances, statistiques et graphiques, écritures réversibles (actes, CR,
à-faire, NATINF, dossiers…). C'est **la seule façon d'interroger SIRAL et
d'y rédiger** : l'application n'a plus ni chat ni atelier d'actes.

## Partage des rôles : Claude web rédige et interroge, l'attaché analyse en fond

- **Claude web (connecteur)** : c'est **là que les actes se rédigent** —
  requêtes, prolongations, réquisitions, soit-transmis, réponses DML,
  réquisitoires. Le magistrat y travaille dans un projet qui porte ses
  instructions, sa mémoire et sa base de connaissances : **elles priment**.
  Le connecteur lui apporte en plus ce que SIRAL tient à jour — les
  **trames** (`trames_lister` / `trame_lire`, la trame du magistrat prime
  sur un `modele-*` extrait de ses actes validés), les **skills**
  (`skills_lister` / `skill_lire`), la **base de connaissances**
  (`kb_chercher` / `kb_lire`), le dossier (NATINF, mis en cause,
  échéancier, chronologie), les **propositions d'actes** que l'attaché a
  pré-remplies, et le **fichier global** (`dossier_global`). L'acte rédigé
  **reste dans Claude web** : il est livré dans la conversation (texte prêt
  à signer, ou Word) et n'est **pas rangé dans SIRAL**, sauf demande expresse
  (voir « Téléverser des fichiers ») — aucun acte à y valider. Les synthèses et analyses restent elles aussi dans la
  conversation. Une mesure à suivre à l'échéancier s'inscrit par
  `enregistrer_acte` / `acter_prolongation`, sur instruction explicite.
- **L'attaché de SIRAL (service, runs CLI)** est un **analyste de fond**,
  sans interface de conversation : il actualise les dossiers à chaque pièce
  reçue (CR, description, mis en cause, NATINF), tient le registre, les
  recoupements et les rapports de dossier, enrichit la cartographie, et dépose
  des **propositions ✓/✗**. Il ne rédige pas les actes. Trames et skills
  restent dans SIRAL pour être lus par Claude web et **améliorés** par
  l'attaché (étude des actes signés → trames `modele-*`, propositions ✓/✗).
  Voir [ATTACHE.md](ATTACHE.md).
- **`dossier_global`** : pour un travail de fond sur un dossier — fiche du
  dossier, chronologie et registre en tête, puis toutes les pièces en texte,
  classées par thème (auditions, synthèses, téléphonie, expertises,
  surveillances, décisions), chaque pièce portant un numéro stable `P-xxxx`
  citable d'une conversation à l'autre ; lu page par page (`theme` pour un
  seul thème). Servi depuis un cache tenu à jour par le service.
- Les **instructions du projet Claude web** ont leur version de référence
  dans SIRAL (Paramètres → Attaché IA) : l'apprentissage en propose des
  révisions à partir des leçons notées (`memoire_noter`) et de vos ✓/✗
  (✓, puis Copier → coller dans le projet), et Claude web la lit par le
  connecteur (`instructions_projet_lire`) au début d'une rédaction.

> ⚠️ Réservé à l'**administrateur**, sur le TJ/contentieux confié à
> l'attaché. Fonctionnalité **désactivée par défaut** ; tant qu'elle ne l'est
> pas, aucune route n'existe côté Internet (404 indistinguable).

## Ce que Claude web sait faire une fois connecté

- « Fais-moi le point sur le dossier 2026/000123 » → `lire_dossier`,
  `chronologie_lire`, `verifier_completude` ;
- « Mes statistiques 2026, ça donne quoi ? » → `stats_ecran` : **la page
  Statistiques telle que vous la voyez**, carte par carte (voir plus bas) ;
- « Sors-moi le bilan du semestre avec les graphiques » → `stats_synthese`,
  `stats_graphique` (Claude VOIT les courbes) ;
- « Extrais tous les mis en cause liés au réseau X et leurs actes » →
  lectures croisées, recoupements ;
- « Dans tout le fonds, quels dossiers montrent une logistique par société
  écran ? » → `fonds_interroger` : une **question large, sans mot-clé**,
  qui exige de sonder **toutes** les pièces. Le service relit chaque pièce
  du périmètre (un dossier, ou le fonds entier, archives et instructions
  comprises) **avec la question** et rend un verdict par pièce (pertinente
  ou non, score, justification, extraits verbatim), puis relit un
  échantillon des pièces écartées (**contrôle d'élusion** → rappel estimé)
  et rédige la synthèse, chaque affirmation citant sa pièce. Travail de
  fond, par lots, dès que le forfait l'autorise : minutes à heures, une
  nuit pour un fonds entier. Le résultat — synthèse, pièces retenues
  paginées, non lues nommées, couverture — se lit par `interrogation_lire` ; `interrogations_lister`, `interrogation_arreter`.
  Sur **tout le fonds**, `niveau:"rapports"` : une lecture par **dossier**,
  celle de son **rapport de synthèse** (écrit une fois par l'attaché depuis
  le registre de toutes ses pièces, tenu à jour), une fraction du coût ;
  les dossiers retenus sont ensuite **relus pièce par pièce** par une
  interrogation enchaînée. `niveau:"fiches"` pour une passe rapide sur les
  mini-fiches du registre. Modèles : Haiku pour les verdicts, Sonnet pour
  la synthèse ; `puissance:"renforcee"` (Sonnet / Opus) en dernier recours,
  sur demande, quand un résultat a déçu ;
- « Que contient le dossier 2026/000123 ? » → `rapport_lire` : le rapport de
  synthèse du dossier (objet, personnes et rôles, modus operandi, données
  matérielles, chronologie, liens et manques, cotes à l'appui), avec sa
  fraîcheur et sa couverture, sans ouvrir une pièce ;
- « Prépare le réquisitoire définitif du dossier 2026/000123 » →
  `instructions_projet_lire`, `dossier_global` (fiche, chronologie, registre,
  puis les pièces en texte — thème par thème : auditions, téléphonie,
  décisions…), `trame_lire` du RD, `skill_lire`, puis rédaction ici, pièces
  citées par leur numéro P-xxxx ;
- « Enregistre l'autorisation d'écoute signée ce matin » → `modifier_acte`
  (écriture versionnée, auditée) ;
- « Complète / corrige / supprime le CR de la GAV » → `modifier_cr`
  (operation `modifier` ou `supprimer`, id du CR lu dans `lire_dossier`) ;
- « Rédige la prolongation » → `trame_lire` + `skill_lire` +
  `lire_dossier`, rédaction et livraison ici, dans la conversation (rien
  n'est rangé dans SIRAL) ;
- « 2026/000123 : DUPONT, MARTIN et DURAND déférés le 24/09. DUPONT et
  MARTIN en CRPC — 12 mois dont 6 avec sursis probatoire, 8 mois ferme et
  500 € d'amende. Renvoi au 15/10 pour DURAND » → `enregistrer_audience`
  (voir plus bas), puis archivage du dossier.

Un outil de l'attaché est volontairement absent du connecteur :
`sous_agents` (lancerait des runs CLI parallèles sur l'abonnement — Claude
web orchestre déjà ses lectures). Les suppressions restent, comme pour l'attaché, manuelles.

## Téléverser des fichiers

« Verse ces cinq PDF au dossier 2026/000123, zone PV » → `lien_televersement`
(`module` : `enquete` ou `instruction`). Le connecteur rend un lien temporaire ;
Claude y envoie chaque fichier avec `curl` depuis son environnement d'exécution
de code, sans recopier le contenu dans la conversation.

- **Formats** : .pdf, .docx, .doc, .odt ; 50 Mo max par fichier.
- **Rangement** : enquête → zone au choix (Actes par défaut, PV, Ecoutes,
  Geoloc, DML), pièce inscrite dans la fiche ; instruction → « Archive DML ».
  Un homonyme n'est jamais écrasé (suffixe `_1`, `_2`…).
- **Le lien** : valable 30 minutes et 20 fichiers, pour un seul dossier ; il
  permet d'ajouter une pièce, jamais de lire. Il meurt avec la connexion qui
  l'a créé (révocation, connecteur désactivé, compte rétrogradé) et au
  redémarrage du service. Chaque dépôt est audité.

> **Réglage unique, côté claude.ai** : Paramètres → **Capacités** → exécution
> de code activée, avec accès réseau, et le **domaine de SIRAL** ajouté aux
> domaines autorisés. Sans cela, l'environnement de Claude ne peut pas joindre
> SIRAL et l'envoi est refusé.

## Récupérer l'original d'une pièce

« Donne-moi le PDF signé des réquisitions du dossier 2026/000123 » →
`telecharger_piece` (`numero`, `fichier` : nom du fichier ou chemin). Le
connecteur rend un lien temporaire ; Claude y récupère le fichier avec `curl`,
octet pour octet, et en contrôle la taille et l'empreinte. Même réglage réseau
côté claude.ai que pour le téléversement.

- **Homonymes** : jamais de choix silencieux, l'outil liste les chemins.
- **Le lien** : valable 10 minutes et 3 téléchargements, pour une seule pièce.
  Il meurt avec la connexion qui l'a créé et au redémarrage du service. Chaque
  téléchargement est audité.
- **Limite** : les pièces du « Dossier complet » d'une instruction sont versées
  en texte ; SIRAL n'en a pas le PDF d'origine.

## Résultats d'audience dictés

`enregistrer_audience` écrit ce que la fenêtre « Archiver l'enquête » puis
« Résultats d'audience » écrirait, dans le même coffre `audience` que lit la
page Statistiques, et archive le dossier comme le fait l'app :

- **une ligne par personne** : orientation (CRPC, CI, COPJ, CDD, OI — les
  cinq voies de l'app ; une autre, CPPV par exemple, se fait préciser par le
  magistrat), défèrement à sa **date réelle** (par défaut, CRPC, CI et CDD
  valent défèrement, COPJ et OI non), et décision : condamnation (prison
  ferme, sursis probatoire, sursis simple en mois entiers, amende,
  interdictions de paraître / de gérer), relaxe, ou renvoi à une date ;
- **jugés + renvoyés** = résultat partiel : le dossier reste dans les
  « Audiences en attente » ; le défèrement des renvoyés est compté dès
  maintenant (au niveau du dossier), puis sur leur propre ligne une fois
  jugés — sans double compte, selon les règles de l'écran ;
- **uniquement des renvoyés** = audience à venir ; **classement sans suite**
  et **ouverture d'information** pour le dossier entier ;
- **compléter plutôt que refaire** : un nouvel appel met à jour les seules
  personnes dictées (« DURAND jugé : 18 mois ferme » reprend sa voie et son
  défèrement) ; `remplacer: true` réécrit tout, et il est exigé pour
  transformer un classement ou une OI en jugement (ou l'inverse) ;
- les noms dictés sont **rattachés aux mis en cause** du dossier
  (rapprochement tolérant, toujours signalé) ; les saisies d'enquête sont
  conservées et, sur demande (`reporterSaisies`), reprises en confiscations ;
- ce que l'app ne sait pas représenter est **refusé avec son motif** plutôt
  qu'approché : peine sans case (TIG seul, jours-amende), mois non entiers,
  orientation inconnue, condamnation sans peine chiffrée.

La réponse récapitule le résultat enregistré (personne par personne), les
rattachements de noms et les avertissements ; `lire_dossier` affiche le
résultat en vigueur. Comme toute écriture du connecteur : versionnée
(Sauvegardes → versions du coffre `audience`) et auditée.

**Dossiers d'instruction** : `instru_enregistrer_audience` fait la même
saisie pour un dossier du module instruction (page « Archives » de
l'instruction), avec les mêmes règles. Le résultat est porté par le dossier
lui-même (champ `resultatAudience`, synchronisé avec le coffre
`instructions-<user>`), les noms se rattachent aux mis en examen, les
infractions par défaut sont les NATINF des chefs de mise en examen (sinon de
la saisine in rem), et le dossier est archivé. Pas d'« ouverture
d'information ». L'orientation par défaut est **ORTC** (tribunal
correctionnel sur ordonnance de renvoi), sans défèrement ; une autre voie
(CRPC sur renvoi…) se donne explicitement. `joursAudience` porte la durée du
procès quand il a duré plus d'une journée. Les résultats saisis dans l'app
avant ce changement (JSON local au poste) sont recopiés dans leur dossier au
premier chargement.

**Jugements sur renvoi dans les statistiques** (lib/stats/renvoiCore.mjs,
partagé par l'écran, le PDF, `stats_ecran` et `stats_synthese`) : les
résultats des dossiers d'instruction du contentieux entrent dans les
condamnations, les peines, les amendes, les interdictions, les confiscations
et la carte « Peines moyennes par type d'audience » (ligne ORTC). Ils
n'entrent **jamais** dans les orientations ni les procédures terminées :
l'enquête d'origine y figure déjà en ouverture d'information. `stats_ecran`
les détaille dans la carte « Jugements sur renvoi après information » :
condamnés, relaxés, prison ferme, audiences de plusieurs jours et enquête
d'origine (`explicite` = lien saisi sur le dossier ; `numero` / `mis_en_cause`
= détection par n° de parquet ou par noms communs avec chronologie cohérente,
à faire confirmer).

**Section instruction** : le connecteur lit les dossiers comme l'app —
fusion des coffres personnels et de groupe par id (un dossier partagé compte
une fois), suppressions appliquées, dossiers du contentieux seulement — et
rend les mêmes cartes, titres, arrondis et unités que l'écran (âges en mois
de 30 jours au-delà de 60 jours).

## Statistiques : les mêmes chiffres qu'à l'écran

La page Statistiques de l'app raisonne par **année civile** (le sélecteur en
haut) et applique des règles serrées : procédures terminées **hors**
classements sans suite et ouvertures d'information, orientations comptées une
fois par dossier *mais une fois par prévenu en CRPC*, défèrements rattachés à
leur **date réelle** et non à la date d'audience, saisies d'enquête distinctes
des confiscations d'audience, année en cours arrêtée au mois courant. Un
agent qui refait ces calculs « au bon sens » à partir des listes de dossiers
tombe forcément à côté.

Trois outils, un seul jeu de règles :

| Question | Outil | Ce qu'il rend |
| --- | --- | --- |
| « mes stats », un chiffre de la page, une année | `stats_ecran` (`annee`) | Les 4 sections de la page — Générales · Types d'infractions · Résultats d'audience · Instruction — **carte par carte** : titre exact, valeur affichée, détail et **règle de calcul** |
| un semestre, un trimestre, « depuis mars » | `stats_synthese` (`du`/`au`) | Le même bilan sur période libre, listes de dossiers comprises |
| « montre-moi mes graphiques » | `stats_graphique` (`graphiques[]`, `annee`) | Les visuels en PNG, mêmes couleurs que l'app, **avec** les nombres exacts en regard |
| quelles années ont des données | `stats_annees` | Le contenu du sélecteur « Année » |

Les consignes du connecteur interdisent explicitement à Claude de recalculer
un chiffre déjà rendu ou de le reconstituer en additionnant des listes : il
cite la carte et sa valeur. Deux nombres voisins qui diffèrent (« déférements »
de l'orientation vs « Évolution des déférements ») ne sont pas une
incohérence — chaque carte porte la règle qui l'explique.

Les mêmes règles ne suffisent pas : encore faut-il les appliquer aux mêmes
**données**. Les résultats d'audience ne vivent pas dans le coffre du
contentieux mais dans le coffre dédié `audience` (celui qu'alimente
`AudienceSyncService`, et que lit la page Statistiques) ; les tags
personnalisés dans le coffre `tags`. Le coffre `ctx-<contentieux>` porte
encore des champs homonymes : ce sont des vestiges du stockage
mono-contentieux, figés au jour de la bascule, que plus rien n'alimente. Le
connecteur lit donc les coffres dédiés (`scripts/attache/coffresGlobaux.mjs`)
et joint à chaque réponse un bloc `sources` — quel coffre, mis à jour quand.
Si un coffre dédié manque, le repli sur le vestige est explicitement signalé
(`repli: true`) avec l'avertissement que les chiffres peuvent être périmés :
une divergence avec l'écran doit se lire dans la réponse, jamais se découvrir
en comparant les nombres à la main.

Côté code, **aucune règle n'est réécrite pour le connecteur** : les cartes
sont calculées par les cœurs partagés avec l'écran —
`lib/stats/ecranCore.mjs` (les cartes), `lib/stats/audienceCore.mjs` (peines,
orientations, saisies), `lib/stats/actesCore.mjs` (actes TSE),
`lib/stats/instructionCore.mjs` (onglet instruction) et
`lib/natinf/nataffRegles.mjs` (catégories d'infraction). La page Statistiques
de l'app consomme exactement les mêmes fonctions : si une règle évolue, elle
évolue des deux côtés à la fois.

## Modèle de sécurité

```
 claude.ai ──HTTPS/OAuth──►  App Next (AUCUNE clé)          Service attaché
                             /api/mcp + OAuth 2.1     ─────► POST /mcp (réseau interne,
                             jetons hashés, PKCE S256        secret de pont) : outils,
                             session admin + consentement    trousseau, audit
```

- **OAuth 2.1 complet** : enregistrement dynamique (RFC 7591), métadonnées
  (RFC 8414/9728), PKCE S256 **obligatoire**, jetons opaques stockés
  **hashés** (sha256), accès 2 h, rafraîchissement 90 j à **rotation
  stricte**. Adresses de retour bornées aux domaines Claude
  (`claude.ai` / `claude.com`).
- **Autorisation = votre session** : la fenêtre d'autorisation exige une
  session **administrateur** (identifiant et mot de passe) sur le TJ confié, puis un
  **consentement explicite**. Personne d'autre ne peut aboutir — un compte
  membre reste sur une page « connexion administrateur requise ».
- **Revérification à chaque appel** : jeton valide ET compte toujours admin
  du TJ confié. Rétrogradation, désactivation ou révocation = coupure
  immédiate.
- **Écritures auditées** : chaque outil d'écriture appelé depuis Claude web
  est journalisé dans l'audit chiffré (contexte « connecteur ») — même
  visibilité que les actions de l'attaché ; données partagées signées de
  votre nom, jamais « IA ».
- **Trousseau inchangé** : le service attaché reste le seul à déchiffrer, et
  le recharge à **chaque message** — révoquer le trousseau aveugle aussi le
  connecteur, sur-le-champ.
- **Révocation un clic** : Paramètres → Attaché IA → Connecteur Claude web —
  par connexion ou totale ; désactiver le connecteur révoque tout.

## Mise en service (2 minutes)

1. **Prérequis** : l'attaché est installé (voir `docs/ATTACHE.md`), le
   trousseau remis, et vous êtes connecté en **admin** sur le TJ confié.
2. **Activer** : Paramètres → **Attaché IA** → **Connecteur Claude web** →
   *Activer*. L'URL du serveur MCP s'affiche :
   `https://<votre-domaine>/api/mcp` — bouton *Copier*.
3. **Côté claude.ai** (abonnement Pro/Max) : Paramètres → **Connecteurs** →
   **Ajouter un connecteur personnalisé** → collez l'URL → *Ajouter* →
   **Se connecter**. Une fenêtre SIRAL s'ouvre :
   - si vous n'êtes pas connecté : « Ouvrir SIRAL », connectez-vous
     (identifiant et mot de passe) dans l'onglet ouvert, revenez, « réessayer » ;
   - écran de consentement → **Autoriser**.
4. **Utiliser** : dans une conversation Claude web, activez le connecteur
   (menu recherche/outils) et parlez normalement : « liste mes dossiers en
   cours », « prépare le bilan semestriel »… Sur l'app mobile Claude, le
   connecteur suit automatiquement.
5. **Recommandé** : téléversez dans claude.ai la skill
   [`mobilisation-siral.skill`](skills-claude-web/) (Paramètres → Capacités
   → Skills) — elle apprend à Claude web la MÉTHODE : identifier le bon
   dossier, lire en économe (aperçus, sections paginées, `dossier_global`),
   recouper une pièce versée (PV → NATINF, mis en cause, échéances),
   rédiger avec vos trames et skills lus par le connecteur, et livrer
   l'acte dans la conversation. Après une mise à jour de SIRAL,
   re-téléversez-la : la version du dépôt suit les outils du connecteur. Dans un **projet Claude
   web** dédié, vos instructions et votre base de connaissances priment ;
   la skill et le connecteur les complètent.

## Révocation & réversibilité

| Geste | Effet |
|---|---|
| Paramètres → Attaché IA → Connecteur → **révoquer une connexion** | les jetons de ce client meurent immédiatement |
| **Désactiver** le connecteur | toutes les connexions révoquées + routes 404 |
| Révoquer le **trousseau** de l'attaché | le connecteur ne déchiffre plus rien (comme l'attaché) |
| Supprimer le connecteur côté claude.ai | Claude n'appelle plus SIRAL (les jetons expirent) |
| Annuler une écriture | Sauvegardes → versions du coffre (chaque écriture archive la précédente) |
| Voir tout ce qui a été fait | Journal d'audit (contexte « connecteur ») + journal du panneau |

## Détails techniques

- Transport MCP : **streamable HTTP sans état** (`POST /api/mcp`, réponses
  JSON directes ; pas de flux SSE serveur→client — `GET` répond 405).
- Panne du service attaché : l'app répond **200 + erreur JSON-RPC motivée**,
  jamais un 5xx — sur ce transport, un 5xx fait conclure au client que l'URL
  n'est pas un serveur MCP et masque le vrai motif. La poignée de main
  (`initialize`, `ping`, `*/list`) coupe à 25 s, les outils à 180 s.
- Découverte OAuth : `/.well-known/oauth-protected-resource` et
  `/.well-known/oauth-authorization-server` (réécritures Next vers
  `/api/mcp/oauth/*`).
- Endpoints : `/api/mcp/oauth/register` (enregistrement dynamique),
  `/api/mcp/oauth/authorize` (session admin + consentement),
  `/api/mcp/oauth/token` (échange + refresh),
  `/api/mcp/televersement/<jeton>` (dépôt d'un fichier, `multipart/form-data`),
  `/api/mcp/telechargement/<jeton>` (original d'une pièce, `GET`).
- État côté serveur : `mcp-connecteur.json` dans l'espace du TJ confié —
  clients, codes et jetons **hashés**, journal borné. Aucune donnée
  d'enquête n'y transite.
- Le service attaché exécute les outils via le MÊME module que les runs CLI
  (`scripts/attache-mcp.mjs`, importé par `attache-service.mjs`) — une seule
  implémentation, un seul audit.
- Client MCP de test (hors Claude) : ajouter son hôte de redirection dans
  `SIRAL_MCP_REDIRECT_HOSTS` (liste d'hôtes séparés par des virgules ;
  `http://` toléré pour localhost uniquement).

## Dépannage

> **Premier réflexe** : Paramètres → Attaché IA → Connecteur Claude web →
> **Tester**. Le bouton rejoue en lecture seule le trajet exact de Claude une
> fois autorisé (`initialize` puis `tools/list` jusqu'au service attaché) et
> nomme la panne. Claude, lui, ne sait dire que « Impossible de se connecter
> au serveur » quelle qu'en soit la cause.

- **« Votre compte a été autorisé, mais SIRAL a renvoyé une erreur lors de la
  connexion » / « Vérifiez que l'URL pointe vers un serveur MCP valide »** :
  l'OAuth a réussi (la connexion apparaît dans le panneau) — c'est l'appel MCP
  qui échoue, en aval. Lancez **Tester** : le message précise lequel des trois
  cas s'applique — conteneur `attache` arrêté ou en redémarrage en boucle
  (clé-maître absente), image de l'attaché **plus ancienne** que celle de
  l'app (le point d'entrée `/mcp` n'y existe pas encore → relancez Paramètres
  → **Mise à jour**, qui reconstruit les deux), ou `SIRAL_SECRET` divergent
  entre les deux conteneurs.
- **« Introuvable » / 404 partout** : connecteur non activé dans le panneau,
  ou `SIRAL_ATTACHE_URL` absent côté app (le connecteur suppose l'attaché).
- **La fenêtre d'autorisation dit « connexion requise » en boucle** :
  connectez-vous dans l'onglet SIRAL **du même navigateur**, sur le **TJ
  confié** (sélecteur de TJ en haut), puis « réessayer ».
- **Claude affiche « erreur d'authentification »** : révoquez la connexion
  dans le panneau ET supprimez le connecteur côté claude.ai, puis refaites
  l'ajout (nouvel enregistrement propre).
- **Outils qui répondent « Trousseau non remis »** : remettez les clés
  (Paramètres → Attaché IA → Remettre les clés).
- **Écriture refusée « PORTE DE QUALITÉ »** : normal — mêmes contrôles que
  l'attaché (marqueurs d'inachèvement, HTML, acte squelettique…) ; Claude
  corrige et re-soumet.
