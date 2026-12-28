import { CosmosClient } from "@azure/cosmos";

/** @type {import("@azure/cosmos").Database | undefined} */
let database;

// Initialise after dotenv, then keep the SDK's connection pool and caches across requests.
export function getDatabase() {
    if (!database) {
        const client = new CosmosClient(process.env.COSMOS_CONNECTION_STRING);
        database = client.database(process.env.COSMOS_DATABASE || "your-database");
    }
    return database;
}
