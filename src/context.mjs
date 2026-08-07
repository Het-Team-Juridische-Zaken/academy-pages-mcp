// Draagt de tokens van de ingelogde gebruiker door naar de tool-aanroepen,
// zonder dat elke functie het token als argument hoeft te krijgen.
// In de webmodus zet de server per request een tokenProvider klaar; in de
// lokale (stdio) modus is dit leeg en valt auth.mjs terug op device-code.
import { AsyncLocalStorage } from "node:async_hooks";

export const userContext = new AsyncLocalStorage();
