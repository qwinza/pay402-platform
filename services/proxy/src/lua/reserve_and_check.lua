-- Pay402 Atomic Wallet Firewall: check-and-reserve Lua script.
-- Strictly read-all-checks-first, mutate-only-if-all-pass.
--
-- KEYS:
--   [1] fw:frozen:{policy_id}
--   [2] nonce:{nonce_hex}
--   [3] fw:rpm:{policy_id}
--   [4] fw:loop:{policy_id}:{request_hash}
--   [5] fw:daily:{policy_id}:{YYYY-MM-DD}
--
-- ARGV:
--   [1] payer_address
--   [2] price_micro_usdc (non-negative integer string)
--   [3] daily_limit_micro (non-negative integer string)
--   [4] max_rpm (positive integer string)
--   [5] loop_threshold_10s (positive integer string)
--   [6] now_ms (epoch milliseconds integer string)
--   [7] request_id (unique ZSET member)
--   [8] nonce_ttl_secs (positive integer string)
--
-- Returns:
--   { 1, tostring(daily_remaining_micro) } on success
--   { -1, 'KILL_SWITCH_ACTIVE' }
--   { -2, 'NONCE_REPLAY_DETECTED' }
--   { -3, 'RPM_LIMIT_EXCEEDED' }
--   { -4, 'LOOP_DETECTED' }
--   { -5, 'DAILY_LIMIT_EXCEEDED' }
--   { -99, 'INVALID_FIREWALL_ARGS' }

local frozen_key = KEYS[1]
local nonce_key = KEYS[2]
local rpm_key = KEYS[3]
local loop_key = KEYS[4]
local daily_key = KEYS[5]

local payer = ARGV[1]
local price = tonumber(ARGV[2])
local daily_limit = tonumber(ARGV[3])
local max_rpm = tonumber(ARGV[4])
local loop_threshold = tonumber(ARGV[5])
local now_ms = tonumber(ARGV[6])
local request_id = ARGV[7]
local nonce_ttl = tonumber(ARGV[8])

if not price or price < 0 or price ~= math.floor(price) then
    return { -99, 'INVALID_FIREWALL_ARGS' }
end
if not daily_limit or daily_limit < 0 or daily_limit ~= math.floor(daily_limit) then
    return { -99, 'INVALID_FIREWALL_ARGS' }
end
if not max_rpm or max_rpm <= 0 or max_rpm ~= math.floor(max_rpm) then
    return { -99, 'INVALID_FIREWALL_ARGS' }
end
if not loop_threshold or loop_threshold <= 0 or loop_threshold ~= math.floor(loop_threshold) then
    return { -99, 'INVALID_FIREWALL_ARGS' }
end
if not now_ms or now_ms < 0 or now_ms ~= math.floor(now_ms) then
    return { -99, 'INVALID_FIREWALL_ARGS' }
end
if not nonce_ttl or nonce_ttl <= 0 or nonce_ttl ~= math.floor(nonce_ttl) then
    return { -99, 'INVALID_FIREWALL_ARGS' }
end

-- 1. Instant kill-switch
if redis.call('GET', frozen_key) == '1' then
    return { -1, 'KILL_SWITCH_ACTIVE' }
end

-- 2. Anti-replay nonce lock check
if redis.call('EXISTS', nonce_key) == 1 then
    return { -2, 'NONCE_REPLAY_DETECTED' }
end

-- 3. Sliding-window RPM (60s)
redis.call('ZREMRANGEBYSCORE', rpm_key, '-inf', now_ms - 60000)
local rpm_count = redis.call('ZCARD', rpm_key)
if rpm_count >= max_rpm then
    return { -3, 'RPM_LIMIT_EXCEEDED' }
end

-- 4. Sliding-window loop circuit breaker (10s per request_hash)
redis.call('ZREMRANGEBYSCORE', loop_key, '-inf', now_ms - 10000)
local loop_count = redis.call('ZCARD', loop_key)
if loop_count >= loop_threshold then
    return { -4, 'LOOP_DETECTED' }
end

-- 5. Daily spend limit check (integer arithmetic, exact micro-USDC)
local current_daily = tonumber(redis.call('GET', daily_key) or '0')
if not current_daily then
    return { -99, 'INVALID_FIREWALL_ARGS' }
end
if current_daily + price > daily_limit then
    return { -5, 'DAILY_LIMIT_EXCEEDED' }
end

-- 6. Atomic commit (only executed when checks 1-5 all pass)
redis.call('SET', nonce_key, payer, 'EX', nonce_ttl)
redis.call('ZADD', rpm_key, now_ms, request_id)
redis.call('EXPIRE', rpm_key, 120)
redis.call('ZADD', loop_key, now_ms, request_id)
redis.call('EXPIRE', loop_key, 20)
local new_daily = redis.call('INCRBY', daily_key, price)
redis.call('EXPIRE', daily_key, 90000)

local remaining = daily_limit - new_daily
if remaining < 0 then
    remaining = 0
end

return { 1, string.format('%.0f', remaining) }

