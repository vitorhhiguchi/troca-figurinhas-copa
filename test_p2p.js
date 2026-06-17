// -------------------------------------------------------------
// Automated P2P Protocol Integration Test
// Spawns two server instances on test ports and tests HELLO,
// SEARCH, SEARCH_HIT, and TRADE protocol flows.
// -------------------------------------------------------------

const { spawn } = require('child_process');
const ws = require('ws');
const fs = require('fs');
const path = require('path');

const PORT_A = 9000;
const PORT_B = 9001;

let serverA = null;
let serverB = null;

// Clean up old state files
try {
  fs.unlinkSync(path.join(__dirname, 'config.json'));
  fs.unlinkSync(path.join(__dirname, 'inventory.json'));
} catch (e) {}

console.log("Starting integration test...");

function startServer(port, peerId, stickerId) {
  return new Promise((resolve) => {
    // Run server.js passing CLI args
    const proc = spawn('node', [
      'server.js',
      '--port', port.toString(),
      '--peer', peerId,
      '--sticker', stickerId
    ], {
      cwd: __dirname,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let buffer = '';
    proc.stdout.on('data', (data) => {
      const text = data.toString();
      buffer += text;
      // Wait for server to start logging that it started
      if (buffer.includes('Server started on')) {
        resolve({ proc, ready: true });
      }
    });

    proc.stderr.on('data', (data) => {
      console.error(`[Server ${peerId} Error]`, data.toString());
    });
  });
}

async function runTest() {
  try {
    // 1. Start Node A and Node B
    console.log(`Starting Node A on port ${PORT_A} (ALUNO-A)...`);
    const sA = await startServer(PORT_A, 'ALUNO-A', 'FIG-A');
    serverA = sA.proc;
    console.log("Node A started.");

    console.log(`Starting Node B on port ${PORT_B} (ALUNO-B)...`);
    // Before starting Node B, delete configuration that might have been saved by Node A
    try {
      fs.unlinkSync(path.join(__dirname, 'config.json'));
      fs.unlinkSync(path.join(__dirname, 'inventory.json'));
    } catch (e) {}
    
    const sB = await startServer(PORT_B, 'ALUNO-B', 'FIG-B');
    serverB = sB.proc;
    console.log("Node B started.");

    // 2. Connect Dashboard Client to Node A to control it and monitor events
    console.log("Connecting controller socket to Node A...");
    const controlA = new ws.WebSocket(`ws://127.0.0.1:${PORT_A}/control`);

    let nodeAState = null;
    let receivedSearchHit = false;
    let tradeCompleted = false;

    controlA.on('open', () => {
      console.log("Controller connected to Node A. Adding Node B as neighbor...");
      // Connect Node A to Node B
      controlA.send(JSON.stringify({
        command: 'add_neighbor',
        url: `ws://127.0.0.1:${PORT_B}`
      }));
    });

    controlA.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      
      if (msg.type === 'state') {
        nodeAState = msg;
        // Check if neighbor was added
        if (msg.activePeers && msg.activePeers.includes('ALUNO-B')) {
          console.log("✔ Connection established with neighbor ALUNO-B.");
          
          // Trigger search for FIG-B from Node A
          console.log("Triggering SEARCH for FIG-B from Node A...");
          controlA.send(JSON.stringify({
            command: 'search_sticker',
            sticker_id: 'FIG-B'
          }));
        }
      }

      if (msg.type === 'active_peers') {
        if (msg.activePeers.includes('ALUNO-B') && !receivedSearchHit) {
          console.log("✔ Neighbor ALUNO-B registered in active peers list.");
        }
      }

      if (msg.type === 'search_hit') {
        console.log(`✔ Received SEARCH_HIT: peer ${msg.peer_id} has sticker ${msg.sticker_id}!`);
        receivedSearchHit = true;
        
        // Initiate trade: Offer FIG-A, want FIG-B
        console.log("Sending TRADE_OFFER to Node B...");
        controlA.send(JSON.stringify({
          command: 'create_trade',
          receiver_peer_id: 'ALUNO-B',
          offer_sticker_id: 'FIG-A',
          want_sticker_id: 'FIG-B'
        }));
      }

      if (msg.type === 'trade_offers') {
        const offer = msg.tradeOffers.find(o => o.origin_peer_id === 'ALUNO-B' || o.origin_peer_id === 'ALUNO-A');
        if (offer) {
          console.log(`Trade Status Update: ${offer.status}`);
          if (offer.status === 'COMPLETED') {
            tradeCompleted = true;
          }
        }
      }

      if (msg.type === 'log') {
        // Log protocol flow
        if (msg.log.level === 'protocol_in' || msg.log.level === 'protocol_out') {
          console.log(`  [P2P LOG] ${msg.log.message}`);
        }
      }
    });

    // Connect Dashboard Client to Node B to auto-accept trade
    console.log("Connecting controller socket to Node B...");
    const controlB = new ws.WebSocket(`ws://127.0.0.1:${PORT_B}/control`);
    
    controlB.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'trade_offers') {
        const incomingOffer = msg.tradeOffers.find(o => o.status === 'PENDING_INCOMING');
        if (incomingOffer) {
          console.log("Node B received trade offer. Accepting trade...");
          controlB.send(JSON.stringify({
            command: 'accept_trade',
            offer_id: incomingOffer.id
          }));
        }
      }
    });

    // Wait and evaluate results
    await new Promise((resolve, reject) => {
      let ticks = 0;
      const interval = setInterval(() => {
        ticks++;
        if (tradeCompleted) {
          clearInterval(interval);
          resolve();
        }
        if (ticks > 40) { // 20 seconds timeout
          clearInterval(interval);
          reject(new Error("Test timed out waiting for trade completion."));
        }
      }, 500);
    });

    // Close connections
    controlA.close();
    controlB.close();

    console.log("\nVerifying final inventories...");
    const invA = JSON.parse(fs.readFileSync(path.join(__dirname, 'node_modules', '..', 'inventory.json'), 'utf8'));
    console.log("Node A Inventory (should be FIG-A: 27, FIG-B: 1):", invA);

    if (invA['FIG-A'] === 27 && invA['FIG-B'] === 1) {
      console.log("✔ Node A inventory validated successfully!");
    } else {
      throw new Error(`Inventory verification failed for Node A: ${JSON.stringify(invA)}`);
    }

    console.log("\nTEST COMPLETED SUCCESSFULLY!");
    cleanup();
    process.exit(0);

  } catch (err) {
    console.error("\nTEST FAILED:", err.message);
    cleanup();
    process.exit(1);
  }
}

function cleanup() {
  console.log("Cleaning up servers...");
  if (serverA) serverA.kill();
  if (serverB) serverB.kill();
  
  // Clean files
  try {
    fs.unlinkSync(path.join(__dirname, 'config.json'));
    fs.unlinkSync(path.join(__dirname, 'inventory.json'));
  } catch (e) {}
}

runTest();
