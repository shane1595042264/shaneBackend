import { and, asc, desc, eq, inArray, sql, type AnyColumn } from "drizzle-orm";
import { keysetBefore, parseKeysetCursor } from "@/modules/shared/keyset";
import { db } from "@/db/client";
import {
  scoreboardGames,
  scoreboardMatchPlayers,
  scoreboardMatches,
  scoreboardPlayers,
} from "@/db/schema";
import { stampIfAnyChanged } from "@/modules/shared/edit-stamp";

// Palette tokens shared with the frontend (components/scoreboard/palette.ts).
// Auto-assignment cycles this list by row count so consecutive games and
// players land on different hues without any bookkeeping.
export const SCOREBOARD_COLORS = [
  "amber", "sky", "emerald", "fuchsia", "rose",
  "violet", "lime", "cyan", "orange", "teal",
] as const;
export type ScoreboardColor = (typeof SCOREBOARD_COLORS)[number];

export interface ScoreboardGameRow {
  id: string;
  userId: string;
  name: string;
  description: string | null;
  rules: string | null;
  iconPath: string;
  iconViewBox: string;
  iconSlug: string;
  color: string;
  createdAt: Date;
  updatedAt: Date;
}
export interface ScoreboardPlayerRow {
  id: string;
  userId: string;
  name: string;
  color: string;
  createdAt: Date;
}
export interface ScoreboardMatchRow {
  id: string;
  userId: string;
  gameId: string;
  location: string | null;
  status: string;
  winnerPlayerId: string | null;
  playedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}
export interface MatchPlayerJoinedRow {
  matchId: string;
  playerId: string;
  name: string;
  color: string;
  score: number;
  position: number;
}

export async function listGames(): Promise<ScoreboardGameRow[]> {
  const rows = await db
    .select()
    .from(scoreboardGames)
    .orderBy(asc(scoreboardGames.createdAt));
  return rows as ScoreboardGameRow[];
}

// Per-(game, winner) final-match counts. Every final is counted exactly
// once, so summing wins per game also yields the game's final-match count.
// Tied finals carry no winner and group under `playerId: null` (SHAN-446).
export async function gameWinStats(): Promise<
  { gameId: string; playerId: string | null; wins: number }[]
> {
  const rows = await db
    .select({
      gameId: scoreboardMatches.gameId,
      playerId: scoreboardMatches.winnerPlayerId,
      wins: sql<number>`count(*)::int`,
    })
    .from(scoreboardMatches)
    .where(eq(scoreboardMatches.status, "final"))
    .groupBy(scoreboardMatches.gameId, scoreboardMatches.winnerPlayerId);
  return rows as { gameId: string; playerId: string | null; wins: number }[];
}

async function nextColor(
  table: typeof scoreboardGames | typeof scoreboardPlayers,
): Promise<string> {
  const rows = await db.select({ n: sql<number>`count(*)::int` }).from(table);
  const n = Number((rows[0] as { n?: number } | undefined)?.n ?? 0);
  return SCOREBOARD_COLORS[n % SCOREBOARD_COLORS.length];
}

export async function createGame(input: {
  userId: string;
  name: string;
  description?: string | null;
  rules?: string | null;
  iconPath: string;
  iconViewBox: string;
  iconSlug: string;
  color?: string;
}): Promise<ScoreboardGameRow> {
  const color = input.color ?? (await nextColor(scoreboardGames));
  const [row] = await db
    .insert(scoreboardGames)
    .values({
      userId: input.userId,
      name: input.name,
      description: input.description ?? null,
      rules: input.rules ?? null,
      iconPath: input.iconPath,
      iconViewBox: input.iconViewBox,
      iconSlug: input.iconSlug,
      color,
    })
    .returning();
  return row as ScoreboardGameRow;
}

