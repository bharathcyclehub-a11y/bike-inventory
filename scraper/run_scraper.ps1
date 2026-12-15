param(
  [ValidateSet("ALL", "MISSING", "RETRY_FAILED", "BRAND")]
  [string]$Mode = "ALL",
  [string]$Brand = "",
  [int]$Limit = 0,
  [switch]$Force
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$Py = (uv python find 3.12 2>$null)
if (-not $Py) {
  $Py = "C:\Users\bhara\AppData\Roaming\uv\python\cpython-3.12.16-windows-x86_64-none\python.exe"
}
$env:PYTHONPATH = "$PSScriptRoot;$PSScriptRoot\site-packages"

$ArgsList = @("$PSScriptRoot\product_scraper.py", "--mode", $Mode)
if ($Brand) { $ArgsList += @("--brand", $Brand) }
if ($Limit -gt 0) { $ArgsList += @("--limit", "$Limit") }
if ($Force) { $ArgsList += "--force" }

& $Py @ArgsList
