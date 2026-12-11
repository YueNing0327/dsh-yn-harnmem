#Requires -Version 7.0
<#
.SYNOPSIS
  Pending, user-triggered finalizer for the CJK bigram tokenizer on the DESKTOP ReMe.

.DESCRIPTION
  Nothing here has been executed yet. The tokenizer FILES are installed and tested;
  this script switches the desktop instance onto them, rebuilds the BM25 index and
  restarts the service - at the moment YOU decide.

  Without -Apply it only runs read-only preflight checks and prints the plan.

  Effects with -Apply:
    1. verify the pre-install backup archive and the installed file hashes
    2. back up service.py, then enable the tokenizer there
       (components.tokenizer.default.backend = cjk_bigram)
    3. stop the listener on 127.0.0.1:3457 - only if its command line is the ReMe
       desktop service (reme-switch-20261208/service.py); anything else is left alone
    4. start it again with the same interpreter + env as start-reme.ps1
    5. poll /health_check until healthy, report n_docs / vocab_size, confirm the new
       index pickle was written
    6. on any failure: restore service.py, restart, health-check, exit 1

  The OLD regex index pickle is never deleted, so rollback is just -Apply -Rollback.
  Untouched by design: scoring weights (k1/b), embedding config, cordis.patch.yml.

.PARAMETER Apply
  Actually perform the switch + rebuild + restart. Without it: preflight only.

.PARAMETER Rollback
  Revert service.py to the pre-tokenizer backup and restart. Requires -Apply too.

.PARAMETER TimeoutSec
  Seconds to wait for the service to become healthy. Default 180.

.EXAMPLE
  pwsh -NoProfile -File F:/肥鱼专用/projects/memsystems/ReMe/_install-tokenizer-reindex.ps1

.EXAMPLE
  pwsh -NoProfile -File F:/肥鱼专用/projects/memsystems/ReMe/_install-tokenizer-reindex.ps1 -Apply
#>
param(
    [switch]$Apply,
    [switch]$Rollback,
    [int]$TimeoutSec = 180
)

$ErrorActionPreference = 'Stop'

# ---- Fixed locations -------------------------------------------------------
$ReMe     = 'F:/肥鱼专用/projects/memsystems/ReMe'
$Switch   = 'F:/肥龙专用/work/reme-switch-20261208'
$SvcPy    = Join-Path $Switch 'service.py'
$StartPs  = Join-Path $Switch 'start-reme.ps1'
$DataHome = 'F:/肥龙专用/本地数据/ReMe'
$IdxDir   = Join-Path $DataHome 'memory/metadata/keyword_index'
$Arc      = 'F:/克劳德专用/_archive/reme-tokenizer-install-20261210'
$Py       = Join-Path $ReMe '.venv/Scripts/python.exe'
$TokFile  = Join-Path $env:USERPROFILE '.dsh/reme-desktop/control/instance-token'
$Port     = 3457
$SvcBak   = Join-Path $Arc 'service.py.pre-tokenizer'

$CRLF = [string][char]13 + [string][char]10
$LF   = [string][char]10

# sha256 of the files installed on 2026-12-10 (see MANIFEST.txt in $Arc)
$ExpectedHashes = [ordered]@{
    (Join-Path $ReMe 'reme/components/tokenizer/__init__.py')             = 'D87A63D859DEAE2D910A148802E23580F5F97B231DF74BB5A08E434B0461AD8F'
    (Join-Path $ReMe 'reme/components/tokenizer/cjk_bigram_tokenizer.py') = 'D369996A6879A3AC5DFA6337E361DCBB99B0D8122D6EAD30E6DC14CA7437BCD2'
    (Join-Path $ReMe 'tests/unit/test_cjk_bigram_tokenizer.py')           = '5AD051444F15D67ECE13A0016B7461927A20315A61EAB671BD5C688E40FE43EE'
}
$BackupInit     = Join-Path $Arc 'reme/components/tokenizer/__init__.py'
$BackupInitHash = 'C55DB1384ECC57749A491763841B0B7995FBE836CC86D6BD2D6A2A394350FCF5'

$Anchor    = "        'file_store':{'default':{'embedding_store':'','keyword_index':'default'}},"
$Inject    = "        'tokenizer':{'default':{'backend':'cjk_bigram'}},"
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Step($m) { Write-Host "==> $m" -ForegroundColor Cyan }
function Ok($m)   { Write-Host "    OK  $m" -ForegroundColor Green }
function Warn($m) { Write-Host "    !!  $m" -ForegroundColor Yellow }
function Fail($m) { Write-Host "    XX  $m" -ForegroundColor Red }

function Get-Listener {
    Get-NetTCPConnection -State Listen -LocalPort $Port -LocalAddress '127.0.0.1' -ErrorAction SilentlyContinue |
        Select-Object -First 1
}

function Get-Token {
    if (-not (Test-Path $TokFile)) { throw "Instance token file not found: $TokFile" }
    [IO.File]::ReadAllText($TokFile).Trim()
}

