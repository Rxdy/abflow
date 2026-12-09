import { ref } from 'vue'
import { useRouter } from 'vue-router'

const token = ref<string | null>(localStorage.getItem('auth_token'))

// Date d'expiration (secondes) lue dans le jeton, sans le vérifier : le serveur reste juge.
function expiration(jeton: string | null): number {
  if (!jeton) return 0
  try {
    const charge = JSON.parse(atob(jeton.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) as { exp?: number }
    return charge.exp ?? 0
  } catch { return 0 }
}

let renouvellement: Promise<boolean> | null = null

// Cookie de média : <img>, <video> et <iframe> ne peuvent pas envoyer d'en-tête, donc le serveur dépose un cookie
// (httpOnly, limité à /uploads, 2 h) qui n'ouvre que la lecture des fichiers. Tant qu'il est posé, les adresses des
// médias ne contiennent aucun secret. Vrai seulement si le serveur l'a accepté (un serveur plus ancien répond 404).
export const mediaCookie = ref(false)
let mediaCookieAt = 0
const MEDIA_RENOUVELLEMENT_MS = 30 * 60 * 1000

/** Demande (ou renouvelle, au plus toutes les 30 min) le cookie de média. Sans effet hors connexion. */
export async function ensureMediaCookie(): Promise<void> {
  if (!token.value) { mediaCookie.value = false; return }
  if (Date.now() - mediaCookieAt < MEDIA_RENOUVELLEMENT_MS) return
  mediaCookieAt = Date.now() // même en cas d'échec : pas de nouvel essai avant 30 min
  try {
    const res = await fetch('/api/auth/media-cookie', { method: 'POST', headers: { Authorization: `Bearer ${token.value}` } })
    mediaCookie.value = res.status === 204
  } catch { /* hors ligne : on garde l'état actuel */ }
}

/**
 * Renouvelle le jeton d'accès (24 h) grâce au cookie de session du navigateur, valable un an et prolongé à
 * chaque usage : on n'a pas à retaper le mot de passe. Faux s'il n'y a pas de session valide.
 */
export function refreshSession(): Promise<boolean> {
  renouvellement ??= (async () => {
    try {
      const res = await fetch('/api/auth/refresh', { method: 'POST' })
      if (!res.ok) return false
      const data = (await res.json()) as { token?: string }
      if (!data.token) return false
      token.value = data.token
      localStorage.setItem('auth_token', data.token)
      return true
    } catch { return false }
    finally { renouvellement = null }
  })()
  return renouvellement
}

/** Garantit un jeton valable : le renouvelle s'il expire dans moins de 5 minutes. Faux si on est déconnecté. */
export async function ensureFreshToken(): Promise<boolean> {
  token.value = localStorage.getItem('auth_token') // un autre onglet a pu le renouveler ou se déconnecter
  const restant = expiration(token.value) - Date.now() / 1000
  if (restant > 300) return true
  const ok = await refreshSession()
  return ok || restant > 0 // hors ligne : on garde le jeton encore valable
}

export function useAuth() {
  const router = useRouter()

  async function login(username: string, password: string): Promise<void> {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    })
    const data = (await res.json()) as { token?: string; error?: string }
    if (!res.ok) throw new Error(data.error ?? 'Login failed')
    token.value = data.token!
    localStorage.setItem('auth_token', data.token!)
    mediaCookieAt = 0 // nouvelle connexion : cookie de média à redemander (au premier passage du garde de navigation)
    await router.push({ name: 'files' })
  }

  async function logout(expired = false): Promise<void> {
    token.value = null
    mediaCookie.value = false
    mediaCookieAt = 0
    localStorage.removeItem('auth_token')
    // Efface aussi le cookie de session, et attend que ce soit fait : sinon le garde de navigation le
    // réutiliserait aussitôt pour reconnecter la personne qui vient de se déconnecter.
    try { await fetch('/api/auth/logout', { method: 'POST' }) } catch { /* hors ligne : le cookie expirera */ }
    await router.push({ name: 'login', query: expired ? { expired: '1' } : {} })
  }

  /** Coupe tous les accès (cet appareil et les autres) : il faut ensuite se reconnecter avec le mot de passe partout. */
  async function logoutAll(): Promise<void> {
    await ensureFreshToken()
    // Si le serveur n'a pas confirmé (jeton refusé, panne, hors ligne), on ne fait pas croire que tout est coupé :
    // l'erreur remonte, et on reste connecté ici.
    const res = await fetch('/api/auth/logout-all', { method: 'POST', headers: authHeaders() })
    if (res.status !== 204) throw new Error('La déconnexion de tous les appareils a échoué')
    await logout()
  }

  function authHeaders(): Record<string, string> {
    return token.value ? { Authorization: `Bearer ${token.value}` } : {}
  }

  return { token, login, logout, logoutAll, authHeaders }
}