export async function updateGame(
  id: string,
  userId: string,
  patch: {
    name?: string;
    description?: string | null;
    rules?: string | null;
    color?: string;
    icon?: { path: string; viewBox: string; slug: string };
  },
): Promise<ScoreboardGameRow | null> {
  const set: Record<string, unknown> = {};
  if (patch.name !== undefined) set.name = patch.name;
  if (patch.description !== undefined) set.description = patch.description;
  if (patch.rules !== undefined) set.rules = patch.rules;
  if (patch.color !== undefined) set.color = patch.color;
  if (patch.icon !== undefined) {
    set.iconPath = patch.icon.path;
    set.iconViewBox = patch.icon.viewBox;
    set.iconSlug = patch.icon.slug;
  }
  // SHAN-761: a PATCH that repeats the stored values (an agent re-sending the
  // whole game, or the same icon) keeps updatedAt; only a change moves it.
  set.updatedAt = stampIfAnyChanged(
    Object.entries(set).map(([key, next]): [AnyColumn, unknown] => [
      scoreboardGames[key as keyof typeof scoreboardGames] as AnyColumn,
      next,
    ]),
    scoreboardGames.updatedAt,
  );
  const [row] = await db
    .update(scoreboardGames)
    .set(set)
    .where(and(eq(scoreboardGames.id, id), eq(scoreboardGames.userId, userId)))
    .returning();
  return (row as ScoreboardGameRow | undefined) ?? null;
}

export async function deleteGame(id: string, userId: string): Promise<boolean> {
  const result = await db
    .delete(scoreboardGames)
    .where(and(eq(scoreboardGames.id, id), eq(scoreboardGames.userId, userId)))
    .returning({ id: scoreboardGames.id });
  return result.length > 0;
}

export async function listPlayers(): Promise<ScoreboardPlayerRow[]> {
  const rows = await db
    .select()
    .from(scoreboardPlayers)
    .orderBy(asc(scoreboardPlayers.createdAt));
  return rows as ScoreboardPlayerRow[];
}

export async function createPlayer(input: {
  userId: string;
  name: string;
  color?: string;
}): Promise<ScoreboardPlayerRow> {
  const color = input.color ?? (await nextColor(scoreboardPlayers));
  const [row] = await db
    .insert(scoreboardPlayers)
    .values({ userId: input.userId, name: input.name, color })
    .returning();
  return row as ScoreboardPlayerRow;
}

export async function updatePlayer(
  id: string,
  userId: string,
  patch: { name?: string; color?: string },
): Promise<ScoreboardPlayerRow | null> {
  const set: Record<string, unknown> = {};
  if (patch.name !== undefined) set.name = patch.name;
  if (patch.color !== undefined) set.color = patch.color;
  const [row] = await db
    .update(scoreboardPlayers)
    .set(set)
    .where(and(eq(scoreboardPlayers.id, id), eq(scoreboardPlayers.userId, userId)))
    .returning();
  return (row as ScoreboardPlayerRow | undefined) ?? null;
}

// SHAN-734: ownership first, so a non-owner gets the same 404 as every other
// scoreboard write instead of learning the player has history. The owner's row
// is locked FOR UPDATE for the check and the delete: a match insert's FK check
// takes KEY SHARE on the same row, so a match created mid-delete waits rather
// than having its roster row cascaded away.
export async function deletePlayer(
  id: string,
  userId: string,
): Promise<boolean | "has_matches"> {
  return db.transaction(async (tx) => {
    const [own] = await tx
      .select({ id: scoreboardPlayers.id })
      .from(scoreboardPlayers)
      .where(and(eq(scoreboardPlayers.id, id), eq(scoreboardPlayers.userId, userId)))
      .for("update");
    if (!own) return false;
    const played = await tx
      .select({ id: scoreboardMatchPlayers.id })
      .from(scoreboardMatchPlayers)
      .where(eq(scoreboardMatchPlayers.playerId, id))
      .limit(1);
    if (played.length > 0) return "has_matches";
    await tx.delete(scoreboardPlayers).where(eq(scoreboardPlayers.id, id));
    return true;
  });
}

// SHAN-751: the caller's players only. Players are a global roster for
// reads, but a match on someone else's players put a result on their record
// wall that they could not delete, and then blocked deleting the player.
export async function playerIdsExist(ids: string[], userId: string): Promise<boolean> {
  const rows = await db
    .select({ id: scoreboardPlayers.id })
    .from(scoreboardPlayers)
    .where(and(inArray(scoreboardPlayers.id, ids), eq(scoreboardPlayers.userId, userId)));
  return rows.length === ids.length;
}

