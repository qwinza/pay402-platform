-- Pay402 Global Emergency Pause & Capped Beta Daily Quota: atomic check-and-reserve Lua script.
--
-- KEYS:
--   [1] fw:global:paused
--   [2] fw:beta:global_daily:{YYYY-MM-DD}
--
-- ARGV:
--   [1] amount_micro_usdc (non-negative integer string; 0 = pause-only probe)
--   [2] global_daily_cap_micro_usdc (non-negative integer string; 0 = uncapped)
--   [3] daily_ttl_secs (positive integer string, e.g. 90000)
--
-- Returns:
--   { 1, tostring(remaining_micro_usdc) } on success (remaining = '0' when probe or uncapped)
--   { -1, 'GATEWAY_PAUSED' }
--   { -2, 'BETA_GLOBAL_DAILY_CAP_EXCEEDED' }
--   { -99, 'INVALID_BETA_CAP_ARGS' }

local paused_key = KEYS[1]
local daily_key = KEYS[2]

local amount = tonumber(ARGV[1])
local cap = tonumber(ARGV[2])
local daily_ttl = tonumber(ARGV[3])

if not amount or amount < 0 or amount ~= math.floor(amount) then
    return { -99, 'INVALID_BETA_CAP_ARGS' }
end
if not cap or cap < 0 or cap ~= math.floor(cap) then
    return { -99, 'INVALID_BETA_CAP_ARGS' }
end
if not daily_ttl or daily_ttl <= 0 or daily_ttl ~= math.floor(daily_ttl) then
    return { -99, 'INVALID_BETA_CAP_ARGS' }
end

if redis.call('GET', paused_key) == '1' then
    return { -1, 'GATEWAY_PAUSED' }
end

if amount == 0 then
    return { 1, '0' }
end

if cap > 0 then
    local current = tonumber(redis.call('GET', daily_key) or '0')
    if not current then
        return { -99, 'INVALID_BETA_CAP_ARGS' }
    end
    if current + amount > cap then
        return { -2, 'BETA_GLOBAL_DAILY_CAP_EXCEEDED' }
    end
    local new_total = redis.call('INCRBY', daily_key, amount)
    redis.call('EXPIRE', daily_key, daily_ttl)
    local remaining = cap - new_total
    if remaining < 0 then
        remaining = 0
    end
    return { 1, string.format('%.0f', remaining) }
end

return { 1, '0' }

