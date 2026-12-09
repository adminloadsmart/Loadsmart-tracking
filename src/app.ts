import cors from 'cors';
import express, { Express } from 'express';
import helmet from 'helmet';
import { Container } from './composition-root';
import { env } from './config/env';
import { API_VERSION_PREFIX } from './shared/constants/api';
import { errorHandler, notFoundHandler } from './shared/middleware/error-handler.middleware';
import { requestId } from './shared/middleware/request-id.middleware';
import { createDocsRouter } from './shared/openapi/docs';

// REST API for the api role. Health/readiness/metrics are NOT here — they live on the ops server
// (shared/lifecycle/ops-server.ts) so every role exposes them the same way.
export function createApp({ publicRouters, authMiddleware, routers }: Container): Express {
  if (routers.length > 0 && !authMiddleware) {
    throw new Error('Authenticated routers require an authMiddleware');
  }
  const app = express();

  app.disable('x-powered-by');
  // Behind the LB, so req.ip is the client (per-IP limits on the public share-link routes).
  if (env.trustProxy > 0) app.set('trust proxy', env.trustProxy);
  app.use(helmet());
  app.use(
    cors({
      origin: (origin, callback) => {
        // Non-browser clients do not send an Origin header and should remain supported.
        if (!origin || env.corsOrigins.includes(origin)) {
          callback(null, true);
          return;
        }
        callback(new Error('Origin is not allowed by CORS'));
      },
      credentials: true,
    }),
  );
  app.use(express.json({ limit: '1mb' }));
  app.use(requestId);

  // Ahead of auth, and only outside production: Swagger UI/spec must load without a token, and
  // must not exist as a route at all once NODE_ENV=production.
  if (env.nodeEnv !== 'production') {
    app.use('/docs', createDocsRouter());
  }

  // No auth: public share-link tracking (the token in the URL is the credential).
  for (const { path, router } of publicRouters) {
    app.use(`${API_VERSION_PREFIX}${path}`, router);
  }

  // Everything below needs a staff access token from the main backend (shared JWT_SECRET — see
  // docs/ROADMAP.md §8.3); tenant scoping is enforced per query from req.tenantScope.
  if (authMiddleware) {
    for (const { path, router } of routers) {
      app.use(`${API_VERSION_PREFIX}${path}`, authMiddleware, router);
    }
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
