<#
  Enclawed CrowdCode™ installer for Windows (PowerShell 5.1 or 7).

    powershell -ExecutionPolicy Bypass -File install.ps1             install (from this folder, or from npm)
    powershell -ExecutionPolicy Bypass -File install.ps1 -From FILE  install from an npm pack tarball or a folder
    powershell -ExecutionPolicy Bypass -File install.ps1 -Uninstall  remove it (settings and history stay)

  Options: -Yes (no questions), -NoPath (leave PATH alone), -NoSetup, -Force.

  Without administrator rights: installs into %LOCALAPPDATA%\Programs\CrowdCode,
  creates ccode.cmd and crowdcode.cmd in its bin folder, and adds that folder
  to your user PATH. Note: tool commands that must run contained need Linux;
  on Windows, WSL gives the full experience (run scripts/install.sh there).
#>
param(
  [string]$From = "",
  [string]$Version = "",
  [switch]$Uninstall,
  [switch]$Yes,
  [switch]$NoPath,
  [switch]$NoSetup,
  [switch]$Force
)
$ErrorActionPreference = "Stop"
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }
$Package = "enclawed-crowdcode"
$Prefix = if ($env:CROWDCODE_PREFIX) { $env:CROWDCODE_PREFIX } else { Join-Path $env:LOCALAPPDATA "Programs\CrowdCode" }
# Before 1.0.20 the folder was "Programs\CrowdCode™": its .cmd files, written as ASCII, named it
# "CrowdCode?" and did not start. That copy is removed whenever this script runs (no old copies kept).
$OldPrefix = Join-Path $env:LOCALAPPDATA "Programs\CrowdCode$([char]0x2122)"
function Remove-OldPrefix {
  if ($env:CROWDCODE_PREFIX) { return }
  $oldBin = Join-Path $OldPrefix "bin"
  if (Test-Path -LiteralPath $OldPrefix) { Remove-Item -LiteralPath $OldPrefix -Recurse -Force -ErrorAction SilentlyContinue; Ok "removed the older copy in $OldPrefix" }
  $p = [Environment]::GetEnvironmentVariable("Path", "User")
  if ($p -and ($p -split ";") -contains $oldBin) {
    [Environment]::SetEnvironmentVariable("Path", (($p -split ";") | Where-Object { $_ -and $_ -ne $oldBin }) -join ";", "User")
  }
}
$BinDir = Join-Path $Prefix "bin"
$Mark = "rem enclawed-crowdcode shim"

function Banner {
  $b = "DarkCyan"; $c = "Cyan"
  Write-Host "    ▄▄▄▄███████▄▄▄▄" -ForegroundColor $b
  Write-Host "██▀█▀█████████████▀█▀██" -ForegroundColor $b
  Write-Host "█▀   ███▀▄▄▄▄▄▀███   ▀█" -ForegroundColor $b
  Write-Host "█   ▄█▀▀ ▀▀▀▀▀ ▀▀█▄   █     " -ForegroundColor $b -NoNewline; Write-Host "Enclawed CrowdCode™ installer" -ForegroundColor White
  Write-Host "█  ▄██  " -ForegroundColor $b -NoNewline; Write-Host "●  ●  ●" -ForegroundColor $c -NoNewline; Write-Host "  ██▄  █     " -ForegroundColor $b -NoNewline; Write-Host "a coding agent on your own models," -ForegroundColor DarkGray
  Write-Host "▀█  ██    " -ForegroundColor $b -NoNewline; Write-Host "</>" -ForegroundColor White -NoNewline; Write-Host "    ██  █▀     " -ForegroundColor $b -NoNewline; Write-Host "every tool call decided by Enclawed" -ForegroundColor DarkGray
  Write-Host " ▀█▄ ▀█▄▄▄▄▄▄▄▄▄█▀ ▄█▀" -ForegroundColor $b
  Write-Host "   ▀█▄▄▀███████▀▄▄█▀" -ForegroundColor $b
  Write-Host "      ▀▀█▄▄▄▄▄█▀▀" -ForegroundColor $b
  Write-Host "          ▀▀▀" -ForegroundColor $b
}
function Step($t) { Write-Host "● $t" -ForegroundColor Cyan }
function Ok($t) { Write-Host "  ✓ $t" -ForegroundColor Green }
function Fail($t) { Write-Host "  ✗ $t" -ForegroundColor Red; exit 1 }
function Ask($q, $default) {
  if ($Yes -or -not [Environment]::UserInteractive) { return $default }
  $a = Read-Host "  $q [$(if ($default) { 'Y/n' } else { 'y/N' })]"
  if ([string]::IsNullOrWhiteSpace($a)) { return $default }
  return $a.Trim().ToLower().StartsWith("y")
}
function UserPath { [Environment]::GetEnvironmentVariable("Path", "User") }

