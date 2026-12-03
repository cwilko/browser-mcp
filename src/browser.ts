// One headed Google Chrome with a persistent profile, shared by all sessions (each session gets its own tab). Started on
// first use and closed after BROWSER_IDLE_MS with no open session. Patchright's guidance for the least detectable setup:
// channel "chrome", headless false, viewport null, no custom user agent or headers.
import { chromium, type BrowserContext, type Page, type Request, type Response } from "patchright";
import { config } from "./config.js";
import { checkPageUrl, closeSite, isBlockedHost, siteOf } from "./limits.js";
import { forbiddenPage } from "./sites.js";

let context: Promise<BrowserContext> | undefined;
let openPages = 0;
let idleTimer: NodeJS.Timeout | undefined;

// A new tab's first navigation is issued before its frame exists, and request.frame() then throws: that request is a
// top-level page load, so the allow-list applies to it.
function isTopLevel(request: Request): boolean {
  if (!request.isNavigationRequest()) return false;
  try {
    return request.frame().parentFrame() === null;
  } catch (error) {
    if (error instanceof Error && error.message.includes("issued before the frame is created")) return true;
    throw error;
  }
}

async function launch(): Promise<BrowserContext> {
  console.log("launching Chrome");
  const ctx = await chromium.launchPersistentContext(config.userDataDir, {
    channel: "chrome",
    headless: false,
    viewport: null,
    locale: "en-GB",
    timezoneId: "Europe/London",
    args: ["--window-size=1366,900", "--window-position=0,0"],
  });
  // Top-level navigations (including redirects and links clicked) only to allow-listed sites and not to their forbidden
  // pages (sites.ts); sub-resources anywhere
  // public, never to internal names or private addresses.
  await ctx.route("**/*", (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const host = url.hostname;
    const topLevel = isTopLevel(request);
    const site = siteOf(host);
    if (isBlockedHost(host) || (topLevel && (!site || forbiddenPage(url, site)))) {
      console.log(`aborted request to ${host}${topLevel && site ? url.pathname : ""} (${topLevel ? "page" : request.resourceType()})`);
      return route.abort("blockedbyclient");
    }
    return route.fallback();
  });
  ctx.on("close", () => {
    context = undefined;
  });
  return ctx;
}

export async function newPage(): Promise<Page> {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = undefined;
  context ??= launch();
  const page = await (await context).newPage();
  // The agent sees only its own tab: a popup or new tab the page opens is closed (click also strips target=).
  page.on("popup", (popup) => {
    console.log(`closing popup ${popup.url()}`);
    void popup.close();
  });
  openPages += 1;
  return page;
}

export async function closePage(page: Page): Promise<void> {
  if (!page.isClosed()) await page.close();
  openPages -= 1;
  if (openPages === 0 && context) {
    const ctx = context;
    idleTimer = setTimeout(async () => {
      console.log("closing idle Chrome");
      context = undefined;
      await (await ctx).close();
    }, config.browserIdleMs);
  }
}

// ---- Bot checks ----

const CHALLENGE_TITLE = /just a moment|attention required|access denied|access to this page has been denied|human touch|verify you are human|are you a robot|security check|pardon our interruption/i;
// Sites load bot-protection sensors and reCAPTCHA frames on normal pages, so a frame alone is not a challenge: only a
// challenge title, PerimeterX's captcha element, or a Cloudflare challenge frame on a page that was refused (403/503).
async function isChallenge(page: Page, refused: boolean): Promise<boolean> {
  if (CHALLENGE_TITLE.test(await page.title())) return true;
  if ((await page.locator("#px-captcha").count()) > 0) return true;
  return refused && page.frames().some((frame) => frame.url().includes("challenges.cloudflare.com"));
}

/**
 * After a page load: closes the site on a 429, waits up to CHALLENGE_WAIT_MS for an automatic bot check to clear, and
 * closes the site if it doesn't. Also stops a page that ended up off the allow-list.
 */
export async function afterLoad(page: Page, site: string, response: Response | null): Promise<void> {
  if (response?.status() === 429) throw closeSite(site, "HTTP 429 Too Many Requests");
  const refused = response?.status() === 403 || response?.status() === 503;
  const deadline = Date.now() + config.challengeWaitMs;
  let challenged = await isChallenge(page, refused);
  if (challenged) console.log(`bot check on ${site}, waiting up to ${config.challengeWaitMs} ms`);
  while (challenged && Date.now() < deadline) {
    await page.waitForTimeout(1000);
    challenged = await isChallenge(page, refused);
  }
  if (challenged) throw closeSite(site, `bot check did not clear within ${config.challengeWaitMs / 1000} s: "${await page.title()}"`);
  checkPageUrl(page.url());
}

/** Lets scripts settle after a load or action. */
export async function settle(page: Page): Promise<void> {
  await page.waitForLoadState("domcontentloaded");
  await page.waitForTimeout(1500);
}
