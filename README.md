# Branch Review

Hai fatto dieci commit piccoli su un branch per un unico sviluppo. Ora vuoi **vedere tutto quello che hai toccato**, tutto insieme, sistemare quello che non va e committare le correzioni. Questa estensione fa esattamente questo, dentro il pannello Source Control di VS Code.

Non è una pull request e non c'entra col remoto: la PR la apri dopo, se la apri. Qui si guarda solo il tuo lavoro locale.

## Come funziona

**Start Interactive Review**

1. Capisce da solo da quale branch sei partito, leggendo il reflog di HEAD. Se non ci riesce te lo chiede, proponendo per primo quello da cui ti sei staccato più di recente e dicendoti per ognuno quanti commit hai fatto da lì in poi.
2. Crea un branch volatile `_review/<tuo-branch>` e ci fa `git reset --mixed` sul **punto di fork**.
3. Il pannello Source Control mostra sotto **Changes** tutti i file che hai toccato in questo sviluppo. Apri i diff, edita nel riquadro di destra, salva.

Se il rilevamento sbaglia, la notifica d'avvio ha il pulsante *Cambia punto di partenza*: rifai la scelta a mano tenendoti le correzioni già fatte. Con `branchReview.alwaysAskBase` torni a scegliere ogni volta.

**Finish Review & Apply Fixes**

1. Cattura le correzioni fatte durante la review.
2. Torna sul tuo branch e cancella quello volatile.
3. Riapplica le correzioni come modifiche non committate e apre il pannello Git: scrivi il messaggio e committi tu, con i commit di sviluppo rimasti intatti.

Le correzioni di review sono lavoro *in più* rispetto ai commit di sviluppo, quindi meritano un commit proprio: per questo il default è lasciartele nel working tree e non c'è nessuna opzione di amend. Se preferisci che il commit lo faccia l'estensione, metti `branchReview.finishAction` su `commit`.

**Pause Review** — quando devi cambiare branch a metà

Mette da parte le correzioni fatte finora in una patch, ti riporta sul tuo branch e cancella quello volatile: il repo resta **pulito** e cambi branch senza attriti. La barra di stato diventa *Review in pausa* e ti dice quante correzioni tiene da parte. Con **Resume** ricrei il branch volatile, ritrovi tutti i file in Changes e le correzioni tornano al loro posto — anche dopo giorni o dopo un riavvio di VS Code. Se nel frattempo il branch ha nuovi commit te lo dice e ricalcola il punto di fork.

Se esci dal branch volatile **senza** passare da Pause, l'estensione se ne accorge sorvegliando `.git/HEAD` e recupera da sola: salva le tue correzioni, ripulisce il branch in cui sei finito e mette la review in pausa, dicendoti cosa ha fatto. Non ti chiede nulla — a meno che sul branch di arrivo non ci siano modifiche che *non* vengono dalla review, nel qual caso chiede prima di scartarle.

Copre anche il caso in cui accetti lo **Stash & Checkout** proposto da VS Code: lì le correzioni finiscono dentro uno stash `WIP on _review/...` insieme a tutto il diff del branch, e vengono estratte da quello.

**Abort Review** annulla tutto e torna al tuo branch; le modifiche scartate restano comunque salvate come patch.

## Il workbench si colora

Mentre la review è attiva, barra di stato e barra del titolo diventano **gialle**: da qualsiasi punto dell'editor vedi subito che quello non è il tuo branch normale. Se esci dal branch volatile senza mettere in pausa diventano **rosse**. In pausa tornano normali, perché in pausa il repo *è* normale.

I colori vengono scritti nelle impostazioni **utente**, mai in quelle del workspace: `.vscode/settings.json` finirebbe dritto nel diff che stai rivedendo. I tuoi eventuali `workbench.colorCustomizations` vengono salvati e rimessi a posto a fine review. Si spegne con `branchReview.tintWorkbench`.

## Se hai lavoro in corso non committato

Non ti blocca: te lo mette da parte in uno stash e te lo restituisce a fine review — al Finish, al Pause e all'Abort. Serve perché altrimenti le modifiche in sospeso finirebbero mescolate al diff del branch, indistinguibili dalle correzioni, e un Abort te le cancellerebbe. Lo stash viene riapplicato **dopo** le correzioni, e se non si riapplica il messaggio ti dà lo sha per recuperarlo a mano.

## Da dove viene il branch di partenza

Git non lo registra: un branch è solo un puntatore a un commit, e il grafo non conserva "creato da develop". Lo sa però il reflog di HEAD, dove la voce `checkout: moving from develop to feature` più vecchia è la creazione del branch. È informazione **locale ed effimera**: manca nei cloni freschi e scade col reflog. Per questo il candidato viene validato (esiste, ha storia in comune, e da lì hai davvero dei commit) e, se non regge, si torna a chiedertelo.

## Punto di fork, non punta del branch

La base è sempre il `merge-base` con il branch di partenza, mai la sua punta. Due conseguenze, entrambe volute:

- se nel frattempo `main` è andato avanti, quei commit **non** compaiono nella review — non sono roba tua;
- non c'è nessun conflitto da risolvere, mai. Non stai simulando un merge, stai guardando il tuo lavoro.

Solo branch **locali**: nessun `fetch`, nessun `origin`, niente rete.

## Perché `--mixed` e non `--soft`

Con `reset --soft` i file finiscono sotto *Staged Changes*, e lì VS Code apre il lato destro del diff sull'indice, in sola lettura: non potresti editare. Con `--mixed` finiscono sotto *Changes* e il lato destro è il file vero, editabile. In più i file **creati** dal branch vengono marcati `git add -N`, altrimenti tornerebbero untracked e la patch finale li cancellerebbe.

