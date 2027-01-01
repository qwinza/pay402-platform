-- Pay402 Global Capped Beta Daily Quota: atomic idempotent rollback Lua script.
-- Called when agent firewall rejects after beta cap reservation, RPC fails,
-- ledger/stream enqueue fails, or upstream returns 5xx / timeout / transport error.
--
-- KEYS:
--   [1] fw:beta:rolledback:{request_id}
--   [2] fw:beta:global_daily:{YYYY-MM-DD}
--
-- ARGV:
--   [1] amount_micro_usdc (non-negative integer string)
--   [2] guard_ttl_secs (positive integer string, e.g. 3600)
--   [3] daily_ttl_secs (positive integer string, e.g. 90000)
--
-- Returns:
--   { 1, tostring(updated_daily) } when rollback was applied
--   { 0, tostring(current_daily) } when already rolled back (idempotent no-op)
--   { -99, 'INVALID_BETA_ROLLBACK_ARGS' }

local guard_key = KEYS[1]
local daily_key = KEYS[2]

local amount = tonumber(ARGV[1])
local guard_ttl = tonumber(ARGV[2])
local daily_ttl = tonumber(ARGV[3])

if not amount or amount < 0 or amount ~= math.floor(amount) then
    return { -99, 'INVALID_BETA_ROLLBACK_ARGS' }
end
if not guard_ttl or guard_ttl <= 0 or guard_ttl ~= math.floor(guard_ttl) then
    return { -99, 'INVALID_BETA_ROLLBACK_ARGS' }
end
if not daily_ttl or daily_ttl <= 0 or daily_ttl ~= math.floor(daily_ttl) then
    return { -99, 'INVALID_BETA_ROLLBACK_ARGS' }
end

local current = tonumber(redis.call('GET', daily_key) or '0')
if not current then
    current = 0
end

local acquired = redis.call('SET', guard_key, '1', 'NX', 'EX', guard_ttl)
if not acquired then
    return { 0, string.format('%.0f', current) }
end

local updated = current - amount
if updated < 0 then
    updated = 0
end

redis.call('SET', daily_key, string.format('%.0f', updated), 'EX', daily_ttl)
return { 1, string.format('%.0f', updated) }