if ($Uninstall) {
  Banner
  Step "Removing Enclawed CrowdCode™"
  Remove-OldPrefix
  if (Test-Path $Prefix) { Remove-Item -Recurse -Force $Prefix; Ok "removed $Prefix" }
  $p = UserPath
  if ($p -and ($p -split ";") -contains $BinDir) {
    [Environment]::SetEnvironmentVariable("Path", (($p -split ";") | Where-Object { $_ -ne $BinDir }) -join ";", "User")
    Ok "removed $BinDir from your PATH"
  }
  Write-Host "  Your settings (%APPDATA%\crowdcode) and history are kept." -ForegroundColor DarkGray
  exit 0
}

Banner
Step "Checking this computer"
Ok "Windows ($([Environment]::OSVersion.Version))"
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { Fail "Node.js is not installed. Get Node.js 22 or newer from https://nodejs.org, then run this again." }
$major = [int](& node -p "process.versions.node.split('.')[0]")
if ($major -lt 22) { Fail "Node.js $(& node -v) is too old; CrowdCode™ needs 22 or newer (https://nodejs.org)." }
Ok "Node.js $(& node -v)"
# npm.cmd, not npm.ps1: the .ps1 is blocked where scripts are disabled.
$npm = (Get-Command npm.cmd -ErrorAction SilentlyContinue).Source
if (-not $npm) { Fail "npm is missing (it comes with Node.js from https://nodejs.org)." }
Ok "npm $(& $npm -v)"

