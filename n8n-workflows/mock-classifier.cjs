const http = require('node:http');
const server = http.createServer((req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
  let data = ''; req.on('data', chunk => { data += chunk; }); req.on('end', () => {
    try {
      const input = JSON.parse(data); const text = input.messages[1].content;
      if (text.includes('[mock-fail]')) { res.writeHead(503).end(); return; }
      const intent = /退款|投诉|人工|客服|refund|complaint|human/i.test(text) ? 'handoff' : /(?:#\s*|(?:order(?:\s*(?:number|no\.?|id))?|订单(?:号|编号)?|单号)\s*[:：#]?\s*)\d+/iu.test(text) ? 'lookup_order' : 'ask_order_number';
      const respond = () => res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify({choices:[{message:{content:JSON.stringify({intent})}}]}));
      if (text.includes('[mock-delay]')) setTimeout(respond, 1600);
      else respond();
    } catch { res.writeHead(400).end(); }
  });
});
server.listen(Number(process.env.MOCK_CLASSIFIER_PORT || 19043), '127.0.0.1', () => console.log('Mock classifier listening'));
