/**
 * Utility module for interacting with Bunny.net Storage API.
 * @module bunnyStorage
 */
import { createReadStream } from "node:fs";
import https from "node:https";
import { pipeline } from "node:stream/promises";

/**
 * Uploads a file to Bunny.net Storage.
 * @param {Object} config - Bunny storage config object.
 * @param {string} config.region - Bunny storage region (empty string for German region).
 * @param {string} config.storageZone - Bunny storage zone name.
 * @param {string} config.accessKey - Bunny storage API key.
 * @param {string} filePath - Path to the file to upload.
 * @param {string} blobName - Name to use for the uploaded file in Bunny storage.
 * @returns {Promise<void>} Resolves when upload is complete.
 */
export async function uploadToBunnyStorage(config, filePath, blobName) {
    const REGION = config.region || "";
    const BASE_HOSTNAME = "storage.bunnycdn.com";
    const HOSTNAME = REGION ? `${REGION}.${BASE_HOSTNAME}` : BASE_HOSTNAME;
    const STORAGE_ZONE_NAME = config.storageZone;
    const ACCESS_KEY = config.accessKey;

    const options = {
        method: "PUT",
        host: HOSTNAME,
        path: `/${STORAGE_ZONE_NAME}/${blobName}`,
        headers: {
            AccessKey: ACCESS_KEY,
            "Content-Type": "application/octet-stream",
        },
    };

    await new Promise((resolve, reject) => {
        const request = https.request(options, (response) => {
            response.on("error", reject);
            response.on("end", () => {
                const status = response.statusCode;
                if (status >= 200 && status < 300) resolve();
                else reject(new Error(`Bunny upload failed (HTTP ${status})`));
            });
            response.resume();
        });
        request.on("error", reject);
        pipeline(createReadStream(filePath), request).catch(reject);
    });
}

/**
 * Creates a Bunny storage config object.
 * @param {string} storageZone - Bunny storage zone name.
 * @param {string} accessKey - Bunny storage API key.
 * @param {string} [region] - Bunny storage region (optional).
 * @returns {Object} Bunny storage config object.
 */
export function createBunnyStorageConfig(storageZone, accessKey, region = "") {
    return {
        region,
        storageZone,
        accessKey,
    };
}