// Match + roster insert, in one transaction. Positions follow the given order.
//
// SHAN-579: the foreign keys are the authority on whether the game and the
// players exist. The route's playerIdsExist check is only a fast path, and a
// game or player deleted after it ran used to surface here as a raw FK
// violation: a 500, plus a committed match row with part of its roster.
//
// SHAN-751: the game must be the caller's, same as the players (see
// playerIdsExist). Someone else's game answers like a missing one. Owners
// never change, so this read needs no lock; a delete after it is the FK's.
export async function createMatch(input: {
  userId: string;
  gameId: string;
  playerIds: string[];
  location?: string | null;
}): Promise<ScoreboardMatchRow | "unknown_game" | "unknown_player"> {
  try {
    return await db.transaction(async (tx) => {
      const [game] = await tx
        .select({ userId: scoreboardGames.userId })
        .from(scoreboardGames)
        .where(eq(scoreboardGames.id, input.gameId));
      if (!game || game.userId !== input.userId) return "unknown_game";
      const [match] = await tx
        .insert(scoreboardMatches)
        .values({
          userId: input.userId,
          gameId: input.gameId,
          location: input.location ?? null,
        })
        .returning();
      const matchRow = match as ScoreboardMatchRow;
      for (let i = 0; i < input.playerIds.length; i++) {
        await tx.insert(scoreboardMatchPlayers).values({
          matchId: matchRow.id,
          playerId: input.playerIds[i],
          score: 0,
          position: i,
        });
      }
      return matchRow;
    });
  } catch (err: any) {
    const pg = err?.code ? err : err?.cause;
    if (pg?.code === "23503") {
      if (pg.constraint === "scoreboard_matches_game_id_scoreboard_games_id_fk") {
        return "unknown_game";
      }
      if (pg.constraint === "scoreboard_match_players_player_id_scoreboard_players_id_fk") {
        return "unknown_player";
      }
    }
    throw err;
  }
}

// Location edit (SHAN-436). Deliberately allowed on final matches too: the
// address is a record of where the game happened, and a typo is usually only
// noticed once the match is on the record wall.
export async function updateMatch(
  id: string,
  userId: string,
  patch: { location?: string | null },
): Promise<ScoreboardMatchRow | null> {
  const set: Record<string, unknown> = {};
  if (patch.location !== undefined) set.location = patch.location;
  // SHAN-761: re-sending the stored location keeps updatedAt.
  set.updatedAt = stampIfAnyChanged(
    patch.location !== undefined ? [[scoreboardMatches.location, patch.location]] : [],
    scoreboardMatches.updatedAt,
  );
  const [row] = await db
    .update(scoreboardMatches)
    .set(set)
    .where(and(eq(scoreboardMatches.id, id), eq(scoreboardMatches.userId, userId)))
    .returning();
  return (row as ScoreboardMatchRow | undefined) ?? null;
}

export async function getMatch(id: string): Promise<ScoreboardMatchRow | null> {
  const rows = await db
    .select()
    .from(scoreboardMatches)
    .where(eq(scoreboardMatches.id, id))
    .limit(1);
  return (rows[0] as ScoreboardMatchRow | undefined) ?? null;
}

export async function getMatchOwned(
  id: string,
  userId: string,
): Promise<ScoreboardMatchRow | null> {
  const rows = await db
    .select()
    .from(scoreboardMatches)
    .where(and(eq(scoreboardMatches.id, id), eq(scoreboardMatches.userId, userId)))
    .limit(1);
  return (rows[0] as ScoreboardMatchRow | undefined) ?? null;
}

export async function listMatches(opts: {
  gameId?: string;
  status?: string;
  limit: number;
  cursor?: string;
}): Promise<ScoreboardMatchRow[]> {
  const conditions = [];
  if (opts.gameId) conditions.push(eq(scoreboardMatches.gameId, opts.gameId));
  if (opts.status) conditions.push(eq(scoreboardMatches.status, opts.status));
  const cursor = parseKeysetCursor(opts.cursor);
  if (cursor) conditions.push(keysetBefore(scoreboardMatches.createdAt, scoreboardMatches.id, cursor));
  const rows = await db
    .select()
    .from(scoreboardMatches)
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(scoreboardMatches.createdAt), desc(scoreboardMatches.id))
    .limit(opts.limit);
  return rows as ScoreboardMatchRow[];
}

export async function listMatchPlayers(
  matchIds: string[],
): Promise<MatchPlayerJoinedRow[]> {
  if (matchIds.length === 0) return [];
  const rows = await db
    .select({
      matchId: scoreboardMatchPlayers.matchId,
      playerId: scoreboardMatchPlayers.playerId,
      name: scoreboardPlayers.name,
      color: scoreboardPlayers.color,
      score: scoreboardMatchPlayers.score,
      position: scoreboardMatchPlayers.position,
    })
    .from(scoreboardMatchPlayers)
    .innerJoin(
      scoreboardPlayers,
      eq(scoreboardMatchPlayers.playerId, scoreboardPlayers.id),
    )
    .where(inArray(scoreboardMatchPlayers.matchId, matchIds))
    .orderBy(asc(scoreboardMatchPlayers.position));
  return rows as MatchPlayerJoinedRow[];
}

