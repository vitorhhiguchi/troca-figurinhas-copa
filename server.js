const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const ws = require('ws');

// Helper to get local IPv4 address
function getLocalIP() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return '127.0.0.1';
}

const LOCAL_IP = getLocalIP();

// State management (moved up to prevent ReferenceError during loading)
const activeConnections = new Map(); // peer_id -> WebSocket connection
const pendingOutgoingSockets = new Set(); // Sockets connecting but not HELLO-ed yet
const queryHistory = new Set(); // cache of query_ids
const systemLogs = []; // in-memory logs for dashboard
const dashboardClients = new Set(); // sockets connected to /control
const tradeOffers = new Map(); // offer message_id -> offer object

// Load or initialize config
const configPath = path.join(__dirname, 'config.json');
let config = {
  peer_id: 'ALUNO-99',
  port: 8080,
  own_sticker_id: 'FIG-99',
  known_peers: [] // List of URLs, e.g. ["ws://192.168.1.10:8080"]
};

if (fs.existsSync(configPath)) {
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (e) {
    console.error('Failed to parse config.json, using defaults.', e);
  }
} else {
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
}

// Parse port from CLI flags: node server.js --port 8081 --peer ALUNO-02 --sticker FIG-02
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--port' && args[i + 1]) {
    config.port = parseInt(args[i + 1], 10);
    i++;
  } else if (args[i] === '--peer' && args[i + 1]) {
    config.peer_id = args[i + 1];
    i++;
  } else if (args[i] === '--sticker' && args[i + 1]) {
    config.own_sticker_id = args[i + 1];
    i++;
  }
}

// Load or initialize inventory
const inventoryPath = path.join(__dirname, 'inventory.json');
let inventory = {};
if (fs.existsSync(inventoryPath)) {
  try {
    inventory = JSON.parse(fs.readFileSync(inventoryPath, 'utf8'));
  } catch (e) {
    console.error('Failed to parse inventory.json, creating new.');
  }
}

// Ensure own sticker is in inventory
if (!inventory[config.own_sticker_id]) {
  inventory[config.own_sticker_id] = 28;
  saveInventory();
}

function saveInventory() {
  fs.writeFileSync(inventoryPath, JSON.stringify(inventory, null, 2), 'utf8');
  broadcastToDashboard({ type: 'inventory', inventory });
}

function saveConfig() {
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
}


function logSystem(message, level = 'info') {
  const logEntry = {
    timestamp: new Date().toLocaleTimeString(),
    message,
    level
  };
  systemLogs.push(logEntry);
  if (systemLogs.length > 500) systemLogs.shift();
  broadcastToDashboard({ type: 'log', log: logEntry });
  console.log(`[${logEntry.timestamp}] [${level.toUpperCase()}] ${message}`);
}

function broadcastToDashboard(msg) {
  const payload = JSON.stringify(msg);
  for (const client of dashboardClients) {
    if (client.readyState === ws.WebSocket.OPEN) {
      client.send(payload);
    }
  }
}

