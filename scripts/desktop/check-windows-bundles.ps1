param(
  [Parameter(Mandatory=$true)] [string] $Nsis,
  [Parameter(Mandatory=$true)] [string] $Msi
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows') {
  throw 'Run this only on a disposable GitHub Windows runner'
}
$nsisPath = (Resolve-Path -LiteralPath $Nsis).Path
$msiPath = (Resolve-Path -LiteralPath $Msi).Path
$identity = 'io.github.vitalytolstik.janosik'
$profile = Join-Path $env:LOCALAPPDATA $identity
$script:initialBoard = $null
$existing = Get-Item -LiteralPath $profile -ErrorAction SilentlyContinue
if ($existing) { throw 'Expected a fresh Windows user profile' }

function Find-JanosikInstallation {
  $paths = @(
    (Join-Path $env:LOCALAPPDATA 'Janosik\janosik-desktop.exe'),
    (Join-Path $env:ProgramFiles 'Janosik\janosik-desktop.exe')
  )
  $matches = @($paths | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf })
  if ($matches.Count -ne 1) { throw 'Expected one installed Janosik executable' }
  return $matches[0]
}

function Assert-JanosikReadyTwice([string] $Executable) {
  foreach ($round in 1,2) {
    $bound = @(Get-NetTCPConnection -LocalPort 3847,3848,3849 -State Listen -ErrorAction SilentlyContinue)
    if ($bound.Count) { throw 'Expected an empty Desktop port range on the runner' }
    $app = Start-Process -FilePath $Executable -WindowStyle Hidden -PassThru
    try {
      $until = [DateTime]::UtcNow.AddSeconds(35)
      do {
        $app.Refresh()
        if ($app.HasExited) { throw 'The packaged app exited during startup' }
        $ready = $null
        $listener = @(Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 3847,3848,3849 -OwningProcess $app.Id -State Listen -ErrorAction SilentlyContinue)
        if ($listener.Count -eq 1) {
          try {
            $ready = Invoke-RestMethod -Uri "http://127.0.0.1:$($listener[0].LocalPort)/api/v1/health/ready" -NoProxy -TimeoutSec 1
          } catch { $ready = $null }
        }
        if ($ready.status -ne 'ok' -or $ready.db -ne 'up') { Start-Sleep -Milliseconds 180 }
      } while (($ready.status -ne 'ok' -or $ready.db -ne 'up') -and [DateTime]::UtcNow -lt $until)
      if ($ready.status -ne 'ok' -or $ready.db -ne 'up') { throw 'The packaged app did not become ready' }
      if (-not (Test-Path -LiteralPath (Join-Path $profile 'janosik.db') -PathType Leaf)) {
        throw 'The shipped application did not create its local SQLite database'
      }
      $db = Join-Path $profile 'janosik.db'
      $board = python -c "from pathlib import Path; import sqlite3,sys; p=Path(sys.argv[1]); db=sqlite3.connect(p.as_uri()+'?mode=ro',uri=True); assert db.execute('PRAGMA quick_check').fetchone()==('ok',); print(db.execute('SELECT id FROM Board ORDER BY id LIMIT 1').fetchone()[0])" $db
      if ($LASTEXITCODE -ne 0 -or -not $board) { throw 'Unable to verify the installed profile' }
      if (-not $script:initialBoard) { $script:initialBoard = $board }
      if ($board -cne $script:initialBoard) { throw 'Changing or restarting the installer lost the profile' }
    } finally {
      if (-not $app.HasExited -and $app.Path -eq $Executable) {
        $app.Kill()
        if (-not $app.WaitForExit(5000)) { throw 'Packaged app did not stop' }
      }
    }
  }
}

$installer = Start-Process -FilePath $nsisPath -ArgumentList '/S' -Wait -WindowStyle Hidden -PassThru
if ($installer.ExitCode -ne 0) { throw "NSIS exit $($installer.ExitCode)" }
$installed = Find-JanosikInstallation
Assert-JanosikReadyTwice $installed
$uninstaller = Join-Path (Split-Path -Parent $installed) 'uninstall.exe'
$installer = Start-Process -FilePath $uninstaller -ArgumentList '/S' -Wait -WindowStyle Hidden -PassThru
if ($installer.ExitCode -ne 0) { throw "NSIS uninstall exit $($installer.ExitCode)" }

$windowsInstaller = Join-Path $env:SystemRoot 'System32\msiexec.exe'
$installer = Start-Process -FilePath $windowsInstaller -ArgumentList @('/i', ('"' + $msiPath + '"'), '/qn', '/norestart') -Wait -WindowStyle Hidden -PassThru
if ($installer.ExitCode -ne 0) { throw "MSI exit $($installer.ExitCode)" }
Assert-JanosikReadyTwice (Find-JanosikInstallation)
Write-Output 'Installed NSIS and MSI packages started twice. The runner WebView2 component was available.'