// Atomic increment clamped at zero so an over-eager -1 can't go negative
// and two quick taps can't clobber each other with stale reads.
//
// SHAN-564: the live check happens here, under a share lock on the match row,
// not in a separate read before the call. finishMatch takes the same row FOR
// UPDATE, so a tap and a Finish serialize: the tap lands before the winner is
// decided, or it sees a final match and writes nothing. Returns "final" when
// the match is no longer live, null when the player is not in it.
export async function incrementScore(
  matchId: string,
  playerId: string,
  delta: number,
): Promise<{ score: number } | "final" | null> {
  return db.transaction(async (tx) => {
    const [match] = await tx
      .select({ status: scoreboardMatches.status })
      .from(scoreboardMatches)
      .where(eq(scoreboardMatches.id, matchId))
      .for("share");
    if (!match || match.status !== "live") return "final";
    const [row] = await tx
      .update(scoreboardMatchPlayers)
      .set({ score: sql`greatest(${scoreboardMatchPlayers.score} + ${delta}, 0)` })
      .where(
        and(
          eq(scoreboardMatchPlayers.matchId, matchId),
          eq(scoreboardMatchPlayers.playerId, playerId),
        ),
      )
      .returning({ score: scoreboardMatchPlayers.score });
    return (row as { score: number } | undefined) ?? null;
  });
}

// The winner is computed from the scores that were tapped in, never chosen
// (SHAN-446): the roster's single top scorer wins, and two or more players
// level at the top is a tie, recorded as a final match with no winner.
// Exported for the route's serializer and unit-tested directly.
export function decideWinner(
  roster: { playerId: string; score: number }[],
): string | null {
  if (roster.length === 0) return null;
  const top = Math.max(...roster.map((p) => p.score));
  const leaders = roster.filter((p) => p.score === top);
  return leaders.length === 1 ? leaders[0].playerId : null;
}

// SHAN-564: the live match row is locked before the roster is read, so no
// score tap can land between deciding the winner and freezing the match.
export async function finishMatch(
  id: string,
  userId: string,
): Promise<ScoreboardMatchRow | null> {
  return db.transaction(async (tx) => {
    const [live] = await tx
      .select({ id: scoreboardMatches.id })
      .from(scoreboardMatches)
      .where(
        and(
          eq(scoreboardMatches.id, id),
          eq(scoreboardMatches.userId, userId),
          eq(scoreboardMatches.status, "live"),
        ),
      )
      .for("update");
    if (!live) return null;
    const roster = await tx
      .select({
        playerId: scoreboardMatchPlayers.playerId,
        score: scoreboardMatchPlayers.score,
      })
      .from(scoreboardMatchPlayers)
      .where(eq(scoreboardMatchPlayers.matchId, id));
    const winnerPlayerId = decideWinner(roster as { playerId: string; score: number }[]);
    const [row] = await tx
      .update(scoreboardMatches)
      .set({ status: "final", winnerPlayerId, updatedAt: new Date() })
      .where(
        and(
          eq(scoreboardMatches.id, id),
          eq(scoreboardMatches.userId, userId),
          eq(scoreboardMatches.status, "live"),
        ),
      )
      .returning();
    return (row as ScoreboardMatchRow | undefined) ?? null;
  });
}

export async function reopenMatch(
  id: string,
  userId: string,
): Promise<ScoreboardMatchRow | null> {
  const [row] = await db
    .update(scoreboardMatches)
    .set({ status: "live", winnerPlayerId: null, updatedAt: new Date() })
    .where(
      and(
        eq(scoreboardMatches.id, id),
        eq(scoreboardMatches.userId, userId),
        eq(scoreboardMatches.status, "final"),
      ),
    )
    .returning();
  return (row as ScoreboardMatchRow | undefined) ?? null;
}

export async function deleteMatch(id: string, userId: string): Promise<boolean> {
  const result = await db
    .delete(scoreboardMatches)
    .where(and(eq(scoreboardMatches.id, id), eq(scoreboardMatches.userId, userId)))
    .returning({ id: scoreboardMatches.id });
  return result.length > 0;
}