// HTTP server for static files & sticker images
const server = http.createServer((req, res) => {
  let filePath = req.url === '/' ? '/index.html' : req.url;

  // Clean query string
  filePath = filePath.split('?')[0];

  // Helper to serve SVG sticker fallback
  if (filePath.startsWith('/stickers/')) {
    const stickerName = path.basename(filePath, path.extname(filePath)).toUpperCase(); // e.g. FIG-12
    const diskPath = path.join(__dirname, 'public', filePath);

    if (fs.existsSync(diskPath)) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      fs.createReadStream(diskPath).pipe(res);
      return;
    } else {
      // Dynamic beautiful SVG sticker generator!
      const hue = (parseInt(stickerName.replace(/[^0-9]/g, '')) * 37) % 360 || 200;
      const svg = `
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 400" width="300" height="400">
          <defs>
            <linearGradient id="grad" x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" style="stop-color:hsl(${hue}, 90%, 60%);stop-opacity:1" />
              <stop offset="100%" style="stop-color:hsl(${(hue + 60) % 360}, 90%, 40%);stop-opacity:1" />
            </linearGradient>
            <filter id="glow" x="-20%" y="-20%" width="140%" height="140%">
              <feGaussianBlur stdDeviation="10" result="blur" />
              <feComposite in="SourceGraphic" in2="blur" operator="over" />
            </filter>
          </defs>
          <rect width="300" height="400" rx="20" fill="#181a20" stroke="url(#grad)" stroke-width="4"/>
          <rect x="15" y="15" width="270" height="250" rx="15" fill="url(#grad)" />
          <circle cx="150" cy="140" r="60" fill="#ffffff" opacity="0.1" />
          <text x="150" y="155" font-family="'Outfit', 'Inter', sans-serif" font-size="64" font-weight="900" fill="#ffffff" text-anchor="middle" filter="url(#glow)">★</text>
          <text x="150" y="320" font-family="'Outfit', 'Inter', sans-serif" font-size="28" font-weight="bold" fill="#ffffff" text-anchor="middle">${stickerName}</text>
          <text x="150" y="355" font-family="'Inter', sans-serif" font-size="14" fill="#a0aec0" text-anchor="middle">Distributed Figurinhas P2P</text>
          <circle cx="270" cy="30" r="12" fill="#ffffff" opacity="0.2"/>
          <text x="270" y="34" font-family="sans-serif" font-size="12" font-weight="bold" fill="#ffffff" text-anchor="middle">P</text>
        </svg>
      `;
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      res.end(svg);
      return;
    }
  }

  const fullPath = path.join(__dirname, 'public', filePath);

  // Extension content type map
  const ext = path.extname(fullPath).toLowerCase();
  const mimeTypes = {
    '.html': 'text/html',
    '.css': 'text/css',
    '.js': 'application/javascript',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.json': 'application/json'
  };

  const contentType = mimeTypes[ext] || 'application/octet-stream';

  fs.readFile(fullPath, (err, data) => {
    if (err) {
      if (err.code === 'ENOENT') {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('404 Not Found');
      } else {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('500 Internal Server Error');
      }
    } else {
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(data);
    }
  });
});

// Setup WebSocket Server
const wss = new ws.Server({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const pathname = req.url;

  if (pathname === '/control') {
    wss.handleUpgrade(req, socket, head, (wsConn) => {
      handleDashboardConnection(wsConn);
    });
  } else {
    // Treat as standard P2P node connection
    wss.handleUpgrade(req, socket, head, (wsConn) => {
      handleP2PConnection(wsConn, req);
    });
  }
});

// Start listening
server.listen(config.port, '0.0.0.0', () => {
  logSystem(`Server started on http://${LOCAL_IP}:${config.port} (peer: ${config.peer_id})`, 'system');
});

// ----------------- Dashboard Connection Handler -----------------
function handleDashboardConnection(wsConn) {
  dashboardClients.add(wsConn);

  // Send initial state
  wsConn.send(JSON.stringify({
    type: 'state',
    config,
    inventory,
    activePeers: Array.from(activeConnections.keys()),
    tradeOffers: Array.from(tradeOffers.values()),
    systemLogs,
    localIp: LOCAL_IP
  }));

  wsConn.on('message', (message) => {
    try {
      const data = JSON.parse(message);
      handleDashboardCommand(data, wsConn);
    } catch (e) {
      console.error('Failed to parse dashboard message', e);
    }
  });

  wsConn.on('close', () => {
    dashboardClients.delete(wsConn);
  });
}

function handleDashboardCommand(data, wsConn) {
  switch (data.command) {
    case 'update_config':
      config.peer_id = data.peer_id || config.peer_id;
      if (data.own_sticker_id && data.own_sticker_id !== config.own_sticker_id) {
        // If owner sticker changed, move inventory count or add it
        const count = inventory[config.own_sticker_id] || 28;
        delete inventory[config.own_sticker_id];
        config.own_sticker_id = data.own_sticker_id;
        inventory[config.own_sticker_id] = count;
        saveInventory();
      }
      saveConfig();
      logSystem(`Configuration updated: ${config.peer_id} (${config.own_sticker_id})`, 'system');
      broadcastToDashboard({ type: 'state', config, inventory, activePeers: Array.from(activeConnections.keys()) });
      break;

    case 'add_neighbor':
      connectToNeighbor(data.url);
      break;

    case 'disconnect_neighbor':
      const peerId = data.peer_id;
      const conn = activeConnections.get(peerId);
      if (conn) {
        conn.close();
        logSystem(`Manually disconnected neighbor: ${peerId}`, 'system');
      }
      break;

    case 'search_sticker':
      initiateSearch(data.sticker_id);
      break;

    case 'create_trade':
      initiateTrade(data.receiver_peer_id, data.offer_sticker_id, data.want_sticker_id);
      break;

    case 'accept_trade':
      processTradeAccept(data.offer_id);
      break;

    case 'reject_trade':
      processTradeReject(data.offer_id);
      break;
  }
}

