// OAuth voor de remote connector.
// De server is tegelijk een OAuth-resource en een dunne authorization server die de
// login FEDEREERT naar Entra (Microsoft). Claude doet authorization code + PKCE naar
// deze server; de server logt de gebruiker in bij Entra, mint daarna een eigen access
// token dat gekoppeld is aan het Entra-account van die gebruiker, en de tools werken
// vervolgens namens die persoon (delegated, Optie A).
//
// v1 - moet na de deploy live getest worden met Claude. Opslag is in-memory (bedoeld
// voor 1 container-instance). Voor schalen naar meerdere instances is gedeelde opslag
// nodig (bijvoorbeeld Redis). Geen secrets in de code: die komen via omgeving/Key Vault.

import { ConfidentialClientApplication, CryptoProvider } from "@azure/msal-node";
import { randomBytes, createHash } from "node:crypto";
import { userContext } from "./context.mjs";

const CLIENT_ID = process.env.GRAPH_CLIENT_ID;
const CLIENT_SECRET = process.env.GRAPH_CLIENT_SECRET;
const TENANT = process.env.GRAPH_TENANT || "stamadvocaten.onmicrosoft.com";
const BASE_URL = (process.env.PUBLIC_BASE_URL || "http://localhost:8080").replace(/\/+$/, "");
const ENTRA_REDIRECT = `${BASE_URL}/entra/callback`;
const GRAPH_SCOPES = ["Sites.ReadWrite.All", "offline_access", "openid", "profile"];

// Lazy: pas construeren wanneer de login echt gebruikt wordt. Zo start de dienst ook
// als de secret nog niet is geconfigureerd (health + discovery blijven werken).
let _client = null;
function getCca() {
  if (!_client) {
    if (!CLIENT_SECRET) throw new Error("GRAPH_CLIENT_SECRET is niet geconfigureerd");
    _client = new ConfidentialClientApplication({
      auth: { clientId: CLIENT_ID, authority: `https://login.microsoftonline.com/${TENANT}`, clientSecret: CLIENT_SECRET },
    });
  }
  return _client;
}
const pkce = new CryptoProvider();

const clients = new Map();   // client_id -> { redirect_uris }
const pending = new Map();   // entraState -> { claudeRedirect, claudeState, codeChallenge, entraVerifier }
const authCodes = new Map(); // mcpCode -> { homeAccountId, codeChallenge, expiresAt }
const tokens = new Map();    // access_token -> { homeAccountId, expiresAt }

const rnd = (n = 32) => randomBytes(n).toString("base64url");
const sha256 = (v) => createHash("sha256").update(v).digest("base64url");

export function mountOAuth(app) {
  // Discovery (publiek)
  app.get("/.well-known/oauth-protected-resource", (_req, res) =>
    res.json({ resource: BASE_URL, authorization_servers: [BASE_URL] }));

  app.get("/.well-known/oauth-authorization-server", (_req, res) =>
    res.json({
      issuer: BASE_URL,
      authorization_endpoint: `${BASE_URL}/authorize`,
      token_endpoint: `${BASE_URL}/token`,
      registration_endpoint: `${BASE_URL}/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    }));

  // Dynamic client registration
  app.post("/register", (req, res) => {
    const client_id = "mcp-" + rnd(8);
    clients.set(client_id, { redirect_uris: req.body?.redirect_uris || [] });
    res.status(201).json({ client_id, redirect_uris: req.body?.redirect_uris || [], token_endpoint_auth_method: "none" });
  });

  // Authorize -> stuur de gebruiker naar Entra
  app.get("/authorize", async (req, res) => {
    try {
      const { redirect_uri, state, code_challenge } = req.query;
      if (!redirect_uri || !code_challenge) return res.status(400).send("Ongeldig authorize-verzoek");
      const { verifier, challenge } = await pkce.generatePkceCodes();
      const entraState = rnd(16);
      pending.set(entraState, { claudeRedirect: redirect_uri, claudeState: state || "", codeChallenge: code_challenge, entraVerifier: verifier });
      const url = await getCca().getAuthCodeUrl({ scopes: GRAPH_SCOPES, redirectUri: ENTRA_REDIRECT, codeChallenge: challenge, codeChallengeMethod: "S256", state: entraState });
      res.redirect(url);
    } catch (e) { res.status(500).send("Authorize-fout: " + e.message); }
  });

  // Entra callback -> mint onze eigen code voor Claude
  app.get("/entra/callback", async (req, res) => {
    try {
      const p = pending.get(req.query.state);
      if (!p) return res.status(400).send("Onbekende state");
      pending.delete(req.query.state);
      const result = await getCca().acquireTokenByCode({ code: req.query.code, scopes: GRAPH_SCOPES, redirectUri: ENTRA_REDIRECT, codeVerifier: p.entraVerifier });
      const mcpCode = rnd(24);
      authCodes.set(mcpCode, { homeAccountId: result.account?.homeAccountId, codeChallenge: p.codeChallenge, expiresAt: Date.now() + 5 * 60 * 1000 });
      const sep = p.claudeRedirect.includes("?") ? "&" : "?";
      res.redirect(`${p.claudeRedirect}${sep}code=${mcpCode}&state=${encodeURIComponent(p.claudeState)}`);
    } catch (e) { res.status(500).send("Entra-callback-fout: " + e.message); }
  });

  // Token -> Claude wisselt onze code in
  app.post("/token", (req, res) => {
    const { code, code_verifier, grant_type } = req.body || {};
    if (grant_type !== "authorization_code") return res.status(400).json({ error: "unsupported_grant_type" });
    const rec = authCodes.get(code);
    if (!rec || rec.expiresAt < Date.now()) return res.status(400).json({ error: "invalid_grant" });
    authCodes.delete(code);
    if (!code_verifier || sha256(code_verifier) !== rec.codeChallenge) return res.status(400).json({ error: "invalid_grant", error_description: "PKCE mismatch" });
    const access_token = rnd(32);
    tokens.set(access_token, { homeAccountId: rec.homeAccountId, expiresAt: Date.now() + 8 * 60 * 60 * 1000 });
    res.json({ access_token, token_type: "Bearer", expires_in: 8 * 60 * 60 });
  });

  // Middleware: bescherm /mcp en zet de tokenProvider van de gebruiker klaar
  return async function requireUser(req, res, next) {
    const m = (req.headers["authorization"] || "").match(/^Bearer\s+(.+)$/i);
    const rec = m && tokens.get(m[1]);
    if (!rec || rec.expiresAt < Date.now()) {
      res.setHeader("WWW-Authenticate", `Bearer resource_metadata="${BASE_URL}/.well-known/oauth-protected-resource"`);
      return res.status(401).json({ error: "invalid_token" });
    }
    const account = await getCca().getTokenCache().getAccountByHomeId(rec.homeAccountId);
    if (!account) return res.status(401).json({ error: "invalid_token", error_description: "account niet gevonden" });
    const tokenProvider = async (scopes) => (await getCca().acquireTokenSilent({ account, scopes })).accessToken;
    userContext.run({ tokenProvider, account }, () => next());
  };
}
