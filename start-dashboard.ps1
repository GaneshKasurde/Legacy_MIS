Write-Host "Starting Express server (port 3001)..." -ForegroundColor Green
$exp = Start-Process -WindowStyle Hidden -FilePath "node" -ArgumentList "server/index.mjs" -PassThru
Start-Sleep 3

Write-Host "Starting Next.js dashboard (port 3002)..." -ForegroundColor Green
$next = Start-Process -WindowStyle Hidden -FilePath "npx" -ArgumentList "next dev -p 3002" -WorkingDirectory "dashboard" -PassThru

Write-Host "`nDashboard: http://localhost:3002" -ForegroundColor Cyan
Write-Host "Old Dashboard: http://localhost:3001" -ForegroundColor Cyan
Write-Host "`nPress Ctrl+C to stop both servers`n"

# Wait for either process to exit
$exp | Wait-Process
