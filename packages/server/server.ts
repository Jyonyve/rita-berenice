import { startDurableBackgroundWorkers, stopDurableBackgroundWorkers } from './util/durableBackgroundQueue.js';
// src/server/server.ts

import path from 'node:path';
import fs from 'node:fs/promises'; // Use promises for async file reading
import { createServer as createHttpServer } from 'node:http';
import { createConnection, createServer as createTcpServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import express, { type Request, type RequestHandler, type Response, type NextFunction } from 'express';
import compression from 'compression'; // Add compression middleware
import type { ViteDevServer } from 'vite';

import supertokens from 'supertokens-node';
import Session from 'supertokens-node/recipe/session';
import EmailPassword from 'supertokens-node/recipe/emailpassword';
import Dashboard from 'supertokens-node/recipe/dashboard';
import UserRoles from 'supertokens-node/recipe/userroles';
import {
  middleware as supertokensMiddleware,
  errorHandler as supertokensErrorHandler,
} from 'supertokens-node/framework/express';
import { verifySession } from 'supertokens-node/recipe/session/framework/express';

import cors from 'cors';
import sirv from 'sirv';
import { sql } from 'drizzle-orm';

import characterRoutes from './route/character.routes.js';
import chatRoutes from './route/chat.routes.js';
import llmRoutes from './route/llm.routes.js';
import profileRoutes from './route/profile.routes.js';
import tempRoutes from './route/temp.routes.js';
import loreRoutes from './route/lore.routes.js';
import termRoutes from './route/term.routes.js';
import personaRoutes from './route/persona.routes.js';
import orchestrationRoutes from './route/orchestration.routes.js';
import sessionRoutes from './route/session.routes.js';
import recapRoutes from './route/recap.routes.js';
import userRoutes from './route/user.routes.js';
import credentialRoutes from './route/credential.routes.js';
import historyRoutes from './route/history.routes.js';
import documentRoutes from './route/document.routes.js';
import { createDocumentBatchWakeHandler } from './route/documentBatchWake.js';
import { runDocumentBatchRecoveryWake } from './service/documentBatchService.js';
import { buildRitaAccessTokenPayload } from './service/authIdentityService.js';
import { ensureProvisionedUser } from './service/userProvisioningService.js';
import { finalizationJobService } from './service/finalizationJobService.js';
import { relationshipRecapJobService } from './service/relationshipRecapGenerationService.js';
import { ApiErrorResponse } from '@rita-berenice/shared/api';
import { toApiErrorResponse } from './util/apiErrorResponse.js';
import { APPNAME, DEFAULT_CHARACTER_AVATAR, DEFAULT_USER_AVATAR, MODULE_NAMES } from '@rita-berenice/shared/config';
import { ApiError } from '@rita-berenice/shared/domain';
import { getServerEnv } from './config/env.js';
import { getDatabase } from './db/postgresClient.js';
import { flowLogger, serializeError } from './util/jsonlLogger.js';
import { apiRequestLogger, asyncHandler } from './util/routeHelpers.js';
import { getSessionUserId } from './util/authUtils.js';
import { assertImageAccess } from './util/imageAccessUtils.js';
import { getImageAsset, isObjectImageStorageConfigured } from './util/imageStorageUtils.js';
import { explicitlyAcceptsHtml, shouldServeNotFoundPage, shouldServeSpaFallback } from './util/spaFallbackUtils.js';
import {
  logSpaShellServeFailed,
  logSpaShellServed,
  logUnhandledRequestError,
  requestPathForLog,
} from './util/requestLogSafety.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url)); // src/server
const serverEnv = getServerEnv();
const isProduction = serverEnv.NODE_ENV === 'production';
const host = serverEnv.HOST;
const BASE = serverEnv.BASE; // Base path for the app
const API_PATH = 'api';
const AUTH_PATH = 'auth';
const BASE_API = `/${API_PATH}`;

// --- Helper Function to Resolve Project Root ---
const resolve = (p: string) => (isProduction ? path.resolve(process.cwd(), p) : path.resolve(__dirname, p));

// --- CSR shell HTML paths (the Vite `index.html`, served as-is; the browser
// router renders every page, so there are no server placeholders to fill) ---
const spaDevHtmlFile = path.resolve(__dirname, '../client/index.html');
const spaProdHtmlBuilt = resolve('dist/client/index.html');
const dashboardAdmins = serverEnv.DASHBOARD_ADMIN_EMAILS;

const canBindPort = (port: number, listenHost: string): Promise<boolean> =>
  new Promise((resolve, reject) => {
    const probe = createTcpServer();

    probe.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE' || error.code === 'EACCES') {
        resolve(false);
        return;
      }

      reject(error);
    });

    probe.once('listening', () => {
      probe.close(() => resolve(true));
    });

    probe.listen(port, listenHost);
  });

