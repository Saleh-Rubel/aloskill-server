/**
 * Pure helpers for cleanupOrphanUploads.ts (kept separate so they can be
 * tested without a database or storage credentials).
 */

export type StoredFile = {
  /** Path inside the storage zone, without a leading slash, e.g. "books/covers/a.webp". */
  path: string;
  bytes: number;
  lastChanged: Date;
};

const URL_PATTERN = /https?:\/\/[^\s"'<>()\\,]+/gi;

/**
 * Pulls every Bunny file path out of a piece of text (a column value, JSON,
 * HTML...). Understands pull-zone URLs (any *.b-cdn.net host, or the
 * configured pull-zone host) and direct storage URLs
 * (storage.bunnycdn.com/<zone>/...). Returns decoded paths without a leading slash.
 */
export function extractStoragePaths(
  text: string,
  options: { storageZone: string; pullZoneHosts: string[] }
): string[] {
  const pullHosts = new Set(options.pullZoneHosts.map(host => host.toLowerCase()));
  const paths: string[] = [];
  for (const match of text.match(URL_PATTERN) ?? []) {
    let url: URL;
    try {
      url = new URL(match);
    } catch {
      continue;
    }
    const host = url.hostname.toLowerCase();
    let segments = url.pathname.split('/').filter(Boolean);
    if (/^([a-z]+\.)?storage\.bunnycdn\.com$/.test(host)) {
      if (segments[0] !== options.storageZone) {
        continue;
      }
      segments = segments.slice(1);
    } else if (!(pullHosts.has(host) || host.endsWith('.b-cdn.net'))) {
      continue;
    }
    if (!segments.length) {
      continue;
    }
    try {
      paths.push(segments.map(part => decodeURIComponent(part)).join('/'));
    } catch {
      paths.push(segments.join('/'));
    }
  }
  return paths;
}

/**
 * Files nothing in the database points to and that are older than minAge.
 * The age gate protects uploads whose form has not been saved yet.
 */
export function findOrphans(
  files: StoredFile[],
  referenced: Set<string>,
  now: Date,
  minAgeMs: number
): StoredFile[] {
  return files.filter(
    file => !referenced.has(file.path) && now.getTime() - file.lastChanged.getTime() >= minAgeMs
  );
}
