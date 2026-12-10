/**
 * SIRAL — test de l'IMPORTANCE MANUELLE d'un MEC (cartographie).
 *
 * Le panneau latéral permet de forcer à la main le poids d'une personne
 * (« Importance manuelle », de -10 à +20). Deux régressions ont fait que la
 * valeur saisie revenait à la précédente une à deux secondes après le clic sur
 * « Enregistrer » :
 *
 *   1. la remise à zéro supprimait l'entrée SANS tombstone : le serveur avait
 *      encore l'ancien bonus et le pull suivant le ressuscitait ;
 *   2. la sync lisait l'état local AVANT le pull serveur, puis appliquait le
 *      résultat du merge au store : toute saisie faite pendant le pull était
 *      écrasée par la valeur serveur — et jamais poussée.
 *
 * Le test rejoue ces scénarios sur le vrai store, le vrai service de sync et
 * le vrai moteur de synchronisation, avec un coffre commun simulé en mémoire
 * (écriture conditionnelle, comme /api/vaults).
 *
 *   node scripts/carto-importance-manuelle.test.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siral-importance-'))

// Transpilation à la volée : le store et le service de sync sont du TypeScript
// pur. On réécrit leurs imports vers des doublures locales (shim zustand sans
// React, persistance disque en mémoire).
function compile(rel) {
  const nom = path.basename(rel).replace(/\.ts$/, '')
  const src = fs.readFileSync(path.join(REPO, rel), 'utf8')
  const { outputText } = ts.transpileModule(src, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext },
  })
  const js = outputText
    // Modules PARTAGÉS app ↔ attaché (lib/**/*.mjs) : déjà du JavaScript, on
    // les importe tels quels par leur chemin réel — rien à transpiler.
    .replace(/from\s*['"]@\/(lib\/[^'"]+\.mjs)['"]/g, (_, m) => `from '${path.join(REPO, m)}'`)
    .replace(/from\s*['"]@\/lib\/zustand['"]/g, "from './zustand-shim.mjs'")
    .replace(/from\s*['"]@\/utils\/siralBridge['"]/g, "from './siral-stub.mjs'")
    .replace(/from\s*['"]@\/utils\/mindmapGraph['"]/g, "from './mindmapGraph.mjs'")
    .replace(/from\s*['"]@\/types\/cartographieTypes['"]/g, "from './cartographieTypes.mjs'")
    .replace(/from\s*['"]@\/stores\/useCartographieOverlayStore['"]/g, "from './useCartographieOverlayStore.mjs'")
    .replace(/from\s*['"]\.\/globalSyncCommon['"]/g, "from './globalSyncCommon.mjs'")
    .replace(/from\s*['"]\.\.\/globalSyncCommon['"]/g, "from './globalSyncCommon.mjs'")
    // Moteur de synchronisation (utils/dataSync/engine/*) : même dossier temporaire.
    .replace(/from\s*['"]\.\/(?:engine\/)?(SyncEngine|localStore|merge3)['"]/g, "from './$1.mjs'")
    // Les autres imports de TYPES n'ont pas d'équivalent runtime.
    .replace(/^\s*import\s[^;]*?from\s*['"]@\/types\/[^'"]+['"];?\s*$/gm, '')
  fs.writeFileSync(path.join(TMP, `${nom}.mjs`), js)
  return nom
}

fs.writeFileSync(path.join(TMP, 'zustand-shim.mjs'), `
export function create(initializer) {
  let state
  const listeners = new Set()
  const setState = (partial) => {
    const next = typeof partial === 'function' ? partial(state) : partial
    state = { ...state, ...next }
    listeners.forEach(l => l())
  }
  const getState = () => state
  const api = { getState, setState, subscribe: l => { listeners.add(l); return () => listeners.delete(l) } }
  state = initializer(setState, getState, api)
  const hook = (sel) => sel ? sel(state) : state
  Object.assign(hook, api)
  return hook
}
export default create
`)

fs.writeFileSync(path.join(TMP, 'siral-stub.mjs'), `
export const DISK = new Map()
export const SiralBridge = {
  async getData(key, def) { return DISK.has(key) ? DISK.get(key) : def },
  async setData(key, value) { DISK.set(key, JSON.parse(JSON.stringify(value))); return true },
}
`)

compile('types/cartographieTypes.ts')
compile('utils/mindmapGraph.ts')
compile('stores/useCartographieOverlayStore.ts')
compile('utils/dataSync/globalSyncCommon.ts')
compile('utils/dataSync/engine/merge3.ts')
compile('utils/dataSync/engine/SyncEngine.ts')
compile('utils/dataSync/engine/localStore.ts')
compile('utils/dataSync/CartographieOverlaySyncService.ts')

// ── Serveur commun simulé (coffre « cartographie ») ──────────────────────────
// `VAULT` : contenu déchiffré du coffre. Toute écriture du test ou du poste
// change le jeton de version (comme l'IV d'une enveloppe rechiffrée).
let VAULT = null
let PULL_DELAY = 0
let lastSeen = null      // contenu correspondant au dernier jeton émis
let token = 0
const BASES = new Map()
const currentToken = () => {
  // Le test modifie VAULT directement (« un collègue a poussé ») : nouveau jeton.
  if (VAULT !== null && JSON.stringify(VAULT) !== lastSeen) { token++; lastSeen = JSON.stringify(VAULT) }
  return VAULT === null ? null : `t${token}`
}
const clone = v => JSON.parse(JSON.stringify(v))
globalThis.document = { addEventListener: () => {}, hidden: false }
globalThis.window = {
  dispatchEvent: () => true,
  addEventListener: () => {},
  removeEventListener: () => {},
  siralBridge: {
    getCurrentUser: async () => ({ displayName: 'test', computerName: 'test' }),
    sync_vaultGet: async (_name, known) => {
      if (PULL_DELAY) await new Promise(r => setTimeout(r, PULL_DELAY))
      const t = currentToken()
      if (t === null) return { status: 'missing' }
      if (known === t) return { status: 'unchanged', token: t }
      return { status: 'ok', payload: clone(VAULT), token: t }
    },
    sync_vaultPut: async (_name, payload, expected) => {
      const t = currentToken()
      if (t !== expected) return { status: 'conflict', token: t }
      VAULT = clone(payload)
      return { status: 'ok', token: currentToken() }
    },
    syncBase_get: async (v) => (BASES.has(v) ? clone(BASES.get(v)) : null),
    syncBase_set: async (v, b) => { BASES.set(v, clone(b)); return true },
    syncBase_del: async (v) => { BASES.delete(v); return true },
  },
}

const { useCartographieOverlayStore } = await import(path.join(TMP, 'useCartographieOverlayStore.mjs'))
const { CartographieOverlaySyncService } = await import(path.join(TMP, 'CartographieOverlaySyncService.mjs'))
const { buildMindmapGraph } = await import(path.join(TMP, 'mindmapGraph.mjs'))

const sleep = ms => new Promise(r => setTimeout(r, ms))
const boosts = () => useCartographieOverlayStore.getState().mecScoreBoosts
const boostOf = id => (boosts().find(b => b.mecId === id) || {}).bonus
const dump = () => JSON.stringify(boosts())
// Le panneau écrit via setMecScoreBoost, exactement comme le bouton Enregistrer.
const enregistrer = (id, bonus, raison) =>
  useCartographieOverlayStore.getState().setMecScoreBoost(id, bonus, raison)

let echecs = 0
const verifie = (libelle, ok, detail = '') => {
  if (ok) console.log(`  ✓ ${libelle}`)
  else { echecs++; console.log(`  ✗ ${libelle}${detail ? ` — ${detail}` : ''}`) }
}

const vaultDepart = () => ({
  version: 3,
  updatedAt: new Date(Date.now() - 3600e3).toISOString(),
  updatedBy: 'collegue',
  computerName: 'poste',
  pinnedMecIds: [],
  mecsExNihilo: [],
  dossiersExNihilo: [],
  liensRenseignement: [],
  clusterAnnotations: [],
  mecScoreBoosts: [{ mecId: 'debus clement', bonus: -2, updatedAt: Date.now() - 3600e3 }],
  tagZones: [],
})

VAULT = vaultDepart()
const svc = CartographieOverlaySyncService.getInstance()
await useCartographieOverlayStore.getState().load()
svc.start()
await sleep(50)

// ──────────────────────────────────────────────
console.log('\n1) Modifier le bonus et cliquer Enregistrer')
// ──────────────────────────────────────────────
enregistrer('debus clement', -5)
await sleep(2500)
verifie('la valeur saisie tient après la sync', boostOf('debus clement') === -5, dump())
verifie('la valeur est poussée au serveur commun', VAULT.mecScoreBoosts[0]?.bonus === -5)

// ──────────────────────────────────────────────
console.log('\n2) Modifier PENDANT une sync en vol (pull lent)')
// ──────────────────────────────────────────────
// Le collègue a poussé une annotation entre-temps : le merge modifiera donc
// l'état local, ce qui déclenche applyServerSnapshot — le cas où la saisie
// concurrente était écrasée.
VAULT.clusterAnnotations = [
  { id: 'cluster_x', label: 'Réseau X', nodeIds: ['a'], createdAt: Date.now(), updatedAt: Date.now() },
]
PULL_DELAY = 400
svc.sync()
await sleep(50)
enregistrer('debus clement', -9)
await sleep(3000)
PULL_DELAY = 0
verifie('la saisie concurrente n\'est pas écrasée par le merge', boostOf('debus clement') === -9, dump())
verifie('la saisie concurrente finit poussée au serveur', VAULT.mecScoreBoosts[0]?.bonus === -9)
verifie('l\'annotation du collègue est bien récupérée', VAULT.clusterAnnotations.length === 1)

// ──────────────────────────────────────────────
console.log('\n3) Réinitialiser')
// ──────────────────────────────────────────────
enregistrer('debus clement', 0)
verifie('l\'entrée est retirée immédiatement', boosts().length === 0, dump())
await sleep(2500)
verifie('la remise à zéro n\'est pas ressuscitée par le serveur', boosts().length === 0, dump())
verifie('le serveur ne porte plus de bonus', (VAULT.mecScoreBoosts || []).length === 0)

// ──────────────────────────────────────────────
console.log('\n4) Re-saisir un bonus après une remise à zéro')
// ──────────────────────────────────────────────
enregistrer('debus clement', 4, 'chef de réseau')
await sleep(2500)
verifie('le nouveau bonus survit au tombstone de la remise à zéro',
  boostOf('debus clement') === 4, dump())
verifie('la justification est conservée',
  boosts()[0]?.reason === 'chef de réseau', dump())

// ──────────────────────────────────────────────
console.log('\n5) Lecture du bonus par le graphe (ordre nom/prénom indifférent)')
// ──────────────────────────────────────────────
// Le canonical d'un MEC dépend de la première orthographe rencontrée : un
// bonus enregistré sous « clement debus » doit s'appliquer au nœud
// « debus clement », et la valeur la plus récente doit l'emporter.
const overlay = {
  mecsExNihilo: [{ id: 'debus clement', displayName: 'DEBUS Clément' }],
  dossiersExNihilo: [],
  liensRenseignement: [],
  mecScoreBoosts: [
    { mecId: 'debus clement', bonus: 4, updatedAt: 2000 },
    { mecId: 'clement debus', bonus: -2, updatedAt: 1000 },
  ],
}
const config = {
  weights: {
    dossier: 2, contentieux: 3, miseEnExamen: 1, chefDefault: 0.3,
    lienRenseignement: 0, lienRenseignementInfractionCoef: 0.8,
    lienMecPropagationCoef: 0, lienMecPropagationHops: 2,
  },
  temporal: {
    enabled: false, freshYears: 2, staleYears: 10,
    dormantMultiplier: 0.5, continuityBonus: 0.3, continuityYears: 4,
  },
  natinfWeights: {},
}
const g1 = buildMindmapGraph([], overlay, config)
verifie('le bonus le plus récent gagne', g1.mecById.get('debus clement')?.manualBonus === 4,
  String(g1.mecById.get('debus clement')?.manualBonus))
const g2 = buildMindmapGraph([], {
  ...overlay,
  mecScoreBoosts: [...overlay.mecScoreBoosts].reverse(),
}, config)
verifie('le résultat ne dépend pas de l\'ordre de la liste',
  g2.mecById.get('debus clement')?.manualBonus === 4,
  String(g2.mecById.get('debus clement')?.manualBonus))

// ──────────────────────────────────────────────
console.log('\n6) Rôle hiérarchique (lieutenant / chef de réseau)')
// ──────────────────────────────────────────────
// Le rôle vit dans la même entrée que le bonus : chacun des deux réglages
// doit préserver l'autre, et le score du graphe ajoute les points fixes.
useCartographieOverlayStore.getState().setMecRole('debus clement', 'chef_reseau')
verifie('cocher un rôle préserve bonus et justification',
  boostOf('debus clement') === 4 && boosts()[0]?.role === 'chef_reseau', dump())
enregistrer('debus clement', 7, 'nouvelle raison')
verifie('modifier le bonus préserve le rôle', boosts()[0]?.role === 'chef_reseau', dump())
await sleep(2500)
verifie('le rôle est poussé au serveur commun', VAULT.mecScoreBoosts[0]?.role === 'chef_reseau')

const gRole = buildMindmapGraph([], {
  ...overlay,
  mecScoreBoosts: [{ mecId: 'debus clement', bonus: 4, role: 'chef_reseau', updatedAt: 3000 }],
}, config)
verifie('le graphe expose le rôle', gRole.mecById.get('debus clement')?.role === 'chef_reseau')
const gSans = buildMindmapGraph([], {
  ...overlay,
  mecScoreBoosts: [{ mecId: 'debus clement', bonus: 4, updatedAt: 3000 }],
}, config)
verifie('chef de réseau vaut +30 points sur le score brut',
  proche30(gRole.mecById.get('debus clement')?.rawScore, gSans.mecById.get('debus clement')?.rawScore),
  `${gRole.mecById.get('debus clement')?.rawScore} vs ${gSans.mecById.get('debus clement')?.rawScore}`)
useCartographieOverlayStore.getState().setMecRole('debus clement', undefined)
verifie('décocher le rôle garde l\'entrée tant qu\'un bonus subsiste',
  boostOf('debus clement') === 7 && boosts()[0]?.role === undefined, dump())

function proche30(a, b) { return Math.abs((a ?? 0) - (b ?? 0) - 30) < 1e-9 }

// ──────────────────────────────────────────────
console.log('\n7) Camps (réseau d\'appartenance)')
// ──────────────────────────────────────────────
const camps = () => useCartographieOverlayStore.getState().mecCamps
useCartographieOverlayStore.getState().setMecCamp('debus clement', 'Réseau Ben Cherki', '#dc2626')
verifie('l\'assignation est posée', camps().length === 1 && camps()[0].label === 'Réseau Ben Cherki')
await sleep(2500)
verifie('le camp est poussé au serveur commun', (VAULT.mecCamps || [])[0]?.label === 'Réseau Ben Cherki')
const gCamp = buildMindmapGraph([], {
  ...overlay,
  mecCamps: [{ mecId: 'clement debus', label: 'Réseau Ben Cherki', color: '#dc2626', updatedAt: 1000 }],
}, config)
verifie('le camp s\'applique au nœud malgré l\'ordre nom/prénom',
  gCamp.mecById.get('debus clement')?.campLabel === 'Réseau Ben Cherki'
  && gCamp.mecById.get('debus clement')?.campColor === '#dc2626')
useCartographieOverlayStore.getState().removeMecCamp('debus clement')
verifie('le retrait supprime l\'assignation (avec tombstone)',
  camps().length === 0
  && (useCartographieOverlayStore.getState().deletedMecCampIds || []).some(t => t.id === 'debus clement'))
await sleep(2500)
verifie('le retrait n\'est pas ressuscité par le serveur', camps().length === 0)

console.log(echecs === 0 ? '\nTous les tests passent.\n' : `\n${echecs} test(s) en échec.\n`)
process.exit(echecs === 0 ? 0 : 1)
