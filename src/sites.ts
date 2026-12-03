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
    // Login and the page it redirects to after the security question stay open.
    /^\/ab\/account-security\/(?!(login|success)(\/|$))/,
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

async function field(page: Page, locator: Locator, what: string): Promise<Locator> {
  try {
    await locator.first().waitFor({ state: "visible", timeout: FIELD_WAIT_MS });
  } catch {
    throw new LoginError(`${what} did not appear on ${page.url()} (${await pageSummary(page)})`);
  }
  return locator.first();
}

/** Title, headings, inputs and alerts of a page, to say where a login got stuck. Never includes input values. */
async function pageSummary(page: Page): Promise<string> {
  const texts = async (locator: Locator) => (await locator.allInnerTexts()).map((t) => t.trim().replace(/\s+/g, " ")).filter(Boolean);
  const headings = await texts(page.getByRole("heading"));
  const alerts = await texts(page.locator("[role=alert], [aria-live=assertive], .has-error, .form-message-error"));
  const inputs = await page.locator("input:visible").evaluateAll((els) =>
    els.map((el) => {
      const e = el as unknown as { type: string; id: string; name: string; getAttribute(a: string): string | null };
      return `${e.type}${e.id ? `#${e.id}` : ""}${e.name ? `[name=${e.name}]` : ""}${e.getAttribute("aria-label") ? ` "${e.getAttribute("aria-label")}"` : ""}${e.getAttribute("placeholder") ? ` placeholder "${e.getAttribute("placeholder")}"` : ""}`;
    }),
  );
  return [`title "${await page.title()}"`, `headings: ${headings.join(" | ") || "none"}`, `inputs: ${inputs.join(", ") || "none"}`, ...(alerts.length ? [`page says: ${alerts.join(" | ")}`] : [])].join("; ");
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
// Fields are found by their accessible name or input type, and forms submitted with Enter: Upwork has changed its
// element ids before.

const UPWORK_LOGIN_PATH = /^\/ab\/account-security\/login(\/|$)/;

type UpworkOutcome = "signed-in" | "question" | "stuck";

const upworkEmail = (page: Page) => page.getByRole("textbox", { name: /username or email/i });
const upworkPassword = (page: Page) => page.locator("input[type=password]");
// The new-device security question ("Let's make sure it's you"): a password-type input with placeholder "Your Answer",
// and a "remember this device" checkbox.
const upworkAnswer = (page: Page) => page.locator("input[name*=answer i], input[placeholder*=answer i]");
const upworkRemember = (page: Page) => page.locator("input[type=checkbox][name*=remember i]");

/**
 * After a login form is submitted: the signed-in site, the new-device security question, or neither. With
 * `afterAnswer`, the question's input is still on screen while the answer is checked, so only leaving the login page
 * counts.
 */
async function upworkOutcome(page: Page, afterAnswer = false): Promise<UpworkOutcome> {
  const deadline = Date.now() + OUTCOME_WAIT_MS;
  while (Date.now() < deadline) {
    if (!UPWORK_LOGIN_PATH.test(new URL(page.url()).pathname)) return "signed-in";
    if (!afterAnswer && (await upworkAnswer(page).first().isVisible())) return "question";
    await page.waitForTimeout(1000);
  }
  return "stuck";
}

const upwork: SiteLogin = {
  homeUrl: "https://www.upwork.com/nx/find-work/",
  isLoginPage: (url) => UPWORK_LOGIN_PATH.test(url.pathname),
  credentialFields: ["input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=submit])"],
  async signIn(page, step) {
    await step(false, async (p) => {
      const email = await field(p, upworkEmail(p), "the \"Username or email\" field");
      await typeSecret(email, credential("UPWORK_EMAIL"), "email field");
      await email.press("Enter");
    });
    const result: { outcome: UpworkOutcome } = { outcome: "stuck" };
    // Waiting for the outcome inside the step counts the redirect as this step's page load.
    await step(false, async (p) => {
      const password = await field(p, upworkPassword(p), "the password field");
      await typeSecret(password, credential("UPWORK_PASSWORD"), "password field");
      await password.press("Enter");
      result.outcome = await upworkOutcome(p);
    });
    if (result.outcome === "question") {
      const answer = credential("UPWORK_SECURITY_ANSWER");
      await step(false, async (p) => {
        const input = await field(p, upworkAnswer(p), "the security answer field");
        await typeSecret(input, answer, "security answer field");
        // Remembering the device keeps the question from coming back while the profile lasts.
        const remember = upworkRemember(p).first();
        if (await remember.isVisible()) await remember.check();
        await input.press("Enter");
        result.outcome = await upworkOutcome(p, true);
      });
    }
    if (result.outcome !== "signed-in") throw new LoginError(`still on the login page after submitting (${await pageSummary(page)})`);
  },
};

/** Sites with a research account, keyed like ALLOWED_SITES. */
export const logins: Record<string, SiteLogin> = { "upwork.com": upwork };
