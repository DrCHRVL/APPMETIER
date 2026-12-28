/**
 * SIRAL — dépôt d'un fichier par lien de téléversement (connecteur Claude web,
 * outil lien_televersement) : `curl -F "fichier=@piece.pdf" <lien>`.
 *
 * Pas de session ni de Bearer ici : le jeton de l'adresse, temporaire et lié à
 * un seul dossier, fait autorisation — il ne permet que d'ajouter une pièce.
 * Le lien ET la connexion qui l'a créé sont vérifiés AVANT de lire le corps.
 */
import { handle, jsonResponse, rateLimit, clientIp } from '@/lib/server/auth'
import { attacheFetch, reveilAttache } from '@/lib/server/attache'
import { connectorActive, connexionValide } from '@/lib/server/mcpConnector'

export const dynamic = 'force-dynamic'

const MAX_FICHIER = 50 * 1024 * 1024
const MAX_CORPS = MAX_FICHIER + 64 * 1024 // enveloppe multipart comprise

export async function POST(req: Request, { params }: { params: { jeton: string } }) {
  return handle(async () => {
    if (!connectorActive()) return jsonResponse({ error: 'Introuvable' }, { status: 404 })
    rateLimit('mcp-televersement:' + clientIp(req), 100, 5 * 60 * 1000)

    const chemin = `/televersement?jeton=${encodeURIComponent(params.jeton)}`
    const verif = await attacheFetch(chemin)
    if (!verif.ok) return verif
    const { user, clientId } = await verif.json() as { user: string, clientId: string }
    if (!connexionValide(user, clientId)) return jsonResponse({ error: 'Connexion révoquée' }, { status: 403 })

    const taille = Number(req.headers.get('content-length'))
    if (!taille) return jsonResponse({ error: 'Content-Length requis' }, { status: 411 })
    if (taille > MAX_CORPS) return jsonResponse({ error: 'Document trop volumineux (50 Mo max)' }, { status: 413 })

    const form = await req.formData().catch(() => null)
    const fichiers = form ? Array.from(form.values()).filter((v): v is File => typeof v !== 'string') : []
    if (fichiers.length !== 1) return jsonResponse({ error: 'Envoyer un fichier par appel : curl -F "fichier=@piece.pdf"' }, { status: 400 })
    if (fichiers[0].size > MAX_FICHIER) return jsonResponse({ error: 'Document trop volumineux (50 Mo max)' }, { status: 413 })

    const res = await attacheFetch(`${chemin}&nom=${encodeURIComponent(fichiers[0].name)}`, {
      method: 'POST',
      body: await fichiers[0].arrayBuffer(),
      timeoutMs: 120_000,
    })
    const out = await res.json().catch(() => ({ error: 'Réponse illisible du service attaché' }))
    if (res.ok) reveilAttache({ numeros: [out.dossier], raison: 'pièce versée', par: user })
    return jsonResponse(out, { status: res.status })
  })
}
