// Shared TypeScript types for the Vernal API.

export interface ApiResponse<T = void> {
  data?: T;
  error?: string;
}

// Session attached to every request by src/middleware/session.ts
export interface SessionData {
  id: string;           // guest_sessions.id (UUID)
  token: string;        // sha256 of the cookie's session token — the guest_sessions.token_hash key
  isGuest: boolean;     // true when account_id IS NULL
  expiresAt: Date;
  account: SessionAccount | null;
  authenticatedAt: Date | null;  // last sign-in that linked this session to an account (migration 026)
  timeZone: string;               // IANA zone: the account's, or the guest row's (migration 047)
}

export interface SessionAccount {
  id: number;
  email: string;
  role: 'user' | 'admin';
  subscriptionTier: 'free' | 'supporter';
  deletionScheduledAt: string | null;
  betaParticipant: boolean;
  betaTermsPending: boolean;  // participant who has not accepted the current beta terms
  termsPending: boolean;      // account claimed (claimed_at) and the Terms not accepted since
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      session: SessionData | null;  // null = no valid session cookie
      timeZone: string;             // always set by timeZoneMiddleware (Pacific without a session)
    }
  }
}

import type { OAuthUser } from '../lib/oauth/providers/google';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    // eslint-disable-next-line @typescript-eslint/no-empty-object-type
    interface User extends OAuthUser {}
  }
}
