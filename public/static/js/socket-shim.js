// Drop-in for the bits of the Socket.IO client these pages use: io(), socket.on(), socket.emit().
// Talks plain WebSocket to the Cloudflare Durable Object at /ws and reconnects on its own
// (phones sleep and switch networks a lot). There is no event PIN: anyone with the URL can use
// every page.
(function () {
  // Under /demo/ the same pages talk to a throwaway copy of the field: no real data.
  const DEMO = location.pathname === '/demo' || location.pathname.startsWith('/demo/');
  const BASE = DEMO ? '/demo' : '';
  try { localStorage.removeItem('irish-event-pin'); } catch (e) { /* the event PIN is gone; clear the old one */ }

  // API calls go to the demo copy under /demo/.
  const rawFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : input.url;
    if (DEMO && url.startsWith('/api/')) return rawFetch(BASE + url, init);
    return rawFetch(input, init);
  };

  window.io = function () {
    const handlers = {};
    const queue = [];
    let ws;

    const fire = (event, data) => (handlers[event] || []).forEach((h) => h(data));
    const raw = (event, data) => JSON.stringify({ event, data: data || {} });

    function connect() {
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${proto}//${location.host}${BASE}/ws`);
      ws.onopen = () => {
        ws.send(raw('sync')); // catch up on a match already running
        while (queue.length) ws.send(queue.shift());
        fire('connect');
      };
      ws.onmessage = (e) => {
        let msg;
        try { msg = JSON.parse(e.data); } catch (err) { return; }
        fire(msg.event, msg.data);
      };
      ws.onclose = () => {
        fire('disconnect');
        setTimeout(connect, 1000);
      };
    }
    connect();

    return {
      on(event, handler) { (handlers[event] = handlers[event] || []).push(handler); },
      emit(event, data) {
        const m = raw(event, data);
        if (ws.readyState === WebSocket.OPEN) ws.send(m); else queue.push(m);
      },
    };
  };

  if (DEMO && location.pathname.replace(/\/$/, '') !== '/demo') {
    const add = () => {
      const a = document.createElement('a');
      a.href = '/demo/';
      a.textContent = 'DEMO · not real data';
      a.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:8px;z-index:99999;padding:4px 10px;border-radius:999px;'
        + 'background:#f5b800;color:#111;font:600 12px system-ui,sans-serif;text-decoration:none;opacity:.9';
      document.body.appendChild(a);
    };
    document.body ? add() : document.addEventListener('DOMContentLoaded', add);
  }
})();
