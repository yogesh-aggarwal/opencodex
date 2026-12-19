# Behavioral driver for the Windows tray liveness predicate and Update-TrayState.
#
# Loads the REAL functions out of src/tray/windows-tray.ps1 via the PowerShell AST
# (function definitions only - the top-level WinForms tray never runs). Synthetic mode
# feeds ConvertFrom-Json health objects through Test-TrayHealthStatus and drives
# Update-TrayState with stubbed target/HTTP seams; Listener mode leaves the real
# Read-ListenTarget and Read-JsonUrl in place so a test can point runtime-port.json at a
# disposable loopback server and assert the real WinForms-stand-in controls and icon.

param(
  [Parameter(Mandatory = $true)][string]$TrayScriptPath,
  [Parameter(Mandatory = $true)][ValidateSet("Synthetic", "Listener")][string]$Mode,
  [Parameter(Mandatory = $true)][string]$ResultPath,
  [string]$CasesPath = "",
  [string]$OpenCodexHome = "",
  [string]$CodexHome = ""
)
$ErrorActionPreference = "Stop"

# Complete-PendingAction names ToolTipIcon in its balloon call. The tray script loads WinForms
# at its top level, which this driver never runs, so load the assembly here for the enum.
Add-Type -AssemblyName System.Windows.Forms

$tokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($TrayScriptPath, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count -gt 0) { throw "tray script parse failed: $($parseErrors[0].Message)" }
$wanted = @(
  "Test-TrayHealthStatus",
  "Test-TrayChineseCulture",
  "Get-TrayText",
  "Set-PendingAction",
  "Complete-PendingAction",
  "Read-ListenTarget",
  "Read-JsonUrl",
  "Update-TrayState"
)
$definitions = $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true)
$loaded = @()
foreach ($fn in $definitions) {
  if ($wanted -contains $fn.Name) {
    # Dot-source the full definition extent so each function is defined exactly as the
    # tray script declares it, params included.
    . ([ScriptBlock]::Create($fn.Extent.Text))
    $loaded += $fn.Name
  }
}
$missing = @($wanted | Where-Object { $loaded -notcontains $_ })
if ($missing.Count -gt 0) { throw "tray script is missing functions: $($missing -join ', ')" }

# Update-TrayState calls these helpers on every tick. Stubbing the probe and process
# launchers keeps the driver isolated while making any action attempted by polling
# observable through serviceActionCalls.
function Write-ActionLog([string]$Message) { }
function Maintain-UpdateBadgeProbe([long]$Now) { }
function Stop-StartupHealthProbe([switch]$Shutdown) { }
function Complete-StartupHealthProbe { }
function Parse-StartupHealthText([string]$Text) { return $null }
function Start-StartupHealthProbe { $script:startupProbeLaunches += 1 }
function Start-OcxCommand {
  param([string[]]$CommandArgs, [switch]$TrackExit)
  $script:serviceActionCalls += 1
  return $true
}

if (-not $OpenCodexHome) { $OpenCodexHome = Split-Path -Parent $ResultPath }
if (-not $CodexHome) { $CodexHome = $OpenCodexHome }

$BunPath = "unused"
$CliPath = "unused"
$BunRuntimeSource = "process"
$HostPid = 0
$heartbeatPath = Join-Path $OpenCodexHome "tray-heartbeat.json"
$actionLogPath = Join-Path $OpenCodexHome "tray-actions.log"
$script:isZh = $false

# WinForms stand-ins: Update-TrayState only sets plain properties on these.
$script:statusItem = [PSCustomObject]@{ Text = ""; Enabled = $false }
$script:safetyItem = [PSCustomObject]@{ Text = ""; Enabled = $false }
$script:notify = [PSCustomObject]@{ Text = ""; Icon = $null }
$script:notify | Add-Member -MemberType ScriptMethod -Name ShowBalloonTip -Value {
  param($timeout, $title, $text, $icon)
  [void]$global:trayNotifications.Add([ordered]@{ title = [string]$title; text = [string]$text })
}
$global:trayNotifications = New-Object System.Collections.ArrayList
$script:startItem = [PSCustomObject]@{ Enabled = $true }
$script:stopItem = [PSCustomObject]@{ Enabled = $false }
$script:restartItem = [PSCustomObject]@{ Enabled = $false }
$script:updateItem = [PSCustomObject]@{ Visible = $false; Enabled = $false }
$script:onlineIcon = "online-base"
$script:warningIcon = "warning-base"
$script:offlineIcon = "offline-base"
$script:onlineUpdateIcon = "online-update"
$script:warningUpdateIcon = "warning-update"
$script:offlineUpdateIcon = "offline-update"

