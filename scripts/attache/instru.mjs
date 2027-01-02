/**
 * SIRAL — Attaché de justice · dossiers d'INSTRUCTION (module instruction).
 *
 * Le module instruction vit dans des coffres PRIVÉS par utilisateur
 * (`instructions-<user>`, clé globale — la même que remet l'administrateur).
 * L'attaché y lit les dossiers du cabinet : saisine, mis en examen (avec
 * détention provisoire et DML), débats JLD, opérations, événements — le
 * contexte indispensable au traitement d'une DML ou à la préparation d'un
 * débat. Les ÉCRITURES (sur instruction explicite du magistrat) vivent dans
 * instruEcriture.mjs ; les ids rendus ici servent à les cibler.
 */
import fs from 'node:fs'
import path from 'node:path'
import { attacheTj, tjDataDir, readVault, listDocsMeta, docServerKey } from './store.mjs'
import { decryptJson } from './crypto.mjs'
import { resumeResultat } from './audienceResume.mjs'

function stripHtml(s) {
  return String(s || '').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim()
}

function fdate(s) {
  if (!s) return '?'
  const d = new Date(s)
  return Number.isFinite(d.getTime()) ? d.toLocaleDateString('fr-FR') : String(s).slice(0, 10)
}

/** Normalisation des usernames, identique à l'app (InstructionSyncService.sanitizeUser). */
function sanitizeUser(u) {
  return String(u || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64)
}

/** Clé du coffre de groupe, identique à l'app (InstructionSyncService.sharedGroupKey). */
function sharedGroupKey(members) {
  const uniq = Array.from(new Set(members.map(sanitizeUser))).filter(Boolean).sort()
  return `shared__${uniq.join('__')}`.slice(0, 64)
}

function readInstructionVault(keys, name) {
  if (!fs.existsSync(tjDataDir(attacheTj(), 'vaults', `${name}.json`))) return null
  const env = readVault(attacheTj(), name)
  if (!env) return null
  try { return decryptJson(keys.global, env) } catch { return null }
}

/**
 * Coffres `instructions-*` que voit le magistrat qui a remis les clés
 * (`keys.grantedBy`, son identifiant de compte) — exactement ceux que fusionne
 * son app (InstructionSyncService.performSync) : son coffre personnel, celui
 * de chaque partenaire RÉCIPROQUE (chacun cite l'autre dans `shareWith`) et le
 * coffre de groupe. Les cabinets des autres magistrats restent hors de portée.
 * Rend [{ name, payload }] déchiffrés.
 */
export function instructionVaultsDuGroupe(keys) {
  const me = sanitizeUser(keys?.grantedBy)
  if (!me) return []
  const mine = readInstructionVault(keys, `instructions-${me}`)
  if (!mine) return []
  const out = [{ name: `instructions-${me}`, payload: mine }]
  const reciprocal = []
  for (const p of new Set((mine.shareWith || []).map(sanitizeUser))) {
    if (!p || p === me) continue
    const pf = readInstructionVault(keys, `instructions-${p}`)
    if (pf && Array.isArray(pf.shareWith) && pf.shareWith.map(sanitizeUser).includes(me)) {
      reciprocal.push(p)
      out.push({ name: `instructions-${p}`, payload: pf })
    }
  }
  if (reciprocal.length) {
    const name = `instructions-${sharedGroupKey([me, ...reciprocal])}`
    const shared = readInstructionVault(keys, name)
    if (shared) out.push({ name, payload: shared })
  }
  return out
}

function dossierTime(d) {
  return Date.parse(d.dateMiseAJour || d.dateCreation || '') || 0
}

/**
 * Dossiers du magistrat et de son groupe de partage, avec leur propriétaire.
 *
 * Un même dossier figure dans plusieurs coffres (coffre personnel de chaque
 * magistrat du groupe + coffre de groupe `shared__…`). Fusion IDENTIQUE à
 * celle de l'app (InstructionSyncService.mergeMany) : union par id, la
 * `dateMiseAJour` la plus récente gagne, puis les tombstones (`deletedIds`)
 * écartent les dossiers supprimés. Sans elle, chaque total est multiplié par
 * le nombre de copies.
 */
function loadAllDossiers(keys) {
  return fusionnerCoffres(instructionVaultsDuGroupe(keys)).vivants
}

