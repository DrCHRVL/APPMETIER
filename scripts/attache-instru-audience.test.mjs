/**
 * SIRAL — test de bout en bout de instru_enregistrer_audience : résultat
 * d'audience d'un dossier d'INSTRUCTION, porté par le dossier (champ
 * `resultatAudience`) dans chaque coffre `instructions-*` qui le contient,
 * puis archivage du dossier.
 *
 *   node scripts/attache-instru-audience.test.mjs
 */
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'siral-instru-test-'))
const DATA_DIR = path.join(SCRATCH, 'siral-test-data')
const VAULTS = path.join(DATA_DIR, 'vaults')
fs.mkdirSync(VAULTS, { recursive: true })

process.env.SIRAL_DATA_DIR = DATA_DIR
process.env.SIRAL_ATTACHE_MASTER_KEY = crypto.randomBytes(32).toString('hex')

const { encryptJson, decryptJson } = await import(`${REPO}/scripts/attache/crypto.mjs`)
const { grantKeyring } = await import(`${REPO}/scripts/attache/keyring.mjs`)

const keyGlobal = crypto.randomBytes(32)
grantKeyring({ global: keyGlobal.toString('base64'), 'ctx-crimorg': crypto.randomBytes(32).toString('base64') }, 'audran')

const DOSSIER = {
  id: 42, numeroInstruction: 'JIRS AC 26/01', numeroParquet: '85103/843/2026', cabinetId: 'cab-1',
  dateOuverture: '2026-01-20', dateRI: '2026-01-20', dateCreation: '2026-01-20', dateMiseAJour: '2026-06-01T10:00:00.000Z',
  etatReglement: 'ordonnance_rendue',
  saisine: [{ id: 1, qualification: 'Trafic de stupéfiants', acte: 'introductif', natinfCode: '7992' }],
  misEnExamen: [
    { id: 7, nom: 'DUPONT Jean', dateMiseEnExamen: '2026-01-21', infractions: [{ id: 1, qualification: 'Trafic', natinfCode: '7995' }] },
    { id: 8, nom: 'MARTIN Paul', dateMiseEnExamen: '2026-01-21', infractions: [] },
  ],
  victimes: [{ id: 9, nom: 'DURAND Marie' }], ops: [], debatsJLD: [], notesPerso: [], verifications: [], evenements: [],
}
const AUTRE = { ...DOSSIER, id: 43, numeroInstruction: 'JIRS AC 26/02', numeroParquet: '85103/900/2026' }
const ecrire = (name, payload) => fs.writeFileSync(path.join(VAULTS, `${name}.json`), JSON.stringify(encryptJson(keyGlobal, payload)))
const lire = (name) => decryptJson(keyGlobal, JSON.parse(fs.readFileSync(path.join(VAULTS, `${name}.json`), 'utf8')))
const dossierDe = (vault, id = 42) => lire(vault).dossiers.find((d) => d.id === id)
ecrire('instructions-audran', { version: 3, dossiers: [DOSSIER, AUTRE], deletedIds: [], shareWith: ['collegue'] })
ecrire('instructions-collegue', { version: 1, dossiers: [], deletedIds: [], shareWith: ['audran'] })
ecrire('instructions-shared__audran__collegue', { version: 5, dossiers: [DOSSIER], deletedIds: [] })

const child = spawn('node', [path.join(REPO, 'scripts/attache-mcp.mjs')], {
  env: { ...process.env, SIRAL_ATTACHE_RUN: 'chat' },
  stdio: ['pipe', 'pipe', 'inherit'],
})
let buffer = ''
const pending = new Map()
child.stdout.on('data', (c) => {
  buffer += c.toString()
  let idx
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim()
    buffer = buffer.slice(idx + 1)
    if (!line) continue
    const msg = JSON.parse(line)
    if (msg.id != null && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id) }
  }
})
let nextId = 1
function rpc(method, params) {
  const id = nextId++
  return new Promise((resolve, reject) => {
    pending.set(id, resolve)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(`timeout ${method}`)) } }, 30000)
  })
}
async function call(name, args) {
  const r = await rpc('tools/call', { name, arguments: args })
  const text = r.result.content[0].text
  let json; try { json = JSON.parse(text) } catch { json = text }
  return { err: r.result.isError === true, json, text }
}

const echecs = []
function attendu(nom, cond, detail) {
  console.log(`${cond ? '✅' : '❌'} ${nom}${detail ? ' — ' + detail : ''}`)
  if (!cond) echecs.push(nom)
}

await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {} })
const noms = (await rpc('tools/list', {})).result.tools.map((t) => t.name)
attendu('outil exposé', noms.includes('instru_enregistrer_audience'))

