'use strict';

/**
 * True when call `c2` means that the missed call `c` needs no call back: it was
 * answered later, or it is the same call picked up by a colleague. Then every
 * other ringing browser reports it as missed just after it was answered.
 */
const ANSWERED_AFTER_MISSED_SQL = `c2.status = 'answered' AND (
  c2.started_at > c.started_at
  OR (c2.started_at > c.started_at - interval '1 minute'
      AND c2.started_at + (COALESCE(c2.duration_sec, 0) + 5) * interval '1 second' >= c.started_at))`;

module.exports = { ANSWERED_AFTER_MISSED_SQL };