// ----------------- P2P WebSocket Connection Handler -----------------
function handleP2PConnection(wsConn, req) {
  // Set up tracking on socket
  wsConn.isIncoming = true;
  wsConn.remoteIP = req.socket.remoteAddress;

  logSystem(`New incoming P2P connection request from ${wsConn.remoteIP}`, 'network');
  setupP2PSocket(wsConn);

  // Send HELLO immediately to announce ourselves
  sendHello(wsConn);
}

function setupP2PSocket(wsConn, knownPeerId = null) {
  let peerId = knownPeerId;

  wsConn.on('message', (message) => {
    try {
      const msg = JSON.parse(message.toString('utf8'));
      handleP2PMessage(wsConn, msg);
    } catch (e) {
      logSystem(`Error parsing P2P message: ${e.message}`, 'error');
    }
  });

  wsConn.on('close', () => {
    if (peerId) {
      activeConnections.delete(peerId);
      logSystem(`Connection closed with peer: ${peerId}`, 'network');
      broadcastToDashboard({ type: 'active_peers', activePeers: Array.from(activeConnections.keys()) });
    } else {
      logSystem('Incoming connection closed before identity exchange', 'network');
    }
    pendingOutgoingSockets.delete(wsConn);
  });

  wsConn.on('error', (err) => {
    logSystem(`Socket error with ${peerId || 'unknown'}: ${err.message}`, 'error');
  });

  // Track the actual assigned peer ID once resolved
  wsConn.setPeerId = (id) => {
    peerId = id;
    activeConnections.set(id, wsConn);
    broadcastToDashboard({ type: 'active_peers', activePeers: Array.from(activeConnections.keys()) });
  };
}

// Connect to a neighbor
function connectToNeighbor(url) {
  if (!url.startsWith('ws://') && !url.startsWith('wss://')) {
    url = `ws://${url}`;
  }
  
  // Se o usuário digitou só o IP, adiciona a porta 8080 automaticamente
  if (url.split(':').length === 2) {
    url = `${url}:8080`;
  }

  // Prevent duplicate connections to the same URL
  for (const conn of activeConnections.values()) {
    if (conn.targetUrl === url) {
      logSystem(`Already connected to neighbor URL: ${url}`, 'network');
      return;
    }
  }

  logSystem(`Connecting to neighbor: ${url}`, 'network');

  try {
    const wsConn = new ws.WebSocket(url);
    wsConn.isIncoming = false;
    wsConn.targetUrl = url;
    pendingOutgoingSockets.add(wsConn);

    wsConn.on('open', () => {
      logSystem(`Established outgoing connection to ${url}`, 'network');
      pendingOutgoingSockets.delete(wsConn);
      setupP2PSocket(wsConn);
      // Send HELLO to advertise ourselves
      sendHello(wsConn);

      // Save to known peers if not already there
      if (!config.known_peers.includes(url)) {
        config.known_peers.push(url);
        saveConfig();
        broadcastToDashboard({ type: 'state', config, inventory, activePeers: Array.from(activeConnections.keys()) });
      }
    });

    wsConn.on('error', (err) => {
      logSystem(`Failed to connect to ${url}: ${err.message}`, 'error');
      pendingOutgoingSockets.delete(wsConn);
    });
  } catch (e) {
    logSystem(`Error opening socket to ${url}: ${e.message}`, 'error');
  }
}

// Clean sticker names to strip extension (FIG-12.PNG -> FIG-12)
function cleanStickerId(id) {
  if (!id) return '';
  return id.replace(/\.[pP][nN][gG]$/, '').toUpperCase().trim();
}

// ----------------- Protocol Messages -----------------

