/**
 * SIRAL — Attaché de justice · ÉCRITURES DIRECTES sur la cartographie.
 *
 * Tout ce que le magistrat fait à la main sur la carte, le connecteur peut le
 * faire sur son instruction : dossiers ex nihilo (fiche, personnes,
 * documents), personnes ex nihilo (nom, surnoms, statut, notes), liens de
 * renseignement, camps, bonus/rôles/épingles, aires annotées, zones de tags.
 *
 * Contrat de synchronisation (cf. utils/dataSync/CartographieOverlaySyncService) :
 *  - chaque entité modifiée reçoit un `updatedAt` frais → elle gagne le merge
 *    « le plus récent gagne par id » face aux postes ;
 *  - chaque suppression pose une tombstone (deletedAt ISO, format serveur),
 *    sinon un poste désynchronisé ressusciterait l'entité ;
 *  - une (re)création lève la tombstone de son id.
 * Les règles de cascade reproduisent celles du store (useCartographieOverlayStore).
 */
import crypto from 'node:crypto'
import { loadContentieux } from './dossier.mjs'
import { loadOverlay, saveOverlay, emptyOverlay, normalizeMecName, mecCanonId } from './carto.mjs'

// Aucun plafond par document ni par dossier (un document n'est jamais coupé).
// Seule borne : le total des documents de la carte — l'overlay est un coffre
// écrit d'un bloc (80 Mo max côté serveur). Même valeur que le store.
const CARTE_DOCS_TOTAL_MAX = 30_000_000
const STATUTS = ['actif', 'dormant', 'decede', 'libere']
const ROLES = ['lieutenant', 'chef_reseau']
const ZONES = ['centre', 'N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW']
const COULEURS = ['#dc2626', '#2563eb', '#16a34a', '#ea580c', '#7c3aed', '#0891b2', '#db2777', '#ca8a04', '#475569']

const str = (v) => String(v ?? '').trim()
const liste = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : [v]).map(str).filter(Boolean)

function charger(keys) {
  const ov = loadOverlay(keys) || emptyOverlay()
  for (const k of ['pinnedMecIds', 'mecsExNihilo', 'dossiersExNihilo', 'liensRenseignement', 'clusterAnnotations', 'mecScoreBoosts', 'mecCamps', 'tagZones']) {
    ov[k] = ov[k] || []
  }
  return ov
}

function tombe(ov, champ, id) {
  ov[champ] = (ov[champ] || []).filter((t) => t.id !== id)
  ov[champ].push({ id, deletedAt: new Date().toISOString() })
}

function leverTombe(ov, champ, id) {
  if (ov[champ]) ov[champ] = ov[champ].filter((t) => t.id !== id)
}

/** Clé canonique triée → id du nœud existant (MEC réel ou fiche ex nihilo). */
function indexPersonnes(keys, ov) {
  const connus = new Map()
  for (const e of loadContentieux(keys).data.enquetes || []) {
    for (const m of e.misEnCause || []) {
      const k = mecCanonId(m.nom)
      if (k && !connus.has(k)) connus.set(k, normalizeMecName(m.nom))
    }
  }
  for (const m of ov.mecsExNihilo) {
    const k = mecCanonId(m.displayName || m.id)
    if (k) connus.set(k, m.id)
  }
  return connus
}

/** Id de nœud d'une personne : le nœud existant, sinon le nom normalisé. */
function idPersonne(connus, nom) {
  return connus.get(mecCanonId(nom)) || normalizeMecName(nom)
}

function trouverDossier(ov, ref) {
  const r = str(ref)
  if (!r) throw new Error('Dossier ex nihilo requis (libellé ou id)')
  const d = ov.dossiersExNihilo.find((x) => x.id === r)
    || ov.dossiersExNihilo.find((x) => str(x.label).toLowerCase() === r.toLowerCase())
  if (!d) throw new Error(`Dossier ex nihilo « ${r} » introuvable (carto_lire_fiches liste les libellés)`)
  return d
}

/** Extrémité de lien / membre d'aire : libellé ou id de dossier ex nihilo, sinon personne. */
function idNoeud(ov, connus, ref) {
  const r = str(ref)
  const d = ov.dossiersExNihilo.find((x) => x.id === r || str(x.label).toLowerCase() === r.toLowerCase())
  if (d) return d.id
  return connus.get(mecCanonId(r)) || ''
}

