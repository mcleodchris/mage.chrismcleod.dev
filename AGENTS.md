# Mage publishing API

Mage handles media, Micropub, publishing and cross-posting. Start in `src/app.mjs` for Express middleware order. Keep protected routers after `authenticate`. Publishing and OpenAI set their own body limits before the shared JSON parser. Use the request’s Cosmos and Bunny clients, ES modules and JSDoc for shared types. Keep route changes consistent with `src/utils/swaggerSpec.mjs` and `README.md`.

## Run locally

- Use Node 22 or later and `npm ci`. Run `npm test` and `npx biome check .`. Tests use loopback Express listeners and mocked external services.
- `npm start` serves port 3000 by default and loads `.env`. Use isolated services and disposable uploads. Keep `temp/`, `saved/` contents and credentials out of commits. Use `src/utils/logger.mjs` and omit request secrets and upstream bodies. Parameterise Cosmos queries and validate upload paths and external URLs.
- Read [Safe first run](README.md#safe-first-run) before exercising feed webhooks. Initialisation changes the delivery baseline. A push to `develop` publishes a Docker image.

## Verify a publish without external writes

Run `node --test test/publish.test.mjs`. Reuse its router fixture with a mocked GitHub client and archive. Check the returned URL, Markdown path and YAML for a successful `POST /publish` (201). While that write is pending, a second title resolving to the same URL must return 409 with only one GitHub call. Drafts must return 400 with none.

Preserve separate blog and photo destinations in `src/routes/publish.mjs`. Release a failed blog reservation and keep a successful one until the archive catches up. `src/utils/postArchive.mjs` stores reservations in one process. Check the destination branch before retrying an ambiguous timeout.