function Get-Health {
    $h = @{ 'X-ReMe-API-Token' = (Get-Token) }
    Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health_check" -Method Post -Headers $h -ContentType 'application/json' -Body '{}' -TimeoutSec 30
}

function Wait-Healthy {
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
        try {
            $r = Get-Health
            if ($r.metadata.health.healthy) { return $r }
        } catch { }
        Start-Sleep -Seconds 2
    }
    throw "Service did not report healthy within $TimeoutSec s."
}

function Get-ServiceTree {
    # The venv launcher runs as a parent of the real listener; a supervisor, if one
    # existed, would sit further up the same command line. Collect the whole chain so
    # none of it can respawn the service we are about to replace.
    $l = Get-Listener
    if (-not $l) { return @() }
    $p = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $l.OwningProcess)
    if (-not $p.CommandLine -or $p.CommandLine -notlike '*reme-switch-20261208*service.py*') {
        throw "Port $Port is owned by PID $($p.ProcessId) ($($p.Name)) whose command line is not the ReMe desktop service. Refusing to stop it."
    }
    $tree = [System.Collections.Generic.List[object]]::new()
    $tree.Add($p)
    $cur = $p
    for ($i = 0; $i -lt 5; $i++) {
        $par = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $cur.ParentProcessId) -ErrorAction SilentlyContinue
        if (-not $par) { break }
        if (-not $par.CommandLine -or $par.CommandLine -notlike '*reme-switch-20261208*service.py*') { break }
        $tree.Add($par)
        $cur = $par
    }
    return $tree
}

function Stop-Reme {
    $tree = Get-ServiceTree
    if (-not $tree -or $tree.Count -eq 0) { Ok 'nothing listening on 3457'; return }
    foreach ($proc in $tree) {
        Write-Host ("    pid={0} ppid={1} {2}" -f $proc.ProcessId, $proc.ParentProcessId, $proc.Name)
    }
    foreach ($proc in $tree) {
        Step "stopping ReMe PID $($proc.ProcessId)"
        Stop-Process -Id $proc.ProcessId -ErrorAction SilentlyContinue
    }
    for ($i = 0; $i -lt 120; $i++) {
        if (-not (Get-Listener)) { Ok 'port 3457 released'; return }
        Start-Sleep -Milliseconds 500
    }
    throw "Port $Port did not close after stopping $(($tree | ForEach-Object { $_.ProcessId }) -join ', ')."
}

function Start-Reme {
    Step 'starting ReMe (same interpreter + env as start-reme.ps1)'
    if (-not (Test-Path $StartPs)) { throw "Launcher not found: $StartPs" }
    $env:REME_DESKTOP_HOME = $DataHome
    $env:REME_API_TOKEN = Get-Token
    Start-Process -FilePath $Py -ArgumentList @('-X', 'utf8', $SvcPy) -WorkingDirectory $Switch -WindowStyle Hidden
}

function Show-Health($h, $label) {
    $c  = $h.metadata.health.components
    $ki = $c.keyword_index.default
    $fs = $c.file_store.default
    Write-Host ("    {0}: version={1} healthy={2}" -f $label, $h.metadata.health.version, $h.metadata.health.healthy)
    Write-Host ("    chunks={0}  keyword_docs={1}  vocab_size={2}" -f $fs.n_chunks, $ki.n_docs, $ki.vocab_size)
    [pscustomobject]@{
        n_chunks   = [int]$fs.n_chunks
        n_docs     = [int]$ki.n_docs
        vocab_size = [int]$ki.vocab_size
    }
}

# ---- Preflight (always) ----------------------------------------------------
Step 'preflight 1/3: pre-install backup archive'
if (-not (Test-Path $BackupInit)) { throw "Backup missing: $BackupInit - do not continue without a rollback copy." }
$bh = (Get-FileHash $BackupInit -Algorithm SHA256).Hash
if ($bh -ne $BackupInitHash) { throw "Backup hash mismatch: $bh (expected $BackupInitHash)." }
Ok "backup intact: reme/components/tokenizer/__init__.py"

Step 'preflight 2/3: installed tokenizer files'
foreach ($f in $ExpectedHashes.Keys) {
    if (-not (Test-Path $f)) { throw "Installed file missing: $f" }
    $h = (Get-FileHash $f -Algorithm SHA256).Hash
    if ($h -ne $ExpectedHashes[$f]) { throw "Hash mismatch for $f : $h" }
    Ok ("{0}  {1}" -f (Split-Path $f -Leaf), $h.Substring(0, 12))
}

Step 'preflight 3/3: tokenizer smoke test in the desktop venv'
$smoke = @'
from reme.components.tokenizer import CjkBigramTokenizer, RegexTokenizer
t = CjkBigramTokenizer()
assert t.tokenize(["好，的"])[0].count("好的") == 0, "pairs must not cross runs"
assert t.tokenize(["的那"])[0].count("的那") == 0, "all-function pair must drop"
t2 = CjkBigramTokenizer(filter_stopwords=False)
assert t2.tokenize(["T_T A7 2026-12-10"])[0] == ["t_t", "a", "7", "2026", "12", "10"]
assert RegexTokenizer is not None
print("tokenizer smoke OK")
'@
$out = & $Py -c $smoke 2>&1
if ($LASTEXITCODE -ne 0) { throw "Tokenizer smoke test failed: $out" }
Ok ([string]($out | Select-Object -Last 1))

