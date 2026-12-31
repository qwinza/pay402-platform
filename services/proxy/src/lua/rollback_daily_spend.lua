-- Pay402 Atomic Wallet Firewall: idempotent daily spend rollback Lua script.
-- Called when upstream fails (5xx / timeout / transport error) or post-reservation check fails.
-- NEVER deletes or unlocks `nonce:{nonce_hex}` so failed-attempt payment proofs cannot be replayed.
--
-- KEYS:
--   [1] fw:rolledback:{request_id}
--   [2] fw:daily:{policy_id}:{YYYY-MM-DD}
--
-- ARGV:
--   [1] price_micro_usdc (non-negative integer string)
--   [2] guard_ttl_secs (positive integer string, e.g. 3600)
--   [3] daily_ttl_secs (positive integer string, e.g. 90000)
--
-- Returns:
--   { 1, tostring(updated_daily) } when rollback was applied
--   { 0, tostring(current_daily) } when already rolled back (idempotent no-op)
--   { -99, 'INVALID_ROLLBACK_ARGS' }

local guard_key = KEYS[1]
local daily_key = KEYS[2]

local price = tonumber(ARGV[1])
local guard_ttl = tonumber(ARGV[2])
local daily_ttl = tonumber(ARGV[3])

if not price or price < 0 or price ~= math.floor(price) then
    return { -99, 'INVALID_ROLLBACK_ARGS' }
end
if not guard_ttl or guard_ttl <= 0 or guard_ttl ~= math.floor(guard_ttl) then
    return { -99, 'INVALID_ROLLBACK_ARGS' }
end
if not daily_ttl or daily_ttl <= 0 or daily_ttl ~= math.floor(daily_ttl) then
    return { -99, 'INVALID_ROLLBACK_ARGS' }
end

local current = tonumber(redis.call('GET', daily_key) or '0')
if not current then
    current = 0
end

local acquired = redis.call('SET', guard_key, '1', 'NX', 'EX', guard_ttl)
if not acquired then
    return { 0, string.format('%.0f', current) }
end

local updated = current - price
if updated < 0 then
    updated = 0
end

redis.call('SET', daily_key, string.format('%.0f', updated), 'EX', daily_ttl)
return { 1, string.format('%.0f', updated) }

