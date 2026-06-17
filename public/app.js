// -------------------------------------------------------------
// P2P Figurinhas App Logic
// Frontend control script via WebSocket connection to backend
// -------------------------------------------------------------

let socket = null;
let currentConfig = {};
let currentInventory = {};
let searchHits = [];

// Connect to the controller WebSocket on the server
function connect() {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const controlUrl = `${protocol}//${window.location.host}/control`;
  
  appendLocalLog("System", `Connecting to control server: ${controlUrl}`, 'info');

  socket = new WebSocket(controlUrl);

  socket.onopen = () => {
    appendLocalLog("System", "Connected to control server", "info");
  };

  socket.onmessage = (event) => {
    try {
      const data = JSON.parse(event.data);
      handleServerMessage(data);
    } catch (e) {
      console.error("Error reading socket message", e);
    }
  };

  socket.onclose = () => {
    appendLocalLog("System", "Disconnected from control server. Reconnecting in 3 seconds...", "error");
    setTimeout(connect, 3000);
  };

  socket.onerror = (err) => {
    console.error("Socket error", err);
  };
}

function handleServerMessage(data) {
  switch (data.type) {
    case 'state':
      currentConfig = data.config;
      currentInventory = data.inventory;
      
      // Update displays
      document.getElementById('node-id-display').textContent = currentConfig.peer_id;
      document.getElementById('port-display').textContent = currentConfig.port;
      document.getElementById('ip-display').textContent = data.localIp || '127.0.0.1';
      
      // Update form values if they aren't focused
      if (document.activeElement !== document.getElementById('peer-id-input')) {
        document.getElementById('peer-id-input').value = currentConfig.peer_id;
      }
      if (document.activeElement !== document.getElementById('sticker-id-input')) {
        document.getElementById('sticker-id-input').value = currentConfig.own_sticker_id;
      }

      renderInventory();
      renderPeers(data.activePeers, currentConfig.known_peers);
      
      if (data.tradeOffers) {
        renderTradeOffers(data.tradeOffers);
      }
      if (data.systemLogs) {
        document.getElementById('console-logs').innerHTML = '';
        data.systemLogs.forEach(entry => appendServerLog(entry));
      }
      break;

    case 'inventory':
      currentInventory = data.inventory;
      renderInventory();
      break;

    case 'active_peers':
      renderPeers(data.activePeers, currentConfig.known_peers);
      break;

    case 'log':
      appendServerLog(data.log);
      break;

    case 'search_hit':
      addSearchHit(data);
      break;

    case 'trade_offers':
      renderTradeOffers(data.tradeOffers);
      break;
  }
}

// ----------------- UI Render Functions -----------------

function renderInventory() {
  const grid = document.getElementById('inventory-grid');
  grid.innerHTML = '';

  const selectOffer = document.getElementById('trade-offer-sticker');
  const prevSelectedValue = selectOffer.value;
  selectOffer.innerHTML = '';

  let totalStickers = 0;
  
  const sortedStickers = Object.keys(currentInventory).sort();

  sortedStickers.forEach(stickerId => {
    const qty = currentInventory[stickerId];
    if (qty <= 0) return;

    totalStickers += qty;

    // Add to trade select options
    const opt = document.createElement('option');
    opt.value = stickerId;
    opt.textContent = `${stickerId} (${qty} available)`;
    selectOffer.appendChild(opt);

    // Create sticker card
    const isOwner = stickerId.toUpperCase() === currentConfig.own_sticker_id?.toUpperCase();
    const card = document.createElement('div');
    card.className = `sticker-card ${isOwner ? 'is-owner' : ''}`;
    
    card.innerHTML = `
      <div class="sticker-preview">
        <img src="https://raw.githubusercontent.com/rgcoelho01/album/main/docs/images/${stickerId}.png" alt="${stickerId}" onerror="this.src='/stickers/${stickerId}'">
      </div>
      <div class="sticker-id">${stickerId}</div>
      <div class="sticker-count">${qty} units</div>
    `;

    grid.appendChild(card);
  });

  // Restore previous select option if it still exists
  if (prevSelectedValue && selectOffer.querySelector(`option[value="${prevSelectedValue}"]`)) {
    selectOffer.value = prevSelectedValue;
  }

  document.getElementById('inventory-summary').textContent = `${totalStickers} Stickers Total`;
}