function appliquerNotes(actuelles, notes, mode) {
  if (notes === undefined) return actuelles
  const n = String(notes)
  if (mode === 'ajouter') {
    const c = str(actuelles)
    return n.trim() ? (c ? c + '\n\n' : '') + n.trim() : actuelles
  }
  return n.trim() ? n : undefined
}

// ── Personnes ex nihilo ─────────────────────────────────────────────────

/** Crée la fiche si absente (rattachée au nœud existant homonyme). */
function assurerFiche(ov, connus, nom, now) {
  const key = mecCanonId(nom)
  let fiche = ov.mecsExNihilo.find((m) => mecCanonId(m.displayName || m.id) === key)
  if (fiche) return { fiche, creee: false }
  const id = connus.get(key) || normalizeMecName(nom)
  fiche = { id, displayName: str(nom), alias: [], createdAt: now, updatedAt: now }
  ov.mecsExNihilo.push(fiche)
  leverTombe(ov, 'deletedMecExNihiloIds', id)
  connus.set(key, id)
  return { fiche, creee: true }
}

/** Renomme une personne partout sur la carte (miroir de renameMecReferences). */
function renommerPersonne(ov, fromId, nouveauNom, now) {
  const to = normalizeMecName(nouveauNom)
  if (!to) throw new Error('Nouveau nom invalide')
  const fromKey = mecCanonId(fromId)
  const cible = (id) => mecCanonId(id) === fromKey
  if (ov.pinnedMecIds.some(cible)) {
    for (const id of ov.pinnedMecIds.filter(cible)) tombe(ov, 'deletedPinnedMecIds', id)
    ov.pinnedMecIds = [...new Set([...ov.pinnedMecIds.filter((id) => !cible(id)), to])]
    leverTombe(ov, 'deletedPinnedMecIds', to)
  }
  const idx = ov.mecsExNihilo.findIndex((m) => cible(m.id))
  if (idx >= 0) {
    const moved = ov.mecsExNihilo[idx]
    const existing = ov.mecsExNihilo.find((m, i) => i !== idx && m.id === to)
    const merged = existing
      ? {
        ...existing,
        alias: [...new Set([...(existing.alias || []), ...(moved.alias || [])])],
        notes: [existing.notes, moved.notes].filter(Boolean).join('\n\n') || undefined,
        statut: existing.statut ?? moved.statut,
        updatedAt: now,
      }
      : { ...moved, id: to, displayName: str(nouveauNom), updatedAt: now }
    ov.mecsExNihilo = [...ov.mecsExNihilo.filter((m, i) => i !== idx && m.id !== to), merged]
    if (moved.id !== to) tombe(ov, 'deletedMecExNihiloIds', moved.id)
  }
  for (const d of ov.dossiersExNihilo) {
    if (!d.mecIds.some(cible)) continue
    d.mecIds = [...new Set([...d.mecIds.filter((id) => !cible(id)), to])]
    d.updatedAt = now
  }
  const avant = ov.liensRenseignement
  ov.liensRenseignement = avant.map((l) => {
    const s = cible(l.source), t = cible(l.target)
    return s || t ? { ...l, source: s ? to : l.source, target: t ? to : l.target, updatedAt: now } : l
  }).filter((l) => l.source !== l.target)
  for (const l of avant) if (!ov.liensRenseignement.some((k) => k.id === l.id)) tombe(ov, 'deletedLienIds', l.id)
  for (const a of ov.clusterAnnotations) {
    if (!a.nodeIds.some(cible)) continue
    a.nodeIds = [...new Set([...a.nodeIds.filter((id) => !cible(id)), to])]
    a.updatedAt = now
  }
  for (const [champ, tombes] of [['mecScoreBoosts', 'deletedMecScoreBoostIds'], ['mecCamps', 'deletedMecCampIds']]) {
    const i = ov[champ].findIndex((x) => cible(x.mecId))
    if (i < 0) continue
    const old = ov[champ][i]
    ov[champ] = [...ov[champ].filter((x, j) => j !== i && x.mecId !== to), { ...old, mecId: to, updatedAt: now }]
    if (old.mecId !== to) tombe(ov, tombes, old.mecId)
    leverTombe(ov, tombes, to)
  }
  return to
}

