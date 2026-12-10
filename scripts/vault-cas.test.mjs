/**
 * SIRAL — écriture conditionnelle des coffres (lib/server/store.ts · writeVault).
 *
 * Le jeton de version d'un coffre est l'IV de son enveloppe (aléatoire à chaque
 * chiffrement). Vérifie :
 *  - création conditionnelle (`expected: null`) refusée si le coffre existe ;
 *  - mise à jour refusée si le jeton attendu n'est plus le bon (VaultConflictError
 *    portant le jeton courant), rien n'est écrit ;
 *  - mise à jour acceptée avec le bon jeton, qui change ensuite ;
 *  - sans `expected`, écriture inconditionnelle (anciens clients, attaché).
 *
 *   node scripts/vault-cas.test.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'siral-vault-cas-'))
process.env.SIRAL_DATA_DIR = path.join(TMP, 'data')

const src = fs.readFileSync(path.join(REPO, 'lib/server/store.ts'), 'utf8')
const js = ts.transpileModule(src, { compilerOptions: { module: 'ES2020', target: 'ES2020' } }).outputText
fs.writeFileSync(path.join(TMP, 'store.mjs'), js)
const store = await import(path.join(TMP, 'store.mjs'))

const TJ = 'default'
const env = (iv) => ({ v: 1, encrypted: true, iv, ct: 'x' + iv, savedAt: new Date().toISOString(), savedBy: 'u' })

try {
  let r = await store.writeVault(TJ, 'coffre', env('iv1'), 'u', { expected: null })
  assert.equal(r.token, 'iv1', 'création conditionnelle')

  await assert.rejects(
    store.writeVault(TJ, 'coffre', env('iv2'), 'u', { expected: null }),
    (e) => e instanceof store.VaultConflictError && e.current === 'iv1',
    'création refusée : le coffre existe',
  )

  await assert.rejects(
    store.writeVault(TJ, 'coffre', env('iv3'), 'u', { expected: 'perime' }),
    (e) => e instanceof store.VaultConflictError && e.current === 'iv1',
    'jeton périmé refusé',
  )
  assert.equal(store.readVault(TJ, 'coffre').iv, 'iv1', 'rien n’est écrit sur conflit')

  r = await store.writeVault(TJ, 'coffre', env('iv4'), 'u', { expected: 'iv1' })
  assert.equal(r.token, 'iv4', 'mise à jour avec le bon jeton')
  assert.equal(store.vaultToken(store.readVault(TJ, 'coffre')), 'iv4')

  r = await store.writeVault(TJ, 'coffre', env('iv5'), 'u')
  assert.equal(r.token, 'iv5', 'écriture inconditionnelle')
  assert.equal(store.listVaultVersions(TJ, 'coffre').length, 2, 'versions précédentes historisées')

  console.log('Tous les tests passent.')
} finally {
  fs.rmSync(TMP, { recursive: true, force: true })
}
