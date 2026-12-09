import { createApp } from './app.js'

const PORT = process.env.PORT || 3000

// Une promesse rejetée sans personne pour la rattraper arrête Node. On la journalise et on continue : une requête
// qui échoue ne doit pas couper le service (ni remettre à zéro les compteurs de tentatives de connexion).
process.on('unhandledRejection', (raison) => {
  console.error('[unhandledRejection]', raison)
})

const app = await createApp()
app.listen(PORT, '0.0.0.0', () => console.log(`[abflow-backend] port ${PORT}`))