## Perché il diff è calcolato verso il commit originale

Se durante la review metti in stage una correzione, questa si fonde nell'indice e `git diff` non la vedrebbe più. Confrontare il working tree con il commit su cui era il branch quando hai iniziato cattura le correzioni **a prescindere dallo stage**.

## Sicurezza

- La review parte solo con working tree pulito, fuori da merge/rebase in corso e non in HEAD detached.
- Il ref del tuo branch non viene mai toccato: i commit non possono andare persi.
- Prima di ripristinare, le correzioni vengono salvate in `.git/branch-review/*.patch` e in un commit di stash penzolante (`git stash create`), recuperabile anche se `git apply` fallisce.
- Se ricarichi la finestra a review attiva, lo stato viene ricontrollato contro il repo reale invece di essere creduto sulla fiducia.

## Installazione

Non serve nessun installer: il `.vsix` **è** il pacchetto di installazione (uno zip con manifest e codice). VS Code non ha un eseguibile separato per le estensioni, e il bundle è autosufficiente — nessuna dipendenza da installare sulla macchina di destinazione.

### Build e installazione

```bash
npm install
npm run package                                        # genera branch-review-0.1.0.vsix
code --install-extension branch-review-0.1.0.vsix
```

Poi **ricarica la finestra** (`Ctrl+Shift+P` → *Reload Window*).

In alternativa dalla UI: pannello Extensions → menu `...` in alto → *Install from VSIX...*.

### Se usi più profili di VS Code

Sul disco esiste **una sola copia** dell'estensione (`~/.vscode/extensions/local.branch-review-0.1.0`), ma ogni profilo decide quali attivare. `code --install-extension` la registra **solo nel profilo corrente**: è il motivo per cui dopo l'installazione la vedi in un profilo e non nell'altro.

Per installarla in un profilo specifico:

```bash
code --profile "Nome Profilo" --install-extension branch-review-0.1.0.vsix --force
```

I nomi dei profili sono quelli che vedi nel selettore in basso a sinistra (icona ingranaggio → *Profiles*); l'elenco completo sta in `%APPDATA%/Code/User/globalStorage/storage.json` sotto `userDataProfiles`.

### Aggiornare dopo una modifica

```bash
npm run package && code --install-extension branch-review-0.1.0.vsix --force
```

Il `--force` sovrascrive la versione installata anche a numero di versione invariato. Ricarica la finestra dopo. Installando da `.vsix` non ci sono aggiornamenti automatici: ogni modifica va ripacchettata e reinstallata a mano (per averli servirebbe pubblicarla, anche su un marketplace privato via Azure DevOps).

### Darla a un collega

Passagli il file `.vsix` e basta: lo installa con uno dei modi qui sopra.

### Svilupparci sopra

Apri la cartella in VS Code e premi `F5`: si apre una finestra Extension Development Host con l'estensione caricata dai sorgenti, senza doverla impacchettare. `npm run watch` ricompila a ogni salvataggio.

## Comandi

- **review non attiva** → icona pull-request nel titolo di Source Control (o Palette: `Branch Review: Start Interactive Review`)
- **review attiva** → la voce gialla nella barra di stato, che apre il menu con *Finish*, *Pause* e *Abort*. Il menu mostra anche quanti file hai corretto finora.
- **review in pausa** → la stessa voce, non più gialla, con *Resume* e *Abort*.
- **review fuori posto** → voce rossa: hai lasciato il branch volatile, clic per recuperare.

I comandi restano tutti disponibili singolarmente in Palette (`branchReview.finish`, `branchReview.pause`, `branchReview.resume`, `branchReview.abort`, `branchReview.status`) se vuoi assegnarci una scorciatoia da tastiera.

## Impostazioni

| Chiave | Default | Cosa fa |
|---|---|---|
| `branchReview.baseBranch` | `""` | Forza il branch di partenza, saltando il rilevamento |
| `branchReview.alwaysAskBase` | `false` | Chiedi sempre invece di rilevare dal reflog |
| `branchReview.tintWorkbench` | `true` | Colora barra di stato e titolo durante la review |
| `branchReview.tintColor` | `#e2b203` | Colore della modalità review |
| `branchReview.tintColorEscaped` | `#c9372c` | Colore quando la review è fuori posto |
| `branchReview.tempBranchPrefix` | `_review/` | Prefisso del branch volatile |
| `branchReview.finishAction` | `leave` | `leave` / `commit` / `ask` |
| `branchReview.commitMessage` | `review fixes` | Messaggio proposto se `finishAction` è `commit` |

## Limiti noti

- I file **non tracciati** creati durante la review restano sul disco ma non entrano nella patch: non vengono persi, semplicemente non fanno parte del meccanismo.
- Una review per volta: con una in pausa non puoi aprirne un'altra, va prima ripresa o annullata.
- Nel recupero dopo una fuga, una correzione che rendesse un file *identico* alla versione del branch in cui sei finito non verrebbe riconosciuta come tua. Caso di laboratorio, ma esiste.
- Se il branch ha creato file nuovi, lo *Stash & Checkout* proposto da VS Code fallisce (`error: Entry '...' not uptodate`): è un limite di `git stash` con i file marcati intent-to-add. Non è un danno — resti sul branch volatile — ma il messaggio non spiega la causa. Usa Pause.
- Il menu dei branch elenca i 40 più recenti.
- Non gestisce submodule ricorsivi né worktree multipli sullo stesso repo.