function supprimerPersonne(ov, id) {
  const now = Date.now()
  for (const d of ov.dossiersExNihilo) {
    if (d.mecIds.includes(id)) { d.mecIds = d.mecIds.filter((m) => m !== id); d.updatedAt = now }
  }
  for (const l of ov.liensRenseignement.filter((x) => x.source === id || x.target === id)) tombe(ov, 'deletedLienIds', l.id)
  ov.liensRenseignement = ov.liensRenseignement.filter((x) => x.source !== id && x.target !== id)
  if (ov.pinnedMecIds.includes(id)) {
    ov.pinnedMecIds = ov.pinnedMecIds.filter((p) => p !== id)
    tombe(ov, 'deletedPinnedMecIds', id)
  }
  ov.mecsExNihilo = ov.mecsExNihilo.filter((m) => m.id !== id)
  tombe(ov, 'deletedMecExNihiloIds', id)
}

/**
 * Personne de la carte. `creer` : nouvelle fiche ex nihilo. `modifier` :
 * nom (renommage propagé partout), surnoms, statut, notes — la fiche est
 * créée si la personne (MEC réel) n'en a pas encore. `supprimer` : la fiche
 * ex nihilo et ses liens (un MEC réel reste dans son dossier).
 */
export async function cartoPersonne(keys, a) {
  const action = str(a.action)
  const nom = str(a.nom)
  if (!nom) throw new Error('nom requis')
  const ov = charger(keys)
  const connus = indexPersonnes(keys, ov)
  const now = Date.now()
  const key = mecCanonId(nom)

  if (action === 'supprimer') {
    const fiche = ov.mecsExNihilo.find((m) => mecCanonId(m.displayName || m.id) === key)
    if (!fiche) throw new Error(`Aucune fiche ex nihilo « ${nom} » sur la carte (un mis en cause réel se retire de son dossier, pas de la carte)`)
    supprimerPersonne(ov, fiche.id)
    await saveOverlay(keys, ov)
    return { ok: true, supprime: fiche.displayName || fiche.id }
  }
  if (action !== 'creer' && action !== 'modifier') throw new Error('action : creer | modifier | supprimer')
  if (action === 'creer' && connus.has(key)) {
    throw new Error(`« ${nom} » existe déjà sur la carte : utiliser action « modifier »`)
  }
  if (action === 'modifier' && !connus.has(key)) {
    throw new Error(`« ${nom} » est inconnu de la carte : utiliser action « creer »`)
  }
  const { fiche, creee } = assurerFiche(ov, connus, nom, now)
  if (a.statut !== undefined) {
    if (a.statut && !STATUTS.includes(a.statut)) throw new Error(`statut : ${STATUTS.join(' | ')}`)
    fiche.statut = a.statut || undefined
  }
  if (a.alias !== undefined) fiche.alias = [...new Set(liste(a.alias))]
  if (a.ajouterAlias !== undefined) fiche.alias = [...new Set([...(fiche.alias || []), ...liste(a.ajouterAlias)])]
  if (a.retirerAlias !== undefined) {
    const out = new Set(liste(a.retirerAlias).map((x) => x.toLowerCase()))
    fiche.alias = (fiche.alias || []).filter((x) => !out.has(String(x).toLowerCase()))
  }
  fiche.notes = appliquerNotes(fiche.notes, a.notes, a.notesMode)
  fiche.updatedAt = now
  let id = fiche.id
  if (str(a.nouveauNom) && mecCanonId(a.nouveauNom) !== mecCanonId(fiche.displayName || fiche.id)) {
    const reel = (loadContentieux(keys).data.enquetes || []).some((e) => (e.misEnCause || []).some((m) => mecCanonId(m.nom) === key))
    if (reel) throw new Error(`« ${nom} » est mis en cause d'un dossier réel : le renommer dans son dossier (modifier_mec), la carte suivra`)
    id = renommerPersonne(ov, fiche.id, a.nouveauNom, now)
  } else if (str(a.nouveauNom)) {
    fiche.displayName = str(a.nouveauNom)
  }
  await saveOverlay(keys, ov)
  const f = ov.mecsExNihilo.find((m) => m.id === id) || fiche
  return { ok: true, ficheCreee: creee, fiche: { id: f.id, nom: f.displayName, alias: f.alias, statut: f.statut, notes: f.notes } }
}

// ── Dossiers ex nihilo ──────────────────────────────────────────────────