$svcText = [IO.File]::ReadAllText($SvcPy, [Text.Encoding]::UTF8)
$Enabled = $svcText.Contains($Inject)
Step ("tokenizer override in service.py: " + $(if ($Enabled) { 'PRESENT' } else { 'absent' }))

$baseline = $null
try {
    $r0 = Get-Health
    $baseline = Show-Health $r0 'live baseline'
} catch {
    Warn "service not currently reachable: $($_.Exception.Message)"
}

if ($Rollback) {
    if (-not $Apply) { throw 'Rollback changes the running service; pass -Apply -Rollback together.' }
    Step 'rollback: restoring service.py'
    if (Test-Path $SvcBak) {
        Copy-Item $SvcBak $SvcPy -Force
        Ok "restored from $SvcBak"
    } elseif ($Enabled) {
        $new = $svcText.Replace($Inject + $CRLF, '').Replace($Inject + $LF, '')
        [IO.File]::WriteAllText($SvcPy, $new, $Utf8NoBom)
        Ok 'removed the tokenizer override line'
    } else {
        Ok 'service.py has no tokenizer override; nothing to revert'
    }
    Stop-Reme
    Start-Reme
    $h = Wait-Healthy
    Show-Health $h 'after rollback' | Out-Null
    exit 0
}

if (-not $Apply) {
    Write-Host ''
    Write-Host 'PREFLIGHT ONLY - nothing was changed.' -ForegroundColor Yellow
    Write-Host 'Run with -Apply to enable the tokenizer, rebuild the index and restart the service.'
    exit 0
}

# ---- Apply -----------------------------------------------------------------
if (-not $Enabled) {
    $n = ([regex]::Matches($svcText, [regex]::Escape($Anchor))).Count
    if ($n -ne 1) { throw "Anchor line found $n times in service.py; refusing to patch blindly." }
    $nl = if ($svcText.Contains($CRLF)) { $CRLF } else { $LF }
    Step 'backing up service.py'
    New-Item -ItemType Directory -Force -Path $Arc | Out-Null
    Copy-Item $SvcPy $SvcBak -Force
    Ok "backup: $SvcBak"
    Step 'enabling CJK bigram tokenizer in service.py'
    $patched = $svcText.Replace($Anchor, ($Anchor + $nl + $Inject))
    [IO.File]::WriteAllText($SvcPy, $patched, $Utf8NoBom)
    Ok 'service.py patched (components.tokenizer.default.backend = cjk_bigram)'
} else {
    Ok 'service.py already patched'
}

$failed = $false
try {
    Stop-Reme
    Start-Reme
    Step 'waiting for health (index rebuild happens during the startup sync)'
    $after = Wait-Healthy
    $stats = Show-Health $after 'after switch'

    Step 'index pickles'
    Get-ChildItem $IdxDir -Filter 'bm25_*.pkl' -File |
        Sort-Object LastWriteTime |
        ForEach-Object { Write-Host ("    {0}  {1:N0} bytes  {2}" -f $_.Name, $_.Length, $_.LastWriteTime) }
    $newPkl = Get-ChildItem $IdxDir -Filter 'bm25_*_cjkbigram_*.pkl' -File -ErrorAction SilentlyContinue

    if (-not $newPkl) { throw 'No cjk_bigram index pickle was written; the rebuild did not happen.' }
    Ok "new index: $($newPkl[-1].Name)"
    if ($baseline -and $baseline.n_chunks -ne $stats.n_chunks) {
        throw "Chunk count changed ($($baseline.n_chunks) -> $($stats.n_chunks)); investigate before trusting the index."
    }
    if ($stats.n_docs -ne $stats.n_chunks) { Warn "keyword docs ($($stats.n_docs)) != chunks ($($stats.n_chunks))" }
    Ok "documents indexed: $($stats.n_docs) (vocab $($stats.vocab_size))"
} catch {
    $failed = $true
    Fail $_.Exception.Message
    Step 'rolling back service.py and restarting'
    if (Test-Path $SvcBak) { Copy-Item $SvcBak $SvcPy -Force }
    try { Stop-Reme } catch { Fail $_.Exception.Message }
    try {
        Start-Reme
        $h = Wait-Healthy
        Show-Health $h 'after automatic rollback' | Out-Null
        Ok 'service is back on the previous tokenizer'
    } catch { Fail "rollback restart failed: $($_.Exception.Message)" }
}

Write-Host ''
Write-Host ('The old regex pickle was kept for rollback: ' + $IdxDir) -ForegroundColor Yellow
if ($failed) { exit 1 } else { Write-Host 'DONE - CJK bigram tokenizer is live.' -ForegroundColor Green; exit 0 }
