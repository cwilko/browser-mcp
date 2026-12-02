// One headed Google Chrome with a persistent profile, shared by all sessions (each session gets its own tab). Started on
// first use and closed after BROWSER_IDLE_MS with no open session. Patchright's guidance for the least detectable setup:
// channel "chrome", headless false, viewport null, no custom user agent or headers.
import { chromium, type BrowserContext, type Page, type Response } from "patchright";
import { config } from "./config.js";
import { checkPageUrl, closeSite, isBlockedHost, siteOf } from "./limits.js";

let context: Promise<BrowserContext> | undefined;
let openPages = 0;
let idleTimer: NodeJS.Timeout | undefined;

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
  // Top-level navigations (including redirects and links clicked) only to allow-listed sites; sub-resources anywhere
  // public, never to internal names or private addresses.
  await ctx.route("**/*", (route) => {
    const request = route.request();
    const host = new URL(request.url()).hostname;
    const topLevel = request.isNavigationRequest() && request.frame().parentFrame() === null;
    if (isBlockedHost(host) || (topLevel && !siteOf(host))) {
      console.log(`aborted request to ${host} (${topLevel ? "page" : request.resourceType()})`);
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
const CHALLENGE_FRAME = /challenges\.cloudflare\.com|captcha|perimeterx|px-cloud|datadome/i;

async function isChallenge(page: Page): Promise<boolean> {
  if (CHALLENGE_TITLE.test(await page.title())) return true;
  return page.frames().some((frame) => CHALLENGE_FRAME.test(frame.url()));
}

/**
 * After a page load: closes the site on a 429, waits up to CHALLENGE_WAIT_MS for an automatic bot check to clear, and
 * closes the site if it doesn't. Also stops a page that ended up off the allow-list.
 */
export async function afterLoad(page: Page, site: string, response: Response | null): Promise<void> {
  if (response?.status() === 429) throw closeSite(site, "HTTP 429 Too Many Requests");
  const deadline = Date.now() + config.challengeWaitMs;
  let challenged = await isChallenge(page);
  if (challenged) console.log(`bot check on ${site}, waiting up to ${config.challengeWaitMs} ms`);
  while (challenged && Date.now() < deadline) {
    await page.waitForTimeout(1000);
    challenged = await isChallenge(page);
  }
  if (challenged) throw closeSite(site, `bot check did not clear within ${config.challengeWaitMs / 1000} s: "${await page.title()}"`);
  checkPageUrl(page.url());
}

/** Lets scripts settle after a load or action. */
export async function settle(page: Page): Promise<void> {
  await page.waitForLoadState("domcontentloaded");
  await page.waitForTimeout(1500);
}
