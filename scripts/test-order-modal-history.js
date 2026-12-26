#!/usr/bin/env node
const assert = require('node:assert/strict');
const vm = require('node:vm');

const { html, extractFunction } = require('./helpers/page-source');
const historyListIndex = html.indexOf('id="historyList"');
const historySectionOpenings = [...html.slice(0, historyListIndex).matchAll(/<section\b[^>]*>/g)];
assert.match(
  historySectionOpenings.at(-1)?.[0] || '',
  /id="orderHistorySection"/,
  '隐藏开关必须属于包含历史列表的操作记录区域'
);

const markupIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]));
const elements = {};
const formFields = [
  'id', 'num', 'client', 'country', 'createdAt', 'amount', 'paidAmount', 'currency', 'orderMonth',
  'productType', 'paymentChannel', 'orderType', 'depositAmount', 'depositPercent', 'stage',
  'owner', 'trackingNumber', 'carrier', 'urgentOrder', 'customerRequiredDate', 'latestShipDate', 'note', 'itemsJson',
  'sendFeishuNotification'
].reduce((fields, name) => ({ ...fields, [name]:{ value:'', checked:false } }), {});
const form = { elements:formFields, dataset:{} };

function fakeElement(id) {
  if (!markupIds.has(id)) return null;
  if (id === 'orderForm') return form;
  if (!elements[id]) {
    elements[id] = {
      id,
      hidden:false,
      innerHTML:'',
      textContent:'',
      style:{ display:'' },
      attributes:{ 'aria-hidden':'true' },
      classList:{ add() {}, remove() {}, toggle() {} },
      setAttribute(name, value) { this.attributes[name] = value; }
    };
  }
  return elements[id];
}

const context = vm.createContext({
  editingId:null,
  document:{ getElementById:fakeElement },
  state:{ orders:[], orderSettings:{} },
  defaultOrderSettings:{
    defaultCountry:'', defaultCurrency:'USD', defaultProductType:'假发', defaultPaymentChannel:'PayPal',
    defaultOrderType:'定金订单', defaultDepositPercent:30, defaultStage:'quote', defaultOwner:'Kris',
    defaultUrgentOrder:'否'
  },
  clearPasteAssist() {},
  clearCustomerFieldHints() {},
  clearOrderImageUploads() {},
  fillStageSelects() {},
  nextOrderNum() { return 'SO99082701'; },
  normalizeDate() { return '2026-08-27'; },
  normalizeMonth() { return '2026-08'; },
  normalizeStage(value) { return value || 'quote'; },
  cleanTracking(value) { return String(value || '').replace(/\s/g, ''); },
  depositPercent() { return 0; },
  renderOrderAttachments() {},
  renderStageSelect(sel, current) { sel.value = current; },
  syncStageOptionsForForm() {},
  syncDepositFields() {},
  enhanceBinarySelects() {},
  customerDataForName() { return {}; },
  clientAutofillValues() { return null; },
  fullPaymentStatusFor() { return '未付'; },
  renderOrderClientAutofillSummary() {},
  setOrderShipmentFields() {},
  orderItemsJson() { return ''; },
  renderOrderItems() {},
  syncCarrierFromTracking() {},
  stageDef() { return { name:'报价', tag:'tag-blue' }; },
  money(amount, currency) { return `${currency || 'USD'} ${amount || 0}`; },
  updateOrderModalSummary() {},
  normalizeLog(item, fallback) { return typeof item === 'string' ? { text:item, time:fallback } : item; },
  nowText() { return '2026-08-27 10:00'; },
  escapeAttr(value) { return String(value || ''); },
  maskAmounts(text) { return text; },
  resetModalScroll() {},
  forgetDateInputText() {}
});
vm.runInContext(extractFunction('setModalOpenState'), context);
vm.runInContext(extractFunction('openOrder'), context);

vm.runInContext(`openOrder('')`, context);
assert.equal(elements.orderHistorySection?.style.display, 'none', '新建订单时应隐藏整个操作记录区域');

context.state.orders = [{
  id:'o-existing', num:'SO99082601', client:'Taylor Morgan', country:'United States', createdAt:'2026-08-26',
  amount:1000, paidAmount:300, currency:'USD', productType:'假发', paymentChannel:'PayPal',
  orderType:'定金订单', depositAmount:300, depositPercent:30, stage:'deposit', owner:'Kris',
  urgentOrder:false, logs:[{ time:'2026-08-26 11:00', text:'新建订单' }]
}];
vm.runInContext(`openOrder('o-existing')`, context);
assert.equal(elements.orderHistorySection.style.display, '', '编辑已有订单时应继续显示操作记录');
assert.match(elements.historyList.innerHTML, /新建订单/, '已有订单的历史内容应正常展示');

console.log('Order modal history tests passed: hidden for new orders and visible for saved orders.');