// ── Jugement partiel : DUPONT condamné, MARTIN renvoyé
let r = await call('instru_enregistrer_audience', {
  numero: 'JIRS AC 26/01', dateAudience: '2026-11-11',
  personnes: [
    { nom: 'dupont', orientation: 'COPJ', prisonFermeMois: 36, sursisProbatoireMois: 12, amende: 5000 },
    { nom: 'MARTIN Paul', dateRenvoi: '2027-01-15' },
  ],
})
attendu('jugement partiel : accepté', !r.err && r.json.ok, r.text.slice(0, 300))
let d = dossierDe('instructions-audran')
let res = d.resultatAudience
attendu('résultat porté par le dossier', res && res.enqueteId === 42 && res.contentieuxId === 'instructions' && res.modifiedAt)
attendu('DUPONT rattaché au mis en examen et condamné', res.condamnations.length === 1 && res.condamnations[0].misEnCauseId === 7
  && res.condamnations[0].peinePrison === 36 && res.condamnations[0].sursisProbatoire === 12 && res.condamnations[0].peineAmende === 5000
  && res.condamnations[0].typeAudience === 'COPJ', JSON.stringify(res.condamnations))
attendu('MARTIN renvoyé : résultat partiel', res.isPartiallyPending === true && res.pendingCondamnations.length === 1
  && res.pendingCondamnations[0].nom === 'MARTIN Paul' && res.pendingCondamnations[0].dateAudiencePending === '2027-01-15')
attendu('NATINF par défaut : chefs de mise en examen', JSON.stringify(res.infractionNatinfCodes) === '["7995"]', JSON.stringify(res.infractionNatinfCodes))
attendu('dossier archivé, dateMiseAJour bumpée', d.archived === true && d.dateArchivage && d.dateMiseAJour > DOSSIER.dateMiseAJour)
attendu('copie du coffre de groupe identique', JSON.stringify(dossierDe('instructions-shared__audran__collegue').resultatAudience) === JSON.stringify(res))
attendu('autre dossier intact', !dossierDe('instructions-audran', 43).resultatAudience && !dossierDe('instructions-audran', 43).archived)

// ── Complément : MARTIN jugé à son tour, le reste demeure
r = await call('instru_enregistrer_audience', { numero: '85103/843/2026', personnes: [{ nom: 'MARTIN', orientation: 'COPJ', decision: 'relaxe' }] })
d = dossierDe('instructions-audran')
res = d.resultatAudience
attendu('complément : accepté', !r.err && /déjà archivé/.test(r.json.archivage), r.text.slice(0, 300))
attendu('complément : DUPONT conservé, MARTIN relaxé, plus de renvoi', res.condamnations.length === 2
  && res.condamnations.find((c) => c.nom === 'DUPONT Jean')?.peinePrison === 36
  && res.condamnations.find((c) => c.nom === 'MARTIN Paul')?.isRelaxe === true
  && res.pendingCondamnations.length === 0 && res.isPartiallyPending === false, JSON.stringify(res))

// ── Garde-fous
r = await call('instru_enregistrer_audience', { numero: 'JIRS AC 26/01', issue: 'ouverture_information' })
attendu('ouverture_information : refusée', r.err)
r = await call('instru_enregistrer_audience', { numero: 'JIRS AC 26/01', issue: 'classement', motifClassement: 'x' })
attendu('passage à un classement sans remplacer : refusé', r.err && /remplacer:true/.test(r.text))
// Après une information, la voie qui va de soi est le jugement sur renvoi :
// sans orientation dite, ORTC, sans défèrement ; durée du procès conservée.
r = await call('instru_enregistrer_audience', { numero: 'JIRS AC 26/02', dateAudience: '2026-11-11', joursAudience: 3, personnes: [{ nom: 'DUPONT Jean', prisonFermeMois: 6 }] })
let autre = dossierDe('instructions-audran', 43).resultatAudience
attendu('orientation non dite : ORTC, non déféré, 3 jours d\'audience', !r.err && autre?.condamnations?.[0]?.typeAudience === 'ORTC'
  && autre.condamnations[0].defere === false && autre.joursAudience === 3, r.text.slice(0, 300))
r = await call('instru_enregistrer_audience', { numero: 'JIRS AC 26/02', personnes: [{ nom: 'MARTIN Paul', decision: 'relaxe' }] })
autre = dossierDe('instructions-audran', 43).resultatAudience
attendu('complément : durée d\'audience gardée', !r.err && autre.joursAudience === 3 && autre.condamnations.length === 2, r.text.slice(0, 300))
r = await call('instru_enregistrer_audience', { numero: 'JIRS AC 26/02', joursAudience: 0, personnes: [{ nom: 'MARTIN Paul', decision: 'relaxe' }] })
attendu('durée d\'audience invalide : refus', r.err && /joursAudience/.test(r.text), r.text.slice(0, 200))
r = await call('instru_enregistrer_audience', { numero: 'NOPE', personnes: [{ nom: 'X', orientation: 'CI', prisonFermeMois: 1 }] })
attendu('dossier inconnu : erreur', r.err)

// ── Relecture
r = await call('lire_dossier', { numero: 'JIRS AC 26/01' })
attendu('lire_dossier : bloc résultat', /## Résultat d'audience/.test(r.text) && /DUPONT Jean — COPJ/.test(r.text) && /MARTIN Paul — COPJ — non déféré — RELAXE/.test(r.text), r.text.slice(-600))

child.kill()
fs.rmSync(SCRATCH, { recursive: true, force: true })
console.log(echecs.length ? `\n❌ ${echecs.length} échec(s) : ${echecs.join(' · ')}` : '\n✅ TOUS LES TESTS PASSENT')
process.exit(echecs.length ? 1 : 0)
