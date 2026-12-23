/**
 * SIRAL — signal « coffre modifié » côté serveur (lib/server/vaultSignals.ts).
 *
 * Vérifie, sur les vrais modules compilés à la volée et un dossier de données
 * temporaire :
 *  - écriture par le serveur (writeVault / deleteVault) : signal immédiat,
 *    pas de second signal au relevé suivant ;
 *  - écriture directe dans les fichiers (cas de l'attaché, autre conteneur) :
 *    repérée par le relevé, avec le bon jeton ; suppression aussi ;
 *  - cloisonnement : rien d'un autre tribunal ;
 *  - événements partagés signalés ;
 *  - coffres autorisés : jamais le trousseau, l'invitation ou le séquestre d'autrui ;
 *  - désabonnement : plus d'écoute, relevé arrêté.
 *
 *   node scripts/vault-signals.test.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siral-vault-signals-'))
process.env.SIRAL_DATA_DIR = path.join(TMP, 'data')

function compile(rel, out, rewrite = (s) => s) {
  const src = fs.readFileSync(path.join(REPO, rel), 'utf8')
  const js = ts.transpileModule(src, { compilerOptions: { module: 'ES2020', target: 'ES2020' } }).outputText
  fs.writeFileSync(path.join(TMP, out), rewrite(js))
}
compile('lib/server/store.ts', 'store.mjs')
compile('lib/server/vaultSignals.ts', 'signals.mjs', (s) => s.replace(/from '\.\/store'/g, "from './store.mjs'"))
const store = await import(path.join(TMP, 'store.mjs'))
const sig = await import(path.join(TMP, 'signals.mjs'))

let failed = 0
function check(label, cond) {
  if (cond) console.log('  ✓', label)
  else { failed++; console.log('  ✗', label) }
}

const env = (iv) => ({ v: 1, encrypted: true, iv, ct: 'x' + iv, savedAt: new Date().toISOString(), savedBy: 'u' })
/** Écriture directe, comme l'attaché : fichier temporaire puis renommage. */
function writeDirect(tj, name, envelope) {
  const dir = store.tjDataDir(tj, 'vaults')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name + '.json')
  fs.writeFileSync(file + '.tmp', JSON.stringify(envelope))
  fs.renameSync(file + '.tmp', file)
}

try {
  await store.writeVault('default', 'existant', env('iv0'), 'u')
  const recus = []
  const autre = []
  const stop = sig.subscribeSignals('default', (s) => recus.push(s))
  const stopAutre = sig.subscribeSignals('tj2', (s) => autre.push(s))

  console.log('Relevé initial')
  sig.scanVaults()
  check('les coffres déjà présents ne sont pas signalés', recus.length === 0)

  console.log('Écriture par le serveur')
  await store.writeVault('default', 'ctx-1', env('iv1'), 'u')
  check('signal immédiat avec le jeton', recus.length === 1 && recus[0].type === 'vault' && recus[0].name === 'ctx-1' && recus[0].token === 'iv1')
  sig.scanVaults()
  check('pas de second signal au relevé', recus.length === 1)

  console.log('Écriture directe dans les fichiers (attaché)')
  await new Promise((r) => setTimeout(r, 20))
  writeDirect('default', 'ctx-1', { ...env('iv2'), receivedAt: new Date().toISOString() })
  sig.scanVaults()
  check('repérée par le relevé, jeton à jour', recus.length === 2 && recus[1].name === 'ctx-1' && recus[1].token === 'iv2')
  writeDirect('default', 'nouveau', env('iv3'))
  sig.scanVaults()
  check('nouveau coffre repéré', recus.some((s) => s.name === 'nouveau' && s.token === 'iv3'))
  sig.scanVaults()
  check('rien de plus sans changement', recus.length === 3)

  console.log('Fichier en cours d’écriture (illisible)')
  fs.writeFileSync(path.join(store.tjDataDir('default', 'vaults'), 'partiel.json'), '{"iv":"iv')
  sig.scanVaults()
  check('ignoré pour l’instant', !recus.some((s) => s.name === 'partiel'))
  writeDirect('default', 'partiel', env('iv4'))
  sig.scanVaults()
  check('signalé une fois lisible', recus.some((s) => s.name === 'partiel' && s.token === 'iv4'))

  console.log('Suppressions')
  const n = recus.length
  await store.deleteVault('default', 'ctx-1')
  check('suppression par le serveur : jeton nul', recus.length === n + 1 && recus[n].name === 'ctx-1' && recus[n].token === null)
  fs.unlinkSync(path.join(store.tjDataDir('default', 'vaults'), 'nouveau.json'))
  sig.scanVaults()
  check('suppression directe repérée', recus.length === n + 2 && recus[n + 1].name === 'nouveau' && recus[n + 1].token === null)

  console.log('Cloisonnement par tribunal')
  check('aucun signal du tribunal par défaut vers tj2', autre.length === 0)
  writeDirect('tj2', 'ctx-9', env('iv9'))
  sig.scanVaults()
  check('tj2 reçoit le sien', autre.length === 1 && autre[0].name === 'ctx-9')
  check('le tribunal par défaut ne le reçoit pas', !recus.some((s) => s.name === 'ctx-9'))

  console.log('Événements partagés')
  sig.signalEvents('default')
  check('signal « événements »', recus.at(-1)?.type === 'events' && !autre.some((s) => s.type === 'events'))

  console.log('Coffres autorisés')
  check('coffre de données', sig.signalAutorise('alice', 'ctx-12'))
  check('son propre trousseau', sig.signalAutorise('alice', 'keyring-alice'))
  check('pas le trousseau d’autrui', !sig.signalAutorise('alice', 'keyring-bob'))
  check('pas l’invitation d’autrui', !sig.signalAutorise('alice', 'grant-bob'))
  check('pas le séquestre', !sig.signalAutorise('alice', 'escrow-keys') && !sig.signalAutorise('alice', 'escrow-pin'))
  check('pas les indicateurs scellés', !sig.signalAutorise('alice', 'indicateurs-default'))
  check('pas de nom dangereux', !sig.signalAutorise('alice', '../x') && !sig.signalAutorise('alice', ''))

  console.log('Désabonnement')
  stop()
  stopAutre()
  check('plus personne à l’écoute', sig.listenerCount() === 0)
  const avant = recus.length
  await store.writeVault('default', 'ctx-2', env('iv5'), 'u')
  check('plus de signal après désabonnement', recus.length === avant)
} finally {
  fs.rmSync(TMP, { recursive: true, force: true })
}

if (failed) { console.log(`\n${failed} échec(s)`); process.exit(1) }
console.log('\nTous les tests passent.')
