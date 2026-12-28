/**
 * @typedef {Object} ImageObject
 * @property {string} original - The URL of the original image.
 * @property {Object} metadata - The metadata of the image.
 * @property {Array<Object>} metadata.avif - The avif format metadata of the image.
 * @property {Array<Object>} metadata.webp - The webp format metadata of the image.
 * @property {Array<Object>} metadata.jpeg - The jpeg format metadata of the image.
 * @property {string} [createdAt] - The ISO string of the creation date of the image.
 * @property {string} [alt] - Alternative text when available.
 * @property {string} [creationDate] - Date the photo was taken.
 * @property {string} [id] - The unique identifier of the image.
 */

/**
 * Read newest uploads first. Single lookups and gallery pages use the same ordering.
 * @param {import("@azure/cosmos").Container} container
 * @param {{offset?: number, limit?: number, q?: string}} [options]
 * @returns {Promise<ImageObject[]>}
 */
export async function getImageData(container, { offset = 0, limit, q } = {}) {
    let query = "SELECT c.id, c.original, c.metadata, c.createdAt, c.creationDate, c.alt FROM c";
    const parameters = [];
    if (q) {
        query += ` WHERE CONTAINS(c.original, @q, true) OR CONTAINS(c.createdAt, @q, true)
            OR CONTAINS(c.creationDate, @q, true) OR CONTAINS(c.alt, @q, true)`;
        parameters.push({ name: "@q", value: q });
    }
    query += " ORDER BY c.createdAt DESC";
    if (limit !== undefined) {
        query += " OFFSET @offset LIMIT @limit";
        parameters.push({ name: "@offset", value: offset }, { name: "@limit", value: limit });
    }
    const { resources } = await container.items.query({ query, parameters }).fetchAll();
    return resources;
}

/**
 * Finds the image record matching a URL, whether that URL is the original
 * upload or one of the generated derivatives.
 * @param {import("@azure/cosmos").Container} container
 * @param {string} url - The image URL to match exactly.
 * @returns {Promise<ImageObject|null>} The matching record, or null if none.
 */
export const findImageByUrl = async (container, url) => {
    const querySpec = {
        query: `SELECT c.id, c.original, c.metadata, c.createdAt, c.creationDate FROM c
                WHERE c.original = @url
                   OR EXISTS(SELECT VALUE m FROM m IN c.metadata.jpeg WHERE m.url = @url)
                   OR EXISTS(SELECT VALUE m FROM m IN c.metadata.webp WHERE m.url = @url)
                   OR EXISTS(SELECT VALUE m FROM m IN c.metadata.avif WHERE m.url = @url)
                OFFSET 0 LIMIT 1`,
        parameters: [{ name: "@url", value: url }],
    };
    const { resources: items } = await container.items.query(querySpec).fetchAll();
    return items[0] ?? null;
};

/**
 * Saves image data to Cosmos DB container.
 * @param {ImageObject} image - The image data to be saved.
 * @returns {Promise<void>} A promise that resolves when the image data is saved.
 */
export const saveImageData = async (container, image) => {
    await container.items.create({ ...image, createdAt: new Date().toISOString() });
};
