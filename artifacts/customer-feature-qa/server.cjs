const http = require('node:http');
let feedback = null;
const report = {
  bookingId: 'synthetic-completed-booking', refNumber: 'TR-QA-COMPLETE', status: 'completed', serviceType: 'tyre_replacement',
  completedAt: '2026-10-31T18:30:00Z', vehicle: { registration: 'QA01 TEST', make: 'Ford', model: 'Focus' },
  tyres: [{ description: '1 × Michelin Primacy 4 · 205/55 R16', quantity: 1 }], photos: [], invoiceDownloadToken: null,
};
http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', 'http://localhost:8104');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Booking-Access');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Content-Type', 'application/json');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  if (req.url === '/api/mobile/customer/bookings/TR-QA-COMPLETE/service-report') {
    if (req.method === 'GET') { res.end(JSON.stringify({ ...report, feedback })); return; }
    let body = ''; req.on('data', chunk => { body += chunk; }); req.on('end', () => {
      const value = JSON.parse(body); feedback = { rating: value.rating, comment: value.comment, updatedAt: new Date().toISOString() };
      console.log(JSON.stringify({ action: 'synthetic-feedback-saved', rating: feedback.rating }));
      res.end(JSON.stringify({ success: true, feedback }));
    }); return;
  }
  res.writeHead(404); res.end(JSON.stringify({ error: 'Synthetic QA endpoint only.' }));
}).listen(8105, '127.0.0.1', () => console.log('Synthetic QA API on 127.0.0.1:8105'));
