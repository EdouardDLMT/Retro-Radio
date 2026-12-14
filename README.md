# VICE FM

PWA radio offline, rétro 80's (ambiance Vice City). Tes MP3 importés une seule fois depuis l'app Fichiers deviennent des **stations FM** : une bande 87.5 → 108.0 qui défile en continu, comme un poste autoradio. Aucune notion de début ou de fin de morceau : tu ouvres l'app, tu tombes en plein milieu de l'antenne.

## Le modèle autoradio

- **Chaque MP3 = une station** : fréquence fixe attribuée à l'import sur la bande FM.
- **Horloge radio persistante** (epoch en base) : la position dans un morceau est `(maintenant − epoch) % durée`. Rien n'est jamais affiché — pas de temps écoulé, pas de barre de progression. À la place : l'**heure réelle**, comme sur un poste.
- **Cadran de fréquence** avec aiguille : ⏮/⏭ balayent les stations, avec **souffle de statique** (WebAudio) pendant le tuning.
- **Bandeau RDS défilant** (station + morceau en cours) et **indicateur de signal** — pure ambiance.
- **Bouton power ⏻** (SVG) uniquement : pas de pause. Éteinte, la radio « continue d'émettre » : en la rallumant, tu reprends au temps de l'antenne.
- **Presets 1–6** façon autoradio : appui long = mémoriser la station, appui court = y retourner.
- **Volume** en bas du poste, mémorisé.
- **Réglages cachés** : appui long sur le logo → + STATIONS / RESET.
- Les durées servent seulement à l'enchaînement automatique en fin de morceau ; elles sont corrigées à la volée via `durationchange` (contournement des durées VBR erronées de Safari).

## Offline / iOS

- Import unique → blobs MP3 dans IndexedDB, `navigator.storage.persist()`.
- Service worker pour l'app shell, zéro ressource externe (icônes locales, pas de CDN ni police distante).
- iOS 18 / iPhone XS : standalone, safe areas, Media Session (⏮ ⏸ ⏭ écran verrouillé, mappés sur tuning/power).

## Installation sur iPhone XS (iOS 18)

1. Ouvre https://edouarddlmt.github.io/Retro-Radio/ dans Safari.
2. Safari → Partager → **Sur l'écran d'accueil**.
3. Ouvre VICE FM depuis l'icône, importe tes MP3, appuie sur ⏻ (le geste est requis par iOS).
4. Mode avion : l'application et la musique continuent de fonctionner.

## Fichiers

| Fichier | Rôle |
| --- | --- |
| `index.html` | Structure : façade autoradio (cadran, RDS, presets) + vue import |
| `styles.css` | Look néon sunset 80's |
| `app.js` | Base IndexedDB, moteur radio (horloge persistante, tuning, statique), presets |
| `sw.js` | Cache offline de l'app shell |
| `manifest.webmanifest` | Manifeste PWA |
| `*.png` | Icônes locales |