# Mirror the tray's script-state initialization.
$script:online = $false
$script:port = 10100
$script:proxyPid = $null
$script:wasOnline = $false
$script:startupHealth = $null
$script:startupHealthCheckedAt = 0L
$script:startupRefreshMs = 20000L
$script:startupProbeProcess = $null
$script:startupProbeOutputTask = $null
$script:startupProbeErrorTask = $null
$script:startupProbeTerminating = $false
$script:startupProbeStarted = 0L
$script:startupProbeTimeoutMs = 30000L
$script:updateAvailable = $false
$script:updateBadgeObservedAt = 0L
$script:updateBadgeAttemptAt = 0L
$script:updateBadgeRefreshMs = 60000L
$script:updateBadgeExpiryMs = 180000L
$script:updateBadgeTimeoutMs = 12000L
$script:updateBadgeMaxBytesPerStream = 16384
$script:updateBadgeProcess = $null
$script:updateBadgeOutputTask = $null
$script:updateBadgeErrorTask = $null
$script:updateBadgeStarted = 0L
$script:updateBadgeTerminating = $false
$script:pendingAction = $null
$script:pendingStarted = 0L
$script:pendingDeadline = 0L
$script:pendingOldProxyPid = $null
$script:pendingProcess = $null
$script:startupProbeLaunches = 0
$script:serviceActionCalls = 0
$script:testTargetPort = 10100
$script:testTargetPid = $null
$script:testHealthJson = $null

function Reset-TrayTestState {
  $script:online = $false
  $script:port = 10100
  $script:proxyPid = $null
  $script:wasOnline = $false
  $script:startupHealth = $null
  $script:startupHealthCheckedAt = 0L
  $script:startupProbeProcess = $null
  $script:startupProbeOutputTask = $null
  $script:startupProbeErrorTask = $null
  $script:startupProbeTerminating = $false
  $script:startupProbeStarted = 0L
  $script:updateAvailable = $false
  $script:updateBadgeObservedAt = 0L
  $script:updateBadgeAttemptAt = 0L
  $script:updateBadgeProcess = $null
  $script:updateBadgeOutputTask = $null
  $script:updateBadgeErrorTask = $null
  $script:updateBadgeStarted = 0L
  $script:updateBadgeTerminating = $false
  $script:pendingAction = $null
  $script:pendingStarted = 0L
  $script:pendingDeadline = 0L
  $script:pendingOldProxyPid = $null
  $script:pendingProcess = $null
  $script:startupProbeLaunches = 0
  $script:serviceActionCalls = 0
  $script:testTargetPort = 10100
  $script:testTargetPid = $null
  $script:testHealthJson = $null
  $script:statusItem.Text = ""
  $script:statusItem.Enabled = $false
  $script:safetyItem.Text = ""
  $script:notify.Text = ""
  $script:notify.Icon = $null
  $script:startItem.Enabled = $true
  $script:stopItem.Enabled = $false
  $script:restartItem.Enabled = $false
  $script:updateItem.Visible = $false
  $script:updateItem.Enabled = $false
  $global:trayNotifications.Clear()
}

function Get-TraySnapshot {
  $proxyPid = $null
  if ($null -ne $script:proxyPid) { $proxyPid = [int]$script:proxyPid }
  $icon = $null
  if ($null -ne $script:notify.Icon) { $icon = [string]$script:notify.Icon }
  $pendingAction = $null
  if ($null -ne $script:pendingAction) { $pendingAction = [string]$script:pendingAction }
  $lastNotification = $null
  if ($global:trayNotifications.Count -gt 0) {
    $lastNotification = $global:trayNotifications[$global:trayNotifications.Count - 1]
  }
  return [ordered]@{
    online = [bool]$script:online
    port = [int]$script:port
    proxyPid = $proxyPid
    statusText = [string]$script:statusItem.Text
    notifyText = [string]$script:notify.Text
    icon = $icon
    safetyText = [string]$script:safetyItem.Text
    startEnabled = [bool]$script:startItem.Enabled
    stopEnabled = [bool]$script:stopItem.Enabled
    restartEnabled = [bool]$script:restartItem.Enabled
    startupProbeLaunches = [int]$script:startupProbeLaunches
    serviceActionCalls = [int]$script:serviceActionCalls
    pendingAction = $pendingAction
    notificationCount = [int]$global:trayNotifications.Count
    lastNotification = $lastNotification
  }
}