/**
 * Dossier ex nihilo. `creer` puis/ou `modifier` : libellé, date, notes
 * (remplacer ou ajouter), NATINF, personnes à rattacher/retirer (inconnues
 * créées ex nihilo), documents à verser (texte) ou retirer. `supprimer` :
 * le dossier et les liens qui pointent dessus.
 */
export async function cartoDossier(keys, a) {
  const action = str(a.action)
  const ov = charger(keys)
  const now = Date.now()

  if (action === 'supprimer') {
    const d = trouverDossier(ov, a.dossier)
    for (const l of ov.liensRenseignement.filter((x) => x.source === d.id || x.target === d.id)) tombe(ov, 'deletedLienIds', l.id)
    ov.liensRenseignement = ov.liensRenseignement.filter((x) => x.source !== d.id && x.target !== d.id)
    for (const c of ov.clusterAnnotations) {
      if (c.nodeIds.includes(d.id)) { c.nodeIds = c.nodeIds.filter((n) => n !== d.id); c.updatedAt = now }
    }
    ov.dossiersExNihilo = ov.dossiersExNihilo.filter((x) => x.id !== d.id)
    tombe(ov, 'deletedDossierExNihiloIds', d.id)
    await saveOverlay(keys, ov)
    return { ok: true, supprime: d.label }
  }

  let d
  if (action === 'creer') {
    const label = str(a.label || a.dossier)
    if (!label) throw new Error('label requis')
    if (ov.dossiersExNihilo.some((x) => str(x.label).toLowerCase() === label.toLowerCase())) {
      throw new Error(`Un dossier ex nihilo « ${label} » existe déjà : utiliser action « modifier »`)
    }
    d = { id: 'dexn_' + now.toString(36) + '_' + crypto.randomBytes(3).toString('hex'), label, mecIds: [], createdAt: now }
    ov.dossiersExNihilo.push(d)
  } else if (action === 'modifier') {
    d = trouverDossier(ov, a.dossier)
    if (str(a.label) && str(a.label).toLowerCase() !== str(d.label).toLowerCase()
      && ov.dossiersExNihilo.some((x) => x !== d && str(x.label).toLowerCase() === str(a.label).toLowerCase())) {
      throw new Error(`Un autre dossier ex nihilo s'appelle déjà « ${str(a.label)} »`)
    }
    if (str(a.label)) d.label = str(a.label)
  } else {
    throw new Error('action : creer | modifier | supprimer')
  }

  if (a.dateApprox !== undefined) d.dateApprox = str(a.dateApprox) || undefined
  d.notes = appliquerNotes(d.notes, a.notes, a.notesMode)
  if (a.natinfCodes !== undefined) {
    const codes = [...new Set(liste(a.natinfCodes))]
    d.natinfCodes = codes.length ? codes : undefined
  }

  const connus = indexPersonnes(keys, ov)
  const crees = []
  for (const nom of liste(a.ajouterPersonnes)) {
    const k = mecCanonId(nom)
    if (!k) continue
    if (!connus.has(k)) { assurerFiche(ov, connus, nom, now); crees.push(nom) }
    const id = connus.get(k)
    if (!d.mecIds.includes(id)) d.mecIds.push(id)
  }
  const retires = []
  for (const nom of liste(a.retirerPersonnes)) {
    const k = mecCanonId(nom)
    const avant = d.mecIds.length
    d.mecIds = d.mecIds.filter((id) => mecCanonId(id) !== k)
    if (d.mecIds.length < avant) retires.push(nom)
  }

  const docs = d.documents || []
  const aRetirer = new Set(liste(a.retirerDocuments).map((x) => x.toLowerCase()))
  let nextDocs = docs.filter((x) => !aRetirer.has(str(x.nom).toLowerCase()))
  for (const v of Array.isArray(a.verserDocuments) ? a.verserDocuments : []) {
    const nomDoc = str(v?.nom)
    const texte = String(v?.texte ?? '')
    if (!nomDoc || !texte.trim()) throw new Error('Chaque document versé exige nom et texte')
    nextDocs = nextDocs.filter((x) => str(x.nom).toLowerCase() !== nomDoc.toLowerCase())
    nextDocs.push({ id: 'doc_' + now.toString(36) + '_' + crypto.randomBytes(3).toString('hex'), nom: nomDoc, texte, addedAt: now })
  }
  const taille = (liste) => (liste || []).reduce((n, x) => n + String(x.texte || '').length, 0)
  const total = taille(nextDocs) + (ov.dossiersExNihilo || []).filter((x) => x.id !== d.id).reduce((n, x) => n + taille(x.documents), 0)
  if (total > CARTE_DOCS_TOTAL_MAX) throw new Error(`Documents de la carte trop volumineux au total (${total} > ${CARTE_DOCS_TOTAL_MAX} caractères, taille maximale du coffre) — rien n'a été versé`)
  d.documents = nextDocs.length ? nextDocs : undefined

  d.updatedAt = now
  leverTombe(ov, 'deletedDossierExNihiloIds', d.id)
  await saveOverlay(keys, ov)
  return {
    ok: true,
    dossier: {
      id: d.id, label: d.label, dateApprox: d.dateApprox, notes: d.notes, natinfCodes: d.natinfCodes,
      personnes: d.mecIds,
      documents: (d.documents || []).map((x) => ({ nom: x.nom, taille: String(x.texte || '').length })),
    },
    personnesCreees: crees.length ? crees : undefined,
    personnesRetirees: retires.length ? retires : undefined,
  }
}

