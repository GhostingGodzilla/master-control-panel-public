# Hardware summary for the Overview's "Your PC" section. Read-only, no administrator rights needed.
# Every part is read separately, so one failing query leaves the others intact (listed in "errors").
$ErrorActionPreference = 'Stop'
# Node reads stdout as UTF-8; PowerShell 5.1 would otherwise print in the console code page.
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
$errors = @()
$out = @{}

try {
    $cs = Get-CimInstance Win32_ComputerSystem
    $out.computer = @{ name = [string]$cs.Name; maker = [string]$cs.Manufacturer; model = [string]$cs.Model; ramVisible = [double]$cs.TotalPhysicalMemory; hypervisor = [bool]$cs.HypervisorPresent }
} catch { $errors += 'computer' }

try {
    $out.cpu = @(Get-CimInstance Win32_Processor | ForEach-Object { @{ name = [string]$_.Name; cores = [int]$_.NumberOfCores; threads = [int]$_.NumberOfLogicalProcessors; mhz = [int]$_.MaxClockSpeed; socket = [string]$_.SocketDesignation; l2 = [int]$_.L2CacheSize; l3 = [int]$_.L3CacheSize; vt = [bool]$_.VirtualizationFirmwareEnabled } })
} catch { $errors += 'cpu' }

try {
    $out.memory = @(Get-CimInstance Win32_PhysicalMemory | ForEach-Object { @{ bytes = [double]$_.Capacity; maker = ([string]$_.Manufacturer).Trim(); part = ([string]$_.PartNumber).Trim(); speed = [int]$_.Speed; configured = [int]$_.ConfiguredClockSpeed; type = [int]$_.SMBIOSMemoryType; slot = ([string]$_.BankLabel + ' ' + [string]$_.DeviceLocator).Trim(); mv = [int]$_.ConfiguredVoltage } })
    $out.memorySlots = [int](Get-CimInstance Win32_PhysicalMemoryArray | Measure-Object MemoryDevices -Sum).Sum
} catch { $errors += 'memory' }

try {
    # Win32_VideoController.AdapterRAM stops at 4 GB; the display driver's registry entry has the real size.
    $vram = @{}
    Get-ChildItem 'HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}' -ErrorAction SilentlyContinue | ForEach-Object {
        $p = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue
        if ($p.DriverDesc -and $p.'HardwareInformation.qwMemorySize') { $vram[[string]$p.DriverDesc] = [double]$p.'HardwareInformation.qwMemorySize' }
    }
    $out.gpus = @(Get-CimInstance Win32_VideoController | Where-Object { $_.PNPDeviceID -like 'PCI\*' } | ForEach-Object {
        $bytes = if ($vram.ContainsKey([string]$_.Name)) { $vram[[string]$_.Name] } else { [double]$_.AdapterRAM }
        # PCI\VEN_10DE&DEV_1F02&SUBSYS_37341462: the last four digits of SUBSYS name the card's maker (3842 = EVGA).
        $maker = if ([string]$_.PNPDeviceID -match 'SUBSYS_[0-9A-F]{4}([0-9A-F]{4})') { $Matches[1] } else { '' }
        $date = if ($_.DriverDate) { $_.DriverDate.ToString('yyyy-MM-dd') } else { '' }
        @{ name = [string]$_.Name; vram = $bytes; driver = [string]$_.DriverVersion; driverDate = $date; maker = $maker }
    })
} catch { $errors += 'gpu' }

try {
    # NVIDIA cards: the driver's own tool tells the PCIe link, power limit and card BIOS. Newer drivers also tell
    # which PCIe generation the card itself supports (pcie.link.gen.gpumax); older ones refuse that field.
    $smi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
    if ($smi) {
        $fields = 'name,vbios_version,pcie.link.gen.max,pcie.link.width.max,power.limit,power.default_limit'
        foreach ($query in "$fields,pcie.link.gen.gpumax", $fields) {
            $lines = $null
            try { $lines = @(& $smi.Source "--query-gpu=$query" '--format=csv,noheader,nounits' 2>$null) } catch { }
            if ($LASTEXITCODE -eq 0 -and $lines) { break }
            $lines = $null
        }
        if ($lines) {
            $out.nvidia = @($lines | Where-Object { $_ } | ForEach-Object {
                $v = @(([string]$_).Split(',') | ForEach-Object { $_.Trim() })
                @{ name = $v[0]; vbios = $v[1]; gen = $v[2]; width = $v[3]; watts = $v[4]; stockWatts = $v[5]; cardGen = $(if ($v.Count -gt 6) { $v[6] } else { '' }) }
            })
        }
    }
} catch { }