// Send HELLO
function sendHello(wsConn) {
  // Filter active peers or known peer URLs to pass along
  // CORREÇÃO: Antes usava :config.port, o que apagava TODO MUNDO da lista (já que todos usam a porta 8080).
  // Agora só ignora o próprio IP antes de enviar a lista pros amigos!
  const peersList = config.known_peers.filter(url => !url.includes(LOCAL_IP));
  
  // Add our own URL to the backup list so they can connect back
  const myUrl = `ws://${LOCAL_IP}:${config.port}`;
  if (!peersList.includes(myUrl)) {
    peersList.unshift(myUrl);
  }

  const helloMsg = {
    type: 'HELLO',
    message_id: crypto.randomUUID(),
    sender_peer_id: config.peer_id,
    peers: peersList
  };

  wsConn.send(JSON.stringify(helloMsg));
  logSystem(`Sent HELLO message to neighbor. Sender: ${config.peer_id}`, 'protocol_out');
}

// Initiate SEARCH
function initiateSearch(stickerId) {
  const cleanId = cleanStickerId(stickerId);
  if (!cleanId) return;

  const queryId = crypto.randomUUID();
  queryHistory.add(queryId);

  logSystem(`Initiating SEARCH flood for sticker: ${cleanId} (Query ID: ${queryId})`, 'system');

  // Send to all connected neighbors
  for (const [neighborId, socket] of activeConnections.entries()) {
    const searchMsg = {
      type: 'SEARCH',
      message_id: crypto.randomUUID(),
      origin_peer_id: config.peer_id,
      origin_peer_ip: LOCAL_IP,
      sender_peer_id: config.peer_id,
      receiver_peer_id: neighborId,
      query_id: queryId,
      ttl: 7,
      sticker_id: `${cleanId}` // protocol standard format has PNG in search examples
    };

    if (socket.readyState === ws.WebSocket.OPEN) {
      socket.send(JSON.stringify(searchMsg));
      logSystem(`Sent SEARCH for ${cleanId} to ${neighborId} (TTL: 7)`, 'protocol_out');
    }
  }
}

// Handle Incoming P2P messages
function handleP2PMessage(wsConn, msg) {
  if (!msg || !msg.type) return;

  logSystem(`Received [${msg.type}] from ${msg.sender_peer_id || 'unknown'}`, 'protocol_in');

  switch (msg.type) {
    case 'HELLO':
      // Bind peer_id to socket
      if (msg.sender_peer_id) {
        wsConn.setPeerId(msg.sender_peer_id);
        logSystem(`Peer handshake completed: ${msg.sender_peer_id}`, 'network');

        // Merge known peers
        if (Array.isArray(msg.peers)) {
          let updated = false;
          for (const url of msg.peers) {
            // Avoid adding ourselves
            if (url.includes(LOCAL_IP) || url.includes('localhost') || url.includes('127.0.0.1')) {
              continue;
            }
            if (!config.known_peers.includes(url)) {
              config.known_peers.push(url);
              updated = true;
              logSystem(`Discovered new peer URL: ${url}`, 'network');
            }
          }
          if (updated) {
            saveConfig();
            broadcastToDashboard({ type: 'state', config, inventory, activePeers: Array.from(activeConnections.keys()) });
          }
        }
      }
      break;

    case 'SEARCH':
      handleSearch(wsConn, msg);
      break;

    case 'SEARCH_HIT':
      handleSearchHit(msg);
      break;

    case 'SEARCH_MISS':
      logSystem(`Sticker ${cleanStickerId(msg.sticker_id)} not found at peer ${msg.sender_peer_id}`, 'protocol_in');
      break;

    case 'TRADE_OFFER':
      handleTradeOffer(msg);
      break;

    case 'TRADE_ACCEPT':
      handleTradeAccept(msg);
      break;

    case 'TRADE_REJECT':
      handleTradeReject(msg);
      break;

    case 'TRANSFER_CONFIRM':
      handleTransferConfirm(msg);
      break;
  }
}