// ── Liens de renseignement ──────────────────────────────────────────────

function trouverLien(ov, connus, a) {
  if (str(a.id)) {
    const l = ov.liensRenseignement.find((x) => x.id === str(a.id))
    if (!l) throw new Error(`Lien ${a.id} introuvable (carto_lister_liens)`)
    return l
  }
  const s = idNoeud(ov, connus, a.source), t = idNoeud(ov, connus, a.cible)
  const candidats = ov.liensRenseignement.filter((x) => (x.source === s && x.target === t) || (x.source === t && x.target === s))
  if (candidats.length === 0) throw new Error('Aucun lien entre ces deux nœuds')
  if (candidats.length > 1) throw new Error(`Plusieurs liens entre ces nœuds : préciser id (${candidats.map((x) => x.id).join(', ')})`)
  return candidats[0]
}

/** Lien : creer | modifier (libellé, notes, extrémités) | supprimer. */
export async function cartoLien(keys, a) {
  const action = str(a.action)
  const ov = charger(keys)
  const connus = indexPersonnes(keys, ov)
  const now = Date.now()
  const resoudre = (ref, role) => {
    const id = idNoeud(ov, connus, ref)
    if (!id) throw new Error(`${role} « ${str(ref)} » : aucun nœud de la carte (personne ou dossier ex nihilo) — créer d'abord la personne (carto_personne)`)
    return id
  }
  if (action === 'creer') {
    const source = resoudre(a.source, 'source'), target = resoudre(a.cible, 'cible')
    if (source === target) throw new Error('Source et cible identiques')
    const l = { id: 'lien_' + now.toString(36) + '_' + crypto.randomBytes(3).toString('hex'), source, target, label: str(a.label) || undefined, notes: str(a.notes) || undefined, createdAt: now, updatedAt: now }
    ov.liensRenseignement.push(l)
    await saveOverlay(keys, ov)
    return { ok: true, lien: l }
  }
  const l = trouverLien(ov, connus, a)
  if (action === 'supprimer') {
    ov.liensRenseignement = ov.liensRenseignement.filter((x) => x.id !== l.id)
    tombe(ov, 'deletedLienIds', l.id)
    await saveOverlay(keys, ov)
    return { ok: true, supprime: l.id }
  }
  if (action !== 'modifier') throw new Error('action : creer | modifier | supprimer')
  if (a.label !== undefined) l.label = str(a.label) || undefined
  l.notes = appliquerNotes(l.notes, a.notes, a.notesMode)
  if (str(a.nouvelleSource)) l.source = resoudre(a.nouvelleSource, 'source')
  if (str(a.nouvelleCible)) l.target = resoudre(a.nouvelleCible, 'cible')
  if (l.source === l.target) throw new Error('Source et cible identiques')
  l.updatedAt = now
  await saveOverlay(keys, ov)
  return { ok: true, lien: l }
}

// ── Camps ───────────────────────────────────────────────────────────────

/**
 * Camps : `assigner` (des membres à un camp — remplace leur camp actuel),
 * `retirer` (des membres de leur camp), `modifier` (renommer / recolorer un
 * camp entier ; renommer vers un camp existant fusionne), `supprimer` (tout le camp).
 */
