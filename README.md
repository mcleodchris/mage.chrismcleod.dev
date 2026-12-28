
# Mage

Mage handles image uploads, blog and photo publishing, Micropub posts and Bridgy cross-posting for photos, notes and blog posts. It uses Azure Cosmos DB and Bunny Storage.


## Project Structure

```
├── src
│   ├── app.mjs                # Express app setup, middleware, routes
│   ├── routes/                # API endpoints (micropub, images, photos, etc.)
│   ├── utils/                 # Core utilities (storage, DB, image processing, logging)
│   ├── middleware/auth.mjs    # Bearer token authentication
│   └── types/                 # Type definitions
├── saved/                     # Saved images (temporary)
├── temp/                      # Multer temp uploads
├── package.json
└── README.md
```


## Installation & Setup

1. Clone the repository.
2. Navigate to the project directory: `cd ~/Projects/apis/mage.chrismcleod.dev/`
3. Install dependencies: `npm install`
4. Set up environment variables in a `.env` file (see below)
5. Start the server: `npm start`

### Required Environment Variables
- `SHARED_SECRET` (Bearer token for protected routes, including the site webhooks and note syndication links)
- `COSMOS_CONNECTION_STRING`, `COSMOS_DATABASE`, `COSMOS_CONTAINER` (Azure Cosmos DB)
- `STORAGE_ACCOUNT`, `STORAGE_KEY`, `CONTAINER_NAME` (Azure Blob Storage)
- `BUNNY_CONTAINER`, `BUNNY_ACCESS_KEY`, `BUNNY_REGION` (Bunny Storage)
- `BASE_URL`, `UPLOAD_PATH`, `SAVE_PATH`, `TEMP_PATH` (paths)
- `OPENAI_API_KEY` (OpenAI API integration)


## Usage & Endpoints

### Authentication
Send `Authorization: Bearer <SHARED_SECRET>` to protected routes. The photo webhook, API documentation, OpenAPI JSON and token check are mounted before Bearer authentication.

