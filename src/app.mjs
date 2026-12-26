import dotenv from "dotenv";

dotenv.config();

import cors from "cors";
import express from "express";
import swaggerUi from "swagger-ui-express";
import { authenticate } from "./middleware/auth.mjs";
import authcheckRouter from "./routes/authcheck.mjs";
import createBuildsRouter from "./routes/builds.mjs";
import hobbyRouter from "./routes/hobby.mjs";
import imagesRouter from "./routes/images.mjs";
import createMicropubRouter from "./routes/micropub.mjs";
import openaiRouter from "./routes/openai.mjs";
import openapiRouter from "./routes/openapi.mjs";
import photosRouter from "./routes/photos.mjs";
import createPublishRouter from "./routes/publish.mjs";
import siteFeedsRouter from "./routes/siteFeeds.mjs";
import { createBunnyStorageConfig } from "./utils/bunnyStorage.mjs";
import { createDatabaseConnection } from "./utils/cosmosDb.mjs";
import log, { describeError } from "./utils/logger.mjs";
import swaggerSpec from "./utils/swaggerSpec.mjs";

const app = express();
// remove the x-powered-by header
app.disable("x-powered-by");
// Enable CORS for localhost
app.use(
    cors({
        origin: [
            "http://localhost:8080",
            "http://localhost:5173",
            "https://dash.home.chrismcleod.cloud",
        ],
    }),
);
// Middleware

// Middleware to log requests
app.use((req, _, next) => {
    log.info(`${req.method} ${req.path}`);
    next();
});

app.use((req, _, next) => {
    req.database = createDatabaseConnection(
        process.env.COSMOS_CONNECTION_STRING,
        process.env.COSMOS_DATABASE,
    );
    // req.storageContainerClient = createStorageContainerClient(
    //   process.env.STORAGE_ACCOUNT,
    //   process.env.STORAGE_KEY,
    //   process.env.CONTAINER_NAME
    // );
    req.bunnyStorageConfig = createBunnyStorageConfig(
        process.env.BUNNY_CONTAINER,
        process.env.BUNNY_ACCESS_KEY,
        process.env.BUNNY_REGION,
    );
    next();
});
const json = express.json();

app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(swaggerSpec));
app.use("/", openapiRouter);
app.use("/photos", json, photosRouter);
app.use("/authcheck", json, authcheckRouter);

app.use(authenticate);
app.use(createBuildsRouter());

// Routes accepting full posts set their own JSON body limits after authentication.
app.use(createPublishRouter());
app.use("/openai", openaiRouter);
app.use(json);

// Routes
app.use("/micropub", createMicropubRouter());
app.use(siteFeedsRouter);
app.use("/images", imagesRouter);
app.use("/hobby", hobbyRouter);

// Last-resort handler: without this, thrown route errors and malformed JSON
// bodies are swallowed by express's default handler and never reach Winston.
app.use((err, req, res, _next) => {
    const status = err.status ?? err.statusCode ?? 500;
    // Body parser errors can include the original request, including secrets.
    if (err.type === "entity.parse.failed") {
        log.warn("Malformed JSON request", { method: req.method, path: req.path });
        return res.status(400).json({ error: "Invalid JSON" });
    }
    if (err.type === "entity.too.large") {
        return res.status(413).json({ error: "Request body is too large" });
    }
    log.error(`Unhandled error on ${req.method} ${req.path} -> ${status} ${describeError(err)}`);
    if (res.headersSent) return;
    res.status(status).json({
        error: status === 400 ? (err.message ?? "Bad request") : "Internal server error",
    });
});

// Start the server
const PORT = process.env.PORT || 3000;

/**
 * Starts the server and listens on the specified port.
 * @param {number} PORT - The port number to listen on.
 */
app.listen(PORT, () => {
    log.info(`Server is running on port ${PORT}`);
});

// gracefully handle shutdown
process.on("SIGINT", () => {
    log.info("Shutting down");
    process.exit(0);
});
