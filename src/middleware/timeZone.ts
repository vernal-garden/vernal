import { Request, Response, NextFunction } from 'express';
import { PACIFIC, canonicalTimeZone } from '../lib/season';

// Sets req.timeZone on every request: the session's zone, or Pacific when
// there is no session. Mounted right after sessionMiddleware. Zones are stored
// canonical; a stored one the runtime doesn't know (or a legacy alias) still
// can't reach Intl or AT TIME ZONE unmapped.
export function timeZoneMiddleware(req: Request, _res: Response, next: NextFunction): void {
  req.timeZone = canonicalTimeZone(req.session?.timeZone) ?? PACIFIC;
  next();
}