export async function cartoCamp(keys, a) {
  const action = str(a.action)
  const ov = charger(keys)
  const connus = indexPersonnes(keys, ov)
  const now = Date.now()
  const camp = str(a.camp)
  const couleurValide = /^#[0-9a-fA-F]{6}$/.test(str(a.couleur)) ? str(a.couleur) : undefined

  if (action === 'assigner') {
    if (!camp) throw new Error('camp requis')
    const membres = liste(a.membres)
    if (!membres.length) throw new Error('membres requis')
    const couleur = couleurValide || ov.mecCamps.find((c) => c.label === camp)?.color
      || COULEURS.find((c) => !ov.mecCamps.some((m) => m.color === c)) || COULEURS[ov.mecCamps.length % COULEURS.length]
    const assignes = []
    for (const nom of membres) {
      const id = idPersonne(connus, nom)
      if (!id) continue
      ov.mecCamps = ov.mecCamps.filter((c) => c.mecId !== id)
      ov.mecCamps.push({ mecId: id, label: camp, color: couleur, updatedAt: now })
      leverTombe(ov, 'deletedMecCampIds', id)
      assignes.push(nom)
    }
    await saveOverlay(keys, ov)
    return { ok: true, camp, couleur, assignes }
  }
  if (action === 'retirer') {
    const retires = []
    for (const nom of liste(a.membres)) {
      const k = mecCanonId(nom)
      for (const c of ov.mecCamps.filter((x) => mecCanonId(x.mecId) === k)) {
        tombe(ov, 'deletedMecCampIds', c.mecId)
        retires.push(nom)
      }
      ov.mecCamps = ov.mecCamps.filter((x) => mecCanonId(x.mecId) !== k)
    }
    await saveOverlay(keys, ov)
    return { ok: true, retires }
  }
  const membres = ov.mecCamps.filter((c) => c.label === camp)
  if (!membres.length) throw new Error(`Camp « ${camp} » introuvable (carto_lire_fiches liste les camps)`)
  if (action === 'supprimer') {
    for (const c of membres) tombe(ov, 'deletedMecCampIds', c.mecId)
    ov.mecCamps = ov.mecCamps.filter((c) => c.label !== camp)
    await saveOverlay(keys, ov)
    return { ok: true, supprime: camp, membres: membres.length }
  }
  if (action !== 'modifier') throw new Error('action : assigner | retirer | modifier | supprimer')
  const to = str(a.nouveauLibelle) || camp
  const couleur = couleurValide || membres[0].color
  for (const c of ov.mecCamps) {
    if (c.label === camp || c.label === to) { c.label = to; c.color = couleur; c.updatedAt = now }
  }
  await saveOverlay(keys, ov)
  return { ok: true, camp: to, couleur }
}

// ── Marquages par personne : bonus de score, rôle, épingle ──────────────

export async function cartoMarquer(keys, a) {
  const nom = str(a.personne)
  if (!nom) throw new Error('personne requise')
  const ov = charger(keys)
  const connus = indexPersonnes(keys, ov)
  const id = connus.get(mecCanonId(nom))
  if (!id) throw new Error(`« ${nom} » : aucune personne de ce nom sur la carte`)
  const now = Date.now()
  const out = { ok: true, personne: id }

  if (a.bonus !== undefined || a.raison !== undefined || a.role !== undefined) {
    if (a.role && !ROLES.includes(a.role)) throw new Error(`role : ${ROLES.join(' | ')} (ou "" pour retirer)`)
    const idx = ov.mecScoreBoosts.findIndex((b) => b.mecId === id)
    const cur = idx >= 0 ? ov.mecScoreBoosts[idx] : {}
    const bonus = a.bonus !== undefined ? Number(a.bonus) || 0 : cur.bonus ?? 0
    const reason = a.raison !== undefined ? str(a.raison) || undefined : cur.reason
    const role = a.role !== undefined ? a.role || undefined : cur.role
    ov.mecScoreBoosts = ov.mecScoreBoosts.filter((b) => b.mecId !== id)
    if (bonus === 0 && !reason && !role) {
      if (idx >= 0) tombe(ov, 'deletedMecScoreBoostIds', id)
    } else {
      ov.mecScoreBoosts.push({ mecId: id, bonus, reason, role, updatedAt: now })
      leverTombe(ov, 'deletedMecScoreBoostIds', id)
    }
    out.score = { bonus, raison: reason, role }
  }
  if (a.epingle !== undefined) {
    if (a.epingle) {
      if (!ov.pinnedMecIds.includes(id)) ov.pinnedMecIds.push(id)
      leverTombe(ov, 'deletedPinnedMecIds', id)
    } else if (ov.pinnedMecIds.includes(id)) {
      ov.pinnedMecIds = ov.pinnedMecIds.filter((p) => p !== id)
      tombe(ov, 'deletedPinnedMecIds', id)
    }
    out.epingle = Boolean(a.epingle)
  }
  await saveOverlay(keys, ov)
  return out
}

