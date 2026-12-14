import { DurableObject } from "cloudflare:workers";
import { env, type Env } from "./env.js";

const B2C_TENANT = "wegmansonline.onmicrosoft.com";
const B2C_POLICY = "B2C_1A_WegmansSignupSigninWithPhoneVerification";
const CLIENT_ID = "38c78f8d-d124-4796-8430-1cd476d9a982";
const REDIRECT_URI = "https://www.wegmans.com";
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36";

const SCOPES = [
  `https://${B2C_TENANT}/api.digitaldevelopment.wegmans.cloud/Users.Profile.Read`,
  `https://${B2C_TENANT}/api.digitaldevelopment.wegmans.cloud/Users.Profile.Write`,
  `https://${B2C_TENANT}/api.digitaldevelopment.wegmans.cloud/Google.AddressValidation`,
  `https://${B2C_TENANT}/api.digitaldevelopment.wegmans.cloud/InstacartConnect.Fulfillment`,
  `https://${B2C_TENANT}/api.digitaldevelopment.wegmans.cloud/DigitalCoupons.Offers`,
  `https://${B2C_TENANT}/api.digitaldevelopment.wegmans.cloud/Commerce.SignalR`,
  `https://${B2C_TENANT}/api.digitaldevelopment.wegmans.cloud/InstacartConnect.PostCheckout`,
  `https://${B2C_TENANT}/api.digitaldevelopment.wegmans.cloud/InstacartConnect.Feedback`,
  `https://${B2C_TENANT}/api.digitaldevelopment.wegmans.cloud/Feedback.Write`,
  "openid",
  "profile",
  "offline_access",
].join(" ");

const AUTHORIZE_BASE = `https://myaccount.wegmans.com/${B2C_TENANT}/${B2C_POLICY.toLowerCase()}/oauth2/v2.0/authorize`;
const TOKEN_BASE = `https://myaccount.wegmans.com/${B2C_TENANT}/${B2C_POLICY.toLowerCase()}/oauth2/v2.0/token`;

function base64url(value: Uint8Array | string): string {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function generatePKCE(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: base64url(new Uint8Array(digest)) };
}

interface TokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token?: string;
  id_token?: string;
}

interface StoredTokens {
  accessToken: string;
  expiresAt: number;
  refreshToken?: string;
}

/** Cookies of a signed-in myaccount.wegmans.com browser session, by name. */
export type SessionCookies = Record<string, string>;

/** The saved browser session no longer signs in; only a new browser login fixes it. */
class LoginNeeded extends Error {}

const LOGIN_NEEDED =
  "Wegmans needs a new browser login. The login page blocks scripts, so the Worker cannot sign in itself: " +
  "the home login job (home/login.mjs, wegmans-login.timer) signs in and uploads the session. " +
  "It checks every 30 minutes; run `systemctl --user start wegmans-login` on the home machine to do it now.";

export class WegmansAuth extends DurableObject<Env> {
  private inflight?: Promise<string>;

  async getAccessToken(): Promise<string> {
    const tokens = await this.ctx.storage.get<StoredTokens>("tokens");
    if (tokens && Date.now() < tokens.expiresAt - 60_000) return tokens.accessToken;
    if (!this.inflight) {
      this.inflight = this.resolveAccessToken(tokens).finally(() => { this.inflight = undefined; });
    }
    return this.inflight;
  }

  async status(): Promise<{ authorized: boolean; expiresAt: number | null; loginNeeded: boolean }> {
    const tokens = await this.ctx.storage.get<StoredTokens>("tokens");
    const cookies = await this.ctx.storage.get<SessionCookies>("cookies");
    return { authorized: !!tokens, expiresAt: tokens?.expiresAt ?? null, loginNeeded: !cookies };
  }

  /** Accept a browser session from the home login job. Throws when Wegmans does not honor it from here. */
  async setSession(cookies: SessionCookies): Promise<void> {
    await this.silentSignIn(cookies);
  }