try {
    $board = Get-CimInstance Win32_BaseBoard
    $bios = Get-CimInstance Win32_BIOS
    $out.board = @{ maker = [string]$board.Manufacturer; model = [string]$board.Product; bios = [string]$bios.SMBIOSBIOSVersion; biosDate = $(if ($bios.ReleaseDate) { $bios.ReleaseDate.ToString('yyyy-MM-dd') } else { '' }); firmware = [string]$env:firmware_type }
    # Secure Boot: 1 on, 0 off; the key is missing on PCs that start in legacy BIOS mode.
    $secure = Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\SecureBoot\State' -ErrorAction SilentlyContinue
    if ($secure -and $null -ne $secure.UEFISecureBootEnabled) { $out.board.secureBoot = [int]$secure.UEFISecureBootEnabled }
} catch { $errors += 'board' }

try {
    $out.disks = @(Get-PhysicalDisk | ForEach-Object { @{ id = [string]$_.DeviceId; name = ([string]$_.FriendlyName).Trim(); media = [string]$_.MediaType; bus = [string]$_.BusType; bytes = [double]$_.Size; health = [string]$_.HealthStatus } })
} catch { $errors += 'storage' }

try {
    # Which drive letters each drive holds: "Disk #4, Partition #2" -> C:. The disk number is the drive's DeviceId.
    # Local and removable drives only, so a disconnected network drive cannot hold the reading up.
    $letters = @{}
    Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=2 OR DriveType=3' | ForEach-Object { $letters[[string]$_.DeviceID] = $_ }
    $out.letters = @(Get-CimInstance Win32_LogicalDiskToPartition | ForEach-Object {
        $volume = $letters[[string]$_.Dependent.DeviceID]
        if ($volume -and [string]$_.Antecedent.DeviceID -match '^Disk #(\d+)') { @{ disk = $Matches[1]; drive = [string]$volume.DeviceID; label = [string]$volume.VolumeName; bytes = [double]$volume.Size } }
    })
} catch { }

try {
    $os = Get-CimInstance Win32_OperatingSystem
    $nt = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
    $out.os = @{ name = [string]$os.Caption; build = [string]$os.BuildNumber; revision = [string]$nt.UBR; release = [string]$nt.DisplayVersion; arch = [string]$os.OSArchitecture
        installed = $(if ($os.InstallDate) { $os.InstallDate.ToString('yyyy-MM-dd') } else { '' }); systemDrive = [string]$env:SystemDrive }
} catch { $errors += 'os' }

try {
    # The active power plan's name is the part in brackets: "Power Scheme GUID: 6de4...  (Ultimate Performance)".
    $plan = [string](@(powercfg /getactivescheme) -join ' ')
    if ($plan -match '\(([^()]+)\)\s*$') { $out.power = $Matches[1] }
} catch { }

try {
    # The antivirus Windows Security knows about (not on Windows Server, which has no Security Center).
    $out.antivirus = @(Get-CimInstance -Namespace root\SecurityCenter2 AntiVirusProduct -ErrorAction Stop | ForEach-Object { @{ name = [string]$_.displayName; state = [int]$_.productState } })
} catch { }

try {
    # Every network card in the PC, connected or not (Get-NetAdapter -Physical leaves out a Wi-Fi card that is switched off).
    $out.network = @(Get-NetAdapter | Where-Object { [string]$_.PnPDeviceID -match '^(PCI|USB)\\' } | ForEach-Object { @{ name = [string]$_.Name; description = [string]$_.InterfaceDescription; speed = [string]$_.LinkSpeed; up = ($_.Status -eq 'Up'); index = [int]$_.ifIndex } })
} catch { $errors += 'network' }

try {
    # IPv4 address, router and DNS servers of each connected adapter (matched to the adapters above by index).
    $v4 = '^\d{1,3}(\.\d{1,3}){3}$'
    $out.ip = @(Get-CimInstance Win32_NetworkAdapterConfiguration -Filter 'IPEnabled=TRUE' | ForEach-Object {
        @{ index = [int]$_.InterfaceIndex; address = @($_.IPAddress | Where-Object { $_ -match $v4 }); gateway = @($_.DefaultIPGateway | Where-Object { $_ -match $v4 }); dns = @($_.DNSServerSearchOrder | Where-Object { $_ -match $v4 }) }
    })
} catch { }

try {
    # Printers Windows knows about; software ones (Print to PDF, OneNote, Fax) are left out in pc-specs.js.
    $out.printers = @(Get-CimInstance Win32_Printer | ForEach-Object { @{ name = [string]$_.Name; driver = [string]$_.DriverName; port = [string]$_.PortName; network = [bool]$_.Network; default = [bool]$_.Default } })
} catch { }

