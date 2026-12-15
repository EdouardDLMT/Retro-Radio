# VICE FM

PWA radio offline, rétro 80's (ambiance Vice City). Tes MP3 importés une seule fois depuis l'app Fichiers deviennent des **stations FM** : une bande 87.5 → 108.0 qui défile en continu, comme un poste autoradio. Aucune notion de début ou de fin de morceau : tu ouvres l'app, tu tombes en plein milieu de l'antenne.

## Le modèle autoradio

- **Chaque MP3 = une station** : fréquence fixe attribuée à l'import sur la bande FM (206 stations maximum, pas de 0.1).
- **Horloge radio persistante** (epoch en base) : la position dans un morceau est `(maintenant − epoch + phase) % durée`. Rien n'est affiché — pas de temps écoulé, pas de barre de progression. À la place : l'**heure réelle**, comme sur un poste.
- **Cadran de fréquence** avec aiguille (recalée au redimensionnement) : ⏮/⏭ balayent les stations, avec **souffle de statique** (WebAudio) pendant le tuning. Les appuis rapides sont mis en file d'attente.
- **Bandeau RDS défilant** et **indicateur de signal** — pure ambiance.
- **Bouton power ⏻** uniquement : pas de pause. Un seul appui suffit toujours, y compris après une interruption iOS (appel, Siri…).
- **Presets 1–6** : appui long (ou Maj+clic au clavier) = mémoriser, appui court = y retourner.
- **Volume** en bas du poste, mémorisé.
- **Réglages cachés** : appui long sur le logo (ou Entrée quand il a le focus) → + STATIONS / PISTES / RESET.
- **PISTES** : liste des stations, suppression unitaire, compteur ⚠ des erreurs de décodage (persistant).
- **MP3 corrompus** : jusqu'à 3 sauts de +3 s sur la même station, puis passage à la suivante. Erreurs en cascade → la radio s'éteint proprement.

## Offline / iOS

- Import unique → MP3 dans IndexedDB (store `blobs`), métadonnées séparées (store `tracks`) : le démarrage ne charge plus les fichiers audio. Migration automatique depuis l'ancienne base (v1 → v2).
- Import robuste : délai max de lecture des métadonnées, arrêt propre et message si le stockage est plein.
- `navigator.storage.persist()`.
- Service worker **réseau d'abord** : la dernière version est récupérée dès qu'il y a du réseau, le cache sert hors ligne.
- iOS 18 / iPhone XS : standalone, safe areas, Media Session (⏮ ⏸ ⏭ écran verrouillé, mappés sur tuning/power).

## Installation sur iPhone XS (iOS 18)

1. Ouvre https://<scrubbed-url-domain>/Retro-Radio/ dans Safari.
2. Safari → Partager → **Sur l'écran d'accueil**.
3. Ouvre VICE FM depuis l'icône, importe tes MP3, appuie sur ⏻ (le geste est requis par iOS).
4. Mode avion : l'application et la musique continuent de fonctionner.

## Debug

Mettre `DEBUG = true` en haut de `app.js` pour activer les logs console et le journal affiché dans les réglages.

## Fichiers

| Fichier | Rôle |
| --- | --- |
| `index.html` | Structure : façade autoradio (cadran, RDS, presets) + vue import |
| `styles.css` | Look néon sunset 80's |
| `app.js` | Base IndexedDB, moteur radio (horloge persistante, tuning, statique), presets, import |
| `sw.js` | Cache offline de l'app shell (réseau d'abord) |
| `manifest.webmanifest` | Manifeste PWA |
| `*.png` | Icônes locales |