  private async resolveAccessToken(tokens?: StoredTokens): Promise<string> {
    if (tokens?.refreshToken) {
      try {
        const refreshed = await this.refreshAccessToken(tokens.refreshToken);
        await this.storeTokens(refreshed, tokens.refreshToken);
        return refreshed.access_token;
      } catch {
        // Refresh tokens last a day: fall through to the browser session.
      }
    }
    const cookies = await this.ctx.storage.get<SessionCookies>("cookies");
    if (!cookies) throw new Error(LOGIN_NEEDED);
    try {
      return await this.silentSignIn(cookies);
    } catch (err) {
      if (!(err instanceof LoginNeeded)) throw err;
      await this.ctx.storage.delete("cookies");
      throw new Error(LOGIN_NEEDED);
    }
  }

  private async storeTokens(token: TokenResponse, previousRefreshToken?: string): Promise<void> {
    await this.ctx.storage.put<StoredTokens>("tokens", {
      accessToken: token.access_token,
      expiresAt: Date.now() + token.expires_in * 1000,
      refreshToken: token.refresh_token ?? previousRefreshToken,
    });
  }

  private async refreshAccessToken(
  refreshToken: string
): Promise<TokenResponse> {
  const body = new URLSearchParams({
    client_id: CLIENT_ID,
    scope: SCOPES,
    refresh_token: refreshToken,
    grant_type: "refresh_token",
    client_info: "1",
  });

  const res = await fetch(TOKEN_BASE, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Token refresh failed (${res.status}): ${text}`);
  }

  return (await res.json()) as TokenResponse;
}

  /**
   * Get tokens from the browser session without the login form (`prompt=none`), the way the
   * Wegmans site renews its own. Only the form's POST is behind the bot wall.
   */
  private async silentSignIn(cookies: SessionCookies): Promise<string> {
    const pkce = await generatePKCE();
    const authorizeUrl = new URL(AUTHORIZE_BASE);
    authorizeUrl.search = new URLSearchParams({
      client_id: CLIENT_ID,
      scope: SCOPES,
      redirect_uri: REDIRECT_URI,
      response_mode: "fragment",
      response_type: "code",
      prompt: "none",
      nonce: crypto.randomUUID(),
      state: base64url(JSON.stringify({ id: crypto.randomUUID(), meta: { interactionType: "silent" } })),
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
      client_info: "1",
    }).toString();

    const res = await fetch(authorizeUrl, {
      redirect: "manual",
      headers: {
        "user-agent": USER_AGENT,
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        cookie: Object.entries(cookies).map(([name, value]) => `${name}=${value}`).join("; "),
      },
    });
    const location = res.headers.get("location") ?? "";
    const code = location.match(/[?&#]code=([^&]+)/)?.[1];
    if (!code) {
      const error = location.match(/[?&#]error=([^&]+)/)?.[1];
      if (error) throw new LoginNeeded(error);
      throw new Error(`Wegmans sign-in failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
    }

    // Each sign-in sets new session cookies; keep them so the session carries on.
    const rotated = { ...cookies };
    for (const header of res.headers.getSetCookie()) {
      const pair = header.split(";")[0]!;
      const eq = pair.indexOf("=");
      if (eq > 0) rotated[pair.slice(0, eq).trim()] = pair.slice(eq + 1);
    }
    await this.ctx.storage.put<SessionCookies>("cookies", rotated);

    const tokenRes = await fetch(TOKEN_BASE, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        scope: SCOPES,
        code,
        code_verifier: pkce.verifier,
        grant_type: "authorization_code",
        client_info: "1",
      }).toString(),
    });
    if (!tokenRes.ok) throw new Error(`Token exchange failed (${tokenRes.status}): ${await tokenRes.text()}`);
    const token = (await tokenRes.json()) as TokenResponse;
    await this.storeTokens(token);
    return token.access_token;
  }
}

export const getAccessToken = () => env().WEGMANS_AUTH.getByName("owner").getAccessToken();