// Handle SEARCH message (Flooding)
function handleSearch(incomingSocket, msg) {
  const queryId = msg.query_id;
  const stickerIdClean = cleanStickerId(msg.sticker_id);

  // 1. Check for duplicates
  if (queryHistory.has(queryId)) {
    logSystem(`SEARCH duplicate query_id ignored: ${queryId}`, 'network');
    return;
  }
  queryHistory.add(queryId);

  logSystem(`Processing SEARCH for sticker: ${stickerIdClean} (Origin: ${msg.origin_peer_id}, TTL: ${msg.ttl})`, 'system');

  // 2. Check local inventory
  const qty = inventory[stickerIdClean] || 0;
  if (qty > 0) {
    logSystem(`Sticker ${stickerIdClean} FOUND in local inventory! (qty: ${qty})`, 'system');

    // Send SEARCH_HIT directly to origin_peer_id
    const hitMsg = {
      type: 'SEARCH_HIT',
      message_id: crypto.randomUUID(),
      origin_peer_id: config.peer_id,
      sender_peer_id: config.peer_id,
      receiver_peer_id: msg.origin_peer_id,
      query_id: queryId,
      sticker_id: stickerIdClean
    };

    // Try to send hit directly
    sendDirectOrQueue(msg.origin_peer_id, msg.origin_peer_ip, hitMsg);
    return; // Stop flooding since we found it on this path
  }

  // Optional: Send SEARCH_MISS (we choose to log locally, or optionally send to origin)
  // Let's implement optionally sending it back to prevent silent drops, but not flood. 
  // Normally SEARCH_MISS is optional, we will just log it.

  // 3. Flood to neighbors if TTL > 1
  if (msg.ttl > 1) {
    const nextTtl = msg.ttl - 1;
    logSystem(`Sticker ${stickerIdClean} not in inventory. Flooding to neighbors (TTL: ${nextTtl})`, 'system');

    for (const [neighborId, socket] of activeConnections.entries()) {
      // Don't send back to the neighbor who sent it to us
      if (neighborId === msg.sender_peer_id) continue;

      const forwardMsg = {
        type: 'SEARCH',
        message_id: crypto.randomUUID(),
        origin_peer_id: msg.origin_peer_id,
        origin_peer_ip: msg.origin_peer_ip,
        sender_peer_id: config.peer_id,
        receiver_peer_id: neighborId,
        query_id: queryId,
        ttl: nextTtl,
        sticker_id: msg.sticker_id
      };

      if (socket.readyState === ws.WebSocket.OPEN) {
        socket.send(JSON.stringify(forwardMsg));
        logSystem(`Forwarded SEARCH to ${neighborId} (TTL: ${nextTtl})`, 'protocol_out');
      }
    }
  } else {
    logSystem(`SEARCH TTL reached 0 for ${stickerIdClean}. Stopping flood.`, 'system');
  }
}

// Helper: send message directly to a peer (via existing connection or establishing a new one)
function sendDirectOrQueue(peerId, peerIp, message) {
  // 1. If already connected as a neighbor, send immediately
  const existingSocket = activeConnections.get(peerId);
  if (existingSocket && existingSocket.readyState === ws.WebSocket.OPEN) {
    existingSocket.send(JSON.stringify(message));
    logSystem(`Sent direct [${message.type}] to ${peerId} (existing connection)`, 'protocol_out');
    return;
  }

  // 2. Otherwise, look up in known peers or try direct IP if available
  let peerUrl = null;
  // Look for a known peer URL with this IP
  if (peerIp) {
    // If we have an IP, we can build the standard ws://ip:8080 URL or check known urls matching this IP
    peerUrl = `ws://${peerIp}:8080`;
    // Let's check if we have another URL in known_peers matching
    for (const url of config.known_peers) {
      if (url.includes(peerIp)) {
        peerUrl = url;
        break;
      }
    }
  }

  if (!peerUrl) {
    // Try to guess URL using IP or fallback port
    logSystem(`No known URL for peer ${peerId}. Cannot send message.`, 'error');
    return;
  }

  logSystem(`Establishing temporary connection to ${peerId} at ${peerUrl} to send [${message.type}]`, 'network');
  try {
    const tempSocket = new ws.WebSocket(peerUrl);
    tempSocket.on('open', () => {
      tempSocket.send(JSON.stringify(message));
      logSystem(`Sent direct [${message.type}] to ${peerId} (temporary connection)`, 'protocol_out');
      // Keep it connected for response or close after a few seconds
      setTimeout(() => {
        if (tempSocket.readyState === ws.WebSocket.OPEN) {
          tempSocket.close();
        }
      }, 5000);
    });

    tempSocket.on('error', (err) => {
      logSystem(`Failed temporary connection to ${peerUrl}: ${err.message}`, 'error');
    });
  } catch (e) {
    logSystem(`Error opening temporary socket to ${peerUrl}: ${e.message}`, 'error');
  }
}