const canConnectPort = (port: number, connectHost: string): Promise<boolean> =>
  new Promise((resolve) => {
    const probe = createConnection({ port, host: connectHost });
    const cleanup = () => {
      probe.removeAllListeners();
      probe.destroy();
    };

    probe.setTimeout(300);
    probe.once('connect', () => {
      cleanup();
      resolve(true);
    });
    probe.once('timeout', () => {
      cleanup();
      resolve(false);
    });
    probe.once('error', () => {
      cleanup();
      resolve(false);
    });
  });

const isLocalPortOccupied = async (port: number) =>
  (await canConnectPort(port, '127.0.0.1')) || (await canConnectPort(port, '::1'));

const findAvailablePort = async (preferredPort: number, listenHost: string) => {
  for (let port = preferredPort; port < preferredPort + 10; port += 1) {
    const canBind = await canBindPort(port, listenHost);
    const isOccupiedFromLocalhost = await isLocalPortOccupied(port);

    if (canBind && !isOccupiedFromLocalhost) {
      return port;
    }
  }

  throw new Error(`No available local port found from ${preferredPort} to ${preferredPort + 9}`);
};

const shouldUseLocalDevOrigin = (configuredOrigin: string | undefined, preferredPort: number) => {
  if (!configuredOrigin) {
    return true;
  }

  try {
    const url = new URL(configuredOrigin);
    const isLocalHost = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
    const configuredPort = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;

    return isLocalHost && configuredPort === preferredPort;
  } catch {
    return false;
  }
};

