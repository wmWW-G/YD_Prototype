const { createCustomerDevelopmentHandler } = require('../lib/customer-development');

const DAILY_LIMITS = { search_leads: 25, get_contact: 30 };
// 在 Redis 中检查并扣减，避免并发请求一起超过公开原型的用量。
const RESERVE = `
local used = tonumber(redis.call('GET', KEYS[1]) or '0')
local next = used + tonumber(ARGV[1])
if next > tonumber(ARGV[2]) then return 0 end
redis.call('SET', KEYS[1], next, 'EX', 86400)
return 1
`;

function createOnlineCustomerDevelopmentHandler({ env = process.env, fetchImpl = fetch } = {}) {
  const redisUrl = env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL;
  const redisToken = env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN;

  async function reserveUsage(action, units) {
    if (action === 'get_contact' && units > 20) {
      throw Object.assign(new Error('一次最多查询 20 个网站。'), { status: 400 });
    }
    if (!redisUrl || !redisToken) {
      throw Object.assign(new Error('客户开发服务正在配置，请稍后再试。'), { status: 503 });
    }
    const day = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const response = await fetchImpl(redisUrl, {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: `Bearer ${redisToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(['EVAL', RESERVE, '1', `yingdan:customer-development:${action}:${day}`, String(units), String(DAILY_LIMITS[action])]),
      signal: AbortSignal.timeout(5000)
    });
    const result = (await response.json())?.result;
    if (!response.ok || (result !== 0 && result !== 1)) throw new Error('读取客户开发试用额度失败。');
    if (result === 0) throw Object.assign(new Error('今天的试用额度已用完，明天可以再试。'), { status: 429 });
  }

  return createCustomerDevelopmentHandler({ env, fetchImpl, reserveUsage });
}

module.exports = createOnlineCustomerDevelopmentHandler();
module.exports.createOnlineCustomerDevelopmentHandler = createOnlineCustomerDevelopmentHandler;
