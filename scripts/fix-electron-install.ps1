# Repairs Electron binary extraction under Node.js v24 where extract-zip may exit prematurely.
param(
    [string]$ElectronVersion = "35.0.0"
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
$electronPkg = Get-ChildItem -Path "$repoRoot\node_modules\.pnpm" -Filter "electron@*" -Directory | Select-Object -First 1
if (-not $electronPkg) {
    throw "Could not locate electron package under node_modules/.pnpm"
}

$elDir = Join-Path $electronPkg.FullName "node_modules\electron"
$cacheDir = Join-Path $env:LOCALAPPDATA "electron\Cache"
$zip = Get-ChildItem -Path $cacheDir -Recurse -Filter "electron-v$ElectronVersion-win32-x64.zip" -ErrorAction SilentlyContinue | Select-Object -First 1

if (-not $zip) {
    Write-Host "Electron zip not cached yet; triggering download via npmmirror..."
    $env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
    node (Join-Path $elDir "install.js")
    $zip = Get-ChildItem -Path $cacheDir -Recurse -Filter "electron-v$ElectronVersion-win32-x64.zip" | Select-Object -First 1
}

if (-not $zip) {
    throw "Electron zip archive not found in $cacheDir"
}

Write-Host "Extracting $($zip.FullName) -> $elDir\dist"
Remove-Item -Recurse -Force (Join-Path $elDir "dist") -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force (Join-Path $elDir "dist") | Out-Null
tar -xf $zip.FullName -C (Join-Path $elDir "dist")
[System.IO.File]::WriteAllText((Join-Path $elDir "path.txt"), "electron.exe")

$exe = Join-Path $elDir "dist\electron.exe"
if (-not (Test-Path $exe)) {
    throw "Extraction failed: $exe not found"
}
Write-Host "OK: Electron binary ready at $exe"
