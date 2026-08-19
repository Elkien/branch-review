# Branch Review

Vedi in un colpo solo **tutti i file che hai toccato in un branch**, editabili direttamente nel diff del pannello Source Control, e riporta le correzioni sul branch pronte da committare.

Non è una pull request e non tocca il remoto: guarda solo il tuo lavoro locale.

## Flussi

| | |
|---|---|
| **Start** | Capisce da dove è partito il branch, crea un branch volatile `_review/<branch>` e ci mostra sotto *Changes* tutto il diff del tuo lavoro. Edita e salva. |
| **Finish** | Riporta le correzioni sul tuo branch come modifiche non committate e apre il pannello Git: il messaggio lo scrivi tu. I commit di sviluppo restano intatti. |
| **Pause / Resume** | Sospende lasciando il repo pulito per cambiare branch, e riprende con le correzioni al loro posto. Sopravvive al riavvio di VS Code. |
| **Abort** | Torna al branch e scarta le correzioni (una patch di backup resta comunque salvata). |

Durante la review barra di stato e barra del titolo diventano **gialle**; il clic sulla barra apre l'unico menu con Finish, Pause e Abort.

Se esci dal branch volatile senza mettere in pausa, l'estensione se ne accorge e recupera da sola: salva le correzioni, ripulisce il branch in cui sei finito, mette la review in pausa. Chiede solo se su quel branch c'è lavoro che non viene dalla review.

## Come funziona, e perché

- **`merge-base` col branch di partenza, non la sua punta.** Vedi solo i tuoi commit, e non c'è mai un conflitto da risolvere.
- **Branch di partenza dal reflog di HEAD** (`checkout: moving from X to Y`): git non lo registra altrove. È informazione locale ed effimera, quindi viene validata e, se non regge, te lo chiede.
- **`reset --mixed`, non `--soft`.** Con i file in stage VS Code apre il lato destro del diff in sola lettura: non potresti editare.
- **`git add -N` sui file creati dal branch**, altrimenti tornerebbero untracked e la patch finale li cancellerebbe.
- **Correzioni calcolate verso il commit originale**, non con `git diff`: così non si perdono se le metti in stage durante la review.
- **Auto-stash** del lavoro in corso all'avvio, restituito a fine review: altrimenti si mescolerebbe al diff e un Abort lo cancellerebbe.
- **Colori nelle impostazioni utente**, mai in quelle del workspace: `.vscode/settings.json` finirebbe nel diff che stai rivedendo.

Rete di sicurezza: il ref del tuo branch non viene mai toccato, ogni ripristino è preceduto da una patch in `.git/branch-review/` e da un `git stash create`, e allo startup lo stato salvato viene riconciliato col repo reale invece di essere creduto sulla fiducia.

## Installazione

```bash
npm install
npm run package
code --install-extension branch-review-0.1.0.vsix --force
```

Poi ricarica la finestra. In alternativa: pannello Extensions → `...` → *Install from VSIX...*.

Le estensioni stanno tutte in `~/.vscode/extensions`, ma **l'abilitazione è per profilo**: `--install-extension` la registra solo nel profilo corrente. Per gli altri:

```bash
code --profile "Nome Profilo" --install-extension branch-review-0.1.0.vsix --force
```

Per svilupparci sopra: apri la cartella e premi `F5` (`npm run watch` per ricompilare a ogni salvataggio).

## Impostazioni

| Chiave | Default | |
|---|---|---|
| `branchReview.baseBranch` | `""` | Forza il branch di partenza, saltando il rilevamento |
| `branchReview.alwaysAskBase` | `false` | Chiedi sempre invece di rilevare dal reflog |
| `branchReview.tintWorkbench` | `true` | Colora barra di stato e titolo durante la review |
| `branchReview.tintColor` | `#e2b203` | Colore della modalità review |
| `branchReview.tintColorEscaped` | `#c9372c` | Colore quando la review è fuori posto |
| `branchReview.tempBranchPrefix` | `_review/` | Prefisso del branch volatile |
| `branchReview.finishAction` | `leave` | `leave` / `commit` / `ask` |
| `branchReview.commitMessage` | `review fixes` | Messaggio proposto se `finishAction` è `commit` |

## Limiti

- Una review per volta, per workspace.
- I file non tracciati creati durante la review restano sul disco ma non entrano nella patch.
- Se il branch ha creato file nuovi, lo *Stash & Checkout* proposto da VS Code fallisce (`Entry '...' not uptodate`): è un limite di `git stash` con i file intent-to-add. Non è un danno, ma il messaggio non spiega la causa — usa Pause.
- Nel recupero dopo una fuga, una correzione che rendesse un file identico alla versione del branch di arrivo non verrebbe riconosciuta come tua.
- Il menu dei branch elenca i 40 più recenti. Niente submodule ricorsivi né worktree multipli.

## Licenza

MIT
