# VICE FM

PWA radio offline, rétro 80's (ambiance Vice City) : vos MP3 importés une seule fois depuis l'app Fichiers, stockés dans IndexedDB, et une grille de programme qui défile en continu comme une vraie radio hertzienne.

## Fonctionnement

- **Import unique** : au premier lancement, « IMPORTER DES PISTES » ouvre l'app Fichiers. Les MP3 sont copiés en blobs dans IndexedDB, plus jamais besoin de refaire l'import.
- **Horloge radio persistante** : une heure d'antenne (epoch) est enregistrée en base. La position de lecture d'une piste est `(maintenant − epoch) % durée`. Chaque piste « continue de défiler » en parallèle : revenir sur une piste précédente la retrouve quelques secondes plus loin, comme un direct.
- **Ouverture sur du hasard** : à chaque lancement, l'app démarre sur une piste aléatoire, au point où elle en serait à cet instant.
- **Offline** : le service worker met en cache l'app shell ; les pistes vivent dans IndexedDB. Aucune ressource externe (polices, icônes, CDN).
- **iOS** : `apple-mobile-web-app-capable`, safe areas, Media Session (contrôles écran verrouillé ⏮ ⏸ ⏭), `navigator.storage.persist()` demandé pour protéger la base.

## Installation sur iPhone XS (iOS 18)

1. Servez le dossier en HTTPS (par exemple GitHub Pages) puis ouvrez l'URL dans Safari.
2. Safari → Partager → **Sur l'écran d'accueil**.
3. Ouvrez VICE FM depuis l'icône, importez vos MP3, lancez la lecture une fois (le geste est requis par iOS).
4. Coupez le réseau : l'application et la musique continuent de fonctionner.

## Fichiers

| Fichier | Rôle |
| --- | --- |
| `index.html` | Structure, vues import/lecteur |
| `styles.css` | Look néon sunset 80's |
| `app.js` | Base IndexedDB, moteur radio, Media Session |
| `sw.js` | Cache offline de l'app shell |
| `manifest.webmanifest` | Manifeste PWA |
| `*.png` | Icônes locales |
