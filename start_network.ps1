# PowerShell Script to Launch 3-Node local P2P network
# Configures independent state files to avoid directory conflicts and launches them in separate console windows.

Write-Host "Initializing P2P network environment..." -ForegroundColor Cyan

$root = $PSScriptRoot
if (!$root) { $root = Get-Location }

# Function to setup node environment
function Setup-Node([string]$dirName, [string]$peerId, [int]$port, [string]$stickerId) {
    $dirPath = Join-Path $root $dirName
    if (!(Test-Path $dirPath)) {
        New-Item -ItemType Directory $dirPath | Out-Null
    }
    
    # Copy code and assets
    Copy-Item (Join-Path $root "server.js") (Join-Path $dirPath "server.js") -Force
    
    $publicDest = Join-Path $dirPath "public"
    if (!(Test-Path $publicDest)) {
        New-Item -ItemType Directory $publicDest | Out-Null
    }
    Copy-Item (Join-Path $root "public\*") $publicDest -Recurse -Force
    
    # Write node specific config.json
    # Connect them: Node 1 <-> Node 2 <-> Node 3
    $known = @()
    if ($peerId -eq "ALUNO-01") {
        $known = @("ws://127.0.0.1:8081")
    } elseif ($peerId -eq "ALUNO-02") {
        $known = @("ws://127.0.0.1:8080", "ws://127.0.0.1:8082")
    } elseif ($peerId -eq "ALUNO-03") {
        $known = @("ws://127.0.0.1:8081")
    }
    
    $configObj = @{
        peer_id = $peerId
        port = $port
        own_sticker_id = $stickerId
        known_peers = $known
    }
    $configJson = $configObj | ConvertTo-Json
    Set-Content (Join-Path $dirPath "config.json") $configJson -Force
    
    # Write inventory
    $invObj = @{}
    $invObj[$stickerId] = 28
    $invJson = $invObj | ConvertTo-Json
    Set-Content (Join-Path $dirPath "inventory.json") $invJson -Force
}

Write-Host "Copying files to sandboxes..." -ForegroundColor Gray
Setup-Node "node1" "ALUNO-01" 8080 "FIG-01"
Setup-Node "node2" "ALUNO-02" 8081 "FIG-02"
Setup-Node "node3" "ALUNO-03" 8082 "FIG-03"

Write-Host "Launching P2P nodes..." -ForegroundColor Green

# Start each server in a separate terminal window
Start-Process powershell -ArgumentList "-NoExit", "-Command", "cd '$root\node1'; node server.js" -WindowStyle Normal
Start-Process powershell -ArgumentList "-NoExit", "-Command", "cd '$root\node2'; node server.js" -WindowStyle Normal
Start-Process powershell -ArgumentList "-NoExit", "-Command", "cd '$root\node3'; node server.js" -WindowStyle Normal

Write-Host "Success! Sandboxes initialized." -ForegroundColor Green
Write-Host "Nodes should open shortly in separate PowerShell terminals." -ForegroundColor Gray
Write-Host "Addresses to control them:" -ForegroundColor Cyan
Write-Host " - Node 1: http://localhost:8080 (ALUNO-01, owns 28 x FIG-01)"
Write-Host " - Node 2: http://localhost:8081 (ALUNO-02, owns 28 x FIG-02)"
Write-Host " - Node 3: http://localhost:8082 (ALUNO-03, owns 28 x FIG-03)"
Write-Host "Press any key to close this launcher..." -ForegroundColor Gray