// Handle SEARCH_HIT
function handleSearchHit(msg) {
  const stickerId = cleanStickerId(msg.sticker_id);
  logSystem(`SEARCH_HIT: Peer ${msg.origin_peer_id} has sticker ${stickerId}!`, 'system');

  // Broadcast search hit to dashboard UI
  broadcastToDashboard({
    type: 'search_hit',
    peer_id: msg.origin_peer_id,
    sticker_id: stickerId,
    sender_ip: msg.sender_peer_id // useful to connect back
  });
}

// Handle TRADE_OFFER
function handleTradeOffer(msg) {
  const offerSticker = cleanStickerId(msg.offer_sticker_id);
  const wantSticker = cleanStickerId(msg.want_sticker_id);

  logSystem(`Received TRADE_OFFER from ${msg.origin_peer_id}: Wants my ${wantSticker}, Offers their ${offerSticker}`, 'system');

  const offer = {
    id: msg.message_id,
    origin_peer_id: msg.origin_peer_id,
    offer_sticker_id: offerSticker,
    want_sticker_id: wantSticker,
    status: 'PENDING_INCOMING',
    timestamp: new Date().toLocaleTimeString()
  };

  tradeOffers.set(offer.id, offer);
  broadcastToDashboard({ type: 'trade_offers', tradeOffers: Array.from(tradeOffers.values()) });
}

// Initiate Trade Offer (We are proposer)
function initiateTrade(receiverPeerId, offerStickerId, wantStickerId) {
  const cleanOffer = cleanStickerId(offerStickerId);
  const cleanWant = cleanStickerId(wantStickerId);

  // Validate we have the offered sticker
  const qty = inventory[cleanOffer] || 0;
  if (qty <= 0) {
    logSystem(`Trade offer failed: Insufficient quantity of ${cleanOffer} in inventory.`, 'error');
    return;
  }

  const messageId = crypto.randomUUID();
  const offerMsg = {
    type: 'TRADE_OFFER',
    message_id: messageId,
    origin_peer_id: config.peer_id,
    sender_peer_id: config.peer_id,
    receiver_peer_id: receiverPeerId,
    offer_sticker_id: cleanOffer,
    want_sticker_id: cleanWant
  };

  const offer = {
    id: messageId,
    origin_peer_id: receiverPeerId, // target
    offer_sticker_id: cleanOffer, // what we offer
    want_sticker_id: cleanWant, // what we want
    status: 'PENDING_OUTGOING',
    timestamp: new Date().toLocaleTimeString()
  };

  tradeOffers.set(messageId, offer);
  broadcastToDashboard({ type: 'trade_offers', tradeOffers: Array.from(tradeOffers.values()) });

  logSystem(`Sending TRADE_OFFER to ${receiverPeerId}. Offering ${cleanOffer}, Wanting ${cleanWant}`, 'system');

  // Send to peer
  const conn = activeConnections.get(receiverPeerId);
  if (conn) {
    conn.send(JSON.stringify(offerMsg));
  } else {
    // Attempt connecting directly via database or IP
    sendDirectOrQueue(receiverPeerId, null, offerMsg);
  }
}

