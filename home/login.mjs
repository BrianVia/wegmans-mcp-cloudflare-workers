#!/usr/bin/env node
// Wegmans login for a home machine: if the Worker needs a new session, sign in with a real browser and upload it.
//
// The Wegmans login form is behind a bot wall (Akamai) that answers 403 to scripts and to headless browsers,
// from any address, so the Worker cannot sign in itself. An on-screen Chrome gets through (run this under
// xvfb-run on a machine with no display), and "Keep me signed in" leaves cookies the Worker can renew
// tokens with. Run by wegmans-login.timer. When no login is needed this is one HTTP request, which also
// makes the Worker renew its tokens. Pass --force to log in anyway.
//
// Env: WEGMANS_EMAIL, WEGMANS_PASSWORD, MCP_BEARER, WEGMANS_WORKER_URL (https://wegmans.example.com),
//      WEGMANS_STATE_DIR (~/.local/state/wegmans-login)

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "patchright";

const env = (name) => process.env[name] ?? fail(`missing env var ${name}`);
const fail = (message) => { console.error(message); process.exit(1); };

const WORKER = env("WEGMANS_WORKER_URL").replace(/\/$/, "");
const STATE = process.env.WEGMANS_STATE_DIR ?? join(homedir(), ".local", "state", "wegmans-login");
const FAILURES_FILE = join(STATE, "failures.json");
const BACKOFF_MINUTES = [25, 60, 120, 240, 480];

const LOGIN_HOST = "myaccount.wegmans.com";
// Same sign-in policy and client as src/tokens.ts. The code this request ends with is never used.
const LOGIN_URL =
  `https://${LOGIN_HOST}/wegmansonline.onmicrosoft.com/b2c_1a_wegmanssignupsigninwithphoneverification/oauth2/v2.0/authorize?` +
  new URLSearchParams({
    client_id: "38c78f8d-d124-4796-8430-1cd476d9a982",
    scope: "openid",
    redirect_uri: "https://www.wegmans.com",
    response_mode: "fragment",
    response_type: "code",
    code_challenge: "A".repeat(43),
    code_challenge_method: "S256",
  });

/** Milliseconds until another attempt is allowed. Repeated failed logins are what get an account or IP blocked. */
function waitLeft(failures, now) {
  if (!failures.count) return 0;
  const minutes = BACKOFF_MINUTES[Math.min(failures.count, BACKOFF_MINUTES.length) - 1];
  return Math.max(0, failures.at + minutes * 60_000 - now);
}

async function worker(method, body) {
  const res = await fetch(`${WORKER}/session`, {
    method,
    headers: { authorization: `Bearer ${env("MCP_BEARER")}`, "content-type": "application/json" },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`Worker ${method} /session: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

/** Sign in and return the login host's cookies by name. */
async function browserLogin() {
  const profile = mkdtempSync(join(tmpdir(), "wegmans-login-"));
  const context = await chromium.launchPersistentContext(profile, { headless: false, viewport: null });
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(LOGIN_URL, { waitUntil: "networkidle" });
    // The wall scores mouse and key events, so move and type like a person instead of filling the fields.
    await page.mouse.move(200, 200);
    await page.mouse.move(420, 380, { steps: 25 });
    await page.waitForTimeout(2000);
    await page.click("#signInName");
    await page.keyboard.type(env("WEGMANS_EMAIL"), { delay: 90 });
    await page.click("#password");
    await page.keyboard.type(env("WEGMANS_PASSWORD"), { delay: 110 });
    await page.check("#rememberMe");
    await page.waitForTimeout(3000);
    const posted = page.waitForResponse((r) => r.url().includes("/SelfAsserted"), { timeout: 30_000 });
    await page.click("#next");
    const status = (await posted).status();
    if (status !== 200) throw new Error(`the bot wall blocked the sign-in (HTTP ${status})`);
    try {
      await page.waitForURL((url) => url.host !== LOGIN_HOST, { timeout: 60_000, waitUntil: "commit" });
    } catch {
      const shown = (await page.locator(".error").allInnerTexts()).join(" ").replace(/\s+/g, " ").trim();
      throw new Error(`Wegmans did not sign in: ${shown.slice(0, 200) || "no message on the page"}`);
    }
    // Only the sign-in session (x-ms-cpim-*). The bot wall's own cookies are tied to this browser and address.
    const cookies = (await context.cookies(`https://${LOGIN_HOST}`)).filter((c) => c.name.startsWith("x-ms-cpim-"));
    const expires = Math.max(...cookies.map((c) => c.expires));
    console.log(`signed in; the browser keeps this session until ${expires > 0 ? new Date(expires * 1000).toISOString() : "it closes"}`);
    return Object.fromEntries(cookies.map((c) => [c.name, c.value]));
  } finally {
    await context.close();
    rmSync(profile, { recursive: true, force: true });
  }
}

async function main() {
  mkdirSync(STATE, { recursive: true, mode: 0o700 });
  const session = await worker("GET");
  if (!session.loginNeeded && !process.argv.includes("--force")) {
    console.log(`no login needed; ${session.error ?? "token ok"}`);
    return;
  }
  let failures = {};
  try { failures = JSON.parse(readFileSync(FAILURES_FILE, "utf8")); } catch {}
  const left = waitLeft(failures, Date.now());
  if (left) fail(`login needed, but ${failures.count} attempts failed; next try in ${Math.round(left / 60_000)} min`);

  console.log("logging in");
  try {
    await worker("PUT", { cookies: await browserLogin() });
  } catch (err) {
    writeFileSync(FAILURES_FILE, JSON.stringify({ count: (failures.count ?? 0) + 1, at: Date.now() }));
    throw err;
  }
  rmSync(FAILURES_FILE, { force: true });
  console.log("session uploaded; the Worker signed in with it");
}

await main();
