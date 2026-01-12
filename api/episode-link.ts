import type { VercelRequest, VercelResponse } from "@vercel/node";
import { XMLParser } from "fast-xml-parser";

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

interface RequestBody {
  showName: string;
  episodeTitle: string;
}

interface ApplePodcastResult {
  collectionId: number;
  collectionName: string;
  feedUrl: string;
}

interface AppleSearchResponse {
  resultCount: number;
  results: ApplePodcastResult[];
}

interface RSSItem {
  title: string;
  guid: string | { "#text": string };
}

interface RSSChannel {
  title: string;
  item: RSSItem | RSSItem[];
}

interface RSSFeed {
  rss: {
    channel: RSSChannel;
  };
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

/**
 * Normalizes text for fuzzy matching (lowercase, trim, collapse whitespace)
 */
function normalizeText(text: string): string {
  return text.toLowerCase().trim().replace(/\s+/g, " ");
}

/**
 * Checks if two strings are a fuzzy match
 */
function fuzzyMatch(a: string, b: string): boolean {
  const normA = normalizeText(a);
  const normB = normalizeText(b);
  return normA === normB || normA.includes(normB) || normB.includes(normA);
}

/**
 * Extracts the GUID value from either a string or an object with #text
 */
function extractGuid(guid: string | { "#text": string }): string {
  if (typeof guid === "string") {
    return guid;
  }
  return guid["#text"];
}

/**
 * Converts a string to URL-safe base64 without padding
 */
function toUrlSafeBase64(input: string): string {
  const base64 = Buffer.from(input, "utf-8").toString("base64");
  // Make URL-safe: replace + with -, / with _, and strip = padding
  return base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// -----------------------------------------------------------------------------
// Apple Podcasts Search
// -----------------------------------------------------------------------------

async function searchApplePodcasts(
  showName: string
): Promise<ApplePodcastResult | null> {
  const searchUrl = new URL("https://itunes.apple.com/search");
  searchUrl.searchParams.set("term", showName);
  searchUrl.searchParams.set("media", "podcast");
  searchUrl.searchParams.set("entity", "podcast");
  searchUrl.searchParams.set("limit", "10");

  const response = await fetch(searchUrl.toString());

  if (!response.ok) {
    throw new Error(`Apple Search API error: ${response.status}`);
  }

  const data: AppleSearchResponse = await response.json();

  if (data.resultCount === 0 || data.results.length === 0) {
    return null;
  }

  // Try to find an exact or fuzzy match on the show name
  const exactMatch = data.results.find(
    (r) => normalizeText(r.collectionName) === normalizeText(showName)
  );

  if (exactMatch) {
    return exactMatch;
  }

  // Fallback to fuzzy match
  const fuzzyMatchResult = data.results.find((r) =>
    fuzzyMatch(r.collectionName, showName)
  );

  // If no fuzzy match, return the first result
  return fuzzyMatchResult || data.results[0];
}

// -----------------------------------------------------------------------------
// RSS Feed Parsing
// -----------------------------------------------------------------------------

async function fetchAndParseRSSFeed(feedUrl: string): Promise<RSSItem[]> {
  const response = await fetch(feedUrl);

  if (!response.ok) {
    throw new Error(`Failed to fetch RSS feed: ${response.status}`);
  }

  const xmlText = await response.text();

  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    textNodeName: "#text",
  });

  const parsed: RSSFeed = parser.parse(xmlText);

  const channel = parsed.rss?.channel;
  if (!channel) {
    throw new Error("Invalid RSS feed structure");
  }

  // Handle both single item and array of items
  const items = channel.item;
  if (!items) {
    return [];
  }

  return Array.isArray(items) ? items : [items];
}

function findEpisode(episodes: RSSItem[], episodeTitle: string): RSSItem | null {
  // Try exact match first
  const exactMatch = episodes.find(
    (ep) => normalizeText(ep.title) === normalizeText(episodeTitle)
  );

  if (exactMatch) {
    return exactMatch;
  }

  // Try fuzzy match
  const fuzzyMatchResult = episodes.find((ep) =>
    fuzzyMatch(ep.title, episodeTitle)
  );

  return fuzzyMatchResult || null;
}

// -----------------------------------------------------------------------------
// Main Handler
// -----------------------------------------------------------------------------

export default async function handler(
  req: VercelRequest,
  res: VercelResponse
): Promise<void> {
  // Only allow POST
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed. Use POST." });
    return;
  }

  // Parse and validate request body
  const body = req.body as Partial<RequestBody>;

  if (!body.showName || typeof body.showName !== "string") {
    res.status(400).json({ error: "Missing or invalid 'showName' field" });
    return;
  }

  if (!body.episodeTitle || typeof body.episodeTitle !== "string") {
    res.status(400).json({ error: "Missing or invalid 'episodeTitle' field" });
    return;
  }

  const { showName, episodeTitle } = body;

  try {
    // Step 1: Search Apple Podcasts for the show
    const podcast = await searchApplePodcasts(showName);

    if (!podcast) {
      res.status(404).json({
        error: "Podcast not found",
        message: `No podcast found matching "${showName}"`,
      });
      return;
    }

    if (!podcast.feedUrl) {
      res.status(404).json({
        error: "No feed URL",
        message: `Podcast "${podcast.collectionName}" has no RSS feed URL`,
      });
      return;
    }

    // Step 2: Fetch and parse the RSS feed
    const episodes = await fetchAndParseRSSFeed(podcast.feedUrl);

    if (episodes.length === 0) {
      res.status(404).json({
        error: "No episodes",
        message: `Podcast "${podcast.collectionName}" has no episodes`,
      });
      return;
    }

    // Step 3: Find the matching episode
    const episode = findEpisode(episodes, episodeTitle);

    if (!episode) {
      res.status(404).json({
        error: "Episode not found",
        message: `No episode found matching "${episodeTitle}" in "${podcast.collectionName}"`,
        availableEpisodes: episodes.slice(0, 5).map((ep) => ep.title),
      });
      return;
    }

    // Step 4: Extract GUID and generate URL-safe base64
    const guid = extractGuid(episode.guid);
    const base64Guid = toUrlSafeBase64(guid);

    // Step 5: Build the Podlink URL
    const podlinkUrl = `https://pod.link/${podcast.collectionId}/episode/${base64Guid}`;

    res.status(200).json({
      podlinkUrl,
      podcast: {
        name: podcast.collectionName,
        appleId: podcast.collectionId,
      },
      episode: {
        title: episode.title,
        guid,
      },
    });
  } catch (error) {
    console.error("Error processing request:", error);

    const message =
      error instanceof Error ? error.message : "Unknown error occurred";

    res.status(500).json({
      error: "Internal server error",
      message,
    });
  }
}
