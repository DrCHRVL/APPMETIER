/**
 * SIRAL — durées légales des actes : l'application (utils/dateUtils.ts) et le
 * connecteur (scripts/attache/acteTypes.mjs) doivent donner la MÊME échéance.
 *
 *   npx tsx scripts/duree-actes.test.mjs
 */
import assert from 'node:assert/strict'
import * as dateUtilsNs from '../utils/dateUtils.ts'
import * as acteUtilsNs from '../utils/acteUtils.ts'
import * as catalogueNs from '../config/acteTypes.ts'
import { AUTRE_ACTE_TYPES, ajouterDuree, uniteDuree, deriveAutreActeFields } from './attache/acteTypes.mjs'

const { DateUtils } = dateUtilsNs.default ?? dateUtilsNs
const { ActeUtils, formatDuree } = acteUtilsNs.default ?? acteUtilsNs
const { AUTRE_ACTE_TYPES: CATALOGUE_APP } = catalogueNs.default ?? catalogueNs

const cas = [
  ['2026-12-26', '48', 'heures', '2026-12-28'], // IMSI interceptions : 48 h, pas 48 jours
  ['2026-12-26', '25', 'heures', '2026-12-28'],
  ['2026-01-31', '1', 'mois', '2026-02-28'],    // pas le 3 mars
  ['2028-01-31', '1', 'mois', '2028-02-29'],
  ['2026-10-31', '4', 'mois', '2027-02-28'],
  ['2026-03-15', '1', 'mois', '2026-04-15'],
  ['2026-03-20', '15', 'jours', '2026-04-04'],  // passage à l'heure d'été
]
for (const [debut, duree, unite, attendu] of cas) {
  assert.equal(DateUtils.calculateEndDateWithUnit(debut, duree, unite), attendu, `app : ${debut} + ${duree} ${unite}`)
  assert.equal(ajouterDuree(debut, duree, unite), attendu, `connecteur : ${debut} + ${duree} ${unite}`)
}
for (const invalide of [['', 1], ['2026-01-01', 0], ['2026-01-01', 'x'], ['pas une date', 1]]) {
  assert.equal(ajouterDuree(...invalide, 'jours'), '')
}
assert.equal(uniteDuree('siècles'), 'jours')

// Le catalogue du connecteur est un miroir de celui de l'application.
assert.deepEqual(Object.keys(AUTRE_ACTE_TYPES).sort(), Object.keys(CATALOGUE_APP).sort())
for (const [cle, app] of Object.entries(CATALOGUE_APP)) {
  const c = AUTRE_ACTE_TYPES[cle]
  assert.deepEqual([c.hasDuree, c.duree, c.dureeUnit], [app.hasDuree, app.duree, app.dureeUnit], `catalogue : ${cle}`)
}

const imsi = deriveAutreActeFields(AUTRE_ACTE_TYPES.imsi_interceptions, { dateDebut: '2026-12-26' })
assert.deepEqual([imsi.duree, imsi.dureeUnit, imsi.dateFin], ['48', 'heures', '2026-12-28'])

// Renouvellement de 48 h : quatre jours après la pose.
assert.equal(ActeUtils.replayDateFin('2026-12-26', '48', 'heures', [{ dureeAjoutee: '48', dureeUnit: 'heures' }]), '2026-12-30')
assert.equal(formatDuree('48', 'heures'), '48 heures')
assert.equal(formatDuree('1', 'mois'), '1 mois')
assert.equal(formatDuree('15'), '15 jours')

// Jours calendaires : demain reste « dans 1 jour » même l'après-midi.
const apresMidi = new Date(2026, 11, 26, 16, 30)
assert.equal(DateUtils.getSignedDaysUntil('2026-12-27', apresMidi), 1)
assert.equal(DateUtils.getSignedDaysUntil('2026-12-26', apresMidi), 0)
assert.equal(DateUtils.getSignedDaysUntil('2026-12-25', apresMidi), -1)

console.log('OK — durées des actes')