function renderPeers(activePeers, knownPeers) {
  // Update neighbor counter badge
  document.getElementById('neighbors-count').textContent = `${activePeers.length} active`;
  
  // Render active neighbor list
  const activeList = document.getElementById('active-neighbors-list');
  activeList.innerHTML = '';
  
  if (activePeers.length === 0) {
    activeList.innerHTML = `<li style="color: var(--text-muted); font-style: italic;">No active neighbors connected</li>`;
  } else {
    activePeers.forEach(peerId => {
      const li = document.createElement('li');
      li.innerHTML = `
        <span>🟢 ${peerId}</span>
        <button class="disconnect-btn" title="Disconnect Peer" onclick="disconnectNeighbor('${peerId}')">×</button>
      `;
      activeList.appendChild(li);
    });
  }

  // Render known peer URLs (discovery backup)
  const knownList = document.getElementById('known-peers-list');
  knownList.innerHTML = '';
  
  // Filter out peers we are already connected to
  const unconnectedKnown = knownPeers.filter(url => {
    // Basic filter out if port/local match matches current active connections or local server
    return !url.includes(`:${currentConfig.port}`);
  });

  if (unconnectedKnown.length === 0) {
    knownList.innerHTML = `<li style="color: var(--text-muted); font-style: italic;">No other known peers</li>`;
  } else {
    unconnectedKnown.forEach(url => {
      const li = document.createElement('li');
      li.innerHTML = `
        <span class="url-text" title="${url}">${url.replace('ws://', '')}</span>
        <button class="connect-btn" onclick="connectToNeighbor('${url}')">Connect</button>
      `;
      knownList.appendChild(li);
    });
  }
}

function renderTradeOffers(tradeOffers) {
  const container = document.getElementById('pending-offers-list');
  container.innerHTML = '';

  if (tradeOffers.length === 0) {
    container.innerHTML = `<p style="color: var(--text-muted); text-align: center; font-style: italic; padding: 1rem 0;">No trade offers</p>`;
    return;
  }

  // Sort: pending first, then by timestamp (newest first)
  const sortedOffers = [...tradeOffers].sort((a, b) => {
    const aPending = a.status.startsWith('PENDING');
    const bPending = b.status.startsWith('PENDING');
    if (aPending && !bPending) return -1;
    if (!aPending && bPending) return 1;
    return 0; // maintain timestamp
  });

  sortedOffers.forEach(offer => {
    const card = document.createElement('div');
    card.className = 'offer-card';

    const isIncoming = offer.status === 'PENDING_INCOMING';
    const statusText = offer.status.replace('_', ' ');

    let actionsHtml = '';
    if (isIncoming) {
      actionsHtml = `
        <div class="offer-actions">
          <button class="btn btn-sm btn-accent" onclick="acceptTrade('${offer.id}')">Accept</button>
          <button class="btn btn-sm btn-accent" style="color: var(--accent-red); border-color: rgba(255,56,96,0.3)" onclick="rejectTrade('${offer.id}')">Reject</button>
        </div>
      `;
    }

    card.innerHTML = `
      <div class="offer-header">
        <span class="offer-time">${offer.timestamp}</span>
        <span class="offer-status-badge ${offer.status.toLowerCase()}">${statusText}</span>
      </div>
      <div class="offer-details">
        <div class="offer-item">
          <span class="label">${isIncoming ? 'THEY GIVE' : 'YOU GIVE'}</span>
          <span class="val">${offer.offer_sticker_id}</span>
        </div>
        <div class="offer-direction-arrow">⇄</div>
        <div class="offer-item">
          <span class="label">${isIncoming ? 'THEY WANT' : 'YOU WANT'}</span>
          <span class="val">${offer.want_sticker_id}</span>
        </div>
      </div>
      <div style="font-size: 0.75rem; color: var(--text-secondary);">
        Peer: <strong>${offer.origin_peer_id}</strong>
      </div>
      ${actionsHtml}
    `;

    container.appendChild(card);
  });
}

function addSearchHit(data) {
  // Prevent duplicate visual hit entries
  const exists = searchHits.some(h => h.peer_id === data.peer_id && h.sticker_id === data.sticker_id);
  if (exists) return;

  searchHits.push(data);

  const container = document.getElementById('search-hits-container');
  
  // Remove placeholder if present
  const placeholder = container.querySelector('.placeholder-text');
  if (placeholder) placeholder.remove();

  const hitCard = document.createElement('div');
  hitCard.className = 'search-hit-card';
  hitCard.innerHTML = `
    <div class="search-hit-details">
      <h4>🎯 Found ${data.sticker_id}</h4>
      <p>Owned by peer: <strong>${data.peer_id}</strong></p>
    </div>
    <button class="btn btn-sm btn-accent" onclick="prepareTrade('${data.peer_id}', '${data.sticker_id}')">Propose Trade</button>
  `;

  container.appendChild(hitCard);
}

