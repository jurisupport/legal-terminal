param([Parameter(Mandatory=$true)][string]$Destination)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Add-Type -AssemblyName System.IO.Compression.FileSystem
$manifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'runtime.json') -Raw | ConvertFrom-Json
$stage = Join-Path (Split-Path -Parent $Destination) ('deck-' + [guid]::NewGuid().ToString('N'))
$root = Join-Path $stage 'app'
function Install-Archive($Item) {
    $archive = Join-Path $stage ($Item.name + '.zip')
    Write-Output ('Downloading ' + $Item.name)
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        try {
            $client = New-Object Net.WebClient
            try { $client.DownloadFile($Item.url, $archive) } finally { $client.Dispose() }
            if ((Get-FileHash -Algorithm SHA256 -LiteralPath $archive).Hash -ne $Item.sha256) {
                throw ('Checksum error for ' + $Item.name)
            }
            break
        } catch {
            if ($attempt -eq 3) { throw }
            Start-Sleep -Seconds 2
        }
    }
    [IO.Compression.ZipFile]::ExtractToDirectory($archive, $root)
}
try {
    if (![Environment]::Is64BitOperatingSystem) { throw 'Windows x64 is required.' }
    if (Test-Path -LiteralPath $Destination) {
        if (Test-Path -LiteralPath (Join-Path $Destination 'installed.ok')) {
            Write-Output 'This version is already installed.'
            exit 0
        }
        throw "Cannot use existing directory: $Destination"
    }
    [void][IO.Directory]::CreateDirectory($stage)
    foreach ($item in $manifest) { Install-Archive $item }
    [IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $PSScriptRoot 'controller.zip'), $root)
    $python = Join-Path $root 'python.exe'
    $entry = Join-Path $root 'ulanzi_board.py'
    foreach ($file in @('python.exe','python312._pth','PIL/Image.py','ulanzi_board.py','ulanzi-windows/clear.ps1')) {
        if (!(Test-Path -LiteralPath (Join-Path $root $file))) { throw "Missing file: $file" }
    }
    # The startup check imports the actual HID module and renders font metadata.
    & $python -B $entry --check-env
    if ($LASTEXITCODE -ne 0) { throw 'Controller startup test failed.' }
    [IO.File]::WriteAllText((Join-Path $root 'installed.ok'), 'Ulanzi D200')
    [IO.Directory]::Move($root, $Destination)
    Write-Output 'Ulanzi Deck installed.'
} catch {
    Write-Output $_.Exception.Message
    exit 1
} finally {
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue }
}