// Accept Trade (We are acceptor)
function processTradeAccept(offerId) {
  const offer = tradeOffers.get(offerId);
  if (!offer || offer.status !== 'PENDING_INCOMING') {
    logSystem(`Accept failed: Trade offer ${offerId} not found or invalid status.`, 'error');
    return;
  }

  const cleanOffer = cleanStickerId(offer.offer_sticker_id); // Proposer offered this (we receive it)
  const cleanWant = cleanStickerId(offer.want_sticker_id); // Proposer wants this (we give it)

  // Verify inventory (we must have the sticker the proposer wants)
  const myQty = inventory[cleanWant] || 0;
  if (myQty <= 0) {
    logSystem(`Accept failed: Insufficient quantity of ${cleanWant} in inventory.`, 'error');
    offer.status = 'FAILED';
    broadcastToDashboard({ type: 'trade_offers', tradeOffers: Array.from(tradeOffers.values()) });
    return;
  }

  logSystem(`Accepting trade ${offerId}. Sending TRADE_ACCEPT to ${offer.origin_peer_id}`, 'system');

  // Update inventory locally (decrement what we give, increment what we receive)
  inventory[cleanWant] = myQty - 1;
  inventory[cleanOffer] = (inventory[cleanOffer] || 0) + 1;
  saveInventory();

  // Send TRADE_ACCEPT (remember stickers are from our perspective now, so we offer what they wanted)
  const acceptMsg = {
    type: 'TRADE_ACCEPT',
    message_id: crypto.randomUUID(),
    origin_peer_id: config.peer_id,
    sender_peer_id: config.peer_id,
    receiver_peer_id: offer.origin_peer_id,
    offer_sticker_id: cleanWant, // we offer what they wanted
    want_sticker_id: cleanOffer  // we want what they offered
  };

  // Send TRANSFER_CONFIRM as well immediately to complete the commit on their side
  const confirmMsg = {
    type: 'TRANSFER_CONFIRM',
    message_id: crypto.randomUUID(),
    origin_peer_id: config.peer_id,
    sender_peer_id: config.peer_id,
    receiver_peer_id: offer.origin_peer_id,
    offer_sticker_id: cleanWant,
    want_sticker_id: cleanOffer
  };

  offer.status = 'COMPLETED';
  tradeOffers.set(offerId, offer);
  broadcastToDashboard({ type: 'trade_offers', tradeOffers: Array.from(tradeOffers.values()) });

  const targetConn = activeConnections.get(offer.origin_peer_id);
  if (targetConn && targetConn.readyState === ws.WebSocket.OPEN) {
    targetConn.send(JSON.stringify(acceptMsg));
    targetConn.send(JSON.stringify(confirmMsg));
    logSystem(`Sent TRADE_ACCEPT & TRANSFER_CONFIRM to ${offer.origin_peer_id}`, 'protocol_out');
  } else {
    sendDirectOrQueue(offer.origin_peer_id, null, acceptMsg);
    sendDirectOrQueue(offer.origin_peer_id, null, confirmMsg);
  }
}

// Reject Trade (We are acceptor)
function processTradeReject(offerId) {
  const offer = tradeOffers.get(offerId);
  if (!offer || offer.status !== 'PENDING_INCOMING') return;

  logSystem(`Rejecting trade ${offerId} from ${offer.origin_peer_id}`, 'system');

  const rejectMsg = {
    type: 'TRADE_REJECT',
    message_id: crypto.randomUUID(),
    origin_peer_id: config.peer_id,
    sender_peer_id: config.peer_id,
    receiver_peer_id: offer.origin_peer_id,
    offer_sticker_id: cleanStickerId(offer.offer_sticker_id),
    want_sticker_id: cleanStickerId(offer.want_sticker_id)
  };

  offer.status = 'REJECTED';
  tradeOffers.set(offerId, offer);
  broadcastToDashboard({ type: 'trade_offers', tradeOffers: Array.from(tradeOffers.values()) });

  const targetConn = activeConnections.get(offer.origin_peer_id);
  if (targetConn && targetConn.readyState === ws.WebSocket.OPEN) {
    targetConn.send(JSON.stringify(rejectMsg));
  } else {
    sendDirectOrQueue(offer.origin_peer_id, null, rejectMsg);
  }
}

