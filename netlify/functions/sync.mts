import { getStore } from "@netlify/blobs";
import type { Config, Context } from "@netlify/functions";

const STORE_NAME = "sers-timer-rooms";
const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
};

function sanitizeId(raw: unknown, fallback = "aau-p5"): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "");
  return cleaned.length >= 2 && cleaned.length <= 48 ? cleaned : fallback;
}

function sanitizeKeySegment(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, "");
  return cleaned.length >= 1 && cleaned.length <= 80 ? cleaned : null;
}

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE_HEADERS });
}

export default async (req: Request, _context: Context): Promise<Response> => {
  const store = getStore({ name: STORE_NAME, consistency: "strong" });
  const url = new URL(req.url);

  try {
    if (req.method === "GET") {
      const room = sanitizeId(url.searchParams.get("room"), "aau-p5");
      const prefixBase = `rooms/${room}/`;

      const [session, activeList, logsList] = await Promise.all([
        store.get(`${prefixBase}session.json`, { type: "json", consistency: "strong" }),
        store.list({ prefix: `${prefixBase}active/` }),
        store.list({ prefix: `${prefixBase}logs/` }),
      ]);

      const [activeItems, logItems] = await Promise.all([
        Promise.all(
          activeList.blobs.map((b) =>
            store.get(b.key, { type: "json", consistency: "strong" }).catch(() => null)
          )
        ),
        Promise.all(
          logsList.blobs.map((b) =>
            store.get(b.key, { type: "json", consistency: "strong" }).catch(() => null)
          )
        ),
      ]);

      const active = activeItems
        .filter((item): item is Record<string, unknown> => item !== null && typeof item === "object")
        .sort((a, b) => Number(a.runStartMs || 0) - Number(b.runStartMs || 0));

      const logs = logItems
        .filter((item): item is Record<string, unknown> => item !== null && typeof item === "object")
        .sort((a, b) => Number(a.id || 0) - Number(b.id || 0));

      return jsonResponse({
        ok: true,
        room,
        serverNowMs: Date.now(),
        session: session ?? null,
        active,
        logs,
      });
    }

    if (req.method === "POST") {
      const payload = (await req.json()) as Record<string, unknown>;
      const room = sanitizeId(payload.room, "aau-p5");
      const action = typeof payload.action === "string" ? payload.action : "";
      const prefixBase = `rooms/${room}/`;

      switch (action) {
        case "save_session": {
          const sessionData = {
            ...(typeof payload.session === "object" && payload.session ? payload.session : {}),
            updatedAt: Date.now(),
          };
          await store.setJSON(`${prefixBase}session.json`, sessionData);
          return jsonResponse({ ok: true, serverNowMs: Date.now() });
        }

        case "upsert_active": {
          const run = payload.run as Record<string, unknown> | undefined;
          const uid = sanitizeKeySegment(run?.uid);
          if (!run || !uid) return jsonResponse({ ok: false, error: "Missing valid run.uid" }, 400);

          const ops: Promise<unknown>[] = [
            store.setJSON(`${prefixBase}active/${uid}.json`, { ...run, uid, updatedAt: Date.now() }),
          ];
          if (payload.session && typeof payload.session === "object") {
            ops.push(
              store.setJSON(`${prefixBase}session.json`, {
                ...(payload.session as Record<string, unknown>),
                updatedAt: Date.now(),
              })
            );
          }
          await Promise.all(ops);
          return jsonResponse({ ok: true, serverNowMs: Date.now() });
        }

        case "delete_active": {
          const uid = sanitizeKeySegment(payload.uid);
          if (!uid) return jsonResponse({ ok: false, error: "Missing valid uid" }, 400);
          await store.delete(`${prefixBase}active/${uid}.json`);
          return jsonResponse({ ok: true, serverNowMs: Date.now() });
        }

        case "complete_sample": {
          const uid = sanitizeKeySegment(payload.uid);
          const entry = payload.entry as Record<string, unknown> | undefined;
          const entryId = sanitizeKeySegment(entry?.id != null ? String(entry.id) : null);
          if (!uid || !entry || !entryId) {
            return jsonResponse({ ok: false, error: "Missing valid uid or entry.id" }, 400);
          }
          await Promise.all([
            store.setJSON(`${prefixBase}logs/${entryId}.json`, { ...entry, updatedAt: Date.now() }),
            store.delete(`${prefixBase}active/${uid}.json`),
          ]);
          return jsonResponse({ ok: true, serverNowMs: Date.now() });
        }

        case "update_log": {
          const entry = payload.entry as Record<string, unknown> | undefined;
          const entryId = sanitizeKeySegment(entry?.id != null ? String(entry.id) : null);
          if (!entry || !entryId) return jsonResponse({ ok: false, error: "Missing valid entry.id" }, 400);
          await store.setJSON(`${prefixBase}logs/${entryId}.json`, { ...entry, updatedAt: Date.now() });
          return jsonResponse({ ok: true, serverNowMs: Date.now() });
        }

        case "delete_log": {
          const entryId = sanitizeKeySegment(payload.id != null ? String(payload.id) : null);
          if (!entryId) return jsonResponse({ ok: false, error: "Missing valid id" }, 400);
          await store.delete(`${prefixBase}logs/${entryId}.json`);
          return jsonResponse({ ok: true, serverNowMs: Date.now() });
        }

        case "clear_logs": {
          const logsList = await store.list({ prefix: `${prefixBase}logs/` });
          await Promise.all(logsList.blobs.map((b) => store.delete(b.key)));
          return jsonResponse({ ok: true, deleted: logsList.blobs.length, serverNowMs: Date.now() });
        }

        default:
          return jsonResponse({ ok: false, error: `Unknown action: ${action}` }, 400);
      }
    }

    return jsonResponse({ ok: false, error: "Method not allowed" }, 405);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("SERS sync error:", message);
    return jsonResponse({ ok: false, error: message }, 500);
  }
};

export const config: Config = {
  path: "/api/sync",
  method: ["GET", "POST"],
};