### Main Endpoints
- [`POST /micropub`](#bookmarks) — Create a bookmark, note or like
- `POST /micropub/media` — Upload image (multipart/form-data, Bearer token required)
- [`GET /images/list`](#image-library) — Browse or search image metadata
- `GET /micropub/media?q=last` — Get the most recent upload
- `GET /images/image/:index` — Get image metadata by index
- [`GET /posts` and `POST /publish`](#blog-posts) — Find existing blog posts and create a published post
- [`GET /builds`](#site-builds) — Check the blog and photos deployment workflows
- [`POST /openai/generate-post-description`](#description-suggestions) — Suggest a blog post description
- `POST /photos/webhook` — Netlify webhook for photo feed updates
- [`POST /blog/webhook`](#cross-posting-notes-and-blog-posts) — Initialize, preview or cross-post blog posts to Mastodon (Bearer required)
- [`POST /notes/webhook`](#cross-posting-notes-and-blog-posts) — Initialize, preview or cross-post notes with Bridgy (Bearer required)
- [`GET /notes/syndication`](#syndication-links) — List confirmed Mastodon and Bluesky copies of notes (Bearer required)
- `GET /api-docs` — Swagger/OpenAPI documentation
- `GET /openapi.json` — Machine-readable API specification

#### Example: Upload an Image
```bash
curl -X POST \
  -H "Authorization: Bearer <your_token>" \
  -H "Content-Type: multipart/form-data" \
  -F "file=@image.jpg;type=image/jpeg" \
  http://localhost:3000/micropub/media
```

Replace `<your_token>` with your Bearer token, and `image.jpg` with your image file path.

Mage waits for Bunny to accept the original, uploads up to four resized files at a time per image, then saves the metadata in Cosmos DB. A successful upload returns 201 with the original URL in `Location`. A failed transfer or database write can leave files in Bunny. See the [local performance checks](bench/README.md) for the comparison and how to repeat it.

Mage reads JPEG EXIF and PNG text from image headers asynchronously. The photo date uses JPEG `DateTimeOriginal` or a PNG header’s `Creation Time` or `creation_time` value. It falls back to upload time when unavailable or invalid, including PNG dates stored after the image data.

## Image library

Call `GET /images/list?limit=48&offset=0` with the Bearer token to get `{"images":[…],"nextOffset":48}`. Pass the returned offset with the same search and limit until `nextOffset` is `null`. The server reads one extra record to check for another page. Controlplane uses this in Photos and the post editor.

- Any of `limit` (1–100, default 48), `offset` (zero-based, default 0) or `q` selects a page. Calling `/images/list` without them still returns the full array for older clients.
- `q` matches a case-insensitive substring of the original URL, upload date, photo creation date or alt text before paging. For example, `/images/list?q=2026-12` searches the whole library. Search terms are limited to 200 characters.
- Images are ordered by `createdAt` descending. New uploads store this timestamp separately from the photo’s `creationDate`. Refresh from offset 0 after new uploads because offsets may shift.
- `GET /images/image/:index` and `GET /micropub/media?q=last` request one record each. Invalid indices or paging parameters return 400. A missing record returns 404.

## Site builds

Controlplane calls `GET /builds` with its usual Bearer token. Mage reads the ten most recent GitHub Actions runs of `deploy-to-bunny.yml` for each site under `GITHUB_OWNER`.

| Site | Repository | Branch |
| --- | --- | --- |
| Blog | `BLOG_REPO` or `MICROPUB_REPO` | `BLOG_BRANCH` or `develop` |
| Photos | `GITHUB_REPO` | `main` |

The response contains `blog`, `photos` and `refreshAfterSeconds`. Each site has a `current` run (running takes priority over queued) and a `latest` completed run, ordered by update time. Runs include the build number, status or conclusion, GitHub link and update time. A missing run is `null`. A site is `null` if its configuration is missing or GitHub could not be reached for that site.

For frequent checks, give Mage's `GITHUB_TOKEN` [Actions read access](https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-workflow) on both repositories. Mage shares results for ten seconds. If the token is absent or GitHub returns 401, build checks use public access until Mage restarts and share results for 150 seconds to respect [GitHub's rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api). Publishing still requires a valid token with write access.

## Bookmarks

Controlplane requests an editable title on paste via `POST /micropub/bookmark-title`. This Bearer-authenticated endpoint accepts `{"url":"https://example.org/article"}` and returns `{"title":"…"}`. It reads the HTML title first, then falls back to Open Graph and Twitter titles. A page with no title returns an empty string. Lookup never publishes anything.

Mage requests public HTTP and HTTPS pages on their default ports, without forwarding the Bearer token or cookies. It checks the destination at each redirect and limits lookup to three redirects, six seconds and the first 256 KiB of HTML. Pages requiring JavaScript or sign-in may need a manual title.

To publish, Controlplane sends a separate request to `POST /micropub` with the usual Bearer token. Provide one HTTP or HTTPS URL in `bookmark-of` and the final title in `name`. Mage preserves the query string and fragment and uses the submitted title without another lookup. A Markdown comment, tags and an ISO publication date with a time zone are optional.

```json
{
  "type": ["h-entry"],
  "properties": {
    "bookmark-of": ["https://example.org/walks#islands"],
    "name": ["A short walk in the Isles"],
    "content": ["Try the **coastal** route."],
    "category": ["Walking", "Day Trips"],
    "published": ["2026-12-22T14:30:00.000Z"]
  }
}
```

Mage uses `GITHUB_OWNER`, `GITHUB_TOKEN` and `BLOG_REPO` (falling back to `MICROPUB_REPO`). The branch is `BLOG_BRANCH` or `develop`. The example creates `src/bookmarks/2026-12-22-a-short-walk-in-the-isles.md` with a UUID, UTC date, title, `bookmarkOf`, and tags `walking` and `day-trips`. Without a date Mage uses the current time. The commit is immediate.

After GitHub accepts the file, Mage returns 202 with the future page URL in both `Location` and the JSON `url` field. The example gives `https://chrismcleod.dev/bookmarks/a-short-walk-in-the-isles/`. The page appears after the site build.

Set `SITE_BASE_URL` to the public URL of the deployment you publish to. Mage uses it for the bookmark index and for bookmark, note and like URLs. For example, `https://preview.example.org/site` and `https://preview.example.org/site/` both use `https://preview.example.org/site/bookmarks/data.json` for duplicate checks.

An invalid bookmark returns 400. A title that would reuse a known page URL or a GitHub file conflict returns 409. Mage checks the public [bookmark index](https://chrismcleod.dev/bookmarks/data.json) and holds new URLs in memory until a site build includes them. As with blog posts, the index is cached for five minutes and an outage leaves only the last successful index and this process’s reservations available. Check the branch after a timeout before retrying.

## Blog posts

All blog endpoints require a Bearer token. Controlplane saves drafts in the browser. Requesting a description sends the title and Markdown to Mage for summarisation. Only an explicit publish writes the post to GitHub.

For publishing, configure `GITHUB_OWNER` and a `GITHUB_TOKEN` with permission to create files in the blog repository. Set `BLOG_REPO=next.chrismcleod.dev` or leave it unset to use the existing `MICROPUB_REPO`. Photo posts continue to use `GITHUB_REPO`. The blog branch defaults to `develop` and the directory to `src/posts`. Override those with `BLOG_BRANCH` and `BLOG_CONTENT_PATH` if needed. Set both `GITHUB_NAME` and `GITHUB_EMAIL` to specify the committer.

`GET /posts` returns a `posts` array with the `title`, canonical `url` and ISO `date` of every published post. Mage caches the [public archive](https://chrismcleod.dev/archive/posts.json) for five minutes. On the previous site design, a 404 triggers a read of the paginated archive. Search terms stay in Controlplane. If the archive cannot be loaded, the endpoint returns 502 and publishing remains available.

`POST /publish` accepts up to 2 MiB of JSON. A blog post requires a title and Markdown body.

```json
{
  "type": "blog",
  "data": {
    "frontmatter": {
      "title": "Reading on the train",
      "date": "2026-12-22T14:30:00.000Z",
      "tags": ["reading", "travel"],
      "description": "A few books for a long journey."
    },
    "content": "## December\n\nMy reading list…"
  }
}
```

Mage generates a UUID and current timestamp if omitted. The optional `date` is publication metadata. Even with a future date, the commit is immediate. Mage uses the site's slug rules for tags and the dated filename, then creates the Markdown file with YAML front matter. The site deployment generates the preview image and AT Protocol metadata.

A 201 response includes the future post `url`. The site build may still be running. A draft flag or malformed post returns 400. A duplicate permalink or file conflict returns 409. Changing the date changes the filename but leaves the permalink unchanged.

Mage reserves a permalink during the GitHub write. It releases the reservation on failure and keeps successful writes reserved until a refreshed archive lists them. If the archive is unavailable, Mage checks its last successful index and local reservations. These checks apply within one running Mage process. After a timeout, check the branch before retrying, especially if Mage restarted or runs on multiple replicas. GitHub file creation never supplies a SHA to overwrite an existing file.

### Description suggestions

`POST /openai/generate-post-description` accepts a JSON object with a non-empty Markdown `content` string and an optional `title` string, which may be blank. The request limit is 2 MiB. Mage returns a single-line `description` for review and a `traceId` for troubleshooting.

Mage sends up to 512 characters of the title and 32,000 characters of Markdown to the configured OpenAI Responses endpoint. For longer posts it uses the opening and ending. It requests a British English summary of around 140–160 characters with `store: false`. Mage leaves draft text and model output out of its logs. This endpoint does not publish or save a post.

The endpoint shares `OPENAI_API_KEY`, `OPENAI_MODEL` and `OPENAI_BASE_URL` with image alt text generation. The model defaults to `gpt-5.4-mini`. Without an API key, generation returns 503 and manual descriptions remain available.

## Cross-posting notes and blog posts

| Webhook | Public JSON Feed | Bridgy destinations |
|---|---|---|
| `POST /notes/webhook` | [Notes](https://chrismcleod.dev/follow/notes/feed.json) | Mastodon and Bluesky |
| `POST /blog/webhook` | [Blog](https://chrismcleod.dev/follow/blog/feed.json) | Mastodon only. Sequoia handles Bluesky. |

Mage sends [Bridgy Publish](https://brid.gy/about#publish-webmention) one form-encoded Webmention per destination. The only fields are the canonical page URL as `source` and `https://brid.gy/publish/mastodon` or `https://brid.gy/publish/bluesky` as `target`. Bridgy reads the public page's microformats and publication links. Mage ignores `_posse` and needs no social network credentials.

### Configuration

- Set Mage's `SHARED_SECRET`, `COSMOS_CONNECTION_STRING` and `COSMOS_DATABASE`. Use HTTPS. Grant the Mage database identity container metadata read, item read, query, create and replace access.
- Both feeds use `NOTES_CROSSPOST_CONTAINER` if set, otherwise `CROSSPOST_CONTAINER`, defaulting to `crosspost`. Use the same database and container on every replica. Mage never creates a container.
- Use a single write region and a single partition key of `/id`, `/source`, `/type`, `/url` or `/partitionKey`. The container must allow multiple records per URL. If the photo container has a different key or conflicting uniqueness constraints, provision a dedicated container with `/id` and set only `NOTES_CROSSPOST_CONTAINER` to its name. Keep the records indefinitely.

### Safe first run

Deploy Mage before enabling the new webhook in the website workflow. Avoid publishing to that feed during setup. The two feeds have independent baselines. If notes are already running, leave them running and follow these steps for `blog` only. For a new notes installation substitute `notes` for `blog`.

From a machine with access to Mage, load the existing `MAGE_API_TOKEN` (Mage's `SHARED_SECRET`) securely into your shell environment and keep shell tracing off.

```bash
mage_feed_webhook() {
  curl --fail-with-body --silent --show-error \
    -H "Authorization: Bearer ${MAGE_API_TOKEN:?}" \
    --json "{\"mode\":\"$2\"}" "https://mage.chrismcleod.dev/$1/webhook"
}
```

1. Run `mage_feed_webhook blog dry-run`. Expect `initialized: false`, a `baselineCount` matching the distinct current feed URLs and empty `actions`. This only reads data. If already initialized, check the existing cutoff and actions before proceeding.
2. Run `mage_feed_webhook blog initialize` once. Verify `initialized: true`, the count, the UTC `initializedAt` timestamp and empty `actions`. This creates one baseline and sends nothing. Repeating it preserves the original baseline. Never initialize from a deployment workflow.
3. Run `mage_feed_webhook blog dry-run` again. Expect the same cutoff and empty `actions` for an unchanged feed. If a new post has appeared since initialization, expect just one `would-send` for Mastodon. Stop if unexpected URLs appear.
4. Enable the webhook in the [website deployment workflow](https://github.com/mcleodchris/next.chrismcleod.dev/blob/develop/.github/workflows/deploy-to-bunny.yml). It uses the same token to call both webhooks with `{"mode":"publish"}` after verifying the live site and rechecking the `develop` revision. A manual `mage_feed_webhook blog publish` also sends eligible Webmentions immediately. Keep the baseline and delivery records if you pause automation.

### Delivery and retries

- Send exactly one JSON field, `mode`. Missing or invalid modes return 400, invalid credentials return 401, and publishing before initialization returns 409. A concurrent initializer can receive 409. Check with a dry run.
- Mage validates the entire feed before writing. Each item needs a nonempty string ID, an ISO publication timestamp with timezone and a canonical `https://chrismcleod.dev/notes/YYYYMMDDHHmm/` or `https://chrismcleod.dev/blog/<slug>/` URL matching its feed. An empty or malformed feed returns 502. Only URLs outside the baseline with `initializedAt < date_published <= now` are eligible. For notes, Mage also skips permalinks dated before the initialization minute in UTC, protecting older notes that resurface with changed metadata. This deliberately excludes backdated posts.
- The `notes-baseline` and `blog-baseline` documents store the respective cutoffs and original URLs. Delivery IDs are `note-YYYYMMDDHHmm-<destination>` and `post-<SHA-256 of URL>-mastodon`. Changes to the text or feed ID do not resend a URL. Changing a blog slug creates a new URL. Existing photos retain their original IDs, `webmentionSent` values and skip-on-existence behaviour.
- Before sending anything, Mage saves every new delivery in the feed as `waiting`. If only one destination is saved before a storage error, the next call uses that record to recover the missing destination even if the note has left the feed. If a result write fails, the other deliveries can still proceed on a later call.
- The feeds share the existing `notes-destination-mastodon` record. Only notes use `notes-destination-bluesky`. Mage uses [conditional Cosmos DB writes](https://learn.microsoft.com/en-us/azure/cosmos-db/database-transactions-optimistic-concurrency) to reserve the destination and then the individual delivery for 90 seconds. Overlapping calls honour the same cooldown, and a busy Mastodon account leaves Bluesky available.
- Webmention requests time out after 20 seconds. Successful HTTP 2xx responses are saved immediately. The external request and database write cannot be made atomic. After a crash or lost response, a later call can resubmit the same source and target. If [Bridgy confirms previous publication](https://github.com/snarfed/bridgy/blob/main/publish.py) with an already-published error and original post URL, Mage records success and reports `already-published`.
- A completed call returns 200. A publish with failed, deferred or busy work returns 503 with `Retry-After` in seconds. Inspect `actions` for the destination, outcome, HTTP status or network error, and `retryAt` in Unix milliseconds. Storage errors return 500 or 503. Logs omit tokens and response bodies.
- A 429 or failed response with `Retry-After` pauses that destination. Transient failures back off from one minute to one hour. Other 4xx rejections wait one hour by default. Check the page and Bridgy account for persistent rejections. After the delay, rerun the step or use a later deployment. Mage has no background timer. Pending deliveries survive feed rotation. Trigger each webhook often enough to see every new entry before it leaves the feed.

### Syndication links

Use `GET /notes/syndication` from the website build to match each canonical note `url` with its public copies. Use each `syndicationUrl` as the `href` of a link with `class="u-syndication"`. Keep the Bearer token out of client-side code.

```bash
curl --fail-with-body --silent --show-error \
  -H "Authorization: Bearer ${MAGE_API_TOKEN:?}" \
  https://mage.chrismcleod.dev/notes/syndication
```

The response is a JSON array with one entry per note and confirmed destination. For example, a note published to both accounts would yield the following response.

```json
[
  {
    "url": "https://chrismcleod.dev/notes/202612211544/",
    "destination": "mastodon",
    "syndicationUrl": "https://social.lol/@chrisplusplus/123456789"
  },
  {
    "url": "https://chrismcleod.dev/notes/202612211544/",
    "destination": "bluesky",
    "syndicationUrl": "https://bsky.app/profile/chrismcleod.dev/post/3example12345"
  }
]
```

Mage saves the first valid link from Bridgy's `Location` header or JSON `url` field on the destination's existing Cosmos DB record when marking it `sent`. For confirmed duplicates it uses `original.url`. Mage accepts only HTTPS post permalinks for `social.lol/@chrisplusplus` and `bsky.app/profile/chrismcleod.dev`. It checks the links again on read and never stores the response body.

The endpoint reads Cosmos DB only. A confirmed copy appears even while the other destination is pending, and remains available after the note leaves the feed. Photos, baseline records, pending deliveries and deliveries without a valid URL are omitted. If there are no matching copies, Mage returns `200` with `[]`. A successful delivery without a usable link stays sent. Older records require no migration, backfill or republication.

## Data Flow & Integrations
- Uploaded images are saved to `saved/` (temp), then uploaded to Bunny Storage (default) and optionally Azure Blob Storage.
- Metadata (including EXIF/PNG info, resized formats) is stored in Azure Cosmos DB.
- All image metadata objects follow the `ImageObject` typedef in `src/utils/imageList.mjs`.
- Logging via Winston (`src/utils/logger.mjs`).

## Developer Notes
- Run `npm test` with Node.js 22 or newer. The tests use an in-memory Cosmos DB substitute, mocked feed and publishing requests, and an Express listener on loopback. Run `npx biome check .` for lint and formatting checks.
- Use ES modules (`.mjs`), async/await, and JSDoc for type hints.
- Extend endpoints by following patterns in `src/routes/` and attaching required clients to `req` in middleware.
- For new storage integrations, follow the structure in `azureStorage.mjs` and `bunnyStorage.mjs`.

## License
MIT License. See [LICENSE](./LICENSE).

## Contributing
Fork the repository and submit a pull request.

## Contact
Open an issue or reach out to the maintainers.

## Acknowledgements
Inspired by the need for a simple Node.js REST API for authenticated image uploads and metadata extraction.

