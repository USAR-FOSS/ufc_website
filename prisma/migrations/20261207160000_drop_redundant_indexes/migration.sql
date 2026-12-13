-- Drop redundant and unused indexes to reduce write amplification (#70)
DROP INDEX IF EXISTS "event_attendees_userId_idx";
DROP INDEX IF EXISTS "event_attendees_eventId_joinedAt_idx";
DROP INDEX IF EXISTS "activities_createdAt_idx";
DROP INDEX IF EXISTS "users_role_joinedAt_idx";
DROP INDEX IF EXISTS "github_stats_lastSynced_idx";
DROP INDEX IF EXISTS "leetcode_stats_lastSynced_idx";
