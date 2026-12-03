// Per-site rules: pages the browser must never open, and how to sign in with the site's research account (decision
// 0011). Credentials are read from the environment at login time and never appear in a tool result or a log line.
import type { Locator, Page } from "patchright";

export class LoginError extends Error {}

/** One paced, counted, challenge-checked page action (see pageAction in server.ts). */
export type Step = (alwaysLoads: boolean, act: (page: Page) => Promise<void>) => Promise<void>;

export interface SiteLogin {
  /** A page only a signed-in user sees: anonymous visitors are redirected to the login page. */
  homeUrl: string;
  isLoginPage(url: URL): boolean;
  /** Inputs that may hold a credential; emptied after a failed login so a snapshot cannot show them. */
  credentialFields: string[];
  signIn(page: Page, step: Step): Promise<void>;
}

// Signed in, the browser only reads: no applying, messaging, paying or changing the account. Checked on every
// top-level navigation, like the allow-list. (Upwork's public job pages are /freelance-jobs/apply/...: readable;
// applying is under /ab/proposals.)
const forbiddenPaths: Record<string, RegExp[]> = {
  "upwork.com": [
    /^\/(ab|nx)\/(proposals|messages|payments|billing|plans|connects|settings|withdrawal|contracts|reports)(\/|$)/,
    /^\/freelancers\/settings(\/|$)/,
    /^\/ab\/account-security\/(?!login(\/|$))/,
  ],
};

/** The reason a page on an allow-listed site may not be opened, or undefined if it may. */
export function forbiddenPage(url: URL, site: string): string | undefined {
  const rule = forbiddenPaths[site]?.find((pattern) => pattern.test(url.pathname));
  return rule ? `${url.pathname} on ${site} is a page the browser may not open (read-only: no applying, messaging, payments or account settings)` : undefined;
}

function credential(name: string): string {
  const value = process.env[name];
  if (!value) throw new LoginError(`${name} is not set: the research account for this site is not configured`);
  return value;
}

const FIELD_WAIT_MS = 15000;
const OUTCOME_WAIT_MS = 20000;

async function field(page: Page, selector: string, what: string): Promise<Locator> {
  const locator = page.locator(selector);
  try {
    await locator.waitFor({ state: "visible", timeout: FIELD_WAIT_MS });
  } catch {
    throw new LoginError(`${what} (${selector}) did not appear on ${page.url()} ("${await page.title()}")`);
  }
  return locator;
}

// Playwright errors are replaced so no message can carry the typed value.
async function typeSecret(input: Locator, value: string, what: string): Promise<void> {
  try {
    await input.fill("");
    await input.pressSequentially(value, { delay: 60 + Math.random() * 80 });
  } catch {
    throw new LoginError(`could not type into the ${what}`);
  }
}

// ---- Upwork ----

const UPWORK_LOGIN_PATH = /^\/ab\/account-security\/login(\/|$)/;

type UpworkOutcome = "signed-in" | "question" | "stuck";

/** After a login form is submitted: the signed-in site, the new-device security question, or neither. */
async function upworkOutcome(page: Page): Promise<UpworkOutcome> {
  const deadline = Date.now() + OUTCOME_WAIT_MS;
  while (Date.now() < deadline) {
    if (!UPWORK_LOGIN_PATH.test(new URL(page.url()).pathname)) return "signed-in";
    if (await page.locator("#login_answer").isVisible()) return "question";
    await page.waitForTimeout(1000);
  }
  return "stuck";
}

async function upworkStuck(page: Page): Promise<LoginError> {
  const alerts = (await page.locator("[role=alert], .has-error, .form-message-error").allInnerTexts()).map((s) => s.trim()).filter(Boolean);
  return new LoginError(`still on the login page after submitting ("${await page.title()}"${alerts.length ? `; page says: ${alerts.join(" | ")}` : ""})`);
}

const upwork: SiteLogin = {
  homeUrl: "https://www.upwork.com/nx/find-work/",
  isLoginPage: (url) => UPWORK_LOGIN_PATH.test(url.pathname),
  credentialFields: ["#login_username", "#login_password", "#login_answer"],
  async signIn(page, step) {
    await step(false, async (p) => {
      await typeSecret(await field(p, "#login_username", "email field"), credential("UPWORK_EMAIL"), "email field");
      await p.locator("#login_password_continue").click();
    });
    const result: { outcome: UpworkOutcome } = { outcome: "stuck" };
    // Waiting for the outcome inside the step counts the redirect as this step's page load.
    await step(false, async (p) => {
      await typeSecret(await field(p, "#login_password", "password field"), credential("UPWORK_PASSWORD"), "password field");
      await p.locator("#login_control_continue").click();
      result.outcome = await upworkOutcome(p);
    });
    if (result.outcome === "question") {
      const answer = credential("UPWORK_SECURITY_ANSWER");
      await step(false, async (p) => {
        await typeSecret(p.locator("#login_answer"), answer, "security answer field");
        await p.locator("#login_control_continue").click();
        result.outcome = await upworkOutcome(p);
      });
      if (result.outcome === "question") throw new LoginError("the security answer was not accepted");
    }
    if (result.outcome !== "signed-in") throw await upworkStuck(page);
  },
};

/** Sites with a research account, keyed like ALLOWED_SITES. */
export const logins: Record<string, SiteLogin> = { "upwork.com": upwork };
