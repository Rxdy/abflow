import { createApp } from 'vue'
import App from './App.vue'
import router from './router/index'
import { ensureFreshToken, ensureMediaCookie } from './composables/useAuth'

createApp(App).use(router).mount('#app')

// Le cookie de média dure 2 h : on le renouvelle en arrière-plan (ensureMediaCookie ne contacte le serveur qu'au bout
// de 30 min), pour qu'une page restée ouverte continue d'afficher ses photos sans changer leurs adresses.
setInterval(() => {
  void ensureFreshToken().then((connecte) => (connecte ? ensureMediaCookie() : undefined))
}, 5 * 60 * 1000)
