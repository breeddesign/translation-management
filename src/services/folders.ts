import { config } from "../config.js";
import { db } from "../db/index.js";
import * as heygen from "./heygen.js";

/**
 * Lokaler Index der HeyGen-Ordner.
 *
 * HeyGen hat `GET /v1/folders` abgeschaltet; v3 kann Ordner nur anlegen und
 * einzeln abrufen. Der Baum entsteht deshalb aus den `folder_id`s der Videos:
 * jeder Ordner wird einzeln geladen und über `parent_id` bis zur Wurzel
 * verfolgt. Das Ergebnis liegt in der Tabelle `heygen_folders`, damit die
 * Oberfläche nie auf den Abgleich (~250 Requests) warten muss.
 *
 * Grenze: In HeyGen angelegte Ordner, die weder selbst noch in Unterordnern
 * Videos enthalten, sind über die API nicht auffindbar. Hier angelegte Ordner
 * werden direkt eingetragen und sind daher immer sichtbar.
 */

export interface Folder {
  id: string;
  name: string;
  parent_id: string | null;
}

const CONCURRENCY = 6;
const REFRESH_INTERVAL_MS = 5 * 60_000;

let running: Promise<void> | null = null;
let fullSyncDone = false;
let lastSyncAt = 0;
let lastSyncFailed = false;
let revision = 0;

// ── Datenbank ───────────────────────────────────────────────

type FolderRow = Folder & { is_trash: number };

async function saveFolder(f: heygen.HeyGenFolder): Promise<FolderRow> {
  const row: FolderRow = {
    id: f.folder_id,
    name: f.name,
    parent_id: f.parent_id || null,
    is_trash: f.is_trash ? 1 : 0,
  };
  const { id: _id, ...changes } = row;
  const insert = db.insertInto("heygen_folders").values(row);

  await (config.db.driver === "sqlite"
    ? insert.onConflict((oc) => oc.column("id").doUpdateSet(changes))
    : insert.onDuplicateKeyUpdate(changes)
  ).execute();
  return row;
}

/** Alle sichtbaren Ordner — ohne Papierkorb und ohne Unterordner davon. */
export async function listFolders(): Promise<Folder[]> {
  requestFolderSync();

  const rows = await db.selectFrom("heygen_folders").selectAll().orderBy("name").execute();
  const byId = new Map(rows.map((r) => [r.id, r]));

  const inTrash = (row: FolderRow): boolean => {
    const visited = new Set<string>();
    let current: FolderRow | undefined = row;
    while (current && !visited.has(current.id)) {
      if (current.is_trash) return true;
      visited.add(current.id);
      current = current.parent_id ? byId.get(current.parent_id) : undefined;
    }
    return false;
  };

  return rows
    .filter((r) => !inTrash(r))
    .map(({ id, name, parent_id }) => ({ id, name, parent_id }));
}

export async function createFolder(name: string, parentId?: string): Promise<Folder> {
  const row = await saveFolder(
    await heygen.createFolder({
      name,
      type: "video_translate",
      ...(parentId ? { parent_id: parentId } : {}),
    })
  );
  revision++;
  return row;
}

// ── Abgleich mit HeyGen ─────────────────────────────────────

/** `revision` ändert sich, sobald sich am gespeicherten Baum etwas geändert hat. */
export function getFolderSyncState() {
  return { syncing: running !== null, failed: lastSyncFailed, revision };
}

/**
 * Stößt den Abgleich im Hintergrund an, höchstens alle fünf Minuten. Der erste
 * nach dem Start ist vollständig, danach genügt ein Blick auf die neuesten
 * Videos. `force` erzwingt einen vollständigen Abgleich.
 */
export function requestFolderSync(force = false): void {
  if (running) return;
  if (!force && Date.now() - lastSyncAt < REFRESH_INTERVAL_MS) return;

  const full = force || !fullSyncDone;
  running = syncFolders(full)
    .then(() => {
      lastSyncFailed = false;
      if (full) fullSyncDone = true;
    })
    .catch((err) => {
      lastSyncFailed = true;
      console.warn("Ordner-Abgleich fehlgeschlagen:", err);
    })
    .finally(() => {
      lastSyncAt = Date.now();
      running = null;
    });
}

async function syncFolders(full: boolean): Promise<void> {
  const [knownRows, projects] = await Promise.all([
    db.selectFrom("heygen_folders").selectAll().execute(),
    db.selectFrom("projects").select("heygen_folder_id").execute(),
  ]);
  const known = new Map(knownRows.map((r) => [r.id, r]));

  // Beim schnellen Abgleich gelten bekannte Ordner als erledigt
  const seen = new Set<string>(full ? [] : known.keys());
  const tasks: Promise<void>[] = [];
  const errors: unknown[] = [];
  const limit = createLimiter(CONCURRENCY);

  const resolve = async (id: string): Promise<string | null> => {
    try {
      const row = await saveFolder(await heygen.getFolder(id));
      const old = known.get(id);
      if (
        old?.name !== row.name ||
        old.parent_id !== row.parent_id ||
        old.is_trash !== row.is_trash
      ) {
        revision++;
      }
      return row.parent_id;
    } catch (err) {
      if (err instanceof heygen.HeyGenApiError && err.status === 404) {
        // Ordner endgültig gelöscht — Videos können noch auf ihn verweisen
        if (known.has(id)) {
          await db.deleteFrom("heygen_folders").where("id", "=", id).execute();
          revision++;
        }
      } else {
        errors.push(err);
      }
      return null;
    }
  };

  const visit = (id: string | null) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    tasks.push(limit(() => resolve(id)).then(visit));
  };

  for (const p of projects) visit(p.heygen_folder_id);
  for (const id of known.keys()) visit(id);

  // Ordner werden schon aufgelöst, während die Videoliste noch lädt
  try {
    let token: string | undefined;
    do {
      const page = await heygen.listVideos({ limit: 100, token });
      for (const v of page.data ?? []) visit(v.folder_id);
      token = full && page.has_more ? page.next_token ?? undefined : undefined;
    } while (token);
  } catch (err) {
    errors.push(err);
  }

  // `tasks` wächst beim Verfolgen der Elternordner weiter
  for (let i = 0; i < tasks.length; i++) await tasks[i];

  if (errors.length > 0) {
    throw new Error(`${errors.length} HeyGen-Abfrage(n) fehlgeschlagen`, { cause: errors[0] });
  }
}

/** Begrenzt, wie viele Aufgaben gleichzeitig laufen. */
function createLimiter(max: number) {
  let active = 0;
  const waiting: Array<() => void> = [];

  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((next) => waiting.push(next));
    else active++;
    try {
      return await fn();
    } finally {
      // Platz direkt weiterreichen oder freigeben
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}