try {
    # USB and Bluetooth devices: mouse, keyboard, headset, microphone, cooler, lighting... One USB device shows up as several
    # parts (USB\VID_046D&PID_C539, HID\VID_046D&PID_C539&MI_01&COL01, ...); the parts' classes tell what it is, and the
    # name the device reports about itself ("MX Master 3", "Gaming Keyboard") is usually its model.
    $pnp = @(Get-PnpDevice -PresentOnly)
    $parts = @{}
    foreach ($d in $pnp) {
        if ([string]$d.InstanceId -match 'VID_([0-9A-F]{4})&PID_([0-9A-F]{4})') {
            $tag = "$($Matches[1]):$($Matches[2])"
            if (-not $parts.ContainsKey($tag)) { $parts[$tag] = New-Object System.Collections.ArrayList }
            [void]$parts[$tag].Add($d)
        }
    }
    $usb = @($pnp | Where-Object { [string]$_.InstanceId -match '^USB\\VID_[0-9A-F]{4}&PID_[0-9A-F]{4}\\' })
    $out.devices = @($usb | Where-Object { [string]$_.FriendlyName -notmatch '\bhub\b' } | ForEach-Object {
        # One device per call: given several devices at once, Get-PnpDeviceProperty labels some results with the wrong device.
        $reported = [string](Get-PnpDeviceProperty -InstanceId $_.InstanceId -KeyName 'DEVPKEY_Device_BusReportedDeviceDesc' -ErrorAction SilentlyContinue).Data
        $null = [string]$_.InstanceId -match '^USB\\VID_([0-9A-F]{4})&PID_([0-9A-F]{4})'
        $group = @($parts["$($Matches[1]):$($Matches[2])"])
        @{ vid = $Matches[1]; pid = $Matches[2]; name = [string]$_.FriendlyName; reported = $reported
           classes = @($group | ForEach-Object { [string]$_.Class } | Where-Object { $_ } | Sort-Object -Unique)
           media = @($group | Where-Object { $_.Class -in 'MEDIA', 'Camera', 'Image' } | ForEach-Object { [string]$_.FriendlyName } | Sort-Object -Unique)
           gamepad = [bool]($group | Where-Object { $_.Class -in 'XnaComposite', 'XboxComposite' -or [string]$_.FriendlyName -match 'game ?controller|gamepad|joystick' })
           printer = [bool]($group | Where-Object { $_.Class -in 'Printer', 'PrintQueue' -or [string]$_.FriendlyName -match 'printing support' }) }
    })
    # Paired Bluetooth devices, and the Bluetooth adapter itself.
    $out.bluetooth = @($pnp | Where-Object { $_.Class -eq 'Bluetooth' -and [string]$_.InstanceId -match '^BTH(ENUM|LE)\\DEV_' -and $_.FriendlyName } | ForEach-Object { [string]$_.FriendlyName } | Sort-Object -Unique)
    $out.bluetoothAdapters = @($pnp | Where-Object { $_.Class -eq 'Bluetooth' -and [string]$_.InstanceId -match '^(USB|PCI)\\' } | ForEach-Object { [string]$_.FriendlyName })
    # The security chip (TPM) on the motherboard or in the processor.
    $out.tpm = @($pnp | Where-Object { $_.Class -eq 'SecurityDevices' -and [string]$_.FriendlyName -match 'Trusted Platform' } | ForEach-Object { [string]$_.FriendlyName })
    # Sound that is not USB: the motherboard's own chip, and the graphics card's sound over HDMI or DisplayPort.
    $out.audio = @($pnp | Where-Object { $_.Class -eq 'MEDIA' -and [string]$_.InstanceId -match '^(HDAUDIO|PCI)\\' } | ForEach-Object { @{ name = [string]$_.FriendlyName; id = [string]$_.InstanceId } })
} catch { $errors += 'devices' }

