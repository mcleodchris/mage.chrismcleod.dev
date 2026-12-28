import exifParser from "exif-parser";
import sharp from "sharp";

/**
 * Read only image metadata and keep exif-parser's tag names and timestamp conversion.
 * @param {string} imagePath
 * @returns {Promise<Record<string, unknown>>}
 */
export async function extractExifData(imagePath) {
    const { exif } = await sharp(imagePath).metadata();
    if (!exif) return {};

    // Sharp returns the APP1 payload. exif-parser expects the marker and length too.
    const header = Buffer.from([0xff, 0xe1, 0, 0]);
    header.writeUInt16BE(exif.length + 2, 2);
    return exifParser.create(Buffer.concat([header, exif])).parse().tags;
}

/**
 * Accept both the standard PNG keyword and the older creation_time spelling.
 * @param {string} imagePath
 * @returns {Promise<{creationTime?: string}>}
 */
export async function extractPngMetadata(imagePath) {
    const { comments = [] } = await sharp(imagePath).metadata();
    const date = comments.find(({ keyword }) => /^creation[ _]time$/i.test(keyword));
    return { creationTime: date?.text };
}
