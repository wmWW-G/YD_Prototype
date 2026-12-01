const { applyCors, sendJson } = require('./dify-http');

const BUYER_TYPES = new Set(['不限', '进口商', '批发商', '分销商', '经销商']);
const HUNTER_CONCURRENCY = 4;
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

function requestError(status, message) {
  return Object.assign(new Error(message), { status });
}

/**
 * Dify 的发布版接收与草稿相同的搜索字段。只转发名单，不透出上游运行记录。
 */
async function searchLeads(input, apiKey, fetchImpl, reserveUsage) {
  const keyword = String(input.keyword || '').trim();
  const country = String(input.target_country || '').trim();
  const buyerType = input.target_buyer_type || '不限';
  if (!keyword || keyword.length > 120 || country.length > 60 || !BUYER_TYPES.has(buyerType)) {
    throw requestError(400, '请检查产品、国家和客户类型。');
  }
  if (!apiKey) throw requestError(503, '客户搜索服务正在配置，请稍后再试。');
  await reserveUsage?.('search_leads', 1);

  const response = await fetchImpl('https://api.dify.ai/v1/workflows/run', {
    method: 'POST',
    redirect: 'error',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      inputs: { function_name: 'search_leads', keyword, target_country: country, target_buyer_type: buyerType },
      response_mode: 'blocking',
      user: 'yingdan-customer-development'
    }),
    signal: AbortSignal.timeout(60000)
  });
  if (!response.ok) throw requestError(502, '客户搜索暂时无法完成，请稍后再试。');
  const run = (await response.json())?.data;
  if (run?.status !== 'succeeded' || !Array.isArray(run.outputs?.leads)) {
    throw requestError(502, '客户搜索暂时无法完成，请稍后再试。');
  }
  const fields = ['company_name', 'country', 'buyer_type', 'website', 'contact_url'];
  const leads = run.outputs.leads.filter(row => typeof row?.company_name === 'string' && row.company_name.trim())
    .map(row => Object.fromEntries(fields.map(field => [field, typeof row[field] === 'string' ? row[field].trim() : ''])));
  return { leads, lead_count: leads.length };
}

function parseDomains(value) {
  if (typeof value !== 'string' || value.length > 2000) throw requestError(400, '请提供有效的企业官网。');
  const domains = value.split(/[\s,，;；]+/).filter(Boolean).map(website => {
    let url;
    try { url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(website) ? website : `https://${website}`); }
    catch { throw requestError(400, '请提供有效的企业官网。'); }
    const host = url.hostname.replace(/\.$/, '').replace(/^www\./, '');
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port || !DOMAIN.test(host)) {
      throw requestError(400, '请提供有效的企业官网。');
    }
    return host === 'kerbl.pet' ? 'kerbl.com' : host;
  });
  if (!domains.length) throw requestError(400, '请至少提供一个企业官网。');
  return [...new Set(domains)];
}

/**
 * 沿用 Dify 邮箱分支的查询参数。明文邮箱从同源服务直接回给页面，避免进入 Dify 运行记录。
 */
async function findEmails(domain, limit, apiKey, fetchImpl) {
  const url = new URL('https://api.hunter.io/v2/domain-search');
  url.search = new URLSearchParams({ domain, type: 'generic', provenance: 'found', limit: String(limit) });
  const response = await fetchImpl(url, {
    redirect: 'error',
    headers: { 'X-API-KEY': apiKey },
    signal: AbortSignal.timeout(15000)
  });
  if (response.status === 402 || response.status === 429) {
    throw requestError(429, '联系方式查询额度暂时不足，请稍后再试。');
  }
  if (!response.ok) throw requestError(502, '联系方式暂时无法查询，请稍后再试。');
  const records = (await response.json())?.data?.emails;
  if (!Array.isArray(records)) throw requestError(502, '联系方式暂时无法查询，请稍后再试。');
  const emails = records.filter(record => record?.type === 'generic' && record.provenance === 'found')
    .map(record => typeof record.value === 'string' ? record.value.trim().toLowerCase() : '')
    .filter(email => /^[^@\s]+@[^@\s]+$/.test(email) && email.split('@')[1] === domain);
  return { domain, emails: [...new Set(emails)].slice(0, limit) };
}

async function getContacts(input, apiKey, fetchImpl, reserveUsage) {
  const domains = parseDomains(input.company_website);
  const limit = input.contacts_per_website ?? 1;
  if (!Number.isInteger(limit) || limit < 1 || limit > 10) {
    throw requestError(400, '每个网站可查询 1 至 10 个邮箱。');
  }
  if (!apiKey) throw requestError(503, '联系方式服务正在配置，请稍后再试。');
  await reserveUsage?.('get_contact', domains.length);
  const contacts = [];
  let failure;
  for (let start = 0; start < domains.length; start += HUNTER_CONCURRENCY) {
    const batch = domains.slice(start, start + HUNTER_CONCURRENCY);
    const results = await Promise.allSettled(batch.map(domain => findEmails(domain, limit, apiKey, fetchImpl)));
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') contacts.push(result.value);
      else {
        failure ||= result.reason;
        contacts.push({ domain: batch[index], emails: null });
      }
    });
  }
  if (contacts.every(item => item.emails === null)) throw failure;
  return { email: contacts.find(item => item.emails?.length)?.emails[0] || '', contacts };
}

/**
 * 本机使用同源接口。线上只向原型页面开放跨域请求，并在调用供应商前预扣试用额度。
 */
function createCustomerDevelopmentHandler({ env = process.env, fetchImpl = fetch, reserveUsage } = {}) {
  return async function customerDevelopment(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    const allowed = reserveUsage
      ? req.headers.origin === 'https://wmww-g.github.io' && applyCors(req, res, env)
      : req.headers['sec-fetch-site'] !== 'cross-site'
        && (!req.headers.origin || req.headers.origin === `http://${req.headers.host}`);
    if (!allowed) {
      return sendJson(res, 403, { message: '当前页面无权使用客户开发服务。' });
    }
    if (reserveUsage && req.method === 'OPTIONS') {
      res.statusCode = 204;
      return res.end();
    }
    if (req.method !== 'POST') return sendJson(res, 405, { message: '不支持此请求方式。' });
    try {
      const input = req.body;
      if (input?.function_name === 'search_leads') {
        return sendJson(res, 200, await searchLeads(input, env.DIFY_SERPER_LEADS_API_KEY, fetchImpl, reserveUsage));
      }
      if (input?.function_name === 'get_contact') {
        return sendJson(res, 200, await getContacts(input, env.HUNTER_API_KEY, fetchImpl, reserveUsage));
      }
      return sendJson(res, 400, { message: '请选择要使用的客户开发功能。' });
    } catch (error) {
      return sendJson(res, error?.status || 502, {
        message: error?.status ? error.message : '请求暂时无法完成，请稍后再试。'
      });
    }
  };
}

module.exports = { createCustomerDevelopmentHandler };
