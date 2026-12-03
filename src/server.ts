// Streamable-HTTP MCP server. One MCP session = one agent run = one browser tab and one page budget.
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response as ExpressResponse } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { Page, Response as PwResponse } from "patchright";
import { z } from "zod";
import { config } from "./config.js";
import { afterLoad, closePage, newPage, settle } from "./browser.js";
import { Budget, checkPageUrl, checkSiteOpen, closeSite, pace, serialised } from "./limits.js";
import { LoginError, logins } from "./sites.js";

interface Session {
  transport: StreamableHTTPServerTransport;
  budget: Budget;
  page?: Page;
  // URLs of the pages loaded in this session, newest last. "back" re-opens the previous one: Patchright misses the
  // navigation when Chrome restores a page from its back-forward cache, so page.goBack() hangs.
  history: string[];
  lastUsed: number;
}

const sessions = new Map<string, Session>();

// ---- Tools ----

function text(body: string) {
  return { content: [{ type: "text" as const, text: body }] };
}

async function pageOf(session: Session): Promise<Page> {
  session.page ??= await newPage();
  return session.page;
}

function currentSite(page: Page): string {
  const url = page.url();
  if (url === "about:blank") throw new Error("No page is open: call navigate first");
  return checkPageUrl(url);
}

async function describe(page: Page, session: Session, site: string, status?: number): Promise<string> {
  let snapshot = await page.ariaSnapshot({ mode: "ai" });
  if (snapshot.length > config.maxSnapshotChars) {
    snapshot = `${snapshot.slice(0, config.maxSnapshotChars)}\n... [snapshot cut at ${config.maxSnapshotChars} characters]`;
  }
  return [
    `URL: ${page.url()}`,
    `Title: ${await page.title()}`,
    ...(status !== undefined ? [`HTTP status: ${status}`] : []),
    `Page loads: ${session.budget.summary(site)}`,
    "",
    snapshot,
  ].join("\n");
}

/**
 * An action that may load a new page: paced, budgeted, serialised, and checked for bot challenges afterwards. Returns
 * the site and HTTP status if a page loaded.
 */
async function step(session: Session, site: string, alwaysLoads: boolean, act: (page: Page) => Promise<void>): Promise<{ site: string; status?: number }> {
  return serialised(async () => {
    checkSiteOpen(site);
    session.budget.check(site);
    const page = await pageOf(session);
    await pace(site);
    const before = page.url().split("#")[0];
    // The last top-level document response during the action (the final one after any redirects).
    let document: PwResponse | null = null;
    const onResponse = (response: PwResponse) => {
      if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) document = response;
    };
    page.on("response", onResponse);
    try {
      await act(page);
      await settle(page);
    } finally {
      page.off("response", onResponse);
    }
    const loaded = alwaysLoads || document !== null || page.url().split("#")[0] !== before;
    if (!loaded) return { site };
    // A click can land on another allowed site: the load counts against the site it landed on.
    const landed = currentSite(page);
    session.budget.count(landed);
    session.history.push(page.url());
    console.log(`load ${page.url()} (${session.budget.summary(landed)})`);
    await afterLoad(page, landed, document);
    return { site: landed, status: (document as PwResponse | null)?.status() };
  });
}

/** A step that returns the resulting page to the agent. */
async function pageAction(session: Session, site: string, alwaysLoads: boolean, act: (page: Page) => Promise<void>) {
  const result = await step(session, site, alwaysLoads, act);
  return text(await describe(await pageOf(session), session, result.site, result.status));
}

/** Empties inputs that may hold a credential, so no later snapshot shows one. */
async function clearFields(page: Page, selectors: string[]): Promise<void> {
  // Set directly: fill() waits for the input to be visible, and the ones on a login step not reached are hidden.
  for (const selector of selectors) {
    await page.locator(selector).evaluateAll((inputs) => {
      for (const input of inputs) (input as unknown as { value: string }).value = "";
    });
  }
}

