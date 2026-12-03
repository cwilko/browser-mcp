// All settings come from the environment. Required ones throw at startup: a missing setting is an error, not a default.

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Environment variable ${name} is required`);
  return value;
}

function list(name: string, fallback: string): string[] {
  return (process.env[name] ?? fallback)
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new Error(`Environment variable ${name} must be a non-negative integer, got "${raw}"`);
  return value;
}

function siteLimits(name: string): Map<string, number> {
  const limits = new Map<string, number>();
  for (const entry of list(name, "")) {
    const [site, raw] = entry.split(":");
    const value = Number(raw);
    if (!site || !Number.isInteger(value) || value < 0) throw new Error(`Environment variable ${name}: "${entry}" is not "site:loads"`);
    limits.set(site, value);
  }
  return limits;
}

export const config = {
  port: int("PORT", 3000),
  // Callers must send "Authorization: Bearer <token>".
  authToken: required("AUTH_TOKEN"),

  // Sites whose pages may be opened (top-level navigation). A host matches a site if it equals it or is a subdomain.
  allowedSites: list("ALLOWED_SITES", ""),
  // Host suffixes no request may reach, top-level or sub-resource (internal names). Private and loopback IP literals
  // are always blocked.
  blockedHostSuffixes: list("BLOCKED_HOST_SUFFIXES", "localhost,.local,.internal,.svc,.cluster.local,.lan"),

  // Limits (decision 0011 in smart-home-docs). Times in milliseconds.
  minDelayMs: int("MIN_DELAY_MS", 4000),
  maxDelayMs: int("MAX_DELAY_MS", 8000),
  maxLoadsPerSite: int("MAX_LOADS_PER_SITE", 60),
  maxLoadsPerSession: int("MAX_LOADS_PER_SESSION", 150),
  // Lower per-site caps, "site:loads,..." (for example "upwork.com:15"). Other sites use MAX_LOADS_PER_SITE.
  siteLimits: siteLimits("SITE_LIMITS"),
  challengeWaitMs: int("CHALLENGE_WAIT_MS", 20000),
  siteCooldownMs: int("SITE_COOLDOWN_MS", 6 * 60 * 60 * 1000),

  // Housekeeping.
  sessionIdleMs: int("SESSION_IDLE_MS", 30 * 60 * 1000),
  browserIdleMs: int("BROWSER_IDLE_MS", 10 * 60 * 1000),
  maxSnapshotChars: int("MAX_SNAPSHOT_CHARS", 60000),
  userDataDir: process.env.USER_DATA_DIR ?? "/tmp/browser-profile",
};

if (config.allowedSites.length === 0) throw new Error("ALLOWED_SITES must list at least one site");
for (const site of config.siteLimits.keys()) {
  if (!config.allowedSites.includes(site)) throw new Error(`SITE_LIMITS names ${site}, which is not in ALLOWED_SITES`);
}
if (config.maxDelayMs < config.minDelayMs) throw new Error("MAX_DELAY_MS must be at least MIN_DELAY_MS");
