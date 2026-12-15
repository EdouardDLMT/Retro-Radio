# VICE FM

PWA radio offline, rétro 80's (ambiance Vice City). Tes MP3 importés une seule fois depuis l'app Fichiers deviennent des **stations FM** : une bande 87.5 → 108.0 qui défile en continu, comme un poste autoradio. Aucune notion de début ou de fin de morceau : tu ouvres l'app, tu tombes en plein milieu de l'antenne.

## Le modèle autoradio

- **Chaque MP3 = une station** : fréquence fixe attribuée à l'import sur la bande FM (206 fréquences ; au-delà, des stations partagent une fréquence).
- **Horloge radio persistante** (epoch en base) : la position dans un morceau est `(maintenant − epoch + phase) % durée`. Rien n'est jamais affiché — pas de temps écoulé, pas de barre de progression. À la place : l'**heure réelle**, comme sur un poste.
- **Cadran de fréquence** avec aiguille (recalée à la rotation / au redimensionnement) : ⏮/⏭ balayent les stations, avec **souffle de statique** (WebAudio) pendant le tuning. Les appuis rapides sont mis en file : le dernier gagne.
- **Fin de morceau** : la radio passe automatiquement à la station suivante.
- **Bandeau RDS défilant** (station + morceau en cours) et **indicateur de signal** — pure ambiance.
- **Bouton power ⏻** (SVG) uniquement : pas de pause. Éteinte, la radio « continue d'émettre » : en la rallumant, tu reprends au temps de l'antenne. Si iOS coupe le son (appel, Siri, autre app), la radio passe à l'état éteint : un seul appui sur ⏻ suffit pour la relancer.
- **Presets 1–6** façon autoradio : appui long (ou Maj+Entrée au clavier) = mémoriser la station, appui court = y retourner.
- **Volume** en bas du poste, mémorisé.
- **Réglages cachés** : appui long sur le logo (ou Entrée quand il a le focus) → nombre de stations, **+ STATIONS**, **PISTES**, **RESET**.
- **PISTES** : liste des stations avec suppression individuelle. Un ⚠ (n) signale un MP3 qui a déjà produit des erreurs de décodage.

## Robustesse

- **MP3 corrompus** : en cas d'erreur de décodage, saut de +3 s sur la même station (3 tentatives par station), puis passage à la suivante. Le compteur ⚠ est conservé en base.
- **Zapping en rafale** limité par une garde de 10 s : le passage à la station suivante est différé, la radio ne reste jamais muette.
- **Durées** : corrigées à la volée via `durationchange` / `ended` (contournement des durées VBR erronées de Safari). Seules les métadonnées sont réécrites, jamais le MP3.
- **Import** : lecture de durée limitée à 8 s par fichier ; en cas de stockage plein (`QuotaExceededError`), l'import s'arrête proprement et indique combien de stations ont été enregistrées.

## Offline / iOS

- Import unique → blobs MP3 dans IndexedDB (store `tracks`), métadonnées séparées (store `info`) pour ne pas charger tous les MP3 en mémoire au démarrage. Migration automatique depuis la v1. `navigator.storage.persist()`.
- Service worker : HTML/JS/CSS en **réseau d'abord** (mise à jour automatique dès qu'on est en ligne), icônes en cache d'abord ; tout reste disponible hors ligne. Incrémenter `CACHE` dans `sw.js` à chaque release.
- Zéro ressource externe (icônes locales, pas de CDN ni police distante).
- iOS 18 / iPhone XS : standalone, safe areas, Media Session (⏮ ⏯ ⏭ écran verrouillé, mappés sur tuning/power).

## Diagnostic

Ajoute `?debug` à l'URL (ex. `https://<scrubbed-url-domain>/Retro-Radio/?debug%60) pour afficher les logs console et le journal des 8 derniers événements dans les réglages. Désactivé par défaut.

## Installation sur iPhone XS (iOS 18)

1. Ouvre https://<scrubbed-url-domain>/Retro-Radio/ dans Safari.
2. Safari → Partager → **Sur l'écran d'accueil**.
3. Ouvre VICE FM depuis l'icône, importe tes MP3, appuie sur ⏻ (le geste est requis par iOS).
4. Mode avion : l'application et la musique continuent de fonctionner.

## Fichiers

| Fichier | Rôle |
| --- | --- |
| `index.html` | Structure : façade autoradio (cadran, RDS, presets) + vue import |
| `styles.css` | Look néon sunset 80's |
| `app.js` | Base IndexedDB (v2 : `tracks` / `info` / `meta`), moteur radio (horloge persistante, tuning, statique), presets, gestion des pistes |
| `sw.js` | Cache offline de l'app shell |
| `manifest.webmanifest` | Manifeste PWA |
| `CHANGELOG.md` | Historique des versions |
| `*.png` | Icônes locales |