function buildServer(session: Session): McpServer {
  const server = new McpServer({ name: "browser-mcp", version: "0.1.0" });

  server.registerTool(
    "navigate",
    {
      description: `Open a URL in the browser and return the page as an accessibility snapshot with element refs. Only these sites can be opened: ${config.allowedSites.join(", ")}. Page loads are paced (a few seconds apart) and capped per site and per session.`,
      inputSchema: { url: z.string().url().describe("Full http(s) URL on an allowed site") },
    },
    async ({ url }) =>
      pageAction(session, checkPageUrl(url), true, async (page) => {
        await page.goto(url, { waitUntil: "domcontentloaded" });
      }),
  );

  server.registerTool(
    "snapshot",
    { description: "Return the current page again as an accessibility snapshot with element refs (no new page load)." },
    async () => {
      const page = await pageOf(session);
      const site = currentSite(page);
      return text(await describe(page, session, site));
    },
  );

  server.registerTool(
    "click",
    {
      description: "Click an element by its ref from the latest snapshot (for example a result, a 'next page' link or a 'show more' button). Returns the new snapshot.",
      inputSchema: { ref: z.string().describe("Element ref from the snapshot, for example e42") },
    },
    async ({ ref }) => {
      const page = await pageOf(session);
      return pageAction(session, currentSite(page), false, async (p) => {
        const target = p.locator(`aria-ref=${ref}`);
        // Open links in this tab, not a new one (the agent only sees its own tab).
        await target.evaluate((el) => (el as unknown as { closest(s: string): { removeAttribute(a: string): void } | null }).closest("a")?.removeAttribute("target"));
        await target.click();
      });
    },
  );

  server.registerTool(
    "type",
    {
      description: "Type text into an input by its ref (for example the site's search box), optionally pressing Enter to submit. Returns the new snapshot.",
      inputSchema: {
        ref: z.string().describe("Element ref from the snapshot"),
        text: z.string().max(200).describe("Text to type"),
        submit: z.boolean().default(false).describe("Press Enter after typing"),
      },
    },
    async ({ ref, text: value, submit }) => {
      const page = await pageOf(session);
      return pageAction(session, currentSite(page), false, async (p) => {
        const input = p.locator(`aria-ref=${ref}`);
        await input.fill("");
        await input.pressSequentially(value, { delay: 60 + Math.random() * 80 });
        if (submit) await input.press("Enter");
      });
    },
  );

  server.registerTool(
    "scroll",
    {
      description: "Scroll the page down (or up) to load more results on pages that load as you scroll. Returns the new snapshot.",
      inputSchema: { direction: z.enum(["down", "up"]).default("down") },
    },
    async ({ direction }) => {
      const page = await pageOf(session);
      const site = currentSite(page);
      return serialised(async () => {
        await page.mouse.wheel(0, direction === "down" ? 2500 : -2500);
        await page.waitForTimeout(1500);
        return text(await describe(page, session, site));
      });
    },
  );

  server.registerTool(
    "back",
    { description: "Go back to the previous page. Counts as a page load." },
    async () => {
      if (session.history.length < 2) throw new Error("There is no previous page");
      session.history.pop();
      const previous = session.history.pop() as string;
      return pageAction(session, checkPageUrl(previous), true, async (page) => {
        await page.goto(previous, { waitUntil: "domcontentloaded" });
      });
    },
  );

  const loginSites = config.allowedSites.filter((site) => site in logins);
  if (loginSites.length > 0) {
    server.registerTool(
      "login",
      {
        description: `Sign in to a site with its research account and open its signed-in start page. The server holds the credentials; you never see them. Sites: ${loginSites.join(", ")}. If the browser is already signed in, it only opens the start page. Signed in, only read: never apply, message, save, buy or change settings (those pages are refused). A failed login closes the site for this run.`,
        inputSchema: { site: z.enum(loginSites as [string, ...string[]]).describe("Site to sign in to") },
      },
      async ({ site }) => {
        const recipe = logins[site];
        await step(session, site, true, async (page) => {
          await page.goto(recipe.homeUrl, { waitUntil: "domcontentloaded" });
        });
        const page = await pageOf(session);
        if (recipe.isLoginPage(new URL(page.url()))) {
          console.log(`signing in to ${site}`);
          try {
            await recipe.signIn(page, async (alwaysLoads, act) => {
              await step(session, site, alwaysLoads, act);
            });
          } catch (error) {
            await clearFields(page, recipe.credentialFields);
            if (error instanceof LoginError) throw closeSite(site, `login failed: ${error.message}`);
            throw error;
          }
          console.log(`signed in to ${site}`);
        }
        return text(await describe(page, session, site));
      },
    );
  }

  server.registerTool(
    "close",
    { description: "Close this session's browser tab. Call it when the research is finished." },
    async () => {
      if (session.page) await closePage(session.page);
      session.page = undefined;
      return text("Closed.");
    },
  );

  return server;
}

