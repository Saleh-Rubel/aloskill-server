/**
 * Finds (and optionally deletes) files in the main Bunny storage zone that no
 * database record points to: images and files from forms that were never
 * saved, replaced profile photos, deleted books, and so on.
 *
 * Run it on the server (Coolify → API app → Terminal):
 *
 *   node dist/scripts/cleanupOrphanUploads.js                 report only (default, deletes nothing)
 *   node dist/scripts/cleanupOrphanUploads.js --min-age-days=30
 *   node dist/scripts/cleanupOrphanUploads.js --delete        delete what the report lists
 *
 * Local, from source: npm run uploads:orphans -- [same flags]
 *
 * How "referenced" is decided: every text, JSON and text-array column in the
 * database is scanned for Bunny URLs (pull zone, any *.b-cdn.net host, or
 * storage.bunnycdn.com/<zone>/...). A file is an orphan only if no value
 * anywhere mentions its path AND it is older than --min-age-days (default 7),
 * so uploads whose form is still open are never touched.
 *
 * Always run the report first and look at the list before using --delete.
 * Deleted files cannot be recovered.
 */
import { connectDatabase } from '../config/database.js';
import { config } from '../config/env.js';
import { extractStoragePaths, findOrphans, type StoredFile } from './orphanUploads.logic.js';

type BunnyEntry = {
  ObjectName: string;
  Path: string;
  IsDirectory: boolean;
  Length: number;
  LastChanged: string;
};

const STORAGE_HOST = 'sg.storage.bunnycdn.com'; // same region createFileToBunny uploads to
const DAY_MS = 24 * 60 * 60 * 1000;

const zone = (): string => config.BUNNY_STORAGE_ZONE_USERNAME;
const accessKey = (): string => config.BUNNY_STORAGE_ZONE_PASSWORD;
const encodePath = (path: string): string => path.split('/').map(encodeURIComponent).join('/');

async function listFolder(folder: string): Promise<StoredFile[]> {
  const url = `https://${STORAGE_HOST}/${encodeURIComponent(zone())}/${folder ? `${encodePath(folder)}/` : ''}`;
  const response = await fetch(url, {
    headers: { AccessKey: accessKey(), Accept: 'application/json' },
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    throw new Error(`Listing "${folder || '/'}" failed: HTTP ${response.status}`);
  }
  const entries = (await response.json()) as BunnyEntry[];
  const files: StoredFile[] = [];
  for (const entry of entries) {
    const path = folder ? `${folder}/${entry.ObjectName}` : entry.ObjectName;
    if (entry.IsDirectory) {
      files.push(...(await listFolder(path)));
    } else {
      files.push({
        path,
        bytes: entry.Length,
        lastChanged: new Date(`${entry.LastChanged.replace(/Z?$/, 'Z')}`),
      });
    }
  }
  return files;
}

type Db = Awaited<ReturnType<typeof connectDatabase>>;

async function referencedPaths(prisma: Db): Promise<Set<string>> {
  const pullZoneHost = config.BUNNY_PULL_ZONE.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const columns = await prisma.$queryRawUnsafe<{ table_name: string; column_name: string }[]>(
    `SELECT table_name, column_name FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name <> '_prisma_migrations'
       AND data_type IN ('text', 'character varying', 'json', 'jsonb', 'ARRAY')`
  );
  const quote = (name: string): string => `"${name.replace(/"/g, '""')}"`;
  const referenced = new Set<string>();
  for (const { table_name, column_name } of columns) {
    const column = `${quote(column_name)}::text`;
    const rows = await prisma.$queryRawUnsafe<{ value: string }[]>(
      `SELECT ${column} AS value FROM public.${quote(table_name)}
       WHERE ${column} LIKE '%b-cdn.net%' OR ${column} LIKE '%storage.bunnycdn.com%' OR ${column} LIKE $1`,
      `%${pullZoneHost}%`
    );
    for (const { value } of rows) {
      for (const path of extractStoragePaths(value, {
        storageZone: zone(),
        pullZoneHosts: [pullZoneHost],
      })) {
        referenced.add(path);
      }
    }
  }
  return referenced;
}

const formatBytes = (bytes: number): string =>
  bytes >= 1024 * 1024 * 1024
    ? `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

const main = async (): Promise<void> => {
  const args = process.argv.slice(2);
  const shouldDelete = args.includes('--delete');
  const ageArg = args.find(arg => arg.startsWith('--min-age-days='));
  const minAgeDays = ageArg ? Number(ageArg.split('=')[1]) : 7;
  if (!Number.isFinite(minAgeDays) || minAgeDays < 1) {
    console.error('--min-age-days must be 1 or more.');
    process.exitCode = 1;
    return;
  }
  if (!zone() || !accessKey() || !config.BUNNY_PULL_ZONE) {
    console.error(
      'BUNNY_STORAGE_ZONE_USERNAME, BUNNY_STORAGE_ZONE_PASSWORD and BUNNY_PULL_ZONE must be set.'
    );
    process.exitCode = 1;
    return;
  }

  const prisma = await connectDatabase();
  try {
    console.error('Listing storage...');
    const files = await listFolder('');
    console.error(`Scanning the database for references (${files.length} files in storage)...`);
    const referenced = await referencedPaths(prisma);
    const orphans = findOrphans(files, referenced, new Date(), minAgeDays * DAY_MS);
    const totalBytes = files.reduce((sum, file) => sum + file.bytes, 0);
    const orphanBytes = orphans.reduce((sum, file) => sum + file.bytes, 0);

    console.log('path,bytes,last_changed');
    for (const file of orphans) {
      console.log(
        `"${file.path.replace(/"/g, '""')}",${file.bytes},${file.lastChanged.toISOString()}`
      );
    }
    console.error(
      `\nStorage: ${files.length} files, ${formatBytes(totalBytes)}. ` +
        `Unused for ${minAgeDays}+ days: ${orphans.length} files, ${formatBytes(orphanBytes)}.`
    );

    if (!shouldDelete) {
      console.error(
        'Report only. Nothing was deleted. Re-run with --delete to remove these files.'
      );
      return;
    }
    let deleted = 0;
    for (const file of orphans) {
      const response = await fetch(
        `https://${STORAGE_HOST}/${encodeURIComponent(zone())}/${encodePath(file.path)}`,
        {
          method: 'DELETE',
          headers: { AccessKey: accessKey() },
          signal: AbortSignal.timeout(30_000),
        }
      );
      if (response.ok || response.status === 404) {
        deleted += 1;
      } else {
        console.error(`Could not delete ${file.path}: HTTP ${response.status}`);
      }
    }
    console.error(`Deleted ${deleted} of ${orphans.length} files.`);
  } finally {
    await prisma.$disconnect();
  }
};

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
