$ErrorActionPreference='Stop'
$os=Get-CimInstance Win32_OperatingSystem
$cpu=Get-CimInstance Win32_Processor | Measure-Object LoadPercentage -Average
$disks=@(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { @{drive=$_.DeviceID;total=[double]$_.Size;free=[double]$_.FreeSpace} })
@{cpu=$cpu.Average;ramTotal=[double]$os.TotalVisibleMemorySize*1024;ramFree=[double]$os.FreePhysicalMemory*1024;os=$os.Caption;disks=$disks;boot=$os.LastBootUpTime.ToUniversalTime().ToString('o')} | ConvertTo-Json -Compress -Depth 4
