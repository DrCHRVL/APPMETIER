/**
 * SIRAL — test de modifier_cr : le connecteur modifie ou supprime un compte
 * rendu existant (texte, date, signature ; suppression avec tombstone).
 *
 *   node scripts/attache-modifier-cr.test.mjs
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'siral-modifier-cr-test-'))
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
      comptesRendus: [
        { id: 111, date: '2026-12-03', enqueteur: 'DEHAIS', description: 'Placement en GAV de Eddy TOURBET. 16h25' },
        { id: 222, date: '2026-12-04', enqueteur: 'AUDRAN C', description: 'Doublon' },
      ] }],
    customTags: [], version: 1,
  },
  metadata: { lastModified: new Date().toISOString(), modifiedBy: 'test', version: 1 },
})))

const { modifierCr, loadContentieux, dossierMarkdown } = await import(`${REPO}/scripts/attache/dossier.mjs`)

const echecs = []
function attendu(nom, cond, detail) {
  console.log(`${cond ? '✅' : '❌'} ${nom}${detail ? ' — ' + detail : ''}`)
  if (!cond) echecs.push(nom)
}
const enquete = () => loadContentieux(keys).data.enquetes[0]

const r1 = await modifierCr(keys, { numero: '2026/169', crId: 111, operation: 'modifier', contenu: 'GAV de **TOURBET Eddy** — 16h25\n- avis parquet', date: '2026-12-02' })
const cr = enquete().comptesRendus.find((c) => c.id === 111)
attendu('modifier : texte remplacé (HTML)', cr.description.includes('<b>TOURBET Eddy</b>') && cr.description.includes('• avis parquet'), cr.description)
attendu('modifier : date changée', cr.date === '2026-12-02')
attendu('modifier : signature conservée', cr.enqueteur === 'DEHAIS')
attendu('modifier : avant rendu', r1.avant.texte.includes('Placement en GAV'))
attendu('modifier : entrée cr_modified', enquete().modifications.some((m) => m.type === 'cr_modified' && m.targetId === 111))

await modifierCr(keys, { numero: '2026/169', crId: 222, operation: 'supprimer' })
const data = loadContentieux(keys).data
attendu('supprimer : CR retiré', !data.enquetes[0].comptesRendus.some((c) => c.id === 222))
attendu('supprimer : tombstone posé', (data.deletedCRIds || []).includes(222))
attendu('supprimer : entrée cr_deleted', data.enquetes[0].modifications.some((m) => m.type === 'cr_deleted' && m.targetId === 222))

let err = null
try { await modifierCr(keys, { numero: '2026/169', crId: 999, operation: 'supprimer' }) } catch (e) { err = e }
attendu('CR inconnu : refus', err && /introuvable/.test(err.message))

{
  const txt = String(dossierMarkdown(keys, '2026/169'))
  attendu('lire_dossier : id du CR affiché', txt.includes('id 111'))
}

fs.rmSync(SCRATCH, { recursive: true, force: true })
if (echecs.length) { console.error(`\n${echecs.length} échec(s)`); process.exit(1) }
console.log('\nTous les contrôles passent.')
