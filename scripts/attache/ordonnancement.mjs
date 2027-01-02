/**
 * SIRAL — Attaché de justice · ORDONNANCEMENT des travaux de nuit.
 *
 * Quand un travail de fond a-t-il le droit de tourner ? Module à part, sans
 * état ni effet de bord : la règle se lit, se raconte à l'écran et se teste.
 *
 * LA NUIT EST CELLE DU MAGISTRAT, pas celle du conteneur. Docker tourne en
 * UTC par défaut : « 22 h → 7 h » y valait 0 h → 9 h à Amiens en été — la
 * fenêtre mordait sur la matinée de travail et s'ouvrait deux heures trop
 * tard. On lit donc l'heure dans un fuseau DÉCLARÉ.
 */

const clampHeure = (v, dflt) => {
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 && n <= 23 ? Math.floor(n) : dflt
}

export const NIGHT_START = clampHeure(process.env.SIRAL_ATTACHE_NIGHT_START, 22)
export const NIGHT_END = clampHeure(process.env.SIRAL_ATTACHE_NIGHT_END, 7)
export const NIGHT_TZ = String(process.env.SIRAL_ATTACHE_TZ || 'Europe/Paris')

/** Date du jour « AAAA-MM-JJ » POUR LE MAGISTRAT : toISOString rend la veille jusqu'à 1 h ou 2 h du matin. */
export function jourLocal(now = new Date(), tz = NIGHT_TZ) {
  try {
    return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', timeZone: tz }).format(now)
  } catch { return now.toISOString().slice(0, 10) }
}

/** L'heure qu'il est POUR LE MAGISTRAT (fuseau déclaré), pas pour le conteneur. */
export function heureLocale(now = new Date(), tz = NIGHT_TZ) {
  try {
    // formatToParts, et non format() : en français le rendu est « 23 h », que
    // Number() ne sait pas lire — l'heure serait revenue NaN et la fenêtre se
    // serait refermée sur un fuseau correct.
    const part = new Intl.DateTimeFormat('fr-FR', { hour: '2-digit', hour12: false, timeZone: tz })
      .formatToParts(now).find((p) => p.type === 'hour')
    const h = Number(part?.value)
    if (Number.isFinite(h)) return h % 24
  } catch { /* fuseau inconnu : repli ci-dessous */ }
  return now.getHours() // on ne bloque jamais un travail sur une question de fuseau
}

/** Sommes-nous dans la fenêtre de nuit ? (début = fin : fenêtre neutralisée) */
export function inNightWindow(now = new Date(), { debut = NIGHT_START, fin = NIGHT_END, tz = NIGHT_TZ } = {}) {
  if (debut === fin) return true
  const h = heureLocale(now, tz)
  return debut < fin ? (h >= debut && h < fin) : (h >= debut || h < fin)
}

/** Prochaine ouverture de la fenêtre — pour le dire à l'écran, pas pour décider. */
export function prochaineNuit(now = new Date(), opts = {}) {
  const { debut = NIGHT_START, fin = NIGHT_END, tz = NIGHT_TZ } = opts
  if (debut === fin || inNightWindow(now, opts)) return null
  return { heure: debut, dansHeures: (debut - heureLocale(now, tz) + 24) % 24, fuseau: tz }
}
