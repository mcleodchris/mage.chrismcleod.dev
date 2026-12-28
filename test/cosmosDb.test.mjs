import assert from "node:assert/strict";
import test from "node:test";
import { getDatabase } from "../src/utils/cosmosDb.mjs";

test("requests share a single configured Cosmos database and client", (t) => {
    const env = process.env;
    t.after(() => {
        process.env = env;
    });
    process.env = {
        ...env,
        COSMOS_CONNECTION_STRING: "AccountEndpoint=https://example.invalid/;AccountKey=dGVzdA==;",
        COSMOS_DATABASE: "test-db",
    };
    const database = getDatabase();
    t.after(() => database.client.dispose());
    assert.equal(database.id, "test-db");
    assert.equal(getDatabase(), database);
    assert.equal(getDatabase().container("images").database.client, database.client);
});
