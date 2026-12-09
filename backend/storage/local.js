import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import multer from 'multer'

const MAX_SIZE = 200 * 1024 * 1024

export class LocalStorage {
  type = 'local'

  constructor(dir) {
    this.dir = dir
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  }

  get multerMiddleware() {
    const storage = multer.diskStorage({
      destination: this.dir,
      filename: (_req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase()
        cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`)
      },
    })
    return multer({ storage, limits: { fileSize: MAX_SIZE } })
  }

  async saveUploadedFile(req) {
    const { filename, size } = req.file
    return { filename, size, uploadedAt: Date.now() }
  }

  listFiles() {
    return fs.readdirSync(this.dir)
      .filter(f => !f.startsWith('.') && fs.statSync(path.join(this.dir, f)).isFile())
      .map(f => {
        const stat = fs.statSync(path.join(this.dir, f))
        return { filename: f, size: stat.size, uploadedAt: stat.mtimeMs }
      })
      .sort((a, b) => b.uploadedAt - a.uploadedAt)
  }

  exists(filename) {
    // Défense en profondeur : jamais un nom avec dossier ou point initial (fichiers internes), même si l'appelant l'oublie.
    if (filename !== path.basename(filename) || filename.startsWith('.')) return false
    return fs.existsSync(path.join(this.dir, filename))
  }

  stat(filename) {
    const s = fs.statSync(path.join(this.dir, filename))
    return { size: s.size, uploadedAt: s.mtimeMs }
  }

  delete(filename) {
    fs.unlinkSync(path.join(this.dir, filename))
  }

  pipe(filename, res) {
    res.sendFile(path.join(this.dir, filename))
  }

  readFile(filename) {
    return fs.readFileSync(path.join(this.dir, filename))
  }

  /** Les n premiers octets du fichier (ou tout le fichier s'il est plus court). */
  async readHead(filename, n) {
    const fh = await fs.promises.open(path.join(this.dir, filename), 'r')
    try {
      const buf = Buffer.alloc(n)
      const { bytesRead } = await fh.read(buf, 0, n, 0)
      return buf.subarray(0, bytesRead)
    } finally { await fh.close() }
  }

  readTextFile(name) {
    const p = path.join(this.dir, name)
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null
  }

  writeTextFile(name, content) {
    // Écriture atomique : fichier temporaire puis renommage, jamais un fichier à moitié écrit.
    const final = path.join(this.dir, name)
    const tmp = `${final}.tmp`
    fs.writeFileSync(tmp, content, 'utf8')
    fs.renameSync(tmp, final)
  }
}