async function createServer() {
  const preferredPort = serverEnv.PORT;
  const port = isProduction ? preferredPort : await findAvailablePort(preferredPort, host);
  const localOrigin = `http://localhost:${port}`;
  const appDomain =
    !isProduction && shouldUseLocalDevOrigin(serverEnv.VITE_APP_DOMAIN, preferredPort)
      ? localOrigin
      : serverEnv.VITE_APP_DOMAIN || localOrigin;
  const apiDomain =
    !isProduction && shouldUseLocalDevOrigin(serverEnv.VITE_API_DOMAIN, preferredPort)
      ? localOrigin
      : serverEnv.VITE_API_DOMAIN || localOrigin;

  if (isProduction && !isObjectImageStorageConfigured()) {
    throw new Error('Production requires private object image storage; configure BUCKET_NAME and its S3 credentials');
  }

  if (!isProduction) {
    process.env.VITE_APP_DOMAIN = appDomain;
    process.env.VITE_API_DOMAIN = apiDomain;
  }

  const app = express();
  const httpServer = createHttpServer(app);

  // Mount before request logging and authentication middleware: this endpoint has its own secret.
  app.post(
    '/internal/document-batch/wake',
    createDocumentBatchWakeHandler(runDocumentBatchRecoveryWake, () => process.env.DOCUMENT_BATCH_WAKE_SECRET),
  );

  supertokens.init({
    framework: 'express',
    supertokens: {
      connectionURI: serverEnv.SUPERTOKENS_CONNECTION_URI,
      apiKey: serverEnv.SUPERTOKENS_API_KEY,
    },
    appInfo: {
      appName: APPNAME,
      websiteDomain: appDomain,
      apiDomain,
      apiBasePath: `/${API_PATH}/${AUTH_PATH}`,
      websiteBasePath: `/${AUTH_PATH}`,
    },
    recipeList: [
      UserRoles.init(),
      Dashboard.init({ admins: dashboardAdmins }),
      EmailPassword.init(),
      Session.init({
        override: {
          functions: (originalImplementation) => ({
            ...originalImplementation,
            createNewSession: async (input) => {
              // Session creation is the single choke point every auth path (sign-up and
              // sign-in) passes through, and SuperTokens creates the session *inside*
              // `signUpPOST`. Provisioning has to happen here, before the `ritaUserId`
              // claim is resolved, or a fresh signup fails with a 403 and leaves the
              // user with a SuperTokens account but no Rita account and no session.
              await ensureProvisionedUser(input.userId);
              return originalImplementation.createNewSession({
                ...input,
                accessTokenPayload: await buildRitaAccessTokenPayload(input.userId, input.accessTokenPayload),
              });
            },
          }),
        },
      }),
    ],
  });

  // --- Core Middleware (Order is important) ---
  app.use(
    cors({
      origin: appDomain,
      allowedHeaders: ['content-type', ...supertokens.getAllCORSHeaders()],
      credentials: true,
    }),
  );

  app.get('/healthz', (req: Request, res: Response) => {
    res.status(200).json({ status: 'ok', uptimeSeconds: Math.round(process.uptime()) });
  });

  app.get('/readyz', async (req: Request, res: Response) => {
    try {
      await getDatabase().execute(sql`select 1`);
      res.status(200).json({ status: 'ready' });
    } catch (error) {
      flowLogger.warn('server', 'readiness.failed', serializeError(error));
      res.status(503).json({ status: 'not_ready' });
    }
  });

  // --- Dashboard Headers Middleware ---
  // app.use((req, res, next) => {
  // 	if (req.path.includes('/dashboard')) {
  // 		res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  // 		res.setHeader('Pragma', 'no-cache');
  // 		res.setHeader('Expires', '0');
  // 		res.setHeader(
  // 			'Content-Security-Policy',
  // 			"default-src 'self'; " +
  // 				"script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdn.jsdelivr.net; " + // Added 'unsafe-eval'
  // 				"style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com; " +
  // 				"font-src 'self' https://cdn.jsdelivr.net https://fonts.gstatic.com; " +
  // 				"img-src 'self' data: https://cdn.jsdelivr.net; " +
  // 				"connect-src 'self' " +
  // 				process.env.SUPERTOKENS_CONNECTION_URI +
  // 				' https://fonts.googleapis.com https://fonts.gstatic.com'
  // 		);
  // 	}
  // 	next();
  // });

  app.use(supertokensMiddleware());
  app.use(compression());
  // Finalization sends the complete generated turn back to the server. Korean text can consume
  // roughly three UTF-8 bytes per character, so Express's 100 KB default was too close to the
  // normal model output envelope. Keep a deliberate transport guard without imposing a chat
  // character limit or truncating authoritative text.
  app.use(express.json({ limit: '2mb' }));

  // --- Private runtime images and legacy originals (before Vite/static/fallback) ---
  // These must never fall through to the dev middleware, the static host, or the
  // SPA shell: the runtime prefixes require session verification plus per-image
  // access checks, and legacy development originals are always 404.
  let vite: ViteDevServer | undefined;
  const runtimeImagePrefixes = ['/assets/character', '/assets/profile', '/assets/user'] as const;
  // The bundled default avatars sit under the same prefixes as uploaded images, but they are
  // static app assets: they ship with the client build, never exist in object storage, and are
  // rendered before a character or user has any image of its own. Routing them through the
  // runtime handlers below answered 401 to anonymous viewers and 404 to everyone else. Let them
  // fall through to the ordinary static asset handling instead.
  const bundledDefaultImagePaths = new Set<string>([DEFAULT_CHARACTER_AVATAR, DEFAULT_USER_AVATAR]);
  const skipBundledDefaults =
    (runtimePrefix: string, handler: RequestHandler): RequestHandler =>
    (req, res, next) =>
      bundledDefaultImagePaths.has(`${runtimePrefix}${req.path}`) ? next() : handler(req, res, next);

  // Legacy development originals must never fall through to Vite or the static host.
  app.use('/temp_image', (_req, res) => {
    res.status(404).end();
  });

  for (const runtimePrefix of runtimeImagePrefixes) {
    app.use(
      runtimePrefix,
      skipBundledDefaults(runtimePrefix, verifySession()),
      skipBundledDefaults(
        runtimePrefix,
        asyncHandler(async (req: Request, res: Response): Promise<void> => {
          const runtimePath = await assertImageAccess(`${runtimePrefix}${req.path}`, getSessionUserId(req));
          const asset = await getImageAsset(runtimePath);
          if (!asset) {
            res.status(404).end();
            return;
          }
          res.setHeader('Content-Type', asset.contentType);
          res.setHeader('Cache-Control', 'private, no-cache');
          if (asset.etag) {
            res.setHeader('ETag', asset.etag);
            if (req.headers['if-none-match'] === asset.etag) {
              res.status(304).end();
              return;
            }
          }
          res.status(200).send(asset.body);
        }),
      ),
    );
  }

  // --- API Routes (before Vite/static/fallback so API traffic never reaches them) ---
  flowLogger.info('server', 'apiRoutes.mount.start');
  app.use(BASE_API, apiRequestLogger);
  app.use(`${BASE_API}/${MODULE_NAMES.CHARACTER}`, characterRoutes);
  app.use(`${BASE_API}/${MODULE_NAMES.CHAT}`, chatRoutes);
  app.use(`${BASE_API}/${MODULE_NAMES.LLM}`, llmRoutes);
  app.use(`${BASE_API}/${MODULE_NAMES.PROFILE}`, profileRoutes);
  app.use(`${BASE_API}/${MODULE_NAMES.TEMP}`, tempRoutes);
  app.use(`${BASE_API}/${MODULE_NAMES.LORE}`, loreRoutes);
  app.use(`${BASE_API}/${MODULE_NAMES.HISTORY}`, historyRoutes);
  app.use(`${BASE_API}/${MODULE_NAMES.TERM}`, termRoutes);
  app.use(`${BASE_API}/${MODULE_NAMES.SESSION}`, sessionRoutes);
  app.use(`${BASE_API}/${MODULE_NAMES.RECAP}`, recapRoutes);
  app.use(`${BASE_API}/${MODULE_NAMES.PERSONA}`, personaRoutes);
  app.use(`${BASE_API}/${MODULE_NAMES.ORCHESTRATION}`, orchestrationRoutes);
  app.use(`${BASE_API}/${MODULE_NAMES.USER}`, userRoutes);
  app.use(`${BASE_API}/${MODULE_NAMES.CREDENTIAL}`, credentialRoutes);
  app.use(`${BASE_API}/${MODULE_NAMES.DOCUMENT}`, documentRoutes);

  // Unknown /api routes (including unknown /api/auth/* that SuperTokens did not
  // handle) answer JSON/API 404 here, never the HTML shell.
  app.use(BASE_API, (_req: Request, res: Response) => {
    res.status(404).json({ status: 'error', code: 404, message: 'Route not found' });
  });

  // --- SuperTokens Error Handler (after API routes, before static/fallback and
  // custom error handlers: the SuperTokens middleware/error-handler contract) ---
  app.use(supertokensErrorHandler());

  // --- Vite Development Server Middleware, assets/HMR/transform only (Development ONLY) ---
  // appType 'custom' deliberately disables Vite's own index.html SPA fallback so the
  // explicit Express shell handler below stays authoritative: it applies
  // shouldServeSpaFallback and serves the shell with no-store headers after
  // vite.transformIndexHtml. This is not SSR: no ssrLoadModule, no server
  // render, no Emotion extraction, no HTML placeholders.
  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    vite = await createViteServer({
      cacheDir: path.resolve(__dirname, '../../.vite_cache/spa-host'),
      server: { middlewareMode: true, ws: { server: httpServer } },
      appType: 'custom',
      base: BASE,
      root: path.resolve(__dirname, '../client'),
    });

    app.use(vite.middlewares);
    flowLogger.info('server', 'vite.middleware.attached');
  } else {
    // Production static host: real files in `dist/client` win. Hashed build
    // assets stay immutable for a year; the CSR shell (`/` and `/index.html`)
    // falls through to the SPA fallback below so it is served with no-cache
    // headers instead. Misses fall through as well, so missing `.js`/`.css`/
    // image requests 404 instead of being disguised as the shell.
    const serveStaticAssets = sirv(resolve('dist/client'), {
      dev: false,
      immutable: true,
      maxAge: 31536000,
      gzip: true,
      brotli: true,
      single: false,
    });
    app.use(BASE, (req: Request, res: Response, next: NextFunction) => {
      if (req.path === '/' || req.path === '/index.html') {
        return next();
      }
      return serveStaticAssets(req, res, next);
    });
  }

  // --- CSR SPA fallback: browser routes answer the shell, nothing else does ---
  // `/auth/*` renders the SuperTokens login UI; `/character`, `/chat/*`,
  // `/document/*`, `/lore/*` (and the other client routes) render after the
  // client router loads. API, runtime images, temp originals, and missing
  // static assets never reach here (see shouldServeSpaFallback).
  // ✅ Express v5 catch-all syntax.
  app.get('/{*splat}', async (req: Request, res: Response, next: NextFunction) => {
    // Wildcard-only API clients retain JSON; negotiate only when HTML is explicit.
    const notFound = shouldServeNotFoundPage(
      req.method,
      explicitlyAcceptsHtml(req.headers.accept, req.accepts(['html', 'json'])),
      req.path,
    );
    res.vary('Accept');
    if (!notFound && !shouldServeSpaFallback(req.path)) {
      return next();
    }

    logSpaShellServed(requestPathForLog(req));

    try {
      let template: string;

      if (!isProduction && vite) {
        // DEVELOPMENT: let Vite transform the shell (HMR client, env defines).
        template = await fs.readFile(spaDevHtmlFile, 'utf-8');
        template = await vite.transformIndexHtml(req.originalUrl, template);
      } else {
        // PRODUCTION: the built shell is served as-is.
        template = await fs.readFile(spaProdHtmlBuilt, 'utf-8');
      }

      // The shell itself is never cached: it references hashed assets that
      // carry their own immutable cache headers.
      res
        .status(notFound ? 404 : 200)
        .set({ 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
        .end(template);
    } catch (error) {
      logSpaShellServeFailed(requestPathForLog(req), error);
      res.status(500).send('Internal Server Error');
    }
  });

  // --- Route-level 404 handler (MUST be after all routes and the SPA fallback) ---
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.status(404).json({ status: 'error', code: 404, message: 'Route not found' });
  });

  // --- Default Express Error Handler ---
  app.use((err: Error | ApiError, req: Request, res: Response, next: NextFunction): void => {
    let apiErrorResponse: ApiErrorResponse;

    if (err instanceof ApiError) {
      apiErrorResponse = toApiErrorResponse(err);
      if (serverEnv.NODE_ENV === 'development' && !err.clientMessage) {
        apiErrorResponse.debug = err.message;
      }
    } else {
      logUnhandledRequestError(requestPathForLog(req), req.method, err);
      apiErrorResponse = { status: 'error', code: 500, message: 'Internal Server Error' };
      if (serverEnv.NODE_ENV === 'development') {
        apiErrorResponse.debug = err.message;
      }
    }
    if (apiErrorResponse.details === undefined) {
      delete apiErrorResponse.details;
    }
    res.status(apiErrorResponse.code).json(apiErrorResponse);
  });

  httpServer.listen(port, host, () => {
    if (!isProduction && port !== preferredPort) {
      console.info(`Port ${preferredPort} is busy; using ${port} instead.`);
    }
    console.info(`Local: ${localOrigin}`);

    flowLogger.info('server', 'startup.complete', {
      mode: isProduction ? 'production' : 'development',
      host,
      port,
      base: BASE,
    });
    startDurableBackgroundWorkers();
    void finalizationJobService
      .resumePendingJobs()
      .then((resumedCount) => {
        flowLogger.info('server', 'finalizationJobs.resume.complete', { resumedCount });
      })
      .catch((error) => {
        flowLogger.error('server', 'finalizationJobs.resume.failed', serializeError(error));
      });
    void relationshipRecapJobService
      .resumePendingJobs()
      .then((resumedCount) => flowLogger.info('server', 'relationshipRecapJobs.resume.complete', { resumedCount }))
      .catch((error) => flowLogger.error('server', 'relationshipRecapJobs.resume.failed', serializeError(error)));
  });

  let isShuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals) => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    stopDurableBackgroundWorkers();
    flowLogger.info('server', 'shutdown.start', { signal });

    await vite?.close();
    httpServer.close(() => {
      void flowLogger.flush().finally(() => process.exit(0));
    });
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

// --- Initialize Server ---
createServer().catch((err) => {
  console.error('[server] startup failed:', err);
  flowLogger.error('server', 'startup.failed', serializeError(err));
  process.exit(1);
});
