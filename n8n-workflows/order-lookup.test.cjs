const { test } = require('node:test');
const assert = require('node:assert/strict');
const workflow = require('./order-lookup.json');
const node = (id) => workflow.nodes.find((n) => n.id === id);
function classify(text, intent) {
  const fn = new Function('$', '$json', node('parse').parameters.jsCode);
  return fn(() => ({first: () => ({json: {text, taskId: 'private-id', taskToken: 'private-token'}})}), {choices:[{message:{content:JSON.stringify({intent})}}]})[0].json;
}
test('规范订单号并限制其他输入', () => {
  assert.deepEqual(classify('帮我查订单 #00042', 'lookup_order'), {intent:'lookup_order',orderNumber:'42',taskToken:'private-token'});
  assert.deepEqual(classify('order 2147483647', 'lookup_order').orderNumber, '2147483647');
  assert.equal(classify('订单 2147483648', 'lookup_order').intent, 'handoff');
  assert.equal(classify('订单 0', 'lookup_order').intent, 'handoff');
  assert.equal(classify('我的电话 60123456789', 'lookup_order').intent, 'ask_order_number');
  assert.equal(classify('订单 1 和 #2', 'lookup_order').intent, 'ask_order_number');
  assert.deepEqual(classify('退款', 'handoff'), {intent:'handoff'});
});
test('英文查单已给出单号时纠正模型的缺单号判断', () => {
  const text = 'Could you tell me where order #123 is?';
  assert.deepEqual(classify(text, 'ask_order_number'), {intent:'lookup_order',orderNumber:'123',taskToken:'private-token'});
  assert.equal(classify('Could you tell me where my order is?', 'ask_order_number').intent, 'ask_order_number');
  assert.equal(classify('Track order #123 or #456', 'ask_order_number').intent, 'ask_order_number');
  assert.equal(classify('Where is order #2147483648?', 'ask_order_number').intent, 'handoff');
  assert.equal(classify('Refund order #123', 'handoff').intent, 'handoff');
});
test('模型响应只能有有效意图', () => {
  const fn = new Function('$', '$json', node('parse').parameters.jsCode);
  assert.throws(() => fn(() => ({first: () => ({json: {text:'x'}})}), {choices:[{message:{content:'{"intent":"lookup_order","orderNumber":"1"}'}}]}), /Invalid classifier intent/);
  assert.throws(() => fn(() => ({first: () => ({json: {text:'x'}})}), {choices:[{message:{content:'bad'}}]}), /Invalid classifier response/);
});
test('工作流限制模型输入和工具参数', () => {
  const classifier = node('classify').parameters;
  assert.match(classifier.body, /校验任务.*\.text/);
  assert.doesNotMatch(classifier.body, /taskToken|taskId|orderNumber/);
  assert.equal(node('lookup').parameters.body, '={{ JSON.stringify({orderNumber: $json.orderNumber}) }}');
  assert.equal(node('webhook').parameters.authentication, 'headerAuth');
  assert.equal(workflow.settings.saveDataSuccessExecution, 'none');
});
