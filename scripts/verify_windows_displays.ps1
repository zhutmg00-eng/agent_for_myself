# Run with -Extend only when a temporary system-wide topology change is authorized.
param([switch]$Extend)
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class DisplayConfig {
  [DllImport("user32.dll")] public static extern int GetDisplayConfigBufferSizes(uint flags, out uint paths, out uint modes);
  [DllImport("user32.dll")] public static extern int QueryDisplayConfig(uint flags, ref uint paths, IntPtr p, ref uint modes, IntPtr m, IntPtr topology);
  [DllImport("user32.dll")] public static extern int SetDisplayConfig(uint paths, IntPtr p, uint modes, IntPtr m, uint flags);
}
"@
if (!$Extend) {
    & node (Join-Path $PSScriptRoot 'verify_windows_pixels.mjs')
    exit $LASTEXITCODE
}
[uint32]$pc = 0
[uint32]$mc = 0
$rc = [DisplayConfig]::GetDisplayConfigBufferSizes(2, [ref]$pc, [ref]$mc)
if ($rc) { throw "Cannot snapshot active configuration ($rc)" }
$paths = [Runtime.InteropServices.Marshal]::AllocHGlobal([int]($pc * 128))
$modes = [Runtime.InteropServices.Marshal]::AllocHGlobal([int]($mc * 128))
$changed = $false
try {
    $rc = [DisplayConfig]::QueryDisplayConfig(2, [ref]$pc, $paths, [ref]$mc, $modes, [IntPtr]::Zero)
    if ($rc) { throw "Cannot capture current display modes ($rc)" }
    $rc = [DisplayConfig]::SetDisplayConfig($pc, $paths, $mc, $modes, 0x60) # validate saved configuration
    if ($rc) { throw "Cannot validate restore configuration ($rc)" }
    # Also capture the database topology (internal/external/clone/extend).
    # Graphics drivers can invalidate path IDs during the topology switch.
    [uint32]$dbPaths = 0
    [uint32]$dbModes = 0
    $rc = [DisplayConfig]::GetDisplayConfigBufferSizes(4, [ref]$dbPaths, [ref]$dbModes)
    if ($rc) { throw "Cannot capture fallback topology ($rc)" }
    $dbP = [Runtime.InteropServices.Marshal]::AllocHGlobal([int]($dbPaths * 128))
    $dbM = [Runtime.InteropServices.Marshal]::AllocHGlobal([int]($dbModes * 128))
    $id = [Runtime.InteropServices.Marshal]::AllocHGlobal(4)
    try {
        $rc = [DisplayConfig]::QueryDisplayConfig(4, [ref]$dbPaths, $dbP, [ref]$dbModes, $dbM, $id)
        if ($rc) { throw "Cannot query fallback topology ($rc)" }
        $originalTopology = [Runtime.InteropServices.Marshal]::ReadInt32($id)
    } finally {
        foreach ($ptr in $dbP,$dbM,$id) { [Runtime.InteropServices.Marshal]::FreeHGlobal($ptr) }
    }
    $rc = [DisplayConfig]::SetDisplayConfig(0, [IntPtr]::Zero, 0, [IntPtr]::Zero, 0x84) # apply extended
    if ($rc) { throw "Windows refused extended topology ($rc)" }
    $changed = $true
    Start-Sleep -Seconds 3
    & node (Join-Path $PSScriptRoot 'verify_windows_pixels.mjs') --require-mixed
    if ($LASTEXITCODE) { throw "Mixed-DPI acceptance did not pass" }
} finally {
    if ($changed) {
        $rc = [DisplayConfig]::SetDisplayConfig($pc, $paths, $mc, $modes, 0xc0) # apply saved paths and modes
        if ($rc) {
            $rc = [DisplayConfig]::SetDisplayConfig(0, [IntPtr]::Zero, 0, [IntPtr]::Zero, (0x80 -bor $originalTopology))
        }
        if ($rc) { throw "Windows failed to restore original display configuration ($rc)" }
        Write-Output "Restored captured Windows display configuration."
    }
    [Runtime.InteropServices.Marshal]::FreeHGlobal($paths)
    [Runtime.InteropServices.Marshal]::FreeHGlobal($modes)
}