try {
    # Monitor names, sizes and model years come from their EDID; the current mode and best refresh rate from the display driver.
    $names = @{}
    Get-CimInstance -Namespace root\wmi WmiMonitorID | ForEach-Object {
        $key = ([string]$_.InstanceName -replace '_\d+$', '').ToUpperInvariant()
        $names[$key] = @{ name = (($_.UserFriendlyName | Where-Object { $_ }) | ForEach-Object { [char]$_ }) -join ''; vendor = (($_.ManufacturerName | Where-Object { $_ }) | ForEach-Object { [char]$_ }) -join ''; year = [int]$_.YearOfManufacture }
    }
    # Screen size in centimetres, and how each monitor is connected (DisplayPort, HDMI, ...). Optional extras.
    Get-CimInstance -Namespace root\wmi WmiMonitorBasicDisplayParams -ErrorAction SilentlyContinue | ForEach-Object {
        $info = $names[([string]$_.InstanceName -replace '_\d+$', '').ToUpperInvariant()]
        if ($info) { $info.cmWide = [int]$_.MaxHorizontalImageSize; $info.cmHigh = [int]$_.MaxVerticalImageSize }
    }
    Get-CimInstance -Namespace root\wmi WmiMonitorConnectionParams -ErrorAction SilentlyContinue | ForEach-Object {
        $info = $names[([string]$_.InstanceName -replace '_\d+$', '').ToUpperInvariant()]
        if ($info) { $info.link = [double]$_.VideoOutputTechnology }
    }
    if (-not ('McpDisplayModes' -as [type])) {
        Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class McpDisplayModes {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct DISPLAY_DEVICE { public int cb; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceString; public int StateFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceID; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceKey; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct DEVMODE { [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName; public short dmSpecVersion, dmDriverVersion, dmSize, dmDriverExtra; public int dmFields, dmPositionX, dmPositionY, dmDisplayOrientation, dmDisplayFixedOutput; public short dmColor, dmDuplex, dmYResolution, dmTTOption, dmCollate; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName; public short dmLogPixels; public int dmBitsPerPel, dmPelsWidth, dmPelsHeight, dmDisplayFlags, dmDisplayFrequency, dmICMMethod, dmICMIntent, dmMediaType, dmDitherType, dmReserved1, dmReserved2, dmPanningWidth, dmPanningHeight; }
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool EnumDisplayDevices(string device, uint index, ref DISPLAY_DEVICE info, uint flags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool EnumDisplaySettings(string device, int mode, ref DEVMODE info);
  public static List<object[]> List() {
    var result = new List<object[]>();
    for (uint i = 0; i < 32; i++) {
      var d = new DISPLAY_DEVICE(); d.cb = Marshal.SizeOf(typeof(DISPLAY_DEVICE));
      if (!EnumDisplayDevices(null, i, ref d, 0)) break;
      if ((d.StateFlags & 1) == 0) continue;
      var m = new DEVMODE(); m.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
      if (!EnumDisplaySettings(d.DeviceName, -1, ref m)) continue;
      int best = 0; var k = new DEVMODE(); k.dmSize = m.dmSize;
      for (int n = 0; n < 4000 && EnumDisplaySettings(d.DeviceName, n, ref k); n++) if (k.dmPelsWidth == m.dmPelsWidth && k.dmPelsHeight == m.dmPelsHeight && k.dmDisplayFrequency > best) best = k.dmDisplayFrequency;
      // One output can drive several monitors (duplicate mode), so list every active one on it.
      int found = 0;
      for (uint j = 0; j < 16; j++) {
        var mon = new DISPLAY_DEVICE(); mon.cb = d.cb;
        if (!EnumDisplayDevices(d.DeviceName, j, ref mon, 1)) break;
        if ((mon.StateFlags & 1) == 0) continue;
        result.Add(new object[] { mon.DeviceID ?? "", (d.StateFlags & 4) != 0, m.dmPelsWidth, m.dmPelsHeight, m.dmDisplayFrequency, best });
        found++;
      }
      if (found == 0) result.Add(new object[] { "", (d.StateFlags & 4) != 0, m.dmPelsWidth, m.dmPelsHeight, m.dmDisplayFrequency, best });
    }
    return result;
  }
}
'@
    }
    $out.displays = @([McpDisplayModes]::List() | ForEach-Object {
        # \\?\DISPLAY#ACR06F3#5&...&UID4353#{guid}  ->  DISPLAY\ACR06F3\5&...&UID4353 (the WmiMonitorID instance)
        $parts = ([string]$_[0]).TrimStart('\', '?').Split('#')
        $key = if ($parts.Count -ge 3) { ($parts[0..2] -join '\').ToUpperInvariant() } else { '' }
        $info = $names[$key]
        $display = @{ name = ''; vendor = ''; primary = [bool]$_[1]; width = [int]$_[2]; height = [int]$_[3]; hz = [int]$_[4]; maxHz = [int]$_[5] }
        if ($info) { foreach ($k in 'name', 'vendor', 'year', 'cmWide', 'cmHigh', 'link') { if ($null -ne $info[$k]) { $display[$k] = $info[$k] } } }
        $display
    })
} catch { $errors += 'displays' }

$out.errors = $errors
$out | ConvertTo-Json -Compress -Depth 5