// ── Aires annotées (annotations de cluster) ─────────────────────────────

export async function cartoAire(keys, a) {
  const action = str(a.action)
  const ov = charger(keys)
  const connus = indexPersonnes(keys, ov)
  const now = Date.now()
  const resoudreMembres = (refs) => {
    const ids = []
    for (const r of liste(refs)) {
      const id = idNoeud(ov, connus, r)
      if (!id) throw new Error(`« ${r} » : aucun nœud de la carte`)
      if (!ids.includes(id)) ids.push(id)
    }
    return ids
  }
  if (action === 'creer') {
    const label = str(a.label)
    const nodeIds = resoudreMembres(a.membres)
    if (!label || !nodeIds.length) throw new Error('label et membres requis')
    const c = { id: 'cluster_' + now.toString(36) + '_' + crypto.randomBytes(3).toString('hex'), label, notes: str(a.notes) || undefined, color: /^#[0-9a-fA-F]{6}$/.test(str(a.couleur)) ? str(a.couleur) : undefined, nodeIds, createdAt: now, updatedAt: now }
    ov.clusterAnnotations.push(c)
    await saveOverlay(keys, ov)
    return { ok: true, aire: c }
  }
  const ref = str(a.aire)
  const c = ov.clusterAnnotations.find((x) => x.id === ref || str(x.label).toLowerCase() === ref.toLowerCase())
  if (!c) throw new Error(`Aire « ${ref} » introuvable (carto_lire_fiches liste les aires)`)
  if (action === 'supprimer') {
    ov.clusterAnnotations = ov.clusterAnnotations.filter((x) => x.id !== c.id)
    tombe(ov, 'deletedClusterAnnotationIds', c.id)
    await saveOverlay(keys, ov)
    return { ok: true, supprime: c.label }
  }
  if (action !== 'modifier') throw new Error('action : creer | modifier | supprimer')
  if (str(a.label)) c.label = str(a.label)
  c.notes = appliquerNotes(c.notes, a.notes, a.notesMode)
  if (/^#[0-9a-fA-F]{6}$/.test(str(a.couleur))) c.color = str(a.couleur)
  if (a.membres !== undefined) c.nodeIds = resoudreMembres(a.membres)
  for (const id of resoudreMembres(a.ajouterMembres)) if (!c.nodeIds.includes(id)) c.nodeIds.push(id)
  const out = new Set(liste(a.retirerMembres).map((r) => idNoeud(ov, connus, r)).filter(Boolean))
  c.nodeIds = c.nodeIds.filter((id) => !out.has(id))
  if (!c.nodeIds.length) throw new Error('Une aire doit garder au moins un membre (sinon : supprimer)')
  c.updatedAt = now
  await saveOverlay(keys, ov)
  return { ok: true, aire: c }
}

// ── Zones des tags (attraction géographique des dossiers) ───────────────

export async function cartoZone(keys, a) {
  const tag = str(a.tag)
  if (!tag) throw new Error('tag requis')
  const zone = str(a.zone)
  const ov = charger(keys)
  ov.tagZones = ov.tagZones.filter((t) => t.tag !== tag)
  if (zone) {
    if (!ZONES.includes(zone)) throw new Error(`zone : ${ZONES.join(' | ')} (ou "" pour retirer)`)
    ov.tagZones.push({ tag, zone, updatedAt: Date.now() })
    leverTombe(ov, 'deletedTagZones', tag)
  } else {
    tombe(ov, 'deletedTagZones', tag)
  }
  await saveOverlay(keys, ov)
  return { ok: true, tag, zone: zone || null }
}
