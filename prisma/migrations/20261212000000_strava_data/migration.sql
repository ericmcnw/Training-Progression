-- Detail payload for Strava-imported activities. Null on every hand-logged
-- row; additive, nothing reads it until the log view learns to.
ALTER TABLE "RoutineLog" ADD COLUMN "stravaData" JSONB;
