/**
 * SIRAL — test du renommage d'un mis en cause par modifier_mec (nouveauNom).
 *
 *   node scripts/attache-modifier-mec-nom.test.mjs
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'siral-modifier-mec-nom-test-'))
const DATA_DIR = path.join(SCRATCH, 'siral-test-data')
fs.mkdirSync(path.join(DATA_DIR, 'vaults'), { recursive: true })

process.env.SIRAL_DATA_DIR = DATA_DIR
process.env.SIRAL_ATTACHE_MASTER_KEY = crypto.randomBytes(32).toString('hex')

const { encryptJson } = await import(`${REPO}/scripts/attache/crypto.mjs`)
const { grantKeyring, loadKeyring } = await import(`${REPO}/scripts/attache/keyring.mjs`)

const keyGlobal = crypto.randomBytes(32)
const keyCtx = crypto.randomBytes(32)
grantKeyring({ global: keyGlobal.toString('base64'), 'ctx-crimorg': keyCtx.toString('base64') }, 'Audran CHEVALIER')
const keys = loadKeyring()

fs.writeFileSync(path.join(DATA_DIR, 'vaults', 'ctx-crimorg.json'), JSON.stringify(encryptJson(keyCtx, {
  data: {
    enquetes: [{ id: 1, numero: '2026/169', dateDebut: '2026-01-01', statut: 'en_cours', description: '',
      misEnCause: [
        { id: 11, nom: 'TOURBET', role: 'suspect', statut: 'actif' },
        { id: 22, nom: 'DUPONT Jean', statut: 'actif' },
      ] }],
    customTags: [], version: 1,
  },
  metadata: { lastModified: new Date().toISOString(), modifiedBy: 'test', version: 1 },
})))

const { modifierMec, loadContentieux } = await import(`${REPO}/scripts/attache/dossier.mjs`)

const echecs = []
function attendu(nom, cond, detail) {
  console.log(`${cond ? '✅' : '❌'} ${nom}${detail ? ' — ' + detail : ''}`)
  if (!cond) echecs.push(nom)
}
const mecs = () => loadContentieux(keys).data.enquetes[0].misEnCause

const r = await modifierMec(keys, { numero: '2026/169', nom: 'tourbet', nouveauNom: '  TOURBET   Eddy ' })
attendu('renommage par nom', mecs().find((m) => m.id === 11).nom === 'TOURBET Eddy', JSON.stringify(r))
attendu('avant/après rendus', r.avant.nom === 'TOURBET' && r.apres.nom === 'TOURBET Eddy')
attendu('autres champs conservés', mecs().find((m) => m.id === 11).role === 'suspect')

await modifierMec(keys, { numero: '2026/169', id: 22, nouveauNom: 'DUPONT Jean-Pierre' })
attendu('renommage par id', mecs().find((m) => m.id === 22).nom === 'DUPONT Jean-Pierre')

let err = null
try { await modifierMec(keys, { numero: '2026/169', id: 22, nouveauNom: 'Tourbet eddy' }) } catch (e) { err = e }
attendu('homonyme refusé', err && /déjà ce nom/.test(err.message))

fs.rmSync(SCRATCH, { recursive: true, force: true })
if (echecs.length) { console.error(`\n${echecs.length} échec(s)`); process.exit(1) }
console.log('\nTous les contrôles passent.')
