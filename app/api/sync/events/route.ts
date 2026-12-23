/**
 * Flux « coffre modifié » (Server-Sent Events).
 *
 * Le poste ouvre ce flux avec la liste des coffres qu'il synchronise
 * (`?coffres=a,b,c`). À chaque changement de l'un d'eux, il reçoit son nom et
 * son jeton de version, jamais le contenu, et relit le coffre par la voie
 * habituelle. Il reçoit aussi « nouvel événement partagé ».
 *
 * - Cloisonné au tribunal de la session ; jamais de signal sur le trousseau,
 *   l'invitation ou le séquestre d'autrui, ni sur les indicateurs scellés.
 * - Battement toutes les 25 s : les proxys coupent les connexions muettes.
 * - Fermeture au bout de 10 min : le navigateur se reconnecte, la session est
 *   revérifiée (compte suspendu, accès au tribunal retiré).
 */
import { requireTjSession, handle } from '@/lib/server/auth'
import { subscribeSignals, signalAutorise } from '@/lib/server/vaultSignals'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const PING_MS = 25_000
const MAX_MS = 10 * 60_000
const MAX_COFFRES = 200

export async function GET(req: Request) {
  return handle(async () => {
    const session = requireTjSession(req)
    const demandes = (new URL(req.url).searchParams.get('coffres') || '').split(',').map((n) => n.trim())
    const coffres = new Set(demandes.filter((n) => signalAutorise(session.u, n)).slice(0, MAX_COFFRES))

    const enc = new TextEncoder()
    let fin = () => {}
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const envoyer = (texte: string) => {
          try { controller.enqueue(enc.encode(texte)) } catch { fin() }
        }
        const fermer = () => {
          fin()
          try { controller.close() } catch { /* déjà fermé */ }
        }
        // Reconnexion du navigateur 3 s après une coupure.
        envoyer('retry: 3000\n\n')
        const desabonner = subscribeSignals(session.tj, (s) => {
          if (s.type === 'events') envoyer('event: events\ndata: {}\n\n')
          else if (coffres.has(s.name)) envoyer(`event: vault\ndata: ${JSON.stringify({ name: s.name, token: s.token })}\n\n`)
        })
        envoyer('event: ready\ndata: {}\n\n')
        const battement = setInterval(() => envoyer(': ping\n\n'), PING_MS)
        const limite = setTimeout(fermer, MAX_MS)
        fin = () => {
          desabonner()
          clearInterval(battement)
          clearTimeout(limite)
          fin = () => {}
        }
        req.signal?.addEventListener?.('abort', fermer)
      },
      cancel() { fin() },
    })

    return new Response(stream, {
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        // no-transform : ni Next ni un proxy ne compressent (ce qui retiendrait les signaux).
        'cache-control': 'no-cache, no-transform',
        'x-accel-buffering': 'no',
      },
    })
  })
}
