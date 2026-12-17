import { createHmac, timingSafeEqual } from "node:crypto";
import type { Request, RequestHandler } from "express";

/**
 * Accesso riservato all'anteprima pubblica.
 *
 * Due modi di entrare, attivabili insieme o separatamente da variabili
 * d'ambiente:
 *
 * - **Link d'invito** (`APP_INVITE_KEY`): chi apre `/?invito=<chiave>` entra
 *   senza alcuna finestra di login. Il server lascia un cookie e ripulisce
 *   l'indirizzo, così la chiave non resta nella barra né nella cronologia
 *   delle pagine successive. È il modo pensato per chi prova l'esperienza:
 *   un clic e si è dentro, anche da un tablet su cui digitare una password
 *   è scomodo.
 * - **Password** (`APP_PASSWORD`): autenticazione HTTP di base. Nessuna
 *   pagina di login da costruire: il browser mostra il proprio dialogo.
 *
 * Avvertenze da non ignorare:
 *
 * 1. **Serve HTTPS.** Sia la password sia la chiave nel link viaggiano in
 *    chiaro su http://. Tutti i servizi di hosting citati in docs/deploy.md
 *    forniscono il certificato in automatico.
 * 2. **Non è una misura di sicurezza forte.** Serve a tenere l'anteprima
 *    fuori dai motori di ricerca e dalle mani sbagliate, non a proteggere
 *    dati sensibili. Chi riceve il link può inoltrarlo: per revocarlo si
 *    cambia la chiave, e i cookie già rilasciati smettono di valere.
 * 3. In sala il chiosco gira in locale dentro Electron, con un server
 *    proprio: nulla di tutto questo lo riguarda.
 */
export interface AccessOptions {
  inviteKey: string;
  user: string;
  password: string;
}

const COOKIE_NAME = "kl_invito";
const QUERY_PARAM = "invito";
// Novanta giorni: copre l'intera fase di prova senza che chi ha già cliccato
// il link debba ritrovarlo. Cambiare la chiave invalida comunque tutto.
const COOKIE_MAX_AGE_S = 90 * 24 * 60 * 60;

export function accessGate({ inviteKey, user, password }: AccessOptions): RequestHandler {
  // Nel cookie non va la chiave ma una sua impronta: se il cookie finisse in
  // un registro o in una schermata, non basterebbe a ricostruire il link.
  const token = inviteKey ? createHmac("sha256", inviteKey).update("kandinsky-lab-invito").digest("hex") : "";
  const expectedBasic = password ? Buffer.from(`${user}:${password}`) : null;

  return (req, res, next) => {
    // Vale anche per chi entra: un link inoltrato finito su una pagina
    // pubblica non deve portare l'anteprima nei risultati di ricerca.
    res.set("X-Robots-Tag", "noindex, nofollow");

    // Il controllo di salute resta aperto: i servizi di hosting lo
    // interrogano senza credenziali e altrimenti riavviano l'applicazione
    // in continuazione credendola guasta.
    if (req.path === "/api/health") return next();

    if (inviteKey) {
      // Percorso e parametri si separano a mano invece di passare da
      // new URL(): un indirizzo come "//?invito=..." (doppia barra, facile
      // da ottenere incollando il link) verrebbe letto come un nome di
      // dominio e farebbe fallire la richiesta con "Invalid URL".
      const raw = req.originalUrl;
      const queryAt = raw.indexOf("?");
      const params = new URLSearchParams(queryAt === -1 ? "" : raw.slice(queryAt + 1));
      const offered = params.get(QUERY_PARAM);

      if (offered !== null && safeEqual(offered, inviteKey)) {
        res.cookie(COOKIE_NAME, token, {
          httpOnly: true,
          sameSite: "lax",
          // Dietro il proxy di Render req.secure è affidabile grazie a
          // "trust proxy"; in locale su http il cookie deve passare lo stesso.
          secure: req.secure,
          maxAge: COOKIE_MAX_AGE_S * 1000,
          path: "/",
        });
        // Si ricarica la stessa pagina senza la chiave: l'esperienza parte
        // da un indirizzo pulito e un'eventuale condivisione dello schermo
        // non mostra il link d'invito.
        if (req.method === "GET") {
          params.delete(QUERY_PARAM);
          // Le barre iniziali si riducono a una: "//qualcosa" come
          // destinazione di un rinvio porterebbe il browser su un altro sito.
          const path = "/" + (queryAt === -1 ? raw : raw.slice(0, queryAt)).replace(/^\/+/, "");
          const rest = params.toString();
          return res.redirect(302, rest ? `${path}?${rest}` : path);
        }
        return next();
      }

      if (token && safeEqual(readCookie(req, COOKIE_NAME) ?? "", token)) return next();
    }

    if (expectedBasic) {
      const header = req.headers.authorization ?? "";
      const [scheme, value] = header.split(" ");
      if (scheme === "Basic" && value) {
        const provided = Buffer.from(value, "base64");
        // Confronto a tempo costante: con un confronto normale la durata
        // della risposta rivela quanti caratteri iniziali sono corretti.
        if (provided.length === expectedBasic.length && timingSafeEqual(provided, expectedBasic)) {
          return next();
        }
      }
      res.set("WWW-Authenticate", 'Basic realm="Kandinsky Lab", charset="UTF-8"');
      return res.status(401).type("text/plain").send("Accesso riservato.");
    }

    // Solo link d'invito, nessuna password: niente dialogo del browser, che
    // chiederebbe credenziali che nessuno ha.
    res
      .status(403)
      .type("text/plain")
      .send("Accesso riservato. Per entrare serve il link d'invito ricevuto da Kansei Studio.");
  };
}

function safeEqual(a: string, b: string) {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/** Lettura minima dell'intestazione Cookie: evita una dipendenza per un solo valore. */
function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}
