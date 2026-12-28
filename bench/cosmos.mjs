import assert from "node:assert/strict";
import * as cosmos from "../src/utils/cosmosDb.mjs";

// Exercise the installed SDK without sending a query or loading .env.
process.env.COSMOS_CONNECTION_STRING =
    "AccountEndpoint=https://example.invalid/;AccountKey=dGVzdA==;";
process.env.COSMOS_DATABASE = "bench";
const getDatabase =
    cosmos.getDatabase ??
    (() =>
        cosmos.createDatabaseConnection(
            process.env.COSMOS_CONNECTION_STRING,
            process.env.COSMOS_DATABASE,
        ));
const samples = [];
let clients;
const requests = 1000;
for (let batch = 0; batch < 12; batch++) {
    const databases = new Array(requests);
    const start = performance.now();
    for (let i = 0; i < requests; i++) databases[i] = getDatabase();
    if (batch) samples.push(performance.now() - start);
    clients = new Set();
    for (const db of databases) {
        assert.equal(db.id, "bench");
        clients.add(db.client);
    }
    if (clients.size > 1 || batch === 11) {
        for (const client of clients) client.dispose();
    }
}
console.log({
    requests,
    clientsPerBatch: clients.size,
    medianMs: samples.sort((a, b) => a - b)[5],
});