/**
 * Fusion de coffres d'instruction déjà lus (`{ name, payload }`) : union par
 * id, la copie la plus récente gagne, puis les tombstones écartent les
 * dossiers supprimés. Partagée par les lectures (loadAllDossiers) et les
 * écritures (instruEcriture), pour que l'attaché n'écrive jamais dans un
 * dossier qu'il ne lit pas — un dossier supprimé, ou la copie périmée d'un
 * dossier renuméroté.
 * Rend `vivants` (avec `_proprietaire`) et `supprimes` (tombstones gagnants).
 */
export function fusionnerCoffres(vaults) {
  const byId = new Map()
  const tombById = new Map()
  for (const { name, payload } of vaults) {
    const proprietaire = name.slice('instructions-'.length)
    for (const d of payload?.dossiers || []) {
      if (!d || typeof d.id !== 'number') continue
      const existing = byId.get(d.id)
      if (!existing || dossierTime(d) > dossierTime(existing)) byId.set(d.id, { ...d, _proprietaire: proprietaire })
    }
    for (const t of payload?.deletedIds || []) {
      if (!t || typeof t.id !== 'number') continue
      const prev = tombById.get(t.id)
      if (!prev || Date.parse(t.deletedAt) > Date.parse(prev.deletedAt)) tombById.set(t.id, t)
    }
  }
  const vivants = []
  const supprimes = []
  for (const d of byId.values()) {
    const t = tombById.get(d.id)
    if (t && dossierTime(d) <= Date.parse(t.deletedAt)) supprimes.push(d)
    else vivants.push(d)
  }
  return { vivants, supprimes }
}

function matchNumero(d, numero) {
  const w = String(numero).trim().replace(/\s+/g, '')
  const eq = (v) => v && String(v).trim().replace(/\s+/g, '') === w
  return eq(d.numeroInstruction) || eq(d.numeroParquet)
}

function detentionResume(mex) {
  const m = mex.mesureSurete
  if (!m || m.type === 'libre') return 'libre'
  if (m.type === 'cj') return `contrôle judiciaire depuis ${fdate(m.depuis)}`
  if (m.type === 'arse') return `ARSE depuis ${fdate(m.depuis)}`
  if (m.type === 'detenu') {
    const periodes = m.periodes || []
    const last = periodes[periodes.length - 1]
    return `DÉTENU depuis ${fdate(m.depuis)}${last ? ` — période en cours jusqu'au ${fdate(last.dateFin)}` : ''}${periodes.length > 1 ? ` (${periodes.length - 1} prolongation(s))` : ''}`
  }
  return m.type
}

/**
 * Dossiers d'instruction BRUTS (coffres du magistrat et de son groupe) — pour les agrégats statistiques
 * de l'onglet « Statistiques instruction » (lib/stats/instructionCore.mjs).
 */
export function allInstructionDossiers(keys) {
  return loadAllDossiers(keys)
}

/**
 * Dossiers d'instruction tels que la page Statistiques les voit : fusion des
 * coffres du groupe (loadAllDossiers), puis filtre `contentieux` comme
 * app/page.tsx. Sans `contentieux`, tous les dossiers fusionnés.
 */
export function dossiersInstructionFusionnes(keys, contentieux) {
  return loadAllDossiers(keys).filter((d) => contentieux === undefined || (d.contentieuxId || '') === contentieux)
}

/**
 * Liste compacte des dossiers d'instruction : identifiants, cabinet, MEX
 * (détenus comptés), DML en attente et prochains débats JLD — ce qu'il faut
 * pour s'orienter et anticiper les échéances.
 */
export function listInstructionDossiers(keys) {
  const today = new Date().toISOString().slice(0, 10)
  return loadAllDossiers(keys).map((d) => {
    const mex = d.misEnExamen || []
    const detenus = mex.filter((m) => m.mesureSurete?.type === 'detenu')
    const dmlEnAttente = mex.flatMap((m) => (m.dmls || [])
      .filter((x) => x.statut === 'en_attente')
      .map((x) => ({ mex: m.nom, depot: x.dateDepot, echeance: x.dateEcheance })))
    const debatsAVenir = (d.debatsJLD || [])
      .filter((j) => String(j.date).slice(0, 10) >= today)
      .map((j) => ({ date: j.date, type: j.type, requisitionsRedigees: j.requisitionsRedigees === true }))
    return {
      numeroInstruction: d.numeroInstruction,
      numeroParquet: d.numeroParquet,
      magistratInstructeur: d.magistratInstructeur,
      contentieux: d.contentieuxId,
      proprietaire: d._proprietaire,
      ouvert: fdate(d.dateOuverture || d.dateRI),
      mex: mex.length,
      detenus: detenus.length,
      dmlEnAttente,
      debatsAVenir,
      etatReglement: d.etatReglement,
    }
  })
}

