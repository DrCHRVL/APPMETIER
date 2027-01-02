/**
 * SIRAL — la description d'un acte désigne sa cible, jamais la procédure.
 *
 *   node scripts/actes-description.test.mjs
 */
import assert from 'node:assert/strict'
import { verifierDescriptionActe, descriptionActeOuVide } from './attache/acteTypes.mjs'

for (const ok of [undefined, '', 'Box n° 15 loué par Mattheo DURAND', '11 rue Pierre l’Hermite à AMIENS (80)',
  'iPhone 8 d\'Ahmed DURAND, IMEI 35639210652808', 'Aire Ouest, A1 PK 122+800, sens Lille/Paris',
  'Les parties communes (hall d\'entrée, couloirs) de l\'immeuble, à l\'exclusion de l\'intérieur des logements',
  'Parloirs de la maison d\'arrêt, limités aux visites de sa mère']) {
  assert.doesNotThrow(() => verifierDescriptionActe(ok), `acceptée : ${ok}`)
}
for (const ko of ['Requête JLD 706-96 du 17/12 rédigée par la JA : caméras dans le box n° 15', 'Box n° 15 — TSE n° 9',
  'Box n° 15 (pièce 77)', 'Durand. Autorisation PR du 28/12/2026.', 'Box n° 15, art. 230-34', 'Ligne en attente de l\'ordonnance', 'À signer']) {
  assert.throws(() => verifierDescriptionActe(ko), /refusée/, `refusée : ${ko}`)
}
// Analyse au versement : un titulaire « en attente d'identification » ne fait pas perdre l'acte.
assert.equal(descriptionActeOuVide('Inconnu, en attente d\'identification'), '')
assert.equal(descriptionActeOuVide('Mattheo DURAND'), 'Mattheo DURAND')
assert.equal(descriptionActeOuVide(undefined), '')
console.log('OK — description des actes')
