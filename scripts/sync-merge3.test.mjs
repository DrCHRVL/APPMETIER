/**
 * SIRAL — fusion à trois points du moteur de synchronisation (le serveur fait foi).
 *
 * Vérifie, sur le vrai module transpilé à la volée :
 *  - un poste sans modification en attente prend la version serveur telle quelle
 *    (y compris un poste resté longtemps hors ligne : rien de périmé n'est réinjecté) ;
 *  - seules les modifications locales faites depuis la base sont réappliquées ;
 *  - une même valeur modifiée des deux côtés : le serveur l'emporte, conflit signalé ;
 *  - ajouts / suppressions d'éléments identifiés, ensembles de valeurs simples ;
 *  - `prefer: 'local'` (rebasage d'un store en mémoire).
 *
 *   node scripts/sync-merge3.test.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')

function importTs(rel) {
  const src = fs.readFileSync(path.join(REPO, rel), 'utf8')
  const js = ts.transpileModule(src, {
    compilerOptions: { module: 'ES2020', target: 'ES2020' },
  }).outputText
  return import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'))
}

let failed = 0
function check(label, cond) {
  if (cond) console.log('  ✓ ' + label)
  else { console.log('  ✗ ' + label); failed++ }
}

const { merge3, deepEqual } = await importTs('utils/dataSync/engine/merge3.ts')
const clone = (x) => JSON.parse(JSON.stringify(x))

console.log('deepEqual')
check('ordre des clés indifférent', deepEqual({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 }))
check('clé undefined ≡ clé absente', deepEqual({ a: 1, b: undefined }, { a: 1 }))
check('ordre des tableaux significatif', !deepEqual([1, 2], [2, 1]))

const base = {
  enquetes: [
    { id: 1, numero: 'A', description: 'desc A', actes: [{ id: 10, type: 'ecoute' }] },
    { id: 2, numero: 'B', description: 'desc B', actes: [] },
  ],
  deletedIds: [5],
}

console.log('Poste sans modification en attente')
{
  const server = clone(base)
  server.enquetes[0].description = 'desc A (serveur)'
  server.enquetes.push({ id: 3, numero: 'C', description: '', actes: [] })
  const r = merge3(base, clone(base), server)
  check('prend la version serveur telle quelle', deepEqual(r.value, server))
  check('aucun conflit', r.conflicts.length === 0)
}

console.log('Poste resté hors ligne, sans édition, serveur ayant supprimé un dossier')
{
  const server = clone(base)
  server.enquetes = server.enquetes.filter((e) => e.id !== 2)
  const r = merge3(base, clone(base), server)
  check('le dossier supprimé ne ressuscite pas', !r.value.enquetes.some((e) => e.id === 2))
}

console.log('Modification locale en attente, serveur modifié ailleurs')
{
  const local = clone(base)
  local.enquetes[1].description = 'desc B (local)'
  local.enquetes[0].actes.push({ id: 11, type: 'geoloc' })
  const server = clone(base)
  server.enquetes[0].description = 'desc A (serveur)'
  const r = merge3(base, local, server)
  check('modif serveur conservée', r.value.enquetes[0].description === 'desc A (serveur)')
  check('modif locale réappliquée', r.value.enquetes[1].description === 'desc B (local)')
  check('acte ajouté localement conservé', r.value.enquetes[0].actes.some((a) => a.id === 11))
  check('aucun conflit', r.conflicts.length === 0)
}

console.log('Même valeur modifiée des deux côtés')
{
  const local = clone(base); local.enquetes[0].description = 'local'
  const server = clone(base); server.enquetes[0].description = 'serveur'
  const r = merge3(base, local, server)
  check('le serveur l’emporte', r.value.enquetes[0].description === 'serveur')
  check('conflit signalé avec son chemin', r.conflicts.length === 1 && r.conflicts[0].path === 'enquetes[1].description')
  check('la valeur locale écartée est conservée dans le conflit', r.conflicts[0].local === 'local')
  const r2 = merge3(base, local, server, { prefer: 'local' })
  check('prefer local : le local l’emporte', r2.value.enquetes[0].description === 'local')
}

console.log('Ajouts et suppressions concurrents')
{
  const local = clone(base)
  local.enquetes = local.enquetes.filter((e) => e.id !== 1)
  local.enquetes.push({ id: 4, numero: 'D', description: '', actes: [] })
  const server = clone(base)
  server.enquetes.push({ id: 3, numero: 'C', description: '', actes: [] })
  const r = merge3(base, local, server)
  const ids = r.value.enquetes.map((e) => e.id).sort()
  check('suppression locale + ajouts des deux côtés', deepEqual(ids, [2, 3, 4]))
}

console.log('Suppression locale d’un élément modifié par le serveur')
{
  const local = clone(base); local.enquetes = local.enquetes.filter((e) => e.id !== 2)
  const server = clone(base); server.enquetes[1].description = 'retouchée'
  const r = merge3(base, local, server)
  check('le serveur l’emporte : élément conservé', r.value.enquetes.some((e) => e.id === 2 && e.description === 'retouchée'))
  check('conflit signalé', r.conflicts.length === 1)
}

console.log('Ensembles de valeurs simples')
{
  const local = clone(base); local.deletedIds = [5, 7]
  const server = clone(base); server.deletedIds = [5, 6]
  const r = merge3(base, local, server)
  check('union des ajouts', deepEqual([...r.value.deletedIds].sort(), [5, 6, 7]))
  const local2 = clone(base); local2.deletedIds = []
  const r2 = merge3(base, local2, clone(base))
  check('retrait local propagé', r2.value.deletedIds.length === 0)
}

console.log('Clé d’identité personnalisée et ordre')
{
  const b = { signataires: [{ username: 'a', nom: 'A' }, { username: 'b', nom: 'B' }] }
  const l = { signataires: [{ username: 'b', nom: 'B' }, { username: 'a', nom: 'A2' }] }
  const s = { signataires: [{ username: 'a', nom: 'A' }, { username: 'b', nom: 'B' }, { username: 'c', nom: 'C' }] }
  const r = merge3(b, l, s, { arrayKeys: { signataires: 'username' } })
  check('fusion par username', r.value.signataires.find((x) => x.username === 'a').nom === 'A2')
  check('réordonnancement local respecté', r.value.signataires[0].username === 'b')
  check('ajout serveur conservé', r.value.signataires.some((x) => x.username === 'c'))
}

console.log('Sans base (premier passage) : ajouts concurrents')
{
  const r = merge3(undefined, { a: [{ id: 1, v: 1 }] }, { a: [{ id: 2, v: 2 }] })
  check('union des deux côtés', r.value.a.length === 2)
}

console.log('Champ atomique')
{
  const b = { tags: [{ id: 't1' }] }
  const l = { tags: [{ id: 't1' }, { id: 't2' }] }
  const s = { tags: [{ id: 't3' }] }
  const r = merge3(b, l, s, { atomic: ['tags'] })
  check('valeur atomique : le serveur l’emporte en bloc', deepEqual(r.value.tags, [{ id: 't3' }]))
}

console.log('Arbitrage propre à un champ')
{
  const b = { enquetes: [{ id: 1, a: 'x', b: 'y', dateMiseAJour: '2026-01-01' }] }
  const l = { enquetes: [{ id: 1, a: 'X', b: 'y', dateMiseAJour: '2026-01-03' }] }
  const s = { enquetes: [{ id: 1, a: 'x', b: 'Y', dateMiseAJour: '2026-01-02' }] }
  const latest = (x, y) => (String(x) > String(y) ? x : y)
  const r = merge3(b, l, s, { resolve: { dateMiseAJour: latest } })
  check('les deux éditions sont conservées', r.value.enquetes[0].a === 'X' && r.value.enquetes[0].b === 'Y')
  check('horodatage le plus récent', r.value.enquetes[0].dateMiseAJour === '2026-01-03')
  check('aucun conflit signalé', r.conflicts.length === 0)
}

if (failed) { console.log(`\n${failed} échec(s)`); process.exit(1) }
console.log('\nTous les tests passent.')
