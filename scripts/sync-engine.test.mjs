/**
 * SIRAL — moteur de synchronisation (le serveur fait foi), sur le vrai module
 * compilé à la volée, avec un faux serveur de coffres à écriture conditionnelle
 * et deux postes simulés.
 *
 * Vérifie :
 *  - premier passage d'un poste : coffre créé, puis fusion d'amorçage ;
 *  - un poste sans modification en attente suit le serveur (suppressions
 *    comprises : rien de périmé n'est réinjecté) ;
 *  - modification concurrente de la même valeur : le serveur l'emporte, conflit signalé ;
 *  - modifications de champs différents : les deux sont conservées ;
 *  - le serveur change entre lecture et écriture : 409, nouvelle lecture, rien
 *    d'écrasé, fusion signalée ;
 *  - canal en lecture seule : jamais d'écriture ;
 *  - hors ligne : copie locale intacte, modification transmise au retour ;
 *  - replace() : contenu imposé au serveur et à la copie locale ;
 *  - signal « coffre modifié » : synchro immédiate du canal concerné (ou d'un
 *    canal qui l'a pour coffre annexe), rien pour sa propre écriture, relecture
 *    périodique espacée tant que le signal fonctionne, rattrapage à la reconnexion.
 *
 *   node scripts/sync-engine.test.mjs
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

// SiralBridge (stockage local de l'appli) : seul le journal des conflits y passe.
const stubPlugin = {
  name: 'stub-siral-bridge',
  setup(build) {
    build.onResolve({ filter: /^@\/utils\/siralBridge$/ }, () => ({ path: 'siralBridge', namespace: 'stub' }))
    build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
      contents: `const m = new Map();
        export const SiralBridge = {
          getData: async (k, d) => (m.has(k) ? m.get(k) : d),
          setData: async (k, v) => { m.set(k, v); return true },
        };`,
      loader: 'js',
    }))
  },
}

async function loadEngine() {
  const out = await esbuild.build({
    entryPoints: [path.join(REPO, 'utils/dataSync/engine/SyncEngine.ts')],
    bundle: true, write: false, format: 'esm', platform: 'neutral', plugins: [stubPlugin],
    logLevel: 'silent',
  })
  const js = out.outputFiles[0].text
  // Une URL distincte par poste : chaque poste a son propre moteur.
  return import('data:text/javascript;base64,' + Buffer.from(js + `\n//${Math.random()}`).toString('base64'))
}

let failed = 0
function check(label, cond) {
  if (cond) console.log('  ✓', label)
  else { failed++; console.log('  ✗', label) }
}
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)))

// ─── Faux serveur ────────────────────────────────────────────────────────────

const server = new Map()   // nom → { token, payload }
let seq = 0
let online = true
let beforePut = null       // crochet : modifie le serveur juste avant une écriture
let puts = 0

function serverApi() {
  return {
    async sync_vaultGet(name, known) {
      if (!online) throw new Error('hors ligne')
      const v = server.get(name)
      if (!v) return { status: 'missing' }
      if (known && known === v.token) return { status: 'unchanged', token: v.token }
      return { status: 'ok', payload: clone(v.payload), token: v.token }
    },
    async sync_vaultPut(name, payload, expected) {
      if (!online) throw new Error('hors ligne')
      if (beforePut) { const f = beforePut; beforePut = null; f() }
      const v = server.get(name)
      if ((v?.token ?? null) !== expected) return { status: 'conflict', token: v?.token ?? null }
      const token = `t${++seq}`
      server.set(name, { token, payload: clone(payload) })
      puts++
      return { status: 'ok', token }
    },
  }
}

// ─── Postes ──────────────────────────────────────────────────────────────────

async function device(name, { readOnly = false } = {}) {
  const mod = await loadEngine()
  const bases = new Map()
  const bridge = {
    ...serverApi(),
    syncBase_get: async (v) => clone(bases.get(v)) ?? null,
    syncBase_set: async (v, b) => { bases.set(v, clone(b)); return true },
    syncBase_del: async (v) => { bases.delete(v); return true },
  }
  const d = { name, engine: mod.syncEngine, local: { items: [] }, conflicts: [] }
  const use = () => { globalThis.window = { siralBridge: bridge, addEventListener() {} } }
  use()
  globalThis.document ??= { addEventListener() {}, hidden: false }
  d.engine.register({
    id: 'c', label: 'Canal', vault: () => 'coffre',
    readOnly: () => readOnly,
    read: async () => clone(d.local),
    write: async (v) => { d.local = clone(v) },
    decode: (p) => ({ items: p.items }),
    encode: (v, prev) => ({ items: v.items, rev: (prev?.rev || 0) + 1 }),
    bootstrap: (l, s) => {
      const m = new Map(s.items.map((i) => [i.id, i]))
      for (const i of l.items) if (!m.has(i.id)) m.set(i.id, i)
      return { items: [...m.values()] }
    },
  })
  d.engine.onConflicts((_label, c) => d.conflicts.push(...c))
  d.merged = 0
  d.engine.onMerged(() => { d.merged++ })
  d.bridge = bridge
  d.use = use
  d.sync = async () => { use(); return d.engine.sync('c') }
  d.replace = async (pick) => { use(); return d.engine.replace('c', pick) }
  return d
}

const items = () => server.get('coffre')?.payload.items ?? null
const find = (list, id) => list.find((i) => i.id === id)

// ─── Scénarios ───────────────────────────────────────────────────────────────

const A = await device('A')
const B = await device('B')

console.log('Création du coffre, premier passage d’un second poste')
{
  A.local = { items: [{ id: 1, v: 'a1', w: 'x' }] }
  const r = await A.sync()
  check('A crée le coffre', r.status === 'ok' && r.pushed && items()?.length === 1)
  B.local = { items: [{ id: 2, v: 'b2' }] }
  await B.sync()
  check('B : fusion d’amorçage (union)', B.local.items.length === 2 && items().length === 2)
  await A.sync()
  check('A reçoit l’élément de B', !!find(A.local.items, 2))
}

console.log('Le serveur fait foi pour un poste sans modification en attente')
{
  A.local.items = A.local.items.filter((i) => i.id !== 2)   // A supprime 2
  await A.sync()
  await B.sync()
  check('suppression propagée, pas de résurrection', !find(B.local.items, 2) && !find(items(), 2))
}

console.log('Même valeur modifiée des deux côtés : le serveur l’emporte')
{
  find(A.local.items, 1).v = 'A'
  find(B.local.items, 1).v = 'B'
  await A.sync()
  await B.sync()
  check('valeur serveur (A) conservée', find(items(), 1).v === 'A' && find(B.local.items, 1).v === 'A')
  check('conflit signalé sur B', B.conflicts.some((c) => c.path === '[1].v' || c.path.endsWith('.v')))
}

console.log('Champs différents modifiés des deux côtés : tout est conservé')
{
  find(A.local.items, 1).v = 'A2'
  find(B.local.items, 1).w = 'B2'
  await A.sync()
  await B.sync()
  await A.sync()
  const s = find(items(), 1)
  check('les deux modifications au serveur', s.v === 'A2' && s.w === 'B2')
  check('les deux postes à jour', find(A.local.items, 1).w === 'B2' && find(B.local.items, 1).v === 'A2')
}

console.log('Le serveur change entre lecture et écriture (409)')
{
  find(B.local.items, 1).w = 'B3'
  beforePut = () => {
    const cur = server.get('coffre')
    const payload = clone(cur.payload)
    payload.items.push({ id: 9, v: 'concurrent' })
    server.set('coffre', { token: `t${++seq}`, payload })
  }
  const mergedBefore = B.merged
  const r = await B.sync()
  check('cycle réussi après nouvelle lecture', r.status === 'ok')
  check('écriture concurrente préservée', !!find(items(), 9))
  check('modification de B transmise', find(items(), 1).w === 'B3')
  check('fusion après refus signalée (notification)', B.merged === mergedBefore + 1)
}

console.log('Canal en lecture seule')
{
  const R = await device('R', { readOnly: true })
  R.local = { items: [{ id: 50, v: 'local' }] }
  const before = puts
  await R.sync()
  check('aucune écriture', puts === before && !find(items(), 50))
  check('copie locale alignée sur le serveur', !!find(R.local.items, 1))
}

console.log('Hors ligne puis retour du réseau')
{
  await A.sync()
  online = false
  find(A.local.items, 1).v = 'hors-ligne'
  const r = await A.sync()
  check('statut hors ligne, copie locale intacte', r.status === 'offline' && find(A.local.items, 1).v === 'hors-ligne')
  check('moteur signalé hors ligne', A.engine.getStatus().online === false)
  online = true
  await A.sync()
  check('modification transmise au retour', find(items(), 1).v === 'hors-ligne')
  check('moteur de nouveau en ligne', A.engine.getStatus().online === true)
}

console.log('replace() : restauration imposée')
{
  const ok = await A.replace(() => ({ items: [{ id: 77, v: 'restauré' }] }))
  check('serveur remplacé', ok && items().length === 1 && find(items(), 77))
  check('copie locale remplacée', A.local.items.length === 1 && !!find(A.local.items, 77))
  await A.sync()
  check('pas de réinjection de l’ancienne copie', items().length === 1)
}

console.log('Signal « coffre modifié » (mode direct)')
{
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const delays = []
  const realSetInterval = globalThis.setInterval
  globalThis.setInterval = (fn, ms, ...a) => { delays.push(ms); return realSetInterval(fn, ms, ...a) }

  const L = await device('L')
  let gets = 0
  const get = L.bridge.sync_vaultGet
  L.bridge.sync_vaultGet = async (...a) => { gets++; return get(...a) }
  const subs = []
  L.bridge.sync_subscribe = (vaults, onChange, onState) => {
    const sub = { vaults, onChange, onState, closed: false }
    subs.push(sub)
    return () => { sub.closed = true }
  }
  L.use()
  L.engine.start(30_000)
  const sub = subs.at(-1)
  check('abonnement aux coffres des canaux', sub?.vaults.join(',') === 'coffre')
  check('relecture toutes les 30 s sans signal', delays.at(-1) === 30_000 && !L.engine.getStatus().live)

  sub.onState(true)
  await wait(50)
  check('signal reçu : mode direct', L.engine.getStatus().live)
  check('relecture espacée à 2 min', delays.at(-1) === 120_000)
  check('rattrapage à la connexion', JSON.stringify(L.local.items) === JSON.stringify(items()))

  gets = 0
  L.use()
  sub.onChange('coffre', server.get('coffre').token)
  await wait(50)
  check('version déjà détenue (sa propre écriture) : pas de relecture', gets === 0)

  find(A.local.items, 77).v = 'signal'
  await A.sync()
  L.use()
  sub.onChange('coffre', server.get('coffre').token)
  await wait(50)
  check('changement d’un collègue : relu aussitôt', find(L.local.items, 77).v === 'signal' && gets === 1)

  sub.onChange('autre-coffre', 'x')
  await wait(50)
  check('coffre non suivi : ignoré', gets === 1)

  sub.onState(false)
  check('signal coupé : retour à 30 s', !L.engine.getStatus().live && delays.at(-1) === 30_000)
  find(A.local.items, 77).v = 'pendant la coupure'
  await A.sync()
  L.use()
  sub.onState(true)
  await wait(50)
  check('reconnexion : changement manqué rattrapé', find(L.local.items, 77).v === 'pendant la coupure')

  let annexReads = 0
  L.engine.register({
    id: 'r', label: 'Partage', vault: () => 'coffre-r', relatedVaults: () => ['annexe'],
    read: async () => { annexReads++; return { items: [] } },
    write: async () => {},
    decode: (p) => ({ items: p.items }),
    encode: (v) => ({ items: v.items }),
  })
  await wait(600)
  const sub2 = subs.at(-1)
  check('nouveau canal : réabonnement (coffre et annexe)', sub2 !== sub && sub.closed && sub2.vaults.join(',') === 'annexe,coffre,coffre-r')
  check('réabonnement : mode direct suspendu jusqu’au signal', !L.engine.getStatus().live)
  sub2.onState(true)
  await wait(50)
  annexReads = 0
  L.use()
  sub2.onChange('annexe', 'jeton-annexe')
  await wait(50)
  check('coffre annexe modifié : canal resynchronisé', annexReads === 1)

  const visibility = []
  globalThis.document = { addEventListener: (t, fn) => { if (t === 'visibilitychange') visibility.push(fn) }, hidden: false }
  const M = await device('M')
  const msubs = []
  M.bridge.sync_subscribe = (vaults, onChange, onState) => {
    const sub = { vaults, onChange, onState, closed: false }
    msubs.push(sub)
    return () => { sub.closed = true }
  }
  M.use()
  M.engine.start(30_000)
  msubs[0].onState(true)
  globalThis.document.hidden = true
  visibility.forEach((fn) => fn())
  check('onglet en arrière-plan : flux fermé, relecture à 30 s', msubs[0].closed && !M.engine.getStatus().live && delays.at(-1) === 30_000)
  globalThis.document.hidden = false
  visibility.forEach((fn) => fn())
  check('retour au premier plan : flux rouvert', msubs.length === 2 && !msubs[1].closed)
  M.engine.stop()

  L.engine.stop()
  check('arrêt : abonnement fermé', sub2.closed && !L.engine.getStatus().live)
  globalThis.setInterval = realSetInterval
}

if (failed) { console.log(`\n${failed} échec(s)`); process.exit(1) }
console.log('\nTous les tests passent.')