/**
 * Inventaire compact des dossiers d'instruction pour l'analyse transversale
 * de la cartographie : numéro, mis en examen (noms) et nombre de pièces
 * versées — même forme que les enquêtes dans cartoCorpus.
 */
export function instructionCorpus(keys) {
  return loadAllDossiers(keys).map((d) => {
    const numero = d.numeroInstruction || d.numeroParquet
    const metas = numero ? listDocsMeta(attacheTj(), docServerKey(numero)).filter((m) => !String(m.rel).startsWith('MD/')) : []
    return {
      numero, kind: 'instruction', statut: 'instruction',
      objet: stripHtml(d.description || '').slice(0, 200),
      misEnCause: (d.misEnExamen || []).map((m) => m.nom).filter(Boolean),
      nbDocuments: metas.length,
    }
  }).filter((d) => d.numero)
}

/** Dossier d'instruction complet, en markdown — chaque texte rendu EN ENTIER. */
export function instructionDossierMarkdown(keys, numero) {
  const d = loadAllDossiers(keys).find((x) => matchNumero(x, numero))
  if (!d) return null
  const parts = []
  parts.push(`# Dossier d'instruction ${d.numeroInstruction || ''}${d.numeroParquet ? ` (parquet ${d.numeroParquet})` : ''}`)
  parts.push(`Juge : ${d.magistratInstructeur || '?'} · ouvert le ${fdate(d.dateOuverture)} · RI du ${fdate(d.dateRI)}${d.serviceEnqueteur ? ` · service : ${d.serviceEnqueteur}` : ''}`)
  parts.push(`Cotes : ${d.cotesTomes || 0} · règlement : ${d.etatReglement || 'en_cours'}${d.orientationPrevisible ? ` · orientation prévisible : ${d.orientationPrevisible}` : ''}${d.suiviJIRS ? ' · suivi JIRS' : ''}${d.suiviPG ? ' · suivi PG' : ''}${d.archived ? ' · ARCHIVÉ' : ''}`)
  if (d.enquetePreliminaireNumero) parts.push(`Enquête préliminaire d'origine : ${d.enquetePreliminaireNumero} (lisible avec lire_dossier)`)

  if (d.saisine?.length) {
    parts.push('\n## Saisine (in rem)')
    for (const s of d.saisine) parts.push(`- [#${s.id}] ${s.qualification}${s.natinfCode ? ` (NATINF ${s.natinfCode})` : ''} — ${s.acte === 'suppletif' ? 'supplétif' : 'introductif'}${s.dateActe ? ` du ${fdate(s.dateActe)}` : ''}${s.faits ? ` · ${stripHtml(s.faits)}` : ''}`)
  }
  if (d.description) parts.push('\n## Narratif\n' + stripHtml(d.description))

  const mex = d.misEnExamen || []
  if (mex.length) {
    parts.push('\n## Mis en examen')
    for (const m of mex) {
      parts.push(`\n### [#${m.id}] ${m.nom}${m.dateNaissance ? ` (né(e) ${fdate(m.dateNaissance)}${m.lieuNaissance ? ` à ${m.lieuNaissance}` : ''})` : ''} — mis en examen le ${fdate(m.dateMiseEnExamen)}`)
      const ident = [m.nationalite, m.profession, m.adresse].filter(Boolean).join(' · ')
      if (ident) parts.push(ident)
      parts.push(`Mesure de sûreté : ${detentionResume(m)}`)
      if (m.mesureSurete?.type === 'detenu' && m.mesureSurete.periodes?.length) {
        parts.push('Périodes de détention provisoire :')
        for (const p of m.mesureSurete.periodes) parts.push(`- ${fdate(p.dateDebut)} → ${fdate(p.dateFin)} (${p.dureeMois} mois)`)
      }
      if (m.infractions?.length) parts.push('Chefs : ' + m.infractions.map((i) => `[#${i.id}] ${i.qualification}${i.natinfCode ? ` (NATINF ${i.natinfCode})` : ''}`).join(' ; '))
      if (m.dmls?.length) {
        parts.push('DML :')
        for (const x of m.dmls) parts.push(`- [#${x.id}] déposée le ${fdate(x.dateDepot)}, échéance ${fdate(x.dateEcheance)} — ${x.statut}${x.dateRequisitions ? ` (réquisitions du ${fdate(x.dateRequisitions)})` : ''}${x.notes ? ` · ${stripHtml(x.notes)}` : ''}`)
      }
      if (m.elementsCharge) parts.push('Éléments à charge : ' + stripHtml(m.elementsCharge))
      if (m.notes) parts.push('Notes : ' + stripHtml(m.notes))
    }
  }

  if (d.suspects?.length) {
    parts.push('\n## Suspects')
    for (const x of d.suspects) parts.push(`- [#${x.id}] ${x.nom}${x.role ? ` — ${x.role}` : ''}`)
  }
  if (d.victimes?.length) {
    parts.push('\n## Victimes')
    for (const x of d.victimes) parts.push(`- [#${x.id}] ${x.nom}${x.partieCivile ? ` — partie civile${x.datePC ? ` depuis le ${fdate(x.datePC)}` : ''}` : ''}${x.notes ? ` · ${stripHtml(x.notes)}` : ''}`)
  }

  if (d.debatsJLD?.length) {
    parts.push('\n## Débats JLD')
    for (const j of [...d.debatsJLD].sort((a, b) => String(a.date).localeCompare(String(b.date)))) {
      const qui = j.misEnExamenId ? mex.find((m) => m.id === j.misEnExamenId)?.nom : null
      parts.push(`- [#${j.id}] ${fdate(j.date)} — ${j.type}${qui ? ` (${qui})` : ''}${j.requisitionsRedigees ? ' · réquisitions rédigées' : ' · réquisitions À RÉDIGER'}${j.decision ? ` · décision : ${stripHtml(String(j.decision))}` : ''}`)
    }
  }

  if (d.ops?.length) {
    parts.push('\n## Opérations')
    for (const o of d.ops) parts.push(`- [#${o.id}] ${fdate(o.date)} — ${stripHtml(o.description || '')}${o.service ? ` (${o.service})` : ''}${o.requisitionsRedigees ? ' · réquisitions rédigées' : ''}`)
  }

  if (d.evenements?.length) {
    parts.push('\n## Chronologie (événements)')
    for (const e of [...d.evenements].sort((a, b) => String(a.date).localeCompare(String(b.date)))) {
      const qui = e.misEnExamenId ? mex.find((m) => m.id === e.misEnExamenId)?.nom : null
      parts.push(`- [#${e.id}] ${fdate(e.date)} — [${e.type}] ${e.titre || ''}${qui ? ` (${qui})` : ''}${e.description ? ` · ${stripHtml(e.description)}` : ''}`)
    }
  }

  if (d.notesPerso?.length) {
    parts.push('\n## Notes du dossier')
    for (const n of [...d.notesPerso].sort((a, b) => String(b.date).localeCompare(String(a.date)))) {
      parts.push(`- [#${n.id}] ${fdate(n.date)}${n.tags?.length ? ` (${n.tags.join(', ')})` : ''} — ${stripHtml(n.contenu)}`)
    }
  }

  if (d.notesActesJI) parts.push('\n## Actes à faire / à demander à la JI\n' + stripHtml(d.notesActesJI))

  const resultat = d.resultatAudience ? resumeResultat(d.resultatAudience) : []
  if (resultat.length) {
    parts.push('\n## Résultat d\'audience (instru_enregistrer_audience pour le compléter)')
    for (const l of resultat) parts.push(`- ${l}`)
  }

  const numeroDocs = d.numeroInstruction || d.numeroParquet
  const metas = listDocsMeta(attacheTj(), docServerKey(numeroDocs))
  const nbDossierComplet = metas.filter((m) => m.rel.startsWith('Dossier/')).length
  const nbDml = metas.filter((m) => m.rel.startsWith('DML/')).length
  parts.push('')
  if (nbDossierComplet) {
    parts.push(`DOSSIER COMPLET VERSÉ : ${nbDossierComplet} pièce(s) en texte, organisées en pochettes — dossier_arborescence(« ${numeroDocs} ») pour la table des matières, puis lire_document. C'est la matière première de toute synthèse, DML ou réquisitoire.`)
  }
  parts.push(`(${nbDml || 'Aucune'} réponse(s) DML archivée(s) : lister_dml avec le numéro « ${numeroDocs} » — puis lire_document sur la plus récente.)`)
  // Aucune troncature : au-delà du plafond de sortie, lire_dossier borne avec
  // un avertissement et dossier_global sert la fiche intégrale par pages.
  return parts.join('\n')
}
