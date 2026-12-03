// Host checks and the rate limits from decision 0011. State is in memory: a pod restart clears cooldowns, which is why
// the deployment keeps one pod running (MinScale 1).
import { isIP } from "node:net";
import { config } from "./config.js";
import { forbiddenPage } from "./sites.js";

export class LimitError extends Error {}

/** The allow-listed site a host belongs to, or undefined. */
export function siteOf(host: string): string | undefined {
  const h = host.toLowerCase();
  return config.allowedSites.find((site) => h === site || h.endsWith(`.${site}`));
}

function isPrivateIp(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "");
  const version = isIP(h);
  if (version === 4) {
    const [a, b] = h.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (version === 6) {
    const l = h.toLowerCase();
    return l === "::1" || l === "::" || l.startsWith("fc") || l.startsWith("fd") || l.startsWith("fe80") || l.startsWith("::ffff:");
  }
  return false;
}

/** True if no request at all may go to this host (internal names and private addresses). */
export function isBlockedHost(host: string): boolean {
  const h = host.toLowerCase();
  if (isPrivateIp(h)) return true;
  return config.blockedHostSuffixes.some((suffix) => (suffix.startsWith(".") ? h.endsWith(suffix) : h === suffix || h.endsWith(`.${suffix}`)));
}

/** Throws unless the URL is an http(s) page on an allow-listed site and not a forbidden page there. Returns the site. */
export function checkPageUrl(url: string): string {
  const u = new URL(url);
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new LimitError(`Only http and https pages can be opened, not ${u.protocol}`);
  const site = siteOf(u.hostname);
  if (!site || isBlockedHost(u.hostname)) throw new LimitError(`${u.hostname} is not on the allow-list (${config.allowedSites.join(", ")})`);
  const forbidden = forbiddenPage(u, site);
  if (forbidden) throw new LimitError(forbidden);
  return site;
}

// ---- Shared across all sessions ----

const closedUntil = new Map<string, { until: number; reason: string }>();
const lastActionAt = new Map<string, number>();
let queue: Promise<unknown> = Promise.resolve();

/** Runs fn with no other page action running anywhere on the server (one page load at a time). */
export function serialised<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

export function checkSiteOpen(site: string): void {
  const closed = closedUntil.get(site);
  if (closed && closed.until > Date.now()) {
    throw new LimitError(`blocked: ${site} is closed until ${new Date(closed.until).toISOString()} (${closed.reason}). Do not retry it this run.`);
  }
}

export function closeSite(site: string, reason: string): LimitError {
  const until = Date.now() + config.siteCooldownMs;
  closedUntil.set(site, { until, reason });
  console.log(`site closed: ${site} until ${new Date(until).toISOString()}: ${reason}`);
  return new LimitError(`blocked: ${site} (${reason}). It is closed until ${new Date(until).toISOString()}; do not retry it this run.`);
}

/** Waits until a randomised 4-8 s (by default) has passed since the last action on this site. */
export async function pace(site: string): Promise<void> {
  const last = lastActionAt.get(site);
  if (last !== undefined) {
    const gap = config.minDelayMs + Math.random() * (config.maxDelayMs - config.minDelayMs);
    const wait = last + gap - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  }
  lastActionAt.set(site, Date.now());
}

// ---- Per MCP session (one agent run) ----

function siteLimit(site: string): number {
  return config.siteLimits.get(site) ?? config.maxLoadsPerSite;
}

export class Budget {
  private perSite = new Map<string, number>();
  private total = 0;

  check(site: string): void {
    if (this.total >= config.maxLoadsPerSession) throw new LimitError(`Page budget for this session used up (${config.maxLoadsPerSession} page loads)`);
    if ((this.perSite.get(site) ?? 0) >= siteLimit(site)) throw new LimitError(`Page budget for ${site} used up this session (${siteLimit(site)} page loads)`);
  }

  count(site: string): void {
    this.total += 1;
    this.perSite.set(site, (this.perSite.get(site) ?? 0) + 1);
  }

  summary(site: string): string {
    return `${this.perSite.get(site) ?? 0}/${siteLimit(site)} on ${site}, ${this.total}/${config.maxLoadsPerSession} this session`;
  }
}
