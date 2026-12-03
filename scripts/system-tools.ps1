param([switch]$IncludeStartup)
$ErrorActionPreference = 'Stop'
$system = Get-CimInstance Win32_ComputerSystem
$logical = [Math]::Max(1, [int]$system.NumberOfLogicalProcessors)
$processes = @(Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | Where-Object { $_.IDProcess -gt 0 -and $_.Name -ne '_Total' -and $_.Name -ne 'Idle' } | ForEach-Object {
    [pscustomobject]@{ pid = [int]$_.IDProcess; name = [string]$_.Name; cpuPercent = [double]$_.PercentProcessorTime / $logical; memoryBytes = [double]$_.WorkingSetPrivate }
})
$result = @{ logicalProcessors = $logical; processes = $processes }
if ($IncludeStartup) {
    try {
        $result.startup = @(Get-CimInstance Win32_StartupCommand | ForEach-Object {
            $source = if ($_.Location -match 'Startup') { 'Startup folder' } else { 'Registry startup entry' }
            $scope = if ($_.User -eq 'All Users' -or $_.Location -like 'HKLM*') { 'All users' } else { 'User account' }
            [pscustomobject]@{ name = [string]$_.Name; source = $source; scope = $scope }
        })
    } catch { $result.startupError = 'Windows startup entries could not be read. Use Open startup settings to review them.' }
}
$result | ConvertTo-Json -Compress -Depth 4
