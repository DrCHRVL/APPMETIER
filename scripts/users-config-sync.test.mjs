/**
 * SIRAL — utilisateurs et habilitations (`users-config`) sur le moteur de
 * synchronisation : vrai UserManager compilé à la volée, faux serveur de
 * coffres à écriture conditionnelle, plusieurs postes simulés.
 *
 * Vérifie :
 *  - deux administrateurs modifient deux utilisateurs différents en même
 *    temps : 409, refusion, les deux modifications sont conservées ;
 *  - un membre reçoit en cours de session un module ouvert par l'administrateur
 *    (permissions recalculées, écouteur notifié) ;
 *  - un membre n'écrit jamais ;
 *  - poste sans copie locale mais avec une base : repart du serveur, n'envoie rien ;
 *  - premier lancement (coffre absent) : un administrateur crée la config ;
 *  - hors ligne : la modification est gardée localement puis transmise.
 *
 *   node scripts/users-config-sync.test.mjs
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

// Copie locale (SiralBridge) et papeterie : bouchons, un état par poste.
const stubPlugin = {
  name: 'stubs',
  setup(build) {
    build.onResolve({ filter: /^@\/utils\/siralBridge$|\/siralBridge$/ }, () => ({ path: 'siralBridge', namespace: 'stub' }))
    build.onResolve({ filter: /^@\/lib\/web\/papeterie$/ }, () => ({ path: 'papeterie', namespace: 'stub' }))
    build.onLoad({ filter: /^siralBridge$/, namespace: 'stub' }, () => ({
      contents: `export const store = new Map();
        export const SiralBridge = {
          getData: async (k, d) => (store.has(k) ? JSON.parse(JSON.stringify(store.get(k))) : d),
          setData: async (k, v) => { store.set(k, JSON.parse(JSON.stringify(v))); return true },
          applySync: async (k, _b, v) => { store.set(k, JSON.parse(JSON.stringify(v))); return true },
          flush: async () => true,
          didReadFail: () => false,
        };`,
      loader: 'js',
    }))
    build.onLoad({ filter: /^papeterie$/, namespace: 'stub' }, () => ({
      contents: 'export const appliquerPapeterie = () => {};',
      loader: 'js',
    }))
  },
}

async function loadModule() {
  const out = await esbuild.build({
    stdin: {
      contents: `export { UserManager } from './utils/userManager';
        export { syncEngine } from './utils/dataSync/engine/SyncEngine';
        export { store } from '@/utils/siralBridge';`,
      resolveDir: REPO, loader: 'ts',
    },
    bundle: true, write: false, format: 'esm', platform: 'neutral', plugins: [stubPlugin],
    tsconfig: path.join(REPO, 'tsconfig.json'), logLevel: 'silent',
  })
  const js = out.outputFiles[0].text
  return import('data:text/javascript;base64,' + Buffer.from(js + `\n//${Math.random()}`).toString('base64'))
}

let failed = 0
function check(label, cond) {
  if (cond) console.log('  ✓', label)
  else { failed++; console.log('  ✗', label) }
}
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)))

// ─── Faux serveur ────────────────────────────────────────────────────────────

const server = new Map()
let seq = 0
let online = true
let puts = 0
const putsBy = new Map()

function serverApi(who) {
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
      const v = server.get(name)
      if ((v?.token ?? null) !== expected) return { status: 'conflict', token: v?.token ?? null }
      const token = `t${++seq}`
      server.set(name, { token, payload: clone(payload) })
      puts++
      putsBy.set(who, (putsBy.get(who) || 0) + 1)
      return { status: 'ok', token }
    },
  }
}

// ─── Postes ──────────────────────────────────────────────────────────────────

async function device(username, { admin }) {
  const mod = await loadModule()
  const bases = new Map()
  const bridge = {
    ...serverApi(username),
    getCurrentUser: async () => ({ displayName: username, computerName: 'test' }),
    syncBase_get: async (v) => clone(bases.get(v)) ?? null,
    syncBase_set: async (v, b) => { bases.set(v, clone(b)); return true },
    syncBase_del: async (v) => { bases.delete(v); return true },
  }
  const use = () => {
    globalThis.window = {
      siralBridge: bridge, addEventListener() {},
      __SIRAL_ME__: { username, displayName: username, role: 'member', tjAdmin: admin },
    }
  }
  use()
  globalThis.document = { addEventListener() {}, hidden: false }
  const manager = mod.UserManager.getInstance()
  const changes = []
  manager.onChange((ctx) => changes.push(ctx))
  return {
    username, manager, changes, bases, local: mod.store,
    async run(f) { use(); return f(manager) },
    async sync() { use(); return mod.syncEngine.sync('users-config') },
  }
}

const profile = (u, extra = {}) => ({
  windowsUsername: u, displayName: u, globalRole: null, contentieux: [], modules: [],
  approved: true, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...extra,
})
const user = (name) => server.get('users-config').payload.users.find((u) => u.windowsUsername === name)

// ─── Scénarios ───────────────────────────────────────────────────────────────

console.log('Deux administrateurs, un membre')
server.set('users-config', {
  token: 't0',
  payload: {
    version: 1,
    contentieux: [{ id: 'crimorg', label: 'Crimorg', color: '#000', serverFolder: 'crimorg', order: 1 },
                  { id: 'ecofi', label: 'Ecofi', color: '#111', serverFolder: 'ecofi', order: 2 }],
    users: [profile('alice', { globalRole: 'admin' }), profile('bob', { globalRole: 'admin' }), profile('carl'), profile('dora')],
    updatedAt: '2026-01-01T00:00:00.000Z', updatedBy: 'alice',
  },
})
const A = await device('alice', { admin: true })
const B = await device('bob', { admin: true })
const C = await device('carl', { admin: false })
check('alice initialisée', !!(await A.run((m) => m.initialize())))
check('bob initialisé', !!(await B.run((m) => m.initialize())))
const ctxC = await C.run((m) => m.initialize())
check('carl initialisé, sans module', !!ctxC && ctxC.user.modules.length === 0)
check('aucune écriture au démarrage', puts === 0)

await A.run((m) => m.toggleModule('carl', 'air', true))
await B.run((m) => m.assignContentieux('dora', 'ecofi', 'magistrat'))
check('module de carl conservé', user('carl').modules.includes('air'))
check('affectation de dora conservée', user('dora').contentieux.some((c) => c.contentieuxId === 'ecofi'))

console.log('Le membre reçoit son module en cours de session')
await C.sync()
const last = C.changes.at(-1)
check('écouteur notifié', !!last)
check('module AIR visible pour carl', !!last && last.user.modules.includes('air'))
check('copie locale de carl à jour', C.local.get('users_config').users.find((u) => u.windowsUsername === 'carl').modules.includes('air'))

console.log('Un membre n\'écrit jamais')
const ok = await C.run((m) => m.toggleModule('carl', 'instructions', true))
await C.sync()
check('refusé', ok === false)
check('aucune écriture de carl', !putsBy.has('carl'))

console.log('Même valeur modifiée par les deux administrateurs : le serveur l\'emporte')
await A.sync(); await B.sync()
await A.run((m) => m.updateUser('carl', { displayName: 'Carl A' }))
await B.run((m) => m.updateUser('carl', { displayName: 'Carl B' }))
check('la première écriture reste', user('carl').displayName === 'Carl A')
check('copie de bob alignée', B.local.get('users_config').users.find((u) => u.windowsUsername === 'carl').displayName === 'Carl A')

console.log('Copie locale effacée, base conservée : repart du serveur')
const before = puts
B.local.delete('users_config')
check('bob réinitialisé', !!(await B.run((m) => m.initialize())))
check('rien envoyé', puts === before)
check('copie locale reprise du serveur', B.local.get('users_config')?.users.length === 4)
check('config serveur intacte', server.get('users-config').payload.users.length === 4)

console.log('Hors ligne puis retour')
online = false
const offlineOk = await A.run((m) => m.toggleModule('dora', 'air', true))
check('sauvegarde locale acceptée', offlineOk === true)
check('serveur inchangé', !user('dora').modules.includes('air'))
online = true
await A.sync()
check('transmis au retour', user('dora').modules.includes('air'))
check('affectation de dora toujours là', user('dora').contentieux.some((c) => c.contentieuxId === 'ecofi'))

console.log('Premier lancement : coffre absent')
server.delete('users-config')
const E = await device('emma', { admin: true })
const ctxE = await E.run((m) => m.initialize())
check('config créée par l\'administrateur', !!ctxE && !!server.get('users-config'))
const F = await device('fred', { admin: false })
server.delete('users-config')
const ctxF = await F.run((m) => m.initialize())
check('un membre ne crée rien', !!ctxF && !server.get('users-config'))

console.log(failed ? `\n${failed} échec(s)` : '\nTout est vert.')
process.exit(failed ? 1 : 0)
