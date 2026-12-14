/**
 * Reconnexion guidée de Claude Code depuis l'app (sans terminal). Relais vers
 * le service attaché, qui pilote « claude setup-token » ; réservé à
 * l'administrateur du TJ confié.
 *
 * POST sans code : démarre et rend l'URL claude.ai à ouvrir.
 * POST { code }  : transmet le code rendu par claude.ai ; le jeton obtenu
 *                  est enregistré côté service, jamais renvoyé ici.
 * DELETE         : abandonne la connexion en cours.
 */
import { handle, jsonResponse } from '@/lib/server/auth'
import { requireAttacheAdmin, attacheFetch } from '@/lib/server/attache'

export const dynamic = 'force-dynamic'

export async function POST(req: Request) {
  return handle(async () => {
    const session = requireAttacheAdmin(req)
    const body = await req.json().catch(() => null)
    const code = body && typeof body.code === 'string' ? body.code.trim() : ''
    const res = code
      ? await attacheFetch('/claude-login/code', { method: 'POST', body: { code, par: session.u }, timeoutMs: 90_000 })
      : await attacheFetch('/claude-login', { method: 'POST', timeoutMs: 45_000 })
    return jsonResponse(await res.json().catch(() => ({ ok: false, error: 'Réponse illisible' })), { status: res.status })
  })
}

export async function DELETE(req: Request) {
  return handle(async () => {
    requireAttacheAdmin(req)
    const res = await attacheFetch('/claude-login', { method: 'DELETE' })
    return jsonResponse(await res.json().catch(() => ({ ok: false, error: 'Réponse illisible' })), { status: res.status })
  })
}
