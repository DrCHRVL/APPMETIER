/**
 * SIRAL — original d'une pièce par lien de téléchargement (connecteur Claude
 * web, outil telecharger_piece) : `curl -o piece.pdf <lien>`.
 *
 * Pas de session ni de Bearer ici : le jeton de l'adresse, temporaire et lié à
 * une seule pièce, fait autorisation. La connexion qui l'a créé est revérifiée
 * AVANT toute lecture : révoquée, le lien meurt avec elle.
 */
import { handle, jsonResponse, rateLimit, clientIp } from '@/lib/server/auth'
import { attacheFetch } from '@/lib/server/attache'
import { connectorActive, connexionValide } from '@/lib/server/mcpConnector'

export const dynamic = 'force-dynamic'

export async function GET(req: Request, { params }: { params: { jeton: string } }) {
  return handle(async () => {
    if (!connectorActive()) return jsonResponse({ error: 'Introuvable' }, { status: 404 })
    rateLimit('mcp-telechargement:' + clientIp(req), 100, 5 * 60 * 1000)

    const chemin = `/telechargement?jeton=${encodeURIComponent(params.jeton)}`
    const verif = await attacheFetch(chemin)
    if (!verif.ok) return verif
    const { user, clientId } = await verif.json() as { user: string, clientId: string }
    if (!connexionValide(user, clientId)) return jsonResponse({ error: 'Connexion révoquée' }, { status: 403 })

    const res = await attacheFetch(chemin, { method: 'POST', timeoutMs: 120_000 })
    if (!res.ok) return res
    return new Response(res.body, {
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': res.headers.get('content-length') || '',
        'content-disposition': res.headers.get('content-disposition') || 'attachment',
        'cache-control': 'no-store',
      },
    })
  })
}