$result = [ordered]@{ mode = $Mode }

if ($Mode -eq "Synthetic") {
  if (-not $CasesPath) { throw "Synthetic mode requires -CasesPath" }
  $caseData = Get-Content -LiteralPath $CasesPath -Raw | ConvertFrom-Json

  function Read-ListenTarget {
    return @{ port = [int]$script:testTargetPort; host = "127.0.0.1"; pid = $script:testTargetPid }
  }
  function Read-JsonUrl([string]$Url) {
    if ($null -eq $script:testHealthJson) { throw "no reply" }
    return ($script:testHealthJson | ConvertFrom-Json)
  }

  $predicateResults = [ordered]@{}
  foreach ($case in $caseData.predicateCases) {
    $health = $null
    if ($null -ne $case.json) { $health = $case.json | ConvertFrom-Json }
    $actual = [bool](Test-TrayHealthStatus $health)
    $predicateResults[[string]$case.name] = [ordered]@{
      expected = [bool]$case.expected
      actual = $actual
    }
  }
  $result["predicateCases"] = $predicateResults

  $stateResults = [ordered]@{}
  foreach ($case in $caseData.stateCases) {
    Reset-TrayTestState
    if ($case.PSObject.Properties["startupHealthJson"] -and $null -ne $case.startupHealthJson) {
      $script:startupHealth = $case.startupHealthJson | ConvertFrom-Json
    }
    $script:testTargetPort = [int]$case.targetPort
    $script:testTargetPid = $case.targetPid
    $script:testHealthJson = [string]$case.healthJson
    Update-TrayState
    $stateResults[[string]$case.name] = Get-TraySnapshot
  }
  $result["stateCases"] = $stateResults

  Reset-TrayTestState
  $script:testTargetPort = [int]$caseData.targetPort
  $script:testTargetPid = [int]$caseData.clientPid
  $script:testHealthJson = [string]$caseData.clientJson
  Update-TrayState
  $sequenceClient = Get-TraySnapshot
  $script:testHealthJson = $null
  Update-TrayState
  $sequenceNoReply = Get-TraySnapshot
  $script:testTargetPid = [int]$caseData.homePid
  $script:testHealthJson = [string]$caseData.homeJson
  Update-TrayState
  $sequenceHome = Get-TraySnapshot
  $result["sequence"] = [ordered]@{
    clientOnline = $sequenceClient
    noReply = $sequenceNoReply
    homeOnline = $sequenceHome
  }

  Reset-TrayTestState
  $script:testTargetPort = [int]$caseData.targetPort
  $script:testTargetPid = [int]$caseData.clientPid
  $script:testHealthJson = [string]$caseData.clientJson
  Update-TrayState
  if (-not (Set-PendingAction "Restart Proxy" 160)) { throw "pending restart was not staged" }
  $baseNow = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $script:pendingStarted = $baseNow - 4000L
  $script:pendingDeadline = $baseNow + 100000L
  Update-TrayState
  $pendingExisting = Get-TraySnapshot
  $script:testHealthJson = [string]$caseData.replacementJson
  Update-TrayState
  $pendingStaleTarget = Get-TraySnapshot
  $script:testTargetPid = [int]$caseData.replacementPid
  Update-TrayState
  $pendingReplacement = Get-TraySnapshot
  $result["pendingRestart"] = [ordered]@{
    existingPidAfterThreeSeconds = $pendingExisting
    replacementWithStaleTarget = $pendingStaleTarget
    replacementWithRefreshedTarget = $pendingReplacement
  }
} else {
  Reset-TrayTestState
  Update-TrayState
  $result["listener"] = Get-TraySnapshot
}

$resultJson = $result | ConvertTo-Json -Depth 12 -Compress
# Set-Content -Encoding UTF8 emits a BOM on Windows PowerShell 5.1; write raw BOM-less UTF-8.
[System.IO.File]::WriteAllText($ResultPath, $resultJson, (New-Object System.Text.UTF8Encoding($false)))
