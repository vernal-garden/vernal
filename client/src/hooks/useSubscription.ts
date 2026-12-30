// client/src/hooks/useSubscription.ts
import { useCallback, useEffect, useState } from 'react';
import { get } from '../lib/api';

export interface SubscriptionData {
  tier: 'free' | 'supporter';
  isSupporter: boolean;
  /** Supporter access from beta participation; the stored tier is still free. */
  betaAccess: boolean;
  interval: 'monthly' | 'annual' | 'lifetime' | null;
  periodEnd: string | null;
  cancelledAt: string | null;
  hasCustomer: boolean;
  /** Checkout is refused until the account's email address is verified. */
  emailVerified: boolean;
  /** New purchases are on sale. False when the operator has closed checkout or billing is off. */
  checkoutOpen: boolean;
  /**
   * Set once, right after the webhook refused a checkout for country; the server clears it on
   * that read. The tab reloads more than once, so the consumer must latch it.
   */
  lastCheckout?: 'refused_country' | 'refused_country_unpaid' | null;
}

export function useSubscription() {
  const [data, setData] = useState<SubscriptionData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await get<SubscriptionData>('/api/subscription');
      setData(res ?? null);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load subscription');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  return { data, loading, error, reload: load };
}
