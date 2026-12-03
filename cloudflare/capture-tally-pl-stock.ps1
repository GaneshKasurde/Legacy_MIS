param(
    [string]$Company = 'LEGACY AUTOMOTIVE',
    [string]$HostName = 'localhost',
    [int]$Port = 9000,
    [string]$From = '2025-04-01',
    [string]$To = '2026-10-30',
    [string]$Output = (Join-Path $PSScriptRoot '.migration\access-v2-sync\tally-pl-stock.json')
)

$ErrorActionPreference = 'Stop'
$rows = @()
$cursor = [datetime]::ParseExact($From, 'yyyy-MM-dd', $null)
$end = [datetime]::ParseExact($To, 'yyyy-MM-dd', $null)
$escapedCompany = [System.Security.SecurityElement]::Escape($Company)

while ($cursor -le $end) {
    $startDate = $cursor.ToString('yyyy-MM-dd')
    $monthEnd = (Get-Date -Year $cursor.Year -Month $cursor.Month -Day 1).Date.AddMonths(1).AddDays(-1)
    if ($monthEnd -gt $end) { $monthEnd = $end }
    $endDate = $monthEnd.ToString('yyyy-MM-dd')
    $xml = '<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Data</TYPE><ID>Profit and Loss</ID></HEADER><BODY><DESC><STATICVARIABLES><SVCURRENTCOMPANY>' + $escapedCompany + '</SVCURRENTCOMPANY><SVFROMDATE TYPE="Date">' + $cursor.ToString('yyyyMMdd') + '</SVFROMDATE><SVTODATE TYPE="Date">' + $monthEnd.ToString('yyyyMMdd') + '</SVTODATE><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT></STATICVARIABLES></DESC></BODY></ENVELOPE>'
    $reply = $null
    for ($attempt = 1; $attempt -le 2 -and !$reply; $attempt++) {
        try { $reply = Invoke-WebRequest -Uri ("http://{0}:{1}" -f $HostName, $Port) -Method Post -Body ([Text.Encoding]::Unicode.GetBytes($xml)) -ContentType 'text/xml;charset=utf-16' -TimeoutSec 45 -UseBasicParsing }
        catch { if ($attempt -eq 2) { throw "Tally P&L did not respond for $startDate to $endDate`: $($_.Exception.Message)" } }
    }
    [xml]$report = $reply.Content
    $names = @($report.ENVELOPE.DSPACCNAME)
    $amounts = @($report.ENVELOPE.PLAMT)
    if (!$names.Count -or $names.Count -ne $amounts.Count) { throw "Invalid Tally P&L report for $startDate to $endDate" }
    $opening = $null; $closing = $null; $sales = $null; $directIncome = $null; $purchases = $null
    for ($i = 0; $i -lt $names.Count; $i++) {
        $name = [string]$names[$i].DSPDISPNAME
        # Tally returns headline income in BSMAINAMT and purchase/stock lines
        # in PLSUBAMT. Read the report itself rather than deriving these totals
        # from voucher exports, which can omit or classify some Tally entries.
        $plSubAmount = [string]$amounts[$i].PLSUBAMT
        $bsMainAmount = [string]$amounts[$i].BSMAINAMT
        # Tally exposes income headings in BSMAINAMT, while the stock and
        # purchase lines are reported in PLSUBAMT. Prefer the correct field
        # per heading; a generic PLSUB-first fallback made early months look
        # unavailable even though Tally had values for them.
        $amount = if ($name -in @('Sales Accounts', 'Direct Incomes')) { $bsMainAmount } else { $plSubAmount }
        if (-not $amount) { $amount = if ($name -in @('Sales Accounts', 'Direct Incomes')) { $plSubAmount } else { $bsMainAmount } }
        if ($name -eq 'Opening Stock' -and $amount) { $opening = [math]::Abs([double]::Parse($amount, [cultureinfo]::InvariantCulture)) }
        if ($name -eq 'Less: Closing Stock' -and $amount) { $closing = [math]::Abs([double]::Parse($amount, [cultureinfo]::InvariantCulture)) }
        if ($name -eq 'Sales Accounts' -and $amount) { $sales = [math]::Abs([double]::Parse($amount, [cultureinfo]::InvariantCulture)) }
        if ($name -eq 'Direct Incomes' -and $amount) { $directIncome = [math]::Abs([double]::Parse($amount, [cultureinfo]::InvariantCulture)) }
        if ($name -eq 'Add: Purchase Accounts' -and $amount) { $purchases = [math]::Abs([double]::Parse($amount, [cultureinfo]::InvariantCulture)) }
    }
    $rows += [pscustomobject]@{ month = $cursor.ToString('yyyy-MM'); from = $startDate; to = $endDate; opening_stock = $opening; closing_stock = $closing; sales = $sales; direct_income = $directIncome; purchases = $purchases }
    Write-Output ($cursor.ToString('yyyy-MM') + ': sales=' + $sales + ' direct-income=' + $directIncome + ' purchases=' + $purchases + ' opening=' + $opening + ' closing=' + $closing)
    $cursor = (Get-Date -Year $cursor.Year -Month $cursor.Month -Day 1).Date.AddMonths(1)
}

$payload = [pscustomobject]@{ company = $Company; period_from = $From; period_to = $To; captured_at = [datetime]::UtcNow.ToString('o'); source = 'Tally Prime Profit and Loss report'; months = $rows }
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Output) | Out-Null
$tempOutput = "$Output.tmp"
$payload | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $tempOutput -Encoding utf8
Move-Item -LiteralPath $tempOutput -Destination $Output -Force
Write-Output "Saved $($rows.Count) P&L months to $Output"
