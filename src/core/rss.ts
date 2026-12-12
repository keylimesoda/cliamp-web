/**
 * RSS feed parser for podcast episodes, matching upstream resolve/feed.go:
 * - Decodes HTML entities embedded inside CDATA titles
 * - Parses RFC 822 US named timezone offsets (EST/EDT/CST/CDT/MST/MDT/PST/PDT)
 * - Sorts stably newest-first BEFORE capping at `limit` (default 300)
 * - Rejects empty/blank duration strings cleanly
 */
import type { Track } from "./types";

export interface FeedInfo {
  title: string;
  description?: string;
  episodes: Track[];
}

const ITUNES_NS = "http://www.itunes.com/dtds/podcast-1.0.dtd";
const MEDIA_NS = "http://search.yahoo.com/mrss/";
const ATOM_NS = "http://www.w3.org/2005/Atom";

const RFC822_OFFSETS: Record<string, string> = {
  EST: "-0500", EDT: "-0400",
  CST: "-0600", CDT: "-0500",
  MST: "-0700", MDT: "-0600",
  PST: "-0800", PDT: "-0700",
  UT: "+0000", GMT: "+0000", UTC: "+0000",
};

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", hellip: "…",
};

export function decodeHtmlEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, code: string) => {
    if (code.startsWith("#x") || code.startsWith("#X")) {
      const n = parseInt(code.slice(2), 16);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    if (code.startsWith("#")) {
      const n = parseInt(code.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return NAMED_ENTITIES[code] ?? m;
  });
}

function parsePubDateDay(raw?: string): string {
  if (!raw) return "";
  const normalized = raw.trim().replace(/\b(EST|EDT|CST|CDT|MST|MDT|PST|PDT|UT|GMT|UTC)\b$/, (z) => RFC822_OFFSETS[z] ?? z);
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toISOString().slice(0, 10);
}

function text(el: Element | null | undefined, ...names: string[]): string | undefined {
  if (!el) return undefined;
  for (const n of names) {
    const v = el.getElementsByTagName(n).item(0)?.textContent?.trim();
    if (v) return v;
  }
  return undefined;
}

function textNS(el: Element, ns: string, local: string): string | undefined {
  return el.getElementsByTagNameNS(ns, local).item(0)?.textContent?.trim();
}

export function parseDuration(raw?: string): number | undefined {
  if (!raw) return undefined;
  const s = raw.trim();
  if (!s) return undefined;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(parseFloat(s));
  if (/^\d+(?::\d{1,2}){1,2}$/.test(s)) {
    const parts = s.split(":").map(Number);
    if (parts.length === 2) {
      const [m, sec] = parts;
      if (sec >= 60) return undefined;
      return m * 60 + sec;
    }
    const [h, m, sec] = parts;
    if (m >= 60 || sec >= 60) return undefined;
    return h * 3600 + m * 60 + sec;
  }
  const m = s.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/);
  if (m && (m[1] !== undefined || m[2] !== undefined || m[3] !== undefined)) {
    const h = Number(m[1] ?? 0);
    const mm = Number(m[2] ?? 0);
    const sec = Number(m[3] ?? 0);
    return h * 3600 + mm * 60 + sec;
  }
  return undefined;
}

/**
 * Parse a podcast RSS feed. Returns the show title and up to `limit` newest
 * playable episodes (stably sorted newest-first, matching upstream resolve/feed.go).
 */
export function parseFeed(xml: string, feedUrl: string, showTitle: string, limit = 300): FeedInfo {
  const doc = new DOMParser().parseFromString(xml, "text/xml");
  if (doc.querySelector("parsererror")) {
    throw new Error("invalid feed XML");
  }
  const channel = doc.getElementsByTagName("channel").item(0);
  const rawTitle = channel ? text(channel, "title") ?? showTitle : showTitle;
  const title = decodeHtmlEntities(rawTitle);
  const description = channel ? text(channel, "description") : undefined;

  const items = Array.from(doc.getElementsByTagName("item"));
  const parsed: { track: Track; pubDay: string; index: number }[] = [];
  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    const enclosure = item.getElementsByTagName("enclosure").item(0);
    const url = enclosure?.getAttribute("url")?.trim();
    if (!url || !/^https?:\/\//i.test(url)) continue;
    const type = (enclosure?.getAttribute("type") ?? "").toLowerCase();
    // Accept audio/*, application/ogg, or untyped enclosures.
    if (type && !type.startsWith("audio/") && type !== "application/ogg" && type !== "application/octet-stream") continue;
    const epTitle = decodeHtmlEntities(text(item, "title") ?? "(untitled episode)");
    const guid =
      textNS(item, ITUNES_NS, "guid") ??
      text(item, "guid") ??
      textNS(item, ATOM_NS, "id") ??
      url;
    const pubDate = text(item, "pubDate");
    const mediaContent = item.getElementsByTagNameNS(MEDIA_NS, "content").item(0);
    const duration = parseDuration(
      textNS(item, ITUNES_NS, "duration") ??
        text(item, "itunes:duration") ??
        mediaContent?.getAttribute("duration") ??
        undefined,
    );
    parsed.push({
      track: {
        path: url,
        title: epTitle,
        artist: title,
        feed: feedUrl,
        guid,
        durationSecs: duration,
        provider: "podcast",
        kind: "podcast",
        providerMeta: {
          feedUrl,
          pubDate,
          enclosureType: type,
        },
      },
      pubDay: parsePubDateDay(pubDate),
      index: idx,
    });
  }

  // Sort stably newest-first by calendar date before capping at `limit`
  // (handles oldest-first feeds while preserving feed order for same-day ties).
  parsed.sort((a, b) => {
    if (a.pubDay && b.pubDay && a.pubDay !== b.pubDay) return b.pubDay.localeCompare(a.pubDay);
    if (Boolean(a.pubDay) !== Boolean(b.pubDay)) return a.pubDay ? -1 : 1;
    return a.index - b.index;
  });

  return {
    title,
    description,
    episodes: parsed.slice(0, limit).map((e) => e.track),
  };
}