// ---- HTTP ----

function authorised(req: Request, res: ExpressResponse, next: NextFunction): void {
  const header = req.headers.authorization ?? "";
  const expected = Buffer.from(`Bearer ${config.authToken}`);
  const given = Buffer.from(header);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    res.status(header ? 403 : 401).json({ error: header ? "invalid token" : "Authorization: Bearer <token> required" });
    return;
  }
  next();
}

async function endSession(id: string): Promise<void> {
  const session = sessions.get(id);
  if (!session) return;
  sessions.delete(id);
  if (session.page) await closePage(session.page);
  console.log(`session ended: ${id} (${sessions.size} open)`);
}

// The Fission router rewrites the Host header, so no host check here (the route is LAN-only and token-checked).
const app = createMcpExpressApp({ host: "0.0.0.0" });

app.get("/healthz", (_req, res) => {
  res.json({ ok: true, sessions: sessions.size });
});

app.post("/mcp", authorised, async (req, res) => {
  const id = req.headers["mcp-session-id"];
  if (typeof id === "string") {
    const session = sessions.get(id);
    if (!session) {
      res.status(404).json({ jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null });
      return;
    }
    session.lastUsed = Date.now();
    await session.transport.handleRequest(req, res, req.body);
    return;
  }
  if (!isInitializeRequest(req.body)) {
    res.status(400).json({ jsonrpc: "2.0", error: { code: -32000, message: "No session: send initialize first" }, id: null });
    return;
  }
  const session: Session = {
    budget: new Budget(),
    history: [],
    lastUsed: Date.now(),
    transport: new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sid) => {
        sessions.set(sid, session);
        console.log(`session started: ${sid} (${sessions.size} open)`);
      },
    }),
  };
  session.transport.onclose = () => {
    if (session.transport.sessionId) void endSession(session.transport.sessionId);
  };
  await buildServer(session).connect(session.transport);
  await session.transport.handleRequest(req, res, req.body);
});

async function existingSession(req: Request, res: ExpressResponse): Promise<void> {
  const id = req.headers["mcp-session-id"];
  const session = typeof id === "string" ? sessions.get(id) : undefined;
  if (!session) {
    res.status(404).json({ jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null });
    return;
  }
  session.lastUsed = Date.now();
  await session.transport.handleRequest(req, res);
}

app.get("/mcp", authorised, existingSession);
app.delete("/mcp", authorised, existingSession);

// Sessions whose client never sent DELETE.
setInterval(() => {
  const cutoff = Date.now() - config.sessionIdleMs;
  for (const [id, session] of sessions) {
    if (session.lastUsed < cutoff) {
      console.log(`session idle, closing: ${id}`);
      void session.transport.close();
      void endSession(id);
    }
  }
}, 60_000).unref();

app.listen(config.port, "0.0.0.0", () => {
  console.log(`browser-mcp listening on :${config.port}, sites: ${config.allowedSites.join(", ")}`);
});
