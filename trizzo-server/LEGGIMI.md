# TRizzo – server delle stanze

Piccolo server che fa da "postino" tra i due giocatori di una partita online:

- chi preme **CREA STANZA** riceve un codice di 6 caratteri;
- l'amico preme **ENTRA CON CODICE** e lo inserisce;
- il server passa i messaggi tra i due finché la partita non finisce.

Non conosce le regole del gioco e non salva niente.

## Metterlo online (Render, piano gratuito)

1. Carica `server.js`, `package.json` e questo file in un repository GitHub (`trizzo-server`).
2. Su render.com: **New → Web Service** → scegli il repository.
3. Region **Frankfurt**, Build Command `npm install`, Start Command `node server.js`, Instance Type **Free**.
4. Quando è **Live**, apri l'indirizzo: deve comparire "TRizzo server ok".

Il gioco usa `wss://trizzo-server.onrender.com`. Se l'indirizzo è diverso si può:
- rifare le build con l'indirizzo giusto in `scripts/net.gd` (`DEFAULT_SERVER`), oppure
- mettere accanto al gioco un file `server.txt` con dentro l'indirizzo (es. `wss://trizzo-server-ab12.onrender.com`).

## Provarlo sul proprio computer

```
npm install
node server.js                 # ascolta sulla porta 8080
```
e avviare il gioco con `-- --server ws://127.0.0.1:8080`.