function prepareTrade(peerId, stickerId) {
  // Pre-fill the trade panel with search hit info
  document.getElementById('trade-peer-input').value = peerId;
  document.getElementById('trade-want-sticker').value = stickerId;
  
  // Smooth scroll to trade proposal form
  document.querySelector('.trade-creator').scrollIntoView({ behavior: 'smooth' });
}

// ----------------- Terminal Log Functions -----------------

function appendServerLog(entry) {
  const container = document.getElementById('console-logs');
  const line = document.createElement('div');
  line.className = 'console-line';
  
  // Style the level appropriately
  const levelClass = `console-level-${entry.level.toLowerCase()}`;

  line.innerHTML = `
    <span class="console-time">[${entry.timestamp}]</span>
    <span class="${levelClass}">[${entry.level.toUpperCase()}]</span>
    <span class="console-text">${escapeHtml(entry.message)}</span>
  `;

  container.appendChild(line);
  container.scrollTop = container.scrollHeight;
}

function appendLocalLog(system, message, level = 'info') {
  appendServerLog({
    timestamp: new Date().toLocaleTimeString(),
    message,
    level
  });
}

function escapeHtml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

// ----------------- Action Command Dispatchers -----------------

// Send commands back to local node server over WS control connection
function sendCommand(cmdObj) {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(cmdObj));
  } else {
    appendLocalLog("System", "Cannot execute action: control socket is offline.", "error");
  }
}

window.disconnectNeighbor = function(peerId) {
  sendCommand({ command: 'disconnect_neighbor', peer_id: peerId });
};

window.connectToNeighbor = function(url) {
  sendCommand({ command: 'add_neighbor', url: url });
};

window.acceptTrade = function(offerId) {
  sendCommand({ command: 'accept_trade', offer_id: offerId });
};

window.rejectTrade = function(offerId) {
  sendCommand({ command: 'reject_trade', offer_id: offerId });
};

// ----------------- DOM Event Listeners -----------------

document.addEventListener('DOMContentLoaded', () => {
  connect();

  // Save config button
  document.getElementById('save-config-btn').addEventListener('click', () => {
    const peerId = document.getElementById('peer-id-input').value.trim();
    const ownSticker = document.getElementById('sticker-id-input').value.trim();
    if (!peerId || !ownSticker) return;

    sendCommand({
      command: 'update_config',
      peer_id: peerId.toUpperCase(),
      own_sticker_id: ownSticker.toUpperCase()
    });
  });

  // Add neighbor button
  document.getElementById('add-neighbor-btn').addEventListener('click', () => {
    const input = document.getElementById('neighbor-url-input');
    const url = input.value.trim();
    if (!url) return;

    sendCommand({ command: 'add_neighbor', url });
    input.value = '';
  });

  // Search sticker button
  document.getElementById('search-sticker-btn').addEventListener('click', () => {
    const input = document.getElementById('search-sticker-input');
    const stickerId = input.value.trim();
    if (!stickerId) return;

    // Reset hits
    searchHits = [];
    document.getElementById('search-hits-container').innerHTML = '';

    sendCommand({ command: 'search_sticker', sticker_id: stickerId.toUpperCase() });
  });

  // Propose trade button
  document.getElementById('propose-trade-btn').addEventListener('click', () => {
    const peerId = document.getElementById('trade-peer-input').value.trim();
    const offerSticker = document.getElementById('trade-offer-sticker').value;
    const wantSticker = document.getElementById('trade-want-sticker').value.trim();

    if (!peerId || !offerSticker || !wantSticker) {
      appendLocalLog("System", "All fields are required to propose a trade.", "warning");
      return;
    }

    sendCommand({
      command: 'create_trade',
      receiver_peer_id: peerId.toUpperCase(),
      offer_sticker_id: offerSticker.toUpperCase(),
      want_sticker_id: wantSticker.toUpperCase()
    });

    document.getElementById('trade-peer-input').value = '';
    document.getElementById('trade-want-sticker').value = '';
  });

  // Clear logs button
  document.getElementById('clear-logs-btn').addEventListener('click', () => {
    document.getElementById('console-logs').innerHTML = '';
  });
});
