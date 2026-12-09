import fs from 'fs'
import os from 'os'
import path from 'path'

/**
 * Révocation des sessions. Les jetons restent signés et sans état (rien à relire à chaque requête, rien qui se perde
 * à un redémarrage) ; on garde seulement ce qui doit cesser de marcher :
 *  - la « génération » : « déconnecter tous les appareils » l'augmente, tout jeton d'une génération plus ancienne est refusé ;
 *  - les identifiants de session révoqués un par un (« Déconnexion »), jusqu'à l'expiration de leur cookie.
 * L'état vit dans un dossier à part (DATA_DIR), jamais dans le dossier des photos, et s'écrit de façon atomique.
 * Si le fichier est perdu, les sessions déjà révoquées redeviennent valables mais personne n'est déconnecté.
 */
export class Revocations {
  constructor(dir) {
    this.generation = 0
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
      if (Number.isInteger(raw.generation) && raw.generation >= 0) this.generation = raw.generation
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
    fs.writeFileSync(tmp, JSON.stringify({ generation: this.generation, revoked: Object.fromEntries(this.revoked) }), { mode: 0o600 })
    fs.renameSync(tmp, this.file) // jamais un fichier à moitié écrit
  }

  /** Vrai si ce jeton (accès, média ou cookie de session) ne doit plus être accepté. */
  isRevoked({ gen, sid }) {
    if ((gen ?? 0) < this.generation) return true
    return typeof sid === 'string' && this.revoked.has(sid)
  }

  /** Révoque une session ; `exp` est la date d'expiration (secondes) de son cookie, après quoi inutile de s'en souvenir. */
  revoke(sid, exp) {
    if (typeof sid !== 'string' || !sid) return
    this._prune()
    this.revoked.set(sid, typeof exp === 'number' ? exp : Date.now() / 1000 + 400 * 86400)
    this._save()
  }

  /** Déconnecte tous les appareils : tout jeton émis avant est refusé. */
  revokeAll() {
    this.generation += 1
    this.revoked.clear() // la génération couvre déjà tout ce qui était émis avant
    this._save()
  }
}
