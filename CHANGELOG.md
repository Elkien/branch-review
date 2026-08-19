# Changelog

Tutte le modifiche degne di nota di Branch Review.

Il formato segue [Keep a Changelog](https://keepachangelog.com/it/1.1.0/)
e il progetto usa il [versionamento semantico](https://semver.org/lang/it/).

## [0.1.0]

Prima versione.

### Aggiunto

- **Start Interactive Review**: mostra in *Changes* tutti i file toccati dal branch,
  editabili direttamente nel diff, tramite un branch volatile resettato sul punto di fork.
- **Rilevamento del branch di partenza** dal reflog di HEAD, con scelta manuale come fallback:
  il menu elenca i branch locali ordinati per punto di fork più vicino.
- **Finish Review & Apply Fixes**: riporta le correzioni sul branch di origine come modifiche
  non committate, lasciando intatti i commit di sviluppo.
- **Pause / Resume**: sospende la review lasciando il repo pulito per cambiare branch,
  e la riprende con le correzioni al loro posto.
- **Recupero automatico** se esci dal branch volatile senza mettere in pausa, con rilevamento
  via watcher su `.git/HEAD`.
- **Auto-stash** delle modifiche in corso all'avvio, restituite a fine review.
- **Colorazione del workbench** durante la review (gialla) e quando è fuori posto (rossa).
- Patch di backup in `.git/branch-review/` e commit di stash penzolante prima di ogni ripristino.