Step "Getting CrowdCode™"
$work = Join-Path ([IO.Path]::GetTempPath()) ("crowdcode-install-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $work | Out-Null
try {
  $here = Split-Path -Parent $MyInvocation.MyCommand.Path
  $src = $From
  # A given version (-Version, what npx hands over) is installed from npm, never from the folder this script is in.
  if (-not $src -and -not $Version) {
    $pj = Join-Path $here "..\package.json"
    if ((Test-Path $pj) -and ((Get-Content $pj -Raw) -match "`"name`": `"$Package`"")) { $src = (Resolve-Path (Join-Path $here "..")).Path }
  }
  if ($src -and (Test-Path $src -PathType Container)) {
    $version = & node -p "require(require('path').join(process.argv[1],'package.json')).version" $src
    Ok "from the folder $src (version $version)"
    Push-Location $src
    try { & $npm pack --silent --pack-destination $work | Out-Null } finally { Pop-Location }
    $spec = Join-Path $work "$Package-$version.tgz"
  } elseif ($src) {
    if (-not (Test-Path $src -PathType Leaf)) { Fail "$src does not exist" }
    $spec = (Resolve-Path $src).Path
    $version = & node -e "const z=require('zlib'),fs=require('fs');const t=z.gunzipSync(fs.readFileSync(process.argv[1]));let o=0;while(o<t.length){const n=t.toString('utf8',o,o+100).replace(/\0.*$/s,'');const s=parseInt(t.toString('utf8',o+124,o+136),8)||0;if(n==='package/package.json'){console.log(JSON.parse(t.toString('utf8',o+512,o+512+s)).version);break}o+=512+Math.ceil(s/512)*512}" $spec
    Ok "from the package file $spec (version $version)"
  } elseif ($Version) {
    # A given version (npx enclawed-crowdcode hands over its own: npm's cache already holds it).
    if ($Version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.]+)?$') { Fail "-Version $Version is not a version" }
    $version = $Version
    $spec = "$Package@$version"
    Ok "from npm: $spec"
  } else {
    $version = & $npm view $Package version 2>$null
    if (-not $version) { Fail "$Package is not on npm yet; run this from a CrowdCode™ folder, or pass -From FILE" }
    $spec = "$Package@$version"
    Ok "from npm: $spec"
  }

  Step "Installing into $Prefix"
  Remove-OldPrefix
  $dest = Join-Path $Prefix "versions\$version"
  if (Test-Path "$dest.partial") { Remove-Item -Recurse -Force "$dest.partial" }
  New-Item -ItemType Directory -Path "$dest.partial" -Force | Out-Null
  # Install scripts stay off: CrowdCode™ and Enclawed need none to run.
  & $npm install --prefix "$dest.partial" --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error $spec | Out-Null
  if ($LASTEXITCODE -ne 0) { Fail "npm install failed" }
  if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
  Move-Item "$dest.partial" $dest
  Ok "version $version"

  Step "Creating the commands ccode and crowdcode in $BinDir"
  New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
  $entry = Join-Path $dest "node_modules\$Package\bin\crowdcode.mjs"
  foreach ($c in @("ccode", "crowdcode")) {
    $target = Join-Path $BinDir "$c.cmd"
    if ((Test-Path $target) -and -not ((Get-Content $target -Raw) -match [regex]::Escape($Mark)) -and -not $Force) {
      Fail "$target exists and is not CrowdCode™'s; move it away or use -Force"
    }
    $rel = "..\versions\$version\node_modules\$Package\bin\crowdcode.mjs"
    Set-Content -Path $target -Encoding ASCII -Value "@echo off`r`n$Mark`r`nnode `"%~dp0$rel`" %*"
    Ok "$c"
  }

  $p = UserPath
  if (-not $NoPath -and -not (($p -split ";") -contains $BinDir)) {
    if (Ask "Add $BinDir to your PATH?" $true) {
      [Environment]::SetEnvironmentVariable("Path", (@($BinDir) + ($p -split ";" | Where-Object { $_ })) -join ";", "User")
      $env:Path = "$BinDir;$env:Path"
      Ok "added (new terminals pick it up)"
    }
  }

  $v = & (Join-Path $BinDir "ccode.cmd") --version
  if ($LASTEXITCODE -ne 0) { Fail "ccode does not start; see the messages above" }
  Ok "$v works"
  # The logo, the version installed, and the same checks as after npm install -g.
  & node (Join-Path $dest "node_modules\$Package\src\postinstall.mjs") --installer $(if ($Yes) { "--yes" })
  if ($LASTEXITCODE -ne 0) { Fail "a must-have is missing; see above" }
  Write-Host "Done. Start it in any project folder with: ccode" -ForegroundColor White
  # Setup follows the install whenever a person is at the console (npx passes -Yes: setup still
  # runs, it is not a yes/no question); not again when it was done before.
  $configJson = Join-Path $(if ($env:CROWDCODE_CONFIG_DIR) { $env:CROWDCODE_CONFIG_DIR } else { Join-Path $env:APPDATA "crowdcode" }) "config.json"
  if (-not $NoSetup -and [Environment]::UserInteractive) {
    if ((Test-Path $configJson) -and ((Get-Content $configJson -Raw) -match '"servers"')) {
      Write-Host "  Models are set up already ($configJson); ccode setup changes them." -ForegroundColor DarkGray
    } else {
      Step "Setting up where the models run"
      & (Join-Path $BinDir "ccode.cmd") setup
      if ($LASTEXITCODE -ne 0) { Write-Host "  Setup stopped; run ccode setup to finish it." -ForegroundColor DarkGray }
    }
  }
} finally {
  Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}
