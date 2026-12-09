import fs from 'fs'
import os from 'os'
import path from 'path'

/**
 * Révocation des sessions. Les jetons restent signés et sans état (rien à relire à chaque requête, rien qui se perde
 * à un redémarrage) ; on garde seulement ce qui doit cesser de marcher :
 *  - la date de coupure : « déconnecter tous les appareils » la met à « maintenant », tout jeton émis avant est refusé ;
 *  - les identifiants de session révoqués un par un (« Déconnexion »), jusqu'à l'expiration de leur cookie.
 * L'état vit dans un dossier à part (DATA_DIR), jamais dans le dossier des photos, et s'écrit de façon atomique.
 * Si le fichier est perdu, les révocations déjà faites sont oubliées (ces sessions redeviennent valables) mais personne
 * n'est déconnecté, et un nouveau « déconnecter tous les appareils » coupe de nouveau tout ce qui a été émis avant lui :
 * c'est pourquoi on compare des dates, et non un compteur qui repartirait de zéro.
 */
// Un jeton d'accès dure 24 h : une session révoquée est retenue au moins ce temps (plus une marge), même si son cookie
// expire plus tôt, sinon un jeton d'accès déjà copié redeviendrait valable.
const RETENUE_MIN_S = 25 * 3600
export class Revocations {
  constructor(dir) {
    this.revokedBefore = 0 // ms ; tout jeton émis à cet instant ou avant est refusé
    this.revoked = new Map() // sid → date d'expiration (secondes)
    this.file = null
    try {
      fs.mkdirSync(dir, { recursive: true })
      fs.accessSync(dir, fs.constants.W_OK)
    } catch {
      const repli = path.join(os.tmpdir(), 'abflow-data')
      console.warn(`[sessions] ${dir} inutilisable, état gardé dans ${repli} (il ne survivra pas à un redémarrage de la machine)`)
      dir = repli
      fs.mkdirSync(dir, { recursive: true })
    }
    this.file = path.join(dir, 'sessions.json')
    this._load()
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      if (typeof raw.revokedBefore === 'number' && raw.revokedBefore >= 0) this.revokedBefore = raw.revokedBefore
      for (const [sid, exp] of Object.entries(raw.revoked ?? {})) {
        if (typeof exp === 'number') this.revoked.set(sid, exp)
      }
    } catch { /* fichier absent ou illisible : état vide */ }
    this._prune()
  }

  _prune() {
    const maintenant = Date.now() / 1000
    for (const [sid, exp] of this.revoked) if (exp < maintenant) this.revoked.delete(sid)
  }

  _save() {
    const tmp = `${this.file}.tmp`
    fs.writeFileSync(tmp, JSON.stringify({ revokedBefore: this.revokedBefore, revoked: Object.fromEntries(this.revoked) }), { mode: 0o600 })
    fs.renameSync(tmp, this.file) // jamais un fichier à moitié écrit
  }

  /** Vrai si ce jeton (accès, média ou cookie de session) ne doit plus être accepté. */
  isRevoked({ iat, iatMs, sid }) {
    // iatMs : heure d'émission en millisecondes (jetons récents) ; à défaut iat en secondes (anciens jetons).
    const emis = typeof iatMs === 'number' ? iatMs : typeof iat === 'number' ? iat * 1000 : 0
    if (this.revokedBefore > 0 && emis <= this.revokedBefore) return true
    return typeof sid === 'string' && this.revoked.has(sid)
  }

  /** Révoque une session ; `exp` est la date d'expiration (secondes) de son cookie, après quoi inutile de s'en souvenir. */
  revoke(sid, exp) {
    if (typeof sid !== 'string' || !sid) return
    this._prune()
    const minimum = Date.now() / 1000 + RETENUE_MIN_S
    this.revoked.set(sid, Math.max(typeof exp === 'number' ? exp : 0, minimum))
    this._save()
  }

  /** Déconnecte tous les appareils : tout jeton émis avant est refusé. */
  revokeAll() {
    this.revokedBefore = Date.now()
    this.revoked.clear() // la date de coupure couvre déjà tout ce qui était émis avant
    this._save()
  }
}
