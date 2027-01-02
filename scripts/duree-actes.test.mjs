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
import * as fusionNs from '../utils/dataSync/DataMergeService.ts'
import * as porteeNs from '../utils/dataSync/deletedEnqueteScope.ts'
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

// « Modifier » un acte : pose et durée corrigées → échéance rejouée.
const ecoute = { id: 1, dateDebut: '2026-01-08', datePose: '2026-01-10', dateFin: '2026-02-10', duree: '1', dureeUnit: 'mois', statut: 'en_cours' }
const editer = (acte, dates) => ActeUtils.appliquerEdition(acte, { dateDebut: acte.dateDebut, duree: acte.duree, dureeUnit: acte.dureeUnit, ...dates })
assert.equal(editer(ecoute, { datePose: '2026-01-09' }).dateFin, '2026-02-09')
assert.equal(editer({ ...ecoute, dateFin: '2026-02-01' }, { datePose: ecoute.datePose }).dateFin, '2026-02-01', 'rien de corrigé : échéance intacte')
const prolongee = { ...ecoute, dateFin: '2026-03-10', prolongationsHistory: [{ date: '2026-02-08', dureeAjoutee: '1', dureeInitiale: '1', dureeUnit: 'mois', dureeInitialeUnit: 'mois' }] }
assert.equal(editer(prolongee, { datePose: '2026-01-09' }).dateFin, '2026-03-09', 'prolongations rejouées')
const posee = editer({ ...ecoute, datePose: '', dateFin: '', statut: 'pose_pending' }, { datePose: '2026-01-10' })
assert.deepEqual([posee.statut, posee.dateFin], ['en_cours', '2026-02-10'], 'pose saisie → en cours')
const retiree = editer(ecoute, { datePose: '', updatedStatut: 'pose_pending' })
assert.deepEqual([retiree.statut, retiree.dateFin], ['pose_pending', ''], 'pose retirée → plus d\'échéance')
assert.equal(editer({ ...ecoute, datePose: '', dateFin: '', statut: 'refuse' }, { updatedStatut: 'pose_pending' }).statut, 'refuse')

// Fusion : un CR local absent du serveur est poussé même si le serveur est plus récent.
const { DataMergeService } = fusionNs.default ?? fusionNs
const enq = (o) => ({ id: 1, numero: '1', statut: 'en_cours', comptesRendus: [], misEnCause: [], actes: [], documents: [], ...o })
const fusion = (local, serveur) => DataMergeService.mergeEnquetes([local], [serveur], new Set(), new Set(), new Set(), new Set(), new Set())
const A = { id: 10, date: '2026-12-01' }, B = { id: 11, date: '2026-12-01' }
const f = fusion(enq({ dateMiseAJour: '2026-12-01T10:00:00Z', comptesRendus: [A] }), enq({ dateMiseAJour: '2026-12-01T10:01:00Z', comptesRendus: [B] }))
assert.equal(f.merged[0].comptesRendus.length, 2)
assert.equal(f.stats.localHasNewer, true)
const g = fusion(f.merged[0], f.merged[0])
assert.equal(Boolean(g.stats.localHasNewer), false, 'rien à pousser une fois aligné')

// Nouvel id : jamais celui de la dernière enquête supprimée.
const { nouvelIdEnquete } = porteeNs.default ?? porteeNs
assert.ok(nouvelIdEnquete([{ id: 5 }]) > 1e12)
assert.equal(nouvelIdEnquete([{ id: 9e14 }]), 9e14 + 1)

console.log('OK — durées des actes')
