// Brand icons on the renewals page: every entry of subscriptionBrandList has its #b-<key> symbol in the
// sprite and every symbol has an entry, no two brands claim the same word, the sprite stays small, and
// names that sellers type are recognised as the right brand (the longest word wins).
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { html, extractFunction } = require('./helpers/page-source');

const listStart = html.indexOf('const subscriptionBrandList = [');
const listEnd = html.indexOf('];', listStart) + 2;
assert.ok(listStart > 0, 'subscriptionBrandList is in the page');
const context = {};
vm.runInNewContext(`${html.slice(listStart, listEnd).replace('const subscriptionBrandList', 'var subscriptionBrandList')}
var subscriptionBrands = new Map(subscriptionBrandList.map(([key, label, hex, light, words]) => [key, { key, label, hex, light:Boolean(light), words }]));
var subscriptionPaymentBrandKeys = ${html.match(/const subscriptionPaymentBrandKeys = (new Set\([^)]*\));/)[1]};
var subscriptionBrandCache = new Map();
${extractFunction('subscriptionBrandMatch')}`, context);
const { subscriptionBrandList: list, subscriptionBrandMatch: match } = context;

const spriteStart = html.indexOf('<svg class="subs-brand-sprite"');
const sprite = html.slice(spriteStart, html.indexOf('</svg>', spriteStart));
const symbols = [...sprite.matchAll(/<symbol id="b-([a-z0-9]+)" viewBox="0 0 24 24">/g)].map(m => m[1]);
const keys = Array.from(list, entry => entry[0]);
assert.deepEqual([...new Set(keys)], keys, 'brand keys are unique');
assert.deepEqual([...symbols].sort(), [...keys].sort(), 'each brand has one symbol and each symbol a brand');
assert.ok(Buffer.byteLength(sprite) < 120 * 1024, `brand sprite stays under 120 KB (now ${Math.round(Buffer.byteLength(sprite) / 1024)} KB)`);
for (const [key, label, hex, light, words] of list) {
  assert.match(hex, /^#[0-9a-f]{6}$/, `${key} colour`);
  assert.ok(label && words.length, `${key} has a label and words`);
  assert.ok([0, 1].includes(light), `${key} light flag`);
  for (const word of words) assert.equal(word, word.toLowerCase(), `${key}: "${word}" is lower case`);
}
const owner = new Map();
for (const [key, , , , words] of list) for (const word of words) {
  assert.ok(!owner.has(word), `"${word}" belongs to both ${owner.get(word)} and ${key}`);
  owner.set(word, key);
}

const expect = {
  'Shopify Basic': 'shopify', 'WooCommerce 插件': 'woocommerce', 'Amazon 专业卖家': 'amazon', 'AWS Lightsail': 'aws',
  '阿里巴巴国际站 出口通': 'alibabadotcom', '阿里云 ECS': 'alibabacloud', 'Microsoft Copilot Pro': 'copilot', 'GitHub Copilot': 'githubcopilot',
  'Microsoft 365 家庭版': 'microsoft', 'Microsoft Azure': 'azure', 'Google Ads': 'googleads', 'Google Workspace': 'google', 'Meta AI': 'metaai', 'Meta Verified': 'meta',
  'Canva Pro': 'canva', '剪映 VIP': 'capcut', 'TikTok Shop': 'tiktok', 'Make.com Core': 'make', '即梦 会员': 'jimeng', 'UPS My Choice': 'ups',
  'Backups 服务': '', 'Temu': '',
};
for (const [text, key] of Object.entries(expect)) assert.equal(match(text), key, text);
assert.equal(match('Wise 卡', { payment:true }), 'wise');
assert.equal(match('Payoneer', { payment:true }), 'payoneer');
assert.equal(match('招行信用卡', { payment:true }), '');

console.log(`Subscription brands test passed: ${keys.length} brands, sprite ${Math.round(Buffer.byteLength(sprite) / 1024)} KB, matching.`);