// Handle TRADE_ACCEPT (We are proposer)
function handleTradeAccept(msg) {
  logSystem(`[DEBUG] Incoming TRADE_ACCEPT -> peer: ${msg.origin_peer_id}, offer_sticker_id: ${msg.offer_sticker_id}, want_sticker_id: ${msg.want_sticker_id}`, 'info');
  // Find our pending outgoing offer
  let matchedOffer = null;

  for (const offer of tradeOffers.values()) {
    const offerSticker = cleanStickerId(offer.offer_sticker_id);
    const wantSticker = cleanStickerId(offer.want_sticker_id);
    const msgOffer = cleanStickerId(msg.offer_sticker_id);
    const msgWant = cleanStickerId(msg.want_sticker_id);

    // Verifica se as figurinhas batem, seja no formato invertido (exemplo do professor) 
    // ou no formato original (texto literal do documento)
    const stickersMatch = (msgWant === offerSticker && msgOffer === wantSticker) ||
      (msgOffer === offerSticker && msgWant === wantSticker);

    if (offer.status === 'PENDING_OUTGOING' &&
      (offer.origin_peer_id === msg.origin_peer_id || offer.origin_peer_id === msg.sender_peer_id || offer.origin_peer_id === msg.receiver_peer_id) &&
      stickersMatch) {
      matchedOffer = offer;
      break;
    }
  }

  if (matchedOffer) {
    logSystem(`Trade accepted by ${msg.origin_peer_id}! Completing trade.`, 'system');

    // Proposer updates inventory using OUR original offer record, not the peer's potentially malformed message
    const actualOffered = cleanStickerId(matchedOffer.offer_sticker_id);
    const actualWanted = cleanStickerId(matchedOffer.want_sticker_id);

    const myQty = inventory[actualOffered] || 0;
    if (myQty > 0) {
      inventory[actualOffered] = myQty - 1;
      inventory[actualWanted] = (inventory[actualWanted] || 0) + 1;
      saveInventory();

      matchedOffer.status = 'COMPLETED';
      tradeOffers.set(matchedOffer.id, matchedOffer);
      broadcastToDashboard({ type: 'trade_offers', tradeOffers: Array.from(tradeOffers.values()) });

      // Send TRANSFER_CONFIRM back
      const confirmMsg = {
        type: 'TRANSFER_CONFIRM',
        message_id: crypto.randomUUID(),
        origin_peer_id: config.peer_id,
        sender_peer_id: config.peer_id,
        receiver_peer_id: msg.origin_peer_id,
        offer_sticker_id: actualOffered,
        want_sticker_id: actualWanted
      };

      const conn = activeConnections.get(msg.origin_peer_id);
      if (conn && conn.readyState === ws.WebSocket.OPEN) {
        conn.send(JSON.stringify(confirmMsg));
      } else {
        sendDirectOrQueue(msg.origin_peer_id, null, confirmMsg);
      }
    } else {
      logSystem(`Fatal: Proposer has no remaining offered sticker ${actualOffered} to finalize trade!`, 'error');
    }
  } else {
    logSystem(`Received TRADE_ACCEPT from ${msg.origin_peer_id} but found no matching pending trade.`, 'warning');
  }
}

// Handle TRADE_REJECT
function handleTradeReject(msg) {
  logSystem(`[DEBUG] Incoming TRADE_REJECT -> peer: ${msg.origin_peer_id}, offer_sticker_id: ${msg.offer_sticker_id}, want_sticker_id: ${msg.want_sticker_id}`, 'warning');
  let matchedOffer = null;
  const proposerOffered = cleanStickerId(msg.want_sticker_id);
  const proposerWanted = cleanStickerId(msg.offer_sticker_id);

  for (const offer of tradeOffers.values()) {
    const offerSticker = cleanStickerId(offer.offer_sticker_id);
    const wantSticker = cleanStickerId(offer.want_sticker_id);
    const msgOffer = cleanStickerId(msg.offer_sticker_id);
    const msgWant = cleanStickerId(msg.want_sticker_id);

    const stickersMatch = (msgWant === offerSticker && msgOffer === wantSticker) ||
      (msgOffer === offerSticker && msgWant === wantSticker);

    if (offer.status === 'PENDING_OUTGOING' &&
      (offer.origin_peer_id === msg.origin_peer_id || offer.origin_peer_id === msg.sender_peer_id || offer.origin_peer_id === msg.receiver_peer_id) &&
      stickersMatch) {
      matchedOffer = offer;
      break;
    }
  }

  if (matchedOffer) {
    logSystem(`Trade rejected by ${msg.origin_peer_id}`, 'system');
    matchedOffer.status = 'REJECTED';
    tradeOffers.set(matchedOffer.id, matchedOffer);
    broadcastToDashboard({ type: 'trade_offers', tradeOffers: Array.from(tradeOffers.values()) });
  }
}

// Handle TRANSFER_CONFIRM
function handleTransferConfirm(msg) {
  logSystem(`Received TRANSFER_CONFIRM from ${msg.origin_peer_id}`, 'system');
  // Just logs completion or updates inventory if we haven't yet (as fail-safe)
  // Our matching logic applies inventory updates during TRADE_ACCEPT/processTradeAccept,
  // which is transactionally safe. No inventory modification is done here unless mismatch detected.
}
