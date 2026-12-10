# AgentFusion narrow background UIA adapter for a known, explicitly selected window.
# Reads one bounded JSON request from FUSION_UIA_INPUT. stdout = one UTF-8 JSON
# response. On refusal stderr = a sanitized code and exit 1; no value is logged.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
function Deny([string]$code) { throw [System.InvalidOperationException]::new("AF_UIA:$code") }
try {
  if (!$env:FUSION_UIA_INPUT -or $env:FUSION_UIA_INPUT.Length -gt 30000) { Deny 'invalid_request' }
  try { $request = ConvertFrom-Json -InputObject $env:FUSION_UIA_INPUT } catch { Deny 'invalid_request' }
  if ($null -eq $request -or $request -is [array]) { Deny 'invalid_request' }
  if ($request.action -cnotin @('list','inspect','set_value')) { Deny 'unsupported_action' }
  if ($request.target_window -isnot [string] -or $request.target_window -cnotmatch '^hwnd:([1-9][0-9]{0,15})\z') { Deny 'invalid_window' }
  $windowHandle = [IntPtr]([Int64]::Parse($Matches[1]))
  if (($request.pid -isnot [int]) -and ($request.pid -isnot [long])) { Deny 'invalid_pid' }
  if ($request.pid -le 0 -or $request.pid -gt [int]::MaxValue) { Deny 'invalid_pid' }
  function Is-StableId($id) { return ($id -is [string] -and $id.Trim() -and $id.Length -le 128 -and $id -notmatch '[\x00-\x1f\x7f]') }
  if ($request.action -cne 'list' -and !(Is-StableId $request.automation_id)) { Deny 'invalid_selector' }
  # Conservative pilot: only standard, single-value edit controls. No callbacks,
  # shell, arbitrary UIA patterns, keyboard/mouse input, or foreground fallback.
  if ($request.action -cne 'list' -and $request.control_type -cne 'Edit') { Deny 'unsupported_control' }
  if ($request.action -ceq 'set_value') {
    if ($request.expected_token -isnot [string] -or $request.expected_token -cnotmatch '^[0-9a-f]{64}\z') { Deny 'expected_token_required' }
    if ($request.value -isnot [string] -or $request.value.Length -gt 4096 -or $request.value -match '[\x00-\x1f\x7f]') { Deny 'invalid_value' }
  }
  Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,UIAutomationClientsideProviders
  $stockTable = [UIAutomationClientsideProviders.UIAutomationClientSideProviders]::ClientSideProviderDescriptionTable
  # Some Windows PowerShell/.NET Framework hosts throw once in LoadDefaultProxies
  # and quietly report every native EDIT as Pane. Retry registration, not an action.
  try { [System.Windows.Automation.ClientSettings]::RegisterClientSideProviders($stockTable) }
  catch {
    if ($_.Exception.GetBaseException() -isnot [NullReferenceException]) { throw }
    [System.Windows.Automation.ClientSettings]::RegisterClientSideProviders($stockTable)
  }
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class FusionUiaNative {
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd,uint flags);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd,StringBuilder name,int len);
  [DllImport("user32.dll", EntryPoint="GetWindowLongW")] public static extern int GetStyle(IntPtr hwnd,int index);
}
'@
  $expectedPid = [int]$request.pid
  function Confirm-Window {
    [uint32]$ownerId = 0
    if (![FusionUiaNative]::IsWindow($windowHandle) -or [FusionUiaNative]::GetAncestor($windowHandle,2) -ne $windowHandle) { Deny 'stale_window' }
    [void][FusionUiaNative]::GetWindowThreadProcessId($windowHandle,[ref]$ownerId)
    if ($ownerId -ne $expectedPid) { Deny 'wrong_process' }
  }
  Confirm-Window
  $startedAt = (Get-Process -Id $expectedPid -ErrorAction Stop).StartTime.ToUniversalTime().Ticks
  $rootElement = [System.Windows.Automation.AutomationElement]::FromHandle($windowHandle)
  if (!$rootElement -or $rootElement.Current.ProcessId -ne $expectedPid) { Deny 'wrong_process' }
  $typeCondition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)
  function Resolve-Edit([string]$id) {
    Confirm-Window
    $idCondition = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::AutomationIdProperty, $id)
    $condition = [System.Windows.Automation.AndCondition]::new($idCondition,$typeCondition)
    $found = $rootElement.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition)
    if ($found.Count -eq 0) { Deny 'not_found' }
    if ($found.Count -ne 1) { Deny 'ambiguous_selector' }
    return Read-Edit $found.Item(0) $id $false
  }
  function Read-Edit($e, [string]$id, [bool]$metadataOnly) {
    if ($e.Current.ProcessId -ne $expectedPid -or $e.Current.AutomationId -cne $id) { Deny 'wrong_process' }
    if ($e.Current.IsPassword) { Deny 'password_control' }
    if (!$e.Current.IsEnabled) { Deny 'disabled_control' }
    $hw = [IntPtr]$e.Current.NativeWindowHandle
    [uint32]$elementOwner = 0
    if ($hw -eq [IntPtr]::Zero -or ![FusionUiaNative]::IsWindow($hw) -or [FusionUiaNative]::GetAncestor($hw,2) -ne $windowHandle) { Deny 'unsupported_provider' }
    [void][FusionUiaNative]::GetWindowThreadProcessId($hw,[ref]$elementOwner)
    if ($elementOwner -ne $expectedPid) { Deny 'wrong_process' }
    $name = [System.Text.StringBuilder]::new(256)
    [void][FusionUiaNative]::GetClassName($hw,$name,256)
    # Only the standard Win32 Edit class and stock proxy were verified.
    # Do not silently broaden to WPF, WinForms, Chromium, Office or custom controls.
    if ($name.ToString() -cne 'Edit' -and $name.ToString() -cne 'EDIT') { Deny 'unsupported_provider' }
    if ($e.Current.FrameworkId -cne 'Win32') { Deny 'unsupported_provider' }
    $style = [FusionUiaNative]::GetStyle($hw,-16)
    if (($style -band 0x20) -ne 0) { Deny 'password_control' }
    if (($style -band 0x4) -ne 0) { Deny 'multiline_unsupported' }
    $pattern = $null
    if (!$e.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$pattern)) { Deny 'value_pattern_unavailable' }
    $isReadonly = $pattern.Current.IsReadOnly -or (($style -band 0x800) -ne 0)
    if ($metadataOnly) { return @{readonly=$isReadonly} }
    $current = $pattern.Current.Value
    $parts = @($request.target_window,$expectedPid.ToString(),$startedAt.ToString(),$id,($e.GetRuntimeId() -join ','),$hw.ToInt64().ToString(),[string]$isReadonly,$current)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { $token = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $parts -Compress)))).Replace('-','').ToLowerInvariant() }
    finally { $sha.Dispose() }
    return @{ pattern=$pattern; token=$token; value=$current; readonly=$isReadonly; handle=$hw }
  }
  if ($request.action -ceq 'list') {
    # One bounded traversal, never a whole-tree search per result. If the scan
    # limit prevents excluding duplicates, return no IDs instead of guessing.
    $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
    $parents = [Collections.Generic.Stack[System.Windows.Automation.AutomationElement]]::new()
    $seen = [Collections.Generic.Dictionary[string,int]]::new([StringComparer]::Ordinal)
    $candidates = [Collections.Generic.List[object]]::new()
    $controls = [Collections.Generic.List[object]]::new()
    $visited = 0
    $node = $walker.GetFirstChild($rootElement)
    while ($null -ne $node -and $visited -lt 200) {
      $visited++
      $owned = $node.Current.ProcessId -eq $expectedPid
      if ($owned -and $node.Current.ControlType -eq [System.Windows.Automation.ControlType]::Edit) {
        $id = $node.Current.AutomationId
        if (Is-StableId $id) {
          if ($seen.ContainsKey($id)) { $seen[$id]++ }
          else { $seen.Add($id,1); if (!$node.Current.IsPassword) { $candidates.Add(@{id=$id;element=$node}) } }
        }
      }
      $child = if ($owned) { $walker.GetFirstChild($node) } else { $null }
      if ($null -ne $child) { $parents.Push($node); $node = $child; continue }
      $next = $walker.GetNextSibling($node)
      while ($null -eq $next -and $parents.Count -gt 0) { $next = $walker.GetNextSibling($parents.Pop()) }
      $node = $next
    }
    $truncated = $null -ne $node
    if (!$truncated) {
      foreach ($c in $candidates) {
        if ($seen[$c.id] -ne 1) { continue }
        try { $meta = Read-Edit $c.element $c.id $true
          if (!$meta.readonly) {
            if ($controls.Count -ge 40) { $truncated=$true; break }
            $controls.Add([ordered]@{automation_id=$c.id;control_type='Edit';read_only=$false;supports_value=$true})
          }
        } catch {
          if ($_.Exception.Message -notmatch '^AF_UIA:(not_found|password_control|disabled_control|unsupported_provider|value_pattern_unavailable|multiline_unsupported)$') { throw }
        }
      }
    }
    Confirm-Window
    [Console]::WriteLine((ConvertTo-Json -InputObject ([ordered]@{ok=$true;target_window=$request.target_window;pid=$expectedPid;controls=$controls.ToArray();truncated=$truncated}) -Depth 4 -Compress))
    exit 0
  }
  $state = Resolve-Edit $request.automation_id
  if ($request.action -ceq 'set_value') {
    if ($state.readonly) { Deny 'read_only' }
    if ($state.token -cne $request.expected_token) { Deny 'stale_token' }
    $originalHandle = $state.handle
    # SetValue only, never keyboard simulation. No retry on indeterminate results.
    try { $state.pattern.SetValue($request.value) } catch { Deny 'write_outcome_unknown' }
    try { $state = Resolve-Edit $request.automation_id } catch { Deny 'write_outcome_unknown' }
    if ($state.handle -ne $originalHandle -or ![string]::Equals($state.value,$request.value,[StringComparison]::Ordinal)) { Deny 'readback_mismatch' }
  }
  $result = [ordered]@{ok=$true;target_window=$request.target_window;pid=$expectedPid;automation_id=$request.automation_id;control_type='Edit';token=$state.token;read_only=[bool]$state.readonly;supports_value=$true;value_length=$state.value.Length}
  if ($request.action -ceq 'set_value') { $result['verified']=$true }
  [Console]::WriteLine((ConvertTo-Json -InputObject $result -Compress))
  exit 0
} catch {
  $msg = $_.Exception.Message
  if ($msg -match 'AF_UIA:([a-z_]+)') { $msg = $Matches[1] } else { $msg = 'provider_unavailable' }
  [Console]::Error.WriteLine("UIA: $msg")
  exit 1
}
