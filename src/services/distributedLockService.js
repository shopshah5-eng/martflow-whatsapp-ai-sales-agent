import { repository } from '../db/repository.js';

const memoryLocks = new Map();

export class DistributedLockService {
  /**
   * Acquire a distributed lock / deduplication token.
   * Uses PostgreSQL distributed_dedup_locks table via acquire_distributed_lock RPC when Supabase is connected.
   * Falls back to memory-based TTL map if Supabase is unavailable (e.g. offline tests).
   *
   * @param {string} lockKey - Unique key (e.g. 'call_alert:org_id:call_id', 'inbound_msg:org_id:msg_id')
   * @param {string} [orgId] - Workspace / Organization UUID
   * @param {number} [ttlSeconds=900] - Time-to-live in seconds (default 900 = 15m)
   * @returns {Promise<boolean>} - true if lock was acquired, false if already held / duplicate
   */
  static async acquireLock(lockKey, orgId = null, ttlSeconds = 900) {
    if (!lockKey) return false;
    const now = Date.now();

    const sb = repository.getSupabase();
    if (sb) {
      try {
        const { data, error } = await sb.rpc('acquire_distributed_lock', {
          p_key: String(lockKey),
          p_org_id: orgId || '00000000-0000-0000-0000-000000000000',
          p_ttl_seconds: Number(ttlSeconds) || 900
        });
        if (!error && typeof data === 'boolean') {
          return data;
        }
      } catch (_) {
        // Fall back to memory lock if RPC is unreachable
      }
    }

    // In-memory fallback
    const existing = memoryLocks.get(lockKey);
    if (existing && existing > now) {
      return false; // Still locked
    }
    memoryLocks.set(lockKey, now + (Number(ttlSeconds) || 900) * 1000);

    // Periodic sweep when cache grows
    if (memoryLocks.size > 2000) {
      for (const [k, exp] of memoryLocks.entries()) {
        if (exp < now) memoryLocks.delete(k);
      }
    }
    return true;
  }

  /**
   * Release a distributed lock early if needed.
   *
   * @param {string} lockKey
   */
  static async releaseLock(lockKey) {
    if (!lockKey) return;
    memoryLocks.delete(lockKey);
    const sb = repository.getSupabase();
    if (sb) {
      try {
        await sb.from('distributed_dedup_locks').delete().eq('lock_key', String(lockKey));
      } catch (_) {}
    }
  }
}

