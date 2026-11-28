-- Dedup key for activities pulled in from a Strava export. Null on every
-- hand-logged row, so the unique index stays satisfiable (Postgres allows
-- repeated NULLs) while making re-running the importer idempotent.
ALTER TABLE "RoutineLog" ADD COLUMN "stravaActivityId" TEXT;

CREATE UNIQUE INDEX "RoutineLog_stravaActivityId_key" ON "RoutineLog"("stravaActivityId");
